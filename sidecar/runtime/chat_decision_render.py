"""Decision → notification serializer for the chat runtime hub.

``_chat_response_from_decision`` turns a resolved ``ChatDecision`` into the
terminal ``ChatResponse`` plus the ordered notification stream (thinking,
tool-execution, tokens, usage/done, canonical turn events).  It sits one layer
above ``chat_response_builders`` and below ``chat_router`` / ``chat_resume``.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from typing import Any

from sidecar.ai.container import BrainContainer, BrainStack
from sidecar.ai.error_codes import CMP_STREAM_INCOMPLETE
from sidecar.ai.feature_flags import (
    FEATURE_CONTEXT_COMPACTION,
    FEATURE_TOKEN_BUDGET,
    is_feature_flag_enabled,
)
from sidecar.ai.routing.router import ChatDecision
from sidecar.ai.routing.turn_boundary import TurnBoundary
from sidecar.protocol import (
    CHAT_DONE_METHOD,
    CHAT_ERROR_METHOD,
)
from sidecar.runtime.chat_decision_render_phases import (
    _AppendCanonical,
    _canonical_appender,
    _decision_turn_boundary,
    _emit_thinking,
    _emit_tool_events,
    _emit_visible_tokens,
    _log_dropped_approval_request,
    _record_request_metrics,
    _resolve_visible_text,
)
from sidecar.runtime.chat_helpers import (
    _decision_usage_payload,
    _fallback_usage_payload,
    attach_compact_threshold,
    attach_context_calibration,
    attach_context_used_tokens,
    attach_context_window,
    estimate_text_tokens,
    notification_context,
)
from sidecar.runtime.chat_models import ChatRequestContext, ChatResponse
from sidecar.runtime.chat_response_builders import _terminal_chat_response
from sidecar.runtime.diagnostics import sanitize_diagnostic_text
from sidecar.runtime.ipc_payloads import IpcPayloadExternalizer
from sidecar.runtime.plan_usage_snapshot import attach_plan_usage
from sidecar.runtime.reasoning_status import sanitize_visible_text
from sidecar.runtime.rpc import notification
from sidecar.runtime.turn_state import (
    RUNTIME_ERROR_TERMINAL_SUBCODES,
    TERMINAL_SUBCODE_STREAM_INCOMPLETE,
    TURN_STATE_COMPLETED,
    TURN_STATE_RUNTIME_ERROR,
)


def _terminal_error_subcode(decision: ChatDecision, terminal_error_code: str) -> str | None:
    """Pick the terminal subcode: the decision's own runtime-error one, else stream-incomplete."""
    explicit_terminal_subcode = getattr(decision, "terminal_subcode", None)
    explicit_terminal_subcode = (
        explicit_terminal_subcode.strip()
        if isinstance(explicit_terminal_subcode, str)
        else ""
    )
    if explicit_terminal_subcode not in RUNTIME_ERROR_TERMINAL_SUBCODES:
        explicit_terminal_subcode = ""
    return explicit_terminal_subcode or (
        TERMINAL_SUBCODE_STREAM_INCOMPLETE
        if terminal_error_code == CMP_STREAM_INCOMPLETE
        else None
    )


