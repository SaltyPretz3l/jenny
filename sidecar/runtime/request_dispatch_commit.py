"""Commit-message method dispatch helper extracted from request_dispatch.py.

Handles the ``commit.generate_message`` JSON-RPC method: a one-shot,
off-transcript generation of a Conventional Commit message from a staged diff.
The diff stays on the machine and never enters the chat transcript.
"""

from __future__ import annotations

import logging
from typing import Any, Callable

from sidecar.ai.container import BrainContainer
from sidecar.ai.routing.auxiliary_usage import AuxiliaryUsageLedger, attach_auxiliary_usage
from sidecar.protocol import COMMIT_GENERATE_MESSAGE_METHOD
from sidecar.runtime.commit_message import (
    generate_commit_message,
    summarize_diff_truncation,
)
from sidecar.runtime.outcomes import ProcessOutcome
from sidecar.runtime.request_dispatch_common import (
    INVALID_PARAMS_CODE,
    NOT_INITIALIZED_CODE,
    PROTOCOL_VERSION_MISMATCH,
    outcome,
    prepare_auxiliary_rpc,
)
from sidecar.runtime.rpc import result_response

__all__ = [
    "INVALID_PARAMS_CODE",
    "NOT_INITIALIZED_CODE",
    "PROTOCOL_VERSION_MISMATCH",
    "process_commit_method",
]


def process_commit_method(  # noqa: PLR0913 -- uniform request-dispatch hook contract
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
    """Dispatch the commit.generate_message JSON-RPC method.

    Returns None if method is not the commit-message method.
    """
    if method != COMMIT_GENERATE_MESSAGE_METHOD:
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
            "runtime.request_dispatch_commit",
            "commit_message.not_initialized",
            "Commit-message requested before sidecar initialization",
        ),
    )
    if early is not None or prepared is None:
        return early

    diff = str(prepared.params.get("diff", ""))
    ledger = AuxiliaryUsageLedger()
    message = generate_commit_message(
        brain_container,
        diff,
        logger,
        request_id=prepared.request_id,
        inference_admission=prepared.inference_admission,
        usage_ledger=ledger,
    )

    # Deterministically report (no extra model call) when the staged diff
    # overflowed the model's input cap so the renderer can warn the user the
    # message was written from a partial view. Computed on the stripped diff to
    # match exactly what generate_commit_message clipped before the model saw it.
    result_payload: dict[str, Any] = {"message": message}
    truncation = summarize_diff_truncation(diff.strip())
    if truncation["truncated"]:
        result_payload["truncated"] = True
        result_payload["omitted_files"] = truncation["omitted_files"]
        result_payload["total_files"] = truncation["total_files"]

    return attach_auxiliary_usage(
        outcome(initialized, result_response(message_id, result_payload)), ledger
    )
