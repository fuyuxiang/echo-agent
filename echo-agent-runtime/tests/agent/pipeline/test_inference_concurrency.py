"""Concurrency path of InferenceStage._execute_tool_batch."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from echo_agent.agent.pipeline.inference_stage import InferenceStage
from echo_agent.agent.pipeline.types import PipelineContext
from echo_agent.agent.planning.models import Plan, PlanStep, StrategyType
from echo_agent.agent.tools.filesystem import ReadFileTool, WriteFileTool
from echo_agent.agent.tools.registry import ToolRegistry
from echo_agent.models.provider import LLMResponse, ToolCallRequest
from echo_agent.tools import ToolResult


def _cfg(enabled=True, max_concurrent=4):
    c = MagicMock()
    c.skills.creation_nudge_interval = 0
    c.memory.memory_nudge_interval = 0
    c.agent.tool_concurrency.enabled = enabled
    c.agent.tool_concurrency.max_concurrent = max_concurrent
    return c


def _stage(tools, enabled=True, max_concurrent=4, *, workspace=None):
    bus = AsyncMock()
    bus.publish_outbound = AsyncMock()
    gate = AsyncMock()
    gate.check = AsyncMock(return_value=MagicMock(denial=None, approved_actions=frozenset()))
    tracer = MagicMock()
    tracer.start_span = MagicMock(return_value="s")
    tracer.end_span = MagicMock()
    tele = MagicMock()
    tele.available = False
    ic = MagicMock()
    ic.validate_response = MagicMock(return_value=[])
    cb = MagicMock()
    creds = MagicMock()
    creds.get_for_tool = MagicMock(return_value={})
    prov = AsyncMock()
    return InferenceStage(
        config=_cfg(enabled, max_concurrent), bus=bus, provider=prov, router=None,
        tools=tools, approval_gate=gate, credentials=creds, tracer=tracer,
        telemetry=tele, inference=ic, circuit_breaker=cb,
        default_model="m", max_iterations=10, workspace=workspace,
    )


def _ctx():
    ev = MagicMock()
    ev.channel = "t"
    ev.chat_id = "c"
    ev.reply_to_id = None
    ev.event_id = "e"
    ev.metadata = {}
    ev.session_key = "t:c"
    ev.sender_id = "u"
    ev.text = "hi"
    ctx = PipelineContext(event=ev, session=MagicMock(), trace_id="tr", publish_response=True)
    ctx.messages = [{"role": "user", "content": "hi"}]
    ctx.tool_defs = []
    ctx.stream_publisher = MagicMock()
    ctx.stream_publisher.on_delta = AsyncMock()
    ctx.execution_plan = None
    ctx.task_type = "chat"
    return ctx


def _tool(read_only=True):
    t = MagicMock()
    t.execution_mode = MagicMock(return_value="read_only" if read_only else "side_effect")
    return t


def _two_reads_then_stop():
    """Provider: turn 1 returns two read_file tool calls, turn 2 stops."""
    calls = [
        LLMResponse(content="", finish_reason="tool_calls", tool_calls=[
            ToolCallRequest(id="a", name="read_file", arguments={"path": "x.txt"}),
            ToolCallRequest(id="b", name="read_file", arguments={"path": "y.txt"}),
        ]),
        LLMResponse(content="done", finish_reason="stop"),
    ]
    it = iter(calls)
    return AsyncMock(side_effect=lambda **kw: next(it))


@pytest.mark.asyncio
async def test_concurrent_reads_preserve_message_order():
    reg = MagicMock()
    reg.has = MagicMock(return_value=False)
    reg.get = MagicMock(return_value=_tool(read_only=True))
    reg.execute = AsyncMock(side_effect=lambda name, args, ctx: MagicMock(
        success=True, text=f"read:{args['path']}", error=None))
    stage = _stage(reg)
    stage._provider.chat_stream_with_retry = _two_reads_then_stop()
    ctx = _ctx()
    result = await stage._run_tool_loop(ctx, ctx.messages)
    # both tool messages present, in original order a then b
    tool_msgs = [m for m in ctx.messages if m.get("role") == "tool"]
    assert [m["tool_call_id"] for m in tool_msgs] == ["a", "b"]
    assert result.total_tool_calls == 2


@pytest.mark.asyncio
async def test_concurrent_failure_isolated():
    def _exec(name, args, ctx):
        if args["path"] == "x.txt":
            raise RuntimeError("boom")
        return MagicMock(success=True, text="ok", error=None)
    reg = MagicMock()
    reg.has = MagicMock(return_value=False)
    reg.get = MagicMock(return_value=_tool(read_only=True))
    reg.execute = AsyncMock(side_effect=_exec)
    stage = _stage(reg)
    stage._provider.chat_stream_with_retry = _two_reads_then_stop()
    ctx = _ctx()
    await stage._run_tool_loop(ctx, ctx.messages)
    tool_msgs = [m for m in ctx.messages if m.get("role") == "tool"]
    # failed tool gets interrupted message, sibling still succeeds; both paired
    assert len(tool_msgs) == 2
    assert any("interrupted" in m["content"] for m in tool_msgs)
    assert any("ok" == m["content"] for m in tool_msgs)
    stage._circuit_breaker.record_failure.assert_any_call("read_file")


@pytest.mark.asyncio
async def test_concurrent_actually_parallel():
    # Measure observed concurrency directly instead of wall-clock time: a
    # serial run tops out at 1 in-flight tool, a parallel run reaches 2. This
    # proves the property deterministically without a load-sensitive timing
    # threshold (a slow CI runner's loop overhead used to trip a bare elapsed
    # assertion even though the tools genuinely overlapped).
    running = 0
    max_running = 0
    async def _exec(name, args, ctx):
        nonlocal running, max_running
        running += 1
        max_running = max(max_running, running)
        await asyncio.sleep(0.05)
        running -= 1
        return MagicMock(success=True, text="ok", error=None)
    reg = MagicMock()
    reg.has = MagicMock(return_value=False)
    reg.get = MagicMock(return_value=_tool(read_only=True))
    reg.execute = AsyncMock(side_effect=_exec)
    stage = _stage(reg, max_concurrent=4)
    stage._provider.chat_stream_with_retry = _two_reads_then_stop()
    ctx = _ctx()
    await stage._run_tool_loop(ctx, ctx.messages)
    # both read-only tools were in flight at the same time
    assert max_running == 2


@pytest.mark.asyncio
async def test_max_concurrent_one_is_serial():
    reg = MagicMock()
    reg.has = MagicMock(return_value=False)
    reg.get = MagicMock(return_value=_tool(read_only=True))
    reg.execute = AsyncMock(side_effect=lambda name, args, ctx: MagicMock(
        success=True, text=f"read:{args['path']}", error=None))
    stage = _stage(reg, enabled=True, max_concurrent=1)
    stage._provider.chat_stream_with_retry = _two_reads_then_stop()
    ctx = _ctx()
    result = await stage._run_tool_loop(ctx, ctx.messages)
    tool_msgs = [m for m in ctx.messages if m.get("role") == "tool"]
    assert [m["tool_call_id"] for m in tool_msgs] == ["a", "b"]
    assert result.total_tool_calls == 2


@pytest.mark.asyncio
async def test_concurrent_group_fires_post_tool_call_hook_per_tool():
    """Each concurrently-executed tool must trigger the post_tool_call hook,
    mirroring the serial group's behavior (regression for the hook being
    skipped in the concurrent _run_one path)."""
    reg = MagicMock()
    reg.has = MagicMock(return_value=False)
    reg.get = MagicMock(return_value=_tool(read_only=True))
    reg.execute = AsyncMock(side_effect=lambda name, args, ctx: MagicMock(
        success=True, text=f"read:{args['path']}", error=None))
    stage = _stage(reg, enabled=True, max_concurrent=4)
    stage._provider.chat_stream_with_retry = _two_reads_then_stop()

    hooks = MagicMock()
    hooks.has_hooks = MagicMock(side_effect=lambda name: name == "post_tool_call")
    # dispatch_modify returns the result unchanged (identity), recording calls
    hooks.dispatch_modify = AsyncMock(side_effect=lambda event, result, *a: result)
    stage._hook_registry = hooks

    ctx = _ctx()
    result = await stage._run_tool_loop(ctx, ctx.messages)

    # both reads went concurrent and each fired the post_tool_call hook
    assert result.total_tool_calls == 2
    post_calls = [c for c in hooks.dispatch_modify.await_args_list
                  if c.args[0] == "post_tool_call"]
    assert len(post_calls) == 2
    hooked_tools = {c.args[2] for c in post_calls}
    assert hooked_tools == {"read_file"}


@pytest.mark.asyncio
async def test_tool_batch_orders_approval_execution_history_and_plan_progress():
    timeline = []
    second_read_finished = asyncio.Event()
    tools = MagicMock()
    tools.has.return_value = False
    tools.get.side_effect = lambda name: _tool(read_only=name == "read_file")
    tools.apply_spill.side_effect = lambda _name, _ctx, result: result

    async def execute(_name, args, _ctx):
        path = args["path"]
        if path == "x.txt":
            await asyncio.wait_for(second_read_finished.wait(), timeout=2)
        timeline.append(("executed", path))
        if path == "y.txt":
            second_read_finished.set()
        return ToolResult(success=True, output=path)

    tools.execute = AsyncMock(side_effect=execute)
    stage = _stage(tools)

    async def approve(_name, args, *_identity, **_facts):
        timeline.append(("approved", args["path"]))
        return SimpleNamespace(denial=None, approved_actions=frozenset(), approval_source="")

    hooks = MagicMock()
    hooks.has_hooks.side_effect = lambda name: name in {"pre_tool_call", "post_tool_call"}

    async def pre_tool(_hook, _name, args, _exec_ctx):
        timeline.append(("before_tool", args["path"]))
        return []

    async def post_tool(_hook, result, _name, args, _exec_ctx):
        timeline.append(("after_tool", args["path"]))
        return result

    stage._approval_gate.check = AsyncMock(side_effect=approve)
    hooks.dispatch = AsyncMock(side_effect=pre_tool)
    hooks.dispatch_modify = AsyncMock(side_effect=post_tool)
    stage.set_hook_registry(hooks)

    calls = [
        ToolCallRequest(id="write", name="write_file", arguments={"path": "out.txt"}),
        ToolCallRequest(id="x", name="read_file", arguments={"path": "x.txt"}),
        ToolCallRequest(id="y", name="read_file", arguments={"path": "y.txt"}),
    ]
    responses = iter([
        LLMResponse(content="", finish_reason="tool_calls", tool_calls=calls),
        LLMResponse(content="done", finish_reason="stop"),
    ])

    async def model_call(**kwargs):
        timeline.append(("model", tuple(msg["tool_call_id"] for msg in kwargs["messages"] if msg["role"] == "tool")))
        return next(responses)

    async def save_plan(_run_id, _plan, *, status):
        timeline.append(("plan", status))

    stage._provider.chat_stream_with_retry = AsyncMock(side_effect=model_call)
    stage._plan_run_store = SimpleNamespace(update=save_plan)
    ctx = _ctx()
    ctx.session.metadata = {}
    ctx.session.add_message.side_effect = lambda role, _text, **data: (
        timeline.append(("history", data.get("tool_call_id", role)))
    )
    ctx.plan_run_id = "tool-plan"
    ctx.execution_plan = Plan(strategy=StrategyType.PLAN_EXECUTE, steps=[
        PlanStep(index=0, description="Write the report", tool_hint="write_file"),
    ])

    result = await stage.run(ctx)

    assert result.response_text == "done"
    assert result.total_tool_calls == 3
    assert timeline == [
        ("model", ()),
        ("history", "assistant"),
        ("approved", "out.txt"), ("before_tool", "out.txt"),
        ("approved", "x.txt"), ("before_tool", "x.txt"),
        ("approved", "y.txt"), ("before_tool", "y.txt"),
        ("executed", "y.txt"), ("after_tool", "y.txt"),
        ("executed", "x.txt"), ("after_tool", "x.txt"),
        ("executed", "out.txt"), ("after_tool", "out.txt"),
        ("history", "write"), ("history", "x"), ("history", "y"),
        ("plan", "running"),
        ("model", ("write", "x", "y")),
        ("plan", "complete"),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("read_path", ["absolute", "relative-alias"])
async def test_tool_batch_reads_updated_content_through_path_alias(tmp_path, read_path):
    target = tmp_path / "report.txt"
    target.write_text("before\n", encoding="utf-8")
    tools = ToolRegistry()
    tools.register(WriteFileTool(str(tmp_path)))
    tools.register(ReadFileTool(str(tmp_path)))
    stage = _stage(tools, workspace=tmp_path)
    calls = [
        ToolCallRequest(id="write", name="write_file", arguments={"path": "report.txt", "content": "after\n"}),
        ToolCallRequest(
            id="read", name="read_file",
            arguments={"path": str(target) if read_path == "absolute" else "./report.txt"},
        ),
    ]
    stage._provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content="", finish_reason="tool_calls", tool_calls=calls),
        LLMResponse(content="done", finish_reason="stop"),
    ])
    ctx = _ctx()
    ctx.session.metadata = {}

    await stage.run(ctx)

    model_messages = stage._provider.chat_stream_with_retry.call_args.kwargs["messages"]
    read = next(message for message in model_messages if message.get("tool_call_id") == "read")
    assert read["content"] == "1\tafter\n"
    assert target.read_text(encoding="utf-8") == "after\n"
