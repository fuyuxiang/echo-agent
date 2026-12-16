"""Cross-component regressions for the durable runtime and user-visible output."""

import asyncio
import json
from unittest.mock import AsyncMock, MagicMock

import pytest
import pytest_asyncio

from echo_agent.agent.approval_gate import ApprovalGate
from echo_agent.agent.loop import AgentLoop
from echo_agent.agent.tools.artifact import ArtifactFinalizeTool, ArtifactValidateTool
from echo_agent.agent.tools.registry import ToolRegistry
from echo_agent.agent.tools.skills import LoadSkillTool
from echo_agent.artifacts import ArtifactStore
from echo_agent.bus.delivery import DeliveryResult, DeliveryStage
from echo_agent.bus.events import InboundEvent
from echo_agent.bus.queue import MessageBus
from echo_agent.cli.doctor_cmd import collect_doctor_checks
from echo_agent.config.schema import Config
from echo_agent.harness.audit import TamperEvidentAuditLog, sanitize_output
from echo_agent.harness.context_budget import LayeredTokenBudget, estimate_text_tokens
from echo_agent.harness.events import sha256_text
from echo_agent.harness.runtime import HarnessRuntime
from echo_agent.memory.store import MemoryStore
from echo_agent.memory.types import MemoryEntry
from echo_agent.models.provider import LLMResponse, ToolCallRequest
from echo_agent.observability.raw_trace_exporter import export_harness_run
from echo_agent.permissions.manager import ApprovalManager
from echo_agent.storage.sqlite import SQLiteBackend
from echo_agent.tools import ToolExecutionContext, ToolResult, build_idempotency_key
from tests.harness.fakes import CountingTool, RecordedLLMProvider


@pytest_asyncio.fixture
async def db(tmp_path):
    backend = SQLiteBackend(tmp_path / "runtime.db")
    await backend.initialize()
    try:
        yield backend
    finally:
        await backend.close()


def settings(tmp_path, **harness):
    return Config.model_validate(
        {
            "workspace": str(tmp_path),
            "memory": {"enabled": False},
            "skills": {"enabled": False},
            "knowledge": {"enabled": False},
            "planning": {"enabled": False},
            "multi_agent": {"enabled": False},
            "observability": {"otel_enabled": False, "trace_enabled": False},
            "gateway": {"enabled": False},
            "agent": {"heartbeat": {"enabled": False}, "max_iterations": 1},
            "harness": harness,
        }
    )


@pytest.mark.asyncio
async def test_same_call_is_reserved_once(db):
    rt = HarnessRuntime(storage=db)
    handle = await rt.start_run(session_key="s", trace_id="t")
    registry = ToolRegistry()
    registry.set_harness(rt)
    tool = CountingTool("demo_write", effect="write")
    registry.register(tool)

    async def submit():
        ctx = ToolExecutionContext(run_id=handle.run_id, call_id="same", session_key="s")
        return await registry.execute(tool.name, {"value": "a"}, ctx)

    await asyncio.gather(submit(), submit())
    assert len(tool.calls) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["artifact_validate", "artifact_finalize"])
async def test_recheck_after_edit_observes_current_draft(tmp_path, db, name):
    rt = HarnessRuntime(storage=db)
    handle = await rt.start_run(session_key="s", trace_id="t")
    registry = ToolRegistry()
    registry.set_harness(rt)
    store = ArtifactStore(tmp_path, "artifacts", max_chunk_chars=1000, max_artifact_mb=1, allowed_extensions=[".md"])
    registry.register(ArtifactValidateTool(store))
    registry.register(ArtifactFinalizeTool(store))
    aid = (await store.create("s", filename="review.md"))["artifact_id"]
    args = {"artifact_id": aid}

    async def check(call_id):
        ctx = ToolExecutionContext(
            run_id=handle.run_id,
            call_id=call_id,
            session_key="s",
            trace_id="t",
            idempotency_key=build_idempotency_key("t", name, 0, args),
        )
        return await registry.execute(name, args, ctx)

    await check("before")
    await store.append("s", aid, sequence=0, content="a new line")
    assert (await store.validate("s", aid))["valid"]
    after = await check("after")
    assert after.success, after.error
    if name == "artifact_validate":
        assert json.loads(after.output)["valid"], after.output


@pytest.mark.asyncio
async def test_done_plan_is_not_pending_on_restart(db):
    rt = HarnessRuntime(storage=db)
    h = await rt.start_run(session_key="s", trace_id="t")
    plan = await rt.plan_tool(h.run_id, "demo_write", {}, call_id="a")
    await rt.finish_tool(plan, ToolResult(output="done"))
    recovered = await HarnessRuntime(storage=db).resume_run(h.run_id)
    assert not recovered["pending_tool_plans"]


