"""Approval-resume live-context validation: the named phases of the drift check.

Phases of ``chat_resume._validate_approval_plan_live_context`` (row 208). That
function stays in ``chat_resume`` with its signature and reads as the sequence:
assemble the live tool contract, freeze the live and the plan's inputs, rebuild the
live prompt prefix, fingerprint the live context, collect the drifted components,
and raise the retryable drift error when any drifted.

The names tests patch on ``sidecar.runtime.chat_resume`` (the call window, four
fingerprint builders, the contract hash, the max-token resolver and the tool budget)
and the drift constants that module defines are read through ``_resume_hub`` at call time, so those
patches keep reaching this code. The hub is imported inside each function:
``chat_resume`` loads this module on first use, and a function-local import keeps the
two out of an import cycle. Everything else is imported from its owner.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, NamedTuple, NoReturn

from sidecar.ai.routing.iteration_limits import turn_tool_call_limit
from sidecar.ai.tools.plan_artifact_policy import PLAN_ARTIFACT_WRITE_ARG
from sidecar.runtime.approval_plan import build_message_history_hash
from sidecar.runtime.turn_retry import InnerRetryableTurnError, strip_retry_system_messages

if TYPE_CHECKING:
    from sidecar.runtime.approval_plan import ApprovalPlan
    from sidecar.runtime.chat_resume_prompt_states import LivePromptPrefix


class _LiveFingerprints(NamedTuple):
    """The live context's fingerprints, compared with the frozen plan's."""

    tool_contract_hash: str
    current_input_count: int
    expected_input_count: int
    effective_args_fingerprint: Any
    expected_effective_args_fingerprint: Any
    execution_context_fingerprint: Any
    expected_execution_context_fingerprint: Any
    model_identity_fingerprint: Any
    sampling_params_hash: Any
    request_messages_hash: Any
    tool_call_limit: int
    remaining_tool_calls: int
    budget_valid: bool


def _is_frozen_plan_artifact_write(plan: ApprovalPlan, call: Any) -> bool:
    frozen_input = plan.frozen_input_for_call(
        str(getattr(call, "call_id", "") or "").strip()
    )
    return bool(
        frozen_input is not None
        and frozen_input.effective_tool_arguments.get(PLAN_ARTIFACT_WRITE_ARG) is True
    )


def _freeze_live_and_expected_inputs(
    plan: ApprovalPlan,
    *,
    kernel: Any,
    tool_contract: Any,
    canonical_session_messages: Any,
) -> tuple[tuple[Any, ...], tuple[Any, ...]]:
    """Return ``(current, expected)`` frozen inputs for the resume window's calls."""
    from sidecar.ai.routing.tool_execution_snapshots import freeze_for_approval
    from sidecar.runtime import chat_resume as _resume_hub
    from sidecar.runtime import chat_resume_snapshots

    live_read_snapshot_cache = chat_resume_snapshots.rebuild_approval_resume_read_snapshot_cache(
        plan,
        kernel=kernel,
        canonical_session_messages=canonical_session_messages,
    )
    resume_tool_calls, _dropped_tool_calls = _resume_hub._approval_resume_call_window(
        plan,
        kernel=kernel,
        tool_contract=tool_contract,
    )
    current_frozen_inputs = tuple(
        freeze_for_approval(
            kernel,
            call,
            session_id=plan.session_id,
            read_snapshot_cache=live_read_snapshot_cache,
            tool_contract=tool_contract,
            plan_mode=plan.request_context.plan_mode,
            read_only=plan.request_context.read_only,
            trusted_plan_artifact_write=_is_frozen_plan_artifact_write(plan, call),
            execution_context=plan.request_context.execution_context,
            turn_id=plan.request_context.logical_turn_id or plan.request_id,
            request_context=plan.request_context,
            request_outcomes=plan.outcomes,
        )
        for call in resume_tool_calls
    )
    expected_frozen_inputs = tuple(
        frozen_input
        for frozen_input in (
            plan.frozen_input_for_call(str(getattr(call, "call_id", "") or "").strip())
            for call in resume_tool_calls
        )
        if frozen_input is not None
    )
    return current_frozen_inputs, expected_frozen_inputs


