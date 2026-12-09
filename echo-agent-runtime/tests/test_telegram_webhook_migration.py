import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from echo_agent.bus.queue import MessageBus
from echo_agent.channels.base import ChannelStartupError, DeliveryRejected
from echo_agent.channels.telegram import TelegramChannel, _load_offset, _save_offset
from echo_agent.config.schema import TelegramChannelConfig


def _channel(tmp_path, monkeypatch, *, migrate=False):
    config = TelegramChannelConfig(token="test-token", data_dir=str(tmp_path), allow_webhook_migration=migrate)
    channel = TelegramChannel(config, MessageBus())
    session = SimpleNamespace(close=AsyncMock())
    monkeypatch.setattr("echo_agent.channels.telegram.aiohttp.ClientSession", lambda **kwargs: session)
    return channel, session


@pytest.mark.asyncio
@pytest.mark.parametrize(("webhook_url", "migrate"), [("", False), ("https://bot.test/previous", True)])
async def test_polling_start_only_deletes_opted_in_active_webhook_and_keeps_backlog(
    tmp_path, monkeypatch, webhook_url, migrate,
):
    channel, session = _channel(tmp_path, monkeypatch, migrate=migrate)
    assert _save_offset(tmp_path, "1", 1000)
    payloads = {
        "getMe": {"id": 1, "username": "echo_bot"},
        "getWebhookInfo": {"url": webhook_url},
        "deleteWebhook": True,
    }
    channel._api = AsyncMock(side_effect=lambda method, **kwargs: payloads[method])
    channel._poll_loop = AsyncMock()

    await channel.start()
    try:
        await asyncio.sleep(0)
        assert channel._running
        channel._poll_loop.assert_awaited_once()
        methods = {call.args[0]: call.kwargs for call in channel._api.await_args_list}
        assert "getWebhookInfo" in methods
        if webhook_url:
            assert methods["deleteWebhook"]["json"] == {"drop_pending_updates": False}
            assert channel._offset == _load_offset(tmp_path, "1") == 0
        else:
            assert "deleteWebhook" not in methods
            assert channel._offset == 1000
    finally:
        await channel.stop()
    session.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_active_webhook_is_left_intact_by_default(tmp_path, monkeypatch):
    channel, session = _channel(tmp_path, monkeypatch)
    channel._api = AsyncMock(return_value={"url": "https://bot.test/previous"})
    channel._poll_loop = AsyncMock()

    with pytest.raises(ChannelStartupError) as caught:
        await channel.start()

    assert caught.value.code == "telegram_webhook_conflict"
    assert not channel._running
    assert [request.args[0] for request in channel._api.await_args_list] == ["getWebhookInfo"]
    channel._poll_loop.assert_not_awaited()
    session.close.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("uncertain_delete", [False, True])
async def test_transient_preflight_recovers_and_polls_without_restarting(tmp_path, monkeypatch, uncertain_delete):
    channel, session = _channel(tmp_path, monkeypatch, migrate=uncertain_delete)
    monkeypatch.setattr("echo_agent.channels.telegram._RECONNECT_BACKOFFS", [0])
    assert _save_offset(tmp_path, "1", 1000)
    response = iter(
        [{"url": "https://bot.test/previous"}, {"id": 1}, RuntimeError("delete connection closed"),
         {"url": ""}, {"id": 1}]
        if uncertain_delete else [RuntimeError("probe connection closed"), {"url": ""}, {"id": 1}]
    )
    polling = asyncio.Event()

    async def api(method, **kwargs):
        result = next(response)
        if isinstance(result, Exception):
            raise result
        return result

    async def poll():
        polling.set()

    channel._api = AsyncMock(side_effect=api)
    channel._poll_loop = AsyncMock(side_effect=poll)
    await channel.start()
    try:
        assert channel.receive_health()["status"] == "connecting"
        channel._poll_loop.assert_not_awaited()
        await asyncio.wait_for(polling.wait(), timeout=1)
        assert channel.receive_health()["status"] == "normal"
        assert channel._offset == (0 if uncertain_delete else 1000)
    finally:
        await channel.stop()
    session.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_permanent_telegram_refusal_has_safe_diagnostic_and_cleans_up(tmp_path, monkeypatch):
    channel, session = _channel(tmp_path, monkeypatch, migrate=True)
    channel._api = AsyncMock(side_effect=DeliveryRejected("internal provider detail"))
    channel._poll_loop = AsyncMock()

    with pytest.raises(ChannelStartupError) as caught:
        await channel.start()

    assert caught.value.code == "telegram_startup_rejected"
    assert "internal provider detail" not in str(caught.value)
    assert not channel._running
    channel._poll_loop.assert_not_awaited()
    session.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_telegram_rate_limit_retries_setup_and_never_calls_polling_early(tmp_path, monkeypatch):
    channel, session = _channel(tmp_path, monkeypatch)
    monkeypatch.setattr("echo_agent.channels.telegram._RECONNECT_BACKOFFS", [0])
    polling = asyncio.Event()
    session.post = MagicMock()
    session.post.return_value.__aenter__ = AsyncMock(side_effect=[
        SimpleNamespace(status=429, json=AsyncMock(return_value={
            "ok": False, "error_code": 429, "parameters": {"retry_after": 1},
        })),
        SimpleNamespace(status=200, json=AsyncMock(return_value={"ok": True, "result": {"url": ""}})),
        SimpleNamespace(status=200, json=AsyncMock(return_value={"ok": True, "result": {"id": 1}})),
    ])

    async def poll():
        polling.set()

    channel._poll_loop = AsyncMock(side_effect=poll)
    await channel.start()
    try:
        await asyncio.sleep(0)
        assert session.post.call_count == 1
        channel._poll_loop.assert_not_awaited()
        assert channel.receive_health()["status"] == "connecting"
        await asyncio.wait_for(polling.wait(), timeout=2)
        assert [request.args[0].rsplit("/", 1)[-1] for request in session.post.call_args_list] == [
            "getWebhookInfo", "getWebhookInfo", "getMe",
        ]
    finally:
        await channel.stop()
    session.close.assert_awaited_once()
