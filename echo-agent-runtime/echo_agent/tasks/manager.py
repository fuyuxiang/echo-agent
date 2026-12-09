"""Task manager — CRUD and state-machine transitions backed by SQLite."""

from __future__ import annotations

from typing import Any, Awaitable, Callable
from uuid import uuid4

from loguru import logger

from echo_agent.tasks.models import (
    TaskRecord,
    TaskStatus,
    WorkflowStatus,
    TaskCASConflict,
    VALID_TASK_TRANSITIONS,
    TERMINAL_TASK_STATUSES,
    _now,
    _now_ms,
)

# An event sink receives (event_type, payload) for every task change so the
# dashboard can push real-time updates. Wired at startup (app.py) to the
# dashboard WS broadcast; None until then (tests, headless runs).
EventSink = Callable[[str, dict[str, Any]], Awaitable[None]]

# A terminal listener is fired once a task reaches SUCCESS/FAILED/CANCELLED so
# the dispatcher can release the concurrency semaphore only after the whole turn
# (not merely the publish) is done — see decision (d).
TerminalListener = Callable[[str, "TaskStatus"], Awaitable[None]]


class TaskManager:
    """Manages task lifecycle with enforced state transitions."""

    def __init__(self, storage: Any):
        self._storage = storage
        self._event_sink: EventSink | None = None
        self._terminal_listeners: list[TerminalListener] = []

    def set_event_sink(self, sink: EventSink | None) -> None:
        """Wire an async sink that receives every task change (create/transition/
        update). Best-effort: emission never blocks or fails a state change."""
        self._event_sink = sink

    async def _emit(self, event_type: str, task: TaskRecord) -> None:
        """Fire a task event to the sink if one is wired. Swallows everything —
        a broken/slow subscriber must never break the task operation that already
        persisted."""
        sink = self._event_sink
        if sink is None:
            return
        try:
            await sink(event_type, task.to_dict())
        except Exception as e:
            logger.debug("Task event emit ({}) failed: {}", event_type, e)


    async def create(
        self,
        title: str,
        description: str = "",
        workflow_id: str = "",
        parent_task_id: str = "",
        priority: int = 5,
        max_retries: int = 3,
        metadata: dict[str, Any] | None = None,
        labels: list[str] | None = None,
        assignee: str = "",
        source: str = "",
        board_id: str = "default",
        session_id: str = "",
    ) -> TaskRecord:
        task = TaskRecord(
            title=title, description=description,
            workflow_id=workflow_id, parent_task_id=parent_task_id,
            priority=priority, max_retries=max_retries,
            metadata=metadata or {},
            labels=labels or [],
            assignee=assignee,
            source=source,
            board_id=board_id,
            session_id=session_id,
        )
        await self._storage.store_task(task.id, task.to_dict())
        logger.info("Task created: {} '{}'", task.id, title)
        await self._emit("task_created", task)
        return task

    async def get(self, task_id: str) -> TaskRecord | None:
        data = await self._storage.load_task(task_id)
        if not data:
            return None
        return TaskRecord.from_dict(data)

    async def transition(
        self, task_id: str, new_status: TaskStatus, *, complete_running: bool = False, **kwargs: Any,
    ) -> TaskRecord:
        for _ in range(3):
            task = await self.get(task_id)
            if not task:
                raise ValueError(f"Task '{task_id}' not found")
            expected_attempt = kwargs.get("expected_attempt_id", "")
            expected_event = kwargs.get("expected_inbound_event_id", "")
            if ((expected_attempt and task.attempt_id != expected_attempt)
                    or (expected_event and task.metadata.get("_interrupt_event_id") != expected_event)):
                raise ValueError("Task execution attempt is no longer current")
            if task.status == TaskStatus.FAILED and new_status == TaskStatus.QUEUED:
                # Generic API transitions must obey the same retry budget and
                # clear the same attempt state as the dedicated retry endpoint.
                return await self.retry(task_id, expected_attempt_id=expected_attempt,
                                        expected_inbound_event_id=expected_event)
            allowed = VALID_TASK_TRANSITIONS.get(task.status, set())
            automatic_completion = complete_running and task.status == TaskStatus.RUNNING and new_status == TaskStatus.SUCCESS
            if new_status not in allowed and not automatic_completion:
                raise ValueError(f"Invalid transition: {task.status.value} → {new_status.value}")
            expected_version = task.version
            task.status = new_status
            task.updated_at = _now()
            if new_status == TaskStatus.RUNNING and not task.started_at:
                task.started_at = task.updated_at
            if new_status in TERMINAL_TASK_STATUSES:
                task.completed_at = task.updated_at
            if "result" in kwargs:
                task.result = kwargs["result"]
            if "error" in kwargs:
                task.error = kwargs["error"]
            if await self._cas_persist(task, expected_version):
                logger.info("Task {} → {}", task_id, new_status.value)
                await self._emit("task_transitioned", task)
                if new_status in TERMINAL_TASK_STATUSES:
                    await self._fire_terminal(task_id, new_status)
                return task
        raise TaskCASConflict(f"Task '{task_id}' transition to {new_status.value} lost CAS after retries")

    async def _cas_persist(self, task: TaskRecord, expected_version: int) -> bool:
        """Persist a mutated task under optimistic lock. Uses the backend CAS path
        when available (production SQLite), bumping the in-memory version to match
        the row's new value; falls back to a plain store for backends without CAS
        (in-memory test doubles), where there is no concurrency to guard."""
        cas = getattr(self._storage, "cas_store_task", None)
        if cas is None:
            await self._storage.store_task(task.id, task.to_dict())
            return True
        task.version = expected_version + 1
        ok = await cas(task.id, task.to_dict(), expected_version)
        if not ok:
            task.version = expected_version  # roll back optimistic bump before retry
        return ok

    async def answer_clarification(self, task_id: str, question_id: str, answer: str) -> TaskRecord:
        """Atomically queue a board answer; duplicate/stale answers cannot start work."""
        for _ in range(3):
            task = await self.get(task_id)
            if task is None:
                raise ValueError("task not found")
            state = task.metadata.get("_clarification", {})
            if (task.status != TaskStatus.BLOCKED or not task.metadata.get("_awaiting_clarification")
                    or not isinstance(state, dict) or state.get("channel") != "task"
                    or state.get("id") != question_id):
                raise ValueError("this question is no longer awaiting an answer")
            expected_version = task.version
            task.metadata = {**task.metadata, "_clarification_response": {"answer": answer, "question": state}}
            task.metadata.pop("_awaiting_clarification", None)
            task.status = TaskStatus.QUEUED
            task.blocked_reason = ""
            task.updated_at = _now()
            if await self._cas_persist(task, expected_version):
                await self._emit("task_transitioned", task)
                return task
        raise TaskCASConflict(f"Task '{task_id}' answer lost CAS after retries")

    @staticmethod
    def matches_execution(task: TaskRecord, attempt_id: str = "", event_id: str = "") -> bool:
        """Internal continuations must name a current attempt, including on CAS retry.

        Unstamped legacy tasks remain readable/recoverable, but a legacy event
        cannot modify a task that has since acquired an execution identity.
        """
        if task.attempt_id and not attempt_id and not event_id:
            return False
        if not task.attempt_id and not attempt_id:
            return True
        return ((not attempt_id or task.attempt_id == attempt_id)
                and (not event_id or task.metadata.get("_interrupt_event_id") == event_id))

    async def block_for_clarification(
        self, task_id: str, question: str, *, attempt_id: str = "", event_id: str = "",
        clarification: dict | None = None,
    ) -> TaskRecord | None:
        """Save question, execution identity and BLOCKED status in one CAS write."""
        for _ in range(3):
            task = await self.get(task_id)
            if task is None or not self.matches_execution(task, attempt_id, event_id):
                return None
            if task.status != TaskStatus.RUNNING and not (
                task.status == TaskStatus.BLOCKED and task.metadata.get("_awaiting_clarification")
            ):
                return None
            expected = task.version
            task.status = TaskStatus.BLOCKED
            task.blocked_reason = question
            task.error = ""
            task.metadata["_awaiting_clarification"] = True
            if clarification is not None:
                task.metadata["_clarification"] = clarification
                task.metadata.pop("_clarification_response", None)
            task.updated_at = _now()
            if await self._cas_persist(task, expected):
                await self._emit("task_transitioned", task)
                return task
        raise TaskCASConflict(f"Task '{task_id}' clarification lost CAS after retries")

    async def resume_after_clarification(
        self, task_id: str, session_key: str, event_id: str, *, attempt_id: str = "",
    ) -> TaskRecord | None:
        """An IM answer replaces only the attempt whose question it answers."""
        for _ in range(3):
            task = await self.get(task_id)
            if task is None or not self.matches_execution(task, attempt_id):
                return None
            if task.status == TaskStatus.RUNNING:
                # Board answers have already been claimed by the dispatcher.
                return task if task.metadata.get("_interrupt_event_id") == event_id else None
            if task.status != TaskStatus.BLOCKED or not task.metadata.get("_awaiting_clarification"):
                return None
            expected = task.version
            task.status = TaskStatus.RUNNING
            task.blocked_reason = ""
            task.metadata.pop("_awaiting_clarification", None)
            task.metadata["_interrupt_event_id"] = event_id
            task.session_id = session_key
            task.attempt_id = uuid4().hex
            task.owner_id = ""
            task.lease_until_ms = None
            task.updated_at = _now()
            if await self._cas_persist(task, expected):
                await self._emit("task_transitioned", task)
                return task
        raise TaskCASConflict(f"Task '{task_id}' clarification resume lost CAS after retries")

    async def retry(self, task_id: str, *, expected_attempt_id: str = "",
                    expected_inbound_event_id: str = "") -> TaskRecord:
        for _ in range(3):
            task = await self.get(task_id)
            if not task:
                raise ValueError(f"Task '{task_id}' not found")
            if ((expected_attempt_id and task.attempt_id != expected_attempt_id)
                    or (expected_inbound_event_id and task.metadata.get("_interrupt_event_id") != expected_inbound_event_id)):
                raise ValueError("Task execution attempt is no longer current")
            if task.status != TaskStatus.FAILED:
                raise ValueError(f"Can only retry failed tasks, current: {task.status.value}")
            if task.retry_count >= task.max_retries:
                raise ValueError(f"Max retries ({task.max_retries}) exceeded")
            expected_version = task.version
            task.retry_count += 1
            task.error = ""
            task.result = ""
            task.started_at = ""
            task.completed_at = ""
            task.owner_id = ""
            task.attempt_id = ""
            task.lease_until_ms = None
            task.metadata.pop("_interrupt_event_id", None)
            for key in ("_awaiting_clarification", "_clarification", "_clarification_response"):
                task.metadata.pop(key, None)
            task.blocked_reason = ""
            task.status = TaskStatus.QUEUED
            task.updated_at = _now()
            if await self._cas_persist(task, expected_version):
                logger.info("Task {} retried (attempt {})", task_id, task.retry_count)
                await self._emit("task_transitioned", task)
                return task
        raise TaskCASConflict(f"Task '{task_id}' retry lost CAS after retries")

    async def cancel(self, task_id: str, **execution: Any) -> TaskRecord:
        return await self.transition(task_id, TaskStatus.CANCELLED, **execution)

    async def claim_queued(
        self, task_id: str, event_id: str, *, owner_id: str, attempt_id: str, lease_ttl_ms: int,
    ) -> TaskRecord | None:
        """Claim a queued snapshot and publish its execution identity in one CAS."""
        for _ in range(3):
            task = await self.get(task_id)
            if (task is None or task.status != TaskStatus.QUEUED
                    or task.dispatch_after_ms > _now_ms()):
                return None
            expected = task.version
            now = _now()
            task.status = TaskStatus.RUNNING
            task.started_at = task.started_at or now
            task.updated_at = now
            if not task.session_id or task.clarification_reply() is None:
                task.session_id = f"task:{task.id}"
            task.metadata["_interrupt_event_id"] = event_id
            task.owner_id = owner_id
            task.attempt_id = attempt_id
            task.lease_until_ms = _now_ms() + lease_ttl_ms if lease_ttl_ms else None
            task.dispatch_after_ms = 0
            if await self._cas_persist(task, expected):
                await self._emit("task_transitioned", task)
                return task
        raise TaskCASConflict(f"Task '{task_id}' claim lost CAS after retries")

    async def set_running_context(
        self, task_id: str, session_key: str, inbound_event_id: str,
        *, owner_id: str = "", lease_ttl_ms: int = 0, attempt_id: str = "",
    ) -> TaskRecord | None:
        """Record which session/turn is executing this task so a later cancel can
        interrupt precisely that turn, and (when the dispatcher provides them)
        stamp the lease trio owner_id/attempt_id/lease_until_ms so a crashed
        instance's RUNNING tasks can be reclaimed by whoever holds the workspace
        next. Best-effort: returns None if the task vanished, never raises.
        lease_ttl_ms == 0 keeps the old behaviour (no lease); a negative TTL
        stamps an already-expired lease (used to simulate a stale lease)."""
        for _ in range(3):
            task = await self.get(task_id)
            if not task or task.status != TaskStatus.RUNNING:
                return None
            expected_version = task.version
            task.session_id = session_key
            task.metadata = {**task.metadata, "_interrupt_event_id": inbound_event_id}
            if owner_id:
                task.owner_id = owner_id
            if attempt_id:
                task.attempt_id = attempt_id
            if lease_ttl_ms != 0:
                task.lease_until_ms = _now_ms() + lease_ttl_ms
            task.updated_at = _now()
            if await self._cas_persist(task, expected_version):
                return task
        return None

    async def renew_lease(self, task_id: str, owner_id: str, lease_ttl_ms: int) -> bool:
        """Extend a RUNNING task's lease if we still own it. Returns False when the
        task left RUNNING or another owner took it — the caller must stop renewing."""
        attempt_id: str | None = None
        for _ in range(3):
            task = await self.get(task_id)
            if (not task or task.status != TaskStatus.RUNNING or task.owner_id != owner_id
                    or (attempt_id is not None and task.attempt_id != attempt_id)):
                return False
            attempt_id = task.attempt_id
            expected_version = task.version
            task.lease_until_ms = _now_ms() + lease_ttl_ms
            task.updated_at = _now()
            if await self._cas_persist(task, expected_version):
                return True
        # An ordinary edit can win the CAS without ending the execution.
        raise TaskCASConflict(f"Task '{task_id}' lease renewal lost CAS after retries")

    async def reclaim_expired_running(
        self, *, current_owner_id: str, now_ms: int | None = None
    ) -> list[str]:
        """Requeue RUNNING tasks whose executor is gone: either stamped by a
        previous instance (owner_id != current) or whose lease has expired. Called
        once at startup so a crash mid-turn no longer strands a task at RUNNING
        forever. Returns the reclaimed task ids."""
        # The instance lock excludes other runtimes; CAS also protects this
        # runtime's concurrent API cancellation and late terminal writeback.
        ref = now_ms if now_ms is not None else _now_ms()
        reclaimed: list[str] = []
        for task in await self.list_by_status(TaskStatus.RUNNING):
            foreign = bool(task.owner_id) and task.owner_id != current_owner_id
            expired = task.lease_until_ms is not None and task.lease_until_ms < ref
            if foreign or expired:
                rolled = await self.requeue_dispatch_failed(task.id)
                if rolled is not None and rolled.status == TaskStatus.QUEUED:
                    reclaimed.append(task.id)
        return reclaimed

    async def requeue_dispatch_failed(
        self, task_id: str, *, expected_attempt_id: str = "", retry_delay_ms: int = 0,
    ) -> TaskRecord | None:
        """Roll a task the dispatcher already flipped to RUNNING back to QUEUED
        when the turn never actually started (message bus rejected the publish).
        Without this the task is stuck at RUNNING forever: the dispatcher only
        scans QUEUED, so it would never be re-picked and no turn will ever write
        a terminal state. RUNNING→QUEUED is deliberately NOT a public
        state-machine transition (it would let the board drag running→queued and
        create executor-less "ghost running" tasks); this is the one internal
        path allowed to do it, and only for a task whose turn we know never ran.
        No-op if the task vanished or another transition or attempt won the race.
        Delay only this task so other queued work can still use the free slot."""
        for _ in range(3):
            task = await self.get(task_id)
            if not task or task.status != TaskStatus.RUNNING:
                return task
            if expected_attempt_id and task.attempt_id != expected_attempt_id:
                return task
            expected_version = task.version
            task.status = TaskStatus.QUEUED
            task.started_at = ""
            task.owner_id = ""
            task.attempt_id = ""
            task.lease_until_ms = None
            task.dispatch_after_ms = _now_ms() + retry_delay_ms if retry_delay_ms else 0
            task.metadata.pop("_interrupt_event_id", None)
            task.updated_at = _now()
            if await self._cas_persist(task, expected_version):
                logger.warning("Task {} re-queued after dispatch was rejected", task_id)
                await self._emit("task_transitioned", task)
                return task
        return await self.get(task_id)

    async def mark_terminal(
        self, task_id: str, status: TaskStatus, *, result: str = "", error: str = "",
        expected_attempt_id: str = "",
    ) -> TaskRecord | None:
        """Idempotently drive a dispatched task to a terminal state after its turn
        finishes. If the agent already completed it via the task tool (now in a
        terminal state), this is a no-op — the writeback must not resurrect or
        double-transition. Automatic completion commits the result and terminal
        state together (mirrors TaskTool.complete)."""
        task = await self.get(task_id)
        if not task or task.status in TERMINAL_TASK_STATUSES:
            return task
        if expected_attempt_id and task.attempt_id != expected_attempt_id:
            return task
        try:
            return await self.transition(task_id, status, result=result, error=error,
                                         expected_attempt_id=expected_attempt_id, complete_running=True)
        except ValueError as e:
            logger.debug("Task {} terminal writeback skipped: {}", task_id, e)
            return await self.get(task_id)

    def add_terminal_listener(self, listener: TerminalListener) -> None:
        """Register an async callback fired after a task reaches a terminal state.
        The dispatcher uses this to release the concurrency semaphore only once the
        whole turn (not merely the publish) is done — see decision (d)."""
        self._terminal_listeners.append(listener)

    async def _fire_terminal(self, task_id: str, status: TaskStatus) -> None:
        """Notify terminal listeners. Best-effort: a broken listener must never
        fail the state change that already persisted."""
        for listener in list(self._terminal_listeners):
            try:
                await listener(task_id, status)
            except Exception as e:
                logger.debug("Terminal listener failed for task {}: {}", task_id, e)

    async def update(self, task_id: str, *, expected_inbound_event_id: str = "", **fields: Any) -> TaskRecord:
        for _ in range(3):
            task = await self.get(task_id)
            if not task:
                raise ValueError(f"Task '{task_id}' not found")
            if expected_inbound_event_id and task.metadata.get("_interrupt_event_id") != expected_inbound_event_id:
                raise ValueError("Task execution attempt is no longer current")
            expected_version = task.version
            for key in ("title", "description", "priority", "labels", "assignee", "blocked_reason", "review_summary"):
                if key in fields:
                    setattr(task, key, fields[key])
            if "metadata" in fields:
                incoming = fields["metadata"]
                if not isinstance(incoming, dict):
                    raise ValueError("metadata must be an object")
                task.metadata = {**task.metadata, **incoming}
            task.updated_at = _now()
            if await self._cas_persist(task, expected_version):
                await self._emit("task_updated", task)
                return task
        raise TaskCASConflict(f"Task '{task_id}' update lost CAS after retries")

    async def list_by_status(self, status: TaskStatus | None = None) -> list[TaskRecord]:
        rows = await self._storage.list_tasks(status=status.value if status else None)
        return [TaskRecord.from_dict(r) for r in rows]

    async def list_dispatchable(self, limit: int, *, workflow_engine: Any = None) -> list[TaskRecord]:
        if limit < 1:
            return []
        query = getattr(self._storage, "list_dispatchable_tasks", None)
        now_ms = _now_ms()
        if query is not None:
            rows = await query(limit, check_workflows=workflow_engine is not None, now_ms=now_ms)
            return [TaskRecord.from_dict(row) for row in rows]
        tasks = await self.list_by_status(TaskStatus.QUEUED)
        eligible = []
        for task in sorted(tasks, key=lambda task: (-task.priority, task.created_at, task.id)):
            if task.dispatch_after_ms > now_ms:
                continue
            if task.workflow_id and workflow_engine is not None:
                workflow = await workflow_engine.get(task.workflow_id)
                if workflow is None or workflow.status != WorkflowStatus.RUNNING:
                    continue
            eligible.append(task)
            if len(eligible) == limit:
                break
        return eligible

    async def list_by_workflow(self, workflow_id: str) -> list[TaskRecord]:
        rows = await self._storage.list_tasks(workflow_id=workflow_id)
        return [TaskRecord.from_dict(r) for r in rows]

    async def list_by_filters(
        self,
        status: str | None = None,
        assignee: str | None = None,
        label: str | None = None,
        board_id: str | None = None,
    ) -> list[TaskRecord]:
        rows = await self._storage.list_tasks(
            status=status, board_id=board_id, assignee=assignee, label=label
        )
        return [TaskRecord.from_dict(r) for r in rows]
