"""Hybrid memory recall: the lexical result fused with a bounded vector leg (row 58 W4 S6).

Used by the prompt recall and the ``memory`` tool's ``recall`` through
``MemoryService.recall``, only while the ``memory_hybrid_recall`` flag is on and
the semantic catalog's embedder is available. The lexical result is computed
first and is the answer whenever the vector leg cannot finish in time:

1. with at least ``MIN_REMAINING_SECONDS`` before the caller's deadline, the
   query is embedded (``query_template``) on a helper thread that is abandoned
   at ``min(remaining - EMBED_RESERVE_SECONDS, MAX_QUERY_EMBED_SECONDS)``;
2. cosine (float32, the matrix cached until the store's next write) over the newest stored
   vectors of in-scope, active, non-recap rows whose fingerprint still matches, capped
   by ``store_vectors.vector_scan_rows``; hits under ``COSINE_FLOOR`` abstain;
3. reciprocal-rank fusion (k = 60) of the lexical order and the top
   ``VECTOR_TOP_K`` vector hits; ties go to the lexical rank, then recency.

Any exception, timeout or deadline overrun returns the lexical rows unchanged.
Logs carry error types only, never memory or query text.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable, Sequence
from typing import Any

from sidecar.ai.memory.store_shared import ApprovedMemory
from sidecar.ai.memory.store_vectors import StoredVector
from sidecar.ai.semantic import vectors as semantic_vectors
from sidecar.ai.semantic.vectors import (
    VECTOR_MATRIX_CACHE,
    VectorMatrix,
    pack_matrix,
    render_template,
    score_cosine_batch,
    validate_vector,
)

logger = logging.getLogger(__name__)

MIN_REMAINING_SECONDS = 0.06
EMBED_RESERVE_SECONDS = 0.04
MAX_QUERY_EMBED_SECONDS = 0.12
COSINE_FLOOR = 0.35
VECTOR_TOP_K = 20
RRF_K = 60
# Query embeds abandoned at their deadline keep running; at most this many at once.
MAX_INFLIGHT_QUERY_EMBEDS = 2
_INFLIGHT = threading.BoundedSemaphore(MAX_INFLIGHT_QUERY_EMBEDS)


def current_embedder() -> Any | None:
    """The semantic catalog's embedder, or None (catalog off, or no accessor yet)."""

    try:
        from sidecar.ai.semantic import runtime
    except Exception:  # noqa: BLE001 - hybrid recall is optional; lexical still answers.
        return None
    accessor = getattr(runtime, "current_embedder", None)
    if not callable(accessor):
        return None
    try:
        return accessor()
    except Exception:  # noqa: BLE001 - an unavailable embedder means lexical only.
        return None


def embed_query(provider: Any, text: str, *, timeout_seconds: float) -> list[float] | None:
    """Embed on a helper thread; None when it fails or misses *timeout_seconds*."""

    if not _INFLIGHT.acquire(blocking=False):
        return None
    outcome: dict[str, Any] = {}
    done = threading.Event()

    def _run() -> None:
        try:
            outcome["vector"] = provider.embed(text, timeout_seconds=timeout_seconds)
        except Exception as error:  # noqa: BLE001 - reported as a missing vector.
            outcome["error"] = type(error).__name__
        finally:
            _INFLIGHT.release()
            done.set()

    try:
        threading.Thread(target=_run, name="memory-query-embed", daemon=True).start()
    except RuntimeError:
        _INFLIGHT.release()
        return None
    if not done.wait(timeout_seconds) or "vector" not in outcome:
        if "error" in outcome:
            logger.warning("memory_hybrid_embed_failed error_type=%s", outcome["error"])
        return None
    try:
        return validate_vector(outcome["vector"])
    except ValueError:
        return None


def cosine_hits(
    query: Sequence[float],
    rows: Sequence[StoredVector] | VectorMatrix,
    *,
    floor: float = COSINE_FLOOR,
    top_k: int = VECTOR_TOP_K,
    expired: Callable[[], bool] = lambda: False,
) -> list[int]:
    """Memory ids of the best rows at or above *floor*, best first (ties: newest id).

    Without numpy, *expired* is checked first and every 256 rows; once true, no hits.
    """

    python_path = semantic_vectors.load_numpy() is None
    if python_path and isinstance(rows, Sequence) and rows and expired():
        return []
    scored, expired_early = score_cosine_batch(query, rows, expired=expired)
    if expired_early:
        return []
    hits = [(score, memory_id) for score, memory_id in scored if score >= floor]
    hits.sort(key=lambda item: (-item[0], -item[1]))
    return [memory_id for _score, memory_id in hits[:top_k]]


