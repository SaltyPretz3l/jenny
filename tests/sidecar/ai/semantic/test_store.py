from __future__ import annotations

import sqlite3
from contextlib import closing
from pathlib import Path

import pytest

import sidecar.ai.semantic.store as store_module
from sidecar.ai.error_codes import CMP_CATALOG_INDEX_UNAVAILABLE
from sidecar.ai.semantic.store import (
    SEMANTIC_CATALOG_SCHEMA_VERSION,
    CatalogStore,
    CatalogStoreError,
    ChunkInput,
    ScanEntry,
)


def test_schema_version_wal_and_foreign_keys(tmp_path: Path) -> None:
    store = CatalogStore(tmp_path / "c.db")
    try:
        assert store.schema_version == SEMANTIC_CATALOG_SCHEMA_VERSION
        connection = store._connection
        assert connection.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
        assert connection.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    finally:
        store.close()


def test_newer_schema_is_refused(tmp_path: Path) -> None:
    path = tmp_path / "c.db"
    CatalogStore(path).close()
    with closing(sqlite3.connect(path)) as connection:
        connection.execute("UPDATE meta SET value = '99' WHERE key = 'schema_version'")
        connection.commit()

    with pytest.raises(CatalogStoreError) as error:
        CatalogStore(path)

    assert error.value.code == CMP_CATALOG_INDEX_UNAVAILABLE
    assert path.exists()  # never set aside: it may belong to a newer app
    assert not list(tmp_path.glob("c.db.corrupt-*"))


def test_corrupt_file_is_set_aside_and_rebuilt(tmp_path: Path) -> None:
    path = tmp_path / "c.db"
    path.write_bytes(b"this is not a sqlite database at all" * 100)

    store = CatalogStore(path)
    try:
        assert store.schema_version == SEMANTIC_CATALOG_SCHEMA_VERSION
        aside = list(tmp_path.glob("c.db.corrupt-*"))
        assert len(aside) == 1
        assert aside[0].read_bytes().startswith(b"this is not")
    finally:
        store.close()


def test_root_delete_cascades_to_documents_chunks_and_vectors(tmp_path: Path) -> None:
    store = CatalogStore(tmp_path / "c.db")
    try:
        assert store.add_root("k", "/r")
        store.apply_scan("k", [ScanEntry("a.md", 1, 1)])
        doc = store.pending_documents(5)[0]
        assert store.replace_chunks(doc.doc_id, [ChunkInput(0, "L1-1", "hello")], "sha")
        chunk = store.chunks_missing_vectors("m", 5)[0]
        assert store.store_vectors("m", [(chunk.chunk_id, [1.0, 0.0])]) == 1

        assert store.delete_roots(["k"]) == 1

        counts = store.counts("m")
        assert (counts["documents"], counts["chunks"], counts["embedded"]) == (0, 0, 0)
        assert store._connection.execute("SELECT COUNT(*) FROM vectors").fetchone()[0] == 0
    finally:
        store.close()


