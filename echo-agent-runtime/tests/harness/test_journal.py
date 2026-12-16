"""Append-only journal, fingerprints, pure fold replay and fork/diff tests."""

from __future__ import annotations

from pathlib import Path

import pytest

from echo_agent.harness.events import RunEventType, build_fingerprint
from echo_agent.harness.journal import RunJournal
from echo_agent.harness.state import fold_events
from echo_agent.storage.sqlite import SQLiteBackend


@pytest.mark.asyncio
async def test_journal_append_order_and_pure_fold(tmp_path: Path) -> None:
    storage = SQLiteBackend(tmp_path / "journal.db")
    await storage.initialize()
    try:
        journal = RunJournal(storage=storage)
        run_id = "run-1"
        e1 = await journal.append(
            run_id, RunEventType.RUN_STARTED,
            {"session_key": "cli:1", "trace_id": "t1", "model": "m1"},
            fingerprint=build_fingerprint(model="m1").to_dict(),
        )
        e2 = await journal.append(
            run_id, RunEventType.CONTEXT_ASSEMBLED,
            {"message_count": 2},
            fingerprint=build_fingerprint(
                model="m1",
                system_prompt="sys",
                tool_schemas=[{"name": "a"}],
                policy_version="p1",
            ).to_dict(),
        )
        e3 = await journal.append(run_id, RunEventType.LLM_REQUESTED, {"model": "m1"})
        e4 = await journal.append(
            run_id, RunEventType.LLM_COMPLETED,
            {"model": "m1", "usage": {"input_tokens": 10, "output_tokens": 5, "cost_usd": 0.01}},
        )
        assert [e1.step_id, e2.step_id, e3.step_id, e4.step_id] == [1, 2, 3, 4]
        state = await journal.fold(run_id)
        assert state.status == "running"
        assert state.session_key == "cli:1"
        assert state.llm_requests == 1
        assert state.llm_completions == 1
        assert state.usage["input_tokens"] == 10
        assert state.usage["output_tokens"] == 5
        assert state.policy_version == "p1"
        assert state.system_prompt_hash
        assert state.tool_schema_hash

        # Pure fold: replaying the same events twice produces identical state.
        events = await journal.events(run_id)
        assert fold_events(events, run_id=run_id).to_dict() == state.to_dict()

        await journal.append(run_id, RunEventType.RUN_FINISHED, {"response_hash": "h"})
        final_state = await RunJournal(storage=storage).fold(run_id)
        assert final_state.status == "completed"
        assert final_state.is_terminal
    finally:
        await storage.close()


@pytest.mark.asyncio
async def test_journal_fork_and_diff(tmp_path: Path) -> None:
    storage = SQLiteBackend(tmp_path / "fork.db")
    await storage.initialize()
    try:
        journal = RunJournal(storage=storage)
        run_id = "orig"
        await journal.append(run_id, RunEventType.RUN_STARTED, {"session_key": "s"})
        e2 = await journal.append(run_id, RunEventType.LLM_REQUESTED, {"model": "m"})
        await journal.append(run_id, RunEventType.LLM_COMPLETED, {"content_hash": "a"})
        await journal.append(run_id, RunEventType.TOOL_PLANNED, {
            "tool_name": "write_file", "effect": "write", "idempotency_key": "k1",
            "artifact_hash": "h1", "step_id": 4,
        })

        forked = await journal.fork(run_id, e2.step_id, new_run_id="fork-1")
        assert forked == "fork-1"
        fork_events = await journal.events("fork-1")
        assert len(fork_events) == 2
        assert fork_events[0].step_id == 1
        assert fork_events[-1].step_id == 2

        fork_state = await journal.fold("fork-1")
        orig_at_2 = await journal.fold(run_id, until_step=2)
        fork_dict = {k: v for k, v in fork_state.to_dict().items() if k != "run_id"}
        orig_dict = {k: v for k, v in orig_at_2.to_dict().items() if k != "run_id"}
        assert fork_dict == orig_dict

        # Diverge the fork, then diff.
        await journal.append("fork-1", RunEventType.LLM_COMPLETED, {"content_hash": "b"})
        diff = await journal.diff(run_id, "fork-1")
        assert diff["equal"] is False
        assert diff["diverged_at_step"] == 3
        assert "tool_executions" in diff["state_diff"] or "planned_tools" in diff["state_diff"]

        # Extending the fork with a new event changes its state deterministically.
        await journal.append("fork-1", RunEventType.RUN_FINISHED, {"response_hash": "x"})
        assert (await journal.fold("fork-1")).status == "completed"
    finally:
        await storage.close()


@pytest.mark.asyncio
async def test_journal_memory_fallback_and_payload_roundtrip() -> None:
    journal = RunJournal()
    await journal.append("mem", RunEventType.RUN_STARTED, {"session_key": "x"})
    event = await journal.append("mem", RunEventType.TOOL_EXECUTED, {
        "tool_name": "t", "success": True, "replayed": False,
    })
    assert event.step_id == 2
    payloads = await journal.replay_payloads("mem")
    assert [p["type"] for p in payloads] == ["RunStarted", "ToolExecuted"]
    assert (await journal.fold("mem")).tool_executions[0]["tool_name"] == "t"