@pytest.mark.asyncio
async def test_new_short_run_is_found_after_100_completed_runs(db):
    rt = HarnessRuntime(storage=db)
    for i in range(100):
        old = await rt.start_run(session_key="s", trace_id=str(i))
        await rt.finish_run(old.run_id)
    latest = await rt.start_run(session_key="s", trace_id="latest")
    assert latest.run_id in {s.run_id for s in await rt.list_unfinished_runs()}


@pytest.mark.asyncio
async def test_operator_retry_unblocks_next_attempt(db):
    rt = HarnessRuntime(storage=db)
    h = await rt.start_run(session_key="s", trace_id="t")
    p = await rt.plan_tool(h.run_id, "demo_write", {}, call_id="a")
    await rt.resume_run(h.run_id)
    await rt.resolve_receipt(p.receipt_id, resolution="retry")
    again = await rt.plan_tool(h.run_id, "demo_write", {}, call_id="a")
    assert again.should_execute, again.decision_reason


@pytest.mark.asyncio
async def test_default_budget_allows_report_closing_turn(tmp_path, db):
    first = ToolCallRequest(id="c1", name="artifact_create", arguments={"filename": "a.md"})
    provider = RecordedLLMProvider([LLMResponse(content="", finish_reason="tool_calls", tool_calls=[first])])
    agent = AgentLoop(MessageBus(), settings(tmp_path), provider, tmp_path, storage=db)
    try:
        await agent.process_direct_result("请生成完整报告，保存为 Markdown 文件", session_key="cli:report")
        assert agent.config.agent.artifact_completion_iterations > 0
        assert len(provider.requests) > 1
    finally:
        await agent.stop()


@pytest.mark.asyncio
async def test_over_threshold_history_reaches_compressor(tmp_path, db):
    agent = AgentLoop(MessageBus(), settings(tmp_path), RecordedLLMProvider(), tmp_path, storage=db)
    try:
        s = await agent.sessions.get_or_create("cli:demo")
        for i in range(24):
            s.add_message("user" if i % 2 == 0 else "assistant", f"constraint{i} " + "data " * 150)
        await agent.sessions.save(s)
        c = agent.compressor
        c.update_context_window(4096, 4096)
        assert c.should_compress(s.get_history())
        c.compress = AsyncMock(wraps=c.compress)
        await agent.process_direct_result("请继续", session_key="cli:demo")
        assert c.compress.await_count >= 1
    finally:
        await agent.stop()


def test_trim_keeps_tool_pairs():
    items = [
        {"role": "user", "content": "start"},
        {"role": "assistant", "tool_calls": [{"id": "a", "function": {"arguments": "x" * 100}}]},
        {"role": "tool", "tool_call_id": "a", "content": "done"},
        {"role": "assistant", "content": "ok"},
    ]
    kept = LayeredTokenBudget(100, caps={"history": 25}).fit_messages("history", items)
    assert not kept or kept[0]["role"] != "tool"


@pytest.mark.asyncio
async def test_disabled_journal_does_not_write_run_events(tmp_path, db):
    cfg = settings(tmp_path, journal_enabled=False)
    agent = AgentLoop(MessageBus(), cfg, RecordedLLMProvider(), tmp_path, storage=db)
    try:
        await agent.process_direct_result("请帮我写一行诗", session_key="cli:demo")
        assert not await db.fetch_sql("SELECT type FROM harness_run_events")
    finally:
        await agent.stop()


@pytest.mark.asyncio
async def test_failed_prompt_has_no_pending_approval(tmp_path, db):
    rt = HarnessRuntime(storage=db)
    h = await rt.start_run(session_key="s", trace_id="t")
    gate = ApprovalGate(
        config=settings(tmp_path),
        approval=ApprovalManager(durable_store=rt.approvals),
        inference=MagicMock(),
        bus=MessageBus(),
        harness_runtime=rt,
    )
    gate._publish_approval_request = AsyncMock(return_value=DeliveryResult(DeliveryStage.FAILED, "demo"))
    event = InboundEvent.text_message("demo", "sender", "demo", "hello")
    result = await gate._manual_approval_flow(
        "demo",
        {},
        "sender",
        "demo",
        event,
        True,
        MagicMock(),
        frozenset(),
        "s",
        "p",
        run_id=h.run_id,
        step_id=1,
    )
    assert result.denial
    assert not await rt.approvals.list_pending(h.run_id)


