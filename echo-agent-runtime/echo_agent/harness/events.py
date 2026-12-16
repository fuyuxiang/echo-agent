"""Typed execution-journal events and version fingerprints for the harness runtime.

Every state transition of a durable run is represented by an append-only
``RunEvent``.  Events are persisted by :mod:`echo_agent.harness.journal` before
the runtime advances, so replaying the journal deterministically reconstructs
the run state without calling a model or executing a tool again.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
from typing import Any, Mapping


class RunEventType(str, Enum):
    """Event vocabulary of a durable run."""

    RUN_STARTED = "RunStarted"
    CONTEXT_ASSEMBLED = "ContextAssembled"
    LLM_REQUESTED = "LLMRequested"
    LLM_COMPLETED = "LLMCompleted"
    TOOL_PLANNED = "ToolPlanned"
    APPROVAL_REQUESTED = "ApprovalRequested"
    APPROVAL_RESOLVED = "ApprovalResolved"
    TOOL_EXECUTED = "ToolExecuted"
    COMPACTION_APPLIED = "CompactionApplied"
    BUDGET_EXCEEDED = "BudgetExceeded"
    RUN_FINISHED = "RunFinished"
    RUN_FAILED = "RunFailed"


def canonical_json(value: Any) -> str:
    """Stable JSON used for hashes and signatures (sorted keys, no whitespace)."""
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)


def sha256_text(text: str) -> str:
    return hashlib.sha256((text or "").encode("utf-8")).hexdigest()


def sha256_json(value: Any) -> str:
    return sha256_text(canonical_json(value))


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@dataclass(frozen=True)
class RunFingerprint:
    """Version fingerprint stored alongside journal events.

    Captures the exact model, inference parameters, system prompt, tool schema
    directory and policy revision so replay/fork can detect drift.
    """

    model: str = ""
    params: dict[str, Any] = field(default_factory=dict)
    system_prompt_hash: str = ""
    tool_schema_hash: str = ""
    policy_version: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "model": self.model,
            "params": dict(self.params),
            "system_prompt_hash": self.system_prompt_hash,
            "tool_schema_hash": self.tool_schema_hash,
            "policy_version": self.policy_version,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any] | None) -> "RunFingerprint":
        data = data or {}
        params = data.get("params")
        return cls(
            model=str(data.get("model") or ""),
            params=dict(params) if isinstance(params, Mapping) else {},
            system_prompt_hash=str(data.get("system_prompt_hash") or ""),
            tool_schema_hash=str(data.get("tool_schema_hash") or ""),
            policy_version=str(data.get("policy_version") or ""),
        )

    def equals(self, other: "RunFingerprint") -> bool:
        return self.to_dict() == other.to_dict()


def build_fingerprint(
    *,
    model: str = "",
    params: Mapping[str, Any] | None = None,
    system_prompt: str | None = None,
    tool_schemas: Any = None,
    policy_version: str = "",
) -> RunFingerprint:
    return RunFingerprint(
        model=model or "",
        params=dict(params or {}),
        system_prompt_hash=sha256_text(system_prompt) if system_prompt is not None else "",
        tool_schema_hash=sha256_json(tool_schemas) if tool_schemas is not None else "",
        policy_version=policy_version or "",
    )


@dataclass
class RunEvent:
    run_id: str
    step_id: int
    seq: int
    type: RunEventType
    payload: dict[str, Any] = field(default_factory=dict)
    fingerprint: dict[str, Any] = field(default_factory=dict)
    created_at: str = field(default_factory=utc_now_iso)

    def to_dict(self) -> dict[str, Any]:
        return {
            "run_id": self.run_id,
            "step_id": self.step_id,
            "seq": self.seq,
            "type": self.type.value,
            "payload": self.payload,
            "fingerprint": self.fingerprint,
            "created_at": self.created_at,
        }

    @classmethod
    def from_row(cls, row: Mapping[str, Any]) -> "RunEvent":
        raw_type = str(row.get("type") or "")
        try:
            event_type = RunEventType(raw_type)
        except ValueError:
            event_type = RunEventType.RUN_FAILED
        payload = row.get("payload")
        fingerprint = row.get("fingerprint")
        if isinstance(payload, str):
            try:
                payload = json.loads(payload)
            except json.JSONDecodeError:
                payload = {"raw": payload}
        if isinstance(fingerprint, str):
            try:
                fingerprint = json.loads(fingerprint)
            except json.JSONDecodeError:
                fingerprint = {}
        return cls(
            run_id=str(row.get("run_id") or ""),
            step_id=int(row.get("step_id") or 0),
            seq=int(row.get("seq") or 0),
            type=event_type,
            payload=dict(payload) if isinstance(payload, Mapping) else {},
            fingerprint=dict(fingerprint) if isinstance(fingerprint, Mapping) else {},
            created_at=str(row.get("created_at") or ""),
        )
