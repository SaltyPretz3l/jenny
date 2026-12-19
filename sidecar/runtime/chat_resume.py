"""Approval-resume entry point and live-context validation for the chat hub."""

from __future__ import annotations

import logging
import time
from typing import Any

# Imports marked "phase hub": the resume phases in chat_resume_setup, chat_resume_run and
# chat_resume_validate read these names through this module at call time, so a test that
# patches them here still reaches the moved code.
from sidecar.ai.config import resolve_effective_max_tokens  # noqa: F401 - phase hub
from sidecar.ai.container import BrainContainer
from sidecar.ai.context.builder import (
    ContextBuilder,
    normalize_learned_lessons,
)
from sidecar.ai.context.prompt_cache import resolve_current_date
from sidecar.ai.error_codes import CMP_CHAT_LIMITS_CHANGED
from sidecar.ai.routing.auto_checkpoint import (  # noqa: F401 - phase hub
    prepare_resume_restore_point,
)
from sidecar.ai.routing.iteration_limits import (  # noqa: F401 - phase hub
    effective_max_loop_wall_seconds,
    effective_max_tools_per_turn,
    is_sub_agent_surface,
)
from sidecar.ai.routing.router import ChatDecision
from sidecar.ai.routing.turn_prompt import TurnPromptInput, build_system_prompt_for_statuses
from sidecar.ai.tools.plan_artifact_policy import PLAN_ARTIFACT_WRITE_ARG
from sidecar.runtime.approval_plan import (  # noqa: F401 - phase hub
    ApprovalPlan,
    build_effective_args_fingerprint,
    build_execution_context_fingerprint,
    build_model_identity_fingerprint,
    build_sampling_params_hash,
    build_tool_contract_hash,
)
from sidecar.runtime.approval_resume_window import (  # noqa: F401 - re-exported by chat.py
    _approval_resume_call_window,
    _approval_resume_descriptor,
    approved_call,
)
from sidecar.runtime.chat_decision_render import _chat_response_from_decision
from sidecar.runtime.chat_models import ChatRequestError, ChatResponse
from sidecar.runtime.chat_response_builders import _terminal_chat_response
from sidecar.runtime.chat_resume_prefix import (  # noqa: F401 - re-exported by chat.py
    _build_live_approval_working_messages,
    _is_live_dynamic_system_message,
    personality_row_is_replaceable,
    plan_personality_block_present,
)
from sidecar.runtime.chat_resume_prompt_normalization import (  # noqa: F401 - test import path
    normalize_volatile_system_prompt_text as _normalize_volatile_system_prompt_text,
)
from sidecar.runtime.local_engine.request_context import scoped_chat_request_context
from sidecar.runtime.multiplexer import TurnCancellationHandle
from sidecar.runtime.turn_retry import (
    MAX_INNER_TURN_RETRIES,
    InnerRetryableTurnError,
    execute_with_inner_turn_retry,
)
from sidecar.runtime.turn_state import (
    TERMINAL_SUBCODE_PREEMPTED_PLAN_DRIFT,
    TURN_STATE_PREEMPTED,
)

_APPROVAL_PLAN_DRIFT_DIAGNOSTIC_COMPONENTS = frozenset(
    {
        "approved_call",
        "effective_args",
        "execution_context",
        "message_history",
        "model_identity",
        "request_messages",
        "sampling_params",
        "system_prompt",
        "tool_budget",
        "tool_contract",
    }
)

# A live rebuild of the prompt/history (for example after a mid-turn sidecar
# reinitialize) differs from the frozen plan on every attempt.
_APPROVAL_ENVIRONMENT_DRIFT_COMPONENTS = frozenset({"message_history", "system_prompt"})

# Drift that means the turn's limits changed while it was paused, for example after an
# upgrade raised a budget or after the owner changed a limit. The turn cannot resume;
# sending the message again starts it under the new limits.
_LIMITS_DRIFT_COMPONENTS = frozenset({"tool_budget"})
LIMITS_DRIFT_ERRORS = frozenset({"quota_policy_changed"})
LIMITS_CHANGED_MESSAGE = (
    "Your limits changed while this turn was paused. Send your message again."
)


