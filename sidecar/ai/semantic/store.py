"""SQLite store for the semantic catalog (roots, documents, chunks, vectors).

The index is a derived cache: an unreadable file is renamed aside and rebuilt,
while a newer schema is refused (``CatalogStoreError``). Every write runs in a
``BEGIN IMMEDIATE`` transaction under one RLock (``sidecar.ai.utils.sqlite_store``)
and bumps ``write_revision``; caps stop additions and are reported, nothing is
evicted silently. Vector search is two-phase: ``vector_rows`` scans only ids,
blobs and norms, and ``chunk_rows`` reads text and receipts for the winners.
"""

from __future__ import annotations

import json
import logging
import sqlite3
from collections.abc import Callable, Iterable, Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, NamedTuple

from sidecar.ai.error_codes import CMP_CATALOG_INDEX_UNAVAILABLE
from sidecar.ai.semantic.code_paths import CODE_SUFFIXES
from sidecar.ai.semantic.vectors import VECTOR_MATRIX_CACHE, new_store_token, pack_vector
from sidecar.ai.utils import sqlite_store
from sidecar.exceptions import CompanionError

logger = logging.getLogger(__name__)

SEMANTIC_CATALOG_SCHEMA_VERSION = 4
# Schema 2 stored multi-chunk documents before overlap-aware locators and truncation receipts.
_LEGACY_LOCATOR_SCHEMA_VERSION = 2
# Schema 3 chunked code files as prose, splitting a function wherever the size budget fell.
_PROSE_CODE_SCHEMA_VERSION = 3
MAX_CATALOG_ROOTS = 32
MAX_CATALOG_DOCUMENTS = 20_000
MAX_CATALOG_CHUNKS = 20_000
MAX_CHUNKS_PER_DOCUMENT = 400
DOCUMENT_STATUSES = ("pending", "indexed", "failed", "skipped")
_VECTOR_FETCH_PAGE = 512

_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    """CREATE TABLE IF NOT EXISTS roots (
        root_key TEXT PRIMARY KEY, path TEXT NOT NULL, scan_complete_at TEXT)""",
    """CREATE TABLE IF NOT EXISTS documents (
        doc_id INTEGER PRIMARY KEY,
        root_key TEXT NOT NULL REFERENCES roots(root_key) ON DELETE CASCADE,
        rel_path TEXT NOT NULL, size INTEGER, mtime_ns INTEGER, sha256 TEXT,
        status TEXT NOT NULL CHECK(status IN ('pending','indexed','failed','skipped')),
        extraction_json TEXT, reason TEXT, seen_scan INTEGER NOT NULL DEFAULT 0, updated_at TEXT,
        UNIQUE(root_key, rel_path))""",
    """CREATE TABLE IF NOT EXISTS chunks (
        chunk_id INTEGER PRIMARY KEY,
        doc_id INTEGER NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL, locator TEXT NOT NULL, text TEXT NOT NULL,
        UNIQUE(doc_id, ordinal))""",
    """CREATE TABLE IF NOT EXISTS vectors (
        chunk_id INTEGER NOT NULL REFERENCES chunks(chunk_id) ON DELETE CASCADE,
        model_key TEXT NOT NULL, dim INTEGER NOT NULL, norm REAL NOT NULL,
        blob BLOB NOT NULL, PRIMARY KEY(chunk_id, model_key))""",
    "CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status, updated_at)",
    "CREATE INDEX IF NOT EXISTS idx_vectors_model ON vectors(model_key, chunk_id)",
)


class CatalogStoreError(CompanionError):
    """Raised when the catalog index cannot be used (``CMP_CATALOG_INDEX_UNAVAILABLE``)."""


@dataclass(frozen=True)
class RootRow:
    root_key: str
    path: str
    scan_complete_at: str | None


@dataclass(frozen=True)
class DocumentStat:
    size: int | None
    mtime_ns: int | None
    seen: bool


@dataclass(frozen=True)
class ScanEntry:
    rel_path: str
    size: int
    mtime_ns: int


@dataclass(frozen=True)
class PendingDocument:
    doc_id: int
    root_key: str
    root_path: str
    rel_path: str
    sha256: str | None
    chunk_count: int


@dataclass(frozen=True)
class ChunkInput:
    ordinal: int
    locator: str
    text: str


