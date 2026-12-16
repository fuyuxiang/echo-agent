"""Pure state folding for the append-only execution journal.

``fold_events`` is deterministic and side-effect free: the same event list
always produces the same :class:`RunState`.  Tool results and model calls are
never invoked here, which is what makes replay and fork/diff safe.
"""

from __future__ import annotations

import copy
from dataclasses import dataclass, field
from typing import Any, Iterable

from echo_agent.harness.events import RunEvent, RunEventType


@dataclass
class RunState:
    run_id: str = ""
    session_key: str = ""
    trace_id: str = ""
    status: str = "pending"
    last_step: int = 0
    event_count: int = 0
    model: str = ""
    provider: str = ""
    system_prompt_hash: str = ""
    tool_schema_hash: str = ""
    policy_version: str = ""
    context: dict[str, Any] = field(default_factory=dict)
    llm_requests: int = 0
    llm_completions: int = 0
    usage: dict[str, Any] = field(default_factory=lambda: {
        "input_tokens": 0, "output_tokens": 0, "cost_usd": 0.0,
    })
    planned_tools: list[dict[str, Any]] = field(default_factory=list)
    tool_executions: list[dict[str, Any]] = field(default_factory=list)
    approvals: dict[str, dict[str, Any]] = field(default_factory=dict)
    compactions: list[dict[str, Any]] = field(default_factory=list)
    budget_exceeded: list[dict[str, Any]] = field(default_factory=list)
    response_hash: str = ""
    error: str = ""
    finished_at: str = ""

    @property
    def is_terminal(self) -> bool:
        return bool(self.finished_at) or self.status in {"completed", "failed", "cancelled"}

    def to_dict(self) -> dict[str, Any]:
        return {
            "run_id": self.run_id,
            "session_key": self.session_key,
            "trace_id": self.trace_id,
            "status": self.status,
            "last_step": self.last_step,
            "event_count": self.event_count,
            "model": self.model,
            "provider": self.provider,
            "system_prompt_hash": self.system_prompt_hash,
            "tool_schema_hash": self.tool_schema_hash,
            "policy_version": self.policy_version,
            "context": self.context,
            "llm_requests": self.llm_requests,
            "llm_completions": self.llm_completions,
            "usage": self.usage,
            "planned_tools": self.planned_tools,
            "tool_executions": self.tool_executions,
            "approvals": self.approvals,
            "compactions": self.compactions,
            "budget_exceeded": self.budget_exceeded,
            "response_hash": self.response_hash,
            "error": self.error,
            "finished_at": self.finished_at,
        }


def finished_status(payload: dict[str, Any]) -> str:
    reason = payload.get("termination_reason")
    if reason in {"cancelled", "interrupted"}:
        return "cancelled"
    elif reason in {"budget_exceeded", "budget_halted"}:
        return "budget_exceeded"
    elif reason in {"awaiting_clarification", "delivery_pending"}:
        return str(reason)
    elif reason in {"provider_error", "plan_step_failed"}:
        return "failed"
    elif (payload.get("metadata") or {}).get("task_incomplete"):
        return "incomplete"
    else:
        return "completed"


def fold_event(state: RunState, event: RunEvent) -> RunState:
    """Apply one event to *state* and return a new state (no mutation)."""
    return _apply_event(copy.deepcopy(state), event)


