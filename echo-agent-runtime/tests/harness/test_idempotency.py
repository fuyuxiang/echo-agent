"""Durable idempotency receipts and crash-recovery boundary tests."""

from __future__ import annotations

from pathlib import Path

import pytest

from echo_agent.agent.tools.registry import ToolRegistry
from echo_agent.harness import HarnessRuntime
from echo_agent.harness.events import RunEventType
from echo_agent.harness.idempotency import IdempotencyGuard, classify_effect
from echo_agent.storage.sqlite import SQLiteBackend
from echo_agent.tools import ToolExecutionContext, ToolResult
from tests.harness.fakes import CountingTool


def test_effect_classification() -> None:
    assert classify_effect(CountingTool("a", read_only=True)) == "read"
    assert classify_effect(CountingTool("b")) == "write"
    assert classify_effect(CountingTool("c", replay_safe=True)) == "idempotent"
    assert classify_effect(CountingTool("d", effect="idempotent")) == "idempotent"
    assert classify_effect(CountingTool("e", effect="read")) == "read"


@pytest.mark.asyncio
async def test_completed_receipt_replays_across_restart(tmp_path: Path) -> None:
    db = tmp_path / "receipts.db"
    storage1 = SQLiteBackend(db)
    await storage1.initialize()
    try:
        runtime1 = HarnessRuntime(storage=storage1)
        handle = await runtime1.start_run(session_key="s", trace_id="t", model="m")
        side_effect_count = 0
        plan1 = await runtime1.plan_tool(
            handle.run_id, "write_file", {"path": "a.txt", "content": "x"},
            idempotency_key="write-1", effect="write",
        )
        assert plan1.should_execute is True
        side_effect_count += 1  # simulated external write
        await runtime1.finish_tool(plan1, ToolResult(success=True, output="written"))
    finally:
        await storage1.close()

    storage2 = SQLiteBackend(db)
    await storage2.initialize()
    try:
        runtime2 = HarnessRuntime(storage=storage2)
        plan2 = await runtime2.plan_tool(
            handle.run_id, "write_file", {"path": "a.txt", "content": "x"},
            idempotency_key="write-1", effect="write",
        )
        assert plan2.should_execute is False
        assert plan2.decision == "replay"
        assert plan2.replay_result is not None and plan2.replay_result.success
        assert plan2.replay_result.output == "written"
        assert side_effect_count == 1
        state = await runtime2.replay(handle.run_id)
        assert len(state.tool_executions) == 1
        assert state.tool_executions[0]["success"] is True
    finally:
        await storage2.close()


@pytest.mark.asyncio
async def test_crash_after_write_success_before_receipt_never_reexecutes(tmp_path: Path) -> None:
    """Cut point: external write succeeded, receipt still inflight."""
    db = tmp_path / "crash-write.db"
    storage1 = SQLiteBackend(db)
    await storage1.initialize()
    external_calls = 0
    try:
        runtime1 = HarnessRuntime(storage=storage1)
        handle = await runtime1.start_run(session_key="s", trace_id="t", model="m")
        plan = await runtime1.plan_tool(
            handle.run_id, "send_message", {"to": "alice", "text": "hi"},
            idempotency_key="msg-1", effect="write",
        )
        assert plan.should_execute is True
        external_calls += 1  # external side effect succeeded
        # crash before runtime1.finish_tool(plan, result)
    finally:
        await storage1.close()

    storage2 = SQLiteBackend(db)
    await storage2.initialize()
    try:
        runtime2 = HarnessRuntime(storage=storage2)
        resumed = await runtime2.resume_run(handle.run_id)
        assert resumed["state"].status == "running"
        assert len(resumed["needs_reconciliation"]) == 1
        receipt = resumed["needs_reconciliation"][0]
        assert receipt["state"] == "needs_reconciliation"
        assert receipt["tool_name"] == "send_message"
        assert any(p["idempotency_key"] == "msg-1" for p in resumed["pending_tool_plans"])

        plan2 = await runtime2.plan_tool(
            handle.run_id, "send_message", {"to": "alice", "text": "hi"},
            idempotency_key="msg-1", effect="write",
        )
        assert plan2.should_execute is False
        assert plan2.decision == "needs_reconciliation"
        assert external_calls == 1

        # A human can resolve the in-flight write explicitly.
        resolved = await runtime2.resolve_receipt(
            receipt["receipt_id"], resolution="succeeded",
            result=ToolResult(success=True, output="confirmed delivered"),
            actor="operator",
        )
        assert resolved is not None and resolved.state == "succeeded"
        plan3 = await runtime2.plan_tool(
            handle.run_id, "send_message", {"to": "alice", "text": "hi"},
            idempotency_key="msg-1", effect="write",
        )
        assert plan3.decision == "replay"
        assert plan3.replay_result is not None
        assert plan3.replay_result.output == "confirmed delivered"
        assert external_calls == 1
    finally:
        await storage2.close()


