"""WeCom (Enterprise WeChat) channel — webhook callback + REST API."""

from __future__ import annotations

import asyncio

import hashlib
import time
import xml.etree.ElementTree as ET

import aiohttp
from aiohttp import web
from loguru import logger

from echo_agent.bus.events import OutboundEvent
from echo_agent.bus.queue import MessageBus
from echo_agent.channels.base import BaseChannel, SendResult
from echo_agent.utils.text import split_encoded_message
from echo_agent.channels.wecom_crypto import decrypt_message, require_crypto, verify_signature
from echo_agent.config.schema import WeComChannelConfig

_API_BASE = "https://qyapi.weixin.qq.com/cgi-bin"


class WeComChannel(BaseChannel):
    name = "wecom"

    def __init__(self, config: WeComChannelConfig, bus: MessageBus):
        super().__init__(config, bus)
        self._corp_id = config.corp_id
        self._agent_id = config.agent_id
        self._secret = config.secret
        self._token = config.token
        self._encoding_aes_key = config.encoding_aes_key
        self._session: aiohttp.ClientSession | None = None
        self._runner: web.AppRunner | None = None
        self._access_token: str = ""
        self._token_expires: float = 0

    async def start(self) -> None:
        require_crypto()
        if not self._encoding_aes_key and not self._token:
            logger.warning("WeCom channel: both encoding_aes_key and token are empty — all webhook requests will be rejected (fail-closed)")
        self._session = aiohttp.ClientSession()
        await self._refresh_token()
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
        logger.info("WeCom channel listening on {}:{}", self.config.host, self.config.port)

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
        if not text or not self._session:
            return SendResult(success=False, error="no text or no session")
        async def before_send(index, part):
            if index > 0:
                await asyncio.sleep(0.5)
            await self._ensure_token()
        async def send_part(index, part):
            url = f"{_API_BASE}/message/send?access_token={self._access_token}"
            payload = {"touser": event.chat_id, "msgtype": "text",
                       "agentid": int(self._agent_id) if self._agent_id.isdigit() else 0,
                       "text": {"content": part}}
            async with self._session.post(url, json=payload) as resp:
                if resp.status >= 400:
                    return SendResult(success=False, error=f"WeCom HTTP {resp.status}", delivery_unknown=resp.status >= 500)
                data = await resp.json()
                if not isinstance(data, dict) or "errcode" not in data:
                    return SendResult(success=False, error="WeCom acknowledgement missing", delivery_unknown=True)
                if data["errcode"] != 0:
                    return SendResult(success=False, error=f"{data['errcode']}: {data.get('errmsg', '')}")
                if any(data.get(key) for key in ("invaliduser", "invalidparty", "invalidtag")):
                    return SendResult(success=False, error="WeCom rejected some recipients", delivery_unknown=True)
                return SendResult(success=True, message_id=str(data.get("msgid") or ""))
        return await self.send_parts(event, split_encoded_message(text, 2000, lambda part: len(part.encode("utf-8"))),
                                     send_part, before_send=before_send)

    def _check_signature(self, signature: str, timestamp: str, nonce: str) -> bool:
        items = sorted([self._token, timestamp, nonce])
        digest = hashlib.sha1("".join(items).encode()).hexdigest()
        return digest == signature

    async def _verify(self, request: web.Request) -> web.Response:
        signature = request.query.get("msg_signature", "")
        timestamp = request.query.get("timestamp", "")
        nonce = request.query.get("nonce", "")
        echostr = request.query.get("echostr", "")
        if self._encoding_aes_key:
            expected = verify_signature(self._token, timestamp, nonce, echostr)
            if expected != signature:
                return web.Response(status=403, text="Forbidden")
            try:
                plain = decrypt_message(self._encoding_aes_key, self._corp_id, echostr)
            except ValueError:
                return web.Response(status=403, text="Forbidden")
            return web.Response(text=plain)
        # plaintext mode (legacy)
        if self._check_signature(signature, timestamp, nonce):
            return web.Response(text=echostr)
        return web.Response(status=403, text="Forbidden")

    async def _webhook(self, request: web.Request) -> web.Response:
        body = await request.text()
        if self._encoding_aes_key:
            try:
                outer = ET.fromstring(body)
                encrypt = outer.findtext("Encrypt", "")
                signature = request.query.get("msg_signature", "")
                timestamp = request.query.get("timestamp", "")
                nonce = request.query.get("nonce", "")
                if verify_signature(self._token, timestamp, nonce, encrypt) != signature:
                    return web.Response(status=403, text="Forbidden")
                body = decrypt_message(self._encoding_aes_key, self._corp_id, encrypt)
            except (ET.ParseError, ValueError):
                return web.Response(text="success")
        elif self._token:
            signature = request.query.get("msg_signature", "") or request.query.get("signature", "")
            timestamp = request.query.get("timestamp", "")
            nonce = request.query.get("nonce", "")
            if not self._check_signature(signature, timestamp, nonce):
                return web.Response(status=403, text="Forbidden")
        else:
            return web.Response(status=403, text="Forbidden")
        try:
            root = ET.fromstring(body)
        except ET.ParseError:
            return web.Response(text="success")

        msg_type = root.findtext("MsgType", "")
        from_user = root.findtext("FromUserName", "")
        text = ""
        media: list[dict[str, str]] = []

        if msg_type == "text":
            text = root.findtext("Content", "")
        elif msg_type == "image":
            pic_url = root.findtext("PicUrl", "")
            if pic_url:
                media.append({"type": "image", "url": pic_url})
        elif msg_type == "event":
            event_type = root.findtext("Event", "")
            if event_type == "subscribe":
                text = "/start"
            else:
                return web.Response(text="success")
        else:
            return web.Response(text="success")

        if not text and not media:
            return web.Response(text="success")
        if not self.is_allowed(from_user):
            return web.Response(text="success")

        native_id = root.findtext("MsgId", "")
        if not native_id and msg_type == "event" and root.findtext("CreateTime", ""):
            native_id = root.findtext("CreateTime", "") + ":" + root.findtext("Event", "")
        accepted = await self._handle_message(
            sender_id=from_user, chat_id=from_user, text=text,
            media=media or None,
            metadata={"msg_type": msg_type},
            event_id=self._native_event_id(from_user, native_id),
        )
        if accepted is None:
            return web.Response(status=503, text="Runtime busy; retry later")
        return web.Response(text="success")

    async def _refresh_token(self) -> None:
        if not self._session:
            return
        url = f"{_API_BASE}/gettoken"
        try:
            async with self._session.get(url, params={"corpid": self._corp_id, "corpsecret": self._secret}) as resp:
                data = await resp.json()
                if data.get("errcode") == 0:
                    self._access_token = data.get("access_token", "")
                    self._token_expires = time.time() + data.get("expires_in", 7200) - 300
                    logger.info("WeCom access token refreshed")
                else:
                    code = data.get("errcode")
                    logger.error("WeCom token endpoint rejected the request (code {})", code if isinstance(code, int) else "unknown")
        except Exception as e:
            logger.error("WeCom token refresh failed ({})", type(e).__name__)

    async def _ensure_token(self) -> None:
        if time.time() >= self._token_expires:
            await self._refresh_token()

    async def _health(self, request: web.Request) -> web.Response:
        return web.json_response({"status": "ok", "channel": self.name})
