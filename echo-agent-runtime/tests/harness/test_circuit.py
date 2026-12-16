"""Sliding-window circuit breaker and multi-model fallback tests."""

from __future__ import annotations

from typing import Any

import pytest

from echo_agent.config.schema import ModelRouteConfig, ModelsConfig, ProviderConfig
from echo_agent.harness.circuit import (
    BreakerConfig,
    BreakerRegistry,
    BreakerState,
    SlidingWindowCircuitBreaker,
)
from echo_agent.models.provider import LLMProvider, LLMResponse
from echo_agent.models.router import ModelRouter
from tests.harness.fakes import FakeClock, RecordedLLMProvider


def test_sliding_window_breaker_lifecycle() -> None:
    clock = FakeClock(100.0)
    breaker = SlidingWindowCircuitBreaker(
        "provider:a",
        BreakerConfig(
            window_seconds=60.0,
            min_samples=4,
            error_rate_threshold=0.5,
            open_timeout_seconds=30.0,
            half_open_max_requests=1,
        ),
        clock=clock,
    )
    assert breaker.state == BreakerState.CLOSED
    for _ in range(2):
        assert breaker.allow()
        breaker.record_success()
    # Not enough samples yet even with all failures.
    assert breaker.allow()
    breaker.record_failure()
    assert breaker.allow()
    breaker.record_failure()
    # 4 samples, 50% error rate -> OPEN.
    assert breaker.state == BreakerState.OPEN
    assert breaker.allow() is False
    assert breaker.peek_allow() is False

    # Old samples expire out of the window; OPEN still waits for open_timeout.
    clock.advance(29)
    assert breaker.allow() is False
    clock.advance(2)
    assert breaker.state == BreakerState.HALF_OPEN
    assert breaker.peek_allow() is True
    assert breaker.allow() is True
    # Only one half-open probe is allowed at a time.
    assert breaker.allow() is False
    breaker.record_success()
    assert breaker.state == BreakerState.CLOSED
    assert breaker.allow() is True
    assert breaker.snapshot()["state"] == "closed"


def test_sliding_window_prunes_old_failures() -> None:
    clock = FakeClock(0.0)
    breaker = SlidingWindowCircuitBreaker(
        "tool:x",
        BreakerConfig(window_seconds=10, min_samples=3, error_rate_threshold=0.5),
        clock=clock,
    )
    for _ in range(2):
        breaker.record_failure()
    clock.advance(11)
    breaker.record_success()
    breaker.record_success()
    # Old failures pruned; only successes in the live window.
    assert breaker.state == BreakerState.CLOSED
    assert breaker.snapshot()["samples"] == 2


def test_half_open_failure_reopens_breaker() -> None:
    clock = FakeClock(0.0)
    breaker = SlidingWindowCircuitBreaker(
        "mcp:srv",
        BreakerConfig(min_samples=2, error_rate_threshold=0.5, open_timeout_seconds=5),
        clock=clock,
    )
    breaker.record_failure()
    breaker.record_failure()
    assert breaker.state == BreakerState.OPEN
    clock.advance(6)
    assert breaker.allow() is True
    breaker.record_failure()
    assert breaker.state == BreakerState.OPEN
    assert breaker.allow() is False


class _FailingProvider(LLMProvider):
    def __init__(self, model: str) -> None:
        super().__init__()
        self._model = model

    async def chat(self, messages: list[dict[str, Any]], **kwargs: Any) -> LLMResponse:
        return LLMResponse(content="upstream down", finish_reason="error", model=self._model)

    def get_default_model(self) -> str:
        return self._model


@pytest.mark.asyncio
async def test_router_falls_back_when_provider_breaker_opens() -> None:
    config = ModelsConfig(
        default_model="fast-model",
        providers=[
            ProviderConfig(name="fast", models=["fast-model"]),
            ProviderConfig(name="deep", models=["deep-model"]),
        ],
        routes=[
            ModelRouteConfig(
                provider="fast", model="fast-model",
                task_types=["code"], fallback_models=["deep-model"],
            ),
        ],
    )
    router = ModelRouter(config, cooldown_seconds=120)
    router.register_provider("fast", _FailingProvider("fast-model"))
    router.register_provider("deep", RecordedLLMProvider(
        [LLMResponse(content="fallback ok", finish_reason="stop", model="deep-model")],
        model="deep-model",
    ))
    clock = FakeClock(10.0)
    registry = BreakerRegistry(
        default_config=BreakerConfig(
            window_seconds=60, min_samples=2, error_rate_threshold=0.5,
            open_timeout_seconds=30, half_open_max_requests=1,
        ),
        clock=clock,
    )
    router.set_circuit_registry(registry)

    # Two failures at minimum sample size open the provider breaker.
    assert router.admit_provider("fast") is True
    router.mark_failure("fast", "err")
    assert router.admit_provider("fast") is True
    router.mark_failure("fast", "err")
    assert registry.breaker("provider:fast").state == BreakerState.OPEN

    candidates = router.route_candidates(task_type="code")
    names = [name for name, _, _ in candidates]
    assert "fast" not in names
    assert names and names[0] == "deep"
    assert router.admit_provider("fast") is False
    assert router.admit_provider("deep") is True

    # After the open timeout the provider is probed again and success closes it.
    clock.advance(31)
    assert router.admit_provider("fast") is True
    router.mark_success("fast")
    assert registry.breaker("provider:fast").state == BreakerState.CLOSED


