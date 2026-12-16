"""Harness runtime — composes the durable execution primitives.

The runtime is deliberately independent of ``AgentLoop`` so tests can drive it
with deterministic fakes.  Production wiring calls the ``record_*`` methods at
pipeline boundaries and delegates tool execution to :meth:`plan_tool` /
:meth:`finish_tool`.
"""

from __future__ import annotations

import asyncio
import time
import uuid
from collections import OrderedDict
from collections.abc import Callable, Mapping
from contextlib import AsyncExitStack
from dataclasses import dataclass, field
from typing import Any

from loguru import logger

from echo_agent.harness.approvals import (
    ApprovalRecord,
    ApprovalStore,
    compute_artifact_hash,
)
from echo_agent.harness.budgets import BudgetLimits, RunBudget
from echo_agent.harness.circuit import BreakerConfig, BreakerRegistry
from echo_agent.harness.events import (
    RunEvent,
    RunEventType,
    build_fingerprint,
    sha256_json,
    sha256_text,
)
from echo_agent.harness.idempotency import (
    IdempotencyGuard,
    ToolReceipt,
    classify_effect,
)
from echo_agent.harness.journal import RunJournal
from echo_agent.harness.lanes import LaneScheduler
from echo_agent.harness.state import RunState
from echo_agent.tools import ToolResult


@dataclass
class RunHandle:
    run_id: str
    session_key: str
    trace_id: str
    budget: RunBudget
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass
class ToolPlan:
    run_id: str
    step_id: int
    tool_name: str
    idempotency_key: str
    call_id: str
    effect: str
    artifact_hash: str
    args_hash: str
    receipt_id: str = ""
    decision: str = "execute"
    replay_result: ToolResult | None = None
    decision_reason: str = ""

    @property
    def should_execute(self) -> bool:
        return self.decision == "execute"

    def to_dict(self) -> dict[str, Any]:
        return {
            "run_id": self.run_id,
            "step_id": self.step_id,
            "tool_name": self.tool_name,
            "idempotency_key": self.idempotency_key,
            "call_id": self.call_id,
            "effect": self.effect,
            "artifact_hash": self.artifact_hash,
            "args_hash": self.args_hash,
            "receipt_id": self.receipt_id,
            "decision": self.decision,
            "decision_reason": self.decision_reason,
        }


