"""Scheduler run identity spans enqueue, execution, and terminal writeback."""

import asyncio
import time

import pytest

from echo_agent.bus.events import EventType, InboundEvent
from echo_agent.bus.queue import MessageBus
from echo_agent.scheduler.delivery import build_scheduled_job_handler
from echo_agent.scheduler.service import JobStatus, ScheduledJob, Scheduler, TriggerKind


@pytest.mark.asyncio
async def test_queued_run_prevents_manual_and_timer_overlap(tmp_path):
    bus = MessageBus()
    scheduler = Scheduler(tmp_path / "scheduler.json", on_job=build_scheduled_job_handler(bus))
    job = scheduler.add_job(ScheduledJob(id="slow", interval_ms=1, payload={"command": "work"}))
    assert await scheduler.trigger_job(job.id)
    assert not await scheduler.trigger_job(job.id)
    assert job.run_count == 1
    event = await bus._inbound_queue.get()
    assert event.metadata["run_id"] == scheduler.get_run_history(job.id)[0]["run_id"]


@pytest.mark.asyncio
async def test_old_run_outcome_cannot_change_new_run(tmp_path):
    scheduler = Scheduler(tmp_path / "scheduler.json", on_job=build_scheduled_job_handler(MessageBus()))
    job = scheduler.add_job(ScheduledJob(id="job", interval_ms=1, payload={"command": "work"}))
    await scheduler.trigger_job(job.id)
    first = scheduler.get_run_history(job.id)[0]["run_id"]
    await scheduler.record_run_outcome(job.id, "completed", run_id=first)
    await scheduler.trigger_job(job.id)
    second = scheduler.get_run_history(job.id)[0]["run_id"]
    await scheduler.record_run_outcome(job.id, "error", "late old failure", run_id=first)
    assert job.last_status == "queued"
    assert job.last_error == ""
    history = scheduler.get_run_history(job.id)
    assert [(h["run_id"], h["status"]) for h in history] == [(second, "queued"), (first, "completed")]


@pytest.mark.asyncio
async def test_fast_completion_before_enqueue_handler_returns_is_not_lost(tmp_path):
    async def handler(job):
        await scheduler.record_run_outcome(job.id, "completed", run_id=job.run_id)
        return "queued"

    scheduler = Scheduler(tmp_path / "scheduler.json", on_job=handler)
    job = scheduler.add_job(ScheduledJob(id="fast", interval_ms=1))
    await scheduler.trigger_job(job.id)
    assert job.last_status == "completed"
    assert scheduler.get_run_history(job.id)[0]["status"] == "completed"


@pytest.mark.asyncio
async def test_restart_records_queued_run_as_interrupted_without_reexecuting(tmp_path):
    store = tmp_path / "scheduler.json"
    scheduler = Scheduler(store, on_job=build_scheduled_job_handler(MessageBus()))
    job = scheduler.add_job(ScheduledJob(id="lost", interval_ms=600_000, payload={"command": "work"}))
    await scheduler.trigger_job(job.id)
    restored = Scheduler(store)
    await restored.start()
    try:
        history = restored.get_run_history(job.id)
        assert history[0]["status"] == "interrupted"
        assert history[0]["completed_ts"] is not None
        assert restored.get_job(job.id).run_count == 1
        assert not restored.get_job(job.id).active_run_id
    finally:
        await restored.stop()


