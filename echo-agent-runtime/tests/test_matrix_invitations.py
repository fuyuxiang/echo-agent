import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from echo_agent.bus.queue import MessageBus
from echo_agent.channels.matrix import MatrixChannel
from echo_agent.config.schema import MatrixChannelConfig


def invited_user(user_id):
    return {"invite_state": {"events": [{
        "type": "m.room.member", "state_key": user_id, "sender": "@peer:test",
        "content": {"membership": "invite"},
    }]}}


@pytest.mark.asyncio
async def test_initial_sync_joins_invites_for_bot_and_only_admits_allowlisted_rooms(tmp_path, monkeypatch):
    monkeypatch.setattr(MatrixChannel, "_resolve_state_path", lambda self: tmp_path / "matrix.json")
    bus = MessageBus()
    config = MatrixChannelConfig(homeserver="https://matrix.test", user_id="@bot:test",
                                 allow_rooms=["!allowed:test", "!history:test"])
    channel = MatrixChannel(config, bus)
    channel._running = True
    membership_requests = MagicMock()
    membership_requests.return_value.__aenter__ = AsyncMock(return_value=SimpleNamespace(status=200))
    channel._session = SimpleNamespace(post=membership_requests)

    def message(event_id, sender="@peer:test"):
        return {"timeline": {"events": [{"event_id": event_id, "type": "m.room.message", "sender": sender,
                                        "content": {"msgtype": "m.text", "body": event_id}}]}}

    poll_batches = iter([
        {"next_batch": "start", "rooms": {"invite": {
            "!allowed:test": {"invite_state": {"events": [{"type": "m.room.create", "state_key": "",
                                                          "sender": "@peer:test", "content": {}}]}},
            "!outside:test": invited_user("@bot:test"),
        }, "join": {"!history:test": message("history")}}},
        {"next_batch": "next", "rooms": {"join": {
            "!outside:test": message("outside"), "!allowed:test": {"timeline": {"limited": True, "events": [
                *message("pre-join-history")["timeline"]["events"],
                {"type": "m.room.member", "state_key": "@bot:test", "content": {"membership": "join"}},
                *message("live")["timeline"]["events"],
            ]}},
        }}},
        None,
    ])

    async def sync(**kwargs):
        batch = next(poll_batches)
        if batch is None:
            channel._running = False
        return batch

    channel._do_sync = sync
    await asyncio.wait_for(channel._sync_loop(), timeout=4)
    assert bus.pending_inbound == 1
    incoming = bus._inbound_queue.get_nowait()
    assert incoming.chat_id == "!allowed:test" and incoming.text == "live"
    assert [call.args[0] for call in membership_requests.call_args_list] == [
        "https://matrix.test/_matrix/client/v3/rooms/%21allowed%3Atest/join",
        "https://matrix.test/_matrix/client/v3/rooms/%21outside%3Atest/join",
    ]
    assert MatrixChannel(config, MessageBus())._since == "next"


@pytest.mark.asyncio
async def test_rate_limited_invite_survives_restart_without_advancing_other_account(tmp_path, monkeypatch):
    monkeypatch.setattr(MatrixChannel, "_resolve_state_path", lambda self: tmp_path / "matrix.json")
    clock = [1000.0]
    monkeypatch.setattr("echo_agent.channels.matrix.time.time", lambda: clock[0])
    config = MatrixChannelConfig(homeserver="https://matrix.test", user_id="@bot:test")
    channel = MatrixChannel(config, MessageBus())
    channel._since = "previously-admitted"
    assert channel._record_room_invites({"invite": {"!waiting:test": invited_user(config.user_id)}})

    post = MagicMock()
    post.return_value.__aenter__ = AsyncMock(return_value=SimpleNamespace(status=429, headers={"Retry-After": "12"}))
    channel._session = SimpleNamespace(post=post)
    await channel._join_pending_invites()
    assert post.call_count == 1

    restarted = MatrixChannel(config, MessageBus())
    assert restarted._since == "previously-admitted"
    restarted._session = SimpleNamespace(post=post)
    await restarted._join_pending_invites()
    assert post.call_count == 1

    clock[0] += 12
    post.return_value.__aenter__.return_value = SimpleNamespace(status=200)
    await restarted._join_pending_invites()
    assert post.call_count == 2
    reloaded = MatrixChannel(config, MessageBus())
    assert reloaded._pending_invites
    reloaded._session = SimpleNamespace(post=post)
    await reloaded._join_pending_invites()
    assert post.call_count == 2
    assert reloaded._record_room_invites({"join": {"!waiting:test": {}}})
    assert not reloaded._pending_invites

    different_account = MatrixChannel(config.model_copy(update={"user_id": "@another:test"}), MessageBus())
    assert not different_account._since
