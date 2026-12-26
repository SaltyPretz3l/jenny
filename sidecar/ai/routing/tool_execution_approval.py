"""Named phases of the per-call approval gate.

Split from ``tool_execution.approval_if_needed`` (row 208): admitting the call
and resolving its descriptor, the side-effect and mode exits, the per-call gate
inputs (shell classification, safety mode, policy decision, Auto scope), the
mandatory approval cards, the policy and shell prompts, and the Auto, unattended
and confirm-side-effects decisions. The loop over calls, the live run-mode
snapshot it carries from one call to the next, and the lazy ``ApprovalRequest``
lookup stay in ``tool_execution``.

Names ``tool_execution`` still imports or defines for its own use (its module
aliases, ``assert_valid_tool_call``, ``scan_tool_arguments``,
``contract_entry_for_call``, ``is_feature_flag_enabled`` and
``classify_run_command_for_approval``) are read through a function-local import
of that module (``_te_hub``) at call time, so tests that patch that module keep
reaching this code and this module's import fan-out stays bounded. Only this gate
used the names imported directly below; they moved here from ``tool_execution``.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from sidecar.ai import execution_policy as _execution_policy
from sidecar.ai.error_codes import CMP_TOOL_POLICY_DENIED
from sidecar.ai.tools import tool_actions as _tool_actions
from sidecar.ai.tools.builtins import shell_security as _shell_security
from sidecar.ai.tools.policy import (
    POLICY_DECISION_ASK,
    POLICY_DECISION_AUTO,
    POLICY_DECISION_DENY,
    ToolPolicyDecision,
    tool_policy_call_key,
)
from sidecar.runtime.tool_execution_support import (
    CMP_LOOP_INVALID_TOOL_CALL,
    CMP_MODE_TOOL_BLOCKED,
    CMP_TOOL_COMMAND_BLOCKED,
    CMP_TOOL_DISABLED,
    FEATURE_SHELL_SECURITY,
    CommandVerdict,
    ToolCallRequest,
    ToolExecutionFailure,
    escalate_out_of_root,
    is_feature_flag_enabled,
)

if TYPE_CHECKING:
    from sidecar.runtime.tool_execution_support import ApprovalRequest


def classify_run_command_for_approval(
    kernel: Any,
    call: ToolCallRequest,
    *,
    descriptor_name: str,
    execution_context: Any | None = None,
) -> Any | None:
    if not is_feature_flag_enabled(kernel._config.feature_flags or {}, FEATURE_SHELL_SECURITY):
        return None
    raw_command = _shell_security.shell_command_for_tool(descriptor_name, call.arguments)
    if raw_command is None:
        return None
    powershell = _shell_security.shell_command_uses_powershell(descriptor_name, call.arguments)
    cwd = call.arguments.get("cwd")
    # An ALLOWED read must not reach outside the request's root (security review item 1);
    # a request context without a root binds none, so every path-like argument asks.
    root = (
        getattr(execution_context, "root_path", None)
        if execution_context is not None
        else getattr(kernel._config, "tools_workspace_root", None)
    )
    import sidecar.ai.routing.tool_execution as _te_hub

    return escalate_out_of_root(
        _te_hub.classify_command(raw_command, powershell=powershell),
        root=root,
        cwd=cwd if isinstance(cwd, str) else None,
        powershell=powershell,
    )


@dataclass(frozen=True, slots=True)
class _CallGate:
    """One call's inputs to the approval decisions, resolved once per call."""

    kernel: Any
    call: ToolCallRequest
    descriptor: Any
    mode: str
    approvals_pre_granted: bool
    approval_request_type: Any
    live_run_mode: Any
    shell_classification: Any
    read_only_command: bool
    call_side_effecting: bool | None
    request_safety: Any
    paranoid_mode: bool
    policy_decision: ToolPolicyDecision | None
    auto_run: bool
    strict_auto: bool
    auto_scoped: bool
    plan_mode_only: bool


