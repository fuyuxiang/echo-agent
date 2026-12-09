"""Base channel interface — all platform adapters implement this."""

from __future__ import annotations

import hashlib
import inspect
import asyncio
import json
import mimetypes
from abc import ABC, abstractmethod
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, TYPE_CHECKING, TypedDict

from loguru import logger

if TYPE_CHECKING:
    import aiohttp

from echo_agent.bus.events import InboundEvent, OutboundEvent, ContentBlock, ContentType, PollRequest
from echo_agent.bus.queue import MessageBus


@dataclass
class SendResult:
    success: bool
    message_id: str = ""
    error: str = ""
    skipped: bool = False
    # Accepted into a volatile buffer, but not yet observed by a durable or
    # remote recipient. Multipart callers can continue while withholding their
    # durable delivery checkpoint until a non-deferred receipt is available.
    deferred: bool = False
    # Multipart receipts include acknowledged parts even when a later part fails.
    message_ids: list[str] = field(default_factory=list)
    delivery_unknown: bool = False
    # Machine-readable recovery information; the dashboard localizes the action.
    error_code: str = ""
    recovery_action: str = ""
    retry_at_ms: int = 0
    retry_attempts: int = 0


class DeliveryRejected(RuntimeError):
    """A request was explicitly refused and can safely be retried."""


class ChannelStartupError(ValueError):
    """Actionable startup failure with a safe, static message for operators.

    Use a fixed code and message without configuration values, credentials,
    upstream response bodies, or exception details.
    """

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class DeliveryRecoverySummary(TypedDict):
    """Public recovery status: nonnegative counts and a Unix timestamp in ms.

    Keep credentials, peer identifiers, and internal retry state out of this
    summary. A zero retry_at_ms means no retry is scheduled.
    """

    pending_conversations: int
    retry_at_ms: int
    retry_attempts: int


