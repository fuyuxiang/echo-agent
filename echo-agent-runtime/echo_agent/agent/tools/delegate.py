"""Delegate tool — orchestrator-worker engine for parallel task delegation.

The main agent (orchestrator) calls this tool when it decides a task benefits from
decomposition or parallel execution. Workers run with tool containment and return
structured results.
"""

from __future__ import annotations

import asyncio
import time
import uuid
from contextlib import nullcontext
from pathlib import Path
from typing import Any

from loguru import logger

from echo_agent.agent.multi_agent.audit import DispatchAuditLog
from echo_agent.agent.multi_agent.models import WorkerProfile, WorkerResult, WorkerToolOutcome
from echo_agent.agent.multi_agent.registry import WorkerRegistry
from echo_agent.agent.multi_agent.runtime import WorkerExecutor, WorkerProgress, charge_worker_usage
from echo_agent.tools import Tool, ToolExecutionContext, ToolResult
from echo_agent.models.provider import LLMProvider, ToolCallRequest


WORKER_BLOCKED_TOOLS = frozenset({
    "delegate_task",
    "spawn_task",
    "clarify",
    "message",
    "notify",
    "cronjob",
})

# spawn_task runs a self-contained background agent whose whole purpose is to
# "go land one thing" on the user's behalf (write a file, register a cron job,
# run a command). Unlike delegate workers — which report findings back to the
# orchestrator — a spawned worker IS the actor, so it is allowed to schedule
# cron jobs. spawn/delegate/clarify are still blocked: they are the recursion
# vectors (a spawned worker must not spawn again — that was the message storm
# c2afd52 tried to kill). message/notify stay blocked so the worker cannot talk
# to the user directly; its result is delivered once, by SpawnTool itself.
SPAWN_BLOCKED_TOOLS = frozenset({
    "delegate_task",
    "spawn_task",
    "clarify",
    "message",
    "notify",
})

_MAX_TOOL_RESULT_CHARS = 16000


