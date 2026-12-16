"""Persistent idempotency boundary for tool execution.

Every tool declares an ``effect``:

* ``read`` — no durable receipt is needed; re-execution has no side effect.
* ``write`` — external state mutation.  A receipt is reserved *before* the tool
  runs.  On crash recovery a completed receipt is replayed, while an in-flight
  receipt becomes ``needs_reconciliation`` and is never blindly re-executed.
* ``idempotent`` — the tool itself guarantees idempotency by business key; the
  same receipt lifecycle is applied for auditability.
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

from echo_agent.harness.events import canonical_json, utc_now_iso
from echo_agent.tools import ToolResult

Effect = Literal["read", "write", "idempotent"]
ReceiptState = Literal["retry", "inflight", "succeeded", "failed", "needs_reconciliation"]

_VALID_EFFECTS = frozenset({"read", "write", "idempotent"})

_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS harness_tool_receipts (
    receipt_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    step_id INTEGER NOT NULL,
    tool_name TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    effect TEXT NOT NULL,
    state TEXT NOT NULL,
    result_json TEXT NOT NULL DEFAULT '',
    artifact_hash TEXT NOT NULL DEFAULT '',
    resolved_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (run_id, step_id, idempotency_key)
)
"""
_INDEX_SQL = (
    "CREATE INDEX IF NOT EXISTS idx_harness_receipts_run ON harness_tool_receipts(run_id, step_id)",
    "CREATE INDEX IF NOT EXISTS idx_harness_receipts_state ON harness_tool_receipts(state)",
    "CREATE INDEX IF NOT EXISTS idx_harness_receipts_call "
    "ON harness_tool_receipts(run_id, tool_name, idempotency_key)",
)


def classify_effect(tool: Any, params: Mapping[str, Any] | None = None) -> Effect:
    """Resolve a tool's effect declaration with a conservative default."""
    declared = getattr(tool, "effect", "")
    if isinstance(declared, str) and declared in _VALID_EFFECTS:
        return declared  # type: ignore[return-value]
    mode = ""
    try:
        raw_mode = tool.execution_mode(dict(params or {})) if tool is not None else "side_effect"
        if isinstance(raw_mode, str):
            mode = raw_mode
    except Exception:
        mode = "side_effect"
    if mode == "read_only":
        return "read"
    if getattr(tool, "replay_safe", False) is True:
        return "idempotent"
    return "write"


def serialize_tool_result(result: ToolResult) -> str:
    return canonical_json({
        "success": bool(result.success),
        "output": result.output,
        "error": result.error,
        "metadata": result.metadata,
        "error_kind": result.error_kind,
    })


def deserialize_tool_result(payload: str) -> ToolResult | None:
    if not payload:
        return None
    try:
        data = json.loads(payload)
    except (TypeError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    metadata = data.get("metadata")
    return ToolResult(
        success=bool(data.get("success", False)),
        output=str(data.get("output") or ""),
        error=str(data.get("error") or ""),
        metadata=dict(metadata) if isinstance(metadata, dict) else {},
        error_kind=str(data.get("error_kind") or ""),
    )


@dataclass
class ToolReceipt:
    receipt_id: str
    run_id: str
    step_id: int
    tool_name: str
    idempotency_key: str
    effect: str
    state: str
    result_json: str = ""
    artifact_hash: str = ""
    resolved_by: str = ""
    created_at: str = ""
    updated_at: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "receipt_id": self.receipt_id,
            "run_id": self.run_id,
            "step_id": self.step_id,
            "tool_name": self.tool_name,
            "idempotency_key": self.idempotency_key,
            "effect": self.effect,
            "state": self.state,
            "result_json": self.result_json,
            "artifact_hash": self.artifact_hash,
            "resolved_by": self.resolved_by,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }

    @classmethod
    def from_row(cls, row: Mapping[str, Any]) -> "ToolReceipt":
        return cls(
            receipt_id=str(row.get("receipt_id") or ""),
            run_id=str(row.get("run_id") or ""),
            step_id=int(row.get("step_id") or 0),
            tool_name=str(row.get("tool_name") or ""),
            idempotency_key=str(row.get("idempotency_key") or ""),
            effect=str(row.get("effect") or "write"),
            state=str(row.get("state") or "inflight"),
            result_json=str(row.get("result_json") or ""),
            artifact_hash=str(row.get("artifact_hash") or ""),
            resolved_by=str(row.get("resolved_by") or ""),
            created_at=str(row.get("created_at") or ""),
            updated_at=str(row.get("updated_at") or ""),
        )


