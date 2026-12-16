"""End-to-end AgentLoop wiring test for the durable execution harness."""

from __future__ import annotations

from pathlib import Path

import pytest

from echo_agent.agent.loop import AgentLoop
from echo_agent.bus.queue import MessageBus
from echo_agent.config.schema import Config
from echo_agent.harness.events import RunEventType
from echo_agent.models.provider import LLMResponse, ToolCallRequest
from echo_agent.storage.sqlite import SQLiteBackend
from tests.harness.fakes import CountingTool, RecordedLLMProvider


@pytest.mark.asyncio
async def test_agentloop_turn_produces_journal_events_and_durable_receipt(tmp_path: Path) -> None:
    config = Config.model_validate({
        "workspace": str(tmp_path),
        "memory": {"enabled": False},
        "knowledge": {"enabled": False},
        "skills": {"enabled": False},
        "planning": {"enabled": False},
        "multi_agent": {"enabled": False},
        "observability": {"otel_enabled": False, "trace_enabled": False},
        "agent": {"heartbeat": {"enabled": False}, "max_iterations": 4},
        "harness": {
            "enabled": True,
            "budget": {"max_steps": 4, "max_input_tokens": 0, "max_output_tokens": 0,
                       "max_cost_usd": 0.0, "max_wall_time_sec": 0.0},
        },
    })
    storage = SQLiteBackend(tmp_path / "loop.db")
    await storage.initialize()
    provider = RecordedLLMProvider([
        LLMResponse(
            content="", finish_reason="tool_calls",
            tool_calls=[ToolCallRequest(id="call-1", name="demo_write", arguments={"value": "hello"})],
            usage={"input_tokens": 10, "output_tokens": 5},
        ),
        LLMResponse(content="all done", finish_reason="stop", usage={"input_tokens": 12, "output_tokens": 3}),
    ])
    agent = AgentLoop(MessageBus(), config, provider, tmp_path, storage=storage)
    demo_tool = CountingTool("demo_write", effect="write")
    agent.tools.register(demo_tool)
    try:
        result = await agent.process_direct_result("please write", session_key="cli:demo")
        assert result.response_text.endswith("all done")
        assert len(demo_tool.calls) == 1
        assert agent._harness is not None

        runs = await agent._harness.journal.list_runs()
        assert len(runs) == 1
        state = await agent._harness.replay(runs[0])
        assert state.status == "completed"
        assert state.session_key == "cli:demo"
        assert state.llm_requests == 2
        assert state.llm_completions == 2
        assert state.usage["input_tokens"] == 22
        assert len(state.planned_tools) == 1
        assert state.planned_tools[0]["tool_name"] == "demo_write"
        assert state.planned_tools[0]["effect"] == "write"
        assert len(state.tool_executions) == 1
        assert state.tool_executions[0]["success"] is True
        assert state.system_prompt_hash

        receipts = await agent._harness.idempotency.list_for_run(runs[0])
        assert len(receipts) == 1
        assert receipts[0].state == "succeeded"
        assert receipts[0].tool_name == "demo_write"

        events = await agent._harness.journal.events(runs[0])
        event_types = [event.type for event in events]
        assert event_types[0] == RunEventType.RUN_STARTED
        assert RunEventType.CONTEXT_ASSEMBLED in event_types
        assert RunEventType.LLM_REQUESTED in event_types
        assert RunEventType.LLM_COMPLETED in event_types
        assert RunEventType.TOOL_PLANNED in event_types
        assert RunEventType.TOOL_EXECUTED in event_types
        assert event_types[-1] == RunEventType.RUN_FINISHED
    finally:
        await agent.stop()
        await storage.close()


@pytest.mark.asyncio
async def test_agentloop_turn_records_budget_exceeded_event(tmp_path: Path) -> None:
    config = Config.model_validate({
        "workspace": str(tmp_path),
        "memory": {"enabled": False},
        "knowledge": {"enabled": False},
        "skills": {"enabled": False},
        "planning": {"enabled": False},
        "multi_agent": {"enabled": False},
        "observability": {"otel_enabled": False, "trace_enabled": False},
        "agent": {"heartbeat": {"enabled": False}, "max_iterations": 5},
        "harness": {
            "enabled": True,
            "budget": {"max_steps": 1, "max_input_tokens": 0, "max_output_tokens": 0,
                       "max_cost_usd": 0.0, "max_wall_time_sec": 0.0},
        },
    })
    storage = SQLiteBackend(tmp_path / "loop-budget.db")
    await storage.initialize()
    provider = RecordedLLMProvider([
        LLMResponse(
            content="", finish_reason="tool_calls",
            tool_calls=[ToolCallRequest(id="c1", name="demo_write", arguments={"value": "1"})],
        ),
        LLMResponse(content="should not run", finish_reason="stop"),
    ])
    agent = AgentLoop(MessageBus(), config, provider, tmp_path, storage=storage)
    agent.tools.register(CountingTool("demo_write", effect="write"))
    try:
        result = await agent.process_direct_result("go", session_key="cli:budget")
        assert result.task_incomplete is True
        assert result.termination_reason == "budget_exceeded"
        runs = await agent._harness.journal.list_runs()
        state = await agent._harness.replay(runs[0])
        assert len(state.budget_exceeded) == 1
        assert state.budget_exceeded[0]["kind"] == "max_steps"
        assert len(provider.requests) == 1
    finally:
        await agent.stop()
        await storage.close()
