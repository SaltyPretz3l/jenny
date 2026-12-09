"""Rendering phases for ``chat_decision_render._chat_response_from_decision``.

Each phase emits or decides one part of the response a finished ``ChatDecision``
becomes: thinking, tool events, the visible text and its tokens.  The usage,
terminal-error and done phases live beside the top-level function.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from typing import Any, Protocol

from sidecar.ai.container import BrainStack
from sidecar.ai.feature_flags import (
    FEATURE_CANONICAL_TURN_EVENTS,
    is_feature_flag_enabled,
)
from sidecar.ai.routing.router import ChatDecision, ToolExecutionOutcome
from sidecar.ai.routing.turn_boundary import TurnBoundary, ends_turn_at_next_step
from sidecar.ai.routing.turn_event_contract import build_canonical_turn_event
from sidecar.ai.thinking_guard import resolve_thinking_budget_chars
from sidecar.ai.tools.tool_families import saved_tool_output
from sidecar.ai.tools.trusted_attachments import attachment_refs
from sidecar.protocol import (
    CHAT_THINKING_KIND_REASONING,
    CHAT_TOKEN_METHOD,
    TOOL_EXECUTING_METHOD,
    TOOL_RESULT_METHOD,
    TURN_EVENT_METHOD,
)
from sidecar.runtime.chat_helpers import (
    notification_context,
    thinking_notification,
    tokenize_with_whitespace,
)
from sidecar.runtime.chat_models import ChatRequestContext
from sidecar.runtime.ipc_payloads import IpcPayloadExternalizer
from sidecar.runtime.reasoning_status import sanitize_visible_text
from sidecar.runtime.rpc import notification


def _record_request_metrics(
    *,
    request_context: ChatRequestContext,
    decision: ChatDecision,
    turn_diagnostics: Any,
) -> None:
    """Record the request-shape metrics for this turn when diagnostics are on."""
    if turn_diagnostics is None:
        return
    turn_diagnostics.record_request_metrics(
        request_id=request_context.request_id,
        mode=request_context.mode,
        context_tokens_estimate=decision.context_tokens_estimate,
        message_count=decision.message_count,
        tool_schema_count=decision.tool_schema_count,
    )


class _AppendCanonical(Protocol):
    """Appends one canonical turn event (live when asked and a writer exists)."""

    def __call__(
        self,
        event_type: str,
        payload: dict[str, Any] | None = None,
        *,
        tool_call_id: str = "",
        emit_live: bool = False,
    ) -> None: ...


def _canonical_appender(
    *,
    request_context: ChatRequestContext,
    stack: BrainStack,
    notifications: list[dict[str, Any]],
    live_notification_writer: Callable[[dict[str, Any]], Any] | None,
    seq_state: dict[str, int],
) -> _AppendCanonical:
    """Build the closure that appends canonical turn events to this response."""
    request_id = request_context.request_id
    trace_id = request_context.trace_id
    session_id = request_context.session_id
    canonical_turn_events_enabled = is_feature_flag_enabled(
        stack.config.feature_flags or {},
        FEATURE_CANONICAL_TURN_EVENTS,
    )

    def append_canonical(
        event_type: str,
        payload: dict[str, Any] | None = None,
        *,
        tool_call_id: str = "",
        emit_live: bool = False,
    ) -> None:
        if not canonical_turn_events_enabled:
            return
        canonical_seq = int(seq_state.get("seq", 0)) + 1
        seq_state["seq"] = canonical_seq
        source_payload = dict(payload or {})
        if trace_id:
            source_payload["trace_id"] = trace_id
        event = build_canonical_turn_event(
            event_type=event_type,
            # A resumed continuation runs under a fresh request id but joins
            # the logical turn it continues (tool_loop_calls does the same).
            turn_id=request_context.logical_turn_id or request_id,
            stream_id=request_id,
            session_id=session_id or "",
            seq=canonical_seq,
            payload=source_payload,
            tool_call_id=tool_call_id,
        )
        turn_notification = notification(TURN_EVENT_METHOD, event.to_payload())
        if emit_live and live_notification_writer is not None:
            live_notification_writer(turn_notification)
            return
        notifications.append(turn_notification)

    return append_canonical


def _emit_thinking(
    *,
    request_context: ChatRequestContext,
    stack: BrainStack,
    decision: ChatDecision,
    notifications: list[dict[str, Any]],
    append_canonical: _AppendCanonical,
) -> None:
    """Emit the thinking notification and its canonical event unless already streamed."""
    if "chat.thinking" in decision.streamed_event_types or not decision.thinking_text:
        return
    request_id = request_context.request_id
    thinking_budget_chars = resolve_thinking_budget_chars(
        stack.engine, getattr(stack.config, "max_tokens", 0)
    )
    notifications.append(
        thinking_notification(
            request_id,
            trace_id=request_context.trace_id,
            session_id=request_context.session_id,
            delta=decision.thinking_text,
            thinking_id=f"think_{request_id}",
            kind=decision.thinking_kind,
            persist=decision.persist_thinking,
            thinking_budget_chars=(
                thinking_budget_chars
                if decision.persist_thinking
                or decision.thinking_kind == CHAT_THINKING_KIND_REASONING
                else None
            ),
        )
    )
    append_canonical(
        "reasoning_delta" if decision.persist_thinking else "status_part",
        {
            (
                "delta"
                if decision.persist_thinking
                else "status_text"
            ): decision.thinking_text,
            "thinking_id": f"think_{request_id}",
            "kind": decision.thinking_kind,
            "persist": decision.persist_thinking,
        },
    )


def _emit_tool_executing(
    *,
    request_context: ChatRequestContext,
    outcome: ToolExecutionOutcome,
    payload_externalizer: IpcPayloadExternalizer,
    notifications: list[dict[str, Any]],
    append_canonical: _AppendCanonical,
) -> None:
    """Emit one tool.executing notification and its tool_execution_started event."""
    tool_call_id = str(outcome.call_id or "").strip()
    request_id = request_context.request_id
    trace_id = request_context.trace_id
    session_id = request_context.session_id
    executing_payload = {
        **notification_context(request_id, trace_id=trace_id, session_id=session_id),
        "tool_name": outcome.tool_name,
        "tool_call_id": tool_call_id,
        "tool_input": dict(outcome.tool_input),
    }
    executing_payload = payload_externalizer.harden_tool_notification(
        method=TOOL_EXECUTING_METHOD,
        params=executing_payload,
        request_id=request_id,
        trace_id=trace_id,
        session_id=session_id,
    )
    notifications.append(
        notification(
            TOOL_EXECUTING_METHOD,
            executing_payload,
        )
    )
    append_canonical(
        "tool_execution_started",
        {
            "tool_name": outcome.tool_name,
            "tool_input": dict(outcome.tool_input),
        },
        tool_call_id=tool_call_id,
    )


def _tool_result_payload(
    *,
    request_context: ChatRequestContext,
    outcome: ToolExecutionOutcome,
    tool_call_id: str,
    outcome_attachments: tuple[Any, ...],
) -> dict[str, Any]:
    """Build the live tool.result params (before payload hardening) for one outcome."""
    result_payload: dict[str, Any] = {
        **notification_context(
            request_context.request_id,
            trace_id=request_context.trace_id,
            session_id=request_context.session_id,
        ),
        "tool_name": outcome.tool_name,
        "tool_call_id": tool_call_id,
        "success": outcome.success,
        "output": outcome.output,
        "content_type": outcome.content_type,
        "tool_input": dict(outcome.tool_input),
    }
    if outcome.ui_payload is not None:
        result_payload["ui_payload"] = outcome.ui_payload
    if outcome.generated_artifacts:
        result_payload["generated_artifacts"] = [
            dict(item) for item in outcome.generated_artifacts
        ]
    if outcome.error_code:
        result_payload["error_code"] = outcome.error_code
    if outcome.metadata:
        result_payload["metadata"] = dict(outcome.metadata)
    if outcome_attachments:
        # WIDE-019: live notification carries the full (admitted,
        # bounded) payloads; the canonical event below persists
        # only safe refs — never bytes/base64.
        result_payload["trusted_attachments"] = [
            dict(item) for item in outcome_attachments
        ]
    return result_payload


def _emit_tool_result(
    *,
    request_context: ChatRequestContext,
    outcome: ToolExecutionOutcome,
    payload_externalizer: IpcPayloadExternalizer,
    notifications: list[dict[str, Any]],
    append_canonical: _AppendCanonical,
) -> None:
    """Emit one tool.result notification and its completed/failed canonical event."""
    tool_call_id = str(outcome.call_id or "").strip()
    outcome_attachments = tuple(getattr(outcome, "trusted_attachments", ()) or ())
    result_payload = _tool_result_payload(
        request_context=request_context,
        outcome=outcome,
        tool_call_id=tool_call_id,
        outcome_attachments=outcome_attachments,
    )
    result_payload = payload_externalizer.harden_tool_notification(
        method=TOOL_RESULT_METHOD,
        params=result_payload,
        request_id=request_context.request_id,
        trace_id=request_context.trace_id,
        session_id=request_context.session_id,
    )
    notifications.append(notification(TOOL_RESULT_METHOD, result_payload))
    append_canonical(
        "tool_execution_completed" if outcome.success else "tool_execution_failed",
        {
            "tool_name": outcome.tool_name,
            "success": outcome.success,
            "tool_output_summary": saved_tool_output(
                outcome.tool_name, outcome.output, outcome.metadata
            ),
            "content_type": outcome.content_type,
            "tool_input": dict(outcome.tool_input),
            **({"error_code": outcome.error_code} if outcome.error_code else {}),
            **({"metadata": dict(outcome.metadata)} if outcome.metadata else {}),
            **(
                {"trusted_attachment_refs": attachment_refs(outcome_attachments)}
                if outcome_attachments
                else {}
            ),
        },
        tool_call_id=tool_call_id,
    )


def _emit_tool_events(
    *,
    request_context: ChatRequestContext,
    decision: ChatDecision,
    payload_externalizer: IpcPayloadExternalizer,
    notifications: list[dict[str, Any]],
    append_canonical: _AppendCanonical,
) -> None:
    """Emit tool.executing then tool.result for each outcome not already streamed."""
    if not decision.tool_results:
        return
    streamed = decision.streamed_event_types
    for outcome in decision.tool_results:
        if "tool.executing" not in streamed:
            _emit_tool_executing(
                request_context=request_context,
                outcome=outcome,
                payload_externalizer=payload_externalizer,
                notifications=notifications,
                append_canonical=append_canonical,
            )
        if "tool.result" not in streamed:
            _emit_tool_result(
                request_context=request_context,
                outcome=outcome,
                payload_externalizer=payload_externalizer,
                notifications=notifications,
                append_canonical=append_canonical,
            )


def _log_dropped_approval_request(
    *,
    request_context: ChatRequestContext,
    decision: ChatDecision,
) -> None:
    """Log loudly when a decision reaches rendering still carrying an approval request."""
    from . import chat as _chat_hub

    if getattr(decision, "approval_request", None) is None:
        return
    # Callers own the approval branch: a decision still carrying an
    # approval request means that branch was skipped and the request is
    # about to be discarded, settling the turn as a silent success. This
    # is a caller bug -- make it loud instead of invisible.
    _chat_hub.log_event(
        _chat_hub.logger,
        logging.ERROR,
        component="runtime.chat",
        event="runtime.chat.approval_request_dropped",
        message=(
            "Terminal chat decision still carried an unconsumed approval "
            "request; the caller skipped its awaiting_approval branch."
        ),
        status="failure",
        trace_id=request_context.trace_id,
        request_id=request_context.request_id,
        session_id=request_context.session_id,
        data={"tool_result_count": len(decision.tool_results)},
    )


def _decision_turn_boundary(decision: ChatDecision) -> TurnBoundary | None:
    """The decision's session-proposal / next-step boundary, or None."""
    turn_boundary = getattr(decision, "turn_boundary", None)
    if not isinstance(turn_boundary, TurnBoundary):
        return None
    return turn_boundary


