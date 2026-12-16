"""Plan-alignment coverage: typed lane hints, gateway disconnect approval release
and per-socket write serialization."""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from echo_agent.bus.events import ContentBlock, EventType, InboundEvent
from echo_agent.bus.queue import MessageBus
from echo_agent.config.schema import (
    GatewayAuthConfig,
    GatewayConfig,
    GatewaySessionPolicyConfig,
)
from echo_agent.gateway import ws_common
from echo_agent.gateway.server import GatewayServer
from echo_agent.gateway.ws_delivery import connection_key
from echo_agent.permissions.manager import ApprovalManager, ApprovalStatus
from echo_agent.scheduler.delivery import inbound_event_from_job
from echo_agent.tasks.dispatcher import TaskDispatcher


class _Job:
    def __init__(self, payload: dict) -> None:
        self.id = "job-1"
        self.name = "nightly"
        self.payload = payload


def test_cron_producer_sets_typed_lane_hint() -> None:
    job = _Job({"command": "ping", "channel": "slack", "chat_id": "C1"})
    event = inbound_event_from_job(job)
    assert event.lane == "cron"
    # Lane is a typed field, never duplicated/copied from metadata.
    assert "lane" not in event.metadata


def test_task_dispatcher_sets_subagent_lane_hint() -> None:
    task = SimpleNamespace(
        id="task-1",
        session_id="task:task-1",
        title="build report",
        description="collect and summarize",
        metadata={},
        clarification_reply=lambda: None,
    )
    event = TaskDispatcher._build_event(task, "evt-1", "attempt-1")
    assert event.lane == "subagent"


def test_bus_lane_selection_honors_typed_hint_and_rejects_metadata() -> None:
    typed = InboundEvent.text_message("task", "dispatcher", "t1", "hi", lane="subagent")
    assert MessageBus._lane_for_event(typed) == "subagent"

    session_hint = InboundEvent.text_message("cli", "u1", "c1", "hi", lane="session:custom")
    assert MessageBus._lane_for_event(session_hint) == "session:custom"

    # Arbitrary/unknown hints are ignored and fall back to normal derivation.
    bogus = InboundEvent.text_message("cli", "u1", "c1", "hi", lane="not-a-lane")
    assert MessageBus._lane_for_event(bogus) == "session:cli:c1"

    # Metadata is untrusted and must not steer lane placement.
    forged = InboundEvent.text_message("cli", "u1", "c1", "hi", metadata={"lane": "cron"})
    assert MessageBus._lane_for_event(forged) == "session:cli:c1"

    cron = InboundEvent(
        event_type=EventType.CRON,
        channel="cron",
        sender_id="cron",
        chat_id="cron:j",
        content=[ContentBlock(text="tick")],
    )
    assert MessageBus._lane_for_event(cron) == "cron"


def _gateway(tmp_path: Path, agent_loop: object | None = None) -> GatewayServer:
    session_manager = MagicMock()
    session_manager.get_or_create = AsyncMock(return_value=MagicMock(status="active"))
    return GatewayServer(
        config=GatewayConfig(
            enabled=True,
            host="127.0.0.1",
            port=0,
            auth=GatewayAuthConfig(mode="open", api_tokens=[]),
            session_policy=GatewaySessionPolicyConfig(mode="none"),
        ),
        bus=MessageBus(),
        channel_manager=MagicMock(),
        session_manager=session_manager,
        workspace=tmp_path,
        agent_loop=agent_loop,
    )


class _FakeSocket:
    def __init__(self) -> None:
        self.closed = False
        self.active = 0
        self.max_active = 0
        self.frames: list[dict] = []

    async def send_json(self, payload: dict) -> None:
        self.active += 1
        self.max_active = max(self.max_active, self.active)
        try:
            await asyncio.sleep(0.01)
            self.frames.append(payload)
        finally:
            self.active -= 1


