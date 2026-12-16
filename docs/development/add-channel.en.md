# Adding a Channel

This guide explains how to develop a new messaging channel adapter for Echo Agent to integrate with a new IM platform or communication protocol.

## Architecture overview

```
echo_agent/channels/
├── base.py              # BaseChannel abstract base class
├── manager.py           # ChannelManager — unified management
├── telegram.py          # Reference implementation: Telegram
├── webhook.py           # Reference implementation: Generic Webhook
└── your_channel.py      # ← Your new channel
```

Message flow:

```
User message → Channel.start() listening
             → Construct InboundEvent
             → bus.publish_inbound(InboundEvent)
             → AgentLoop processes
             → OutboundEvent
             → Channel.send(OutboundEvent) → User
```

## BaseChannel interface

```python
class BaseChannel(ABC):
    # Class attribute declarations
    name: str = "base"                        # Unique channel identifier
    supports_edit: bool = False               # Whether message editing is supported
    supports_reactions: bool = False           # Whether emoji reactions are supported
    is_realtime: bool = True                  # False for async channels (email/cron)
    supports_interactive_choices: bool = False # Whether interactive selections are supported
    supports_files: bool = False              # Whether file uploads are supported

    def __init__(self, config: Any, bus: MessageBus):
        self.config = config
        self.bus = bus

    @abstractmethod
    async def start(self) -> None:
        """Start listening."""

    @abstractmethod
    async def stop(self) -> None:
        """Stop and clean up resources."""

    @abstractmethod
    async def send(self, event: OutboundEvent) -> SendResult | None:
        """Send a message through this channel."""
```

## Step 1. Create the adapter

Create `echo_agent/channels/line.py`. This example implements the text transport and a callback handler. To receive live events you also need to mount the handler on an HTTP listener.

```python
"""LINE Messaging API channel adapter."""

from __future__ import annotations

import hmac
import hashlib
from typing import Any

import aiohttp
from aiohttp import web
from loguru import logger

from echo_agent.bus.events import InboundEvent, OutboundEvent, ContentBlock, ContentType
from echo_agent.bus.queue import MessageBus
from echo_agent.channels.base import BaseChannel, SendResult


class LineChannel(BaseChannel):
    name = "line"
    supports_edit = False
    supports_reactions = False
    is_realtime = True
    supports_files = False
    authenticated_ingress = True

    def __init__(self, config: Any, bus: MessageBus):
        super().__init__(config, bus)
        self._token: str = config.channel_token or ""
        self._secret: str = config.channel_secret or ""
        self._webhook_path: str = "/webhook/line"
        self._session: aiohttp.ClientSession | None = None

    async def start(self) -> None:
        """Open the outbound HTTP session."""
        if not self._token or not self._secret:
            raise ValueError("Configure channel_token and channel_secret")
        self._session = aiohttp.ClientSession(
            headers={"Authorization": f"Bearer {self._token}"}
        )
        self._running = True
        logger.info("LINE outbound session ready")

    async def stop(self) -> None:
        """Close HTTP session."""
        self._running = False
        if self._session:
            await self._session.close()
            self._session = None

    async def handle_webhook(self, request: aiohttp.web.Request) -> aiohttp.web.Response:
        """Handle LINE Webhook callback."""
        body = await request.read()

        # Verify signature
        if not self._verify_signature(body, request.headers.get("X-Line-Signature", "")):
            return aiohttp.web.Response(status=403)

        data = await request.json()
        for event in data.get("events", []):
            if event["type"] == "message" and event["message"]["type"] == "text":
                try:
                    inbound = self._build_event(
                        sender_id=event["source"]["userId"],
                        chat_id=event["source"]["userId"],
                        text=event["message"]["text"],
                        metadata={"message_id": event["message"]["id"]},
                        event_id=self._native_event_id(event["source"]["userId"], event["message"]["id"]),
                    )
                except PermissionError:
                    continue
                if not await self.bus.publish_inbound(inbound):
                    return web.Response(status=503)


        return aiohttp.web.Response(status=200)

    async def send(self, event: OutboundEvent) -> SendResult | None:
        """Send message via LINE Push API."""
        if not self.should_deliver(event):
            return SendResult(success=True, skipped=True)

        if not self._session:
            return SendResult(success=False, error="Session not initialized")

        payload = {
            "to": event.chat_id,
            "messages": [{"type": "text", "text": event.text}],
        }

        try:
            async with self._session.post(
                "https://api.line.me/v2/bot/message/push",
                json=payload,
            ) as resp:
                if resp.status == 200:
                    return SendResult(success=True)
                return SendResult(
                    success=False, error=f"LINE HTTP {resp.status}",
                    delivery_unknown=resp.status >= 500,
                )
        except (aiohttp.ClientError, TimeoutError) as exc:
            return SendResult(success=False, error=type(exc).__name__, delivery_unknown=True)

    def _verify_signature(self, body: bytes, signature: str) -> bool:
        """Verify LINE Webhook signature."""
        digest = hmac.new(
            self._secret.encode(),
            body,
            hashlib.sha256,
        ).digest()
        import base64
        expected = base64.b64encode(digest).decode()
        return hmac.compare_digest(signature, expected)
```

