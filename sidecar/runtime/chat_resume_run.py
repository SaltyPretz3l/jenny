"""Approval-resume run: execute the approved calls, then continue the turn or pause again.

Phases of ``resume_chat_send_response_from_approval_plan`` (row 208). Names a test patches
on ``sidecar.runtime.chat_resume``, and the helpers that module defines, are read through
``_resume_hub`` at call time so those patches keep reaching this code; everything else is
imported from its owner.
"""

from __future__ import annotations

from dataclasses import replace
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any

from sidecar.ai.routing.iteration_limits import widen_turn_tool_budget
from sidecar.ai.routing.mutation_change_set_lifecycle import finish_run_change_set
from sidecar.ai.routing.plan_mode_transition import (
    apply_restored_tool_contract,
    transition_after_exit_outcome,
)
from sidecar.ai.routing.tool_resource_deferral import DecisionSuspensionError, ToolLoopSuspended
from sidecar.ai.routing.turn_boundary import boundary_loop_result
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.runtime import chat_resume as _resume_hub
from sidecar.runtime.chat_helpers import notification_context
from sidecar.runtime.chat_models import ChatRequestError, ChatResponse, TerminalChatStateError
from sidecar.runtime.chat_response_builders import _terminal_chat_response, _tool_failure_error_data
from sidecar.runtime.chat_resume_budget import resume_budget_tracker
from sidecar.runtime.chat_resume_prefix import (
    _build_live_approval_working_messages,
    personality_row_is_replaceable,
)
from sidecar.runtime.chat_tool_observations import chat_response_with_tool_observations

if TYPE_CHECKING:
    from sidecar.ai.container import BrainContainer
    from sidecar.ai.routing.loop_runtime import LoopRuntime
    from sidecar.runtime.approval_plan import ApprovalPlan
    from sidecar.runtime.chat_resume_setup import ResumePlanState


def _execute_remaining_calls(
    *, plan: ApprovalPlan, kernel: Any, runtime: LoopRuntime, state: ResumePlanState,
) -> Any:
    """Execute the approved calls still to run; return the session-proposal boundary, if any."""
    from sidecar.ai.routing.loop_event_emit import (
        build_interrupted_tool_outcome,
        emit_interrupted_results_for_pending_calls,
    )
    from sidecar.ai.routing.tool_call_execution import execute_tool_calls_sequentially

    # Local: the park path pulls extra routing modules; keep them off the startup graph.
    from sidecar.runtime.approved_call_park import approved_call_deferral_callback

    if not state.remaining_calls:
        return None
    try:
        return execute_tool_calls_sequentially(
            indexed_calls=state.remaining_calls,
            runtime=runtime,
            kernel=kernel,
            result=plan.generation_result,
            request_id=plan.request_id,
            session_id=plan.session_id,
            tool_resolution_context=plan.tool_resolution_context,
            tool_contract=state.tool_contract,
            read_snapshot_cache=plan.read_snapshot_cache,
            outcomes=state.outcomes,
            working_messages=state.working_messages,
            iteration_calls=state.iteration_calls,
            streamed_event_types=state.streamed_event_types,
            tool_payload_ref=state.tool_payload,
            tool_preferences=state.request_context.tool_preferences,
            request_context=state.request_context,
            trusted_plan_artifact_write_call_ids=(
                state.trusted_plan_artifact_write_call_ids
            ),
            audit_metadata_by_call=state.audit_metadata_by_call,
            on_resource_deferral=approved_call_deferral_callback(
                plan, runtime=runtime, kernel=kernel,
                request_context=state.request_context, tool_contract=state.tool_contract,
                outcomes=state.outcomes, change_set_id=state.change_set_id,
            ),
        )
    except (ToolLoopSuspended, DecisionSuspensionError):
        raise
    except Exception:  # pair pre-dispatch rows first
        # Ordinary failures settle orphan executions; suspended questions do not.
        emit_interrupted_results_for_pending_calls(
            runtime=runtime,
            outcomes=state.outcomes,
            streamed_event_types=state.streamed_event_types,
            outcome_factory=build_interrupted_tool_outcome,
        )
        raise


