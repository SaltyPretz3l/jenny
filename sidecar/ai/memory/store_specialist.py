"""Specialist memory rows: one closed namespace per specialist (row 257 Wave 5).

A namespace is ``(origin, specialist_id, project_id, scope)``. Every read and
write here takes a :class:`SpecialistNamespace`, whose constructor refuses the
combinations the v11 table also refuses, so no caller can reach a row by its
text or id alone. Nothing here logs memory text.
"""

from __future__ import annotations

import re
import sqlite3
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from sidecar.ai.error_codes import CMP_MEMORY_FAILED
from sidecar.ai.memory.contracts import MAX_LESSON_TEXT_CHARS, build_text_digest, require_project_id
from sidecar.ai.memory.store_operations import timestamp
from sidecar.ai.memory.store_shared import _locked
from sidecar.ai.memory.store_vectors import StoredVector, VectorTarget
from sidecar.ai.memory.store_write_support import _memory_text
from sidecar.exceptions import MemoryStoreError

ORIGINS = ("builtin", "personal", "project")
SCOPES = ("user", "project", "local")
RESOURCE_CLASSES = ("local", "cloud")
MAX_ROWS_PER_NAMESPACE = 200
MAX_LISTED_ROWS = 1_000
_SPECIALIST_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_NAMESPACE_SQL = "origin = ? AND specialist_id = ? AND project_id = ? AND scope = ?"
_SELECT = """
    SELECT id, origin, specialist_id, project_id, scope, lesson_text, status,
           definition_sha256, origin_resource_class, created_by_attempt_id, session_id,
           created_at, updated_at
    FROM specialist_memories
"""


@dataclass(frozen=True)
class SpecialistNamespace:
    """Whose notes these are. ``project_id`` is ``""`` for the ``user`` scope only."""

    origin: str
    specialist_id: str
    project_id: str
    scope: str

    def __post_init__(self) -> None:
        if self.origin not in ORIGINS or self.scope not in SCOPES:
            raise ValueError("specialist memory origin or scope is invalid")
        if not isinstance(self.specialist_id, str) or not _SPECIALIST_ID_RE.fullmatch(
            self.specialist_id
        ):
            raise ValueError("specialist_id is invalid")
        if self.scope == "user":
            if self.origin == "project" or self.project_id != "":
                raise ValueError("a user-scope specialist namespace has no project")
        else:
            require_project_id(self.project_id)

    @property
    def key(self) -> tuple[str, str, str, str]:
        return (self.origin, self.specialist_id, self.project_id, self.scope)


@dataclass(frozen=True)
class SpecialistAuthor:
    """Who wrote a row: trusted request facts, never model input."""

    definition_sha256: str
    resource_class: str
    attempt_id: str
    session_id: str

    def __post_init__(self) -> None:
        if not _SHA256_RE.fullmatch(self.definition_sha256):
            raise ValueError("definition_sha256 is invalid")
        if self.resource_class not in RESOURCE_CLASSES:
            raise ValueError("resource_class is invalid")


@dataclass(frozen=True)
class SpecialistMemory:
    id: int
    origin: str
    specialist_id: str
    project_id: str
    scope: str
    lesson_text: str
    status: str
    definition_sha256: str
    origin_resource_class: str
    created_by_attempt_id: str
    session_id: str
    created_at: str
    updated_at: str


def _failed(message: str) -> MemoryStoreError:
    return MemoryStoreError(CMP_MEMORY_FAILED, message)


def _stale_vector_sql() -> str:
    return """
        FROM specialist_memories AS m
        LEFT JOIN specialist_memory_vectors AS v ON v.memory_id = m.id
        WHERE m.status = 'active'
          AND (v.memory_id IS NULL OR v.model_key != ? OR (? > 0 AND v.dim != ?)
               OR v.content_fingerprint != m.content_fingerprint)
    """


