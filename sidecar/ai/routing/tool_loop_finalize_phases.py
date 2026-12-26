"""Decision phases of the tool loop's final-response step (P8).

Carved from ``tool_loop_finalize._handle_final_response``: each function is one
named decision of the no-tool-call branch and takes the running loop as its
first argument. A phase returns ``PROCEED`` when it decided nothing and the
next one runs; any other value (including ``None``, "go round the loop again")
is the result ``_handle_final_response`` returns. Hub module names are reached
through a function-local ``import sidecar.ai.routing.tool_loop as _tl_hub`` so
tests can patch them on the hub.
"""

from __future__ import annotations

import logging
from dataclasses import replace
from typing import TYPE_CHECKING, Any

from sidecar.ai.routing.thinking_checkpoint import (
    is_context_window_exhausted,
    resolve_checkpoint_context_window,
)

if TYPE_CHECKING:
    from sidecar.ai.routing.tool_loop_finalize import _FinalResponseMixin as _Loop

logger = logging.getLogger("sidecar.ai.routing.tool_loop")

# Returned by a phase that decided nothing; a real result (even None) is not this.
PROCEED: Any = object()


def wind_down_empty_post_tool(loop: _Loop, result: Any, iteration: int) -> Any:
    """An empty post-tool completion winds down before normal finalization."""
    import sidecar.ai.routing.tool_loop as _tl_hub

    recovery = _tl_hub.tool_loop_recovery
    # After a checklist closeout an empty completion ends on the reply it set aside.
    if decided := (
        _tl_hub.pending_todos.finish_with_set_aside_reply(loop, result)
        or recovery.maybe_wind_down_tool_cap_final(loop, result)
    ):
        return decided
    if (
        not loop.outcomes or str(result.content or "").strip()
        or loop._defers_empty_final(result)
        or iteration >= loop.iteration_total
    ):
        return PROCEED
    can_retry = _tl_hub.pending_todos.continuation_available(loop)
    # Open todo items: spend a continuation, tools kept.
    if can_retry and _tl_hub.pending_todos.continue_pending_todos(loop, iteration):
        return None
    if (
        _tl_hub.thinking_checkpoint.stopped_inside_reasoning(result)
        # A dropped or unparsed tool call keeps its own retry and error paths.
        and not result.inband_tool_call_parse_failed
        and not result.tool_call_truncated
    ):
        # Answer from the reasoning it stopped in, not the tool-result dump.
        return _tl_hub.thinking_checkpoint.reasoning_only_stop_wind_down(loop, result)
    if can_retry:
        return recovery.empty_final_wind_down(loop)
    return PROCEED


def retry_unparsed_tool_call(loop: _Loop, result: Any) -> Any:
    """An in-band tool call that failed to parse gets a reflexive retry, else the empty ending."""
    import sidecar.ai.routing.tool_loop as _tl_hub

    if not result.inband_tool_call_parse_failed:
        return PROCEED
    from sidecar.ai.routing import tool_call_retry as _reflexive

    _did_retry, loop.pending_retry_response_format = _reflexive.run_reflexive_retry(
        kernel=loop.kernel,
        inband_tool_call_parse_failed=True,
        surviving_calls=(), validation_errors=(),
        tool_payload=loop.tool_payload, working_messages=loop.working_messages,
        retries_used=loop.reflexive_retries_used, request_id=loop.request_id,
        session_id=loop.session_id,
        parse_diagnostics=getattr(result, "tool_call_parse_diagnostics", None))
    if _did_retry:
        _tl_hub.loop_event_emit.emit_stream_reset_for_retry(
            loop.runtime, loop.streamed_event_types, reason="reflexive_retry")
        return None
    outcome = loop._finish_empty_generation(result)
    return PROCEED if outcome is None else outcome


def settle_budget_stops(loop: _Loop, result: Any, response_text: str, iteration: int) -> Any:
    """Budget stops: a full context, a thinking-budget checkpoint, an output-capped stream."""
    decided = recover_context_window(loop, result, iteration)
    if decided is not PROCEED:
        return decided
    decided = loop._final_maybe_checkpoint_thinking_budget(result, iteration)
    if decided is not PROCEED:
        return decided
    cut_off = loop._finish_stream_cut_off(result, response_text, iteration)
    return PROCEED if cut_off is None else cut_off