@dataclass(frozen=True)
class EmbeddableChunk:
    chunk_id: int
    text: str
    rel_path: str
    doc_id: int = 0


class VectorRow(NamedTuple):
    """Phase one of a search: what scoring needs, no chunk text or receipt."""

    chunk_id: int
    blob: bytes
    norm: float
    doc_id: int


@dataclass(frozen=True)
class ChunkRow:
    """Phase two: one ranked chunk's text, location and source receipt."""

    chunk_id: int
    text: str
    locator: str
    rel_path: str
    root_path: str
    source_hash: str | None = None
    extraction_json: str | None = None


def empty_root_counts() -> dict[str, Any]:
    return {"documents": 0, **dict.fromkeys(DOCUMENT_STATUSES, 0), "skipped_reasons": {}}


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _placeholders(count: int) -> str:
    return ",".join("?" for _ in range(count))


class CatalogStore:
    """Bounded SQLite catalog index; safe to share across worker threads."""

    def __init__(self, db_path: Path, *, read_only: bool = False) -> None:
        """Open (creating or migrating) the index; ``read_only`` opens an existing file only.

        A read-only store (the knowledge_search reader in the builtin tools
        subprocess) never creates, migrates or sets aside a file: the main
        sidecar owns the writer, and a reader must not race it.
        """
        self._db_path = Path(db_path)
        self._writer = sqlite_store.SqliteWriter()
        self._lock = self._writer.lock
        self._cache_token = new_store_token()
        self._closed = False
        if read_only:
            try:
                self._connection = self._open_read_only()
            except (sqlite3.Error, OSError) as error:
                raise CatalogStoreError(
                    CMP_CATALOG_INDEX_UNAVAILABLE,
                    f"catalog index unavailable ({type(error).__name__})",
                ) from error
            return
        try:
            self._connection = sqlite_store.open_with_recovery(
                self._db_path, self._open_and_migrate, logger=logger,
                message="semantic catalog index was unreadable and is rebuilt from scratch",
            )
        except (sqlite3.Error, OSError) as error:
            raise CatalogStoreError(
                CMP_CATALOG_INDEX_UNAVAILABLE, f"catalog index unavailable ({type(error).__name__})"
            ) from error

    # -- lifecycle -----------------------------------------------------------

    def _open_and_migrate(self) -> sqlite3.Connection:
        connection = sqlite3.connect(str(self._db_path), timeout=5.0, check_same_thread=False)
        try:
            sqlite_store.apply_connection_pragmas(connection)
            self._migrate(connection)
            sqlite_store.apply_wal_pragmas(connection)
        except BaseException:
            connection.close()
            raise
        return connection

    def _open_read_only(self) -> sqlite3.Connection:
        if not self._db_path.is_file():
            raise FileNotFoundError("catalog index not built yet")
        uri = f"{self._db_path.resolve().as_uri()}?mode=ro"
        connection = sqlite3.connect(uri, uri=True, timeout=5.0, check_same_thread=False)
        try:
            sqlite_store.apply_connection_pragmas(connection, foreign_keys=False)
            if sqlite_store.read_meta_schema_version(connection) != SEMANTIC_CATALOG_SCHEMA_VERSION:
                raise sqlite3.DatabaseError("catalog index schema mismatch")
        except BaseException:
            connection.close()
            raise
        return connection

    def _migrate(self, connection: sqlite3.Connection) -> None:
        version = sqlite_store.read_meta_schema_version(connection)
        if version > SEMANTIC_CATALOG_SCHEMA_VERSION:
            raise CatalogStoreError(
                CMP_CATALOG_INDEX_UNAVAILABLE, "catalog index schema is newer than this app"
            )
        connection.execute("BEGIN IMMEDIATE")
        try:
            if version == 1:
                # Derived cache only: keep admitted roots, invalidate text/vectors and
                # restart extraction so legacy mixed PDFs cannot retain complete status.
                connection.execute("ALTER TABLE documents ADD COLUMN extraction_json TEXT")
                connection.execute("DELETE FROM chunks")
                connection.execute(
                    "UPDATE documents SET status='pending', reason=NULL, sha256=NULL, seen_scan=0")
                connection.execute("UPDATE roots SET scan_complete_at=NULL")
            elif version == _LEGACY_LOCATOR_SCHEMA_VERSION:
                # Derived cache only: a multi-chunk document was chunked before overlap
                # locators covered the previous chunk's tail and before chunk-cap
                # truncation was recorded. Drop its chunks (vectors cascade) and receipt
                # and re-extract it; a single chunk has no overlap and stays.
                stale = "SELECT doc_id FROM chunks GROUP BY doc_id HAVING COUNT(*) > 1"
                connection.execute(
                    "UPDATE documents SET status='pending', reason=NULL, sha256=NULL,"
                    f" extraction_json=NULL WHERE doc_id IN ({stale})")
                connection.execute(f"DELETE FROM chunks WHERE doc_id IN ({stale})")
            elif version == _PROSE_CODE_SCHEMA_VERSION:
                # Derived cache only: a multi-chunk code file was chunked as prose. Re-chunk
                # it at definition boundaries (chunks and vectors dropped, receipt cleared);
                # a single chunk has no boundary to move, and non-code documents are unchanged.
                suffixes = sorted(CODE_SUFFIXES)
                is_code = " OR ".join("lower(rel_path) LIKE ?" for _ in suffixes)
                stale = (f"SELECT doc_id FROM documents WHERE ({is_code}) AND doc_id IN"
                         " (SELECT doc_id FROM chunks GROUP BY doc_id HAVING COUNT(*) > 1)")
                like = [f"%{suffix}" for suffix in suffixes]
                connection.execute(
                    "UPDATE documents SET status='pending', reason=NULL, sha256=NULL,"
                    f" extraction_json=NULL WHERE doc_id IN ({stale})", like)
                connection.execute(f"DELETE FROM chunks WHERE doc_id IN ({stale})", like)
            for statement in _SCHEMA:
                connection.execute(statement)
            connection.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)",
                (str(SEMANTIC_CATALOG_SCHEMA_VERSION),),
            )
            connection.commit()
        except BaseException:
            connection.rollback()
            raise

    def close(self) -> None:
        """Close the connection (idempotent) so the files can be moved or deleted."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
            self._connection.close()
            VECTOR_MATRIX_CACHE.drop_store(self._cache_token)

    @property
    def closed(self) -> bool:
        return self._closed

    def size_bytes(self) -> int:
        """Best-effort on-disk size of the index, including WAL/SHM files."""
        return sqlite_store.file_size_bytes(self._db_path)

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
        """Changes on any committed write, this process's or another's (the reader's view)."""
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

    # -- roots ---------------------------------------------------------------

    def roots(self) -> list[RootRow]:
        with self._lock:
            rows = self._connection.execute(
                "SELECT root_key, path, scan_complete_at FROM roots ORDER BY root_key"
            ).fetchall()
        return [RootRow(str(key), str(path), complete) for key, path, complete in rows]

    def add_root(self, root_key: str, path: str) -> bool:
        """Insert a root unless the root cap is reached; existing roots stay."""
        with self._write() as connection:
            if connection.execute(
                "SELECT 1 FROM roots WHERE root_key = ?", (root_key,)
            ).fetchone():
                connection.execute("UPDATE roots SET path = ? WHERE root_key = ?", (path, root_key))
                return True
            count = connection.execute("SELECT COUNT(*) FROM roots").fetchone()[0]
            if int(count) >= MAX_CATALOG_ROOTS:
                return False
            connection.execute(
                "INSERT INTO roots (root_key, path, scan_complete_at) VALUES (?, ?, NULL)",
                (root_key, path),
            )
            return True

    def delete_roots(self, root_keys: Iterable[str] | None) -> int:
        """Delete the given roots (all when ``None``) with their rows and scan state.

        Returns the number of documents removed by the cascade.
        """
        with self._write() as connection:
            if root_keys is None:
                documents = connection.execute("SELECT COUNT(*) FROM documents").fetchone()[0]
                connection.execute("DELETE FROM roots")
                return int(documents)
            keys = list(root_keys)
            if not keys:
                return 0
            marks = _placeholders(len(keys))
            documents = connection.execute(
                f"SELECT COUNT(*) FROM documents WHERE root_key IN ({marks})", keys
            ).fetchone()[0]
            connection.execute(f"DELETE FROM roots WHERE root_key IN ({marks})", keys)
            return int(documents)

    def begin_rescan(self, root_key: str) -> None:
        """Start a fresh scan cycle: forget which files the last scan saw."""
        with self._write() as connection:
            connection.execute(
                "UPDATE documents SET seen_scan = 0 WHERE root_key = ?", (root_key,)
            )
            connection.execute(
                "UPDATE roots SET scan_complete_at = NULL WHERE root_key = ?", (root_key,)
            )

    def complete_scan(self, root_key: str) -> int:
        """Close a scan cycle: drop documents it did not see; returns the purge count."""
        with self._write() as connection:
            purged = connection.execute(
                "DELETE FROM documents WHERE root_key = ? AND seen_scan = 0", (root_key,)
            ).rowcount
            connection.execute(
                "UPDATE roots SET scan_complete_at = ? WHERE root_key = ?", (_utc_now(), root_key)
            )
        return int(purged)

    # -- documents -----------------------------------------------------------

    def document_stats(self, root_key: str) -> dict[str, DocumentStat]:
        with self._lock:
            rows = self._connection.execute(
                "SELECT rel_path, size, mtime_ns, seen_scan FROM documents WHERE root_key = ?",
                (root_key,),
            ).fetchall()
        return {str(rel): DocumentStat(size, mtime, bool(seen)) for rel, size, mtime, seen in rows}

    def apply_scan(self, root_key: str, entries: Sequence[ScanEntry]) -> int:
        """Upsert scanned files (changed/new -> pending, all -> seen).

        Returns how many new files were dropped because the document cap is
        reached; they are retried by later scans once space exists.
        """
        dropped = 0
        now = _utc_now()
        with self._write() as connection:
            total = int(connection.execute("SELECT COUNT(*) FROM documents").fetchone()[0])
            capacity = (
                connection.execute("SELECT COUNT(*) FROM chunks").fetchone()[0] < MAX_CATALOG_CHUNKS
            )
            for entry in entries:
                row = connection.execute(
                    "SELECT doc_id, size, mtime_ns FROM documents"
                    " WHERE root_key = ? AND rel_path = ?",
                    (root_key, entry.rel_path),
                ).fetchone()
                if row is None:
                    if total >= MAX_CATALOG_DOCUMENTS:
                        dropped += 1
                        continue
                    connection.execute(
                        "INSERT INTO documents (root_key, rel_path, size, mtime_ns, status,"
                        " seen_scan, updated_at) VALUES (?, ?, ?, ?, 'pending', 1, ?)",
                        (root_key, entry.rel_path, entry.size, entry.mtime_ns, now),
                    )
                    total += 1
                elif (row[1], row[2]) != (entry.size, entry.mtime_ns):
                    connection.execute(
                        "UPDATE documents SET size = ?, mtime_ns = ?, status = 'pending',"
                        " reason = NULL, seen_scan = 1, updated_at = ? WHERE doc_id = ?",
                        (entry.size, entry.mtime_ns, now, row[0]),
                    )
                else:
                    # Retry embed failures, PDFs whose parser process did not start
                    # and, when space exists, cap skips once per scan cycle.
                    connection.execute(
                        "UPDATE documents SET seen_scan = 1,"
                        " status = CASE WHEN reason IN ('embed_failed', 'pdf_worker_unavailable')"
                        " OR (? AND status = 'skipped' AND reason = 'cap_reached')"
                        " THEN 'pending' ELSE status END,"
                        " reason = CASE WHEN reason IN ('embed_failed', 'pdf_worker_unavailable')"
                        " OR (? AND status = 'skipped' AND reason = 'cap_reached')"
                        " THEN NULL ELSE reason END WHERE doc_id = ?",
                        (capacity, capacity, row[0]),
                    )
        return dropped

    def pending_documents(self, limit: int) -> list[PendingDocument]:
        with self._lock:
            rows = self._connection.execute(
                """SELECT d.doc_id, d.root_key, r.path, d.rel_path, d.sha256,
                       (SELECT COUNT(*) FROM chunks c WHERE c.doc_id = d.doc_id)
                   FROM documents d JOIN roots r ON r.root_key = d.root_key
                   WHERE d.status = 'pending'
                   ORDER BY d.updated_at ASC, d.doc_id ASC LIMIT ?""",
                (int(limit),),
            ).fetchall()
        return [PendingDocument(*row) for row in rows]

    def mark_document(
        self, doc_id: int, status: str, reason: str | None, *, sha256: str | None = None,
        extraction: dict[str, Any] | None = None
    ) -> None:
        """Set a terminal status; non-indexed outcomes drop the document's chunks."""
        if status not in DOCUMENT_STATUSES:
            raise ValueError("unknown document status")
        with self._write() as connection:
            if status != "indexed":
                connection.execute("DELETE FROM chunks WHERE doc_id = ?", (doc_id,))
            connection.execute(
                "UPDATE documents SET status = ?, reason = ?, sha256 = COALESCE(?, sha256),"
                " extraction_json = CASE WHEN ? = 'embed_failed' THEN extraction_json ELSE ? END,"
                " updated_at = ? WHERE doc_id = ?",
                (status, reason, sha256, reason, json.dumps(extraction) if extraction else None,
                 _utc_now(), doc_id),
            )

    def replace_chunks(self, doc_id: int, chunks: Sequence[ChunkInput], sha256: str,
                       *, extraction: dict[str, Any] | None = None) -> bool:
        """Swap a document's chunks (vectors cascade); False when the chunk cap is hit."""
        with self._write() as connection:
            connection.execute("DELETE FROM chunks WHERE doc_id = ?", (doc_id,))
            total = int(connection.execute("SELECT COUNT(*) FROM chunks").fetchone()[0])
            if total + len(chunks) > MAX_CATALOG_CHUNKS:
                status, reason = "skipped", "cap_reached"
            else:
                connection.executemany(
                    "INSERT INTO chunks (doc_id, ordinal, locator, text) VALUES (?, ?, ?, ?)",
                    [(doc_id, c.ordinal, c.locator, c.text) for c in chunks],
                )
                status, reason = "indexed", None
            connection.execute(
                "UPDATE documents SET status = ?, reason = ?, sha256 = ?,"
                " extraction_json = ?, updated_at = ?"
                " WHERE doc_id = ?",
                (status, reason, sha256, json.dumps(extraction) if extraction else None,
                 _utc_now(), doc_id),
            )
        return status == "indexed"

    def incomplete_sources(self, root_keys: Sequence[str]) -> list[tuple[str, str, str]]:
        """Bounded catalog rows; the caller applies scope before its output cap.

        Besides incomplete extraction, a source whose searchable coverage is
        incomplete is listed even when its native text extracted completely:
        chunk-cap truncation (``index_truncation`` in the receipt) and an
        embedding failure (reported as ``index_failure`` beside the receipt).
        """
        if not root_keys:
            return []
        with self._lock:
            return self._connection.execute(
                "SELECT r.path,d.rel_path,CASE WHEN d.status='failed' AND d.reason='embed_failed' "
                "THEN json_set(d.extraction_json,'$.index_failure',d.reason) "
                "ELSE d.extraction_json END FROM documents d "
                "JOIN roots r ON r.root_key=d.root_key "
                f"WHERE d.root_key IN ({_placeholders(len(root_keys))}) "
                "AND d.status != 'pending' AND d.extraction_json IS NOT NULL "
                "AND (json_extract(d.extraction_json,'$.status') != 'complete' "
                "OR json_extract(d.extraction_json,'$.index_truncation') IS NOT NULL "
                "OR (d.status='failed' AND d.reason='embed_failed')) "
                "ORDER BY d.rel_path LIMIT ?", (*root_keys, MAX_CATALOG_DOCUMENTS),
            ).fetchall()

    # -- vectors -------------------------------------------------------------

    def chunks_missing_vectors(self, model_key: str, limit: int) -> list[EmbeddableChunk]:
        with self._lock:
            rows = self._connection.execute(
                """SELECT c.chunk_id, c.text, d.rel_path, c.doc_id FROM chunks c
                   JOIN documents d ON d.doc_id = c.doc_id
                   WHERE NOT EXISTS (SELECT 1 FROM vectors v
                                     WHERE v.chunk_id = c.chunk_id AND v.model_key = ?)
                   ORDER BY c.chunk_id ASC LIMIT ?""",
                (model_key, int(limit)),
            ).fetchall()
        return [
            EmbeddableChunk(int(cid), str(text), str(rel), int(doc_id))
            for cid, text, rel, doc_id in rows
        ]

    def count_missing_vectors(self, model_key: str) -> int:
        return self._scalar(
            """SELECT COUNT(*) FROM chunks c WHERE NOT EXISTS (
                   SELECT 1 FROM vectors v WHERE v.chunk_id = c.chunk_id AND v.model_key = ?)""",
            (model_key,),
        )

    def store_vectors(self, model_key: str, rows: Sequence[tuple[int, list[float]]]) -> int:
        """Persist normalized vectors; chunks replaced meanwhile are skipped."""
        stored = 0
        with self._write() as connection:
            for chunk_id, vector in rows:
                blob, dim, norm = pack_vector(vector)
                stored += connection.execute(
                    "INSERT OR REPLACE INTO vectors (chunk_id, model_key, dim, norm, blob)"
                    " SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM chunks WHERE chunk_id = ?)",
                    (chunk_id, model_key, dim, norm, blob, chunk_id),
                ).rowcount
        return stored

    def drop_other_models(self, model_key: str) -> int:
        with self._write() as connection:
            return int(
                connection.execute(
                    "DELETE FROM vectors WHERE model_key != ?", (model_key,)
                ).rowcount
            )

    def vector_rows(
        self,
        model_key: str,
        root_keys: Sequence[str],
        *,
        dim: int,
        cap: int,
        expired: Callable[[], bool],
    ) -> tuple[list[VectorRow], bool]:
        """Newest-first vectors for ``model_key`` within ``root_keys`` (no chunk text).

        Returns ``(rows, partial)``; partial when the scan cap or the deadline
        stopped the read before every candidate row was fetched. Chunks and
        documents are joined only to filter by root; ``chunk_rows`` hydrates
        the ranked winners.
        """
        rows: list[VectorRow] = []
        partial = self.scan_vectors(model_key, root_keys, dim=dim, cap=cap, expired=expired,
                                    sink=rows.extend)
        return rows, partial

    def scan_vectors(  # noqa: PLR0913 - vector_rows' scope plus the page hooks.
        self,
        model_key: str,
        root_keys: Sequence[str],
        *,
        dim: int,
        cap: int,
        expired: Callable[[], bool],
        sink: Callable[[list[VectorRow]], object],
        size: Callable[[int], object] | None = None,
    ) -> bool:
        """``vector_rows`` a page at a time: ``sink`` gets each page, at most ``cap`` rows in all.

        ``size``, when given, first gets the bounded count of rows the read can
        deliver (at most ``cap``), so a caller can preallocate. Returns whether the
        cap or the deadline stopped the read before every candidate row was fetched.
        """
        if not root_keys:
            return False
        scope = f"""FROM vectors v JOIN chunks c ON c.chunk_id = v.chunk_id
                  JOIN documents d ON d.doc_id = c.doc_id
                  WHERE v.model_key = ? AND v.dim = ?
                    AND d.root_key IN ({_placeholders(len(root_keys))})"""
        params = (model_key, dim, *root_keys, cap + 1)
        # One snapshot: a commit from another connection between the count and
        # the read would otherwise make the preallocated arrays the wrong size.
        with self._lock, sqlite_store.read_snapshot(self._connection):
            if size is not None:
                (count,) = self._connection.execute(
                    f"SELECT COUNT(*) FROM (SELECT 1 {scope} LIMIT ?)", params).fetchone()
                size(min(count, cap))
            cursor = self._connection.execute(
                f"SELECT v.chunk_id, v.blob, v.norm, c.doc_id {scope}"
                " ORDER BY v.chunk_id DESC LIMIT ?", params)
            delivered = 0
            try:
                while True:
                    if expired():
                        return True
                    page = cursor.fetchmany(_VECTOR_FETCH_PAGE)
                    if not page:
                        return False
                    over = delivered + len(page) > cap
                    if over:
                        page = page[:cap - delivered]
                    if page:
                        sink([VectorRow(*row) for row in page])
                    delivered += len(page)
                    if over:
                        return True
            finally:
                cursor.close()

    def document_paths(self, root_keys: Sequence[str]) -> dict[int, tuple[str, str]]:
        """``doc_id -> (root path, rel path)`` within ``root_keys`` (document cap bound)."""
        if not root_keys:
            return {}
        with self._lock:
            rows = self._connection.execute(
                "SELECT d.doc_id, r.path, d.rel_path FROM documents d"
                " JOIN roots r ON r.root_key = d.root_key"
                f" WHERE d.root_key IN ({_placeholders(len(root_keys))}) LIMIT ?",
                (*root_keys, MAX_CATALOG_DOCUMENTS),
            ).fetchall()
        return {int(doc_id): (str(root), str(rel)) for doc_id, root, rel in rows}

    def chunk_rows(self, chunk_ids: Sequence[int]) -> dict[int, ChunkRow]:
        """Text, locator, paths and receipt of ``chunk_ids``; a chunk replaced since is absent."""
        ids = list(dict.fromkeys(int(chunk_id) for chunk_id in chunk_ids))
        if not ids:
            return {}
        with self._lock:
            rows = self._connection.execute(
                "SELECT c.chunk_id, c.text, c.locator, d.rel_path, r.path, d.sha256,"
                " d.extraction_json FROM chunks c JOIN documents d ON d.doc_id = c.doc_id"
                " JOIN roots r ON r.root_key = d.root_key"
                f" WHERE c.chunk_id IN ({_placeholders(len(ids))})",
                ids,
            ).fetchall()
        return {int(row[0]): ChunkRow(*row) for row in rows}

    # -- status --------------------------------------------------------------

    def counts(self, model_key: str) -> dict[str, int]:
        with self._lock:
            by_status = dict(
                self._connection.execute(
                    "SELECT status, COUNT(*) FROM documents GROUP BY status"
                ).fetchall()
            )
        counts = {status: int(by_status.get(status, 0)) for status in DOCUMENT_STATUSES}
        counts["roots"] = self._scalar("SELECT COUNT(*) FROM roots")
        counts["documents"] = sum(int(value) for value in by_status.values())
        counts["chunks"] = self._scalar("SELECT COUNT(*) FROM chunks")
        counts["embedded"] = self._scalar(
            "SELECT COUNT(*) FROM vectors WHERE model_key = ?", (model_key,)
        )
        return counts

    def root_counts(self, model_key: str | None = None) -> dict[str, dict[str, Any]]:
        """Per-root document counts; ``unsupported_type`` skips are not counted.

        With ``model_key``, an extracted document whose chunks are not all
        embedded for that model still counts as pending, so a folder reads as
        done only once it is searchable by meaning.
        """
        with self._lock:
            rows = self._connection.execute(
                """SELECT root_key, status, reason, COUNT(*) FROM documents
                   WHERE NOT (status = 'skipped' AND reason IS 'unsupported_type')
                   GROUP BY root_key, status, reason"""
            ).fetchall()
            unembedded = (
                self._connection.execute(
                    """SELECT d.root_key, COUNT(DISTINCT d.doc_id) FROM documents d
                       JOIN chunks c ON c.doc_id = d.doc_id
                       LEFT JOIN vectors v ON v.chunk_id = c.chunk_id AND v.model_key = ?
                       WHERE d.status = 'indexed' AND v.chunk_id IS NULL
                       GROUP BY d.root_key""",
                    (model_key,),
                ).fetchall()
                if model_key is not None
                else []
            )
        result: dict[str, dict[str, Any]] = {}
        for root_key, status, reason, documents in rows:
            entry = result.setdefault(str(root_key), empty_root_counts())
            entry[str(status)] += int(documents)
            entry["documents"] += int(documents)
            if status == "skipped" and reason:
                reasons = entry["skipped_reasons"]
                reasons[str(reason)] = reasons.get(str(reason), 0) + int(documents)
        for root_key, waiting in unembedded:
            root_entry = result.get(str(root_key))
            if root_entry is not None:
                moved = min(int(waiting), root_entry["indexed"])
                root_entry["indexed"] -= moved
                root_entry["pending"] += moved
        return result

    def model_keys(self) -> dict[str, int]:
        with self._lock:
            rows = self._connection.execute(
                "SELECT model_key, COUNT(*) FROM vectors GROUP BY model_key"
            ).fetchall()
        return {str(key): int(count) for key, count in rows}

    def count_skipped_for_cap(self) -> int:
        return self._scalar(
            "SELECT COUNT(*) FROM documents WHERE status = 'skipped' AND reason = 'cap_reached'"
        )