class SpecialistRows:
    """The specialist tables of one open MemoryStore, under its lock and write bookkeeping.

    Not a mixin of the store: a session without specialists never loads this module.
    """

    def __init__(self, store: Any) -> None:
        self._store = store
        self._lock = store._lock

    def _specialist_rows(self, where: str, params: Sequence[Any]) -> list[SpecialistMemory]:
        try:
            rows = self._store._connection.execute(f"{_SELECT} {where}", tuple(params)).fetchall()
        except sqlite3.DatabaseError as error:
            raise _failed("failed to read specialist memory") from error
        return [SpecialistMemory(*row) for row in rows]

    @_locked
    def specialist_remember(
        self, namespace: SpecialistNamespace, text: str, *, author: SpecialistAuthor,
        needs_approval: bool = False,
    ) -> tuple[str, SpecialistMemory | None]:
        """``(status, row)``: saved, pending, duplicate, full or project_archived."""

        lesson = _memory_text(text, "text", MAX_LESSON_TEXT_CHARS)
        digest = build_text_digest(lesson)
        self._store._prepare_capacity_for_growth()
        with self._store._guarded_write():
            if self._project_is_archived(namespace.project_id):
                return "project_archived", None
            existing = self._specialist_rows(
                f"WHERE {_NAMESPACE_SQL} AND content_fingerprint = ?", (*namespace.key, digest)
            )
            if existing:
                return "duplicate", existing[0]
            count = self._store._connection.execute(
                f"SELECT COUNT(*) FROM specialist_memories WHERE {_NAMESPACE_SQL}", namespace.key
            ).fetchone()
            if int(count[0]) >= MAX_ROWS_PER_NAMESPACE:
                return "full", None
            self._store._assert_capacity_for_growth()
            stamp = timestamp(self._store._now())
            status = "pending" if needs_approval else "active"
            cursor = self._store._connection.execute(
                """
                INSERT INTO specialist_memories (
                    origin, specialist_id, project_id, scope, lesson_text, content_fingerprint,
                    status, definition_sha256, origin_resource_class, created_by_attempt_id,
                    session_id, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (*namespace.key, lesson, digest, status, author.definition_sha256,
                 author.resource_class, author.attempt_id, author.session_id, stamp, stamp),
            )
            saved = self._specialist_rows("WHERE id = ?", (cursor.lastrowid,))
        return ("pending" if needs_approval else "saved"), saved[0]

    def _project_is_archived(self, project_id: str) -> bool:
        return project_id != "" and self._store._connection.execute(
            "SELECT 1 FROM memory_project_state WHERE project_id = ?", (project_id,)
        ).fetchone() is not None

    @_locked
    def specialist_active(
        self, namespace: SpecialistNamespace, *, resource_class: str
    ) -> list[SpecialistMemory]:
        """Active rows a model of *resource_class* may read, newest first.

        A ``local``-scope note a local model wrote stays on this PC: a cloud
        route does not get it.
        """

        withheld = (
            " AND NOT (scope = 'local' AND origin_resource_class = 'local')"
            if resource_class != "local" else ""
        )
        return self._specialist_rows(
            f"WHERE {_NAMESPACE_SQL} AND status = 'active'{withheld} "
            "ORDER BY updated_at DESC, id DESC",
            namespace.key,
        )

    @_locked
    def specialist_list(self) -> list[SpecialistMemory]:
        """For the owner's Memory page: those waiting for a yes, then the newest, by namespace."""

        return self._specialist_rows(
            "WHERE id IN (SELECT id FROM specialist_memories "
            "ORDER BY status = 'pending' DESC, updated_at DESC, id DESC LIMIT ?) "
            "ORDER BY origin, specialist_id, project_id, scope, updated_at DESC, id DESC",
            (MAX_LISTED_ROWS,),
        )

    @_locked
    def specialist_delete(
        self, memory_id: int, *, namespace: SpecialistNamespace | None = None
    ) -> int:
        """Delete one row. A specialist passes its own *namespace*; the owner need not."""

        if namespace is None:
            return self._specialist_delete_where("id = ?", (int(memory_id),))
        return self._specialist_delete_where(
            f"id = ? AND {_NAMESPACE_SQL}", (int(memory_id), *namespace.key)
        )

    @_locked
    def specialist_approve(self, memory_id: int) -> int:
        with self._store._guarded_write():
            return int(self._store._connection.execute(
                "UPDATE specialist_memories SET status = 'active', updated_at = ? "
                "WHERE id = ? AND status = 'pending'",
                (timestamp(self._store._now()), int(memory_id)),
            ).rowcount or 0)

    @_locked
    def specialist_clear(self, namespace: SpecialistNamespace) -> int:
        return self._specialist_delete_where(_NAMESPACE_SQL, namespace.key)

    @_locked
    def specialist_keep(self, namespace: SpecialistNamespace, definition_sha256: str) -> int:
        """The owner reviewed the rows after an edit: they now belong to that definition."""

        if not _SHA256_RE.fullmatch(definition_sha256):
            raise ValueError("definition_sha256 is invalid")
        with self._store._guarded_write():
            return int(self._store._connection.execute(
                f"UPDATE specialist_memories SET definition_sha256 = ? WHERE {_NAMESPACE_SQL}",
                (definition_sha256, *namespace.key),
            ).rowcount or 0)

    @_locked
    def specialist_relink(
        self, source: SpecialistNamespace, target: SpecialistNamespace
    ) -> dict[str, int]:
        """Move *source*'s rows to *target* (an owner act after an id change).

        Only the id may differ: a re-link never moves notes between projects,
        sources or scopes. A row the target already has is dropped; when the
        rows do not fit, nothing moves.
        """

        same = (source.origin, source.project_id, source.scope)
        if same != (target.origin, target.project_id, target.scope):
            raise ValueError("a re-link may only change the specialist id")
        if source == target:
            return {"moved": 0, "dropped": 0}
        with self._store._guarded_write():
            distinct = self._store._connection.execute(
                "SELECT COUNT(DISTINCT content_fingerprint) FROM specialist_memories "
                f"WHERE ({_NAMESPACE_SQL}) OR ({_NAMESPACE_SQL})",
                (*source.key, *target.key),
            ).fetchone()
            if int(distinct[0]) > MAX_ROWS_PER_NAMESPACE:
                return {"moved": 0, "dropped": 0, "full": 1}
            moved = self._store._connection.execute(
                "UPDATE OR IGNORE specialist_memories SET specialist_id = ? "
                f"WHERE {_NAMESPACE_SQL}",
                (target.specialist_id, *source.key),
            ).rowcount
            dropped = self._store._connection.execute(
                f"DELETE FROM specialist_memories WHERE {_NAMESPACE_SQL}", source.key
            ).rowcount
        return {"moved": int(moved or 0), "dropped": int(dropped or 0)}

    @_locked
    def specialist_purge(self, origin: str, specialist_id: str, project_id: str) -> int:
        """Delete everything a removed specialist remembered.

        A project specialist is removed from one project; a personal one is
        removed everywhere, so *project_id* is ``""`` for it.
        """

        if origin == "project":
            require_project_id(project_id)
            return self._specialist_delete_where(
                "origin = ? AND specialist_id = ? AND project_id = ?",
                (origin, specialist_id, project_id),
            )
        if origin != "personal" or project_id != "":
            raise ValueError("only a personal or project specialist can be removed")
        return self._specialist_delete_where(
            "origin = ? AND specialist_id = ?", (origin, specialist_id)
        )

    def _specialist_delete_where(self, where: str, params: Sequence[Any]) -> int:
        with self._store._guarded_write():
            return int(self._store._connection.execute(
                f"DELETE FROM specialist_memories WHERE {where}", tuple(params)
            ).rowcount or 0)

    # --- vectors: derived rows, same life as their text ---

    @_locked
    def specialist_vector_targets(
        self, *, model_key: str, dims: int, limit: int
    ) -> list[VectorTarget]:
        try:
            rows = self._store._connection.execute(
                f"SELECT m.id, m.lesson_text, m.content_fingerprint {_stale_vector_sql()} "
                "ORDER BY m.updated_at DESC, m.id DESC LIMIT ?",
                (model_key, dims, dims, max(1, int(limit))),
            ).fetchall()
        except sqlite3.DatabaseError as error:
            raise _failed("failed to read specialist memory vectors") from error
        return [VectorTarget(int(row[0]), "", str(row[1]), str(row[2])) for row in rows]

    @_locked
    def specialist_count_vector_targets(self, *, model_key: str, dims: int) -> int:
        try:
            row = self._store._connection.execute(
                f"SELECT COUNT(*) {_stale_vector_sql()}", (model_key, dims, dims)
            ).fetchone()
        except sqlite3.DatabaseError as error:
            raise _failed("failed to read specialist memory vectors") from error
        return int(row[0] if row else 0)

    @_locked
    def specialist_store_vectors(
        self, *, model_key: str, packed: Sequence[tuple[VectorTarget, bytes, int, float]]
    ) -> int:
        stored = 0
        with self._store._guarded_write():
            self._store._connection.execute(
                "DELETE FROM specialist_memory_vectors WHERE model_key != ?", (model_key,)
            )
            stamp = timestamp(self._store._now())
            for target, blob, dim, norm in packed:
                stored += max(0, int(self._store._connection.execute(
                    """
                    INSERT OR REPLACE INTO specialist_memory_vectors (
                        memory_id, content_fingerprint, model_key, dim, norm, blob, created_at
                    )
                    SELECT id, content_fingerprint, ?, ?, ?, ?, ? FROM specialist_memories
                    WHERE id = ? AND content_fingerprint = ? AND lesson_text = ?
                      AND status = 'active'
                    """,
                    (model_key, dim, norm, blob, stamp, target.memory_id,
                     target.content_fingerprint, target.lesson_text),
                ).rowcount or 0))
        return stored

    @_locked
    def specialist_vectors(
        self, namespace: SpecialistNamespace, *, model_key: str, dim: int
    ) -> list[StoredVector]:
        try:
            rows = self._store._connection.execute(
                """
                SELECT m.id, v.blob, v.norm
                FROM specialist_memory_vectors AS v
                JOIN specialist_memories AS m ON m.id = v.memory_id
                WHERE m.origin = ? AND m.specialist_id = ? AND m.project_id = ? AND m.scope = ?
                  AND m.status = 'active' AND v.model_key = ? AND v.dim = ?
                  AND v.content_fingerprint = m.content_fingerprint
                """,
                (*namespace.key, model_key, int(dim)),
            ).fetchall()
        except sqlite3.DatabaseError as error:
            raise _failed("failed to read specialist memory vectors") from error
        return [StoredVector(int(row[0]), bytes(row[1]), float(row[2])) for row in rows]


__all__ = [
    "MAX_LISTED_ROWS",
    "MAX_ROWS_PER_NAMESPACE",
    "ORIGINS",
    "SCOPES",
    "SpecialistAuthor",
    "SpecialistMemory",
    "SpecialistNamespace",
    "SpecialistRows",
]