def limits_changed_request_error(
    *, request_id: str, trace_id: str | None, session_id: str | None,
) -> ChatRequestError:
    """The readable refusal for a resume whose limits drifted since it paused."""
    return ChatRequestError(
        request_id=request_id,
        trace_id=trace_id,
        session_id=session_id,
        code=CMP_CHAT_LIMITS_CHANGED,
        message=LIMITS_CHANGED_MESSAGE,
        rpc_code=-32000,
        retryable=False,
    )


def is_limits_drift(error: BaseException) -> bool:
    """True for a resume refusal that only says the limits changed."""
    if isinstance(error, InnerRetryableTurnError):
        return bool(_LIMITS_DRIFT_COMPONENTS.intersection(error.diagnostic_components))
    return isinstance(error, ValueError) and str(error) in LIMITS_DRIFT_ERRORS


def restore_quota_or_refuse(
    runtime: Any, config: Any, value: Any, *, request_ids: tuple[str, str | None, str | None],
) -> None:
    """Restore a paused turn's quota owner (approval plan or checkpoint continuation).

    A quota policy changed since the pause is the readable limits-changed refusal;
    every other restore failure propagates unchanged.
    """
    from sidecar.ai.routing.quota_runtime import restore_runtime_quota

    try:
        restore_runtime_quota(runtime, config, value)
    except ValueError as error:
        if not is_limits_drift(error):
            raise
        request_id, trace_id, session_id = request_ids
        raise limits_changed_request_error(
            request_id=request_id, trace_id=trace_id, session_id=session_id,
        ) from error


def _approval_resume_deadline(plan: Any, *, max_loop_wall_seconds: float) -> float | None:
    existing = getattr(plan, "wall_clock_deadline", None)
    if existing is not None:
        return float(existing)
    wall_seconds = float(max_loop_wall_seconds)
    return None if wall_seconds <= 0.0 else time.monotonic() + wall_seconds


def _approval_resume_exhausted_factory(
    plan: ApprovalPlan,
):
    def _handle_exhausted(
        error: InnerRetryableTurnError,
        attempts: int,
    ) -> ChatResponse:
        normalized_subcode = str(error.terminal_subcode or "").strip().lower()
        if "plan_drift" in normalized_subcode:
            from . import chat as _chat_hub

            mismatch_components = sorted(
                _APPROVAL_PLAN_DRIFT_DIAGNOSTIC_COMPONENTS.intersection(
                    str(component or "").strip()
                    for component in error.diagnostic_components
                )
            )
            _chat_hub.log_event(
                _chat_hub.logger,
                logging.WARNING,
                component="runtime.chat_resume",
                event="sidecar.runtime.chat_send.approval_plan_drift",
                message=(
                    "Approval plan drifted after resume retries were exhausted."
                    if error.retryable
                    else "Approval plan drifted; environment drift is not retried."
                ),
                status=TURN_STATE_PREEMPTED,
                trace_id=plan.trace_id,
                request_id=plan.request_id,
                session_id=plan.session_id,
                data={
                    "terminal_subcode": TERMINAL_SUBCODE_PREEMPTED_PLAN_DRIFT,
                    "attempt_count": attempts,
                    "mismatch_components": mismatch_components,
                    # Additive: present only when the prompt itself drifted.
                    **(
                        {"prompt_sections_changed": list(error.diagnostic_sections)}
                        if error.diagnostic_sections
                        else {}
                    ),
                },
            )
            if is_limits_drift(error):
                raise limits_changed_request_error(
                    request_id=plan.request_id, trace_id=plan.trace_id,
                    session_id=plan.session_id,
                ) from error
            return _terminal_chat_response(
                request_id=plan.request_id,
                status=TURN_STATE_PREEMPTED,
                terminal_subcode=TERMINAL_SUBCODE_PREEMPTED_PLAN_DRIFT,
            )
        raise error

    return _handle_exhausted


