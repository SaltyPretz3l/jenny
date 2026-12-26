"""Multiplexer routing, validation, and tool fencing for ``subagent.control`` (row 257)."""

from __future__ import annotations

import hashlib
import json
from contextlib import contextmanager
from contextvars import ContextVar, Token
from typing import Any, Callable, Iterator

from sidecar.ai.error_codes import CMP_PROTO_VERSION_MISMATCH
from sidecar.runtime.rpc import result_response, validate_method_version
from sidecar.runtime.subagent_control import (
    MAX_ACTION_ID_CHARS,
    MAX_CHILD_MESSAGE_BYTES,
    MAX_ID_CHARS,
    OWNER_STOP_REASON,
    ChildControlRecord,
    SubagentControlRegistry,
)
from sidecar.runtime.subagent_control_capabilities import (
    get_latched_subagent_control,
    is_subagent_control_hosted,
)

_INVALID_PARAMS_CODE = -32602
_ASCII_PRINTABLE_MIN = 32
_ASCII_DEL = 127
_VALID_ACTIONS = frozenset({"stop", "message"})
_CONTROL_ALLOWED_KEYS = frozenset({
    "accept_version", "action", "action_id", "session_id", "parent_request_id",
    "tool_call_id", "task_id", "agent_id", "attempt_id", "text",
    "expected_provider", "expected_model",
})


def _clean_id(value: Any, *, max_chars: int = MAX_ID_CHARS) -> str:
    if not isinstance(value, str):
        return ""
    text = value.strip()
    if not text or len(text) > max_chars or text != value:
        return ""
    if any(ord(ch) < _ASCII_PRINTABLE_MIN or ord(ch) == _ASCII_DEL for ch in text):
        return ""
    return text


