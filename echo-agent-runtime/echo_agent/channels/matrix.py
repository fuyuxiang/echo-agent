"""Matrix/Element channel — long-polling sync + REST API.

Features:
- Sync checkpoint persistence (survives restarts)
- Voice message support
- Room allowlist for private/group chat isolation
"""

from __future__ import annotations

import asyncio
import hashlib
import uuid
import json
import tempfile
import time
from contextlib import suppress
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Any
from urllib.parse import quote

import aiohttp
from loguru import logger

from echo_agent.bus.events import OutboundEvent
from echo_agent.bus.queue import MessageBus
from echo_agent.channels.base import BaseChannel, SendResult
from echo_agent.utils.text import split_encoded_message
from echo_agent.config.schema import MatrixChannelConfig
from echo_agent.bus.events import PollRequest

_RECONNECT_BACKOFFS = [2, 5, 10, 30, 60]
_JOIN_BATCH = 4
_INVITE_RETRY_SECONDS = 30
_INVITE_AWAITING_SYNC = -1
_JOIN_TIMEOUT = aiohttp.ClientTimeout(total=5)
_TIMELINE_PAGE_SIZE = 100
_TIMELINE_PAGE_TIMEOUT = aiohttp.ClientTimeout(total=15)
_TIMELINE_RECOVERY_CONCURRENCY = 4


@dataclass(frozen=True)
class _PendingTimeline:
    """A room's missing range followed by the events already seen in /sync."""

    position: str
    boundary: str
    events: list[dict[str, Any]]
    awaiting_membership: bool = False
    previous_positions: tuple[str, ...] = ()