def test_expired_fact_stays_out_of_snapshot(tmp_path):
    store = MemoryStore(tmp_path / "facts")
    old = store.add(
        MemoryEntry(key="old_location", content="EXPIRED_TOWN", valid_until="2020-04-15T10:00:00", pinned=True)
    )
    assert not old.is_temporally_valid()
    assert "EXPIRED_TOWN" not in store.get_snapshot()


@pytest.mark.asyncio
async def test_skill_budget_covers_linked_files():
    store = MagicMock()
    store.read_skill.return_value = "A short skill"
    store.list_files.return_value = [f"files/reference-{i:03}.md" for i in range(100)]
    result = await LoadSkillTool(store, max_tokens=64).execute({"name": "demo"})
    assert estimate_text_tokens(result.output) <= 64


def test_date_survives_tool_output():
    assert "2026-12-16" in sanitize_output("date=2026-12-16")


def test_doctor_accepts_valid_audit_file(tmp_path):
    cfg = settings(tmp_path, audit_chain_hmac_key="local-test-only")
    path = tmp_path / cfg.storage.logs_dir / "audit_chain.jsonl"
    chain = TamperEvidentAuditLog(path, hmac_key=cfg.harness.audit_chain_hmac_key)
    chain.append("demo", {"text": "hello"})
    assert chain.verify()[0]
    assert next(c["status"] for c in collect_doctor_checks(config=cfg) if c["name"] == "audit_chain") == "ok"


@pytest.mark.asyncio
async def test_llm_event_preserves_prompt_fingerprint():
    rt = HarnessRuntime()
    h = await rt.start_run(session_key="s", trace_id="t")
    await rt.record_context(h.run_id, system_prompt="real prompt")
    await rt.record_llm_requested(h.run_id, messages=[])
    assert (await rt.replay(h.run_id)).system_prompt_hash == sha256_text("real prompt")


@pytest.mark.asyncio
async def test_export_retains_numeric_usage(tmp_path):
    rt = HarnessRuntime()
    h = await rt.start_run(session_key="s", trace_id="t")
    await rt.record_llm_completed(h.run_id, usage={"input_tokens": 26, "output_tokens": 12})
    path = await export_harness_run(rt, h.run_id, tmp_path)
    data = [json.loads(line) for line in path.read_text().splitlines()]
    row = next(row for row in data if row["type"] == "run_state")
    assert row["state"]["usage"]["input_tokens"] == 26


@pytest.mark.asyncio
@pytest.mark.parametrize("key", ["", "stable"])
async def test_reservation_is_atomic_across_connections(tmp_path, db, key):
    other = SQLiteBackend(tmp_path / "runtime.db")
    await other.initialize()
    try:
        first, second = HarnessRuntime(storage=db), HarnessRuntime(storage=other)
        handle = await first.start_run(session_key="s", trace_id="t")
        await asyncio.gather(first.ensure_schema(), second.ensure_schema())

        async def plan(rt):
            return await rt.plan_tool(handle.run_id, "write", {}, idempotency_key=key, call_id="c")

        plans = await asyncio.gather(plan(first), plan(second))
        assert sorted(p.decision for p in plans) == ["execute", "needs_reconciliation"]
        assert plans[0].receipt_id == plans[1].receipt_id
        for rt in (first, second):
            assert len((await rt.resume_run(handle.run_id))["needs_reconciliation"]) == 1
        await first.resolve_receipt(plans[0].receipt_id, resolution="retry")
        retry = await asyncio.gather(plan(first), plan(second))
        assert sum(p.should_execute for p in retry) == 1
        await second.finish_tool(next(p for p in retry if p.should_execute), ToolResult(output="ok"))
        assert (await plan(first)).decision == "replay"
        assert not (await first.resume_run(handle.run_id))["pending_tool_plans"]
    finally:
        await other.close()


@pytest.mark.asyncio
async def test_storage_failure_rolls_back_plan_and_prevents_execution(db, monkeypatch):
    rt = HarnessRuntime(storage=db)
    run = await rt.start_run(session_key="s", trace_id="t")
    reg = ToolRegistry()
    reg.set_harness(rt)
    counter = CountingTool("side", effect="write")
    reg.register(counter)
    monkeypatch.setattr(rt.idempotency, "reserve_locked", AsyncMock(side_effect=OSError("storage unavailable")))
    result = await reg.execute("side", {}, ToolExecutionContext(run_id=run.run_id, call_id="id"))
    assert not result.success and result.metadata["not_executed"] and not counter.calls
    assert not (await rt.replay(run.run_id)).planned_tools