## Step 2. Register the channel

In `echo_agent/channels/manager.py`, add an import and a `"line": LineChannel` entry to the existing `_CHANNEL_REGISTRY`. The equivalent assignment is shown below.

```python
from echo_agent.channels.line import LineChannel

_CHANNEL_REGISTRY["line"] = LineChannel
```

## Step 3. Configure the channel

`start_all()` looks up the registry name in `ChannelsConfig`. Missing or disabled entries are skipped. In `echo_agent/config/schema.py`, define a configuration class and add the `line` field inside the existing `ChannelsConfig` class. Supply bilingual `json_schema_extra` metadata for each field so `echo_agent.config.docgen` can generate the [configuration reference](../reference/configuration.md).

```python
class LineChannelConfig(_Base):
    enabled: bool = Field(default=False, json_schema_extra={
        "status": "effective", "ref": "channels/manager.py:start_all",
        "desc_zh": "启用 LINE 通道", "desc_en": "Enable LINE",
    })
    channel_token: str = Field(default="", json_schema_extra={
        "status": "effective", "ref": "channels/line.py:LineChannel",
        "desc_zh": "通道令牌", "desc_en": "Channel token",
    })
    channel_secret: str = Field(default="", json_schema_extra={
        "status": "effective", "ref": "channels/line.py:LineChannel",
        "desc_zh": "通道密钥", "desc_en": "Channel secret",
    })
    allow_from: list[str] = Field(default_factory=list, json_schema_extra={
        "status": "effective", "ref": "channels/base.py:is_allowed",
        "desc_zh": "允许的发送者", "desc_en": "Allowed senders",
    })


# Inside the existing ChannelsConfig class:
line: LineChannelConfig = Field(default_factory=LineChannelConfig)
```

After adding the adapter and schema, configure a test account. LINE is an example extension.

```yaml
channels:
  line:
    enabled: true
    channel_token: "replace-me"
    channel_secret: "replace-me"
    allow_from: ["test-user-id"]
```

## Step 4. Optional capabilities

Only enable features implemented by the adapter. These are method signatures for reference.

### Message edits

Streaming updates require `supports_edit = True` and `edit_message`. The keyword-only `finalize` flag identifies the last edit of the turn.

```python
async def edit_message(
    self, chat_id: str, message_id: str, text: str, *,
    metadata: dict[str, Any] | None = None, finalize: bool = False,
) -> SendResult: ...
```

### Reactions

Set `supports_reactions = True` and implement both methods.

```python
async def send_reaction(
    self, chat_id: str, message_id: str, emoji: str,
    metadata: dict[str, Any] | None = None,
) -> SendResult: ...

async def remove_reaction(
    self, chat_id: str, message_id: str, emoji: str,
    metadata: dict[str, Any] | None = None,
) -> SendResult: ...
```

### Other optional methods

| Method | Return value |
| --- | --- |
| `send_typing(chat_id, metadata=None)` | `None` |
| `stop_typing(chat_id)` | `None` |
| `send_read_receipt(chat_id, message_id, metadata=None)` | `None` |
| `send_poll(chat_id, poll, metadata=None)` (`PollRequest`) | `SendResult` |
| `delete_message(chat_id, message_id, metadata=None)` | `SendResult` |
| `send_voice(chat_id, audio_source, metadata=None)` | `SendResult` |

