import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from echo_agent.bus.queue import MessageBus
from echo_agent.channels.qqbot import QQBotChannel
from echo_agent.config.schema import QQBotChannelConfig


@pytest.mark.asyncio
async def test_reconnect_hello_allows_first_heartbeat_before_resume_ack(monkeypatch):
    channel = QQBotChannel(QQBotChannelConfig(app_id="test", app_secret="test"), MessageBus())
    channel._running = True
    channel._session_id = "previous-session"
    channel._seq = 7
    channel._heartbeat_ack_received = False
    first_heartbeat = asyncio.Event()

    async def send_json(payload):
        if payload["op"] == 1:
            first_heartbeat.set()

    ws = SimpleNamespace(closed=False, send_json=AsyncMock(side_effect=send_json), close=AsyncMock())
    channel._ws = ws
    monkeypatch.setattr("echo_agent.channels.qqbot.random.random", lambda: 0)
    try:
        await channel._handle_ws_message({"op": 10, "d": {"heartbeat_interval": 45000}})
        await asyncio.wait_for(first_heartbeat.wait(), timeout=1)
        assert [call.args[0]["op"] for call in ws.send_json.await_args_list] == [6, 1]
        ws.close.assert_not_awaited()
        await channel._handle_ws_message({"op": 0, "t": "RESUMED", "s": 8})
        assert not channel._heartbeat_ack_received
        await channel._handle_ws_message({"op": 11})
        assert channel._heartbeat_ack_received
    finally:
        await channel.stop()


@pytest.mark.asyncio
async def test_server_heartbeat_receives_ack_without_settling_own_heartbeat():
    channel = QQBotChannel(QQBotChannelConfig(app_id="test", app_secret="test"), MessageBus())
    channel._ws = SimpleNamespace(closed=False, send_json=AsyncMock())
    channel._heartbeat_ack_received = False

    await channel._handle_ws_message({"op": 1})

    channel._ws.send_json.assert_awaited_once_with({"op": 11})
    assert not channel._heartbeat_ack_received