class BaseChannel(ABC):
    # Native implementations explicitly vouch for their authenticated callbacks.
    authenticated_ingress: bool = False
    """Abstract base for chat channel implementations.

    Each channel (Telegram, Discord, Webhook, CLI, Cron, etc.) implements this
    to integrate with the message bus.
    """

    name: str = "base"
    transcription_api_key: str = ""
    supports_edit: bool = False
    supports_reactions: bool = False
    is_realtime: bool = True          # False for async channels (email/webhook/cron)
    # Whether this channel can render a real, selectable choice control (as the
    # CLI TUI does from a clarify_request frame). IM channels can only show text,
    # so the clarify tool must not promise the model a clickable picker there.
    supports_interactive_choices: bool = False
    # Whether ``send()`` actually uploads FILE / IMAGE content blocks, rather
    # than sending only the accompanying caption text.
    #
    # Most channels consume `event.text` and ignore structured media blocks
    # entirely, so a send_file call to them delivered the caption and silently
    # dropped the attachment — while the tool told the model "File sent". A
    # channel that implements real uploads sets this True; send_file consults it
    # and tells the model the truth when it is False. Default False is the
    # conservative reading: a channel that has not been taught to upload cannot
    # claim it.
    supports_files: bool = False

    def supports_report_file(self, path: Path, route: dict[str, str]) -> bool:
        return self.supports_files

    def __init__(self, config: Any, bus: MessageBus):
        self.config = config
        self.bus = bus
        self._running = False
        self.transcription_api_key = getattr(config, "transcription_api_key", "") or ""

    @abstractmethod
    async def start(self) -> None:
        """Start listening for messages."""

    @abstractmethod
    async def stop(self) -> None:
        """Stop and clean up resources."""

    @abstractmethod
    async def send(self, event: OutboundEvent) -> SendResult | None:
        """Send a message through this channel."""

    def delivery_health(self) -> str | None:
        """Return known delivery health, or None when this is not reported."""
        return None

    def delivery_recovery(self) -> DeliveryRecoverySummary | None:
        """Return a public recovery summary, or None when unsupported."""
        return None

    async def send_parts(self, event: OutboundEvent, parts: list[str], sender,
                         *, fingerprint: str = "", namespace: str = "", before_send=None,
                         require_durable: bool = False, force_checkpoint: bool = False) -> SendResult:
        """Serialize each chat's reply and checkpoint confirmed parts before continuing.

        An in-flight request with no confirmation is never automatically replayed.
        Lightweight adapters without storage retain checkpoints for their lifetime;
        production MessageBus uses SQLite and survives channel/process restarts.
        """
        bus = getattr(self, "bus", None)
        durable = isinstance(bus, MessageBus) and bus.has_durable_outbound_storage
        if require_durable and len(parts) > 1 and not durable:
            return SendResult(success=False, error="durable outbound storage is unavailable")
        prefix = f"{self.name}:{event.event_id}" + (f":{namespace}" if namespace else "")
        if not fingerprint:
            route = {key: event.metadata[key] for key in
                     ("thread_ts", "conversation_type", "receive_id_type", "msg_type") if key in event.metadata}
            fingerprint = hashlib.sha256(json.dumps(
                [event.chat_id, event.reply_to_id, route, parts], ensure_ascii=False,
                sort_keys=True,
            ).encode()).hexdigest()
        if not hasattr(self, "_volatile_parts"):
            self._volatile_parts = {}
            self._send_parts_lock = asyncio.Lock()
        lock = bus.delivery_lock(f"{self.name}:{event.chat_id}") if isinstance(bus, MessageBus) else self._send_parts_lock
        receipts = []
        async with lock:
            if durable and (event.is_final or len(parts) > 1 or force_checkpoint):
                try:
                    await bus._turn_run_store.register_outbound(event)
                    bus.track_outbound(event.event_id)
                except Exception as exc:
                    return SendResult(success=False, error=str(exc))
            first = await bus.get_outbound_part(f"{prefix}:0") if durable else self._volatile_parts.get(f"{prefix}:0")
            checkpointed = force_checkpoint or len(parts) > 1 or first is not None or durable and event.is_final
            for index, part in enumerate(parts):
                part_id = f"{prefix}:{index}"
                old = await bus.get_outbound_part(part_id) if durable else self._volatile_parts.get(part_id)
                if old is not None:
                    if old["fingerprint"] != fingerprint:
                        return SendResult(success=False, error="outbound delivery identity conflict", message_ids=receipts)
                    if old["message_id"]:
                        receipts.append(old["message_id"])
                        continue
                    return SendResult(success=False, error="delivery unknown; automatic replay withheld",
                                      message_ids=receipts, delivery_unknown=True)
                request_started = False
                try:
                    # Waiting or refreshing credentials cannot leave an unsent reservation.
                    if before_send is not None:
                        await before_send(index, part)
                    if checkpointed:
                        if durable:
                            claim = await bus.claim_outbound_part(part_id, fingerprint)
                            if not claim["new"]:
                                if claim["message_id"]:
                                    receipts.append(claim["message_id"])
                                    continue
                                return SendResult(success=False, error="delivery unknown; automatic replay withheld",
                                                  message_ids=receipts, delivery_unknown=True)
                        else:
                            if len(self._volatile_parts) >= 100_000:
                                raise RuntimeError("outbound delivery ledger is full")
                            self._volatile_parts[part_id] = {"fingerprint": fingerprint, "message_id": ""}
                    request_started = True
                    result = await sender(index, part)
                    if not result.success:
                        if checkpointed and not result.delivery_unknown:
                            if durable:
                                await bus.finish_outbound_part(part_id, None)
                            else:
                                self._volatile_parts.pop(part_id, None)
                        elif checkpointed and durable:
                            await bus._turn_run_store.mark_outbound_unknown(part_id)
                        result.message_ids = list(receipts)
                        return result
                    receipt = result.message_id or f"ack:{part_id}"
                    if checkpointed:
                        if durable:
                            await bus.finish_outbound_part(part_id, receipt)
                        else:
                            self._volatile_parts[part_id]["message_id"] = receipt
                    receipts.append(receipt)
                except DeliveryRejected as exc:
                    if checkpointed:
                        if durable:
                            await bus.finish_outbound_part(part_id, None)
                        else:
                            self._volatile_parts.pop(part_id, None)
                    return SendResult(success=False, error=self.safe_delivery_error(exc), message_ids=receipts)
                except asyncio.CancelledError:
                    if checkpointed and durable:
                        if request_started:
                            await asyncio.shield(bus._turn_run_store.mark_outbound_unknown(part_id))
                        else:
                            await asyncio.shield(bus.finish_outbound_part(part_id, None))
                        await asyncio.shield(bus._turn_run_store.update_outbound(
                            event.event_id, "unknown" if request_started else "failed", "send interrupted",
                        ))
                    raise
                except Exception as exc:
                    if checkpointed and durable and request_started:
                        await bus._turn_run_store.mark_outbound_unknown(part_id)
                    return SendResult(success=False, error=self.safe_delivery_error(exc), message_ids=receipts,
                                      delivery_unknown=request_started)
        return SendResult(success=True, message_id=receipts[0] if receipts else "", message_ids=receipts)

    def safe_delivery_error(self, exc: Exception) -> str:
        error = str(exc) or type(exc).__name__
        for key in ("_token", "_bot_token", "_access_token", "_app_secret", "_app_key"):
            secret = getattr(self, key, None)
            if isinstance(secret, str) and len(secret) >= 4:
                error = error.replace(secret, "[redacted]")
        return error

    def should_deliver(self, event: OutboundEvent) -> bool:
        """Return False to silently skip non-final messages on channels that cannot edit.

        Channels that support message editing (Telegram, Discord) can show progress
        then overwrite it with the final response. Channels without edit support would
        deliver every intermediate chunk as a separate, irrevocable message — confusing
        the user with duplicates. This guard prevents that at the base layer.
        """
        if self.supports_edit:
            return True
        if event.is_final:
            return True
        # Heartbeats are level-triggered progress beats that the ChannelManager
        # has already deduped per the turn's milestone seq and filtered per the
        # channel's verbosity tier before reaching here. Approval prompts are
        # control messages: the parked turn cannot continue until the user sees
        # and answers one. Neither is a retractable progress/draft chunk, so both
        # must pass on uneditable channels such as weixin.
        if event.message_kind in {"heartbeat", "approval_prompt"}:
            return True
        return False

    async def edit_message(
        self,
        chat_id: str,
        message_id: str,
        text: str,
        *,
        metadata: dict[str, Any] | None = None,
        finalize: bool = False,
    ) -> SendResult:
        """Edit an existing platform message when the channel supports it."""
        return SendResult(success=False, error=f"channel {self.name} does not support message editing")

    async def send_typing(self, chat_id: str, metadata: dict[str, Any] | None = None) -> None:
        pass

    async def stop_typing(self, chat_id: str) -> None:
        pass

    async def send_reaction(self, chat_id: str, message_id: str, emoji: str, metadata: dict[str, Any] | None = None) -> SendResult:
        return SendResult(success=False, error=f"channel {self.name} does not support reactions")

    async def remove_reaction(self, chat_id: str, message_id: str, emoji: str, metadata: dict[str, Any] | None = None) -> SendResult:
        return SendResult(success=False, error=f"channel {self.name} does not support reactions")

    async def send_poll(self, chat_id: str, poll: PollRequest, metadata: dict[str, Any] | None = None) -> SendResult:
        return SendResult(success=False, error=f"channel {self.name} does not support polls")

    async def delete_message(self, chat_id: str, message_id: str, metadata: dict[str, Any] | None = None) -> SendResult:
        return SendResult(success=False, error=f"channel {self.name} does not support message deletion")

    async def send_read_receipt(self, chat_id: str, message_id: str, metadata: dict[str, Any] | None = None) -> None:
        pass

    async def send_voice(self, chat_id: str, audio_source: str, metadata: dict[str, Any] | None = None) -> SendResult:
        return SendResult(success=False, error=f"channel {self.name} does not support voice messages")

    def is_allowed(self, sender_id: str) -> bool:
        allow_list = getattr(self.config, "allow_from", [])
        if not allow_list:
            return True
        if "*" in allow_list:
            return True
        return str(sender_id) in allow_list

    async def is_clarification_reply(self, sender_id: str, chat_id: str) -> bool:
        bus = getattr(self, "bus", None)
        if bus is None or not self.is_allowed(sender_id):
            return False
        return await bus.has_clarification(self.name, str(chat_id), str(sender_id), is_group=True)

    def _native_event_id(self, chat_id: str, message_id: Any) -> str | None:
        """Bind vendor redelivery to the existing durable turn claim, per chat."""
        from echo_agent.bus.idempotency import deterministic_event_id
        native_id = str(message_id or "").strip()
        return deterministic_event_id(f"native:{self.name}", str(chat_id), native_id) if native_id else None

    def _build_event(
        self,
        sender_id: str,
        chat_id: str,
        text: str,
        media: list[dict[str, str]] | None = None,
        metadata: dict[str, Any] | None = None,
        session_key: str | None = None,
        reply_to_id: str | None = None,
        reply_to_text: str | None = None,
        reply_to_sender: str | None = None,
        reply_to_is_own: bool = False,
        thread_id: str | None = None,
        is_group: bool = False,
        event_id: str | None = None,
    ) -> InboundEvent:
        if not self.is_allowed(sender_id):
            logger.warning("Access denied for sender {} on channel {}", sender_id, self.name)
            raise PermissionError(f"sender {sender_id} is not allowed on channel {self.name}")

        # Inbound metadata is untrusted input (a webhook body, an IM payload,
        # etc.). Internal control keys are namespaced with a leading underscore
        # (_unattended, _cron_authorized, _drop, ...) and some of them gate the
        # approval path — so a channel that forwarded a caller-supplied key like
        # {"_cron_authorized": true} could bypass EXEC approval. Strip the "_"
        # namespace here, the single choke point every external channel routes
        # through. This mirrors the outbound _public_metadata filter, making the
        # "_ keys are internal-only" invariant symmetric on both directions.
        # Trusted internal producers (scheduler/delivery.py, cron.py,
        # gateway/server.py) construct InboundEvent directly and are unaffected.
        safe_metadata = {
            k: v for k, v in (metadata or {}).items() if not str(k).startswith("_")
        }

        content_blocks = [ContentBlock(type=ContentType.TEXT, text=text)]
        for item in (media or []):
            name = item.get("name") or item.get("filename", "")
            meta: dict[str, Any] = {}
            if name:
                meta["name"] = name
            if item.get("aes_key"):
                meta["aes_key"] = item["aes_key"]
            content_blocks.append(ContentBlock(
                type=ContentType(item.get("type", "file")),
                url=item.get("url", ""),
                mime_type=item.get("mime_type", ""),
                metadata=meta,
            ))

        event = InboundEvent(
            channel=self.name,
            sender_id=str(sender_id),
            chat_id=str(chat_id),
            content=content_blocks,
            reply_to_id=reply_to_id,
            reply_to_text=reply_to_text,
            reply_to_sender=reply_to_sender,
            reply_to_is_own=reply_to_is_own,
            thread_id=thread_id,
            session_key_override=session_key,
            metadata=safe_metadata,
            is_group=is_group,
        )
        if isinstance(event_id, str) and event_id.strip() and len(event_id) <= 200:
            event.event_id = event_id
            event.channel_verified = self.authenticated_ingress
        return event

    async def _handle_message(
        self,
        sender_id: str,
        chat_id: str,
        text: str,
        media: list[dict[str, str]] | None = None,
        metadata: dict[str, Any] | None = None,
        session_key: str | None = None,
        reply_to_id: str | None = None,
        reply_to_text: str | None = None,
        reply_to_sender: str | None = None,
        reply_to_is_own: bool = False,
        thread_id: str | None = None,
        is_group: bool = False,
        event_id: str | None = None,
    ) -> InboundEvent | None:
        try:
            event = self._build_event(
                sender_id=sender_id,
                chat_id=chat_id,
                text=text,
                media=media,
                metadata=metadata,
                session_key=session_key,
                reply_to_id=reply_to_id,
                reply_to_text=reply_to_text,
                reply_to_sender=reply_to_sender,
                reply_to_is_own=reply_to_is_own,
                thread_id=thread_id,
                is_group=is_group,
                **({'event_id': event_id} if event_id is not None else {}),
            )
        except PermissionError:
            return None
        accepted = await self.bus.publish_inbound(event)
        if not accepted:
            # Tell the user instead of silently dropping their message.
            try:
                await self.bus.publish_outbound(OutboundEvent.text_reply(
                    channel=event.channel,
                    chat_id=event.chat_id,
                    text="系统繁忙，消息暂时无法处理，请稍后重试。",
                    reply_to_id=event.reply_to_id,
                ))
            except Exception as e:
                logger.warning("Failed to send busy notice on {}: {}", self.name, e)
            return None
        return event

    @property
    def is_running(self) -> bool:
        return self._running

    _media_cache_root: Path | None = None
    _max_media_download_bytes: int = 25 * 1024 * 1024  # 25 MB default
    _STREAM_CHUNK_SIZE: int = 64 * 1024  # 64 KB chunks for streaming downloads

    @staticmethod
    def _media_suffix(name: str = "", mime_type: str = "", default: str = ".jpg") -> str:
        """Keep local cache formats usable by document and audio extractors."""
        suffix = Path(name).suffix.lower()
        if suffix and len(suffix) <= 12 and suffix[1:].isalnum():
            return suffix
        return mimetypes.guess_extension(mime_type.split(";", 1)[0]) or default

    @classmethod
    async def _fetch_with_limit(
        cls,
        session: "aiohttp.ClientSession",
        url: str,
        *,
        max_bytes: int,
        headers: dict[str, str] | None = None,
    ) -> bytes | None:
        """Streaming download with size guard to prevent memory exhaustion.

        1. Checks Content-Length header first — rejects immediately if over limit.
        2. Streams in 64 KB chunks, aborting if accumulated size exceeds *max_bytes*.
        3. Returns the bytes on success, None if oversized or on HTTP error.
        """
        async with session.get(url, headers=headers) as resp:
            if resp.status != 200:
                raise RuntimeError(f"download failed ({resp.status})")

            # Fast-reject if server advertises a Content-Length that exceeds limit
            content_length = resp.headers.get("Content-Length")
            if content_length is not None:
                try:
                    if int(content_length) > max_bytes:
                        logger.warning(
                            "Content-Length {} exceeds limit {} for {}",
                            content_length, max_bytes, url[:80],
                        )
                        return None
                except (ValueError, TypeError):
                    pass  # malformed header — fall through to streaming

            # Stream-read with running size check (preferred path for real aiohttp)
            try:
                content = resp.content
                chunks_iter = content.iter_chunked(cls._STREAM_CHUNK_SIZE)
                # Verify it's actually an async iterator (not a coroutine from a mock)
                if not hasattr(chunks_iter, "__aiter__"):
                    # AsyncMock turns arbitrary attributes into coroutine
                    # functions. Close that synthetic coroutine before falling
                    # back to resp.read(), otherwise every mocked media download
                    # leaks a coroutine and emits a RuntimeWarning.
                    if inspect.iscoroutine(chunks_iter):
                        chunks_iter.close()
                    raise TypeError("not an async iterable")
                buf = bytearray()
                async for chunk in chunks_iter:
                    buf.extend(chunk)
                    if len(buf) > max_bytes:
                        logger.warning(
                            "Streaming download exceeded limit ({} > {}) for {}, aborting",
                            len(buf), max_bytes, url[:80],
                        )
                        return None
                return bytes(buf)
            except (TypeError, AttributeError):
                # Fallback: non-streaming read with post-check
                data = await resp.read()
                if len(data) > max_bytes:
                    logger.warning(
                        "Downloaded data exceeds limit ({} > {}) for {}",
                        len(data), max_bytes, url[:80],
                    )
                    return None
                return data

    async def _resolve_media_to_cache(
        self,
        source_id: str,
        platform: str,
        fetch: Callable[[], Awaitable[bytes]],
        suffix: str = ".jpg",
    ) -> str | None:
        """Download media via a channel-provided *fetch* callback and cache locally.

        Returns the absolute path string on success, ``None`` on any failure.
        The caller decides how to degrade (skip the image, insert a placeholder, etc.).
        """
        root = self._media_cache_root or (Path.home() / ".echo-agent" / "data" / "media_cache")
        cache_dir = root / platform
        cache_dir.mkdir(parents=True, exist_ok=True)
        url_hash = hashlib.sha256(source_id.encode()).hexdigest()[:16]
        target = cache_dir / f"{url_hash}{suffix}"
        if target.exists():
            target.touch()
            return str(target)
        try:
            data = await fetch()
            if not data:
                logger.warning("Empty media response for {} on {}", source_id[:60], platform)
                return None
            if len(data) > self._max_media_download_bytes:
                logger.warning(
                    "Media too large ({:.1f} MB) for {} on {}, skipping",
                    len(data) / 1024 / 1024, source_id[:60], platform,
                )
                return None
            target.write_bytes(data)
            logger.debug("Cached channel media: {} → {}", source_id[:60], target.name)
            return str(target)
        except Exception as e:
            logger.warning("Channel media download failed for {} on {}: {}", source_id[:60], platform, e)
            return None

    async def transcribe_audio(self, file_path: str | Path) -> str:
        """Transcribe an audio file via the shared cloud whisper backend.

        Kept as a thin delegator; inbound transcription now flows through
        ContextBuilder + the media.understanding package, not this method.
        """
        from echo_agent.agent.media.understanding.audio import CloudWhisperBackend
        if not self.transcription_api_key:
            return ""
        return await CloudWhisperBackend(self.transcription_api_key).transcribe(Path(file_path))