class MatrixChannel(BaseChannel):
    name = "matrix"
    supports_reactions = True

    def __init__(self, config: MatrixChannelConfig, bus: MessageBus):
        super().__init__(config, bus)
        self._homeserver = config.homeserver.rstrip("/")
        self._user_id = config.user_id
        self._access_token = config.access_token
        self._allow_rooms = set(config.allow_rooms) if config.allow_rooms else None
        self._session: aiohttp.ClientSession | None = None
        self._sync_task: asyncio.Task | None = None
        self._recovery_task: asyncio.Task | None = None
        self._since: str = ""
        self._rate_limited_until: float = 0
        self._state_account = hashlib.sha256(json.dumps([self._homeserver, self._user_id]).encode()).hexdigest()
        self._pending_invites: dict[str, float] = {}
        self._pending_timelines: dict[str, tuple[_PendingTimeline, ...]] = {}
        self._timeline_retry_at: dict[str, float] = {}
        self._timeline_wakeup = asyncio.Event()
        self._state_path = self._resolve_state_path()
        self._load_state()

    def _resolve_state_path(self) -> Path:
        from echo_agent.runtime_paths import echo_home
        return echo_home() / "data" / "matrix_state.json"

    def _load_state(self) -> None:
        try:
            if self._state_path.is_file():
                data = json.loads(self._state_path.read_text(encoding="utf-8"))
                if data.get("account", self._state_account) != self._state_account:
                    logger.info("Matrix account changed; starting a new sync checkpoint")
                    return
                self._since = data.get("since", "")
                self._pending_invites = {
                    room_id: retry_at for room_id, retry_at in
                    data.get("pending_invites", {}).items()
                    if room_id.startswith("!") and isinstance(retry_at, (int, float))
                }
                for room_id, entries in data.get("pending_timelines", {}).items():
                    if not room_id.startswith("!") or not isinstance(entries, list):
                        continue
                    timelines = tuple(_PendingTimeline(**entry) for entry in entries)
                    if timelines:
                        self._pending_timelines[room_id] = timelines
                if self._since:
                    logger.info("Matrix resuming from checkpoint: {}...", self._since[:20])
        except Exception as e:
            logger.warning("Matrix state file unreadable ({}); starting fresh", e)
            self._since = ""
            self._pending_invites.clear()
            self._pending_timelines.clear()

    def _save_state(
        self,
        *,
        since: str | None = None,
        timelines: dict[str, tuple[_PendingTimeline, ...]] | None = None,
    ) -> bool:
        if since is None:
            since = self._since
        if timelines is None:
            timelines = self._pending_timelines
        if not since:
            return False
        tmp: Path | None = None
        try:
            self._state_path.parent.mkdir(parents=True, exist_ok=True)
            # Pending timelines may contain chat content. The temporary file
            # and the replacement checkpoint must be private to the account.
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=self._state_path.parent, prefix=".matrix-state-", delete=False,
            ) as state_file:
                tmp = Path(state_file.name)
                json.dump({
                    "since": since,
                    "account": self._state_account,
                    "pending_invites": self._pending_invites,
                    "pending_timelines": {room_id: [asdict(entry) for entry in entries]
                                          for room_id, entries in timelines.items()},
                    "updated_at": time.time(),
                }, state_file)
            tmp.replace(self._state_path)
            return True
        except OSError as e:
            logger.warning("Failed to persist Matrix state: {}", e)
            return False
        finally:
            if tmp:
                with suppress(OSError):
                    tmp.unlink(missing_ok=True)

    def receive_health(self) -> dict[str, Any]:
        count = sum(not self._allow_rooms or room_id in self._allow_rooms for room_id in self._pending_timelines)
        return {"status": "recovering" if count else "normal", "pending_room_count": count}

    async def start(self) -> None:
        self._session = aiohttp.ClientSession(headers={
            "Authorization": f"Bearer {self._access_token}",
        })
        self._running = True
        self.bus.subscribe_outbound(self.name, self.send)
        self._sync_task = asyncio.create_task(self._sync_loop())
        self._recovery_task = asyncio.create_task(self._recover_timelines())
        logger.info("Matrix channel started ({})", self._homeserver)

    async def stop(self) -> None:
        self._running = False
        tasks = [task for task in (self._sync_task, self._recovery_task) if task is not None]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if self._session:
            await self._session.close()

    async def send(self, event: OutboundEvent) -> SendResult | None:
        if not self.should_deliver(event):
            return SendResult(success=True, skipped=True)
        text = event.text or ""
        media = [{"type": getattr(block.type, "value", block.type), "url": block.url}
                 for block in event.content if block.url]
        if not text and not media:
            return SendResult(success=False, error="no content")
        if not self._session:
            return SendResult(success=False, error="no session")

        room_id = event.chat_id
        payloads = []
        for item in media:
            media_type = item.get("type", "image")
            media_url = item.get("url", "")
            if media_url:
                msgtype = {"image": "m.image", "file": "m.file", "audio": "m.audio", "voice": "m.audio", "video": "m.video"}.get(media_type, "m.file")
                payloads.append({"msgtype": msgtype, "body": f"{media_type} attachment", "url": media_url})
        if text:
            chunks = split_encoded_message(text, 50000, lambda part: len(json.dumps({"msgtype": "m.text", "body": part}).encode()))
            payloads.extend({"msgtype": "m.text", "body": chunk} for chunk in chunks)
        parts = [json.dumps(payload, sort_keys=True) for payload in payloads]
        async def send_part(index, part):
            # Matrix's transaction key also protects a retransmission at the
            # homeserver, independently of the local checkpoint.
            txn_id = hashlib.sha256(f"{event.event_id}:{index}".encode()).hexdigest()
            url = f"{self._homeserver}/_matrix/client/v3/rooms/{room_id}/send/m.room.message/{txn_id}"
            async with self._session.put(url, json=json.loads(part)) as resp:
                if resp.status >= 400:
                    return SendResult(success=False, error=f"Matrix HTTP {resp.status}", delivery_unknown=resp.status >= 500)
                data = await resp.json()
                message_id = data.get("event_id", "")
                if not message_id:
                    return SendResult(success=False, error="Matrix send receipt missing", delivery_unknown=True)
                return SendResult(success=True, message_id=message_id)
        return await self.send_parts(event, parts, send_part)

    async def _send_media(self, room_id: str, media_type: str, media_url: str) -> SendResult:
        if not self._session:
            return SendResult(success=False, error="no session")

        type_map = {
            "image": ("m.image", "image"),
            "file": ("m.file", "file"),
            "audio": ("m.audio", "audio"),
            "video": ("m.video", "video"),
        }
        msgtype, fallback = type_map.get(media_type, ("m.file", "file"))

        txn_id = f"m{uuid.uuid4().hex}"
        url = f"{self._homeserver}/_matrix/client/v3/rooms/{room_id}/send/m.room.message/{txn_id}"
        payload = {
            "msgtype": msgtype,
            "body": f"{fallback} attachment",
            "url": media_url,
        }
        try:
            async with self._session.put(url, json=payload) as resp:
                if resp.status >= 400:
                    body = await resp.text()
                    return SendResult(success=False, error=body[:200])
                return SendResult(success=True)
        except Exception as e:
            return SendResult(success=False, error=str(e))

    async def send_typing(self, chat_id: str, metadata: dict[str, Any] | None = None) -> None:
        if not self._session:
            return
        url = f"{self._homeserver}/_matrix/client/v3/rooms/{chat_id}/typing/{self._user_id}"
        try:
            async with self._session.put(url, json={"typing": True, "timeout": 30000}) as resp:
                if resp.status >= 400:
                    logger.warning("Matrix typing failed ({})", resp.status)
        except Exception as e:
            logger.error("Matrix typing error: {}", e)

    async def stop_typing(self, chat_id: str) -> None:
        if not self._session:
            return
        url = f"{self._homeserver}/_matrix/client/v3/rooms/{chat_id}/typing/{self._user_id}"
        try:
            async with self._session.put(url, json={"typing": False}) as resp:
                if resp.status >= 400:
                    logger.warning("Matrix stop typing failed ({})", resp.status)
        except Exception as e:
            logger.error("Matrix stop typing error: {}", e)

    async def send_reaction(self, chat_id: str, message_id: str, emoji: str, metadata: dict[str, Any] | None = None) -> SendResult:
        if not getattr(self.config, "reactions_enabled", True) or not self._session:
            return SendResult(success=False, error="reactions disabled or no session")
        txn_id = f"r{uuid.uuid4().hex}"
        url = f"{self._homeserver}/_matrix/client/v3/rooms/{chat_id}/send/m.reaction/{txn_id}"
        payload = {
            "m.relates_to": {
                "rel_type": "m.annotation",
                "event_id": message_id,
                "key": emoji,
            }
        }
        try:
            async with self._session.put(url, json=payload) as resp:
                if resp.status >= 400:
                    body = await resp.text()
                    return SendResult(success=False, error=body[:200])
                data = await resp.json()
                return SendResult(success=True, message_id=data.get("event_id", ""))
        except Exception as e:
            return SendResult(success=False, error=str(e))

    async def send_read_receipt(self, chat_id: str, message_id: str, metadata: dict[str, Any] | None = None) -> None:
        if not self._session or not message_id:
            return
        url = f"{self._homeserver}/_matrix/client/v3/rooms/{chat_id}/receipt/m.read/{message_id}"
        try:
            async with self._session.post(url, json={}) as resp:
                if resp.status >= 400:
                    logger.warning("Matrix read receipt failed ({})", resp.status)
        except Exception as e:
            logger.error("Matrix read receipt error: {}", e)

    async def delete_message(self, chat_id: str, message_id: str, metadata: dict[str, Any] | None = None) -> SendResult:
        if not self._session:
            return SendResult(success=False, error="no session")
        txn_id = f"d{uuid.uuid4().hex}"
        url = f"{self._homeserver}/_matrix/client/v3/rooms/{chat_id}/redact/{message_id}/{txn_id}"
        try:
            async with self._session.put(url, json={}) as resp:
                if resp.status >= 400:
                    body = await resp.text()
                    return SendResult(success=False, error=body[:200])
                return SendResult(success=True)
        except Exception as e:
            return SendResult(success=False, error=str(e))

    async def send_poll(self, chat_id: str, poll: PollRequest, metadata: dict[str, Any] | None = None) -> SendResult:
        if not self._session:
            return SendResult(success=False, error="no session")
        txn_id = f"p{uuid.uuid4().hex}"
        url = f"{self._homeserver}/_matrix/client/v3/rooms/{chat_id}/send/m.poll.start/{txn_id}"
        answers = [{"id": str(i), "org.matrix.msc3381.v2.text": o} for i, o in enumerate(poll.options)]
        payload = {
            "org.matrix.msc3381.v2.poll": {
                "kind": "org.matrix.msc3381.v2.disclosed",
                "max_selections": len(poll.options) if poll.allow_multiple else 1,
                "question": {"org.matrix.msc3381.v2.text": poll.question},
                "answers": answers,
            }
        }
        try:
            async with self._session.put(url, json=payload) as resp:
                if resp.status >= 400:
                    body = await resp.text()
                    return SendResult(success=False, error=body[:200])
                data = await resp.json()
                return SendResult(success=True, message_id=data.get("event_id", ""))
        except Exception as e:
            return SendResult(success=False, error=str(e))

    async def send_voice(self, chat_id: str, audio_source: str, metadata: dict[str, Any] | None = None) -> SendResult:
        if not self._session:
            return SendResult(success=False, error="no session")
        txn_id = f"v{uuid.uuid4().hex}"
        url = f"{self._homeserver}/_matrix/client/v3/rooms/{chat_id}/send/m.room.message/{txn_id}"
        payload = {
            "msgtype": "m.audio",
            "body": "voice message",
            "url": audio_source,
        }
        try:
            async with self._session.put(url, json=payload) as resp:
                if resp.status >= 400:
                    body = await resp.text()
                    return SendResult(success=False, error=body[:200])
                data = await resp.json()
                return SendResult(success=True, message_id=data.get("event_id", ""))
        except Exception as e:
            return SendResult(success=False, error=str(e))

    async def _sync_loop(self) -> None:
        backoff_idx = 0
        while self._running:
            wait_until = self._rate_limited_until - time.time()
            if wait_until > 0:
                logger.info("Matrix rate-limited, waiting {:.0f}s", wait_until)
                await asyncio.sleep(wait_until)
            try:
                initial = not self._since
                data = await self._do_sync(timeout_ms=0 if initial else 30000)
                if not self._running:
                    break
                if not data:
                    delay = _RECONNECT_BACKOFFS[min(backoff_idx, len(_RECONNECT_BACKOFFS) - 1)]
                    await asyncio.sleep(delay)
                    backoff_idx += 1
                    continue
                backoff_idx = 0
                new_since = data.get("next_batch", self._since)
                rooms = data.get("rooms", {})
                just_joined = self._pending_invites.keys() & rooms.get("join", {}).keys()
                # A fresh installation accepts invitations immediately and
                # leaves previously joined rooms' history to the chat client.
                joined = {} if initial else rooms.get("join", {})
                staged: dict[str, _PendingTimeline] = {}
                admission_failed = False
                for room_id, room_data in joined.items():
                    if self._allow_rooms and room_id not in self._allow_rooms:
                        continue
                    timeline = room_data.get("timeline", {})
                    events = timeline.get("events", [])
                    boundary = (timeline.get("prev_batch") or new_since) if timeline.get("limited") else ""
                    awaiting_membership = room_id in just_joined
                    if awaiting_membership:
                        join_index = next((i for i, event in enumerate(events) if self._is_own_join(event)), None)
                        if join_index is not None:
                            events = events[join_index + 1:]
                            boundary = ""
                            awaiting_membership = False
                    if boundary == self._since:
                        boundary = ""
                    if boundary or room_id in self._pending_timelines:
                        if boundary or events:
                            staged[room_id] = _PendingTimeline(self._since, boundary, events, awaiting_membership)
                    else:
                        remaining, _ = await self._admit_timeline(room_id, events, awaiting_membership)
                        if remaining:
                            admission_failed = True

                if admission_failed:
                    await asyncio.sleep(1)
                    continue

                next_timelines = dict(self._pending_timelines)
                for room_id, entry in staged.items():
                    next_timelines[room_id] = (*next_timelines.get(room_id, ()), entry)
                previous_invites = self._pending_invites.copy()
                invites_changed = self._record_room_invites(rooms)
                if staged or invites_changed or new_since != self._since:
                    # Save the cursor and deferred work together. Replaying
                    # /sync after a failed write retains the old checkpoint.
                    if not self._save_state(since=new_since, timelines=next_timelines):
                        self._pending_invites = previous_invites
                        await asyncio.sleep(1)
                        continue
                    self._since = new_since
                    self._pending_timelines = next_timelines
                    if staged:
                        self._timeline_wakeup.set()
                await self._join_pending_invites()
            except asyncio.CancelledError:
                break
            except Exception as e:
                logger.error("Matrix sync error: {}", e)
                delay = _RECONNECT_BACKOFFS[min(backoff_idx, len(_RECONNECT_BACKOFFS) - 1)]
                await asyncio.sleep(delay)
                backoff_idx += 1

    def _is_own_join(self, event: dict[str, Any]) -> bool:
        return (
            event.get("type") == "m.room.member"
            and event.get("state_key") == self._user_id
            and event.get("content", {}).get("membership") == "join"
        )

    async def _admit_timeline(
        self, room_id: str, events: list[dict[str, Any]], awaiting_membership: bool,
    ) -> tuple[list[dict[str, Any]], bool]:
        for index, event in enumerate(events):
            if awaiting_membership:
                awaiting_membership = not self._is_own_join(event)
            elif await self._on_event(room_id, event) is False:
                return events[index:], awaiting_membership
        return [], awaiting_membership

    async def _recover_timelines(self) -> None:
        """Recover each room separately while the primary sync keeps polling."""
        while self._running:
            self._timeline_wakeup.clear()
            now = time.monotonic()
            scheduled = sorted(
                (self._timeline_retry_at.get(room_id, 0), room_id)
                for room_id in self._pending_timelines
                if not self._allow_rooms or room_id in self._allow_rooms
            )
            ready = [room_id for deadline, room_id in scheduled if deadline <= now][:_TIMELINE_RECOVERY_CONCURRENCY]
            if ready:
                await asyncio.gather(*(self._recover_timeline(room_id) for room_id in ready))
                continue
            try:
                if scheduled:
                    await asyncio.wait_for(self._timeline_wakeup.wait(), timeout=scheduled[0][0] - now)
                else:
                    await self._timeline_wakeup.wait()
            except TimeoutError:
                # The next room has reached its retry deadline.
                continue

    async def _recover_timeline(self, room_id: str) -> None:
        entry = self._pending_timelines[room_id][0]
        try:
            updated, retry_after = await self._read_timeline_page(room_id, entry)
        except Exception as exc:
            logger.warning("Matrix timeline recovery paused for {} ({})", room_id, type(exc).__name__)
            updated, retry_after = entry, 30
        if updated is not entry:
            # Sync may append another delta while recovery awaits the API or
            # the bus. Retain those later entries when updating the head.
            next_timelines = dict(self._pending_timelines)
            tail = next_timelines.pop(room_id)[1:]
            remaining = (updated, *tail) if updated else tail
            if remaining:
                next_timelines[room_id] = remaining
            if self._save_state(timelines=next_timelines):
                self._pending_timelines = next_timelines
            else:
                retry_after = 5
        if room_id in self._pending_timelines:
            self._timeline_retry_at[room_id] = time.monotonic() + retry_after
        else:
            self._timeline_retry_at.pop(room_id, None)

    async def _read_timeline_page(
        self, room_id: str, entry: _PendingTimeline,
    ) -> tuple[_PendingTimeline | None, float]:
        if not entry.boundary:
            remaining, awaiting_membership = await self._admit_timeline(
                room_id, entry.events, entry.awaiting_membership,
            )
            if not remaining:
                return None, 0
            return replace(entry, events=remaining, awaiting_membership=awaiting_membership), 2
        if not self._session:
            return entry, 5

        path = f"/_matrix/client/v3/rooms/{quote(room_id, safe='')}/messages"
        params = {"dir": "f", "from": entry.position, "to": entry.boundary, "limit": _TIMELINE_PAGE_SIZE}
        async with self._session.get(
            f"{self._homeserver}{path}", params=params, timeout=_TIMELINE_PAGE_TIMEOUT,
        ) as response:
            if response.status != 200:
                logger.warning("Matrix timeline backfill failed for {} (HTTP {})", room_id, response.status)
                if response.status == 429:
                    try:
                        retry_after = int(response.headers.get("Retry-After", "30"))
                    except ValueError:
                        retry_after = 30
                    return entry, max(1, retry_after)
                return entry, 30
            page = await response.json()
        chunk = page.get("chunk") if isinstance(page, dict) else None
        if not isinstance(chunk, list) or any(not isinstance(event, dict) for event in chunk):
            logger.warning("Matrix timeline backfill returned an invalid chunk for {}", room_id)
            return entry, 30
        end = page.get("end")
        if end is not None and (
            not isinstance(end, str) or not end or end == entry.position or end in entry.previous_positions
        ):
            logger.warning("Matrix timeline backfill cursor did not advance for {}", room_id)
            return entry, 30
        remaining, awaiting_membership = await self._admit_timeline(room_id, chunk, entry.awaiting_membership)
        if remaining:
            return entry, 2
        seen_ids = {event.get("event_id") for event in chunk if event.get("event_id")}
        events = [event for event in entry.events if event.get("event_id") not in seen_ids]
        # An empty chunk can advance a Matrix cursor. A missing end means
        # the server has no more visible events in the requested range.
        boundary = "" if end in {None, entry.boundary} else entry.boundary
        positions = (*entry.previous_positions[-99:], entry.position) if boundary else ()
        return replace(entry, position=end or "", boundary=boundary, events=events,
                       awaiting_membership=awaiting_membership, previous_positions=positions), 0

    def _record_room_invites(self, rooms: dict[str, Any]) -> bool:
        changed = False
        for room_id in (*rooms.get("join", {}), *rooms.get("leave", {})):
            if self._pending_invites.pop(room_id, None) is not None:
                changed = True
        # The homeserver has already scoped `rooms.invite` to this user.
        # The accompanying stripped state need not include a member event.
        for room_id in rooms.get("invite", {}):
            if room_id in self._pending_invites or not room_id.startswith("!"):
                continue
            self._pending_invites[room_id] = 0
            changed = True
        return changed

    async def _join_pending_invites(self) -> None:
        now = time.time()
        ready = [room_id for room_id, retry_at in self._pending_invites.items() if 0 <= retry_at <= now][:_JOIN_BATCH]
        if not self._session or not ready:
            return
        delays = await asyncio.gather(*(self._join_room(room_id) for room_id in ready))
        for room_id, delay in zip(ready, delays):
            if delay is None:
                del self._pending_invites[room_id]
            elif delay == _INVITE_AWAITING_SYNC:
                self._pending_invites[room_id] = _INVITE_AWAITING_SYNC
            else:
                self._pending_invites[room_id] = time.time() + delay
        self._save_state()

    async def _join_room(self, room_id: str) -> float | None:
        path = f"/_matrix/client/v3/rooms/{quote(room_id, safe='')}/join"
        try:
            async with self._session.post(f"{self._homeserver}{path}", json={}, timeout=_JOIN_TIMEOUT) as response:
                if response.status == 200:
                    logger.info("Matrix joined invited room {}", room_id)
                    # Retain the activation marker through a crash between
                    # joining and receiving the bot's membership in /sync.
                    return _INVITE_AWAITING_SYNC
                logger.warning("Matrix join failed for room {} (HTTP {})", room_id, response.status)
                if response.status == 429:
                    try:
                        return max(1, int(response.headers.get("Retry-After", _INVITE_RETRY_SECONDS)))
                    except ValueError:
                        return _INVITE_RETRY_SECONDS
                return _INVITE_RETRY_SECONDS if response.status >= 500 else None
        except (aiohttp.ClientError, TimeoutError) as exc:
            logger.warning("Matrix join failed for room {} ({})", room_id, type(exc).__name__)
            return _INVITE_RETRY_SECONDS

    async def _do_sync(self, timeout_ms: int = 30000) -> dict[str, Any] | None:
        if not self._session:
            return None
        params: dict[str, Any] = {
            "timeout": timeout_ms,
            "filter": json.dumps({"room": {"include_leave": True, "timeline": {"limit": 20}}}),
        }
        if self._since:
            params["since"] = self._since
        url = f"{self._homeserver}/_matrix/client/v3/sync"
        try:
            async with self._session.get(url, params=params, timeout=aiohttp.ClientTimeout(total=timeout_ms / 1000 + 30)) as resp:
                if resp.status == 200:
                    return await resp.json()
                if resp.status == 429:
                    data = await resp.json()
                    retry_ms = data.get("retry_after_ms", 300000)
                    self._rate_limited_until = time.time() + retry_ms / 1000
                    logger.warning("Matrix rate-limited, retry_after={}ms", retry_ms)
                else:
                    logger.warning("Matrix sync failed ({})", resp.status)
        except asyncio.TimeoutError:
            # A Matrix long-poll timeout is an expected empty sync cycle; the
            # caller immediately issues the next request while still running.
            pass
        except Exception as e:
            logger.error("Matrix sync error: {}", e)
        return None

    async def _on_event(self, room_id: str, evt: dict[str, Any]) -> bool:
        if evt.get("type") != "m.room.message":
            return True
        sender = evt.get("sender", "")
        if sender == self._user_id:
            return True
        content = evt.get("content", {})
        msgtype = content.get("msgtype", "")
        text = ""
        media: list[dict[str, str]] = []

        if msgtype == "m.text":
            text = content.get("body", "")
        elif msgtype in {"m.image", "m.file", "m.audio"}:
            mxc = content.get("url", "")
            name = content.get("filename") or content.get("body", "")
            mime_type = content.get("info", {}).get("mimetype", "")
            if mxc:
                local_path = await self._download_matrix_media(mxc, filename=name, mime_type=mime_type)
                if local_path:
                    media.append({"type": {"m.image": "image", "m.file": "file", "m.audio": "audio"}[msgtype],
                                  "url": local_path, "name": name, "mime_type": mime_type})
            text = content.get("body", "")
            if not media:
                text = "\n".join(part for part in (
                    text, "[附件未读取：下载失败、链接无效或加密附件不受支持。请提供文字内容。]",
                ) if part)

        if not text and not media:
            return True

        is_group = True  # Default to group for safety
        if self._allow_rooms and room_id not in self._allow_rooms:
            return True

        event = await self._handle_message(
            sender_id=sender, chat_id=room_id, text=text,
            media=media if media else None,
            reply_to_id=evt.get("event_id"),
            metadata={"msgtype": msgtype},
            is_group=is_group,
            event_id=self._native_event_id(room_id, evt.get("event_id")),
        )
        return event is not None

    async def _download_matrix_media(self, mxc_url: str, *, filename: str = "", mime_type: str = "") -> str | None:
        """Download a Matrix media file by converting mxc:// to an authenticated HTTP URL."""
        parts = mxc_url.removeprefix("mxc://").split("/", 1)
        if len(parts) != 2:
            logger.warning("Invalid mxc URL: {}", mxc_url[:60])
            return None

        server_name, media_id = parts

        async def fetch() -> bytes:
            download_url = (
                f"{self._homeserver}/_matrix/client/v1/media/download"
                f"/{server_name}/{media_id}"
            )
            if not self._session:
                raise RuntimeError("no session")
            data = await self._fetch_with_limit(
                self._session, download_url, max_bytes=self._max_media_download_bytes,
            )
            if data is None:
                return b""
            return data

        return await self._resolve_media_to_cache(mxc_url, "matrix", fetch,
                                                  suffix=self._media_suffix(filename, mime_type))
