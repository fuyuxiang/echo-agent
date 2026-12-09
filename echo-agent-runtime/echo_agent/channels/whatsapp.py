"""WhatsApp channel — Meta Cloud API webhook + REST.

Features:
- HMAC-SHA256 signature verification on incoming webhooks
- Sender allowlist (empty = accept all)
- Replay protection via message ID dedup
- Group chat support with mention-only policy
- Outbound media (images, documents, audio)
"""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import time
import asyncio
import mimetypes
from collections import OrderedDict
from pathlib import Path
from typing import Any

from aiohttp import web
import aiohttp
from loguru import logger

from echo_agent.bus.events import OutboundEvent
from echo_agent.bus.queue import MessageBus
from echo_agent.channels.base import BaseChannel, ChannelStartupError, SendResult, DeliveryRejected
from echo_agent.channels.targets import whatsapp_target
from echo_agent.config.schema import WhatsAppChannelConfig
from echo_agent.utils.text import split_message

_GRAPH_API = "https://graph.facebook.com/v21.0"
_REPLAY_WINDOW_SECONDS = 3600
_MAX_SEEN_IDS = 10000


class WhatsAppChannel(BaseChannel):
    name = "whatsapp"
    supports_files = True

    def supports_report_file(self, path: Path, route: dict[str, str]) -> bool:
        return path.suffix.lower() != ".md" and path.stat().st_size <= self._max_media_download_bytes

    def __init__(self, config: WhatsAppChannelConfig, bus: MessageBus):
        super().__init__(config, bus)
        self._verify_token = config.verify_token
        self._access_token = config.access_token
        self._phone_id = config.phone_number_id
        self._app_secret = config.app_secret
        self._group_policy = getattr(config, "group_policy", "mention")
        self._session: aiohttp.ClientSession | None = None
        self._runner: web.AppRunner | None = None
        self._seen_message_ids: OrderedDict[str, float] = OrderedDict()

    async def start(self) -> None:
        if not self._app_secret or not self._verify_token:
            raise ChannelStartupError(
                "whatsapp_callback_credentials_required",
                "WhatsApp requires app_secret and verify_token for authenticated callbacks",
            )
        self._session = aiohttp.ClientSession(headers={
            "Authorization": f"Bearer {self._access_token}",
        })
        app = web.Application()
        app.router.add_get(self.config.webhook_path, self._verify)
        app.router.add_post(self.config.webhook_path, self._webhook)
        app.router.add_get("/health", self._health)
        self._runner = web.AppRunner(app)
        await self._runner.setup()
        site = web.TCPSite(self._runner, self.config.host, self.config.port)
        await site.start()
        self._running = True
        self.bus.subscribe_outbound(self.name, self.send)
        logger.info("WhatsApp channel listening on {}:{}", self.config.host, self.config.port)

    async def stop(self) -> None:
        self._running = False
        if self._runner:
            await self._runner.cleanup()
        if self._session:
            await self._session.close()

    async def send(self, event: OutboundEvent) -> SendResult | None:
        if not self.should_deliver(event):
            return SendResult(success=True, skipped=True)
        text = event.text or ""
        media_blocks = [
            b for b in event.content
            if b.url and b.type.value != "text"
        ]
        if not text and not media_blocks:
            return SendResult(success=False, error="no content")
        if not self._session:
            return SendResult(success=False, error="no session")

        url = f"{_GRAPH_API}/{self._phone_id}/messages"
        recipient, explicit_group = whatsapp_target(event.chat_id)
        if not recipient:
            return SendResult(success=False, error="WhatsApp recipient is missing")
        route = {"messaging_product": "whatsapp", "to": recipient}
        if explicit_group or event.metadata.get("conversation_type") == "group":
            route["recipient_type"] = "group"

        payloads = []
        uploads = {}
        for block in media_blocks:
            media_type = block.type.value if block.type.value in ("image", "audio", "video", "file") else "image"
            wa_type = "document" if media_type == "file" else media_type
            if block.url.startswith(("https://", "http://")):
                payloads.append({**route, "type": wa_type,
                                 wa_type: {"link": block.url}})
            else:
                try:
                    def read_attachment():
                        path = Path(block.url)
                        if not path.is_file():
                            raise ValueError("WhatsApp attachment must be a regular local file")
                        with path.open("rb") as source:
                            data = source.read(self._max_media_download_bytes + 1)
                        if not data or len(data) > self._max_media_download_bytes:
                            raise ValueError("WhatsApp attachment is empty or exceeds the local size limit")
                        return path.name, data
                    name, data = await asyncio.to_thread(read_attachment)
                except (ValueError, OSError) as exc:
                    return SendResult(success=False, error=self.safe_delivery_error(exc))
                index = len(payloads)
                mime = block.mime_type or mimetypes.guess_type(name)[0] or "application/octet-stream"
                uploads[index] = (name, mime, data)
                # Stable local content identity precedes the remote upload ID.
                payloads.append({"_upload": True, "name": name, "mime": mime, "source": block.url,
                                 "digest": hashlib.sha256(data).hexdigest(), "type": wa_type})

        if text:
            payloads.extend({**route, "type": "text",
                             "text": {"body": chunk}}
                            for chunk in split_message(text, 4000, preserve_whitespace=True))

        async def send_part(index, part):
            payload = json.loads(part)
            if payload.get("_upload"):
                name, mime, data = uploads[index]
                form = aiohttp.FormData()
                form.add_field("messaging_product", "whatsapp")
                form.add_field("type", mime)
                form.add_field("file", data, filename=name, content_type=mime)
                try:
                    async with self._session.post(f"{_GRAPH_API}/{self._phone_id}/media", data=form) as response:
                        uploaded = await response.json()
                        media_id = uploaded.get("id") if isinstance(uploaded, dict) else None
                        if response.status >= 400 or not isinstance(media_id, str) or not media_id:
                            raise ValueError(f"WhatsApp upload failed (HTTP {response.status})")
                except Exception as exc:
                    # Uploading a blob alone cannot deliver a message. A failed
                    # upload can safely release the pending message checkpoint.
                    raise DeliveryRejected(self.safe_delivery_error(exc)) from exc
                wa_type = payload["type"]
                payload = {**route, "type": wa_type,
                           wa_type: {"id": media_id}}
            return await self._post_payload(url, payload)
        return await self.send_parts(event, [json.dumps(payload, sort_keys=True) for payload in payloads], send_part)

    async def _post_payload(self, url: str, payload: dict[str, Any]) -> SendResult:
        try:
            async with self._session.post(url, json=payload) as resp:
                if resp.status >= 400:
                    detail = self.safe_delivery_error(RuntimeError((await resp.text())[:200]))
                    return SendResult(success=False, error=f"WhatsApp HTTP {resp.status}: {detail}",
                                      delivery_unknown=resp.status >= 500)
                data = await resp.json()
                messages = data.get("messages") if isinstance(data, dict) else None
                receipt = messages[0].get("id") if isinstance(messages, list) and messages and isinstance(messages[0], dict) else None
                if not isinstance(receipt, str) or not receipt:
                    return SendResult(success=False, error="WhatsApp send receipt missing", delivery_unknown=True)
                return SendResult(success=True, message_id=receipt)
        except Exception as exc:
            return SendResult(success=False, error=self.safe_delivery_error(exc), delivery_unknown=True)

    async def _send_media(
        self, url: str, to: str, media_type: str, media_url: str, *, caption: str | None = None,
    ) -> SendResult:
        """Send a media message (image, document, audio)."""
        if not self._session:
            return SendResult(success=False, error="no session")

        wa_type_map = {"image": "image", "file": "document", "audio": "audio", "video": "video"}
        wa_type = wa_type_map.get(media_type, "image")

        payload: dict[str, Any] = {
            "messaging_product": "whatsapp",
            "to": to,
            "type": wa_type,
            wa_type: {"link": media_url},
        }
        if caption and wa_type in ("image", "document"):
            payload[wa_type]["caption"] = caption

        return await self._post_payload(url, payload)

    async def _verify(self, request: web.Request) -> web.Response:
        mode = request.query.get("hub.mode")
        token = request.query.get("hub.verify_token")
        challenge = request.query.get("hub.challenge", "")
        if self._verify_token and mode == "subscribe" and token == self._verify_token:
            return web.Response(text=challenge)
        return web.Response(status=403, text="Forbidden")

    async def _webhook(self, request: web.Request) -> web.Response:
        if not self._app_secret:
            return web.json_response({"error": "webhook authentication is not configured"}, status=403)
        # Read raw body first — needed for HMAC verification before JSON parsing
        raw_body = await request.read()

        # HMAC signature verification
        if self._app_secret:
            signature = request.headers.get("X-Hub-Signature-256", "")
            if not self._verify_signature(raw_body, signature):
                logger.warning("WhatsApp webhook signature verification failed")
                return web.json_response({"error": "invalid signature"}, status=403)

        try:
            import json as _json
            data = _json.loads(raw_body)
        except Exception as e:
            logger.debug("Invalid JSON in WhatsApp webhook: {}", e)
            return web.json_response({"error": "invalid json"}, status=400)
        if not isinstance(data, dict):
            return web.json_response({"error": "json body must be an object"}, status=400)

        for entry in data.get("entry", []):
            for change in entry.get("changes", []):
                value = change.get("value", {})
                phone_id = (value.get("metadata") or {}).get("phone_number_id")
                if phone_id and self._phone_id and str(phone_id) != self._phone_id:
                    continue  # An app subscription may cover multiple business numbers.

                contacts = value.get("contacts", [])
                for msg in value.get("messages", []):
                    async with self.bus.delivery_lock(f"ingress:whatsapp:{msg.get('id', '')}"):
                        if await self._process_message(msg, value, contacts) is False:
                            return web.json_response({"error": "runtime busy; retry later"}, status=503)

        return web.json_response({"status": "ok"})

    def _verify_signature(self, raw_body: bytes, signature: str) -> bool:
        """Verify HMAC-SHA256 signature from Meta.

        *raw_body* is the unmodified request payload; *signature* is the
        ``X-Hub-Signature-256`` header value (``sha256=<hex>``).
        """
        if not signature.startswith("sha256="):
            return False
        expected_hex = signature[7:]  # Remove "sha256=" prefix
        computed = hmac.new(
            self._app_secret.encode("utf-8"),
            raw_body,
            hashlib.sha256,
        ).hexdigest()
        return hmac.compare_digest(computed, expected_hex)

    async def _process_message(self, msg: dict[str, Any], value: dict[str, Any], contacts: list[dict]) -> bool:
        msg_id = msg.get("id", "")

        # Replay protection: skip already-processed messages
        if msg_id and self._is_replay(msg_id):
            logger.debug("WhatsApp replay detected: {}", msg_id)
            return True

        sender = str(msg.get("from") or "")
        msg_type = msg.get("type", "")

        # Sender allowlist check
        if not sender or not self.is_allowed(sender):
            logger.debug("WhatsApp message from non-allowed sender: {}", sender)
            return True

        group_id = str(msg.get("group_id") or "")
        chat_id = group_id or sender

        if msg_type not in {"text", "image", "document", "audio", "video"}:
            return True
        payload = msg.get(msg_type) or {}
        text = payload.get("body" if msg_type == "text" else "caption") or ""
        if group_id and self._group_policy != "all":
            bot_phone = re.sub(r"\D", "", str((value.get("metadata") or {}).get("display_phone_number") or ""))
            mentioned = bot_phone and re.search(rf"(?<!\w)@\+?{bot_phone}(?!\d)", text)
            words = text.split(maxsplit=1)
            approval_reply = msg_type == "text" and words and words[0].lower() in {"/approve", "/deny", "/approvals"}
            if not mentioned and not approval_reply and not await self.is_clarification_reply(sender, group_id):
                return True

        media: list[dict[str, str]] = []
        if msg_type != "text":
            media_id = payload.get("id")
            filename = payload.get("filename", "") if msg_type == "document" else ""
            mime_type = payload.get("mime_type", "")
            if media_id:
                local_path = await self._download_whatsapp_media(
                    media_id, filename=filename, mime_type=mime_type,
                )
                if local_path:
                    media.append({
                        "type": "file" if msg_type == "document" else msg_type,
                        "url": local_path, "mime_type": mime_type,
                    })
                    if filename:
                        media[0]["name"] = filename

        if msg_type != "text" and not media:
            text = "\n".join(part for part in (
                text, "[附件未读取：下载失败或链接无效。请重新上传或提供文字内容。]",
            ) if part)

        if not text and not media:
            return True

        metadata = {"message_type": msg_type, "message_id": msg_id}
        if group_id:
            metadata["conversation_type"] = "group"

        inbound = await self._handle_message(
            sender_id=sender,
            chat_id=chat_id,
            text=text,
            media=media if media else None,
            metadata=metadata,
            is_group=bool(group_id),
            event_id=self._native_event_id(chat_id, msg_id),
        )
        if inbound is not None and msg_id:
            self._seen_message_ids[msg_id] = time.monotonic()
            self._seen_message_ids.move_to_end(msg_id)
            if len(self._seen_message_ids) > _MAX_SEEN_IDS:
                self._seen_message_ids.popitem(last=False)
        return inbound is not None

    def _is_replay(self, message_id: str) -> bool:
        seen_at = self._seen_message_ids.get(message_id)
        return seen_at is not None and time.monotonic() - seen_at < _REPLAY_WINDOW_SECONDS

    async def _download_whatsapp_media(self, media_id: str, *, filename: str = "", mime_type: str = "") -> str | None:
        """Download a WhatsApp media file via the two-step Graph API flow."""
        async def fetch() -> bytes:
            if not self._session:
                raise RuntimeError("no session")
            meta_url = f"{_GRAPH_API}/{media_id}"
            async with self._session.get(meta_url) as resp:
                if resp.status != 200:
                    raise RuntimeError(f"Graph API media info failed ({resp.status})")
                info = await resp.json()
            download_url = info.get("url", "")
            if not download_url:
                raise RuntimeError("Graph API returned no download URL")
            data = await self._fetch_with_limit(
                self._session, download_url, max_bytes=self._max_media_download_bytes,
            )
            if data is None:
                return b""
            return data

        return await self._resolve_media_to_cache(media_id, "whatsapp", fetch,
                                                  suffix=self._media_suffix(filename, mime_type))

    async def _health(self, request: web.Request) -> web.Response:
        return web.json_response({"status": "ok", "channel": self.name})
