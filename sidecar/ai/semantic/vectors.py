"""Float32 vector helpers shared by the semantic catalog, conversations and memory.

Vectors are stored as packed float32 BLOBs with a precomputed L2 norm. The
pack/validate/unpack helpers moved here from ``sidecar/ai/memory/embedding.py``
unchanged; that module re-imports them under its historical private names.
``score_cosine_batch`` is the one cosine engine every vector search uses, and
``VECTOR_MATRIX_CACHE`` keeps recently scored matrices (row 236 W2.4).
"""

from __future__ import annotations

import math
import re
import threading
import time
from array import array
from collections import OrderedDict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

MAX_EMBEDDING_DIM = 4096
_PLACEHOLDER_RE = re.compile(r"\{(text|title)\}")


def render_template(template: str, *, text: str, title: str) -> str:
    """An embedder's ``{text}``/``{title}`` template, in one pass (inserted text stays literal)."""
    values = {"text": text, "title": title}
    return _PLACEHOLDER_RE.sub(lambda match: values[match.group(1)], template)


def pack_vector(embedding: list[float]) -> tuple[bytes, int, float]:
    """Pack to float32 bytes; the norm is computed on the stored precision."""
    packed = array("f", embedding)
    norm = math.sqrt(sum(value * value for value in packed))
    return packed.tobytes(), len(packed), norm


def validate_vector(embedding: object) -> list[float]:
    if not isinstance(embedding, list) or not embedding:
        raise ValueError("embedding must be a non-empty list")
    if len(embedding) > MAX_EMBEDDING_DIM:
        raise ValueError("embedding exceeds the dimension limit")
    normalized: list[float] = []
    for value in embedding:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError("embedding values must be finite numbers")
        number = float(value)
        if not math.isfinite(number):
            raise ValueError("embedding values must be finite numbers")
        normalized.append(number)
    return normalized


def unpack_vector(blob: object) -> array | None:
    if not isinstance(blob, bytes) or len(blob) % 4 != 0:
        return None
    unpacked = array("f")
    unpacked.frombytes(blob)
    return unpacked


def normalize(values: Sequence[float]) -> list[float]:
    """Return ``values`` scaled to unit L2 length; a zero vector is an error."""
    floats = [float(value) for value in values]
    norm = math.sqrt(sum(value * value for value in floats))
    if not floats or norm == 0.0 or not math.isfinite(norm):
        raise ValueError("cannot normalize a zero or non-finite vector")
    return [value / norm for value in floats]


def truncate_and_normalize(values: Sequence[float], dims: int) -> list[float]:
    """Matryoshka truncation: keep the first ``dims`` values, then L2-normalize.

    ``dims`` of 0 (or one not smaller than the vector) keeps every value.
    """
    if isinstance(dims, bool) or not isinstance(dims, int) or dims < 0:
        raise ValueError("dims must be a non-negative integer")
    kept = list(values[:dims]) if 0 < dims < len(values) else list(values)
    return normalize(kept)


# -- shared cosine scoring -----------------------------------------------------

PYTHON_SCORE_DEADLINE_STRIDE = 256
MATRIX_CACHE_MAX_BYTES = 128 * 1024 * 1024
MATRIX_CACHE_IDLE_SECONDS = 300.0
VECTOR_MATRIX_CACHE_FLAG = "vector_matrix_cache"
# Rough per-row cost of the Python key/group tuples beside the arrays.
_ROW_OVERHEAD_BYTES = 64
_NUMPY: list[Any] = []


def load_numpy() -> Any | None:
    """numpy for the float32 fast path, imported on first use (None when unavailable)."""
    if not _NUMPY:
        loaded: Any = None
        try:
            import numpy

            loaded = numpy
        except Exception:  # noqa: BLE001 - numpy is an optional fast path only.
            loaded = None
        _NUMPY.append(loaded)
    return _NUMPY[0]


def _usable_norm(norm: object) -> bool:
    return isinstance(norm, (int, float)) and math.isfinite(norm) and norm > 0.0


@dataclass(frozen=True, eq=False)
class VectorMatrix:
    """Scan-order vectors packed once: a read-only float32 matrix with its keys.

    ``groups`` runs parallel to ``keys`` (a document or session per row) so a
    caller can mask rows per request. Rows whose blob or norm is unusable stay
    in place as zero rows with ``usable`` False, so row positions match the
    scan. ``complete`` is False when the read stopped at its row cap.
    """

    keys: tuple[Any, ...]
    groups: tuple[Any, ...]
    matrix: Any
    norms: Any
    usable: Any
    complete: bool
    extra: Any = None

    @property
    def nbytes(self) -> int:
        arrays = int(self.matrix.nbytes) + int(self.norms.nbytes) + int(self.usable.nbytes)
        return arrays + _ROW_OVERHEAD_BYTES * len(self.keys)


