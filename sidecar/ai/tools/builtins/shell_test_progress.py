"""run_command glue for live test-run progress (row 96).

Keeps ``shell.py`` / ``shell_background.py`` to one-line delegations: tracker creation behind
the ``test_progress`` kill switch, the persisted ``test_summary``, and the background-job tap
that feeds a tracker from raw pipe chunks and mirrors it into ``progress.json``.
"""

from __future__ import annotations

import codecs
import contextvars
import logging
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any

from sidecar.ai.tools.builtins.settings import default_on_feature_enabled
from sidecar.ai.tools.builtins.shell_background import job_progress
from sidecar.ai.tools.builtins.test_progress_stages import StagedTestProgress
from sidecar.ai.tools.workspace_store import encode_json_payload

if TYPE_CHECKING:
    from sidecar.ai.tools.workspace_store import GuardedWorkspaceStore, StoreRef

logger = logging.getLogger(__name__)

_ACTIVE: contextvars.ContextVar[StagedTestProgress | None] = contextvars.ContextVar(
    "run_command_test_progress", default=None
)
PROGRESS_FILE = "progress.json"
PROGRESS_WRITE_INTERVAL_SECONDS = 1.0
# The `view` block (2026-12-14 F3) needs room for a grid of up to 2500 cells and 50 failures;
# background-job-progress.js MAX_PROGRESS_FILE_BYTES moves with it.
PROGRESS_FILE_MAX_BYTES = 64 * 1024
_MAX_PARTIAL_CHARS = 8_000
# Raw output the reader may buffer between flushes before it drains inline (backpressure).
_MAX_PENDING_BYTES = 8 * 1024 * 1024


def activate(tracker: StagedTestProgress | None) -> None:
    """Hand this thread's tracker to ``shell._run_owned_process`` (test fakes keep their
    three-argument signature, so the tracker travels out of band)."""
    _ACTIVE.set(tracker)


def take_active() -> StagedTestProgress | None:
    tracker = _ACTIVE.get()
    _ACTIVE.set(None)
    return tracker


def discard_batch(batch: dict[str, object]) -> None:
    """No-op sink: lets a tracker be fed when no live-output writer is registered."""
    del batch


def tracker_for(command: str, cwd: Path, workspace_root: Path | None) -> StagedTestProgress | None:
    """A tracker for one run_command call, or ``None`` when the flag is off."""
    if not default_on_feature_enabled("test_progress"):
        return None
    try:
        return StagedTestProgress(command=command, cwd=cwd, workspace_root=workspace_root or cwd)
    except Exception:  # noqa: BLE001 - progress is strictly best-effort
        return None


def attach_job_progress(status: dict[str, object], job_id: str) -> None:
    """Add the in-memory ``progress`` block to a still-running job's status payload."""
    if status.get("state") != "running":
        return
    progress = job_progress(job_id)
    if progress is not None:
        status["progress"] = progress


def summary_for(tracker: StagedTestProgress | None) -> dict[str, object] | None:
    if tracker is None:
        return None
    try:
        return tracker.summary()
    except Exception:  # noqa: BLE001 - never fail the tool result over a summary
        return None


class _LineSplitter:
    """Per-stream incremental UTF-8 decode and newline split (CR-collapsed lines)."""

    def __init__(self) -> None:
        self._decoders = {
            "stdout": codecs.getincrementaldecoder("utf-8")("replace"),
            "stderr": codecs.getincrementaldecoder("utf-8")("replace"),
        }
        self._partial = {"stdout": "", "stderr": ""}

    def feed(self, stream: str, data: bytes) -> list[str]:
        key = stream if stream in self._partial else "stdout"
        buffered = self._partial[key] + self._decoders[key].decode(data)
        *complete, tail = buffered.split("\n")
        self._partial[key] = tail[-_MAX_PARTIAL_CHARS:]
        return [_collapse(raw) for raw in complete]

    def flush(self) -> list[str]:
        """The unterminated tail of each stream (the job ended without a final newline)."""
        tails = []
        for key, decoder in self._decoders.items():
            tail = self._partial[key] + decoder.decode(b"", final=True)
            self._partial[key] = ""
            if tail:
                tails.append(_collapse(tail))
        return tails