def _approval_audit_metadata_map(
    plan: ApprovalPlan,
    *,
    call_ids: frozenset[str] | None = None,
) -> dict[str, dict[str, object]]:
    metadata_by_call: dict[str, dict[str, object]] = {}
    approved_call_id = str(plan.approved_call_id or plan.call_id or "").strip()
    for frozen_input in plan.frozen_inputs:
        if call_ids is not None and frozen_input.call_id not in call_ids:
            continue
        audit_injected_arg_keys = [
            key
            for key in frozen_input.injected_arg_keys
            if key != PLAN_ARTIFACT_WRITE_ARG
        ]
        metadata_by_call[frozen_input.call_id] = {
            # The model's result says the user answered the card (it cannot see the card).
            **({"approval": "approved"} if frozen_input.call_id == approved_call_id else {}),
            "approval_plan_hash": plan.approval_plan_hash,
            "approval_effective_args_fingerprint": frozen_input.effective_args_fingerprint,
            "approval_execution_context_fingerprint": plan.execution_context_fingerprint,
            "approval_model_identity_fingerprint": plan.model_identity_fingerprint,
            "approval_system_prompt_hash": plan.system_prompt_hash,
            "approval_sampling_params_hash": plan.sampling_params_hash,
            "approval_message_history_hash": plan.message_history_hash,
            "approval_tool_contract_hash": plan.tool_contract_hash,
            "approval_parent_approval_plan_hash": plan.parent_approval_plan_hash,
            "approval_injected_arg_keys": audit_injected_arg_keys,
        }
    return metadata_by_call


def _approval_resume_tool_budget(
    plan: ApprovalPlan,
    *,
    configured_limit: int,
) -> tuple[int, int, bool]:
    """Return ``(limit, remaining, valid)`` for approval-resume continuity.

    Plans created before the budget fields existed carry zero defaults; those
    remain compatible by starting from the current configured limit.  New plans
    must match that limit and contain an in-range remaining count.
    """

    current_limit = max(int(configured_limit), 1)
    try:
        plan_limit = int(getattr(plan, "tool_call_limit", 0) or 0)
        plan_remaining = int(getattr(plan, "remaining_tool_calls", 0) or 0)
    except (TypeError, ValueError):
        return current_limit, 0, False
    if plan_limit == 0:
        return current_limit, current_limit, True
    valid = (
        plan_limit == current_limit
        and plan_limit > 0
        and 0 <= plan_remaining <= plan_limit
    )
    return plan_limit, min(max(plan_remaining, 0), max(plan_limit, 0)), valid


def _build_live_approval_system_prompt(
    plan: ApprovalPlan,
    *,
    brain_container: BrainContainer,
    live_params: dict[str, Any] | None,
    tool_statuses: Any,
) -> Any:
    stack = brain_container.stack
    learned_lessons = normalize_learned_lessons(
        live_params.get("learning_context") if isinstance(live_params, dict) else None
    )
    session_start_date = str(
        plan.request_context.session_start_date or stack.config.session_start_date or ""
    ).strip()
    pinned_current_date = str(
        plan.request_context.current_date or resolve_current_date()
    ).strip()
    turn_input = TurnPromptInput(
        config=stack.config,
        engine=getattr(stack, "engine", None),
        context_builder=stack.router._context_builder,
        request_context=plan.request_context,
        learned_lessons=learned_lessons,
        prompt_cache_enabled=bool(plan.prompt_cache_enabled),
        pinned_current_date=pinned_current_date,
        latest_user_content=plan.latest_user_content,
        session_start_date=session_start_date,
    )
    return build_system_prompt_for_statuses(turn_input, tuple(tool_statuses))