@pytest.mark.asyncio
async def test_hard_cap_beats_report_default_and_status_is_truthful(tmp_path, db):
    first = ToolCallRequest(id="a", name="artifact_create", arguments={"filename": "draft.md"})
    provider = RecordedLLMProvider([LLMResponse(content="", finish_reason="tool_calls", tool_calls=[first])])
    agent = AgentLoop(MessageBus(), settings(tmp_path, budget={"max_steps": 1}), provider, tmp_path, storage=db)
    tracer = MagicMock()
    agent.tracer.set_otel_tracer(tracer)
    agent._genai_telemetry._tracer = tracer
    try:
        result = await agent.process_direct_result("请生成报告，保存为 Markdown 文件", session_key="cli:doc")
        assert len(provider.requests) == 1
        assert sum(c.args[0] == "gen_ai.chat" for c in tracer.start_span.call_args_list) == len(provider.requests)
        assert result.task_incomplete and result.termination_reason == "budget_exceeded"
        assert "已保存可恢复" not in result.response_text
        assert "继续" in result.response_text
        (run_id,) = await agent._harness.journal.list_runs()
        assert (await agent._harness.replay(run_id)).status == "budget_exceeded"
        assert not await agent._harness.list_unfinished_runs()
    finally:
        await agent.stop()


@pytest.mark.asyncio
async def test_cancelled_model_is_not_recovered_as_running(tmp_path, db):
    started = asyncio.Event()

    async def wait(request):
        started.set()
        await asyncio.Future()

    agent = AgentLoop(MessageBus(), settings(tmp_path), RecordedLLMProvider(on_call=wait), tmp_path, storage=db)
    try:
        pending = asyncio.create_task(agent.process_direct_result("请说你好", session_key="cli:stop"))
        await asyncio.wait_for(started.wait(), 3)
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
        (run_id,) = await agent._harness.journal.list_runs()
        assert (await agent._harness.replay(run_id)).status == "cancelled"
        assert not await agent._harness.resume_interrupted()
    finally:
        await agent.stop()


@pytest.mark.asyncio
async def test_model_deadline_cancels_wait_and_usage_is_shared():
    from echo_agent.harness.budgets import BudgetLimits, HardBudgetExceeded, RunBudget
    from tests.harness.test_budgets import _ctx, _stage

    provider = RecordedLLMProvider(on_call=lambda _: asyncio.sleep(10))
    stage = _stage(provider, ToolRegistry())
    budget = RunBudget(BudgetLimits(max_wall_time_sec=0.05))
    result = await asyncio.wait_for(stage.run(_ctx(budget=budget)), timeout=1)
    assert result.termination_reason == "budget_exceeded"
    assert "max_wall_time_sec" in result.response_text
    shared = RunBudget(BudgetLimits(max_output_tokens=3))
    async with shared.model_window([], []) as cap:
        assert cap == 3
        shared.record_llm_usage(output_tokens=3)
    with pytest.raises(HardBudgetExceeded):
        async with shared.model_window([], []):
            pytest.fail("exhausted allowance admitted another request")


@pytest.mark.asyncio
async def test_context_diagnostic_and_reset(tmp_path, db):
    provider = RecordedLLMProvider()
    agent = AgentLoop(MessageBus(), settings(tmp_path), provider, tmp_path, storage=db)
    try:
        session_key = "cli:check"
        agent.compressor.update_context_window(16000, 16000)
        await agent.process_direct_result("say hello", session_key=session_key)
        snapshot = agent._last_context_budgets[session_key]
        assert snapshot["request_tokens"] > 0
        assert snapshot["layers"]["system"]["used"] > 0
        assert snapshot["layers"]["tools"]["used"] > 0
        s = await agent.sessions.get_or_create(session_key)
        n = len(s.messages)
        await agent.process_direct_result("/context inspect", session_key=session_key)
        assert len(s.messages) == n
        await agent.reset_session_state(session_key)
        assert not agent._last_context_budgets
    finally:
        await agent.stop()


@pytest.mark.asyncio
async def test_scheduler_reclaims_idle_sessions_and_unstarted_work():
    from echo_agent.agent.background import BackgroundScheduler
    from echo_agent.harness.lanes import LaneScheduler

    lanes = LaneScheduler(maintenance_concurrency=1)
    bg = BackgroundScheduler(3)
    bg.set_lane_scheduler(lanes)
    try:
        await asyncio.gather(*(lanes.submit(f"session:{i}", lambda: asyncio.sleep(0)) for i in range(12)))
        work = [asyncio.sleep(10) for _ in range(3)]
        for coro in work:
            bg.spawn(coro)
        await asyncio.sleep(0.02)
        await bg.aclose()
        assert bg._slot_load == 0
        assert all(coro.cr_frame is None for coro in work)
        await asyncio.sleep(0.6)
        assert not any(k.startswith("session:") for k in lanes.stats()["lanes"])
    finally:
        await lanes.close()