def pack_matrix(
    rows: Sequence[Sequence[Any]],
    dim: int,
    *,
    groups: Sequence[Any] = (),
    complete: bool = True,
    extra: Any = None,
) -> VectorMatrix:
    """Pack ``(key, blob, norm, ...)`` rows into one float32 matrix (no float64 copy).

    Needs numpy: call it only while ``VECTOR_MATRIX_CACHE.active``.
    """
    numpy = load_numpy()
    if numpy is None:
        raise RuntimeError("packing a vector matrix needs numpy")
    matrix, norms, mask = _pack_arrays(numpy, rows, dim)
    norms.setflags(write=False)
    mask.setflags(write=False)
    return VectorMatrix(
        keys=tuple(row[0] for row in rows),
        groups=tuple(groups),
        matrix=matrix,
        norms=norms,
        usable=mask,
        complete=complete,
        extra=extra,
    )


def _pack_arrays(numpy: Any, rows: Sequence[Sequence[Any]], dim: int) -> tuple[Any, Any, Any]:
    """``(matrix, norms, usable)`` arrays for ``rows``; an unusable row is a zero row."""
    width = dim * 4
    zero = bytes(width)
    usable = [len(row[1]) == width and _usable_norm(row[2]) for row in rows]
    matrix = numpy.frombuffer(
        b"".join(row[1] if ok else zero for row, ok in zip(rows, usable, strict=True)),
        dtype=numpy.float32,
    ).reshape(len(rows), dim)
    norms = numpy.asarray(
        [float(row[2]) if ok else 1.0 for row, ok in zip(rows, usable, strict=True)],
        dtype=numpy.float64,
    )
    return matrix, norms, numpy.asarray(usable, dtype=bool)


class MatrixBuilder:
    """Packs ``(key, blob, norm, ...)`` pages straight into one float32 matrix.

    A search that packs a whole row list holds every SQLite blob and the joined
    matrix buffer at once; packing each fetched page into preallocated arrays
    keeps only one page of blobs beside the matrix.
    ``reserve`` sizes the arrays from a bounded row count; more rows than
    reserved grow them, fewer are trimmed by ``finish``. Needs numpy.
    """

    def __init__(self, dim: int, *, group_field: int | None = None) -> None:
        numpy = load_numpy()
        if numpy is None:
            raise RuntimeError("packing a vector matrix needs numpy")
        self._numpy = numpy
        self._dim = dim
        self._group_field = group_field
        self._keys: list[Any] = []
        self._groups: list[Any] = []
        self._filled = 0
        self._matrix = numpy.empty((0, dim), dtype=numpy.float32)
        self._norms = numpy.empty(0, dtype=numpy.float64)
        self._usable = numpy.empty(0, dtype=bool)

    @staticmethod
    def available() -> bool:
        """Whether numpy is importable, so a search can pack its rows a page at a time."""
        return load_numpy() is not None

    def reserve(self, rows: int) -> None:
        """Make room for ``rows`` rows in all (called before the first page)."""
        if rows > len(self._norms):
            self._resize(rows)

    def add(self, page: Sequence[Sequence[Any]]) -> None:
        if not page:
            return
        start, end = self._filled, self._filled + len(page)
        if end > len(self._norms):
            self._resize(max(end, 2 * len(self._norms)))
        matrix, norms, usable = _pack_arrays(self._numpy, page, self._dim)
        self._matrix[start:end] = matrix
        self._norms[start:end] = norms
        self._usable[start:end] = usable
        self._keys.extend(row[0] for row in page)
        if self._group_field is not None:
            self._groups.extend(row[self._group_field] for row in page)
        self._filled = end

    def finish(self, *, complete: bool, extra: Any = None) -> VectorMatrix:
        """The packed rows as a read-only :class:`VectorMatrix` (the builder is spent)."""
        if self._filled != len(self._norms):
            self._resize(self._filled)
        for array_ in (self._matrix, self._norms, self._usable):
            array_.setflags(write=False)
        packed = VectorMatrix(
            keys=tuple(self._keys), groups=tuple(self._groups), matrix=self._matrix,
            norms=self._norms, usable=self._usable, complete=complete, extra=extra,
        )
        self._keys, self._groups = [], []
        return packed

    def _resize(self, rows: int) -> None:
        numpy, filled = self._numpy, self._filled
        matrix = numpy.empty((rows, self._dim), dtype=numpy.float32)
        norms = numpy.empty(rows, dtype=numpy.float64)
        usable = numpy.empty(rows, dtype=bool)
        matrix[:filled] = self._matrix[:filled]
        norms[:filled] = self._norms[:filled]
        usable[:filled] = self._usable[:filled]
        self._matrix, self._norms, self._usable = matrix, norms, usable


