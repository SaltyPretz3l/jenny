"""Blocking, abortable Ollama model warmup and its progress heartbeat.

``OllamaEngine.load_model`` used to report ``model_ready`` while the weights
were still on disk and warm them in a background thread. The load now runs the
one-token ``/api/generate`` warmup on the calling thread and reports ready only
after it returns, so a "Loaded" model is resident and the caller can time the
load. A cancel handle bound for the load (``load_cancel``) severs the request;
``_cancel_pending_warmup`` and ``unload_model`` keep publishing the abort and
stop event the same way, so an explicit unload still aborts a warmup in flight.

Functions take the engine (the pattern of the other ``ollama_*`` helpers).
"""

from __future__ import annotations

import logging
import threading
import time
import urllib.error
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any, NamedTuple, NoReturn

from sidecar.ai.engines.load_cancel import bound_load_cancel_handle
from sidecar.ai.engines.ollama_abortable_post import (
    AbortableRequest,
    cancellable_post_scope,
    post_abort_scope,
)
from sidecar.ai.engines.ollama_residency import same_ollama_tag
from sidecar.ai.engines.ollama_shared import logger, report_model_state
from sidecar.runtime.diagnostics import emit_startup_audit_mark
from sidecar.runtime.local_engine.load_failure import (
    clear_ollama_load_failure,
    record_ollama_load_failure,
)
from sidecar.runtime.ollama_support import EngineConnectionError

HEARTBEAT_INTERVAL_SECONDS = 5.0
LOADING_STATUS = "Loading model into memory"


class WarmupAbortedError(EngineConnectionError):
    """The warmup was stopped by a newer load, an unload or an engine swap."""


class BegunWarmup(NamedTuple):
    stop: threading.Event
    generation: int


def _handle_cancelled(handle: Any) -> bool:
    return handle is not None and bool(getattr(handle, "cancelled", False))


def begin_warmup(engine: Any, name: str) -> BegunWarmup:
    """Register a warmup as the newest one and stop the one it supersedes.

    The previous warmup is cancelled BEFORE the coordination lock is taken: that
    lock is held across its whole request, so waiting for it first would make a
    newer load wait out the load it replaces.
    """
    engine._cancel_pending_warmup()
    stop = threading.Event()
    with engine._warmup_coordination_lock():
        engine._warmup_generation += 1
        generation = engine._warmup_generation
        engine._warmup_model = name
        previous_stop = getattr(engine, "_warmup_stop", None)
        engine._warmup_stop = stop
    if previous_stop is not None:
        previous_stop.set()
    return BegunWarmup(stop, generation)


@contextmanager
def _publish_abort(engine: Any, handle: Any) -> Iterator[None]:
    """Make this thread's ``_post`` abortable by the cancel handle and by the engine."""
    with cancellable_post_scope(handle):
        scoped: AbortableRequest | None = (
            getattr(post_abort_scope, "request", None) if handle is not None else None
        )
        request = scoped if scoped is not None else AbortableRequest()
        owned = scoped is None
        previous = getattr(post_abort_scope, "request", None)
        if owned:
            post_abort_scope.request = request
        engine._warmup_abort = request.abort
        try:
            yield
        finally:
            engine._warmup_abort = None
            if owned:
                post_abort_scope.request = previous


def run_warmup(engine: Any, name: str, begun: BegunWarmup, *, handle: Any = None) -> None:
    """POST the one-token warmup and block until Ollama has loaded the model.

    Raises the handle's cancellation error when the handle was cancelled,
    ``WarmupAbortedError`` when the engine stopped it, and the transport error
    (after recording the load failure) otherwise.
    """
    stop, generation = begun
    lock = engine._warmup_coordination_lock()
    started_at = time.monotonic()
    started = False
    try:
        with lock:
            if (
                stop.is_set()
                or generation != engine._warmup_generation
                or not same_ollama_tag(engine._warmup_model, name)
            ):
                raise WarmupAbortedError("Model load was superseded before it started.")
            started = True
            emit_startup_audit_mark(logger, "warmup-start", data={"model": name})
            with _publish_abort(engine, handle):
                # The canceller sets stop first and reads the abort second, so
                # re-checking stop after publishing means one side sees the other.
                if stop.is_set():
                    raise WarmupAbortedError("Model load was stopped before the request was sent.")
                engine._post(
                    "/api/generate",
                    {
                        "model": name,
                        "prompt": "",
                        "stream": False,
                        # One token materializes the compute graph without real
                        # output. No keep_alive override: Ollama's server default
                        # holds the model hot. num_ctx must match what chat sends,
                        # or Ollama loads a second runner on the first message.
                        "options": engine._apply_configured_num_ctx({"num_predict": 1}),
                    },
                    timeout=engine._request_timeout_seconds,
                )
            clear_ollama_load_failure(engine)
    except Exception as error:  # noqa: BLE001
        if not started:
            raise
        cancelled = _handle_cancelled(handle)
        duration_ms = int((time.monotonic() - started_at) * 1000)
        # An aborted warmup (swap, unload, cancel) is routine; one that failed on
        # its own means the model did not load and belongs in the log.
        logger.log(
            logging.DEBUG if stop.is_set() or cancelled else logging.WARNING,
            "OllamaEngine: warmup failed (model=%s, duration_ms=%d): %s",
            name,
            duration_ms,
            error,
        )
        if not cancelled:
            record_ollama_load_failure(engine, error, name, stop)
        emit_startup_audit_mark(
            logger,
            "warmup-end",
            status="failure",
            duration_ms=duration_ms,
            data={"model": name, "error_type": type(error).__name__},
        )
        if stop.is_set() and not cancelled and not isinstance(error, WarmupAbortedError):
            raise WarmupAbortedError(
                "Model load was stopped by an unload or a newer load."
            ) from error
        raise
    duration_ms = int((time.monotonic() - started_at) * 1000)
    logger.info("OllamaEngine: warmup complete (model=%s, duration_ms=%d).", name, duration_ms)
    emit_startup_audit_mark(logger, "warmup-end", duration_ms=duration_ms, data={"model": name})


