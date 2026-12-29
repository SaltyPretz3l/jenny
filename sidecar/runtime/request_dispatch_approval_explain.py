"""``approval.explain`` method dispatch (row 289): what one waiting request would do.

Electron finds the waiting permission request and sends a small packet about it.
This handler runs ONE bounded, tool-less generation on the compaction generator
(thinking off) with auxiliary admission and cancellation, on the stack the
request names, and returns three short plain-text answers. Nothing is persisted,
and no log record carries the packet or the answer.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any, Callable

from sidecar.ai.config import resolve_effective_max_tokens
from sidecar.ai.container import BrainContainer
from sidecar.ai.context.approval_explain_prompt import (
    APPROVAL_EXPLAIN_SYSTEM_PROMPT,
    ExplainTooLargeError,
    build_approval_explain_messages,
    parse_approval_explanation,
    render_approval_packet,
)
from sidecar.ai.context.token_budget import apply_budget_check
from sidecar.ai.engines.admitted import InferenceAdmissionError
from sidecar.ai.feature_flags import FEATURE_PROMPT_CACHE, is_feature_flag_enabled
from sidecar.ai.routing.auxiliary_usage import AuxiliaryUsageLedger, attach_auxiliary_usage
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.protocol import APPROVAL_EXPLAIN_METHOD
from sidecar.runtime.diagnostics import sanitize_diagnostic_text
from sidecar.runtime.inference_admission import bound_auxiliary_cancel_handle
from sidecar.runtime.outcomes import ProcessOutcome
from sidecar.runtime.request_dispatch_common import (
    INVALID_PARAMS_CODE,
    NOT_INITIALIZED_CODE,
    PROTOCOL_VERSION_MISMATCH,
    prepare_auxiliary_rpc,
)
from sidecar.runtime.request_dispatch_common import (
    emit_dispatch_log_event as _emit_log_event,
)
from sidecar.runtime.request_dispatch_common import (
    outcome as _outcome,
)
from sidecar.runtime.rpc import error_response, result_response

__all__ = [
    "INVALID_PARAMS_CODE",
    "NOT_INITIALIZED_CODE",
    "PROTOCOL_VERSION_MISMATCH",
    "process_approval_explain_method",
]

_ERROR_DETAIL_MAX_CHARS = 300
_EXPLAIN_MAX_TOKENS = 400
_EXPLAIN_MIN_TOKENS = 96
_LOG_COMPONENT = "runtime.request_dispatch_approval_explain"
_LOG_EVENT = "sidecar.runtime.approval_explain"
_TEXT_FIELDS = ("arguments", "purpose", "scope", "consequence", "last_message")
_STEP_FIELDS = ("tool", "arguments", "result", "status")


@dataclass(frozen=True)
class _ExplainRequestContext:
    initialized: bool
    message_id: Any
    params: dict[str, Any]
    brain_container: BrainContainer
    logger: logging.Logger
    request_id: str
    inference_admission: Any | None
    usage_ledger: AuxiliaryUsageLedger = field(default_factory=AuxiliaryUsageLedger)


class _ExplainFailure(Exception):
    """Mapped generation/parsing failure carrying wire reason + detail."""

    def __init__(self, reason: str, detail: str = "") -> None:
        super().__init__(reason)
        self.reason = reason
        self.detail = detail


def _require_text(source: dict[str, Any], names: tuple[str, ...], label: str) -> None:
    for name in names:
        if source.get(name) is not None and not isinstance(source[name], str):
            raise ValueError(f"{label}.{name} must be a string")


def _validate_packet(params: dict[str, Any]) -> dict[str, Any]:
    packet = params.get("packet")
    if not isinstance(packet, dict):
        raise ValueError("packet must be an object")
    if not isinstance(packet.get("tool"), str) or not packet["tool"].strip():
        raise ValueError("packet.tool must be a non-empty string")
    _require_text(packet, _TEXT_FIELDS, "packet")
    steps = packet.get("steps")
    if steps is not None:
        if not isinstance(steps, list) or not all(isinstance(step, dict) for step in steps):
            raise ValueError("packet.steps must be a list of objects")
        for step in steps:
            _require_text(step, _STEP_FIELDS, "packet.steps")
    return packet


def process_approval_explain_method(  # noqa: PLR0913 -- uniform dispatch hook contract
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
    """Dispatch ``approval.explain``. Returns ``None`` for other methods."""
    if method != APPROVAL_EXPLAIN_METHOD:
        return None
    prepared, early = prepare_auxiliary_rpc(
        method=method,
        message_id=message_id,
        params=params,
        initialized=initialized,
        logger=logger,
        write_message=write_message,
        response_reader_factory=response_reader_factory,
        version_before_notification=True,
        check_initialized_before_context=True,
        match_legacy_identity_label="approval_explain",
        default_request_id_prefix="approval_explain",
    )
    if early is not None or prepared is None:
        return early

    context = _ExplainRequestContext(
        initialized=initialized,
        message_id=message_id,
        params=prepared.params,
        brain_container=brain_container,
        logger=logger,
        request_id=prepared.request_id or "approval_explain_unknown",
        inference_admission=prepared.inference_admission,
    )
    return attach_auxiliary_usage(_process_explain_request(context), context.usage_ledger)


def _log(
    context: _ExplainRequestContext, level: int, status: str, message: str, data: dict[str, Any]
) -> None:
    _emit_log_event(
        context.logger,
        level,
        component=_LOG_COMPONENT,
        event=_LOG_EVENT,
        message=message,
        status=status,
        data=data,
        request_id=context.request_id,
    )


def _process_explain_request(context: _ExplainRequestContext) -> ProcessOutcome:
    try:
        packet = _validate_packet(context.params)
    except ValueError as error:
        return _outcome(
            context.initialized,
            error_response(context.message_id, code=INVALID_PARAMS_CODE, message=str(error)),
        )

    _log(
        context, logging.INFO, "start", "Processing approval.explain request",
        {
            "step_count": len(packet.get("steps") or []),
            "arguments_chars": len(packet.get("arguments") or ""),
        },
    )
    try:
        explanation, truncated, step_count = _generate_explanation(context, packet)
    except _ExplainFailure as failure:
        _log(
            context, logging.WARNING, "failure", "approval.explain did not produce an explanation",
            {"reason": failure.reason},
        )
        payload: dict[str, Any] = {"status": "error", "reason": failure.reason}
        if failure.detail:
            payload["detail"] = sanitize_diagnostic_text(
                failure.detail, limit=_ERROR_DETAIL_MAX_CHARS
            )
        return _outcome(context.initialized, result_response(context.message_id, payload))

    _log(
        context, logging.INFO, "success", "approval.explain completed",
        {
            "step_count": step_count,
            "truncated": truncated,
            "answer_chars": sum(len(text) for text in explanation.values()),
        },
    )
    return _outcome(
        context.initialized,
        result_response(
            context.message_id,
            {"status": "ok", "explanation": explanation, "request_truncated": truncated},
        ),
    )


def _generate_explanation(
    context: _ExplainRequestContext, packet: dict[str, Any]
) -> tuple[dict[str, str], bool, int]:
    # ``stack`` resolves to the slot the request was bound to where it entered.
    stack = context.brain_container.stack
    config = stack.config
    feature_flags = getattr(config, "feature_flags", None) or {}
    cancel_handle = bound_auxiliary_cancel_handle()
    try:
        _messages, budget, tracker = apply_budget_check(
            [{"role": "system", "content": APPROVAL_EXPLAIN_SYSTEM_PROMPT}],
            config,
            stack.engine,
            num_tools=0,
        )
        if budget is None or tracker is None or tracker.backend is None:
            raise _ExplainFailure("generation_failed", "token budget unavailable")
        count_tokens = tracker.backend.count_tokens
        max_tokens = min(
            _EXPLAIN_MAX_TOKENS,
            int(budget.summary_reservation()),
            int(
                resolve_effective_max_tokens(
                    config.max_tokens,
                    stack.engine.get_model_max_output_tokens(),
                    user_override=getattr(config, "resolved_user_max_output_tokens", None),
                )
            ),
        )
        if max_tokens < _EXPLAIN_MIN_TOKENS:
            raise _ExplainFailure(
                "generation_failed", "output budget too small for an explanation"
            )
        room = max(
            0,
            budget.effective_context(0)
            - int(count_tokens(APPROVAL_EXPLAIN_SYSTEM_PROMPT))
            - max_tokens
            - 64,
        )
        try:
            user_text, truncated, step_count = render_approval_packet(
                packet, count_tokens=count_tokens, max_tokens=room
            )
        except ExplainTooLargeError as error:
            raise _ExplainFailure("context_too_small") from error
        generate_fn = stack.router._build_compaction_generate_fn(
            request_id=context.request_id,
            max_tokens=max_tokens,
            prompt_cache_enabled=is_feature_flag_enabled(feature_flags, FEATURE_PROMPT_CACHE),
            runtime=LoopRuntime(
                request_id=context.request_id,
                session_id="",
                cancel_handle=cancel_handle,
                inference_admission=context.inference_admission,
                auxiliary_ledger=context.usage_ledger,
            ),
            purpose="approval_explain",
        )
        raw = generate_fn(build_approval_explain_messages(user_text))
    except (_ExplainFailure, InferenceAdmissionError):
        raise
    except Exception as error:  # never raise across RPC boundary
        if cancel_handle is not None and getattr(cancel_handle, "cancelled", False):
            raise
        # The type only: a provider's error text can repeat the request it was sent.
        context.logger.warning("approval.explain generation failed: %s", type(error).__name__)
        raise _ExplainFailure("generation_failed", str(error)) from error
    if getattr(raw, "finish_reason", None) == "length":
        # Half a sentence about what would be lost can say the opposite of the whole one.
        raise _ExplainFailure("explanation_invalid", "the explanation was cut off")
    try:
        explanation = parse_approval_explanation(str(raw or ""))
    except ValueError as error:
        raise _ExplainFailure("explanation_invalid", str(error)) from error
    return explanation, truncated, step_count