def _finish_at_session_boundary(  # noqa: PLR0913 - the closure's request inputs, passed explicitly
    *,
    boundary: Any,
    plan: ApprovalPlan,
    stack: Any,
    kernel: Any,
    runtime: LoopRuntime,
    state: ResumePlanState,
    brain_container: BrainContainer,
    canonical_session_messages: Any,
    session_title: str,
    stream_notifications: bool,
    notification_writer: Any | None,
    seq_state: dict[str, int],
) -> ChatResponse:
    """A session proposal ended the turn: settle the change set and render it as chat.done."""
    # run_tool_loop settles the change set on every other path; this one skips it.
    from sidecar.ai.routing import mutation_run_settlement as _settlement

    effective_request_context = runtime.request_context or state.request_context
    _settlement.settle_run_change_set(SimpleNamespace(
        _jenny_change_set_id=state.change_set_id, runtime=runtime,
        kernel=kernel, request_context=effective_request_context, outcomes=state.outcomes,
        session_id=plan.session_id, request_id=plan.request_id), reason="turn_boundary")
    return _resume_hub._resume_decision_response(
        boundary_loop_result(
            boundary=boundary, outcomes=state.outcomes, usage_totals=plan.usage_totals,
            streamed_event_types=state.streamed_event_types),
        plan=plan, router=stack.router, working_messages=state.working_messages,
        tool_schema_count=0, request_context=effective_request_context,
        canonical_session_messages=canonical_session_messages,
        session_title=session_title, brain_container=brain_container,
        stream_notifications=stream_notifications,
        notification_writer=notification_writer, seq_state=seq_state)


def _transition_after_approved_calls(  # noqa: PLR0913 - the closure's request inputs
    *,
    plan: ApprovalPlan,
    stack: Any,
    kernel: Any,
    brain_container: BrainContainer,
    runtime: LoopRuntime,
    state: ResumePlanState,
    live_params: dict[str, Any],
) -> tuple[ResumePlanState, Any]:
    """Apply a plan-mode exit the approved calls made and refresh the tool contract.

    Returns the state carrying the next leg's request context and tool contract, and its system
    prompt.
    """
    from . import chat as _chat_hub

    # Row 237: preserve any mid-turn worktree root transition applied during
    # ``_execute_remaining_calls`` on ``runtime.request_context``.
    resumed_request_context = runtime.request_context or state.request_context
    working_messages = state.working_messages
    was_plan_mode = resumed_request_context.plan_mode
    resumed_request_context = transition_after_exit_outcome(
        request_context=resumed_request_context,
        outcomes=state.outcomes,
        working_messages=working_messages,
    )
    runtime.request_context = resumed_request_context
    refreshed_tool_contract = kernel._assemble_tool_contract(
        request_context=resumed_request_context,
        resolution_context=plan.tool_resolution_context,
    )
    resumed_system_prompt = plan.system_prompt
    if was_plan_mode and not resumed_request_context.plan_mode:
        widen_turn_tool_budget(runtime, stack.config, refreshed_tool_contract)
        build_plan = replace(
            plan,
            request_context=resumed_request_context,
            working_messages=tuple(working_messages),
        )
        resumed_system_prompt = _chat_hub._build_live_approval_system_prompt(
            build_plan,
            brain_container=brain_container,
            live_params=live_params,
            tool_statuses=refreshed_tool_contract.status_entries,
        )
        # The prompt is not the only row that names the callable tools: the skills list does too.
        # The next approval compares the whole prefix with this same rebuild, so a row left as
        # Plan Mode rendered it would read as drift and end the turn.
        working_messages[:] = _build_live_approval_working_messages(
            build_plan,
            live_system_prompt=resumed_system_prompt,
            dynamic_system_messages=_chat_hub._build_live_dynamic_system_messages(
                brain_container=brain_container,
                tool_statuses=refreshed_tool_contract.status_entries,
                plan=build_plan,
            ),
            personality_row_replaceable=personality_row_is_replaceable(build_plan, stack.config),
        )
        apply_restored_tool_contract(
            working_messages=working_messages,
            tool_statuses=refreshed_tool_contract.status_entries,
        )
        runtime.prompt_execution_context = getattr(
            resumed_request_context, "execution_context", None
        )
    return (
        state._replace(
            request_context=resumed_request_context, tool_contract=refreshed_tool_contract,
        ),
        resumed_system_prompt,
    )


