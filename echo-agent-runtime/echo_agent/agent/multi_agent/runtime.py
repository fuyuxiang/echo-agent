"""Worker executor — runs worker agents with tool containment and structured results."""

from __future__ import annotations

import asyncio
from contextlib import nullcontext
import hashlib
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from loguru import logger

from echo_agent.agent.multi_agent.models import WorkerProfile, WorkerResult, WorkerToolOutcome
from echo_agent.cost.budget import BudgetExceeded
from echo_agent.models.provider import LLMProvider, ToolCallRequest


ToolExecutorFn = Callable[[str, ToolCallRequest, int], Awaitable[WorkerToolOutcome | str]]


@dataclass(frozen=True)
class WorkerProgress:
    """A safe, structured milestone; raw worker goals never enter user feedback."""

    task_index: int
    kind: str  # started | iteration | tool
    iteration: int = 0
    max_iterations: int = 0
    tool_name: str = ""


ProgressCallback = Callable[[WorkerProgress], None]


def _as_outcome(raw: WorkerToolOutcome | str) -> WorkerToolOutcome:
    """Normalize an executor return value into a ``WorkerToolOutcome``.

    Executors that predate the outcome contract (and test stubs) return a bare
    string. ``ToolResult.text`` renders failures as ``"Error: ..."`` and the
    worker containment/approval rejections in ``build_worker_tool_executor`` use
    the same prefix, so that prefix is the honest legacy failure signal.
    """
    if isinstance(raw, WorkerToolOutcome):
        return raw
    text = raw if isinstance(raw, str) else str(raw)
    return WorkerToolOutcome(text=text, success=not text.lstrip().startswith("Error:"))


def charge_worker_usage(run_budget: Any, usage: dict[str, Any], model: str, provider: str, tracker: Any) -> None:
    if run_budget is None or not usage:
        return
    from echo_agent.cost.pricing import estimate_cost, normalize_usage

    tokens = normalize_usage(usage, provider)
    pricing = getattr(tracker, "_overrides", None)
    run_budget.record_llm_usage(
        input_tokens=tokens.input + tokens.cache_read + tokens.cache_write,
        output_tokens=tokens.output,
        cost_usd=estimate_cost(tokens, model, pricing if isinstance(pricing, dict) else None),
    )


