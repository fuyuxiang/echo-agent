"""Multi-lane scheduler with isolated queues, priorities, backpressure and cancellation.

Lanes are named ``session:<key>`` (per-session FIFO), ``cron``, ``subagent`` and
``maintenance``.  Each lane owns an independent concurrency semaphore and a
bounded priority queue.  Cancelling one lane cancels only queued/running jobs in
that lane; every other lane keeps making progress.
"""

from __future__ import annotations

import asyncio
import heapq
import itertools
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from loguru import logger

LaneJobFactory = Callable[[], Awaitable[Any]]

LANE_SESSION_PREFIX = "session:"
LANE_CRON = "cron"
LANE_SUBAGENT = "subagent"
LANE_MAINTENANCE = "maintenance"


class LaneSaturated(RuntimeError):
    """Raised when a lane's bounded queue has no room."""


def default_priority_for_lane(lane: str) -> int:
    if lane.startswith(LANE_SESSION_PREFIX):
        return 20
    if lane == LANE_CRON:
        return 10
    if lane == LANE_SUBAGENT:
        return 10
    if lane == LANE_MAINTENANCE:
        return 5
    return 0


@dataclass
class _Job:
    priority: int
    seq: int
    job_id: str
    lane: str
    factory: LaneJobFactory
    admit: asyncio.Future[None]
    task: asyncio.Task[Any] | None = None
    cancelled: bool = False
    holds_slot: bool = False

    def __lt__(self, other: "_Job") -> bool:
        # Higher priority first; FIFO within the same priority.
        return (-self.priority, self.seq) < (-other.priority, other.seq)


@dataclass
class _LaneState:
    name: str
    max_queue: int
    concurrency: int
    queue: list[_Job] = field(default_factory=list)
    running: set[asyncio.Task[Any]] = field(default_factory=set)
    semaphore: asyncio.Semaphore | None = None
    wake: asyncio.Event = field(default_factory=asyncio.Event)
    space: asyncio.Event = field(default_factory=asyncio.Event)
    worker: asyncio.Task[Any] | None = None
    closed: bool = False
    submitted: int = 0
    completed: int = 0
    cancelled_jobs: int = 0
    rejected: int = 0


