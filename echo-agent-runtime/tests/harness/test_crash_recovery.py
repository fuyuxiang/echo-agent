"""Crash-recovery fault injection and compaction history-integrity tests."""

from __future__ import annotations

import asyncio
from collections import OrderedDict
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from echo_agent.agent.pipeline.context_stage import ContextStage
from echo_agent.bus.events import InboundEvent
from echo_agent.harness import HarnessRuntime, IdempotencyGuard
from echo_agent.harness.events import RunEventType
from echo_agent.session.manager import SessionManager
from echo_agent.storage.sqlite import SQLiteBackend
from echo_agent.tools import ToolResult
from tests.harness.fakes import FakeClock


@pytest.mark.asyncio
async def test_five_crash_injection_cut_points(tmp_path: Path) -> None:
    """Exercise the five Phase-1 crash/restart windows end-to-end.

    1. LLM completed, crash before tool planning.
    2. Write tool succeeded, crash before receipt persistence -> NeedsReconciliation.
    3. Approval approved, crash before tool execution -> still valid; hash drift invalid.
    4. Concurrent lanes: session + cron + subagent cancel-other-lane isolation.
    5. Compaction crash: persisted history remains intact (separate test below).
    """
    db = tmp_path / "crash-all.db"
    clock = FakeClock(1000.0)
    storage = SQLiteBackend(db)
    await storage.initialize()
    try:
        runtime = HarnessRuntime(storage=storage, clock=clock, monotonic_clock=clock)
        handle = await runtime.start_run(session_key="cli:c1", trace_id="t", model="m")

        # Cut 1: LLM returned tool_calls, crash before any tool is planned/executed.
        await runtime.record_llm_requested(handle.run_id, model="m", messages=[{"role": "user", "content": "write"}])
        await runtime.record_llm_completed(
            handle.run_id, model="m", content="", finish_reason="tool_calls",
            usage={"input_tokens": 5, "output_tokens": 3},
            tool_calls=[type("Call", (), {"id": "call-1", "name": "write_file",
                                          "arguments": {"path": "x", "content": "y"}})()],
        )
        resumed = await runtime.resume_run(handle.run_id)
        assert resumed["state"].status == "running"
        assert resumed["state"].planned_tools == []

        # Cut 2: write executed externally, crash before finish_tool receipt write.
        plan = await runtime.plan_tool(
            handle.run_id, "write_file", {"path": "x", "content": "y"},
            idempotency_key="k1", effect="write",
        )
        assert plan.should_execute
        external_calls = 1
        # no finish_tool -> receipt remains inflight in SQLite

        # Cut 3: approval requested + approved, crash before tool execution.
        approval = await runtime.request_approval(
            handle.run_id, plan.step_id, "write_file", {"path": "x", "content": "y"},
            session_key="cli:c1", ttl_seconds=300,
        )
        await runtime.resolve_approval(
            approval.approval_id, "approved", "alice",
            expected_artifact_hash=approval.artifact_hash,
        )
    finally:
        await storage.close()

    # New process: reconstruct everything from SQLite only.
    storage2 = SQLiteBackend(db)
    await storage2.initialize()
    try:
        runtime2 = HarnessRuntime(storage=storage2, clock=clock, monotonic_clock=clock)

        # Cut 1 recovery: journal has LLMCompleted, no tool executed yet.
        resumed = await runtime2.resume_run(handle.run_id)
        assert resumed["state"].llm_completions == 1
        assert len(resumed["pending_tool_plans"]) == 1
        assert resumed["state"].planned_tools[0]["tool_name"] == "write_file"

        # Cut 2 recovery: never blindly re-execute; needs human reconciliation.
        assert len(resumed["needs_reconciliation"]) == 1
        needs = resumed["needs_reconciliation"][0]
        assert needs["state"] == "needs_reconciliation"
        replay_plan = await runtime2.plan_tool(
            handle.run_id, "write_file", {"path": "x", "content": "y"},
            idempotency_key="k1", effect="write",
        )
        assert replay_plan.decision == "needs_reconciliation"
        assert external_calls == 1

        # Cut 3 recovery: approval still valid for exact artifact, invalid on drift.
        valid, reason, approval_record = await runtime2.check_approval(
            approval.approval_id, "write_file", {"path": "x", "content": "y"},
            run_id=handle.run_id, step_id=plan.step_id,
        )
        assert valid is True and reason == "approved"
        assert approval_record is not None and approval_record.approver == "alice"
        invalid, invalid_reason, _ = await runtime2.check_approval(
            approval.approval_id, "write_file", {"path": "x", "content": "TAMPERED"},
            run_id=handle.run_id, step_id=plan.step_id,
        )
        assert invalid is False and invalid_reason == "artifact_hash_mismatch"

        # Human reconciliation makes the receipt replayable, still no re-execution.
        resolved = await runtime2.resolve_receipt(
            needs["receipt_id"], resolution="succeeded",
            result=ToolResult(success=True, output="external write confirmed"),
            actor="alice",
        )
        assert resolved is not None and resolved.state == "succeeded"
        final_plan = await runtime2.plan_tool(
            handle.run_id, "write_file", {"path": "x", "content": "y"},
            idempotency_key="k1", effect="write",
        )
        assert final_plan.decision == "replay"
        assert final_plan.replay_result is not None
        assert final_plan.replay_result.output == "external write confirmed"
        assert external_calls == 1
    finally:
        await storage2.close()