def _collapse(raw: str) -> str:
    line = raw.rstrip("\r")
    return line.rsplit("\r", 1)[-1] if "\r" in line else line


class BackgroundProgressTap:
    """Feeds a tracker from a background job's pipe chunks and mirrors ``progress.json``.

    The pipe reader only buffers chunks and arms a daemon flush; splitting, parsing and the
    write run on the timer, ``progress()`` or ``close()``, in arrival order."""

    def __init__(
        self,
        tracker: StagedTestProgress,
        *,
        clock: Callable[[], float] = time.monotonic,
        min_interval_seconds: float = PROGRESS_WRITE_INTERVAL_SECONDS,
        timer_factory: Callable[[float, Callable[[], None]], Any] = threading.Timer,
    ) -> None:
        self.tracker = tracker
        self._clock = clock
        self._interval = min_interval_seconds
        self._timer_factory = timer_factory
        self._splitter = _LineSplitter()
        self._pending: list[tuple[str, bytes]] = []
        self._pending_bytes = 0
        self._buffer_lock = threading.Lock()
        self._drain_lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._last_flush: float | None = None
        self._timer: Any = None
        self._timer_lock = threading.Lock()
        self._closed = False
        self._job_id = ""
        self._store: GuardedWorkspaceStore | None = None
        self._job_ref: StoreRef | None = None

    def bind(self, job_id: str, store: GuardedWorkspaceStore, job_ref: StoreRef) -> None:
        """Attach the job's guarded store so progress can be mirrored beside status.json."""
        self._job_id, self._store, self._job_ref = job_id, store, job_ref

    def on_chunk(self, stream: str, data: bytes) -> None:
        """Owned-process reader-thread tap. Never raises into the pipe drain."""
        try:
            with self._buffer_lock:
                self._pending.append((stream, data))
                self._pending_bytes += len(data)
                overflow = self._pending_bytes > _MAX_PENDING_BYTES
            if overflow:
                self._drain()
            if self._store is not None:
                last = self._last_flush
                self._arm_trailing_write(
                    0.0 if last is None else self._interval - (self._clock() - last))
        except Exception:  # noqa: BLE001 - a broken tap must not kill the drain
            logger.debug("background progress tap failed", exc_info=True)

    def close(self) -> None:
        """Job ended: cancel the flush, feed every buffered line and the unterminated tail,
        and write once more, synchronously."""
        with self._timer_lock:
            self._closed = True
            if self._timer is not None:
                self._timer.cancel()
                self._timer = None
        try:
            self._drain(final=True)
            self._write(force=True)
        except Exception:  # noqa: BLE001 - never raise into the settle path
            logger.debug("background progress tap close failed", exc_info=True)

    def progress(self) -> dict[str, object] | None:
        """The ``check_background_job`` progress block (None until a runner is detected)."""
        self._drain()
        digest = self.tracker.background_progress()
        if digest is None:
            return None
        return {key: digest[key] for key in _STATUS_KEYS}

    def _drain(self, *, final: bool = False) -> None:
        """Split and feed the buffered chunks in arrival order, one drainer at a time."""
        with self._drain_lock:
            with self._buffer_lock:
                chunks, self._pending, self._pending_bytes = self._pending, [], 0
            for stream, data in chunks:
                for line in self._splitter.feed(stream, data):
                    self.tracker.feed_line(line)
            if final:
                for line in self._splitter.flush():
                    self.tracker.feed_line(line)

    def _arm_trailing_write(self, delay: float) -> None:
        """At most one pending daemon flush; it lands once the interval since the last passed."""
        with self._timer_lock:
            if self._timer is not None or self._closed:
                return
            timer = self._timer_factory(max(0.01, delay), self._on_timer)
            timer.daemon = True
            self._timer = timer
            timer.start()

    def _on_timer(self) -> None:
        with self._timer_lock:
            self._timer = None
            if self._closed:
                return
        try:
            self._last_flush = self._clock()
            self._drain()
            self._write()
        except Exception:  # noqa: BLE001 - a timer thread must not die noisily
            logger.debug("background progress trailing write failed", exc_info=True)

    def _write(self, *, force: bool = False) -> None:
        store, job_ref = self._store, self._job_ref
        if store is None or job_ref is None:
            return
        with self._write_lock:  # close() waits for an in-flight timer write
            if self._closed and not force:
                return
            try:
                digest = self.tracker.background_progress()
                if digest is None:
                    return
                body: dict[str, object] = {
                    "schema_version": 1,
                    "job_id": self._job_id,
                    **digest,
                    "updated_at_ms": int(time.time() * 1000),
                }
                try:
                    view = _view_of(self.tracker)
                except Exception:  # noqa: BLE001 - the digest still reaches the rail
                    view = None
                if view is not None:
                    body["view"] = view
                store.write_json_atomic(
                    store.child(job_ref, PROGRESS_FILE),
                    fit_progress_body(body, PROGRESS_FILE_MAX_BYTES),
                    max_bytes=PROGRESS_FILE_MAX_BYTES,
                    durable=False,  # display mirror rewritten each second: no fsync per tick
                )
            except Exception:  # noqa: BLE001 - persistence must never fail the job
                logger.debug("background progress.json write failed", exc_info=True)


