"""Draft-rewrite method dispatch helper extracted from request_dispatch.py.

Handles the ``prompt.enhance`` JSON-RPC method (row 247): a one-shot,
off-transcript rewrite of an unsent message draft.
"""

from __future__ import annotations

import logging
from typing import Any, Callable

from sidecar.ai.container import BrainContainer
from sidecar.ai.routing.auxiliary_usage import AuxiliaryUsageLedger, attach_auxiliary_usage
from sidecar.protocol import PROMPT_ENHANCE_METHOD
from sidecar.runtime.outcomes import ProcessOutcome
from sidecar.runtime.prompt_enhance import enhance_prompt
from sidecar.runtime.request_dispatch_common import (
    outcome,
    prepare_auxiliary_rpc,
)
from sidecar.runtime.rpc import result_response

__all__ = ["process_prompt_enhance_method"]


def process_prompt_enhance_method(  # noqa: PLR0913 -- uniform request-dispatch hook contract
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
    """Dispatch the prompt.enhance JSON-RPC method.

    Returns None if method is not the draft-rewrite method.
    """
    if method != PROMPT_ENHANCE_METHOD:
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
            "runtime.request_dispatch_prompt_enhance",
            "prompt_enhance.not_initialized",
            "Draft rewrite requested before sidecar initialization",
        ),
    )
    if early is not None or prepared is None:
        return early

    draft = prepared.params.get("draft")
    ledger = AuxiliaryUsageLedger()
    text = enhance_prompt(
        brain_container,
        draft if isinstance(draft, str) else "",
        logger,
        request_id=prepared.request_id,
        inference_admission=prepared.inference_admission,
        usage_ledger=ledger,
    )
    return attach_auxiliary_usage(
        outcome(initialized, result_response(message_id, {"text": text})), ledger
    )
