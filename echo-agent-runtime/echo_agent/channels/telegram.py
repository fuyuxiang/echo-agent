"""Telegram channel — Bot API with long polling."""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
from pathlib import Path
from typing import Any

import aiohttp
from loguru import logger

from echo_agent.bus.events import OutboundEvent
from echo_agent.bus.queue import MessageBus
from echo_agent.channels.base import BaseChannel, ChannelStartupError, DeliveryRejected, SendResult
from echo_agent.config.schema import TelegramChannelConfig
from echo_agent.utils.text import split_message, split_encoded_message
from echo_agent.bus.events import PollRequest

_API = "https://api.telegram.org/bot{token}/{method}"
_MAX_TEXT = 4096

# Telegram's `parse_mode=HTML` rejects `<`, `>` and `&` that aren't part of
# a known tag. The agent's text passes straight through with whatever the
# LLM wrote — code with generics (`Foo<T>`), shell redirections (`> /dev/null`),
# comparisons (`a & b`), and ampersands all show up in real replies and each
# one makes Telegram return 400, dropping the whole message. Escape the three
# metacharacters so the reply always lands. Callers that genuinely want
# bold/italic markup can mark the event with metadata["telegram_markup"]
# = True to opt out.
_TG_HTML_UNSAFE_RE = re.compile(r"[<>&]")
_TG_HTML_ESCAPE = {"<": "&lt;", ">": "&gt;", "&": "&amp;"}


def _escape_html(text: str) -> str:
    return _TG_HTML_UNSAFE_RE.sub(lambda m: _TG_HTML_ESCAPE[m.group(0)], text)
_RECONNECT_BACKOFFS = [2, 5, 10, 30, 60]


class _TelegramRateLimited(DeliveryRejected):
    """Telegram refused a request and supplied a polling retry window."""


def _offset_path(data_dir: Path, bot_id: str) -> Path:
    return data_dir / f"{bot_id}.offset.json"


def _load_offset(data_dir: Path, bot_id: str) -> int:
    """Read the persisted long-poll offset for this bot.

    Returns 0 for any non-happy path — no saved state, unreadable file, or
    structurally wrong JSON (e.g. a top-level list instead of an object). The
    file is keyed by ``bot_id`` (the filename), so a different bot naturally
    reads a different file and a token rotation on the *same* bot keeps its
    offset; there is no token check to get wrong."""
    path = _offset_path(data_dir, bot_id)
    if not path.exists():
        return 0
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return int(data["offset"])
    except (OSError, ValueError, TypeError, KeyError) as e:
        logger.debug("telegram: failed to load offset, starting from 0: {}", e)
        return 0


def _save_offset(data_dir: Path, bot_id: str, offset: int) -> bool:
    """Persist the offset atomically: write to a temp file then ``os.replace``
    so a crash mid-write leaves the previous good file intact rather than a
    truncated one."""
    path = _offset_path(data_dir, bot_id)
    tmp = path.with_name(f"{path.name}.tmp")
    try:
        tmp.write_text(json.dumps({"offset": offset}), encoding="utf-8")
        os.replace(tmp, path)
        return True
    except OSError as e:
        logger.warning("telegram: failed to save offset: {}", e)
        return False


