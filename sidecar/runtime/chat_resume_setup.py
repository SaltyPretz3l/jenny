"""Approval-resume setup: build the resumed runtime and restore the paused plan's state.

Phases of ``resume_chat_send_response_from_approval_plan`` (row 208). Names a test patches
on ``sidecar.runtime.chat_resume``, and the helpers that module defines, are read through
``_resume_hub`` at call time so those patches keep reaching this code; everything else is
imported from its owner.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING, Any, NamedTuple

from sidecar.ai.routing.iteration_limits import effective_chunk_inactivity_seconds
from sidecar.ai.routing.mutation_change_set_lifecycle import bind_run_context
from sidecar.ai.tools.plan_artifact_policy import PLAN_ARTIFACT_WRITE_ARG
from sidecar.runtime import chat_resume as _resume_hub
from sidecar.runtime.approval_resume_window import approved_call
from sidecar.runtime.chat_serialization import _serialize_loop_event, _serialize_turn_event
from sidecar.runtime.ipc_payloads import IpcPayloadExternalizer

if TYPE_CHECKING:
    from sidecar.ai.routing.loop_runtime import LoopRuntime
    from sidecar.runtime.approval_plan import ApprovalPlan
    from sidecar.runtime.approval_round_carry import RoundCarry
    from sidecar.runtime.multiplexer import TurnCancellationHandle


class ResumePlanState(NamedTuple):
    """The paused plan's working state restored for the resumed round.

    The lists and the set are this round's own copies; later phases mutate them in place.
    """

    working_messages: list[dict[str, Any]]
    outcomes: list[Any]
    streamed_event_types: set[str]
    tool_payload: list[dict[str, Any]]
    iteration_calls: list[Any]
    request_context: Any
    tool_contract: Any
    round_carry: RoundCarry
    refused_repeatedly: bool
    remaining_calls: list[tuple[Any, int]]
    audit_metadata_by_call: dict[str, dict[str, object]]
    trusted_plan_artifact_write_call_ids: frozenset[str]
    change_set_id: str


def _resume_event_writer(
    *, plan: ApprovalPlan, stack: Any, notification_writer: Any, seq_state: dict[str, int],
) -> Callable[[Any], None]:
    """Return the streaming emit that writes each loop event, plus its canonical turn event."""

    scoped_root = getattr(
        getattr(plan.request_context, "execution_context", None), "root_path", None
    )
    payload_externalizer = IpcPayloadExternalizer.from_config(
        stack.config, workspace_root=scoped_root
    )

    def _serialize_and_write(event: Any) -> None:
        msg = _serialize_loop_event(
            event,
            plan.request_id,
            trace_id=plan.trace_id,
            session_id=plan.session_id,
            payload_externalizer=payload_externalizer,
        )
        if msg is not None:
            notification_writer(msg)
        next_seq = int(seq_state.get("seq", 0)) + 1
        canonical_msg = _serialize_turn_event(
            event,
            plan.request_id,
            trace_id=plan.trace_id,
            session_id=plan.session_id,
            turn_id=plan.request_context.logical_turn_id or plan.request_id,
            seq=next_seq,
        )
        if canonical_msg is not None:
            seq_state["seq"] = next_seq
            notification_writer(canonical_msg)

    return _serialize_and_write


def build_resume_runtime(  # noqa: PLR0913 - the closure's request inputs, passed explicitly
    *,
    plan: ApprovalPlan,
    stack: Any,
    resume_deadline: float | None,
    seq_state: dict[str, int],
    stream_notifications: bool,
    notification_writer: Any | None,
    electron_tool_reader: Any | None,
    electron_tool_reader_factory: Any | None,
    electron_tool_writer: Any | None,
    cancel_handle: TurnCancellationHandle | None,
    canonical_session_messages: Any,
    live_params: dict[str, Any],
) -> LoopRuntime:
    """Build the resumed turn's runtime from the plan's budgets, then restore quota and call ids."""
    from sidecar.ai.routing.loop_runtime import LoopRuntime
    from sidecar.ai.routing.tool_recall import build_recall_history

    remaining_iterations = max(int(plan.remaining_iterations or 0), 0)
    # Continue the paused turn's iteration numbering: the approved calls
    # still belong to the paused iteration (``current_iteration``), and the
    # resumed loop numbers onward from it (``iteration_base``) so streamed
    # thinking/phase ids never reuse a pre-approval iteration identity.
    resume_iteration_base = max(int(getattr(plan, "completed_iterations", 0) or 0), 0)
    tool_call_limit, remaining_tool_calls, _budget_valid = (
        _resume_hub._approval_resume_tool_budget(
            plan,
            configured_limit=_resume_hub.effective_max_tools_per_turn(stack.config),
        )
    )
    consumed_tool_calls = tool_call_limit - remaining_tool_calls
    from sidecar.runtime import chat_resume_admission
    admission = chat_resume_admission.build_resume_admission(
        plan=plan, engine_type=stack.config.engine_type, write_message=electron_tool_writer,
        response_reader_factory=electron_tool_reader_factory, cancel_handle=cancel_handle,
    )
    # A streamed resume adds the event writer and the notification channel; a plain one keeps
    # LoopRuntime's defaults for them (no-op emit, no writer, not streaming).
    streaming_fields: dict[str, Any] = {}
    if stream_notifications and callable(notification_writer):
        streaming_fields = {
            "emit": _resume_event_writer(
                plan=plan, stack=stack, notification_writer=notification_writer,
                seq_state=seq_state,
            ),
            "notification_writer": notification_writer,
            "streaming": True,
        }
    effective_runtime = LoopRuntime(
        logical_turn_id=plan.request_context.logical_turn_id or plan.request_id,
        request_id=plan.request_id, trace_id=plan.trace_id or "",
        session_id=plan.session_id or "",
        electron_tool_writer=electron_tool_writer,
        electron_tool_reader=electron_tool_reader,
        electron_tool_reader_factory=electron_tool_reader_factory,
        **streaming_fields,
        **admission,
        max_iterations=remaining_iterations,
        iteration_base=resume_iteration_base,
        current_iteration=resume_iteration_base,
        wall_clock_deadline=resume_deadline,
        chunk_inactivity_seconds=effective_chunk_inactivity_seconds(stack.config),
        model_load_grace_seconds=stack.config.model_load_grace_seconds,
        cancel_handle=cancel_handle,
        observation_store=getattr(stack, "tool_observations", None),
        request_context=plan.request_context,
        prompt_execution_context=getattr(plan, "prompt_execution_context", None),
        sub_agent_slot_allocator=getattr(stack, "sub_agent_slot_allocator", None),
        tool_call_limit=tool_call_limit,
        tool_calls_consumed=consumed_tool_calls,
    )

    effective_runtime.recall_history = build_recall_history(
        canonical_session_messages, (live_params or {}).get("messages"),
    )
    if getattr(plan, "quota_state_json", None) is not None:
        _resume_hub.restore_quota_or_refuse(
            effective_runtime, stack.config, plan.quota_state_json,
            request_ids=(plan.request_id, plan.trace_id, plan.session_id),
        )

    # Preserve the paused turn's tool-call namespace across approval resume.
    for _plan_call in plan.tool_calls:
        _plan_call_id = str(getattr(_plan_call, "call_id", "") or "").strip()
        if _plan_call_id:
            effective_runtime.turn_call_ids.add(_plan_call_id)
    return effective_runtime


def _settle_carried_and_dropped_calls(  # noqa: PLR0913 - the round's shared accumulators
    *,
    plan: ApprovalPlan,
    kernel: Any,
    runtime: LoopRuntime,
    tool_contract: Any,
    outcomes: list[Any],
    working_messages: list[dict[str, Any]],
    iteration_calls: list[Any],
    streamed_event_types: set[str],
) -> tuple[tuple[Any, ...], RoundCarry, bool]:
    """Pick the approved window, carry the next same-tool edits, settle refused and dropped calls.

    Returns ``(window_calls, round_carry, refused_repeatedly)``.
    """
    from sidecar.ai.routing.tool_call_execution import (
        settle_app_refused_call,
        settle_dropped_tool_calls,
    )
    from sidecar.ai.routing.tool_hooks import pre_hook

    hook = pre_hook(runtime)  # row 244: the calls behind the card meet the owner's guards here
    resume_tool_calls, dropped_tool_calls = _resume_hub._approval_resume_call_window(
        plan, kernel=kernel, tool_contract=tool_contract, recheck_trailing=True, hook=hook)
    # D10: the same-tool edits straight after the window are asked for next, not dropped.
    from sidecar.runtime.approval_round_carry import NO_CARRY, split_round_carry
    round_carry, still_dropped = split_round_carry(
        plan, resume_tool_calls, dropped_tool_calls, kernel=kernel, tool_contract=tool_contract)
    answer = hook(round_carry.calls[0]) if round_carry.calls else None
    if answer is None or answer.decision == "allow":
        dropped_tool_calls = still_dropped
    else:  # the model issues it again, and its own card or refusal follows
        round_carry = NO_CARRY
    if runtime.quota_registry is not None:
        runtime.quota_registry.validate_pending_admissions(
            plan.tool_calls, tool_contract=tool_contract)
    refused_repeatedly = settle_app_refused_call(plan, kernel=kernel, outcomes=outcomes,
        working_messages=working_messages, iteration_calls=iteration_calls)
    settle_dropped_tool_calls(
        kernel=kernel,
        runtime=runtime,
        result=plan.generation_result,
        request_id=plan.request_id,
        session_id=plan.session_id,
        dropped_calls=dropped_tool_calls,
        outcomes=outcomes,
        working_messages=working_messages,
        iteration_calls=iteration_calls,
        streamed_event_types=streamed_event_types,
        approved_tool_id=str(
            getattr(approved_call(plan, resume_tool_calls), "tool_id", "") or ""
        ),
        window_calls=resume_tool_calls,
    )
    return resume_tool_calls, round_carry, refused_repeatedly


def _pre_filter_window_calls(  # noqa: PLR0913 - the round's shared accumulators
    *,
    plan: ApprovalPlan,
    kernel: Any,
    runtime: LoopRuntime,
    window_calls: tuple[Any, ...],
    tool_contract: Any,
    request_context: Any,
    request_disabled_tools: frozenset[str],
    outcomes: list[Any],
    working_messages: list[dict[str, Any]],
    iteration_calls: list[Any],
    streamed_event_types: set[str],
) -> list[tuple[Any, int]]:
    """Settle the window's calls blocked before dispatch; return the ones still to execute."""
    from sidecar.ai.routing.tool_call_execution import pre_filter_tool_calls

    remaining_calls, _outcome_index = pre_filter_tool_calls(
        window_calls,
        kernel=kernel,
        runtime=runtime,
        result=plan.generation_result,
        request_id=plan.request_id,
        tool_resolution_context=plan.tool_resolution_context,
        tool_contract=tool_contract,
        plan_mode=request_context.plan_mode,
        read_only=request_context.read_only,
        request_disabled_tools=request_disabled_tools,
        session_id=plan.session_id,
        outcomes=outcomes,
        working_messages=working_messages,
        iteration_calls=iteration_calls,
        streamed_event_types=streamed_event_types,
        outcome_index=len(outcomes),
    )
    return remaining_calls