def test_breaker_registry_snapshot_and_reset() -> None:
    registry = BreakerRegistry(default_config=BreakerConfig(min_samples=1), clock=FakeClock())
    registry.record_failure("mcp:s1")
    assert registry.breaker("mcp:s1").state == BreakerState.OPEN
    assert registry.peek_allow("mcp:s1") is False
    assert "mcp:s1" in registry.snapshot()
    registry.reset("mcp:s1")
    assert registry.peek_allow("mcp:s1") is True


@pytest.mark.asyncio
async def test_mcp_adapter_breaker_blocks_after_sliding_window_failures() -> None:
    from echo_agent.harness.idempotency import classify_effect  # noqa: F401
    from echo_agent.mcp.tool_adapter import MCPToolAdapter

    class _FailingClient:
        def __init__(self) -> None:
            self.calls = 0

        async def call_tool(self, name, params, timeout=120):
            self.calls += 1
            raise ConnectionError("server down")

    client = _FailingClient()
    adapter = MCPToolAdapter(
        "srv", {"name": "echo", "description": "echo tool", "inputSchema": {"type": "object"}},
        client, registered_name="mcp_srv_echo",
    )
    clock = FakeClock(0.0)
    registry = BreakerRegistry(
        default_config=BreakerConfig(min_samples=2, error_rate_threshold=0.5, open_timeout_seconds=10),
        clock=clock,
    )
    adapter.set_breaker_registry(registry)
    first = await adapter.execute({})
    second = await adapter.execute({})
    assert first.success is False and first.error_kind == "dependency"
    assert second.success is False and second.error_kind == "dependency"
    assert registry.breaker("mcp:srv").state == BreakerState.OPEN
    third = await adapter.execute({})
    assert third.success is False
    assert third.metadata.get("circuit_open") is True
    assert client.calls == 2
    clock.advance(11)
    assert registry.breaker("mcp:srv").state == BreakerState.HALF_OPEN


@pytest.mark.asyncio
async def test_tool_registry_breaker_blocks_external_tool(tmp_path) -> None:
    from pathlib import Path
    from echo_agent.agent.tools.registry import ToolRegistry
    from echo_agent.harness import HarnessRuntime
    from echo_agent.storage.sqlite import SQLiteBackend
    from echo_agent.tools import Tool, ToolExecutionContext, ToolResult

    class _DownTool(Tool):
        name = "down_tool"
        description = "always dependency failure"
        parameters = {"type": "object", "properties": {}}
        effect = "write"

        def __init__(self) -> None:
            self.calls = 0

        async def execute(self, params, ctx=None):
            self.calls += 1
            return ToolResult(success=False, error="dependency down", error_kind="dependency")

    storage = SQLiteBackend(Path(tmp_path) / "tool-breaker.db")
    await storage.initialize()
    try:
        clock = FakeClock(50.0)
        runtime = HarnessRuntime(storage=storage, monotonic_clock=clock)
        runtime.breakers = BreakerRegistry(
            default_config=BreakerConfig(min_samples=2, error_rate_threshold=0.5, open_timeout_seconds=10),
            clock=clock,
        )
        tool = _DownTool()
        registry = ToolRegistry()
        registry.register(tool)
        registry.set_harness(runtime)
        handle = await runtime.start_run(session_key="s", trace_id="t", model="m")
        ctx = ToolExecutionContext(run_id=handle.run_id, idempotency_key="k1")
        first = await registry.execute("down_tool", {}, ctx)
        ctx2 = ToolExecutionContext(run_id=handle.run_id, idempotency_key="k2")
        second = await registry.execute("down_tool", {}, ctx2)
        assert first.success is False and second.success is False
        ctx3 = ToolExecutionContext(run_id=handle.run_id, idempotency_key="k3")
        third = await registry.execute("down_tool", {}, ctx3)
        assert third.metadata.get("circuit_open") is True
        assert tool.calls == 2
    finally:
        await storage.close()
