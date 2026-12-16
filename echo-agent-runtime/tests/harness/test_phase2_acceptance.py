"""Phase 2 acceptance tests: layered budget, skill index/load_skill, typed
compaction + preserve list + flush, provenance metadata + rerank, /context inspect."""

from __future__ import annotations

from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from echo_agent.agent.compression.assembler import MessageAssembler
from echo_agent.agent.compression.compressor import ConversationCompressor
from echo_agent.agent.compression.preserve import build_preserve_list
from echo_agent.agent.compression.types import CompactionBlock, CompressionResult
from echo_agent.agent.pipeline.context_stage import ContextStage
from echo_agent.agent.tools.skills import LoadSkillTool
from echo_agent.bus.events import InboundEvent
from echo_agent.config.schema import Config
from echo_agent.harness.context_budget import LayeredTokenBudget, estimate_text_tokens
from echo_agent.harness.context_inspect import (
    build_context_inspection,
    render_context_inspection,
)
from echo_agent.memory.forgetting import ForgettingCurve
from echo_agent.memory.retrieval import HybridRetriever
from echo_agent.memory.service import ActorContext, MemoryService
from echo_agent.memory.store import MemoryStore
from echo_agent.memory.types import MemoryEntry, MemoryTier, MemoryType
from echo_agent.session.manager import Session
from echo_agent.skills.index import SkillIndex


# ── 1. Layered token budget ────────────────────────────────────────────────


def test_layered_budget_allocates_independent_layer_limits() -> None:
    budget = LayeredTokenBudget(1000)
    assert budget.limit("system") == 300
    assert budget.limit("history") == 250
    assert budget.limit("skills") == 80

    long_text = "x" * 8000  # ~2004 tokens > system ceiling
    fitted = budget.fit_text("system", long_text)
    assert estimate_text_tokens(fitted) <= 300
    assert len(fitted) < len(long_text)
    snap = budget.snapshot()
    assert snap["layers"]["system"]["truncated"] is True
    assert snap["layers"]["system"]["used"] <= 300


def test_layered_budget_fit_messages_keeps_newest_within_cap() -> None:
    budget = LayeredTokenBudget(400)  # history cap = 100 tokens
    messages = [
        {"role": "user", "content": f"message-{i}-" + "q" * 80}
        for i in range(10)
    ]
    fitted = budget.fit_messages("history", messages)
    assert 0 < len(fitted) < len(messages)
    assert fitted[-1] is messages[-1]
    assert budget.snapshot()["layers"]["history"]["truncated"] is True


def test_layered_budget_unlimited_passthrough() -> None:
    budget = LayeredTokenBudget(0)
    text = "a" * 10000
    assert budget.fit_text("system", text) == text
    assert budget.fit_messages("history", [{"role": "user", "content": text}]) == [
        {"role": "user", "content": text}
    ]


# ── 2. Skill Index + load_skill ────────────────────────────────────────────


class _FakeSkillStore:
    def __init__(self, skills: dict[str, str]) -> None:
        self._skills = skills
        self._disabled: set[str] = set()

    def list_all(self):
        return [
            SimpleNamespace(
                name=name, description=f"does {name}", category="utility",
                version="1.0.0", tags=["t"], path="",
            )
            for name in sorted(self._skills)
        ]

    def read_skill(self, name: str):
        return self._skills.get(name)

    def read_file(self, name: str, file_path: str):
        if name == "alpha" and file_path == "references/api.md":
            return "api reference"
        return None

    def list_files(self, name: str):
        return ["references/api.md"] if name == "alpha" else []

    def is_disabled(self, name: str) -> bool:
        return name in self._disabled


def test_skill_index_renders_and_looks_up_entries() -> None:
    store = _FakeSkillStore({"alpha": "A", "beta": "B", "gamma": "C"})
    index = SkillIndex.from_store(store)
    assert index.names() == ["alpha", "beta", "gamma"]
    assert index.get("beta").description == "does beta"
    rendered = index.render(guidance="GUIDE", max_chars=6000)
    assert "GUIDE" in rendered
    assert "alpha" in rendered and "gamma" in rendered
    # Budget degradation drops tail entries with an explicit notice.
    tight = index.render(max_chars=110)
    assert len(tight) <= 110
    assert "not listed here" in tight or "skills_list" in tight