@pytest.mark.asyncio
async def test_nested_delegate_can_progress_with_one_slot():
    from echo_agent.agent.multi_agent.models import WorkerResult
    from echo_agent.agent.tools.delegate import DelegateTool
    from echo_agent.harness.lanes import LaneScheduler

    lanes = LaneScheduler(subagent_concurrency=1)
    tool = DelegateTool(
        provider=RecordedLLMProvider(),
        tool_registry=ToolRegistry(),
        worker_registry=MagicMock(),
        approval_gate=MagicMock(),
        credentials=None,
        lane_scheduler=lanes,
    )
    tool._executor.run = AsyncMock(return_value=WorkerResult(task_index=0, output="ok"))
    try:
        parent = lanes.submit("subagent", lambda: tool.execute({"goal": "summarize"}))
        result = await asyncio.wait_for(parent, timeout=1)
        assert result.success
        tool._executor.run.assert_awaited_once()
    finally:
        await lanes.close()


@pytest.mark.asyncio
async def test_async_pipeline_hooks_are_awaited():
    from echo_agent.harness.tool_pipeline import ToolExecutionPipeline

    validate = AsyncMock(return_value=ToolResult(success=False, error="invalid"))
    pipeline = ToolExecutionPipeline(stage_hooks={"validate": validate})
    tool = CountingTool("sample")
    result = await pipeline.precheck(tool, {})
    assert result.error == "invalid"
    validate.assert_awaited_once()


def test_doctor_resolves_selected_workspace_offline(tmp_path, monkeypatch):
    cfg = tmp_path / "config.yaml"
    cfg.write_text("workspace: ./other\ngateway:\n  enabled: true\n")
    connect = MagicMock()
    monkeypatch.setattr("socket.create_connection", connect)
    checks = collect_doctor_checks(str(cfg), str(tmp_path / "chosen"))
    assert str(tmp_path / "chosen") in next(c["detail"] for c in checks if c["name"] == "sqlite_migrations")
    connect.assert_not_called()


def test_temporal_boundaries_and_numeric_metadata():
    from datetime import datetime

    entry = MemoryEntry(key="k", content="fact", valid_from="2099-01-01T00:00:00+08:00")
    assert not entry.is_temporally_valid(datetime.fromisoformat("2098-12-31T15:59:59+00:00"))
    assert entry.is_temporally_valid(datetime.fromisoformat("2098-12-31T16:00:00+00:00"))
    assert sanitize_output("2026-12-16 project=123456789012") == "2026-12-16 project=123456789012"
    assert "13800138000" not in sanitize_output("电话 13800138000")


@pytest.mark.asyncio
async def test_a2a_returns_question_without_polling_and_obeys_deadline():
    from echo_agent.a2a.client import A2AClient
    from echo_agent.a2a.models import A2ATask, TaskState

    client = A2AClient()
    client.send_task = AsyncMock(return_value=A2ATask(state=TaskState.INPUT_REQUIRED))
    client.get_task = AsyncMock()
    asked = await client.delegate_task("local", "go")
    assert asked.state == TaskState.INPUT_REQUIRED
    client.send_task.return_value = A2ATask(state=TaskState.WORKING)
    result = await client.delegate_task("local", "answer", task_id=asked.id, wait_timeout=0.01, poll_interval=5)
    assert result.state == TaskState.WORKING
    client.get_task.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "protocol, expected", [("2025-06-18", ["initialize"]), ("2026-07-28", ["initialize", "server/discover"])]
)
async def test_mcp_handshake_keeps_transport_in_sync(protocol, expected):
    from echo_agent.mcp.client import MCPClient

    transport = MagicMock()
    transport.connect = AsyncMock()
    transport.send = AsyncMock()
    transport.receive = AsyncMock(side_effect=lambda: None)
    transport.close = AsyncMock()
    client = MCPClient("local", transport)
    client._read_loop = AsyncMock(side_effect=asyncio.Event().wait)
    client._request = AsyncMock(side_effect=[{"protocolVersion": protocol}, {"protocolVersions": ["2025-06-18"]}])
    try:
        await client.connect()
        assert [call.args[0] for call in client._request.await_args_list] == expected
        transport.set_protocol_version.assert_called_with(client.protocol_version)
    finally:
        await client.disconnect()


@pytest.mark.asyncio
async def test_off_switch_restores_original_assembly(tmp_path, db):
    agent = AgentLoop(MessageBus(), settings(tmp_path, enabled=False), RecordedLLMProvider(), tmp_path, storage=db)
    try:
        await agent.process_direct_result("hello", session_key="cli:off")
        assert agent._harness is None
        assert agent.tools._pipeline is None
        assert not agent._last_context_budgets
    finally:
        await agent.stop()


