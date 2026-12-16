"""Catalog ranking: shared float32 scoring, two-phase hydration and the vector matrix cache."""

# new-test-file: test_catalog.py is past 600 lines; ranking parity and hydration are one surface.

from __future__ import annotations

import os
import random
import sqlite3
from collections.abc import Iterator, Sequence
from contextlib import closing
from pathlib import Path

import pytest

import sidecar.ai.semantic.store as store_module
import sidecar.ai.semantic.vectors as vectors_module
from sidecar.ai.semantic.catalog import SemanticCatalog
from sidecar.ai.semantic.evidence import root_key_for
from sidecar.ai.semantic.store import CatalogStore, ChunkInput, ScanEntry
from tests.sidecar.ai.semantic.fakes import FakeClock

DIM = 24
DOCUMENTS = 40
CHUNKS_PER_DOCUMENT = 8
MODEL = "model-a"


def _gaussian(rng: random.Random) -> list[float]:
    return [rng.gauss(0.0, 1.0) for _ in range(DIM)]


class _FixedProvider:
    """Answers every query with one seeded vector."""

    def __init__(self, vector: list[float]) -> None:
        self.vector = vector

    def embed_many(self, texts: Sequence[str], *, timeout_seconds: float) -> list[list[float]]:
        return [list(self.vector) for _ in texts]


def _seed_store(store: CatalogStore, root: Path) -> list[float]:
    """40 documents x 8 chunks with seeded vectors (some duplicated, for ties); the query."""
    rng = random.Random(236)
    key = root_key_for(str(root))
    store.add_root(key, os.path.realpath(root))
    store.apply_scan(
        key, [ScanEntry(f"doc{index:02d}.md", 10, index) for index in range(DOCUMENTS)]
    )
    for document in store.pending_documents(DOCUMENTS):
        chunks = [
            ChunkInput(
                ordinal, f"L{ordinal + 1}-{ordinal + 1}", f"{document.rel_path} part {ordinal}"
            )
            for ordinal in range(CHUNKS_PER_DOCUMENT)
        ]
        assert store.replace_chunks(document.doc_id, chunks, f"sha-{document.rel_path}")
    pending = store.chunks_missing_vectors(MODEL, DOCUMENTS * CHUNKS_PER_DOCUMENT)
    vectors: list[tuple[int, list[float]]] = []
    for position, chunk in enumerate(pending):
        tie = position % 37 == 36 or position == 101  # 101 ties the top hit (chunk-id order)
        vector = vectors[-1][1] if tie else _gaussian(rng)
        vectors.append((chunk.chunk_id, vector))
    store.store_vectors(MODEL, vectors)
    anchor = vectors[100][1]
    return [value + 0.6 * noise for value, noise in zip(anchor, _gaussian(rng), strict=True)]


@pytest.fixture
def seeded(tmp_path: Path) -> Iterator[tuple[SemanticCatalog, CatalogStore, Path]]:
    root = tmp_path / "root"
    root.mkdir()
    store = CatalogStore(tmp_path / "catalog.db")
    query = _seed_store(store, root)
    catalog = SemanticCatalog(
        store,
        _FixedProvider(query),
        model_key=MODEL,
        query_template="{text}",
        document_template="{text}",
        dims=0,
        clock=FakeClock(),
    )
    yield catalog, store, root
    store.close()


