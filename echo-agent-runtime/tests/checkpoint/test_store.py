# tests/checkpoint/test_store.py
import shutil
from pathlib import Path

import pytest

from echo_agent.checkpoint import git_available
from echo_agent.checkpoint.store import ShadowGitStore

pytestmark = pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")


def test_git_available_true_when_git_on_path():
    assert git_available() is True


@pytest.mark.asyncio
async def test_ensure_initialized_creates_bare_store(tmp_path: Path):
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    assert (tmp_path / "store").exists()
    # git objects dir proves it is a real repo
    assert (tmp_path / "store" / "objects").exists()


def test_workspace_hash_is_stable_and_distinct(tmp_path: Path):
    store = ShadowGitStore(tmp_path / "store")
    ws_a = tmp_path / "a"
    ws_b = tmp_path / "b"
    assert store._workspace_hash(ws_a) == store._workspace_hash(ws_a)
    assert store._workspace_hash(ws_a) != store._workspace_hash(ws_b)
    assert store.ref_for(ws_a).startswith("refs/echo/")


def test_env_for_isolates_from_user_git(tmp_path: Path):
    store = ShadowGitStore(tmp_path / "store")
    ws = tmp_path / "ws"
    ws.mkdir()
    env = store._env_for(ws)
    assert env["GIT_DIR"] == str((tmp_path / "store").resolve())
    assert env["GIT_WORK_TREE"] == str(ws.resolve())
    assert "GIT_INDEX_FILE" in env
    # index file is per-workspace, lives inside the store, not the workspace
    assert str((tmp_path / "store").resolve()) in env["GIT_INDEX_FILE"]


@pytest.mark.asyncio
async def test_take_snapshot_commits_and_returns_hash(tmp_path: Path):
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "a.txt").write_text("hello")
    sha = await store.take_snapshot(ws, "before write_file")
    assert sha and len(sha) >= 7
    # ref now points at the commit
    rc, out, _ = await store._run_git(["rev-parse", store.ref_for(ws)], check=False)
    assert out.strip() == sha


@pytest.mark.asyncio
async def test_take_snapshot_skips_when_no_change(tmp_path: Path):
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "a.txt").write_text("hello")
    first = await store.take_snapshot(ws, "first")
    assert first is not None
    second = await store.take_snapshot(ws, "no change")
    assert second is None


@pytest.mark.asyncio
async def test_take_snapshot_excludes_oversize_file(tmp_path: Path):
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "small.txt").write_text("ok")
    (ws / "big.bin").write_bytes(b"x" * (2 * 1024 * 1024))
    sha = await store.take_snapshot(ws, "with big", max_file_size_mb=1)
    assert sha is not None
    rc, out, _ = await store._run_git(
        ["ls-tree", "-r", "--name-only", sha], workspace=ws, check=False
    )
    names = set(out.split())
    assert "small.txt" in names
    assert "big.bin" not in names


@pytest.mark.asyncio
async def test_take_snapshot_excludes_oversize_unicode_file(tmp_path: Path):
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "小文件.txt").write_text("ok")
    (ws / "大文件.bin").write_bytes(b"x" * (2 * 1024 * 1024))
    sha = await store.take_snapshot(ws, "中文超大文件", max_file_size_mb=1)
    assert sha is not None
    rc, out, _ = await store._run_git(
        ["ls-tree", "-r", "--name-only", "-z", sha], workspace=ws, check=False
    )
    names = {n for n in out.split("\x00") if n.strip()}
    assert "小文件.txt" in names
    assert "大文件.bin" not in names


@pytest.mark.asyncio
async def test_list_and_changed_paths(tmp_path: Path):
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "a.txt").write_text("v1")
    s1 = await store.take_snapshot(ws, "first")
    (ws / "a.txt").write_text("v2")
    (ws / "b.txt").write_text("new")
    s2 = await store.take_snapshot(ws, "second")
    snaps = await store.list_snapshots(ws)
    assert [s["sha"] for s in snaps][:2] == [s2, s1]
    changed = await store.changed_paths(ws, s2)
    assert set(changed) == {"a.txt", "b.txt"}


