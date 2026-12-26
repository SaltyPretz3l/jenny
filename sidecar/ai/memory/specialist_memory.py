"""Specialist memory: recall, prompt notes and the owner's requests (row 257 Wave 5).

A specialist reads and writes only the namespace its own trusted request names.
Notes get in one way: the specialist's explicit ``memory`` call. Tool output,
messages from other helpers and reflection never write here.
"""

from __future__ import annotations

import logging
import time
from collections.abc import Callable
from dataclasses import asdict
from datetime import UTC, datetime
from typing import Any

from sidecar.ai.memory.recall_scoring import score_memory, tokenize
from sidecar.ai.memory.store_specialist import (
    MAX_LISTED_ROWS,
    SpecialistMemory,
    SpecialistNamespace,
    SpecialistRows,
)
from sidecar.ai.memory.store_vectors import pack_vectors

logger = logging.getLogger(__name__)

RECALL_DEADLINE_SECONDS = 0.25
PROMPT_NOTES_LIMIT = 12
PROMPT_NOTES_MAX_CHARS = 2_400


class _SpecialistVectors:
    """The names :func:`vector_index.run_embed_step` calls, over the specialist tables."""

    def __init__(self, store: Any, rows: SpecialistRows) -> None:
        self._rows = rows
        self.vector_capacity_blocked = store.vector_capacity_blocked
        self.vector_targets = rows.specialist_vector_targets
        self.count_vector_targets = rows.specialist_count_vector_targets

    def store_memory_vectors(self, *, model_key: str, vectors: Any) -> int:
        return int(self._rows.specialist_store_vectors(
            model_key=model_key, packed=pack_vectors(vectors)
        ))


class SpecialistMemoryService:
    """Recall over one namespace, and the owner's list, review and delete calls."""

    def __init__(self, store: Any, hybrid: Any) -> None:
        self._store = store
        self._rows = SpecialistRows(store)
        self._hybrid = hybrid

    def remember(self, *args: Any, **kwargs: Any) -> tuple[str, SpecialistMemory | None]:
        return self._rows.specialist_remember(*args, **kwargs)

    def delete(self, memory_id: int, *, namespace: SpecialistNamespace | None = None) -> int:
        return int(self._rows.specialist_delete(memory_id, namespace=namespace))

    def active(
        self, namespace: SpecialistNamespace, *, resource_class: str
    ) -> list[SpecialistMemory]:
        return self._rows.specialist_active(namespace, resource_class=resource_class)

    def recall(
        self, namespace: SpecialistNamespace, query: str, *, limit: int, resource_class: str,
        clock: Callable[[], float] = time.monotonic,
    ) -> list[SpecialistMemory]:
        """Best matches first: words, fused with meaning while hybrid recall is on."""

        rows = self.active(namespace, resource_class=resource_class)
        lexical = _lexical(rows, query)
        embedder = self._hybrid.embedder() if rows else None
        if embedder is None:
            return lexical[:limit]
        try:
            vector = self._vector_leg(
                namespace, rows, embedder, query, deadline=clock() + RECALL_DEADLINE_SECONDS,
                clock=clock,
            )
        except Exception as error:  # noqa: BLE001 - the word match always stands.
            logger.warning("specialist_recall_failed error_type=%s", type(error).__name__)
            vector = []
        if not vector:
            return lexical[:limit]
        from sidecar.ai.memory.hybrid_recall import fuse_rankings

        return list(fuse_rankings(lexical, vector, limit=limit))  # type: ignore[arg-type]

    def _vector_leg(  # noqa: PLR0913 - one bounded leg of recall().
        self, namespace: SpecialistNamespace, rows: list[SpecialistMemory], embedder: Any,
        query: str, *, deadline: float, clock: Callable[[], float],
    ) -> list[SpecialistMemory]:
        from sidecar.ai.memory import hybrid_recall
        from sidecar.ai.semantic.vectors import render_template

        embedded = hybrid_recall.embed_query(
            embedder.provider,
            render_template(embedder.query_template, text=query, title=""),
            timeout_seconds=hybrid_recall.MAX_QUERY_EMBED_SECONDS,
        )
        if embedded is None or clock() >= deadline:
            return []
        stored = self._rows.specialist_vectors(
            namespace, model_key=str(embedder.model_key), dim=len(embedded)
        )
        hits = hybrid_recall.cosine_hits(embedded, stored, expired=lambda: clock() >= deadline)
        # Only rows this route may read: a hit on a withheld row is dropped here.
        readable = {row.id: row for row in rows}
        return [readable[hit] for hit in hits if hit in readable]

    def prompt_notes(
        self, namespace: SpecialistNamespace, task: str, *, resource_class: str
    ) -> list[SpecialistMemory]:
        """What a run starts with: matches for its task first, then the newest notes."""

        matched = self.recall(
            namespace, task, limit=PROMPT_NOTES_LIMIT, resource_class=resource_class
        )
        seen = {row.id for row in matched}
        newest = [
            row for row in self.active(namespace, resource_class=resource_class)
            if row.id not in seen
        ]
        kept: list[SpecialistMemory] = []
        used = 0
        for row in [*matched, *newest][:PROMPT_NOTES_LIMIT]:
            used += len(row.lesson_text)
            if used > PROMPT_NOTES_MAX_CHARS:
                break
            kept.append(row)
        return kept

    def embed_step(
        self, embedder: Any, *, budget_seconds: float, batch: int,
        clock: Callable[[], float] = time.monotonic,
    ) -> dict[str, Any]:
        from sidecar.ai.memory.vector_index import run_embed_step

        return run_embed_step(
            _SpecialistVectors(self._store, self._rows), embedder,
            budget_seconds=budget_seconds, batch=batch, clock=clock,
        )

    # --- the owner's requests (memory.specialist) ---

    def handle(self, params: dict[str, Any]) -> dict[str, Any]:
        """One owner action from Electron. Unknown actions and fields are refused."""

        action = params.get("action")
        handler = _ACTIONS.get(action) if isinstance(action, str) else None
        if handler is None:
            raise ValueError("memory.specialist action is invalid")
        return handler(self._rows, params)