@pytest.mark.asyncio
async def test_load_skill_tool_loads_and_applies_token_budget() -> None:
    content = "---\nname: alpha\ndescription: x\n---\n" + ("step " * 2000)
    store = _FakeSkillStore({"alpha": content})
    tool = LoadSkillTool(store=store, max_tokens=40)  # type: ignore[arg-type]
    result = await tool.execute({"name": "alpha"})
    assert result.success is True
    assert "truncated by context budget" in result.output
    assert estimate_text_tokens(result.output.split("\n\nLinked files:")[0]) <= 80
    assert result.metadata["truncated"] is True
    assert "Linked files" in result.output

    missing = await tool.execute({"name": "nope"})
    assert missing.success is False
    linked = await tool.execute({"name": "alpha", "file_path": "references/api.md"})
    assert linked.success and linked.output == "api reference"


def test_load_skill_tool_registered_when_skills_enabled(tmp_path: Path) -> None:
    from echo_agent.agent.tools import discover_tools

    tools = discover_tools(
        config=Config(),
        workspace=tmp_path,
        bus=MagicMock(),
        skill_store=MagicMock(),
    )
    assert "load_skill" in {t.name for t in tools}


# ── 3. Typed rolling compaction + preserve list + memory flush ─────────────


def _make_compressor(provider, **overrides):
    cfg = MagicMock()
    defaults = dict(
        enabled=True, trigger_ratio=0.7, tool_pruning_enabled=False,
        tool_pruning_tail_budget_ratio=0.3, head_protect_count=1,
        tail_budget_ratio=0.05, summary_model="", summary_target_ratio=0.2,
        summary_min_tokens=10, summary_max_tokens=200,
        summary_cooldown_seconds=0, max_compression_count=10,
    )
    defaults.update(overrides)
    for key, value in defaults.items():
        setattr(cfg, key, value)
    return ConversationCompressor(
        config=cfg, context_window_tokens=1000, provider=provider, default_model="m",
    )


def test_preserve_list_extracts_constraints_plans_and_paths() -> None:
    messages = [
        {"role": "user", "content": "禁止删除 /workspace/important.md"},
        {"role": "assistant", "content": "[Plan]\n- [ ] 完成报告"},
        {"role": "user", "content": "please summarize"},
        {"role": "user", "content": "must not reveal secrets"},
    ]
    preserve = build_preserve_list(messages)
    kinds = {item.kind for item in preserve.items}
    assert {"user_prohibition", "plan", "artifact", "safety"} <= kinds
    rendered = preserve.render()
    assert "禁止删除 /workspace/important.md" in rendered
    assert "/workspace/important.md" in rendered


@pytest.mark.asyncio
async def test_compaction_emits_typed_block_and_preserves_constraints() -> None:
    provider = AsyncMock()
    resp = MagicMock()
    resp.content = "short summary that omits constraints"
    resp.finish_reason = "stop"
    provider.chat_with_retry = AsyncMock(return_value=resp)
    compressor = _make_compressor(provider)

    messages = (
        [{"role": "user", "content": "start"}, {"role": "assistant", "content": "ok"}]
        + [
            {"role": "user", "content": "q" * 300},
            {"role": "assistant", "content": "a" * 300},
        ] * 4
        + [{"role": "user", "content": "禁止修改 /workspace/keep.md 这是必须遵守的安全约束"}]
        + [
            {"role": "user", "content": "q" * 300},
            {"role": "assistant", "content": "a" * 300},
        ] * 2
        + [{"role": "user", "content": "final"}, {"role": "assistant", "content": "end"}]
    )
    result = await compressor.compress(messages)
    assert result.was_compressed is True
    assert isinstance(result.block, CompactionBlock)
    assert result.block.kind == "rolling_summary"
    assert result.block.preserved
    summary_msg = next(m for m in result.messages if m.get("compaction_block"))
    assert summary_msg["compaction_block"]["kind"] == "rolling_summary"
    # Preserved constraint survives even though the LLM summary omitted it.
    assert "禁止修改" in summary_msg["content"]
    assert "/workspace/keep.md" in summary_msg["content"]
    # Validator still enforces structural integrity.
    assert all(m.get("role") != "tool" or m.get("tool_call_id") for m in result.messages)


def test_assembler_keeps_backward_compatible_summary_shape() -> None:
    mm = MessageAssembler()
    result = mm.assemble([{"role": "user", "content": "a"}], [{"role": "user", "content": "b"}], "s")
    assert len(result) == 4
    assert "Conversation Summary" in result[1]["content"]
    assert "compaction_block" not in result[1]