def _approval_for_call(  # noqa: PLR0913 - the gate's fixed per-turn inputs, passed through
    kernel: Any,
    call: ToolCallRequest,
    *,
    approval_request_type: Any,
    live_run_mode: Any,
    mode: str,
    mode_allows_side_effecting: bool,
    require_approval: bool,
    approvals_pre_granted: bool,
    resolution_context: Any | None,
    tool_contract: Any | None,
    plan_mode: bool,
    read_only: bool,
    request_disabled_tools: frozenset[str],
    policy_decisions_by_call: dict[str, ToolPolicyDecision] | None,
    approval_mode: str,
    execution_context: Any | None,
) -> ApprovalRequest | None:
    """Return the approval request one call needs, or None to move on to the next call."""
    import sidecar.ai.routing.tool_execution as _te_hub

    descriptor = _admitted_descriptor(
        kernel, call, resolution_context, tool_contract, request_disabled_tools
    )
    if descriptor is None:
        return None
    effects = _side_effects_past_mode_exits(
        kernel,
        call,
        descriptor,
        mode=mode,
        mode_allows_side_effecting=mode_allows_side_effecting,
        plan_mode=plan_mode,
        read_only=read_only,
        execution_context=execution_context,
    )
    if effects is None:
        return None
    hosted_approval = _te_hub._route_policy_runtime.hosted_approval_request(
        kernel._config, approvals_pre_granted, approval_request_type, call, descriptor, mode
    )
    if hosted_approval is not None:
        return hosted_approval
    gate = _resolve_call_gate(
        kernel,
        call,
        descriptor,
        effects,
        mode=mode,
        approvals_pre_granted=approvals_pre_granted,
        approval_request_type=approval_request_type,
        live_run_mode=live_run_mode,
        policy_decisions_by_call=policy_decisions_by_call,
        approval_mode=approval_mode,
        execution_context=execution_context,
    )
    request = _approval_for_gate(gate, require_approval=require_approval)
    if request is not None:
        # A card for a write that can only fail would ask the user for nothing.
        from sidecar.ai.routing.outside_write_refusal import refuse_write_outside_root

        refuse_write_outside_root(descriptor, call.arguments, execution_context)
    return request


def _admitted_descriptor(
    kernel: Any,
    call: ToolCallRequest,
    resolution_context: Any | None,
    tool_contract: Any | None,
    request_disabled_tools: frozenset[str],
) -> Any | None:
    """Validate the call and resolve its descriptor; None skips a call the gate does not judge."""
    import sidecar.ai.routing.tool_execution as _te_hub

    _te_hub.assert_valid_tool_call(call)
    if call.tool_id == "tool_search":
        return None
    if kernel._is_direct_deferred_tool_call(call, resolution_context):
        return None
    if call.tool_id in request_disabled_tools:
        return None
    _te_hub.scan_tool_arguments(call.arguments, tool_name=call.tool_id)
    entry, descriptor = _te_hub.contract_entry_for_call(kernel, tool_contract, call.tool_id)
    if entry is not None and not entry.available:
        return None
    if descriptor is None:
        if call.tool_id == "run_command" and not kernel._config.tools_shell_enabled:
            raise ToolExecutionFailure(
                code=CMP_TOOL_DISABLED,
                message="shell tool is disabled by configuration",
                retryable=False,
            )
        raise ToolExecutionFailure(
            code=CMP_LOOP_INVALID_TOOL_CALL,
            message=f"model requested unknown tool '{call.tool_id}'",
            retryable=False,
        )
    _te_hub._route_policy_runtime.require_desktop_tool_dispatch(descriptor, kernel._config)
    if descriptor.name == "run_command" and not kernel._config.tools_shell_enabled:
        raise ToolExecutionFailure(
            code=CMP_TOOL_DISABLED,
            message="shell tool is disabled by configuration",
            retryable=False,
        )
    return descriptor


