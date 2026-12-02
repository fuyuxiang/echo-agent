# tests/test_task_dispatcher.py
"""Tests for TaskDispatcher: queued tasks get dispatched to the agent via the bus,
moved to running, and stamped with a running context for later interrupt."""
import asyncio

import pytest

from echo_agent.agent.interrupt_manager import InterruptManager
from echo_agent.storage.sqlite import SQLiteBackend
from echo_agent.tasks.dispatcher import TaskDispatcher, render_task_prompt
from echo_agent.tasks.manager import TaskManager
from echo_agent.tasks.models import TaskStatus, WorkflowStatus


class FakeStorage:
    """Minimal in-memory task store so the real TaskManager logic runs."""

    def __init__(self):
        self._tasks: dict[str, dict] = {}

    async def store_task(self, task_id, data):
        self._tasks[task_id] = data

    async def load_task(self, task_id):
        return self._tasks.get(task_id)

    async def list_tasks(self, workflow_id=None, status=None, board_id=None,
                         assignee=None, label=None):
        rows = list(self._tasks.values())
        if status:
            rows = [r for r in rows if r.get("status") == status]
        return rows


class FakeBus:
    def __init__(self, accept=True):
        self.accept = accept
        self.published = []

    async def publish_inbound(self, event):
        self.published.append(event)
        return self.accept


@pytest.mark.asyncio
async def test_backlog_dispatches_in_priority_order_using_current_task_details(tmp_path):
    storage = SQLiteBackend(tmp_path / "runtime.db")
    await storage.initialize()
    manager = TaskManager(storage)
    published = asyncio.Queue()

    class Bus:
        async def publish_inbound(self, event):
            published.put_nowait(event)
            return True

    dispatcher = TaskDispatcher(Bus(), manager, max_concurrent=1, poll_interval_sec=60,
                                stop_grace_sec=0, workflow_engine=object())
    manager.add_terminal_listener(dispatcher._on_task_terminal)
    try:
        await storage.store_workflow("paused", {"status": WorkflowStatus.WAITING.value})
        tasks = []
        for title, priority, workflow in (
            ("paused", 9, "paused"), ("first", 8, ""), ("second", 8, ""), ("low", 1, ""),
        ):
            task = await manager.create(title, priority=priority, workflow_id=workflow)
            await manager.transition(task.id, TaskStatus.QUEUED)
            tasks.append(task)

        await dispatcher.start()
        first = await asyncio.wait_for(published.get(), 2)
        assert first.chat_id == tasks[1].id
        assert len(dispatcher._dispatch_tasks) == 1

        stale = await manager.get(tasks[2].id)
        await manager.update(tasks[2].id, description="updated while queued")
        await manager.mark_terminal(tasks[1].id, TaskStatus.SUCCESS)
        second = await asyncio.wait_for(published.get(), 2)
        assert second.chat_id == stale.id
        assert "updated while queued" in second.text
        assert second.metadata["task_attempt_id"]

        # Another claim against the queued snapshot cannot requeue this attempt.
        await TaskDispatcher(Bus(), manager, owner_id="competing")._dispatch(stale)
        assert published.empty()
        await manager.requeue_dispatch_failed(stale.id, expected_attempt_id="older-attempt")
        assert (await manager.get(stale.id)).attempt_id == second.metadata["task_attempt_id"]
        assert (await manager.get(tasks[0].id)).status is TaskStatus.QUEUED
    finally:
        await dispatcher.stop()
        await storage.close()


@pytest.mark.asyncio
async def test_running_notification_can_cancel_before_bus_publish(tmp_path):
    storage = SQLiteBackend(tmp_path / "runtime.db")
    await storage.initialize()
    manager = TaskManager(storage)
    bus = FakeBus()
    interrupts = InterruptManager()
    dispatcher = TaskDispatcher(bus, manager, interrupt_manager=interrupts)
    try:
        task = await manager.create("cancel on claim")
        queued = await manager.transition(task.id, TaskStatus.QUEUED)

        async def cancel_when_running(_event, record):
            if record["status"] == "running":
                assert record["attempt_id"] and record["metadata"]["_interrupt_event_id"]
                assert record["session_id"] == f"task:{task.id}"
                await manager.cancel(task.id)

        manager.set_event_sink(cancel_when_running)
        await dispatcher._dispatch(queued)
        assert not bus.published
        assert (await manager.get(task.id)).status is TaskStatus.CANCELLED
        assert not interrupts._admitted
    finally:
        await storage.close()


