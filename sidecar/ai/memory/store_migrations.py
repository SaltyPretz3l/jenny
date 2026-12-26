"""Schema migration logic for the memory SQLite database."""

from __future__ import annotations

import sqlite3
from collections.abc import Callable

from sidecar.ai.error_codes import CMP_MEMORY_FAILED, CMP_MEMORY_SCHEMA_MIGRATION
from sidecar.ai.memory.store_shared import _transaction
from sidecar.exceptions import MemoryStoreError

SCHEMA_VERSION = 11
_LEGACY_MIGRATION_CUTOFF_VERSION = 7


def configure_connection(connection: sqlite3.Connection) -> str:
    """Set WAL journal mode and pragmas. Return the active journal mode."""
    try:
        # Enable incremental auto-vacuum so the purge_old_* sweeps can reclaim
        # freed pages via ``PRAGMA incremental_vacuum``. auto_vacuum is a header
        # setting that only takes effect on a fresh database (before any table is
        # created); this runs before run_migrations, so new databases pick it up
        # while existing ones keep their current mode until a full VACUUM.
        connection.execute("PRAGMA auto_vacuum=INCREMENTAL")
        journal_mode_row = connection.execute("PRAGMA journal_mode=WAL").fetchone()
        journal_mode = journal_mode_row[0] if journal_mode_row else None
        active_mode = str(journal_mode).lower() if journal_mode else "delete"
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute("PRAGMA synchronous=NORMAL")
        connection.execute("PRAGMA wal_autocheckpoint=1000")
        connection.execute("PRAGMA journal_size_limit=16777216")
    except sqlite3.DatabaseError as error:
        raise MemoryStoreError(
            CMP_MEMORY_FAILED,
            "failed to configure memory database",
        ) from error
    return active_mode


def run_migrations(connection: sqlite3.Connection) -> bool:
    """Bring *connection* up to ``SCHEMA_VERSION`` and report whether it changed."""
    try:
        current_version = int(connection.execute("PRAGMA user_version").fetchone()[0])
    except sqlite3.DatabaseError as error:
        raise MemoryStoreError(
            CMP_MEMORY_FAILED,
            "failed to read memory schema version",
        ) from error

    if current_version < 0 or current_version > SCHEMA_VERSION:
        raise MemoryStoreError(
            CMP_MEMORY_SCHEMA_MIGRATION,
            f"unsupported memory schema version {current_version}; expected {SCHEMA_VERSION}",
        )

    initial_version = current_version
    if current_version == SCHEMA_VERSION:
        return False

    # Rebuild steps load only when a database migrates; a current store skips them.
    from sidecar.ai.memory.store_project_migration import migrate_v7_to_v8
    from sidecar.ai.memory.store_v9_migration import migrate_v8_to_v9
    from sidecar.ai.memory.store_v10_migration import migrate_v9_to_v10
    from sidecar.ai.memory.store_v11_migration import migrate_v10_to_v11

    migrations: dict[int, Callable[[sqlite3.Connection], None]] = {
        7: _rebuild(migrate_v7_to_v8),
        8: _rebuild(migrate_v8_to_v9),
        9: _rebuild(migrate_v9_to_v10),
        10: _rebuild(migrate_v10_to_v11),
    }
    if 0 < current_version < _LEGACY_MIGRATION_CUTOFF_VERSION:
        from sidecar.ai.memory import store_migrations_legacy as legacy

        migrations.update(
            {
                1: lambda conn: legacy.migrate_v1_to_v3(
                    conn, execute_schema_script=_execute_schema_script
                ),
                2: legacy.migrate_v2_to_v3,
                3: legacy.migrate_v3_to_v4,
                4: legacy.migrate_v4_to_v5,
                5: lambda conn: legacy.migrate_v5_to_v6(
                    conn, execute_schema_script=_execute_schema_script
                ),
                6: lambda conn: legacy.migrate_v6_to_v7(
                    conn, checkpoint=_migration_checkpoint
                ),
            }
        )
    try:
        with _transaction(connection):
            if current_version == 0:
                _migrate_from_empty(connection)
                return True
            while current_version < SCHEMA_VERSION:
                previous_version = current_version
                migration = migrations.get(current_version)
                if migration is None:
                    raise MemoryStoreError(
                        CMP_MEMORY_SCHEMA_MIGRATION,
                        f"unsupported memory schema version {current_version}; expected {SCHEMA_VERSION}",
                    )
                migration(connection)
                current_version = int(connection.execute("PRAGMA user_version").fetchone()[0])
                if current_version <= previous_version:
                    raise MemoryStoreError(
                        CMP_MEMORY_SCHEMA_MIGRATION,
                        f"memory schema migration stalled at version {current_version}",
                    )
        return True
    except BaseException as error:
        rollback_verified = False
        try:
            rollback_verified = (
                not connection.in_transaction
                and int(connection.execute("PRAGMA user_version").fetchone()[0])
                == initial_version
            )
        except sqlite3.DatabaseError:
            rollback_verified = False
        if isinstance(error, MemoryStoreError):
            error.preserved = rollback_verified
        raise


def _migrate_from_empty(connection: sqlite3.Connection) -> None:
    from sidecar.ai.memory.store_v11_migration import v11_schema_script

    try:
        _execute_schema_script(connection, v11_schema_script(), version=SCHEMA_VERSION)
    except sqlite3.DatabaseError as error:
        raise MemoryStoreError(CMP_MEMORY_FAILED, "failed to migrate memory database") from error


def _migration_checkpoint(_stage: str) -> None:
    """Fault-injection seam proving each rebuild's transaction is all-or-nothing."""


def _rebuild(step: Callable[..., None]) -> Callable[[sqlite3.Connection], None]:
    return lambda connection: step(
        connection,
        checkpoint=_migration_checkpoint,
        execute_schema_script=_execute_schema_script,
    )


def _execute_schema_script(
    connection: sqlite3.Connection,
    script: str,
    *,
    version: int,
) -> None:
    """Execute complete SQL statements without ``executescript``'s implicit commit."""

    with _transaction(connection):
        statement_lines: list[str] = []
        for line in script.splitlines():
            statement_lines.append(line)
            candidate = "\n".join(statement_lines).strip()
            if not candidate or not sqlite3.complete_statement(candidate):
                continue
            connection.execute(candidate)
            statement_lines.clear()
        if "\n".join(statement_lines).strip():
            raise sqlite3.OperationalError("incomplete memory migration statement")
        connection.execute(f"PRAGMA user_version={int(version)}")