@pytest.fixture
def no_numpy(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(vectors_module, "load_numpy", lambda: None)


def _even_documents(_root: str, rel_path: str) -> bool:
    return int(rel_path[3:5]) % 2 == 0


def _hits(catalog: SemanticCatalog, root: Path, **kwargs: object) -> list[tuple[str, str, float]]:
    found = catalog.search("q", root_paths=[str(root)], limit=20, **kwargs)  # type: ignore[arg-type]
    assert found.reason is None and found.partial is False
    return [(hit.rel_path, hit.locator, hit.score) for hit in found.hits]


# Captured from the pre-change implementation (float64 matrix / fsum loop) on this fixture.
EXPECTED_ALL: list[tuple[str, str, float]] = [
    ("doc12.md", "L6-6", 0.855883),
    ("doc12.md", "L5-5", 0.855883),
    ("doc31.md", "L5-5", 0.523878),
    ("doc22.md", "L7-7", 0.522563),
    ("doc03.md", "L6-6", 0.509479),
    ("doc27.md", "L8-8", 0.500269),
    ("doc37.md", "L1-1", 0.483336),
    ("doc09.md", "L8-8", 0.454834),
    ("doc16.md", "L3-3", 0.426578),
    ("doc30.md", "L7-7", 0.419527),
    ("doc33.md", "L8-8", 0.418233),
    ("doc18.md", "L2-2", 0.410752),
    ("doc01.md", "L5-5", 0.403439),
    ("doc07.md", "L2-2", 0.355034),
    ("doc16.md", "L6-6", 0.348354),
    ("doc32.md", "L8-8", 0.327596),
    ("doc23.md", "L3-3", 0.323245),
    ("doc01.md", "L7-7", 0.320469),
    ("doc04.md", "L1-1", 0.319445),
    ("doc37.md", "L2-2", 0.316246),
]
EXPECTED_EVEN: list[tuple[str, str, float]] = [
    ("doc12.md", "L6-6", 0.855883),
    ("doc12.md", "L5-5", 0.855883),
    ("doc22.md", "L7-7", 0.522563),
    ("doc16.md", "L3-3", 0.426578),
    ("doc30.md", "L7-7", 0.419527),
    ("doc18.md", "L2-2", 0.410752),
    ("doc16.md", "L6-6", 0.348354),
    ("doc32.md", "L8-8", 0.327596),
    ("doc04.md", "L1-1", 0.319445),
    ("doc36.md", "L5-5", 0.30615),
    ("doc08.md", "L2-2", 0.298403),
    ("doc28.md", "L4-4", 0.295668),
    ("doc20.md", "L3-3", 0.292375),
    ("doc08.md", "L7-7", 0.282844),
    ("doc28.md", "L7-7", 0.275364),
    ("doc10.md", "L5-5", 0.260962),
    ("doc16.md", "L4-4", 0.25779),
    ("doc36.md", "L8-8", 0.254846),
    ("doc36.md", "L7-7", 0.254846),
    ("doc18.md", "L1-1", 0.253734),
]


def test_ranking_matches_the_pre_change_scores(seeded) -> None:
    catalog, _store, root = seeded
    assert _hits(catalog, root) == EXPECTED_ALL
    assert _hits(catalog, root, accept=_even_documents) == EXPECTED_EVEN


def test_ranking_without_numpy_matches_the_pre_change_scores(seeded, no_numpy) -> None:
    catalog, _store, root = seeded
    assert _hits(catalog, root) == EXPECTED_ALL
    assert _hits(catalog, root, accept=_even_documents) == EXPECTED_EVEN


@pytest.mark.parametrize(("cap", "pages", "partial"), [
    (1_000, [100, 100, 100, 20], False),
    (320, [100, 100, 100, 20], False),
    (250, [100, 100, 50], True),
    (200, [100, 100], True),
])
def test_a_vector_scan_counts_first_then_feeds_capped_pages(
    seeded, monkeypatch, cap: int, pages: list[int], partial: bool
) -> None:
    _catalog, store, root = seeded
    monkeypatch.setattr(store_module, "_VECTOR_FETCH_PAGE", 100)
    seen: list[object] = []
    cut = store.scan_vectors(
        MODEL, [root_key_for(str(root))], dim=DIM, cap=cap, expired=lambda: False,
        sink=lambda page: seen.append(len(page)), size=lambda count: seen.append(("size", count)),
    )
    assert cut is partial
    assert seen == [("size", min(cap, DOCUMENTS * CHUNKS_PER_DOCUMENT)), *pages]
    rows, rows_partial = store.vector_rows(
        MODEL, [root_key_for(str(root))], dim=DIM, cap=cap, expired=lambda: False)
    assert rows_partial is partial and len(rows) == sum(pages)


def test_a_commit_between_the_count_and_the_read_cannot_change_the_rows(seeded) -> None:
    _catalog, store, root = seeded
    delivered: list[int] = []

    def delete_some(count: int) -> None:  # another connection commits right after the count
        delivered.append(count)
        with closing(sqlite3.connect(store._db_path, timeout=5.0)) as other:
            other.execute("DELETE FROM vectors WHERE chunk_id IN (SELECT chunk_id FROM vectors LIMIT 10)")
            other.commit()

    cut = store.scan_vectors(MODEL, [root_key_for(str(root))], dim=DIM, cap=1_000,
                             expired=lambda: False, sink=lambda page: delivered.append(len(page)),
                             size=delete_some)
    assert cut is False
    assert delivered == [DOCUMENTS * CHUNKS_PER_DOCUMENT, DOCUMENTS * CHUNKS_PER_DOCUMENT]
    rows, _partial = store.vector_rows(MODEL, [root_key_for(str(root))], dim=DIM, cap=1_000,
                                       expired=lambda: False)
    assert len(rows) == DOCUMENTS * CHUNKS_PER_DOCUMENT - 10, "the next read sees the commit"


def test_vector_rows_scan_carries_no_chunk_text(seeded) -> None:
    _catalog, store, root = seeded
    rows, partial = store.vector_rows(
        MODEL, [root_key_for(str(root))], dim=DIM, cap=1_000, expired=lambda: False
    )
    assert partial is False and len(rows) == DOCUMENTS * CHUNKS_PER_DOCUMENT
    assert not any(hasattr(row, field) for row in rows for field in ("text", "extraction_json"))


class _Spy:
    """Counts calls to one store method and records their first argument."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch, store: CatalogStore, name: str) -> None:
        self.calls: list[object] = []
        real = getattr(store, name)

        def spy(*args: object, **kwargs: object) -> object:
            self.calls.append(args[0] if args else None)
            return real(*args, **kwargs)

        monkeypatch.setattr(store, name, spy)


@pytest.fixture
def cache_on() -> Iterator[None]:
    vectors_module.VECTOR_MATRIX_CACHE.configure(enabled=True)
    yield
    vectors_module.VECTOR_MATRIX_CACHE.configure(enabled=True)


def test_hydration_reads_only_the_winning_chunks(seeded, monkeypatch, cache_on) -> None:
    catalog, store, root = seeded
    chunk_rows = _Spy(monkeypatch, store, "chunk_rows")
    assert _hits(catalog, root) == EXPECTED_ALL
    assert len(chunk_rows.calls) == 1
    assert len(chunk_rows.calls[0]) <= 64  # one page of ranked ids, not the 320 scanned


def test_a_warm_search_reuses_the_float32_matrix_until_a_write(seeded, monkeypatch, cache_on):
    catalog, store, root = seeded
    vector_rows = _Spy(monkeypatch, store, "scan_vectors")
    assert _hits(catalog, root) == EXPECTED_ALL
    assert _hits(catalog, root, accept=_even_documents) == EXPECTED_EVEN
    assert len(vector_rows.calls) == 1, "the second search scored the cached matrix"
    key = (store.cache_token, MODEL, DIM, (root_key_for(str(root)),), store.revision_key())
    cached = vectors_module.VECTOR_MATRIX_CACHE.get(key)
    assert cached is not None and str(cached.matrix.dtype) == "float32"

    store.add_root(root_key_for(str(root)), os.path.realpath(root))  # any write moves it
    assert vectors_module.VECTOR_MATRIX_CACHE.get(key) is None
    assert _hits(catalog, root) == EXPECTED_ALL
    assert len(vector_rows.calls) == 2


def test_the_cache_flag_off_scores_straight_from_sqlite(seeded, monkeypatch, cache_on) -> None:
    catalog, store, root = seeded
    vectors_module.configure_vector_matrix_cache({"vector_matrix_cache": False})
    vector_rows = _Spy(monkeypatch, store, "scan_vectors")
    assert _hits(catalog, root) == EXPECTED_ALL
    assert _hits(catalog, root, accept=_even_documents) == EXPECTED_EVEN
    assert len(vector_rows.calls) == 2
    assert vectors_module.VECTOR_MATRIX_CACHE.total_bytes == 0


def test_a_deadline_cut_read_is_scored_but_never_cached(seeded, monkeypatch, cache_on) -> None:
    catalog, store, root = seeded
    real = store.scan_vectors

    def cut_short(*args: object, sink, **kwargs: object) -> bool:
        rows: list = []
        real(*args, sink=rows.extend, **kwargs)  # kwargs carry size=: room is reserved for every row
        sink(rows[:10])
        return True

    monkeypatch.setattr(store, "scan_vectors", cut_short)
    found = catalog.search("q", root_paths=[str(root)], limit=5)
    assert found.partial is True and len(found.hits) == 5
    key = (store.cache_token, MODEL, DIM, (root_key_for(str(root)),), store.revision_key())
    assert vectors_module.VECTOR_MATRIX_CACHE.get(key) is None
