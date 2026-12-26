from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from sidecar.ai.config import (
    RuntimeConfig,
    ToolPolicyRule,
    ToolPolicyRuleMatch,
    ToolPolicySnapshot,
)
from sidecar.ai.error_codes import CMP_TOOL_COERCED_ARGS_REJECTED, CMP_TOOL_POLICY_DENIED
from sidecar.ai.routing import tool_execution
from sidecar.ai.routing.tool_execution import approval_if_needed, filter_tool_calls_by_policy
from sidecar.ai.tools.builtins.shell_security import ClassificationResult, CommandVerdict
from sidecar.ai.tools.models import ToolCallRequest
from sidecar.ai.tools.policy import evaluate_tool_policy, tool_policy_call_key
from sidecar.runtime import turn_state


class _Contract:
    def __init__(self, descriptor: object) -> None:
        self._descriptor = descriptor

    def entry(self, tool_name: str) -> object | None:
        if tool_name != getattr(self._descriptor, "name", ""):
            return None
        return SimpleNamespace(available=True, descriptor=self._descriptor)


def test_paranoid_safety_mode_requires_approval_for_read_only_tool() -> None:
    descriptor = SimpleNamespace(
        name="read_file",
        side_effecting=False,
        input_schema={"type": "object", "properties": {"path": {"type": "string"}}},
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="paranoid"),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )

    approval = approval_if_needed(
        kernel,
        (
            ToolCallRequest(
                tool_id="read_file",
                arguments={"path": "README.md"},
                call_id="call-read-1",
            ),
        ),
        mode="assist",
        mode_allows_side_effecting=True,
        require_approval=True,
        approvals_pre_granted=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
    )

    assert approval is not None
    assert approval.tool_name == "read_file"
    assert approval.tool_call_id == "call-read-1"
    assert "paranoid safety mode" in approval.reason.lower()


