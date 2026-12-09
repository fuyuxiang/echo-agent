from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from aiohttp import WSServerHandshakeError

from echo_agent.bus.events import OutboundEvent
from echo_agent.bus.queue import MessageBus
from echo_agent.channels.discord import DiscordChannel
from echo_agent.config.schema import DiscordChannelConfig


@pytest.mark.asyncio
async def test_new_gateway_hello_resets_heartbeat_and_identifies_for_direct_messages():
    channel = DiscordChannel(DiscordChannelConfig(token="test"), MessageBus())
    channel._ws = SimpleNamespace(closed=False, send_json=AsyncMock(), close=AsyncMock())
    channel._heartbeat_ack_received = False  # Previous connection missed its last ACK.
    try:
        await channel._handle_ws_message({"op": 10, "d": {"heartbeat_interval": 500}})
        identify = channel._ws.send_json.await_args.args[0]
        assert identify["op"] == 2
        assert identify["d"]["intents"] & (1 << 12)
        assert channel._heartbeat_ack_received

        await channel._handle_ws_message({"op": 1})
        channel._ws.send_json.assert_awaited_with({"op": 1, "d": None})
        assert not channel._heartbeat_ack_received
        await channel._handle_ws_message({"op": 11})
        assert channel._heartbeat_ack_received
    finally:
        await channel.stop()


@pytest.mark.asyncio
@pytest.mark.parametrize("resumable", [True, False])
async def test_invalid_session_controls_reconnect_opcode_and_url(resumable):
    channel = DiscordChannel(DiscordChannelConfig(token="test"), MessageBus())
    channel._ws = SimpleNamespace(closed=False, send_json=AsyncMock(), close=AsyncMock())
    await channel._handle_ws_message({
        "op": 0,
        "s": 17,
        "t": "READY",
        "d": {"session_id": "session", "resume_gateway_url": "wss://gateway.test"},
    })
    assert channel._resume_url == "wss://gateway.test/?v=10&encoding=json"

    await channel._handle_ws_message({"op": 9, "d": resumable})
    assert channel._ws.close.await_args.kwargs.get("code", 1000) not in {1000, 1001}
    try:
        await channel._handle_ws_message({"op": 10, "d": {}})
        reconnect_frame = channel._ws.send_json.await_args.args[0]
        if resumable:
            assert reconnect_frame == {"op": 6, "d": {"token": "test", "session_id": "session", "seq": 17}}
        else:
            assert reconnect_frame["op"] == 2
            assert channel._seq is None
            assert not channel._resume_url
    finally:
        await channel.stop()


@pytest.mark.asyncio
@pytest.mark.parametrize("endpoint_retired", [True, False])
async def test_failed_resume_dial_preserves_the_last_accepted_sequence(endpoint_retired):
    channel = DiscordChannel(DiscordChannelConfig(token="test"), MessageBus())
    channel._resume_url = "wss://resume.test/?v=10&encoding=json"
    channel._session_id, channel._seq = "session", 17
    failure = (WSServerHandshakeError(SimpleNamespace(), (), status=404)
               if endpoint_retired else ConnectionError("transient dial failure"))
    channel._session = SimpleNamespace(ws_connect=AsyncMock(side_effect=failure), close=AsyncMock())

    try:
        with pytest.raises(type(failure)):
            await channel._connect_and_listen()
        assert bool(channel._resume_url) != endpoint_retired

        channel._ws = SimpleNamespace(closed=False, send_json=AsyncMock(), close=AsyncMock())
        await channel._handle_ws_message({"op": 10, "d": {}})
        channel._ws.send_json.assert_awaited_once_with({
            "op": 6, "d": {"token": "test", "session_id": "session", "seq": 17},
        })
    finally:
        await channel.stop()


@pytest.mark.asyncio
async def test_reply_uses_one_request_with_platform_missing_anchor_fallback():
    channel = DiscordChannel(DiscordChannelConfig(token="test"), MessageBus())

    class UncertainResponse:
        status = 502

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            pass

        async def text(self):
            return '{"code": 10008, "message": "gateway unavailable"}'

    requests = []

    def post(url, *, json):
        requests.append((url, json.copy()))
        return UncertainResponse()

    channel._session = SimpleNamespace(post=post)
    result = await channel.send(OutboundEvent.text_reply("discord", "room", "reply", reply_to_id="anchor"))

    assert result.delivery_unknown
    assert len(requests) == 1
    assert requests[0][1]["message_reference"] == {"message_id": "anchor", "fail_if_not_exists": False}
