"""Meta-Harness raw trace exporter.

Exports a complete, redacted, JSONL trace bundle for offline analysis:
harness journal events, folded state, tool receipts, approvals, turn trace
spans, audit records and GenAI telemetry snapshots.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from echo_agent.harness.audit import redact_value

RAW_TRACE_SCHEMA = "meta-harness.raw-trace/v1"


class RawTraceExporter:
    def __init__(self, output_dir: str | Path) -> None:
        self.output_dir = Path(output_dir)

    def _write_jsonl(self, filename: str, header: dict[str, Any], records: list[dict[str, Any]]) -> Path:
        self.output_dir.mkdir(parents=True, exist_ok=True)
        path = self.output_dir / filename
        lines = [json.dumps(redact_value(header), ensure_ascii=False, sort_keys=True, default=str)]
        for record in records:
            lines.append(json.dumps(redact_value(record), ensure_ascii=False, sort_keys=True, default=str))
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return path

    def export_records(self, records: list[dict[str, Any]], *, filename: str = "raw_trace.jsonl") -> Path:
        return self._write_jsonl(
            filename,
            {
                "type": "meta",
                "schema_version": RAW_TRACE_SCHEMA,
                "exported_at": datetime.now(timezone.utc).isoformat(),
                "record_count": len(records),
            },
            records,
        )

    def export_run(
        self,
        run_id: str,
        *,
        events: list[dict[str, Any]],
        state: dict[str, Any] | None = None,
        receipts: list[dict[str, Any]] | None = None,
        approvals: list[dict[str, Any]] | None = None,
        extra: dict[str, Any] | None = None,
    ) -> Path:
        records: list[dict[str, Any]] = []
        for event in events:
            records.append({"type": "run_event", "run_id": run_id, "event": event})
        for receipt in receipts or []:
            records.append({"type": "tool_receipt", "run_id": run_id, "receipt": receipt})
        for approval in approvals or []:
            records.append({"type": "approval", "run_id": run_id, "approval": approval})
        if state is not None:
            records.append({"type": "run_state", "run_id": run_id, "state": state})
        if extra:
            records.append({"type": "extra", "run_id": run_id, "data": extra})
        return self._write_jsonl(
            f"run_{run_id}.jsonl",
            {
                "type": "meta",
                "schema_version": RAW_TRACE_SCHEMA,
                "run_id": run_id,
                "exported_at": datetime.now(timezone.utc).isoformat(),
                "record_count": len(records),
            },
            records,
        )

    def export_trace(self, trace_id: str, spans: list[dict[str, Any]], *, extra: dict[str, Any] | None = None) -> Path:
        records = [{"type": "trace_span", "trace_id": trace_id, "span": span} for span in spans]
        if extra:
            records.append({"type": "extra", "trace_id": trace_id, "data": extra})
        return self._write_jsonl(
            f"trace_{trace_id}.jsonl",
            {
                "type": "meta",
                "schema_version": RAW_TRACE_SCHEMA,
                "trace_id": trace_id,
                "exported_at": datetime.now(timezone.utc).isoformat(),
                "record_count": len(records),
            },
            records,
        )

    def export_telemetry(self, telemetry_snapshot: dict[str, Any], *, filename: str = "telemetry.jsonl") -> Path:
        records: list[dict[str, Any]] = []
        for span in telemetry_snapshot.get("spans", []):
            records.append({"type": "genai_span", "span": span})
        metrics = telemetry_snapshot.get("metrics", {})
        records.append({"type": "genai_metrics", "metrics": metrics})
        return self._write_jsonl(
            filename,
            {
                "type": "meta",
                "schema_version": RAW_TRACE_SCHEMA,
                "exported_at": datetime.now(timezone.utc).isoformat(),
                "record_count": len(records),
            },
            records,
        )


async def export_harness_run(
    runtime: Any,
    run_id: str,
    output_dir: str | Path,
    *,
    extra: dict[str, Any] | None = None,
) -> Path:
    """Convenience helper: gather journal/receipts/approvals and export one run."""
    events = await runtime.journal.events(run_id)
    state = await runtime.replay(run_id)
    receipts = await runtime.idempotency.list_for_run(run_id)
    approvals = await runtime.approvals.list_for_run(run_id)
    return RawTraceExporter(output_dir).export_run(
        run_id,
        events=[event.to_dict() if hasattr(event, "to_dict") else dict(event) for event in events],
        state=state.to_dict() if hasattr(state, "to_dict") else dict(state),
        receipts=[r.to_dict() if hasattr(r, "to_dict") else dict(r) for r in receipts],
        approvals=[a.to_dict() if hasattr(a, "to_dict") else dict(a) for a in approvals],
        extra=extra,
    )
