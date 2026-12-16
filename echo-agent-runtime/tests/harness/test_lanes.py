"""Multi-lane scheduling: isolation, FIFO, priority, backpressure and cancellation."""

from __future__ import annotations

import asyncio

import pytest

from echo_agent.agent.background import BackgroundScheduler, Tier
from echo_agent.bus.events import ContentBlock, EventType, InboundEvent
from echo_agent.bus.queue import MessageBus
from echo_agent.harness.lanes import LaneSaturated, LaneScheduler


@pytest.mark.asyncio
async def test_lanes_isolate_session_cron_subagent_and_maintenance() -> None:
    lanes = LaneScheduler(
        max_queue=8,
        session_concurrency=1,
        cron_concurrency=1,
        subagent_concurrency=2,
        maintenance_concurrency=1,
    )
    started: dict[str, asyncio.Event] = {}
    release = asyncio.Event()

    async def blocking(name: str, gate: asyncio.Event) -> str:
        started.setdefault(name, asyncio.Event()).set()
        await gate.wait()
        return f"{name}-done"

    async def quick(name: str) -> str:
        started.setdefault(name, asyncio.Event()).set()
        return f"{name}-done"

    s1_started = asyncio.Event()
    started["s1"] = s1_started
    s1 = lanes.submit("session:s1", lambda: blocking("s1", release))
    await asyncio.wait_for(s1_started.wait(), timeout=1)

    # Second event for the same session is FIFO-queued behind s1.
    s2 = lanes.submit("session:s1", lambda: quick("s2"))
    await asyncio.sleep(0.05)
    assert not started.get("s2") or not started["s2"].is_set()

    # Cron, subagent and maintenance lanes are not blocked by the session lane.
    cron = await asyncio.wait_for(lanes.submit("cron", lambda: quick("cron")), timeout=1)
    sub = await asyncio.wait_for(lanes.submit("subagent", lambda: quick("sub")), timeout=1)
    maint = await asyncio.wait_for(lanes.submit("maintenance", lambda: quick("maint")), timeout=1)
    assert (cron, sub, maint) == ("cron-done", "sub-done", "maint-done")

    release.set()
    assert await asyncio.wait_for(s1, timeout=1) == "s1-done"
    assert await asyncio.wait_for(s2, timeout=1) == "s2-done"
    stats = lanes.stats()["lanes"]
    assert stats["session:s1"]["completed"] == 2
    assert stats["cron"]["completed"] == 1
    assert stats["subagent"]["completed"] == 1
    assert stats["maintenance"]["completed"] == 1
    await lanes.close()


@pytest.mark.asyncio
async def test_lane_priority_orders_waiting_jobs() -> None:
    lanes = LaneScheduler(max_queue=8, session_concurrency=1)
    blocker = asyncio.Event()
    started = asyncio.Event()
    order: list[str] = []

    async def hold() -> None:
        started.set()
        await blocker.wait()

    async def record(name: str) -> None:
        order.append(name)

    first = lanes.submit("session:s", hold)
    await asyncio.wait_for(started.wait(), timeout=1)
    low = lanes.submit("session:s", lambda: record("low"), priority=1)
    high = lanes.submit("session:s", lambda: record("high"), priority=100)
    mid = lanes.submit("session:s", lambda: record("mid"), priority=50)
    blocker.set()
    await asyncio.gather(first, low, high, mid)
    # Highest priority first; equal priorities stay FIFO.
    assert order == ["high", "mid", "low"]
    await lanes.close()


@pytest.mark.asyncio
async def test_lane_backpressure_rejects_when_queue_full() -> None:
    lanes = LaneScheduler(max_queue=1, session_concurrency=1)
    blocker = asyncio.Event()
    started = asyncio.Event()

    async def hold() -> None:
        started.set()
        await blocker.wait()

    running = lanes.submit("session:s", hold)
    await asyncio.wait_for(started.wait(), timeout=1)
    queued = lanes.submit("session:s", lambda: asyncio.sleep(0))
    await asyncio.sleep(0.02)
    with pytest.raises(LaneSaturated):
        lanes.submit("session:s", lambda: asyncio.sleep(0))
    stats = lanes.stats()["lanes"]["session:s"]
    assert stats["rejected"] == 1
    blocker.set()
    await asyncio.gather(running, queued)
    # Space frees up after the queue drains.
    after = await asyncio.wait_for(lanes.submit("session:s", lambda: asyncio.sleep(0, result="ok")), 1)
    assert after == "ok"
    await lanes.close()