def _lexical(rows: list[SpecialistMemory], query: str) -> list[SpecialistMemory]:
    tokens = tokenize(query)
    now = datetime.now(UTC)
    scored = [
        (score_memory(
            title="", lesson_text=row.lesson_text, source_excerpt="", confidence=0.0,
            updated_at=row.updated_at, query_tokens=tokens, now=now,
        ), row)
        for row in rows
    ]
    # Rows arrive newest first and the sort is stable, so ties stay newest first.
    return [row for score, row in sorted(scored, key=lambda item: -item[0]) if score > 0.0]


def _namespace(value: Any) -> SpecialistNamespace:
    fields = ("origin", "specialist_id", "project_id", "scope")
    if not isinstance(value, dict) or set(value) != set(fields) or not all(
        isinstance(value[field], str) for field in fields
    ):
        raise ValueError("specialist namespace is invalid")
    return SpecialistNamespace(**value)


def _memory_id(params: dict[str, Any]) -> int:
    value = params.get("memory_id")
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError("memory_id must be a positive integer")
    return value


def _text(params: dict[str, Any], key: str) -> str:
    value = params.get(key)
    if not isinstance(value, str):
        raise ValueError(f"{key} must be a string")
    return value


def _list(store: Any, _params: dict[str, Any]) -> dict[str, Any]:
    rows = store.specialist_list()
    return {"memories": [asdict(row) for row in rows], "truncated": len(rows) >= MAX_LISTED_ROWS}


def _relink(store: Any, params: dict[str, Any]) -> dict[str, Any]:
    result = store.specialist_relink(
        _namespace(params.get("namespace")), _namespace(params.get("target"))
    )
    return {"changed": result["moved"], **result}


_ACTIONS: dict[str, Callable[[Any, dict[str, Any]], dict[str, Any]]] = {
    "list": _list,
    "delete": lambda store, params: {"changed": store.specialist_delete(_memory_id(params))},
    "approve": lambda store, params: {"changed": store.specialist_approve(_memory_id(params))},
    "clear": lambda store, params: {
        "changed": store.specialist_clear(_namespace(params.get("namespace")))
    },
    "keep": lambda store, params: {
        "changed": store.specialist_keep(
            _namespace(params.get("namespace")), _text(params, "definition_sha256")
        )
    },
    "relink": _relink,
    "purge": lambda store, params: {
        "changed": store.specialist_purge(
            _text(params, "origin"), _text(params, "specialist_id"), _text(params, "project_id")
        )
    },
}


__all__ = [
    "PROMPT_NOTES_LIMIT",
    "PROMPT_NOTES_MAX_CHARS",
    "SpecialistMemoryService",
]
