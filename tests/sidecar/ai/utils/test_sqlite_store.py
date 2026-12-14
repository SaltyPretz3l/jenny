"""The shared SQLite lifecycle helper (row 236 W2.4)."""

# new-test-file: sidecar/ai/utils/sqlite_store.py is a new source module with no test file.

from __future__ import annotations

import logging
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest

from sidecar.ai.utils import sqlite_store

_LOGGER = logging.getLogger("tests.sqlite_store")


def _connect(path: Path) -> sqlite3.Connection:
    return sqlite3.connect(str(path), check_same_thread=False)


def test_pragmas_match_the_stores_durability_settings(tmp_path: Path) -> None:
    with closing(_connect(tmp_path / "a.db")) as connection:
        sqlite_store.apply_connection_pragmas(connection)
        assert sqlite_store.apply_wal_pragmas(connection) == "wal"
        values = {
            name: connection.execute(f"PRAGMA {name}").fetchone()[0]
            for name in (
                "busy_timeout",
                "foreign_keys",
                "journal_mode",
                "synchronous",
                "wal_autocheckpoint",
                "journal_size_limit",
            )
        }
    assert values == {
        "busy_timeout": 5000,
        "foreign_keys": 1,
        "journal_mode": "wal",
        "synchronous": 1,
        "wal_autocheckpoint": 1000,
        "journal_size_limit": 16777216,
    }


def test_busy_timeout_and_foreign_keys_can_be_left_as_they_are(tmp_path: Path) -> None:
    with closing(sqlite3.connect(str(tmp_path / "a.db"), timeout=10.0)) as connection:
        sqlite_store.apply_connection_pragmas(connection, busy_timeout_ms=None, foreign_keys=False)
        assert connection.execute("PRAGMA busy_timeout").fetchone()[0] == 10000
        assert connection.execute("PRAGMA foreign_keys").fetchone()[0] == 0


def test_schema_version_reads_zero_when_absent_or_unreadable(tmp_path: Path) -> None:
    with closing(_connect(tmp_path / "a.db")) as connection:
        assert sqlite_store.read_meta_schema_version(connection) == 0
        connection.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        assert sqlite_store.read_meta_schema_version(connection) == 0
        connection.execute("INSERT INTO meta VALUES ('schema_version', 'seven')")
        assert sqlite_store.read_meta_schema_version(connection) == 0
        connection.execute("UPDATE meta SET value = '7'")
        assert sqlite_store.read_meta_schema_version(connection) == 7


def test_an_unreadable_file_is_set_aside_kept_and_rebuilt(tmp_path: Path) -> None:
    path = tmp_path / "index.db"
    path.write_bytes(b"not a database" * 200)

    def open_connection() -> sqlite3.Connection:
        connection = _connect(path)
        try:
            connection.execute("CREATE TABLE IF NOT EXISTS t (x)")
        except BaseException:
            connection.close()
            raise
        return connection

    with closing(
        sqlite_store.open_with_recovery(
            path, open_connection, logger=_LOGGER, message="index rebuilt"
        )
    ):
        pass
    aside = list(tmp_path.glob("index.db.corrupt-*"))
    assert len(aside) == 1 and aside[0].read_bytes().startswith(b"not a database")
    with closing(_connect(path)) as rebuilt:
        assert rebuilt.execute("SELECT COUNT(*) FROM t").fetchone()[0] == 0


def test_a_locked_file_is_raised_and_never_set_aside(tmp_path: Path) -> None:
    path = tmp_path / "nested" / "index.db"

    def locked() -> sqlite3.Connection:
        raise sqlite3.OperationalError("database is locked")

    with pytest.raises(sqlite3.OperationalError):
        sqlite_store.open_with_recovery(path, locked, logger=_LOGGER, message="unused")
    assert path.parent.is_dir() and not list(path.parent.iterdir())


def test_the_writer_bumps_its_revision_inside_a_committed_write_only(tmp_path: Path) -> None:
    path = tmp_path / "a.db"
    writer = sqlite_store.SqliteWriter()
    with closing(_connect(path)) as connection:
        connection.execute("CREATE TABLE t (x)")
        connection.commit()
        with writer.write(connection) as conn:
            conn.execute("INSERT INTO t VALUES (1)")
        assert writer.write_revision == 1
        with pytest.raises(RuntimeError), writer.write(connection) as conn:
            conn.execute("INSERT INTO t VALUES (2)")
            raise RuntimeError("abort")
        assert writer.write_revision == 1
        assert connection.execute("SELECT COUNT(*) FROM t").fetchone()[0] == 1

        key = writer.revision_key(connection)
        with closing(_connect(path)) as other:
            other.execute("INSERT INTO t VALUES (3)")
            other.commit()
        assert writer.revision_key(connection) != key
        assert sqlite_store.file_size_bytes(path) > 0
