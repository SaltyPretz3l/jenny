"""Chat-name method dispatch helper extracted from request_dispatch.py.

Handles the ``session.generate_title`` JSON-RPC method: a one-shot,
off-transcript generation of a short chat name from the first user message and
the first assistant reply. Neither enters the chat transcript.
"""

from __future__ import annotations

import logging
from typing import Any, Callable

from sidecar.ai.container import BrainContainer
from sidecar.protocol import SESSION_GENERATE_TITLE_METHOD
from sidecar.runtime.outcomes import ProcessOutcome
from sidecar.runtime.request_dispatch_common import (
    INVALID_PARAMS_CODE,
    NOT_INITIALIZED_CODE,
    PROTOCOL_VERSION_MISMATCH,
    outcome,
    prepare_auxiliary_rpc,
    with_route_token_binding,
)
from sidecar.runtime.rpc import result_response
from sidecar.runtime.session_title import generate_session_title

__all__ = [
    "INVALID_PARAMS_CODE",
    "NOT_INITIALIZED_CODE",
    "PROTOCOL_VERSION_MISMATCH",
    "process_session_title_method",
]


@with_route_token_binding
def process_session_title_method(  # noqa: PLR0913 -- uniform request-dispatch hook contract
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
    """Dispatch the session.generate_title JSON-RPC method.

    Returns None if method is not the chat-name method.
    """
    if method != SESSION_GENERATE_TITLE_METHOD:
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
            "runtime.request_dispatch_session_title",
            "session_title.not_initialized",
            "Chat name requested before sidecar initialization",
        ),
    )
    if early is not None or prepared is None:
        return early

    user_message = prepared.params.get("user_message")
    assistant_message = prepared.params.get("assistant_message")
    title = generate_session_title(
        brain_container,
        user_message if isinstance(user_message, str) else "",
        assistant_message if isinstance(assistant_message, str) else "",
        logger,
        request_id=prepared.request_id,
        inference_admission=prepared.inference_admission,
    )

    return outcome(initialized, result_response(message_id, {"title": title}))
