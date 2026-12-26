"""Restore canonical decision outcomes and ask for fresh consent."""

from __future__ import annotations

from typing import Any

from sidecar.ai.routing import tool_loop
from sidecar.ai.routing.loop_events import ToolCallCompletedEvent
from sidecar.ai.routing.propose_live_suggestions import LIVE_SUGGESTIONS_ARG
from sidecar.ai.routing.quota_runtime import freeze_runtime_quota
from sidecar.ai.routing.tool_execution_snapshots import (
    freeze_effective_execution_inputs,
    update_read_snapshot_cache,
    without_forged_snapshot,
)
from sidecar.runtime.approval_input_bundle import checkpoint_approval_input
from sidecar.runtime.approval_plan import FrozenExecutionInputs, stable_hash
from sidecar.runtime.chat_continuation_batch import attention
from sidecar.runtime.continuation_outcomes import (  # noqa: F401 - compatibility export
    decode_continuation_outcomes as decode_decision_outcomes,
)


def _asked_arguments(arguments: dict[str, Any]) -> dict[str, Any]:
    # Electron's current live suggestions, not part of what the owner approved (JB-495).
    return _at_stored_precision(
        {key: value for key, value in arguments.items() if key != LIVE_SUGGESTIONS_ARG}
    )


def _at_stored_precision(value: dict[str, Any]) -> dict[str, Any]:
    snapshot = value.get("expected_read_snapshot")
    if not isinstance(snapshot, dict):
        return value
    mtime_ns = snapshot.get("mtime_ns")
    if isinstance(mtime_ns, bool) or not isinstance(mtime_ns, int):
        return value
    return {**value, "expected_read_snapshot": {**snapshot, "mtime_ns": float(mtime_ns)}}


def frozen_input_changed(fresh: FrozenExecutionInputs, saved: FrozenExecutionInputs) -> bool:
    """Whether a call frozen again on resume differs from the one the owner was asked about.

    The fresh freeze takes its read snapshot from outcomes that came back through Electron's
    canonical store, which keeps numbers as doubles: the snapshot's nanosecond mtime returns
    rounded. It is compared at that precision. Path, size and content digest stay exact, and the
    digest is what decides staleness when the call runs (file_state.validate_current_snapshot).
    """
    return (
        stable_hash(_asked_arguments(fresh.effective_tool_arguments))
        != stable_hash(_asked_arguments(saved.effective_tool_arguments))
        or _at_stored_precision(fresh.execution_context_payload)
        != _at_stored_precision(saved.execution_context_payload)
    )


def build_restored_approval_result(
    run: Any, *, hydrated: Any, checkpoint: dict, result: Any, approval: Any
) -> Any:
    # A resource wait saved no card, so its pending call is the one being asked about.
    decision = checkpoint.get("decision") or {
        "kind": "approval", "call_id": checkpoint["pending_call"]["call_id"],
    }
    if (
        decision["kind"] != "approval"
        or approval is None
        or approval.tool_call_id != decision["call_id"]
        or len(hydrated.restored_inputs()) != len(result.tool_calls)
    ):
        attention("decision_approval_changed")
    runtime = run.runtime
    execution = run.request_context.execution_context
    for outcome in run.outcomes:
        update_read_snapshot_cache(
            run.kernel,
            run.read_snapshot_cache,
            tool_name=outcome.tool_name,
            success=outcome.success,
            metadata=outcome.metadata,
            execution_context=execution,
        )
    rebound_inputs = []
    for call, saved in zip(result.tool_calls, hydrated.restored_inputs(), strict=True):
        # A forged snapshot in the saved inputs must not bind (JB-495).
        rebound = saved.bind_for_attempt(
            call=without_forged_snapshot(call, run.request_context),
            session_id=run.session_id, logical_turn_id=runtime.logical_turn_id,
            execution_context=execution,
        )
        fresh = freeze_effective_execution_inputs(
            run.kernel, call, session_id=run.session_id,
            read_snapshot_cache=run.read_snapshot_cache, tool_contract=run.tool_contract,
            plan_mode=run.plan_mode, read_only=run.read_only,
            turn_id=runtime.logical_turn_id, execution_context=execution,
            request_context=run.request_context, request_outcomes=tuple(run.outcomes),
        )
        if frozen_input_changed(checkpoint_approval_input(fresh), rebound):
            attention("decision_frozen_input_changed")
        rebound_inputs.append(fresh)
    plan = tool_loop.build_approval_plan(
        quota_state_json=freeze_runtime_quota(runtime, run.kernel._config,
            outcomes=run.outcomes, tool_contract=run.tool_contract),
        approved_call_id=approval.tool_call_id,
        request_context=run.request_context,
        latest_user_content=run.latest_user_content,
        request_messages_hash=run.request_messages_hash,
        working_messages=run.working_messages,
        generation_result=result,
        tool_calls=result.tool_calls,
        frozen_inputs=tuple(rebound_inputs),
        tool_contract=run.tool_contract,
        tool_resolution_context=run.tool_resolution_context,
        read_snapshot_cache=run.read_snapshot_cache,
        outcomes=tuple(run.outcomes),
        usage_totals=run.usage_totals,
        streamed_event_types=frozenset(run.streamed_event_types),
        system_prompt=run.system_prompt,
        prompt_cache_enabled=run.prompt_cache_enabled,
        cache_source_key=run.cache_source_key,
        remaining_iterations=runtime.max_iterations,
        completed_iterations=runtime.current_iteration,
        wall_clock_deadline=runtime.wall_clock_deadline,
        tool_call_limit=runtime.tool_call_limit,
        remaining_tool_calls=runtime.remaining_tool_calls,
        tool_payload=run.tool_payload,
        tool_statuses=run.tool_statuses,
        parent_approval_plan_hash="",
        config=run.kernel._config,
        engine=run.kernel._engine,
        resolved_max_tokens=tool_loop.resolve_effective_max_tokens(
            run.kernel._config.max_tokens,
            run.kernel._engine.get_model_max_output_tokens(),
            user_override=getattr(run.kernel._config, "resolved_user_max_output_tokens", None),
        ),
    )
    for index, (call, rebound) in enumerate(zip(result.tool_calls, rebound_inputs, strict=True), 1):
        runtime.emit_safe(ToolCallCompletedEvent(
            call_id=call.call_id, tool_name=call.tool_id,
            arguments=dict(rebound.visible_tool_arguments), sequence=index,
        ))
    return tool_loop.ToolLoopResult(
        thinking_text=None,
        thinking_kind=tool_loop.CHAT_THINKING_KIND_STATUS,
        persist_thinking=False,
        response_text="",
        approval_request=approval,
        approval_plan=plan,
        outcomes=run.outcomes,
        usage_totals=run.usage_totals,
        streamed_event_types=run.streamed_event_types,
    )
