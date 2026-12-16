"""Append-only execution journal backed by SQLite (or an in-memory fallback).

Events are written before the runtime advances.  Each run has a globally unique
``run_id`` and monotonically increasing ``step_id`` and ``seq`` values.  The
journal supports pure state folding, replay, fork at an arbitrary step and
structured diff between two runs.
"""

from __future__ import annotations

import asyncio
import json
import time
import uuid
from collections import defaultdict
from collections.abc import AsyncIterator, Callable, Mapping
from contextlib import asynccontextmanager
from typing import Any

from loguru import logger

from echo_agent.harness.events import (
    RunEvent,
    RunEventType,
    canonical_json,
    utc_now_iso,
)
from echo_agent.harness.state import RunState, fold_events

_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS harness_run_events (
    run_id TEXT NOT NULL,
    step_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    fingerprint TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    PRIMARY KEY (run_id, step_id)
)
"""
_INDEX_SQL = """
CREATE INDEX IF NOT EXISTS idx_harness_run_events_run
    ON harness_run_events(run_id, seq)
"""


class RunJournal:
    """Append-only event store for durable agent runs."""

    _MEMORY_RUN_LIMIT = 2000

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
        self._memory_events: dict[str, list[RunEvent]] = defaultdict(list)
        self._memory_run_order: list[str] = []

    @property
    def persistent(self) -> bool:
        return self._storage is not None

    async def ensure_schema(self) -> None:
        if self._schema_ready:
            return
        async with self._lock:
            if self._schema_ready:
                return
            if self._storage is not None:
                await self._storage.execute_sql(_TABLE_SQL)
                try:
                    await self._storage.execute_sql(_INDEX_SQL)
                    await self._storage.execute_sql(
                        "CREATE INDEX IF NOT EXISTS idx_harness_plan_key ON harness_run_events "
                        "(run_id, json_extract(payload, '$.tool_name'), json_extract(payload, '$.idempotency_key')) "
                        "WHERE type='ToolPlanned'"
                    )
                except Exception as exc:  # index creation is best-effort
                    logger.debug("Harness journal index creation skipped: {}", exc)
            self._schema_ready = True

    def _now_iso(self) -> str:
        try:
            ts = float(self._clock())
        except Exception:
            return utc_now_iso()
        return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(ts)) + f".{int(ts * 1_000_000) % 1_000_000:06d}+00:00"

    @asynccontextmanager
    async def writer(self) -> AsyncIterator[Any]:
        """One writer owns both step allocation and any associated reservation."""
        await self.ensure_schema()
        async with self._lock:
            if self._storage is not None and hasattr(self._storage, "sql_transaction"):
                async with self._storage.sql_transaction() as txn:
                    yield txn
            else:
                yield self._storage

    async def planned_step(self, txn: Any, run_id: str, tool: str, key: str) -> int | None:
        if txn is not None:
            rows = await txn.fetch_sql(
                "SELECT step_id FROM harness_run_events WHERE run_id=? AND type='ToolPlanned' "
                "AND json_extract(payload, '$.tool_name')=? AND json_extract(payload, '$.idempotency_key')=? "
                "ORDER BY step_id LIMIT 1", (run_id, tool, key),
            )
            return int(rows[0]["step_id"]) if rows else None
        return next((e.step_id for e in self._memory_events.get(run_id, [])
                     if e.type == RunEventType.TOOL_PLANNED and e.payload.get("tool_name") == tool
                     and e.payload.get("idempotency_key") == key), None)

    async def _next_ids(self, run_id: str, txn: Any) -> tuple[int, int]:
        if txn is not None:
            rows = await txn.fetch_sql(
                "SELECT step_id, seq FROM harness_run_events WHERE run_id=? ORDER BY step_id DESC LIMIT 1",
                (run_id,),
            )
            if rows:
                return int(rows[0]["step_id"]) + 1, int(rows[0]["seq"]) + 1
        else:
            events = self._memory_events.get(run_id, [])
            if events:
                return events[-1].step_id + 1, events[-1].seq + 1
        return 1, 1

    async def append(
        self,
        run_id: str,
        event_type: RunEventType | str,
        payload: Mapping[str, Any] | None = None,
        *,
        fingerprint: Mapping[str, Any] | None = None,
        created_at: str | None = None,
    ) -> RunEvent:
        if not run_id:
            raise ValueError("run_id is required")
        etype = event_type if isinstance(event_type, RunEventType) else RunEventType(str(event_type))
        async with self.writer() as txn:
            return await self.append_locked(txn, run_id, etype, payload, fingerprint, created_at)

    async def append_locked(
        self, txn: Any, run_id: str, etype: RunEventType, payload: Mapping[str, Any] | None,
        fingerprint: Mapping[str, Any] | None = None, created_at: str | None = None,
    ) -> RunEvent:
        step_id, seq = await self._next_ids(run_id, txn)
        event = RunEvent(
            run_id=run_id,
            step_id=step_id,
            seq=seq,
            type=etype,
            payload=dict(payload or {}),
            fingerprint=dict(fingerprint or {}),
            created_at=created_at or self._now_iso(),
        )
        if txn is not None:
            await txn.execute_sql(
                "INSERT INTO harness_run_events "
                "(run_id, step_id, seq, type, payload, fingerprint, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    event.run_id,
                    event.step_id,
                    event.seq,
                    event.type.value,
                    canonical_json(event.payload),
                    canonical_json(event.fingerprint),
                    event.created_at,
                ),
            )
        else:
            if run_id not in self._memory_events and len(self._memory_run_order) >= self._MEMORY_RUN_LIMIT:
                oldest = self._memory_run_order.pop(0)
                self._memory_events.pop(oldest, None)
            if run_id not in self._memory_events:
                self._memory_run_order.append(run_id)
            self._memory_events[run_id].append(event)
        return event

    async def events(self, run_id: str, *, until_step: int | None = None) -> list[RunEvent]:
        await self.ensure_schema()
        if self._storage is not None:
            if until_step is None:
                rows = await self._storage.fetch_sql(
                    "SELECT * FROM harness_run_events WHERE run_id=? ORDER BY step_id ASC, seq ASC",
                    (run_id,),
                )
            else:
                rows = await self._storage.fetch_sql(
                    "SELECT * FROM harness_run_events WHERE run_id=? AND step_id<=? "
                    "ORDER BY step_id ASC, seq ASC",
                    (run_id, int(until_step)),
                )
            return [RunEvent.from_row(row) for row in rows]
        items = sorted(self._memory_events.get(run_id, []), key=lambda item: (item.step_id, item.seq))
        if until_step is not None:
            items = [event for event in items if event.step_id <= until_step]
        return list(items)

    async def list_runs(self, *, unfinished: bool = False, limit: int | None = None) -> list[str]:
        await self.ensure_schema()
        if self._storage is not None:
            query = "SELECT run_id FROM harness_run_events e WHERE step_id=1"
            if unfinished:
                query += (
                    " AND NOT EXISTS (SELECT 1 FROM harness_run_events t WHERE t.run_id=e.run_id"
                    " AND t.type IN ('RunFinished','RunFailed'))"
                )
            query += " ORDER BY created_at DESC, rowid DESC"
            if limit is not None:
                query += " LIMIT ?"
            rows = await self._storage.fetch_sql(query, (limit,) if limit is not None else ())
            return [str(row["run_id"]) for row in rows]
        order = reversed(self._memory_run_order)
        return [rid for rid in order if not unfinished or not any(
            e.type in {RunEventType.RUN_FINISHED, RunEventType.RUN_FAILED} for e in self._memory_events[rid]
        )][:limit]

    async def latest_event(
        self, run_id: str, event_types: set[RunEventType] | None = None,
    ) -> RunEvent | None:
        events = await self.events(run_id)
        if event_types:
            events = [event for event in events if event.type in event_types]
        return events[-1] if events else None

    async def find_events(
        self,
        run_id: str,
        event_type: RunEventType,
        *,
        match: Callable[[RunEvent], bool] | None = None,
    ) -> list[RunEvent]:
        events = await self.events(run_id)
        result = [event for event in events if event.type == event_type]
        if match is not None:
            result = [event for event in result if match(event)]
        return result

    async def fold(self, run_id: str, *, until_step: int | None = None) -> RunState:
        events = await self.events(run_id, until_step=until_step)
        return fold_events(events, run_id=run_id)

    async def fork(
        self,
        run_id: str,
        at_step: int,
        *,
        new_run_id: str | None = None,
    ) -> str:
        """Create a new run containing events up to and including *at_step*."""
        if at_step < 1:
            raise ValueError("at_step must be >= 1")
        source = await self.events(run_id, until_step=at_step)
        if not source:
            raise ValueError(f"run {run_id!r} has no events at or before step {at_step}")
        target_run_id = new_run_id or uuid.uuid4().hex
        for event in source:
            await self.append(
                target_run_id,
                event.type,
                event.payload,
                fingerprint=event.fingerprint,
                created_at=event.created_at,
            )
        return target_run_id

    async def diff(self, run_a: str, run_b: str) -> dict[str, Any]:
        events_a = await self.events(run_a)
        events_b = await self.events(run_b)
        state_a = fold_events(events_a, run_id=run_a)
        state_b = fold_events(events_b, run_id=run_b)
        state_dict_a = state_a.to_dict()
        state_dict_b = state_b.to_dict()
        changed: dict[str, dict[str, Any]] = {}
        for key in sorted(set(state_dict_a) | set(state_dict_b)):
            if key == "run_id":
                continue
            va = state_dict_a.get(key)
            vb = state_dict_b.get(key)
            if va != vb:
                changed[key] = {"a": va, "b": vb}
        diverged_at = 0
        common = min(len(events_a), len(events_b))
        for index in range(common):
            ea, eb = events_a[index], events_b[index]
            if (ea.type, canonical_json(ea.payload)) != (eb.type, canonical_json(eb.payload)):
                diverged_at = ea.step_id
                break
        if not diverged_at and len(events_a) != len(events_b):
            diverged_at = events_a[common].step_id if len(events_a) > common else events_b[common].step_id
        return {
            "equal": not changed and len(events_a) == len(events_b) and diverged_at == 0,
            "same_state": not changed,
            "diverged_at_step": diverged_at,
            "events_a": len(events_a),
            "events_b": len(events_b),
            "state_diff": changed,
        }

    async def replay_payloads(self, run_id: str) -> list[dict[str, Any]]:
        return [json.loads(canonical_json(event.to_dict())) for event in await self.events(run_id)]
