"""GenAI OpenTelemetry spans + metrics with an in-memory fallback.

Covers Run/LLM/Tool/Compaction/Memory/Sandbox/A2A spans and metrics: latency,
token usage, cost, context hit rate, breaker state. When OpenTelemetry is not
installed (or no tracer/meter is supplied), spans/metrics are recorded in
memory so tests and the raw trace exporter stay deterministic offline.
"""

from __future__ import annotations

import contextlib
from collections import deque
import time
from dataclasses import dataclass, field
from typing import Any, Iterator

from loguru import logger

METRIC_LLM_CALLS = "echo_agent.llm.calls"
METRIC_LLM_DURATION = "echo_agent.llm.duration_ms"
METRIC_LLM_TOKENS = "echo_agent.llm.tokens"
METRIC_LLM_COST = "echo_agent.llm.cost_usd"
METRIC_TOOL_CALLS = "echo_agent.tool.calls"
METRIC_TOOL_DURATION = "echo_agent.tool.duration_ms"
METRIC_COMPACTION_SAVED = "echo_agent.compaction.tokens_saved"
METRIC_CONTEXT_HIT_RATE = "echo_agent.context.hit_rate"
METRIC_BREAKER_STATE = "echo_agent.breaker.state"
METRIC_MEMORY_RECALLS = "echo_agent.memory.recalls"
METRIC_SANDBOX_DURATION = "echo_agent.sandbox.duration_ms"
METRIC_A2A_TASKS = "echo_agent.a2a.tasks"


@dataclass
class RecordedSpan:
    kind: str
    name: str
    attributes: dict[str, Any] = field(default_factory=dict)
    duration_ms: float = 0.0
    status: str = "ok"

    def to_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "name": self.name,
            "attributes": dict(self.attributes),
            "duration_ms": round(self.duration_ms, 3),
            "status": self.status,
        }


class _SpanHandle:
    def __init__(self, telemetry: "GenAITelemetry", record: RecordedSpan, otel_span: Any) -> None:
        self._telemetry = telemetry
        self.record = record
        self._otel = otel_span
        self._ended = False

    def set_attribute(self, key: str, value: Any) -> None:
        self.record.attributes[key] = value
        if self._otel is not None:
            try:
                self._otel.set_attribute(key, value)
            except Exception as exc:
                logger.debug("OTel span set_attribute failed: {}", exc)

    def record_error(self, error: str) -> None:
        self.record.status = "error"
        self.set_attribute("error.message", str(error)[:500])
        if self._otel is not None:
            try:
                from opentelemetry.trace import Status, StatusCode

                self._otel.set_status(Status(StatusCode.ERROR, str(error)[:500]))
            except Exception as exc:
                logger.debug("OTel span error status failed: {}", exc)

    def end(self) -> None:
        if self._ended:
            return
        self._ended = True
        self.record.duration_ms = (self._telemetry._clock() - self._started) * 1000.0
        self._telemetry._spans.append(self.record)
        if self._otel is not None:
            try:
                self._otel.end()
            except Exception as exc:
                logger.debug("OTel span end failed: {}", exc)


