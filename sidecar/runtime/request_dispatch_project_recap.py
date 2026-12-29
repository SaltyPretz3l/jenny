"""``project.generate_recap`` method dispatch (row 280): one-shot off-transcript project recap.

Electron assembles a bounded personal-project evidence packet (observed facts,
Project Notes, recent chat excerpts, and closed-fact debugging snags) and sends
it here. This handler runs ONE bounded generation on the compaction generator
with auxiliary admission and cancellation, and returns the validated summary.
Nothing is persisted and no recap text is logged.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any, Callable

from sidecar.ai.config import resolve_effective_max_tokens
from sidecar.ai.container import BrainContainer
from sidecar.ai.context.project_recap_prompt import (
    PROJECT_RECAP_SYSTEM_PROMPT,
    RecapTooLargeError,
    build_project_recap_messages,
    parse_project_recap,
    render_evidence_packet,
)
from sidecar.ai.context.token_budget import apply_budget_check
from sidecar.ai.engines.admitted import InferenceAdmissionError
from sidecar.ai.feature_flags import FEATURE_PROMPT_CACHE, is_feature_flag_enabled
from sidecar.ai.routing.auxiliary_usage import AuxiliaryUsageLedger, attach_auxiliary_usage
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.protocol import PROJECT_GENERATE_RECAP_METHOD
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
    "process_project_recap_method",
]

_ERROR_DETAIL_MAX_CHARS = 300
_RECAP_MAX_TOKENS = 768
_RECAP_MIN_TOKENS = 128
_LOG_COMPONENT = "runtime.request_dispatch_project_recap"
_LOG_EVENT = "sidecar.runtime.project_recap"


@dataclass(frozen=True)
class _RecapRequestContext:
    initialized: bool
    message_id: Any
    params: dict[str, Any]
    brain_container: BrainContainer
    logger: logging.Logger
    request_id: str
    inference_admission: Any | None
    usage_ledger: AuxiliaryUsageLedger = field(default_factory=AuxiliaryUsageLedger)


class _RecapFailure(Exception):
    """Mapped generation/parsing failure carrying wire reason + detail."""

    def __init__(self, reason: str, detail: str = "") -> None:
        super().__init__(reason)
        self.reason = reason
        self.detail = detail


def _error_result(
    context: _RecapRequestContext, reason: str, detail: str = ""
) -> ProcessOutcome:
    payload: dict[str, Any] = {"status": "error", "reason": reason}
    if detail:
        payload["detail"] = sanitize_diagnostic_text(detail, limit=_ERROR_DETAIL_MAX_CHARS)
    return _outcome(context.initialized, result_response(context.message_id, payload))


def _validate_packet(params: dict[str, Any]) -> dict[str, Any]:
    packet = params.get("packet")
    if not isinstance(packet, dict):
        raise ValueError("packet must be an object")
    if not isinstance(packet.get("project_name"), str) or not packet["project_name"].strip():
        raise ValueError("packet.project_name must be a non-empty string")
    return packet


def process_project_recap_method(  # noqa: PLR0913 -- uniform dispatch hook contract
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
    """Dispatch ``project.generate_recap``. Returns ``None`` for other methods."""
    if method != PROJECT_GENERATE_RECAP_METHOD:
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
        match_legacy_identity_label="project_recap",
        default_request_id_prefix="project_recap",
    )
    if early is not None or prepared is None:
        return early

    context = _RecapRequestContext(
        initialized=initialized,
        message_id=message_id,
        params=prepared.params,
        brain_container=brain_container,
        logger=logger,
        request_id=prepared.request_id or "project_recap_unknown",
        inference_admission=prepared.inference_admission,
    )
    return attach_auxiliary_usage(_process_recap_request(context), context.usage_ledger)


def _process_recap_request(context: _RecapRequestContext) -> ProcessOutcome:
    try:
        packet = _validate_packet(context.params)
    except ValueError as error:
        return _outcome(
            context.initialized,
            error_response(context.message_id, code=INVALID_PARAMS_CODE, message=str(error)),
        )

    _emit_log_event(
        context.logger,
        logging.INFO,
        component=_LOG_COMPONENT,
        event=_LOG_EVENT,
        message="Processing project.generate_recap request",
        status="start",
        data={
            "chat_count": len(packet.get("chat_excerpts") or [])
            if isinstance(packet.get("chat_excerpts"), list)
            else 0,
            "has_notes": bool(str(packet.get("notes_text") or "").strip()),
        },
        request_id=context.request_id,
    )
    try:
        markdown, sections, truncated = _generate_recap(context, packet)
    except _RecapFailure as failure:
        _emit_log_event(
            context.logger,
            logging.WARNING,
            component=_LOG_COMPONENT,
            event=_LOG_EVENT,
            message="project.generate_recap did not produce a summary",
            status="failure",
            data={"reason": failure.reason},
            request_id=context.request_id,
        )
        return _error_result(context, failure.reason, failure.detail)

    _emit_log_event(
        context.logger,
        logging.INFO,
        component=_LOG_COMPONENT,
        event=_LOG_EVENT,
        message="project.generate_recap completed",
        status="success",
        data={"summary_chars": len(markdown), "truncated": truncated},
        request_id=context.request_id,
    )
    return _outcome(
        context.initialized,
        result_response(
            context.message_id,
            {
                "status": "ok",
                "summary": markdown,
                "sections": sections,
                "truncated": truncated,
            },
        ),
    )


def _generate_recap(
    context: _RecapRequestContext, packet: dict[str, Any]
) -> tuple[str, dict[str, list[str]], bool]:
    stack = context.brain_container.stack
    config = stack.config
    feature_flags = getattr(config, "feature_flags", None) or {}
    cancel_handle = bound_auxiliary_cancel_handle()
    try:
        _messages, budget, tracker = apply_budget_check(
            [{"role": "system", "content": PROJECT_RECAP_SYSTEM_PROMPT}],
            config,
            stack.engine,
            num_tools=0,
        )
        if budget is None or tracker is None or tracker.backend is None:
            raise _RecapFailure("generation_failed", "token budget unavailable")
        count_tokens = tracker.backend.count_tokens
        max_tokens = min(
            _RECAP_MAX_TOKENS,
            int(budget.summary_reservation()),
            int(
                resolve_effective_max_tokens(
                    config.max_tokens,
                    stack.engine.get_model_max_output_tokens(),
                    user_override=getattr(config, "resolved_user_max_output_tokens", None),
                )
            ),
        )
        if max_tokens < _RECAP_MIN_TOKENS:
            raise _RecapFailure("generation_failed", "output budget too small for recap")
        room = max(
            0,
            budget.effective_context(0)
            - int(count_tokens(PROJECT_RECAP_SYSTEM_PROMPT))
            - max_tokens
            - 64,
        )
        try:
            user_text, truncated = render_evidence_packet(
                packet, count_tokens=count_tokens, max_tokens=room
            )
        except RecapTooLargeError as error:
            raise _RecapFailure("context_too_small") from error
        if not user_text:
            raise _RecapFailure("no_evidence")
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
            purpose="project_recap",
        )
        raw = generate_fn(build_project_recap_messages(user_text))
    except (_RecapFailure, InferenceAdmissionError):
        raise
    except Exception as error:  # never raise across RPC boundary
        if cancel_handle is not None and getattr(cancel_handle, "cancelled", False):
            raise
        context.logger.exception("project.generate_recap generation failed")
        raise _RecapFailure("generation_failed", str(error)) from error
    try:
        markdown, sections = parse_project_recap(str(raw or ""))
    except ValueError as error:
        raise _RecapFailure("summary_invalid", str(error)) from error
    return markdown, sections, truncated