@pytest.mark.asyncio
async def test_approval_ttl_and_nonwaiting_decision_survive_restart(tmp_path, db):
    from tests.harness.fakes import FakeClock

    clock = FakeClock()
    rt = HarnessRuntime(storage=db, clock=clock)
    run = await rt.start_run(session_key="s", trace_id="t")
    path = tmp_path / "approvals.json"
    mgr = ApprovalManager(store_path=path, durable_store=rt.approvals, clock=clock)
    gate = ApprovalGate(
        config=settings(tmp_path, approval_ttl_seconds=7),
        approval=mgr,
        inference=MagicMock(),
        bus=MessageBus(),
        harness_runtime=rt,
    )
    gate._is_interactive_channel = lambda _: True
    await gate._manual_approval_flow(
        "demo",
        {},
        "u",
        "cli",
        None,
        False,
        MagicMock(),
        frozenset(),
        "s",
        "p",
        run_id=run.run_id,
        step_id=1,
    )
    (pending,) = await rt.approvals.list_pending(run.run_id)
    assert pending.expires_at == clock() + 7
    restored = ApprovalManager(store_path=path, durable_store=rt.approvals, clock=clock)
    restored.bind_runtime(rt)
    assert restored.deny(pending.approval_id, decided_by="u")
    await restored.sync_pending()
    assert not await rt.approvals.list_pending(run.run_id)
    state = await rt.replay(run.run_id)
    assert state.approvals[pending.approval_id]["decision"] == "denied"


@pytest.mark.asyncio
async def test_one_otel_chat_span_and_numeric_cost(tmp_path, db):
    provider = RecordedLLMProvider(
        [
            LLMResponse(
                content="ok", model="m", finish_reason="stop", usage={"prompt_tokens": 10, "completion_tokens": 5}
            )
        ]
    )
    agent = AgentLoop(MessageBus(), settings(tmp_path), provider, tmp_path, storage=db)
    tracer = MagicMock()
    agent.tracer.set_otel_tracer(tracer)
    agent._genai_telemetry._tracer = tracer
    agent._inference_stage._estimate_cost_safe = lambda *_: 0.125
    try:
        await agent.process_direct_result("hello", session_key="cli:observe")
        assert sum(c.args[0] == "gen_ai.chat" for c in tracer.start_span.call_args_list) == 1
        records = agent._genai_telemetry.spans()
        (span,) = [s for s in records if s["kind"] == "llm"]
        assert span["attributes"]["echo_agent.cost_usd"] == 0.125
        assert {"context", "run"} <= {s["kind"] for s in records}
    finally:
        await agent.stop()


@pytest.mark.asyncio
async def test_worker_uses_shared_remaining_output():
    from echo_agent.agent.multi_agent.runtime import WorkerExecutor
    from echo_agent.harness.budgets import BudgetLimits, RunBudget

    provider = RecordedLLMProvider()
    provider.chat_with_retry = AsyncMock(
        return_value=LLMResponse(
            content="ok",
            finish_reason="stop",
            model="test",
            usage={"input_tokens": 5, "output_tokens": 2},
        )
    )
    budget = RunBudget(BudgetLimits(max_output_tokens=3))
    budget.record_llm_usage(output_tokens=1)
    worker = WorkerExecutor(provider=provider)
    params = dict(task_index=0, goal="test", tool_defs=[], tool_executor=AsyncMock(), run_budget=budget)
    result = await worker.run(**params)
    assert result.status == "completed"
    assert provider.chat_with_retry.await_args.kwargs["max_tokens"] == 2
    assert budget.input_tokens == 5 and budget.output_tokens == 3
    await worker.run(**params)
    assert provider.chat_with_retry.await_count == 1


@pytest.mark.asyncio
async def test_write_timeout_retains_unknown_outcome(db):
    rt = HarnessRuntime(storage=db)
    run = await rt.start_run(session_key="s", trace_id="t")
    registry = ToolRegistry()
    registry.set_harness(rt)
    tool = CountingTool("write_once", effect="write")
    tool.execute = AsyncMock(side_effect=asyncio.TimeoutError)
    tool.max_retries = 2
    registry.register(tool)
    ctx = ToolExecutionContext(run_id=run.run_id, call_id="same")
    result = await registry.execute("write_once", {}, ctx)
    assert not result.success and result.metadata["needs_reconciliation"]
    assert not (await registry.execute("write_once", {}, ctx)).success
    assert len((await rt.resume_run(run.run_id))["needs_reconciliation"]) == 1
    tool.execute.assert_awaited_once()


