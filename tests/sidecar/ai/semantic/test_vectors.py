from __future__ import annotations

import math

import pytest

import sidecar.ai.memory.embedding as embedding_module
from sidecar.ai.semantic import vectors


def test_pack_unpack_round_trip_keeps_float32_and_norm() -> None:
    blob, dim, norm = vectors.pack_vector([3.0, 4.0])

    assert dim == 2 and norm == pytest.approx(5.0)
    assert list(vectors.unpack_vector(blob) or []) == [3.0, 4.0]
    assert vectors.unpack_vector(b"abc") is None
    assert vectors.unpack_vector("not bytes") is None


def test_validate_vector_rejects_bad_values() -> None:
    assert vectors.validate_vector([1, 2.5]) == [1.0, 2.5]
    for bad in ([], [True], [math.nan], ["1"], [0.0] * (vectors.MAX_EMBEDDING_DIM + 1), "x"):
        with pytest.raises(ValueError):
            vectors.validate_vector(bad)


def test_truncate_and_normalize_applies_matryoshka_dims() -> None:
    assert vectors.truncate_and_normalize([3.0, 4.0, 12.0], 2) == pytest.approx([0.6, 0.8])
    full = vectors.truncate_and_normalize([3.0, 4.0, 12.0], 0)
    assert full == pytest.approx([3 / 13, 4 / 13, 12 / 13])
    assert vectors.truncate_and_normalize([3.0, 4.0], 8) == pytest.approx([0.6, 0.8])
    with pytest.raises(ValueError):
        vectors.truncate_and_normalize([0.0, 0.0, 1.0], 2)
    with pytest.raises(ValueError):
        vectors.truncate_and_normalize([1.0], -1)


def test_memory_embedding_keeps_its_historical_names() -> None:
    assert embedding_module._pack_vector is vectors.pack_vector
    assert embedding_module._validate_vector is vectors.validate_vector
    assert embedding_module._unpack_vector is vectors.unpack_vector
    assert embedding_module.MAX_EMBEDDING_DIM == vectors.MAX_EMBEDDING_DIM


# -- row 236 W2.4: the shared cosine engine and the matrix cache ------------------------------


def _rows(*embeddings: list[float]) -> list[tuple[int, bytes, float]]:
    rows = []
    for key, values in enumerate(embeddings, start=1):
        blob, _dim, norm = vectors.pack_vector(values)
        rows.append((key, blob, norm))
    return rows