def reject_unfinal_reply(
    loop: _Loop,
    result: Any,
    raw_content: str,
    response_text: str,
    iteration: int,
) -> Any:
    """A reply that cannot stand as the final answer is retried, replaced or ended here."""
    response_looks_like_fake_tool_use = loop.kernel._should_nudge_tool_use(
        response_text,
        raw_content,
        loop.tool_payload,
        tool_statuses=loop.tool_statuses,
    )
    explicitly_requested_tools = loop.kernel._explicitly_requested_tool_payload(
        loop.latest_user_content,
        loop.tool_payload,
    )
    decided = current_info_fallback(loop, response_looks_like_fake_tool_use, iteration)
    if decided is not PROCEED:
        return decided
    decided = maybe_issue_tool_nudge(
        loop,
        response_text,
        response_looks_like_fake_tool_use,
        explicitly_requested_tools,
        iteration,
    )
    if decided is not PROCEED:
        return decided
    decided = recover_post_tool_response(loop, response_text, iteration)
    if decided is not PROCEED:
        return decided
    return stop_repeated_empty_generation(loop, result, response_text)


def apply_verification_gate(loop: _Loop, response_text: str, iteration: int) -> str | None:
    """Verification gate (P8b): the reply text to finish with, or None to go round again.

    The last thing before the turn settles: the model is about to claim it
    finished, so this is the moment to check. A retry loops back with the
    failing verdict on a carve-out iteration; anything else appends one
    honest sentence and lets the turn complete exactly as it would have.
    """
    gate_decision = loop._run_verification_gate(iteration)
    if gate_decision.retry:
        retry_for_verification_gate(loop, gate_decision.feedback)
        return None
    if gate_decision.note and response_text:
        return append_gate_note(loop, response_text, gate_decision.note)
    return response_text


def recover_context_window(loop: _Loop, result: Any, iteration: int) -> Any:
    """A context-full stop recovers (or winds down); otherwise fall through."""
    import sidecar.ai.routing.tool_loop as _tl_hub

    context_window = resolve_checkpoint_context_window(
        loop.kernel._engine,
        loop.kernel._config,
    )
    if is_context_window_exhausted(result, context_window=context_window):
        return _tl_hub.tool_loop_compaction.recover_context_window_exhaustion(
            loop,
            result,
            iteration=iteration,
            num_tools=_tl_hub.count_full_tool_schemas(loop.tool_payload),
            wind_down=_tl_hub.tool_loop_recovery.budget_exhausted_wind_down,
        )
    return PROCEED


def current_info_fallback(
    loop: _Loop,
    response_looks_like_fake_tool_use: bool,
    iteration: int,
) -> Any:
    """Current-info unavailability fallback (web search disabled): canned reply or fall through."""
    import sidecar.ai.routing.tool_loop as _tl_hub

    current_info_unavailable_response = _tl_hub._current_info_unavailability_response(
        latest_user_content=loop.latest_user_content,
        tool_statuses=loop.tool_statuses,
    )
    if not (
        not loop.outcomes
        and current_info_unavailable_response is not None
        and response_looks_like_fake_tool_use
    ):
        return PROCEED
    runtime = loop.runtime
    _tl_hub.log_event(
        logger,
        logging.WARNING,
        component="ai.router",
        event="ai.router.current_info_unavailable_fallback",
        message=(
            "Current-info request could not execute a live web lookup; "
            "returning exact unavailability reason instead of pseudo-search text."
        ),
        status="degraded",
        data={"iteration": iteration},
        request_id=loop.request_id,
    )
    _tl_hub.heuristic_fires.emit_heuristic_fire(runtime, "current_info_canned_reply")
    _tl_hub.loop_event_emit.emit_stream_reset_for_retry(
        runtime,
        loop.streamed_event_types,
        reason="deterministic_replacement",
    )
    return loop._finish_text(
        current_info_unavailable_response,
        status="Live web lookup unavailable for this request.",
        completion_source="deterministic_tool_fallback",
        reason="current_info_unavailable",
    )