def _fingerprint_live_context(  # noqa: PLR0913 - the check's fixed live inputs, passed explicitly
    plan: ApprovalPlan,
    *,
    stack: Any,
    live_params: dict[str, Any] | None,
    tool_contract: Any,
    current_frozen_inputs: tuple[Any, ...],
    expected_frozen_inputs: tuple[Any, ...],
) -> _LiveFingerprints:
    """Hash the live context in the original order of the builder calls."""
    from sidecar.runtime import chat_resume as _resume_hub

    current_request_messages = (
        live_params.get("messages") if isinstance(live_params, dict) else None
    )
    current_tool_contract_hash = _resume_hub.build_tool_contract_hash(tool_contract)
    current_effective_args_fingerprint = _resume_hub.build_effective_args_fingerprint(
        current_frozen_inputs
    )
    expected_effective_args_fingerprint = _resume_hub.build_effective_args_fingerprint(
        expected_frozen_inputs
    )
    current_execution_context_fingerprint = _resume_hub.build_execution_context_fingerprint(
        current_frozen_inputs
    )
    expected_execution_context_fingerprint = _resume_hub.build_execution_context_fingerprint(
        expected_frozen_inputs
    )
    current_model_identity_fingerprint = _resume_hub.build_model_identity_fingerprint(
        config=stack.config,
        engine=stack.engine,
    )
    current_sampling_params_hash = _resume_hub.build_sampling_params_hash(
        config=stack.config,
        request_context=plan.request_context,
        resolved_max_tokens=_resume_hub.resolve_effective_max_tokens(
            stack.config.max_tokens,
            stack.engine.get_model_max_output_tokens(),
            user_override=getattr(stack.config, "resolved_user_max_output_tokens", None),
        ),
        prompt_cache_enabled=plan.prompt_cache_enabled,
    )
    # Rows the resume retry loop appended are not request history (X1).
    current_request_messages_hash = (
        build_message_history_hash(
            strip_retry_system_messages(current_request_messages)
        )
        if isinstance(current_request_messages, list)
        else None
    )
    current_tool_call_limit = max(
        turn_tool_call_limit(stack.config, tool_contract), 1
    )
    _plan_tool_call_limit, plan_remaining_tool_calls, budget_valid = (
        _resume_hub._approval_resume_tool_budget(
            plan,
            configured_limit=current_tool_call_limit,
        )
    )
    return _LiveFingerprints(
        tool_contract_hash=current_tool_contract_hash,
        current_input_count=len(current_frozen_inputs),
        expected_input_count=len(expected_frozen_inputs),
        effective_args_fingerprint=current_effective_args_fingerprint,
        expected_effective_args_fingerprint=expected_effective_args_fingerprint,
        execution_context_fingerprint=current_execution_context_fingerprint,
        expected_execution_context_fingerprint=expected_execution_context_fingerprint,
        model_identity_fingerprint=current_model_identity_fingerprint,
        sampling_params_hash=current_sampling_params_hash,
        request_messages_hash=current_request_messages_hash,
        tool_call_limit=current_tool_call_limit,
        remaining_tool_calls=plan_remaining_tool_calls,
        budget_valid=budget_valid,
    )


