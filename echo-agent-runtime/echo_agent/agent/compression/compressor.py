"""ConversationCompressor — orchestrates the 5-phase compression pipeline.

Phase 1: Tool output pruning (cheap, no LLM)
Phase 2: Boundary resolution (head / middle / tail)
Phase 3: LLM summary generation
Phase 3.5: Archive middle segment (only after a usable summary, before replacement)
Phase 4: Message reassembly
Phase 5: Structural validation
"""

from __future__ import annotations

import time
import uuid
from typing import Any, TYPE_CHECKING

from loguru import logger

from echo_agent.agent.compression.assembler import MessageAssembler
from echo_agent.agent.compression.boundary import BoundaryResolver
from echo_agent.agent.compression.engine import ContextEngine
from echo_agent.agent.compression.pruner import ToolOutputPruner
from echo_agent.agent.compression.summarizer import LLMSummarizer
from echo_agent.agent.compression.preserve import build_preserve_list
from echo_agent.agent.compression.types import CompactionBlock, CompressionResult
from echo_agent.agent.compression.validator import MessageValidator
from echo_agent.config.schema import CompressionConfig
from echo_agent.models.provider import LLMProvider

if TYPE_CHECKING:
    from echo_agent.storage.backend import StorageBackend


class ConversationCompressor(ContextEngine):

    def __init__(
        self,
        config: CompressionConfig,
        context_window_tokens: int,
        provider: LLMProvider,
        default_model: str,
        storage: StorageBackend | None = None,
        router: Any = None,
    ):
        super().__init__(
            context_window_tokens=context_window_tokens,
            trigger_ratio=config.trigger_ratio,
        )
        self._config = config
        self._storage = storage
        self._session_key: str | None = None

        self._pruner = ToolOutputPruner(
            tail_budget_ratio=config.tool_pruning_tail_budget_ratio,
            context_window_tokens=context_window_tokens,
            token_estimator=self.estimate_tokens,
        ) if config.tool_pruning_enabled else None

        self._boundary = BoundaryResolver(
            head_protect_count=config.head_protect_count,
            tail_budget_ratio=config.tail_budget_ratio,
            context_window_tokens=context_window_tokens,
            token_estimator=self.estimate_tokens,
        )

        self._summarizer = LLMSummarizer(
            provider=provider,
            summary_model=config.summary_model,
            default_model=default_model,
            summary_target_ratio=config.summary_target_ratio,
            summary_min_tokens=config.summary_min_tokens,
            summary_max_tokens=config.summary_max_tokens,
            cooldown_seconds=config.summary_cooldown_seconds,
            router=router,
        )

        self._assembler = MessageAssembler()
        self._validator = MessageValidator()

    def update_context_window(self, display_window: int, compression_window: int = 0) -> None:
        """Push a runtime window change down into the sub-components too.

        boundary/pruner derive their tail budget from the compression window
        (the budget compression actually plans against), while the engine's
        context_window_tokens tracks the real window for display.
        """
        super().update_context_window(display_window, compression_window)
        cw = self.compression_window_tokens
        if self._pruner is not None:
            self._pruner.context_window_tokens = cw
        self._boundary.context_window_tokens = cw

    def should_compress(self, messages: list[dict[str, Any]]) -> bool:
        if not self._config.enabled:
            return False
        return super().should_compress(messages)

    async def compress(
        self,
        messages: list[dict[str, Any]],
        focus_topic: str = "",
    ) -> CompressionResult:
        tokens_before = self.estimate_tokens(messages)
        working = [dict(message) for message in messages]

        # Phase 0: Strip media_refs — they are lightweight session pointers
        # that the summarizer/boundary stages should not see.  The text
        # content stays, so the LLM summary naturally captures "user sent
        # an image" without carrying the ref metadata forward.
        for msg in working:
            if "media_refs" in msg:
                del msg["media_refs"]

        pruned_count = 0
        if self._pruner:
            prune_result = self._pruner.prune(working)
            working = prune_result.messages
            pruned_count = prune_result.pruned_count
            if pruned_count:
                logger.debug("Phase 1: pruned {} tool outputs", pruned_count)

        boundary = self._boundary.resolve(working)
        if boundary.no_compression_needed:
            return CompressionResult(
                messages=working,
                stats=self._stats,
                was_compressed=False,
                tokens_before=tokens_before,
                tokens_after=self.estimate_tokens(working),
            )

        logger.debug(
            "Phase 2: head={} middle={} tail={}",
            len(boundary.head_messages),
            len(boundary.middle_messages),
            len(boundary.tail_messages),
        )

        # Phase 3: LLM summary generation
        summary = await self._summarizer.summarize(
            middle_messages=boundary.middle_messages,
            focus_topic=focus_topic,
            stats=self._stats,
            token_estimator=self.estimate_tokens,
        )

        if summary:
            logger.debug("Phase 3: generated summary ({} chars)", len(summary))
        else:
            # ContextStage persists results marked was_compressed. Discarding
            # the middle after an unavailable/filtered/truncated summary would
            # permanently erase the conversation merely because a model call
            # failed. Retain the original messages (including media refs) and
            # let the normal context/error boundary report any remaining limit.
            logger.warning("Compression deferred: no usable summary; history retained")
            return CompressionResult(
                messages=list(messages),
                stats=self._stats,
                was_compressed=False,
                tokens_before=tokens_before,
                tokens_after=tokens_before,
            )

        preserve_list = build_preserve_list(working)
        block = CompactionBlock(
            summary=summary,
            preserved=preserve_list.to_dicts(),
            source_message_count=len(boundary.middle_messages),
            source_head_end=boundary.head_end,
            source_tail_start=boundary.tail_start,
        )
        assembled = self._assembler.assemble(
            head=boundary.head_messages,
            tail=boundary.tail_messages,
            summary=summary,
            block=block,
        )

        validated = self._validator.validate(assembled)

        # Failed/cooling-down summaries retain their history and must not create
        # another archive of it on every turn. Archive only a usable replacement.
        if self._storage and boundary.middle_messages:
            try:
                await self._storage.archive_messages(
                    self._session_key or "", boundary.middle_messages,
                    compression_id=uuid.uuid4().hex[:12],
                )
            except Exception as e:
                logger.debug("Failed to archive middle segment: {}", e)

        tokens_after = self.estimate_tokens(validated)
        saved = tokens_before - tokens_after

        self._stats.compression_count += 1
        self._stats.last_compressed_at = time.time()
        self._stats.total_tokens_saved += max(saved, 0)

        if self._stats.compression_count >= self._config.max_compression_count:
            warning = (
                f"Context compressed {self._stats.compression_count} times — "
                "summary quality may be degrading"
            )
            if warning not in self._stats.warnings:
                self._stats.warnings.append(warning)
                logger.warning(warning)

        logger.info(
            "Compression complete: {} → {} tokens (saved {}, {:.0f}%)",
            tokens_before, tokens_after, saved,
            (saved / tokens_before * 100) if tokens_before else 0,
        )

        return CompressionResult(
            messages=validated,
            stats=self._stats,
            summary_text=summary,
            was_compressed=True,
            tokens_before=tokens_before,
            tokens_after=tokens_after,
            block=block,
            preserved_items=preserve_list.to_dicts(),
        )