class HarnessRuntime:
    """Composition root for journal, receipts, approvals, budgets, lanes and breakers."""

    def __init__(
        self,
        *,
        storage: Any = None,
        config: Any = None,
        clock: Callable[[], float] | None = None,
        monotonic_clock: Callable[[], float] | None = None,
        journal: RunJournal | None = None,
        idempotency: IdempotencyGuard | None = None,
        approvals: ApprovalStore | None = None,
        breakers: BreakerRegistry | None = None,
        lanes: LaneScheduler | None = None,
    ) -> None:
        self._storage = storage
        self._config = config
        self._clock = clock or time.time
        self._monotonic = monotonic_clock or time.monotonic
        journal_enabled = getattr(getattr(config, "harness", None), "journal_enabled", True)
        self.journal = journal or RunJournal(storage=storage if journal_enabled else None, clock=self._clock)
        self.idempotency = idempotency or IdempotencyGuard(storage=storage, clock=self._clock)
        self.approvals = approvals or ApprovalStore(storage=storage, clock=self._clock)
        self.breakers = breakers or BreakerRegistry(
            default_config=self._breaker_config(config),
            clock=self._monotonic,
        )
        self.lanes = lanes or self._build_lanes(config)
        self._budgets: OrderedDict[str, RunBudget] = OrderedDict()
        self._schema_lock = asyncio.Lock()
        self._schema_ready = False
        self._started = False

    @staticmethod
    def _breaker_config(config: Any) -> BreakerConfig:
        raw = getattr(getattr(config, "harness", None), "circuit_breaker", None)
        def _int(name: str, fallback: int) -> int:
            value = getattr(raw, name, fallback) if raw is not None else fallback
            return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else fallback
        def _float(name: str, fallback: float) -> float:
            value = getattr(raw, name, fallback) if raw is not None else fallback
            return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0 else fallback
        return BreakerConfig(
            window_seconds=_float("window_seconds", 60.0),
            min_samples=_int("min_samples", 5),
            error_rate_threshold=_float("error_rate_threshold", 0.5),
            open_timeout_seconds=_float("open_timeout_seconds", 30.0),
            half_open_max_requests=_int("half_open_max_requests", 1),
        )

    @staticmethod
    def _build_lanes(config: Any) -> LaneScheduler:
        cfg = getattr(getattr(config, "harness", None), "lanes", None)
        def _int(name: str, fallback: int) -> int:
            value = getattr(cfg, name, fallback) if cfg is not None else fallback
            return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else fallback
        return LaneScheduler(
            max_queue=_int("max_queue_size", 256),
            session_concurrency=_int("session_concurrency", 1),
            cron_concurrency=_int("cron_concurrency", 2),
            subagent_concurrency=_int("subagent_concurrency", 4),
            maintenance_concurrency=_int("maintenance_concurrency", 2),
        )

    @property
    def storage(self) -> Any:
        return self._storage

    @property
    def clock(self) -> Callable[[], float]:
        return self._clock

    async def ensure_schema(self) -> None:
        if self._schema_ready:
            return
        async with self._schema_lock:
            if self._schema_ready:
                return
            await self.journal.ensure_schema()
            await self.idempotency.ensure_schema()
            await self.approvals.ensure_schema()
            self._schema_ready = True

    def budget_limits(self, *, max_iterations: int = 40) -> BudgetLimits:
        raw = getattr(getattr(self._config, "harness", None), "budget", None)
        return BudgetLimits.from_mapping(raw, default_steps=max_iterations)

    def new_budget(self, limits: BudgetLimits | None = None, *, max_iterations: int = 40) -> RunBudget:
        return RunBudget(
            limits or self.budget_limits(max_iterations=max_iterations),
            clock=self._monotonic,
        )

    async def start_run(
        self,
        *,
        session_key: str,
        trace_id: str,
        model: str = "",
        provider: str = "",
        metadata: Mapping[str, Any] | None = None,
        budget: RunBudget | None = None,
        max_iterations: int = 40,
    ) -> RunHandle:
        run_id = uuid.uuid4().hex
        resolved_budget = budget or self.new_budget(max_iterations=max_iterations)
        fingerprint = build_fingerprint(model=model)
        await self.journal.append(
            run_id,
            RunEventType.RUN_STARTED,
            {
                "session_key": session_key,
                "trace_id": trace_id,
                "model": model,
                "provider": provider,
                "metadata": dict(metadata or {}),
            },
            fingerprint=fingerprint.to_dict(),
        )
        handle = RunHandle(
            run_id=run_id,
            session_key=session_key,
            trace_id=trace_id,
            budget=resolved_budget,
            metadata=dict(metadata or {}),
        )
        self._budgets[run_id] = resolved_budget
        while len(self._budgets) > 512:
            self._budgets.popitem(last=False)
        return handle

    def budget_for(self, run_id: str) -> RunBudget | None:
        return self._budgets.get(run_id)

    async def emit(
        self,
        run_id: str,
        event_type: RunEventType | str,
        payload: Mapping[str, Any] | None = None,
        *,
        fingerprint: Mapping[str, Any] | None = None,
    ) -> RunEvent:
        return await self.journal.append(run_id, event_type, payload, fingerprint=fingerprint)

    async def record_context(
        self,
        run_id: str,
        *,
        model: str = "",
        params: Mapping[str, Any] | None = None,
        system_prompt: str = "",
        tool_defs: Any = None,
        policy_version: str = "",
        message_count: int = 0,
        message_chars: int = 0,
        retrieval_chars: int = 0,
    ) -> RunEvent:
        fingerprint = build_fingerprint(
            model=model,
            params=params,
            system_prompt=system_prompt,
            tool_schemas=tool_defs,
            policy_version=policy_version,
        )
        return await self.journal.append(
            run_id,
            RunEventType.CONTEXT_ASSEMBLED,
            {
                "model": model,
                "system_prompt_chars": len(system_prompt or ""),
                "tool_count": len(tool_defs) if isinstance(tool_defs, (list, tuple)) else 0,
                "message_count": int(message_count),
                "message_chars": int(message_chars),
                "retrieval_chars": int(retrieval_chars),
                "policy_version": policy_version or "",
            },
            fingerprint=fingerprint.to_dict(),
        )

    async def record_llm_requested(
        self,
        run_id: str,
        *,
        model: str = "",
        provider: str = "",
        messages: Any = None,
        tools: Any = None,
        params: Mapping[str, Any] | None = None,
    ) -> RunEvent:
        fingerprint = build_fingerprint(model=model, params=params, tool_schemas=tools)
        return await self.journal.append(
            run_id,
            RunEventType.LLM_REQUESTED,
            {
                "model": model,
                "provider": provider,
                "params": dict(params or {}),
                "messages_hash": sha256_json(messages if messages is not None else []),
                "message_count": len(messages) if isinstance(messages, (list, tuple)) else 0,
            },
            fingerprint=fingerprint.to_dict(),
        )

    async def record_llm_completed(
        self,
        run_id: str,
        *,
        model: str = "",
        provider: str = "",
        content: str = "",
        finish_reason: str = "",
        usage: Mapping[str, Any] | None = None,
        cost_usd: float = 0.0,
        tool_calls: Any = None,
    ) -> RunEvent:
        usage = usage or {}
        input_tokens = int(
            usage.get("input_tokens") or usage.get("prompt_tokens") or 0
        )
        output_tokens = int(
            usage.get("output_tokens") or usage.get("completion_tokens") or 0
        )
        if not input_tokens and isinstance(usage.get("total_tokens"), int):
            input_tokens = max(0, int(usage["total_tokens"]) - output_tokens)
        return await self.journal.append(
            run_id,
            RunEventType.LLM_COMPLETED,
            {
                "model": model,
                "provider": provider,
                "finish_reason": finish_reason,
                "content_hash": sha256_text(content or ""),
                "content_len": len(content or ""),
                "usage": {
                    "input_tokens": input_tokens,
                    "output_tokens": output_tokens,
                    "cost_usd": float(cost_usd or 0.0),
                },
                "tool_calls": [
                    {
                        "id": str(getattr(call, "id", "") or ""),
                        "name": str(getattr(call, "name", "") or ""),
                        "arguments_hash": sha256_json(getattr(call, "arguments", {}) or {}),
                    }
                    for call in (tool_calls or [])
                ],
            },
        )

    async def record_compaction(
        self,
        run_id: str,
        *,
        tokens_before: int = 0,
        tokens_after: int = 0,
        summary: str = "",
    ) -> RunEvent:
        return await self.journal.append(
            run_id,
            RunEventType.COMPACTION_APPLIED,
            {
                "tokens_before": int(tokens_before),
                "tokens_after": int(tokens_after),
                "summary_hash": sha256_text(summary or ""),
            },
        )

    async def record_budget_exceeded(
        self,
        run_id: str,
        *,
        kind: str,
        limit: float,
        actual: float,
        checkpoint: Mapping[str, Any] | None = None,
    ) -> RunEvent:
        return await self.journal.append(
            run_id,
            RunEventType.BUDGET_EXCEEDED,
            {
                "kind": kind,
                "limit": limit,
                "actual": actual,
                "checkpoint": dict(checkpoint or {}),
            },
        )

    async def finish_run(
        self,
        run_id: str,
        *,
        response_text: str = "",
        termination_reason: str = "",
        metadata: Mapping[str, Any] | None = None,
    ) -> RunEvent:
        self._budgets.pop(run_id, None)
        return await self.journal.append(
            run_id,
            RunEventType.RUN_FINISHED,
            {
                "response_hash": sha256_text(response_text or ""),
                "response_len": len(response_text or ""),
                "termination_reason": termination_reason or "",
                "metadata": dict(metadata or {}),
            },
        )

    async def fail_run(self, run_id: str, error: str) -> RunEvent:
        self._budgets.pop(run_id, None)
        return await self.journal.append(run_id, RunEventType.RUN_FAILED, {"error": str(error)})

    # ── Tool planning / idempotency ─────────────────────────────────────────

    @staticmethod
    def _tool_key(tool_name: str, arguments: Mapping[str, Any], call_id: str) -> str:
        return sha256_json({"tool": tool_name, "arguments": dict(arguments or {}), "call_id": call_id})[:24]

    async def plan_tool(
        self,
        run_id: str,
        tool_name: str,
        arguments: Mapping[str, Any] | None,
        *,
        call_id: str = "",
        idempotency_key: str = "",
        effect: str | None = None,
        tool: Any = None,
    ) -> ToolPlan:
        await self.ensure_schema()
        args = dict(arguments or {})
        resolved_effect = effect if effect in {"read", "write", "idempotent"} else (
            classify_effect(tool, args) if tool is not None else "write"
        )
        key = idempotency_key or self._tool_key(tool_name, args, call_id)
        # Retry-safe artifact operations own their business keys (sequence,
        # manifest or delivery intent). A new validation/finalization attempt
        # must see the current draft, even with an unchanged batch position.
        if resolved_effect == "idempotent" and call_id and getattr(tool, "receipt_per_call", False) is True:
            key = self._tool_key(tool_name, args, call_id)
        args_hash = sha256_json(args)
        artifact_hash = compute_artifact_hash(tool_name, args)

        async with self.journal.writer() as txn, AsyncExitStack() as stack:
            receipt_txn = txn
            if txn is None and resolved_effect != "read" and hasattr(self._storage, "sql_transaction"):
                # The journal can be disabled independently of durable receipts.
                receipt_txn = await stack.enter_async_context(self._storage.sql_transaction())
            prior = None if resolved_effect == "read" else await self.journal.planned_step(
                txn, run_id, tool_name, key,
            )
            if prior is None and receipt_txn is not None and resolved_effect != "read":
                prior = await self.idempotency.receipt_step(receipt_txn, run_id, tool_name, key)
            if prior is None:
                event = await self.journal.append_locked(txn, run_id, RunEventType.TOOL_PLANNED, {
                    "tool_name": tool_name, "call_id": call_id, "idempotency_key": key,
                    "effect": resolved_effect, "args_hash": args_hash, "artifact_hash": artifact_hash,
                })
                step_id = event.step_id
            else:
                step_id = prior
            if receipt_txn is not None:
                decision = await self.idempotency.reserve_locked(
                    receipt_txn, run_id, step_id, tool_name, key, resolved_effect, artifact_hash,
                )
            else:
                decision = await self.idempotency.reserve(
                    run_id, step_id, tool_name, key, resolved_effect, artifact_hash=artifact_hash,
                )
        return ToolPlan(
            run_id=run_id,
            step_id=step_id,
            tool_name=tool_name,
            idempotency_key=key,
            call_id=call_id,
            effect=resolved_effect,
            artifact_hash=artifact_hash,
            args_hash=args_hash,
            receipt_id=decision.receipt.receipt_id if decision.receipt else "",
            decision=decision.action,
            replay_result=decision.result,
            decision_reason=decision.reason,
        )

    async def finish_tool(
        self,
        plan: ToolPlan,
        result: ToolResult,
        *,
        replayed: bool = False,
    ) -> ToolReceipt | None:
        await self.ensure_schema()
        receipt = None
        if plan.receipt_id and not replayed:
            if not result.success and result.error_kind in {"timeout", "internal"} and plan.effect == "write":
                await self.idempotency.mark_uncertain(plan.receipt_id)
                result.metadata.update(needs_reconciliation=True, receipt_id=plan.receipt_id)
            else:
                receipt = await self.idempotency.complete(plan.receipt_id, result)
        await self.journal.append(
            plan.run_id,
            RunEventType.TOOL_EXECUTED,
            {
                "step_id": plan.step_id,
                "tool_name": plan.tool_name,
                "success": bool(result.success),
                "error": (result.error or "")[:500],
                "replayed": bool(replayed),
                "receipt_id": plan.receipt_id,
                "result_hash": sha256_text(result.text or ""),
                "effect": plan.effect,
            },
        )
        return receipt

    async def resolve_receipt(
        self,
        receipt_id: str,
        *,
        resolution: str = "succeeded",
        result: ToolResult | None = None,
        actor: str = "operator",
    ) -> ToolReceipt | None:
        return await self.idempotency.resolve(
            receipt_id,
            resolution=resolution,  # type: ignore[arg-type]
            result=result,
            actor=actor,
        )

    # ── Durable approvals ───────────────────────────────────────────────────

    async def request_approval(
        self,
        run_id: str,
        step_id: int,
        tool_name: str,
        arguments: Mapping[str, Any] | None,
        *,
        action: str = "",
        session_key: str = "",
        ttl_seconds: float = 0.0,
        policy_version: str = "",
        approval_id: str | None = None,
    ) -> ApprovalRecord:
        await self.ensure_schema()
        record = await self.approvals.create_request(
            tool_name=tool_name,
            arguments=arguments,
            run_id=run_id,
            step_id=step_id,
            session_key=session_key,
            action=action,
            policy_version=policy_version,
            ttl_seconds=ttl_seconds,
            approval_id=approval_id,
        )
        await self.journal.append(
            run_id,
            RunEventType.APPROVAL_REQUESTED,
            {
                "approval_id": record.approval_id,
                "tool_name": record.tool_name,
                "action": record.action,
                "artifact_hash": record.artifact_hash,
                "session_key": record.session_key,
                "expires_at": record.expires_at,
                "policy_version": record.policy_version,
                "step_id": step_id,
            },
        )
        return record

    async def resolve_approval(
        self,
        approval_id: str,
        decision: str,
        approver: str = "",
        *,
        expected_artifact_hash: str = "",
    ) -> ApprovalRecord:
        await self.ensure_schema()
        record = await self.approvals.resolve(
            approval_id,
            decision,  # type: ignore[arg-type]
            approver,
            expected_artifact_hash=expected_artifact_hash,
        )
        if record.run_id:
            await self.journal.append(
                record.run_id,
                RunEventType.APPROVAL_RESOLVED,
                {
                    "approval_id": record.approval_id,
                    "decision": record.decision,
                    "approver": record.approver,
                    "artifact_hash": record.artifact_hash,
                    "tool_name": record.tool_name,
                    "step_id": record.step_id,
                },
            )
        return record

    async def check_approval(
        self,
        approval_id: str,
        tool_name: str,
        arguments: Mapping[str, Any] | None,
        *,
        run_id: str = "",
        step_id: int = 0,
    ) -> tuple[bool, str, ApprovalRecord | None]:
        await self.ensure_schema()
        expected = compute_artifact_hash(tool_name, arguments)
        valid, reason, record = await self.approvals.check_approval(
            approval_id, expected_artifact_hash=expected,
        )
        if not valid:
            return False, reason, record
        if record is None:
            return False, "not_found", None
        if record.tool_name and record.tool_name != tool_name:
            return False, "tool_mismatch", record
        if run_id and record.run_id and record.run_id != run_id:
            return False, "run_mismatch", record
        if step_id and record.step_id and record.step_id != step_id:
            return False, "step_mismatch", record
        return True, "approved", record

    # ── Recovery / replay ───────────────────────────────────────────────────

    async def resume_run(self, run_id: str) -> dict[str, Any]:
        """Load a run after a crash and reconcile every unresolved in-flight write."""
        await self.ensure_schema()
        from echo_agent.harness.state import fold_events

        events = await self.journal.events(run_id)
        state = fold_events(events, run_id=run_id)
        await self.idempotency.reconcile(run_id)
        pending_approvals = await self.approvals.list_pending(run_id)
        planned = [
            event for event in events
            if event.type == RunEventType.TOOL_PLANNED
        ]
        executed_steps = {
            int(entry.get("step_id") or 0)
            for entry in state.tool_executions
        }
        receipts = await self.idempotency.list_for_run(run_id)
        reconciled = [r for r in receipts if r.state == "needs_reconciliation"]
        executed_steps.update(r.step_id for r in receipts if r.state in {"succeeded", "failed"})
        pending_plans = [
            {
                "step_id": event.step_id,
                "tool_name": event.payload.get("tool_name", ""),
                "idempotency_key": event.payload.get("idempotency_key", ""),
                "artifact_hash": event.payload.get("artifact_hash", ""),
                "effect": event.payload.get("effect", "write"),
            }
            for event in planned
            if event.step_id not in executed_steps
        ]
        return {
            "run_id": run_id,
            "state": state,
            "state_dict": state.to_dict(),
            "needs_reconciliation": [receipt.to_dict() for receipt in reconciled],
            "pending_approvals": [record.to_dict() for record in pending_approvals],
            "pending_tool_plans": pending_plans,
        }

    async def list_unfinished_runs(self, *, limit: int | None = 100) -> list[RunState]:
        runs = await self.journal.list_runs(unfinished=True, limit=limit)
        unfinished: list[RunState] = []
        for run_id in runs:
            state = await self.journal.fold(run_id)
            if not state.is_terminal:
                unfinished.append(state)
        return unfinished

    async def resume_interrupted(self) -> list[dict[str, Any]]:
        """Report unfinished turns and unresolved effects, without reopening ended turns."""
        await self.ensure_schema()
        unfinished = await self.journal.list_runs(unfinished=True)
        unresolved = await self.idempotency.unresolved_run_ids()
        results: list[dict[str, Any]] = []
        for run_id in dict.fromkeys([*unfinished, *unresolved]):
            results.append(await self.resume_run(run_id))
        if results:
            logger.warning(
                "Harness checked {} run(s) with unfinished turns or unconfirmed writes", len(results),
            )
        return results

    async def start(self) -> None:
        """Startup lifecycle entry point (idempotent).

        Ensures the harness schema exists and reconciles unfinished runs from a
        previous process before the agent accepts new turns. Called by
        AppRuntime and also by AgentLoop.start (embedded/direct CLI paths), so
        the second call is a no-op.
        """
        if self._started:
            return
        await self.ensure_schema()
        await self.resume_interrupted()
        self._started = True

    async def replay(self, run_id: str) -> RunState:
        return await self.journal.fold(run_id)

    async def fork(self, run_id: str, at_step: int, *, new_run_id: str | None = None) -> str:
        return await self.journal.fork(run_id, at_step, new_run_id=new_run_id)

    async def diff(self, run_a: str, run_b: str) -> dict[str, Any]:
        return await self.journal.diff(run_a, run_b)

    async def close(self) -> None:
        try:
            await self.lanes.close()
        except Exception as exc:
            logger.debug("Harness lane scheduler close failed: {}", exc)