@pytest.mark.asyncio
async def test_dispatch_queued_task_publishes_and_marks_running():
    storage = FakeStorage()
    manager = TaskManager(storage)
    bus = FakeBus()
    task = await manager.create(title="do the thing", description="details")
    await manager.transition(task.id, TaskStatus.QUEUED)

    dispatcher = TaskDispatcher(bus, manager)
    await dispatcher._scan_once()
    await asyncio.sleep(0)  # let the dispatch task run

    assert len(bus.published) == 1
    event = bus.published[0]
    assert event.metadata["task_id"] == task.id
    assert event.session_key == f"task:{task.id}"
    assert event.unattended is True
    assert event.cron_authorized is False  # board tasks must not bypass approval

    reloaded = await manager.get(task.id)
    assert reloaded.status == TaskStatus.RUNNING
    assert reloaded.session_id == f"task:{task.id}"
    assert reloaded.metadata["_interrupt_event_id"] == event.event_id


@pytest.mark.asyncio
async def test_pending_task_is_not_dispatched():
    storage = FakeStorage()
    manager = TaskManager(storage)
    bus = FakeBus()
    await manager.create(title="stays in inbox")  # pending, never queued

    dispatcher = TaskDispatcher(bus, manager)
    await dispatcher._scan_once()
    await asyncio.sleep(0)

    assert bus.published == []


@pytest.mark.asyncio
async def test_running_task_not_redispatched_on_second_scan():
    storage = FakeStorage()
    manager = TaskManager(storage)
    bus = FakeBus()
    task = await manager.create(title="once")
    await manager.transition(task.id, TaskStatus.QUEUED)

    dispatcher = TaskDispatcher(bus, manager)
    await dispatcher._scan_once()
    await asyncio.sleep(0)
    # Now running (not queued) — a second scan finds nothing to dispatch.
    await dispatcher._scan_once()
    await asyncio.sleep(0)

    assert len(bus.published) == 1


@pytest.mark.asyncio
async def test_dispatch_rejected_by_bus_requeues_task(monkeypatch):
    """If the bus rejects the publish, the task the dispatcher optimistically
    flipped to RUNNING must roll back to QUEUED so a later scan re-picks it —
    otherwise it is stuck at RUNNING forever with no turn to ever close it."""
    storage = FakeStorage()
    manager = TaskManager(storage)
    bus = FakeBus(accept=False)
    now = 1000
    monkeypatch.setattr("echo_agent.tasks.manager._now_ms", lambda: now)
    task = await manager.create(title="rejected")
    await manager.transition(task.id, TaskStatus.QUEUED)

    dispatcher = TaskDispatcher(bus, manager)
    await dispatcher._scan_once()
    await asyncio.sleep(0)

    assert len(bus.published) == 1  # attempted once
    reloaded = await manager.get(task.id)
    assert reloaded.status == TaskStatus.QUEUED  # rolled back, not stuck at RUNNING
    assert reloaded.started_at == ""
    assert reloaded.dispatch_after_ms > now

    bus.accept = True
    await dispatcher._scan_once()
    await asyncio.sleep(0)
    assert len(bus.published) == 1

    now = reloaded.dispatch_after_ms
    await dispatcher._scan_once()
    await asyncio.sleep(0)
    assert len(bus.published) == 2
    assert (await manager.get(task.id)).status == TaskStatus.RUNNING