def _side_effects_past_mode_exits(  # noqa: PLR0913 - the gate's fixed per-turn inputs
    kernel: Any,
    call: ToolCallRequest,
    descriptor: Any,
    *,
    mode: str,
    mode_allows_side_effecting: bool,
    plan_mode: bool,
    read_only: bool,
    execution_context: Any | None,
) -> tuple[Any, bool, bool | None] | None:
    """Classify the call's side effects and apply the read-only, mode and bridge exits.

    Returns ``(shell_classification, read_only_command, call_side_effecting)``, or
    None when the call skips the sidecar's approval gate.
    """
    import sidecar.ai.routing.tool_execution as _te_hub

    desktop_bridge_command = (
        _execution_policy.desktop_policy_is_enforced(kernel._config)
        and descriptor.name == "run_command"
        and getattr(descriptor, "server_name", "") == "electron_tool_bridge"
    )
    # Row 102: a read-only command is not side-effecting for the mode and unattended gates.
    shell_classification = _te_hub._read_only.candidate_classification(
        kernel, call, descriptor, execution_context
    )
    read_only_command = _te_hub._read_only.is_read_only_command(
        kernel._config, descriptor, shell_classification
    )
    call_side_effecting = _tool_actions.effective_side_effecting(
        descriptor, call.arguments
    ) and not read_only_command
    plan_artifact_write = _te_hub._plan_artifact_policy.is_plan_artifact_write_eligible(
        descriptor,
        call.tool_id,
        call.arguments,
        plan_mode=plan_mode,
        read_only=read_only,
    )
    if read_only and call_side_effecting and not plan_artifact_write:
        return None
    if call_side_effecting and not mode_allows_side_effecting and not plan_artifact_write:
        raise ToolExecutionFailure(
            code=CMP_MODE_TOOL_BLOCKED,
            message=f"side-effecting tools are disabled in '{mode}' mode",
            retryable=False,
        )
    # Electron performs the authoritative sandbox admission and explicit
    # approval for bridge-owned run_command.  Sidecar must not prompt a
    # second time or apply its host-shell classifier to that call.
    if desktop_bridge_command:
        return None
    return shell_classification, read_only_command, call_side_effecting


def _resolve_call_gate(  # noqa: PLR0913 - the gate's fixed per-turn inputs
    kernel: Any,
    call: ToolCallRequest,
    descriptor: Any,
    effects: tuple[Any, bool, bool | None],
    *,
    mode: str,
    approvals_pre_granted: bool,
    approval_request_type: Any,
    live_run_mode: Any,
    policy_decisions_by_call: dict[str, ToolPolicyDecision] | None,
    approval_mode: str,
    execution_context: Any | None,
) -> _CallGate:
    """Resolve the call's classification, safety mode and policy; raise on a block or deny."""
    import sidecar.ai.routing.tool_execution as _te_hub

    route_policy = _te_hub._route_policy_runtime
    shell_classification, read_only_command, call_side_effecting = effects
    if shell_classification is None:  # a non-candidate is classified only past the exits
        shell_classification = _te_hub.classify_run_command_for_approval(
            kernel, call, descriptor_name=descriptor.name, execution_context=execution_context
        )
    request_safety = route_policy.current_request_safety()
    paranoid_mode = (
        route_policy.resolve_safety_mode(request_safety, kernel._config) == "paranoid"
    )
    if shell_classification and shell_classification.verdict is CommandVerdict.BLOCKED:
        raise ToolExecutionFailure(
            code=CMP_TOOL_COMMAND_BLOCKED,
            message=f"command blocked by security classifier: {shell_classification.reason}",
            retryable=False,
        )
    policy_decision = (policy_decisions_by_call or {}).get(tool_policy_call_key(call))
    if policy_decision is not None:
        if policy_decision.decision == POLICY_DECISION_DENY:
            raise ToolExecutionFailure(
                code=CMP_TOOL_POLICY_DENIED,
                message=f"tool denied by policy: {policy_decision.reason}",
                retryable=False,
            )
    auto_run = approval_mode == "auto_run" and not paranoid_mode
    strict_auto = auto_run and _te_hub.is_feature_flag_enabled(
        kernel._config.feature_flags or {}, _shell_security.FEATURE_STRICT_AUTO_RUN,
    )
    # Row 184 W4 (D2): on Auto, Python inside the project folder and a delete of a file this
    # turn wrote skip their mandatory card; strict auto and paranoid keep it.
    auto_scoped = (
        auto_run and not strict_auto
        and _te_hub._admission.auto_runs_without_card(
            descriptor.name, call.arguments, execution_context,
        )
    )
    plan_mode_only = _te_hub._tools_assembly.mode_only_tool(descriptor)
    return _CallGate(
        kernel=kernel,
        call=call,
        descriptor=descriptor,
        mode=mode,
        approvals_pre_granted=approvals_pre_granted,
        approval_request_type=approval_request_type,
        live_run_mode=live_run_mode,
        shell_classification=shell_classification,
        read_only_command=read_only_command,
        call_side_effecting=call_side_effecting,
        request_safety=request_safety,
        paranoid_mode=paranoid_mode,
        policy_decision=policy_decision,
        auto_run=auto_run,
        strict_auto=strict_auto,
        auto_scoped=auto_scoped,
        plan_mode_only=plan_mode_only,
    )