def _apply_event(next_state: RunState, event: RunEvent) -> RunState:
    if not next_state.run_id:
        next_state.run_id = event.run_id
    next_state.last_step = max(next_state.last_step, event.step_id)
    next_state.event_count += 1
    payload = event.payload or {}
    fp = event.fingerprint or {}
    if fp:
        if fp.get("model"):
            next_state.model = str(fp["model"])
        if fp.get("system_prompt_hash"):
            next_state.system_prompt_hash = str(fp["system_prompt_hash"])
        if fp.get("tool_schema_hash"):
            next_state.tool_schema_hash = str(fp["tool_schema_hash"])
        if fp.get("policy_version"):
            next_state.policy_version = str(fp["policy_version"])

    etype = event.type
    if etype == RunEventType.RUN_STARTED:
        next_state.session_key = str(payload.get("session_key") or next_state.session_key)
        next_state.trace_id = str(payload.get("trace_id") or next_state.trace_id)
        next_state.status = "running"
        if fp.get("model"):
            next_state.model = str(fp["model"])
    elif etype == RunEventType.CONTEXT_ASSEMBLED:
        next_state.context = dict(payload)
        fp = event.fingerprint or {}
        if fp.get("system_prompt_hash"):
            next_state.system_prompt_hash = str(fp["system_prompt_hash"])
        if fp.get("tool_schema_hash"):
            next_state.tool_schema_hash = str(fp["tool_schema_hash"])
    elif etype == RunEventType.LLM_REQUESTED:
        next_state.llm_requests += 1
        if payload.get("model"):
            next_state.model = str(payload["model"])
        if payload.get("provider"):
            next_state.provider = str(payload["provider"])
    elif etype == RunEventType.LLM_COMPLETED:
        next_state.llm_completions += 1
        raw_usage = payload.get("usage")
        usage: dict[str, Any] = raw_usage if isinstance(raw_usage, dict) else {}
        next_state.usage = {
            "input_tokens": int(next_state.usage.get("input_tokens", 0)) + int(usage.get("input_tokens", 0) or 0),
            "output_tokens": int(next_state.usage.get("output_tokens", 0)) + int(usage.get("output_tokens", 0) or 0),
            "cost_usd": round(float(next_state.usage.get("cost_usd", 0.0)) + float(usage.get("cost_usd", 0.0) or 0.0), 8),
        }
        if payload.get("model"):
            next_state.model = str(payload["model"])
        if payload.get("provider"):
            next_state.provider = str(payload["provider"])
    elif etype == RunEventType.TOOL_PLANNED:
        next_state.planned_tools.append({
            "step_id": event.step_id,
            "tool_name": str(payload.get("tool_name") or ""),
            "args_hash": str(payload.get("args_hash") or ""),
            "artifact_hash": str(payload.get("artifact_hash") or ""),
            "effect": str(payload.get("effect") or "write"),
            "idempotency_key": str(payload.get("idempotency_key") or ""),
            "call_id": str(payload.get("call_id") or ""),
            "created_at": event.created_at,
        })
    elif etype == RunEventType.APPROVAL_REQUESTED:
        approval_id = str(payload.get("approval_id") or "")
        if approval_id:
            next_state.approvals[approval_id] = {
                "step_id": event.step_id,
                "tool_name": str(payload.get("tool_name") or ""),
                "artifact_hash": str(payload.get("artifact_hash") or ""),
                "decision": "pending",
                "approver": "",
                "expires_at": float(payload.get("expires_at") or 0.0),
            }
    elif etype == RunEventType.APPROVAL_RESOLVED:
        approval_id = str(payload.get("approval_id") or "")
        if approval_id:
            record = next_state.approvals.setdefault(approval_id, {})
            record.update({
                "decision": str(payload.get("decision") or ""),
                "approver": str(payload.get("approver") or ""),
                "artifact_hash": str(payload.get("artifact_hash") or record.get("artifact_hash") or ""),
                "resolved_at": event.created_at,
            })
    elif etype == RunEventType.TOOL_EXECUTED:
        next_state.tool_executions.append({
            "step_id": int(payload.get("step_id") or event.step_id),
            "tool_name": str(payload.get("tool_name") or ""),
            "success": bool(payload.get("success", False)),
            "replayed": bool(payload.get("replayed", False)),
            "receipt_id": str(payload.get("receipt_id") or ""),
            "error": str(payload.get("error") or ""),
            "executed_at": event.created_at,
        })
    elif etype == RunEventType.COMPACTION_APPLIED:
        next_state.compactions.append({
            "step_id": event.step_id,
            "tokens_before": int(payload.get("tokens_before", 0) or 0),
            "tokens_after": int(payload.get("tokens_after", 0) or 0),
            "summary_hash": str(payload.get("summary_hash") or ""),
            "applied_at": event.created_at,
        })
    elif etype == RunEventType.BUDGET_EXCEEDED:
        next_state.budget_exceeded.append(dict(payload))
    elif etype == RunEventType.RUN_FINISHED:
        next_state.status = finished_status(payload)
        next_state.response_hash = str(payload.get("response_hash") or "")
        next_state.finished_at = event.created_at
    elif etype == RunEventType.RUN_FAILED:
        next_state.status = "failed"
        next_state.error = str(payload.get("error") or "")
        next_state.finished_at = event.created_at
    return next_state


def fold_events(events: Iterable[RunEvent], *, run_id: str = "") -> RunState:
    state = RunState(run_id=run_id)
    for event in sorted(events, key=lambda item: (item.step_id, item.seq)):
        _apply_event(state, event)
    return state
