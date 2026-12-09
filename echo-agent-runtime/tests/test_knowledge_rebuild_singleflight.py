"""Knowledge rebuild single-flight — two concurrent calls must coalesce.

Reviewer P2 (file review): ``rebuild_async`` crosses ``await`` points, so the
``threading.Lock`` that protected the synchronous halves let two concurrent
callers race on the vector sidecar. The fix is an ``asyncio.Lock`` plus a
shared future: the second caller joins the first rebuild and gets the same
result instead of starting a parallel backfill.

The race is data-integrity, not a performance issue: A could write a sidecar
based on a stale snapshot of ``self._chunks`` while B was already mid-write,
silently losing a chunk or two. Verifying it directly requires mocking the
embedding path so both calls are paused at the same await point.
"""

from __future__ import annotations

import asyncio
import threading
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from echo_agent.knowledge.index import KnowledgeIndex
from echo_agent.gateway.jobs import AsyncJobRegistry


def _make_index(tmp_path: Path) -> KnowledgeIndex:
    docs = tmp_path / "docs"
    docs.mkdir()
    for i in range(5):
        (docs / f"d{i}.md").write_text(f"# Doc {i}\n" + ("alpha content " * 20), encoding="utf-8")
    return KnowledgeIndex(workspace=tmp_path, docs_dir="docs", index_path="idx.json")


def _attach_vector_store(index: KnowledgeIndex):
    """Hook a minimal vector store so rebuild_async takes the await path.

    The placeholder embed below is replaced by ``slow_embed`` in the test
    that exercises this helper; we pass it through so ``attach_embedding``
    gets a callable it can store without warning about an unawaited coroutine.
    """
    async def placeholder(text: str) -> list[float]:
        return [0.0, 0.0, 0.0]
    store = MagicMock()
    store.available = True
    store.load = MagicMock(return_value={})
    store.content_hashes = MagicMock(return_value={})
    store.build = MagicMock()
    store.save = MagicMock()
    # Keep this concurrency test independent of the optional ``faiss-cpu``
    # extra.  The helper previously created ``store`` but never attached it,
    # so environments without FAISS silently took the non-vector branch and
    # reported zero embedding calls.
    index._embed_fn = placeholder
    index._embed_timeout = 2.0
    index._vector_store = store


# ── coalescing ──────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_concurrent_rebuilds_share_a_single_execution(tmp_path):
    """Two callers waiting on rebuild_async must produce exactly one
    underlying rebuild, not two. The second caller joins the in-flight
    future and gets the same result.
    """
    index = _make_index(tmp_path)
    index.ensure_ready()

    # ``rebuild_async`` calls the synchronous ``rebuild`` via run_in_executor
    # when no vector store is attached, so the test entry point must be a
    # blocking callable. We use a future + sleep to pause it on the loop
    # thread so the second caller actually overlaps.
    call_count = 0
    loop = asyncio.get_running_loop()
    async def trigger_concurrent_b_release():
        nonlocal call_count
        call_count += 1
        await asyncio.sleep(0.05)
        return {"documents": index.doc_count, "chunks": index.chunk_count, "n": call_count}

    def slow_rebuild():
        return asyncio.run_coroutine_threadsafe(trigger_concurrent_b_release(), loop).result()

    index.rebuild = slow_rebuild

    a, b = await asyncio.gather(index.rebuild_async(), index.rebuild_async())

    assert call_count == 1, f"expected single execution, got {call_count}"
    assert a == b


@pytest.mark.asyncio
async def test_concurrent_rebuilds_with_embed_take_one_pass(tmp_path):
    """Same coalescing guarantee on the with-embed branch. The lock + shared
    future must hold across the executor await AND the per-chunk embed awaits.
    """
    index = _make_index(tmp_path)
    index.ensure_ready()
    _attach_vector_store(index)

    # Slow the embed so the second caller actually overlaps.
    embed_calls = 0
    release = asyncio.Event()
    async def slow_embed(text: str) -> list[float]:
        nonlocal embed_calls
        embed_calls += 1
        if embed_calls >= 2:
            release.set()
        await asyncio.sleep(0.05)
        return [0.1, 0.2, 0.3]
    index._embed_fn = slow_embed

    a, b = await asyncio.gather(index.rebuild_async(), index.rebuild_async())

    # If single-flight held, only the first rebuild embeds each chunk once.
    # If it failed, both rebuilds would race and embed_calls would be 2x.
    assert embed_calls == index.chunk_count, (
        f"expected {index.chunk_count} embeds (one per chunk, single rebuild), "
        f"got {embed_calls} (concurrent rebuilds were not coalesced)"
    )
    assert a == b