class WorkerExecutor:
    """Executes a single worker agent to completion with tool calls."""

    def __init__(
        self,
        *,
        provider: LLMProvider,
        model_router: Any | None = None,
        default_model: str = "",
        cost_tracker: Any | None = None,
    ):
        self._provider = provider
        self._default_model = default_model
        self._router = model_router
        self._cost_tracker = cost_tracker

    async def run(
        self,
        *,
        task_index: int,
        goal: str,
        profile: WorkerProfile | None = None,
        system_prompt: str = "",
        tool_defs: list[dict[str, Any]],
        tool_executor: ToolExecutorFn,
        max_iterations: int = 12,
        max_tokens: int = 8192,
        temperature: float = 0.4,
        model: str = "",
        timeout_seconds: float = 300.0,
        on_progress: ProgressCallback | None = None,
        channel: str = "",
        run_budget: Any = None,
    ) -> WorkerResult:
        """Run a worker agent loop until completion or limits reached.

        ``on_progress`` receives synchronous milestones so a slow chat transport
        cannot consume the worker's timeout or delay its tool calls. A sink's
        exception is swallowed.
        """
        started = time.monotonic()

        effective_model = model or (profile.model if profile else "") or self._default_model
        effective_temp = temperature if not profile else profile.temperature
        effective_max_tokens = max_tokens if not profile else profile.max_tokens
        effective_max_iter = max_iterations if not profile else min(max_iterations, profile.max_iterations)

        instructions = ""
        if profile and profile.instructions:
            instructions = profile.instructions
        if system_prompt:
            instructions = system_prompt

        system = self._build_system_prompt(goal, instructions, profile)
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": system},
            {"role": "user", "content": goal},
        ]

        state = {"iterations": 0, "tool_calls": 0, "last_content": "", "last_tool_error": ""}

        self._notify(on_progress, WorkerProgress(task_index, "started"))

        try:
            result = await asyncio.wait_for(
                self._run_loop(
                    messages=messages,
                    tool_defs=tool_defs,
                    tool_executor=tool_executor,
                    max_iterations=effective_max_iter,
                    model=effective_model,
                    max_tokens=effective_max_tokens,
                    temperature=effective_temp,
                    state=state,
                    on_progress=on_progress,
                    task_index=task_index,
                    channel=channel,
                    run_budget=run_budget,
                ),
                timeout=timeout_seconds,
            )
            return WorkerResult(
                task_index=task_index,
                status="completed" if result["success"] else "failed",
                output=result["output"],
                error=result.get("error", ""),
                iterations=result["iterations"],
                tool_calls=result["tool_calls"],
                duration_seconds=time.monotonic() - started,
                model=effective_model,
            )
        except BudgetExceeded as e:
            return WorkerResult(
                task_index=task_index,
                status="failed",
                output=state["last_content"],
                error=str(e),
                iterations=state["iterations"],
                tool_calls=state["tool_calls"],
                duration_seconds=time.monotonic() - started,
                model=effective_model,
                metadata={"termination_reason": "budget_halted"},
            )
        except asyncio.TimeoutError:
            return WorkerResult(
                task_index=task_index,
                status="timeout",
                output=state["last_content"],
                error=f"Worker timed out after {timeout_seconds}s",
                iterations=state["iterations"],
                tool_calls=state["tool_calls"],
                duration_seconds=time.monotonic() - started,
                model=effective_model,
            )
        except Exception as e:
            logger.error("Worker execution failed: {}", e)
            return WorkerResult(
                task_index=task_index,
                status="failed",
                error=str(e),
                iterations=state["iterations"],
                tool_calls=state["tool_calls"],
                duration_seconds=time.monotonic() - started,
                model=effective_model,
            )

    _MAX_MESSAGES = 200

    @staticmethod
    def _notify(
        on_progress: ProgressCallback | None, progress: WorkerProgress,
    ) -> None:
        """Record a milestone without involving a network await."""
        if on_progress is None:
            return
        try:
            on_progress(progress)
        except Exception as e:  # noqa: BLE001 — a progress sink must not kill a run
            logger.debug("worker progress sink failed: {}", e)


    # Mirrors the top-level agent loop (pipeline/inference_stage.py): the Nth
    # identical call is short-circuited rather than executed again.
    _REPEAT_BLOCK_THRESHOLD = 4

    # A worker whose tools fail this many times in a row is not making progress.
    # Without this the loop spends its whole iteration budget on a failing tool
    # and only reports "Reached max iterations", hiding the real cause.
    _MAX_CONSECUTIVE_TOOL_FAILURES = 3

    @staticmethod
    def _call_key(tc: ToolCallRequest) -> str:
        try:
            args = str(sorted(tc.arguments.items()))
        except (AttributeError, TypeError):
            args = str(tc.arguments)
        return f"{tc.name}:{hashlib.md5(args.encode()).hexdigest()[:8]}"

    async def _run_loop(
        self,
        *,
        messages: list[dict[str, Any]],
        tool_defs: list[dict[str, Any]],
        tool_executor: ToolExecutorFn,
        max_iterations: int,
        model: str,
        max_tokens: int,
        temperature: float,
        state: dict[str, Any],
        on_progress: ProgressCallback | None = None,
        task_index: int = 0,
        channel: str = "",
        run_budget: Any = None,
    ) -> dict[str, Any]:
        repeat_tracker: dict[str, int] = {}
        consecutive_failures = 0

        for iteration in range(max_iterations):
            state["iterations"] = iteration + 1

            self._notify(on_progress, WorkerProgress(
                task_index, "iteration", iteration=state["iterations"],
                max_iterations=max_iterations,
            ))

            if len(messages) > self._MAX_MESSAGES:
                # Retain the original goal and align the retained suffix to its
                # assistant owner. A plain message-count slice can begin with
                # an orphan tool result, rejected by strict model providers.
                start = max(2, len(messages) - max(1, self._MAX_MESSAGES - 2))
                while start > 2 and messages[start].get("role") == "tool":
                    start -= 1
                # A complete recent tool batch may exceed the soft message cap.
                messages[:] = messages[:2] + messages[start:]

            if self._cost_tracker is not None:
                self._cost_tracker.enforce()

            window = run_budget.model_window(messages, tool_defs) if run_budget is not None else nullcontext()
            async with window as cap:
                response = await self._provider.chat_with_retry(
                    messages=messages, tools=tool_defs or None, model=model or None,
                    max_tokens=min(max_tokens, cap) if cap is not None else max_tokens,
                    temperature=temperature,
                )
                if response.usage:
                    providers = self._router.registered_providers() if self._router is not None else {}
                    provider_name = next(
                        (name for name, provider in providers.items() if provider is self._provider), "default",
                    )
                    actual_model = response.model or model or self._provider.get_default_model()
                    if self._cost_tracker is not None:
                        await self._cost_tracker.record(actual_model, response.usage, provider_name, channel=channel)
                    charge_worker_usage(run_budget, response.usage, actual_model, provider_name, self._cost_tracker)

            if response.finish_reason in {"error", "length", "content_filter"}:
                return {
                    "success": False,
                    "output": response.content or "",
                    "error": ((response.content or "LLM error") if response.finish_reason == "error"
                              else f"Worker model did not complete (finish_reason={response.finish_reason})"),
                    "iterations": state["iterations"],
                    "tool_calls": state["tool_calls"],
                }

            if response.content:
                state["last_content"] = response.content

            if not response.has_tool_calls:
                return {
                    "success": True,
                    "output": response.content or state["last_content"] or "(no response)",
                    "iterations": state["iterations"],
                    "tool_calls": state["tool_calls"],
                }

            messages.append({
                "role": "assistant",
                "content": response.content,
                "tool_calls": [tc.to_openai_format() for tc in response.tool_calls],
                **({"provider_content": response.provider_content} if getattr(response, "provider_content", None) else {}),
            })

            for idx, tc in enumerate(response.tool_calls):
                state["tool_calls"] += 1

                self._notify(on_progress, WorkerProgress(
                    task_index, "tool", iteration=state["iterations"],
                    max_iterations=max_iterations, tool_name=tc.name,
                ))

                # Repeat guard: count BEFORE executing so identical calls stop
                # firing side effects. A blocked call counts as a failure so a
                # worker looping on one call still trips the early exit below.
                key = self._call_key(tc)
                repeat_tracker[key] = repeat_tracker.get(key, 0) + 1
                if repeat_tracker[key] >= self._REPEAT_BLOCK_THRESHOLD:
                    outcome = WorkerToolOutcome(
                        text=(
                            f"Error: Tool '{tc.name}' called with identical arguments "
                            f"{repeat_tracker[key]} times. Stopping repeated calls — "
                            "vary the arguments or take a different action."
                        ),
                        success=False,
                    )
                    logger.warning(
                        "Worker blocked repeated tool call: {} ({}x)",
                        tc.name, repeat_tracker[key],
                    )
                else:
                    outcome = _as_outcome(await tool_executor(tc.name, tc, idx))

                messages.append({
                    "role": "tool",
                    "tool_call_id": tc.id,
                    "name": tc.name,
                    "content": outcome.text[:16000],
                })

                if outcome.success:
                    consecutive_failures = 0
                else:
                    consecutive_failures += 1
                    state["last_tool_error"] = outcome.text

            # Checked after the batch so every tool result is written back and
            # the transcript stays consistent for the caller.
            if consecutive_failures >= self._MAX_CONSECUTIVE_TOOL_FAILURES:
                last_error = str(state.get("last_tool_error", "")).strip()
                logger.warning(
                    "Worker aborted after {} consecutive tool failures at iteration {}/{}: {}",
                    consecutive_failures, state["iterations"], max_iterations,
                    last_error[:200] or "(no error text)",
                )
                error = (
                    f"Aborted after {consecutive_failures} consecutive tool failures "
                    f"at iteration {state['iterations']}/{max_iterations}"
                )
                if last_error:
                    error += f". Last error: {last_error[:500]}"
                return {
                    "success": False,
                    "output": state["last_content"],
                    "error": error,
                    "iterations": state["iterations"],
                    "tool_calls": state["tool_calls"],
                }

        logger.warning(
            "Worker loop exhausted max iterations ({}) after {} tool calls",
            max_iterations, state["tool_calls"],
        )
        return {
            "success": False,
            "output": state["last_content"],
            "error": f"Reached max iterations ({max_iterations})",
            "iterations": state["iterations"],
            "tool_calls": state["tool_calls"],
        }

    @staticmethod
    def _build_system_prompt(goal: str, instructions: str, profile: WorkerProfile | None) -> str:
        parts = ["You are a focused worker agent. Complete the assigned task concisely and accurately."]
        if profile:
            parts.append(f"Role: {profile.name} — {profile.description}")
        if instructions:
            parts.append(f"Instructions: {instructions}")
        parts.append(
            "Rules:\n"
            "- Stay focused on the assigned task\n"
            "- Use available tools to gather information and take action\n"
            "- Report results clearly when done\n"
            "- If you cannot complete the task, explain why"
        )
        return "\n\n".join(parts)
