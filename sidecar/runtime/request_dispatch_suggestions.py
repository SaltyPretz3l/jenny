"""Suggestions method dispatch helpers extracted from request_dispatch.py.

Handles the ``suggestions.generate`` JSON-RPC method for producing
contextual prompt chips on the empty-chat splash page.
"""

from __future__ import annotations

import logging
from typing import Any, Callable

from sidecar.ai.container import BrainContainer
from sidecar.ai.routing.auxiliary_usage import AuxiliaryUsageLedger, attach_auxiliary_usage
from sidecar.protocol import SUGGESTIONS_GENERATE_METHOD
from sidecar.runtime.outcomes import ProcessOutcome
from sidecar.runtime.request_dispatch_common import (
    INVALID_PARAMS_CODE,
    NOT_INITIALIZED_CODE,
    PROTOCOL_VERSION_MISMATCH,
    outcome,
    prepare_auxiliary_rpc,
)
from sidecar.runtime.rpc import result_response
from sidecar.runtime.suggestions import generate_suggestions

__all__ = [
    "INVALID_PARAMS_CODE",
    "NOT_INITIALIZED_CODE",
    "PROTOCOL_VERSION_MISMATCH",
    "process_suggestions_method",
]


def process_suggestions_method(  # uniform request-dispatch hook contract
    method: str,
    message_id: Any,
    params: Any,
    initialized: bool,
    brain_container: BrainContainer,
    logger: logging.Logger,
    *,
    write_message: Callable[[dict[str, Any]], None] | None = None,
    response_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None = None,
) -> ProcessOutcome | None:
    """Dispatch suggestions.generate JSON-RPC method.

    Returns None if method is not a suggestions method.
    """
    if method != SUGGESTIONS_GENERATE_METHOD:
        return None
    prepared, early = prepare_auxiliary_rpc(
        method=method,
        message_id=message_id,
        params=params,
        initialized=initialized,
        logger=logger,
        write_message=write_message,
        response_reader_factory=response_reader_factory,
        not_initialized_log=(
            "runtime.request_dispatch_suggestions",
            "suggestions.not_initialized",
            "Suggestions requested before sidecar initialization",
        ),
    )
    if early is not None or prepared is None:
        return early

    safe_params = prepared.params
    context = {
        "time_of_day": str(safe_params.get("time_of_day", "")),
        "companion_mode": str(safe_params.get("companion_mode", "")),
        "framing_hint": str(safe_params.get("framing_hint", "")),
        "briefing_summary": str(safe_params.get("briefing_summary", "")),
        "recent_memory_titles": safe_params.get("recent_memory_titles", []),
        "personality_name": str(safe_params.get("personality_name", "")),
    }

    ledger = AuxiliaryUsageLedger()
    suggestions = generate_suggestions(
        brain_container,
        context,
        logger,
        request_id=prepared.request_id,
        inference_admission=prepared.inference_admission,
        usage_ledger=ledger,
    )

    return attach_auxiliary_usage(
        outcome(initialized, result_response(message_id, {"suggestions": suggestions})), ledger
    )