class _Heartbeat:
    """Repeats ``model_loading`` while the warmup request is in flight."""

    def __init__(
        self, callback: Callable[[dict[str, Any]], None], model: str, interval: float
    ) -> None:
        self._callback = callback
        self._model = model
        self._interval = interval
        self._done = threading.Event()
        # Held across each report and by stop(): no report can follow stop().
        self._lock = threading.Lock()
        self._thread = threading.Thread(
            target=self._run, name=f"ollama-load-heartbeat-{model}", daemon=True
        )

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        with self._lock:
            self._done.set()
        self._thread.join(timeout=2)

    def _run(self) -> None:
        while not self._done.wait(self._interval):
            with self._lock:
                if self._done.is_set():
                    return
                try:
                    report_model_state(
                        self._callback,
                        state="model_loading",
                        model=self._model,
                        status=LOADING_STATUS,
                    )
                except Exception:  # noqa: BLE001
                    logger.debug("Ollama load heartbeat callback failed.", exc_info=True)


def _evict_best_effort(engine: Any, name: str) -> None:
    try:
        engine._send_eviction(name)
    except Exception:  # noqa: BLE001
        logger.debug("Could not evict partially loaded model '%s'.", name, exc_info=True)


def _failure_message(engine: Any, error: Exception) -> str:
    payload = getattr(engine, "last_load_failure", None)
    if isinstance(payload, dict) and payload.get("message"):
        return f"Model load failed ({payload.get('cause', 'other')}): {payload['message']}"
    if isinstance(error, urllib.error.URLError):
        return engine._describe_url_error(error, "model load")
    return f"Model load failed: {str(error)[:240]}"


def _settle_failed_load(
    engine: Any, name: str, begun: BegunWarmup, handle: Any, error: Exception
) -> NoReturn:
    """Undo this load's claim and state, then raise what the caller should see."""
    cancelled = _handle_cancelled(handle)
    if isinstance(error, WarmupAbortedError) and not cancelled:
        raise error  # whoever stopped the warmup owns the cleanup
    if begun.generation != engine._warmup_generation:
        raise error  # a newer load owns the engine now; leave its state alone
    should_evict = engine._release_residency_claim()
    engine._reset_loaded_state()
    # A cancelled or failed load may leave a runner still loading (a client timeout does not stop
    # Ollama): evict it, so nothing untracked holds the card.
    if should_evict:
        _evict_best_effort(engine, name)
    if cancelled:
        raise error
    raise EngineConnectionError(_failure_message(engine, error)) from error


def load_with_warmup(
    engine: Any,
    name: str,
    *,
    progress_callback: Callable[[dict[str, Any]], None] | None = None,
    heartbeat_interval: float | None = None,
) -> None:
    """Warm ``name`` on the calling thread; return only once it is resident."""
    report_model_state(progress_callback, state="model_loading", model=name, status=LOADING_STATUS)
    handle = bound_load_cancel_handle()
    begun = begin_warmup(engine, name)
    heartbeat = None
    if progress_callback is not None:
        heartbeat = _Heartbeat(
            progress_callback,
            name,
            HEARTBEAT_INTERVAL_SECONDS if heartbeat_interval is None else heartbeat_interval,
        )
        heartbeat.start()
    try:
        run_warmup(engine, name, begun, handle=handle)
    except Exception as error:  # noqa: BLE001
        _settle_failed_load(engine, name, begun, handle, error)
    finally:
        if heartbeat is not None:
            heartbeat.stop()


def warm_in_background(engine: Any, name: str) -> threading.Thread:
    """Fire-and-forget warmup (no cancel handle, no state cleanup); returns the thread."""
    begun = begin_warmup(engine, name)

    def run() -> None:
        try:
            run_warmup(engine, name, begun)
        except Exception:  # noqa: BLE001 - run_warmup already logged and recorded it
            pass

    thread = threading.Thread(target=run, name=f"ollama-warmup-{name}", daemon=True)
    thread.start()
    return thread


__all__ = [
    "HEARTBEAT_INTERVAL_SECONDS",
    "LOADING_STATUS",
    "BegunWarmup",
    "WarmupAbortedError",
    "begin_warmup",
    "load_with_warmup",
    "run_warmup",
    "warm_in_background",
]