@pytest.mark.asyncio
async def test_cancel_single_lane_does_not_affect_other_lanes() -> None:
    lanes = LaneScheduler(max_queue=8, session_concurrency=2, cron_concurrency=1, subagent_concurrency=2)
    cron_started = asyncio.Event()
    session_started = asyncio.Event()
    subagent_started = asyncio.Event()
    finish = asyncio.Event()

    async def cron_job() -> None:
        cron_started.set()
        await asyncio.sleep(60)

    async def sibling(name: str, started_evt: asyncio.Event) -> str:
        started_evt.set()
        await finish.wait()
        return f"{name}-ok"

    cron_task = lanes.submit("cron", cron_job)
    session_task = lanes.submit("session:s1", lambda: sibling("session", session_started))
    subagent_task = lanes.submit("subagent", lambda: sibling("subagent", subagent_started))
    await asyncio.wait_for(
        asyncio.gather(cron_started.wait(), session_started.wait(), subagent_started.wait()),
        timeout=1,
    )

    cancelled = await lanes.cancel_lane("cron")
    assert cancelled >= 1
    with pytest.raises(asyncio.CancelledError):
        await cron_task
    assert not session_task.done()
    assert not subagent_task.done()

    finish.set()
    assert await asyncio.wait_for(session_task, timeout=1) == "session-ok"
    assert await asyncio.wait_for(subagent_task, timeout=1) == "subagent-ok"
    stats = lanes.stats()["lanes"]
    assert stats["cron"]["completed"] == 0
    assert stats["session:s1"]["completed"] == 1
    assert stats["subagent"]["completed"] == 1
    await lanes.close()


@pytest.mark.asyncio
async def test_background_scheduler_routes_maintenance_lane() -> None:
    lanes = LaneScheduler(max_queue=8, maintenance_concurrency=1)
    bg = BackgroundScheduler(4)
    bg.set_lane_scheduler(lanes, lane="maintenance")
    done = asyncio.Event()

    async def work() -> None:
        done.set()

    bg.spawn(work, tier=Tier.DURABLE)
    await asyncio.wait_for(done.wait(), timeout=1)
    await asyncio.sleep(0.02)
    stats = lanes.stats()["lanes"]
    assert stats["maintenance"]["submitted"] >= 1
    await bg.aclose(timeout=1)
    await lanes.close()


@pytest.mark.asyncio
async def test_bus_lane_scheduler_keeps_cron_moving_while_session_blocked() -> None:
    bus = MessageBus(max_queue_size=16, max_concurrency=4)
    lanes = LaneScheduler(max_queue=16, session_concurrency=1, cron_concurrency=1)
    bus.set_lane_scheduler(lanes)
    session_started = asyncio.Event()
    release_session = asyncio.Event()
    cron_seen = asyncio.Event()
    seen: list[str] = []

    async def handler(event: InboundEvent) -> None:
        seen.append(event.text)
        if event.text == "block":
            session_started.set()
            await release_session.wait()
        elif event.text == "tick":
            cron_seen.set()

    bus.subscribe_inbound(handler)
    await bus.start()
    try:
        session_event = InboundEvent.text_message("cli", "u1", "c1", "block")
        await bus.publish_inbound(session_event)
        await asyncio.wait_for(session_started.wait(), timeout=1)

        cron_event = InboundEvent(
            event_type=EventType.CRON,
            channel="cron",
            sender_id="cron",
            chat_id="cron:job1",
            content=[ContentBlock(text="tick")],
            metadata={"job_id": "job1"},
        )
        await bus.publish_inbound(cron_event)
        await asyncio.wait_for(cron_seen.wait(), timeout=1)
        assert "tick" in seen
        assert "block" in seen
        release_session.set()
        await asyncio.sleep(0.02)
        stats = lanes.stats()["lanes"]
        assert "session:cli:c1" in stats
        assert "cron" in stats
    finally:
        release_session.set()
        await bus.stop(drain_timeout=1)
        await lanes.close()