def test_root_cap_stops_additions(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(store_module, "MAX_CATALOG_ROOTS", 1)
    store = CatalogStore(tmp_path / "c.db")
    try:
        assert store.add_root("a", "/a") is True
        assert store.add_root("b", "/b") is False
        assert store.add_root("a", "/a2") is True  # existing roots stay updatable
    finally:
        store.close()


def test_close_is_idempotent_and_releases_the_file(tmp_path: Path) -> None:
    path = tmp_path / "c.db"
    store = CatalogStore(path)
    store.close()
    store.close()

    assert store.closed
    path.rename(tmp_path / "moved.db")


def test_version_3_code_documents_with_several_chunks_are_rechunked(tmp_path: Path) -> None:
    path = tmp_path / "c.db"
    store = CatalogStore(path)
    try:
        assert store.add_root("k", "/r")
        store.apply_scan("k", [ScanEntry("big.PY", 1, 1), ScanEntry("small.py", 1, 1),
                               ScanEntry("notes.md", 1, 1)])
        for doc in store.pending_documents(5):
            count = 1 if doc.rel_path == "small.py" else 2
            chunks = [ChunkInput(n, f"L{n + 1}-{n + 1}", f"text {n}") for n in range(count)]
            assert store.replace_chunks(doc.doc_id, chunks, "sha", extraction={"kind": "text"})
    finally:
        store.close()
    with closing(sqlite3.connect(path)) as connection:
        connection.execute("UPDATE meta SET value = '3' WHERE key = 'schema_version'")
        connection.commit()

    store = CatalogStore(path)
    try:
        assert store.schema_version == SEMANTIC_CATALOG_SCHEMA_VERSION == 4
        rows = store._connection.execute(
            "SELECT d.rel_path, d.status, d.sha256, d.extraction_json, COUNT(c.chunk_id)"
            " FROM documents d LEFT JOIN chunks c ON c.doc_id = d.doc_id"
            " GROUP BY d.doc_id ORDER BY d.rel_path").fetchall()
        by_path = {row[0]: row[1:] for row in rows}
        assert by_path["big.PY"] == ("pending", None, None, 0)
        assert by_path["small.py"][0] == "indexed" and by_path["small.py"][3] == 1
        assert by_path["notes.md"][0] == "indexed" and by_path["notes.md"][3] == 2
    finally:
        store.close()


# Row 236 W2.4: every public mutating method bumps write_revision (vector matrix cache upkeep).
_CATALOG_READERS = {
    "cache_token", "chunk_rows", "chunks_missing_vectors", "close", "closed",
    "count_missing_vectors", "count_skipped_for_cap", "counts", "document_paths",
    "document_stats", "incomplete_sources", "model_keys", "pending_documents", "revision_key",
    "root_counts", "roots", "scan_vectors", "schema_version", "size_bytes", "vector_rows",
    "write_revision",
}


def _catalog_writers(store: CatalogStore, root: Path) -> dict[str, object]:
    key = str(root)

    def document_id() -> int:
        return store.pending_documents(1)[0].doc_id if store.pending_documents(1) else 1

    return {
        "add_root": lambda: store.add_root(key, key),
        "apply_scan": lambda: store.apply_scan(key, [ScanEntry("b.md", 1, 1)]),
        "replace_chunks": lambda: store.replace_chunks(
            document_id(), [ChunkInput(0, "L1-1", "text")], "sha"),
        "store_vectors": lambda: store.store_vectors(
            "m", [(chunk.chunk_id, [1.0, 0.0]) for chunk in store.chunks_missing_vectors("m", 4)]),
        "drop_other_models": lambda: store.drop_other_models("other"),
        "mark_document": lambda: store.mark_document(document_id(), "failed", "x"),
        "begin_rescan": lambda: store.begin_rescan(key),
        "complete_scan": lambda: store.complete_scan(key),
        "delete_roots": lambda: store.delete_roots([key]),
    }


def test_every_mutating_method_bumps_the_write_revision(tmp_path: Path) -> None:
    store = CatalogStore(tmp_path / "c.db")
    try:
        writers = _catalog_writers(store, tmp_path / "root")
        public = {name for name in dir(CatalogStore) if not name.startswith("_")}
        assert public - _CATALOG_READERS == set(writers), "classify each new public method"
        store.add_root(str(tmp_path / "root"), str(tmp_path / "root"))
        store.apply_scan(str(tmp_path / "root"), [ScanEntry("a.md", 1, 1)])
        for name, write in writers.items():
            before = store.write_revision
            write()  # type: ignore[operator]
            assert store.write_revision > before, f"{name} returned without a revision bump"
        before = store.revision_key()
        with closing(sqlite3.connect(tmp_path / "c.db")) as other:
            other.execute("INSERT INTO meta (key, value) VALUES ('probe', '1')")
            other.commit()
        assert store.revision_key() != before, "another connection's commit changes the key"
    finally:
        store.close()


def test_vector_scan_is_ids_blobs_and_norms_and_hydration_reads_the_winners(tmp_path: Path) -> None:
    store = CatalogStore(tmp_path / "c.db")
    try:
        root = str(tmp_path)
        store.add_root(root, root)
        store.apply_scan(root, [ScanEntry("a.md", 1, 1)])
        doc_id = store.pending_documents(1)[0].doc_id
        store.replace_chunks(doc_id, [ChunkInput(0, "L1-1", "alpha"), ChunkInput(1, "L2-2", "beta")],
                             "sha-a", extraction={"status": "complete"})
        chunks = store.chunks_missing_vectors("m", 4)
        store.store_vectors("m", [(chunk.chunk_id, [1.0, 0.5]) for chunk in chunks])

        rows, partial = store.vector_rows("m", [root], dim=2, cap=10, expired=lambda: False)
        assert partial is False
        assert [tuple(row)[0::3] for row in rows] == [(chunks[1].chunk_id, doc_id),
                                                       (chunks[0].chunk_id, doc_id)]
        assert store.document_paths([root]) == {doc_id: (root, "a.md")}
        hydrated = store.chunk_rows([chunks[1].chunk_id, 999_999])
        assert list(hydrated) == [chunks[1].chunk_id]
        row = hydrated[chunks[1].chunk_id]
        assert (row.text, row.locator, row.rel_path, row.root_path, row.source_hash) == (
            "beta", "L2-2", "a.md", root, "sha-a")
        assert row.extraction_json == '{"status": "complete"}'
    finally:
        store.close()
