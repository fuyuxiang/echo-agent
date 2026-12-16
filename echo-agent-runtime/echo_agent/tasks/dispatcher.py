"""Task dispatcher — feeds QUEUED board tasks to the agent for execution.

The task subsystem has no executor of its own: TaskManager/WorkflowEngine only
track state, and the agent (LLM) is the executor. This dispatcher is the missing
bridge — it polls for QUEUED tasks and hands each one to the agent as an inbound
event, mirroring how the scheduler turns a cron job into an InboundEvent on the
bus (see scheduler/service.py + scheduler/delivery.py).

Design decisions (confirmed with product owner):
- Auto-dispatch: queued tasks run without human action.
- Isolated session per task ("task:{id}") so a task run never mixes with a
  human's chat history, and cancel-interrupt can never clip an unrelated turn.
- Terminal writeback happens in AgentLoop after the turn (see
  _record_task_outcome), not here — this class only starts work.
"""

from __future__ import annotations

import asyncio
import uuid
from typing import Any

from loguru import logger

from echo_agent.bus.events import ContentBlock, ContentType, EventType, InboundEvent
from echo_agent.tasks.models import TaskStatus


class InvalidTaskClarification(ValueError):
    """A saved answer could not be used to continue the task."""


def new_owner_id() -> str:
    """Generate a per-process owner id stamped onto RUNNING tasks' leases so a
    later instance can tell 'my in-flight task' from 'a crashed peer's orphan'."""
    return uuid.uuid4().hex


def render_task_prompt(task: Any) -> str:
    """Render a task record into the natural-language instruction the agent
    receives. Kept deliberately explicit about the expected close-out so the
    agent drives the task tool; the loop still writes back a terminal state as a
    safety net if it doesn't."""
    lines = [
        "你有一个待执行的任务,请开始处理并在完成后给出结果。",
        f"任务ID: {task.id}",
        f"标题: {task.title}",
    ]
    if task.description:
        lines.append(f"描述: {task.description}")
    lines.append(
        "完成后请用 task 工具将其标记为 complete(附结果摘要);若无法完成,"
        "标记为 fail(附原因)。"
    )
    return "\n".join(lines)


