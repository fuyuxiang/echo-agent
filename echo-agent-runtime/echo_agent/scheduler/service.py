"""Scheduler — cron, interval, condition, event, and delay triggers.

Supports: pause/resume/cancel, background tasks with progress tracking,
result delivery, interrupt recovery, and idempotency control.
"""

from __future__ import annotations

import asyncio
import json
import os
import threading
import time
import uuid
from copy import deepcopy
from dataclasses import dataclass, field, replace
from datetime import datetime
from enum import Enum
from pathlib import Path
from typing import Any, Awaitable, Callable

from loguru import logger

from echo_agent.scheduler.authorization import JobAuthorization
from echo_agent.scheduler.authorization import verify as verify_authorization
from echo_agent.storage.errors import CorruptData, StorageUnavailable

try:
    import fcntl

    _HAS_FCNTL = True
except ImportError:
    fcntl = None  # type: ignore[assignment]
    _HAS_FCNTL = False


# Async sink for job run events, so the dashboard can push real-time cron
# updates. Mirrors tasks.manager.EventSink: (event_type, payload) -> None.
EventSink = Callable[[str, dict[str, Any]], Awaitable[None]]

# Depth of the event fan-out queue. Events are UI notifications, so dropping the
# oldest under sustained pressure is strictly better than slowing job execution;
# 256 covers any realistic burst of concurrent job completions.
_EVENT_QUEUE_MAX = 256
# Per-event ceiling on the sink call. A dashboard WS peer on a stalled TCP
# connection can block a send until the OS buffer drains, which without a bound
# would park the drain task indefinitely and stall every later event behind it.
_EVENT_SEND_TIMEOUT = 5.0
_IN_FLIGHT_RUN_STATUSES = {"queued", "dispatching", "running"}


class TriggerKind(str, Enum):
    CRON = "cron"
    INTERVAL = "interval"
    ONCE = "once"
    EVENT = "event"


class JobStatus(str, Enum):
    ACTIVE = "active"
    PAUSED = "paused"
    CANCELLED = "cancelled"
    COMPLETED = "completed"


@dataclass
class _DispatchAdmission:
    is_current: Callable[[], bool]
    guarded: bool = False
    submitted: bool = False

    def claim(self) -> bool:
        if not self.is_current():
            return False
        self.submitted = True
        return True


@dataclass
class ScheduledJob:
    id: str = field(default_factory=lambda: uuid.uuid4().hex[:10])
    name: str = ""
    trigger: TriggerKind = TriggerKind.INTERVAL
    cron_expr: str = ""
    interval_ms: int = 0
    at_ms: int = 0
    timezone: str = ""
    event_name: str = ""
    payload: dict[str, Any] = field(default_factory=dict)
    status: JobStatus = JobStatus.ACTIVE
    enabled: bool = True
    delete_after_run: bool = False
    next_run_ms: int | None = None
    last_run_ms: int | None = None
    last_status: str = ""
    last_error: str = ""
    run_count: int = 0
    active_run_id: str = ""
    # Set only on the immutable dispatch snapshot passed to on_job. It is not
    # job configuration and must never be supplied through payload metadata.
    run_id: str = ""
    # Bounded, persisted execution ledger. Kept on the job so scheduler.json
    # remains the single atomic state file and existing workspaces need no
    # separate migration. Old jobs simply deserialize with an empty history.
    run_history: list[dict[str, Any]] = field(default_factory=list)
    created_at_ms: int = field(default_factory=lambda: int(time.time() * 1000))
    # Per-job unattended-execution authorization. None means unauthorized —
    # jobs stored before this field existed read back as None by design, so an
    # upgrade downgrades them rather than grandfathering them in.
    authorization: JobAuthorization | None = None
    # Active dispatches compare this in memory after saving their checkpoint.
    # No dispatch coroutine survives a process restart.
    _schedule_revision: int = field(default=0, init=False, repr=False, compare=False)
    _admission: _DispatchAdmission | None = field(default=None, init=False, repr=False, compare=False)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "trigger": self.trigger.value,
            "cron_expr": self.cron_expr,
            "interval_ms": self.interval_ms,
            "at_ms": self.at_ms,
            "timezone": self.timezone,
            "event_name": self.event_name,
            "payload": self.payload,
            "status": self.status.value,
            "enabled": self.enabled,
            "delete_after_run": self.delete_after_run,
            "next_run_ms": self.next_run_ms,
            "last_run_ms": self.last_run_ms,
            "last_status": self.last_status,
            "last_error": self.last_error,
            "run_count": self.run_count,
            "active_run_id": self.active_run_id,
            "run_history": self.run_history[-100:],
            "created_at_ms": self.created_at_ms,
            "authorization": self.authorization.to_dict() if self.authorization else None,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ScheduledJob:
        return cls(
            id=data.get("id", uuid.uuid4().hex[:10]),
            name=data.get("name", ""),
            trigger=TriggerKind(data.get("trigger", "interval")),
            cron_expr=data.get("cron_expr", ""),
            interval_ms=data.get("interval_ms", 0),
            at_ms=data.get("at_ms", 0),
            timezone=data.get("timezone", ""),
            event_name=data.get("event_name", ""),
            payload=data.get("payload", {}),
            status=JobStatus(data.get("status", "active")),
            enabled=data.get("enabled", True),
            delete_after_run=data.get("delete_after_run", False),
            next_run_ms=data.get("next_run_ms"),
            last_run_ms=data.get("last_run_ms"),
            last_status=data.get("last_status", ""),
            last_error=data.get("last_error", ""),
            run_count=data.get("run_count", 0),
            active_run_id=data.get("active_run_id", ""),
            run_history=(data.get("run_history") or [])[-100:],
            created_at_ms=data.get("created_at_ms", 0),
            authorization=JobAuthorization.from_dict(data.get("authorization")),
        )


