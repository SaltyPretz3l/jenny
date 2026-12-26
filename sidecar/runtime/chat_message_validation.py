"""Structural validation for chat.send message history."""

from __future__ import annotations

import json
from typing import Any

from sidecar.ai.context.context_rows import (
    CONTEXT_ROLE,
    SESSION_HANDOFF_KIND,
    context_row_error,
)

_ALLOWED_MESSAGE_ROLES = frozenset({"system", "user", "assistant", "tool"})
_AUXILIARY_MESSAGE_ROLES = _ALLOWED_MESSAGE_ROLES | frozenset({CONTEXT_ROLE})
# Work bound, not a history policy: compaction is token-driven and runs after this check, so a
# cap a real chat can reach strands it. 16,384 rows fill the 2 MiB semantic byte ceiling at
# 128 bytes each. Electron narrows a longer history before it sends
# (MAX_CHAT_SEND_MESSAGES in services/backend/chat-send-frame-budget.js, kept equal by test).
MAX_CHAT_MESSAGES_PER_REQUEST = 16_384
# Compact and handoff read untrimmed history, still bounded by the transport frame. Higher than
# the chat.send cap so that "Compact now" still works on a chat whose sends are being narrowed.
MAX_AUXILIARY_MESSAGES = 65_536
# 1 MiB (owner, 2026-11-24, row 200 S3): a pasted ~100K-token document is about 434 KB, which the
# 256 KiB cap refused; the stdio frame cap (sidecar/server.py, 10 MiB) still bounds the request.
MAX_MESSAGE_CONTENT_BYTES = 1024 * 1024
# Allow modest metadata overhead alongside a max-size content field while bounding extra fields.
MAX_MESSAGE_TOTAL_BYTES = MAX_MESSAGE_CONTENT_BYTES + 256 * 1024
MAX_TOOL_CALLS_PER_MESSAGE = 128


def _message_path(index: int, field: str | None = None) -> str:
    base = f"chat.send params.messages[{index}]"
    return f"{base}.{field}" if field else base


def _non_empty_string(value: Any) -> str | None:
    if isinstance(value, str):
        normalized = value.strip()
        return normalized or None
    return None


def _tool_call_name(candidate: dict[str, Any]) -> str | None:
    direct = _non_empty_string(candidate.get("name")) or _non_empty_string(candidate.get("tool_id"))
    if direct is not None:
        return direct
    function = candidate.get("function")
    if isinstance(function, dict):
        return _non_empty_string(function.get("name"))
    return None


def _tool_call_identifier(candidate: dict[str, Any]) -> str | None:
    return _non_empty_string(candidate.get("id")) or _non_empty_string(candidate.get("call_id"))


def _validate_string_when_present(
    candidate: dict[str, Any],
    *,
    key: str,
    path: str,
) -> None:
    value = candidate.get(key)
    if key in candidate and value is not None and not isinstance(value, str):
        raise ValueError(f"{path} must be a string when provided.")


def _content_size_bytes(value: Any) -> int:
    if value is None:
        return 0
    if isinstance(value, str):
        return len(value.encode("utf-8"))
    try:
        encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError):
        encoded = str(value)
    return len(encoded.encode("utf-8"))


def _validate_single_assistant_tool_call(raw_call: Any, index: int, call_index: int) -> None:
    call_path = _message_path(index, f"tool_calls[{call_index}]")
    if not isinstance(raw_call, dict):
        raise ValueError(f"{call_path} must be an object.")
    if _tool_call_name(raw_call) is None:
        raise ValueError(f"{call_path} must include a tool name.")
    if _tool_call_identifier(raw_call) is None:
        raise ValueError(f"{call_path} must include a non-empty call id.")
    for key in ("id", "call_id", "tool_id", "name"):
        _validate_string_when_present(raw_call, key=key, path=f"{call_path}.{key}")
    function = raw_call.get("function")
    if function is not None and not isinstance(function, dict):
        raise ValueError(f"{call_path}.function must be an object when provided.")
    if isinstance(function, dict):
        _validate_string_when_present(function, key="name", path=f"{call_path}.function.name")
    raw_arguments = raw_call.get("arguments")
    if raw_arguments is None and isinstance(function, dict):
        raw_arguments = function.get("arguments")
    if raw_arguments is not None and not isinstance(raw_arguments, (dict, str)):
        raise ValueError(f"{call_path}.arguments must be an object or string when provided.")
    if _content_size_bytes(raw_arguments) > MAX_MESSAGE_CONTENT_BYTES:
        raise ValueError(f"{call_path}.arguments must be at most {MAX_MESSAGE_CONTENT_BYTES} bytes.")