def _build_live_dynamic_system_messages(
    *,
    brain_container: BrainContainer,
    tool_statuses: Any,
    plan: ApprovalPlan | None = None,
) -> list[dict[str, Any]]:
    from . import chat as _chat_hub

    stack = brain_container.stack
    config = stack.config
    request_context = getattr(plan, "request_context", None)
    execution_context = getattr(request_context, "execution_context", None)
    messages = _chat_hub.build_dynamic_system_messages(
        context_builder=stack.router._context_builder,
        config=config,
        tool_statuses=tool_statuses,
        # A plan whose request carried a personality block already holds that
        # ``## Personality`` row; a second bare one would read as drift here.
        personality_rendered=plan_personality_block_present(plan),
        is_sub_agent=is_sub_agent_surface(request_context),
        execution_context=execution_context,
    )
    if plan is not None:
        for item in plan.working_messages[1:]:
            if str(item.get("role") or "") != "system":
                break
            content = item.get("content")
            # Match the replacement boundary in chat_resume_prefix. Runtime
            # overlays beyond a typed context row remain in the frozen tail;
            # copying them here as well duplicates them and self-triggers drift.
            if not _is_live_dynamic_system_message(
                content,
                personality_row_replaceable=personality_row_is_replaceable(plan, config),
            ):
                break
            if ContextBuilder.is_runtime_system_message(content):
                messages.append({"role": "system", "content": str(content)})
    return messages


def _validate_approval_plan_live_context(
    plan: ApprovalPlan,
    *,
    brain_container: BrainContainer,
    live_params: dict[str, Any] | None,
    canonical_session_messages: Any,
) -> None:
    # Local: the phase module reads this module as its hub and loads with the first resume.
    from sidecar.runtime import chat_resume_prompt_states, chat_resume_validate

    stack = brain_container.stack
    kernel = stack.router
    current_tool_contract = kernel._assemble_tool_contract(
        request_context=plan.request_context,
        resolution_context=plan.tool_resolution_context,
    )
    current_frozen_inputs, expected_frozen_inputs = (
        chat_resume_validate._freeze_live_and_expected_inputs(
            plan,
            kernel=kernel,
            tool_contract=current_tool_contract,
            canonical_session_messages=canonical_session_messages,
        )
    )
    # Prompt + leading system rows, compared across the turn's own tool states.
    prompt_prefix = chat_resume_prompt_states.rebuild_live_prompt_prefix(
        plan,
        brain_container=brain_container,
        live_params=live_params,
        canonical_session_messages=canonical_session_messages,
        tool_contract=current_tool_contract,
    )
    live = chat_resume_validate._fingerprint_live_context(
        plan,
        stack=stack,
        live_params=live_params,
        tool_contract=current_tool_contract,
        current_frozen_inputs=current_frozen_inputs,
        expected_frozen_inputs=expected_frozen_inputs,
    )
    mismatches = chat_resume_validate._collect_drift_mismatches(
        plan, live=live, prompt_prefix=prompt_prefix,
    )
    if mismatches:
        chat_resume_validate._raise_approval_plan_drift(
            plan, mismatches=mismatches, live=live, prompt_prefix=prompt_prefix,
        )


def _resume_decision_response(
    resumed: Any, *, plan: ApprovalPlan, router: Any, working_messages: list[Any],
    tool_schema_count: int, request_context: Any, canonical_session_messages: Any,
    session_title: str, brain_container: BrainContainer, stream_notifications: bool,
    notification_writer: Any, seq_state: dict[str, int],
) -> ChatResponse:
    """Render a resumed leg (tool loop result or session-proposal boundary) as chat.done."""
    decision = ChatDecision(
        thinking_text=resumed.thinking_text,
        response_text=resumed.response_text,
        approval_request=resumed.approval_request,
        tool_results=tuple(resumed.outcomes),
        approval_plan=resumed.approval_plan,
        thinking_kind=resumed.thinking_kind,
        persist_thinking=resumed.persist_thinking,
        usage=resumed.usage_totals,
        context_tokens_estimate=router._context_tokens_estimate(working_messages),
        message_count=len(working_messages),
        tool_schema_count=tool_schema_count,
        streamed_event_types=frozenset(resumed.streamed_event_types),
        completion_source=str(getattr(resumed, "completion_source", "model") or "model"),
        resumable_stop=getattr(resumed, "resumable_stop", None),
        turn_boundary=getattr(resumed, "turn_boundary", None),
    )
    return _chat_response_from_decision(
        request_context=request_context,
        latest_user_content=plan.latest_user_content,
        canonical_session_messages=canonical_session_messages,
        session_title=session_title,
        brain_container=brain_container,
        decision=decision,
        budget_messages=working_messages,
        stream_notifications=stream_notifications,
        notification_writer=notification_writer,
        canonical_seq_state=seq_state,
    )