@pytest.mark.asyncio
async def test_per_socket_send_lock_serializes_concurrent_frames(tmp_path: Path) -> None:
    server = _gateway(tmp_path)
    ws = _FakeSocket()
    await asyncio.gather(*(server._send_ws(ws, {"seq": i}) for i in range(5)))
    assert [frame["seq"] for frame in ws.frames] == [0, 1, 2, 3, 4]
    assert ws.max_active == 1

    # A different socket has its own lock and is not blocked behind this one.
    other = _FakeSocket()
    await asyncio.gather(server._send_ws(ws, {"seq": 5}), server._send_ws(other, {"seq": 6}))
    assert ws.max_active == 1
    assert other.max_active == 1


@pytest.mark.asyncio
async def test_ws_disconnect_cancels_pending_approval_when_last_socket(tmp_path: Path) -> None:
    approval = ApprovalManager(default_policy="ask")
    loop_stub = SimpleNamespace(approval=approval)
    server = _gateway(tmp_path, agent_loop=loop_stub)
    session_key = "cli:s1"
    req = approval.request_approval(
        "shell", tool_name="shell", params={"cmd": "ls"},
        user_id="u1", session_key=session_key,
    )
    ws = _FakeSocket()
    delivery_key = connection_key("gateway:ws:c1", session_key)
    server._ws_clients[delivery_key] = ws  # type: ignore[assignment]
    published = AsyncMock(return_value=True)
    server._bus.publish_inbound = published  # type: ignore[method-assign]

    await server._finish_ws_session(
        ws,  # type: ignore[arg-type]
        delivery_key,
        platform="ws",
        user_id="u1",
        chat_id="c1",
        session_key=session_key,
    )

    assert approval.get(req.id) is None
    decided = approval._find_history(req.id)
    assert decided is not None and decided.status == ApprovalStatus.DENIED
    assert delivery_key not in server._ws_clients
    assert delivery_key not in server._ws_sends._locks
    published.assert_awaited_once()


@pytest.mark.asyncio
async def test_ws_disconnect_keeps_approval_when_another_socket_connected(tmp_path: Path) -> None:
    approval = ApprovalManager(default_policy="ask")
    server = _gateway(tmp_path, agent_loop=SimpleNamespace(approval=approval))
    session_key = "cli:s1"
    req = approval.request_approval(
        "shell", tool_name="shell", params={"cmd": "ls"},
        user_id="u1", session_key=session_key,
    )
    other_ws = _FakeSocket()
    other_key = connection_key("gateway:ws:other", session_key)
    server._ws_clients[other_key] = other_ws  # type: ignore[assignment]
    server._bus.publish_inbound = AsyncMock(return_value=True)  # type: ignore[method-assign]

    await server._finish_ws_session(
        _FakeSocket(),  # type: ignore[arg-type]
        None,
        platform="ws",
        user_id="u1",
        chat_id="c1",
        session_key=session_key,
    )

    assert approval.get(req.id) is not None
    assert server._bus.publish_inbound.await_count == 0  # type: ignore[attr-defined]


def test_socket_send_guard_is_reusable_after_forget() -> None:
    guard = ws_common.SocketSendGuard()
    ws = _FakeSocket()
    first = guard.lock_for(ws)
    assert guard.lock_for(ws) is first
    guard.forget(ws)
    assert guard.lock_for(ws) is not first


@pytest.mark.asyncio
async def test_harness_runtime_start_is_idempotent(tmp_path: Path) -> None:
    from echo_agent.harness import HarnessRuntime
    from echo_agent.storage.sqlite import SQLiteBackend

    storage = SQLiteBackend(tmp_path / "harness-start.db")
    await storage.initialize()
    harness = HarnessRuntime(storage=storage)
    try:
        await harness.start()
        assert harness._started is True
        resume = AsyncMock(return_value=[])
        harness.resume_interrupted = resume  # type: ignore[method-assign]
        await harness.start()
        resume.assert_not_awaited()
    finally:
        await harness.close()
        await storage.close()