def vector_candidates(store: Any, scope: dict[str, Any]) -> Sequence[StoredVector] | VectorMatrix:
    """``store.vector_candidates(**scope)``, cached as a matrix (revision read first) while on."""

    identity = getattr(store, "vector_cache_identity", None)
    if not VECTOR_MATRIX_CACHE.active or not callable(identity):
        return store.vector_candidates(**scope)
    token, *revision = identity()
    key = (token, scope["model_key"], scope["dim"], tuple(scope.values())[2:], tuple(revision))
    matrix = VECTOR_MATRIX_CACHE.get(key)
    if matrix is None:
        matrix = pack_matrix(store.vector_candidates(**scope), scope["dim"])
        VECTOR_MATRIX_CACHE.put(key, matrix)
    return matrix


def fuse_rankings(
    lexical: Sequence[ApprovedMemory],
    vector: Sequence[ApprovedMemory],
    *,
    limit: int,
) -> list[ApprovedMemory]:
    """Reciprocal-rank fusion; ties by lexical rank, then recency, then id."""

    scores: dict[int, float] = {}
    rows: dict[int, ApprovedMemory] = {}
    for ranking in (lexical, vector):
        for rank, memory in enumerate(ranking, start=1):
            scores[memory.id] = scores.get(memory.id, 0.0) + 1.0 / (RRF_K + rank)
            rows.setdefault(memory.id, memory)
    lexical_rank = {memory.id: rank for rank, memory in enumerate(lexical)}
    unranked = len(lexical)
    ordered = sorted(rows.values(), key=lambda memory: (memory.updated_at, memory.id),
                     reverse=True)
    ordered.sort(key=lambda memory: (-scores[memory.id],
                                     lexical_rank.get(memory.id, unranked)))
    return ordered[: max(1, int(limit))]


def hybrid_recall(  # noqa: PLR0913 - the recall scope plus the shared deadline.
    store: Any,
    embedder: Any,
    lexical: list[ApprovedMemory],
    query: str,
    *,
    limit: int,
    project_id: str,
    include_general: bool,
    scope_session_id: str | None,
    deadline: float,
    clock: Callable[[], float],
) -> list[ApprovedMemory]:
    """Fuse *lexical* with the vector leg, or return *lexical* unchanged."""

    remaining = deadline - clock()
    if remaining < MIN_REMAINING_SECONDS:
        return lexical
    try:
        vector = embed_query(
            embedder.provider,
            render_template(embedder.query_template, text=query, title=""),
            timeout_seconds=min(remaining - EMBED_RESERVE_SECONDS, MAX_QUERY_EMBED_SECONDS),
        )
        if vector is None or clock() >= deadline:
            return lexical
        rows = vector_candidates(store, {
            "model_key": str(embedder.model_key), "dim": len(vector), "project_id": project_id,
            "include_general": include_general, "scope_session_id": scope_session_id,
        })
        if clock() >= deadline:
            return lexical
        hit_ids = cosine_hits(vector, rows, expired=lambda: clock() >= deadline)
        if not hit_ids or clock() >= deadline:
            return lexical
        fused = fuse_rankings(lexical, store.active_memories_by_id(hit_ids), limit=limit)
    except Exception as error:  # noqa: BLE001 - the lexical answer always stands.
        logger.warning("memory_hybrid_recall_failed error_type=%s", type(error).__name__)
        return lexical
    return lexical if clock() > deadline else fused


__all__ = [
    "COSINE_FLOOR",
    "MAX_QUERY_EMBED_SECONDS",
    "MIN_REMAINING_SECONDS",
    "RRF_K",
    "VECTOR_TOP_K",
    "cosine_hits",
    "current_embedder",
    "embed_query",
    "fuse_rankings",
    "hybrid_recall",
]
