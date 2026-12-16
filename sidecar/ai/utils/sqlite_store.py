"""Shared SQLite lifecycle for the sidecar's derived-cache stores (row 236 W2.4).

One place for what the semantic catalog and conversation index stores used to
copy: the WAL pragmas, the ``meta`` schema-version read, setting an unreadable
file aside (renamed, never deleted) and the ``RLock`` + ``BEGIN IMMEDIATE``
write context, which also bumps a monotonic write revision inside every write
transaction. Imported lazily by those stores, never at sidecar startup.
"""

from __future__ import annotations

import logging
import sqlite3
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_BUSY_TIMEOUT_MS = 5000
# The WAL pragmas every store applies after its migration (bounded WAL growth).
WAL_PRAGMAS = (
    "PRAGMA journal_mode=WAL",
    "PRAGMA synchronous=NORMAL",
    "PRAGMA wal_autocheckpoint=1000",
    "PRAGMA journal_size_limit=16777216",
)
_FILE_SUFFIXES = ("", "-wal", "-shm")


def apply_connection_pragmas(
    connection: sqlite3.Connection,
    *,
    busy_timeout_ms: int | None = DEFAULT_BUSY_TIMEOUT_MS,
    foreign_keys: bool = True,
) -> None:
    """The pragmas a store sets before it migrates (``None`` keeps the connect timeout)."""
    if busy_timeout_ms is not None:
        connection.execute(f"PRAGMA busy_timeout={int(busy_timeout_ms)}")
    if foreign_keys:
        connection.execute("PRAGMA foreign_keys=ON")


def apply_wal_pragmas(connection: sqlite3.Connection) -> str:
    """Switch to WAL with bounded growth; returns the active journal mode, lowercased."""
    mode_row = connection.execute(WAL_PRAGMAS[0]).fetchone()
    for statement in WAL_PRAGMAS[1:]:
        connection.execute(statement)
    return str(mode_row[0]).lower() if mode_row and mode_row[0] else "delete"


def read_meta_schema_version(connection: sqlite3.Connection, *, table: str = "meta") -> int:
    """``schema_version`` from a key/value ``table``; 0 when absent or unreadable."""
    row = connection.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (table,)
    ).fetchone()
    if row is None:
        return 0
    value = connection.execute(
        f"SELECT value FROM {table} WHERE key = 'schema_version'"  # fixed identifier
    ).fetchone()
    try:
        return int(value[0]) if value else 0
    except (TypeError, ValueError):
        return 0


def set_aside_corrupt_file(
    db_path: Path, error: sqlite3.DatabaseError, *, logger: logging.Logger, message: str
) -> str:
    """Rename the database and its WAL/SHM files aside (kept, never deleted); returns the suffix."""
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    suffix = f".corrupt-{stamp}"
    for part in _FILE_SUFFIXES:
        source = Path(f"{db_path}{part}")
        if source.exists():
            source.replace(Path(f"{db_path}{suffix}{part}"))
    logger.warning(message, extra={"error_type": type(error).__name__, "set_aside_suffix": suffix})
    return suffix


def open_with_recovery(
    db_path: Path,
    open_connection: Callable[[], sqlite3.Connection],
    *,
    logger: logging.Logger,
    message: str,
) -> sqlite3.Connection:
    """Open (creating the folder); an unreadable file is set aside once and rebuilt.

    A locked or unopenable file (``OperationalError``) is not corruption and
    is raised as is, so a healthy file is never set aside.
    """
    db_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        return open_connection()
    except sqlite3.OperationalError:
        raise
    except sqlite3.DatabaseError as error:
        set_aside_corrupt_file(db_path, error, logger=logger, message=message)
        return open_connection()


def file_size_bytes(db_path: Path) -> int:
    """Best-effort on-disk size of a database with its WAL/SHM files."""
    total = 0
    for part in _FILE_SUFFIXES:
        try:
            total += Path(f"{db_path}{part}").stat().st_size
        except OSError:
            continue
    return total


def data_version(connection: sqlite3.Connection) -> int:
    """SQLite's per-connection counter of commits made by *other* connections."""
    row = connection.execute("PRAGMA data_version").fetchone()
    return int(row[0]) if row else 0


@contextmanager
def read_snapshot(connection: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    """One read transaction, so several SELECTs see the same committed state.

    In WAL mode another connection may commit between two statements; inside
    this block they all read the snapshot taken by the first. A transaction
    already open on ``connection`` is left to its owner.
    """
    if connection.in_transaction:
        yield connection
        return
    connection.execute("BEGIN")
    try:
        yield connection
    finally:
        connection.rollback()  # read-only: nothing to keep


class SqliteWriter:
    """One store's lock and ``BEGIN IMMEDIATE`` write context with a write revision.

    ``write_revision`` rises inside every write transaction (before its
    commit), so a reader keyed on it never reuses data read before a write.
    """

    def __init__(self, lock: threading.RLock | None = None) -> None:
        self.lock = lock if lock is not None else threading.RLock()
        self._revision = 0

    @property
    def write_revision(self) -> int:
        return self._revision

    def bump(self) -> None:
        """Count a write made outside :meth:`write` (the caller holds the lock)."""
        self._revision += 1

    @contextmanager
    def write(self, connection: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
        with self.lock:
            connection.execute("BEGIN IMMEDIATE")
            try:
                yield connection
                self._revision += 1
                connection.commit()
            except BaseException:
                connection.rollback()
                raise

    def revision_key(self, connection: sqlite3.Connection) -> tuple[int, int]:
        """``(write_revision, data_version)``: changes on any committed write, ours or not."""
        with self.lock:
            return self._revision, data_version(connection)


__all__ = [
    "DEFAULT_BUSY_TIMEOUT_MS",
    "WAL_PRAGMAS",
    "SqliteWriter",
    "apply_connection_pragmas",
    "apply_wal_pragmas",
    "data_version",
    "file_size_bytes",
    "open_with_recovery",
    "read_meta_schema_version",
    "read_snapshot",
    "set_aside_corrupt_file",
]
