"""Per-call foreground tool cancellation (row 259): ``session.tool_call_cancelled``.

When the user stops a long-running foreground ``run_command``, ``run_temp_script``, or
``python_execute`` call from the Runs panel or the active chat tool row, Electron sends the
unversioned ``session.tool_call_cancelled`` notification with ``{session_id, tool_call_id}``
(and optional ``request_id``). The multiplexer's stdin reader thread routes it here, which
signals the armed MCP stdio cancel callback for that exact ``tool_call_id`` without
cancelling the enclosing turn. The builtin MCP server aborts the child process tree and
returns ``CMP-TOOL-COMMAND-ABORTED`` as a normal tool error so the model can recover.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from typing import Any

from sidecar.protocol import SESSION_TOOL_CALL_CANCELLED_METHOD

_MAX_PRE_CANCELLED = 64
_MAX_ID_CHARS = 128


def _clean_id(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    cleaned = value.strip()
    if not cleaned or len(cleaned) > _MAX_ID_CHARS:
        return ""
    return cleaned


class PendingToolCallCancelRegistry:
    """Thread-safe per-turn registry mapping in-flight ``tool_call_id`` to its cancel callback."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._listeners: dict[str, list[Callable[[], None]]] = {}
        self._cancelled: list[str] = []

    def arm(self, tool_call_id: str, callback: Callable[[], None]) -> Callable[[], None]:
        """Arm a cancel callback for ``tool_call_id``; returns a remover.

        If ``tool_call_id`` was already cancelled before arming, invokes ``callback`` once
        immediately outside the lock and returns a no-op remover.
        """
        call_id = _clean_id(tool_call_id)
        if not call_id or not callable(callback):
            return lambda: None
        already_cancelled = False
        with self._lock:
            if call_id in self._cancelled:
                already_cancelled = True
            else:
                self._listeners.setdefault(call_id, []).append(callback)
        if already_cancelled:
            callback()
            return lambda: None

        def remove() -> None:
            with self._lock:
                callbacks = self._listeners.get(call_id)
                if not callbacks:
                    return
                try:
                    callbacks.remove(callback)
                except ValueError:
                    return
                if not callbacks:
                    self._listeners.pop(call_id, None)

        return remove

    def cancel(self, tool_call_id: str) -> bool:
        """Signal any armed listener for ``tool_call_id`` and remember an early cancel."""
        call_id = _clean_id(tool_call_id)
        if not call_id:
            return False
        callbacks: list[Callable[[], None]] = []
        with self._lock:
            if call_id not in self._cancelled:
                self._cancelled.append(call_id)
                if len(self._cancelled) > _MAX_PRE_CANCELLED:
                    self._cancelled.pop(0)
            callbacks = list(self._listeners.pop(call_id, ()))
        for callback in callbacks:
            try:
                callback()
            except Exception:  # noqa: BLE001 - best-effort notification callback
                pass
        return bool(callbacks)

    def is_cancelled(self, tool_call_id: str) -> bool:
        call_id = _clean_id(tool_call_id)
        if not call_id:
            return False
        with self._lock:
            return call_id in self._cancelled


def admit_tool_call_cancelled(
    params: Any,
    lookup_turn: Callable[[str], Any],
    logger: logging.Logger,
    *,
    lookup_request: Callable[[str], Any] | None = None,
) -> bool:
    """Route ``session.tool_call_cancelled`` to the live turn's per-call cancel registry."""
    if not isinstance(params, dict):
        return False
    session_id = _clean_id(params.get("session_id"))
    tool_call_id = _clean_id(params.get("tool_call_id"))
    request_id = _clean_id(params.get("request_id"))
    if not tool_call_id or (not session_id and not request_id):
        return False
    # Prefer exact request_id lookup so child/auxiliary subagent turns are reachable (JB-120).
    handle = lookup_request(request_id) if (request_id and callable(lookup_request)) else None
    if handle is None and session_id:
        candidate = lookup_turn(session_id)
        if candidate is not None:
            cand_req = str(getattr(candidate, "request_id", "") or "").strip()
            if not request_id or not cand_req or cand_req == request_id:
                handle = candidate
    if handle is None:
        logger.warning(
            "Dropped session.tool_call_cancelled notification: no matching active turn",
            extra={
                "event": "sidecar.runtime.tool_call_cancelled.dropped",
                "session_id": session_id,
                "tool_call_id": tool_call_id,
                "request_id": request_id,
            },
        )
        return False
    registry = getattr(handle, "tool_call_cancels", None)
    if registry is None or not callable(getattr(registry, "cancel", None)):
        return False
    dispatched = bool(registry.cancel(tool_call_id))
    logger.info(
        "Processed session.tool_call_cancelled notification",
        extra={
            "event": "sidecar.runtime.tool_call_cancelled",
            "session_id": session_id,
            "tool_call_id": tool_call_id,
            "dispatched": dispatched,
        },
    )
    return True


__all__ = [
    "PendingToolCallCancelRegistry",
    "SESSION_TOOL_CALL_CANCELLED_METHOD",
    "admit_tool_call_cancelled",
]