class GenAITelemetry:
    """Records GenAI spans and metrics to OTel and/or an in-memory store."""

    def __init__(
        self,
        *,
        tracer: Any = None,
        meter: Any = None,
        clock: Any = None,
        max_spans: int = 1000,
    ) -> None:
        self._tracer = tracer
        self._meter = meter
        self._clock = clock or time.monotonic
        self._max_spans = max(10, int(max_spans))
        self._spans: deque[RecordedSpan] = deque(maxlen=self._max_spans)
        self._counters: dict[str, float] = {}
        self._histograms: dict[str, dict[str, float]] = {}
        self._gauges: dict[str, float] = {}
        self._otel_counters: dict[str, Any] = {}
        self._otel_histograms: dict[str, Any] = {}
        self._otel_gauges: dict[str, Any] = {}

    # ── spans ─────────────────────────────────────────────────────────────
    @contextlib.contextmanager
    def span(self, kind: str, name: str, attributes: dict[str, Any] | None = None) -> Iterator[_SpanHandle]:
        attrs = dict(attributes or {})
        attrs.setdefault("echo_agent.span.kind", kind)
        otel_span = None
        if self._tracer is not None:
            try:
                otel_span = self._tracer.start_span(self._span_name(kind, name), attributes=attrs)
            except Exception as exc:
                logger.debug("OTel start_span failed: {}", exc)
        record = RecordedSpan(kind=kind, name=name, attributes=attrs)
        handle = _SpanHandle(self, record, otel_span)
        handle._started = self._clock()  # type: ignore[attr-defined]
        try:
            yield handle
        except BaseException as exc:
            handle.record_error(str(exc))
            raise
        finally:
            handle.end()

    @staticmethod
    def _span_name(kind: str, name: str) -> str:
        if kind == "llm":
            return f"gen_ai.{name}"
        if kind == "tool":
            return f"tool.{name}"
        if kind == "run":
            return "echo_agent.run"
        return f"echo_agent.{kind}.{name}"

    # ── metric primitives ─────────────────────────────────────────────────
    def _counter(self, name: str, value: float = 1.0, attributes: dict[str, Any] | None = None) -> None:
        key = self._metric_key(name, attributes)
        self._counters[key] = self._counters.get(key, 0.0) + float(value)
        if self._meter is not None:
            try:
                instr = self._otel_counters.get(name)
                if instr is None:
                    instr = self._meter.create_counter(name)
                    self._otel_counters[name] = instr
                instr.add(float(value), attributes={k: str(v) for k, v in (attributes or {}).items()})
            except Exception as exc:
                logger.debug("OTel counter failed for {}: {}", name, exc)

    def _histogram(self, name: str, value: float, attributes: dict[str, Any] | None = None) -> None:
        key = self._metric_key(name, attributes)
        entry = self._histograms.setdefault(
            key, {"count": 0.0, "sum": 0.0, "min": float(value), "max": float(value)},
        )
        entry["count"] += 1.0
        entry["sum"] += float(value)
        entry["min"] = min(entry["min"], float(value))
        entry["max"] = max(entry["max"], float(value))
        if self._meter is not None:
            try:
                instr = self._otel_histograms.get(name)
                if instr is None:
                    instr = self._meter.create_histogram(name)
                    self._otel_histograms[name] = instr
                instr.record(float(value), attributes={k: str(v) for k, v in (attributes or {}).items()})
            except Exception as exc:
                logger.debug("OTel histogram failed for {}: {}", name, exc)

    def _gauge(self, name: str, value: float, attributes: dict[str, Any] | None = None) -> None:
        key = self._metric_key(name, attributes)
        self._gauges[key] = float(value)
        if self._meter is not None:
            try:
                instr = self._otel_gauges.get(name)
                if instr is None:
                    creator = getattr(self._meter, "create_gauge", None)
                    if creator is None:
                        return
                    instr = creator(name)
                    self._otel_gauges[name] = instr
                instr.set(float(value), attributes={k: str(v) for k, v in (attributes or {}).items()})
            except Exception as exc:
                logger.debug("OTel gauge failed for {}: {}", name, exc)

    @staticmethod
    def _metric_key(name: str, attributes: dict[str, Any] | None) -> str:
        if not attributes:
            return name
        suffix = ",".join(f"{k}={attributes[k]}" for k in sorted(attributes))
        return f"{name}|{suffix}"

    # ── domain recorders ──────────────────────────────────────────────────
    def record_llm(
        self,
        *,
        model: str = "",
        provider: str = "",
        usage: dict[str, Any] | None = None,
        duration_ms: float = 0.0,
        cost_usd: float = 0.0,
        active_span: Any = None,
        error: str = "",
    ) -> None:
        usage = dict(usage or {})
        input_tokens = int(usage.get("input_tokens") or usage.get("prompt_tokens") or 0)
        output_tokens = int(usage.get("output_tokens") or usage.get("completion_tokens") or 0)
        cache_read = int(usage.get("cache_read_input_tokens") or 0)
        attrs = {"model": model, "provider": provider}
        self._counter(METRIC_LLM_CALLS, 1, {**attrs, "status": "error" if error else "ok"})
        self._histogram(METRIC_LLM_DURATION, duration_ms, attrs)
        if input_tokens:
            self._histogram(METRIC_LLM_TOKENS, input_tokens, {"type": "input", "model": model})
        if output_tokens:
            self._histogram(METRIC_LLM_TOKENS, output_tokens, {"type": "output", "model": model})
        if cache_read:
            self._histogram(METRIC_LLM_TOKENS, cache_read, {"type": "cache_read", "model": model})
        if cost_usd:
            self._counter(METRIC_LLM_COST, cost_usd, attrs)
        attrs_span = {
            "gen_ai.system": provider,
            "gen_ai.request.model": model,
            "gen_ai.usage.input_tokens": input_tokens,
            "gen_ai.usage.output_tokens": output_tokens,
            "echo_agent.duration_ms": float(duration_ms),
            "echo_agent.cost_usd": float(cost_usd),
        }
        if error:
            attrs_span["error.message"] = error[:500]
        self._spans.append(RecordedSpan(
            kind="llm", name="chat", attributes=attrs_span,
            duration_ms=float(duration_ms), status="error" if error else "ok",
        ))
        if active_span is not None:
            for name, value in attrs_span.items():
                active_span.set_attribute(name, value)
        elif self._tracer is not None:
            try:
                end = time.time_ns()
                otel_span = self._tracer.start_span(
                    "gen_ai.chat", attributes=attrs_span, start_time=end - int(duration_ms * 1_000_000),
                )
                if error:
                    try:
                        from opentelemetry.trace import Status, StatusCode

                        otel_span.set_status(Status(StatusCode.ERROR, error[:500]))
                    except Exception as exc:
                        logger.debug("OTel span error status failed: {}", exc)
                otel_span.end(end_time=end)
            except Exception as exc:
                logger.debug("OTel llm span failed: {}", exc)

    def _record_event(self, record: RecordedSpan) -> None:
        self._spans.append(record)
        if self._tracer is None:
            return
        try:
            end = time.time_ns()
            span = self._tracer.start_span(
                self._span_name(record.kind, record.name), attributes=record.attributes,
                start_time=end - int(record.duration_ms * 1_000_000),
            )
            span.end(end_time=end)
        except Exception as exc:
            logger.debug("OTel {} recording failed: {}", record.kind, exc)

    def _record_finished_span(self, handle: _SpanHandle, duration_ms: float) -> None:
        handle.record.duration_ms = float(duration_ms)
        if handle._otel is not None:
            try:
                handle._otel.end()
            except Exception as exc:
                logger.debug("OTel span end failed: {}", exc)
        handle._ended = True
        self._spans.append(handle.record)

    def record_tool(
        self,
        tool_name: str,
        *,
        success: bool = True,
        duration_ms: float = 0.0,
        capability: str = "",
        error: str = "",
    ) -> None:
        attrs = {"tool": tool_name, "capability": capability}
        self._counter(METRIC_TOOL_CALLS, 1, {**attrs, "success": str(bool(success)).lower()})
        self._histogram(METRIC_TOOL_DURATION, duration_ms, attrs)
        record = RecordedSpan(
            kind="tool", name=tool_name,
            attributes={
                "tool.name": tool_name,
                "capability": capability,
                "success": bool(success),
                "error.message": error[:300] if error else "",
            },
            duration_ms=float(duration_ms),
            status="ok" if success else "error",
        )
        self._spans.append(record)

    def record_compaction(self, *, tokens_before: int, tokens_after: int, preserved_count: int = 0) -> None:
        saved = max(0, int(tokens_before) - int(tokens_after))
        self._histogram(METRIC_COMPACTION_SAVED, saved)
        self._record_event(RecordedSpan(
            kind="compaction", name="rolling_summary",
            attributes={
                "tokens_before": int(tokens_before),
                "tokens_after": int(tokens_after),
                "tokens_saved": saved,
                "preserved_count": int(preserved_count),
            },
            status="ok",
        ))

    def record_memory_recall(self, *, hits: int, query_chars: int = 0, cache_hit: bool = False, episodes: int = 0) -> None:
        self._counter(METRIC_MEMORY_RECALLS, max(1, int(hits)), {"cache_hit": str(bool(cache_hit)).lower()})
        self._record_event(RecordedSpan(
            kind="memory", name="retrieve",
            attributes={
                "hits": int(hits),
                "episodes": int(episodes),
                "query_chars": int(query_chars),
                "cache_hit": bool(cache_hit),
            },
            status="ok",
        ))

    def record_context(self, *, hit_rate: float, used_tokens: int = 0, total_tokens: int = 0) -> None:
        self._gauge(METRIC_CONTEXT_HIT_RATE, max(0.0, min(1.0, float(hit_rate))))
        self._record_event(RecordedSpan(
            kind="context", name="assemble",
            attributes={
                "hit_rate": round(max(0.0, min(1.0, float(hit_rate))), 4),
                "used_tokens": int(used_tokens),
                "total_tokens": int(total_tokens),
            },
            status="ok",
        ))

    def record_breaker(self, *, component: str, state: str, key: str = "") -> None:
        self._gauge(METRIC_BREAKER_STATE, {"closed": 0, "half_open": 1, "open": 2}.get(state, 0),
                    {"component": component, "key": key or component})
        self._record_event(RecordedSpan(
            kind="breaker", name=component,
            attributes={"component": component, "key": key, "state": state},
            status="ok",
        ))

    def record_sandbox(self, *, tier: str, duration_ms: float = 0.0, workspace: str = "", error: str = "") -> None:
        self._histogram(METRIC_SANDBOX_DURATION, duration_ms, {"tier": tier})
        self._record_event(RecordedSpan(
            kind="sandbox", name=tier,
            attributes={"tier": tier, "workspace": workspace, "error.message": error[:300] if error else ""},
            duration_ms=float(duration_ms),
            status="error" if error else "ok",
        ))

    def record_a2a(self, *, direction: str, state: str = "", duration_ms: float = 0.0) -> None:
        self._counter(METRIC_A2A_TASKS, 1, {"direction": direction, "state": state})
        self._record_event(RecordedSpan(
            kind="a2a", name=f"{direction}:{state or 'task'}",
            attributes={"direction": direction, "state": state},
            duration_ms=float(duration_ms),
            status="ok",
        ))

    def record_run(self, *, run_id: str = "", session_key: str = "", status: str = "completed",
                   duration_ms: float = 0.0, tool_calls: int = 0) -> None:
        self._record_event(RecordedSpan(
            kind="run", name="turn",
            attributes={
                "run_id": run_id,
                "session_key": session_key,
                "status": status,
                "tool_calls": int(tool_calls),
            },
            duration_ms=float(duration_ms),
            status="ok" if status == "completed" else "error",
        ))

    # ── snapshots ─────────────────────────────────────────────────────────
    def spans(self) -> list[dict[str, Any]]:
        return [span.to_dict() for span in self._spans]

    def metrics(self) -> dict[str, Any]:
        histograms: dict[str, dict[str, float]] = {}
        for key, entry in self._histograms.items():
            count = max(entry["count"], 1.0)
            histograms[key] = {
                "count": int(entry["count"]),
                "sum": round(entry["sum"], 4),
                "min": entry["min"],
                "max": entry["max"],
                "avg": round(entry["sum"] / count, 4),
            }
        return {
            "counters": dict(self._counters),
            "histograms": histograms,
            "gauges": dict(self._gauges),
        }

    def snapshot(self) -> dict[str, Any]:
        return {"spans": self.spans(), "metrics": self.metrics()}

    def reset(self) -> None:
        self._spans.clear()
        self._counters.clear()
        self._histograms.clear()
        self._gauges.clear()