@pytest.mark.asyncio
async def test_local_isolation_switch_routes_through_backend(tmp_path, monkeypatch):
    from echo_agent.agent.executors import base
    from echo_agent.agent.tools import discover_tools
    from echo_agent.harness.sandbox import LocalOSIsolationBackend, SandboxCommand

    cfg = settings(tmp_path, sandbox_os_isolation=True)
    cfg.tools.exec.enabled = True
    cfg.tools.exec.host = "local"
    tools = discover_tools(cfg, tmp_path, MessageBus())
    shell = next(t for t in tools if t.name == "exec")
    wrap = MagicMock(return_value=SandboxCommand("test-wrapper", ["example"]))
    monkeypatch.setattr(LocalOSIsolationBackend, "wrap", wrap)
    spawn = AsyncMock(return_value=MagicMock(returncode=0))
    monkeypatch.setattr(base, "spawn_exec", spawn)
    monkeypatch.setattr(base, "communicate_owned", AsyncMock(return_value=(b"ok", b"")))
    response = await shell._executor.execute(base.ExecRequest("echo ok"))
    assert response.success and spawn.await_args.args == ("test-wrapper", "example")
    wrap.assert_called_once()


def test_audit_append_does_not_rescan_history(tmp_path, monkeypatch):
    from pathlib import Path

    audit = TamperEvidentAuditLog(tmp_path / "trace.jsonl")
    first = audit.append("sample", {"text": "example" * 3000})
    with monkeypatch.context() as m:
        m.setattr(Path, "read_text", MagicMock(side_effect=AssertionError("full scan")))
        second = audit.append("sample", {"value": 2})
    assert second["prev_hash"] == first["hash"]
    assert audit.verify()[0]


@pytest.mark.asyncio
@pytest.mark.parametrize("journal_enabled", [True, False])
async def test_lost_receipt_after_write_is_visible_until_resolved(tmp_path, db, monkeypatch, journal_enabled):
    config = settings(tmp_path, journal_enabled=journal_enabled)
    rt = HarnessRuntime(storage=db, config=config)
    run = await rt.start_run(session_key="s", trace_id="t")
    registry = ToolRegistry()
    registry.set_harness(rt)
    tool = CountingTool("record", effect="write")
    registry.register(tool)
    ctx = ToolExecutionContext(run_id=run.run_id, call_id="external")
    monkeypatch.setattr(rt.idempotency, "complete", AsyncMock(side_effect=OSError("disk full")))
    result = await registry.execute(tool.name, {}, ctx)
    assert not result.success and result.metadata["needs_reconciliation"]
    assert len(tool.calls) == 1
    await rt.finish_run(run.run_id, termination_reason="cancelled")
    restart = HarnessRuntime(storage=db, config=config)
    assert not await restart.list_unfinished_runs()
    for _ in range(2):
        (item,) = await restart.resume_interrupted()
        (unresolved,) = item["needs_reconciliation"]
        assert unresolved["receipt_id"] == result.metadata["receipt_id"]
        assert not (await restart.plan_tool(run.run_id, tool.name, {}, call_id=ctx.call_id)).should_execute
    await restart.resolve_receipt(unresolved["receipt_id"])
    assert not await restart.resume_interrupted()
    duplicate = await restart.plan_tool(run.run_id, tool.name, {}, call_id=ctx.call_id)
    assert duplicate.decision == "replay" and duplicate.replay_result.success


@pytest.mark.asyncio
async def test_journal_only_failure_preserves_confirmed_result(db, monkeypatch):
    rt = HarnessRuntime(storage=db)
    run = await rt.start_run(session_key="s", trace_id="t")
    registry = ToolRegistry()
    registry.set_harness(rt)
    tool = CountingTool("record", effect="write")
    registry.register(tool)
    ctx = ToolExecutionContext(run_id=run.run_id, call_id="external")
    monkeypatch.setattr(rt.journal, "append", AsyncMock(side_effect=OSError("disk full")))
    assert (await registry.execute(tool.name, {}, ctx)).success
    assert (await registry.execute(tool.name, {}, ctx)).success
    assert len(tool.calls) == 1


@pytest.mark.asyncio
async def test_confirmed_success_replaces_failure_payload(db):
    rt = HarnessRuntime(storage=db)
    run = await rt.start_run(session_key="s", trace_id="t")
    plan = await rt.plan_tool(run.run_id, "record", {}, call_id="external")
    await rt.finish_tool(plan, ToolResult(success=False, error="unknown"))
    await rt.resolve_receipt(plan.receipt_id, resolution="succeeded")
    duplicate = await rt.plan_tool(run.run_id, "record", {}, call_id="external")
    assert duplicate.decision == "replay" and duplicate.replay_result.success


