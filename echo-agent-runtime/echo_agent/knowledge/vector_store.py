"""FAISS-backed vector store for the knowledge index with sidecar persistence.

Independent from echo_agent.memory.vectors.VectorIndex (which is bound to the
global SQLite vectors table). Knowledge vectors live in a sidecar file next to
the JSON index, keeping them physically isolated from memory vectors and
leaving StorageBackend untouched. Degrades to empty results when faiss/numpy
are unavailable.
"""

from __future__ import annotations

import os
import tempfile
from pathlib import Path

from loguru import logger

try:
    import faiss
    import numpy as np
    _HAS_FAISS = True
except ImportError:
    faiss = None
    np = None
    _HAS_FAISS = False


class KnowledgeVectorStore:
    def __init__(self, sidecar_path: Path, dimensions: int = 1536, *, model_id: str = ""):
        self._sidecar = Path(sidecar_path)
        self._dim = dimensions
        self._model_id = model_id
        self._index = None
        self._chunk_ids: list[str] = []
        self._index_hashes: dict[str, str] = {}
        # id → content_hash that each persisted vector was computed from. Lets
        # callers detect when a chunk's text changed (so its sidecar vector is
        # stale) even when the chunk id is unchanged.
        self._content_hashes: dict[str, str] = {}

    @property
    def available(self) -> bool:
        return _HAS_FAISS

    def content_hashes(self) -> dict[str, str]:
        """id → content_hash for the currently loaded sidecar vectors."""
        return dict(self._content_hashes)

    def matches_content(self, chunk_id: str, content_hash: str) -> bool:
        return bool(content_hash and self._index_hashes.get(chunk_id) == content_hash)

    def accepts_embedding(self, vector: list[float]) -> bool:
        try:
            array = np.asarray(vector, dtype=np.float32)
        except (TypeError, ValueError, OverflowError):
            return False
        return array.shape == (self._dim,) and bool(np.isfinite(array).all())

    def load(self) -> dict[str, list[float]]:
        self._content_hashes = {}
        if not _HAS_FAISS or not self._sidecar.exists():
            return {}
        try:
            with np.load(self._sidecar, allow_pickle=False) as data:
                stored_model = str(data["model_id"].item()) if "model_id" in data else ""
                if self._model_id and self._model_id != stored_model:
                    logger.info("Knowledge embedding model changed or was unspecified; backfill required")
                    return {}
                vectors = data["vectors"]
                chunk_ids = [str(c) for c in data["chunk_ids"]]
                if vectors.shape != (len(chunk_ids), self._dim):
                    logger.warning("Knowledge sidecar shape mismatch; discarding {}", self._sidecar)
                    return {}
                hashes = [str(h) for h in data["content_hashes"]] if "content_hashes" in data else []
                loaded = {cid: row.tolist() for cid, row in zip(chunk_ids, vectors)
                          if np.isfinite(row).all()}
                if len(hashes) == len(chunk_ids):
                    self._content_hashes = {cid: h for cid, h in zip(chunk_ids, hashes) if cid in loaded}
                return loaded
        except Exception as e:
            logger.warning("Failed to load knowledge sidecar {}: {}", self._sidecar, e)
            self._content_hashes = {}
            return {}

    def build(self, ordered: list[tuple[str, list[float]]]) -> None:
        if not _HAS_FAISS or not ordered:
            self._index = None
            self._chunk_ids = []
            self._index_hashes = {}
            return
        matrix = np.array([v for _, v in ordered], dtype=np.float32)
        if matrix.shape[1] != self._dim:
            logger.warning("Knowledge vector dim mismatch {} vs {}", matrix.shape[1], self._dim)
            self._index = None
            self._chunk_ids = []
            self._index_hashes = {}
            return
        faiss.normalize_L2(matrix)
        index = faiss.IndexFlatIP(self._dim)
        index.add(matrix)
        # Hold the hashes associated with this exact in-memory index. Loading
        # or saving the sidecar can change its hashes even if build() fails.
        chunk_ids = [cid for cid, _ in ordered]
        index_hashes = {cid: self._content_hashes[cid] for cid in chunk_ids if cid in self._content_hashes}
        self._index, self._chunk_ids, self._index_hashes = index, chunk_ids, index_hashes

    def save(self, ordered: list[tuple[str, list[float]]],
             content_hashes: dict[str, str] | None = None) -> None:
        if not _HAS_FAISS:
            return
        self._sidecar.parent.mkdir(parents=True, exist_ok=True)
        if not ordered:
            if self._sidecar.exists():
                self._sidecar.unlink()
            self._content_hashes = {}
            return
        matrix = np.array([v for _, v in ordered], dtype=np.float32)
        faiss.normalize_L2(matrix)
        ids = [cid for cid, _ in ordered]
        chunk_ids = np.array(ids, dtype=str)
        hashes = content_hashes or {}
        hash_arr = np.array([hashes.get(cid, "") for cid in ids], dtype=str)
        fd, tmp_path = tempfile.mkstemp(prefix=f".{self._sidecar.name}.", suffix=".tmp", dir=self._sidecar.parent)
        try:
            with os.fdopen(fd, "wb") as handle:
                np.savez(handle, vectors=matrix, chunk_ids=chunk_ids, content_hashes=hash_arr,
                         dim=np.array([self._dim]), model_id=np.array(self._model_id))
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp_path, self._sidecar)
        finally:
            Path(tmp_path).unlink(missing_ok=True)
        self._content_hashes = {cid: hashes.get(cid, "") for cid in ids}

    def search(self, query_vec: list[float], limit: int) -> list[tuple[str, float]]:
        if not _HAS_FAISS or self._index is None or self._index.ntotal == 0:
            return []
        if not self.accepts_embedding(query_vec) or limit <= 0:
            return []
        arr = np.array(query_vec, dtype=np.float32).reshape(1, -1)
        faiss.normalize_L2(arr)
        k = min(limit, self._index.ntotal)
        scores, indices = self._index.search(arr, k)
        out: list[tuple[str, float]] = []
        for score, idx in zip(scores[0], indices[0]):
            if 0 <= idx < len(self._chunk_ids):
                out.append((self._chunk_ids[idx], float(score)))
        return out