@pytest.mark.asyncio
async def test_crash_after_llm_before_tool_execution_recovers_plan(tmp_path: Path) -> None:
    """Cut point: LLM returned tool_calls; process died before planning/executing."""
    db = tmp_path / "crash-llm.db"
    storage1 = SQLiteBackend(db)
    await storage1.initialize()
    try:
        runtime1 = HarnessRuntime(storage=storage1)
        handle = await runtime1.start_run(session_key="s", trace_id="t", model="m")
        await runtime1.record_llm_requested(handle.run_id, model="m", messages=[{"role": "user", "content": "x"}])
        await runtime1.record_llm_completed(
            handle.run_id, model="m", content="", finish_reason="tool_calls",
            usage={"input_tokens": 12, "output_tokens": 4},
            tool_calls=[type("Call", (), {"id": "call-1", "name": "write_file", "arguments": {"path": "a"}})()],
        )
    finally:
        await storage1.close()

    storage2 = SQLiteBackend(db)
    await storage2.initialize()
    try:
        runtime2 = HarnessRuntime(storage=storage2)
        resumed = await runtime2.resume_run(handle.run_id)
        assert resumed["state"].status == "running"
        assert resumed["state"].llm_completions == 1
        assert resumed["state"].planned_tools == []
        assert resumed["needs_reconciliation"] == []

        events = await runtime2.journal.events(handle.run_id)
        completed = [e for e in events if e.type == RunEventType.LLM_COMPLETED]
        assert completed and completed[0].payload["tool_calls"][0]["name"] == "write_file"

        # Resume plans and executes the tool exactly once.
        plan = await runtime2.plan_tool(
            handle.run_id, "write_file", {"path": "a"}, call_id="call-1", effect="write",
        )
        assert plan.should_execute is True
        await runtime2.finish_tool(plan, ToolResult(success=True, output="ok"))
        state = await runtime2.replay(handle.run_id)
        assert len(state.planned_tools) == 1
        assert len(state.tool_executions) == 1
    finally:
        await storage2.close()


@pytest.mark.asyncio
async def test_registry_replay_returns_receipt_without_second_execution(tmp_path: Path) -> None:
    storage = SQLiteBackend(tmp_path / "registry.db")
    await storage.initialize()
    try:
        runtime = HarnessRuntime(storage=storage)
        tool = CountingTool("write_tool", effect="write")
        registry = ToolRegistry()
        registry.register(tool)
        registry.set_harness(runtime)
        handle = await runtime.start_run(session_key="s", trace_id="t", model="m")
        ctx = ToolExecutionContext(run_id=handle.run_id, call_id="call-1", idempotency_key="k1")
        first = await registry.execute("write_tool", {"value": "one"}, ctx)
        second = await registry.execute("write_tool", {"value": "one"}, ctx)
        assert first.success and second.success
        assert len(tool.calls) == 1
        assert second.output == first.output
        state = await runtime.replay(handle.run_id)
        assert len(state.tool_executions) == 2
        assert state.tool_executions[-1]["replayed"] is True
    finally:
        await storage.close()


@pytest.mark.asyncio
async def test_guard_inflight_reconcile_directly(tmp_path: Path) -> None:
    storage = SQLiteBackend(tmp_path / "guard.db")
    await storage.initialize()
    try:
        guard = IdempotencyGuard(storage=storage)
        decision = await guard.reserve("run", 1, "write_tool", "key", "write")
        assert decision.action == "execute" and decision.receipt is not None
        reconciled = await guard.reconcile("run")
        assert len(reconciled) == 1
        again = await guard.reserve("run", 1, "write_tool", "key", "write")
        assert again.action == "needs_reconciliation"
        read_decision = await guard.reserve("run", 2, "read_tool", "key2", "read")
        assert read_decision.action == "execute" and read_decision.receipt is None
    finally:
        await storage.close()