@pytest.mark.asyncio
async def test_pre_compaction_memory_flush_runs_before_compression() -> None:
    events: list[str] = []

    async def flush():
        events.append("flush")

    config = MagicMock()
    config.session.max_history_messages = 100
    config.session.context_window_tokens = 0
    config.memory.enabled = False
    config.knowledge.enabled = False
    config.harness.context_budget_enabled = False
    config._runtime_extension = None
    inference = MagicMock()
    inference.filter_tools = MagicMock(return_value=[])
    context_builder = MagicMock()
    context_builder.build_system_prompt = MagicMock(return_value="sys")
    context_builder.build_messages = MagicMock(return_value=[{"role": "user", "content": "hi"}])
    compressor = MagicMock()
    compressor.compression_window_tokens = 0
    compressor.should_compress = MagicMock(return_value=True)
    compressor._estimate_message_tokens = MagicMock(return_value=4)

    async def compress(messages, focus_topic=""):
        events.append("compress")
        return CompressionResult(
            messages=list(messages), stats=MagicMock(), was_compressed=False,
            summary_text=None,
        )

    compressor.compress = compress
    sessions = AsyncMock()
    stage = ContextStage(
        config=config,
        sessions=sessions,
        memory=MagicMock(),
        compressor=compressor,
        context_builder=context_builder,
        skill_store=None,
        knowledge=None,
        hybrid_retriever=None,
        planner=None,
        inference=inference,
        working_memories={},
        memory_snapshots={},
        snapshot_enabled=False,
        memory_enabled=False,
        tool_definitions_fn=lambda channel=None: [],
        pre_compaction_flush=flush,
    )
    event = InboundEvent.text_message("cli", "u", "c", "hello")
    session = Session(key="cli:c")
    session.add_message("user", "old")
    session.add_message("assistant", "old reply")
    ctx = await stage.build(
        event, session, publish_response=False, trace_id="t", stream_publisher=None, intro_text="",
    )
    assert events == ["flush", "compress"]
    assert ctx.messages


@pytest.mark.asyncio
async def test_context_stage_records_layered_budget_snapshot() -> None:
    config = MagicMock()
    config.session.max_history_messages = 100
    config.memory.enabled = False
    config.knowledge.enabled = False
    config.harness.context_budget_enabled = True
    config._runtime_extension = None
    inference = MagicMock()
    inference.filter_tools = MagicMock(return_value=[])
    context_builder = MagicMock()
    context_builder.build_system_prompt = MagicMock(return_value="sys")
    context_builder.build_messages = MagicMock(return_value=[{"role": "user", "content": "hi"}])
    compressor = MagicMock()
    compressor.compression_window_tokens = 1000
    compressor.should_compress = MagicMock(return_value=False)
    compressor._estimate_message_tokens = MagicMock(return_value=4)
    stage = ContextStage(
        config=config,
        sessions=AsyncMock(),
        memory=MagicMock(),
        compressor=compressor,
        context_builder=context_builder,
        skill_store=None,
        knowledge=None,
        hybrid_retriever=None,
        planner=None,
        inference=inference,
        working_memories={},
        memory_snapshots={},
        snapshot_enabled=False,
        memory_enabled=False,
        tool_definitions_fn=lambda channel=None: [],
    )
    event = InboundEvent.text_message("cli", "u", "c", "hello")
    ctx = await stage.build(
        event, Session(key="cli:c"), publish_response=False, trace_id="t",
        stream_publisher=None, intro_text="",
    )
    assert ctx.context_budget["total_tokens"] == 900
    assert "history" in ctx.context_budget["layers"]


# ── 4. Provenance metadata + hybrid rerank ─────────────────────────────────


def test_memory_entry_temporal_and_causal_metadata_roundtrip() -> None:
    entry = MemoryEntry(
        key="k", content="c", source="user_stated",
        valid_from="2026-01-01T00:00:00", valid_until="2026-12-31T00:00:00",
        supersedes_id="old-1", confidence=0.8, source_run_id="run-1",
        causal_from="event-9",
    )
    data = entry.to_dict()
    restored = MemoryEntry.from_dict(data)
    assert restored.valid_from == "2026-01-01T00:00:00"
    assert restored.valid_until == "2026-12-31T00:00:00"
    assert restored.supersedes_id == "old-1"
    assert restored.confidence == 0.8
    assert restored.source_run_id == "run-1"
    assert restored.causal_from == "event-9"
    assert restored.is_temporally_valid(datetime(2026, 6, 1)) is True
    assert restored.is_temporally_valid(datetime(2027, 1, 1)) is False