def maybe_issue_tool_nudge(
    loop: _Loop,
    response_text: str,
    response_looks_like_fake_tool_use: bool,
    explicitly_requested_tools: list[dict[str, Any]],
    iteration: int,
) -> Any:
    """Retry once with a tool nudge, or fall back, when a required tool call was only narrated."""
    import sidecar.ai.routing.tool_loop as _tl_hub

    if not _tl_hub._should_issue_tool_nudge(
        kernel=loop.kernel,
        mode_policy=loop.mode_policy,
        outcomes=loop.outcomes,
        response_looks_like_fake_tool_use=(
            response_looks_like_fake_tool_use or bool(explicitly_requested_tools)
        ),
    ):
        return PROCEED
    if not loop.tool_nudge_attempted and iteration < loop.iteration_total:
        return issue_tool_nudge(
            loop, response_text, explicitly_requested_tools, iteration
        )
    return tool_nudge_fallback(loop, bool(explicitly_requested_tools), iteration)


def issue_tool_nudge(
    loop: _Loop,
    response_text: str,
    explicitly_requested_tools: list[dict[str, Any]],
    iteration: int,
) -> None:
    """First nudge: queue the tool-use reminder and re-enter the loop."""
    import sidecar.ai.routing.tool_loop as _tl_hub

    runtime = loop.runtime
    kernel = loop.kernel
    loop.tool_nudge_attempted = True
    _tl_hub.heuristic_fires.emit_heuristic_fire(
        runtime, "tool_use_nudge", action="retry",
        trigger=(
            "explicit_tool_request" if explicitly_requested_tools else "fake_tool_use"
        ),
    )
    _tl_hub.loop_event_emit.emit_stream_reset_for_retry(
        runtime,
        loop.streamed_event_types,
        reason="nudge_retry",
    )
    _tl_hub.log_event(
        logger,
        logging.WARNING,
        component="ai.router",
        event="ai.router.tool_nudge_issued",
        message=(
            "Model did not emit a required structured tool call; "
            "retrying once with an explicit tool nudge."
        ),
        status="retry",
        data={
            "iteration": iteration,
            "trigger": (
                "explicit_tool_request"
                if explicitly_requested_tools
                else "fake_tool_use"
            ),
            "requested_tools": [
                str((tool.get("function") or tool).get("name") or "")
                for tool in explicitly_requested_tools
            ],
        },
        request_id=loop.request_id,
    )
    # Point a fake_tool_use nudge at the tools the model actually
    # narrated. Without this the nudge advertises the whole payload
    # and demonstrates tool_payload[0] -- alphabetically
    # ``apply_patch`` -- which a local 27B model copied back as a
    # real patch call carrying the placeholder arguments.
    from sidecar.ai.routing import engine_messages as _engine_messages

    narrated_tools = (
        []
        if explicitly_requested_tools
        else _engine_messages.nudge_trigger_tool_names(
            response_text,
            loop.tool_payload,
            tool_statuses=loop.tool_statuses,
        )
    )
    narrated_payload = [
        tool
        for tool in loop.tool_payload
        if str((tool.get("function") or tool).get("name") or "").strip().lower()
        in narrated_tools
    ]
    nudge_payload = explicitly_requested_tools or narrated_payload or loop.tool_payload
    loop.working_messages.append(
        {
            "role": "user",
            "content": (
                kernel._build_explicit_tool_use_nudge(nudge_payload)
                if explicitly_requested_tools
                else kernel._build_tool_use_nudge(
                    nudge_payload,
                    trigger_tool_names=narrated_tools,
                )
            ),
        }
    )


def tool_nudge_fallback(loop: _Loop, explicit_request: bool, iteration: int) -> Any:
    """The nudge was spent (or had no iteration left): end with the safe fallback text."""
    import sidecar.ai.routing.tool_loop as _tl_hub

    runtime = loop.runtime
    no_retry_capacity = not loop.tool_nudge_attempted
    _tl_hub.heuristic_fires.emit_heuristic_fire(
        runtime, "tool_use_nudge", action="fallback",
        trigger="explicit_tool_request" if explicit_request else "fake_tool_use",
    )
    _tl_hub.log_event(
        logger,
        logging.WARNING,
        component="ai.router",
        event=(
            "ai.router.tool_nudge_skipped_no_capacity"
            if no_retry_capacity
            else "ai.router.tool_nudge_fallback"
        ),
        message=(
            "No tool-capable iteration remained for the required tool retry; "
            "returning a safe fallback."
            if no_retry_capacity
            else (
                "Model still did not emit the required structured tool call "
                "after the explicit retry nudge; returning a safe fallback."
            )
        ),
        status="degraded",
        data={"iteration": iteration},
        request_id=loop.request_id,
    )
    _tl_hub.loop_event_emit.emit_stream_reset_for_retry(
        runtime,
        loop.streamed_event_types,
        reason=("deterministic_replacement" if no_retry_capacity else "nudge_retry"),
    )
    return loop._finish_text(
        _tl_hub.TOOL_NUDGE_FALLBACK_RESPONSE,
        status="Tool call retry failed; returning a safe fallback.",
        completion_source="deterministic_tool_fallback",
        reason=(
            "tool_nudge_no_capacity" if no_retry_capacity else "tool_nudge_fallback"
        ),
    )