@pytest.mark.asyncio
@pytest.mark.parametrize("malformed", [True, False])
async def test_failed_queue_head_releases_the_slot_for_normal_work(tmp_path, monkeypatch, malformed):
    storage = SQLiteBackend(tmp_path / "runtime.db")
    await storage.initialize()
    manager = TaskManager(storage)
    now = 1000
    monkeypatch.setattr("echo_agent.tasks.manager._now_ms", lambda: now)
    admitted = asyncio.Queue()
    metadata = {"_clarification_response": {
        "answer": "One",
        "question": {"question": "Which option?", "id": "question", "options": 7},
    }} if malformed else {}
    high = await manager.create("High priority", priority=9, metadata=metadata)
    low = await manager.create("Normal task", priority=5)
    for task in (high, low):
        await manager.transition(task.id, TaskStatus.QUEUED)
    sent = []

    class Bus:
        async def publish_inbound(self, event):
            sent.append(event.chat_id)
            if not malformed and sent == [high.id]:
                return False
            admitted.put_nowait(event.chat_id)
            return True

    dispatcher = TaskDispatcher(Bus(), manager, max_concurrent=1,
                                poll_interval_sec=60 if malformed else 0.02, stop_grace_sec=0)
    manager.add_terminal_listener(dispatcher._on_task_terminal)
    try:
        await dispatcher.start()
        assert await asyncio.wait_for(admitted.get(), 3) == low.id
        current = await manager.get(high.id)
        if malformed:
            assert high.id not in sent
            assert current.status == TaskStatus.FAILED
            assert "clarification" in current.error
            await manager.retry(high.id)
        else:
            assert current.status == TaskStatus.QUEUED
            assert current.dispatch_after_ms > now
            assert not await manager.list_dispatchable(1)
            now = current.dispatch_after_ms
        await manager.mark_terminal(low.id, TaskStatus.SUCCESS)
        assert await asyncio.wait_for(admitted.get(), 3) == high.id
        assert (await manager.get(high.id)).dispatch_after_ms == 0
    finally:
        await dispatcher.stop()
        await storage.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("conflict", [False, True], ids=["write-error", "cas-conflict"])
async def test_rejected_attempt_returns_to_queue_after_storage_recovers(tmp_path, monkeypatch, conflict):
    storage = SQLiteBackend(tmp_path / "runtime.db")
    await storage.initialize()
    manager = TaskManager(storage)
    now = 1000
    monkeypatch.setattr("echo_agent.tasks.manager._now_ms", lambda: now)
    high = await manager.create("Rejected task", priority=9)
    low = await manager.create("Other task", priority=5)
    for task in (high, low):
        await manager.transition(task.id, TaskStatus.QUEUED)

    restored = asyncio.Event()
    requeued = asyncio.Queue()
    persist = storage.cas_store_task

    async def fail_rollback(task_id, record, expected_version):
        if task_id == high.id and record["status"] == "queued" and not restored.is_set():
            if conflict:
                return False
            raise OSError("storage temporarily unavailable")
        return await persist(task_id, record, expected_version)

    async def observe_task(_kind, record):
        if record["id"] == high.id and record["status"] == "queued":
            requeued.put_nowait(record)

    monkeypatch.setattr(storage, "cas_store_task", fail_rollback)
    manager.set_event_sink(observe_task)
    published = asyncio.Queue()
    rejected_attempts = []

    class Bus:
        async def publish_inbound(self, event):
            if event.chat_id == high.id and not rejected_attempts:
                rejected_attempts.append(event.metadata["task_attempt_id"])
                return False
            published.put_nowait(event)
            return True

    dispatcher = TaskDispatcher(
        Bus(), manager, max_concurrent=1, poll_interval_sec=0.02, stop_grace_sec=0,
    )
    manager.add_terminal_listener(dispatcher._on_task_terminal)
    try:
        await dispatcher.start()
        assert (await asyncio.wait_for(published.get(), 3)).chat_id == low.id
        assert (await manager.get(high.id)).status is TaskStatus.RUNNING
        restored.set()
        reclaimed = await asyncio.wait_for(requeued.get(), 3)
        assert reclaimed["attempt_id"] == ""
        assert reclaimed["dispatch_after_ms"] > now
        assert (await manager.get(low.id)).status is TaskStatus.RUNNING
        assert published.empty()

        now = reclaimed["dispatch_after_ms"]
        await manager.mark_terminal(low.id, TaskStatus.SUCCESS)
        resumed = await asyncio.wait_for(published.get(), 3)
        assert resumed.chat_id == high.id
        assert resumed.metadata["task_attempt_id"] not in rejected_attempts
        assert not dispatcher._pending_requeues
    finally:
        await dispatcher.stop()
        await storage.close()