def test_request_policy_snapshot_overrides_interleaved_kernel_policy() -> None:
    descriptor = SimpleNamespace(
        name="read_file",
        side_effecting=False,
        input_schema={"type": "object", "properties": {"path": {"type": "string"}}},
        source_kind="builtin",
        tool_family="filesystem",
        server_name="jenny_builtin",
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(tool_policy_snapshot=ToolPolicySnapshot(
            version=10,
            legacy_policies=(("read_file", "deny"),),
        )),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    call = ToolCallRequest(
        tool_id="read_file",
        arguments={"path": "README.md"},
        call_id="call-scoped-policy",
    )

    allowed = filter_tool_calls_by_policy(
        kernel,
        (call,),
        mode="assist",
        mode_allows_side_effecting=True,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        policy_snapshot=ToolPolicySnapshot(
            version=11,
            legacy_policies=(("read_file", "auto"),),
        ),
    )
    denied = filter_tool_calls_by_policy(
        kernel,
        (call,),
        mode="assist",
        mode_allows_side_effecting=True,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        policy_snapshot=ToolPolicySnapshot(
            version=12,
            legacy_policies=(("read_file", "deny"),),
        ),
    )

    assert allowed.allowed == (call,)
    assert allowed.decisions_by_call[call.call_id].snapshot_version == 11
    assert denied.denied[0].call is call
    assert denied.decisions_by_call[call.call_id].snapshot_version == 12


def test_policy_ask_forces_approval_for_read_only_tool() -> None:
    descriptor = SimpleNamespace(
        name="read_file",
        side_effecting=False,
        input_schema={"type": "object", "properties": {"path": {"type": "string"}}},
        source_kind="mcp",
        tool_family="filesystem",
        server_name="tools",
    )
    snapshot = ToolPolicySnapshot(
        version=2,
        rules=(
            ToolPolicyRule(
                id="ask-reads",
                decision="ask",
                reason="Review all file reads",
                match=ToolPolicyRuleMatch(tool_id="read_file"),
            ),
        ),
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal", tool_policy_snapshot=snapshot),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    call = ToolCallRequest(
        tool_id="read_file",
        arguments={"path": "README.md"},
        call_id="call-read-policy-ask",
    )
    policy_filter = filter_tool_calls_by_policy(
        kernel,
        (call,),
        mode="assist",
        mode_allows_side_effecting=True,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
    )

    approval = approval_if_needed(
        kernel,
        policy_filter.allowed,
        mode="assist",
        mode_allows_side_effecting=True,
        require_approval=True,
        approvals_pre_granted=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        policy_decisions_by_call=policy_filter.decisions_by_call,
    )

    assert approval is not None
    assert approval.tool_name == "read_file"
    assert approval.tool_call_id == "call-read-policy-ask"
    assert approval.policy_decision_id is not None
    assert approval.policy_scope == "Workspace files"
    assert approval.policy_consequence == "May read data in this scope."
    assert approval.to_payload()["policy_scope"] == "Workspace files"
    assert approval.to_payload()["policy_consequence"] == "May read data in this scope."
    assert "policy requires approval" in approval.reason.lower()


def _blanket_snapshot() -> ToolPolicySnapshot:
    return ToolPolicySnapshot(
        version=2,
        rules=(
            ToolPolicyRule(
                id="blanket_auto_approve",
                decision="auto",
                reason="Blanket auto-approve enabled in Settings",
                match=ToolPolicyRuleMatch(),
            ),
        ),
    )


def _write_file_descriptor() -> SimpleNamespace:
    return SimpleNamespace(
        name="write_file",
        side_effecting=True,
        input_schema={"type": "object", "properties": {"path": {"type": "string"}}},
        source_kind="mcp",
        tool_family="filesystem",
        server_name="tools",
    )


@pytest.mark.parametrize("decision", ["auto", "ask", "deny"])
@pytest.mark.parametrize("reverse_order", [False, True])
def test_write_aliases_share_one_policy_path(
    decision: str,
    reverse_order: bool,
) -> None:
    descriptor = _write_file_descriptor()
    snapshot = ToolPolicySnapshot(
        version=2,
        rules=(
            ToolPolicyRule(
                id=f"{decision}-safe-write",
                decision=decision,
                reason="Scoped write rule",
                match=ToolPolicyRuleMatch(
                    tool_id="write_file",
                    path_prefix="safe/",
                ),
            ),
        ),
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal", tool_policy_snapshot=snapshot),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    pairs = [
        ("path", "safe/notes.md"),
        ("file_path", "safe/notes.md"),
        ("content", "hello"),
    ]
    if reverse_order:
        pairs.reverse()
    call = ToolCallRequest(
        tool_id="write_file",
        arguments=dict(pairs),
        call_id=f"call-{decision}-{reverse_order}",
    )

    result = filter_tool_calls_by_policy(
        kernel,
        (call,),
        mode="assist",
        mode_allows_side_effecting=True,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
    )

    selected = result.denied[0].call if decision == "deny" else result.allowed[0]
    assert selected.arguments == {"path": "safe/notes.md", "content": "hello"}
    if decision == "deny":
        assert result.denied[0].error_code == CMP_TOOL_POLICY_DENIED
    else:
        assert result.denied == ()


@pytest.mark.parametrize("reverse_order", [False, True])
def test_conflicting_write_aliases_fail_before_policy(reverse_order: bool) -> None:
    descriptor = _write_file_descriptor()
    snapshot = ToolPolicySnapshot(
        version=2,
        rules=(
            ToolPolicyRule(
                id="auto-safe-write",
                decision="auto",
                reason="Scoped write rule",
                match=ToolPolicyRuleMatch(tool_id="write_file", path_prefix="safe/"),
            ),
        ),
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal", tool_policy_snapshot=snapshot),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    pairs = [
        ("path", "restricted/target.md"),
        ("file_path", "safe/decoy.md"),
        ("content", "blocked"),
    ]
    if reverse_order:
        pairs.reverse()

    result = filter_tool_calls_by_policy(
        kernel,
        (
            ToolCallRequest(
                tool_id="write_file",
                arguments=dict(pairs),
                call_id=f"call-conflict-{reverse_order}",
            ),
        ),
        mode="assist",
        mode_allows_side_effecting=True,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
    )

    assert result.allowed == ()
    assert len(result.denied) == 1
    assert result.denied[0].error_code == CMP_TOOL_COERCED_ARGS_REJECTED
    assert result.denied[0].metadata["hard_blocked"] is True


def test_blanket_auto_approve_skips_side_effecting_approval() -> None:
    """Blanket ON: side-effecting calls run without an approval round-trip."""
    descriptor = _write_file_descriptor()
    kernel = SimpleNamespace(
        _config=RuntimeConfig(
            safety_mode="normal", tool_policy_snapshot=_blanket_snapshot()
        ),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    call = ToolCallRequest(
        tool_id="write_file",
        arguments={"path": "notes.md"},
        call_id="call-write-blanket",
    )
    policy_filter = filter_tool_calls_by_policy(
        kernel,
        (call,),
        mode="assist",
        mode_allows_side_effecting=True,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
    )

    approval = approval_if_needed(
        kernel,
        policy_filter.allowed,
        mode="assist",
        mode_allows_side_effecting=True,
        require_approval=True,
        approvals_pre_granted=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        policy_decisions_by_call=policy_filter.decisions_by_call,
    )

    assert approval is None


def test_paranoid_safety_mode_overrides_blanket_auto_approve() -> None:
    """Paranoid mode still prompts even with blanket auto-approve ON."""
    descriptor = _write_file_descriptor()
    kernel = SimpleNamespace(
        _config=RuntimeConfig(
            safety_mode="paranoid", tool_policy_snapshot=_blanket_snapshot()
        ),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    call = ToolCallRequest(
        tool_id="write_file",
        arguments={"path": "notes.md"},
        call_id="call-write-paranoid",
    )
    policy_filter = filter_tool_calls_by_policy(
        kernel,
        (call,),
        mode="assist",
        mode_allows_side_effecting=True,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
    )

    approval = approval_if_needed(
        kernel,
        policy_filter.allowed,
        mode="assist",
        mode_allows_side_effecting=True,
        require_approval=True,
        approvals_pre_granted=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        policy_decisions_by_call=policy_filter.decisions_by_call,
    )

    assert approval is not None
    assert approval.tool_name == "write_file"


def test_one_send_auto_run_skips_ordinary_write_approval() -> None:
    descriptor = _write_file_descriptor()
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal"),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    approval = approval_if_needed(
        kernel,
        (ToolCallRequest(tool_id="write_file", arguments={"path": "notes.md"}, call_id="auto-run"),),
        mode="assist",
        mode_allows_side_effecting=True,
        require_approval=True,
        approvals_pre_granted=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        approval_mode="auto_run",
    )
    assert approval is None


def _auto_run_approval(
    *, cap: int, state: turn_state.LiveRunModeState | None
) -> object | None:
    descriptor = _write_file_descriptor()
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal", auto_approve_streak_cap=cap),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    call = ToolCallRequest(
        tool_id="write_file",
        arguments={"path": "notes.md"},
        call_id="auto-run-streak",
    )
    if state is None:
        return approval_if_needed(
            kernel,
            (call,),
            mode="assist",
            mode_allows_side_effecting=True,
            require_approval=True,
            approvals_pre_granted=False,
            resolution_context=None,
            tool_contract=_Contract(descriptor),
            approval_mode="auto_run",
        )
    with turn_state.bind_live_run_mode_state(state):
        return approval_if_needed(
            kernel,
            (call,),
            mode="assist",
            mode_allows_side_effecting=True,
            require_approval=True,
            approvals_pre_granted=False,
            resolution_context=None,
            tool_contract=_Contract(descriptor),
            approval_mode="auto_run",
        )


def test_auto_run_streak_cap_requests_one_off_approval() -> None:
    state = turn_state.LiveRunModeState(approval_mode="auto_run", auto_approvals=2)

    approval = _auto_run_approval(cap=2, state=state)

    assert approval is not None
    assert approval.reason == (
        "2 consecutive automatic approvals in this turn. Approve to continue."
    )
    assert approval.policy_decision_id is None
    assert approval.one_off_only is True
    assert approval.to_payload()["one_off_only"] is True
    assert state.auto_approvals == 2


def test_auto_run_below_streak_cap_records_approval() -> None:
    state = turn_state.LiveRunModeState(approval_mode="auto_run", auto_approvals=1)

    assert _auto_run_approval(cap=2, state=state) is None
    assert state.auto_approvals == 2


def test_auto_run_zero_streak_cap_never_prompts() -> None:
    state = turn_state.LiveRunModeState(approval_mode="auto_run", auto_approvals=500)

    assert _auto_run_approval(cap=0, state=state) is None
    assert state.auto_approvals == 501


def test_auto_run_streak_cap_is_ignored_without_live_state() -> None:
    assert _auto_run_approval(cap=1, state=None) is None


def test_policy_auto_approval_records_the_turn_streak() -> None:
    descriptor = _write_file_descriptor()
    kernel = SimpleNamespace(
        _config=RuntimeConfig(tool_policy_snapshot=_blanket_snapshot()),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    call = ToolCallRequest(
        tool_id="write_file", arguments={"path": "notes.md"}, call_id="policy-auto"
    )
    policy_filter = filter_tool_calls_by_policy(
        kernel,
        (call,),
        mode="assist",
        mode_allows_side_effecting=True,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
    )
    state = turn_state.LiveRunModeState()

    with turn_state.bind_live_run_mode_state(state):
        approval = approval_if_needed(
            kernel,
            policy_filter.allowed,
            mode="assist",
            mode_allows_side_effecting=True,
            require_approval=True,
            approvals_pre_granted=False,
            resolution_context=None,
            tool_contract=_Contract(descriptor),
            policy_decisions_by_call=policy_filter.decisions_by_call,
        )

    assert approval is None
    assert state.auto_approvals == 1


def test_unattended_pause_prompts_for_pregranted_policy_auto_call() -> None:
    descriptor = _write_file_descriptor()
    kernel = SimpleNamespace(
        _config=RuntimeConfig(tool_policy_snapshot=_blanket_snapshot()),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    call = ToolCallRequest(
        tool_id="write_file", arguments={"path": "notes.md"}, call_id="paused-auto"
    )
    policy_filter = filter_tool_calls_by_policy(
        kernel,
        (call,),
        mode="assist",
        mode_allows_side_effecting=True,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
    )
    state = turn_state.LiveRunModeState(
        approval_mode="prompt", paused_unattended=True
    )

    with turn_state.bind_live_run_mode_state(state):
        approval = approval_if_needed(
            kernel,
            policy_filter.allowed,
            mode="assist",
            mode_allows_side_effecting=True,
            require_approval=True,
            approvals_pre_granted=True,
            resolution_context=None,
            tool_contract=_Contract(descriptor),
            policy_decisions_by_call=policy_filter.decisions_by_call,
            approval_mode="auto_run",
        )

    assert approval is not None
    assert approval.reason == "The model requested a side-effecting MCP tool call."


def test_live_run_mode_auto_approval_streak_resets() -> None:
    state = turn_state.LiveRunModeState(auto_approvals=4)

    state.reset_auto_approvals()

    assert state.auto_approvals == 0


def test_live_run_mode_updates_apply_to_the_next_approval_scan() -> None:
    descriptor = _write_file_descriptor()
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal"),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    call = ToolCallRequest(
        tool_id="write_file",
        arguments={"path": "notes.md"},
        call_id="live-mode",
    )
    state = turn_state.LiveRunModeState(approval_mode="prompt", read_only=False)

    with turn_state.bind_live_run_mode_state(state):
        raised = approval_if_needed(
            kernel,
            (call,),
            mode="assist",
            mode_allows_side_effecting=True,
            require_approval=True,
            approvals_pre_granted=False,
            resolution_context=None,
            tool_contract=_Contract(descriptor),
            approval_mode="prompt",
        )
        state.update(approval_mode="auto_run", read_only=False)
        auto_result = approval_if_needed(
            kernel,
            (call,),
            mode="assist",
            mode_allows_side_effecting=True,
            require_approval=True,
            approvals_pre_granted=False,
            resolution_context=None,
            tool_contract=_Contract(descriptor),
            approval_mode="prompt",
        )
        state.update(approval_mode="prompt", read_only=False)
        ask_result = approval_if_needed(
            kernel,
            (call,),
            mode="assist",
            mode_allows_side_effecting=True,
            require_approval=True,
            approvals_pre_granted=False,
            resolution_context=None,
            tool_contract=_Contract(descriptor),
            approval_mode="auto_run",
        )

    assert raised is not None
    assert raised.tool_call_id == "live-mode"
    assert auto_result is None
    assert ask_result is not None


def test_settings_change_asks_even_in_auto_run() -> None:
    # Row 88: the main-side port writes only for a call that had its card, so Auto must still ask;
    # the continuation after the user's Allow (approvals pre-granted) runs without a second card.
    descriptor = SimpleNamespace(
        name="settings_change",
        side_effecting=True,
        input_schema={"type": "object", "properties": {}},
        source_kind="builtin",
        tool_family="helpers",
        availability=SimpleNamespace(plan_mode_only=False),
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal"),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    call = ToolCallRequest(
        tool_id="settings_change",
        arguments={"changes": [{"key": "time_format_24h", "value": True}], "purpose": "24-hour clock"},
        call_id="settings-auto",
    )

    def ask(pre_granted: bool) -> object | None:
        return approval_if_needed(
            kernel,
            (call,),
            mode="assist",
            mode_allows_side_effecting=True,
            require_approval=True,
            approvals_pre_granted=pre_granted,
            resolution_context=None,
            tool_contract=_Contract(descriptor),
            approval_mode="auto_run",
        )

    approval = ask(False)
    assert approval is not None
    assert approval.tool_name == "settings_change"
    assert ask(True) is None


def test_chat_configure_asks_even_in_auto_run() -> None:
    # Row 94 P1: a model/effort/run-mode change on a chat applies only through the card the app
    # builds for that call, so Auto must still ask; chat_organize is an ordinary ask-tool.
    descriptor = SimpleNamespace(
        name="chat_configure",
        side_effecting=True,
        input_schema={"type": "object", "properties": {}},
        source_kind="builtin",
        tool_family="helpers",
        availability=SimpleNamespace(plan_mode_only=False),
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal"),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    call = ToolCallRequest(
        tool_id="chat_configure",
        arguments={"session_id": "s1", "action": "set_effort", "value": "high", "purpose": "think harder"},
        call_id="chat-configure-auto",
    )

    def ask(pre_granted: bool) -> object | None:
        return approval_if_needed(
            kernel,
            (call,),
            mode="assist",
            mode_allows_side_effecting=True,
            require_approval=True,
            approvals_pre_granted=pre_granted,
            resolution_context=None,
            tool_contract=_Contract(descriptor),
            approval_mode="auto_run",
        )

    approval = ask(False)
    assert approval is not None
    assert approval.tool_name == "chat_configure"
    assert ask(True) is None


def test_schedule_change_asks_even_in_auto_run() -> None:
    # Row 85 S4 (Q2): every scheduled-check change shows the user a card, so Auto must still ask.
    descriptor = SimpleNamespace(
        name="schedule_change",
        side_effecting=True,
        input_schema={"type": "object", "properties": {}},
        source_kind="builtin",
        tool_family="helpers",
        availability=SimpleNamespace(plan_mode_only=False),
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal"),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    call = ToolCallRequest(
        tool_id="schedule_change",
        arguments={"action": "disable", "reminder_id": "rem_1", "purpose": "pause the check"},
        call_id="schedule-change-auto",
    )
    approval = approval_if_needed(
        kernel,
        (call,),
        mode="assist",
        mode_allows_side_effecting=True,
        require_approval=True,
        approvals_pre_granted=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        approval_mode="auto_run",
    )
    assert approval is not None
    assert approval.tool_name == "schedule_change"
    assert "scheduled check" in approval.reason


def test_project_create_asks_even_in_auto_run() -> None:
    # Row 94 P2: a new project binds a folder only through the card the app prepares for that call, so
    # Auto must still ask.
    descriptor = SimpleNamespace(
        name="project_create",
        side_effecting=True,
        input_schema={"type": "object", "properties": {}},
        source_kind="builtin",
        tool_family="helpers",
        availability=SimpleNamespace(plan_mode_only=False),
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal"),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    call = ToolCallRequest(
        tool_id="project_create",
        arguments={"name": "App", "folder": "G:/Work/app", "purpose": "work in the app folder"},
        call_id="project-create-auto",
    )
    approval = approval_if_needed(
        kernel,
        (call,),
        mode="assist",
        mode_allows_side_effecting=True,
        require_approval=True,
        approvals_pre_granted=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        approval_mode="auto_run",
    )
    assert approval is not None
    assert approval.tool_name == "project_create"
    assert "folder" in approval.reason


@pytest.mark.parametrize(
    ("tool_name", "arguments", "reason_word"),
    [
        ("session_export", {"session_id": "s1", "chat_title": "Notes", "purpose": "keep a copy"}, "Downloads"),
        ("terminal_run", {"command": "git status", "purpose": "see the changes"}, "terminal"),
    ],
)
def test_row94_p4_writers_ask_even_in_auto_run(
    tool_name: str, arguments: dict[str, str], reason_word: str
) -> None:
    # Row 94 P4: an export and a terminal command happen only through the card the app prepares for
    # that call, so Auto must still ask.
    descriptor = SimpleNamespace(
        name=tool_name,
        side_effecting=True,
        input_schema={"type": "object", "properties": {}},
        source_kind="builtin",
        tool_family="helpers",
        availability=SimpleNamespace(plan_mode_only=False),
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal"),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    call = ToolCallRequest(tool_id=tool_name, arguments=arguments, call_id=f"{tool_name}-auto")
    approval = approval_if_needed(
        kernel,
        (call,),
        mode="assist",
        mode_allows_side_effecting=True,
        require_approval=True,
        approvals_pre_granted=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        approval_mode="auto_run",
    )
    assert approval is not None
    assert approval.tool_name == tool_name
    assert reason_word in approval.reason


def test_plan_mode_only_ask_precedes_auto_run() -> None:
    descriptor = SimpleNamespace(
        name="exit_plan_mode",
        side_effecting=False,
        input_schema={"type": "object", "properties": {}},
        source_kind="builtin",
        tool_family="planning",
        availability=SimpleNamespace(plan_mode_only=True),
    )
    snapshot = ToolPolicySnapshot(
        version=2,
        rules=(
            ToolPolicyRule(
                id="ask-plan-exit",
                decision="ask",
                reason="Plan exit requires approval",
                match=ToolPolicyRuleMatch(tool_id="exit_plan_mode"),
            ),
        ),
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal", tool_policy_snapshot=snapshot),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    call = ToolCallRequest(
        tool_id="exit_plan_mode",
        arguments={"title": "Build", "steps": ["Implement"]},
        call_id="plan-exit",
    )
    contract = _Contract(descriptor)
    policy_filter = filter_tool_calls_by_policy(
        kernel,
        (call,),
        mode="assist",
        mode_allows_side_effecting=True,
        resolution_context=None,
        tool_contract=contract,
        read_only=True,
    )
    approval = approval_if_needed(
        kernel,
        policy_filter.allowed,
        mode="assist",
        mode_allows_side_effecting=True,
        require_approval=True,
        approvals_pre_granted=False,
        resolution_context=None,
        tool_contract=contract,
        read_only=True,
        policy_decisions_by_call=policy_filter.decisions_by_call,
        approval_mode="auto_run",
    )

    assert approval is not None
    assert approval.tool_name == "exit_plan_mode"


def test_pre_granted_shell_call_skips_needs_approval_prompt(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    descriptor = SimpleNamespace(
        name="run_command",
        side_effecting=True,
        input_schema={"type": "object", "properties": {}},
        source_kind="mcp",
        tool_family="shell",
        server_name="tools",
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(
            tools_shell_enabled=True,
            tools_confirm_side_effects=True,
            feature_flags={"shell_security": True},
            safety_mode="normal",
        ),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    monkeypatch.setattr(
        tool_execution,
        "classify_command",
        lambda command, *, powershell=False: ClassificationResult(
            verdict=CommandVerdict.NEEDS_APPROVAL,
            reason="needs approval",
            executable="cmd",
            raw_command=command,
        ),
    )

    approval = approval_if_needed(
        kernel,
        (ToolCallRequest(tool_id="run_command", arguments={"command": "example"}),),
        mode="assist",
        mode_allows_side_effecting=True,
        require_approval=True,
        approvals_pre_granted=True,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
    )

    assert approval is None


def _auto_run_shell_approval(command: str, *, strict: bool) -> object | None:
    descriptor = SimpleNamespace(
        name="run_command",
        side_effecting=True,
        input_schema={"type": "object", "properties": {}},
        source_kind="mcp",
        tool_family="shell",
        server_name="tools",
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(
            tools_shell_enabled=True,
            tools_confirm_side_effects=True,
            feature_flags={"shell_security": True, "strict_auto_run": strict},
            safety_mode="normal",
        ),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    return approval_if_needed(
        kernel,
        (
            ToolCallRequest(
                tool_id="run_command",
                arguments={"command": command},
                call_id="shell-auto-run",
            ),
        ),
        mode="assist",
        mode_allows_side_effecting=True,
        require_approval=True,
        approvals_pre_granted=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        approval_mode="auto_run",
    )


def test_strict_auto_run_does_not_run_append_redirect_unattended() -> None:
    approval = _auto_run_shell_approval("echo harmless >> audit.txt", strict=True)
    assert approval is not None
    assert "output overwrite redirect" in approval.reason


def test_auto_run_always_asks_for_destructive_start_wrapper() -> None:
    approval = _auto_run_shell_approval(
        'start "" /b cmd /c "del audit.txt"',
        strict=False,
    )
    assert approval is not None
    assert "(del)" in approval.reason


def test_python_approval_is_mandatory_during_one_send_auto_run() -> None:
    descriptor = SimpleNamespace(
        name="python_execute",
        side_effecting=True,
        input_schema={"type": "object", "properties": {"code": {"type": "string"}}},
        source_kind="builtin",
        tool_family="python",
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal"),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    approval = approval_if_needed(
        kernel,
        (ToolCallRequest(tool_id="python_execute", arguments={"code": "print(1)"}, call_id="python"),),
        mode="assist",
        mode_allows_side_effecting=True,
        require_approval=True,
        approvals_pre_granted=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        approval_mode="auto_run",
    )
    assert approval is not None
    assert "always requires approval" in approval.reason.lower()


def test_python_is_the_only_temp_script_language_that_launches_python() -> None:
    # tool_execution_admission.runs_python keys the mandatory gate on language == "python".
    from sidecar.ai.tools.builtins.temp_script_interpreter import SCRIPT_INTERPRETERS

    assert [
        language for language, (names, _extension) in SCRIPT_INTERPRETERS.items()
        if any("python" in name for name in names)
    ] == ["python"]


@pytest.mark.parametrize(("language", "gated"), [("python", True), ("javascript", False)])
def test_python_temp_script_approval_is_mandatory_during_one_send_auto_run(
    language: str, gated: bool,
) -> None:
    descriptor = SimpleNamespace(
        name="run_temp_script",
        side_effecting=True,
        input_schema={"type": "object", "properties": {"script": {"type": "string"}}},
        source_kind="builtin",
        tool_family="shell",
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal", tools_shell_enabled=True),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    approval = approval_if_needed(
        kernel,
        (ToolCallRequest(
            tool_id="run_temp_script",
            arguments={"script": "print(1)", "language": language},
            call_id="temp-script",
        ),),
        mode="assist",
        mode_allows_side_effecting=True,
        require_approval=True,
        approvals_pre_granted=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        approval_mode="auto_run",
    )
    if not gated:
        assert approval is None
        return
    assert approval is not None
    assert "always requires approval" in approval.reason.lower()


def test_policy_ask_forces_approval_without_provider_call_id() -> None:
    descriptor = SimpleNamespace(
        name="read_file",
        side_effecting=False,
        input_schema={"type": "object", "properties": {"path": {"type": "string"}}},
        source_kind="mcp",
        tool_family="filesystem",
        server_name="tools",
    )
    snapshot = ToolPolicySnapshot(
        version=2,
        rules=(
            ToolPolicyRule(
                id="ask-reads",
                decision="ask",
                reason="Review all file reads",
                match=ToolPolicyRuleMatch(tool_id="read_file"),
            ),
        ),
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal", tool_policy_snapshot=snapshot),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    call = ToolCallRequest(
        tool_id="read_file",
        arguments={"path": "README.md"},
    )
    policy_filter = filter_tool_calls_by_policy(
        kernel,
        (call,),
        mode="assist",
        mode_allows_side_effecting=True,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
    )

    approval = approval_if_needed(
        kernel,
        policy_filter.allowed,
        mode="assist",
        mode_allows_side_effecting=True,
        require_approval=True,
        approvals_pre_granted=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        policy_decisions_by_call=policy_filter.decisions_by_call,
    )

    assert approval is not None
    assert approval.tool_name == "read_file"
    assert approval.tool_call_id == tool_policy_call_key(call)
    assert approval.policy_decision_id is not None


def test_policy_auto_skips_default_side_effect_approval() -> None:
    descriptor = SimpleNamespace(
        name="write_file",
        side_effecting=True,
        input_schema={"type": "object", "properties": {"path": {"type": "string"}}},
        source_kind="mcp",
        tool_family="filesystem",
        server_name="tools",
    )
    snapshot = ToolPolicySnapshot(
        version=2,
        legacy_policies=(("write_file", "auto"),),
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal", tool_policy_snapshot=snapshot),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    call = ToolCallRequest(
        tool_id="write_file",
        arguments={"path": "notes.md", "content": "hello"},
        call_id="call-write-policy-auto",
    )
    policy_filter = filter_tool_calls_by_policy(
        kernel,
        (call,),
        mode="assist",
        mode_allows_side_effecting=True,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
    )

    approval = approval_if_needed(
        kernel,
        policy_filter.allowed,
        mode="assist",
        mode_allows_side_effecting=True,
        require_approval=True,
        approvals_pre_granted=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        policy_decisions_by_call=policy_filter.decisions_by_call,
    )

    assert approval is None
    assert policy_filter.audit_metadata_by_call["call-write-policy-auto"]["policy_decision"][
        "decision"
    ] == "auto"


def _plan_artifact_descriptor() -> SimpleNamespace:
    return SimpleNamespace(
        name="create_artifact",
        side_effecting=True,
        read_only=False,
        input_schema={"type": "object", "properties": {}},
        source_kind="builtin",
        tool_family="artifact",
        server_name="tools",
        availability=SimpleNamespace(plan_mode_artifact_write=True),
    )


def _plan_artifact_call() -> ToolCallRequest:
    return ToolCallRequest(
        tool_id="create_artifact",
        call_id="call-plan-artifact",
        arguments={
            "artifact_kind": "document",
            "title": "Plan",
            "content": "# Plan",
            "language": "markdown",
            "extension": ".md",
        },
    )


def test_bounded_plan_artifact_converts_only_builtin_default_ask_to_auto() -> None:
    descriptor = _plan_artifact_descriptor()
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal"),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    policy_filter = filter_tool_calls_by_policy(
        kernel,
        (_plan_artifact_call(),),
        mode="assist",
        mode_allows_side_effecting=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        plan_mode=True,
        read_only=True,
    )

    decision = policy_filter.decisions_by_call["call-plan-artifact"]
    assert decision.decision == "auto"
    # Inert documents default to auto in every mode since 2026-09-22, so the
    # built-in default no longer needs the Plan Mode conversion.
    assert decision.stage == "tool_default"
    assert approval_if_needed(
        kernel,
        policy_filter.allowed,
        mode="assist",
        mode_allows_side_effecting=False,
        require_approval=True,
        approvals_pre_granted=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        plan_mode=True,
        read_only=True,
        policy_decisions_by_call=policy_filter.decisions_by_call,
    ) is None


def test_explicit_ask_and_paranoid_mode_still_gate_plan_artifacts() -> None:
    descriptor = _plan_artifact_descriptor()
    snapshot = ToolPolicySnapshot(
        version=2,
        rules=(
            ToolPolicyRule(
                id="ask-plan-artifacts",
                decision="ask",
                reason="Review plan artifacts",
                match=ToolPolicyRuleMatch(tool_id="create_artifact"),
            ),
        ),
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="paranoid", tool_policy_snapshot=snapshot),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    policy_filter = filter_tool_calls_by_policy(
        kernel,
        (_plan_artifact_call(),),
        mode="assist",
        mode_allows_side_effecting=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        plan_mode=True,
        read_only=True,
    )

    decision = policy_filter.decisions_by_call["call-plan-artifact"]
    assert decision.decision == "ask"
    assert decision.matched_rule_id == "ask-plan-artifacts"
    approval = approval_if_needed(
        kernel,
        policy_filter.allowed,
        mode="assist",
        mode_allows_side_effecting=False,
        require_approval=True,
        approvals_pre_granted=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        plan_mode=True,
        read_only=True,
        policy_decisions_by_call=policy_filter.decisions_by_call,
    )
    assert approval is not None


def test_explicit_policy_deny_disables_automatic_plan_artifact_write() -> None:
    descriptor = _plan_artifact_descriptor()
    snapshot = ToolPolicySnapshot(
        version=2,
        rules=(
            ToolPolicyRule(
                id="deny-plan-artifacts",
                decision="deny",
                reason="Plan artifacts disabled",
                match=ToolPolicyRuleMatch(tool_id="create_artifact"),
            ),
        ),
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal", tool_policy_snapshot=snapshot),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )

    policy_filter = filter_tool_calls_by_policy(
        kernel,
        (_plan_artifact_call(),),
        mode="assist",
        mode_allows_side_effecting=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        plan_mode=True,
        read_only=True,
    )

    assert policy_filter.allowed == ()
    assert policy_filter.denied[0].error_code == CMP_TOOL_POLICY_DENIED
    assert policy_filter.decisions_by_call["call-plan-artifact"].decision == "deny"


def _prompt_shell_approval(command: str, *, workspace_root: str | None) -> object | None:
    # The request's execution context carries the root; a context without one binds none.
    descriptor = SimpleNamespace(
        name="run_command",
        side_effecting=True,
        input_schema={"type": "object", "properties": {}},
        source_kind="mcp",
        tool_family="shell",
        server_name="tools",
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(
            tools_shell_enabled=True,
            tools_confirm_side_effects=True,
            feature_flags={"shell_security": True},
            safety_mode="normal",
            # A global root must not stand in for a request context that binds none.
            tools_workspace_root=str(Path(__file__).parent),
        ),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    return approval_if_needed(
        kernel,
        (ToolCallRequest(tool_id="run_command", arguments={"command": command}, call_id="shell-scope"),),
        mode="assist",
        mode_allows_side_effecting=True,
        require_approval=True,
        approvals_pre_granted=False,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
        execution_context=SimpleNamespace(root_path=workspace_root),
    )


def test_allowed_shell_read_outside_the_root_asks_first(tmp_path) -> None:
    root = tmp_path / "workspace"
    root.mkdir()
    (tmp_path / "secret.txt").write_text("secret", encoding="utf-8")

    assert _prompt_shell_approval("cat notes.txt", workspace_root=str(root)) is None
    approval = _prompt_shell_approval("cat ../secret.txt", workspace_root=str(root))
    assert approval is not None
    assert "argument outside the workspace: ../secret.txt" in approval.reason
    secret = str(tmp_path / "secret.txt")
    approval = _prompt_shell_approval(f'cat "{secret}"', workspace_root=str(root))
    assert approval is not None and "outside the workspace" in approval.reason


def test_allowed_shell_read_without_a_bound_root_asks_for_any_path(tmp_path) -> None:
    assert _prompt_shell_approval("git status", workspace_root=None) is None
    assert _prompt_shell_approval("cat ../secret.txt", workspace_root=None) is not None
    # Inside the kernel's global root, but this request binds no root: still asks.
    assert _prompt_shell_approval(f'cat "{Path(__file__)}"', workspace_root=None) is not None


# ---- 2026-12-06: a call that would end Jenny itself is refused before any card ----


def test_python_that_would_end_jenny_is_hard_denied_before_any_card() -> None:
    from sidecar.ai.error_codes import CMP_TOOL_COMMAND_BLOCKED

    descriptor = SimpleNamespace(
        name="python_execute",
        side_effecting=True,
        input_schema={"type": "object", "properties": {"code": {"type": "string"}}},
        source_kind="builtin",
        tool_family="python",
        server_name="jenny_builtin",
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    incident = ToolCallRequest(
        tool_id="python_execute",
        arguments={"code": 'import subprocess\nsubprocess.run(["taskkill", "/F", "/IM", "python.exe"])'},
        call_id="call-self-kill",
    )
    benign = ToolCallRequest(
        tool_id="python_execute",
        arguments={"code": "print(1)"},
        call_id="call-benign",
    )

    result = filter_tool_calls_by_policy(
        kernel,
        (incident, benign),
        mode="assist",
        mode_allows_side_effecting=True,
        resolution_context=None,
        tool_contract=_Contract(descriptor),
    )

    assert [denied.call.call_id for denied in result.denied] == ["call-self-kill"]
    denied = result.denied[0]
    assert denied.error_code == CMP_TOOL_COMMAND_BLOCKED
    assert denied.metadata["hard_blocked"] is True
    assert denied.decision.stage == "hard_safety_deny"
    assert "would end Jenny itself" in denied.decision.reason
    assert all(call.call_id != "call-self-kill" for call in result.allowed)


@pytest.mark.parametrize(
    ("command", "asks"),
    [
        ("git push origin main", True), ("npm test && git push", True), ("echo $(date)", True),
        ("npm test", False),
    ],
)
def test_an_ask_before_rule_asks_in_auto_run_and_over_a_saved_allow(
    command: str, asks: bool,
) -> None:
    """Row 252: a fresh ask is a mandatory card; its answer covers the call it was given for."""
    descriptor = SimpleNamespace(**{**vars(_write_file_descriptor()), "name": "run_command"})
    kernel = SimpleNamespace(
        _config=RuntimeConfig(safety_mode="normal", tools_shell_enabled=True),
        _is_direct_deferred_tool_call=lambda call, context: False,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda name: descriptor),
    )
    call = ToolCallRequest(tool_id="run_command", arguments={"command": command}, call_id="c1")
    decision = evaluate_tool_policy(
        descriptor=descriptor, arguments=call.arguments, mode="assist",
        snapshot={"version": 3, "legacy_policies": {}, "rules": [
            {"id": "saved", "decision": "auto", "match": {"tool_id": "run_command"}},
            {"id": "ptr_1", "decision": "ask", "fresh_approval": True,
             "match": {"command_start": "git push"}},
        ]},
    )

    def ask(pre_granted: bool) -> object | None:
        return approval_if_needed(
            kernel, (call,), mode="assist", mode_allows_side_effecting=True,
            require_approval=True, approvals_pre_granted=pre_granted, resolution_context=None,
            tool_contract=_Contract(descriptor), approval_mode="auto_run",
            policy_decisions_by_call={tool_policy_call_key(call): decision},
        )

    approval = ask(False)
    assert (approval is not None) is asks
    if approval is not None:
        assert approval.policy_decision_id is None  # nothing to save an "Always allow" from
    assert ask(True) is None