class TaskDispatcher:
    """Polls QUEUED tasks and dispatches them to the agent via the message bus."""

    def __init__(
        self,
        bus: Any,
        task_manager: Any,
        *,
        poll_interval_sec: float = 3.0,
        max_concurrent: int = 3,
        owner_id: str = "",
        lease_ttl_ms: int = 60000,
        renew_interval_sec: float = 20.0,
        stop_grace_sec: float = 30.0,
        interrupt_manager: Any = None,
        workflow_engine: Any = None,
    ):
        self._bus = bus
        self._tasks = task_manager
        self._poll_interval = poll_interval_sec
        self._owner_id = owner_id
        self._lease_ttl_ms = lease_ttl_ms
        self._renew_interval = renew_interval_sec
        self._stop_grace = stop_grace_sec
        self._interrupt = interrupt_manager
        self._workflows = workflow_engine
        self._running = False
        self._tick_task: asyncio.Task[None] | None = None
        self._renew_task: asyncio.Task[None] | None = None
        self._inflight: set[str] = set()
        # Strong refs to in-flight dispatch coroutines: without this,
        # asyncio.create_task returns a task the event loop only weakly
        # references, so a slow turn's dispatch can be GC'd mid-flight.
        self._dispatch_tasks: set[asyncio.Task[None]] = set()
        # Per-task future resolved when the task hits a terminal state; the
        # dispatch coroutine awaits it before releasing the concurrency slot so
        # one slot covers the WHOLE turn, not just the publish (decision d).
        self._pending_release: dict[str, tuple[str, asyncio.Future[None]]] = {}
        self._pending_requeues: dict[tuple[str, str], float] = {}
        self._dispatch_retry_delay_ms = int(1000 * max(1, poll_interval_sec * 2))
        # Task ids whose lease renewal returned False (task left RUNNING or lost
        # ownership): the renew loop stops poking these. This only halts
        # RENEWING — the slot is still owned by _dispatch's finally / the
        # terminal listener, which release it independently (gap #5).
        self._stop_renew: set[str] = set()
        self._max_concurrent = max_concurrent
        self._sem = asyncio.Semaphore(max_concurrent)
        self._slot_available = asyncio.Event()

    async def start(self) -> None:
        if self._running:
            return
        self._running = True
        self._tick_task = asyncio.create_task(self._tick_loop())
        self._renew_task = asyncio.create_task(self._renew_loop())
        logger.info("Task dispatcher started (poll={}s)", self._poll_interval)

    async def stop(self) -> None:
        self._running = False
        for t in (self._tick_task, self._renew_task):
            if t:
                t.cancel()
                try:
                    await t
                except asyncio.CancelledError:
                    # stop() initiated and now reaps both private dispatcher loops.
                    pass
        self._tick_task = None
        self._renew_task = None
        # Wait for in-flight dispatches to finish their turn, but bounded: a turn
        # that never reaches terminal must not hang shutdown, so cancel on grace
        # timeout (the task stays RUNNING in the DB and a later instance reclaims
        # it via the lease).
        if self._dispatch_tasks:
            pending = list(self._dispatch_tasks)
            try:
                await asyncio.wait_for(
                    asyncio.gather(*pending, return_exceptions=True), timeout=self._stop_grace
                )
            except asyncio.TimeoutError:
                for t in pending:
                    t.cancel()
                await asyncio.gather(*pending, return_exceptions=True)
        # A coroutine cancelled before its first instruction cannot run its
        # finally block. All owned dispatches are now joined, so their admission
        # markers must not suppress queued tasks when this dispatcher restarts.
        self._inflight.clear()
        self._pending_release.clear()
        self._stop_renew.clear()
        logger.info("Task dispatcher stopped")

    async def _tick_loop(self) -> None:
        while self._running:
            try:
                await self._scan_once()
            except asyncio.CancelledError:
                break
            except Exception as e:
                logger.error("Task dispatcher tick error: {}", e)
            try:
                await asyncio.wait_for(self._slot_available.wait(), timeout=self._poll_interval)
            except asyncio.CancelledError:
                break
            except TimeoutError:
                continue
            self._slot_available.clear()

    async def _scan_once(self) -> None:
        now = asyncio.get_running_loop().time()
        for (task_id, attempt_id), retry_at in list(self._pending_requeues.items()):
            if now >= retry_at:
                await self._requeue_rejected_dispatch(task_id, attempt_id)
        if len(self._inflight) >= self._max_concurrent:
            return
        tasks = await self._tasks.list_dispatchable(self._max_concurrent, workflow_engine=self._workflows)
        for task in tasks:
            if len(self._inflight) >= self._max_concurrent:
                break
            if task.id in self._inflight:
                continue
            self._inflight.add(task.id)
            dtask = asyncio.create_task(self._dispatch(task))
            self._dispatch_tasks.add(dtask)
            dtask.add_done_callback(self._dispatch_tasks.discard)

    async def _dispatch(self, task: Any) -> None:
        acquired = False
        accepted = False
        scan_again = False
        try:
            await self._sem.acquire()
            acquired = True
            event_id = uuid.uuid4().hex[:16]
            attempt_id = uuid.uuid4().hex
            execution = {
                "owner_id": self._owner_id, "lease_ttl_ms": self._lease_ttl_ms,
                "attempt_id": attempt_id,
            }
            if self._workflows is not None and task.workflow_id:
                claimed = await self._workflows.claim_step(task.id, event_id, **execution)
            else:
                claimed = await self._tasks.claim_queued(task.id, event_id, **execution)
            if claimed is None:
                return

            task = claimed
            session_key = task.session_id
            try:
                event = self._build_event(task, event_id, attempt_id)
                if self._interrupt is not None:
                    self._interrupt.admit(session_key, event_id)
                    # A cancellation may have committed while the claim was being
                    # published to observers. Recheck after registering admission
                    # so a later stop can always target this specific event.
                    current = await self._tasks.get(task.id)
                    if (current is None or current.status != TaskStatus.RUNNING
                            or current.attempt_id != attempt_id):
                        return
                fut = asyncio.get_running_loop().create_future()
                self._pending_release[task.id] = (attempt_id, fut)
                accepted = await self._bus.publish_inbound(event)
            except InvalidTaskClarification as e:
                failed = await self._tasks.mark_terminal(
                    task.id, TaskStatus.FAILED, error=str(e), expected_attempt_id=attempt_id,
                )
                scan_again = failed is not None and failed.status == TaskStatus.FAILED
                if failed is not None and scan_again and failed.workflow_id and self._workflows is not None:
                    await self._workflows.advance(failed.workflow_id)
                return
            except Exception as e:
                logger.error("Failed to publish task {}: {}", task.id, e)
            finally:
                if not accepted and self._interrupt is not None:
                    self._interrupt.discard(session_key, event_id)
            if not accepted:
                self._pending_release.pop(task.id, None)
                await self._requeue_rejected_dispatch(task.id, attempt_id)
                return
            # 缺口(d):publish 成功,持槽等到 turn 终态。用短超时轮询终态 future,
            # 只有当租约真正丢失(_stop_renew 标记该任务已不再由本实例续租,或回读
            # 显示任务已离开 RUNNING/换主)时才放弃槽位——而非固定 lease_ttl_ms 到点
            # 就放,否则长于租约的正常回合会被提前放槽,令并发静默超过 max_concurrent
            # (续租循环每 renew_interval 续租正是为了支撑长回合)。
            timeout = task.metadata.get("_workflow_timeout_seconds", 0)
            deadline = asyncio.get_running_loop().time() + timeout if timeout else None
            while not fut.done():
                try:
                    remaining = deadline - asyncio.get_running_loop().time() if deadline is not None else None
                    if remaining is not None and remaining <= 0:
                        await self._expire_task(task.id, session_key, event_id, attempt_id)
                        break
                    wait = min(self._renew_interval, remaining) if remaining is not None else self._renew_interval
                    await asyncio.wait_for(asyncio.shield(fut), timeout=wait)
                    break
                except asyncio.TimeoutError:
                    # Still running past one renew interval — that's expected for
                    # long turns. Only release the slot if the lease is no longer
                    # ours (task left RUNNING / taken over / renewal stopped).
                    if task.id in self._stop_renew:
                        logger.warning("Task {} lease lost; releasing slot", task.id)
                        break
                    current = await self._tasks.get(task.id)
                    if (
                        current is None
                        or current.status != TaskStatus.RUNNING
                        or current.owner_id != self._owner_id
                        or current.attempt_id != attempt_id
                    ):
                        logger.warning("Task {} no longer our RUNNING; releasing slot", task.id)
                        break
        except Exception as e:
            logger.error("Failed to dispatch task {}: {}", task.id, e)
        finally:
            self._pending_release.pop(task.id, None)
            self._stop_renew.discard(task.id)
            self._inflight.discard(task.id)
            if acquired:
                self._sem.release()
            if (accepted or scan_again) and self._running:
                self._slot_available.set()

    async def _requeue_rejected_dispatch(self, task_id: str, attempt_id: str) -> None:
        key = (task_id, attempt_id)
        try:
            current = await self._tasks.requeue_dispatch_failed(
                task_id, expected_attempt_id=attempt_id, retry_delay_ms=self._dispatch_retry_delay_ms,
            )
        except Exception as e:
            logger.warning("Task {} could not return to the queue yet: {}", task_id, e)
        else:
            if current is None or current.status != TaskStatus.RUNNING or current.attempt_id != attempt_id:
                self._pending_requeues.pop(key, None)
                return

        # The rejected turn never owned a running slot beyond this dispatch.
        # Retry its rollback during scans even while all slots are in use.
        self._pending_requeues[key] = asyncio.get_running_loop().time() + self._poll_interval

    @staticmethod
    def _build_event(task: Any, event_id: str, attempt_id: str) -> InboundEvent:
        reply = task.clarification_reply()
        if reply is None and "_clarification_response" in task.metadata:
            raise InvalidTaskClarification(
                "The saved clarification answer is invalid. Retry the task to start a new run."
            )
        event = InboundEvent(
            event_id=event_id,
            event_type=EventType.MESSAGE if reply else EventType.SYSTEM,
            channel="task",
            sender_id="operator" if reply else "dispatcher",
            chat_id=task.id,
            content=[ContentBlock(type=ContentType.TEXT, text=reply[0] if reply else render_task_prompt(task))],
            session_key_override=task.session_id,
            # Board work, including a clarification continuation, has no cron grant.
            unattended=True,
            # Dispatched board tasks are background/subagent work: keep them in
            # the subagent lane so a burst cannot crowd out live sessions.
            lane="subagent",
            metadata={"task_id": task.id, "task_attempt_id": attempt_id},
        )
        if reply:
            from echo_agent.agent.tools.clarify import ClarifyTool

            question = reply[1]
            event.reply_to_text = ClarifyTool._render_text(question["question"], question.get("options") or [])
            event.reply_to_is_own = True
            event.clarification_answer = True
            event.metadata["_clarification_id"] = question["id"]
        return event

    async def _on_task_terminal(self, task_id: str, status: Any) -> None:
        """Terminal listener (registered on TaskManager): unblock the dispatch
        coroutine holding this task's slot so it releases the semaphore. Async
        (matches TaskManager._fire_terminal's ``await listener(...)``) and
        exception-free so a manager _fire_terminal never breaks on us."""
        if status == TaskStatus.CANCELLED and self._interrupt is not None:
            task = await self._tasks.get(task_id)
            if task is not None and task.session_id:
                self._interrupt.interrupt(task.session_id, str(task.metadata.get("_interrupt_event_id") or ""))
        pending = self._pending_release.get(task_id)
        if pending is not None:
            self.release_attempt(task_id, pending[0])

    def release_attempt(self, task_id: str, attempt_id: str) -> None:
        pending = self._pending_release.get(task_id)
        if pending is not None and pending[0] == attempt_id and not pending[1].done():
            pending[1].set_result(None)

    async def _expire_task(self, task_id: str, session_key: str, event_id: str, attempt_id: str) -> None:
        if self._interrupt is not None:
            self._interrupt.interrupt(session_key, event_id)
        terminal = await self._tasks.mark_terminal(
            task_id, TaskStatus.FAILED, error="Workflow step execution timed out",
            expected_attempt_id=attempt_id,
        )
        if terminal is not None and terminal.workflow_id and self._workflows is not None:
            await self._workflows.advance(terminal.workflow_id)

    async def _renew_loop(self) -> None:
        """Periodically extend the lease of tasks whose turn is still in flight so
        another instance's reclaim scan doesn't steal a task that is actively
        running here."""
        while self._running:
            for task_id, pending in list(self._pending_release.items()):
                if task_id in self._stop_renew:
                    continue
                try:
                    renewed = await self._tasks.renew_lease(
                        task_id, self._owner_id, self._lease_ttl_ms
                    )
                except Exception as e:
                    logger.debug("Lease renew failed for task {}: {}", task_id, e)
                    continue
                if not renewed and self._pending_release.get(task_id) is pending:
                    # Task left RUNNING or another owner took it: stop renewing.
                    # The slot itself stays owned by _dispatch's finally / the
                    # terminal listener — we only stop poking the lease (gap #5).
                    self._stop_renew.add(task_id)
            await asyncio.sleep(self._renew_interval)