@pytest.mark.asyncio
async def test_requeue_dispatch_failed_noop_when_not_running():
    """Only a RUNNING task (the optimistic pre-publish flip) may roll back. A task
    that a real turn already moved on from must be left alone."""
    storage = FakeStorage()
    manager = TaskManager(storage)
    task = await manager.create(title="t")
    await manager.transition(task.id, TaskStatus.QUEUED)
    await manager.transition(task.id, TaskStatus.RUNNING)
    await manager.transition(task.id, TaskStatus.REVIEW)

    result = await manager.requeue_dispatch_failed(task.id)
    assert result.status == TaskStatus.REVIEW  # untouched


@pytest.mark.asyncio
async def test_render_task_prompt_includes_id_and_title():
    storage = FakeStorage()
    manager = TaskManager(storage)
    task = await manager.create(title="标题", description="描述")
    prompt = render_task_prompt(task)
    assert task.id in prompt
    assert "标题" in prompt
    assert "描述" in prompt


@pytest.mark.asyncio
async def test_mark_terminal_idempotent_on_already_terminal():
    """Writeback must not resurrect a task the agent already cancelled/completed."""
    storage = FakeStorage()
    manager = TaskManager(storage)
    task = await manager.create(title="t")
    await manager.transition(task.id, TaskStatus.QUEUED)
    await manager.transition(task.id, TaskStatus.RUNNING)
    await manager.transition(task.id, TaskStatus.CANCELLED)

    # A late "success" writeback should be a no-op, not raise.
    result = await manager.mark_terminal(task.id, TaskStatus.SUCCESS)
    assert result.status == TaskStatus.CANCELLED


@pytest.mark.asyncio
async def test_mark_terminal_running_to_success_via_review():
    storage = FakeStorage()
    manager = TaskManager(storage)
    task = await manager.create(title="t")
    await manager.transition(task.id, TaskStatus.QUEUED)
    await manager.transition(task.id, TaskStatus.RUNNING)

    result = await manager.mark_terminal(task.id, TaskStatus.SUCCESS, result="done")
    assert result.status == TaskStatus.SUCCESS
    assert result.result == "done"


@pytest.mark.asyncio
async def test_event_sink_receives_task_changes():
    """Every task change emits a typed event to the wired sink so the dashboard
    can push real-time updates. create → task_created; transitions/retry/requeue
    → task_transitioned; update → task_updated."""
    storage = FakeStorage()
    manager = TaskManager(storage)
    events: list[tuple[str, str]] = []

    async def sink(event_type, payload):
        events.append((event_type, payload["status"]))

    manager.set_event_sink(sink)

    task = await manager.create(title="t")
    await manager.transition(task.id, TaskStatus.QUEUED)
    await manager.transition(task.id, TaskStatus.RUNNING)
    await manager.update(task.id, title="renamed")
    await manager.mark_terminal(task.id, TaskStatus.FAILED, error="x")

    assert ("task_created", "pending") in events
    assert ("task_transitioned", "queued") in events
    assert ("task_transitioned", "running") in events
    assert ("task_updated", "running") in events
    assert ("task_transitioned", "failed") in events


@pytest.mark.asyncio
async def test_event_sink_failure_does_not_break_operation():
    """A broken/slow subscriber must never fail the task operation that already
    persisted."""
    storage = FakeStorage()
    manager = TaskManager(storage)

    async def bad_sink(event_type, payload):
        raise RuntimeError("subscriber down")

    manager.set_event_sink(bad_sink)

    task = await manager.create(title="t")  # must not raise
    assert (await manager.get(task.id)).status == TaskStatus.PENDING


class _FakeStorage:
    def __init__(self):
        self._tasks: dict[str, dict] = {}

    async def store_task(self, task_id, data):
        self._tasks[task_id] = data

    async def load_task(self, task_id):
        return self._tasks.get(task_id)

    async def list_tasks(self, workflow_id=None, status=None, board_id=None, assignee=None, label=None):
        rows = list(self._tasks.values())
        if status:
            rows = [r for r in rows if r.get("status") == status]
        return rows


class _FakeBus:
    def __init__(self, accept=True):
        self.accept = accept
        self.published = []

    async def publish_inbound(self, event):
        self.published.append(event)
        return self.accept


