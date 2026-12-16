"""/context inspect — deterministic snapshot of the assembled context state."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from loguru import logger


def build_context_inspection(
    session: Any = None,
    *,
    memory_store: Any = None,
    skill_store: Any = None,
    budget_snapshot: dict[str, Any] | None = None,
) -> dict[str, Any]:
    messages = list(getattr(session, "messages", []) or [])
    last_consolidated = int(getattr(session, "last_consolidated", 0) or 0)
    active = messages[last_consolidated:]
    compaction_blocks = [
        m.get("compaction_block") for m in messages
        if isinstance(m, dict) and m.get("compaction_block")
    ]
    history_tokens = sum(len(str(m.get("content", ""))) // 4 + 4 for m in active if isinstance(m, dict))

    memory_info: dict[str, Any] = {"enabled": memory_store is not None}
    if memory_store is not None:
        try:
            entries = memory_store.list_all()
        except Exception:
            entries = []
        by_source: dict[str, int] = {}
        by_tier: dict[str, int] = {}
        expired = conflicts = 0
        for entry in entries:
            source = str(getattr(entry, "source", "legacy") or "legacy")
            by_source[source] = by_source.get(source, 0) + 1
            tier_obj = getattr(entry, "tier", None)
            tier = str(getattr(tier_obj, "value", tier_obj) or "")
            by_tier[tier] = by_tier.get(tier, 0) + 1
            valid = getattr(entry, "is_temporally_valid", None)
            if callable(valid):
                try:
                    if not valid():
                        expired += 1
                except Exception as exc:
                    logger.debug("context inspect temporal validity check failed: {}", exc)
            tags = set(getattr(entry, "tags", []) or [])
            if "suspected_conflict" in tags:
                conflicts += 1
        memory_info.update({
            "total": len(entries),
            "by_source": by_source,
            "by_tier": by_tier,
            "expired": expired,
            "suspected_conflicts": conflicts,
        })

    skill_info: dict[str, Any] = {"enabled": skill_store is not None}
    if skill_store is not None:
        try:
            skills = skill_store.list_all()
        except Exception:
            skills = []
        skill_info.update({
            "total": len(skills),
            "names": [str(getattr(s, "name", "")) for s in skills[:30]],
        })

    return {
        "inspected_at": datetime.now().isoformat(),
        "session_key": getattr(session, "key", "") if session is not None else "",
        "history": {
            "messages_total": len(messages),
            "messages_active": len(active),
            "last_consolidated": last_consolidated,
            "estimated_tokens": history_tokens,
            "compaction_blocks": len(compaction_blocks),
        },
        "memory": memory_info,
        "skills": skill_info,
        "context_budget": dict(budget_snapshot or {}),
    }


def account_request(snapshot: dict[str, Any], messages: list[dict[str, Any]], tools: Any) -> None:
    """Measure the actual payload after tool selection and prompt hooks."""
    from echo_agent.harness.context_budget import estimate_text_tokens
    from echo_agent.harness.events import canonical_json

    layers = snapshot.get("layers")
    if not layers:
        return
    system = [m for m in messages if m.get("role") == "system"]
    # The system total includes embedded memory, skills and capabilities.
    layers["system"]["used"] = estimate_text_tokens(canonical_json(system)) if system else 0
    layers["tools"]["used"] = estimate_text_tokens(canonical_json(tools)) if tools else 0
    snapshot["request_tokens"] = estimate_text_tokens(canonical_json({"messages": messages, "tools": tools}))
    snapshot["request_messages"] = len(messages)


def render_context_inspection(info: dict[str, Any]) -> str:
    history = info.get("history", {})
    memory = info.get("memory", {})
    skills = info.get("skills", {})
    budget = info.get("context_budget", {})
    lines = [
        "Context inspect",
        f"- session: {info.get('session_key', '')}",
        (
            f"- history: {history.get('messages_active', 0)} active / "
            f"{history.get('messages_total', 0)} total, "
            f"~{history.get('estimated_tokens', 0)} tokens, "
            f"compaction_blocks={history.get('compaction_blocks', 0)}"
        ),
    ]
    if memory.get("enabled"):
        lines.append(
            f"- memory: {memory.get('total', 0)} entries "
            f"(sources={memory.get('by_source', {})}, tiers={memory.get('by_tier', {})}, "
            f"expired={memory.get('expired', 0)}, conflicts={memory.get('suspected_conflicts', 0)})"
        )
    else:
        lines.append("- memory: disabled")
    if skills.get("enabled"):
        lines.append(f"- skills: {skills.get('total', 0)} indexed")
    else:
        lines.append("- skills: disabled")
    if budget:
        lines.append(f"- context_budget: total={budget.get('total_tokens', 0)}")
        if "request_tokens" in budget:
            lines.append(
                f"  上次模型请求估算 {budget['request_tokens']} tokens，历史 {budget['history_before']} 条"
                f"保留 {budget['history_kept']} 条，{'已压缩' if budget['compressed'] else '未压缩'}。"
                "system 含嵌入的记忆和技能，分项不可直接相加。"
            )
        for name, usage in (budget.get("layers") or {}).items():
            lines.append(
                f"    {name}: {usage.get('used', 0)}/{usage.get('limit', 0)}"
                + (" (truncated)" if usage.get("truncated") else "")
            )
    else:
        lines.append("- context_budget: (no snapshot yet)")
    return "\n".join(lines)