@pytest.mark.asyncio
async def test_once_restart_after_dispatch_checkpoint_does_not_submit_again(tmp_path):
    persisted = asyncio.Event()
    release = asyncio.Event()
    restored_calls = []

    async def dispatch(job):
        persisted.set()
        await release.wait()
        return "queued"

    async def restored_dispatch(job):
        restored_calls.append(job.run_id)
        return "queued"

    store = tmp_path / "scheduler.json"
    original = Scheduler(store, on_job=dispatch)
    job = original.add_job(ScheduledJob(id="once", trigger=TriggerKind.ONCE, at_ms=1))
    dispatch_task = asyncio.create_task(original.trigger_job(job.id))
    await asyncio.wait_for(persisted.wait(), 2)
    # Copy the on-disk dispatch checkpoint as if the original process died here.
    recovered_store = tmp_path / "recovered.json"
    recovered_store.write_bytes(store.read_bytes())
    release.set()
    await dispatch_task

    restored = Scheduler(recovered_store, on_job=restored_dispatch)
    await restored.start()
    try:
        recovered = restored.get_job(job.id)
        assert recovered.status == JobStatus.COMPLETED
        assert recovered.next_run_ms is None
        assert restored.get_run_history(job.id)[0]["status"] == "interrupted"
        assert not await restored.trigger_job(job.id)
        assert restored_calls == []
    finally:
        await restored.stop()


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["pause", "pause_and_resume", "remove"])
async def test_job_stopped_during_dispatch_checkpoint_is_not_submitted(tmp_path, monkeypatch, operation):
    bus = MessageBus()
    scheduler = Scheduler(tmp_path / "scheduler.json", on_job=build_scheduled_job_handler(bus))
    job = scheduler.add_job(ScheduledJob(id="job", interval_ms=60_000, payload={"command": "work"}))
    persisted = asyncio.Event()
    release = asyncio.Event()
    save = scheduler._save_async

    async def save_then_wait():
        await save()
        persisted.set()
        await release.wait()

    monkeypatch.setattr(scheduler, "_save_async", save_then_wait)
    dispatch_task = asyncio.create_task(scheduler.trigger_job(job.id))
    try:
        await asyncio.wait_for(persisted.wait(), 2)
        if operation != "remove":
            scheduler.update_job(job.id, enabled=False)
            if operation == "pause_and_resume":
                scheduler.update_job(job.id, enabled=True)
        else:
            scheduler.remove_job(job.id)
    finally:
        release.set()
        admitted = await dispatch_task
    assert not admitted
    assert bus.pending_inbound == 0
    if operation != "remove":
        assert scheduler.get_run_history(job.id)[0]["status"] == "skipped"
        assert not job.active_run_id


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["pause", "pause_and_resume", "remove"])
async def test_job_stopped_while_waiting_for_bus_capacity_is_not_submitted(tmp_path, monkeypatch, operation):
    bus = MessageBus(max_queue_size=1)
    scheduler = Scheduler(tmp_path / "scheduler.json", on_job=build_scheduled_job_handler(bus))
    job = scheduler.add_job(ScheduledJob(id="job", interval_ms=60_000, payload={"command": "work"}))
    original_event = InboundEvent(event_type=EventType.MESSAGE)
    assert await bus.publish_inbound(original_event)
    waiting_to_enqueue = asyncio.Event()
    put_if = bus._inbound_queue.put_if

    async def observe_put(event, admit):
        waiting_to_enqueue.set()
        return await put_if(event, admit)

    monkeypatch.setattr(bus._inbound_queue, "put_if", observe_put)
    dispatch_task = asyncio.create_task(scheduler.trigger_job(job.id))
    try:
        await asyncio.wait_for(waiting_to_enqueue.wait(), 2)
        if operation == "remove":
            scheduler.remove_job(job.id)
        else:
            scheduler.update_job(job.id, enabled=False)
            if operation == "pause_and_resume":
                scheduler.update_job(job.id, enabled=True)
    finally:
        assert bus._inbound_queue.get_nowait() is original_event
        admitted = await asyncio.wait_for(dispatch_task, 2)

    assert not admitted
    assert bus.pending_inbound == 0
    assert not job.active_run_id
    if operation == "remove":
        assert scheduler.get_job(job.id) is None
    else:
        run = scheduler.get_run_history(job.id)[0]
        assert (run["status"], run["submission_status"]) == ("skipped", "not_submitted")
        if operation == "pause_and_resume":
            assert await scheduler.trigger_job(job.id)
            assert bus._inbound_queue.get_nowait().event_type == EventType.CRON


