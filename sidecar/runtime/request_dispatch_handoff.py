"""``handoff.generate_note`` method dispatch: a one-shot, off-transcript handoff note.

The ``/handoff`` command lets the user continue a chat in a new one. Electron
owns canonical history, so the request carries the same prepared history it
sends for ``chat.compact``; the handler writes a short five-section note from
it with ONE bounded generation on the compaction generator (the canonical
stream path, with the session's inference admission and the auxiliary worker's
cancel handle) and replies with the note. Nothing is persisted, no
notification is emitted, and the note never enters the transcript.

An optional ``intent: "orient"`` asks for the read-only brief instead of the continue note.
An optional ``focus_project: {"name": str}`` (row 73, a handoff from the primary
Jenny chat) scopes the note to that one project; a malformed one is invalid params.

Never-raises result contract (beyond the version / not-initialized /
inference_context errors, which mirror ``chat.compact``):
- ``{"status": "ok", "note": str, "transcript_truncated": bool}``
- ``{"status": "error", "reason": "no_history" | "generation_failed" | "note_invalid",
  "detail": str}`` (``detail`` optional, sanitized, at most 300 characters)

An inference admission refusal and a ``chat.cancel`` of the auxiliary request
propagate to the worker, which answers them like every inference-family method.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any, Callable

from sidecar.ai.config import resolve_effective_max_tokens
from sidecar.ai.container import BrainContainer
from sidecar.ai.context.compaction_prompts import format_messages_block
from sidecar.ai.context.handoff_note import (
    build_handoff_note_messages,
    clip_history_for_note,
    handoff_framing_text,
    handoff_note_prompt,
    normalize_focus_project_name,
    parse_handoff_note,
)
from sidecar.ai.context.token_budget import apply_budget_check
from sidecar.ai.engines.admitted import InferenceAdmissionError
from sidecar.ai.feature_flags import FEATURE_PROMPT_CACHE, is_feature_flag_enabled
from sidecar.ai.routing.auxiliary_usage import AuxiliaryUsageLedger, attach_auxiliary_usage
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.protocol import HANDOFF_GENERATE_NOTE_METHOD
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
    "process_handoff_method",
]

_ERROR_DETAIL_MAX_CHARS = 300
_NOTE_MAX_TOKENS = 1_024
# The reply budget is the smallest of the engine/user output cap, the budget's
# summary reservation and the note's own cap; below this it cannot hold a note.
_NOTE_MIN_TOKENS = 128
_LOG_COMPONENT = "runtime.request_dispatch_handoff"
_LOG_EVENT = "sidecar.runtime.handoff_note"


@dataclass(frozen=True)
class _HandoffRequestContext:
    initialized: bool
    message_id: Any
    params: dict[str, Any]
    brain_container: BrainContainer
    logger: logging.Logger
    session_id: str | None
    request_id: str
    inference_admission: Any | None
    focus_project: str | None = None
    orient: bool = False
    usage_ledger: AuxiliaryUsageLedger = field(default_factory=AuxiliaryUsageLedger)


class _HandoffFailure(Exception):
    """A mapped failure carrying its wire reason and optional detail."""

    def __init__(self, reason: str, detail: str = "") -> None:
        super().__init__(reason)
        self.reason = reason
        self.detail = detail


def _error_result(
    context: _HandoffRequestContext, reason: str, detail: str = ""
) -> ProcessOutcome:
    payload: dict[str, Any] = {"status": "error", "reason": reason}
    if detail:
        # result_response does not sanitize; redact before the wire.
        payload["detail"] = sanitize_diagnostic_text(detail, limit=_ERROR_DETAIL_MAX_CHARS)
    return _outcome(context.initialized, result_response(context.message_id, payload))


def _history_messages(params: dict[str, Any]) -> list[dict[str, Any]]:
    from sidecar.runtime.chat_message_validation import validate_auxiliary_messages

    return validate_auxiliary_messages(params.get("messages"), method=HANDOFF_GENERATE_NOTE_METHOD)


def _focus_project(params: dict[str, Any]) -> tuple[bool, str | None]:
    """``(valid, name)`` for the optional ``focus_project`` param."""
    if "focus_project" not in params or params["focus_project"] is None:
        return True, None
    raw = params["focus_project"]
    name = normalize_focus_project_name(raw.get("name")) if isinstance(raw, dict) else None
    return name is not None, name


def process_handoff_method(  # noqa: PLR0913 -- uniform dispatch hook contract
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
    """Dispatch the ``handoff.generate_note`` JSON-RPC method.

    Returns ``None`` if ``method`` is not ``handoff.generate_note``.
    """
    if method != HANDOFF_GENERATE_NOTE_METHOD:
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
        match_legacy_identity_label="handoff",
        default_request_id_prefix="handoff_note",
    )
    if early is not None or prepared is None:
        return early

    focus_valid, focus_project = _focus_project(prepared.params)
    if not focus_valid:
        return _outcome(
            initialized,
            error_response(
                message_id,
                code=INVALID_PARAMS_CODE,
                message="invalid focus_project",
                data={"detail": "focus_project must be an object with a non-empty name"},
            ),
        )

    context = _HandoffRequestContext(
        initialized=initialized,
        message_id=message_id,
        params=prepared.params,
        brain_container=brain_container,
        logger=logger,
        session_id=prepared.session_id,
        request_id=prepared.request_id or "handoff_note_unknown",
        inference_admission=prepared.inference_admission,
        focus_project=focus_project,
        orient=prepared.params.get("intent") == "orient",
    )
    return attach_auxiliary_usage(_process_handoff_request(context), context.usage_ledger)


def _process_handoff_request(context: _HandoffRequestContext) -> ProcessOutcome:
    try:
        messages = _history_messages(context.params)
    except ValueError as error:
        return _outcome(
            context.initialized,
            error_response(context.message_id, code=INVALID_PARAMS_CODE, message=str(error)),
        )
    if not messages:
        return _error_result(context, "no_history")

    _emit_log_event(
        context.logger,
        logging.INFO,
        component=_LOG_COMPONENT,
        event=_LOG_EVENT,
        message="Processing handoff.generate_note request",
        status="start",
        data={
            "session_id": context.session_id,
            "message_count": len(messages),
            "focus_project": context.focus_project is not None,
            "orient": context.orient,
        },
        request_id=context.request_id,
    )
    try:
        note, kept_count, truncated = _generate_note(context, messages)
    except _HandoffFailure as failure:
        _emit_log_event(
            context.logger,
            logging.WARNING,
            component=_LOG_COMPONENT,
            event=_LOG_EVENT,
            message="handoff.generate_note did not produce a note",
            status="failure",
            data={"session_id": context.session_id, "reason": failure.reason},
            request_id=context.request_id,
        )
        return _error_result(context, failure.reason, failure.detail)

    _emit_log_event(
        context.logger,
        logging.INFO,
        component=_LOG_COMPONENT,
        event=_LOG_EVENT,
        message="handoff.generate_note completed",
        status="success",
        data={
            "session_id": context.session_id,
            "message_count": len(messages),
            "kept_message_count": kept_count,
            "transcript_truncated": truncated,
            "note_chars": len(note),
        },
        request_id=context.request_id,
    )
    return _outcome(
        context.initialized,
        result_response(
            context.message_id,
            {"status": "ok", "note": note, "transcript_truncated": truncated},
        ),
    )


def _generate_note(
    context: _HandoffRequestContext, messages: list[dict[str, Any]]
) -> tuple[str, int, bool]:
    """Budget, clip, generate and parse; every non-propagating failure is mapped."""
    stack = context.brain_container.stack
    config = stack.config
    feature_flags = getattr(config, "feature_flags", None) or {}
    cancel_handle = bound_auxiliary_cancel_handle()
    prompt = handoff_note_prompt(context.focus_project, orient=context.orient)
    try:
        _messages, budget, tracker = apply_budget_check(
            messages, config, stack.engine, num_tools=0
        )
        if budget is None or tracker is None or tracker.backend is None:
            raise _HandoffFailure("generation_failed", "token budget unavailable")
        count_tokens = tracker.backend.count_tokens
        max_tokens = min(
            _NOTE_MAX_TOKENS,
            int(budget.summary_reservation()),
            int(
                resolve_effective_max_tokens(
                    config.max_tokens,
                    stack.engine.get_model_max_output_tokens(),
                    user_override=getattr(config, "resolved_user_max_output_tokens", None),
                )
            ),
        )
        if max_tokens < _NOTE_MIN_TOKENS:
            raise _HandoffFailure("generation_failed", "output budget too small for a note")
        room = max(
            0,
            budget.effective_context(0)
            - int(
                count_tokens(
                    handoff_framing_text(prompt, context.focus_project, orient=context.orient)
                )
            )
            - max_tokens,
        )
        kept, truncated = clip_history_for_note(
            messages, count_tokens=count_tokens, max_tokens=room
        )
        conversation = [row for row in kept if row.get("role") != "system"]
        if not conversation or not format_messages_block(conversation):
            if truncated and any(row.get("role") != "system" for row in messages):
                raise _HandoffFailure(
                    "generation_failed", "transcript does not fit the model context"
                )
            raise _HandoffFailure("no_history")
        generate_fn = stack.router._build_compaction_generate_fn(
            request_id=context.request_id,
            max_tokens=max_tokens,
            prompt_cache_enabled=is_feature_flag_enabled(feature_flags, FEATURE_PROMPT_CACHE),
            runtime=LoopRuntime(
                request_id=context.request_id,
                session_id=str(context.session_id or ""),
                cancel_handle=cancel_handle,
                inference_admission=context.inference_admission,
                auxiliary_ledger=context.usage_ledger,
            ),
            purpose="handoff_note",
        )
        raw = generate_fn(
            build_handoff_note_messages(
                kept, prompt=prompt, focus_project=context.focus_project, orient=context.orient
            )
        )
    except (_HandoffFailure, InferenceAdmissionError):
        raise
    except Exception as error:  # never raise across the boundary
        if cancel_handle is not None and getattr(cancel_handle, "cancelled", False):
            raise
        context.logger.exception("handoff.generate_note generation failed")
        raise _HandoffFailure("generation_failed", str(error)) from error
    try:
        note = parse_handoff_note(str(raw or ""), orient=context.orient)
    except ValueError as error:
        raise _HandoffFailure("note_invalid", str(error)) from error
    return note, len(kept), truncated
