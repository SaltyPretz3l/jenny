"""Chat-workspace capability negotiation for ``initialize``.

Electron sends the chat-workspace capabilities it wants to use in the top-level
``chat_workspace_capabilities`` initialize parameter; the sidecar answers with
the intersection of that request and what it has implemented and qualified.
A malformed, missing or hosted request negotiates the empty form, so a missing
capability disables new producer/context paths without any fallback to user
text or system overlays.

This module is pure: no Electron, renderer or container imports.
"""

from __future__ import annotations

from typing import Any
from weakref import WeakKeyDictionary

_MID_TURN_GATES: WeakKeyDictionary[Any, tuple[bool, bool]] = WeakKeyDictionary()

CHAT_WORKSPACE_VERSION = 1
# Stage flags advertise only implemented, qualified operations.
SUPPORTED_PRODUCER_TOOLS: tuple[str, ...] = ("propose_session", "complete_session_handoff")
# session_message_receipt is never a wire kind.
SUPPORTED_CONTEXT_KINDS: tuple[str, ...] = ("session_message", "session_handoff")
SESSION_MESSAGE_CONTEXT_KIND = "session_message"
SESSION_HANDOFF_CONTEXT_KIND = "session_handoff"

_REQUEST_KEYS = frozenset(
    {"schema_version", "producer_tools", "context_kinds", "session_messages", "mid_turn_mail"}
)
# Row 180: optional, so a shell that predates agent steering keeps the rest of its grant.
_OPTIONAL_REQUEST_KEYS = frozenset({"mid_turn_steer"})


def empty_chat_workspace_capabilities() -> dict[str, Any]:
    return {
        "schema_version": 1,
        "producer_tools": [],
        "context_kinds": [],
        "session_messages": False,
        "mid_turn_mail": False,
        "mid_turn_steer": False,
    }


def _string_list(value: Any) -> list[str] | None:
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        return None
    return value


def negotiate(requested: Any, *, hosted: bool) -> dict[str, Any]:
    """Return the closed acknowledgment: the request intersected with support."""
    if (
        hosted
        or not isinstance(requested, dict)
        or not _REQUEST_KEYS <= set(requested) <= _REQUEST_KEYS | _OPTIONAL_REQUEST_KEYS
    ):
        return empty_chat_workspace_capabilities()
    version = requested.get("schema_version")
    producer_tools = _string_list(requested.get("producer_tools"))
    context_kinds = _string_list(requested.get("context_kinds"))
    session_messages = requested.get("session_messages")
    mid_turn_mail = requested.get("mid_turn_mail")
    mid_turn_steer = requested.get("mid_turn_steer", False)
    if (
        isinstance(version, bool)
        or version != 1
        or producer_tools is None
        or context_kinds is None
        or not isinstance(session_messages, bool)
        or not isinstance(mid_turn_mail, bool)
        or not isinstance(mid_turn_steer, bool)
    ):
        return empty_chat_workspace_capabilities()
    negotiated_tools = [tool for tool in SUPPORTED_PRODUCER_TOOLS if tool in producer_tools]
    negotiated_kinds = [kind for kind in SUPPORTED_CONTEXT_KINDS if kind in context_kinds]
    negotiated_messages = session_messages and SESSION_MESSAGE_CONTEXT_KIND in negotiated_kinds
    return {
        "schema_version": 1,
        "producer_tools": negotiated_tools,
        "context_kinds": negotiated_kinds,
        "session_messages": negotiated_messages,
        # Mid-turn mail (row 70 W2a, session.mail_arrived) needs negotiated session messages.
        "mid_turn_mail": mid_turn_mail and negotiated_messages,
        # Row 180 (session.user_steer_arrived): independent of session messages.
        "mid_turn_steer": mid_turn_steer,
    }


def latch_session_messages(brain_container: Any, enabled: bool) -> None:
    """Record the grant on the container when it supports latching (re-initialize resets)."""
    latch = getattr(brain_container, "latch_chat_workspace_session_messages", None)
    if callable(latch):
        latch(enabled)


def latch_session_handoff(brain_container: Any, enabled: bool) -> None:
    """Record the handoff-context grant (separate from the session-message latch)."""
    latch = getattr(brain_container, "latch_chat_workspace_session_handoff", None)
    if callable(latch):
        latch(enabled)


def latch_mid_turn_gates(brain_container: Any, *, mail: bool, steer: bool) -> None:
    if brain_container is None:
        return
    try:
        _MID_TURN_GATES[brain_container] = (mail is True, steer is True)
    except TypeError:
        pass


def mid_turn_gates_for(brain_container: Any) -> tuple[bool, bool]:
    """Return ``(mid_turn_mail, mid_turn_steer)`` negotiated for ``brain_container``."""
    if brain_container is None:
        return (False, False)
    try:
        return _MID_TURN_GATES.get(brain_container, (False, False))
    except TypeError:
        return (False, False)


def negotiate_and_latch(brain_container: Any, params: Any, *, hosted: bool) -> dict[str, Any]:
    """Negotiate the initialize request and latch the session-message and handoff grants."""
    requested = params.get("chat_workspace_capabilities") if isinstance(params, dict) else None
    negotiated = negotiate(requested, hosted=hosted)
    latch_session_messages(brain_container, session_messages_negotiated(negotiated))
    latch_session_handoff(brain_container, session_handoff_negotiated(negotiated))
    latch_mid_turn_gates(
        brain_container,
        mail=negotiated.get("mid_turn_mail") is True,
        steer=negotiated.get("mid_turn_steer") is True,
    )
    return negotiated


def session_messages_negotiated(capabilities: Any) -> bool:
    """True when an acknowledgment lets context rows ride ``chat.send``."""
    return (
        isinstance(capabilities, dict)
        and capabilities.get("session_messages") is True
        and SESSION_MESSAGE_CONTEXT_KIND in (capabilities.get("context_kinds") or [])
    )


def session_handoff_negotiated(capabilities: Any) -> bool:
    """True when an acknowledgment lets ``session_handoff`` context rows ride ``chat.send``."""
    return isinstance(capabilities, dict) and SESSION_HANDOFF_CONTEXT_KIND in (
        capabilities.get("context_kinds") or []
    )


def sync_multiplexer_capabilities(multiplexer: Any, brain_container: Any) -> None:
    """Sync host policy and negotiated mid-turn mail/steer gates to the multiplexer (JB-206)."""
    from sidecar.ai.host_policy import container_host_policy_is_enforced

    mail_enabled, steer_enabled = mid_turn_gates_for(brain_container)
    multiplexer.host_policy_enforced = container_host_policy_is_enforced(brain_container)
    multiplexer.mid_turn_mail_enabled = mail_enabled
    multiplexer.mid_turn_steer_enabled = steer_enabled


def dispatch_gated_session_notification(
    method: str, handler: Any, params: Any, transport: Any,
) -> None:
    """Gate mid-turn mail and steer notifications by negotiated capabilities (JB-206)."""
    hosted = bool(getattr(transport, "host_policy_enforced", False))
    mail_ok = not hosted and getattr(transport, "mid_turn_mail_enabled", None) is not False
    steer_ok = not hosted and getattr(transport, "mid_turn_steer_enabled", None) is not False
    logger = transport._logger
    if (method == "session.mail_arrived" and not mail_ok) or (
        method in {"session.user_steer_arrived", "session.user_steer_withdrawn"} and not steer_ok
    ):
        logger.warning(
            "Ignored unnegotiated session turn notification",
            extra={"event": "sidecar.runtime.session_notification.unnegotiated", "method": method},
        )
        return
    handler(params, transport._session_turn, logger)