def _terminal_error_response(
    *,
    request_context: ChatRequestContext,
    stack: BrainStack,
    decision: ChatDecision,
    notifications: list[dict[str, Any]],
    live_notification_writer: Callable[[dict[str, Any]], Any] | None,
    append_canonical: _AppendCanonical,
) -> ChatResponse | None:
    """Serialize an explicit terminal-error decision as a failed turn, or None if it has none."""
    from . import chat as _chat_hub

    request_id = request_context.request_id
    trace_id = request_context.trace_id
    session_id = request_context.session_id
    terminal_error_code = str(
        getattr(decision, "terminal_error_code", None) or ""
    ).strip()
    if not terminal_error_code:
        return None
    terminal_subcode = _terminal_error_subcode(decision, terminal_error_code)
    visible_error_text = sanitize_visible_text(decision.response_text).strip()
    error_message = sanitize_diagnostic_text(
        visible_error_text or "Chat could not continue.",
        limit=512,
    )
    retryable = bool(getattr(decision, "terminal_error_retryable", False))
    error_payload = {
        **notification_context(
            request_id,
            trace_id=trace_id,
            session_id=session_id,
        ),
        "code": terminal_error_code,
        "message": error_message,
        "retryable": retryable,
    }
    attach_plan_usage(error_payload, stack.engine)
    error_notification = notification(CHAT_ERROR_METHOD, error_payload)
    if live_notification_writer is not None:
        live_notification_writer(error_notification)
    else:
        notifications.append(error_notification)
    append_canonical(
        "turn_failed",
        {
            "code": terminal_error_code,
            "message": error_message,
            "retryable": retryable,
        },
        emit_live=live_notification_writer is not None,
    )
    _chat_hub.log_event(
        _chat_hub.logger,
        logging.WARNING,
        component="runtime.chat",
        event="runtime.chat.decision_terminal_error",
        message="Serialized an explicit terminal chat decision as a failure.",
        status="failure",
        trace_id=trace_id,
        request_id=request_id,
        session_id=session_id,
        data={"error_code": terminal_error_code, "retryable": retryable},
    )
    return _terminal_chat_response(
        request_id=request_id,
        status=TURN_STATE_RUNTIME_ERROR,
        terminal_subcode=terminal_subcode,
        notifications=notifications,
        tool_observation_stack=stack,
        response_text=error_message,
        completion_source=str(
            getattr(decision, "completion_source", "") or "terminal_error"
        ),
    )


def _context_tokens_estimate(
    *,
    decision: ChatDecision,
    feature_flags: dict[str, Any],
    budget_messages: list[dict[str, object]] | None,
) -> int | None:
    """The decision's context-token estimate, or a budget estimate when the flag is on."""
    context_tokens = decision.context_tokens_estimate
    if context_tokens is None and is_feature_flag_enabled(feature_flags, FEATURE_TOKEN_BUDGET):
        from sidecar.ai.context.token_budget import (
            CharEstimationBackend,
            estimate_messages_tokens,
        )

        try:
            from sidecar.ai.context.tokenizers import create_tokenizer_backend

            _backend = create_tokenizer_backend()
        except Exception:  # noqa: BLE001
            _backend = CharEstimationBackend()
        context_tokens = estimate_messages_tokens(budget_messages or [], _backend)
    return context_tokens


def _attach_context_figures(
    *,
    usage_payload: dict[str, Any],
    stack: BrainStack,
    decision: ChatDecision,
    feature_flags: dict[str, Any],
    context_tokens: int | None,
) -> None:
    """Attach the context window, calibration, plan usage, compact threshold and used tokens."""
    if context_tokens is not None:
        usage_payload["context_tokens_estimate"] = context_tokens
    attach_context_window(usage_payload, stack.engine)
    attach_context_calibration(
        usage_payload, decision.context_calibration, stack.engine, stack.config
    )
    if isinstance(getattr(decision, "tool_trim_mark", None), str):
        usage_payload["tool_trim_mark"] = decision.tool_trim_mark
    attach_plan_usage(usage_payload, stack.engine)
    # Only forward the compaction trigger when compaction can actually fire
    # (both flags on); otherwise the meter would advertise an auto-compact
    # point that the disabled runtime will never act on.
    meter_tool_overhead = 0
    if is_feature_flag_enabled(
        feature_flags, FEATURE_TOKEN_BUDGET
    ) and is_feature_flag_enabled(feature_flags, FEATURE_CONTEXT_COMPACTION):
        meter_tool_overhead = attach_compact_threshold(
            usage_payload,
            stack.engine,
            stack.config,
            num_tools=int(decision.tool_schema_count or 0),
            threshold_tokens=getattr(decision, "compact_threshold_tokens", None),
            tool_overhead_tokens=getattr(decision, "context_tool_overhead_tokens", None),
        )
    # After the threshold: the used figure counts the same tool reserve the
    # published threshold includes, so the meter compares like with like.
    attach_context_used_tokens(
        usage_payload,
        context_tokens_estimate=context_tokens,
        tool_overhead_tokens=meter_tool_overhead,
    )


