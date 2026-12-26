"""Re-initialize on one cancellable lifecycle worker so the dispatch loop stays live.

A later ``initialize`` (the process is initialized and the multiplexer exists)
is how the app loads or switches a model, and ``BrainContainer.configure()``
can block for minutes. Run inline, it kept ``chat.cancel``, ``models.resident``,
``hardware.*`` and ``shutdown`` unread and could not be cancelled (C5).

Ownership: the loop thread owns the ordered pending queue, the in-flight job
and every dispatch decision. The worker thread only runs the request, answers
it, and parks its outcome's ``initialized`` flag in a lock-guarded slot; the
loop collects that slot on its next read, so the flag follows an offloaded
``initialize`` exactly as it follows an inline one.

Slots: a request waits only for a load of the stack slot it names (row 212), so a
turn on the first stack starts at once while the second one loads.

Ordering: requests that would have waited in the stdin pipe behind an inline
``initialize`` queue in arrival order, interleaved with queued initializes,
and are released to the loop's normal dispatch one at a time once nothing is
in flight. ``shutdown``, ``$/cancelRequest``, the multiplexer's own control
notifications and every non-inference auxiliary method are answered at once.

Wake-up: while an ``initialize`` is in flight or work is queued, the loop reads
with a short timeout (``POLL_SECONDS``) instead of blocking, so a finished
worker is noticed without any change to the multiplexer.
"""

from __future__ import annotations

import logging
import queue
import threading
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from functools import partial
from typing import Any

from sidecar.protocol import (
    CHAT_COMPACT_METHOD,
    INITIALIZE_METHOD,
    JSONRPC_VERSION,
    MODELS_UNLOAD_METHOD,
    SHUTDOWN_METHOD,
)
from sidecar.runtime.multiplexer import TurnCancellationHandle
from sidecar.runtime.server_auxiliary_workers import (
    AUXILIARY_FAMILY_BY_METHOD,
    AUXILIARY_WORKER_METHODS,
    AuxiliaryWorkerGate,
    _cancelled_response,
    process_message_transport_options,
)
from sidecar.runtime.stack_slot_requests import slot_of

POLL_SECONDS = 0.05
LIFECYCLE_WORKER_THREAD_NAME = "sidecar-lifecycle-worker"
JSONRPC_CANCEL_REQUEST_METHOD = "$/cancelRequest"
# chat.compact has its own worker set rather than a family, but it runs a model
# inference against the container being reconfigured, so it waits like one.
_INFERENCE_CLASS_METHODS = frozenset(
    {CHAT_COMPACT_METHOD}
    | {method for method, family in AUXILIARY_FAMILY_BY_METHOD.items() if family == "inference"}
)
# models.unload is not answered beside an initialize: it runs after it, so it clears whatever the
# initialize published rather than the stack it was about to replace. It does not cancel it:
# Electron cancels a load it replaces, and a config refresh in flight must finish.
PASS_THROUGH_METHODS = (
    (AUXILIARY_WORKER_METHODS - _INFERENCE_CLASS_METHODS) - {MODELS_UNLOAD_METHOD}
) | {SHUTDOWN_METHOD}
_INITIALIZE = "initialize"
_DEFERRED = "deferred"


def internal_error_response(message_id: Any, error: BaseException) -> dict[str, Any]:
    """The internal-error answer of the dispatch loop, shared so both paths match."""
    return {
        "jsonrpc": JSONRPC_VERSION,
        "id": message_id,
        "error": {"code": -32603, "message": f"internal error: {type(error).__name__}"},
    }


@dataclass
class _Job:
    message: dict[str, Any]
    handle: TurnCancellationHandle
    transport: Any
    initialized: bool
    started_at: float


def _same_id(left: Any, right: Any) -> bool:
    return left is not None and type(left) is type(right) and left == right


def _succeeded(outcome: Any) -> bool:
    response = getattr(outcome, "response", None)
    return isinstance(response, dict) and "result" in response