@pytest.mark.asyncio
async def test_restore_only_touches_changed_files(tmp_path: Path):
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "a.txt").write_text("v1")
    s1 = await store.take_snapshot(ws, "first")
    (ws / "a.txt").write_text("v2-broken")
    await store.take_snapshot(ws, "second")
    # user later creates an unrelated file after the snapshot we roll back to
    (ws / "unrelated.txt").write_text("keep me")
    restored = await store.restore(ws, s1)
    assert (ws / "a.txt").read_text() == "v1"
    assert restored == ["a.txt"]
    # unrelated file untouched
    assert (ws / "unrelated.txt").read_text() == "keep me"


@pytest.mark.asyncio
async def test_restore_rejects_foreign_sha(tmp_path: Path):
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "a.txt").write_text("v1")
    await store.take_snapshot(ws, "first")
    with pytest.raises(ValueError):
        await store.restore(ws, "0" * 40)


@pytest.mark.asyncio
async def test_restore_handles_unicode_filename(tmp_path: Path):
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "报告.txt").write_text("v1")
    s1 = await store.take_snapshot(ws, "first")
    (ws / "报告.txt").write_text("v2-broken")
    await store.take_snapshot(ws, "second")
    restored = await store.restore(ws, s1)
    assert "报告.txt" in restored
    assert (ws / "报告.txt").read_text() == "v1"


@pytest.mark.asyncio
async def test_restore_handles_brackets_in_filename(tmp_path: Path):
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    ws = tmp_path / "ws"
    ws.mkdir()
    draft = ws / "提交稿 [1].md"
    other = ws / "提交稿 1.md"
    other.write_text("original")
    draft.write_text("first draft")
    await store.take_snapshot(ws, "initial files")
    draft.write_text("second draft")
    snapshot = await store.take_snapshot(ws, "second draft")
    draft.write_text("changes since snapshot")
    other.write_text("unrelated progress")

    assert await store.restore(ws, snapshot) == [draft.name]
    assert draft.read_text() == "second draft"
    assert other.read_text() == "unrelated progress"


@pytest.mark.asyncio
async def test_restore_file_and_directory_transitions(tmp_path: Path):
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    ws = tmp_path / "ws"
    ws.mkdir()
    draft = ws / "draft"
    draft.write_text("file on disk")
    await store.take_snapshot(ws, "file")

    draft.unlink()
    child = draft / "notes" / "chapter.md"
    child.parent.mkdir(parents=True)
    child.write_text("notes at snapshot")
    directory_snapshot = await store.take_snapshot(ws, "directory")

    child.unlink()
    child.parent.rmdir()
    draft.rmdir()
    draft.write_text("updated file")
    file_snapshot = await store.take_snapshot(ws, "file again")
    assert set(await store.restore(ws, directory_snapshot)) == {"draft", "draft/notes/chapter.md"}
    assert child.read_text() == "notes at snapshot"
    assert set(await store.restore(ws, file_snapshot)) == {"draft", "draft/notes/chapter.md"}
    assert draft.read_text() == "updated file"
    assert set(await store.restore(ws, file_snapshot)) == {"draft", "draft/notes/chapter.md"}
    assert draft.read_text() == "updated file"


@pytest.mark.asyncio
async def test_restore_does_not_remove_unrelated_files_in_replaced_directory(tmp_path: Path):
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    ws = tmp_path / "ws"
    ws.mkdir()
    draft = ws / "draft"
    draft.mkdir()
    original = draft / "chapter.md"
    original.write_text("original chapter")
    await store.take_snapshot(ws, "directory")
    original.unlink()
    draft.rmdir()
    draft.write_text("new draft")
    file_snapshot = await store.take_snapshot(ws, "file")

    draft.unlink()
    draft.mkdir()
    original.write_text("updated chapter")
    unrelated = draft / "reference.md"
    unrelated.write_text("keep unrelated notes")
    with pytest.raises(ValueError, match=r"unrelated path 'draft/reference.md'"):
        await store.restore(ws, file_snapshot)
    assert original.read_text() == "updated chapter"
    assert unrelated.read_text() == "keep unrelated notes"


