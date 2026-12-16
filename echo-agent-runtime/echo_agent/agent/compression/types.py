"""Shared data structures for the compression engine."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any


@dataclass
class CompressionStats:
    compression_count: int = 0
    last_compressed_at: float | None = None
    last_summary_failure_at: float | None = None
    total_tokens_saved: int = 0
    warnings: list[str] = field(default_factory=list)


@dataclass
class BoundaryResult:
    head_end: int
    tail_start: int
    head_messages: list[dict[str, Any]]
    middle_messages: list[dict[str, Any]]
    tail_messages: list[dict[str, Any]]
    no_compression_needed: bool = False


@dataclass
class PruneResult:
    messages: list[dict[str, Any]]
    pruned_count: int


@dataclass
class CompactionBlock:
    """Typed marker for a rolling-compaction summary.

    Unlike a plain user/assistant message, the block carries explicit metadata
    (kind, preserved items, source range, timestamp) so downstream code and
    transcripts can distinguish machine-generated compaction from dialogue.
    """

    summary: str
    kind: str = "rolling_summary"
    preserved: list[dict[str, Any]] = field(default_factory=list)
    source_message_count: int = 0
    source_head_end: int = 0
    source_tail_start: int = 0
    created_at: str = field(default_factory=lambda: datetime.now().isoformat())

    def to_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "summary": self.summary,
            "preserved": list(self.preserved),
            "source_message_count": self.source_message_count,
            "source_head_end": self.source_head_end,
            "source_tail_start": self.source_tail_start,
            "created_at": self.created_at,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "CompactionBlock":
        return cls(
            summary=str(data.get("summary", "")),
            kind=str(data.get("kind", "rolling_summary")),
            preserved=list(data.get("preserved", []) or []),
            source_message_count=int(data.get("source_message_count", 0) or 0),
            source_head_end=int(data.get("source_head_end", 0) or 0),
            source_tail_start=int(data.get("source_tail_start", 0) or 0),
            created_at=str(data.get("created_at", "") or ""),
        )


@dataclass
class CompressionResult:
    messages: list[dict[str, Any]]
    stats: CompressionStats
    summary_text: str | None = None
    was_compressed: bool = False
    tokens_before: int = 0
    tokens_after: int = 0
    block: CompactionBlock | None = None
    preserved_items: list[dict[str, Any]] = field(default_factory=list)