_STATUS_KEYS = ("runner", "percent", "done", "total", "total_unit", "failed", "skipped", "failures")
# The foreground ``test_progress`` snapshot's fields the timeline viewer paints (2026-12-14 F3).
# Never the grid labels: a file grid can name thousands of files.
_VIEW_KEYS = (
    "runner",
    "unit",
    "total",
    "total_unit",
    "done",
    "tests",
    "passed",
    "failed",
    "skipped",
    "percent",
    "elapsed_ms",
    "eta_ms",
    "stage",
    "failures",
    "grid",
)


def _view_of(tracker: StagedTestProgress) -> dict[str, object] | None:
    """The background job's ``view`` for the timeline test viewer, or None before a runner.

    The tap's tracker feeds only this file, so taking its live snapshot (which advances the
    tracker's label cursor) costs nothing anyone else reads."""
    snapshot = tracker.snapshot()
    if snapshot is None:
        return None
    view = {key: snapshot[key] for key in _VIEW_KEYS if key in snapshot}
    view.setdefault("stage", 0)  # a single-stage tracker has no stage index
    return view


def _encoded_size(body: dict[str, object]) -> int:
    """Bytes as ``GuardedWorkspaceStore.write_json_atomic`` encodes them."""
    return len(encode_json_payload(body))


def fit_progress_body(body: dict[str, object], max_bytes: int) -> dict[str, object]:
    """Keep ``progress.json`` under the cap: drop ``view.grid``, then ``view.failures``, then
    the view; the top-level keys the rail, panel and check_background_job read always stay."""
    if _encoded_size(body) <= max_bytes:
        return body
    view = body.get("view")
    if isinstance(view, dict):
        for key in ("grid", "failures"):
            view = {name: value for name, value in view.items() if name != key}
            fitted = {**body, "view": view}
            if _encoded_size(fitted) <= max_bytes:
                return fitted
    return {name: value for name, value in body.items() if name != "view"}


def background_tap_for(
    command: str, cwd: Path, workspace_root: Path | None
) -> BackgroundProgressTap | None:
    tracker = tracker_for(command, cwd, workspace_root)
    if tracker is None:
        return None
    return BackgroundProgressTap(tracker)