def build_worker_tool_executor(
    *,
    tool_registry: Any,
    approval_gate: Any,
    credentials: Any,
    parent_ctx: ToolExecutionContext | None,
    allowed_tools: set[str],
    depth: int,
    worker_index: int = 0,
) -> Any:
    """Build a tool executor that runs worker tool calls through the real
    ToolRegistry, gated by the approval flow and contained to ``allowed_tools``.

    Shared by DelegateTool (orchestrator workers) and SpawnTool (background
    workers) so both honour the exact same approval/containment contract.
    """

    async def _execute(tool_name: str, tool_call: ToolCallRequest, index: int) -> WorkerToolOutcome:
        if tool_name not in allowed_tools:
            return WorkerToolOutcome(
                text=f"Error: Tool '{tool_name}' is not available for this worker.",
                success=False,
            )

        # Gate the worker's call on the SAME facts as the turn that dispatched it.
        # This used to pass channel="" and event=None, which the gate read as a
        # local human-at-the-keyboard session (""  is in _INTERACTIVE_CHANNELS):
        # a worker's exec auto-approved on cli_auto_approve even when the parent
        # call arrived from telegram and would itself have needed consent, and a
        # scheduled job's worker looked interactive rather than unattended. The
        # dispatch is gated too (delegate/spawn are EXEC-tier), but a worker must
        # not be able to reach further than whoever dispatched it.
        #
        # nested=True tells the gate no keyboard is behind this call, so the
        # interactive shortcuts do not apply regardless of the channel string.
        approval_check = await approval_gate.check(
            tool_name,
            tool_call.arguments,
            parent_ctx.user_id if parent_ctx else "",
            channel=parent_ctx.channel if parent_ctx else "",
            event=None,
            running=True,
            unattended=bool(parent_ctx.unattended) if parent_ctx else False,
            cron_authorized=bool(parent_ctx.cron_authorized) if parent_ctx else False,
            nested=True,
            **({"run_id": parent_ctx.run_id, "step_id": index} if parent_ctx and parent_ctx.run_id else {}),
        )
        if approval_check.denial:
            return WorkerToolOutcome(
                text=f"Error: {approval_check.denial.error or approval_check.denial.text}",
                success=False,
            )

        from echo_agent.tools import build_idempotency_key
        trace_id = parent_ctx.trace_id if parent_ctx else uuid.uuid4().hex[:12]
        worker_ctx = ToolExecutionContext(
            execution_id=uuid.uuid4().hex[:12],
            trace_id=trace_id,
            run_id=parent_ctx.run_id if parent_ctx else "",
            run_budget=parent_ctx.run_budget if parent_ctx else None,
            call_id=str(tool_call.id or ""),
            session_key=parent_ctx.session_key if parent_ctx else "",
            memory_scope=parent_ctx.memory_scope if parent_ctx else "",
            user_id=parent_ctx.user_id if parent_ctx else "",
            agent_id=f"worker_{depth}",
            attempt_index=0,
            idempotency_key=build_idempotency_key(
                f"{trace_id}:{getattr(parent_ctx, 'call_id', '')}:{worker_index}:{tool_call.id}",
                tool_name, index, tool_call.arguments,
            ),
            parent_execution_id=f"worker:{tool_name}:{depth}",
            credentials=credentials.get_for_tool(tool_name) if credentials else {},
            approved_actions=approval_check.approved_actions,
            approval_source=approval_check.approval_source,
            allowed_tools=frozenset(allowed_tools),
            # Carry the origin and trust facts down, so a tool that itself
            # consults them (or a deeper nesting level) sees the dispatching
            # turn's context rather than a blank one.
            channel=parent_ctx.channel if parent_ctx else "",
            chat_id=parent_ctx.chat_id if parent_ctx else "",
            is_group=parent_ctx.is_group if parent_ctx else False,
            unattended=bool(parent_ctx.unattended) if parent_ctx else False,
            cron_authorized=bool(parent_ctx.cron_authorized) if parent_ctx else False,
            # Preserve the originating user turn through worker isolation.
            # Delivery tools use this as their idempotency scope and outbound
            # correlation; replacing it with a worker-local execution id would
            # both duplicate same-turn retries and detach delivery from the
            # authoritative final reply.
            inbound_event_id=parent_ctx.inbound_event_id if parent_ctx else "",
            artifact_intent_id=parent_ctx.artifact_intent_id if parent_ctx else "",
        )
        result = await tool_registry.execute(tool_name, tool_call.arguments, worker_ctx)
        text = result.text
        if len(text) > _MAX_TOOL_RESULT_CHARS:
            text = text[:_MAX_TOOL_RESULT_CHARS] + "\n...(truncated)"
        # Carry success through instead of collapsing to text: the worker loop
        # uses it to stop burning iterations on a tool that keeps failing.
        return WorkerToolOutcome(text=text, success=bool(getattr(result, "success", True)))

    return _execute