def group_mask(groups: Sequence[Any], keep: Callable[[Any], bool]) -> list[bool]:
    """Per-row booleans from one ``keep(group)`` call per distinct group (document, session)."""
    verdicts = {group: bool(keep(group)) for group in dict.fromkeys(groups)}
    return [verdicts[group] for group in groups]


def score_cosine_batch(
    query: Sequence[float],
    rows_or_matrix: Sequence[Sequence[Any]] | VectorMatrix,
    *,
    expired: Callable[[], bool] | None,
    mask: Any = None,
) -> tuple[list[tuple[float, Any]], bool]:
    """Raw finite ``(cosine, key)`` pairs in scan order, and whether the deadline cut it short.

    Rows are ``(key, blob, norm, ...)`` tuples or a packed :class:`VectorMatrix`
    (``mask`` then selects rows). With numpy the float32 matrix is multiplied by
    the float32 query and only the N dot products widen to float64 for the
    division. Without numpy a ``math.fsum`` loop checks ``expired`` every
    ``PYTHON_SCORE_DEADLINE_STRIDE`` usable rows. Callers round, floor and sort.
    """
    packed = array("f", query)
    query_norm = math.sqrt(sum(value * value for value in packed))
    if query_norm == 0.0:
        return [], False
    numpy = load_numpy()
    if isinstance(rows_or_matrix, VectorMatrix):
        if numpy is None or rows_or_matrix.matrix.shape[1:] != (len(packed),):
            return [], False
        return _score_matrix(numpy, packed, query_norm, rows_or_matrix, mask), False
    if numpy is not None:
        matrix = pack_matrix(rows_or_matrix, len(packed))
        return _score_matrix(numpy, packed, query_norm, matrix, None), False
    return _score_python(packed, query_norm, rows_or_matrix, expired)


def _score_matrix(
    numpy: Any, packed: array, query_norm: float, matrix: VectorMatrix, mask: Any
) -> list[tuple[float, Any]]:
    if not matrix.keys:
        return []
    dots = (matrix.matrix @ numpy.frombuffer(packed.tobytes(), dtype=numpy.float32)).astype(
        numpy.float64
    )
    scores = dots / (matrix.norms * query_norm)
    selected = matrix.usable if mask is None else numpy.logical_and(matrix.usable, mask)
    indices = numpy.flatnonzero(selected).tolist()
    keys = matrix.keys
    return [
        (score, keys[index])
        for score, index in zip(scores[indices].tolist(), indices, strict=True)
        if math.isfinite(score)
    ]


def _score_python(
    packed: array,
    query_norm: float,
    rows: Sequence[Sequence[Any]],
    expired: Callable[[], bool] | None,
) -> tuple[list[tuple[float, Any]], bool]:
    width = len(packed) * 4
    scores: list[tuple[float, Any]] = []
    usable = (row for row in rows if len(row[1]) == width and _usable_norm(row[2]))
    for index, row in enumerate(usable):
        if index and index % PYTHON_SCORE_DEADLINE_STRIDE == 0 and expired and expired():
            return scores, True
        stored = unpack_vector(row[1])
        if stored is None:
            continue
        score = math.fsum(a * b for a, b in zip(packed, stored, strict=True)) / (
            query_norm * float(row[2])
        )
        if math.isfinite(score):
            scores.append((score, row[0]))
    return scores, False


# -- bounded matrix cache ------------------------------------------------------


def new_store_token() -> object:
    """A unique, hashable identity for one store's cache entries."""
    return object()


