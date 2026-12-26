"""Row 257 1B: live loop events from a helper's own request to its parent's delegate call.

A helper started through ``helper_batch`` runs as its own chat request in this
process. The parent's ``delegate`` call registers one sink per task while it waits;
the helper's request looks its sink up by the identity Electron gave it and feeds it
the same loop events an in-process child would. A missing sink (sidecar replaced,
parent gone) only means no live frames: the helper still runs and settles.
"""

from __future__ import annotations

import threading
from typing import Any, Callable

HelperKey = tuple[str, str, int]
# Three tasks per delegate call and a handful of live parents; a full table drops new sinks.
_MAX_SINKS = 64
_LOCK = threading.Lock()
_SINKS: dict[HelperKey, Callable[[Any], None]] = {}


def register_helper_sink(
    parent_request_id: str, tool_call_id: str, ordinal: int, sink: Callable[[Any], None],
) -> Callable[[], None]:
    """Register ``sink`` for one task; the returned callable removes it (idempotent)."""

    key = (parent_request_id, tool_call_id, ordinal)
    with _LOCK:
        if len(_SINKS) < _MAX_SINKS or key in _SINKS:
            _SINKS[key] = sink

    def _unregister() -> None:
        with _LOCK:
            if _SINKS.get(key) is sink:
                del _SINKS[key]

    return _unregister


def feed_helper_sink(parent_request_id: str, tool_call_id: str, ordinal: int, event: Any) -> None:
    """Pass one loop event to the registered sink, if any. Never raises."""

    with _LOCK:
        sink = _SINKS.get((parent_request_id, tool_call_id, ordinal))
    if sink is None:
        return
    try:
        sink(event)
    except Exception:  # noqa: BLE001 - a display sink cannot fail the helper's turn.
        return


def registered_sink_count() -> int:
    with _LOCK:
        return len(_SINKS)
