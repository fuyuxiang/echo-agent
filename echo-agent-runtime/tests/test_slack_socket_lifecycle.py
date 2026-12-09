from types import SimpleNamespace
from unittest.mock import AsyncMock

import aiohttp
import pytest

from echo_agent.bus.events import OutboundEvent
from echo_agent.bus.queue import MessageBus
from echo_agent.channels.slack import SlackChannel
from echo_agent.config.schema import SlackChannelConfig


@pytest.mark.asyncio
async def test_socket_handler_failure_closes_the_old_connection():
    class Socket:
        closed = False
        close = AsyncMock()

        async def __aiter__(self):
            yield SimpleNamespace(type=aiohttp.WSMsgType.TEXT, data='{"type":"events_api"}')

    socket = Socket()
    channel = SlackChannel(SlackChannelConfig(), MessageBus())
    channel._session = SimpleNamespace(ws_connect=AsyncMock(return_value=socket))
    channel._get_ws_url = AsyncMock(return_value="wss://gateway.test")
    channel._handle_ws_event = AsyncMock(side_effect=RuntimeError("handler failed"))

    with pytest.raises(RuntimeError, match="handler failed"):
        await channel._connect_and_listen()
    socket.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_http_rate_limit_uses_header_and_marks_send_rejected(monkeypatch):
    class RateLimit:
        status = 429
        headers = {"Retry-After": "37"}

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            pass

        async def json(self):
            raise ValueError("no JSON body")

    clock = 1000.0
    monkeypatch.setattr("echo_agent.channels.slack.time.time", lambda: clock)
    channel = SlackChannel(SlackChannelConfig(), MessageBus())
    channel._session = SimpleNamespace(post=lambda *_args, **_kwargs: RateLimit())

    assert await channel._get_ws_url() is None
    assert channel._rate_limited_until == clock + 37

    result = await channel.send(OutboundEvent.text_reply("slack", "room", "hello"))
    assert not result.success
    assert not result.delivery_unknown
    assert result.error == "ratelimited"