@pytest.mark.asyncio
async def test_prune_keeps_only_max_snapshots(tmp_path: Path):
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    ws = tmp_path / "ws"
    ws.mkdir()
    for i in range(5):
        (ws / "a.txt").write_text(f"v{i}")
        await store.take_snapshot(ws, f"snap {i}")
    before = {s["subject"]: s["ts"] for s in await store.list_snapshots(ws)}
    dropped = await store.prune(ws, max_snapshots=2)
    assert dropped == 3
    snaps = await store.list_snapshots(ws)
    assert len(snaps) == 2
    # re-root must preserve each kept snapshot's original ts, not collapse them
    # all to the prune moment.
    for s in snaps:
        assert s["ts"] == before[s["subject"]]


@pytest.mark.asyncio
async def test_total_size_mb_positive_after_snapshot(tmp_path: Path):
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "a.txt").write_text("hello")
    await store.take_snapshot(ws, "s")
    assert await store.total_size_mb() > 0


# ── Regression: 工单 ① checkpoint restore with deleted files / exclude ────


@pytest.mark.asyncio
async def test_restore_with_deleted_file(tmp_path: Path):
    """P0: a file DELETED between snapshots must not crash restore.

    The deleted file is absent from the target tree, so the old
    `git checkout sha -- <file>` aborted the whole restore with
    'pathspec did not match'. Restoring to the target now removes it.
    """
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "a.txt").write_text("v1")
    (ws / "db.wal").write_text("wal-1")
    await store.take_snapshot(ws, "first")
    # second snapshot deletes db.wal and edits a.txt
    (ws / "db.wal").unlink()
    (ws / "a.txt").write_text("v2")
    s2 = await store.take_snapshot(ws, "second")
    # runtime later re-creates db.wal and edits a.txt again
    (ws / "db.wal").write_text("wal-2")
    (ws / "a.txt").write_text("v3")
    # restoring to s2 must not raise on the file deleted in s2
    restored = await store.restore(ws, s2)
    assert (ws / "a.txt").read_text() == "v2"
    # db.wal was deleted in s2 -> restore removes it from the work tree
    assert not (ws / "db.wal").exists()
    assert set(restored) == {"a.txt", "db.wal"}


@pytest.mark.asyncio
async def test_restore_reports_failed_file_removal(tmp_path: Path, monkeypatch):
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    ws = tmp_path / "ws"
    ws.mkdir()
    draft = ws / "draft.md"
    draft.write_text("initial draft")
    await store.take_snapshot(ws, "before deletion")
    draft.unlink()
    snapshot = await store.take_snapshot(ws, "deleted draft")
    draft.write_text("later draft")

    unlink = Path.unlink

    def blocked_unlink(path, *args, **kwargs):
        if path == draft:
            raise PermissionError("test removal denied")
        return unlink(path, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", blocked_unlink)
    with pytest.raises(ValueError, match=r"draft\.md.*test removal denied"):
        await store.restore(ws, snapshot)
    assert draft.read_text() == "later draft"


@pytest.mark.asyncio
async def test_take_snapshot_excludes_runtime_paths(tmp_path: Path):
    """exclude keeps live DB dirs and the shadow store's own dir out of snapshots."""
    store = ShadowGitStore(
        tmp_path / "store",
        exclude=("data/", "checkpoints/", "*.db-wal"),
    )
    await store.ensure_initialized()
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "keep.txt").write_text("keep")
    (ws / "data").mkdir()
    (ws / "data" / "echo_agent.db").write_text("DB")
    (ws / "checkpoints" / "store").mkdir(parents=True)
    (ws / "checkpoints" / "store" / "HEAD").write_text("ref")
    (ws / "session.db-wal").write_text("wal")
    sha = await store.take_snapshot(ws, "snap")
    assert sha is not None
    _, out, _ = await store._run_git(
        ["ls-tree", "-r", "--name-only", "-z", sha], workspace=ws, check=False
    )
    names = {n for n in out.split("\x00") if n.strip()}
    assert "keep.txt" in names
    assert not any(n.startswith("data/") for n in names)
    assert not any(n.startswith("checkpoints/") for n in names)
    assert "session.db-wal" not in names


def test_snapshot_exclude_derives_from_config(tmp_path: Path):
    """snapshot_exclude derives top-level dirs from live config + sidecar globs."""
    from types import SimpleNamespace

    from echo_agent.checkpoint.manager import snapshot_exclude

    ws = tmp_path
    config = SimpleNamespace(
        storage=SimpleNamespace(
            database_path="data/echo_agent.db",
            sessions_dir="data/sessions",
            memory_dir="data/memory",
            logs_dir="data/logs",
        ),
        checkpoint=SimpleNamespace(store_path=str(ws / "checkpoints" / "store")),
    )
    excl = snapshot_exclude(config, ws)
    assert excl == ("data/", "checkpoints/", "*.db-wal", "*.db-shm", "*.db-journal")