def _run_loop_or_pause(  # noqa: PLR0913 - the next leg's inputs
    *,
    plan: ApprovalPlan,
    stack: Any,
    kernel: Any,
    runtime: LoopRuntime,
    state: ResumePlanState,
    system_prompt: Any,
) -> Any:
    """Run the resumed tool loop on the refreshed contract, or pause again on the carried calls."""
    from sidecar.ai.mode_policy import policy_for_mode
    from sidecar.ai.routing.tool_loop import run_tool_loop
    from sidecar.runtime.approval_round_carry import run_loop_or_pause_round

    working_messages = state.working_messages
    request_context = state.request_context
    tool_contract = state.tool_contract
    resume_tool_payload = (
        list(tool_contract.prompt_schemas)
        if runtime.remaining_tool_calls > 0 and not state.refused_repeatedly
        else []
    )
    return run_loop_or_pause_round(
        state.round_carry, plan, run_tool_loop, runtime=runtime,
        kernel=kernel,
        request_context=request_context,
        working_messages=working_messages,
        tool_contract=tool_contract,
        tool_payload=resume_tool_payload,
        tool_resolution_context=plan.tool_resolution_context,
        tool_preferences=request_context.tool_preferences,
        mode_policy=policy_for_mode(request_context.mode),
        plan_mode=request_context.plan_mode,
        read_only=request_context.read_only,
        approvals_pre_granted=False,
        request_id=plan.request_id,
        session_id=plan.session_id,
        latest_user_content=plan.latest_user_content,
        reasoning_effort=request_context.reasoning_effort,
        prompt_cache_enabled=plan.prompt_cache_enabled,
        cache_source_key=plan.cache_source_key,
        system_prompt=system_prompt,
        cache_break_detector=kernel._cache_break_detector
        if plan.prompt_cache_enabled
        else None,
        # F26: without it the resumed leg never compacts or recovers a full window.
        budget_tracker=resume_budget_tracker(
            stack.config, stack.engine, working_messages, resume_tool_payload,
            reasoning_effort=request_context.reasoning_effort,
        ),
        read_snapshot_cache=plan.read_snapshot_cache,
        tool_statuses=tool_contract.status_entries,
        initial_thinking_text=None,
        initial_outcomes=tuple(state.outcomes),
        initial_usage_totals=plan.usage_totals,
        initial_streamed_event_types=frozenset(state.streamed_event_types),
        request_messages_hash=plan.request_messages_hash,
        initial_change_set_id=state.change_set_id,
    )


def _respond_after_resumed_round(  # noqa: PLR0913 - the closure's request inputs
    resumed: Any,
    *,
    plan: ApprovalPlan,
    stack: Any,
    brain_container: BrainContainer,
    state: ResumePlanState,
    canonical_session_messages: Any,
    session_title: str,
    stream_notifications: bool,
    notification_writer: Any | None,
    seq_state: dict[str, int],
) -> ChatResponse:
    """Answer awaiting-approval when the resumed round paused again, else render it as chat.done."""
    request_context = state.request_context
    # A resumed turn can need approval again. Without this branch the
    # request was copied onto the ChatDecision and then dropped by
    # ``_chat_response_from_decision`` (which never reads it), settling the
    # turn as a silent success carrying the approval path's empty text.
    if (
        resumed.approval_request is not None
        and not request_context.approvals_pre_granted
    ):
        return chat_response_with_tool_observations(
            ChatResponse(
                request_id=plan.request_id,
                result={"request_id": plan.request_id, "status": "awaiting_approval"},
                notifications=[],
                approval_request={
                    **notification_context(
                        plan.request_id,
                        trace_id=plan.trace_id,
                        session_id=plan.session_id,
                    ),
                    **resumed.approval_request.to_payload(),
                },
                approval_plan=resumed.approval_plan,
            ),
            stack,
        )
    return _resume_hub._resume_decision_response(
        resumed, plan=plan, router=stack.router, working_messages=state.working_messages,
        tool_schema_count=len(tuple(state.tool_contract.prompt_schemas)),
        request_context=request_context,
        canonical_session_messages=canonical_session_messages,
        session_title=session_title, brain_container=brain_container,
        stream_notifications=stream_notifications,
        notification_writer=notification_writer, seq_state=seq_state)