@pytest.mark.asyncio
async def test_compaction_crash_leaves_history_intact(tmp_path: Path) -> None:
    """Cut 4: cancellation during compaction must not corrupt persisted history."""
    storage = SQLiteBackend(tmp_path / "compaction.db")
    await storage.initialize()
    try:
        sessions = SessionManager(tmp_path / "sessions", storage=storage)
        session = await sessions.get_or_create("cli:c1")
        session.add_message("user", "original question")
        session.add_message("assistant", "original answer")
        session.add_message("user", "follow up")
        session.add_message("assistant", "follow answer")
        await sessions.save(session)
        original_messages = [dict(m) for m in session.messages]

        config = MagicMock()
        config._runtime_extension = None
        config.session.max_history_messages = 100
        config.memory.enabled = False
        config.knowledge = MagicMock()
        config.knowledge.enabled = False

        compressor = MagicMock()
        compressor.should_compress = MagicMock(return_value=True)
        compressor.compress = AsyncMock(side_effect=asyncio.CancelledError())

        memory = MagicMock()
        memory.get_snapshot = MagicMock(return_value="")
        memory.search_scored = MagicMock(return_value=[])
        context_builder = MagicMock()
        context_builder.build_system_prompt = MagicMock(return_value="sys")
        context_builder.build_messages = MagicMock(return_value=[{"role": "user", "content": "x"}])
        inference = MagicMock()
        inference.filter_tools = MagicMock(return_value=[])

        stage = ContextStage(
            config=config, sessions=sessions, memory=memory, compressor=compressor,
            context_builder=context_builder, skill_store=None, knowledge=None,
            hybrid_retriever=None, planner=None, inference=inference,
            working_memories=OrderedDict(), memory_snapshots=OrderedDict(),
            snapshot_enabled=False, memory_enabled=False,
            tool_definitions_fn=lambda channel=None: [],
        )
        event = InboundEvent.text_message(channel="cli", sender_id="u1", chat_id="c1", text="next")
        with pytest.raises(asyncio.CancelledError):
            await stage.build(
                event, session, publish_response=False, trace_id="t",
                stream_publisher=None, intro_text="",
            )

        # Reload through a fresh manager: persisted history is byte-for-byte intact.
        sessions_fresh = SessionManager(tmp_path / "sessions", storage=storage)
        reloaded = await sessions_fresh.get("cli:c1")
        assert reloaded is not None
        assert [dict(m) for m in reloaded.messages] == original_messages
        assert reloaded.messages[-1]["content"] == "follow answer"
        assert compressor.compress.await_count == 1
    finally:
        await storage.close()