def _collect_drift_mismatches(
    plan: ApprovalPlan,
    *,
    live: _LiveFingerprints,
    prompt_prefix: LivePromptPrefix,
) -> list[str]:
    """Return the drifted components, in the order the refusal reason lists them."""
    mismatches: list[str] = []
    if live.tool_contract_hash != plan.tool_contract_hash:
        mismatches.append("tool_contract")
    inputs_diverged = live.expected_input_count != live.current_input_count
    if (
        inputs_diverged
        or live.effective_args_fingerprint != live.expected_effective_args_fingerprint
    ):
        mismatches.append("effective_args")
    if (
        inputs_diverged
        or live.execution_context_fingerprint != live.expected_execution_context_fingerprint
    ):
        mismatches.append("execution_context")
    if live.model_identity_fingerprint != plan.model_identity_fingerprint:
        mismatches.append("model_identity")
    if prompt_prefix.system_prompt_mismatch:
        mismatches.append("system_prompt")
    if live.sampling_params_hash != plan.sampling_params_hash:
        mismatches.append("sampling_params")
    if (
        live.request_messages_hash is not None
        and live.request_messages_hash != plan.request_messages_hash
    ):
        mismatches.append("request_messages")
    if prompt_prefix.message_history_mismatch:
        mismatches.append("message_history")
    if not live.budget_valid:
        mismatches.append("tool_budget")
    return mismatches


def _approval_change_summary_text(change_summary: Any) -> str:
    """Join the change summary's labelled components into one ``label: a, b; ...`` line."""
    summary_parts: list[str] = []
    for item in change_summary:
        label = str(item.get("label") or "").strip()
        components = item.get("components")
        if isinstance(components, (list, tuple, set, frozenset)):
            component_text = ", ".join(str(value) for value in components)
        else:
            component_text = str(components or "").strip()
        if label and component_text:
            summary_parts.append(f"{label}: {component_text}")
    return "; ".join(summary_parts)


def _raise_approval_plan_drift(
    plan: ApprovalPlan,
    *,
    mismatches: list[str],
    live: _LiveFingerprints,
    prompt_prefix: LivePromptPrefix,
) -> NoReturn:
    """Raise the drift error, with a retry prompt that summarises what changed."""
    from sidecar.runtime import chat as _chat_hub
    from sidecar.runtime import chat_resume as _resume_hub

    mismatch_text = ", ".join(mismatches)
    # The summary helper compares against the plan's RAW stored hashes, so
    # components that passed the normalized comparison pass the stored
    # value (guaranteed equal) to keep the user-facing summary truthful.
    change_summary = _chat_hub.describe_approval_plan_changes(
        plan,
        tool_contract_hash=live.tool_contract_hash,
        effective_args_fingerprint=live.effective_args_fingerprint,
        execution_context_fingerprint=live.execution_context_fingerprint,
        model_identity_fingerprint=live.model_identity_fingerprint,
        system_prompt_hash=(
            prompt_prefix.system_prompt_hash
            if prompt_prefix.system_prompt_mismatch
            else plan.system_prompt_hash
        ),
        sampling_params_hash=live.sampling_params_hash,
        message_history_hash=(
            prompt_prefix.message_history_hash
            if prompt_prefix.message_history_mismatch
            else plan.message_history_hash
        ),
        request_messages_hash=live.request_messages_hash,
        remaining_iterations=plan.remaining_iterations,
        tool_call_limit=live.tool_call_limit,
        remaining_tool_calls=live.remaining_tool_calls,
    )
    summary_text = _approval_change_summary_text(change_summary)
    retry_prompt = (
        "The approved tool plan no longer matches the live execution context. "
        "Re-evaluate the request and emit a fresh tool plan."
    )
    if summary_text:
        retry_prompt = f"{retry_prompt} Approval change summary: {summary_text}."
    raise InnerRetryableTurnError(
        reason=f"Approval plan drifted before execution ({mismatch_text}).",
        retry_prompt=retry_prompt,
        terminal_subcode="approval_plan_drift",
        diagnostic_components=tuple(mismatches),
        diagnostic_sections=tuple(getattr(prompt_prefix, "changed_sections", ()) or ()),
        # The plan is frozen and the live rebuild is deterministic, so a
        # retry cannot clear pure environment drift; fail on this attempt.
        retryable=not set(mismatches) <= _resume_hub._APPROVAL_ENVIRONMENT_DRIFT_COMPONENTS,
    )
