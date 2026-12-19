"""Cross-thread cancellation and wake slots for the builtin MCP server's active tool calls.

The builtin server dispatches ``tools/call`` requests concurrently on a bounded
worker pool while a reader thread keeps draining stdin.  When the reader observes
a ``notifications/cancelled`` for an in-flight request it sets the abort event
registered for that ``request_id``; long-running tool handlers (``run_command``)
poll their own call's event through :func:`current_abort_event` (backed by a
per-call :class:`contextvars.ContextVar`) and abort their owned subprocess.

The registry also remembers bounded cancellations that arrive *before* the
worker registers its call (the reader thread can outrun dispatch), so
``begin_tool_call`` returns an already-set event instead of losing the
cancellation to the race.

Agent steering (row 180) adds a second, per-call WAKE event next to the abort
event. The reader thread sets it on ``notifications/jenny_wake`` (the person
sent a message); a background-job wait polls it through :func:`current_wake_event`
and ends early while the job keeps running. A wake never aborts a call, and a
call's wake never outlives the call.
"""

from __future__ import annotations

import threading
from contextvars import ContextVar

_lock = threading.Lock()
# Maps normalized request key -> (raw_request_id, abort_event, wake_event).
_active_calls: dict[str, tuple[object, threading.Event, threading.Event]] = {}
_CURRENT_REQUEST_KEY: ContextVar[str | None] = ContextVar(
    "builtin_cancel_request_key", default=None
)
_CURRENT_ABORT_EVENT: ContextVar[threading.Event | None] = ContextVar(
    "builtin_abort_event", default=None
)
_CURRENT_WAKE_EVENT: ContextVar[threading.Event | None] = ContextVar(
    "builtin_wake_event", default=None
)
_MAX_PRE_CANCELLED_REQUESTS = 128
_pre_cancelled_request_ids: list[object] = []
_pre_woken_request_ids: list[object] = []


def _ids_match(left: object, right: object) -> bool:
    if left is None or right is None:
        return False
    # JSON-RPC ids survive a JSON round trip, but int/str drift between the
    # transport and a hand-written client must not defeat cancellation.
    return left == right or str(left) == str(right)


def _request_key(request_id: object) -> str | None:
    if request_id is None:
        return None
    return str(request_id)


def begin_tool_call(request_id: object) -> threading.Event:
    """Register one in-flight call on the current thread/context and return its abort event."""
    event = threading.Event()
    wake = threading.Event()
    key = _request_key(request_id)
    with _lock:
        if key is not None:
            _active_calls[key] = (request_id, event, wake)
        for index, woken_id in enumerate(_pre_woken_request_ids):
            if _ids_match(woken_id, request_id):
                _pre_woken_request_ids.pop(index)
                wake.set()
                break
        for index, cancelled_id in enumerate(_pre_cancelled_request_ids):
            if _ids_match(cancelled_id, request_id):
                _pre_cancelled_request_ids.pop(index)
                event.set()
                break
    _CURRENT_REQUEST_KEY.set(key)
    _CURRENT_ABORT_EVENT.set(event)
    _CURRENT_WAKE_EVENT.set(wake)
    return event


def end_tool_call(request_id: object = None) -> None:
    """Clear the current call's slot once it has produced its response."""
    current_abort = _CURRENT_ABORT_EVENT.get()
    key = _request_key(request_id) if request_id is not None else _CURRENT_REQUEST_KEY.get()
    with _lock:
        if key is not None:
            entry = _active_calls.get(key)
            if entry is not None and (current_abort is None or entry[1] is current_abort):
                _active_calls.pop(key, None)
        if request_id is None and current_abort is None and not _active_calls:
            _pre_cancelled_request_ids.clear()
            _pre_woken_request_ids.clear()
    _CURRENT_REQUEST_KEY.set(None)
    _CURRENT_ABORT_EVENT.set(None)
    _CURRENT_WAKE_EVENT.set(None)


def cancel_all() -> int:
    """Abort every currently active tool call (used during non-EOF shutdown)."""
    with _lock:
        entries = list(_active_calls.values())
        for _, abort_event, _ in entries:
            abort_event.set()
        return len(entries)


def is_pre_cancelled(request_id: object) -> bool:
    """True when a cancellation for *request_id* arrived before dispatch started."""
    if request_id is None:
        return False
    with _lock:
        return any(
            _ids_match(cancelled_id, request_id)
            for cancelled_id in _pre_cancelled_request_ids
        )


def consume_pre_cancelled(request_id: object) -> bool:
    """Pop and return True when *request_id* was cancelled before dispatch (JB-185)."""
    if request_id is None:
        return False
    with _lock:
        for index, cancelled_id in enumerate(_pre_cancelled_request_ids):
            if _ids_match(cancelled_id, request_id):
                del _pre_cancelled_request_ids[index]
                return True
        return False


def cancel_request(request_id: object) -> bool:
    """Abort the matching in-flight call; remember an early cancellation.

    Returns True when an active call was aborted.
    """
    key = _request_key(request_id)
    if key is None:
        return False
    with _lock:
        entry = _active_calls.get(key)
        if entry is not None and _ids_match(entry[0], request_id):
            entry[1].set()
            return True
        if not any(
            _ids_match(cancelled_id, request_id)
            for cancelled_id in _pre_cancelled_request_ids
        ):
            if len(_pre_cancelled_request_ids) >= _MAX_PRE_CANCELLED_REQUESTS:
                _pre_cancelled_request_ids.pop(0)
            _pre_cancelled_request_ids.append(request_id)
    return False


def wake_request(request_id: object) -> bool:
    """Wake the matching in-flight call (a person's message arrived); remember an early wake.

    Returns True when an active call was woken. Never sets the abort event.
    """
    key = _request_key(request_id)
    if key is None:
        return False
    with _lock:
        entry = _active_calls.get(key)
        if entry is not None and _ids_match(entry[0], request_id):
            entry[2].set()
            return True
        if not any(_ids_match(woken_id, request_id) for woken_id in _pre_woken_request_ids):
            if len(_pre_woken_request_ids) >= _MAX_PRE_CANCELLED_REQUESTS:
                _pre_woken_request_ids.pop(0)
            _pre_woken_request_ids.append(request_id)
    return False


def current_wake_event() -> threading.Event | None:
    """Wake event of the current thread's in-flight tool call, if any."""
    return _CURRENT_WAKE_EVENT.get()


def current_abort_event() -> threading.Event | None:
    """Abort event of the current thread's in-flight tool call, if any."""
    return _CURRENT_ABORT_EVENT.get()