@pytest.mark.asyncio
@pytest.mark.parametrize("legacy_history", [False, True])
async def test_restart_keeps_one_time_reminder_cancelled_before_dispatch(tmp_path, monkeypatch, legacy_history):
    store = tmp_path / "scheduler.json"
    submitted = []

    async def deliver(snapshot):
        submitted.append(snapshot.run_id)
        return "completed"

    scheduler = Scheduler(store, on_job=deliver)
    at_ms = int(time.time() * 1000) + 60_000
    job = scheduler.add_job(ScheduledJob(
        id="once", trigger=TriggerKind.ONCE, at_ms=at_ms,
        payload={"delivery_mode": "reminder", "delivery_text": "Later", "command": "Later"},
    ))
    saved = asyncio.Event()
    release = asyncio.Event()
    save = scheduler._save_async

    async def save_then_wait():
        await save()
        saved.set()
        await release.wait()

    monkeypatch.setattr(scheduler, "_save_async", save_then_wait)
    dispatch_task = asyncio.create_task(scheduler.trigger_job(job.id))
    try:
        await asyncio.wait_for(saved.wait(), 2)
        scheduler.update_job(job.id, enabled=False)
        scheduler.update_job(job.id, enabled=True)
    finally:
        release.set()
        admitted = await asyncio.wait_for(dispatch_task, 2)
    assert not admitted
    cancelled_run = job.run_history[-1]
    assert cancelled_run["status"] == "delivery_cancelled"
    if legacy_history:
        cancelled_run.pop("submission_status")
        scheduler.save_state()

    restored = Scheduler(store, on_job=deliver)
    await restored.start()
    try:
        job = restored.get_job(job.id)
        assert job.status == JobStatus.ACTIVE
        assert job.next_run_ms == at_ms
        assert submitted == []
        assert await restored.trigger_job(job.id)
        assert submitted == [job.run_history[-1]["run_id"]]
        assert submitted != [cancelled_run["run_id"]]
    finally:
        await restored.stop()


@pytest.mark.asyncio
async def test_concurrent_manual_triggers_admit_one_run(tmp_path):
    scheduler = Scheduler(tmp_path / "scheduler.json", on_job=build_scheduled_job_handler(MessageBus()))
    job = scheduler.add_job(ScheduledJob(id="race", interval_ms=1, payload={"command": "work"}))
    results = await asyncio.gather(*(scheduler.trigger_job(job.id) for _ in range(10)))
    assert sum(results) == 1
    assert job.run_count == 1


@pytest.mark.asyncio
async def test_scheduler_capacity_spans_dispatched_turn_not_just_enqueue(tmp_path):
    scheduler = Scheduler(tmp_path / "scheduler.json", on_job=build_scheduled_job_handler(MessageBus()),
                          max_concurrent=1)
    first = scheduler.add_job(ScheduledJob(id="first", interval_ms=1, payload={"command": "work"}))
    second = scheduler.add_job(ScheduledJob(id="second", interval_ms=1, payload={"command": "work"}))
    assert await scheduler.trigger_job(first.id)
    assert not await scheduler.trigger_job(second.id)
    await scheduler.record_run_outcome(first.id, "completed", run_id=first.active_run_id)
    assert await scheduler.trigger_job(second.id)


@pytest.mark.asyncio
async def test_cron_tool_uses_matrix_room_from_live_route(tmp_path):
    from echo_agent.agent.tools.cronjob import CronjobTool
    from echo_agent.tools import ToolExecutionContext

    bus = MessageBus()
    scheduler = Scheduler(tmp_path / "scheduler.json", on_job=build_scheduled_job_handler(bus))
    room = "!room:example.invalid"
    ctx = ToolExecutionContext(session_key=f"matrix:{room}:@alice:example.invalid", channel="matrix", chat_id=room)
    result = await CronjobTool(scheduler).execute({
        "action": "create", "schedule": "0 9 * * *", "command": "Prepare report",
    }, ctx)
    assert result.success
    assert await scheduler.trigger_job(result.metadata["job_id"])
    event = await bus._inbound_queue.get()
    assert (event.channel, event.chat_id, event.session_key) == ("matrix", room, ctx.session_key)


@pytest.mark.asyncio
async def test_real_agent_incomplete_turn_is_not_a_completed_cron_run(tmp_path):
    from tests.test_agent_loop_core import _make_agent_loop, _StubProvider
    from echo_agent.models.provider import LLMResponse

    agent, bus, _ = _make_agent_loop(
        tmp_path, _StubProvider([LLMResponse(content="provider failed", finish_reason="error")]),
    )
    scheduler = Scheduler(tmp_path / "scheduler.json", on_job=build_scheduled_job_handler(bus))
    agent._scheduler = scheduler
    agent._running = True

    async def receive(event):
        return None

    bus.subscribe_outbound_global(receive)
    job = scheduler.add_job(ScheduledJob(id="unfinished", interval_ms=60_000, payload={"command": "work"}))
    await scheduler.trigger_job(job.id)
    await agent._on_inbound(await bus._inbound_queue.get())
    assert job.last_status == "incomplete"
    assert scheduler.get_run_history(job.id)[0]["status"] == "incomplete"
