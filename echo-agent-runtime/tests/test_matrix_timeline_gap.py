import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from echo_agent.bus.queue import MessageBus
from echo_agent.channels.matrix import MatrixChannel
from echo_agent.config.schema import MatrixChannelConfig


def _event(event_id):
    return {"event_id": event_id, "type": "m.room.message", "sender": "@peer:test",
            "content": {"msgtype": "m.text", "body": event_id}}


def _page(status, body):
    response = MagicMock()
    response.__aenter__ = AsyncMock(return_value=SimpleNamespace(
        status=status, json=AsyncMock(return_value=body), headers={},
    ))
    return response


def _sync_batch(token, timelines):
    return {"next_batch": token, "rooms": {"join": {
        room_id: {"timeline": timeline} for room_id, timeline in timelines.items()
    }}}


async def _sync_batches(channel, *batches):
    responses = iter(batches)

    async def sync(**kwargs):
        batch = next(responses, None)
        if batch is None:
            channel._running = False
        return batch

    channel._running = True
    channel._do_sync = sync
    await channel._sync_loop()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["ok", "request-failed", "admission-refused", "repeated-token"])
async def test_matrix_backfill_checkpoints_before_admitting_room_in_order(tmp_path, monkeypatch, mode):
    monkeypatch.setattr(MatrixChannel, "_resolve_state_path", lambda self: tmp_path / "matrix.json")
    room = "!target:test"
    config = MatrixChannelConfig(homeserver="https://matrix.test", user_id="@bot:test", allow_rooms=[room])
    bus = MessageBus()
    bus._accepting = mode != "admission-refused"
    channel = MatrixChannel(config, bus)
    channel._since = "start"
    channel._save_state()

    recent = _event("recent")
    await _sync_batches(channel, _sync_batch("next", {
        "!outside:test": {"limited": True, "prev_batch": "outside-gap", "events": [_event("ignored")]},
        room: {"limited": True, "prev_batch": "gap-boundary", "events": [recent]},
    }))
    saved = MatrixChannel(config, MessageBus())
    assert saved._since == "next"
    assert set(saved._pending_timelines) == {room}
    assert saved._pending_timelines[room][0].position == "start"

    get = MagicMock(side_effect={
        "ok": [_page(200, {"chunk": [_event("gap-one")], "end": "p2"}),
               _page(200, {"chunk": [], "end": "p3"}),
               _page(200, {"chunk": [_event("gap-two"), recent], "end": "gap-boundary"})],
        "request-failed": [_page(503, {})],
        "admission-refused": [_page(200, {"chunk": [_event("gap-one")], "end": "gap-boundary"})],
        "repeated-token": [_page(200, {"chunk": [], "end": "start"})],
    }[mode])
    channel._session = SimpleNamespace(get=get)
    await channel._recover_timeline(room)

    if mode != "ok":
        assert get.call_count == 1
        assert bus.pending_inbound == 0
        assert MatrixChannel(config, MessageBus())._pending_timelines[room][0].position == "start"
        return

    # The history cursor can resume between pages after a process restart.
    channel = MatrixChannel(config, bus)
    channel._session = SimpleNamespace(get=get)
    assert channel._pending_timelines[room][0].position == "p2"
    for _ in range(3):
        await channel._recover_timeline(room)
    assert [call.kwargs["params"]["from"] for call in get.call_args_list] == ["start", "p2", "p3"]
    assert all(call.args[0].endswith("/rooms/%21target%3Atest/messages") for call in get.call_args_list)
    assert all(call.kwargs["params"]["to"] == "gap-boundary" for call in get.call_args_list)
    assert all(call.kwargs["params"]["dir"] == "f" for call in get.call_args_list)
    assert bus.pending_inbound == 3
    assert [bus._inbound_queue.get_nowait().text for _ in range(3)] == ["gap-one", "gap-two", "recent"]
    assert MatrixChannel(config, MessageBus()).receive_health() == {"status": "normal", "pending_room_count": 0}


@pytest.mark.asyncio
async def test_matrix_room_backfill_does_not_block_live_sync_and_replays_later_deltas(tmp_path, monkeypatch):
    monkeypatch.setattr(MatrixChannel, "_resolve_state_path", lambda self: tmp_path / "matrix.json")
    config = MatrixChannelConfig(homeserver="https://matrix.test", user_id="@bot:test")
    recovering, healthy = "!recovering:test", "!healthy:test"
    bus = MessageBus()
    channel = MatrixChannel(config, bus)
    channel._running, channel._since = True, "start"
    requested_history, release_history = asyncio.Event(), asyncio.Event()

    async def slow_response():
        requested_history.set()
        await release_history.wait()
        return SimpleNamespace(status=403)

    history_request = MagicMock()
    history_request.return_value.__aenter__ = AsyncMock(side_effect=slow_response)
    channel._session = SimpleNamespace(get=history_request)
    batches = iter([
        _sync_batch("first", {recovering: {"limited": True, "prev_batch": "gap-boundary",
                                           "events": [_event("older-recent")]}}),
        _sync_batch("next", {recovering: {"events": [_event("room-later")]},
                             healthy: {"events": [_event("healthy-live")]}}),
        None,
    ])

    async def sync(**kwargs):
        data = next(batches)
        if data and data["next_batch"] == "next":
            await requested_history.wait()
        if data is None:
            channel._running = False
        return data

    channel._do_sync = sync
    worker = asyncio.create_task(channel._recover_timelines())
    try:
        await asyncio.wait_for(channel._sync_loop(), timeout=2)
        assert channel.receive_health() == {"status": "recovering", "pending_room_count": 1}
        assert bus._inbound_queue.get_nowait().text == "healthy-live"
        release_history.set()
        await asyncio.wait_for(worker, timeout=2)
    finally:
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)

    recovered_bus = MessageBus()
    channel = MatrixChannel(config, recovered_bus)
    assert channel._since == "next"
    assert len(channel._pending_timelines[recovering]) == 2
    get = MagicMock(return_value=_page(200, {"chunk": [_event("missing")]}))
    channel._session = SimpleNamespace(get=get)
    for _ in range(3):
        await channel._recover_timeline(recovering)

    assert get.call_count == 1
    assert [recovered_bus._inbound_queue.get_nowait().text for _ in range(3)] == [
        "missing", "older-recent", "room-later",
    ]
    assert MatrixChannel(config, MessageBus()).receive_health() == {"status": "normal", "pending_room_count": 0}


@pytest.mark.asyncio
async def test_matrix_keeps_the_old_sync_cursor_when_staging_fails(tmp_path, monkeypatch):
    monkeypatch.setattr(MatrixChannel, "_resolve_state_path", lambda self: tmp_path / "matrix.json")
    config = MatrixChannelConfig(homeserver="https://matrix.test", user_id="@bot:test")
    channel = MatrixChannel(config, MessageBus())
    channel._since = "start"
    assert channel._save_state()
    channel._save_state = MagicMock(return_value=False)

    await _sync_batches(channel, _sync_batch("next", {
        "!room:test": {"limited": True, "prev_batch": "boundary", "events": [_event("new")]},
    }))

    assert channel._since == "start"
    assert not channel._pending_timelines
    assert MatrixChannel(config, MessageBus())._since == "start"