def _toolwork_only_fallback(*, successful: int, failed: int) -> str:
    if failed:
        return (
            f"Tool work finished with {successful} successful and {failed} failed "
            "tool result(s), but the model did not return a visible final answer. "
            "Review the tool results above."
        )
    return (
        "Tool work completed successfully, but the model did not return a visible "
        "final answer. Review the tool results above."
    )


def _resolve_visible_text(
    *,
    request_context: ChatRequestContext,
    decision: ChatDecision,
    turn_boundary: TurnBoundary | None,
    turn_diagnostics: Any,
) -> tuple[str, str]:
    """Return (visible text, completion source), recovering a blank post-tool reply.

    Also records the terminal-completion diagnostics for the turn.
    """
    from . import chat as _chat_hub

    request_id = request_context.request_id
    visible_response_text = sanitize_visible_text(decision.response_text)
    completion_source = str(getattr(decision, "completion_source", "model") or "model")
    successful_tool_result_count = sum(
        1 for outcome in decision.tool_results if getattr(outcome, "success", False)
    )
    failed_tool_result_count = len(decision.tool_results) - successful_tool_result_count
    fallback_applied = False
    # A turn that ended at a session-proposal boundary or its next-step card may have no
    # visible text: the card or proposal is the end of the reply.
    if (
        not visible_response_text.strip()
        and decision.tool_results
        and turn_boundary is None
        and not ends_turn_at_next_step(decision.tool_results)
    ):
        visible_response_text = _toolwork_only_fallback(
            successful=successful_tool_result_count,
            failed=failed_tool_result_count,
        )
        completion_source = "deterministic_tool_fallback"
        fallback_applied = True
        _chat_hub.log_event(
            _chat_hub.logger,
            logging.WARNING,
            component="runtime.chat",
            event="runtime.chat.toolwork_only_completion_recovered",
            message="Recovered a blank post-tool completion.",
            status="degraded",
            trace_id=request_context.trace_id,
            request_id=request_id,
            session_id=request_context.session_id,
            data={
                "tool_result_count": len(decision.tool_results),
                "successful_tool_result_count": successful_tool_result_count,
                "failed_tool_result_count": failed_tool_result_count,
            },
        )
    if (
        turn_diagnostics is not None
        and hasattr(turn_diagnostics, "record_terminal_completion")
    ):
        turn_diagnostics.record_terminal_completion(
            request_id=request_id,
            completion_source=completion_source,
            visible_response_chars=len(visible_response_text),
            tool_result_count=len(decision.tool_results),
            successful_tool_result_count=successful_tool_result_count,
            fallback_applied=fallback_applied,
        )
    return visible_response_text, completion_source


def _emit_visible_tokens(
    *,
    request_context: ChatRequestContext,
    decision: ChatDecision,
    visible_response_text: str,
    notifications: list[dict[str, Any]],
    append_canonical: _AppendCanonical,
) -> None:
    """Emit the visible reply as chat.token deltas unless it already streamed."""
    if "chat.token" in decision.streamed_event_types:
        return
    deltas = tokenize_with_whitespace(visible_response_text)
    for sequence, delta in enumerate(deltas, start=1):
        notifications.append(notification(
            CHAT_TOKEN_METHOD,
            {
                **notification_context(
                    request_context.request_id,
                    trace_id=request_context.trace_id,
                    session_id=request_context.session_id,
                ),
                "delta": delta,
                "role": "assistant",
            },
        ))
        # sequence must be 1-based to match legacyTextSequence in managed runtime dedup
        append_canonical(
            "text_delta",
            {
                "delta": delta,
                "role": "assistant",
                "sequence": sequence,
            },
        )
