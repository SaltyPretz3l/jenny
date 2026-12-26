"""Memory schema v11: specialist memory in its own tables (row 257 Wave 5).

v11 is additive: no existing table, row or index changes. A specialist's notes
do not share the ``memories`` table, because several reads of that table have
no owner filter and would show one specialist's notes to every chat.

Every row carries its whole namespace: where the specialist came from
(``origin``), its stable id, the project, and the scope. Two checks make a mix
impossible even for a caller that gets the namespace wrong:

* a ``user`` row has no project, and every other row has one;
* a project's specialist never has a ``user`` row, so it cannot carry notes
  from one repository to another.

Embeddings live beside the rows and follow them by trigger, like v10. There is
no full-text table: a namespace is capped at a few hundred short rows and is
scored in memory, so a delete leaves no index behind.
"""

from __future__ import annotations

import logging
import sqlite3
from collections.abc import Callable

from sidecar.ai.error_codes import CMP_MEMORY_SCHEMA_MIGRATION
from sidecar.ai.memory.store_shared import _transaction
from sidecar.ai.memory.store_v10_migration import v10_schema_script
from sidecar.exceptions import MemoryStoreError

logger = logging.getLogger(__name__)

V11_TABLES = ("specialist_memories", "specialist_memory_vectors")
V11_TRIGGERS = ("specialist_memory_vectors_invalidate", "specialist_memory_vectors_delete")


def v11_additions_script() -> str:
    """The v11 DDL on top of a v10 schema."""

    return """
        CREATE TABLE specialist_memories (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            origin TEXT NOT NULL CHECK (origin IN ('builtin', 'personal', 'project')),
            specialist_id TEXT NOT NULL CHECK (specialist_id <> ''),
            project_id TEXT NOT NULL,
            scope TEXT NOT NULL CHECK (scope IN ('user', 'project', 'local')),
            lesson_text TEXT NOT NULL,
            content_fingerprint TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('active', 'pending')),
            definition_sha256 TEXT NOT NULL,
            origin_resource_class TEXT NOT NULL
                CHECK (origin_resource_class IN ('local', 'cloud')),
            created_by_attempt_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            CHECK ((scope = 'user') = (project_id = '')),
            CHECK (origin <> 'project' OR scope <> 'user')
        );
        CREATE UNIQUE INDEX idx_specialist_memories_identity
            ON specialist_memories
            (origin, specialist_id, project_id, scope, content_fingerprint);
        CREATE INDEX idx_specialist_memories_project
            ON specialist_memories (project_id);
        CREATE TABLE specialist_memory_vectors (
            memory_id INTEGER PRIMARY KEY
                REFERENCES specialist_memories(id) ON DELETE CASCADE,
            content_fingerprint TEXT NOT NULL,
            model_key TEXT NOT NULL,
            dim INTEGER NOT NULL,
            norm REAL NOT NULL,
            blob BLOB NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TRIGGER specialist_memory_vectors_invalidate
        AFTER UPDATE OF lesson_text, status, content_fingerprint ON specialist_memories
        WHEN new.status <> 'active'
          OR new.content_fingerprint IS NOT old.content_fingerprint
          OR new.lesson_text IS NOT old.lesson_text
        BEGIN
            DELETE FROM specialist_memory_vectors WHERE memory_id = old.id;
        END;
        CREATE TRIGGER specialist_memory_vectors_delete
        AFTER DELETE ON specialist_memories
        BEGIN
            DELETE FROM specialist_memory_vectors WHERE memory_id = old.id;
        END;
    """


def v11_schema_script() -> str:
    """The complete v11 schema for a fresh database."""

    return v10_schema_script() + v11_additions_script()


def migrate_v10_to_v11(
    connection: sqlite3.Connection,
    *,
    checkpoint: Callable[[str], None],
    execute_schema_script: Callable[..., None],
) -> None:
    """Add the specialist memory tables, atomically."""

    try:
        with _transaction(connection):
            execute_schema_script(connection, v11_additions_script(), version=11)
            checkpoint("v11_schema_created")
    except sqlite3.DatabaseError as error:
        raise MemoryStoreError(
            CMP_MEMORY_SCHEMA_MIGRATION,
            "failed to migrate memory database to schema v11",
        ) from error
    logger.info("memory_v11_migration_completed")


__all__ = [
    "V11_TABLES",
    "V11_TRIGGERS",
    "migrate_v10_to_v11",
    "v11_additions_script",
    "v11_schema_script",
]