### Files

Implement file delivery in `send(event)` and set `supports_files = True`. The `send_file` tool checks this flag before delivery.

## Filter outgoing messages with `should_deliver`

`BaseChannel` has built-in message filtering logic:

- Channels with `supports_edit=True`: receive all messages (intermediate results can be overwritten)
- Channels with `supports_edit=False`: only receive `is_final=True` messages + heartbeat + approval_prompt

You don't need to override this logic unless you have special requirements.

## Delivery receipts

Import `SendResult` from `echo_agent.channels.base`. Return `success`, `message_id`, `error` and `skipped` as appropriate. Use `deferred` for buffered delivery, `message_ids` for confirmed parts and `delivery_unknown` for uncertain outcomes.

## Step 5. Test the adapter

```python
"""tests/test_line_channel.py"""

import pytest
from unittest.mock import AsyncMock, MagicMock

from echo_agent.channels.line import LineChannel
from echo_agent.bus.events import OutboundEvent


@pytest.fixture
def channel():
    config = MagicMock()
    config.channel_token = "test-token"
    config.channel_secret = "test-secret"
    config.transcription_api_key = ""
    bus = MagicMock()
    return LineChannel(config, bus)


@pytest.mark.asyncio
async def test_send_success(channel):
    channel._session = MagicMock()
    mock_resp = MagicMock()
    mock_resp.status = 200
    channel._session.post = MagicMock(return_value=AsyncMock(__aenter__=AsyncMock(return_value=mock_resp)))

    event = OutboundEvent.text_reply(channel="line", chat_id="user123", text="Hello")
    result = await channel.send(event)
    assert result.success


@pytest.mark.asyncio
async def test_send_skipped_non_final(channel):
    event = OutboundEvent.text_reply(channel="line", chat_id="user123", text="thinking...", is_final=False)
    result = await channel.send(event)
    assert result.skipped  # supports_edit=False skips non-final
```

Use `OutboundEvent.text_reply(...)` to construct an outgoing event and `event.text` to read it. Both `InboundEvent` and `OutboundEvent` store `content: list[ContentBlock]`. Passing `text` directly to either constructor raises `TypeError`. For incoming messages use `_build_event` to enforce `allow_from` and strip internal metadata keys such as `_cron_authorized`.

## Adapter example boundaries

The example handles direct text messages. Wire the webhook route to an HTTP listener, validate configuration and test startup and shutdown. Creating a `ClientSession` only opens an outbound client. Release partially allocated resources if startup fails.

Use `_build_event` for sender admission and internal-metadata stripping. Authenticated native ingress should use `_native_event_id` and declare `authenticated_ingress` so durable turns identify redelivery; acknowledge only after Runtime admission. Timeouts, server errors and missing receipts must use the existing delivery ledger's UNKNOWN/partial outcomes rather than blind replay. Keep confirmed multipart receipts. Stop cancels and joins owned tasks before closing connections.

## Checklist

- [ ] Inherit `BaseChannel`, implement `start()`, `stop()`, `send()`
- [ ] Set `name` (unique identifier)
- [ ] Correctly declare `supports_edit` / `supports_files` / `is_realtime`
- [ ] Webhook signature verification (security)
- [ ] Correctly construct `InboundEvent` and publish to bus
- [ ] Call `self.should_deliver()` in `send()` for filtering
- [ ] Return proper `SendResult` (include message_id to support editing)
- [ ] Register in ChannelManager
- [ ] Add configuration fields
- [ ] Resource cleanup (close sessions in stop)
- [ ] Write unit tests

## On out-of-tree channel packages

`echo_agent.channels.manager` exports `register_channel_type(name, cls)`, which inserts a channel type into the registry at runtime. The plugin system is not wired to it: nothing in the repository calls it, and a plugin's entry point does not register channels automatically.

In practice, then, adding a channel means changing this repository — adding the class to `_CHANNEL_REGISTRY` and its fields to the configuration schema. Shipping a channel as a separate package would require calling `register_channel_type()` from the package's own initialisation and arranging for its configuration fields yourself. That path is neither supported nor covered by tests.