@pytest.fixture
def no_numpy(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(vectors, "load_numpy", lambda: None)


def test_score_cosine_batch_returns_raw_finite_pairs_in_scan_order() -> None:
    rows = _rows([1.0, 0.0], [0.0, 1.0], [1.0, 1.0])
    rows.append((9, b"bad", 1.0))  # wrong width: skipped
    rows.append((10, rows[0][1], 0.0))  # zero norm: skipped
    scores, cut = vectors.score_cosine_batch([2.0, 0.0], rows, expired=None)
    assert cut is False
    assert [key for _score, key in scores] == [1, 2, 3]
    assert [round(score, 6) for score, _key in scores] == [1.0, 0.0, 0.707107]
    assert vectors.score_cosine_batch([0.0, 0.0], rows, expired=None) == ([], False)


def test_score_cosine_batch_without_numpy_matches_and_stops_at_the_deadline(no_numpy) -> None:
    rows = _rows([1.0, 0.0], [0.0, 1.0], [1.0, 1.0])
    scores, cut = vectors.score_cosine_batch([2.0, 0.0], rows, expired=None)
    assert (cut, [round(score, 6) for score, _key in scores]) == (False, [1.0, 0.0, 0.707107])
    many = rows * 300
    checks: list[int] = []

    def expired() -> bool:
        checks.append(1)
        return True

    scores, cut = vectors.score_cosine_batch([1.0, 0.0], many, expired=expired)
    assert cut is True and checks == [1]
    assert len(scores) == vectors.PYTHON_SCORE_DEADLINE_STRIDE


def test_a_packed_matrix_is_float32_read_only_and_masks_rows() -> None:
    rows = _rows([1.0, 0.0], [0.0, 1.0], [1.0, 1.0])
    matrix = vectors.pack_matrix(rows, 2, groups=["a", "b", "a"])
    assert str(matrix.matrix.dtype) == "float32" and str(matrix.norms.dtype) == "float64"
    assert not matrix.matrix.flags.writeable and not matrix.norms.flags.writeable
    mask = vectors.group_mask(matrix.groups, lambda group: group == "a")
    assert mask == [True, False, True]
    scores, _cut = vectors.score_cosine_batch([2.0, 0.0], matrix, expired=None, mask=mask)
    assert [key for _score, key in scores] == [1, 3]
    assert vectors.score_cosine_batch([1.0, 0.0, 0.0], matrix, expired=None) == ([], False)


# -- memory review 2026-12-15: packing a page at a time --------------------------------------


def _mixed_rows() -> list[tuple[int, bytes, float, str]]:
    good = _rows([1.0, 0.0], [0.0, 2.0], [3.0, 4.0], [1.0, 1.0], [2.0, 1.0])
    rows = [(key, blob, norm, f"g{key % 2}") for key, blob, norm in good]
    rows.insert(1, (90, b"\x00" * 4, 1.0, "g0"))  # wrong width
    rows.insert(3, (91, rows[0][1], 0.0, "g1"))  # zero norm
    rows.append((92, rows[0][1], math.nan, "g0"))  # non-finite norm
    return rows


def _same_matrix(left: vectors.VectorMatrix, right: vectors.VectorMatrix) -> None:
    assert left.keys == right.keys and left.groups == right.groups
    assert left.matrix.tobytes() == right.matrix.tobytes() and left.matrix.shape == right.matrix.shape
    assert left.norms.tolist() == right.norms.tolist()
    assert left.usable.tolist() == right.usable.tolist()


@pytest.mark.parametrize("reserved", [0, 3, 8, 50])
def test_a_builder_packs_pages_exactly_like_one_pack_matrix(reserved: int) -> None:
    rows = _mixed_rows()
    whole = vectors.pack_matrix(rows, 2, groups=[row[3] for row in rows], complete=False)
    builder = vectors.MatrixBuilder(2, group_field=3)
    builder.reserve(reserved)
    for start in range(0, len(rows), 3):
        builder.add(rows[start:start + 3])
    builder.add([])
    paged = builder.finish(complete=False, extra="paths")

    _same_matrix(paged, whole)
    assert paged.usable.tolist() == [True, False, True, False, True, True, True, False]
    assert paged.complete is False and paged.extra == "paths"
    for array_ in (paged.matrix, paged.norms, paged.usable):
        assert not array_.flags.writeable
        assert array_.base is None or array_.base.shape[0] == len(rows), "no oversized buffer kept"
    assert paged.nbytes == whole.nbytes


def test_an_empty_builder_scores_nothing() -> None:
    builder = vectors.MatrixBuilder(2)
    builder.reserve(4)
    empty = builder.finish(complete=True)
    assert empty.keys == () and empty.matrix.shape == (0, 2)
    assert vectors.score_cosine_batch([1.0, 0.0], empty, expired=None) == ([], False)


def test_a_builder_needs_numpy(no_numpy) -> None:
    assert vectors.MatrixBuilder.available() is False
    with pytest.raises(RuntimeError):
        vectors.MatrixBuilder(2)


class _Clock:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now


def _matrix(rows: int, dim: int = 4) -> vectors.VectorMatrix:
    return vectors.pack_matrix(_rows(*([[1.0] * dim] * rows)), dim)


def test_cache_hits_until_the_revision_moves_and_replaces_the_stale_entry() -> None:
    cache = vectors.VectorMatrixCache(clock=_Clock())
    token = vectors.new_store_token()
    first = _matrix(2)
    assert cache.put((token, "m", 4, "scope", 1), first)
    assert cache.get((token, "m", 4, "scope", 1)) is first
    assert cache.get((token, "m", 4, "scope", 2)) is None
    assert (cache.hits, cache.misses) == (1, 1)
    assert cache.put((token, "m", 4, "scope", 2), _matrix(3))
    assert cache.get((token, "m", 4, "scope", 1)) is None, "an older revision is dropped"
    assert cache.total_bytes == _matrix(3).nbytes
    cache.drop_store(token)
    assert cache.total_bytes == 0


def test_cache_bounds_bytes_with_lru_and_refuses_an_oversized_matrix() -> None:
    size = _matrix(4).nbytes
    cache = vectors.VectorMatrixCache(max_bytes=2 * size, clock=_Clock())
    keys = [(vectors.new_store_token(), "m", 4, "scope", 1) for _ in range(3)]
    cache.put(keys[0], _matrix(4))
    cache.put(keys[1], _matrix(4))
    assert cache.get(keys[0]) is not None  # keys[1] is now least recently used
    cache.put(keys[2], _matrix(4))
    assert cache.get(keys[1]) is None and cache.get(keys[0]) is not None
    assert cache.total_bytes <= 2 * size
    assert cache.put((vectors.new_store_token(), "m", 4, "s", 1), _matrix(12)) is False
    assert cache.total_bytes <= 2 * size


def test_cache_drops_idle_entries_lazily_and_held_matrices_stay_usable() -> None:
    clock = _Clock()
    cache = vectors.VectorMatrixCache(idle_seconds=300.0, clock=clock)
    key = (vectors.new_store_token(), "m", 4, "scope", 1)
    cache.put(key, _matrix(2))
    held = cache.get(key)
    clock.now = 299.0
    assert cache.get(key) is held  # touching it restarts the idle window
    clock.now = 600.0
    assert cache.get(key) is None and cache.total_bytes == 0
    assert held is not None
    scores, _cut = vectors.score_cosine_batch([1.0] * 4, held, expired=None)
    assert len(scores) == 2


def test_an_idle_timer_frees_matrices_without_another_search(monkeypatch) -> None:
    armed: list[tuple[float, object]] = []

    class _Timer:
        def __init__(self, delay: float, callback) -> None:
            self.delay = delay
            self.callback = callback
            self.daemon = False

        def start(self) -> None:
            armed.append((self.delay, self.callback))

    monkeypatch.setattr(vectors.threading, "Timer", _Timer)
    clock = _Clock()
    cache = vectors.VectorMatrixCache(idle_seconds=300.0, clock=clock)
    key = (vectors.new_store_token(), "m", 4, "scope", 1)
    cache.put(key, _matrix(2))
    cache.put((vectors.new_store_token(), "m", 4, "scope", 1), _matrix(2))
    assert [delay for delay, _cb in armed] == [300.0], "one timer while entries are held"
    clock.now = 200.0
    cache.get(key)
    clock.now = 300.0
    armed.pop()[1]()
    assert cache.total_bytes == _matrix(2).nbytes, "the touched entry survives"
    assert [delay for delay, _cb in armed] == [200.0], "re-armed for the next entry to go idle"
    clock.now = 500.0
    armed.pop()[1]()
    assert cache.total_bytes == 0 and armed == [], "an empty cache arms no timer"


def test_the_flag_turns_the_cache_off_and_empties_it() -> None:
    cache = vectors.VECTOR_MATRIX_CACHE
    try:
        key = (vectors.new_store_token(), "m", 4, "scope", 1)
        assert vectors.configure_vector_matrix_cache({}) is True
        cache.put(key, _matrix(2))
        assert vectors.configure_vector_matrix_cache({"vector_matrix_cache": False}) is False
        assert cache.active is False and cache.total_bytes == 0
        assert cache.put(key, _matrix(2)) is False and cache.get(key) is None
        assert vectors.configure_vector_matrix_cache(None) is True
    finally:
        cache.configure(enabled=True)
