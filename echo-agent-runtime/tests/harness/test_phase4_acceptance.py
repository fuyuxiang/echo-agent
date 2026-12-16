"""Phase 4 acceptance: GenAI telemetry, raw trace exporter, offline benchmarks,
doctor diagnostics, and CLI entrypoints."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from echo_agent.config.schema import Config
from echo_agent.evaluation.benchmarks import (
    BENCHMARK_CATEGORIES,
    BenchmarkClock,
    ScriptedProvider,
    run_offline_benchmarks,
)
from echo_agent.models.provider import LLMResponse
from echo_agent.observability.genai_telemetry import (
    METRIC_A2A_TASKS,
    METRIC_BREAKER_STATE,
    METRIC_COMPACTION_SAVED,
    METRIC_CONTEXT_HIT_RATE,
    METRIC_LLM_CALLS,
    METRIC_LLM_COST,
    METRIC_LLM_DURATION,
    METRIC_LLM_TOKENS,
    METRIC_MEMORY_RECALLS,
    METRIC_SANDBOX_DURATION,
    METRIC_TOOL_CALLS,
    GenAITelemetry,
)
from echo_agent.observability.raw_trace_exporter import (
    RAW_TRACE_SCHEMA,
    RawTraceExporter,
    export_harness_run,
)


# ── GenAI telemetry ────────────────────────────────────────────────────────


def test_genai_telemetry_records_all_signal_types() -> None:
    clock = BenchmarkClock()
    telemetry = GenAITelemetry(clock=clock)

    telemetry.record_llm(
        model="m1", provider="p1",
        usage={"input_tokens": 100, "output_tokens": 20, "cache_read_input_tokens": 50},
        duration_ms=12.5, cost_usd=0.002,
    )
    telemetry.record_llm(model="m1", provider="p1", duration_ms=1.0, error="boom")
    telemetry.record_tool("read_file", success=True, duration_ms=3.0, capability="fs.read")
    telemetry.record_tool("exec", success=False, duration_ms=5.0, error="denied")
    telemetry.record_compaction(tokens_before=1000, tokens_after=200, preserved_count=3)
    telemetry.record_memory_recall(hits=2, query_chars=12, cache_hit=True, episodes=1)
    telemetry.record_context(hit_rate=0.75, used_tokens=400, total_tokens=1000)
    telemetry.record_breaker(component="provider", state="open", key="p1")
    telemetry.record_sandbox(tier="local_os", duration_ms=4.0, workspace="/workspace")
    telemetry.record_a2a(direction="outbound", state="completed", duration_ms=8.0)
    telemetry.record_run(run_id="r1", session_key="s", status="completed", duration_ms=20.0, tool_calls=2)

    snapshot = telemetry.snapshot()
    spans = snapshot["spans"]
    kinds = {span["kind"] for span in spans}
    assert {"llm", "tool", "compaction", "memory", "context", "breaker", "sandbox", "a2a", "run"} <= kinds
    assert any(span["kind"] == "llm" and span["status"] == "error" for span in spans)
    metrics = snapshot["metrics"]
    counters = metrics["counters"]
    assert counters[f"{METRIC_LLM_CALLS}|model=m1,provider=p1,status=ok"] == 1.0
    assert counters[f"{METRIC_LLM_CALLS}|model=m1,provider=p1,status=error"] == 1.0
    assert counters[f"{METRIC_LLM_COST}|model=m1,provider=p1"] == pytest.approx(0.002)
    assert counters[f"{METRIC_TOOL_CALLS}|capability=fs.read,success=true,tool=read_file"] == 1.0
    assert counters[f"{METRIC_MEMORY_RECALLS}|cache_hit=true"] == 2.0
    assert counters[f"{METRIC_A2A_TASKS}|direction=outbound,state=completed"] == 1.0
    assert metrics["histograms"][f"{METRIC_LLM_DURATION}|model=m1,provider=p1"]["count"] == 2
    assert metrics["histograms"][METRIC_COMPACTION_SAVED]["sum"] == 800.0
    assert metrics["histograms"][f"{METRIC_SANDBOX_DURATION}|tier=local_os"]["avg"] == 4.0
    assert METRIC_CONTEXT_HIT_RATE in " ".join(metrics["gauges"])
    assert metrics["gauges"][f"{METRIC_CONTEXT_HIT_RATE}"] == 0.75
    assert metrics["gauges"][f"{METRIC_BREAKER_STATE}|component=provider,key=p1"] == 2.0
    assert any(key.startswith(METRIC_LLM_TOKENS) and "type=input" in key for key in metrics["histograms"])
    # Snapshot must be JSON-serializable for raw trace export.
    json.dumps(snapshot)


def test_genai_telemetry_span_context_manager() -> None:
    telemetry = GenAITelemetry()
    with telemetry.span("tool", "custom", {"a": 1}) as handle:
        handle.set_attribute("b", 2)
    assert telemetry.spans()[-1]["attributes"]["a"] == 1
    assert telemetry.spans()[-1]["attributes"]["b"] == 2

    with pytest.raises(RuntimeError):
        with telemetry.span("llm", "bad") as handle:
            handle.set_attribute("x", 1)
            raise RuntimeError("boom")
    error_span = telemetry.spans()[-1]
    assert error_span["status"] == "error"
    assert "boom" in error_span["attributes"]["error.message"]


def test_genai_telemetry_reset_and_otel_instruments() -> None:
    meter = MagicMock()
    counter = MagicMock()
    histogram = MagicMock()
    meter.create_counter.return_value = counter
    meter.create_histogram.return_value = histogram
    tracer = MagicMock()
    span_mock = MagicMock()
    tracer.start_span.return_value = span_mock
    telemetry = GenAITelemetry(tracer=tracer, meter=meter)
    telemetry.record_llm(model="m", provider="p", usage={"input_tokens": 1}, duration_ms=1.0, cost_usd=0.1)
    telemetry.record_tool("t", success=True, duration_ms=1.0)
    assert counter.add.call_count >= 1
    assert histogram.record.called
    assert tracer.start_span.called
    assert span_mock.end.called
    telemetry.reset()
    assert telemetry.spans() == []


# ── Raw trace exporter ─────────────────────────────────────────────────────


def test_raw_trace_exporter_writes_redacted_jsonl(tmp_path: Path) -> None:
    exporter = RawTraceExporter(tmp_path / "raw")
    path = exporter.export_run(
        "run-1",
        events=[{"type": "run_started", "payload": {"note": "Bearer abcdefghijk", "token": "secret"}}],
        state={"status": "completed"},
        receipts=[{"tool": "read_file", "result": {"output": "sk-" + "a" * 24}}],
        approvals=[{"approver": "u", "params": {"password": "hunter2"}}],
        extra={"note": "email a@b.com"},
    )
    assert path.exists()
    lines = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
    assert lines[0]["type"] == "meta"
    assert lines[0]["schema_version"] == RAW_TRACE_SCHEMA
    assert lines[0]["run_id"] == "run-1"
    assert {line["type"] for line in lines[1:]} == {"run_event", "run_state", "tool_receipt", "approval", "extra"}
    raw = path.read_text(encoding="utf-8")
    assert "hunter2" not in raw
    assert "abcdefghijk" not in raw
    assert "a@b.com" not in raw
    assert "sk-" not in raw

    trace_path = exporter.export_trace("trace-1", [{"span_id": "s1", "name": "llm"}])
    trace_lines = [json.loads(line) for line in trace_path.read_text(encoding="utf-8").splitlines()]
    assert trace_lines[0]["trace_id"] == "trace-1"
    assert trace_lines[1]["type"] == "trace_span"

    telemetry = GenAITelemetry()
    telemetry.record_tool("read_file", success=True)
    tele_path = exporter.export_telemetry(telemetry.snapshot())
    tele_lines = [json.loads(line) for line in tele_path.read_text(encoding="utf-8").splitlines()]
    assert any(line["type"] == "genai_span" for line in tele_lines)
    assert any(line["type"] == "genai_metrics" for line in tele_lines)


@pytest.mark.asyncio
async def test_export_harness_run_from_runtime(tmp_path: Path) -> None:
    from echo_agent.harness import HarnessRuntime
    from echo_agent.storage.sqlite import SQLiteBackend

    storage = SQLiteBackend(tmp_path / "harness.db")
    await storage.initialize()
    try:
        runtime = HarnessRuntime(storage=storage)
        handle = await runtime.start_run(session_key="s", trace_id="t", model="m")
        await runtime.record_context(
            handle.run_id, model="m", system_prompt="sys", message_count=1, message_chars=3,
        )
        await runtime.finish_run(handle.run_id, response_text="ok", termination_reason="completed")
        path = await export_harness_run(runtime, handle.run_id, tmp_path / "out", extra={"tag": "test"})
    finally:
        await storage.close()
    assert path.exists()
    lines = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
    assert lines[0]["schema_version"] == RAW_TRACE_SCHEMA
    types = {line["type"] for line in lines[1:]}
    assert {"run_event", "run_state", "extra"} <= types


# ── Offline benchmarks ─────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_offline_benchmarks_categories_all_pass() -> None:
    report = await run_offline_benchmarks()
    assert report.total_cases > 0
    assert report.passed_cases == report.total_cases, report.to_table()
    categories = report.categories()
    for category in BENCHMARK_CATEGORIES:
        assert category in categories
        assert categories[category]["passed"] == categories[category]["total"]
    payload = report.to_dict()
    assert payload["summary"]["pass_rate"] == 1.0
    assert "CATEGORY" in report.to_table()
    json.loads(report.to_json())

    subset = await run_offline_benchmarks(["poisoning_redteam", "crash_injection"])
    assert {r.category for r in subset.results} == {"poisoning_redteam", "crash_injection"}
    assert subset.passed_cases == subset.total_cases


def test_scripted_provider_and_clock_are_deterministic() -> None:
    clock = BenchmarkClock()
    assert clock() == 1000.0
    clock.advance(5)
    assert clock() == 1005.0
    provider = ScriptedProvider([LLMResponse(content="scripted", finish_reason="stop")])
    response = asyncio.run(provider.chat([{"role": "user", "content": "hi"}]))
    assert response.content == "scripted"
    assert provider.calls == 1


# ── Doctor diagnostics + CLI entrypoints ──────────────────────────────────


def test_doctor_collects_harness_security_and_observability_checks(tmp_path: Path) -> None:
    from echo_agent.cli.doctor_cmd import collect_doctor_checks, run_doctor

    config = Config.model_validate({"workspace": str(tmp_path)})
    checks = collect_doctor_checks(config=config)
    names = {check["name"] for check in checks}
    assert {"config", "harness", "sqlite_migrations", "audit_chain", "sandbox_backend",
            "mcp_pins", "telemetry"} <= names
    assert all({"name", "status", "detail"} <= set(check) for check in checks)
    assert all(check["status"] in {"ok", "warn", "fail"} for check in checks)

    # Tampered audit chain is reported as fail.
    logs_dir = tmp_path / "data" / "logs"
    logs_dir.mkdir(parents=True)
    from echo_agent.harness.audit import TamperEvidentAuditLog

    log = TamperEvidentAuditLog(logs_dir / "audit_chain.jsonl")
    log.append("t", {"a": 1})
    data = json.loads(log.path.read_text(encoding="utf-8").splitlines()[0])
    data["payload"]["a"] = 2
    log.path.write_text(json.dumps(data) + "\n", encoding="utf-8")
    checks = collect_doctor_checks(config=config)
    audit = next(c for c in checks if c["name"] == "audit_chain")
    assert audit["status"] == "fail"

    assert run_doctor(config_path=None, workspace=str(tmp_path), as_json=True) in (0, 1)


def test_cli_parser_exposes_doctor_and_offline_eval() -> None:
    from echo_agent.__main__ import _build_parser

    parser = _build_parser()
    args = parser.parse_args(["doctor", "--json"])
    assert args.command == "doctor" and args.json is True
    args = parser.parse_args(["eval", "--offline", "--benchmark-category", "crash_injection"])
    assert args.command == "eval" and args.offline is True
    assert args.benchmark_category == "crash_injection"
