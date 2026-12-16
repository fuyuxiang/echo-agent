"""Inference stage — LLM call loop with tool execution and circuit breaking."""

from __future__ import annotations

import asyncio
from contextlib import nullcontext
import hashlib
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, TYPE_CHECKING

from loguru import logger

from echo_agent.agent.cognitive_emitter import should_emit_cognitive
from echo_agent.agent.degraded_notice import (
    REASON_LOOP_EXHAUSTED,
    REASON_OUTPUT_TRUNCATED,
    REASON_REPEAT_BLOCKED,
    notice_for,
)
from echo_agent.agent.pipeline.tool_concurrency import (
    ToolPlan,
    extract_paths,
    partition_concurrent,
)
from echo_agent.agent.pipeline.types import InferenceResult, PipelineContext
from echo_agent.tools import ToolExecutionContext, build_idempotency_key
from echo_agent.agent.tools.circuit_breaker import ToolCircuitBreaker
from echo_agent.agent.progress_heartbeat import ActivitySnapshot, friendly_activity
from echo_agent.agent.streaming import channel_matches
from echo_agent.agent.thinking_stream import ThinkingStream
from echo_agent.bus.events import OutboundEvent
from echo_agent.cost.budget import BudgetExceeded
from echo_agent.models.provider import LLMResponse
from echo_agent.models.router import RouteDecision

_ARTIFACT_TOOLS = frozenset({"artifact_create", "artifact_append", "artifact_validate", "artifact_finalize", "artifact_deliver"})

if TYPE_CHECKING:
    from echo_agent.bus.events import InboundEvent
    from echo_agent.models.provider import ToolCallRequest
    from echo_agent.session.manager import Session
    from echo_agent.agent.approval_gate import ApprovalGate
    from echo_agent.agent.cognitive_emitter import CognitiveEmitter
    from echo_agent.agent.planning.planner import AgentPlanner
    from echo_agent.agent.tools.registry import ToolRegistry
    from echo_agent.bus.queue import MessageBus
    from echo_agent.config.schema import Config
    from echo_agent.models.inference import InferenceController
    from echo_agent.models.provider import LLMProvider
    from echo_agent.models.router import ModelRouter
    from echo_agent.observability.monitor import TraceLogger
    from echo_agent.permissions.manager import CredentialManager


def merge_continuation(existing: str, continuation: str, overlap_window: int = 2000) -> str:
    """Join model continuation chunks while removing a repeated boundary.

    Models commonly repeat the last sentence despite an explicit "do not
    repeat" instruction.  Compare only a bounded suffix/prefix window so the
    operation remains cheap for multi-megabyte drafts.
    """
    if not existing:
        return continuation or ""
    if not continuation:
        return existing
    limit = min(len(existing), len(continuation), max(1, overlap_window))
    for size in range(limit, 0, -1):
        if existing[-size:] == continuation[:size]:
            return existing + continuation[size:]
    return existing + continuation


@dataclass
class _LoopResult:
    """Output of one tool loop pass, used by run() to orchestrate reflection/rerun."""

    response_text: str = ""
    # IM 提问已生成；本轮回复必须交付原问题，并等待下一条用户消息。
    awaiting_clarification: bool = False
    total_tool_calls: int = 0
    loop_exhausted: bool = True
    # True when the daily cost budget halted the loop mid-task. The task is
    # NOT complete, so run() must not mark pending plan steps done.
    budget_halted: bool = False
    # True when the runtime hard-budget layer halted the run (steps/tokens/cost/wall time).
    hard_budget_halted: bool = False
    budget_checkpoint: dict = field(default_factory=dict)
    # True when the final iteration had to force a conclusion (tools stripped
    # at the iteration ceiling). The turn produced an answer, but the TASK is
    # not done — run() must keep the plan resumable, same as budget_halted.
    forced_convergence: bool = False
    # True when the user cooperatively stopped the turn (Ctrl+C interrupt frame
    # tripped a checkpoint). The turn produced only a partial answer + stop
    # notice; the TASK is not done — run() must keep the plan resumable AND skip
    # post-processing (planner reflection, is_complete) that assumes a finished
    # turn.
    interrupted: bool = False
    # True when the provider returned finish_reason="error" (the LLM call itself
    # failed and was surfaced as a fallback reply, not raised). The turn produced
    # only a canned apology; the TASK did not complete — a dispatched board task
    # must be written back as FAILED, not SUCCESS.
    errored: bool = False
    # Provider explicitly blocked the completion for safety/content policy.
    # This is not a transient provider error and must never trigger fallback to
    # another model as a way around the block.
    content_filtered: bool = False
    # The turn carried an artifact output contract but never successfully
    # delivered one. Plain prose must not masquerade as task completion.
    artifact_incomplete: bool = False
    delivery_pending: bool = False
    # Provider ended with finish_reason="length" and the bounded recovery did
    # not produce a clean replacement. Partial text is deliverable, but the task
    # and plan remain incomplete/resumable.
    output_truncated: bool = False
    should_review_skills: bool = False
    should_review_memory: bool = False
    skill_iters: int = 0
    memory_iters: int = 0
    degraded_notices: list[str] = field(default_factory=list)
    # NOTE: memory_turns is intentionally absent — it's a turn-level counter
    # managed by run(), not the per-pass tool loop.


@dataclass
class _OutputRecovery:
    """Retry state scoped to one pass through the inference loop."""

    force_no_tools: bool = False
    tried_empty_output: bool = False
    continuation_attempts: int = 0
    continuing_output: bool = False
    artifact_retries: int = 0


@dataclass
class _BatchCounters:
    """Mutable carrier threaded through _execute_tool_batch so the batch can
    update the loop's running totals/flags in place (counters live in
    _run_tool_loop, the batch mutates them)."""

    total_tool_calls: int
    skill_iters: int
    memory_iters: int
    should_review_skills: bool
    should_review_memory: bool
    degraded_notices: list
    successful_tools: set[str] = field(default_factory=set)
    # 仅成功的 IM clarify 设置，失败/CLI 结果不能提前终止推理。
    im_clarification_text: str = ""
    delivery_pending: dict = field(default_factory=dict)
    budget_exceeded: dict = field(default_factory=dict)


@dataclass
class _Decision:
    """Phase A outcome for one tool_call."""

    tool_call: object
    index: int
    verdict: str  # "RUN" | "BLOCKED"
    exec_ctx: object = None  # ToolExecutionContext, set when RUN
    blocked_message: str = ""  # tool message text, set when BLOCKED
    blocked_meta: dict = field(default_factory=dict)  # span end metadata
    terminal: bool = False  # deterministic denial: do not ask the LLM to rewrite it
    read_only: bool = False
    approved: bool = True
    paths: list = field(default_factory=list)
    plan_step_index: int | None = None
    duration_ms: float = 0.0