class LaneScheduler:
    """Per-lane bounded scheduler used by the bus, subagents and maintenance."""

    def __init__(
        self,
        *,
        max_queue: int = 256,
        lane_concurrency: dict[str, int] | None = None,
        session_concurrency: int = 1,
        cron_concurrency: int = 2,
        subagent_concurrency: int = 4,
        maintenance_concurrency: int = 2,
    ) -> None:
        self._max_queue = max(1, int(max_queue))
        self._lane_concurrency = dict(lane_concurrency or {})
        self._defaults = {
            "session": max(1, int(session_concurrency)),
            LANE_CRON: max(1, int(cron_concurrency)),
            LANE_SUBAGENT: max(1, int(subagent_concurrency)),
            "delegate_workers": max(1, int(subagent_concurrency)),
            LANE_MAINTENANCE: max(1, int(maintenance_concurrency)),
        }
        self._lanes: dict[str, _LaneState] = {}
        self._seq = itertools.count(1)
        self._closed = False

    def _concurrency_for(self, lane: str) -> int:
        if lane in self._lane_concurrency:
            return max(1, int(self._lane_concurrency[lane]))
        if lane.startswith(LANE_SESSION_PREFIX):
            return self._defaults["session"]
        return self._defaults.get(lane, 2)

    def _lane(self, lane: str) -> _LaneState:
        state = self._lanes.get(lane)
        if state is None:
            state = _LaneState(
                name=lane,
                max_queue=self._max_queue,
                concurrency=self._concurrency_for(lane),
            )
            state.semaphore = asyncio.Semaphore(state.concurrency)
            state.space.set()
            state.worker = asyncio.create_task(self._worker(state), name=f"lane:{lane}")
            self._lanes[lane] = state
        return state

    async def wait_for_space(self, lane: str) -> None:
        state = self._lane(lane)
        while len(state.queue) >= state.max_queue and not state.closed:
            state.space.clear()
            await state.space.wait()

    def submit(
        self,
        lane: str,
        factory: LaneJobFactory,
        *,
        priority: int | None = None,
        job_id: str | None = None,
    ) -> asyncio.Task[Any]:
        """Submit immediately; raises :class:`LaneSaturated` when the lane is full."""
        if self._closed:
            raise RuntimeError("lane scheduler is closed")
        state = self._lane(lane)
        if len(state.queue) >= state.max_queue:
            state.rejected += 1
            raise LaneSaturated(f"lane '{lane}' queue is full ({state.max_queue})")
        return self._enqueue(state, lane, factory, priority, job_id)

    async def submit_wait(
        self,
        lane: str,
        factory: LaneJobFactory,
        *,
        priority: int | None = None,
        job_id: str | None = None,
    ) -> asyncio.Task[Any]:
        """Submit with backpressure, waiting until queue space is available."""
        if self._closed:
            raise RuntimeError("lane scheduler is closed")
        await self.wait_for_space(lane)
        if self._closed:
            raise RuntimeError("lane scheduler is closed")
        state = self._lane(lane)
        return self._enqueue(state, lane, factory, priority, job_id)

    def _enqueue(
        self,
        state: _LaneState,
        lane: str,
        factory: LaneJobFactory,
        priority: int | None,
        job_id: str | None,
    ) -> asyncio.Task[Any]:
        resolved_priority = default_priority_for_lane(lane) if priority is None else int(priority)
        resolved_id = job_id or uuid.uuid4().hex[:12]
        loop = asyncio.get_running_loop()
        admit: asyncio.Future[None] = loop.create_future()
        job = _Job(
            priority=resolved_priority,
            seq=next(self._seq),
            job_id=resolved_id,
            lane=lane,
            factory=factory,
            admit=admit,
        )
        task = asyncio.create_task(
            self._execute(state, job), name=f"lane-job:{lane}:{resolved_id}",
        )
        job.task = task

        def release_unstarted(done: asyncio.Task[Any]) -> None:
            # A task cancelled before entering _execute never runs its finally.
            if job.holds_slot and done.cancelled():
                state.running.discard(done)
                if state.semaphore is not None:
                    state.semaphore.release()
                state.cancelled_jobs += 1
                job.holds_slot = False
                state.wake.set()

        task.add_done_callback(release_unstarted)
        heapq.heappush(state.queue, job)
        state.submitted += 1
        if len(state.queue) >= state.max_queue:
            state.space.clear()
        state.wake.set()
        return task

    async def _execute(self, state: _LaneState, job: _Job) -> Any:
        try:
            await job.admit
            return await job.factory()
        except asyncio.CancelledError:
            job.cancelled = True
            raise
        finally:
            sem = state.semaphore
            if sem is not None and job.holds_slot:
                sem.release()
                job.holds_slot = False
            if job.cancelled:
                state.cancelled_jobs += 1
            else:
                state.completed += 1
            current = asyncio.current_task()
            if current is not None:
                state.running.discard(current)
            if not state.running and state.name.startswith(LANE_SESSION_PREFIX):
                state.wake.set()

    async def _worker(self, state: _LaneState) -> None:
        sem = state.semaphore
        assert sem is not None
        while True:
            while not state.queue and not state.closed:
                state.wake.clear()
                if state.running or not state.name.startswith(LANE_SESSION_PREFIX):
                    await state.wake.wait()
                    continue
                try:
                    await asyncio.wait_for(state.wake.wait(), timeout=0.5)
                except asyncio.TimeoutError:
                    if not state.queue and not state.running:
                        self._lanes.pop(state.name, None)
                        return
            if state.closed and not state.queue:
                return
            await sem.acquire()
            job: _Job | None = None
            while state.queue:
                candidate = heapq.heappop(state.queue)
                if candidate.task is not None and (candidate.task.done() or candidate.task.cancelled()):
                    candidate.cancelled = True
                    continue
                job = candidate
                break
            if len(state.queue) < state.max_queue:
                state.space.set()
            if job is None:
                sem.release()
                continue
            state.running.add(job.task)  # type: ignore[arg-type]
            job.holds_slot = True
            if not job.admit.done():
                job.admit.set_result(None)

    async def cancel_lane(
        self,
        lane: str,
        *,
        graceful: bool = False,
        timeout: float = 5.0,
    ) -> int:
        """Cancel every queued and running job in *lane* without touching other lanes."""
        state = self._lanes.get(lane)
        if state is None:
            return 0
        cancelled: list[asyncio.Task[Any]] = []
        while state.queue:
            job = heapq.heappop(state.queue)
            job.cancelled = True
            if job.task is not None and not job.task.done():
                job.task.cancel()
                cancelled.append(job.task)
            if not job.admit.done():
                job.admit.cancel()
        state.space.set()
        running = [task for task in list(state.running) if task is not None and not task.done()]
        if graceful and running:
            done, pending = await asyncio.wait(running, timeout=timeout)
            _ = done
            running = list(pending)
        for task in running:
            task.cancel()
            cancelled.append(task)
        if cancelled:
            await asyncio.gather(*cancelled, return_exceptions=True)
        for task in state.running:
            if task.done():
                _ = task.exception() if not task.cancelled() else None
        state.running.clear()
        state.space.set()
        return len(cancelled)

    async def cancel_job(self, lane: str, job_id: str) -> bool:
        state = self._lanes.get(lane)
        if state is None:
            return False
        for job in list(state.queue):
            if job.job_id == job_id:
                state.queue.remove(job)
                heapq.heapify(state.queue)
                job.cancelled = True
                if job.task is not None and not job.task.done():
                    job.task.cancel()
                if not job.admit.done():
                    job.admit.cancel()
                state.space.set()
                return True
        for task in list(state.running):
            if task.get_name().endswith(f":{job_id}"):
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                return True
        return False

    def stats(self) -> dict[str, Any]:
        lanes: dict[str, dict[str, Any]] = {}
        for name, state in self._lanes.items():
            lanes[name] = {
                "queued": len(state.queue),
                "running": len([task for task in state.running if not task.done()]),
                "concurrency": state.concurrency,
                "max_queue": state.max_queue,
                "submitted": state.submitted,
                "completed": state.completed,
                "cancelled": state.cancelled_jobs,
                "rejected": state.rejected,
            }
        return {"lanes": lanes}

    async def close(self, *, graceful_timeout: float = 5.0) -> None:
        self._closed = True
        names = list(self._lanes)
        for lane in names:
            await self.cancel_lane(lane, graceful=True, timeout=graceful_timeout)
        for name in names:
            state = self._lanes.get(name)
            if state and state.worker:
                state.worker.cancel()
        workers = [state.worker for state in self._lanes.values() if state.worker]
        if workers:
            await asyncio.gather(*workers, return_exceptions=True)
        self._lanes.clear()
        logger.debug("Lane scheduler closed")