def _approval_for_gate(gate: _CallGate, *, require_approval: bool) -> ApprovalRequest | None:
    """Run the approval decisions for one call in their fixed order."""
    import sidecar.ai.routing.tool_execution as _te_hub

    request = _mandatory_card_request(gate)
    if request is not None:
        return request
    if gate.read_only_command and not gate.auto_run and _te_hub._read_only.approval_grant_applies(
        gate.policy_decision, paranoid=gate.paranoid_mode
    ):
        return None  # not counted toward the Auto streak cap
    request = _policy_or_shell_request(gate)
    if request is not None:
        return request
    return _auto_or_confirm_request(gate, require_approval=require_approval)


def _mandatory_card_request(gate: _CallGate) -> ApprovalRequest | None:
    """Return the card Python, a destructive tool or an always-ask tool requires."""
    import sidecar.ai.routing.tool_execution as _te_hub

    route_policy = _te_hub._route_policy_runtime
    call = gate.call
    descriptor = gate.descriptor
    # Row 252: "Ask before" in Settings, in Auto too. No policy decision goes with the card: it must
    # not offer an "Always allow" this rule outranks.
    if (
        gate.policy_decision is not None
        and gate.policy_decision.requires_fresh_approval
        and not gate.approvals_pre_granted
    ):
        return route_policy.build_approval_request(
            gate.approval_request_type, call, descriptor,
            mode=gate.mode,
            reason=f"Tool policy requires approval: {gate.policy_decision.reason}",
            policy_decision=None,
        )
    # Python is resource-contained but deliberately not a filesystem or
    # network sandbox. Outside Auto's project-folder scope every initial
    # Python execution remains approval-gated, even for an AUTO policy rule.
    if (
        _te_hub._admission.runs_python(descriptor.name, call.arguments)
        and not gate.approvals_pre_granted
        and not gate.auto_scoped
    ):
        return route_policy.build_approval_request(
            gate.approval_request_type, call, descriptor,
            mode=gate.mode,
            reason="Python execution always requires approval.",
            policy_decision=gate.policy_decision,
        )
    # Raw shell rm always asks; typed equivalents must too, or auto_run
    # could route around the file-safety gate.
    if (
        descriptor.name in _te_hub._admission.ALWAYS_ASK_DESTRUCTIVE_TOOLS
        and not gate.approvals_pre_granted
        and not gate.auto_scoped
    ):
        return route_policy.build_approval_request(
            gate.approval_request_type, call, descriptor,
            mode=gate.mode,
            reason=route_policy.destructive_tool_approval_reason(
                descriptor.name, call.arguments,
            ),
            # The UI must not offer to persist an always-allow rule this gate never honours.
            policy_decision=None,
        )
    always_card = descriptor.name in route_policy.ALWAYS_ASK_CARD_TOOLS
    if always_card and not gate.approvals_pre_granted:
        return route_policy.build_approval_request(
            gate.approval_request_type, call, descriptor,
            mode=gate.mode,
            reason=route_policy.always_ask_card_reason(descriptor.name),
            policy_decision=None,
        )
    return None