class DelegateTool(Tool):
    name = "delegate_task"
    description = (
        "Delegate subtask(s) to worker agent(s) for parallel or isolated execution. "
        "Use when: the task needs parallel research from multiple sources, "
        "the task is complex enough to benefit from decomposition, "
        "or the task requires isolated context to avoid polluting the main conversation. "
        "For simple tasks you can handle directly, do NOT delegate."
    )
    parameters = {
        "type": "object",
        "properties": {
            "tasks": {
                "type": "array",
                "description": "List of subtasks to execute in parallel. Use this for multi-task delegation.",
                "items": {
                    "type": "object",
                    "properties": {
                        "goal": {
                            "type": "string",
                            "description": "Clear task description including expected output format.",
                        },
                        "tools": {
                            "type": "array",
                            "items": {"type": "string"},
                            "description": "Tool names this worker can use (subset of available tools). Omit to use profile defaults or all tools.",
                        },
                        "worker_profile": {
                            "type": "string",
                            "description": "Optional worker template ID (e.g. 'coder', 'researcher', 'operator').",
                        },
                        "max_iterations": {
                            "type": "integer",
                            "description": "Max tool-call iterations for this worker.",
                            "default": 12,
                        },
                    },
                    "required": ["goal"],
                },
            },
            "goal": {
                "type": "string",
                "description": "Single task goal (shorthand for tasks with one item).",
            },
            "tools": {
                "type": "array",
                "items": {"type": "string"},
                "description": "Tools for single-task mode.",
            },
            "worker_profile": {
                "type": "string",
                "description": "Worker template for single-task mode.",
            },
            "max_iterations": {
                "type": "integer",
                "description": "Max iterations for single-task mode.",
                "default": 12,
            },
        },
    }
    risk_level = "exec"
    timeout_seconds = 600

    def __init__(
        self,
        *,
        provider: LLMProvider,
        model_router: Any | None = None,
        tool_registry: Any,
        worker_registry: WorkerRegistry,
        approval_gate: Any,
        credentials: Any,
        audit_path: Path | None = None,
        max_depth: int = 3,
        max_parallel_workers: int = 4,
        max_worker_iterations: int = 12,
        default_model: str = "",
        progress_enabled: bool = True,
        cost_tracker: Any | None = None,
        lane_scheduler: Any = None,
    ):
        self._provider = provider
        self._tool_registry = tool_registry
        self._lane_scheduler = lane_scheduler
        self._worker_registry = worker_registry
        self._approval_gate = approval_gate
        self._credentials = credentials
        self._audit = DispatchAuditLog(audit_path) if audit_path else None
        self._max_depth = max_depth
        self._max_parallel = max_parallel_workers
        self._max_worker_iterations = max_worker_iterations
        self._default_model = default_model
        self._progress_enabled = progress_enabled
        self._executor = WorkerExecutor(
            provider=provider,
            model_router=model_router,
            default_model=default_model,
            cost_tracker=cost_tracker,
        )

    def execution_mode(self, params: dict[str, Any]) -> str:
        return "side_effect"

    async def execute(self, params: dict[str, Any], ctx: ToolExecutionContext | None = None) -> ToolResult:
        current_depth = self._get_depth(ctx)
        if current_depth >= self._max_depth:
            return ToolResult(
                success=False,
                error=f"Delegation depth limit reached ({self._max_depth}). Handle the task directly.",
            )

        tasks = self._normalize_tasks(params)
        if not tasks:
            return ToolResult(success=False, error="No tasks specified. Provide 'goal' or 'tasks' array.")

        if len(tasks) > self._max_parallel:
            tasks = tasks[:self._max_parallel]
            logger.warning("Truncated delegation to {} parallel workers", self._max_parallel)

        available_tools = set(self._tool_registry.ready_tool_names) - WORKER_BLOCKED_TOOLS
        if ctx and ctx.allowed_tools:
            available_tools.intersection_update(ctx.allowed_tools)
        started = time.monotonic()
        total = len(tasks)
        activity = ctx.activity if ctx and self._progress_enabled else None

        def _record_progress(progress: WorkerProgress) -> None:
            if activity is not None:
                activity.report_worker_progress(
                    task_index=progress.task_index,
                    total=total,
                    kind=progress.kind,
                    iteration=progress.iteration,
                    tool_name=progress.tool_name,
                )

        worker_kwargs: list[dict[str, Any]] = []
        for i, task_spec in enumerate(tasks):
            worker_tools = self._resolve_worker_tools(task_spec, available_tools)
            tool_defs = [
                schema for schema in self._tool_registry.get_ready_definitions()
                if schema.get("function", {}).get("name") in worker_tools
            ]
            profile = self._resolve_profile(task_spec)
            max_iter = min(
                task_spec.get("max_iterations", self._max_worker_iterations),
                self._max_worker_iterations,
            )

            tool_executor = self._make_tool_executor(ctx, worker_tools, current_depth, i)

            worker_kwargs.append(dict(
                task_index=i,
                goal=task_spec["goal"],
                profile=profile,
                tool_defs=tool_defs,
                tool_executor=tool_executor,
                max_iterations=max_iter,
                timeout_seconds=self.timeout_seconds / max(1, len(tasks)),
                on_progress=_record_progress if activity is not None else None,
                channel=ctx.channel if ctx else "",
                run_budget=ctx.run_budget if ctx else None,
            ))

        if self._lane_scheduler is not None:
            # Coordinators may already occupy every subagent lane slot.
            # Leaf workers use a separate bounded pool and respect backpressure.
            async def scheduled(kwargs: dict[str, Any]) -> WorkerResult:
                task = await self._lane_scheduler.submit_wait(
                    "delegate_workers", lambda: self._executor.run(**kwargs), priority=0,
                )
                return await task

            workers = [scheduled(kwargs) for kwargs in worker_kwargs]
        else:
            workers = [self._executor.run(**kwargs) for kwargs in worker_kwargs]

        results = await asyncio.gather(*workers, return_exceptions=True)

        worker_results: list[WorkerResult] = []
        for i, r in enumerate(results):
            if isinstance(r, BaseException):
                logger.error("Worker {} failed with exception: {}", i, r)
                worker_results.append(WorkerResult(
                    task_index=i,
                    status="failed",
                    error=str(r),
                    duration_seconds=time.monotonic() - started,
                ))
            else:
                worker_results.append(r)

        total_duration = time.monotonic() - started

        if self._audit:
            self._audit.write({
                "type": "delegation",
                "tasks": [t["goal"][:200] for t in tasks],
                "results": [
                    {"index": wr.task_index, "status": wr.status, "iterations": wr.iterations, "tool_calls": wr.tool_calls}
                    for wr in worker_results
                ],
                "total_duration_seconds": round(total_duration, 2),
                "depth": current_depth,
            })

        output = self._format_results(worker_results, total_duration)
        all_success = all(wr.status == "completed" for wr in worker_results)

        return ToolResult(
            success=all_success,
            output=output,
            error=output if not all_success else "",
            metadata={
                "worker_count": len(worker_results),
                "total_duration": round(total_duration, 2),
                "depth": current_depth,
            },
        )

    # --- PLACEHOLDER_PRIVATE_METHODS ---

    def _normalize_tasks(self, params: dict[str, Any]) -> list[dict[str, Any]]:
        if "tasks" in params and params["tasks"]:
            return params["tasks"]
        if "goal" in params and params["goal"]:
            return [{
                "goal": params["goal"],
                "tools": params.get("tools"),
                "worker_profile": params.get("worker_profile"),
                "max_iterations": params.get("max_iterations", self._max_worker_iterations),
            }]
        return []

    def _resolve_profile(self, task_spec: dict[str, Any]) -> WorkerProfile | None:
        profile_id = task_spec.get("worker_profile")
        if not profile_id:
            return None
        return self._worker_registry.get(profile_id)

    def _resolve_worker_tools(self, task_spec: dict[str, Any], available: set[str]) -> set[str]:
        requested = task_spec.get("tools")
        if requested:
            return set(requested) & available

        profile = self._resolve_profile(task_spec)
        if profile and profile.default_tools:
            return set(profile.default_tools) & available

        return available

    def _get_depth(self, ctx: ToolExecutionContext | None) -> int:
        if not ctx or not ctx.parent_execution_id:
            return 0
        if ctx.parent_execution_id.startswith("worker:"):
            parts = ctx.parent_execution_id.split(":")
            if len(parts) >= 3:
                try:
                    return int(parts[2]) + 1
                except ValueError:
                    # Malformed legacy worker IDs have no trustworthy depth;
                    # use the bounded first-child fallback below.
                    pass
            return 1
        return 0

    def _make_tool_executor(
        self, parent_ctx: ToolExecutionContext | None, allowed_tools: set[str], depth: int, worker_index: int = 0
    ) -> Any:
        return build_worker_tool_executor(
            tool_registry=self._tool_registry,
            approval_gate=self._approval_gate,
            credentials=self._credentials,
            parent_ctx=parent_ctx,
            allowed_tools=allowed_tools,
            depth=depth,
            worker_index=worker_index,
        )

    @staticmethod
    def _format_results(results: list[WorkerResult], total_duration: float) -> str:
        output_parts = []
        for wr in sorted(results, key=lambda r: r.task_index):
            header = f"[Worker {wr.task_index}] status={wr.status}"
            if wr.iterations:
                header += f" iterations={wr.iterations}"
            if wr.tool_calls:
                header += f" tool_calls={wr.tool_calls}"
            header += f" duration={wr.duration_seconds:.1f}s"
            output_parts.append(header)
            if wr.output:
                output_parts.append(wr.output)
            if wr.error:
                output_parts.append(f"Error: {wr.error}")
            output_parts.append("")

        output_parts.append(f"Total duration: {total_duration:.1f}s")
        return "\n".join(output_parts)


