"""Memory type definitions — enums, dataclasses for the four-tier memory hierarchy."""

from __future__ import annotations

import math
import uuid
from dataclasses import dataclass, field
from datetime import datetime
from enum import Enum
from typing import Any


class MemoryTier(str, Enum):
    WORKING = "working"
    EPISODIC = "episodic"
    SEMANTIC = "semantic"
    ARCHIVAL = "archival"


class MemoryType(str, Enum):
    USER = "user"
    ENVIRONMENT = "environment"


class ProvenanceLabel(str, Enum):
    """Four-class provenance vocabulary (Phase 2).

    The writing PATH decides the label, the model never free-chooses (except
    the memory tool's constrained enum). Stored on ``MemoryEntry.source`` as a
    plain string so older records/consumers keep working.
    """

    USER_STATED = "user_stated"
    CONSOLIDATED = "consolidated"
    MODEL_INFERRED = "model_inferred"
    LEGACY = "legacy"


PROVENANCE_LABELS: tuple[str, ...] = tuple(label.value for label in ProvenanceLabel)
_SOURCE_PRIORITY = {"user_stated": 3, "consolidated": 2, "model_inferred": 1}


def normalize_provenance(source: str | None) -> str:
    value = str(source or "").strip()
    return value or ProvenanceLabel.LEGACY.value


def source_priority(source: str) -> int:
    """Contradiction-adjudication rank. Unknown words (incl. legacy) rank 0."""
    return _SOURCE_PRIORITY.get(source, 0)


def provenance_guard(actor_source: str, target: "MemoryEntry") -> bool:
    """写权守卫：actor 来源优先级 >= 目标条目来源优先级才允许覆盖/删除。
    低优先级写高优先级返回 False（调用方据此拒绝并按需触发矛盾裁决）。"""
    return source_priority(actor_source) >= source_priority(target.source)


@dataclass
class MemoryEntry:
    id: str = field(default_factory=lambda: uuid.uuid4().hex[:12])
    type: MemoryType = MemoryType.USER
    tier: MemoryTier = MemoryTier.SEMANTIC
    key: str = ""
    content: str = ""
    tags: list[str] = field(default_factory=list)
    source_session: str = ""
    created_at: str = field(default_factory=lambda: datetime.now().isoformat())
    updated_at: str = field(default_factory=lambda: datetime.now().isoformat())
    importance: float = 0.5
    access_count: int = 0
    last_accessed: str = ""
    embedding_id: str = ""
    episode_id: str = ""
    version: int = 1
    superseded_by: str = ""
    source: str = "legacy"
    # Phase 2 temporal / causal provenance metadata. Legacy entries deserialize
    # with defaults; valid_until="" means no expiry.
    valid_from: str = ""
    valid_until: str = ""
    supersedes_id: str = ""
    confidence: float = 1.0
    source_run_id: str = ""
    causal_from: str = ""
    # Snapshot layering: pinned entries ALWAYS enter the always-on core snapshot
    # regardless of importance rank (e.g. an allergy, a hard constraint the model
    # must never forget even when the query doesn't mention it). Non-pinned facts
    # only enter the core if they rank in the top-K; the long tail surfaces via
    # query-driven recall instead of being injected on every turn.
    pinned: bool = False

    def __post_init__(self) -> None:
        if not self.valid_from:
            self.valid_from = self.created_at or ""
        self.source = normalize_provenance(self.source)
        try:
            self.confidence = max(0.0, min(1.0, float(self.confidence)))
        except (TypeError, ValueError):
            self.confidence = 1.0

    def is_temporally_valid(self, now: datetime | None = None) -> bool:
        """Compare inclusive bounds in a common time base (naive dates are local)."""
        current = (now or datetime.now()).timestamp()
        for raw, start in ((self.valid_from, True), (self.valid_until, False)):
            if not raw:
                continue
            try:
                bound = datetime.fromisoformat(raw).timestamp()
            except (ValueError, TypeError, OSError, OverflowError):
                continue  # Keep legacy entries with unparseable metadata readable.
            if (start and current < bound) or (not start and current > bound):
                return False
        return True

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "type": self.type.value,
            "tier": self.tier.value,
            "key": self.key,
            "content": self.content,
            "tags": self.tags,
            "source_session": self.source_session,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "importance": self.importance,
            "access_count": self.access_count,
            "last_accessed": self.last_accessed,
            "embedding_id": self.embedding_id,
            "episode_id": self.episode_id,
            "version": self.version,
            "superseded_by": self.superseded_by,
            "source": self.source,
            "valid_from": self.valid_from,
            "valid_until": self.valid_until,
            "supersedes_id": self.supersedes_id,
            "confidence": self.confidence,
            "source_run_id": self.source_run_id,
            "causal_from": self.causal_from,
            "pinned": self.pinned,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> MemoryEntry:
        return cls(
            id=data.get("id", uuid.uuid4().hex[:12]),
            type=MemoryType(data.get("type", "user")),
            tier=MemoryTier(data.get("tier", "semantic")),
            key=data.get("key", ""),
            content=data.get("content", ""),
            tags=list(data.get("tags", [])),
            source_session=data.get("source_session", ""),
            created_at=data.get("created_at", ""),
            updated_at=data.get("updated_at", ""),
            importance=data.get("importance", 0.5),
            access_count=data.get("access_count", 0),
            last_accessed=data.get("last_accessed", ""),
            embedding_id=data.get("embedding_id", ""),
            episode_id=data.get("episode_id", ""),
            version=data.get("version", 1),
            superseded_by=data.get("superseded_by", ""),
            source=data.get("source", "legacy"),
            valid_from=data.get("valid_from", ""),
            valid_until=data.get("valid_until", ""),
            supersedes_id=data.get("supersedes_id", ""),
            confidence=data.get("confidence", 1.0),
            source_run_id=data.get("source_run_id", ""),
            causal_from=data.get("causal_from", ""),
            pinned=bool(data.get("pinned", False)),
        )

    def effective_importance(self, decay_half_life_days: float = 30.0) -> float:
        """Raw Ebbinghaus curve without policy (no USER pin, no archive
        thresholds). The policy-aware version used by the store and decay pass
        is ``ForgettingCurve.effective_importance`` — prefer that one."""
        if not self.last_accessed or decay_half_life_days <= 0:
            return self.importance
        try:
            last = datetime.fromisoformat(self.last_accessed)
            now = datetime.now(last.tzinfo) if last.tzinfo else datetime.now()
            days = (now - last).total_seconds() / 86400
            if days < 0:
                return self.importance
            half_life = decay_half_life_days * (1 + math.log2(1 + self.access_count))
            decay = math.pow(0.5, days / half_life)
            return self.importance * decay
        except (ValueError, OverflowError, TypeError):
            return self.importance

    def touch(self) -> None:
        self.access_count += 1
        self.last_accessed = datetime.now().isoformat()

    @property
    def is_superseded(self) -> bool:
        return bool(self.superseded_by)