def recover_post_tool_response(loop: _Loop, response_text: str, iteration: int) -> Any:
    """Unified post-tool recovery: a continuation retry, then a deterministic fallback.

    Three triggers share the continuation retry and one deterministic
    fallback: an invalid restart after successful tools (greeting /
    empty chat menu / bad harness inventory answer), no visible
    assistant text after tools, and a response that denies the failed
    tool-result context it was given. The retry budget
    (``pending_todos.continuation_available``: one per stall, re-armed
    by progress) is shared across triggers and requires a spare
    iteration; the fallback is deterministic text built from this
    turn's tool outcomes.
    """
    import sidecar.ai.routing.tool_loop as _tl_hub

    successful_outcome_count = sum(
        1 for outcome in loop.outcomes if getattr(outcome, "success", False)
    )
    post_tool_invalid_reason = _tl_hub._post_tool_invalid_response_reason(
        response_text=response_text,
    )
    post_tool_response_invalid = (
        loop.outcomes
        and successful_outcome_count > 0
        and bool(post_tool_invalid_reason)
    )
    recovery_trigger, recovery_nudge, fallback_text = classify_post_tool_recovery(
        loop, response_text, post_tool_invalid_reason, bool(post_tool_response_invalid)
    )
    if not recovery_trigger:
        return PROCEED
    recovery_log_data = _tl_hub._post_tool_invalid_log_data(
        iteration=iteration,
        response_text=response_text,
        invalid_reason=post_tool_invalid_reason,
        successful_outcome_count=successful_outcome_count,
        outcome_count=len(loop.outcomes),
    )
    recovery_log_data["trigger"] = recovery_trigger
    if (
        _tl_hub.pending_todos.continuation_available(loop)
        and iteration < loop.iteration_total
    ):
        _tl_hub.pending_todos.queue_post_tool_retry(
            loop, trigger=recovery_trigger, nudge=recovery_nudge,
            log_data=recovery_log_data,
        )
        return None
    if fallback_text:
        return post_tool_recovery_fallback(
            loop, recovery_trigger, fallback_text, recovery_log_data
        )
    return PROCEED


def classify_post_tool_recovery(
    loop: _Loop,
    response_text: str,
    post_tool_invalid_reason: Any,
    post_tool_response_invalid: bool,
) -> tuple[str, Any, str]:
    """Pick the recovery trigger, its retry nudge and the deterministic fallback text."""
    import sidecar.ai.routing.tool_loop as _tl_hub

    recovery_trigger = ""
    recovery_nudge = _tl_hub._POST_TOOL_CONTINUATION_NUDGE
    fallback_text: str = ""
    if post_tool_response_invalid:
        recovery_trigger = f"invalid_restart:{post_tool_invalid_reason}"
        fallback_text = _tl_hub._successful_tool_context_response(loop.outcomes) or ""
    elif loop.outcomes and not response_text:
        fallback_text = _tl_hub._empty_post_tool_context_response(loop.outcomes) or ""
        if fallback_text:
            recovery_trigger = "empty_after_tools"
    elif response_text:
        fallback_text = (
            _tl_hub._failed_tool_context_response(loop.outcomes, response_text) or ""
        )
        if fallback_text:
            recovery_trigger = "ignored_failure_context"
            recovery_nudge = _tl_hub._TOOL_FAILURE_CONTEXT_NUDGE
    return recovery_trigger, recovery_nudge, fallback_text


