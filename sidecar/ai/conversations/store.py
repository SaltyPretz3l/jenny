"""SQLite store for the conversation index (sessions, messages, FTS5, vectors).

A derived cache with the semantic catalog store's conventions: an unreadable
file is renamed aside and rebuilt, a newer schema is refused
(``ConversationIndexError``), every write runs in one ``BEGIN IMMEDIATE``
transaction under one RLock (``sidecar.ai.utils.sqlite_store``) and bumps
``write_revision``, and caps refuse additions instead of evicting. Message text
never reaches a log.
"""

from __future__ import annotations

import logging
import sqlite3
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from sidecar.ai.semantic.vectors import VECTOR_MATRIX_CACHE, new_store_token, pack_vector
from sidecar.ai.utils import sqlite_store

logger = logging.getLogger(__name__)

CONVERSATION_INDEX_SCHEMA_VERSION = 1
MAX_SESSIONS = 5_000
MAX_MESSAGES_PER_SESSION = 500
MAX_TOTAL_MESSAGES = 300_000
MAX_TEXT_CHARS = 20_000
# A vector stands for the start of a message; the words are searched in all of the indexed text.
MAX_EMBED_TEXT_CHARS = 2_000
MAX_TITLE_CHARS = 200
MAX_ID_CHARS = 128
MAX_TIMESTAMP_CHARS = 64

_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    """CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
        fingerprint TEXT NOT NULL, indexed_at TEXT NOT NULL)""",
    # AUTOINCREMENT: a replaced message never reuses a rowid, so a vector
    # computed for old text can never attach to a newer message.
    """CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        message_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('user','assistant')),
        created_at TEXT NOT NULL DEFAULT '', text TEXT NOT NULL,
        UNIQUE(session_id, message_id))""",
    "CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id)",
    """CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        text, content='messages', content_rowid='id',
        tokenize='unicode61 remove_diacritics 2')""",
    """CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
    END""",
    """CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
    END""",
    """CREATE TRIGGER IF NOT EXISTS messages_fts_update AFTER UPDATE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
        INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
    END""",
    """CREATE TABLE IF NOT EXISTS message_vectors (
        message_rowid INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        model_key TEXT NOT NULL, dim INTEGER NOT NULL, norm REAL NOT NULL,
        blob BLOB NOT NULL)""",
    "CREATE INDEX IF NOT EXISTS idx_message_vectors_model ON message_vectors(model_key)",
)


class ConversationIndexError(RuntimeError):
    """Raised when the index cannot be used (answered as ``index_unavailable``)."""


@dataclass(frozen=True)
class MessageInput:
    message_id: str
    role: str
    created_at: str
    text: str


@dataclass(frozen=True)
class SessionInput:
    session_id: str
    project_id: str
    title: str
    updated_at: str
    fingerprint: str
    messages: tuple[MessageInput, ...]


@dataclass(frozen=True)
class MessageRow:
    """One indexed message with its session title (search result material)."""

    rowid: int
    session_id: str
    title: str
    message_id: str
    role: str
    created_at: str
    text: str


@dataclass(frozen=True)
class EmbeddableMessage:
    rowid: int
    text: str
    title: str


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _placeholders(count: int) -> str:
    return ",".join("?" for _ in range(count))


def _scope_sql(project_id: str | None, exclude: Sequence[str]) -> str:
    """The scope filter; ``project_id=None`` spans every project (the primary chat)."""
    project = "" if project_id is None else " AND s.project_id = ?"
    excluded = f" AND s.session_id NOT IN ({_placeholders(len(exclude))})" if exclude else ""
    return project + excluded


def _scope_params(project_id: str | None, exclude: Sequence[str]) -> tuple[str, ...]:
    return (*(() if project_id is None else (project_id,)), *exclude)


# Rows per fetch while scanning vectors, so a search never holds every blob at once.
_VECTOR_FETCH_PAGE = 512