@pytest.mark.asyncio
async def test_exception_between_transition_and_publish_requeues():
    """缺口(a):不止 publish 拒绝,transition 后 publish 前任何异常都要回 QUEUED。"""
    storage = _FakeStorage()
    manager = TaskManager(storage)
    bus = _FakeBus()
    task = await manager.create(title="boom")
    await manager.transition(task.id, TaskStatus.QUEUED)

    async def _raise(event):
        raise RuntimeError("publish blew up")

    bus.publish_inbound = _raise
    dispatcher = TaskDispatcher(bus, manager, owner_id="inst-1")
    await dispatcher._dispatch(task)

    assert (await manager.get(task.id)).status == TaskStatus.QUEUED


@pytest.mark.asyncio
async def test_semaphore_released_only_after_terminal():
    """缺口(d):publish 成功后信号量不释放,直到任务进终态。"""
    storage = _FakeStorage()
    manager = TaskManager(storage)
    bus = _FakeBus()
    task = await manager.create(title="holds slot")
    await manager.transition(task.id, TaskStatus.QUEUED)

    dispatcher = TaskDispatcher(bus, manager, owner_id="inst-1", max_concurrent=1, lease_ttl_ms=60000)
    manager.add_terminal_listener(dispatcher._on_task_terminal)

    d_task = asyncio.create_task(dispatcher._dispatch(task))
    await asyncio.sleep(0.05)
    # 已 publish 但信号量仍被占:另一个 acquire 拿不到。
    assert dispatcher._sem.locked()
    assert len(bus.published) == 1

    # 任务进终态后,信号量应被释放,_dispatch 收尾。
    # (_dispatch 已把任务置 RUNNING,这里直接推入终态即可。)
    await manager.transition(task.id, TaskStatus.CANCELLED)
    await asyncio.wait_for(d_task, timeout=1.0)
    assert not dispatcher._sem.locked()


@pytest.mark.asyncio
async def test_long_turn_past_lease_does_not_release_slot_early():
    """缺口(d) 回归:回合运行时间超过 lease_ttl_ms,但任务仍是本实例持有的
    RUNNING,信号量不得提前释放——旧实现固定 lease_ttl_ms 到点放槽,会令并发
    静默超过 max_concurrent。"""
    storage = _FakeStorage()
    manager = TaskManager(storage)
    bus = _FakeBus()
    task = await manager.create(title="long turn")
    await manager.transition(task.id, TaskStatus.QUEUED)

    # Short lease + short poll cadence so the test crosses several renew
    # intervals AND the old fixed lease_ttl_ms timeout within a fraction of a
    # second.
    dispatcher = TaskDispatcher(
        bus, manager, owner_id="inst-1", max_concurrent=1,
        lease_ttl_ms=100, renew_interval_sec=0.05,
    )
    manager.add_terminal_listener(dispatcher._on_task_terminal)

    d_task = asyncio.create_task(dispatcher._dispatch(task))
    # Wait well past lease_ttl_ms/1000 (0.1s) and multiple renew intervals.
    await asyncio.sleep(0.35)
    # Task never left RUNNING and is still ours → slot MUST still be held.
    assert dispatcher._sem.locked()
    assert (await manager.get(task.id)).status == TaskStatus.RUNNING

    # Reaching terminal finally releases the slot and lets _dispatch return.
    await manager.transition(task.id, TaskStatus.CANCELLED)
    await asyncio.wait_for(d_task, timeout=1.0)
    assert not dispatcher._sem.locked()


@pytest.mark.asyncio
async def test_stop_waits_for_inflight_then_times_out():
    """缺口(b)(c):在途 dispatch task 被强引用,stop 带超时等待,超时 cancel。"""
    storage = _FakeStorage()
    manager = TaskManager(storage)
    bus = _FakeBus()
    task = await manager.create(title="inflight")
    await manager.transition(task.id, TaskStatus.QUEUED)

    dispatcher = TaskDispatcher(bus, manager, owner_id="inst-1", max_concurrent=1,
                                lease_ttl_ms=60000, stop_grace_sec=0.2)
    manager.add_terminal_listener(dispatcher._on_task_terminal)
    await dispatcher._scan_once()
    await asyncio.sleep(0.05)
    assert dispatcher._dispatch_tasks  # 被强引用,未被 GC

    # 任务永不进终态 → stop 等 grace 后 cancel 在途,不挂死。
    await dispatcher.stop()
    assert all(t.done() for t in dispatcher._dispatch_tasks) or not dispatcher._dispatch_tasks
