"""QQ Bot channel — Official API v2 WebSocket gateway.

Connects to QQ Bot via WebSocket for receiving messages and REST API for sending.
Supports C2C (private), group, and guild message types.
Supports media/file sending via the QQ rich media API (msg_type=7).
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import random
import re
import time
from collections import OrderedDict
from contextvars import ContextVar
from pathlib import Path
from typing import Any

import aiohttp
from loguru import logger

from echo_agent.bus.events import ContentType, OutboundEvent
from echo_agent.bus.queue import MessageBus
from echo_agent.channels.base import BaseChannel, SendResult, DeliveryRejected
from echo_agent.channels.qqbot_media import (
    SendQueueItem,
    UploadCache,
    detect_media_kind,
    is_data_source,
    is_http_source,
    is_local_path,
    media_kind_to_file_type,
    parse_send_queue,
    read_local_file_as_base64,
    send_media_message,
    upload_media,
)
from echo_agent.config.schema import QQBotChannelConfig
from echo_agent.utils.text import normalize_markdown, split_message

_API_BASE = "https://api.sgroup.qq.com"
_SANDBOX_API = "https://sandbox.api.sgroup.qq.com"
_TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken"

_INTENTS = (1 << 25) | (1 << 30) | (1 << 12)
_MAX_MESSAGE_LENGTH = 4000
_DEDUP_TTL = 300
_SEND_RETRIES = 3
_RECONNECT_BACKOFFS = [2, 5, 10, 30, 60]
_RATE_LIMIT_BACKOFF = 300  # 5 minutes when rate-limited by REST API
# QQ has no stable error code for "markdown not permitted" — the API replies
# with plain-text words. Detect those, then cache the verdict per target so we
# probe markdown once instead of failing+retrying on every message. TTL lets a
# bot that later gets the permission granted re-probe automatically.
_MD_DENIED_MARKERS = ("markdown", "不允许", "无权限", "not allow", "permission")
_MD_UNSUPPORTED_TTL = 86400  # 24h: re-probe markdown capability after a day
_AT_MENTION_RE = re.compile(r"<@!?\d+>\s*")


def _extract_attachments(d: dict[str, Any]) -> list[dict[str, str]]:
    """Extract media info from QQ Bot API v2 attachments array."""
    media: list[dict[str, str]] = []
    for att in d.get("attachments", []):
        url = att.get("url", "")
        if not url:
            continue
        if not url.startswith(("http://", "https://")):
            url = f"https://{url}"
        ct = att.get("content_type", "").lower()
        if ct.startswith("image"):
            media.append({"type": "image", "url": url, "mime_type": ct})
        elif ct.startswith("video"):
            media.append({"type": "video", "url": url, "mime_type": ct})
        elif ct.startswith("audio"):
            media.append({"type": "audio", "url": url, "mime_type": ct})
        else:
            media.append({"type": "file", "url": url, "mime_type": ct})
    return media

_FILE_URL_RE = re.compile(
    r"(https?://\S+\.(?:docx?|xlsx?|pptx?|pdf|zip|rar|7z|tar|gz|csv|txt|md|json|xml|yaml|yml))"
    r"(?:\s|$|[)\]\"'])",
    re.IGNORECASE,
)


class QQBotChannel(BaseChannel):
    name = "qqbot"

    def __init__(self, config: QQBotChannelConfig, bus: MessageBus):
        super().__init__(config, bus)
        self._app_id = config.app_id
        self._app_secret = config.app_secret
        self._sandbox = config.sandbox
        self._markdown = config.markdown_support
        self._session: aiohttp.ClientSession | None = None
        self._ws: aiohttp.ClientWebSocketResponse | None = None
        self._ws_task: asyncio.Task | None = None
        self._heartbeat_task: asyncio.Task | None = None
        self._access_token: str = ""
        self._token_expires: float = 0
        self._token_lock = asyncio.Lock()
        self._seq: int | None = None
        self._session_id: str = ""
        self._heartbeat_interval: float = 41.25
        self._heartbeat_ack_received: bool = True
        self._gateway_url: str | None = None
        self._rate_limited_until: float = 0
        self._msg_seq: int = 0
        self._seen_messages: OrderedDict[str, float] = OrderedDict()
        self._chat_type_map: OrderedDict[str, str] = OrderedDict()
        self._max_chat_type_entries = 10000
        # Targets known to reject native markdown → expiry ts. Populated on the
        # first denied send so later messages go straight to plain text.
        self._md_unsupported: OrderedDict[str, float] = OrderedDict()
        self._max_md_unsupported_entries = 10000
        # Media support
        self._media_enabled = config.media_enabled
        # Per-instance, not a class attribute: uploads are conditional on config
        # here, so claiming file support unconditionally would let send_file
        # report success on a deployment that has media turned off.
        self.supports_files = bool(config.media_enabled)
        self._parse_tags = config.media_parse_tags
        self._max_file_size = config.media_max_file_size_mb * 1024 * 1024
        self._upload_cache: UploadCache | None = (
            UploadCache(max_size=config.media_upload_cache_size)
            if self._media_enabled else None
        )
        # Strong refs for per-message tasks: a bare create_task result can be
        # garbage-collected mid-execution and is invisible to stop().
        self._msg_tasks: set[asyncio.Task] = set()
        self._chunk_result: ContextVar[SendResult | None] = ContextVar("qqbot_chunk_result", default=None)

    def _spawn_msg_task(self, coro: Any) -> None:
        task = asyncio.create_task(coro)
        self._msg_tasks.add(task)
        task.add_done_callback(self._on_msg_task_done)

    def _on_msg_task_done(self, task: asyncio.Task) -> None:
        self._msg_tasks.discard(task)
        if not task.cancelled() and task.exception():
            logger.warning("QQBot message task failed: {}", task.exception())

    @property
    def _api_base(self) -> str:
        return _SANDBOX_API if self._sandbox else _API_BASE

    # ── Lifecycle ────────────────────────────────────────────────────────────

    async def start(self) -> None:
        self._session = aiohttp.ClientSession()
        await self._refresh_token()
        self._running = True
        self.bus.subscribe_outbound(self.name, self.send)
        self._ws_task = asyncio.create_task(self._ws_loop())
        logger.info("QQBot channel started")

    async def stop(self) -> None:
        self._running = False
        if self._ws_task:
            self._ws_task.cancel()
            try:
                await self._ws_task
            except asyncio.CancelledError:
                # stop() requested this websocket-loop cancellation and reaps it
                # before closing the shared HTTP session.
                pass
        await self._stop_heartbeat()
        if self._msg_tasks:
            tasks = list(self._msg_tasks)
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            self._msg_tasks.clear()
        if self._ws and not self._ws.closed:
            await self._ws.close()
        if self._session:
            await self._session.close()
        logger.info("QQBot channel stopped")

    # ── Dedup ────────────────────────────────────────────────────────────────

    def _is_duplicate(self, msg_id: str) -> bool:
        now = time.time()
        # Amortized O(1): only sweep entries from the front of the LRU as long
        # as they're stale, instead of rebuilding the whole dict each call.
        while self._seen_messages:
            oldest_id, oldest_ts = next(iter(self._seen_messages.items()))
            if now - oldest_ts < _DEDUP_TTL:
                break
            self._seen_messages.pop(oldest_id, None)
        if msg_id in self._seen_messages:
            self._seen_messages.move_to_end(msg_id)
            return True
        self._seen_messages[msg_id] = now
        return False

    def _next_msg_seq(self) -> int:
        self._msg_seq += 1
        return self._msg_seq

    def _set_chat_type(self, chat_id: str, chat_type: str) -> None:
        self._chat_type_map[chat_id] = chat_type
        self._chat_type_map.move_to_end(chat_id)
        while len(self._chat_type_map) > self._max_chat_type_entries:
            self._chat_type_map.popitem(last=False)

    def _markdown_allowed(self, chat_id: str, msg_type: str) -> bool:
        """Whether this send should use QQ native markdown (msg_type=2).

        Guild ``channel`` messages are plain content and never use markdown.
        A target that previously rejected markdown is skipped until its cache
        entry expires, so we don't re-fail on every message.
        """
        if not self._markdown or msg_type == "channel":
            return False
        expiry = self._md_unsupported.get(chat_id)
        if expiry is not None:
            if time.time() < expiry:
                return False
            # Entry expired: drop it and re-probe markdown this send.
            self._md_unsupported.pop(chat_id, None)
        return True

    def _mark_markdown_unsupported(self, chat_id: str) -> None:
        self._md_unsupported[chat_id] = time.time() + _MD_UNSUPPORTED_TTL
        self._md_unsupported.move_to_end(chat_id)
        while len(self._md_unsupported) > self._max_md_unsupported_entries:
            self._md_unsupported.popitem(last=False)

    @staticmethod
    def _is_markdown_denied(body: str) -> bool:
        """Heuristic: does a 400/403 body indicate markdown isn't permitted?

        QQ returns no stable code for this, so we match on the words it uses.
        Requiring "markdown" to co-occur with a denial word avoids treating an
        unrelated permission error as a markdown problem.
        """
        low = body.lower()
        if "markdown" not in low:
            return False
        return any(marker in low for marker in _MD_DENIED_MARKERS if marker != "markdown")

    # ── Send ─────────────────────────────────────────────────────────────────

    def supports_report_file(self, path: Path, route: dict[str, str]) -> bool:
        return (self.supports_files and route.get("msg_type") != "channel"
                and path.suffix.lower() not in {".md", ".txt"} and path.stat().st_size <= self._max_file_size)

    async def send(self, event: OutboundEvent) -> SendResult | None:
        if not self.should_deliver(event):
            return SendResult(success=True, skipped=True)
        if not self._session:
            return SendResult(success=False, error="session not initialized")
        await self._ensure_token()
        chat_id = event.chat_id
        backup = event.is_scheduled_backup
        msg_type = event.metadata.get("msg_type") or ("group" if backup else self._chat_type_map.get(chat_id, "group"))
        if backup:
            if (not self._media_enabled or msg_type == "channel") and any(
                block.type != ContentType.TEXT and block.url for block in event.content
            ):
                return SendResult(success=False, error="QQ Bot destination cannot send this report attachment")
        else:
            event.metadata.setdefault("msg_type", msg_type)
        msg_id = event.reply_to_id or ""

        send_queue: list[SendQueueItem] = []
        for block in event.content:
            if block.type == ContentType.TEXT and block.text:
                if self._media_enabled and self._parse_tags and not backup:
                    send_queue.extend(parse_send_queue(block.text))
                else:
                    send_queue.append(SendQueueItem(kind="text", content=block.text))
            elif self._media_enabled and block.type in (
                ContentType.IMAGE, ContentType.AUDIO, ContentType.VIDEO, ContentType.FILE,
            ):
                kind = self._content_type_to_kind(block.type, block.url or "", block.mime_type)
                send_queue.append(SendQueueItem(kind=kind, content=block.url or ""))

        if self._media_enabled and not backup:
            send_queue = self._detect_file_urls_in_text(send_queue)

        if not send_queue:
            text = event.text or ""
            if text:
                send_queue.append(SendQueueItem(kind="text", content=text))

        parts, actions = [], []
        for i, item in enumerate(send_queue):
            reply = msg_id if i == 0 else ""
            if item.kind == "text":
                # Keep chunk boundaries stable when a target's markdown cache
                # changes during a retry. The transport downgrades each chunk.
                keep_inline = self._markdown and msg_type != "channel"
                normalized = normalize_markdown(item.content, keep_inline=keep_inline)
                chunks = self._split_text(normalized)
                for index, chunk in enumerate(chunks):
                    parts.append(json.dumps(["text", chunk], ensure_ascii=False))
                    actions.append(("text", chunk, reply if index == 0 else "", None))
            else:
                digest = ""
                prepared_file = None
                if is_local_path(item.content):
                    def fingerprint_file(source):
                        with Path(source).open("rb") as file:
                            data = file.read(self._max_file_size + 1)
                        if not data or len(data) > self._max_file_size:
                            raise ValueError("QQBot attachment is empty or exceeds the file size limit")
                        return hashlib.sha256(data).hexdigest(), (base64.b64encode(data).decode("ascii"), Path(source).name)
                    try:
                        digest, prepared_file = await asyncio.to_thread(fingerprint_file, item.content)
                    except (OSError, ValueError) as exc:
                        return SendResult(success=False, error=self.safe_delivery_error(exc))
                parts.append(json.dumps([item.kind, item.content, digest], ensure_ascii=False))
                actions.append(("media", item, reply, prepared_file))

        if not parts:
            return SendResult(success=False, error="empty send queue")
        async def send_part(index, part):
            kind, payload, reply, prepared_file = actions[index]
            self._chunk_result.set(None)
            if kind == "text":
                ok = await self._send_chunk(chat_id, payload, msg_type, reply)
            elif backup:
                ok = await self._send_media(chat_id, msg_type, payload, reply, prepared_file=prepared_file,
                                            notify_failure=False)
            else:
                ok = await self._send_media(chat_id, msg_type, payload, reply, prepared_file=prepared_file) if prepared_file else await self._send_media(chat_id, msg_type, payload, reply)
            return self._chunk_result.get() or SendResult(
                success=ok, error="" if ok else "QQBot send outcome unknown", delivery_unknown=not ok)
        async def before_send(index, part):
            if index > 0:
                await asyncio.sleep(0.5)
        return await self.send_parts(event, parts, send_part, before_send=before_send)

    async def _send_media(
        self, chat_id: str, msg_type: str, item: SendQueueItem, reply_to: str,
        *, prepared_file: tuple[str, str] | None = None, notify_failure: bool = True,
    ) -> bool:
        if msg_type == "channel":
            logger.warning("QQBot: media not supported for channel type, sending as text")
            return await self._send_chunk(chat_id, f"[{item.kind}] {item.content}", msg_type, reply_to)
        if not self._session:
            return False

        scope = "c2c" if msg_type == "c2c" else "group"
        file_type = media_kind_to_file_type(item.kind)
        source = item.content
        message_started = False

        try:
            url = ""
            file_data = ""
            file_name = ""

            if prepared_file is not None:
                file_data, file_name = prepared_file
            elif is_http_source(source):
                url = source
            elif is_data_source(source):
                m = re.match(r"^data:[^;]+;base64,(.+)$", source, re.DOTALL)
                if m:
                    file_data = m.group(1)
                else:
                    raise ValueError(f"Invalid data URL: {source[:50]}")
            elif is_local_path(source):
                file_data, file_name = read_local_file_as_base64(
                    source, self._max_file_size,
                )
            else:
                raise ValueError(f"Unsupported media source: {source[:80]}")

            result = await upload_media(
                self._session, self._api_base, self._auth_headers(),
                scope, chat_id, file_type,
                url=url, file_data=file_data, file_name=file_name,
                cache=self._upload_cache,
            )
            message_started = True
            receipt = await send_media_message(
                self._session, self._api_base, self._auth_headers(),
                scope, chat_id, result["file_info"],
                self._next_msg_seq(),
                msg_id=reply_to,
            )
            if not isinstance(receipt, dict) or not isinstance(receipt.get("id"), str) or not receipt["id"]:
                self._chunk_result.set(SendResult(success=False, error="QQBot media receipt missing", delivery_unknown=True))
                return False
            self._chunk_result.set(SendResult(success=True, message_id=receipt["id"]))
            logger.info("QQBot media sent: {} → {}/{}", item.kind, scope, chat_id)
            return True
        except FileNotFoundError as e:
            logger.error("QQBot media file not found: {}", e)
            if notify_failure:
                await self._send_chunk(chat_id, f"[文件未找到] {source}", msg_type, reply_to)
            self._chunk_result.set(SendResult(success=False, error=str(e)))
            return False
        except Exception as e:
            logger.error("QQBot media send failed ({}): {}", item.kind, e)
            if notify_failure:
                await self._send_chunk(chat_id, f"[媒体发送失败] {e}", msg_type, reply_to)
            self._chunk_result.set(SendResult(success=False, error=self.safe_delivery_error(e),
                                               delivery_unknown=message_started and not isinstance(e, DeliveryRejected)))
            return False

    @staticmethod
    def _content_type_to_kind(ct: ContentType, url: str, mime: str) -> str:
        if ct == ContentType.IMAGE:
            return "image"
        if ct == ContentType.AUDIO:
            return "voice"
        if ct == ContentType.VIDEO:
            return "video"
        if ct == ContentType.FILE:
            return detect_media_kind(url, mime)
        return "file"

    @staticmethod
    def _detect_file_urls_in_text(queue: list[SendQueueItem]) -> list[SendQueueItem]:
        """Scan text items for bare file URLs and split them into media items."""
        result: list[SendQueueItem] = []
        for item in queue:
            if item.kind != "text":
                result.append(item)
                continue
            last_end = 0
            found = False
            for m in _FILE_URL_RE.finditer(item.content):
                found = True
                before = item.content[last_end:m.start()].strip()
                if before:
                    result.append(SendQueueItem(kind="text", content=before))
                url = m.group(1)
                kind = detect_media_kind(url)
                result.append(SendQueueItem(kind=kind, content=url))
                last_end = m.end()
            if found:
                after = item.content[last_end:].strip()
                if after:
                    result.append(SendQueueItem(kind="text", content=after))
            else:
                result.append(item)
        return result

    async def _send_chunk(self, chat_id: str, text: str, msg_type: str, reply_to: str) -> bool:
        self._chunk_result.set(None)
        def failed(error, unknown=False):
            self._chunk_result.set(SendResult(success=False, error=error, delivery_unknown=unknown))
            return False
        seq = self._next_msg_seq()
        using_markdown = self._markdown_allowed(chat_id, msg_type)
        if msg_type == "channel":
            url = f"{self._api_base}/channels/{chat_id}/messages"
            payload: dict[str, Any] = {"content": text}
            if reply_to:
                payload["msg_id"] = reply_to
        else:
            if msg_type == "c2c":
                url = f"{self._api_base}/v2/users/{chat_id}/messages"
            else:
                url = f"{self._api_base}/v2/groups/{chat_id}/messages"
            if using_markdown:
                payload = {"markdown": {"content": text}, "msg_type": 2, "msg_seq": seq}
            else:
                payload = {"content": self._plain_chunk(text), "msg_type": 0, "msg_seq": seq}
            if reply_to:
                payload["msg_id"] = reply_to

        attempt = 0
        token_refreshes = 0
        msg_id_drops = 0
        md_downgrades = 0
        while attempt < _SEND_RETRIES:
            try:
                async with self._session.post(url, json=payload, headers=self._auth_headers()) as resp:
                    if resp.status < 400:
                        data = await resp.json()
                        if not isinstance(data, dict) or not isinstance(data.get("id"), str) or not data["id"]:
                            return failed("QQBot send receipt missing", unknown=True)
                        self._chunk_result.set(SendResult(success=True, message_id=data["id"]))
                        return True
                    body = await resp.text()
                    if resp.status == 400 and "40034024" in body and "msg_id" in payload:
                        # Stale msg_id is a payload fixup, not a transport
                        # failure — retry without consuming the retry budget,
                        # but cap it so we can't loop forever.
                        if msg_id_drops >= 1:
                            logger.warning("QQBot msg_id drop already attempted; giving up")
                            return failed("QQBot reply reference rejected")
                        msg_id_drops += 1
                        logger.info("QQBot msg_id expired, retrying without reply reference")
                        payload.pop("msg_id", None)
                        continue
                    if resp.status == 401:
                        # Token expired mid-flight: refresh and retry without
                        # consuming the retry budget. Cap refresh attempts
                        # so a misconfigured app_id can't spin forever.
                        if token_refreshes >= 2:
                            logger.warning("QQBot 401 persists after token refresh; giving up")
                            return failed("QQBot authentication rejected")
                        token_refreshes += 1
                        logger.info("QQBot token expired during send, refreshing")
                        self._token_expires = 0
                        await self._refresh_token()
                        continue
                    if (
                        resp.status in (400, 403)
                        and using_markdown
                        and self._is_markdown_denied(body)
                    ):
                        # Bot lacks native-markdown permission for this target.
                        # Downgrade this send to plain text and remember the
                        # target so later messages skip markdown entirely. This
                        # is a payload fixup, so it doesn't consume the retry
                        # budget; cap it so a persistent 400 can't loop.
                        if md_downgrades >= 1:
                            logger.warning("QQBot markdown downgrade already attempted; giving up")
                            return failed("QQBot message format rejected")
                        md_downgrades += 1
                        self._mark_markdown_unsupported(chat_id)
                        using_markdown = False
                        plain = self._plain_chunk(text)
                        payload = {"content": plain, "msg_type": 0, "msg_seq": seq}
                        if reply_to:
                            payload["msg_id"] = reply_to
                        logger.info(
                            "QQBot markdown not permitted for {}, downgrading to plain text",
                            chat_id,
                        )
                        continue
                    if resp.status in (400, 403, 404):
                        logger.warning("QQBot send permanent error ({}): {}", resp.status, body[:200])
                        return failed(f"QQBot HTTP {resp.status}: {body[:200]}")
                    if resp.status >= 500:
                        return failed(f"QQBot HTTP {resp.status}: outcome unknown", unknown=True)
                    if resp.status != 429:
                        return failed(f"QQBot HTTP {resp.status}: request rejected")
                    logger.warning("QQBot send error ({}), retry {}/{}: {}", resp.status, attempt + 1, _SEND_RETRIES, body[:200])
            except Exception as e:
                logger.error("QQBot send exception ({})", type(e).__name__)
                return failed(f"QQBot transport failure ({type(e).__name__})", unknown=True)
            attempt += 1
            if attempt < _SEND_RETRIES:
                await asyncio.sleep(1 * attempt)
        return failed("QQBot rate limit retry budget exhausted")

    @staticmethod
    def _plain_chunk(text: str) -> str:
        if not text.strip():
            return text
        leading = text[:len(text) - len(text.lstrip())]
        trailing = text[len(text.rstrip()):]
        return leading + normalize_markdown(text, keep_inline=False) + trailing

    @staticmethod
    def _split_text(text: str) -> list[str]:
        return split_message(text, _MAX_MESSAGE_LENGTH, preserve_whitespace=True)

    # ── WebSocket ────────────────────────────────────────────────────────────

    async def _ws_loop(self) -> None:
        backoff_idx = 0
        while self._running:
            # Respect rate limit cooldown
            wait_until = self._rate_limited_until - time.time()
            if wait_until > 0:
                logger.info("QQBot rate-limited, waiting {:.0f}s", wait_until)
                await asyncio.sleep(wait_until)
            try:
                await self._connect_and_listen()
                backoff_idx = 0
            except asyncio.CancelledError:
                break
            except Exception as e:
                logger.error("QQBot WS error: {}", e)
            if self._running:
                delay = _RECONNECT_BACKOFFS[min(backoff_idx, len(_RECONNECT_BACKOFFS) - 1)]
                logger.info("QQBot reconnecting in {}s", delay)
                await asyncio.sleep(delay)
                backoff_idx += 1

    async def _connect_and_listen(self) -> None:
        if not self._session:
            return
        await self._ensure_token()
        gw_url = self._gateway_url or await self._get_gateway()
        if not gw_url:
            logger.error("Failed to get QQBot gateway URL")
            return
        self._gateway_url = gw_url

        timeout = aiohttp.ClientTimeout(total=20)
        try:
            self._ws = await self._session.ws_connect(gw_url, timeout=timeout)
        except Exception:
            # Cached URL may be stale, fetch a fresh one on next attempt
            self._gateway_url = None
            raise

        try:
            async for msg in self._ws:
                if msg.type == aiohttp.WSMsgType.TEXT:
                    # Commit resume sequence only after ordered local admission.
                    # A stalled busy notice must not starve heartbeat handling.
                    await asyncio.wait_for(self._handle_ws_message(json.loads(msg.data)), timeout=10)
                elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                    break
        finally:
            await self._stop_heartbeat()
            if not self._ws.closed:
                await self._ws.close()

        close_code = self._ws.close_code if self._ws else None
        if close_code:
            self._handle_close_code(close_code)

    def _handle_close_code(self, code: int | None) -> None:
        if code == 4004:
            logger.warning("QQBot: invalid token (4004), will refresh")
            self._token_expires = 0
        elif code in (4006, 4007, 4009):
            logger.warning("QQBot: session invalid ({}), clearing", code)
            self._session_id = ""
            self._seq = None
        elif code == 4008:
            logger.warning("QQBot: rate limited (4008), backing off {}s", _RATE_LIMIT_BACKOFF)
            self._rate_limited_until = time.time() + _RATE_LIMIT_BACKOFF

    async def _handle_ws_message(self, data: dict[str, Any]) -> None:
        op = data.get("op")
        s = data.get("s")
        t = data.get("t")
        d = data.get("d", {})

        if op == 10:  # HELLO
            self._heartbeat_interval = d.get("heartbeat_interval", 41250) / 1000 * 0.8
            await self._stop_heartbeat()
            self._heartbeat_ack_received = True
            if self._session_id and self._seq is not None:
                await self._send_ws({"op": 6, "d": {
                    "token": f"QQBot {self._access_token}",
                    "session_id": self._session_id,
                    "seq": self._seq,
                }})
            else:
                await self._send_ws({"op": 2, "d": {
                    "token": f"QQBot {self._access_token}",
                    "intents": _INTENTS,
                    "shard": [0, 1],
                    "properties": {"$os": "linux", "$browser": "echo-agent", "$device": "echo-agent"},
                }})
            self._heartbeat_task = asyncio.create_task(self._heartbeat_loop())
        elif op == 0:  # DISPATCH
            if t == "READY":
                self._session_id = d.get("session_id", "")
                logger.info("QQBot ready, session={}", self._session_id)
            elif t == "RESUMED":
                logger.info("QQBot session resumed")
            elif t in ("AT_MESSAGE_CREATE", "MESSAGE_CREATE", "GUILD_AT_MESSAGE_CREATE"):
                if await self._on_channel_message(d) is False:
                    if self._ws and not self._ws.closed:
                        await self._ws.close()
                    return
            elif t == "GROUP_AT_MESSAGE_CREATE":
                if await self._on_group_message(d) is False:
                    if self._ws and not self._ws.closed:
                        await self._ws.close()
                    return
            elif t in ("C2C_MESSAGE_CREATE", "DIRECT_MESSAGE_CREATE"):
                if await self._on_c2c_message(d) is False:
                    if self._ws and not self._ws.closed:
                        await self._ws.close()
                    return
        elif op == 7:  # RECONNECT
            logger.info("QQBot: server requested reconnect")
            if self._ws and not self._ws.closed:
                await self._ws.close()
        elif op == 9:  # INVALID SESSION
            logger.warning("QQBot: invalid session")
            self._session_id = ""
            self._seq = None
            if self._ws and not self._ws.closed:
                await self._ws.close()
        elif op == 1:  # Acknowledge a heartbeat sent by the server.
            await self._send_ws({"op": 11})
        elif op == 11:  # Acknowledge our outstanding heartbeat.
            self._heartbeat_ack_received = True
        if isinstance(s, int) and (self._seq is None or s > self._seq):
            self._seq = s

    # ── Event handlers ───────────────────────────────────────────────────────

    async def _accept_native_message(self, msg_id: str, **kwargs: Any) -> bool:
        try:
            accepted = await self._handle_message(**kwargs)
        except (Exception, asyncio.CancelledError):
            self._seen_messages.pop(msg_id, None)
            raise
        if accepted is None:
            self._seen_messages.pop(msg_id, None)
            return False
        return True

    async def _on_channel_message(self, d: dict[str, Any]) -> bool:
        author = d.get("author") or {}
        if author.get("bot"):
            return True
        sender_id = str(author.get("id", ""))
        if not self.is_allowed(sender_id):
            return True
        channel_id = str(d.get("channel_id", ""))
        content = str(d.get("content", "")).strip()
        msg_id = str(d.get("id", ""))
        if not msg_id or self._is_duplicate(msg_id):
            return True
        content = _AT_MENTION_RE.sub("", content).strip()
        media = _extract_attachments(d)
        if not content and not media:
            return True
        self._set_chat_type(channel_id, "channel")
        return await self._accept_native_message(msg_id,
            sender_id=sender_id, chat_id=channel_id, text=content,
            media=media or None,
            reply_to_id=msg_id, metadata={"msg_type": "channel", "guild_id": d.get("guild_id", "")},
            is_group=True,
            event_id=self._native_event_id(channel_id, msg_id),
        )

    async def _on_group_message(self, d: dict[str, Any]) -> bool:
        author = d.get("author") or {}
        sender_id = str(author.get("member_openid", author.get("id", "")))
        if not self.is_allowed(sender_id):
            return True
        group_id = str(d.get("group_openid", d.get("group_id", "")))
        content = str(d.get("content", "")).strip()
        msg_id = str(d.get("id", ""))
        if not msg_id or self._is_duplicate(msg_id):
            return True
        content = _AT_MENTION_RE.sub("", content).strip()
        media = _extract_attachments(d)
        if not content and not media:
            return True
        self._set_chat_type(group_id, "group")
        return await self._accept_native_message(msg_id,
            sender_id=sender_id, chat_id=group_id, text=content,
            media=media or None,
            reply_to_id=msg_id, metadata={"msg_type": "group"},
            is_group=True,
            event_id=self._native_event_id(group_id, msg_id),
        )

    async def _on_c2c_message(self, d: dict[str, Any]) -> bool:
        author = d.get("author") or {}
        sender_id = str(author.get("user_openid", author.get("id", "")))
        if not self.is_allowed(sender_id):
            return True
        content = str(d.get("content", "")).strip()
        msg_id = str(d.get("id", ""))
        if not msg_id or self._is_duplicate(msg_id):
            return True
        media = _extract_attachments(d)
        if not content and not media:
            return True
        self._set_chat_type(sender_id, "c2c")
        return await self._accept_native_message(msg_id,
            sender_id=sender_id, chat_id=sender_id, text=content,
            media=media or None,
            reply_to_id=msg_id, metadata={"msg_type": "c2c"},
            event_id=self._native_event_id(sender_id, msg_id),
        )

    # ── Heartbeat ────────────────────────────────────────────────────────────

    async def _stop_heartbeat(self) -> None:
        task, self._heartbeat_task = self._heartbeat_task, None
        if task:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def _heartbeat_loop(self) -> None:
        try:
            await asyncio.sleep(self._heartbeat_interval * random.random())
            while self._running and self._ws and not self._ws.closed:
                if not self._heartbeat_ack_received:
                    logger.warning("QQBot: heartbeat ACK not received, reconnecting")
                    if self._ws and not self._ws.closed:
                        await self._ws.close()
                    break
                self._heartbeat_ack_received = False
                await self._send_ws({"op": 1, "d": self._seq})
                await asyncio.sleep(self._heartbeat_interval)
        except asyncio.CancelledError:
            # Cancellation is the expected heartbeat shutdown signal; the
            # websocket owner handles the surrounding reconnect/stop state.
            pass

    async def _send_ws(self, data: dict[str, Any]) -> None:
        if self._ws and not self._ws.closed:
            await self._ws.send_json(data)

    # ── Auth ─────────────────────────────────────────────────────────────────

    async def _refresh_token(self) -> None:
        if not self._session:
            return
        async with self._token_lock:
            if time.time() < self._token_expires:
                return
            payload = {"appId": self._app_id, "clientSecret": self._app_secret}
            try:
                async with self._session.post(_TOKEN_URL, json=payload) as resp:
                    data = await resp.json()
                    token = data.get("access_token", "")
                    if not token:
                        # Empty token = silent failure. Do not extend the
                        # expiry window or the next call will skip refresh
                        # forever and every API call will 401.
                        logger.error("QQBot token refresh returned empty token: {}", data)
                        return
                    self._access_token = token
                    expires_in = int(data.get("expires_in", 7200))
                    self._token_expires = time.time() + expires_in - 60
                    logger.info("QQBot access token refreshed")
            except Exception as e:
                logger.error("QQBot token refresh failed: {}", e)

    async def _ensure_token(self) -> None:
        if time.time() >= self._token_expires:
            await self._refresh_token()

    def _auth_headers(self) -> dict[str, str]:
        return {"Authorization": f"QQBot {self._access_token}"}

    async def _get_gateway(self) -> str | None:
        if not self._session:
            return None
        url = f"{self._api_base}/gateway"
        try:
            async with self._session.get(url, headers=self._auth_headers()) as resp:
                data = await resp.json()
                err_code = data.get("code") or data.get("err_code")
                if err_code:
                    logger.error("QQBot gateway error: code={} msg={}", err_code, data.get("message") or data.get("err_msg"))
                    if "频率限制" in str(data.get("message") or data.get("err_msg") or "") or err_code == 40023001:
                        self._rate_limited_until = time.time() + _RATE_LIMIT_BACKOFF
                    return None
                return data.get("url")
        except Exception as e:
            logger.error("QQBot gateway fetch failed: {}", e)
            return None