def _now_ms() -> int:
    return int(time.time() * 1000)


def _may_have_submitted(job: ScheduledJob, run: dict[str, Any]) -> bool:
    if run.get("submission_status") == "not_submitted":
        return False
    if run.get("status") in _IN_FLIGHT_RUN_STATUSES or run.get("execution_status") or run.get("deliveries"):
        return True
    # Older reminder outboxes did not persist whether dispatch entered the handler.
    # Recover their original identity unless cancellation shows it cannot recover.
    return (job.payload.get("delivery_mode") == "reminder" and not run.get("delivery_cancelled")
            and run.get("status") in {"interrupted", "error", "completed", "incomplete",
                                      "delivery_pending", "delivery_recovered"})


def _compute_next_run(job: ScheduledJob, now_ms: int) -> int | None:
    if job.trigger == TriggerKind.ONCE:
        return job.at_ms if job.at_ms > now_ms else None
    if job.trigger == TriggerKind.INTERVAL:
        return now_ms + job.interval_ms if job.interval_ms > 0 else None
    if job.trigger == TriggerKind.CRON and job.cron_expr:
        try:
            from croniter import croniter

            if job.timezone:
                try:
                    from zoneinfo import ZoneInfo

                    tz = ZoneInfo(job.timezone)
                    base = datetime.fromtimestamp(now_ms / 1000, tz=tz)
                except Exception as tz_e:
                    logger.debug("Invalid timezone '{}', falling back to local: {}", job.timezone, tz_e)
                    base = datetime.fromtimestamp(now_ms / 1000)
            else:
                base = datetime.fromtimestamp(now_ms / 1000)
            cron = croniter(job.cron_expr, base)
            return int(cron.get_next(datetime).timestamp() * 1000)
        except Exception as e:
            # A bad cron expression means this job will never fire again —
            # that must be visible, not a debug whisper.
            logger.warning("Job {} ('{}'): failed to compute next cron run, job will not fire: {}", job.id, job.name, e)
            return None
    return None