# ── git 子进程有超时上界并回收进程组 ──────────────────────────────────────────


@pytest.mark.asyncio
async def test_wedged_git_times_out_and_is_reaped(tmp_path: Path, monkeypatch):
    """卡死的 git 必须超时报错并被回收,而非让调用方永久挂住。

    原实现是裸 `await proc.communicate()`:git 在 index.lock 争用、网络文件系统
    停顿或超大工作树下可能长时间不返回,checkpoint 保存/恢复会被整体挂死,且卡住的
    git 进程永不回收。
    """
    import asyncio

    from echo_agent.checkpoint import store as store_mod

    store = ShadowGitStore(tmp_path / "store")
    store._initialized = True  # 跳过 init,直接测 _run_git 路径
    monkeypatch.setattr(store_mod, "_GIT_TIMEOUT", 0.3)

    # 先抓住真函数再打补丁,否则 fake 内部的调用会落回自己造成无限递归。
    real_exec = asyncio.create_subprocess_exec

    # 用 sleep 冒充卡死的 git:进程存在、永不返回。
    async def _fake_exec(*args, **kwargs):
        return await real_exec(
            "sleep", "30",
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            start_new_session=kwargs.get("start_new_session", False),
        )

    monkeypatch.setattr(store_mod.asyncio, "create_subprocess_exec", _fake_exec)

    with pytest.raises(RuntimeError, match="timed out"):
        await store._run_git(["status"])


@pytest.mark.asyncio
async def test_cancelled_git_is_reaped(tmp_path: Path, monkeypatch):
    """调用方被取消(关停/断连)时,git 子进程也必须被回收而不是变孤儿。"""
    import asyncio

    from echo_agent.checkpoint import store as store_mod

    store = ShadowGitStore(tmp_path / "store")
    store._initialized = True
    spawned = []
    real_exec = asyncio.create_subprocess_exec  # 见上:避免 fake 自递归

    async def _fake_exec(*args, **kwargs):
        proc = await real_exec(
            "sleep", "30",
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            start_new_session=kwargs.get("start_new_session", False),
        )
        spawned.append(proc)
        return proc

    monkeypatch.setattr(store_mod.asyncio, "create_subprocess_exec", _fake_exec)

    task = asyncio.create_task(store._run_git(["status"]))
    await asyncio.sleep(0.2)  # 让 git 起来并进入 communicate
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert spawned, "测试自身失效:未真正拉起子进程"
    assert spawned[0].returncode is not None, "取消后子进程必须已被回收"


@pytest.mark.asyncio
async def test_excluded_contents_never_enter_object_database(tmp_path):
    """Unstaging after add still leaks blobs; inspect objects, not just trees."""
    ws = tmp_path / "ws"
    ws.mkdir()
    store = ShadowGitStore(ws / "checkpoints/store", exclude=("data/", "*.db-wal"))
    await store.ensure_initialized()
    (ws / "keep.txt").write_text("keep")
    (ws / "data").mkdir()
    files = [ws / "data/live.db", ws / "session.db-wal", ws / "large.bin",
             store._store / "objects/pack/tmp_pack_abandoned"]
    for index, path in enumerate(files):
        # Excluded paths must be below the size limit so this test cannot pass
        # solely because the independent oversized-file filter worked.
        size = 2 * 1024 * 1024 if path.name == "large.bin" else 2048
        path.write_bytes(bytes([index + 1]) * size)
    # hash-object without -w computes the expected id without storing a blob.
    hashes = []
    for path in files:
        _, digest, _ = await store._run_git(["hash-object", str(path)])
        hashes.append(digest.strip())
    sha = await store.take_snapshot(ws, "filtered before hashing", max_file_size_mb=1)
    assert sha
    for digest in hashes:
        rc, _, _ = await store._run_git(["cat-file", "-e", digest], check=False)
        assert rc != 0, "Excluded content was written into the object database"
    _, names, _ = await store._run_git(["ls-tree", "-rz", "--name-only", sha])
    assert names.split("\0") == ["keep.txt", ""]


