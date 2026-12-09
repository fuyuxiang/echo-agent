import asyncio
import shutil
from dataclasses import dataclass
from pathlib import Path

import pytest

from echo_agent.checkpoint.hook import make_pre_tool_checkpoint_hook
from echo_agent.checkpoint.manager import CheckpointManager
from echo_agent.checkpoint.store import ShadowGitStore

pytestmark = pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")


@dataclass
class _Ctx:
    trace_id: str = ""


async def _mgr(tmp_path: Path) -> CheckpointManager:
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    ws = tmp_path / "ws"
    ws.mkdir(exist_ok=True)
    return CheckpointManager(store=store, workspace=ws)


@pytest.mark.asyncio
async def test_hook_snapshots_before_write_tool(tmp_path: Path):
    mgr = await _mgr(tmp_path)
    (mgr._workspace / "a.txt").write_text("v1")
    cb = make_pre_tool_checkpoint_hook(mgr)
    await cb("write_file", {"path": "a.txt", "content": "v2"}, _Ctx(trace_id="t1"))
    assert len(await mgr.list_snapshots()) == 1


@pytest.mark.asyncio
async def test_hook_ignores_non_write_tool(tmp_path: Path):
    mgr = await _mgr(tmp_path)
    (mgr._workspace / "a.txt").write_text("v1")
    cb = make_pre_tool_checkpoint_hook(mgr)
    await cb("read_file", {"path": "a.txt"}, _Ctx(trace_id="t1"))
    assert await mgr.list_snapshots() == []


@pytest.mark.asyncio
async def test_hook_snapshots_before_edit_file_tool(tmp_path: Path):
    # regression: the real edit tool is named "edit_file", not "edit"
    mgr = await _mgr(tmp_path)
    (mgr._workspace / "a.txt").write_text("v1")
    cb = make_pre_tool_checkpoint_hook(mgr)
    await cb("edit_file", {"path": "a.txt", "old_string": "v1", "new_string": "v2"}, _Ctx(trace_id="t1"))
    assert len(await mgr.list_snapshots()) == 1


@pytest.mark.asyncio
async def test_hook_dedups_across_write_tools_same_turn(tmp_path: Path):
    mgr = await _mgr(tmp_path)
    (mgr._workspace / "a.txt").write_text("v1")
    cb = make_pre_tool_checkpoint_hook(mgr)
    await cb("write_file", {}, _Ctx(trace_id="t1"))
    await cb("patch", {}, _Ctx(trace_id="t1"))
    assert len(await mgr.list_snapshots()) == 1


@pytest.mark.asyncio
async def test_hook_serializes_interleaved_turns_on_same_workspace(tmp_path: Path, monkeypatch):
    mgr = await _mgr(tmp_path)
    write_hook = make_pre_tool_checkpoint_hook(mgr)
    first_entered = asyncio.Event()
    second_entered_hook = asyncio.Event()
    reasons = []
    same_git_index_in_use = []
    active_snapshots = 0
    take_snapshot = mgr._store.take_snapshot

    async def observe_snapshot(workspace, reason, max_size):
        nonlocal active_snapshots
        reasons.append(reason)
        active_snapshots += 1
        same_git_index_in_use.append(active_snapshots)
        try:
            if not first_entered.is_set():
                first_entered.set()
                await second_entered_hook.wait()
            return await take_snapshot(workspace, reason, max_size)
        finally:
            active_snapshots -= 1

    monkeypatch.setattr(mgr._store, "take_snapshot", observe_snapshot)
    (mgr._workspace / "draft.md").write_text("initial draft")
    async with asyncio.TaskGroup() as turns:
        turns.create_task(write_hook("write_file", {}, _Ctx(trace_id="t1")))
        await first_entered.wait()
        second_entered_hook.set()
        await write_hook("edit_file", {}, _Ctx(trace_id="t2"))

    await write_hook("patch", {}, _Ctx(trace_id="t1"))
    assert reasons == ["[t1] before write_file", "[t2] before edit_file"]
    assert same_git_index_in_use == [1, 1]