class Scheduler:
    """Central scheduler for all trigger types with persistence and recovery."""

    def __init__(
        self,
        store_path: Path,
        on_job: Callable[[ScheduledJob], Awaitable[str | None]] | None = None,
        max_concurrent: int = 10,
    ):
        self._store_path = store_path
        self._on_job = on_job
        self._max_concurrent = max_concurrent
        self._jobs: dict[str, ScheduledJob] = {}
        self._running = False
        self._timer_task: asyncio.Task | None = None
        self._event_handlers: dict[str, list[str]] = {}
        self._background_tasks: dict[str, asyncio.Task] = {}
        self._lock_dir = store_path.parent / "scheduler_locks"
        self._lock_dir.mkdir(parents=True, exist_ok=True)
        # Monotonic snapshot counter. _build_payload stamps each serialization
        # with the state it captured; _write_payload refuses to land one that a
        # later write already superseded, so a revoked authorization cannot be
        # resurrected on disk by an in-flight snapshot from before the revocation.
        # A threading.Lock (not asyncio) because the writes run in to_thread.
        self._revision = 0
        self._written_revision = 0
        self._write_lock = threading.Lock()
        self._concurrency_sem: asyncio.Semaphore | None = None
        self._tick_tasks: set[asyncio.Task] = set()
        self._inflight_jobs: set[str] = set()
        # Wired at startup (app.py) to the dashboard WS broadcast; None until then
        # (tests, headless runs). See set_event_sink.
        self._event_sink: EventSink | None = None
        # Job runs hand events to this queue and return; a single drain task does
        # the awaiting. Created lazily in _emit so a Scheduler built outside a
        # running loop (tests, CLI inspection) stays constructible.
        self._event_queue: asyncio.Queue[tuple[str, dict[str, Any]] | None] | None = None
        self._event_task: asyncio.Task | None = None
        self._events_dropped = 0
        self._events_stopping = False
        self._load()

    def set_event_sink(self, sink: EventSink | None) -> None:
        """Wire an async sink that receives every job run outcome.

        Cron runs happen with no user action at all, so the dashboard's cron page
        could only ever show the state as of its last manual load — a job that
        fired and failed overnight looked identical to one that had never run.
        The `cron` channel was already declared in the dashboard WS channel map
        with nothing emitting into it. Best-effort: emission never blocks or
        fails a job run."""
        self._event_sink = sink

    async def _emit(self, event_type: str, job: ScheduledJob) -> None:
        """Hand a job event to the drain queue. Never awaits the sink.

        Previously this awaited the sink inline, which put the dashboard's WS
        broadcast on the job-execution critical path: a slow or stalled browser
        peer delayed `_execute_job` returning, which keeps the job in
        `_inflight_jobs` and makes the next tick skip it — i.e. a UI subscriber
        could throttle actual scheduling. Enqueue-and-return decouples the two;
        the queue is bounded and drops the OLDEST event when full, because a
        newer run outcome is what the dashboard actually needs to show."""
        sink = self._event_sink
        if sink is None or self._events_stopping:
            return
        queue = self._event_queue
        if queue is None:
            queue = asyncio.Queue(maxsize=_EVENT_QUEUE_MAX)
            self._event_queue = queue
        if self._event_task is None or self._event_task.done():
            self._event_task = asyncio.create_task(self._drain_events(queue))
        payload = job.to_dict()
        while True:
            try:
                queue.put_nowait((event_type, payload))
                return
            except asyncio.QueueFull:
                try:
                    queue.get_nowait()
                    queue.task_done()
                except asyncio.QueueEmpty:  # pragma: no cover - drained meanwhile
                    continue
                self._events_dropped += 1
                if self._events_dropped % _EVENT_QUEUE_MAX == 1:
                    logger.warning(
                        "Cron event queue full; dropped {} event(s) so far — the "
                        "dashboard subscriber is not keeping up",
                        self._events_dropped,
                    )

    async def _drain_events(self, queue: asyncio.Queue[tuple[str, dict[str, Any]] | None]) -> None:
        """Deliver queued events one at a time, off the job execution path.

        Each send is bounded by _EVENT_SEND_TIMEOUT so one stuck subscriber costs
        that event, not the stream. Every failure is swallowed: these are
        best-effort UI notifications for runs that already happened. A None item
        is the shutdown sentinel (see _stop_event_drain) — the loop exits on it
        rather than relying on cancellation, because a cancel that lands while
        this task is inside `wait_for` is consumed by wait_for's own handling and
        the loop would just carry on to the next `get()`.
        """
        while True:
            item = await queue.get()
            if item is None:
                queue.task_done()
                return
            event_type, payload = item
            try:
                sink = self._event_sink
                if sink is not None:
                    await asyncio.wait_for(sink(event_type, payload), timeout=_EVENT_SEND_TIMEOUT)
            except asyncio.CancelledError:
                queue.task_done()
                raise
            except (asyncio.TimeoutError, TimeoutError):
                logger.debug(
                    "Cron event emit ({}) timed out after {}s",
                    event_type,
                    _EVENT_SEND_TIMEOUT,
                )
                queue.task_done()
            except Exception as e:
                logger.debug("Cron event emit ({}) failed: {}", event_type, e)
                queue.task_done()
            else:
                queue.task_done()

    def _load(self) -> None:
        if not self._store_path.exists():
            return
        try:
            data = json.loads(self._store_path.read_text(encoding="utf-8"))
            if not isinstance(data, dict) or not isinstance(data.get("jobs", []), list):
                raise ValueError("scheduler state must contain a jobs array")
            jobs = {}
            for item in data.get("jobs", []):
                if not isinstance(item, dict):
                    raise ValueError("scheduler jobs must be objects")
                job = ScheduledJob.from_dict(item)
                if not isinstance(job.id, str) or not job.id or job.id in jobs:
                    raise ValueError("scheduler job IDs must be nonempty and unique")
                if not isinstance(job.run_history, list) or any(not isinstance(run, dict) for run in job.run_history):
                    raise ValueError("scheduler run_history must be an array of objects")
                jobs[job.id] = job
            # Publish only a fully decoded store; a malformed later row must
            # not turn the next save into destructive partial recovery.
            self._jobs = jobs
            for job in jobs.values():
                if job.trigger == TriggerKind.EVENT and job.event_name:
                    self._event_handlers.setdefault(job.event_name, []).append(job.id)
        except OSError as e:
            raise StorageUnavailable(f"Cannot read scheduler state {self._store_path}: {e}") from e
        except (ValueError, TypeError, AttributeError, KeyError) as e:
            raise CorruptData(f"Invalid scheduler state {self._store_path}; restore or repair it before startup: {e}") from e

    def save_state(self) -> None:
        """Persist current job state to disk."""
        self._save()

    def _save(self) -> None:
        self._write_payload(*self._build_payload())

    def _build_payload(self) -> tuple[str, int]:
        """Serialize current state together with the revision it represents.

        The revision is what lets a writer tell "my snapshot is current" from "my
        snapshot has since been superseded" — see _write_payload."""
        self._revision += 1
        data = {"jobs": [j.to_dict() for j in self._jobs.values()]}
        return json.dumps(data, ensure_ascii=False, indent=2), self._revision

    async def _save_async(self) -> None:
        # Build the payload on the event loop (where _jobs is mutated), then
        # do the fsync'd write in a thread so frequent job runs don't stall
        # the loop on disk I/O.
        payload, revision = self._build_payload()
        await asyncio.to_thread(self._write_payload, payload, revision)

    def _write_payload(self, payload: str, revision: int | None = None) -> None:
        # Drop a snapshot that a newer write has already superseded. The window
        # is real: _save_async serializes on the loop and then fsyncs in a
        # thread, so a synchronous _save (update_job / remove_job) can complete
        # in between and be overwritten by the older in-flight payload. As a
        # plain lost update that was tolerable — the next tick rewrites the file.
        # It stopped being tolerable once authorization grants moved into this
        # same snapshot: revoking a grant and having the pre-revocation snapshot
        # land afterwards resurrects it on disk, and the job comes back
        # authorized after a restart. That is a fail-open on a security
        # credential, so the stale writer yields instead.
        #
        # The lock makes compare-and-claim atomic and serializes the writes
        # themselves: two concurrent _save_async threads could otherwise both
        # pass the check and race their os.replace calls, landing either payload.
        with self._write_lock:
            if revision is not None:
                if revision < self._written_revision:
                    logger.debug(
                        "Skipping stale scheduler snapshot (revision {} < {})",
                        revision,
                        self._written_revision,
                    )
                    return
                self._written_revision = revision
            self._write_locked(payload)

    def _write_locked(self, payload: str) -> None:
        self._store_path.parent.mkdir(parents=True, exist_ok=True)
        # Atomic write: tempfile in the same directory + os.replace.
        # A crash mid-write must never leave the JSON truncated, otherwise
        # _load on next startup loses every scheduled job.
        import tempfile as _tempfile

        fd, tmp = _tempfile.mkstemp(
            dir=str(self._store_path.parent),
            prefix=".scheduler_",
            suffix=".tmp",
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(payload)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, str(self._store_path))
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                # Preserve the original persistence failure; atomic replace keeps
                # the prior scheduler store usable.
                pass
            raise

    async def start(self) -> None:
        if self._running:
            return
        self._running = True
        self._concurrency_sem = asyncio.Semaphore(self._max_concurrent)
        now = _now_ms()
        for job in self._jobs.values():
            once_may_have_run = job.trigger == TriggerKind.ONCE and any(
                (run.get("scheduled_at_ms") == job.at_ms
                 or ("scheduled_at_ms" not in run and job.active_run_id and run.get("run_id") == job.active_run_id))
                and _may_have_submitted(job, run)
                for run in job.run_history
            )
            # Enqueued work is in-memory bus state, not a durable executable
            # queue. After a process restart its side effects are unknown: mark
            # that occurrence interrupted and never silently replay it.
            for run in job.run_history:
                if run.get("status") in _IN_FLIGHT_RUN_STATUSES:
                    run.update(status="interrupted", error="Runtime restarted before run completion; inspect side effects before retrying",
                               completed_ts=now)
            if job.run_history and job.run_history[-1].get("status") == "interrupted":
                job.last_status = "interrupted"
                job.last_error = job.run_history[-1]["error"]
            job.active_run_id = ""
            if once_may_have_run and job.status == JobStatus.ACTIVE:
                # The dispatch checkpoint can survive when the write that
                # consumes the schedule does not. Submission is now uncertain.
                job.status = JobStatus.COMPLETED
                job.next_run_ms = None
                continue
            if not (job.enabled and job.status == JobStatus.ACTIVE):
                continue
            if job.trigger == TriggerKind.ONCE and job.at_ms and job.at_ms <= now:
                # Due during downtime — fire on the first tick instead of
                # silently never firing while staying ACTIVE forever.
                job.next_run_ms = now
                logger.warning("Job {} ('{}') was due during downtime; firing now", job.id, job.name)
                continue
            if job.trigger == TriggerKind.CRON and job.last_run_ms and job.next_run_ms and job.next_run_ms <= now:
                logger.warning(
                    "Job {} ('{}'): cron occurrence(s) between {} and now were missed during downtime and are skipped",
                    job.id,
                    job.name,
                    datetime.fromtimestamp(job.next_run_ms / 1000).isoformat(),
                )
            job.next_run_ms = _compute_next_run(job, now)
        await self._save_async()
        self._warn_unauthorized_jobs()
        self._timer_task = asyncio.create_task(self._tick_loop())
        logger.info("Scheduler started with {} jobs", len(self._jobs))

    async def stop(self) -> None:
        self._running = False
        if self._timer_task:
            self._timer_task.cancel()
            try:
                await self._timer_task
            except asyncio.CancelledError:
                # stop() deliberately cancelled and now reaps the timer loop.
                pass
        for task in list(self._tick_tasks):
            task.cancel()
        if self._tick_tasks:
            await asyncio.gather(*self._tick_tasks, return_exceptions=True)
            self._tick_tasks.clear()
        self._inflight_jobs.clear()
        for task in self._background_tasks.values():
            task.cancel()
        await self._stop_event_drain()
        self._save()

    async def _stop_event_drain(self) -> None:
        """Flush pending events briefly, then stop the drain task.

        A short flush window means the last run outcome usually still reaches an
        open dashboard on a graceful shutdown; the bound keeps a dead subscriber
        from holding shutdown open. Shutdown is signalled by putting a sentinel
        at the tail of the queue so everything already queued is delivered first;
        cancellation is only the fallback when the window expires."""
        self._events_stopping = True
        queue = self._event_queue
        task, self._event_task = self._event_task, None
        if task is not None and queue is not None and not task.done():
            try:
                queue.put_nowait(None)
            except asyncio.QueueFull:  # pragma: no cover - drop one to make room
                try:
                    queue.get_nowait()
                    queue.task_done()
                    queue.put_nowait(None)
                except (asyncio.QueueEmpty, asyncio.QueueFull):
                    # A concurrent drain changed the bounded queue again; shutdown
                    # will time out and cancel the drain if no sentinel landed.
                    pass
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=_EVENT_SEND_TIMEOUT)
            except (asyncio.TimeoutError, TimeoutError):
                logger.debug("Cron event queue did not drain before shutdown")
        if task is not None and not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                # This is the bounded-drain timeout fallback requested just above.
                pass
            except Exception as e:  # pragma: no cover - drain swallows its own
                logger.debug("Cron event drain ended with {}", e)
        self._event_queue = None
        self._events_stopping = False

    def add_job(self, job: ScheduledJob) -> ScheduledJob:
        job.next_run_ms = _compute_next_run(job, _now_ms())
        self._jobs[job.id] = job
        if job.trigger == TriggerKind.EVENT and job.event_name:
            self._event_handlers.setdefault(job.event_name, []).append(job.id)
        self._save()
        return job

    def remove_job(self, job_id: str) -> bool:
        job = self._jobs.pop(job_id, None)
        if job:
            self._save()
            return True
        return False

    def update_job(
        self,
        job_id: str,
        *,
        name: str | None = None,
        cron_expr: str | None = None,
        enabled: bool | None = None,
        payload: dict[str, Any] | None = None,
        authorization: JobAuthorization | None = None,
        set_authorization: bool = False,
        trigger: TriggerKind | None = None,
        at_ms: int | None = None,
        timezone: str | None = None,
        delete_after_run: bool | None = None,
    ) -> ScheduledJob | None:
        """Apply an edit and recompute the firing schedule if it changed.

        Editing used to be done by mutating the job from the API layer and calling
        save_state(), which left ``next_run_ms`` pointing at an occurrence of the
        *old* expression: a new expression did not take effect until the old
        pending time had elapsed. Owning this here keeps "what changes the
        schedule" next to the code that computes it.

        Re-enabling deliberately does NOT fire the occurrences missed while the
        job was paused. Recomputing from *now* is what start() already does for
        downtime, and the alternative — keeping a stale past ``next_run_ms`` —
        makes "pause for a week, then resume" fire immediately on the next tick.
        """
        job = self._jobs.get(job_id)
        if job is None:
            return None

        reschedule = False
        previous_content = (deepcopy(job.payload), job.trigger, job.at_ms, job.cron_expr, job.timezone)
        was_enabled = job.enabled
        previous_authorization = job.authorization
        if job.active_run_id and (payload is not None or cron_expr is not None or trigger is not None or at_ms is not None):
            raise ValueError("Cannot update a running scheduled task")
        for field_name, value in (("trigger", trigger), ("at_ms", at_ms), ("timezone", timezone),
                                  ("delete_after_run", delete_after_run)):
            if value is not None and getattr(job, field_name) != value:
                setattr(job, field_name, value)
                reschedule = True
        if name is not None:
            job.name = name
        if cron_expr is not None and cron_expr != job.cron_expr:
            job.cron_expr = cron_expr
            reschedule = True
        if enabled is not None and enabled != job.enabled:
            job.enabled = enabled
            # Only a pause→resume needs a new time; pausing leaves the stored one
            # alone (the tick loop skips disabled jobs anyway).
            reschedule = reschedule or enabled
        if payload is not None:
            job.payload = payload
        # Authorization is replaced wholesale, never merged: a grant describes one
        # exact version of the job's content, so carrying one across an edit is
        # precisely what must not happen. Gated on an explicit flag rather than on
        # `authorization is not None`, because "clear it" is a real instruction —
        # keying off None alone would make revoking indistinguishable from "this
        # caller does not manage authorization" and silently keep a stale grant.
        if set_authorization:
            job.authorization = authorization

        # Pausing or editing must also cancel an older pending delivery. Resuming
        # schedules future occurrences; it never resurrects cancelled outbox work.
        content_changed = previous_content != (job.payload, job.trigger, job.at_ms, job.cron_expr, job.timezone)
        if reschedule or content_changed or job.enabled != was_enabled or job.authorization != previous_authorization:
            job._schedule_revision += 1
        if not job.enabled or content_changed:
            for run in job.run_history:
                if (run.get("reminder_payload") is not None
                        and run.get("delivery_status") != "delivered"):
                    run["delivery_cancelled"] = True
                    run["delivery_cancel_reason"] = "task_edited" if content_changed else "task_paused"
                    run["delivery_status"] = "cancelled"
                    if run.get("status") in {"dispatching", "queued", "running", "interrupted", "delivery_pending"}:
                        run.update(status="delivery_cancelled", error=run["delivery_cancel_reason"])
                        if run is job.run_history[-1]:
                            job.last_status, job.last_error = run["status"], run["error"]

        if reschedule:
            previous = job.next_run_ms
            job.next_run_ms = _compute_next_run(job, _now_ms())
            if job.status == JobStatus.COMPLETED and job.enabled and job.next_run_ms and job.next_run_ms > _now_ms():
                job.status = JobStatus.ACTIVE
            if job.next_run_ms is None and job.enabled:
                logger.warning(
                    "Job {} ('{}') has no computable next run after update; it will not fire",
                    job.id,
                    job.name,
                )
            elif previous and job.next_run_ms and previous < _now_ms():
                logger.info(
                    "Job {} ('{}'): rescheduled from a past due time to {}",
                    job.id,
                    job.name,
                    datetime.fromtimestamp(job.next_run_ms / 1000).isoformat(),
                )

        self._save()
        return job

    def list_jobs(self) -> list[ScheduledJob]:
        return list(self._jobs.values())

    def get_job(self, job_id: str) -> ScheduledJob | None:
        return self._jobs.get(job_id)

    def get_run_history(self, job_id: str, limit: int = 10) -> list[dict[str, Any]]:
        """Return newest-first persisted execution records for a job."""
        job = self._jobs.get(job_id)
        if not job:
            return []
        bounded = max(1, min(int(limit), 100))
        if job.run_history:
            return list(reversed(job.run_history[-bounded:]))
        # Compatibility for scheduler.json written before run_history existed.
        if job.last_run_ms:
            return [
                {
                    "ts": job.last_run_ms,
                    "status": job.last_status or "unknown",
                    "error": job.last_error,
                    "run_count": job.run_count,
                }
            ]
        return []

    async def record_artifact(self, job_id: str, run_id: str, fields: dict[str, Any]) -> None:
        job = self._jobs.get(job_id)
        run = next((r for r in job.run_history if r.get("run_id") == run_id), None) if job else None
        if run is None:
            return
        run.update(fields)
        await self._save_async()
        await self._emit("cron_run", job)

    async def record_delivery(self, job_id: str, run_id: str, delivery: dict[str, Any], *,
                              fallback_target: dict[str, str] | None = None) -> None:
        job = self._jobs.get(job_id)
        run = next((r for r in job.run_history if r.get("run_id") == run_id), None) if job else None
        if run is None:
            return
        if fallback_target:
            run.setdefault("fallback_target", fallback_target)
        deliveries = run.setdefault("deliveries", [])
        previous = next((item for item in deliveries if item["event_id"] == delivery["event_id"]), None)
        if previous is not None and previous["status"] == "delivered":
            return  # A confirmed receipt cannot be downgraded by a late retry.
        if previous is not None:
            previous.update(delivery)
        else:
            deliveries.append(delivery)
        states = {item["status"] for item in deliveries}
        complete = all(
            sum(d["status"] == "delivered" and d.get("artifact_id") == item.get("artifact_id") for d in deliveries)
            >= item.get("total_parts", 1) for item in deliveries
        )
        run["delivery_status"] = ("delivered" if states == {"delivered"} and complete else
                                  "partial" if states == {"delivered"} else
                                  "unknown" if "unknown" in states else
                                  "awaiting_context" if "awaiting_context" in states else "failed")
        if run["status"] == "delivery_pending" and run["delivery_status"] == "delivered":
            run.update(status="delivery_recovered", error="", recovered_ts=_now_ms())
            if run is job.run_history[-1]:
                job.last_status, job.last_error = run["status"], ""
        await self._save_async()
        await self._emit("cron_run", job)

    async def record_run_outcome(self, job_id: str, status: str, error: str = "", *, run_id: str = "") -> None:
        """Write back the real end-to-end outcome of a dispatched job run.

        _run_job only knows the event was *queued* onto the bus; the agent turn
        (and any user-facing delivery) completes asynchronously afterwards, in
        the loop. This lets that downstream completion update last_status to a
        truthful terminal value ("completed" / "error") instead of leaving it
        stuck at "queued". No-op if the job is gone (e.g. a run-once job already
        pruned) so a late writeback can never resurrect scheduler state."""
        job = self._jobs.get(job_id)
        if job is None:
            return
        if status not in {"completed", "incomplete", "error", "interrupted"}:
            raise ValueError(f"Invalid scheduled run outcome: {status}")
        # A job ID is not an execution identity. Compatibility writeback is
        # allowed only for an unambiguous pre-run-ID ledger entry.
        candidates = [run for run in job.run_history
                      if (run.get("run_id") == run_id if run_id else not run.get("run_id"))
                      and run.get("status") in {"queued", "dispatching", "running"}]
        if len(candidates) != 1:
            return
        run = candidates[0]
        run["execution_status"] = status
        if run.get("generation_status") == "generating":
            run["generation_status"] = "incomplete"
        if run.get("delivery_status") == "awaiting_context":
            status = "delivery_pending"
            error = next((d["error"] for d in run.get("deliveries", []) if d.get("status") == "awaiting_context"), error)
        run.update(status=status, error=error, completed_ts=_now_ms())
        if run is job.run_history[-1]:
            job.last_status = status
            job.last_error = error
        if run_id and job.active_run_id == run_id:
            job.active_run_id = ""
        await self._save_async()
        # The terminal outcome, not just the dispatch: this is the one the cron
        # page's "last result" column actually cares about.
        await self._emit("cron_run", job)

    async def trigger_job(self, job_id: str) -> bool:
        job = self._jobs.get(job_id)
        if not job or not job.enabled or job.status in (JobStatus.CANCELLED, JobStatus.COMPLETED):
            return False
        return await self._execute_job(job)

    async def _tick_loop(self) -> None:
        while self._running:
            try:
                now = _now_ms()
                for job in list(self._jobs.values()):
                    if not job.enabled or job.status != JobStatus.ACTIVE:
                        continue
                    if not job.next_run_ms or now < job.next_run_ms:
                        continue
                    if job.id in self._inflight_jobs or job.active_run_id:
                        # Previous run still executing — skip this tick rather
                        # than queue a duplicate, otherwise a slow job whose
                        # interval is shorter than its runtime would pile up.
                        continue
                    self._inflight_jobs.add(job.id)
                    task = asyncio.create_task(self._tick_dispatch(job))
                    self._tick_tasks.add(task)
                    task.add_done_callback(self._tick_tasks.discard)
                await asyncio.sleep(1)
            except asyncio.CancelledError:
                break
            except Exception as e:
                logger.error("Scheduler tick error: {}", e)
                await asyncio.sleep(5)

    async def _tick_dispatch(self, job: ScheduledJob) -> None:
        sem = self._concurrency_sem
        try:
            if sem is not None:
                async with sem:
                    await self._execute_job(job, scheduled=True)
            else:
                await self._execute_job(job, scheduled=True)
        except Exception as e:
            logger.error("Tick dispatch for job {} crashed: {}", job.id, e)
        finally:
            self._inflight_jobs.discard(job.id)

    async def _execute_job(self, job: ScheduledJob, *, scheduled: bool = False) -> bool:
        if self._jobs.get(job.id) is not job or not job.enabled or job.status != JobStatus.ACTIVE or job.active_run_id:
            return False
        if scheduled and (not job.next_run_ms or _now_ms() < job.next_run_ms):
            return False
        # The enqueue handler returns before AgentLoop finishes. Count durable
        # active runs as well as the short dispatch semaphore, or a batch of
        # distinct slow jobs silently exceeds max_concurrent after publication.
        if sum(bool(candidate.active_run_id) for candidate in self._jobs.values()) >= self._max_concurrent:
            return False
        lock_fd = self._try_acquire_lock(job.id)
        if lock_fd is None:
            logger.debug("Job {} locked by another instance, skipping", job.id)
            return False
        try:
            return await self._run_job(job)
        finally:
            self._release_lock(lock_fd)

    async def _run_job(self, job: ScheduledJob) -> bool:
        if job.active_run_id:
            return False
        registered_job = self._jobs.get(job.id)
        schedule_revision = job._schedule_revision
        run_id = uuid.uuid4().hex
        job.active_run_id = run_id
        job.last_run_ms = _now_ms()
        job.run_count += 1
        job.last_status = "dispatching"
        job.last_error = ""
        run = {"run_id": run_id, "ts": job.last_run_ms, "status": "dispatching", "error": "",
               "run_count": job.run_count, "completed_ts": None}
        if job.trigger == TriggerKind.ONCE or job.payload.get("delivery_mode") == "reminder":
            run["scheduled_at_ms"] = job.at_ms
        if job.payload.get("delivery_mode") == "reminder":
            run["reminder_payload"] = deepcopy(job.payload)
        job.run_history.append(run)
        if len(job.run_history) > 100:
            del job.run_history[:-100]
        initial_status = job.status

        def is_current() -> bool:
            return (self._jobs.get(job.id) is registered_job and job.enabled
                    and job.status == initial_status and job._schedule_revision == schedule_revision
                    and job.active_run_id == run_id and run["status"] == "dispatching")

        admission = _DispatchAdmission(is_current)
        handler_started = consume_without_handler = False
        try:
            snapshot = replace(job, payload=deepcopy(job.payload), run_history=[], run_id=run_id)
            snapshot._admission = admission
            # Persistence is part of dispatch, including its error/cancel path.
            # No callback can run before its execution identity is durable.
            await self._save_async()
            if not is_current():
                if run["status"] == "dispatching":
                    run.update(status="skipped", error="Schedule was stopped or changed before submission")
            elif self._on_job:
                # The handler returns what actually happened. For bus-dispatched
                # jobs this is "queued" — the event was accepted into the bus but
                # the agent runs (and any delivery) asynchronously afterwards.
                # Recording "success" here would be a false signal: it would only
                # ever mean "enqueued", masking downstream execution/delivery
                # failures. Honour the handler's own status instead.
                handler_started = True
                status = await self._on_job(snapshot)
                if run["status"] == "dispatching":
                    run["status"] = status or "queued"
                    if status == "skipped" and admission.guarded:
                        run["error"] = "Schedule was stopped or changed before submission"
            else:
                consume_without_handler = True
                run["status"] = "skipped"
        except asyncio.CancelledError:
            if run["status"] == "dispatching":
                run["status"] = "interrupted"
                run["error"] = ("Dispatch interrupted; inspect side effects before retrying"
                                if handler_started and (not admission.guarded or admission.submitted)
                                else "Dispatch interrupted before publication; no work was submitted")
            raise
        except Exception as e:
            if run["status"] == "dispatching":
                run.update(status="error", error=str(e))
            logger.error("Job {} failed: {}", job.id, e)
        finally:
            # A custom handler or reminder outbox can have acted after it starts.
            # Native bus admission provides a precise result even on cancellation.
            may_have_submitted = handler_started and (not admission.guarded or admission.submitted)
            if not may_have_submitted:
                run["submission_status"] = "not_submitted"
            if run["status"] not in _IN_FLIGHT_RUN_STATUSES:
                run["completed_ts"] = run["completed_ts"] or _now_ms()
                if job.active_run_id == run_id:
                    job.active_run_id = ""
            job.last_status = run["status"]
            job.last_error = run["error"]
            if may_have_submitted or consume_without_handler:
                # Once a handler may have submitted work, never replay a
                # one-shot automatically, even when dispatch was cancelled.
                if job.delete_after_run or job.trigger == TriggerKind.ONCE:
                    job.status = JobStatus.COMPLETED
                    job.next_run_ms = None
                else:
                    job.next_run_ms = _compute_next_run(job, _now_ms())
                    if job.next_run_ms is None:
                        job.status = JobStatus.COMPLETED
            elif run["status"] in {"error", "interrupted"}:
                # No work was submitted. Keep one-shots retryable and back off
                # instead of repeatedly hitting the same failure on every tick.
                job.next_run_ms = (max(job.next_run_ms or 0, _now_ms() + 5000) if job.trigger == TriggerKind.ONCE
                                   else _compute_next_run(job, _now_ms()))
            # Clear the in-memory slot even if persistence is still unavailable.
            # A dispatch error must retain its original diagnostic, rather than
            # be replaced by a second failure while writing the outcome.
            try:
                await self._save_async()
            except OSError as error:
                logger.error("Could not persist outcome for job {}: {}", job.id, error)
            await self._emit("cron_run", job)
        return run["status"] not in {"error", "interrupted", "skipped", "delivery_cancelled"}

    def _warn_unauthorized_jobs(self) -> None:
        """Name the jobs whose privileged work will be refused at fire time.

        Unattended WRITE used to be waved through by the approval gate regardless
        of any per-job grant, so stores written before that check existed hold
        enabled jobs with no valid authorization. They still fire — only their
        write/exec tool calls are denied — which without this notice shows up as a
        job that mysteriously stopped doing its job. Logged once at startup, with
        the ids needed to fix it, instead of per-fire noise."""
        stale: list[str] = []
        for job in self._jobs.values():
            if not (job.enabled and job.status == JobStatus.ACTIVE):
                continue
            if job.payload.get("delivery_mode") == "reminder":
                # Fixed text/original delivery never invokes privileged tools.
                continue
            if verify_authorization(job):
                continue
            stale.append(f"{job.id} ('{job.name}')")
        if not stale:
            return
        logger.warning(
            "{} 个已启用的定时任务没有有效的无人值守授权，触发时写文件/执行命令等操作会被拒绝："
            "{}。如需放开，对每个任务运行 `echo-agent cron authorize <id>`，"
            "或将 permissions.approval.unattended_policy 设为 allow_safe。",
            len(stale),
            "、".join(stale[:10]) + ("…" if len(stale) > 10 else ""),
        )

    def _try_acquire_lock(self, job_id: str) -> Any:
        if not _HAS_FCNTL:
            return True
        lock_path = self._lock_dir / f"{job_id}.lock"
        fd = None
        try:
            fd = open(lock_path, "w")
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except (IOError, OSError):
            if fd is not None:
                fd.close()
            return None

    def _release_lock(self, lock_fd: Any) -> None:
        if lock_fd is True:
            return
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        except (IOError, OSError):
            # Closing a process-owned descriptor releases its flock even when the
            # explicit unlock syscall fails.
            pass
        try:
            lock_fd.close()
        except (IOError, OSError):
            # Release is idempotent and a prior teardown may have closed it.
            pass