@pytest.mark.asyncio
async def test_snapshot_preserves_literal_names_ignores_and_removals(tmp_path):
    ws = tmp_path / "ws"
    ws.mkdir()
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    tracked = ws / "tracked.txt"
    tracked.write_text("first")
    deleted = ws / "deleted.txt"
    deleted.write_text("delete me")
    await store.take_snapshot(ws, "first")
    (ws / ".gitignore").write_text("*.txt\n")
    tracked.write_text("second")
    deleted.unlink()
    (ws / "ignored.txt").write_text("must stay untracked")
    name = "报告[1]\n-v2.md"
    (ws / name).write_text("literal pathspec")
    sha = await store.take_snapshot(ws, "second")
    _, names, _ = await store._run_git(["ls-tree", "-rz", "--name-only", sha])
    assert set(names.split("\0")) == {".gitignore", "tracked.txt", name, ""}
    _, content, _ = await store._run_git(["show", f"{sha}:tracked.txt"])
    assert content == "second"
    assert not list((store._store / "indexes").glob("paths-*"))


@pytest.mark.asyncio
@pytest.mark.parametrize("available", [0, 64 * 1024**2 + len("must not be hashed") - 1])
async def test_checkpoint_low_space_skips_before_hashing(tmp_path, monkeypatch, available):
    from echo_agent.checkpoint import store as module

    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "keep.txt").write_text("must not be hashed")
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    monkeypatch.setattr(module, "filesystem_free_bytes", lambda _: available)
    _, digest, _ = await store._run_git(["hash-object", str(ws / "keep.txt")])
    with pytest.raises(OSError, match="Not enough free space"):
        await store.take_snapshot(ws, "low space")
    assert await store.list_snapshots(ws) == []
    rc, _, _ = await store._run_git(["cat-file", "-e", digest.strip()], check=False)
    assert rc != 0


@pytest.mark.asyncio
async def test_repeated_snapshots_do_not_capture_the_store(tmp_path):
    ws = tmp_path / "ws"
    ws.mkdir()
    store = ShadowGitStore(ws / "checkpoints/store")
    await store.ensure_initialized()
    for index in range(4):
        (ws / "work.txt").write_text(str(index))
        sha = await store.take_snapshot(ws, f"snapshot {index}")
        _, names, _ = await store._run_git(["ls-tree", "-rz", "--name-only", sha])
        assert names.split("\0") == ["work.txt", ""]
    assert await store.total_size_mb() < 1


@pytest.mark.asyncio
async def test_snapshot_stores_symlink_without_reading_oversized_target(tmp_path):
    ws = tmp_path / "ws"
    ws.mkdir()
    target = tmp_path / "external.bin"
    target.write_bytes(b"external content" * (128 * 1024))
    (ws / "link.bin").symlink_to(target)
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    _, digest, _ = await store._run_git(["hash-object", str(target)])
    sha = await store.take_snapshot(ws, "symlink", max_file_size_mb=1)
    _, tree, _ = await store._run_git(["ls-tree", sha])
    assert tree.startswith("120000 blob ")
    _, content, _ = await store._run_git(["show", f"{sha}:link.bin"])
    assert content == str(target)
    rc, _, _ = await store._run_git(["cat-file", "-e", digest.strip()], check=False)
    assert rc != 0


@pytest.mark.asyncio
@pytest.mark.parametrize("cancelled", [False, True])
async def test_snapshot_cleans_path_file_when_staging_fails(tmp_path, monkeypatch, cancelled):
    import asyncio

    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "keep.txt").write_text("keep")
    store = ShadowGitStore(tmp_path / "store")
    await store.ensure_initialized()
    original = store._run_git

    async def fail_add(args, *positional, **kwargs):
        if args[0] == "add":
            assert list((store._store / "indexes").glob("paths-*"))
            if cancelled:
                raise asyncio.CancelledError()
            raise RuntimeError("staging failed")
        return await original(args, *positional, **kwargs)

    monkeypatch.setattr(store, "_run_git", fail_add)
    with pytest.raises(asyncio.CancelledError if cancelled else RuntimeError):
        await store.take_snapshot(ws, "interrupted staging")
    assert not list((store._store / "indexes").glob("paths-*"))
    assert await store.list_snapshots(ws) == []