def _policy_or_shell_request(gate: _CallGate) -> ApprovalRequest | None:
    """Return the prompt an ASK policy, a destructive executable or strict Auto requires."""
    import sidecar.ai.routing.tool_execution as _te_hub

    route_policy = _te_hub._route_policy_runtime
    shell_security = _shell_security
    call = gate.call
    descriptor = gate.descriptor
    policy_decision = gate.policy_decision
    shell_classification = gate.shell_classification
    if (
        policy_decision is not None
        and policy_decision.decision == POLICY_DECISION_ASK
        and not gate.approvals_pre_granted
        and (gate.plan_mode_only or not gate.auto_run)
    ):
        return route_policy.build_approval_request(
            gate.approval_request_type, call, descriptor,
            mode=gate.mode,
            reason=f"Tool policy requires approval: {policy_decision.reason}",
            policy_decision=policy_decision,
        )
    raw_shell_command = shell_security.shell_command_for_tool(
        descriptor.name,
        call.arguments,
    )
    shell_uses_powershell = shell_security.shell_command_uses_powershell(
        descriptor.name,
        call.arguments,
    )
    destructive_executable = (
        shell_security.find_destructive_executable(
            raw_shell_command,
            powershell=shell_uses_powershell,
        )
        if raw_shell_command is not None
        else None
    )
    if destructive_executable is not None and not gate.approvals_pre_granted:
        return route_policy.build_approval_request(
            gate.approval_request_type, call, descriptor,
            mode=gate.mode,
            reason=(
                "This command can delete or overwrite files "
                f"({destructive_executable}). Approve to continue."
            ),
            policy_decision=policy_decision,
        )
    if (
        gate.strict_auto
        and shell_classification is not None
        and shell_classification.verdict is CommandVerdict.NEEDS_APPROVAL
        and not gate.approvals_pre_granted
    ):
        return route_policy.build_approval_request(
            gate.approval_request_type, call, descriptor,
            mode=gate.mode,
            reason=(
                f"The requested shell command needs approval: "
                f"{shell_classification.reason}"
            ),
            policy_decision=policy_decision,
        )
    return None


def _auto_or_confirm_request(gate: _CallGate, *, require_approval: bool) -> ApprovalRequest | None:
    """Apply the Auto streak cap, the unattended pause and an AUTO policy, then classify."""
    import sidecar.ai.routing.tool_execution as _te_hub

    route_policy = _te_hub._route_policy_runtime
    kernel = gate.kernel
    if gate.auto_run:
        return route_policy.streak_cap_request(
            gate.live_run_mode,
            route_policy.resolve_streak_cap(gate.request_safety, kernel._config),
            gate.call, gate.descriptor, gate.mode,
        )
    if (paused_request := route_policy.paused_unattended_approval_request(
        gate.live_run_mode, gate.call_side_effecting, gate.call, gate.descriptor, gate.mode
    )) is not None:
        return paused_request
    if (
        gate.policy_decision is not None
        and gate.policy_decision.decision == POLICY_DECISION_AUTO
        and not gate.paranoid_mode
    ):
        route_policy.record_auto_approval(gate.live_run_mode)
        return None
    return _classified_or_confirm_request(gate, require_approval=require_approval)


def _classified_or_confirm_request(
    gate: _CallGate, *, require_approval: bool
) -> ApprovalRequest | None:
    """Return the shell classifier's prompt, or the side-effect or paranoid confirmation."""
    import sidecar.ai.routing.tool_execution as _te_hub

    route_policy = _te_hub._route_policy_runtime
    shell_classification = gate.shell_classification
    paranoid_mode = gate.paranoid_mode
    if shell_classification is not None:
        if (
            shell_classification.verdict is CommandVerdict.NEEDS_APPROVAL
            and not paranoid_mode
            and not gate.approvals_pre_granted
        ):
            return route_policy.build_approval_request(
                gate.approval_request_type, gate.call, gate.descriptor,
                mode=gate.mode,
                reason=(
                    f"The requested shell command needs approval: "
                    f"{shell_classification.reason}"
                ),
                policy_decision=gate.policy_decision,
            )
        if shell_classification.verdict is CommandVerdict.ALLOWED and not paranoid_mode:
            return None
    should_confirm = (
        paranoid_mode
        or (
            gate.call_side_effecting
            and gate.kernel._config.tools_confirm_side_effects
            and require_approval
        )
    )
    if should_confirm and not gate.approvals_pre_granted:
        reason = "The model requested a side-effecting MCP tool call."
        if paranoid_mode:
            reason = "Paranoid safety mode requires approval for every tool call."
        if shell_classification is not None:
            reason = (
                f"The requested shell command needs approval: {shell_classification.reason}"
            )
        return route_policy.build_approval_request(
            gate.approval_request_type, gate.call, gate.descriptor,
            mode=gate.mode,
            reason=reason,
            policy_decision=gate.policy_decision,
        )
    return None