class VectorMatrixCache:
    """Revision-keyed float32 matrices, LRU-bounded in bytes, dropped after an idle TTL.

    Keys are ``(store_token, model_key, dim, scope_key, write_revision)``. A
    matrix over the byte cap is never cached (the caller scores it uncached).
    Idle eviction is a lazy sweep on every access, plus one daemon timer armed
    only while entries are held, so the last search's matrices do not stay
    resident until the next search (row 236 deferred finding).
    Entries are immutable and their arrays read-only, so a caller may keep a
    matrix while another thread evicts it.
    """

    def __init__(
        self,
        *,
        max_bytes: int = MATRIX_CACHE_MAX_BYTES,
        idle_seconds: float = MATRIX_CACHE_IDLE_SECONDS,
        clock: Callable[[], float] = time.monotonic,
        sweep_timer: bool = True,
    ) -> None:
        self._sweep_timer_enabled = bool(sweep_timer)
        self._timer: threading.Timer | None = None
        self._max_bytes = max_bytes
        self._idle_seconds = idle_seconds
        self._clock = clock
        self._lock = threading.Lock()
        self._entries: OrderedDict[tuple[Any, ...], tuple[VectorMatrix, float]] = OrderedDict()
        self._bytes = 0
        self._enabled = True
        self.hits = 0
        self.misses = 0

    @property
    def enabled(self) -> bool:
        return self._enabled

    @property
    def active(self) -> bool:
        """Whether a search should use the cache: switched on and numpy available."""
        return self._enabled and load_numpy() is not None

    @property
    def total_bytes(self) -> int:
        with self._lock:
            return self._bytes

    def configure(self, *, enabled: bool) -> None:
        """Turn the cache on or off; off empties it and every lookup misses."""
        self._enabled = bool(enabled)
        if not self._enabled:
            self.clear()

    def get(self, key: tuple[Any, ...]) -> VectorMatrix | None:
        if not self._enabled:
            return None
        with self._lock:
            now = self._clock()
            self._sweep(now)
            entry = self._entries.get(key)
            if entry is None:
                self.misses += 1
                return None
            self._entries[key] = (entry[0], now)
            self._entries.move_to_end(key)
            self.hits += 1
            return entry[0]

    def put(self, key: tuple[Any, ...], matrix: VectorMatrix) -> bool:
        """Cache ``matrix`` (replacing older revisions of the same scope); False if refused."""
        size = matrix.nbytes
        if not self._enabled or size > self._max_bytes:
            return False
        with self._lock:
            now = self._clock()
            self._sweep(now)
            for stale in [held for held in self._entries if held[:-1] == key[:-1]]:
                self._remove(stale)
            self._entries[key] = (matrix, now)
            self._bytes += size
            while self._bytes > self._max_bytes:
                self._remove(next(iter(self._entries)))
            self._arm_timer_locked(now)
        return True

    def sweep_idle(self) -> None:
        """Drop matrices idle past the TTL now (what the timer runs)."""
        with self._lock:
            self._timer = None
            now = self._clock()
            self._sweep(now)
            self._arm_timer_locked(now)

    def _arm_timer_locked(self, now: float) -> None:
        if not self._sweep_timer_enabled or self._timer is not None or not self._entries:
            return
        oldest_use = min(used for _matrix, used in self._entries.values())
        delay = max(1.0, self._idle_seconds - (now - oldest_use))
        timer = threading.Timer(delay, self.sweep_idle)
        timer.daemon = True
        self._timer = timer
        timer.start()

    def drop_store(self, store_token: object) -> None:
        """Forget every matrix of one store (its close, purge or write)."""
        with self._lock:
            for key in [held for held in self._entries if held[0] is store_token]:
                self._remove(key)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()
            self._bytes = 0

    def _sweep(self, now: float) -> None:
        idle = [
            key
            for key, (_matrix, used) in self._entries.items()
            if now - used >= self._idle_seconds
        ]
        for key in idle:
            self._remove(key)

    def _remove(self, key: tuple[Any, ...]) -> None:
        matrix, _used = self._entries.pop(key)
        self._bytes -= matrix.nbytes


VECTOR_MATRIX_CACHE = VectorMatrixCache()


def configure_vector_matrix_cache(feature_flags: Mapping[str, Any] | None) -> bool:
    """Apply the default-on ``vector_matrix_cache`` flag; only an explicit False turns it off.

    Off (``JENNY_ENABLE_VECTOR_MATRIX_CACHE=0``) empties the cache, and every
    search scores straight from SQLite as before the cache existed.
    """
    enabled = not (
        isinstance(feature_flags, Mapping) and feature_flags.get(VECTOR_MATRIX_CACHE_FLAG) is False
    )
    VECTOR_MATRIX_CACHE.configure(enabled=enabled)
    return enabled