def _input_digest(parts: dict[str, Any]) -> str:
    encoded = json.dumps(parts, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _reject(reason: str, *, status: str = "rejected") -> dict[str, Any]:
    return {"ok": False, "status": status, "reason": reason}


def _validate_message_text(params: dict[str, Any]) -> tuple[str | None, str | None]:
    raw_text = params.get("text")
    if not isinstance(raw_text, str):
        return None, "invalid_text"
    try:
        encoded = raw_text.encode("utf-8")
    except UnicodeEncodeError:
        return None, "invalid_text"
    if not raw_text.strip():
        return None, "empty_message"
    if len(encoded) > MAX_CHILD_MESSAGE_BYTES:
        return None, "message_too_large"
    return raw_text, None


def _dispatch_message_action(
    record: Any, *, action_id: str, base: dict[str, Any], params: dict[str, Any]
) -> dict[str, Any]:
    text, text_error = _validate_message_text(params)
    if text is None:
        return _reject(text_error or "invalid_text", status="not_delivered")
    raw_provider = params.get("expected_provider", "")
    raw_model = params.get("expected_model", "")
    if not isinstance(raw_provider, str) or not isinstance(raw_model, str):
        return _reject("invalid_params")
    expected_provider = raw_provider.strip()
    expected_model = raw_model.strip()
    digest = _input_digest({
        **base, "text": text,
        "expected_provider": expected_provider, "expected_model": expected_model,
    })
    return record.enqueue_message(
        action_id=action_id, text=text, digest=digest,
        expected_provider=expected_provider, expected_model=expected_model,
    )


def dispatch_control_params(
    registry: SubagentControlRegistry, params: dict[str, Any]
) -> dict[str, Any]:
    """Validate closed target tuple and route ``stop`` or ``message`` to *registry*."""
    action = str(params.get("action") or "").strip()
    if action not in _VALID_ACTIONS:
        return _reject("invalid_action")
    action_id = _clean_id(params.get("action_id"), max_chars=MAX_ACTION_ID_CHARS)
    session_id = _clean_id(params.get("session_id"))
    tool_call_id = _clean_id(params.get("tool_call_id"))
    task_id = _clean_id(params.get("task_id"))
    agent_id = _clean_id(params.get("agent_id"))
    attempt_id = _clean_id(params.get("attempt_id"), max_chars=MAX_ACTION_ID_CHARS)
    if not all((action_id, session_id, tool_call_id, task_id, agent_id, attempt_id)):
        return _reject("invalid_params")
    record = registry.get_by_attempt(attempt_id)
    if record is None or not record.matches_target(
        session_id=session_id, tool_call_id=tool_call_id,
        task_id=task_id, agent_id=agent_id, attempt_id=attempt_id,
    ):
        return _reject("target_mismatch")
    base = {
        "action": action, "session_id": session_id, "tool_call_id": tool_call_id,
        "task_id": task_id, "agent_id": agent_id, "attempt_id": attempt_id,
    }
    if action == "stop":
        if any(k in params for k in ("text", "expected_provider", "expected_model")):
            return _reject("invalid_params")
        return record.request_stop(action_id=action_id, digest=_input_digest(base))
    return _dispatch_message_action(record, action_id=action_id, base=base, params=params)


def _control_envelope_rejection(
    params: Any, *, hosted: bool, capabilities: dict[str, Any] | None
) -> dict[str, Any] | None:
    if hosted:
        return _reject("host_not_allowed")
    if not isinstance(params, dict):
        return _reject("invalid_params")
    if not set(params) <= _CONTROL_ALLOWED_KEYS:
        return _reject("unknown_field")
    action = str(params.get("action") or "").strip()
    caps = get_latched_subagent_control() if capabilities is None else capabilities
    if action in _VALID_ACTIONS and caps.get(action) is not True:
        return _reject("capability_disabled")
    return None


def handle_multiplexer_control_request(
    params: Any,
    *,
    lookup_turn: Callable[[str], Any],
    hosted: bool = False,
    capabilities: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Closed-schema handler for ``subagent.control`` on the stdio multiplexer."""
    rejected = _control_envelope_rejection(params, hosted=hosted, capabilities=capabilities)
    if rejected is not None:
        return rejected
    parent_request_id = _clean_id(params.get("parent_request_id"))
    if not parent_request_id:
        return _reject("invalid_params")
    handle = lookup_turn(parent_request_id)
    registry = getattr(handle, "subagent_registry", None) if handle is not None else None
    if not isinstance(registry, SubagentControlRegistry):
        return _reject("turn_not_live", status="already_settled")
    return dispatch_control_params(registry, params)


def route_multiplexer_control_message(multiplexer: Any, envelope: Any) -> None:
    """Validate version and reply on the control lane for ``subagent.control``."""
    version_error = validate_method_version(
        method=envelope.method or "",
        message_id=envelope.message_id,
        params=envelope.params,
        invalid_params_code=_INVALID_PARAMS_CODE,
        version_mismatch_code=CMP_PROTO_VERSION_MISMATCH,
    )
    reply = version_error
    if reply is None and envelope.message_id is not None:
        outcome = handle_multiplexer_control_request(
            envelope.params,
            lookup_turn=multiplexer.lookup_request_handle,
            hosted=(
                bool(getattr(multiplexer, "host_policy_enforced", False))
                or is_subagent_control_hosted()
            ),
            capabilities=getattr(multiplexer, "subagent_control_capabilities", None),
        )
        reply = result_response(envelope.message_id, outcome)
    if reply is not None:
        try:
            multiplexer.send_control(reply)
        except Exception as error:  # noqa: BLE001 - control-lane backpressure is non-fatal.
            multiplexer._log_control_frame_rejected(
                method=envelope.method,
                request_id=None,
                message_id=envelope.message_id,
                error=error,
            )


def ensure_turn_subagent_registry(cancel_handle: Any) -> SubagentControlRegistry | None:
    """Attach (lazily) and return the control registry on a parent turn handle."""
    if cancel_handle is None:
        return None
    registry = getattr(cancel_handle, "subagent_registry", None)
    if isinstance(registry, SubagentControlRegistry):
        return registry
    lock = getattr(cancel_handle, "_lock", None)
    if lock is not None:
        with lock:
            registry = getattr(cancel_handle, "subagent_registry", None)
            if not isinstance(registry, SubagentControlRegistry):
                registry = SubagentControlRegistry()
                cancel_handle.subagent_registry = registry
            return registry
    registry = SubagentControlRegistry()
    try:
        cancel_handle.subagent_registry = registry
    except (AttributeError, TypeError):
        return None
    return registry


_ACTIVE_CHILD_CONTROL: ContextVar[ChildControlRecord | None] = ContextVar(
    "sidecar_active_child_control", default=None,
)


@contextmanager
def bind_active_child_control(record: ChildControlRecord | None) -> Iterator[None]:
    token: Token[ChildControlRecord | None] = _ACTIVE_CHILD_CONTROL.set(record)
    try:
        yield
    finally:
        _ACTIVE_CHILD_CONTROL.reset(token)


def current_active_child_control() -> ChildControlRecord | None:
    return _ACTIVE_CHILD_CONTROL.get()


def wrap_fenced_operation_admission(admission: Any, record: ChildControlRecord | None) -> Any:
    """Block any subsequent tool admission once the child's stop/settle fence closes."""
    if admission is None or record is None:
        return admission
    from sidecar.runtime.chat_models import TerminalChatStateError
    from sidecar.runtime.turn_state import TURN_STATE_CANCELLED

    def _fenced_admit(**fields: Any) -> dict[str, Any]:
        if record.is_fenced():
            raise TerminalChatStateError(
                status=TURN_STATE_CANCELLED,
                message="Stopped by user.",
                terminal_subcode=record.stop_reason or OWNER_STOP_REASON,
            )
        return admission(**fields)

    for attr in ("acquire_resource", "helper_worktree", "helper_batch", "set_execution_context",
                 "tool_hook"):
        value = getattr(admission, attr, None)
        if value is not None:
            setattr(_fenced_admit, attr, value)
    return _fenced_admit


__all__ = [
    "bind_active_child_control",
    "current_active_child_control",
    "dispatch_control_params",
    "ensure_turn_subagent_registry",
    "handle_multiplexer_control_request",
    "route_multiplexer_control_message",
    "wrap_fenced_operation_admission",
]