def _build_usage_payload(
    *,
    stack: BrainStack,
    decision: ChatDecision,
    latest_user_content: str,
    visible_response_text: str,
    budget_messages: list[dict[str, object]] | None,
) -> dict[str, Any]:
    """Build the done-notification usage payload with its context-token figures."""
    feature_flags = stack.config.feature_flags or {}
    usage_payload = _decision_usage_payload(
        decision.usage,
        fallback_provider=stack.config.engine_type,
        fallback_model=stack.config.model,
    ) or _fallback_usage_payload(
        latest_user_content=latest_user_content,
        output_tokens=estimate_text_tokens(visible_response_text),
        provider=stack.config.engine_type,
        model=stack.config.model,
    )
    context_tokens = _context_tokens_estimate(
        decision=decision,
        feature_flags=feature_flags,
        budget_messages=budget_messages,
    )
    _attach_context_figures(
        usage_payload=usage_payload,
        stack=stack,
        decision=decision,
        feature_flags=feature_flags,
        context_tokens=context_tokens,
    )
    return usage_payload


def _append_final_text_part(
    *,
    request_context: ChatRequestContext,
    visible_response_text: str,
    completion_source: str,
    append_canonical: _AppendCanonical,
    emit_live: bool,
) -> None:
    """Append the text_part_completed canonical event for a non-empty reply."""
    if not visible_response_text:
        return
    append_canonical(
        "text_part_completed",
        {
            "text": visible_response_text,
            "assistant_phase": "final_answer",
            "segment_id": f"assistant_{request_context.request_id}_seg_0",
            "segment_group_index": 0,
            "completion_source": completion_source,
        },
        emit_live=emit_live,
    )


def _emit_done(
    *,
    request_context: ChatRequestContext,
    stack: BrainStack,
    decision: ChatDecision,
    usage_payload: dict[str, Any],
    visible_response_text: str,
    completion_source: str,
    turn_boundary: TurnBoundary | None,
    notifications: list[dict[str, Any]],
    live_notification_writer: Callable[[dict[str, Any]], Any] | None,
) -> None:
    """Emit chat.done: live (with a log line) when streaming, else queued."""
    from . import chat as _chat_hub

    request_id = request_context.request_id
    done_notification = notification(
        CHAT_DONE_METHOD,
        {
            **notification_context(
                request_id,
                trace_id=request_context.trace_id,
                session_id=request_context.session_id,
            ),
            "usage": usage_payload,
            "stop_reason": "end_turn",
            "model": str(usage_payload.get("model") or stack.config.model),
            "provider": str(usage_payload.get("provider") or stack.config.engine_type),
            "response_text": visible_response_text,
            "completion_source": completion_source,
            **(
                {"resumable_stop": getattr(decision, "resumable_stop", None)}
                if getattr(decision, "resumable_stop", None)
                else {}
            ),
            **(turn_boundary.done_params() if turn_boundary is not None else {}),
        },
    )
    if live_notification_writer is None:
        notifications.append(done_notification)
        return
    live_notification_writer(done_notification)
    _chat_hub.log_event(
        _chat_hub.logger,
        logging.DEBUG,
        component="runtime.chat",
        event="runtime.chat.router_done_emitted_live",
        message="Emitted router chat.done before post-response tasks.",
        status="emitted",
        trace_id=request_context.trace_id,
        request_id=request_id,
        session_id=request_context.session_id,
        data={
            "mode": request_context.mode,
            "stream_notifications": True,
            "streamed_chat_token": True,
        },
    )


def _completed_response(
    *,
    request_context: ChatRequestContext,
    stack: BrainStack,
    brain_container: BrainContainer,
    notifications: list[dict[str, Any]],
    visible_response_text: str,
    completion_source: str,
) -> ChatResponse:
    """The completed terminal response, with post-response tasks as its settlement hook."""
    from . import chat as _chat_hub

    return _terminal_chat_response(
        request_id=request_context.request_id,
        status=TURN_STATE_COMPLETED,
        notifications=notifications,
        tool_observation_stack=stack,
        response_text=visible_response_text,
        completion_source=completion_source,
        post_settlement_callback=lambda: _chat_hub._maybe_run_post_response_tasks(
            session_id=request_context.session_id,
            brain_container=brain_container,
            execution_context=request_context.execution_context,
        ),
    )