def run_resume_round(  # noqa: PLR0913 - the closure's request inputs, passed explicitly
    *,
    plan: ApprovalPlan,
    stack: Any,
    kernel: Any,
    brain_container: BrainContainer,
    runtime: LoopRuntime,
    state: ResumePlanState,
    live_params: dict[str, Any],
    canonical_session_messages: Any,
    session_title: str,
    stream_notifications: bool,
    notification_writer: Any | None,
    seq_state: dict[str, int],
) -> ChatResponse:
    """Run the approved calls, then end at a boundary, continue the loop or pause again."""
    from sidecar.ai.routing.quota_runtime import settle_quota_outcomes

    try:
        boundary = _execute_remaining_calls(
            plan=plan, kernel=kernel, runtime=runtime, state=state)
        settle_quota_outcomes(runtime, state.outcomes, tool_contract=state.tool_contract)
        if boundary is not None:  # a session proposal ended the turn: no further generation
            return _finish_at_session_boundary(
                boundary=boundary, plan=plan, stack=stack, kernel=kernel, runtime=runtime,
                state=state, brain_container=brain_container,
                canonical_session_messages=canonical_session_messages,
                session_title=session_title, stream_notifications=stream_notifications,
                notification_writer=notification_writer, seq_state=seq_state)
        next_state, resumed_system_prompt = _transition_after_approved_calls(
            plan=plan, stack=stack, kernel=kernel, brain_container=brain_container,
            runtime=runtime, state=state, live_params=live_params,
        )
        resumed = _run_loop_or_pause(
            plan=plan, stack=stack, kernel=kernel, runtime=runtime, state=next_state,
            system_prompt=resumed_system_prompt,
        )
    except TerminalChatStateError as error:
        from sidecar.ai.routing.tool_loop import flush_unflushed_terminal_output

        flush_unflushed_terminal_output(runtime, kernel)
        return _terminal_chat_response(
            request_id=plan.request_id,
            status=error.status,
            terminal_subcode=error.terminal_subcode,
            tool_observation_stack=stack,
        )
    except ToolExecutionFailure as error:
        # Phase 6 Q19: mirror ``build_chat_send_response``'s rewrap so
        # tool-execution failures during resume-after-approval ship
        # accumulated ``tool_observations`` to Electron alongside the
        # error. Without this, a denied resume with prior tool runs
        # silently drops Q19 promotion data.
        raise ChatRequestError(
            request_id=plan.request_id,
            trace_id=plan.trace_id,
            session_id=plan.session_id,
            code=error.code,
            message=error.message,
            rpc_code=-32000,
            retryable=error.retryable,
            data=_tool_failure_error_data(
                error,
                stack,
                request_id=plan.request_id,
            ),
        ) from error
    finally:
        finish_run_change_set(
            runtime, approval_paused=True, reason="approval_resume_dispatch"
        )
    return _respond_after_resumed_round(
        resumed, plan=plan, stack=stack, state=next_state, brain_container=brain_container,
        canonical_session_messages=canonical_session_messages,
        session_title=session_title, stream_notifications=stream_notifications,
        notification_writer=notification_writer, seq_state=seq_state)