class ConversationStore:
    """Bounded SQLite conversation index; safe to share across worker threads."""

    def __init__(self, db_path: Path) -> None:
        self._db_path = Path(db_path)
        self._writer = sqlite_store.SqliteWriter()
        self._lock = self._writer.lock
        self._cache_token = new_store_token()
        self._closed = False
        try:
            self._connection = sqlite_store.open_with_recovery(
                self._db_path, self._open_and_migrate, logger=logger,
                message="conversation index was unreadable and is rebuilt from scratch",
            )
        except (sqlite3.Error, OSError) as error:
            raise ConversationIndexError(
                f"conversation index unavailable ({type(error).__name__})"
            ) from error

    # -- lifecycle -----------------------------------------------------------

    def _open_and_migrate(self) -> sqlite3.Connection:
        connection = sqlite3.connect(
            str(self._db_path), timeout=5.0, check_same_thread=False, isolation_level=None
        )
        try:
            sqlite_store.apply_connection_pragmas(connection)
            self._migrate(connection)
            sqlite_store.apply_wal_pragmas(connection)
        except BaseException:
            connection.close()
            raise
        return connection

    def _migrate(self, connection: sqlite3.Connection) -> None:
        if sqlite_store.read_meta_schema_version(connection) > CONVERSATION_INDEX_SCHEMA_VERSION:
            raise ConversationIndexError("conversation index schema is newer than this app")
        connection.execute("BEGIN IMMEDIATE")
        try:
            for statement in _SCHEMA:
                connection.execute(statement)
            connection.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)",
                (str(CONVERSATION_INDEX_SCHEMA_VERSION),),
            )
            connection.execute("COMMIT")
        except BaseException:
            connection.execute("ROLLBACK")
            raise

    def close(self) -> None:
        """Close the connection (idempotent) so Electron can move or delete the files."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
            self._connection.close()
            VECTOR_MATRIX_CACHE.drop_store(self._cache_token)

    @property
    def closed(self) -> bool:
        return self._closed

    @property
    def schema_version(self) -> int:
        with self._lock:
            return sqlite_store.read_meta_schema_version(self._connection)

    @property
    def write_revision(self) -> int:
        """Monotonic count of this connection's write transactions."""
        return self._writer.write_revision

    @property
    def cache_token(self) -> object:
        """This store's identity in the vector matrix cache."""
        return self._cache_token

    def revision_key(self) -> tuple[int, int]:
        """Changes on any committed write, this connection's or another's."""
        return self._writer.revision_key(self._connection)

    @contextmanager
    def _write(self) -> Iterator[sqlite3.Connection]:
        with self._writer.write(self._connection) as connection:
            yield connection
        VECTOR_MATRIX_CACHE.drop_store(self._cache_token)

    def _scalar(self, sql: str, params: Sequence[object] = ()) -> int:
        with self._lock:
            row = self._connection.execute(sql, tuple(params)).fetchone()
        return int(row[0]) if row and row[0] is not None else 0

    # -- sessions ------------------------------------------------------------

    def index_state(self) -> dict[str, Any]:
        """Known sessions (by id, at most ``MAX_SESSIONS``) with fingerprint and project."""
        with self._lock:
            rows = self._connection.execute(
                "SELECT session_id, fingerprint, project_id FROM sessions"
                " ORDER BY session_id LIMIT ?",
                (MAX_SESSIONS,),
            ).fetchall()
            return {
                "sessions": [
                    {"session_id": sid, "fingerprint": fp, "project_id": project}
                    for sid, fp, project in rows
                ],
                "count": self._scalar("SELECT COUNT(*) FROM sessions"),
                "message_count": self._scalar("SELECT COUNT(*) FROM messages"),
                "vector_count": self._scalar("SELECT COUNT(*) FROM message_vectors"),
            }

    def replace_session(self, session: SessionInput) -> int | None:
        """Atomically swap one session's rows; ``None`` when a cap refuses it.

        Blank messages are skipped. Vectors of the old rows go with them
        (cascade), except where the text they were made from is unchanged; a
        failure rolls back and leaves the old rows in place.
        """
        rows = [
            (session.session_id, message.message_id, ordinal, message.role,
             message.created_at, message.text)
            for ordinal, message in enumerate(session.messages)
            if message.text.strip()
        ]
        with self._write() as connection:
            existing = connection.execute(
                "SELECT COUNT(*) FROM messages WHERE session_id = ?", (session.session_id,)
            ).fetchone()[0]
            known = connection.execute(
                "SELECT 1 FROM sessions WHERE session_id = ?", (session.session_id,)
            ).fetchone()
            if known is None and (
                connection.execute("SELECT COUNT(*) FROM sessions").fetchone()[0] >= MAX_SESSIONS
            ):
                return None
            total = connection.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
            if total - int(existing) + len(rows) > MAX_TOTAL_MESSAGES:
                return None
            vectors = connection.execute(
                "SELECT v.model_key, v.dim, v.norm, v.blob, m.session_id, m.message_id,"
                " substr(m.text, 1, ?) FROM messages m"
                " JOIN message_vectors v ON v.message_rowid = m.id"
                " JOIN sessions s ON s.session_id = m.session_id"
                " WHERE m.session_id = ? AND s.title = ?",
                (MAX_EMBED_TEXT_CHARS, session.session_id, session.title),
            ).fetchall()
            connection.execute("DELETE FROM messages WHERE session_id = ?", (session.session_id,))
            connection.execute(
                "INSERT OR REPLACE INTO sessions (session_id, project_id, title, updated_at,"
                " fingerprint, indexed_at) VALUES (?, ?, ?, ?, ?, ?)",
                (session.session_id, session.project_id, session.title, session.updated_at,
                 session.fingerprint, _utc_now()),
            )
            connection.executemany(
                "INSERT INTO messages (session_id, message_id, ordinal, role, created_at, text)"
                " VALUES (?, ?, ?, ?, ?, ?)",
                rows,
            )
            connection.executemany(
                "INSERT OR IGNORE INTO message_vectors (message_rowid, model_key, dim, norm, blob)"
                " SELECT id, ?, ?, ?, ? FROM messages"
                " WHERE session_id = ? AND message_id = ?"
                f" AND substr(text, 1, {MAX_EMBED_TEXT_CHARS}) = ?",
                vectors,
            )
        return len(rows)

    def purge(self, session_ids: Sequence[str]) -> int:
        """Delete the given sessions (messages first, so the FTS triggers fire)."""
        ids = list(dict.fromkeys(session_ids))
        if not ids:
            return 0
        marks = _placeholders(len(ids))
        with self._write() as connection:
            connection.execute(f"DELETE FROM messages WHERE session_id IN ({marks})", ids)
            return int(connection.execute(
                f"DELETE FROM sessions WHERE session_id IN ({marks})", ids
            ).rowcount)

    def purge_all(self) -> int:
        """Delete every session, then VACUUM so the freed pages leave the disk."""
        with self._lock:
            with self._write() as connection:
                connection.execute("DELETE FROM messages")
                removed = int(connection.execute("DELETE FROM sessions").rowcount)
            self._connection.execute("VACUUM")
        return removed

    # -- search reads --------------------------------------------------------

    def lexical_rows(
        self, match: str, project_id: str | None, exclude: Sequence[str], *, cap: int
    ) -> list[tuple[MessageRow, float]]:
        """``(row, bm25)`` best first for an FTS5 ``match``, at most ``cap`` rows.

        The rows carry no message text (``text`` is empty): ``snippets`` reads the
        part a caller shows, for the rows it keeps.
        """
        sql = (
            "SELECT m.id, m.session_id, s.title, m.message_id, m.role, m.created_at, '',"
            " bm25(messages_fts)"
            " FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid"
            " JOIN sessions s ON s.session_id = m.session_id"
            f" WHERE messages_fts MATCH ?{_scope_sql(project_id, exclude)}"
            " ORDER BY bm25(messages_fts), m.id DESC LIMIT ?"
        )
        with self._lock:
            rows = self._connection.execute(
                sql, (match, *_scope_params(project_id, exclude), int(cap))
            ).fetchall()
        return [(MessageRow(*row[:7]), float(row[7])) for row in rows]

    def snippets(self, match: str, rowids: Sequence[int]) -> dict[int, str]:
        """The matching part of each row. Read per kept row: it scans the whole message."""
        if not rowids:
            return {}
        # The unary plus keeps the match as the driving index; a rowid lookup rescans it per row.
        sql = (
            "SELECT rowid, snippet(messages_fts, 0, '', '', '…', 24) FROM messages_fts"
            f" WHERE messages_fts MATCH ? AND +rowid IN ({_placeholders(len(rowids))})"
        )
        with self._lock:
            return {int(rowid): str(text) for rowid, text in
                    self._connection.execute(sql, (match, *rowids)).fetchall()}

    def vector_rows(
        self, model_key: str, dim: int, project_id: str | None, exclude: Sequence[str], *,
        cap: int,
    ) -> list[tuple[int, bytes, float, str]]:
        """Newest-first ``(message rowid, blob, norm, session_id)`` in scope, at most ``cap``."""
        rows: list[tuple[int, bytes, float, str]] = []
        self.scan_vectors(model_key, dim, project_id, exclude, cap=cap, sink=rows.extend)
        return rows

    def scan_vectors(  # noqa: PLR0913 - vector_rows' scope plus the page hooks.
        self, model_key: str, dim: int, project_id: str | None, exclude: Sequence[str], *,
        cap: int,
        sink: Callable[[list[tuple[int, bytes, float, str]]], object],
        size: Callable[[int], object] | None = None,
    ) -> bool:
        """``vector_rows`` a page at a time: ``sink`` gets each page, at most ``cap`` rows in all.

        ``size``, when given, first gets the bounded count of rows the read can
        deliver (at most ``cap``), so a caller can preallocate. Returns whether a
        row past ``cap`` exists.
        """
        scope = (
            " FROM message_vectors v"
            " JOIN messages m ON m.id = v.message_rowid"
            " JOIN sessions s ON s.session_id = m.session_id"
            f" WHERE v.model_key = ? AND v.dim = ?{_scope_sql(project_id, exclude)}"
        )
        params = (model_key, dim, *_scope_params(project_id, exclude), cap + 1)
        delivered = 0
        with self._lock, sqlite_store.read_snapshot(self._connection):  # count and read agree
            if size is not None:
                (count,) = self._connection.execute(
                    f"SELECT COUNT(*) FROM (SELECT 1{scope} LIMIT ?)", params).fetchone()
                size(min(count, cap))
            cursor = self._connection.execute(
                f"SELECT v.message_rowid, v.blob, v.norm, m.session_id{scope}"
                " ORDER BY v.message_rowid DESC LIMIT ?", params)
            try:
                while page := cursor.fetchmany(_VECTOR_FETCH_PAGE):
                    over = delivered + len(page) > cap
                    if over:
                        page = page[:cap - delivered]
                    if page:
                        sink([(int(rowid), bytes(blob), float(norm), str(session_id))
                              for rowid, blob, norm, session_id in page])
                    delivered += len(page)
                    if over:
                        return True
            finally:
                cursor.close()
        return False

    def message_rows(self, rowids: Sequence[int]) -> dict[int, MessageRow]:
        if not rowids:
            return {}
        with self._lock:
            rows = self._connection.execute(
                "SELECT m.id, m.session_id, s.title, m.message_id, m.role, m.created_at,"
                " substr(m.text, 1, ?)"
                " FROM messages m JOIN sessions s ON s.session_id = m.session_id"
                f" WHERE m.id IN ({_placeholders(len(rowids))})",
                (MAX_EMBED_TEXT_CHARS, *rowids),
            ).fetchall()
        return {int(row[0]): MessageRow(*row) for row in rows}

    # -- vectors -------------------------------------------------------------

    def messages_missing_vectors(self, model_key: str, limit: int) -> list[EmbeddableMessage]:
        with self._lock:
            rows = self._connection.execute(
                "SELECT m.id, substr(m.text, 1, ?), s.title FROM messages m"
                " JOIN sessions s ON s.session_id = m.session_id"
                " WHERE NOT EXISTS (SELECT 1 FROM message_vectors v"
                "  WHERE v.message_rowid = m.id AND v.model_key = ?)"
                " ORDER BY m.id ASC LIMIT ?",
                (MAX_EMBED_TEXT_CHARS, model_key, int(limit)),
            ).fetchall()
        return [EmbeddableMessage(int(rowid), str(text), str(title)) for rowid, text, title in rows]

    def count_missing_vectors(self, model_key: str | None) -> int:
        """Messages without a vector for ``model_key`` (``None``: without any vector)."""
        if model_key is None:
            return self._scalar(
                "SELECT COUNT(*) FROM messages m WHERE NOT EXISTS ("
                " SELECT 1 FROM message_vectors v WHERE v.message_rowid = m.id)"
            )
        return self._scalar(
            "SELECT COUNT(*) FROM messages m WHERE NOT EXISTS ("
            " SELECT 1 FROM message_vectors v WHERE v.message_rowid = m.id AND v.model_key = ?)",
            (model_key,),
        )

    def store_vectors(self, model_key: str, rows: Sequence[tuple[int, list[float]]]) -> int:
        """Persist vectors; a message replaced meanwhile (rowid gone) is skipped."""
        stored = 0
        with self._write() as connection:
            for rowid, vector in rows:
                blob, dim, norm = pack_vector(vector)
                stored += connection.execute(
                    "INSERT OR REPLACE INTO message_vectors"
                    " (message_rowid, model_key, dim, norm, blob) SELECT ?, ?, ?, ?, ?"
                    " WHERE EXISTS (SELECT 1 FROM messages WHERE id = ?)",
                    (rowid, model_key, dim, norm, blob, rowid),
                ).rowcount
        return stored

    def drop_other_models(self, model_key: str) -> int:
        with self._write() as connection:
            return int(connection.execute(
                "DELETE FROM message_vectors WHERE model_key != ?", (model_key,)
            ).rowcount)

    def vector_model_keys(self) -> dict[str, int]:
        with self._lock:
            rows = self._connection.execute(
                "SELECT model_key, COUNT(*) FROM message_vectors GROUP BY model_key"
            ).fetchall()
        return {str(key): int(count) for key, count in rows}