def _chat_response_from_decision(
    *,
    request_context: ChatRequestContext,
    latest_user_content: str,
    canonical_session_messages: Any,
    session_title: str,
    brain_container: BrainContainer,
    decision: ChatDecision,
    budget_messages: list[dict[str, object]] | None = None,
    stream_notifications: bool = False,
    notification_writer: Any | None = None,
    canonical_seq_state: dict[str, int] | None = None,
) -> ChatResponse:
    stack = brain_container.stack
    scoped_root = getattr(getattr(request_context, "execution_context", None), "root_path", None)
    payload_externalizer = IpcPayloadExternalizer.from_config(
        stack.config, workspace_root=scoped_root
    )
    turn_diagnostics = getattr(stack, "turn_diagnostics", None)
    _record_request_metrics(
        request_context=request_context,
        decision=decision,
        turn_diagnostics=turn_diagnostics,
    )

    notifications: list[dict[str, Any]] = []
    live_notification_writer = (
        notification_writer
        if stream_notifications
        and callable(notification_writer)
        and "chat.token" in decision.streamed_event_types
        else None
    )
    terminal_stream_live = live_notification_writer is not None
    # One request-owned counter (W2-30-F07): the caller threads the same dict
    # through router, approval emissions, and resume so seq never restarts.
    append_canonical = _canonical_appender(
        request_context=request_context,
        stack=stack,
        notifications=notifications,
        live_notification_writer=live_notification_writer,
        seq_state=canonical_seq_state if canonical_seq_state is not None else {"seq": 0},
    )

    _emit_thinking(
        request_context=request_context,
        stack=stack,
        decision=decision,
        notifications=notifications,
        append_canonical=append_canonical,
    )
    _emit_tool_events(
        request_context=request_context,
        decision=decision,
        payload_externalizer=payload_externalizer,
        notifications=notifications,
        append_canonical=append_canonical,
    )
    terminal_error_response = _terminal_error_response(
        request_context=request_context,
        stack=stack,
        decision=decision,
        notifications=notifications,
        live_notification_writer=live_notification_writer,
        append_canonical=append_canonical,
    )
    if terminal_error_response is not None:
        return terminal_error_response
    _log_dropped_approval_request(request_context=request_context, decision=decision)

    turn_boundary = _decision_turn_boundary(decision)
    visible_response_text, completion_source = _resolve_visible_text(
        request_context=request_context,
        decision=decision,
        turn_boundary=turn_boundary,
        turn_diagnostics=turn_diagnostics,
    )
    _emit_visible_tokens(
        request_context=request_context,
        decision=decision,
        visible_response_text=visible_response_text,
        notifications=notifications,
        append_canonical=append_canonical,
    )
    usage_payload = _build_usage_payload(
        stack=stack,
        decision=decision,
        latest_user_content=latest_user_content,
        visible_response_text=visible_response_text,
        budget_messages=budget_messages,
    )
    _append_final_text_part(
        request_context=request_context,
        visible_response_text=visible_response_text,
        completion_source=completion_source,
        append_canonical=append_canonical,
        emit_live=terminal_stream_live,
    )
    _emit_done(
        request_context=request_context,
        stack=stack,
        decision=decision,
        usage_payload=usage_payload,
        visible_response_text=visible_response_text,
        completion_source=completion_source,
        turn_boundary=turn_boundary,
        notifications=notifications,
        live_notification_writer=live_notification_writer,
    )
    append_canonical(
        "turn_completed",
        {
            "stop_reason": "end_turn",
            "model": str(usage_payload.get("model") or stack.config.model),
            "provider": str(usage_payload.get("provider") or stack.config.engine_type),
        },
        emit_live=terminal_stream_live,
    )
    return _completed_response(
        request_context=request_context,
        stack=stack,
        brain_container=brain_container,
        notifications=notifications,
        visible_response_text=visible_response_text,
        completion_source=completion_source,
    )