class SpawnTool(Tool):
    """Spawn a background worker agent that runs asynchronously WITH tools.

    Unlike a bare chat completion, the spawned worker executes real tool calls
    (exec, write_file, cronjob, ...) through the shared ToolRegistry, gated by
    the same approval flow delegate workers use. It is the actor for the task,
    not a planner: its final result reflects side effects actually performed,
    so a spawned "set a daily reminder" task really writes scheduler.json.
    """

    name = "spawn_task"
    description = (
        "Spawn a background worker that runs asynchronously and CAN use tools "
        "(run commands, write files, schedule cron jobs). Returns immediately "
        "with a task ID; the real result is delivered when the worker finishes. "
        "Use for fire-and-forget work that must actually take effect in the "
        "background. The worker cannot spawn or delegate further."
    )
    parameters = {
        "type": "object",
        "properties": {
            "task": {"type": "string", "description": "Description of the task to run in background. Include the expected concrete outcome (e.g. 'schedule a 6:30 daily job')."},
            "context": {"type": "string", "description": "Additional context for the background worker."},
        },
        "required": ["task"],
    }
    risk_level = "exec"

    def __init__(
        self,
        provider: LLMProvider,
        bus: Any = None,
        *,
        tool_registry: Any = None,
        approval_gate: Any = None,
        credentials: Any = None,
        model_router: Any | None = None,
        default_model: str = "",
        max_iterations: int = 12,
        timeout_seconds: float = 300.0,
        cost_tracker: Any | None = None,
        lane_scheduler: Any = None,
    ):
        self._provider = provider
        self._bus = bus
        self._tool_registry = tool_registry
        self._approval_gate = approval_gate
        self._credentials = credentials
        self._default_model = default_model
        self._max_iterations = max_iterations
        self._timeout_seconds = timeout_seconds
        self._cost_tracker = cost_tracker
        self._executor = WorkerExecutor(
            provider=provider,
            model_router=model_router,
            default_model=default_model,
            cost_tracker=cost_tracker,
        )
        self._tasks: dict[str, asyncio.Task] = {}
        self._closing = False
        self._lane_scheduler = lane_scheduler

    def set_lane_scheduler(self, lane_scheduler: Any) -> None:
        self._lane_scheduler = lane_scheduler

    def execution_mode(self, params: dict[str, Any]) -> str:
        return "side_effect"

    async def execute(self, params: dict[str, Any], ctx: ToolExecutionContext | None = None) -> ToolResult:
        if self._closing:
            return ToolResult(
                success=False,
                error="background task runner is shutting down",
                error_kind="business",
            )
        task_desc = params["task"]
        extra = params.get("context", "")
        task_id = f"bg_{uuid.uuid4().hex[:8]}"

        if self._lane_scheduler is not None:
            try:
                async_task = self._lane_scheduler.submit(
                    "subagent",
                    lambda: self._run_background(task_id, task_desc, extra, ctx),
                    priority=0,
                    job_id=task_id,
                )
            except RuntimeError as exc:
                return ToolResult(success=False, error=f"Background queue unavailable: {exc}", error_kind="business")
        else:
            async_task = asyncio.create_task(self._run_background(task_id, task_desc, extra, ctx))
        self._tasks[task_id] = async_task
        return ToolResult(
            output=f"Background task '{task_id}' started. The result will be delivered when the worker finishes.",
            metadata={"task_id": task_id},
        )

    async def aclose(self) -> None:
        """Cancel and join every owned worker before its dependencies close."""
        self._closing = True
        tasks = list(self._tasks.values())
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        # Done callbacks normally remove entries in _run_background.finally;
        # clear defensively for tasks cancelled before their coroutine starts.
        self._tasks.clear()

    def _worker_tools(self, ctx: ToolExecutionContext | None = None) -> tuple[set[str], list[dict[str, Any]]]:
        """Resolve the tool set and schemas the background worker may use."""
        if not self._tool_registry:
            return set(), []
        allowed = set(self._tool_registry.ready_tool_names) - SPAWN_BLOCKED_TOOLS
        if ctx and ctx.allowed_tools:
            allowed.intersection_update(ctx.allowed_tools)
        tool_defs = [
            schema for schema in self._tool_registry.get_ready_definitions()
            if schema.get("function", {}).get("name") in allowed
        ]
        return allowed, tool_defs

    async def _run_background(self, task_id: str, task: str, context: str, ctx: ToolExecutionContext | None) -> None:
        try:
            result = await self._execute_worker(task_id, task, context, ctx)
            # Collapse newlines: a multi-line result (a failed worker appends its
            # error on its own line) otherwise spills past the timestamped first
            # line and reads like stray un-logged stderr output.
            logger.info(
                "Background task {} finished: {}",
                task_id, " ".join(result.split())[:300],
            )
            await self._announce(task_id, result, ctx)
        except Exception as e:
            logger.error("Background task {} failed: {}", task_id, e)
            await self._announce(task_id, f"任务执行失败：{e}", ctx)
        finally:
            self._tasks.pop(task_id, None)

    async def _execute_worker(self, task_id: str, task: str, context: str, ctx: ToolExecutionContext | None) -> str:
        # No tool registry wired (e.g. multi-agent disabled path): fall back to a
        # plain completion so the tool still answers, but say so honestly.
        if not self._tool_registry or not self._approval_gate:
            if self._cost_tracker is not None:
                self._cost_tracker.enforce()
            messages = [
                {"role": "system", "content": "You are a background agent. Complete the task and provide a concise result."},
                {"role": "user", "content": f"{task}\n\n{context}".strip()},
            ]
            budget = ctx.run_budget if ctx else None
            window = budget.model_window(messages, []) if budget is not None else nullcontext()
            async with window as cap:
                resp = await asyncio.wait_for(self._provider.chat_with_retry(
                    messages=messages, model=self._default_model or None,
                    **({"max_tokens": cap} if cap is not None else {}),
                ), timeout=self._timeout_seconds)
                if resp.usage:
                    model = resp.model or self._default_model or self._provider.get_default_model()
                    if self._cost_tracker is not None:
                        await self._cost_tracker.record(model, resp.usage, "default", channel=ctx.channel if ctx else "")
                    charge_worker_usage(budget, resp.usage, model, "default", self._cost_tracker)
            if resp.finish_reason in {"error", "length", "content_filter"}:
                return f"[failed] Model did not complete (finish_reason={resp.finish_reason})\n{resp.content or ''}"
            return resp.content or "(no response)"

        allowed_tools, tool_defs = self._worker_tools(ctx)
        tool_executor = build_worker_tool_executor(
            tool_registry=self._tool_registry,
            approval_gate=self._approval_gate,
            credentials=self._credentials,
            parent_ctx=ctx,
            allowed_tools=allowed_tools,
            depth=1,
        )
        instructions = (
            "You are a background worker executing a task on the user's behalf. "
            "You MUST actually perform the work using the available tools — do not "
            "merely describe a plan. After acting, verify the effect took place "
            "(e.g. read back the file/row you wrote) and report the concrete result. "
            "If a required tool is unavailable or denied, say so plainly; never "
            "claim success you did not achieve."
        )
        if context:
            instructions += f"\n\nContext:\n{context}"

        worker_result = await self._executor.run(
            task_index=0,
            goal=task,
            system_prompt=instructions,
            tool_defs=tool_defs,
            tool_executor=tool_executor,
            max_iterations=self._max_iterations,
            timeout_seconds=self._timeout_seconds,
            channel=ctx.channel if ctx else "",
            run_budget=ctx.run_budget if ctx else None,
        )
        output = worker_result.output or "(no result)"
        if worker_result.status != "completed":
            output = f"[{worker_result.status}] {output}"
            if worker_result.error:
                output += f"\n{worker_result.error}"
        return output

    async def _announce(self, task_id: str, result: str, ctx: ToolExecutionContext | None) -> None:
        if not self._bus:
            return
        from echo_agent.bus.events import OutboundEvent
        from echo_agent.scheduler.delivery import target_from_session_key

        if ctx and ctx.session_key:
            channel, chat_id = target_from_session_key(ctx.session_key)
        else:
            channel, chat_id = "", ""
        channel = channel or "system"
        chat_id = chat_id or "system"

        announce = OutboundEvent.from_text_with_media(
            channel=channel,
            chat_id=chat_id,
            text=f"[Background task {task_id} finished]\n\n{result}",
        )
        announce.metadata["_background_result"] = True
        await self._bus.publish_outbound(announce)