class LifecycleWorker:
    """One dedicated thread for later initializes, plus the loop's deferral queue."""

    def __init__(
        self,
        request_runner: Callable[..., Any],
        send_outcome: Callable[..., None],
        logger: logging.Logger,
    ) -> None:
        self._runner = request_runner
        self._send_outcome = send_outcome
        self._logger = logger
        # Closed before the shutdown acknowledgement, so nothing lands after it.
        self._gate = AuxiliaryWorkerGate()
        self._jobs: queue.Queue[_Job | None] = queue.Queue()
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()
        self._finished: tuple[_Job, bool] | None = None
        # Loop-thread state below.
        self._pending: deque[tuple[str, dict[str, Any], Any]] = deque()
        self._inflight: _Job | None = None
        self._released: dict[str, Any] | None = None
        self._flag: bool | None = None
        self._closed = False

    @property
    def busy(self) -> bool:
        return self._inflight is not None or bool(self._pending)

    def threads(self) -> set[threading.Thread]:
        return {self._thread} if self._thread is not None else set()

    # -- loop thread -------------------------------------------------------
    def next_request(
        self, multiplexer: Any, initialized: bool
    ) -> tuple[dict[str, Any], bool]:
        """Return the next message to dispatch and the loop's ``initialized`` flag."""
        while True:
            self._collect()
            released = self._advance(self._current(initialized))
            if released is not None:
                return released, self._hand_over(initialized)
            if not self.busy:
                return multiplexer.read_request(), self._hand_over(initialized)
            try:
                message = multiplexer.read_request(timeout_seconds=POLL_SECONDS)
            except TimeoutError:
                continue
            return message, self._hand_over(initialized)

    def admit(self, message: dict[str, Any], *, multiplexer: Any, initialized: bool) -> bool:
        """Take a message off the normal dispatch path; False leaves it to the loop."""
        if message is self._released:
            self._released = None
            return False
        method = message.get("method")
        if method == JSONRPC_CANCEL_REQUEST_METHOD:
            self._cancel(message.get("params"))
            return False
        if multiplexer is None or not initialized or self._closed:
            return False
        if method == INITIALIZE_METHOD:
            if self.busy:
                self._pending.append((_INITIALIZE, message, multiplexer))
            else:
                self._submit(message, multiplexer, initialized)
            return True
        if method in PASS_THROUGH_METHODS or slot_of(message) not in self._loading_slots():
            return False
        self._pending.append((_DEFERRED, message, multiplexer))
        return True

    def close(self) -> None:
        """Cancel the running initialize, drop queued work, stop the worker (idempotent)."""
        if self._closed:
            return
        self._closed = True
        self._gate.close()
        inflight = self._inflight
        if inflight is not None:
            inflight.handle.cancel(reason="service_stop")
        dropped = [kind for kind, _message, _transport in self._pending]
        self._pending.clear()
        if self._thread is not None:
            self._jobs.put(None)
        if inflight is not None or dropped:
            self._logger.info(
                "Lifecycle worker closed with work outstanding",
                extra={
                    "event": "sidecar.runtime.lifecycle_worker_closed",
                    "cancelled_inflight": inflight is not None,
                    "dropped_initialize_count": dropped.count(_INITIALIZE),
                    "dropped_deferred_count": dropped.count(_DEFERRED),
                },
            )

    def _cancel(self, params: Any) -> None:
        target = params.get("id") if isinstance(params, dict) else None
        inflight = self._inflight
        if inflight is not None and _same_id(inflight.message.get("id"), target):
            inflight.handle.cancel(reason="sidecar_cancel")
            return
        for entry in list(self._pending):
            kind, queued, transport = entry
            if kind == _INITIALIZE and _same_id(queued.get("id"), target):
                self._pending.remove(entry)
                self._log_cancelled(queued=True, elapsed_ms=0)
                self._deliver(partial(transport.send_control, _cancelled_response(target)))
                return

    def _collect(self) -> None:
        with self._lock:
            finished, self._finished = self._finished, None
        if finished is not None:
            job, self._flag = finished
            if job is self._inflight:
                self._inflight = None

    def _current(self, initialized: bool) -> bool:
        return initialized if self._flag is None else self._flag

    def _hand_over(self, initialized: bool) -> bool:
        current, self._flag = self._current(initialized), None
        return current

    def _loading_slots(self) -> list[Any]:
        """The stack slots a running or queued initialize will replace."""
        loading = [message for kind, message, _transport in self._pending if kind == _INITIALIZE]
        if self._inflight is not None:
            loading.append(self._inflight.message)
        return [slot_of(message) for message in loading]

    def _advance(self, initialized: bool) -> dict[str, Any] | None:
        # In arrival order, but a request waits only for a load of its own slot.
        if self._closed:
            return None
        loading = [slot_of(self._inflight.message)] if self._inflight is not None else []
        for entry in list(self._pending):
            kind, message, transport = entry
            if kind == _INITIALIZE:
                if self._inflight is None:
                    self._pending.remove(entry)
                    self._submit(message, transport, initialized)
                loading.append(slot_of(message))
            elif slot_of(message) not in loading:
                self._pending.remove(entry)
                self._released = message
                return message
        return None

    def _submit(self, message: dict[str, Any], transport: Any, initialized: bool) -> None:
        if self._thread is None:
            self._thread = threading.Thread(
                target=self._work, name=LIFECYCLE_WORKER_THREAD_NAME, daemon=True
            )
            self._thread.start()
        handle = TurnCancellationHandle(request_id=str(message.get("id")))
        self._inflight = _Job(message, handle, transport, initialized, time.monotonic())
        self._jobs.put(self._inflight)

    # -- worker thread -----------------------------------------------------
    def _work(self) -> None:
        while True:
            job = self._jobs.get()
            if job is None:
                return
            outcome_initialized = self._run(job)
            with self._lock:
                self._finished = (job, outcome_initialized)

    def _run(self, job: _Job) -> bool:
        # Imported on first use, off the startup path; engines read it in load_model.
        from sidecar.ai.engines.load_cancel import bind_load_cancel_handle

        try:
            job.handle.raise_if_cancelled()
            with bind_load_cancel_handle(job.handle):
                outcome = self._runner(
                    job.message,
                    job.initialized,
                    cancel_handle=job.handle,
                    **process_message_transport_options(job.transport),
                )
        except Exception as error:  # noqa: BLE001 -- every exit answers the request once
            if job.handle.cancelled:
                self._answer_cancelled(job)
            else:
                self._logger.exception("fatal initialize worker error")
                response = internal_error_response(job.message.get("id"), error)
                if response["id"] is not None:
                    self._deliver(lambda: job.transport.send_control(response))
            return job.initialized
        # A success means configure published the new stack before the cancel (it refuses to
        # publish a cancelled load), so the load stands and the answer must say so.
        if job.handle.cancelled and not _succeeded(outcome):
            self._answer_cancelled(job)
        else:
            if job.handle.cancelled:
                self._logger.info(
                    "Initialize cancel arrived after the load finished",
                    extra={"event": "sidecar.runtime.lifecycle_cancel_too_late"},
                )
            self._deliver(lambda: self._send_outcome(outcome, multiplexer=job.transport))
        return bool(outcome.initialized)

    def _answer_cancelled(self, job: _Job) -> None:
        self._log_cancelled(
            queued=False, elapsed_ms=int((time.monotonic() - job.started_at) * 1000)
        )
        message_id = job.message.get("id")
        if message_id is not None:
            self._deliver(lambda: job.transport.send_control(_cancelled_response(message_id)))

    def _log_cancelled(self, *, queued: bool, elapsed_ms: int) -> None:
        self._logger.info(
            "Initialize cancelled",
            extra={
                "event": "sidecar.runtime.lifecycle_initialize_cancelled",
                "queued": queued,
                "elapsed_ms": elapsed_ms,
            },
        )

    def _deliver(self, callback: Callable[[], None]) -> None:
        try:
            self._gate.deliver(callback)
        except Exception as error:  # noqa: BLE001 -- a lost answer must not kill a thread
            self._logger.warning(
                "Lifecycle worker could not deliver an answer",
                extra={
                    "event": "sidecar.runtime.lifecycle_delivery_failed",
                    "error_type": type(error).__name__,
                },
            )


__all__ = [
    "LifecycleWorker",
    "PASS_THROUGH_METHODS",
    "POLL_SECONDS",
    "internal_error_response",
]