class InferenceStage:
    """Runs the LLM inference loop: call model, execute tools, repeat until done."""

    _MAX_TOOL_RESULT_CHARS = 16000

    def __init__(
        self,
        *,
        config: Config,
        bus: MessageBus,
        provider: LLMProvider,
        router: ModelRouter | None,
        tools: ToolRegistry,
        approval_gate: ApprovalGate,
        credentials: CredentialManager,
        tracer: TraceLogger,
        telemetry: Any,
        inference: InferenceController,
        circuit_breaker: ToolCircuitBreaker,
        default_model: str,
        max_iterations: int,
        planner: AgentPlanner | None = None,
        plan_run_store: Any = None,
        cost_tracker: Any = None,
        cognitive_emitter: "CognitiveEmitter | None" = None,
        compressor: Any = None,
        memory_store: Any = None,
        clarify_manager: Any = None,
        interrupt_manager: Any = None,
        turn_run_store: Any = None,
        workspace: Path | None = None,
        harness_runtime: Any = None,
        genai_telemetry: Any = None,
    ):
        self._config = config
        self._bus = bus
        self._provider = provider
        self._router = router
        self._tools = tools
        self._approval_gate = approval_gate
        self._credentials = credentials
        self._tracer = tracer
        self._telemetry = telemetry
        self._inference = inference
        self._circuit_breaker = circuit_breaker
        self._default_model = default_model
        self._max_iterations = max_iterations
        raw_closing = getattr(config.agent, "artifact_completion_iterations", 12)
        self._artifact_completion_iterations = raw_closing if isinstance(raw_closing, int) else 12
        raw_continuations = getattr(config.agent, "max_output_continuations", 3)
        raw_overlap = getattr(config.agent, "continuation_overlap_chars", 2000)
        self._max_output_continuations = (
            raw_continuations if isinstance(raw_continuations, int) else 3
        )
        self._continuation_overlap_chars = raw_overlap if isinstance(raw_overlap, int) else 2000
        self._hook_registry: Any = None
        self._nudge_interval: int = config.skills.creation_nudge_interval if hasattr(config, 'skills') and hasattr(config.skills, 'creation_nudge_interval') else 0
        self._memory_nudge_interval: int = config.memory.memory_nudge_interval if hasattr(config.memory, 'memory_nudge_interval') else 0
        self._planner = planner
        self._plan_run_store = plan_run_store
        self._cost_tracker = cost_tracker
        self._cog = cognitive_emitter
        self._compressor = compressor
        self._memory_store = memory_store
        self._clarify = clarify_manager
        self._interrupt = interrupt_manager
        self._turn_runs = turn_run_store
        self._harness = harness_runtime
        self._genai_telemetry = genai_telemetry
        self._workspace = str(workspace) if workspace is not None else None
        # Read-only tool concurrency config (Task 2 added the fields, marked
        # effective). getattr fallbacks because some test configs are MagicMock.
        _tc = getattr(getattr(config, "agent", None), "tool_concurrency", None)
        self._concurrency_enabled: bool = bool(getattr(_tc, "enabled", False))
        self._max_concurrent: int = int(getattr(_tc, "max_concurrent", 1) or 1)

    def set_hook_registry(self, registry: Any) -> None:
        """Inject the plugin hook registry (attached after bootstrap)."""
        self._hook_registry = registry

    async def _prepare_clarify(self, tool_call: Any, event: Any) -> None:
        """Wire a clarify tool call to the follow-up machinery.

        CLI channel: register a pending request, inject its id into the tool
        arguments, and emit a clarify_request frame so the TUI can render the
        choices. The tool then blocks on ClarifyManager.wait_for_answer.

        IM channels (non-CLI): the tool cannot block (callback-style transport,
        no long-held lock), so instead we remember the question per session via
        register_im_pending. The tool still returns the question as text this
        turn; _on_inbound consumes the *next* message on this session as the
        answer. No id injection, no frame — those are CLI/TUI-only."""
        if tool_call.name != "clarify" or self._clarify is None:
            return
        # Registering a pending request is a side effect on session state, so it
        # must not happen for a call that is about to be rejected. Validation
        # lives in ToolRegistry.execute, which runs AFTER this — so malformed
        # arguments (options as a JSON string, question as a dict) left a pending
        # request behind that nothing would ever resolve. On IM that is worse than
        # cosmetic: _on_inbound treats the user's next message as the answer to a
        # question they were never asked, swallowing it.
        #
        # Deliberately delegating to the tool's own validate_params rather than
        # re-checking the shape here: two copies of the rules would drift, and the
        # only correct predicate is "would execute() reject this?".
        registry = getattr(self, "_tools", None)
        tool = registry.get(tool_call.name) if registry is not None else None
        if tool is not None and tool.validate_params(tool_call.arguments):
            return
        question = tool_call.arguments.get("question", "")
        options = tool_call.arguments.get("options", []) or []
        if not should_emit_cognitive(event.channel):
            # IM path: remember the question keyed by session so the next inbound
            # message is routed as its answer (see AgentLoop._on_inbound).
            session_key = getattr(event, "session_key", "")
            if session_key:
                metadata = getattr(event, "metadata", None)
                if metadata is None:
                    metadata = event.metadata = {}
                req = self._clarify.register_im_pending(
                    session_key, question, options,
                    user_id=getattr(event, "sender_id", ""),
                    delivered=False,
                    continuation={key: metadata[key] for key in ("task_id", "workflow_id", "task_attempt_id")
                                  if key in metadata},
                )
                event.metadata["_clarification"] = {
                    "id": req.id, "channel": event.channel,
                    "question": req.question, "options": req.options, "user_id": req.user_id,
                    "session_key": session_key, "continuation": req.continuation,
                }
            return
        req = self._clarify.request(
            question, options,
            user_id=getattr(event, "sender_id", ""),
            session_key=getattr(event, "session_key", ""),
        )
        tool_call.arguments["_clarify_id"] = req.id
        if self._cog is not None:
            await self._cog.emit(
                event, "clarify_request",
                {"clarify_id": req.id, "question": question, "options": options},
                question,
            )

    async def _finish_clarify(self, tool_call: Any, event: Any) -> None:
        """Tell the TUI a clarify prompt is closed, once its tool call returns.

        The CLI clarify has no timeout — the only unblock is resolve() — so the
        client cannot infer "this prompt is dead" from anything else on the wire.
        It used to guess from the intermediate is_final frames the gateway emits
        mid-turn, which fired while the prompt was still live: the picker went
        inert, the next thing the user typed became a NEW turn, and that turn
        queued forever behind the very turn still parked on this clarify.

        Emitted for CLI only (matching _prepare_clarify) and best-effort: a
        failure here must not fault an otherwise successful tool call."""
        if tool_call.name != "clarify" or self._cog is None:
            return
        clarify_id = str(tool_call.arguments.get("_clarify_id", ""))
        if not clarify_id or not should_emit_cognitive(event.channel):
            return
        try:
            await self._cog.emit(
                event, "clarify_closed", {"clarify_id": clarify_id}, "",
            )
        except Exception:  # noqa: BLE001 — never fault the tool call on this
            logger.debug("clarify_closed emit failed", exc_info=True)

    async def _emit_progress(self, ctx: PipelineContext, text: str, *, tool_hint: bool = False) -> None:
        if not ctx.publish_response:
            return
        event = ctx.event
        out = OutboundEvent.text_reply(
            channel=event.channel, chat_id=event.chat_id, text=text, reply_to_id=event.reply_to_id,
        )
        out.is_final = False
        out.message_kind = "tool" if tool_hint else "progress"
        out.metadata = dict(event.metadata)
        out.metadata.update({"_progress": True, "_tool_hint": tool_hint, "_inbound_event_id": event.event_id})
        await self._bus.publish_outbound(out)
        # Only count this as visible feedback if it actually reached the user.
        # On uneditable channels (e.g. weixin) the ChannelManager drops progress
        # events; counting a dropped event would starve the heartbeat throttle.
        if ctx.activity is not None and not out.metadata.get("_drop"):
            ctx.activity.mark_visible_feedback()

    async def _emit_tool_call(
        self, event, name, params, status, result_summary,
        *, tool_call_id: str = "", result_meta: dict | None = None,
        duration_ms: int | None = None,
    ) -> None:
        """Surface a tool invocation to the cognition stream (cli-gated).

        Emitted twice per call, paired by tool_call_id: once with
        status="running" before execution, once with the terminal status.
        result_meta carries producer-supplied counts (line/hit/entry totals)
        computed on the full result before truncation — the client turns them
        into Chinese words and must never recount the truncated result_text."""
        # The durable ledger is independent of cognitive-frame visibility.
        turn_runs = getattr(self, "_turn_runs", None)
        if turn_runs is not None:
            try:
                await turn_runs.mark_activity(
                    event.event_id,
                    status=(
                        "waiting_clarification"
                        if status == "running" and name == "clarify"
                        else "running"
                    ),
                    current_tool=name if status == "running" else "",
                )
            except Exception as e:
                logger.debug("Turn activity write failed for {}: {}", event.event_id, e)
        # Gate before slicing params: IM channels skip the comprehension too.
        if self._cog is None or not self._cog.active(event):
            return
        safe_params = {k: str(v)[:120] for k, v in (params or {}).items()}
        await self._cog.emit(
            event, "tool_call",
            {"name": name, "params": safe_params, "status": status,
             "tool_call_id": tool_call_id, "result_meta": result_meta,
             "result_text": str(result_summary)[:300],
             "duration_ms": duration_ms},
            f"🔧 {name} · {status}",
        )

    def _sync_context_window(self, display_window: int) -> None:
        """Retarget the shared compressor to the model that just answered.

        display_window is the routed model's real window (for the gauge); the
        compression budget is capped by session.compression_window_cap so a
        large-window model does not defer compression until context balloons.
        """
        if not display_window or display_window <= 0:
            return
        compressor = getattr(self, "_compressor", None)
        if compressor is None or not hasattr(compressor, "update_context_window"):
            return
        cap = getattr(self._config.session, "compression_window_cap", 0) or 0
        comp_window = min(display_window, cap) if cap > 0 else display_window
        try:
            compressor.update_context_window(display_window, comp_window)
        except Exception:
            logger.debug("context window sync failed", exc_info=True)

    async def _emit_cost(self, event, turn_tokens, turn_cost, total_cost,
                         model: str = "", messages: list | None = None,
                         measured_used: int = 0) -> None:
        """Surface a cost update to the cognition stream (cli-gated).

        ``measured_used`` is the provider-reported prompt-token count for the
        round — the true occupancy. It is preferred over the local estimate;
        the estimate is only a fallback when the provider omitted usage.
        """
        if self._cog is None:
            return
        context_used = 0
        context_max = 0
        compressor = getattr(self, "_compressor", None)
        if compressor is not None:
            context_max = getattr(compressor, "context_window_tokens", 0) or 0
            if measured_used and measured_used > 0:
                context_used = int(measured_used)
            elif messages:
                context_used = compressor.estimate_tokens(messages)
        memory_count = 0
        memory_store = getattr(self, "_memory_store", None)
        if memory_store is not None:
            try:
                memory_count = len(memory_store.list_all())
            except Exception:
                # This value is display-only telemetry; keep its zero fallback
                # when an optional memory backend cannot enumerate records.
                pass
        # Summaries carry TEXT ONLY, no leading glyph: the client owns the line
        # marker (cli/tui/glyphs.py) and prefixes its own, so an emoji here
        # rendered twice — and the emoji set is user-selectable client-side.
        await self._cog.emit(
            event, "cost_update",
            {"turn_tokens": int(turn_tokens), "turn_cost": round(turn_cost, 4),
             "total_cost": round(total_cost, 4),
             "model": model,
             "context_used": context_used,
             "context_max": context_max,
             "memory_count": memory_count},
            f"${round(total_cost, 4)}",
        )

    async def _emit_memory_written(self, event, items) -> None:
        """Surface written/reinforced memory items to the cognition stream."""
        if self._cog is None or not items:
            return
        norm = [{"content": str(i.get("content", ""))[:200],
                 "source": i.get("source", "model_inferred"),
                 "op": i.get("op", "write")} for i in items]
        n = len(norm)
        await self._cog.emit(
            event, "memory_written", {"items": norm},
            f"写入/强化 {n} 条记忆",
        )

    def _thinking_sink(self, event, stream, started_at: float):
        """Build the ``on_reasoning`` callback for one LLM round, or None.

        None when nobody renders cognitive frames on this channel: the provider
        then skips its forwarding branch entirely instead of building deltas that
        would be dropped at the emitter's gate.
        """
        if self._cog is None or not should_emit_cognitive(event.channel):
            return None

        async def on_reasoning(delta: str) -> None:
            snapshot = stream.add(delta)
            if snapshot is None:
                return
            await self._emit_thinking(
                event, int((time.monotonic() - started_at) * 1000), snapshot,
                thinking_id=stream.thinking_id, streaming=True,
            )

        return on_reasoning

    async def _settle_thinking(self, event, stream, response, duration_ms) -> None:
        """Close out a round's thinking line once the response is in hand.

        Three cases, and the reason each needs handling:

        * The provider streamed and the trace survived on the response — emit a
          final non-streaming frame so the line stops saying "思考中" and gains
          its real duration.
        * The provider streamed but ``reasoning_content`` came back empty. That
          is _promote_reasoning: the reasoning WAS the answer, and it is about to
          be rendered as the reply body. Retract the trace, or the user reads the
          same text twice.
        * The provider never streamed — emit the whole trace once, exactly as
          before streaming existed.
        """
        reasoning = getattr(response, "reasoning_content", None)
        if stream.streamed:
            if reasoning:
                await self._emit_thinking(
                    event, duration_ms, reasoning,
                    thinking_id=stream.thinking_id,
                )
            else:
                await self._emit_thinking(
                    event, duration_ms, "",
                    thinking_id=stream.thinking_id, retracted=True,
                )
            return
        if reasoning:
            await self._emit_thinking(
                event, duration_ms, reasoning, thinking_id=stream.thinking_id,
            )

    async def _emit_thinking(
        self, event, duration_ms, text, *,
        thinking_id: str = "", streaming: bool = False, retracted: bool = False,
    ) -> None:
        """Surface a reasoning/thinking span to the cognition stream.

        ``thinking_id`` ties the frames of one LLM round together so a client can
        update a single line in place instead of stacking a new one per frame.
        ``streaming`` marks a partial snapshot (more text is still coming);
        ``retracted`` asks the client to drop the line entirely, used when the
        reasoning turned out to BE the answer (see _promote_reasoning) and would
        otherwise appear twice.
        """
        if self._cog is None:
            return
        await self._cog.emit(
            event, "thinking",
            {"duration_ms": duration_ms, "text": str(text)[:2000],
             "thinking_id": thinking_id, "streaming": streaming,
             "retracted": retracted},
            ("思考中" if streaming else f"思考 {round(duration_ms / 1000, 1)}s"),
        )

    async def _emit_evolution(self, event, phase, skill, detail) -> None:
        """Surface an evolution-engine event to the cognition stream."""
        if self._cog is None:
            return
        await self._cog.emit(
            event, "evolution",
            {"phase": phase, "skill": skill, "detail": str(detail)[:300]},
            f"{skill}: {phase}",
        )

    async def run(self, ctx: PipelineContext) -> InferenceResult:
        """Execute the inference loop, returning the final result."""
        session = ctx.session
        messages = ctx.messages

        loop_result = await self._run_tool_loop(ctx, messages)

        # 反思闭环：仅在多步 plan 上触发，最多重跑 1 轮。
        # 用户中断的 turn 不反思也不重跑：中断意味着"现在就停"，再自动发起一轮
        # 推理会违背用户意图，也会覆盖掉已生成的停止文案。
        if (
            not loop_result.interrupted
            and not loop_result.awaiting_clarification
            and not loop_result.output_truncated
            and not loop_result.artifact_incomplete
            and not loop_result.delivery_pending
            and not ctx.artifact_required
            and self._planner is not None
            and ctx.execution_plan is not None
            and len(ctx.execution_plan.steps) > 1
        ):
            # reflect 是注入依赖的外部调用，必须兜底：反思失败绝不能把
            # 一个已经拿到的第一轮结果搞坏。失败时记日志并按"不重跑"处理。
            try:
                feedback = await self._planner.reflect(
                    ctx.execution_plan, [loop_result.response_text]
                )
            except Exception as exc:  # noqa: BLE001 — 边界容错，任何反思异常都不该冒泡
                logger.warning("Reflection raised, skipping rerun: {}", exc)
                feedback = None
            if feedback is not None and feedback.should_replan:
                guidance = (
                    "[Reflection] 上一轮回复可能未完全达成目标。\n"
                    f"评估意见：{feedback.critique}"
                )
                if feedback.suggestions:
                    sug = "\n".join(f"- {s}" for s in feedback.suggestions)
                    guidance += f"\n建议：\n{sug}"
                guidance += "\n请据此改进并完成任务。"
                messages.append({"role": "user", "content": guidance})

                # 先把第一轮 nudge 计数写回 session，第二轮 helper 才能从第一轮
                # 末尾续起，使整个 turn 的工具调用被完整累计（而非只数第二轮）。
                session.metadata["_nudge_tool_iters_skill"] = loop_result.skill_iters
                session.metadata["_nudge_tool_iters_memory"] = loop_result.memory_iters

                # 第二轮重跑（硬上限 1，第二轮后不再反思）
                second = await self._run_tool_loop(ctx, messages)
                loop_result = _LoopResult(
                    response_text=second.response_text or loop_result.response_text,
                    awaiting_clarification=second.awaiting_clarification,
                    total_tool_calls=loop_result.total_tool_calls + second.total_tool_calls,
                    loop_exhausted=second.loop_exhausted,
                    budget_halted=second.budget_halted,
                    hard_budget_halted=second.hard_budget_halted,
                    budget_checkpoint=second.budget_checkpoint,
                    # The rerun supersedes the first pass: if IT converged
                    # normally the turn is fine; only its own forcing counts.
                    forced_convergence=second.forced_convergence,
                    interrupted=second.interrupted,
                    errored=second.errored,
                    content_filtered=second.content_filtered,
                    artifact_incomplete=second.artifact_incomplete,
                    output_truncated=second.output_truncated,
                    should_review_skills=loop_result.should_review_skills or second.should_review_skills,
                    should_review_memory=loop_result.should_review_memory or second.should_review_memory,
                    skill_iters=second.skill_iters,
                    memory_iters=second.memory_iters,
                    degraded_notices=loop_result.degraded_notices + second.degraded_notices,
                )

        # Turn-based memory review trigger: fires even for pure chat (no tool calls).
        # The tool-iteration path only counts tool loops, so personal facts
        # shared in plain conversation would never be reviewed without this.
        _memory_turns = session.metadata.get("_nudge_turns_memory", 0)
        should_review_memory = loop_result.should_review_memory
        if self._memory_nudge_interval > 0 and self._tools.has("memory"):
            _memory_turns += 1
            if _memory_turns >= self._memory_nudge_interval:
                should_review_memory = True
                # NB: counter is NOT reset here. Clearing at the trigger meant a
                # failed background review left the counter at 0, so this batch
                # would never be reviewed again. The counter is now zeroed only
                # after the review SUCCEEDS (ResponseStage._background_memory_review),
                # so a failed/retried review keeps it elevated and next turn
                # re-triggers.

        # Persist nudge counters back to session metadata
        session.metadata["_nudge_tool_iters_skill"] = loop_result.skill_iters
        session.metadata["_nudge_tool_iters_memory"] = loop_result.memory_iters
        session.metadata["_nudge_turns_memory"] = _memory_turns

        # Persist plan execution state so progress is queryable and an
        # interrupted long task can be resumed. Honest status semantics: steps
        # with an explicit tool_hint advance only when that matching tool really
        # starts/finishes; uncorrelated prose steps stay pending. The run status
        # records whether the whole turn converged cleanly.
        if (
            self._plan_run_store is not None
            and ctx.plan_run_id
            and ctx.execution_plan is not None
        ):
            try:
                plan = ctx.execution_plan
                from echo_agent.agent.planning.models import StepStatus

                plan_failed = any(
                    step.status == StepStatus.FAILED for step in plan.steps
                )
                # forced_convergence means the loop hit its iteration ceiling
                # and squeezed out a conclusion — the ANSWER exists but the
                # TASK is unfinished. Treat it like exhaustion: keep the run
                # resumable.
                task_incomplete = (
                    loop_result.loop_exhausted
                    or loop_result.budget_halted
                    or loop_result.hard_budget_halted
                    or loop_result.forced_convergence
                    or loop_result.interrupted
                    or loop_result.output_truncated
                    or loop_result.content_filtered
                    or loop_result.artifact_incomplete
                    or loop_result.delivery_pending
                    or plan_failed
                )
                if loop_result.awaiting_clarification:
                    status = "running"
                elif task_incomplete:
                    status = "exhausted"
                elif loop_result.response_text:
                    status = "complete"
                else:
                    status = "running"
                await self._plan_run_store.update(ctx.plan_run_id, plan, status=status)
            except Exception as e:
                logger.debug("Plan run update failed: {}", e)

        plan_failed = False
        if ctx.execution_plan is not None:
            from echo_agent.agent.planning.models import StepStatus

            plan_failed = any(
                step.status == StepStatus.FAILED
                for step in ctx.execution_plan.steps
            )

        return InferenceResult(
            response_text=loop_result.response_text,
            total_tool_calls=loop_result.total_tool_calls,
            should_review_skills=loop_result.should_review_skills,
            should_review_memory=should_review_memory,
            degraded_notices=loop_result.degraded_notices,
            # Same "didn't cleanly finish" signal the plan-run status uses above,
            # plus provider error. Carried out of the stage so AgentLoop can write
            # a dispatched task back as FAILED instead of SUCCESS.
            task_incomplete=(
                loop_result.loop_exhausted
                or loop_result.budget_halted
                or loop_result.hard_budget_halted
                or loop_result.forced_convergence
                or loop_result.interrupted
                or loop_result.errored
                or loop_result.output_truncated
                or loop_result.content_filtered
                or loop_result.artifact_incomplete
                or loop_result.delivery_pending
                or loop_result.awaiting_clarification
                or plan_failed
            ),
            output_truncated=loop_result.output_truncated,
            termination_reason=(
                "delivery_pending" if loop_result.delivery_pending else
                "awaiting_clarification" if loop_result.awaiting_clarification else
                "interrupted" if loop_result.interrupted else
                "output_truncated" if loop_result.output_truncated else
                "content_filtered" if loop_result.content_filtered else
                "artifact_not_delivered" if loop_result.artifact_incomplete else
                "provider_error" if loop_result.errored else
                "budget_exceeded" if loop_result.hard_budget_halted else
                "budget_halted" if loop_result.budget_halted else
                "forced_convergence" if loop_result.forced_convergence else
                "loop_exhausted" if loop_result.loop_exhausted else
                "plan_step_failed" if plan_failed else ""
            ),
        )

    async def _halt_for_budget(
        self, ctx: PipelineContext, outcome: _LoopResult, exc: Exception,
    ) -> bool:
        """Stop this turn and persist usage and the reason for stopping."""
        from echo_agent.harness.budgets import HardBudgetExceeded

        if not isinstance(exc, HardBudgetExceeded):
            return False
        logger.warning("Runtime hard budget halted inference: {}", exc.message)
        outcome.response_text = exc.message
        if ctx.artifact_required:
            outcome.response_text += " 报告尚未确认交付，回复“继续”可重试报告流程。"
        outcome.loop_exhausted = False
        outcome.budget_halted = True
        outcome.hard_budget_halted = True
        outcome.budget_checkpoint = dict(exc.checkpoint or {})
        if self._harness is not None and getattr(ctx, "run_id", ""):
            try:
                await self._harness.record_budget_exceeded(
                    ctx.run_id,
                    kind=exc.kind,
                    limit=float(exc.limit),
                    actual=float(exc.actual),
                    checkpoint=exc.checkpoint,
                )
            except Exception as e:
                logger.debug("Harness BudgetExceeded journal failed: {}", e)
        return True

    def _estimate_cost_safe(self, route_decision: Any, usage: Any) -> float:
        try:
            from echo_agent.cost.pricing import estimate_cost, normalize_usage

            raw_usage = usage if isinstance(usage, dict) else {}
            provider = str(getattr(route_decision, "provider_name", "") or "")
            model = str(getattr(route_decision, "model", "") or "")
            overrides_raw = getattr(getattr(self._config, "cost", None), "pricing_overrides", {})
            overrides = overrides_raw if isinstance(overrides_raw, dict) else {}
            return float(estimate_cost(normalize_usage(raw_usage, provider), model, overrides))
        except Exception:
            return 0.0

    async def _record_harness_llm_completed(
        self, ctx: PipelineContext, response: Any, route_decision: Any,
    ) -> None:
        if self._harness is None or not getattr(ctx, "run_id", ""):
            return
        try:
            usage = response.usage if isinstance(response.usage, dict) else {}
            cost_usd = self._estimate_cost_safe(route_decision, usage)
            await self._harness.record_llm_completed(
                ctx.run_id,
                model=str(getattr(route_decision, "model", "") or ""),
                provider=str(getattr(route_decision, "provider_name", "") or ""),
                content=str(getattr(response, "content", "") or ""),
                finish_reason=str(getattr(response, "finish_reason", "") or ""),
                usage=usage,
                cost_usd=cost_usd,
                tool_calls=getattr(response, "tool_calls", None) or [],
            )
        except Exception as e:
            logger.debug("Harness LLMCompleted journal failed: {}", e)

    async def _run_tool_loop(self, ctx: PipelineContext, messages: list[dict[str, Any]]) -> _LoopResult:
        """Run one pass of the tool loop and return a _LoopResult.

        Nudge counters are read from session.metadata but NOT written back —
        run() is responsible for persisting them after all passes complete.
        """
        event = ctx.event
        session = ctx.session
        trace_id = ctx.trace_id
        tool_defs = ctx.tool_defs
        stream_publisher = ctx.stream_publisher

        outcome = _LoopResult()
        recovery = _OutputRecovery()
        repeat_tracker: dict[str, int] = {}

        # Read nudge counters from session (do NOT write back — run() owns that)
        _skill_iters = session.metadata.get("_nudge_tool_iters_skill", 0)
        _memory_iters = session.metadata.get("_nudge_tool_iters_memory", 0)

        # Mutable carrier for the running totals/flags the per-batch tool
        # executor updates in place. Persists across loop iterations.
        counters = _BatchCounters(
            total_tool_calls=0,
            skill_iters=_skill_iters,
            memory_iters=_memory_iters,
            should_review_skills=False,
            should_review_memory=False,
            degraded_notices=[],
        )

        on_delta = stream_publisher.on_delta if ctx.publish_response else None
        # Whether this channel may show a draft that might later be retracted.
        # Decided here (not in the provider) because only this layer knows the
        # channel; see chat_stream_with_retry's draft_policy contract.
        _draft_policy = (
            "stream" if self._can_retract_draft(event.channel) else "buffer"
        )

        # Research keeps its original budget. A bounded closing phase is only
        # available to actual artifact workflows and cannot run general tools.
        iteration_limit = self._max_iterations + (self._artifact_completion_iterations if ctx.artifact_required else 0)
        budget = getattr(ctx, "run_budget", None)
        if budget is not None and ctx.artifact_required:
            from dataclasses import replace

            hard_steps = getattr(getattr(getattr(self._config, "harness", None), "budget", None), "max_steps", None)
            if hard_steps == 0 and budget.limits.max_steps == self._max_iterations:
                budget.limits = replace(budget.limits, max_steps=iteration_limit)
        for iteration in range(iteration_limit):
            if iteration >= self._max_iterations and not counters.successful_tools.intersection(_ARTIFACT_TOOLS):
                break
            if ctx.artifact_required and iteration >= max(1, self._max_iterations - 6):
                if not ctx.artifact_completion:
                    messages.append({"role": "user", "content": (
                        "[System: finish report] Research time is complete. Use only artifact tools now. "
                        "Finish the remaining report sections from verified material, append them, validate, "
                        "finalize, and deliver. Follow next_sequence from every append result. "
                        "Do not start another report or repeat research."
                    )})
                ctx.artifact_completion = True
            # Cooperative interrupt checkpoint. A Ctrl+C interrupt frame set this
            # flag on a lock-free path; stop cleanly at the iteration boundary so
            # session history, memory writes and tool side effects are never left
            # half-applied (the reason we do NOT hard-cancel the task). Keep any
            # text produced so far and mark the turn as user-stopped, not
            # exhausted, so run() treats it as a real (if partial) result.
            if (
                self._interrupt is not None
                and self._interrupt.is_interrupted(getattr(event, "session_key", ""))
            ):
                notice = "⏹ 已按你的请求停止。"
                outcome.response_text = (
                    f"{outcome.response_text}\n\n{notice}" if outcome.response_text.strip() else notice
                )
                outcome.loop_exhausted = False
                outcome.interrupted = True
                break

            active_tool_defs, forcing_final = self._tool_definitions_for_iteration(
                ctx, tool_defs, messages, iteration=iteration, force_no_tools=recovery.force_no_tools,
            )
            if forcing_final:
                outcome.forced_convergence = True

            # pre_llm_call hook
            if self._hook_registry and self._hook_registry.has_hooks("pre_llm_call"):
                messages = await self._hook_registry.dispatch_modify(
                    "pre_llm_call", messages, active_tool_defs, self._default_model,
                )

            # Runtime hard-budget gate: steps / tokens / cost / monotonic wall time.
            budget = getattr(ctx, "run_budget", None)
            if budget is not None:
                try:
                    budget.begin_step()
                except Exception as budget_exc:
                    if await self._halt_for_budget(ctx, outcome, budget_exc):
                        break
                    raise

            # Hard budget gate: stop before spending more once the daily cap is hit.
            if self._cost_tracker is not None:
                try:
                    self._cost_tracker.enforce()  # raises BudgetExceeded when daily hard cap hit
                except BudgetExceeded as e:
                    logger.warning("Budget gate stopped inference: {}", e)
                    outcome.response_text = str(e)
                    outcome.loop_exhausted = False
                    outcome.budget_halted = True
                    break

            llm_span = None
            try:
                window = budget.model_window(messages, active_tool_defs) if budget is not None else nullcontext()
                async with window as output_cap:
                    if ctx.context_budget:
                        from echo_agent.harness.context_inspect import account_request

                        account_request(ctx.context_budget, messages, active_tool_defs)
                        if self._genai_telemetry is not None and "request_tokens" in ctx.context_budget:
                            before = ctx.context_budget.get("history_before", 0)
                            self._genai_telemetry.record_context(
                                hit_rate=min(1, ctx.context_budget.get("history_kept", 0) / before) if before else 1,
                                used_tokens=ctx.context_budget["request_tokens"],
                                total_tokens=ctx.context_budget.get("total_tokens", 0),
                            )
                    if self._harness is not None and getattr(ctx, "run_id", ""):
                        try:
                            await self._harness.record_llm_requested(
                                ctx.run_id, model=self._default_model, provider="", messages=messages,
                                tools=active_tool_defs, params={},
                            )
                        except Exception as e:
                            logger.debug("Harness LLMRequested journal failed: {}", e)
                    # Count only admitted requests. A budget denial never reaches the provider.
                    llm_span = self._tracer.start_span(trace_id, f"llm_{iteration}", "llm_call", "llm_call")
                    response, route_decision = await self._run_model_round(
                        event, stream_publisher, messages=messages, active_tool_defs=active_tool_defs,
                        on_delta=on_delta, task_type=ctx.task_type, draft_policy=_draft_policy,
                        llm_span=llm_span, output_cap=output_cap,
                    )
                    await self._record_harness_llm_completed(ctx, response, route_decision)
                    if budget is not None:
                        usage = response.usage if isinstance(response.usage, dict) else {}
                        budget.record_llm_usage(
                            input_tokens=int(usage.get("input_tokens") or usage.get("prompt_tokens") or 0),
                            output_tokens=int(usage.get("output_tokens") or usage.get("completion_tokens") or 0),
                            cost_usd=self._estimate_cost_safe(route_decision, usage) if usage else 0.0,
                        )
            except BaseException as exc:
                if llm_span is not None and not getattr(llm_span, "ended_at", None):
                    self._tracer.end_span(llm_span, error=type(exc).__name__)
                if isinstance(exc, Exception) and await self._halt_for_budget(ctx, outcome, exc):
                    break
                raise

            issues = self._inference.validate_response(response)
            if issues:
                logger.warning("Inference issues: {}", issues)

            if response.finish_reason == "error":
                logger.warning("LLM returned error in iteration {}: {}", iteration, response.content)
                if not outcome.response_text:
                    outcome.response_text = "I encountered an issue processing your request. Please try again."
                outcome.loop_exhausted = False
                outcome.errored = True
                break

            if response.finish_reason == "content_filter":
                logger.warning(
                    "LLM completion blocked by provider content policy in iteration {} (model {})",
                    iteration, route_decision.model,
                )
                filtered_notice = "⚠️ 模型服务因内容安全策略未返回后续正文。请调整请求内容后重试。"
                if response.content:
                    outcome.response_text = merge_continuation(
                        outcome.response_text, response.content, self._continuation_overlap_chars,
                    )
                outcome.response_text = f"{outcome.response_text}\n\n{filtered_notice}" if outcome.response_text else filtered_notice
                outcome.loop_exhausted = False
                outcome.content_filtered = True
                break

            if response.finish_reason == "length":
                if await self._recover_truncated_output(
                    ctx, response, route_decision, iteration=iteration,
                    can_retry=iteration + 1 < iteration_limit, messages=messages,
                    outcome=outcome, recovery=recovery, counters=counters,
                    stream_publisher=stream_publisher,
                    discard_streamed_draft=_draft_policy == "stream" and on_delta is not None,
                ):
                    continue
                break

            if response.content:
                if recovery.continuing_output:
                    outcome.response_text = merge_continuation(
                        outcome.response_text, response.content, self._continuation_overlap_chars,
                    )
                else:
                    outcome.response_text = response.content

            # Post-LLM interrupt checkpoint. An interrupt may have arrived DURING
            # the (long) LLM call above. Check here — BEFORE the has_tool_calls
            # branch — so BOTH paths are covered: a plain-text reply (the common
            # case, which breaks just below) and a tool-call batch (discarded
            # before it runs). Keep whatever text the model produced and mark the
            # turn user-stopped, not exhausted. Placed before the assistant
            # tool_calls message is appended, so pending calls are dropped cleanly
            # with no dangling tool_calls message to corrupt the next turn.
            if (
                self._interrupt is not None
                and self._interrupt.is_interrupted(getattr(event, "session_key", ""))
            ):
                notice = "⏹ 已按你的请求停止。"
                outcome.response_text = (
                    f"{outcome.response_text}\n\n{notice}" if outcome.response_text.strip() else notice
                )
                outcome.loop_exhausted = False
                outcome.interrupted = True
                break

            if not response.has_tool_calls:
                if (
                    ctx.artifact_required
                    and "artifact_deliver" not in counters.successful_tools
                ):
                    if (
                        recovery.artifact_retries < self._max_output_continuations
                        and iteration + 1 < iteration_limit
                    ):
                        recovery.artifact_retries += 1
                        outcome.response_text = ""
                        recovery.continuing_output = False
                        recovery.force_no_tools = False
                        if _draft_policy == "stream" and on_delta is not None:
                            await stream_publisher.discard()
                        messages.append({
                            "role": "user",
                            "content": (
                                "[System: unmet artifact contract] A chat-only answer does not complete "
                                "this request. Use the required create, one append per turn, validate, "
                                "finalize, and deliver workflow. Issue exactly one artifact tool call now."
                            ),
                        })
                        continue
                    outcome.response_text = (
                        "⚠️ 本轮未成功生成并交付要求的报告文件，因此任务不会被标记为完成。"
                        "请回复“继续”重试产物流程。"
                    )
                    outcome.loop_exhausted = False
                    outcome.artifact_incomplete = True
                    break
                if outcome.forced_convergence:
                    # The forced final call delivered its conclusion — now the
                    # "以上是目前的进展" notice is truthful. Gate on actual
                    # text so an empty forced reply doesn't claim progress
                    # that was never shown. The plan stays NOT complete: the
                    # model was cut off, not finished.
                    if outcome.response_text:
                        counters.degraded_notices.append(notice_for(REASON_LOOP_EXHAUSTED))
                elif ctx.execution_plan and not ctx.execution_plan.is_complete:
                    from echo_agent.agent.planning.models import StepStatus

                    if not any(
                        step.status == StepStatus.FAILED
                        for step in ctx.execution_plan.steps
                    ):
                        ctx.execution_plan.is_complete = True
                if ctx.activity is not None:
                    ctx.activity.set_generating()
                outcome.loop_exhausted = False
                break

            if response.content:
                await self._emit_progress(ctx, response.content)

            self._append_tool_request(response, messages, session)

            terminal_denial = await self._execute_tool_batch(
                ctx=ctx, response=response, messages=messages, session=session,
                trace_id=trace_id, iteration=iteration, event=event,
                repeat_tracker=repeat_tracker, counters=counters,
            )
            if counters.budget_exceeded:
                from echo_agent.harness.budgets import HardBudgetExceeded

                info = counters.budget_exceeded
                budget_exc = HardBudgetExceeded(
                    str(info.get("kind") or "max_wall_time_sec"),
                    limit=float(info.get("limit") or 0.0),
                    actual=float(info.get("actual") or 0.0),
                    message=str(info.get("message") or ""),
                    checkpoint=dict(info.get("checkpoint") or {}),
                )
                await self._halt_for_budget(ctx, outcome, budget_exc)
                break
            if terminal_denial:
                # ResponseStage will replace the generic fallback below with the
                # deterministic degraded notice. Drop any pre-tool preamble so
                # the final reply cannot contradict the timeout/delivery fact.
                outcome.response_text = ""
                outcome.loop_exhausted = False
                break
            if counters.delivery_pending:
                outcome.response_text = ("报告已生成并保存。请重新登录微信，恢复后将自动补发。"
                                 if counters.delivery_pending.get("recovery_action") == "relogin" else
                                 "报告已生成并保存。微信暂时拒收，系统将在冷却后自动重试，无需重新执行任务。"
                                 if counters.delivery_pending.get("recovery_action") == "retry_later" else
                                 "报告已生成并保存。请给微信机器人发送一条消息，恢复会话后将自动补发。")
                outcome.delivery_pending = True
                outcome.loop_exhausted = False
                break
            if ctx.artifact_required and "artifact_deliver" in counters.successful_tools:
                # Delivery is the artifact contract's terminal side effect. Do
                # not spend another model call merely to phrase a summary: that
                # call could fail, be filtered, or truncate after the user has
                # already received the file and falsely downgrade a success.
                outcome.response_text = "报告已生成、校验并交付。"
                outcome.loop_exhausted = False
                break
            if counters.im_clarification_text:
                # 工具结果不是已发送消息。将本次解释和原问题一起交给正常出站链路，
                # 不再让模型把问题替换成“已发给你”；下一轮仍沿用 IM 答案绑定。
                outcome.response_text = "\n\n".join(part for part in (
                    (response.content or "").strip(), counters.im_clarification_text,
                ) if part)
                outcome.awaiting_clarification = True
                outcome.loop_exhausted = False
                break

        if outcome.loop_exhausted:
            logger.warning(
                "Agent loop exhausted max iterations ({}) for session {}",
                self._max_iterations, event.session_key,
            )
            if not outcome.response_text:
                outcome.response_text = "I encountered an issue processing your request. Please try again or rephrase your question."

        # Safety net independent of loop_exhausted: empty content with no tool
        # calls breaks the loop with loop_exhausted=False, bypassing the guard
        # above. Ensure the user always receives a reply.
        if not outcome.response_text:
            outcome.response_text = "I encountered an issue processing your request. Please try again or rephrase your question."

        if isinstance(getattr(session, "metadata", None), dict):
            if ctx.artifact_required and not outcome.delivery_pending and "artifact_deliver" not in counters.successful_tools:
                session.metadata["_artifact_continuation"] = {
                    "version": 1,
                    "trace_id": trace_id,
                    "source_event_id": str(ctx.artifact_intent_id or event.event_id or ""),
                    # conversation_context_key changes on reset, so a marker
                    # from an earlier epoch can never resume into the new one.
                    "context_key": str(ctx.context_key or event.session_key),
                    "updated_at": time.time(),
                }
            else:
                # A successful delivery and every non-artifact turn both
                # supersede the old recovery marker.  Previously ordinary
                # questions left it behind indefinitely, allowing a later bare
                # "continue" to revive an unrelated report.
                session.metadata.pop("_artifact_continuation", None)
            if outcome.output_truncated:
                session.metadata["_output_continuation"] = {
                    "tail": outcome.response_text[-self._continuation_overlap_chars:],
                    "trace_id": trace_id,
                    "attempts": recovery.continuation_attempts,
                    "updated_at": time.time(),
                }
            else:
                session.metadata.pop("_output_continuation", None)

        outcome.total_tool_calls = counters.total_tool_calls
        outcome.should_review_skills = counters.should_review_skills
        outcome.should_review_memory = counters.should_review_memory
        outcome.skill_iters = counters.skill_iters
        outcome.memory_iters = counters.memory_iters
        outcome.degraded_notices = counters.degraded_notices
        return outcome

    def _tool_definitions_for_iteration(
        self, ctx: PipelineContext, tool_defs: list[dict[str, Any]], messages: list[dict[str, Any]],
        *, iteration: int, force_no_tools: bool,
    ) -> tuple[list[dict[str, Any]], bool]:
        """Select tools and append the conclusion prompt when the cap is reached."""
        # Filter out circuit-broken tools
        unavailable = self._circuit_breaker.get_unavailable_tools()
        active_tool_defs = [
            t for t in tool_defs
            if t.get("function", {}).get("name") not in unavailable
        ] if unavailable else tool_defs

        if ctx.artifact_completion:
            active_tool_defs = [t for t in active_tool_defs if t.get("function", {}).get("name") in _ARTIFACT_TOOLS]
        forcing_final = False
        if force_no_tools:
            active_tool_defs = []
        elif not ctx.artifact_required and iteration == self._max_iterations - 1 and iteration > 0 and active_tool_defs:
            # Final-answer forcing: the last iteration must produce a
            # conclusion instead of yet another tool round. Without this,
            # exhausting the loop discards the entire turn's work and the
            # user gets a generic failure. Strip tools and tell the model
            # to wrap up. The LOOP_EXHAUSTED notice is appended only when
            # this forced call actually delivers content — attaching it
            # here would pair "以上是目前的进展" with a turn that may end
            # in a budget halt or provider error and show no progress.
            active_tool_defs = []
            forcing_final = True
            messages.append({
                "role": "user",
                "content": (
                    "[系统] 已达到本轮工具调用上限,不能再调用工具。"
                    "请基于已收集到的信息直接给出最终结论;"
                    "如果任务尚未完成,请说明当前进展和剩余缺口。"
                ),
            })
        return active_tool_defs, forcing_final

    async def _run_model_round(
        self, event: InboundEvent, stream_publisher: Any, *, messages: list[dict[str, Any]],
        active_tool_defs: list[dict[str, Any]], on_delta: Any, task_type: str,
        draft_policy: str, llm_span: Any, output_cap: int | None = None,
    ) -> tuple[LLMResponse, RouteDecision]:
        """Run the model and settle its stream, hooks, trace and usage in order."""
        started_at = time.monotonic()
        # One thinking stream per LLM round. Built even when nothing will
        # subscribe (non-cli channel) — it is a few attribute assignments,
        # and `_thinking_sink` returning None is what actually keeps the
        # provider from paying for the callback.
        thinking = ThinkingStream()
        response, route_decision = await self._chat_stream_with_routing(
            messages=messages,
            tools=active_tool_defs if active_tool_defs else None,
            on_delta=on_delta,
            on_reasoning=self._thinking_sink(event, thinking, started_at),
            task_type=task_type,
            content=event.text,
            draft_policy=draft_policy,
            **({"output_cap": output_cap} if output_cap is not None else {}),
        )

        # Optimistic streaming: the draft we just published belongs to this
        # iteration only. If the model chose to call a tool, that text was a
        # pre-tool preamble and the real answer comes from a later
        # iteration — retract it so the two never appear concatenated.
        if (
            draft_policy == "stream"
            and on_delta is not None
            and response.has_tool_calls
        ):
            await stream_publisher.discard()

        # Surface model reasoning as a thinking event. Two shapes, one line
        # on screen: providers that stream reasoning have already published
        # partial snapshots under thinking.thinking_id and this closes it
        # out; providers that don't emit their whole trace here for the
        # first time.
        await self._settle_thinking(
            event, thinking, response,
            int((time.monotonic() - started_at) * 1000),
        )

        # post_llm_call hook
        if self._hook_registry and self._hook_registry.has_hooks("post_llm_call"):
            response = await self._hook_registry.dispatch_modify(
                "post_llm_call", response, messages, session_key=event.session_key,
            )

        if self._genai_telemetry is None and self._telemetry and self._telemetry.available and response.usage:
            from echo_agent.observability.spans import start_llm_span, record_llm_usage, end_llm_span
            active = getattr(llm_span, "_otel_span", None)
            otel_span = active or start_llm_span(
                self._telemetry.get_tracer(), route_decision.model, route_decision.provider_name,
            )
            record_llm_usage(otel_span, response.usage, route_decision.model)
            if active is None:
                end_llm_span(otel_span)
        if self._genai_telemetry is not None:
            try:
                self._genai_telemetry.record_llm(
                    model=route_decision.model,
                    provider=getattr(route_decision, "provider_name", ""),
                    usage=response.usage or {},
                    active_span=getattr(llm_span, "_otel_span", None),
                    cost_usd=self._estimate_cost_safe(route_decision, response.usage) if response.usage else 0.0,
                    duration_ms=(time.monotonic() - started_at) * 1000,
                    error="" if response.finish_reason != "error" else str(response.content or "llm error"),
                )
            except Exception as exc:
                logger.debug("GenAI telemetry LLM record failed: {}", exc)

        self._tracer.end_span(
            llm_span, error=(str(response.content or "llm error") if response.finish_reason == "error" else ""),
            metadata={
                "model": route_decision.model,
                "provider": route_decision.provider_name,
                "route_reason": route_decision.reason,
                "finish": response.finish_reason,
                "raw_finish": response.raw_finish_reason,
                "requested_max_tokens": route_decision.max_tokens,
            },
        )

        if self._cost_tracker is not None and response.usage:
            _cost_before = self._cost_tracker.spent_usd
            await self._cost_tracker.record(
                route_decision.model, response.usage, route_decision.provider_name,
                channel=event.channel,
            )
            _u = response.usage if isinstance(response.usage, dict) else {}
            _turn_tokens = int(
                _u.get("total_tokens")
                or (int(_u.get("prompt_tokens") or _u.get("input_tokens") or 0)
                    + int(_u.get("completion_tokens") or _u.get("output_tokens") or 0))
            )
            # Prompt tokens = the real current-window occupancy for the gauge.
            _measured_used = int(_u.get("prompt_tokens") or _u.get("input_tokens") or 0)
            # Push the routed model's real window into the (shared) compressor
            # so the gauge shows the true max and compression triggers against
            # the capped budget — both track the model that actually answered.
            self._sync_context_window(route_decision.context_window)
            await self._emit_cost(
                event, _turn_tokens,
                self._cost_tracker.spent_usd - _cost_before,
                self._cost_tracker.spent_usd,
                model=route_decision.model,
                messages=messages,
                measured_used=_measured_used,
            )
        return response, route_decision

    async def _recover_truncated_output(
        self, ctx: PipelineContext, response: LLMResponse, route_decision: RouteDecision,
        *, iteration: int, can_retry: bool, messages: list[dict[str, Any]],
        outcome: _LoopResult, recovery: _OutputRecovery, counters: _BatchCounters,
        stream_publisher: Any, discard_streamed_draft: bool,
    ) -> bool:
        """Handle the length limit. Return True when the loop should retry."""
        # Output hit max_tokens. Provider-level reasoning promotion may
        # already have recovered text into content; whatever we have is
        # partial. Never treat this as a clean stop.
        logger.warning(
            "LLM output truncated at max_tokens in iteration {} "
            "(model {}, requested_max_tokens {}, completion_tokens {}, content_len {}, raw_finish {})",
            iteration,
            route_decision.model,
            route_decision.max_tokens,
            int((response.usage or {}).get("completion_tokens") or (response.usage or {}).get("output_tokens") or 0),
            len(response.content or ""),
            response.raw_finish_reason or "<unreported>",
        )
        if (
            ctx.artifact_required
            and "artifact_deliver" not in counters.successful_tools
        ):
            if (
                recovery.artifact_retries < self._max_output_continuations
                and can_retry
            ):
                recovery.artifact_retries += 1
                outcome.response_text = ""
                recovery.continuing_output = False
                recovery.force_no_tools = False
                if discard_streamed_draft:
                    await stream_publisher.discard()
                messages.append({
                    "role": "user",
                    "content": (
                        "[System: artifact contract recovery] Your previous prose or tool-call "
                        "payload hit the single-output limit and was not accepted as the report. "
                        "Continue the required artifact workflow now. Issue exactly one artifact "
                        "tool call in this turn; for artifact_append keep content within its schema "
                        "limit, then wait for the tool result. Do not paste report prose into chat."
                    ),
                })
                logger.info(
                    "Recovering truncated artifact workflow (attempt {}/{})",
                    recovery.artifact_retries, self._max_output_continuations,
                )
                return True
            counters.degraded_notices.append(notice_for(REASON_OUTPUT_TRUNCATED))
            outcome.response_text = (
                "⚠️ 报告在生成产物时连续命中单次输出上限，未能完成文件交付。"
                "已保留会话中的草稿记录，可回复“继续”重试。"
            )
            outcome.loop_exhausted = False
            outcome.artifact_incomplete = True
            outcome.output_truncated = True
            return False
        if response.content:
            outcome.response_text = merge_continuation(
                outcome.response_text, response.content, self._continuation_overlap_chars,
            )
            if (
                recovery.continuation_attempts < self._max_output_continuations
                and can_retry
            ):
                recovery.continuation_attempts += 1
                recovery.continuing_output = True
                recovery.force_no_tools = True
                messages.append({"role": "assistant", "content": response.content})
                messages.append({
                    "role": "user",
                    "content": (
                        "[系统：自动续写] 上一段因单次输出上限中断。"
                        "请从上一段最后一个字符之后继续，只输出缺失的后续正文；"
                        "不要重复标题、前言或已输出段落，不要调用工具，并完整收尾。"
                    ),
                })
                logger.info(
                    "Continuing truncated output (attempt {}/{}, accumulated_chars={})",
                    recovery.continuation_attempts, self._max_output_continuations, len(outcome.response_text),
                )
                return True
            counters.degraded_notices.append(notice_for(REASON_OUTPUT_TRUNCATED))
            if outcome.forced_convergence:
                counters.degraded_notices.append(notice_for(REASON_LOOP_EXHAUSTED))
            outcome.loop_exhausted = False
            outcome.output_truncated = True
            return False
        if not recovery.tried_empty_output and can_retry:
            # Nothing recoverable — retry once without tools, asking
            # for a bounded plain-text conclusion. One extra call
            # salvages the whole turn's collected context. Requires a
            # remaining iteration: on the last one, continue would fall
            # off the range and the injected instruction would never
            # be answered, so give up below instead.
            recovery.tried_empty_output = True
            recovery.force_no_tools = True
            messages.append({
                "role": "user",
                "content": (
                    "[系统] 你上一次的回复超出输出长度上限且未产生任何正文。"
                    "请不要调用工具,直接用简短的篇幅给出最终结论。"
                ),
            })
            return True
        # Retry also truncated empty (or no iterations left to retry
        # in) — give up with the truncation notice.
        counters.degraded_notices.append(notice_for(REASON_OUTPUT_TRUNCATED))
        outcome.loop_exhausted = False
        outcome.output_truncated = True
        return False

    def _append_tool_request(
        self, response: LLMResponse, messages: list[dict[str, Any]], session: Session,
    ) -> None:
        """Append the assistant's tool request to model input and session history."""
        assistant_msg: dict[str, Any] = {"role": "assistant", "content": response.content}
        assistant_msg["tool_calls"] = [tc.to_openai_format() for tc in response.tool_calls]
        # Anthropic validates the signature on every thinking block and
        # requires them replayed unmodified in the turn that continues a tool
        # call. They ride alongside the text rather than replacing it so the
        # OpenAI-shaped `content` stays intact for every other provider; the
        # Anthropic converter picks them up and others drop them. Kept off the
        # persisted session history, which stays provider-neutral.
        if getattr(response, "thinking_blocks", None):
            assistant_msg["thinking_blocks"] = response.thinking_blocks
        if getattr(response, "provider_content", None):
            assistant_msg["provider_content"] = response.provider_content
        messages.append(assistant_msg)

        tool_call_fmts = [tc.to_openai_format() for tc in response.tool_calls]
        session.add_message("assistant", response.content or "", tool_calls=tool_call_fmts,
                            **({"provider_content": response.provider_content}
                               if getattr(response, "provider_content", None) else {}))

    async def _run_pre_tool_hook(self, tool_call: Any, exec_ctx: Any) -> tuple[Any, Any]:
        """Dispatch the pre_tool_call hook chain.

        Mutates ``tool_call.arguments`` in place for any hook returning modified
        args (faithful to the original loop), and returns
        ``(cancel_reason_or_None, modified_args_or_None)``. A non-None cancel
        reason signals the caller to mark the decision BLOCKED.
        """
        hook_results = await self._hook_registry.dispatch(
            "pre_tool_call", tool_call.name, tool_call.arguments, exec_ctx,
        )
        modified_args = None
        for hr in hook_results:
            if hr.cancel:
                return hr.cancel_reason, modified_args
            if hr.modified is not None:
                tool_call.arguments = hr.modified
                modified_args = hr.modified
        return None, modified_args

    def _respill(self, tool_name: str, exec_ctx: Any, result: Any) -> Any:
        """post_tool_call 之后补一次 spill。

        registry 在 execute 内部已经 spill 过一次,但那不是最终写回边界:插件
        可以替换 result,而替换后的超长文本只会撞上 _MAX_TOOL_RESULT_CHARS 的
        哑截断。registry 侧的 apply 幂等,所以这次补调对未被插件改动的结果是
        no-op。registry 没装 spill 或不是本类型时静默跳过。
        """
        applier = getattr(self._tools, "apply_spill", None)
        if applier is None:
            return result
        try:
            return applier(tool_name, exec_ctx, result)
        except Exception as e:  # noqa: BLE001
            logger.debug("post_tool_call 后的 spill 补调失败,保留插件结果: {}", e)
            return result

    async def _execute_tool_batch(self, *, ctx, response, messages, session,
                                  trace_id, iteration, event, repeat_tracker, counters) -> bool:
        """Authorize, execute and record a batch in its original call order."""
        decisions = await self._decide_tool_batch(
            ctx, response.tool_calls, trace_id=trace_id, event=event,
            repeat_tracker=repeat_tracker, counters=counters, iteration=iteration,
        )
        results, conc_idx = await self._run_tool_decisions(ctx, decisions)
        await self._record_tool_batch(
            ctx, decisions, results, conc_idx, messages=messages, session=session,
            trace_id=trace_id, iteration=iteration, event=event, counters=counters,
        )
        return any(d.terminal for d in decisions)

    async def _decide_tool_batch(
        self, ctx: PipelineContext, tool_calls: list[ToolCallRequest], *,
        trace_id: str, event: InboundEvent, repeat_tracker: dict[str, int], counters: _BatchCounters,
        iteration: int = 0,
    ) -> list[_Decision]:
        """Approve and classify each call before any tool in the batch runs."""
        _REPEAT_BLOCK_THRESHOLD = 4
        decisions: list[_Decision] = []
        awaiting_answer = False

        for tool_index, tool_call in enumerate(tool_calls):
            d = _Decision(tool_call=tool_call, index=tool_index, verdict="RUN")
            if ctx.artifact_completion and tool_call.name not in _ARTIFACT_TOOLS:
                d.verdict = "DEFERRED"
                d.blocked_message = "Research budget is complete. Finish and deliver the existing artifact; this tool did not run."
                decisions.append(d)
                continue
            if awaiting_answer:
                d.verdict = "DEFERRED"
                d.blocked_message = "Deferred until the user answers the clarification; this tool did not run."
                decisions.append(d)
                continue
            if ctx.execution_plan is not None:
                for step in ctx.execution_plan.steps:
                    hint = (step.tool_hint or "").strip().lower()
                    if hint and tool_call.name.lower() in {
                        part.strip() for part in hint.replace("/", ",").split(",")
                    } and step.status.value in {"pending", "failed"}:
                        d.plan_step_index = step.index
                        break

            # Emit "Using tool" BEFORE approval so BLOCKED tools (denied /
            # repeat-guarded / hook-cancelled) still surface this progress,
            # matching the pre-refactor loop where it fired at the top of the
            # body. Phase B must NOT re-emit it for RUN tools.
            _friendly = friendly_activity(ActivitySnapshot(0.0, "calling_tool", tool_call.name))
            await self._emit_progress(ctx, _friendly, tool_hint=True)

            approval_check = await self._approval_gate.check(
                tool_call.name,
                tool_call.arguments,
                event.sender_id,
                channel=event.channel,
                event=event,
                running=True,
                run_id=getattr(ctx, "run_id", ""),
                step_id=iteration * 1000 + tool_index,
            )
            if approval_check.denial:
                d.verdict = "BLOCKED"
                d.blocked_message = approval_check.denial.text
                d.blocked_meta = {"success": False, "denied": True}
                d.terminal = approval_check.terminal is True
                if approval_check.notify_user and approval_check.notice:
                    counters.degraded_notices.append(approval_check.notice)
                decisions.append(d)
                continue
            d.approved = True

            # Circuit-breaker probe permit. Schema filtering above uses the
            # side-effect-free peek, so the OPEN→HALF_OPEN transition and the
            # half_open_max probe budget are enforced HERE, on the real call
            # path — without this acquire the recovery state machine never
            # runs and an opened circuit can only "recover" by accident.
            # Runs serially in Phase A so probe accounting has no races.
            if not self._circuit_breaker.is_available(tool_call.name):
                d.verdict = "BLOCKED"
                d.blocked_message = (
                    f"[Blocked] Tool '{tool_call.name}' is temporarily disabled "
                    "(circuit open after repeated failures). Try again later or "
                    "use a different approach."
                )
                d.blocked_meta = {"success": False, "circuit_open": True}
                logger.warning("Circuit breaker blocked tool call: {}", tool_call.name)
                decisions.append(d)
                continue

            # Repeat-call guard: count BEFORE executing so identical calls don't
            # keep firing side effects. The N-th identical call is short-circuited
            # with an error message instead.
            _call_key = f"{tool_call.name}:{hashlib.md5(str(sorted(tool_call.arguments.items())).encode()).hexdigest()[:8]}"
            repeat_tracker[_call_key] = repeat_tracker.get(_call_key, 0) + 1
            if repeat_tracker[_call_key] >= _REPEAT_BLOCK_THRESHOLD:
                d.verdict = "BLOCKED"
                d.blocked_message = (
                    f"[Blocked] Tool '{tool_call.name}' called with identical arguments "
                    f"{repeat_tracker[_call_key]} times. Stopping repeated calls — "
                    "vary the arguments or take a different action."
                )
                d.blocked_meta = {"success": False, "repeat_blocked": True}
                logger.warning(
                    "Blocked repeated tool call: {} ({}x)",
                    tool_call.name, repeat_tracker[_call_key],
                )
                counters.degraded_notices.append(notice_for(REASON_REPEAT_BLOCKED))
                decisions.append(d)
                continue

            d.exec_ctx = ToolExecutionContext(
                execution_id=uuid.uuid4().hex[:12],
                trace_id=trace_id,
                run_id=getattr(ctx, "run_id", ""),
                call_id=str(getattr(tool_call, "id", "") or ""),
                run_budget=getattr(ctx, "run_budget", None),
                session_key=event.session_key,
                memory_scope=getattr(event, "memory_scope", ""),
                user_id=event.sender_id,
                attempt_index=0,
                idempotency_key=build_idempotency_key(trace_id, tool_call.name, tool_index, tool_call.arguments),
                credentials=self._credentials.get_for_tool(tool_call.name),
                approved_actions=approval_check.approved_actions,
                approval_source=approval_check.approval_source,
                channel=event.channel,
                chat_id=event.chat_id,
                allowed_tools=frozenset(getattr(event, "allowed_tools", frozenset()) or frozenset()),
                is_group=event.is_group or (
                    event.channel == "whatsapp" and event.metadata.get("conversation_type") == "group"
                ),
                reply_to_id=event.reply_to_id or "",
                inbound_event_id=event.event_id,
                artifact_intent_id=ctx.artifact_intent_id,
                activity=ctx.activity,
                # Trust facts travel with the context so a nested call (a
                # delegate/spawn worker) can be gated on them. Read from the
                # typed InboundEvent fields only — never metadata, which external
                # channels populate from untrusted input.
                unattended=bool(getattr(event, "unattended", False)),
                cron_authorized=bool(getattr(event, "cron_authorized", False)),
                channel_verified=getattr(event, 'channel_verified', False) is True,
            )

            # pre_tool_call hook (may cancel/modify); modifications applied in place
            if self._hook_registry and self._hook_registry.has_hooks("pre_tool_call"):
                cancelled, _modified = await self._run_pre_tool_hook(tool_call, d.exec_ctx)
                if cancelled:
                    d.verdict = "BLOCKED"
                    d.blocked_message = f"Blocked by plugin: {cancelled}"
                    d.blocked_meta = {"success": False, "hook_cancelled": True}
                    decisions.append(d)
                    continue

            # Classify the approved call using its final arguments.
            tool_obj = self._tools.get(tool_call.name)
            try:
                d.read_only = bool(tool_obj and tool_obj.execution_mode(tool_call.arguments) == "read_only")
            except Exception:
                d.read_only = False
            d.paths = extract_paths(tool_call.arguments)
            if d.plan_step_index is not None:
                ctx.execution_plan.mark_step_running(d.plan_step_index)
            decisions.append(d)
            if (tool_call.name == "clarify" and not should_emit_cognitive(event.channel)
                    and tool_obj is not None and not tool_obj.validate_params(tool_call.arguments)):
                awaiting_answer = True
        return decisions

    async def _run_tool_decisions(
        self, ctx: PipelineContext, decisions: list[_Decision],
    ) -> tuple[dict[int, Any], set[int]]:
        """Execute independent reads first, then the serial group."""
        run_decisions = [d for d in decisions if d.verdict == "RUN"]
        results: dict[int, object] = {}  # index -> ToolResult (or Exception)

        if self._concurrency_enabled and self._max_concurrent > 1 and len(run_decisions) > 1:
            plans = [ToolPlan(index=d.index, name=d.tool_call.name,
                              read_only=d.read_only, paths=d.paths, approved=d.approved)
                     for d in run_decisions]
            conc_plans, _serial_plans = partition_concurrent(plans, workspace=self._workspace)
            conc_idx = {p.index for p in conc_plans}
        else:
            conc_idx = set()

        by_index = {d.index: d for d in run_decisions}

        if conc_idx:
            await self._emit_progress(
                ctx, f"并行执行 {len(conc_idx)} 个只读工具", tool_hint=True,
            )
            sem = asyncio.Semaphore(self._max_concurrent)

            async def _run_one(d):
                async with sem:
                    # Emit a "running" frame before execution so the cli TUI can
                    # flip this tool line into an in-progress state; the terminal
                    # frame below shares tool_call_id to pair with it.
                    await self._emit_tool_call(
                        ctx.event, d.tool_call.name, d.tool_call.arguments,
                        "running", "", tool_call_id=d.tool_call.id,
                    )
                    started = time.monotonic()
                    result = await self._tools.execute(
                        d.tool_call.name, d.tool_call.arguments, d.exec_ctx)
                    d.duration_ms = (time.monotonic() - started) * 1000
                    # post_tool_call hook — kept consistent with the serial group
                    # below so concurrently-executed read-only tools still honor
                    # the hook contract (e.g. evolution trajectory recording).
                    # `result` is a local var per decision; the gather'd tasks
                    # share no mutable state here. If a hook raises, it propagates
                    # out and is captured by gather(return_exceptions=True).
                    if self._hook_registry and self._hook_registry.has_hooks("post_tool_call"):
                        result = await self._hook_registry.dispatch_modify(
                            "post_tool_call", result, d.tool_call.name,
                            d.tool_call.arguments, d.exec_ctx,
                        )
                        # 插件可能把结果换成一段超长文本。此处才是最终写回边界,
                        # 不再过一遍 spill 就会掉进下方 16000 字符的哑截断。
                        result = self._respill(d.tool_call.name, d.exec_ctx, result)
                    return result

            conc_order = list(conc_idx)
            gathered = await asyncio.gather(
                *[_run_one(by_index[i]) for i in conc_order],
                return_exceptions=True,
            )
            for i, res in zip(conc_order, gathered):
                results[i] = res
                # Emit a tool_call frame per concurrent tool too — the serial
                # group emits inline, so without this the cli TUI would drop
                # every concurrently-executed tool. Exceptions surface as status="err".
                d = by_index[i]
                if isinstance(res, BaseException):
                    await self._emit_tool_call(
                        ctx.event, d.tool_call.name, d.tool_call.arguments,
                        "err", f"{type(res).__name__}: {res}"[:500],
                        tool_call_id=d.tool_call.id,
                    )
                else:
                    await self._emit_tool_call(
                        ctx.event, d.tool_call.name, d.tool_call.arguments,
                        "ok" if res.success else "err", res.text,
                        tool_call_id=d.tool_call.id,
                        result_meta=dict(res.metadata) if res.metadata else None,
                    )

        # serial group (runs after concurrent batch; preserves read-before-write
        # ordering because overlapping readers were demoted into this group).
        # Per-tool progress/started/done events and the post_tool_call hook are
        # kept here so serial execution stays behavior-equivalent to the original
        # loop.
        for d in run_decisions:
            if d.index in conc_idx:
                continue
            tool_call = d.tool_call

            import time as _time
            _tool_start_ts = _time.monotonic()
            if ctx.activity is not None:
                ctx.activity.enter_tool(tool_call.name)
            # Emit a "running" frame before execution so the cli TUI can flip
            # this tool line into an in-progress state; the terminal frame below
            # shares tool_call_id to pair with it.
            await self._emit_tool_call(
                ctx.event, tool_call.name, tool_call.arguments,
                "running", "", tool_call_id=tool_call.id,
            )
            await self._prepare_clarify(tool_call, ctx.event)

            try:
                started = time.monotonic()
                result = await self._tools.execute(
                    tool_call.name, tool_call.arguments, d.exec_ctx)
                d.duration_ms = (time.monotonic() - started) * 1000

                # post_tool_call hook
                if self._hook_registry and self._hook_registry.has_hooks("post_tool_call"):
                    result = await self._hook_registry.dispatch_modify(
                        "post_tool_call", result, tool_call.name, tool_call.arguments, d.exec_ctx,
                    )
                    result = self._respill(tool_call.name, d.exec_ctx, result)

                _tool_duration_ms = int((_time.monotonic() - _tool_start_ts) * 1000)
                await self._emit_tool_call(
                    ctx.event, tool_call.name, tool_call.arguments,
                    "ok" if result.success else "err", result.text,
                    tool_call_id=tool_call.id,
                    result_meta=dict(result.metadata) if result.metadata else None,
                    duration_ms=_tool_duration_ms,
                )
                if ctx.activity is not None:
                    ctx.activity.exit_tool()

                results[d.index] = result
            except BaseException as exc:  # noqa: BLE001 — recorded per-tool in Phase C
                # Fail-fast: mirror the original serial loop's `raise` on the
                # first tool exception. Record this failure but DO NOT run any
                # later serial tool — their side effects must not fire once a
                # sibling has crashed. Phase C raises at this decision's index
                # (in original order) before reaching the unexecuted ones.
                # Emit a terminal tool_call frame so the cli TUI doesn't leave
                # the "started" progress hanging with no resolution — a real
                # crash was previously invisible in the cognitive stream.
                if ctx.activity is not None:
                    ctx.activity.exit_tool()
                await self._emit_tool_call(
                    ctx.event, tool_call.name, tool_call.arguments,
                    "err", f"{type(exc).__name__}: {exc}"[:500],
                    tool_call_id=tool_call.id,
                )
                results[d.index] = exc
                break
            finally:
                # The clarify prompt (if this was one) is no longer answerable
                # once execute() has returned, by answer OR by crash. Tell the
                # client explicitly on both paths so it never has to infer it.
                await self._finish_clarify(tool_call, ctx.event)
        return results, conc_idx

    async def _record_tool_batch(
        self, ctx: PipelineContext, decisions: list[_Decision], results: dict[int, Any], conc_idx: set[int],
        *, messages: list[dict[str, Any]], session: Session, trace_id: str,
        iteration: int, event: InboundEvent, counters: _BatchCounters,
    ) -> None:
        """Write tool results and plan progress in the model's original call order."""
        for d in decisions:
            tool_call = d.tool_call
            if d.verdict == "DEFERRED":
                messages.append({"role": "tool", "tool_call_id": tool_call.id,
                                 "name": tool_call.name, "content": d.blocked_message})
                session.add_message("tool", d.blocked_message,
                                    tool_call_id=tool_call.id, name=tool_call.name)
                continue
            tool_span = self._tracer.start_span(
                trace_id, f"tool_{iteration}_{d.index}", f"tool:{tool_call.name}", "tool_call")

            if d.verdict == "BLOCKED":
                messages.append({"role": "tool", "tool_call_id": tool_call.id,
                                 "name": tool_call.name, "content": d.blocked_message})
                session.add_message("tool", d.blocked_message,
                                    tool_call_id=tool_call.id, name=tool_call.name)
                self._tracer.end_span(tool_span, metadata=d.blocked_meta)
                counters.total_tool_calls += 1
                if d.plan_step_index is not None and ctx.execution_plan is not None:
                    ctx.execution_plan.mark_step_failed(
                        d.plan_step_index, d.blocked_message[:500],
                    )
                continue

            res = results.get(d.index)
            if isinstance(res, BaseException):
                # Every announced tool_call must get a paired tool message, and
                # the failure is counted by the circuit breaker. What differs is
                # whether the exception propagates:
                #   - concurrent group -> failure isolation: append an error tool
                #     message, record the failure, but DO NOT raise — sibling
                #     read-only tools have already completed and the batch must
                #     not be aborted by one tool crashing.
                #   - serial group -> fail-fast: preserve the original loop's
                #     behavior and re-raise so later writeback is skipped.
                # A bare asyncio.CancelledError must NEVER be swallowed
                # regardless of source: a cancellation signal is not an ordinary
                # tool failure and must always propagate.
                err_text = "Tool execution interrupted before producing a result."
                messages.append({"role": "tool", "tool_call_id": tool_call.id,
                                 "name": tool_call.name, "content": err_text})
                try:
                    session.add_message("tool", err_text, tool_call_id=tool_call.id, name=tool_call.name)
                except Exception:
                    # Session bookkeeping must not mask the interrupted tool error.
                    pass
                try:
                    self._tracer.end_span(tool_span, error="interrupted")
                except Exception:
                    # Tracing teardown is best-effort during tool interruption.
                    pass
                try:
                    self._circuit_breaker.record_failure(tool_call.name)
                except Exception:
                    # Failure accounting must not replace the interrupted tool error.
                    pass
                counters.total_tool_calls += 1
                if d.plan_step_index is not None and ctx.execution_plan is not None:
                    ctx.execution_plan.mark_step_failed(d.plan_step_index, err_text)
                if isinstance(res, asyncio.CancelledError):
                    raise res
                if d.index in conc_idx:
                    # Isolated concurrent-group failure: keep writing back the
                    # remaining decisions instead of aborting the batch.
                    continue
                raise res

            result = res
            if isinstance(result.metadata, dict) and result.metadata.get("budget_exceeded"):
                counters.budget_exceeded = dict(result.metadata)
            result_text = result.text
            if len(result_text) > self._MAX_TOOL_RESULT_CHARS:
                result_text = result_text[:self._MAX_TOOL_RESULT_CHARS] + "\n...(truncated)"

            self._tracer.end_span(tool_span, metadata={"success": result.success})

            if self._telemetry and self._telemetry.available and getattr(tool_span, "_otel_span", None) is None:
                from echo_agent.observability.spans import start_tool_span, end_tool_span
                otel_tool = start_tool_span(self._telemetry.get_tracer(), tool_call.name)
                end_tool_span(otel_tool, error=None if result.success else result.error)
            if self._genai_telemetry is not None:
                try:
                    if result.metadata and result.metadata.get("sandbox_tier"):
                        self._genai_telemetry.record_sandbox(
                            tier=result.metadata["sandbox_tier"],
                            duration_ms=d.duration_ms,
                            error=result.error,
                        )
                    self._genai_telemetry.record_tool(
                        tool_call.name,
                        success=bool(result.success),
                        duration_ms=d.duration_ms,
                        error=str(result.error or ""),
                    )
                except Exception as exc:
                    logger.debug("GenAI telemetry tool record failed: {}", exc)

            messages.append({"role": "tool", "tool_call_id": tool_call.id,
                             "name": tool_call.name, "content": result_text})
            session.add_message("tool", result_text, tool_call_id=tool_call.id, name=tool_call.name)

            counters.total_tool_calls += 1
            counters.skill_iters += 1
            counters.memory_iters += 1

            if tool_call.name == "artifact_deliver" and result.metadata.get("delivery_pending") is True:
                counters.delivery_pending = dict(result.metadata)
            outputs = getattr(self._bus, "scheduled_outputs", None)
            if result.success and tool_call.name in _ARTIFACT_TOOLS and outputs is not None:
                await outputs.artifact_progress(event, self._tools.get(tool_call.name), result.metadata)

            # Per-tool circuit breaker. Only infrastructure failures (timeout/
            # dependency/internal) count toward opening the circuit — validation
            # and business failures are part of normal interaction; counting
            # them lets one session's bad arguments disable the tool for every
            # session (the breaker is process-global).
            if result.success:
                self._circuit_breaker.record_success(tool_call.name)
                counters.successful_tools.add(tool_call.name)
                if tool_call.name == "clarify" and not should_emit_cognitive(event.channel):
                    counters.im_clarification_text = result_text
            elif result.is_infra_failure:
                self._circuit_breaker.record_failure(tool_call.name)
            if tool_call.name == "clarify" and not result.success and self._clarify is not None:
                self._clarify.clear_im_pending(event.session_key)

            if d.plan_step_index is not None and ctx.execution_plan is not None:
                if result.success:
                    ctx.execution_plan.mark_step_complete(
                        d.plan_step_index, result_text[:500],
                    )
                else:
                    ctx.execution_plan.mark_step_failed(
                        d.plan_step_index, (result.error or result_text)[:500],
                    )

            if (self._nudge_interval > 0 and counters.skill_iters >= self._nudge_interval
                    and self._tools.has("skill_manage")):
                counters.should_review_skills = True
                counters.skill_iters = 0
            if (self._memory_nudge_interval > 0 and counters.memory_iters >= self._memory_nudge_interval
                    and self._tools.has("memory")):
                counters.should_review_memory = True
                # Counter NOT reset here — see run(): it is zeroed only after the
                # background review succeeds, so a failed review re-triggers next
                # turn instead of dropping this batch permanently.

        if self._plan_run_store is not None and ctx.plan_run_id and ctx.execution_plan is not None:
            try:
                await self._plan_run_store.update(
                    ctx.plan_run_id, ctx.execution_plan, status="running",
                )
            except Exception as e:
                logger.debug("Plan step progress persistence failed: {}", e)

    def _can_retract_draft(self, channel: str) -> bool:
        """True when *channel* can visually replace text it already delivered,
        which is what makes optimistic streaming safe (see
        channels.stream_optimistic_channels).

        Anything other than a real list of patterns (missing key on an older
        config, a partially-built stub) reads as "not allowed" — the buffered
        path is the safe default, so an unrecognised config must never opt a
        send-only channel into showing retractable drafts.
        """
        patterns = getattr(self._config.channels, "stream_optimistic_channels", None)
        if not isinstance(patterns, list) or not patterns:
            return False
        return channel_matches(channel, patterns)

    async def _chat_stream_with_routing(
        self,
        *,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        on_delta: Any | None,
        task_type: str,
        content: str,
        draft_policy: str | None = None,
        on_reasoning: Any | None = None,
        output_cap: int | None = None,
    ) -> tuple[LLMResponse, RouteDecision]:
        """Route to appropriate model with fallback chain and streaming."""
        if not self._router:
            response = await self._provider.chat_stream_with_retry(
                messages=messages,
                tools=tools,
                model=self._default_model or None,
                on_delta=on_delta,
                on_reasoning=on_reasoning,
                draft_policy=draft_policy,
                **({"max_tokens": output_cap} if output_cap is not None else {}),
            )
            return response, RouteDecision(provider_name="default", model=self._default_model, reason="no router")

        emitted = False
        # Reasoning from a FAILED candidate is not replayed by the next one:
        # snapshots accumulate into one trace, so a second provider's thinking
        # would be appended to the dead first attempt's and read as one garbled
        # thought. Same rule as chat_stream_with_retry's reasoning_open, applied
        # one level up across the fallback chain.
        reasoning_open = True

        async def routed_delta(delta: str) -> None:
            nonlocal emitted
            emitted = True
            if on_delta:
                maybe = on_delta(delta)
                if asyncio.iscoroutine(maybe):
                    await maybe

        reasoning_seen = False

        async def routed_reasoning(delta: str) -> None:
            nonlocal reasoning_seen
            if not reasoning_open or not on_reasoning:
                return
            reasoning_seen = True
            maybe = on_reasoning(delta)
            if asyncio.iscoroutine(maybe):
                await maybe

        last_response: LLMResponse | None = None
        last_decision: RouteDecision | None = None
        for provider_name, provider, decision in self._router.route_candidates(task_type, content):
            if not self._router.admit_provider(provider_name):
                continue
            try:
                response = await provider.chat_stream_with_retry(
                    messages=messages,
                    tools=tools,
                    model=decision.model,
                    on_delta=routed_delta if on_delta else None,
                    on_reasoning=routed_reasoning if on_reasoning else None,
                    max_tokens=(min(decision.max_tokens or output_cap, output_cap)
                                if output_cap is not None else decision.max_tokens),
                    temperature=decision.temperature,
                    draft_policy=draft_policy,
                )
            except BaseException:
                self._router.release_provider_probe(provider_name)
                raise
            last_response = response
            last_decision = decision
            if response.finish_reason != "error":
                self._router.mark_success(provider_name)
                return response, decision
            self._router.mark_failure(provider_name, response.content or "LLM error")
            logger.warning("LLM provider '{}' failed for model '{}': {}", provider_name, decision.model, response.content)
            if emitted:
                return response, decision
            if reasoning_seen:
                reasoning_open = False

        if last_response and last_decision:
            return last_response, last_decision
        return LLMResponse(
            content="No model provider is currently available; providers may be in cooldown or disabled.",
            finish_reason="error",
        ), RouteDecision(model=self._default_model, reason="router empty")