@dataclass
class Episode:
    id: str = field(default_factory=lambda: uuid.uuid4().hex[:12])
    session_key: str = ""
    summary: str = ""
    message_range_start: int = 0
    message_range_end: int = 0
    entity_ids: list[str] = field(default_factory=list)
    importance: float = 0.5
    created_at: str = field(default_factory=lambda: datetime.now().isoformat())

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "session_key": self.session_key,
            "summary": self.summary,
            "message_range_start": self.message_range_start,
            "message_range_end": self.message_range_end,
            "entity_ids": self.entity_ids,
            "importance": self.importance,
            "created_at": self.created_at,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Episode:
        return cls(
            id=data.get("id", uuid.uuid4().hex[:12]),
            session_key=data.get("session_key", ""),
            summary=data.get("summary", ""),
            message_range_start=data.get("message_range_start", 0),
            message_range_end=data.get("message_range_end", 0),
            entity_ids=list(data.get("entity_ids", [])),
            importance=data.get("importance", 0.5),
            created_at=data.get("created_at", ""),
        )

@dataclass
class Contradiction:
    id: str = field(default_factory=lambda: uuid.uuid4().hex[:12])
    memory_id_a: str = ""
    memory_id_b: str = ""
    description: str = ""
    resolution: str | None = None
    resolved_at: str | None = None
    created_at: str = field(default_factory=lambda: datetime.now().isoformat())

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id, "memory_id_a": self.memory_id_a,
            "memory_id_b": self.memory_id_b, "description": self.description,
            "resolution": self.resolution, "resolved_at": self.resolved_at,
            "created_at": self.created_at,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Contradiction:
        return cls(
            id=data.get("id", ""), memory_id_a=data.get("memory_id_a", ""),
            memory_id_b=data.get("memory_id_b", ""),
            description=data.get("description", ""),
            resolution=data.get("resolution"), resolved_at=data.get("resolved_at"),
            created_at=data.get("created_at", ""),
        )