def _validate_assistant_tool_calls(tool_calls: Any, index: int) -> None:
    if not isinstance(tool_calls, list):
        raise ValueError(f"{_message_path(index, 'tool_calls')} must be a list when provided.")
    if len(tool_calls) > MAX_TOOL_CALLS_PER_MESSAGE:
        raise ValueError(
            f"{_message_path(index, 'tool_calls')} must include at most "
            f"{MAX_TOOL_CALLS_PER_MESSAGE} entries."
        )
    for call_index, raw_call in enumerate(tool_calls):
        _validate_single_assistant_tool_call(raw_call, index, call_index)


def _validate_tool_message(message: dict[str, Any], index: int) -> None:
    tool_call_id = _non_empty_string(message.get("tool_call_id"))
    if tool_call_id is None:
        raise ValueError(f"{_message_path(index, 'tool_call_id')} is required for tool messages.")
    _validate_string_when_present(message, key="name", path=_message_path(index, "name"))


def _validate_context_message(
    message: dict[str, Any], index: int, *, messages_enabled: bool, handoff_enabled: bool
) -> None:
    handoff = message.get("kind") == SESSION_HANDOFF_KIND
    if not (handoff_enabled if handoff else messages_enabled):
        capability = SESSION_HANDOFF_KIND if handoff else "session_messages"
        raise ValueError(
            f"{_message_path(index, 'role')} context rows require the negotiated "
            f"{capability} capability."
        )
    reason = context_row_error(message)
    if reason is not None:
        label = "session handoff" if handoff else "session message"
        raise ValueError(f"{_message_path(index)} is not a valid {label}: {reason}.")


def validate_chat_messages(
    messages: Any,
    *,
    session_messages_enabled: bool = False,
    session_handoff_enabled: bool = False,
) -> None:
    if not isinstance(messages, list):
        raise ValueError("chat.send params.messages must be a list.")
    if len(messages) > MAX_CHAT_MESSAGES_PER_REQUEST:
        raise ValueError(
            "chat.send params.messages must include at most "
            f"{MAX_CHAT_MESSAGES_PER_REQUEST} entries."
        )
    for index, raw_message in enumerate(messages):
        if not isinstance(raw_message, dict):
            raise ValueError(f"{_message_path(index)} must be an object.")
        content_size = _content_size_bytes(raw_message.get("content"))
        if content_size > MAX_MESSAGE_CONTENT_BYTES:
            raise ValueError(
                f"{_message_path(index, 'content')} must be at most "
                f"{MAX_MESSAGE_CONTENT_BYTES} bytes."
            )
        if _content_size_bytes(raw_message) > MAX_MESSAGE_TOTAL_BYTES:
            raise ValueError(
                f"{_message_path(index)} must be at most {MAX_MESSAGE_TOTAL_BYTES} bytes."
            )
        role = _non_empty_string(raw_message.get("role"))
        if role is None:
            raise ValueError(f"{_message_path(index, 'role')} is required.")
        normalized_role = role.lower()
        raw_message["role"] = normalized_role
        if normalized_role == CONTEXT_ROLE:
            _validate_context_message(
                raw_message,
                index,
                messages_enabled=session_messages_enabled,
                handoff_enabled=session_handoff_enabled,
            )
            continue
        if normalized_role not in _ALLOWED_MESSAGE_ROLES:
            allowed = ", ".join(sorted(_ALLOWED_MESSAGE_ROLES))
            raise ValueError(f"{_message_path(index, 'role')} must be one of: {allowed}.")
        if normalized_role == "assistant" and "tool_calls" in raw_message:
            _validate_assistant_tool_calls(raw_message.get("tool_calls"), index)
        if normalized_role == "tool":
            _validate_tool_message(raw_message, index)


def validate_auxiliary_messages(messages: Any, *, method: str) -> list[dict[str, Any]]:
    """Validate count, role, and size bounds for auxiliary RPC message lists (JB-208)."""
    if not isinstance(messages, list):
        return []
    if len(messages) > MAX_AUXILIARY_MESSAGES:
        raise ValueError(
            f"{method} params.messages must include at most {MAX_AUXILIARY_MESSAGES} entries."
        )
    valid: list[dict[str, Any]] = []
    for index, raw_message in enumerate(messages):
        if not isinstance(raw_message, dict):
            continue
        if _content_size_bytes(raw_message.get("content")) > MAX_MESSAGE_CONTENT_BYTES:
            raise ValueError(
                f"{method} params.messages[{index}].content must be at most "
                f"{MAX_MESSAGE_CONTENT_BYTES} bytes."
            )
        if _content_size_bytes(raw_message) > MAX_MESSAGE_TOTAL_BYTES:
            raise ValueError(
                f"{method} params.messages[{index}] must be at most "
                f"{MAX_MESSAGE_TOTAL_BYTES} bytes."
            )
        role = _non_empty_string(raw_message.get("role"))
        if role is None or role.lower() not in _AUXILIARY_MESSAGE_ROLES:
            allowed = ", ".join(sorted(_AUXILIARY_MESSAGE_ROLES))
            raise ValueError(f"{method} params.messages[{index}].role must be one of: {allowed}.")
        valid.append({**raw_message, "role": role.lower()})
    return valid