@pytest.mark.asyncio
async def test_mutation_rebuild_observes_corpus_after_running_backfill(tmp_path):
    pytest.importorskip("faiss")
    index = _make_index(tmp_path)
    backfilling = asyncio.Event()
    release = asyncio.Event()

    async def embed(_text):
        backfilling.set()
        await release.wait()
        return [1.0, 0.5, 0.25]

    index.attach_embedding(embed, dimensions=3)
    async with asyncio.TaskGroup() as tasks:
        first = tasks.create_task(index.rebuild_async())
        await asyncio.wait_for(backfilling.wait(), 2)
        (index.docs_dir / "new.md").write_text("kumquat procedure", encoding="utf-8")
        mutation = tasks.create_task(index.rebuild_async(after_current=True))
        await asyncio.sleep(0)
        release.set()

    assert first.result()["documents"] == 5
    assert mutation.result()["documents"] == 6
    assert index.search("kumquat")[0].path == "docs/new.md"
    assert index.status()["stale"] is False


# ── sequential correctness still holds ────────────────────────────────────────


@pytest.mark.asyncio
async def test_sequential_rebuilds_each_run_a_full_pass(tmp_path):
    """After one rebuild completes, a later caller must start a fresh one —
    coalescing is only for *concurrent* callers.
    """
    index = _make_index(tmp_path)
    index.ensure_ready()

    call_count = 0
    loop = asyncio.get_running_loop()
    async def run_once():
        nonlocal call_count
        call_count += 1
        return {"documents": 0, "chunks": 0, "n": call_count}
    def counting_rebuild():
        return asyncio.run_coroutine_threadsafe(run_once(), loop).result()
    index.rebuild = counting_rebuild

    first = await index.rebuild_async()
    second = await index.rebuild_async()

    assert call_count == 2
    assert first["n"] == 1
    assert second["n"] == 2


# ── exception isolation ─────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_failed_rebuild_unblocks_subsequent_calls(tmp_path):
    """If the in-flight rebuild raises, its future records the exception.
    The next caller must be able to start a fresh rebuild — the failed
    future should be cleared rather than poison the queue forever.
    """
    index = _make_index(tmp_path)
    index.ensure_ready()

    attempts = 0
    loop = asyncio.get_running_loop()
    async def maybe_fail():
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise RuntimeError("transient failure")
        return {"documents": 0, "chunks": 0, "ok": True}
    def flaky_rebuild():
        return asyncio.run_coroutine_threadsafe(maybe_fail(), loop).result()
    index.rebuild = flaky_rebuild

    with pytest.raises(RuntimeError, match="transient"):
        await index.rebuild_async()
    # The failed future was cleared; a second caller proceeds with a fresh rebuild.
    result = await index.rebuild_async()
    assert result["ok"] is True


@pytest.mark.asyncio
async def test_job_cancel_waits_for_executor_and_rolls_back_partial_rebuild(tmp_path):
    """A cancelled Dashboard job has no writer left running behind its status."""
    index = _make_index(tmp_path)
    index.ensure_ready()
    original_chunks = list(index._chunks)
    original_index = index.index_path.read_bytes()

    entered = threading.Event()
    release = threading.Event()
    original_index_file = index._index_file

    def blocked_index_file(path: Path) -> None:
        entered.set()
        assert release.wait(timeout=2)
        original_index_file(path)

    index._index_file = blocked_index_file
    registry = AsyncJobRegistry()
    job = registry.start("rebuild", index.rebuild_async)
    assert await asyncio.to_thread(entered.wait, 1)

    cancel = asyncio.create_task(registry.cancel(job["id"]))
    owned = registry._tasks[job["id"]]
    while owned.cancelling() == 0:
        await asyncio.sleep(0)
    # cancel() must remain pending until the executor has acknowledged the
    # cooperative stop; otherwise another rebuild could acquire the lock now.
    assert cancel.done() is False
    release.set()

    assert await asyncio.wait_for(cancel, timeout=2) is True
    state = registry.get(job["id"])
    assert state is not None and state["status"] == "cancelled"
    assert index._chunks == original_chunks
    assert index.index_path.read_bytes() == original_index
    assert index._rebuild_future is None
    assert index._rebuild_lock.locked() is False
