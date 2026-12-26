"""Reads ``params.stack_slot`` where a request enters and answers one it cannot serve (row 212)."""

from __future__ import annotations

from contextlib import AbstractContextManager, nullcontext
from typing import Any

from sidecar.ai.container_slots import (
    PRIMARY_SLOT,
    SECOND_SLOT,
    STACK_SLOTS,
    StackSlotError,
    bind_slot,
    lease_generation,
    slot_not_ready,
    slot_unknown,
)
from sidecar.protocol import (
    CHAT_CANCEL_METHOD,
    CHAT_COMPACT_METHOD,
    INITIALIZE_METHOD,
    MODELS_UNLOAD_METHOD,
    SESSION_JOB_SETTLED_METHOD,
    SESSION_MAIL_ARRIVED_METHOD,
    SESSION_RUN_MODE_UPDATED_METHOD,
    SESSION_TOOL_CALL_CANCELLED_METHOD,
    SESSION_USER_STEER_ARRIVED_METHOD,
    SESSION_USER_STEER_WITHDRAWN_METHOD,
    STACK_SLOT_PARAM,
    SUBAGENT_CONTROL_METHOD,
)
from sidecar.runtime.rpc import AUXILIARY_FAMILY_BY_METHOD, error_response

_INVALID_PARAMS_CODE = -32602
# Requests that hand someone's text to a model outside a turn (a turn leases its own stack).
_SENDS_TEXT = frozenset(
    {
        CHAT_COMPACT_METHOD,
        *(name for name, family in AUXILIARY_FAMILY_BY_METHOD.items() if family == "inference"),
    }
)
# Set on the frame by the loop, never read from the wire: the generation the request was sent to.
_GENERATION_KEY = "_stack_generation"
# Loading and unloading a slot, and requests that act on a running turn: a turn can outlive its
# slot's release, and must still be stopped or steered.
_ANSWERS_AN_EMPTY_SLOT = frozenset(
    {
        INITIALIZE_METHOD,
        MODELS_UNLOAD_METHOD,
        CHAT_CANCEL_METHOD,
        SUBAGENT_CONTROL_METHOD,
        SESSION_JOB_SETTLED_METHOD,
        SESSION_MAIL_ARRIVED_METHOD,
        SESSION_RUN_MODE_UPDATED_METHOD,
        SESSION_TOOL_CALL_CANCELLED_METHOD,
        SESSION_USER_STEER_ARRIVED_METHOD,
        SESSION_USER_STEER_WITHDRAWN_METHOD,
    }
)


def slot_of(message: Any) -> Any:
    """The slot a request names, unchecked; one that names none is on ``primary``."""
    params = message.get("params") if isinstance(message, dict) else None
    return params.get(STACK_SLOT_PARAM, PRIMARY_SLOT) if isinstance(params, dict) else PRIMARY_SLOT


def bind_request_slot(message: Any) -> AbstractContextManager[None]:
    """Bind the thread that runs ``message`` to its slot; an unknown one raises on entry."""
    slot = slot_of(message)
    return bind_slot(slot if isinstance(slot, str) else "")


def lease_request_stack(message: Any, container: Any) -> AbstractContextManager[None]:
    """Keep a text-sending request on one stack until it ends, whatever is loaded meanwhile.

    Enter it with the slot bound. It raises ``stack_slot_replaced`` when another stack took the
    slot after the loop received the request: the text goes to its own model or nowhere.
    """
    if message.get("method") not in _SENDS_TEXT or getattr(container, "_stack", None) is None:
        return nullcontext()
    return lease_generation(container, message.get(_GENERATION_KEY))


def _note_generation(message: Any, container: Any) -> None:
    message.pop(_GENERATION_KEY, None)
    if message.get("method") in _SENDS_TEXT:
        with bind_request_slot(message):
            generation = container._stack_generation_owner().published_generation
        if generation is not None:
            message[_GENERATION_KEY] = generation


def slot_error_response(message_id: Any, error: StackSlotError) -> dict[str, Any]:
    valid = error.reason in ("stack_slot_not_ready", "stack_slot_replaced")
    return error_response(
        message_id,
        code=-32000 if valid else _INVALID_PARAMS_CODE,
        message=str(error),
        data={"reason": error.reason},
    )


def refuse_unusable_slot(message: Any, container: Any, transport: Any) -> bool:
    """Answer a request for an unknown or empty slot before any work starts; True when refused.

    Runs on the loop, in arrival order, so it also notes which stack an accepted one is for.
    """
    slot = slot_of(message)
    if slot == PRIMARY_SLOT:
        _note_generation(message, container)
        return False
    if slot not in STACK_SLOTS:
        error = slot_unknown()
    elif slot == SECOND_SLOT and message.get("method") not in _ANSWERS_AN_EMPTY_SLOT and (
        container._second_generations.published_stack is None
    ):
        error = slot_not_ready()
    else:
        _note_generation(message, container)
        return False
    if message.get("id") is not None:
        transport.send_control(slot_error_response(message.get("id"), error))
    return True


__all__ = [
    "bind_request_slot",
    "lease_request_stack",
    "refuse_unusable_slot",
    "slot_error_response",
    "slot_of",
]
