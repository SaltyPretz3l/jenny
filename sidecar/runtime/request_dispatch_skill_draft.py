"""``skills.draft_from_chat`` method dispatch (row 281): off-transcript skill drafting.

Electron assembles a bounded chat snapshot (title, optional project name,
user/assistant messages, and tools used) and sends it here. This handler runs
ONE bounded generation on the compaction generator with auxiliary admission and
cancellation, and returns the parsed skill draft. Nothing is persisted and no
chat or draft text is logged.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any, Callable

from sidecar.ai.config import resolve_effective_max_tokens
from sidecar.ai.container import BrainContainer
from sidecar.ai.context.skill_draft_prompt import (
    SKILL_DRAFT_SYSTEM_PROMPT,
    build_skill_draft_messages,
    parse_skill_draft,
    render_skill_draft_packet,
)
from sidecar.ai.context.token_budget import apply_budget_check
from sidecar.ai.engines.admitted import InferenceAdmissionError
from sidecar.ai.feature_flags import FEATURE_PROMPT_CACHE, is_feature_flag_enabled
from sidecar.ai.routing.auxiliary_usage import AuxiliaryUsageLedger, attach_auxiliary_usage
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.protocol import SKILLS_DRAFT_FROM_CHAT_METHOD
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
    "process_skill_draft_method",
]

_ERROR_DETAIL_MAX_CHARS = 300
_DRAFT_MAX_TOKENS = 1024
_DRAFT_MIN_TOKENS = 128
_LOG_COMPONENT = "runtime.request_dispatch_skill_draft"
_LOG_EVENT = "sidecar.runtime.skill_draft"


@dataclass(frozen=True)
class _SkillDraftRequestContext:
    initialized: bool
    message_id: Any
    params: dict[str, Any]
    brain_container: BrainContainer
    logger: logging.Logger
    request_id: str
    inference_admission: Any | None
    usage_ledger: AuxiliaryUsageLedger = field(default_factory=AuxiliaryUsageLedger)


class _SkillDraftFailure(Exception):
    """Mapped generation/parsing failure carrying wire reason + detail."""

    def __init__(self, reason: str, detail: str = "") -> None:
        super().__init__(reason)
        self.reason = reason
        self.detail = detail


def _error_result(
    context: _SkillDraftRequestContext, reason: str, detail: str = ""
) -> ProcessOutcome:
    payload: dict[str, Any] = {"status": "error", "reason": reason}
    if detail:
        payload["detail"] = sanitize_diagnostic_text(detail, limit=_ERROR_DETAIL_MAX_CHARS)
    return _outcome(context.initialized, result_response(context.message_id, payload))


def _validate_packet(params: dict[str, Any]) -> dict[str, Any]:
    packet = params.get("packet")
    if not isinstance(packet, dict):
        raise ValueError("packet must be an object")
    chat_title = packet.get("chat_title")
    if not isinstance(chat_title, str) or not chat_title.strip():
        raise ValueError("packet.chat_title must be a non-empty string")
    messages = packet.get("messages")
    if not isinstance(messages, list):
        raise ValueError("packet.messages must be a list")
    project_name = packet.get("project_name")
    if project_name is not None and not isinstance(project_name, str):
        raise ValueError("packet.project_name must be a string")
    tools_used = packet.get("tools_used")
    if tools_used is not None and not isinstance(tools_used, list):
        raise ValueError("packet.tools_used must be a list")
    return packet


def process_skill_draft_method(  # noqa: PLR0913 -- uniform dispatch hook contract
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
    """Dispatch ``skills.draft_from_chat``. Returns ``None`` for other methods."""
    if method != SKILLS_DRAFT_FROM_CHAT_METHOD:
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
        match_legacy_identity_label="skill_draft",
        default_request_id_prefix="skill_draft",
    )
    if early is not None or prepared is None:
        return early

    context = _SkillDraftRequestContext(
        initialized=initialized,
        message_id=message_id,
        params=prepared.params,
        brain_container=brain_container,
        logger=logger,
        request_id=prepared.request_id or "skill_draft_unknown",
        inference_admission=prepared.inference_admission,
    )
    return attach_auxiliary_usage(_process_skill_draft_request(context), context.usage_ledger)


def _process_skill_draft_request(context: _SkillDraftRequestContext) -> ProcessOutcome:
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
        message="Processing skills.draft_from_chat request",
        status="start",
        data={
            "message_count": len(packet.get("messages") or []),
            "tool_count": len(packet.get("tools_used") or []),
            "has_project": bool(str(packet.get("project_name") or "").strip()),
        },
        request_id=context.request_id,
    )
    try:
        draft, model_name, truncated = _generate_skill_draft(context, packet)
    except _SkillDraftFailure as failure:
        _emit_log_event(
            context.logger,
            logging.WARNING,
            component=_LOG_COMPONENT,
            event=_LOG_EVENT,
            message="skills.draft_from_chat did not produce a draft",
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
        message="skills.draft_from_chat completed",
        status="success",
        data={
            "instructions_chars": len(draft["instructions"]),
            "tool_count": len(draft["allowed_tools"]),
            "truncated": truncated,
        },
        request_id=context.request_id,
    )
    return _outcome(
        context.initialized,
        result_response(
            context.message_id,
            {
                "status": "ok",
                "draft": draft,
                "model": model_name,
                "truncated": truncated,
            },
        ),
    )


def _generate_skill_draft(
    context: _SkillDraftRequestContext, packet: dict[str, Any]
) -> tuple[dict[str, Any], str, bool]:
    stack = context.brain_container.stack
    config = stack.config
    feature_flags = getattr(config, "feature_flags", None) or {}
    model_name = str(getattr(config, "model", "") or "")
    cancel_handle = bound_auxiliary_cancel_handle()
    if not render_skill_draft_packet(packet)[0]:
        raise _SkillDraftFailure("no_evidence")
    try:
        _messages, budget, tracker = apply_budget_check(
            [{"role": "system", "content": SKILL_DRAFT_SYSTEM_PROMPT}],
            config,
            stack.engine,
            num_tools=0,
        )
        if budget is None or tracker is None or tracker.backend is None:
            raise _SkillDraftFailure("generation_failed", "token budget unavailable")
        count_tokens = tracker.backend.count_tokens
        max_tokens = min(
            _DRAFT_MAX_TOKENS,
            int(budget.summary_reservation()),
            int(
                resolve_effective_max_tokens(
                    config.max_tokens,
                    stack.engine.get_model_max_output_tokens(),
                    user_override=getattr(config, "resolved_user_max_output_tokens", None),
                )
            ),
        )
        if max_tokens < _DRAFT_MIN_TOKENS:
            raise _SkillDraftFailure("generation_failed", "output budget too small for skill draft")
        room = max(
            0,
            budget.effective_context(0)
            - int(count_tokens(SKILL_DRAFT_SYSTEM_PROMPT))
            - max_tokens
            - 64,
        )
        user_text, truncated = render_skill_draft_packet(
            packet, count_tokens=count_tokens, max_tokens=room
        )
        if not user_text:
            raise _SkillDraftFailure("no_evidence")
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
            purpose="skill_draft",
        )
        raw = generate_fn(build_skill_draft_messages(user_text))
    except (_SkillDraftFailure, InferenceAdmissionError):
        raise
    except Exception as error:  # never raise across RPC boundary
        if cancel_handle is not None and getattr(cancel_handle, "cancelled", False):
            raise
        context.logger.exception("skills.draft_from_chat generation failed")
        raise _SkillDraftFailure("generation_failed", str(error)) from error
    try:
        draft = parse_skill_draft(
            str(raw or ""),
            fallback_name=str(packet.get("chat_title") or ""),
        )
    except ValueError as error:
        raise _SkillDraftFailure("draft_invalid", str(error)) from error
    return draft, model_name, truncated
