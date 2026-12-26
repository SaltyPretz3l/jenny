"""Row 244 S4: ask Electron to run the owner's project hooks for one tool call.

Electron owns the hooks: their definitions, trust and processes. The sidecar sends
``runtime.operation`` with ``kind: "tool_hook"`` on the turn's own request and reads a closed
answer. A lost, late or malformed answer is a failed hook, and a failed hook never stops a
call (owner pick H3), so this module answers ``None`` instead of raising.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any, Callable

from sidecar.protocol import API_VERSION, RUNTIME_OPERATION_TOOL_HOOK_KIND
from sidecar.runtime.reverse_rpc import (
    ReverseRpcError,
    is_exact_schema_version,
    runtime_operation_exchange,
)

logger = logging.getLogger(__name__)

# Which events a turn's project has a hook for; Electron names them on the request.
HOOK_EVENTS = ("pre", "post")
# ``pre`` asks before the approval step, ``start`` again at dispatch, ``post`` after the result.
_PHASES = frozenset({"pre", "start", "post"})
# Above Electron's own worst case: 120 s for all hooks of one event, 10 s to end the last one's
# processes, and the hashing before them. A late answer would also lose the card of a changed guard.
_WAIT_SECONDS = 160.0
_MAX_RESULT_BYTES = 64 * 1024
_MAX_REASON_CHARS = 1000
_MAX_NOTE_CHARS = 2000
_RESULT_FIELDS = frozenset({"schema_version", "status", "operation_id", "tool_hook"})
_ANSWER_FIELDS = frozenset({"decision", "reason", "note", "ran"})
_DECISIONS = frozenset({"allow", "ask", "deny"})


@dataclass(frozen=True, slots=True)
class ToolHookAnswer:
    decision: str = "allow"
    reason: str = ""
    note: str = ""
    ran: bool = False


def tool_hooks_from_params(params: dict[str, Any]) -> tuple[str, ...]:
    """``chat.send`` / command-proposal ``tool_hooks``: a subset of ``HOOK_EVENTS``, or absent."""
    value = params.get("tool_hooks", [])
    if (
        not isinstance(value, list)
        or any(not isinstance(item, str) or item not in HOOK_EVENTS for item in value)
        or len(set(value)) != len(value)
    ):
        raise ValueError("tool_hooks must list 'pre' and/or 'post'")
    return tuple(value)


def _cut(text: str) -> tuple[str, bool]:
    raw = text.encode("utf-8", "replace")
    if len(raw) <= _MAX_RESULT_BYTES:
        return text, False
    return raw[:_MAX_RESULT_BYTES].decode("utf-8", "ignore"), True


def _parse(response: Any, operation_id: str) -> ToolHookAnswer | None:
    result = response.get("result") if hasattr(response, "get") else None
    if (
        not isinstance(result, dict) or set(result) != _RESULT_FIELDS
        or not is_exact_schema_version(result["schema_version"])
        or result["status"] != "ok" or result["operation_id"] != operation_id
    ):
        return None
    answer = result["tool_hook"]
    if (
        not isinstance(answer, dict) or set(answer) != _ANSWER_FIELDS
        or answer["decision"] not in _DECISIONS or not isinstance(answer["ran"], bool)
        or not isinstance(answer["reason"], str) or len(answer["reason"]) > _MAX_REASON_CHARS
        or not isinstance(answer["note"], str) or len(answer["note"]) > _MAX_NOTE_CHARS
    ):
        return None
    return ToolHookAnswer(**answer)


def request_tool_hook(  # noqa: PLR0913 - one wire request, explicit fields.
    *,
    request_id: str,
    session_id: str,
    operation_id: str,
    phase: str,
    tool_name: str,
    arguments: dict[str, Any],
    write_message: Callable[[dict[str, Any]], None] | None,
    response_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None,
    cancel_handle: Any = None,
    helper: bool = False,
    approved: bool = False,
    result: tuple[bool, str] | None = None,
) -> ToolHookAnswer | None:
    """The hooks' answer for one call, or ``None`` when no usable answer came back."""
    if phase not in _PHASES or not operation_id:
        return None
    params: dict[str, Any] = {
        "schema_version": 1,
        "kind": RUNTIME_OPERATION_TOOL_HOOK_KIND,
        "request_id": request_id,
        "session_id": session_id,
        "operation_id": operation_id,
        "phase": phase,
        "tool_name": tool_name,
        "arguments": arguments,
        "helper": helper,
        "api_version": API_VERSION,
    }
    if approved:
        params["approved"] = True
    if result is not None:
        output, truncated = _cut(result[1])
        params["result"] = {"success": result[0], "output": output, "truncated": truncated}
    try:
        response = runtime_operation_exchange(
            params=params, write_message=write_message,
            response_reader_factory=response_reader_factory,
            cancel_handle=cancel_handle, timeout_seconds=_WAIT_SECONDS,
        )
    except ReverseRpcError as error:
        logger.warning("tool_hook_exchange_failed", extra={"phase": phase, "stage": error.stage})
        return None
    answer = _parse(response, operation_id)
    if answer is None:
        logger.warning("tool_hook_answer_invalid", extra={"phase": phase})
    return answer


def tool_hook_callback(
    events: tuple[str, ...], **request: Any
) -> Callable[..., ToolHookAnswer | None] | None:
    """The turn's hook question, bound to its request; ``None`` when the project has no hook."""
    if not events:
        return None

    def _ask(*, phase: str, **fields: Any) -> ToolHookAnswer | None:
        if ("post" if phase == "post" else "pre") not in events:
            return None
        return request_tool_hook(phase=phase, **request, **fields)

    return _ask


__all__ = [
    "HOOK_EVENTS", "ToolHookAnswer", "request_tool_hook", "tool_hook_callback",
    "tool_hooks_from_params",
]