def test_append_version_sets_temporal_lineage_and_soft_archive(tmp_path: Path) -> None:
    store = MemoryStore(tmp_path / "memory")
    first = store.add(MemoryEntry(type=MemoryType.USER, key="city", content="北京", source="user_stated"))
    second = store.add(MemoryEntry(type=MemoryType.USER, key="city", content="上海", source="user_stated"))
    old = store.get(first.id)
    assert old is not None
    assert old.superseded_by == second.id
    assert old.valid_until
    assert second.supersedes_id == first.id
    assert second.valid_from

    archived = store.soft_archive(second.id, reason="manual")
    assert archived is not None
    assert archived.tier == MemoryTier.ARCHIVAL
    assert archived.valid_until
    assert store.get(second.id) is not None  # soft archive, not physical delete


@pytest.mark.asyncio
async def test_memory_service_persists_confidence_run_and_causal(tmp_path: Path) -> None:
    store = MemoryStore(tmp_path / "memory")
    service = MemoryService(store)
    result = await service.add(
        ActorContext(actor="model", session_key="s", memory_scope="scope"),
        type=MemoryType.USER, key="k", content="fact", source="user_stated",
        confidence=0.65, source_run_id="run-42", causal_from="evt-1",
    )
    assert result.ok
    stored = result.entry
    assert stored.confidence == 0.65
    assert stored.source_run_id == "run-42"
    assert stored.causal_from == "evt-1"


@pytest.mark.asyncio
async def test_hybrid_rerank_weights_provenance_recency_confidence_and_conflicts() -> None:
    now = datetime(2026, 12, 16, 12, 0, 0)

    def entry(eid: str, **kwargs) -> MemoryEntry:
        defaults = dict(
            type=MemoryType.USER, key="python", content="Python development notes",
            importance=0.6, updated_at=now.isoformat(), created_at=now.isoformat(),
        )
        defaults.update(kwargs)
        return MemoryEntry(id=eid, **defaults)

    high = entry("high", source="user_stated")
    low = entry("low", source="legacy")
    old = entry(
        "old", source="user_stated",
        updated_at=(now - timedelta(days=720)).isoformat(),
        created_at=(now - timedelta(days=720)).isoformat(),
    )
    conflicted = entry("conflict", source="user_stated", tags=["suspected_conflict"])
    expired = entry(
        "expired", source="user_stated",
        valid_until=(now - timedelta(days=1)).isoformat(),
    )

    entries = [high, low, old, conflicted, expired]
    retriever = HybridRetriever(
        entries_fn=lambda: entries,
        forgetting=ForgettingCurve(),
        now_fn=lambda: now,
    )
    results = await retriever.retrieve("Python", limit=10)
    ids = [item.id for item, _ in results]
    scores = {item.id: score for item, score in results}
    assert "expired" not in ids, "valid_until-expired facts must not be recalled"
    assert ids[0] == "high"
    assert scores["high"] > scores["low"], "user_stated outweighs legacy"
    assert scores["high"] > scores["old"], "recent outweighs stale at equal provenance"
    assert scores["high"] > scores["conflict"], "suspected conflict is downweighted"


# ── 5. /context inspect ────────────────────────────────────────────────────


def test_context_inspect_summary_and_command_detection(tmp_path: Path) -> None:
    session = Session(key="cli:c1")
    session.add_message("user", "hello")
    session.messages.append({
        "role": "user", "content": "summary",
        "compaction_block": {"kind": "rolling_summary", "summary": "summary"},
    })
    store = MemoryStore(tmp_path / "memory")
    store.add(MemoryEntry(type=MemoryType.USER, key="k", content="v", source="user_stated"))
    info = build_context_inspection(
        session,
        memory_store=store,
        skill_store=_FakeSkillStore({"alpha": "A"}),
        budget_snapshot=LayeredTokenBudget(1000).snapshot(),
    )
    assert info["history"]["compaction_blocks"] == 1
    assert info["memory"]["by_source"]["user_stated"] == 1
    assert info["skills"]["total"] == 1
    rendered = render_context_inspection(info)
    assert "Context inspect" in rendered
    assert "compaction_blocks=1" in rendered
    assert "context_budget" in rendered

    from echo_agent.agent.loop import AgentLoop

    loop = AgentLoop.__new__(AgentLoop)
    assert loop._is_context_command("/context inspect") is True
    assert loop._is_context_command("/context") is True
    assert loop._is_context_command("/context other") is False
    assert loop._is_context_command("please inspect context") is False
