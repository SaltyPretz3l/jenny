"""Independent subagent-control capability negotiation for ``initialize`` (row 257)."""

from __future__ import annotations

import threading
from typing import Any

SUBAGENT_CONTROL_VERSION = 1
CAPABILITY_FLAGS: tuple[str, ...] = (
    "stop",
    "message",
)
_SUPPORTED_FLAGS: frozenset[str] = frozenset({"stop", "message"})
_ALLOWED_KEYS: frozenset[str] = frozenset({"schema_version", *CAPABILITY_FLAGS})
_LATCH_LOCK = threading.Lock()
_STATE: dict[str, Any] = {
    "latched": {
        "schema_version": SUBAGENT_CONTROL_VERSION,
        **dict.fromkeys(CAPABILITY_FLAGS, False),
    },
    "hosted": False,
}


def empty_subagent_control_capabilities() -> dict[str, Any]:
    """Return the fail-closed capability object with every control disabled."""
    return {"schema_version": SUBAGENT_CONTROL_VERSION, **dict.fromkeys(CAPABILITY_FLAGS, False)}


def negotiate_subagent_control(requested: Any, *, hosted: bool) -> dict[str, Any]:
    """Return the closed intersection of *requested* with supported desktop controls."""
    if hosted or not isinstance(requested, dict):
        return empty_subagent_control_capabilities()
    keys = set(requested)
    if "schema_version" not in keys or not keys <= _ALLOWED_KEYS:
        return empty_subagent_control_capabilities()
    version = requested.get("schema_version")
    if isinstance(version, bool) or version != SUBAGENT_CONTROL_VERSION:
        return empty_subagent_control_capabilities()
    result: dict[str, Any] = {"schema_version": SUBAGENT_CONTROL_VERSION}
    for flag in CAPABILITY_FLAGS:
        raw = requested.get(flag, False)
        if not isinstance(raw, bool):
            return empty_subagent_control_capabilities()
        result[flag] = raw and flag in _SUPPORTED_FLAGS
    return result


def latch_subagent_control(capabilities: dict[str, Any]) -> None:
    """Record the latest negotiated desktop subagent-control grant (resets on re-init)."""
    with _LATCH_LOCK:
        _STATE["latched"] = dict(capabilities)


def get_latched_subagent_control() -> dict[str, Any]:
    with _LATCH_LOCK:
        return dict(_STATE["latched"])


def is_subagent_control_hosted() -> bool:
    with _LATCH_LOCK:
        return bool(_STATE["hosted"])


def reset_subagent_control() -> None:
    """Clear the latched grant before re-initializing so failures stay closed."""
    with _LATCH_LOCK:
        _STATE["hosted"] = False
    latch_subagent_control(empty_subagent_control_capabilities())


def apply_initialize_subagent_control(
    payload: dict[str, Any], params: Any, *, hosted: bool
) -> dict[str, Any]:
    """Negotiate, latch, and attach desktop-only subagent-control capabilities."""
    with _LATCH_LOCK:
        _STATE["hosted"] = bool(hosted)
    requested = params.get("subagent_control_capabilities") if isinstance(params, dict) else None
    caps = negotiate_subagent_control(requested, hosted=hosted)
    latch_subagent_control(caps)
    if hosted:
        payload.pop("subagent_control_version", None)
        payload.pop("subagent_control_capabilities", None)
    else:
        payload["subagent_control_version"] = SUBAGENT_CONTROL_VERSION
        payload["subagent_control_capabilities"] = caps
    return caps


__all__ = [
    "CAPABILITY_FLAGS",
    "SUBAGENT_CONTROL_VERSION",
    "apply_initialize_subagent_control",
    "empty_subagent_control_capabilities",
    "get_latched_subagent_control",
    "is_subagent_control_hosted",
    "latch_subagent_control",
    "negotiate_subagent_control",
    "reset_subagent_control",
]
