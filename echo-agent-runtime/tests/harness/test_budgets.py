"""Runtime hard-budget enforcement tests (steps, tokens, cost, monotonic wall time)."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from echo_agent.agent.pipeline.inference_stage import InferenceStage
from echo_agent.agent.pipeline.types import PipelineContext
from echo_agent.agent.tools.registry import ToolRegistry
from echo_agent.bus.events import InboundEvent
from echo_agent.harness.budgets import BudgetLimits, HardBudgetExceeded, RunBudget
from echo_agent.harness.runtime import HarnessRuntime
from echo_agent.models.provider import LLMResponse, ToolCallRequest
from echo_agent.session.manager import Session
from echo_agent.storage.sqlite import SQLiteBackend
from tests.harness.fakes import CountingTool, FakeClock, RecordedLLMProvider


def _config() -> MagicMock:
    cfg = MagicMock()
    cfg.skills.creation_nudge_interval = 0
    cfg.memory.memory_nudge_interval = 0
    cfg.agent.tool_concurrency.enabled = False
    cfg.agent.tool_concurrency.max_concurrent = 1
    cfg.agent.artifact_completion_iterations = 0
    cfg.agent.max_output_continuations = 0
    cfg.agent.continuation_overlap_chars = 200
    return cfg


def _stage(provider, tools, *, harness=None) -> InferenceStage:
    bus = AsyncMock()
    bus.publish_outbound = AsyncMock()
    gate = AsyncMock()
    gate.check = AsyncMock(return_value=MagicMock(
        denial=None, approved_actions=frozenset(), approval_source="auto", terminal=False,
    ))
    tracer = MagicMock()
    tracer.start_span = MagicMock(return_value="s")
    tracer.end_span = MagicMock()
    telemetry = MagicMock()
    telemetry.available = False
    inference = MagicMock()
    inference.validate_response = MagicMock(return_value=[])
    breaker = MagicMock()
    breaker.get_unavailable_tools = MagicMock(return_value=set())
    breaker.record_success = MagicMock()
    breaker.record_failure = MagicMock()
    breaker.is_available = MagicMock(return_value=True)
    creds = MagicMock()
    creds.get_for_tool = MagicMock(return_value={})
    return InferenceStage(
        config=_config(), bus=bus, provider=provider, router=None, tools=tools,
        approval_gate=gate, credentials=creds, tracer=tracer, telemetry=telemetry,
        inference=inference, circuit_breaker=breaker, default_model="recorded-model",
        max_iterations=10, harness_runtime=harness,
    )


def _ctx(run_id: str = "", budget=None) -> PipelineContext:
    event = InboundEvent.text_message(channel="cli", sender_id="u1", chat_id="c1", text="go")
    session = Session(key="cli:c1")
    ctx = PipelineContext(
        event=event, session=session, trace_id="trace-budget", publish_response=False,
        run_id=run_id, run_budget=budget,
    )
    ctx.messages = [{"role": "user", "content": "go"}]
    ctx.tool_defs = []
    ctx.stream_publisher = MagicMock()
    ctx.stream_publisher.on_delta = AsyncMock()
    return ctx


def test_run_budget_enforces_all_limits() -> None:
    clock = FakeClock(100.0)
    budget = RunBudget(
        BudgetLimits(
            max_steps=2,
            max_input_tokens=100,
            max_output_tokens=50,
            max_cost_usd=0.10,
            max_wall_time_sec=5.0,
        ),
        clock=clock,
    )
    budget.begin_step()
    budget.begin_step()
    with pytest.raises(HardBudgetExceeded) as exc:
        budget.begin_step()
    assert exc.value.kind == "max_steps"
    assert exc.value.checkpoint["budget"]["steps"] == 3

    clock2 = FakeClock(100.0)
    budget2 = RunBudget(BudgetLimits(max_input_tokens=10), clock=clock2)
    with pytest.raises(HardBudgetExceeded) as exc2:
        budget2.record_llm_usage(input_tokens=11)
    assert exc2.value.kind == "max_input_tokens"

    budget3 = RunBudget(BudgetLimits(max_output_tokens=5), clock=FakeClock())
    with pytest.raises(HardBudgetExceeded) as exc3:
        budget3.record_llm_usage(output_tokens=6)
    assert exc3.value.kind == "max_output_tokens"
    assert exc3.value.actual == 6

    budget4 = RunBudget(BudgetLimits(max_cost_usd=0.01), clock=FakeClock())
    with pytest.raises(HardBudgetExceeded) as exc4:
        budget4.record_llm_usage(cost_usd=0.02)
    assert exc4.value.kind == "max_cost_usd"

    clock5 = FakeClock(10.0)
    budget5 = RunBudget(BudgetLimits(max_wall_time_sec=3.0), clock=clock5)
    clock5.advance(3.1)
    with pytest.raises(HardBudgetExceeded) as exc5:
        budget5.check_wall_time()
    assert exc5.value.kind == "max_wall_time_sec"


@pytest.mark.asyncio
async def test_inference_hard_steps_budget_halts_and_journals_checkpoint(tmp_path: Path) -> None:
    storage = SQLiteBackend(tmp_path / "budget.db")
    await storage.initialize()
    try:
        runtime = HarnessRuntime(storage=storage)
        tools = ToolRegistry()
        tools.register(CountingTool("read_only_tool", read_only=True))
        tools.set_harness(runtime)
        tool_call = ToolCallRequest(id="c1", name="read_only_tool", arguments={"value": "x"})
        provider = RecordedLLMProvider([
            LLMResponse(content="", finish_reason="tool_calls", tool_calls=[tool_call]),
            LLMResponse(content="should not be reached", finish_reason="stop"),
        ])
        stage = _stage(provider, tools, harness=runtime)
        clock = FakeClock(500.0)
        budget = RunBudget(BudgetLimits(max_steps=1), clock=clock)
        handle = await runtime.start_run(session_key="cli:c1", trace_id="t", model="m", budget=budget)
        ctx = _ctx(run_id=handle.run_id, budget=handle.budget)

        result = await stage.run(ctx)

        assert result.task_incomplete is True
        assert result.termination_reason == "budget_exceeded"
        assert "max_steps" in result.response_text
        assert len(provider.requests) == 1
        state = await runtime.replay(handle.run_id)
        assert state.llm_requests == 1
        assert state.llm_completions == 1
        assert len(state.budget_exceeded) == 1
        assert state.budget_exceeded[0]["kind"] == "max_steps"
        assert state.budget_exceeded[0]["checkpoint"]["budget"]["steps"] == 2
        assert state.tool_executions and state.tool_executions[0]["tool_name"] == "read_only_tool"
    finally:
        await storage.close()


@pytest.mark.asyncio
async def test_inference_hard_token_budget_halts_after_llm_completion() -> None:
    tools = ToolRegistry()
    provider = RecordedLLMProvider([
        LLMResponse(
            content="done", finish_reason="stop", model="m",
            usage={"input_tokens": 100, "output_tokens": 10},
        ),
    ])
    runtime = HarnessRuntime()
    stage = _stage(provider, tools, harness=runtime)
    budget = RunBudget(BudgetLimits(max_steps=5, max_input_tokens=50), clock=FakeClock())
    handle = await runtime.start_run(session_key="s", trace_id="t", model="m", budget=budget)
    ctx = _ctx(run_id=handle.run_id, budget=handle.budget)

    result = await stage.run(ctx)

    assert result.task_incomplete is True
    assert result.termination_reason == "budget_exceeded"
    assert "max_input_tokens" in result.response_text
    state = await runtime.replay(handle.run_id)
    assert state.budget_exceeded[0]["actual"] == 100


@pytest.mark.asyncio
async def test_inference_monotonic_wall_time_budget_halts() -> None:
    clock = FakeClock(1000.0)

    def advance(_request):
        clock.advance(10.0)

    provider = RecordedLLMProvider(
        [LLMResponse(content="late", finish_reason="stop", model="m")],
        on_call=advance,
    )
    runtime = HarnessRuntime(monotonic_clock=clock)
    stage = _stage(provider, ToolRegistry(), harness=runtime)
    budget = RunBudget(BudgetLimits(max_steps=5, max_wall_time_sec=5.0), clock=clock)
    handle = await runtime.start_run(session_key="s", trace_id="t", model="m", budget=budget)
    ctx = _ctx(run_id=handle.run_id, budget=handle.budget)

    result = await stage.run(ctx)

    assert result.task_incomplete is True
    assert result.termination_reason == "budget_exceeded"
    assert "max_wall_time_sec" in result.response_text
    state = await runtime.replay(handle.run_id)
    assert state.budget_exceeded[0]["actual"] >= 10.0