def post_tool_recovery_fallback(
    loop: _Loop,
    recovery_trigger: str,
    fallback_text: str,
    recovery_log_data: dict[str, Any],
) -> Any:
    """The retry was spent: replace the reply with the deterministic tool-context summary."""
    import sidecar.ai.routing.tool_loop as _tl_hub

    runtime = loop.runtime
    _tl_hub.heuristic_fires.emit_heuristic_fire(
        runtime, "post_tool_recovery", trigger=recovery_trigger, action="fallback"
    )
    _tl_hub.loop_event_emit.emit_stream_reset_for_retry(
        runtime,
        loop.streamed_event_types,
        reason="deterministic_replacement",
    )
    _tl_hub._emit_deterministic_response_tokens(
        runtime=runtime,
        streamed_event_types=loop.streamed_event_types,
        response_text=fallback_text,
    )
    _tl_hub.log_event(
        logger,
        logging.WARNING,
        component="ai.router",
        event="ai.router.post_tool_recovery_fallback",
        message=(
            "Post-tool response still needs recovery after the "
            f"continuation retry ({recovery_trigger}); returning "
            "a deterministic tool-context summary."
        ),
        status="degraded",
        data=recovery_log_data,
        request_id=loop.request_id,
    )
    return loop._finish_text(
        fallback_text,
        status="Using deterministic tool result context.",
        completion_source="deterministic_tool_fallback",
        reason=f"post_tool_recovery_fallback:{recovery_trigger}",
    )


def stop_repeated_empty_generation(loop: _Loop, result: Any, response_text: str) -> Any:
    """A second sanitized-empty generation with no tool outcomes ends the turn."""
    if not loop.outcomes and not response_text.strip():
        # Content that sanitizes to nothing (whitespace, control tokens) is
        # an empty generation, not a reply. The loop re-asks once (a sampled
        # model may recover); a second one ends the turn instead of re-running
        # the identical history up to the iteration cap (tool review C3 #1).
        loop.empty_sanitized_generations += 1
        if loop.empty_sanitized_generations > 1:
            empty = loop._finish_empty_generation(replace(result, content=""))
            if empty is not None:
                return empty
    return PROCEED


def retry_for_verification_gate(loop: _Loop, feedback: Any) -> None:
    """Loop back with the failing verification verdict as a user message."""
    import sidecar.ai.routing.tool_loop as _tl_hub

    _tl_hub.loop_event_emit.emit_stream_reset_for_retry(
        loop.runtime,
        loop.streamed_event_types,
        reason="verification_gate_retry",
    )
    loop.working_messages.append(
        {"role": "user", "content": feedback}
    )


def append_gate_note(loop: _Loop, response_text: str, note: str) -> str:
    """Append the verification gate's one honest sentence and re-emit the full reply."""
    import sidecar.ai.routing.tool_loop as _tl_hub

    response_text = f"{response_text}{note}"
    # The model's answer has already streamed, and chat_decision_render
    # only emits tokens when "chat.token" is absent -- so without a reset
    # the note would land in the persisted turn but never on screen. The
    # reset discards the streamed preview and the full text, note
    # included, is re-emitted; same contract the post-tool deterministic
    # replacement uses.
    _tl_hub.loop_event_emit.emit_stream_reset_for_retry(
        loop.runtime,
        loop.streamed_event_types,
        reason="deterministic_replacement",
    )
    return response_text


def finish_reply(loop: _Loop, result: Any, response_text: str) -> Any | None:
    """Complete the turn with the model's visible reply (None when it has no text)."""
    import sidecar.ai.routing.tool_loop as _tl_hub

    if not response_text:
        return None
    completion_source = (
        "model_winddown" if loop.cycle_hint_attempted else "model"
    )
    loop.kernel._log_missing_current_info_tool_use(
        request_id=loop.request_id,
        latest_user_content=loop.latest_user_content,
        tool_statuses=loop.tool_statuses,
        tool_results=loop.outcomes,
    )
    loop.runtime.audit(
        _tl_hub.KIND_TURN_COMPLETED,
        summary=(
            f"turn_completed chars={len(response_text)} "
            f"outcomes={len(loop.outcomes)}"
        ),
    )
    with_reasoning = bool(str(result.thinking_text or "").strip())
    cut_off = str(getattr(result, "finish_reason", "") or "").strip().lower() == "length"
    return loop._finish_text(
        response_text,
        reasoning=result.thinking_text,
        completion_source=completion_source,
        reason=loop._final_reason(
            "final_response_with_reasoning" if with_reasoning else "final_response"
        ),
        # The text stays as the model left it: the chat says under it that it was cut off.
        resumable_stop="output_length" if cut_off else None,
    )
