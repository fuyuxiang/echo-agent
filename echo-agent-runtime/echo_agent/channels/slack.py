"""Slack channel — Socket Mode WebSocket + Web API."""

from __future__ import annotations

import asyncio
import json
import time
from urllib.parse import urlsplit
from typing import Any

import aiohttp
from loguru import logger

from echo_agent.bus.events import OutboundEvent
from echo_agent.bus.queue import MessageBus
from echo_agent.channels.base import BaseChannel, SendResult
from echo_agent.utils.text import split_message
from echo_agent.config.schema import SlackChannelConfig

_API_BASE = "https://slack.com/api"
_RECONNECT_BACKOFFS = [2, 5, 10, 30, 60]
_RATE_LIMIT_BACKOFF = 300
_UNCERTAIN_ERRORS = {"fatal_error", "internal_error", "request_timeout", "service_unavailable"}


class SlackChannel(BaseChannel):
    name = "slack"
    supports_edit = True
    supports_reactions = True

    def __init__(self, config: SlackChannelConfig, bus: MessageBus):
        super().__init__(config, bus)
        self._bot_token = config.bot_token
        self._app_token = config.app_token
        self._session: aiohttp.ClientSession | None = None
        self._ws: aiohttp.ClientWebSocketResponse | None = None
        self._ws_task: asyncio.Task | None = None
        self._bot_id: str = ""
        self._ws_url: str | None = None
        self._rate_limited_until: float = 0

    async def start(self) -> None:
        self._session = aiohttp.ClientSession()
        auth = await self._api("auth.test", token=self._bot_token)
        if auth and auth.get("ok"):
            self._bot_id = auth.get("user_id", "")
            logger.info("Slack bot: {} ({})", auth.get("user", ""), self._bot_id)
        else:
            logger.error("Slack auth.test failed — bot will run in degraded mode (no bot_id, WS may fail)")
        self._running = True
        self.bus.subscribe_outbound(self.name, self.send)
        self._ws_task = asyncio.create_task(self._ws_loop())
        logger.info("Slack channel started")

    async def stop(self) -> None:
        self._running = False
        if self._ws_task:
            self._ws_task.cancel()
            try:
                await self._ws_task
            except asyncio.CancelledError:
                # stop() initiated and now reaps the websocket-loop cancellation.
                pass
        if self._ws and not self._ws.closed:
            await self._ws.close()
        if self._session:
            await self._session.close()

    async def send(self, event: OutboundEvent) -> SendResult | None:
        text = event.text or ""
        if not text:
            return None
        async def send_part(index, part):
            payload: dict[str, Any] = {"channel": event.chat_id, "text": part}
            thread_ts = event.metadata.get("thread_ts")
            if thread_ts:
                payload["thread_ts"] = thread_ts
            result = await self._api("chat.postMessage", token=self._bot_token, json_body=payload)
            warnings = result.get("response_metadata", {}).get("warnings", []) if result else []
            if "message_truncated" in warnings:
                return SendResult(success=False, error="Slack truncated this message; full delivery is unconfirmed",
                                  delivery_unknown=True)
            if result and result.get("ok"):
                if not result.get("ts"):
                    return SendResult(success=False, error="Slack send receipt missing", delivery_unknown=True)
                return SendResult(success=True, message_id=str(result.get("ts", "")))
            error = str(result.get("error", "Slack chat.postMessage failed")) if result else "Slack chat.postMessage failed"
            return SendResult(success=False, error=error,
                              delivery_unknown=result is None or error in _UNCERTAIN_ERRORS)
        async def before_send(index, part):
            if index > 0:
                await asyncio.sleep(1)
        return await self.send_parts(event, split_message(text, 4000, preserve_whitespace=True),
                                     send_part, before_send=before_send)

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
        result = await self._api(
            "chat.update",
            token=self._bot_token,
            json_body={
                "channel": chat_id,
                "ts": message_id,
                "text": text,
            },
        )
        if result and result.get("ok"):
            return SendResult(success=True, message_id=str(result.get("ts") or message_id))
        error = str(result.get("error", "Slack chat.update failed")) if result else "Slack chat.update failed"
        return SendResult(success=False, message_id=message_id, error=error,
                          delivery_unknown=result is None or error in _UNCERTAIN_ERRORS)

    async def send_typing(self, chat_id: str, metadata: dict[str, Any] | None = None) -> None:
        thread_ts = (metadata or {}).get("thread_ts")
        if not thread_ts:
            return
        await self._api(
            "assistant.threads.setStatus",
            token=self._bot_token,
            json_body={"channel_id": chat_id, "thread_ts": thread_ts, "status": "is thinking..."},
        )

    async def stop_typing(self, chat_id: str) -> None:
        pass

    async def send_reaction(self, chat_id: str, message_id: str, emoji: str, metadata: dict[str, Any] | None = None) -> SendResult:
        if not getattr(self.config, "reactions_enabled", True):
            return SendResult(success=False, error="reactions disabled")
        result = await self._api(
            "reactions.add",
            token=self._bot_token,
            json_body={"channel": chat_id, "timestamp": message_id, "name": emoji},
        )
        if result and result.get("ok"):
            return SendResult(success=True)
        error = str(result.get("error", "Slack reactions.add failed")) if result else "Slack reactions.add failed"
        return SendResult(success=False, error=error)

    async def remove_reaction(self, chat_id: str, message_id: str, emoji: str, metadata: dict[str, Any] | None = None) -> SendResult:
        if not getattr(self.config, "reactions_enabled", True):
            return SendResult(success=False, error="reactions disabled")
        result = await self._api(
            "reactions.remove",
            token=self._bot_token,
            json_body={"channel": chat_id, "timestamp": message_id, "name": emoji},
        )
        if result and result.get("ok"):
            return SendResult(success=True)
        error = str(result.get("error", "Slack reactions.remove failed")) if result else "Slack reactions.remove failed"
        return SendResult(success=False, error=error)

    async def delete_message(self, chat_id: str, message_id: str, metadata: dict[str, Any] | None = None) -> SendResult:
        result = await self._api(
            "chat.delete",
            token=self._bot_token,
            json_body={"channel": chat_id, "ts": message_id},
        )
        if result and result.get("ok"):
            return SendResult(success=True)
        error = str(result.get("error", "Slack chat.delete failed")) if result else "Slack chat.delete failed"
        return SendResult(success=False, error=error)

    async def send_voice(self, chat_id: str, audio_source: str, metadata: dict[str, Any] | None = None) -> SendResult:
        from pathlib import Path
        path = Path(audio_source)
        if not path.exists() or not self._session:
            return SendResult(success=False, error="audio file not found or no session")
        try:
            upload_result = await self._api(
                "files.getUploadURLExternal",
                token=self._bot_token,
                json_body={"filename": path.name, "length": path.stat().st_size},
            )
            if not upload_result or not upload_result.get("ok"):
                return SendResult(success=False, error="failed to get upload URL")
            upload_url = upload_result["upload_url"]
            file_id = upload_result["file_id"]
            data = aiohttp.FormData()
            data.add_field("file", path.open("rb"), filename=path.name)
            async with self._session.post(upload_url, data=data) as resp:
                if resp.status >= 400:
                    return SendResult(success=False, error="upload failed")
            complete_result = await self._api(
                "files.completeUploadExternal",
                token=self._bot_token,
                json_body={"files": [{"id": file_id}], "channel_id": chat_id},
            )
            if complete_result and complete_result.get("ok"):
                return SendResult(success=True)
            return SendResult(success=False, error="Slack file upload complete failed")
        except Exception as e:
            return SendResult(success=False, error=str(e))

    # ── Socket Mode ──────────────────────────────────────────────────────────

    async def _ws_loop(self) -> None:
        backoff_idx = 0
        while self._running:
            wait_until = self._rate_limited_until - time.time()
            if wait_until > 0:
                logger.info("Slack rate-limited, waiting {:.0f}s", wait_until)
                await asyncio.sleep(wait_until)
            try:
                await self._connect_and_listen()
                backoff_idx = 0
            except asyncio.CancelledError:
                break
            except Exception as e:
                logger.error("Slack WS error: {}", e)
            if self._running:
                delay = _RECONNECT_BACKOFFS[min(backoff_idx, len(_RECONNECT_BACKOFFS) - 1)]
                logger.info("Slack reconnecting in {}s", delay)
                await asyncio.sleep(delay)
                backoff_idx += 1

    async def _connect_and_listen(self) -> None:
        if not self._session:
            return
        ws_url = await self._get_ws_url()
        if not ws_url:
            raise RuntimeError("Failed to get Slack Socket Mode URL")

        ws = self._ws = await self._session.ws_connect(ws_url, heartbeat=30, receive_timeout=120)
        logger.info("Slack Socket Mode connected")

        try:
            async for msg in ws:
                if msg.type == aiohttp.WSMsgType.TEXT:
                    data = json.loads(msg.data)
                    await self._handle_ws_event(data)
                elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                    break
        finally:
            if not ws.closed:
                await ws.close()

    async def _handle_ws_event(self, data: dict[str, Any]) -> None:
        envelope_id = data.get("envelope_id")

        evt_type = data.get("type")
        if evt_type == "events_api":
            payload = data.get("payload", {})
            event = payload.get("event", {})
            if await self._on_event(event) is False:
                return  # no ACK: Socket Mode can redeliver the same native ID
        elif evt_type == "disconnect":
            logger.info("Slack requested disconnect, reconnecting...")
            if self._ws and not self._ws.closed:
                await self._ws.close()
        if envelope_id and self._ws and not self._ws.closed:
            await self._ws.send_json({"envelope_id": envelope_id})

    async def _on_event(self, event: dict[str, Any]) -> bool:
        if event.get("type") != "message":
            return True
        if event.get("subtype"):
            return True
        if event.get("bot_id"):
            return True

        sender_id = event.get("user", "")
        if not sender_id or sender_id == self._bot_id or not self.is_allowed(sender_id):
            return True
        channel_id = event.get("channel", "")
        channel_type = event.get("channel_type", "")
        text = event.get("text", "")
        thread_ts = event.get("thread_ts") or (event.get("ts", "") if channel_type != "im" else "")

        media: list[dict[str, str]] = []
        for f in event.get("files", []):
            url = f.get("url_private", "")
            if url:
                mimetype = f.get("mimetype", "")
                name = f.get("name", "")
                kind = "image" if mimetype.startswith("image") else "file"
                local_path = await self._download_slack_file(url, filename=name, mime_type=mimetype)
                if local_path:
                    media.append({"type": kind, "url": local_path, "name": name, "mime_type": mimetype})
                else:
                    text = "\n".join(part for part in (
                        text, f"[附件未读取：{name or kind} 下载失败。请重新上传或提供文字内容。]",
                    ) if part)

        if not text and not media:
            return True

        # Include thread_ts in session_key so different threads have independent sessions
        session_key = f"{self.name}:{channel_id}:{thread_ts}" if thread_ts else None

        inbound = await self._handle_message(
            sender_id=sender_id,
            chat_id=channel_id,
            text=text,
            media=media if media else None,
            metadata={"thread_ts": thread_ts, "channel_type": channel_type},
            session_key=session_key,
            is_group=channel_type != "im",
            event_id=self._native_event_id(channel_id, event.get("client_msg_id") or event.get("ts")),
        )
        return inbound is not None

    async def _download_slack_file(self, url: str, *, filename: str = "", mime_type: str = "") -> str | None:
        """Download a Slack file using the bot token for authentication."""
        async def fetch() -> bytes:
            if not self._session:
                raise RuntimeError("no session")
            headers = {"Authorization": f"Bearer {self._bot_token}"}
            data = await self._fetch_with_limit(
                self._session, url, max_bytes=self._max_media_download_bytes, headers=headers,
            )
            if data is None:
                return b""
            # Slack may return an HTML login page instead of the file when auth fails
            if b"<html" in data[:256] or b"<!DOCTYPE" in data[:256]:
                raise RuntimeError("Slack returned HTML login page instead of file")
            return data

        suffix = self._media_suffix(filename or urlsplit(url).path, mime_type)
        return await self._resolve_media_to_cache(url, "slack", fetch, suffix=suffix)

    async def _get_ws_url(self) -> str | None:
        result = await self._api("apps.connections.open", token=self._app_token)
        if result and result.get("ok"):
            return result.get("url")
        if result and result.get("error") == "ratelimited":
            retry_after = result.get("retry_after", _RATE_LIMIT_BACKOFF)
            self._rate_limited_until = time.time() + retry_after
            logger.warning("Slack rate-limited, backing off {}s", retry_after)
        return None

    async def _api(self, method: str, token: str = "", json_body: dict[str, Any] | None = None) -> dict[str, Any] | None:
        if not self._session:
            return None
        url = f"{_API_BASE}/{method}"
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        try:
            request_kwargs = {}
            if json_body is not None:
                headers["Content-Type"] = "application/json; charset=utf-8"
                request_kwargs["json"] = json_body
            async with self._session.post(url, headers=headers, **request_kwargs) as resp:
                if resp.status == 429:
                    try:
                        retry_after = max(0, int(resp.headers.get("Retry-After", _RATE_LIMIT_BACKOFF)))
                    except ValueError:
                        retry_after = _RATE_LIMIT_BACKOFF
                    return {"ok": False, "error": "ratelimited", "retry_after": retry_after}
                if resp.status >= 500:
                    logger.warning("Slack API {} returned HTTP {}", method, resp.status)
                    return None
                if resp.status >= 400:
                    try:
                        result = await resp.json()
                    except (aiohttp.ContentTypeError, ValueError):
                        result = None
                    error = result.get("error") if isinstance(result, dict) else None
                    return {"ok": False, "error": error or f"Slack HTTP {resp.status}"}
                result = await resp.json()
                return result if isinstance(result, dict) else None
        except Exception as e:
            logger.error("Slack API {} failed ({})", method, type(e).__name__)
            return None