def _bind_resume_change_set(
    *,
    plan: ApprovalPlan,
    kernel: Any,
    runtime: LoopRuntime,
    remaining_calls: list[tuple[Any, int]],
    outcomes: list[Any],
) -> str:
    """Continue the paused turn's change set on the runtime and name its restore point."""
    resumed_change_set_id = str(getattr(plan, "change_set_id", "") or "").strip() or next(
        (value for item in plan.frozen_inputs if (value := str(
            item.effective_tool_arguments.get("_jenny_change_set_id") or ""
        ).strip())), ""
    )
    runtime.__dict__["_jenny_change_set_id"] = resumed_change_set_id
    _resume_hub.prepare_resume_restore_point(  # row 34 S5: approved scripted calls name one too
        runtime, remaining_calls, kernel=kernel, request_id=plan.request_id,
        session_id=plan.session_id, outcomes=outcomes,
    )
    bind_run_context(runtime, kernel=kernel)
    return resumed_change_set_id


def restore_resume_plan_state(
    *, plan: ApprovalPlan, kernel: Any, runtime: LoopRuntime,
) -> ResumePlanState:
    """Restore the plan's working state, settle what will not run and bind the change set."""
    working_messages = [dict(item) for item in plan.working_messages]
    outcomes = list(plan.outcomes)
    streamed_event_types = set(plan.streamed_event_types)
    tool_payload = [dict(item) for item in plan.tool_payload]
    iteration_calls: list[Any] = []
    resumed_request_context = plan.request_context
    tool_contract = kernel._assemble_tool_contract(
        request_context=resumed_request_context,
        resolution_context=plan.tool_resolution_context,
    )
    if not int(getattr(plan, "tool_call_limit", 0) or 0):
        from sidecar.ai.routing.iteration_limits import widen_turn_tool_budget

        widen_turn_tool_budget(runtime, kernel._config, tool_contract)
    request_disabled_tools = kernel._request_tool_set(
        resumed_request_context.tool_preferences,
        "disabled_tools",
    )
    resume_tool_calls, round_carry, refused_repeatedly = _settle_carried_and_dropped_calls(
        plan=plan, kernel=kernel, runtime=runtime, tool_contract=tool_contract,
        outcomes=outcomes, working_messages=working_messages, iteration_calls=iteration_calls,
        streamed_event_types=streamed_event_types,
    )
    approved_call_id = str(plan.approved_call_id or plan.call_id or "").strip()
    audit_metadata_by_call = _resume_hub._approval_audit_metadata_map(
        plan, call_ids=frozenset({approved_call_id}) if approved_call_id else frozenset())
    trusted_plan_artifact_write_call_ids = frozenset(
        frozen_input.call_id
        for frozen_input in plan.frozen_inputs
        if frozen_input.effective_tool_arguments.get(PLAN_ARTIFACT_WRITE_ARG) is True
    )
    remaining_calls = _pre_filter_window_calls(
        plan=plan, kernel=kernel, runtime=runtime, window_calls=resume_tool_calls,
        tool_contract=tool_contract, request_context=resumed_request_context,
        request_disabled_tools=request_disabled_tools, outcomes=outcomes,
        working_messages=working_messages, iteration_calls=iteration_calls,
        streamed_event_types=streamed_event_types,
    )
    change_set_id = _bind_resume_change_set(
        plan=plan, kernel=kernel, runtime=runtime, remaining_calls=remaining_calls,
        outcomes=outcomes,
    )
    return ResumePlanState(
        working_messages=working_messages,
        outcomes=outcomes,
        streamed_event_types=streamed_event_types,
        tool_payload=tool_payload,
        iteration_calls=iteration_calls,
        request_context=resumed_request_context,
        tool_contract=tool_contract,
        round_carry=round_carry,
        refused_repeatedly=refused_repeatedly,
        remaining_calls=remaining_calls,
        audit_metadata_by_call=audit_metadata_by_call,
        trusted_plan_artifact_write_call_ids=trusted_plan_artifact_write_call_ids,
        change_set_id=change_set_id,
    )