def resume_chat_send_response_from_approval_plan(
    approval_plan: ApprovalPlan,
    *,
    brain_container: BrainContainer,
    stream_notifications: bool = False,
    notification_writer: Any | None = None,
    electron_tool_reader: Any | None = None,
    electron_tool_reader_factory: Any | None = None,
    electron_tool_writer: Any | None = None,
    cancel_handle: TurnCancellationHandle | None = None,
    live_params: dict[str, Any] | None = None,
    canonical_session_messages: Any = None,
    session_title: str = "",
    canonical_seq_state: dict[str, int] | None = None,
) -> ChatResponse:
    # Local: the phase modules read this module as their hub and load with the first resume.
    from sidecar.runtime import chat_resume_run, chat_resume_setup

    from . import chat as _chat_hub

    plan = approval_plan
    stack = brain_container.stack
    kernel = stack.router
    # Compute once outside the semantic-retry closure. Current plans preserve
    # the original request deadline; the fallback supports pre-field plans.
    resume_deadline = _approval_resume_deadline(
        plan,
        max_loop_wall_seconds=effective_max_loop_wall_seconds(stack.config),
    )

    def _execute_resume(_attempt_live_params: dict[str, Any]) -> ChatResponse:
        _chat_hub._validate_approval_plan_live_context(
            plan,
            brain_container=brain_container,
            live_params=_attempt_live_params,
            canonical_session_messages=canonical_session_messages,
        )
        # One request-owned counter (W2-30-F07): continue the dispatcher's
        # sequence across the approval pause instead of restarting at zero,
        # which duplicated seq values (and derived event ids) within one turn.
        seq_state = canonical_seq_state if canonical_seq_state is not None else {"seq": 0}
        effective_runtime = chat_resume_setup.build_resume_runtime(
            plan=plan, stack=stack, resume_deadline=resume_deadline, seq_state=seq_state,
            stream_notifications=stream_notifications, notification_writer=notification_writer,
            electron_tool_reader=electron_tool_reader,
            electron_tool_reader_factory=electron_tool_reader_factory,
            electron_tool_writer=electron_tool_writer, cancel_handle=cancel_handle,
            canonical_session_messages=canonical_session_messages,
            live_params=_attempt_live_params,
        )
        state = chat_resume_setup.restore_resume_plan_state(
            plan=plan, kernel=kernel, runtime=effective_runtime,
        )
        return chat_resume_run.run_resume_round(
            plan=plan, stack=stack, kernel=kernel, brain_container=brain_container,
            runtime=effective_runtime, state=state, live_params=_attempt_live_params,
            canonical_session_messages=canonical_session_messages,
            session_title=session_title, stream_notifications=stream_notifications,
            notification_writer=notification_writer, seq_state=seq_state,
        )

    with scoped_chat_request_context(
        stack.engine,
        request_context=plan.request_context,
        runtime_config=stack.config,
        diagnostics_store=getattr(stack, "turn_diagnostics", None),
    ):
        _chat_hub.bind_live_plan_usage(
            stack.engine, writer=notification_writer if stream_notifications else None,
            session_id=plan.request_context.session_id,
        )
        return execute_with_inner_turn_retry(
            params=live_params if isinstance(live_params, dict) else {
                "messages": [dict(item) for item in getattr(plan, "request_messages", [])]
            },
            execute_attempt=_execute_resume,
            max_inner_retries=MAX_INNER_TURN_RETRIES,
            exhausted_factory=_approval_resume_exhausted_factory(plan),
        )