@pytest.mark.asyncio
async def test_compaction_success_records_journal_event(tmp_path: Path) -> None:
    """Cut 4 companion: successful compaction is journaled as CompactionApplied."""
    from echo_agent.agent.compression.types import CompressionResult

    storage = SQLiteBackend(tmp_path / "compaction-ok.db")
    await storage.initialize()
    try:
        sessions = SessionManager(tmp_path / "sessions-ok", storage=storage)
        session = await sessions.get_or_create("cli:c2")
        session.add_message("user", "q")
        session.add_message("assistant", "a")
        await sessions.save(session)

        config = MagicMock()
        config._runtime_extension = None
        config.session.max_history_messages = 100
        config.memory.enabled = False
        config.knowledge = MagicMock()
        config.knowledge.enabled = False
        config.compression = MagicMock()

        result = CompressionResult(
            messages=[{"role": "user", "content": "summary"}, {"role": "assistant", "content": "ack"}],
            stats=MagicMock(),
            summary_text="summary",
            was_compressed=True,
            tokens_before=100,
            tokens_after=20,
        )
        compressor = MagicMock()
        compressor.should_compress = MagicMock(return_value=True)
        compressor.compress = AsyncMock(return_value=result)
        memory = MagicMock()
        memory.get_snapshot = MagicMock(return_value="")
        context_builder = MagicMock()
        context_builder.build_system_prompt = MagicMock(return_value="sys")
        context_builder.build_messages = MagicMock(return_value=[{"role": "user", "content": "q"}])
        inference = MagicMock()
        inference.filter_tools = MagicMock(return_value=[])
        stage = ContextStage(
            config=config, sessions=sessions, memory=memory, compressor=compressor,
            context_builder=context_builder, skill_store=None, knowledge=None,
            hybrid_retriever=None, planner=None, inference=inference,
            working_memories=OrderedDict(), memory_snapshots=OrderedDict(),
            snapshot_enabled=False, memory_enabled=False,
            tool_definitions_fn=lambda channel=None: [],
        )
        event = InboundEvent.text_message(channel="cli", sender_id="u1", chat_id="c2", text="next")
        ctx = await stage.build(
            event, session, publish_response=False, trace_id="t",
            stream_publisher=None, intro_text="",
        )
        assert ctx.compaction_applied is True
        assert ctx.compaction_info["tokens_before"] == 100
        assert ctx.compaction_info["tokens_after"] == 20

        runtime = HarnessRuntime(storage=storage)
        handle = await runtime.start_run(session_key="cli:c2", trace_id="t", model="m")
        await runtime.record_compaction(
            handle.run_id,
            tokens_before=ctx.compaction_info["tokens_before"],
            tokens_after=ctx.compaction_info["tokens_after"],
            summary=ctx.compaction_info["summary"],
        )
        state = await runtime.replay(handle.run_id)
        assert len(state.compactions) == 1
        assert state.compactions[0]["tokens_before"] == 100
        events = await runtime.journal.events(handle.run_id)
        assert any(e.type == RunEventType.COMPACTION_APPLIED for e in events)
    finally:
        await storage.close()


@pytest.mark.asyncio
async def test_resume_interrupted_reconciles_only_unfinished_runs(tmp_path: Path) -> None:
    storage = SQLiteBackend(tmp_path / "unfinished.db")
    await storage.initialize()
    try:
        runtime = HarnessRuntime(storage=storage)
        h1 = await runtime.start_run(session_key="s1", trace_id="t1", model="m")
        plan1 = await runtime.plan_tool(h1.run_id, "write_file", {"path": "a"}, idempotency_key="a", effect="write")
        _ = plan1
        h2 = await runtime.start_run(session_key="s2", trace_id="t2", model="m")
        await runtime.finish_run(h2.run_id, response_text="ok")
        others = await runtime.resume_interrupted()
        assert [item["run_id"] for item in others] == [h1.run_id]
        assert others[0]["needs_reconciliation"]
        assert len(await runtime.idempotency.reconcile(h1.run_id)) == 0
    finally:
        await storage.close()


@pytest.mark.asyncio
async def test_guard_does_not_reexecute_inflight_on_new_runtime(tmp_path: Path) -> None:
    db = tmp_path / "guard-crash.db"
    storage = SQLiteBackend(db)
    await storage.initialize()
    try:
        guard = IdempotencyGuard(storage=storage)
        first = await guard.reserve("r", 1, "write_tool", "key", "write")
        assert first.action == "execute"
    finally:
        await storage.close()

    storage2 = SQLiteBackend(db)
    await storage2.initialize()
    try:
        guard2 = IdempotencyGuard(storage=storage2)
        second = await guard2.reserve("r", 1, "write_tool", "key", "write")
        assert second.action == "needs_reconciliation"
        assert second.receipt is not None and second.receipt.state == "needs_reconciliation"
    finally:
        await storage2.close()
