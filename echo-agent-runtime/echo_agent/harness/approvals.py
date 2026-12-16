"""Durable human approval store with artifact-hash binding and expiry.

An approval is bound to the exact artifact the human reviewed: the canonical
hash of the tool name and its arguments (command, patch, message body, ...).
After a process restart the decision survives, but a changed artifact hash or an
expired approval is rejected instead of being reused.
"""

from __future__ import annotations

import asyncio
import json
import time
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any, Literal

from loguru import logger

from echo_agent.harness.events import canonical_json, sha256_text, utc_now_iso

Decision = Literal["pending", "approved", "denied", "expired"]

_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS harness_approvals (
    approval_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL DEFAULT '',
    step_id INTEGER NOT NULL DEFAULT 0,
    session_key TEXT NOT NULL DEFAULT '',
    tool_name TEXT NOT NULL,
    action TEXT NOT NULL DEFAULT '',
    artifact_hash TEXT NOT NULL,
    params_json TEXT NOT NULL DEFAULT '{}',
    approver TEXT NOT NULL DEFAULT '',
    decision TEXT NOT NULL DEFAULT 'pending',
    policy_version TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    decided_at TEXT NOT NULL DEFAULT '',
    expires_at REAL NOT NULL DEFAULT 0
)
"""
_INDEX_SQL = (
    "CREATE INDEX IF NOT EXISTS idx_harness_approvals_run ON harness_approvals(run_id, step_id)",
    "CREATE INDEX IF NOT EXISTS idx_harness_approvals_decision ON harness_approvals(decision)",
)


class ApprovalArtifactMismatch(ValueError):
    """The approval was issued for a different artifact hash."""


class ApprovalNotFound(KeyError):
    """No approval record exists for the requested id."""


def compute_artifact_hash(
    tool_name: str,
    arguments: Mapping[str, Any] | None,
    *,
    action: str = "",
    extra: str = "",
) -> str:
    """SHA-256 over the exact action, tool name and canonical arguments."""
    payload = canonical_json({
        "action": action or tool_name,
        "tool_name": tool_name,
        "arguments": dict(arguments or {}),
        "extra": extra or "",
    })
    return sha256_text(payload)


@dataclass
class ApprovalRecord:
    approval_id: str
    run_id: str
    step_id: int
    session_key: str
    tool_name: str
    action: str
    artifact_hash: str
    params: dict[str, Any]
    approver: str = ""
    decision: str = "pending"
    policy_version: str = ""
    created_at: str = ""
    decided_at: str = ""
    expires_at: float = 0.0

    @property
    def expired(self) -> bool:
        return bool(self.decision == "expired")

    def to_dict(self) -> dict[str, Any]:
        return {
            "approval_id": self.approval_id,
            "run_id": self.run_id,
            "step_id": self.step_id,
            "session_key": self.session_key,
            "tool_name": self.tool_name,
            "action": self.action,
            "artifact_hash": self.artifact_hash,
            "params": self.params,
            "approver": self.approver,
            "decision": self.decision,
            "policy_version": self.policy_version,
            "created_at": self.created_at,
            "decided_at": self.decided_at,
            "expires_at": self.expires_at,
        }

    @classmethod
    def from_row(cls, row: Mapping[str, Any]) -> "ApprovalRecord":
        raw_params = row.get("params_json") or row.get("params") or "{}"
        if isinstance(raw_params, str):
            try:
                params = json.loads(raw_params)
            except json.JSONDecodeError:
                params = {}
        else:
            params = raw_params if isinstance(raw_params, Mapping) else {}
        return cls(
            approval_id=str(row.get("approval_id") or ""),
            run_id=str(row.get("run_id") or ""),
            step_id=int(row.get("step_id") or 0),
            session_key=str(row.get("session_key") or ""),
            tool_name=str(row.get("tool_name") or ""),
            action=str(row.get("action") or ""),
            artifact_hash=str(row.get("artifact_hash") or ""),
            params=dict(params),
            approver=str(row.get("approver") or ""),
            decision=str(row.get("decision") or "pending"),
            policy_version=str(row.get("policy_version") or ""),
            created_at=str(row.get("created_at") or ""),
            decided_at=str(row.get("decided_at") or ""),
            expires_at=float(row.get("expires_at") or 0.0),
        )


class ApprovalStore:
    """SQLite-backed (or in-memory) durable approval ledger."""

    _MEMORY_LIMIT = 5000

    def __init__(
        self,
        *,
        storage: Any = None,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self._storage = storage
        self._clock = clock or time.time
        self._lock = asyncio.Lock()
        self._schema_ready = False
        self._memory: dict[str, ApprovalRecord] = {}

    async def ensure_schema(self) -> None:
        if self._schema_ready:
            return
        async with self._lock:
            if self._schema_ready:
                return
            if self._storage is not None:
                await self._storage.execute_sql(_TABLE_SQL)
                for sql in _INDEX_SQL:
                    try:
                        await self._storage.execute_sql(sql)
                    except Exception as exc:
                        logger.debug("Harness approval index skipped: {}", exc)
            self._schema_ready = True

    def _now_iso(self) -> str:
        try:
            ts = float(self._clock())
        except Exception:
            return utc_now_iso()
        return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(ts)) + f".{int(ts * 1_000_000) % 1_000_000:06d}+00:00"

    async def _get(self, approval_id: str) -> ApprovalRecord | None:
        if self._storage is not None:
            rows = await self._storage.fetch_sql(
                "SELECT * FROM harness_approvals WHERE approval_id=?", (approval_id,),
            )
            return ApprovalRecord.from_row(rows[0]) if rows else None
        return self._memory.get(approval_id)

    async def create_request(
        self,
        *,
        tool_name: str,
        arguments: Mapping[str, Any] | None = None,
        run_id: str = "",
        step_id: int = 0,
        session_key: str = "",
        action: str = "",
        policy_version: str = "",
        ttl_seconds: float = 0.0,
        approval_id: str | None = None,
        artifact_hash: str | None = None,
    ) -> ApprovalRecord:
        await self.ensure_schema()
        resolved_action = action or tool_name
        digest = artifact_hash or compute_artifact_hash(tool_name, arguments, action=resolved_action)
        now_epoch = float(self._clock())
        expires_at = (now_epoch + max(0.0, float(ttl_seconds))) if ttl_seconds and ttl_seconds > 0 else 0.0
        record = ApprovalRecord(
            approval_id=approval_id or uuid.uuid4().hex[:12],
            run_id=run_id,
            step_id=step_id,
            session_key=session_key,
            tool_name=tool_name,
            action=resolved_action,
            artifact_hash=digest,
            params=dict(arguments or {}),
            decision="pending",
            policy_version=policy_version,
            created_at=self._now_iso(),
            expires_at=expires_at,
        )
        async with self._lock:
            existing = await self._get(record.approval_id)
            if existing is not None:
                return existing
            if self._storage is not None:
                await self._storage.execute_sql(
                    "INSERT INTO harness_approvals "
                    "(approval_id, run_id, step_id, session_key, tool_name, action, "
                    "artifact_hash, params_json, approver, decision, policy_version, "
                    "created_at, decided_at, expires_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        record.approval_id, record.run_id, record.step_id, record.session_key,
                        record.tool_name, record.action, record.artifact_hash,
                        canonical_json(record.params), record.approver, record.decision,
                        record.policy_version, record.created_at, record.decided_at,
                        record.expires_at,
                    ),
                )
            else:
                if len(self._memory) >= self._MEMORY_LIMIT:
                    oldest = next(iter(self._memory))
                    self._memory.pop(oldest, None)
                self._memory[record.approval_id] = record
        return record

    async def resolve(
        self,
        approval_id: str,
        decision: Decision,
        approver: str = "",
        *,
        expected_artifact_hash: str = "",
        now: float | None = None,
    ) -> ApprovalRecord:
        """Record a human decision, verifying the artifact hash and expiry."""
        await self.ensure_schema()
        current_epoch = float(now if now is not None else self._clock())
        async with self._lock:
            record = await self._get(approval_id)
            if record is None:
                raise ApprovalNotFound(approval_id)
            if expected_artifact_hash and expected_artifact_hash != record.artifact_hash:
                raise ApprovalArtifactMismatch(
                    f"approval {approval_id} is bound to artifact {record.artifact_hash[:12]}, "
                    f"not {expected_artifact_hash[:12]}"
                )
            if decision not in {"approved", "denied", "expired"}:
                raise ValueError(f"invalid approval decision: {decision}")
            if record.expires_at > 0 and current_epoch > record.expires_at:
                decision = "expired"
                approver = approver or "system"
            decided_at = self._now_iso()
            if self._storage is not None:
                changed = await self._storage.execute_sql(
                    "UPDATE harness_approvals SET decision=?, approver=?, decided_at=? "
                    "WHERE approval_id=?",
                    (decision, approver, decided_at, approval_id),
                )
                if changed is None:
                    raise RuntimeError("approval storage cannot record decision")
            else:
                record.decision = decision
                record.approver = approver
                record.decided_at = decided_at
            updated = await self._get(approval_id)
            assert updated is not None
            return updated

    async def expire_due(self, now: float | None = None) -> int:
        await self.ensure_schema()
        current_epoch = float(now if now is not None else self._clock())
        async with self._lock:
            expired: list[ApprovalRecord] = []
            if self._storage is not None:
                rows = await self._storage.fetch_sql(
                    "SELECT * FROM harness_approvals "
                    "WHERE decision='pending' AND expires_at>0 AND expires_at<?",
                    (current_epoch,),
                )
                expired = [ApprovalRecord.from_row(row) for row in rows]
            else:
                expired = [
                    record for record in self._memory.values()
                    if record.decision == "pending" and record.expires_at > 0
                    and record.expires_at < current_epoch
                ]
            decided_at = self._now_iso()
            for record in expired:
                if self._storage is not None:
                    await self._storage.execute_sql(
                        "UPDATE harness_approvals SET decision='expired', approver='system', decided_at=? "
                        "WHERE approval_id=? AND decision='pending'",
                        (decided_at, record.approval_id),
                    )
                else:
                    record.decision = "expired"
                    record.approver = "system"
                    record.decided_at = decided_at
            return len(expired)

    async def check_approval(
        self,
        approval_id: str,
        *,
        expected_artifact_hash: str = "",
        now: float | None = None,
    ) -> tuple[bool, str, ApprovalRecord | None]:
        """Return whether an approval may be reused right now."""
        await self.ensure_schema()
        current_epoch = float(now if now is not None else self._clock())
        async with self._lock:
            record = await self._get(approval_id)
            if record is None:
                return False, "not_found", None
            if record.expires_at > 0 and current_epoch > record.expires_at and record.decision in {"pending", "approved"}:
                if self._storage is not None:
                    await self._storage.execute_sql(
                        "UPDATE harness_approvals SET decision='expired', approver='system', decided_at=? "
                        "WHERE approval_id=?",
                        (self._now_iso(), approval_id),
                    )
                    record = await self._get(approval_id)
                else:
                    record.decision = "expired"
                    record.approver = "system"
                    record.decided_at = self._now_iso()
                return False, "expired", record
            if record.decision != "approved":
                return False, record.decision or "not_approved", record
            if expected_artifact_hash and expected_artifact_hash != record.artifact_hash:
                return False, "artifact_hash_mismatch", record
            return True, "approved", record

    async def get(self, approval_id: str) -> ApprovalRecord | None:
        await self.ensure_schema()
        return await self._get(approval_id)

    async def list_pending(self, run_id: str | None = None) -> list[ApprovalRecord]:
        await self.ensure_schema()
        await self.expire_due()
        if self._storage is not None:
            if run_id:
                rows = await self._storage.fetch_sql(
                    "SELECT * FROM harness_approvals WHERE decision='pending' AND run_id=? "
                    "ORDER BY created_at ASC",
                    (run_id,),
                )
            else:
                rows = await self._storage.fetch_sql(
                    "SELECT * FROM harness_approvals WHERE decision='pending' ORDER BY created_at ASC",
                )
            return [ApprovalRecord.from_row(row) for row in rows]
        return [
            record for record in self._memory.values()
            if record.decision == "pending" and (not run_id or record.run_id == run_id)
        ]

    async def list_for_run(self, run_id: str) -> list[ApprovalRecord]:
        await self.ensure_schema()
        if self._storage is not None:
            rows = await self._storage.fetch_sql(
                "SELECT * FROM harness_approvals WHERE run_id=? ORDER BY step_id ASC, created_at ASC",
                (run_id,),
            )
            return [ApprovalRecord.from_row(row) for row in rows]
        return sorted(
            [record for record in self._memory.values() if record.run_id == run_id],
            key=lambda record: (record.step_id, record.created_at),
        )