@dataclass
class ReceiptDecision:
    action: Literal["execute", "replay", "needs_reconciliation", "blocked"]
    receipt: ToolReceipt | None = None
    result: ToolResult | None = None
    reason: str = ""


class IdempotencyGuard:
    """Durable receipt table keyed by ``(run_id, step_id, idempotency_key)``."""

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
        self._memory: dict[str, ToolReceipt] = {}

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
                        logger.debug("Harness receipt index skipped: {}", exc)
            self._schema_ready = True

    def _now_iso(self) -> str:
        try:
            ts = float(self._clock())
        except Exception:
            return utc_now_iso()
        return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(ts)) + f".{int(ts * 1_000_000) % 1_000_000:06d}+00:00"

    async def _get_receipt(self, receipt_id: str) -> ToolReceipt | None:
        if self._storage is not None:
            rows = await self._storage.fetch_sql(
                "SELECT * FROM harness_tool_receipts WHERE receipt_id=?", (receipt_id,),
            )
            return ToolReceipt.from_row(rows[0]) if rows else None
        return self._memory.get(receipt_id)

    async def unresolved_run_ids(self) -> list[str]:
        """Writes can still require confirmation after the turn has ended."""
        await self.ensure_schema()
        if self._storage is not None:
            rows = await self._storage.fetch_sql(
                "SELECT DISTINCT run_id FROM harness_tool_receipts "
                "WHERE state IN ('inflight', 'needs_reconciliation') ORDER BY run_id", (),
            )
            return [str(row["run_id"]) for row in rows]
        return sorted({r.run_id for r in self._memory.values()
                       if r.state in {"inflight", "needs_reconciliation"}})

    async def receipt_step(self, txn: Any, run_id: str, tool_name: str, key: str) -> int | None:
        """Recover the original step when its journal was in memory only."""
        rows = await txn.fetch_sql(
            "SELECT step_id FROM harness_tool_receipts WHERE run_id=? AND tool_name=? "
            "AND idempotency_key=? ORDER BY step_id LIMIT 1", (run_id, tool_name, key),
        )
        return int(rows[0]["step_id"]) if rows else None

    async def _find_by_key(self, db: Any, run_id: str, step_id: int, idempotency_key: str) -> ToolReceipt | None:
        if db is not None:
            rows = await db.fetch_sql(
                "SELECT * FROM harness_tool_receipts "
                "WHERE run_id=? AND step_id=? AND idempotency_key=?",
                (run_id, step_id, idempotency_key),
            )
            return ToolReceipt.from_row(rows[0]) if rows else None
        for receipt in self._memory.values():
            if (receipt.run_id == run_id and receipt.step_id == step_id
                    and receipt.idempotency_key == idempotency_key):
                return receipt
        return None

    async def _update_row(self, receipt_id: str, *, state: str, result_json: str | None = None,
                          resolved_by: str | None = None) -> None:
        now = self._now_iso()
        if self._storage is not None:
            if result_json is not None and resolved_by is not None:
                await self._storage.execute_sql(
                    "UPDATE harness_tool_receipts SET state=?, result_json=?, resolved_by=?, updated_at=? "
                    "WHERE receipt_id=?",
                    (state, result_json, resolved_by, now, receipt_id),
                )
            elif result_json is not None:
                await self._storage.execute_sql(
                    "UPDATE harness_tool_receipts SET state=?, result_json=?, updated_at=? WHERE receipt_id=?",
                    (state, result_json, now, receipt_id),
                )
            elif resolved_by is not None:
                await self._storage.execute_sql(
                    "UPDATE harness_tool_receipts SET state=?, resolved_by=?, updated_at=? WHERE receipt_id=?",
                    (state, resolved_by, now, receipt_id),
                )
            else:
                await self._storage.execute_sql(
                    "UPDATE harness_tool_receipts SET state=?, updated_at=? WHERE receipt_id=?",
                    (state, now, receipt_id),
                )
            return
        receipt = self._memory.get(receipt_id)
        if receipt is not None:
            receipt.state = state
            if result_json is not None:
                receipt.result_json = result_json
            if resolved_by is not None:
                receipt.resolved_by = resolved_by
            receipt.updated_at = now

    async def reserve(
        self,
        run_id: str,
        step_id: int,
        tool_name: str,
        idempotency_key: str,
        effect: str,
        *,
        artifact_hash: str = "",
    ) -> ReceiptDecision:
        """Reserve a receipt before the tool executes, or return a replay decision."""
        normalized_effect = effect if effect in _VALID_EFFECTS else "write"
        if normalized_effect == "read":
            return ReceiptDecision(action="execute")
        await self.ensure_schema()
        if not idempotency_key:
            idempotency_key = f"{tool_name}:{step_id}"
        async with self._lock:
            if self._storage is not None and hasattr(self._storage, "sql_transaction"):
                async with self._storage.sql_transaction() as txn:
                    return await self.reserve_locked(txn, run_id, step_id, tool_name, idempotency_key,
                                                     normalized_effect, artifact_hash)
            return await self.reserve_locked(self._storage, run_id, step_id, tool_name, idempotency_key,
                                             normalized_effect, artifact_hash)

    async def reserve_locked(
        self, db: Any, run_id: str, step_id: int, tool_name: str, idempotency_key: str,
        normalized_effect: str, artifact_hash: str,
    ) -> ReceiptDecision:
        """SQLite callers hold an IMMEDIATE transaction through commit."""
        if normalized_effect == "read":
            return ReceiptDecision(action="execute")
        existing = await self._find_by_key(db, run_id, step_id, idempotency_key)
        if existing is not None:
            if existing.artifact_hash and existing.artifact_hash != artifact_hash:
                return ReceiptDecision(action="blocked", receipt=existing, reason="arguments changed for same key")
            if existing.state == "retry":
                existing.state = "inflight"
                existing.result_json = ""
                existing.updated_at = self._now_iso()
                if db is not None:
                    await db.execute_sql(
                        "UPDATE harness_tool_receipts SET state='inflight', result_json='', updated_at=? "
                        "WHERE receipt_id=? AND state='retry'", (existing.updated_at, existing.receipt_id),
                    )
                return ReceiptDecision(action="execute", receipt=existing)
            if existing.state == "succeeded":
                result = deserialize_tool_result(existing.result_json)
                return ReceiptDecision(
                    action="replay",
                    receipt=existing,
                    result=result,
                    reason="receipt already succeeded",
                )
            if existing.state == "failed":
                return ReceiptDecision(
                    action="blocked",
                    receipt=existing,
                    reason="previous attempt failed; explicit retry required",
                )
            if existing.state == "inflight":
                # An overlapping call must not change ownership of a live write.
                # Return its uncertain outcome without rewriting the original row.
                from dataclasses import replace
                existing = replace(existing, state="needs_reconciliation")
            return ReceiptDecision(
                action="needs_reconciliation",
                receipt=existing,
                reason="in-flight write requires reconciliation before retry",
            )

        now = self._now_iso()
        receipt = ToolReceipt(
            receipt_id=uuid.uuid4().hex,
            run_id=run_id,
            step_id=step_id,
            tool_name=tool_name,
            idempotency_key=idempotency_key,
            effect=normalized_effect,
            state="inflight",
            artifact_hash=artifact_hash,
            created_at=now,
            updated_at=now,
        )
        if db is not None:
            await db.execute_sql(
                "INSERT INTO harness_tool_receipts "
                "(receipt_id, run_id, step_id, tool_name, idempotency_key, effect, state, "
                "result_json, artifact_hash, resolved_by, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    receipt.receipt_id, receipt.run_id, receipt.step_id, receipt.tool_name,
                    receipt.idempotency_key, receipt.effect, receipt.state, receipt.result_json,
                    receipt.artifact_hash, receipt.resolved_by, receipt.created_at, receipt.updated_at,
                ),
            )
        else:
            self._memory[receipt.receipt_id] = receipt
        return ReceiptDecision(action="execute", receipt=receipt)

    async def complete(self, receipt_id: str, result: ToolResult) -> ToolReceipt | None:
        if not receipt_id:
            return None
        await self.ensure_schema()
        async with self._lock:
            state = "succeeded" if result.success else "failed"
            payload = serialize_tool_result(result)
            await self._update_row(receipt_id, state=state, result_json=payload)
            return await self._get_receipt(receipt_id)

    async def mark_uncertain(self, receipt_id: str) -> None:
        """Cancellation and timeouts do not prove that the write failed."""
        await self.ensure_schema()
        async with self._lock:
            if self._storage is not None:
                await self._storage.execute_sql(
                    "UPDATE harness_tool_receipts SET state='needs_reconciliation', updated_at=? "
                    "WHERE receipt_id=? AND state='inflight'", (self._now_iso(), receipt_id),
                )
            elif receipt_id in self._memory and self._memory[receipt_id].state == "inflight":
                await self._update_row(receipt_id, state="needs_reconciliation")

    async def mark_failed(self, receipt_id: str, error: str = "") -> None:
        if not receipt_id:
            return
        await self.ensure_schema()
        async with self._lock:
            await self._update_row(
                receipt_id, state="failed",
                result_json=serialize_tool_result(ToolResult(success=False, error=error)),
            )

    async def reconcile(self, run_id: str | None = None) -> list[ToolReceipt]:
        """Mark every still-in-flight receipt as ``needs_reconciliation``."""
        await self.ensure_schema()
        async with self._lock:
            if self._storage is not None:
                clause = " AND run_id=?" if run_id else ""
                rows = await self._storage.fetch_sql(
                    "SELECT * FROM harness_tool_receipts WHERE state='inflight'" + clause,
                    (run_id,) if run_id else (),
                )
                receipts = []
                for row in rows:
                    receipt = ToolReceipt.from_row(row)
                    changed = await self._storage.execute_sql(
                        "UPDATE harness_tool_receipts SET state='needs_reconciliation', updated_at=? "
                        "WHERE state='inflight' AND receipt_id=?", (self._now_iso(), receipt.receipt_id),
                    )
                    if changed:
                        receipt.state = "needs_reconciliation"
                        receipts.append(receipt)
                return receipts
            pending = [
                r for r in self._memory.values() if r.state == "inflight" and (not run_id or r.run_id == run_id)
            ]
            for receipt in pending:
                receipt.state = "needs_reconciliation"
            return pending

    async def resolve(
        self,
        receipt_id: str,
        *,
        resolution: Literal["succeeded", "failed", "retry"] = "succeeded",
        result: ToolResult | None = None,
        actor: str = "operator",
    ) -> ToolReceipt | None:
        """Resolve a ``needs_reconciliation`` receipt after human confirmation."""
        await self.ensure_schema()
        async with self._lock:
            existing = await self._get_receipt(receipt_id)
            if existing is None:
                return None
            if existing.state not in {"needs_reconciliation", "failed"}:
                return existing
            if resolution not in {"succeeded", "failed", "retry"}:
                raise ValueError("Invalid receipt resolution")
            state = resolution
            if state == "retry":
                payload = ""
            elif result is not None:
                if result.success != (state == "succeeded"):
                    raise ValueError("Receipt decision and result disagree")
                payload = serialize_tool_result(result)
            elif state == "failed" and existing.result_json:
                payload = existing.result_json
            else:
                payload = serialize_tool_result(ToolResult(success=(state == "succeeded")))
            if self._storage is not None:
                await self._storage.execute_sql(
                    "UPDATE harness_tool_receipts SET state=?, result_json=?, resolved_by=?, updated_at=? "
                    "WHERE receipt_id=? AND state IN ('needs_reconciliation','failed')",
                    (state, payload, actor, self._now_iso(), receipt_id),
                )
            else:
                await self._update_row(receipt_id, state=state, result_json=payload, resolved_by=actor)
            return await self._get_receipt(receipt_id)

    async def get(self, receipt_id: str) -> ToolReceipt | None:
        await self.ensure_schema()
        return await self._get_receipt(receipt_id)

    async def list_for_run(self, run_id: str) -> list[ToolReceipt]:
        await self.ensure_schema()
        if self._storage is not None:
            rows = await self._storage.fetch_sql(
                "SELECT * FROM harness_tool_receipts WHERE run_id=? ORDER BY step_id ASC",
                (run_id,),
            )
            return [ToolReceipt.from_row(row) for row in rows]
        return sorted(
            [receipt for receipt in self._memory.values() if receipt.run_id == run_id],
            key=lambda receipt: receipt.step_id,
        )