class TelegramChannel(BaseChannel):
    name = "telegram"
    supports_edit = True
    supports_reactions = True

    def __init__(self, config: TelegramChannelConfig, bus: MessageBus):
        super().__init__(config, bus)
        self._token = config.token
        self._session: aiohttp.ClientSession | None = None
        self._poll_task: asyncio.Task | None = None
        self._offset = 0
        self._rate_limited_until: float = 0
        self._group_policy = config.group_policy
        self._bot_id: str = ""
        self._bot_username: str = ""
        self._receive_status = "connecting"
        self._startup_error_code = ""
        data_dir = config.data_dir or os.path.expanduser("~/.echo-agent/data/telegram")
        self._data_dir = Path(data_dir)

    async def start(self) -> None:
        self._receive_status = "connecting"
        self._startup_error_code = ""
        connector = None
        if self.config.proxy:
            from aiohttp_socks import ProxyConnector
            connector = ProxyConnector.from_url(self.config.proxy)
        self._session = aiohttp.ClientSession(connector=connector)
        try:
            ready = await self._prepare_polling()
        except (Exception, asyncio.CancelledError):
            session = self._session
            self._session = None
            await session.close()
            raise
        self._running = True
        self.bus.subscribe_outbound(self.name, self.send)
        self._poll_task = asyncio.create_task(self._poll_loop() if ready else self._retry_polling_start())
        logger.info("Telegram channel started")

    async def _prepare_polling(self) -> bool:
        webhook = await self._polling_start_request("getWebhookInfo")
        if not isinstance(webhook, dict) or not isinstance(webhook.get("url"), str):
            return False
        if webhook["url"] and not self.config.allow_webhook_migration:
            raise ChannelStartupError(
                "telegram_webhook_conflict",
                "Telegram has an active webhook. Remove it at the source or authorize migration in Settings.",
            )

        me = await self._polling_start_request("getMe")
        if not isinstance(me, dict) or type(me.get("id")) is not int or me["id"] <= 0:
            return False
        bot_id = str(me["id"])
        try:
            self._data_dir.mkdir(parents=True, exist_ok=True)
        except OSError as e:
            logger.warning("telegram: cannot create offset dir {}: {}", self._data_dir, e)
        if webhook["url"]:
            # Persist the offset reset before the mode change. If the request
            # applies but times out, the next successful probe sees no webhook.
            if not _save_offset(self._data_dir, bot_id, 0):
                raise ChannelStartupError(
                    "telegram_migration_offset_unavailable",
                    "Telegram webhook migration requires a writable offset directory.",
                )
            removed = await self._polling_start_request("deleteWebhook", json={"drop_pending_updates": False})
            if removed is not True:
                return False
            logger.info("Telegram switched from webhook delivery to polling and retained pending updates")

        self._bot_id = bot_id
        self._bot_username = me.get("username", "")
        logger.info("Telegram bot: @{}", self._bot_username)
        self._offset = _load_offset(self._data_dir, bot_id)
        self._receive_status = "normal"
        return True

    def receive_health(self) -> dict[str, str]:
        return {"status": self._receive_status, "error_code": self._startup_error_code}

    async def _polling_start_request(self, method: str, **kwargs: Any) -> Any:
        try:
            return await self._api(method, timeout=aiohttp.ClientTimeout(total=5), _raise_delivery=True, **kwargs)
        except _TelegramRateLimited:
            # The Bot API handler recorded the retry window already.
            return None
        except DeliveryRejected:
            raise ChannelStartupError(
                "telegram_startup_rejected",
                "Telegram refused the polling setup. Check the bot token and webhook configuration.",
            ) from None
        except RuntimeError:
            # A transport or upstream error is eligible for a fresh preflight.
            # Re-reading webhook state also resolves an uncertain deletion.
            pass
        return None

    async def _retry_polling_start(self) -> None:
        backoff_idx = 0
        while self._running:
            delay = max(_RECONNECT_BACKOFFS[backoff_idx], self._rate_limited_until - time.time())
            logger.info("Telegram polling setup will retry in {:.0f}s", delay)
            await asyncio.sleep(delay)
            try:
                if await self._prepare_polling():
                    await self._poll_loop()
                    return
            except ChannelStartupError as exc:
                logger.error("{}", exc)
                self._receive_status = "blocked"
                self._startup_error_code = exc.code
                self._running = False
                self.bus.unsubscribe_outbound(self.name, self.send)
                if self._session:
                    await self._session.close()
                    self._session = None
                return
            backoff_idx = min(backoff_idx + 1, len(_RECONNECT_BACKOFFS) - 1)

    async def stop(self) -> None:
        self._running = False
        if self._poll_task:
            self._poll_task.cancel()
            try:
                await self._poll_task
            except asyncio.CancelledError:
                # stop() deliberately cancels and awaits the polling loop before
                # releasing its HTTP session.
                pass
        if self._session:
            await self._session.close()

    async def send(self, event: OutboundEvent) -> SendResult | None:
        text = event.text or ""
        if not text:
            return None
        # Default: escape HTML metacharacters so any character the LLM emits
        # lands. Set metadata["telegram_markup"] = True to send pre-formatted
        # HTML and skip escaping.
        if not event.metadata.get("telegram_markup"):
            # Split before escaping, while budgeting the escaped payload. This
            # never cuts an entity such as &amp; in half at a message boundary.
            chunks = [_escape_html(part) for part in split_encoded_message(
                text, _MAX_TEXT, lambda part: len(_escape_html(part)),
            )]
        else:
            chunks = self._chunk_text(text, _MAX_TEXT)
        chat_id = event.chat_id
        async def send_part(index, chunk):
            reply_to = event.reply_to_id if index == 0 else None
            payload = {
                "chat_id": chat_id,
                "text": chunk,
                "parse_mode": "HTML",
                **({"reply_to_message_id": reply_to} if reply_to else {}),
            }
            try:
                result = await self._api("sendMessage", _raise_delivery=True, json=payload)
            except DeliveryRejected as exc:
                if reply_to and "replied" in str(exc).lower():
                    payload.pop("reply_to_message_id", None)
                    result = await self._api("sendMessage", _raise_delivery=True, json=payload)
                else:
                    raise
            send_result = self._send_result(result, "Telegram sendMessage failed")
            if not isinstance(result, dict) or not result.get("message_id"):
                return SendResult(success=False, error="Telegram send receipt missing", delivery_unknown=True)
            return send_result
        return await self.send_parts(event, chunks, send_part)

    async def edit_message(
        self,
        chat_id: str,
        message_id: str,
        text: str,
        *,
        metadata: dict[str, Any] | None = None,
        finalize: bool = False,
    ) -> SendResult:
        if not text:
            return SendResult(success=False, message_id=message_id, error="empty text")
        # Mirror send(): escape HTML unless the caller marked the text as
        # pre-formatted Telegram markup.
        if not (metadata or {}).get("telegram_markup"):
            text = _escape_html(text)
        try:
            result = await self._api("editMessageText", _raise_delivery=True, json={
                "chat_id": chat_id, "message_id": message_id, "text": text, "parse_mode": "HTML",
            })
        except DeliveryRejected as exc:
            if "message is not modified" in str(exc).lower():
                return SendResult(success=True, message_id=message_id)
            return SendResult(success=False, message_id=message_id, error=str(exc))
        except Exception as exc:
            return SendResult(success=False, message_id=message_id, error=type(exc).__name__, delivery_unknown=True)
        if result is None:
            return SendResult(success=False, error="Telegram edit result unknown", delivery_unknown=True)
        return self._send_result(result, "Telegram editMessageText failed", fallback_message_id=message_id)

    async def send_typing(self, chat_id: str, metadata: dict[str, Any] | None = None) -> None:
        await self._api("sendChatAction", json={"chat_id": chat_id, "action": "typing"})

    async def send_reaction(self, chat_id: str, message_id: str, emoji: str, metadata: dict[str, Any] | None = None) -> SendResult:
        if not getattr(self.config, "reactions_enabled", True):
            return SendResult(success=False, error="reactions disabled")
        result = await self._api("setMessageReaction", json={
            "chat_id": chat_id,
            "message_id": message_id,
            "reaction": [{"type": "emoji", "emoji": emoji}],
        })
        if result is not None:
            return SendResult(success=True)
        return SendResult(success=False, error="Telegram setMessageReaction failed")

    async def remove_reaction(self, chat_id: str, message_id: str, emoji: str, metadata: dict[str, Any] | None = None) -> SendResult:
        if not getattr(self.config, "reactions_enabled", True):
            return SendResult(success=False, error="reactions disabled")
        result = await self._api("setMessageReaction", json={
            "chat_id": chat_id,
            "message_id": message_id,
            "reaction": [],
        })
        if result is not None:
            return SendResult(success=True)
        return SendResult(success=False, error="Telegram remove reaction failed")

    async def send_poll(self, chat_id: str, poll: PollRequest, metadata: dict[str, Any] | None = None) -> SendResult:
        payload: dict[str, Any] = {
            "chat_id": chat_id,
            "question": poll.question,
            "options": [{"text": o} for o in poll.options],
            "is_anonymous": False,
            "allows_multiple_answers": poll.allow_multiple,
        }
        if poll.duration_seconds and 5 <= poll.duration_seconds <= 600:
            payload["open_period"] = poll.duration_seconds
        result = await self._api("sendPoll", json=payload)
        return self._send_result(result, "Telegram sendPoll failed")

    async def delete_message(self, chat_id: str, message_id: str, metadata: dict[str, Any] | None = None) -> SendResult:
        result = await self._api("deleteMessage", json={
            "chat_id": chat_id,
            "message_id": message_id,
        })
        if result is not None:
            return SendResult(success=True)
        return SendResult(success=False, error="Telegram deleteMessage failed")

    async def send_voice(self, chat_id: str, audio_source: str, metadata: dict[str, Any] | None = None) -> SendResult:
        result = await self._api("sendVoice", json={
            "chat_id": chat_id,
            "voice": audio_source,
        })
        return self._send_result(result, "Telegram sendVoice failed")

    async def _poll_loop(self) -> None:
        backoff_idx = 0
        while self._running:
            wait_until = self._rate_limited_until - time.time()
            if wait_until > 0:
                logger.info("Telegram rate-limited, waiting {:.0f}s", wait_until)
                await asyncio.sleep(wait_until)
            try:
                updates = await self._api("getUpdates", json={
                    "offset": self._offset,
                    "timeout": 30,
                    "allowed_updates": ["message"],
                })
                if updates is None:
                    delay = _RECONNECT_BACKOFFS[min(backoff_idx, len(_RECONNECT_BACKOFFS) - 1)]
                    await asyncio.sleep(delay)
                    backoff_idx += 1
                    continue
                if not updates:
                    backoff_idx = 0
                    continue
                backoff_idx = 0
                for update in updates:
                    if await self._process_update(update) is False:
                        # Keep this occurrence unacknowledged at Telegram when
                        # the Runtime did not accept it; later updates cannot
                        # jump over it in the durable offset.
                        await asyncio.sleep(1)
                        break
                    self._offset = update["update_id"] + 1
                # Persist once per batch (not per update) to bound disk I/O;
                # the offset advances even if a single update fails to process,
                # matching Telegram's long-poll semantics (fetching offset N acks
                # everything below it upstream).
                if self._bot_id:
                    _save_offset(self._data_dir, self._bot_id, self._offset)
            except asyncio.CancelledError:
                break
            except Exception as e:
                logger.error("Telegram poll error: {}", e)
                delay = _RECONNECT_BACKOFFS[min(backoff_idx, len(_RECONNECT_BACKOFFS) - 1)]
                await asyncio.sleep(delay)
                backoff_idx += 1

    async def _process_update(self, update: dict[str, Any]) -> bool:
        msg = update.get("message")
        if not msg:
            return True
        chat = msg.get("chat", {})
        chat_id = str(chat.get("id", ""))
        sender = msg.get("from", {})
        sender_id = str(sender.get("id", ""))
        if not self.is_allowed(sender_id):
            return True
        text = msg.get("text", "") or msg.get("caption", "") or ""

        if chat.get("type") in ("group", "supergroup") and self._group_policy == "mention":
            if not self._is_mentioned(msg, text) and not await self.is_clarification_reply(sender_id, chat_id):
                return True

        media: list[dict[str, str]] = []
        unreadable: list[str] = []
        for kind in ("photo", "document", "audio", "video", "voice"):
            if kind in msg:
                file_obj = msg[kind][-1] if kind == "photo" else msg[kind]
                file_id = file_obj.get("file_id", "")
                if not file_id:
                    unreadable.append(kind)
                    continue
                media_type = {"photo": "image", "document": "file", "voice": "audio"}.get(kind, kind)
                local_path = await self._download_telegram_file(file_id)
                if local_path:
                    media.append({"type": media_type, "url": local_path,
                                  "name": file_obj.get("file_name", ""), "mime_type": file_obj.get("mime_type", "")})
                else:
                    unreadable.append(file_obj.get("file_name") or kind)
                    logger.warning("Telegram file download failed: {}", file_id[:30])

        if unreadable:
            notice = "[附件未读取：" + "、".join(unreadable) + "。请重新上传或提供文字内容。]"
            text = "\n".join(part for part in (text, notice) if part)

        if not text and not media:
            return True

        await self._api("sendChatAction", json={"chat_id": chat_id, "action": "typing"})

        # 引用上下文：用户回复某条消息时 Telegram 在 reply_to_message 带上被引用消息，
        # 解析其原文/作者交给 pipeline 统一注入（reply_to_id 仍是本条消息的锚点）。
        reply_to_text = reply_to_sender = None
        reply_to_is_own = False
        replied = msg.get("reply_to_message") or {}
        if replied:
            reply_to_text = replied.get("text") or replied.get("caption") or None
            replied_from = replied.get("from", {})
            reply_to_sender = (
                replied_from.get("first_name")
                or replied_from.get("username")
                or str(replied_from.get("id", "")) or None
            )
            reply_to_is_own = bool(self._bot_id) and str(replied_from.get("id", "")) == self._bot_id

        event = await self._handle_message(
            sender_id=sender_id,
            chat_id=chat_id,
            text=text,
            media=media if media else None,
            reply_to_id=str(msg.get("message_id", "")),
            reply_to_text=reply_to_text,
            reply_to_sender=reply_to_sender,
            reply_to_is_own=reply_to_is_own,
            metadata={"chat_type": chat.get("type", "private")},
            is_group=chat.get("type") in ("group", "supergroup"),
            event_id=self._native_event_id(chat_id, msg.get("message_id")),
        )
        return event is not None

    def _is_mentioned(self, msg: dict[str, Any], text: str) -> bool:
        if self._bot_username and f"@{self._bot_username}" in text:
            return True
        entities = msg.get("entities", [])
        for ent in entities:
            if ent.get("type") == "mention":
                mention = text[ent["offset"]:ent["offset"] + ent["length"]]
                if mention.lower() == f"@{self._bot_username.lower()}":
                    return True
        reply = msg.get("reply_to_message", {})
        if reply and str(reply.get("from", {}).get("id", "")) == self._bot_id:
            return True
        return False

    async def _download_telegram_file(self, file_id: str) -> str | None:
        """Resolve a Telegram file_id to a local cached path via getFile + download."""
        result = await self._api("getFile", json={"file_id": file_id})
        if not result:
            return None
        file_path = result.get("file_path", "")
        if not file_path:
            return None

        import os
        ext = os.path.splitext(file_path)[1] or ".bin"

        async def fetch() -> bytes:
            download_url = f"https://api.telegram.org/file/bot{self._token}/{file_path}"
            if not self._session:
                raise RuntimeError("no session")
            data = await self._fetch_with_limit(
                self._session, download_url, max_bytes=self._max_media_download_bytes,
            )
            if data is None:
                return b""
            return data

        return await self._resolve_media_to_cache(file_id, "telegram", fetch, suffix=ext)

    async def _api(self, method: str, *, _return_error: bool = False,
                   _raise_delivery: bool = False, **kwargs: Any) -> Any:
        if not self._session:
            return (None, "") if _return_error else None
        url = _API.format(token=self._token, method=method)
        try:
            async with self._session.post(url, **kwargs) as resp:
                data = await resp.json()
                if not data.get("ok"):
                    rate_limited = resp.status == 429 or data.get("error_code") == 429
                    if rate_limited:
                        retry_after = max(1, int(data.get("parameters", {}).get("retry_after", 300)))
                        self._rate_limited_until = time.time() + retry_after
                        logger.warning("Telegram rate-limited, retry_after={}s", retry_after)
                    else:
                        logger.warning("Telegram API {}: {}", method, data.get("description", ""))
                    if _raise_delivery:
                        error = str(data.get("description", "Telegram request refused"))
                        if rate_limited:
                            raise _TelegramRateLimited(error)
                        if resp.status >= 500 or int(data.get("error_code") or 0) >= 500:
                            raise RuntimeError(error)
                        raise DeliveryRejected(error)
                    return (None, str(data.get("description", ""))) if _return_error else None
                result = data.get("result")
                return (result, "") if _return_error else result
        except DeliveryRejected:
            raise
        except Exception as e:
            logger.error("Telegram API {} failed ({})", method, type(e).__name__)
            if _raise_delivery:
                raise RuntimeError(f"Telegram transport failure ({type(e).__name__})") from e
            return (None, str(e)) if _return_error else None

    @staticmethod
    def _send_result(
        result: Any,
        error: str,
        *,
        fallback_message_id: str = "",
    ) -> SendResult:
        if isinstance(result, dict):
            message_id = str(result.get("message_id") or fallback_message_id)
            return SendResult(success=True, message_id=message_id)
        return SendResult(success=False, message_id=fallback_message_id, error=error)

    @staticmethod
    def _chunk_text(text: str, limit: int) -> list[str]:
        return split_message(text, limit, preserve_whitespace=True)