@pytest.mark.asyncio
async def test_pending_approval_sync_tolerates_temporary_store_failure():
    store = MagicMock()
    store.list_pending = AsyncMock(side_effect=[OSError("unavailable"), []])
    approvals = ApprovalManager(durable_store=store)
    await approvals.sync_pending()
    await approvals.sync_pending()
    assert store.list_pending.await_count == 2


def test_console_export_flush_after_capture_closed():
    from io import StringIO
    from echo_agent.observability.telemetry import _ConsoleOutput

    capture = StringIO()
    output = _ConsoleOutput(capture)
    assert output.write("still active") == 12
    output.flush()
    assert capture.getvalue() == "still active"
    capture.close()
    assert output.write("late shutdown") == 0
    output.flush()


@pytest.mark.asyncio
@pytest.mark.parametrize("profile", ["minimal", "messaging", "coding", "full"])
async def test_skill_tool_visible_and_callable_in_each_profile(profile, tmp_path):
    from types import SimpleNamespace
    from echo_agent.agent.context import build_skills_context
    from echo_agent.agent.tools import discover_tools

    cfg = settings(tmp_path)
    cfg.skills.enabled = True
    cfg.tools.profile = profile
    store = MagicMock()
    store.list_all.return_value = [SimpleNamespace(name="alpha")]
    store.read_skill.return_value = "use this skill"
    store.list_files.return_value = []
    registry = ToolRegistry(config=cfg)
    for tool in discover_tools(cfg, tmp_path, MessageBus(), skill_store=store):
        if tool.name in {"load_skill", "skill_view", "skills_list", "skill_manage"}:
            registry.register(tool)
    names = {item["function"]["name"] for item in registry.get_ready_definitions()}
    assert "load_skill" in names
    guidance = build_skills_context(store, available_tools=names)
    assert "`load_skill`" in guidance
    assert ("`skill_manage`" in guidance) == ("skill_manage" in names)
    assert (await registry.execute("load_skill", {"name": "alpha"})).output == "use this skill"
    restricted = build_skills_context(store, available_tools={"load_skill"})
    assert "`skill_view`" not in restricted and "`skills_list`" not in restricted
    assert not build_skills_context(store, available_tools=set())


@pytest.mark.asyncio
async def test_compaction_only_replaces_the_selected_history(tmp_path, db):
    from echo_agent.agent.compression.types import CompressionResult

    cfg = settings(tmp_path)
    cfg.session.max_history_messages = 4
    agent = AgentLoop(MessageBus(), cfg, RecordedLLMProvider(), tmp_path, storage=db)
    try:
        session = await agent.sessions.get_or_create("cli:bounded")
        for i in range(8):
            session.add_message("assistant" if i % 2 else "user", f"turn-{i}")
        await agent.sessions.save(session)
        agent.compressor.should_compress = MagicMock(return_value=True)
        agent.compressor.compress = AsyncMock(
            return_value=CompressionResult(
                messages=[{"role": "user", "content": "summary"}],
                stats=MagicMock(),
                was_compressed=True,
                tokens_before=20,
                tokens_after=5,
            )
        )
        await agent.process_direct_result("continue", session_key="cli:bounded")
        assert [m["content"] for m in session.messages[:5]] == ["turn-0", "turn-1", "turn-2", "turn-3", "summary"]
    finally:
        await agent.stop()


@pytest.mark.asyncio
async def test_http_cancel_reports_the_same_outcome_to_the_waiting_sender():
    from echo_agent.a2a.models import AgentCard, A2ATask, TaskState
    from echo_agent.a2a.server import A2AServer

    started = asyncio.Event()

    class Processor:
        async def process_direct(self, text, **kwargs):
            started.set()
            await asyncio.Future()

    server = A2AServer(Processor(), AgentCard(name="test", description="local", url="http://localhost"))

    async def rpc(method):
        params = {"id": "job", "message": {"role": "user", "parts": [{"type": "text", "text": "wait"}]}}
        request = MagicMock()
        request.json = AsyncMock(return_value={"jsonrpc": "2.0", "method": method, "params": params, "id": 1})
        response = await server._handle_rpc(request)
        return A2ATask.from_dict(json.loads(response.body)["result"])

    sending = asyncio.create_task(rpc("tasks/send"))
    await asyncio.wait_for(started.wait(), timeout=2)
    assert (await rpc("tasks/cancel")).state == TaskState.CANCELED
    assert (await asyncio.wait_for(sending, timeout=2)).state == TaskState.CANCELED
    assert (await rpc("tasks/get")).state == TaskState.CANCELED
