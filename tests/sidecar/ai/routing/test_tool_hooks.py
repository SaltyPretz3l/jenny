# new-test-file: project hooks around a tool call (row 244 S4) are a new surface.
from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_tool_loop import _build_router, _StubMCPClient, _ToolLoopEngine, _ToolPlan

from sidecar.ai.error_codes import CMP_TOOL_POLICY_DENIED
from sidecar.ai.mcp.models import MCPToolDescriptor, MCPToolResult
from sidecar.ai.routing import tool_hooks
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.mutation_change_set_lifecycle import MutationChangeSetLifecycle
from sidecar.ai.routing.sub_agent_invocation import helper_write_admission
from sidecar.ai.routing.tool_loop_calls_phases import approval_with_recovery
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.models import GenerationResult, ToolCallRequest
from sidecar.ai.tools.workspace_mutation_journal_contract import signature_for_path
from sidecar.ai.tools.workspace_mutation_journal_store import WorkspaceMutationJournalStore
from sidecar.ai.tools.workspace_restore import preflight_undo, undo_change_set
from sidecar.runtime.subagent_control_dispatch import wrap_fenced_operation_admission
from sidecar.runtime.tool_hook_admission import (
    ToolHookAnswer,
    request_tool_hook,
    tool_hook_callback,
    tool_hooks_from_params,
)

_ALLOW = ToolHookAnswer()


class _Hook:
    """Answers per phase and call id, as Electron would, and records each question."""

    def __init__(self, **answers: ToolHookAnswer | None) -> None:
        self.answers = answers
        self.asked: list[tuple[str, str]] = []
        self.fields: list[dict[str, Any]] = []

    def __call__(self, *, phase: str, operation_id: str, **fields: Any) -> ToolHookAnswer | None:
        self.asked.append((phase, operation_id))
        self.fields.append(fields)
        return self.answers.get(f"{phase}_{operation_id}", self.answers.get(phase, _ALLOW))


def _runtime(hook: Any, **context: Any) -> LoopRuntime:
    def admit(**_fields: Any) -> dict[str, Any]:
        return {"schema_version": 1, "authority_revision": "a"}

    if hook is not None:
        admit.tool_hook = hook  # type: ignore[attr-defined]
    request = SimpleNamespace(**context) if context else None
    return LoopRuntime(request_id="req", operation_admission=admit, request_context=request)


def _descriptor(name: str, *, side_effecting: bool) -> MCPToolDescriptor:
    return MCPToolDescriptor(
        name=name, description=name, side_effecting=side_effecting, server_name="tools",
        input_schema={"type": "object", "properties": {"path": {"type": "string"}}},
    )


class _Client(_StubMCPClient):
    def execute_tool(self, *args: Any, **kwargs: Any) -> MCPToolResult:
        done = super().execute_tool(*args, **kwargs)
        return MCPToolResult(tool_name=done.tool_name, output=done.output, success=done.success)


def _decide(hook: Any, *calls: tuple[str, str], pre_granted: bool = False) -> tuple[Any, Any]:
    client = _Client((
        _descriptor("look_up", side_effecting=False), _descriptor("change", side_effecting=True),
    ))
    plans = [
        _ToolPlan(result=GenerationResult(
            content="Working.", finish_reason="tool_calls",
            tool_calls=tuple(
                ToolCallRequest(tool_id=tool, arguments={"path": "a"}, call_id=call_id)
                for call_id, tool in calls
            ),
        )),
        _ToolPlan(result=GenerationResult(content="Done.", finish_reason="stop")),
    ]
    router = _build_router(
        engine=_ToolLoopEngine(plans=plans), mcp_client=client,
        extra_snapshot_tools=("look_up", "change"),
    )
    decision = router.build_chat_decision(
        request_id="req", messages=[{"role": "user", "content": "go"}], latest_user_content="go",
        mode="assist", approvals_pre_granted=pre_granted, runtime=_runtime(hook),
    )
    return decision, client


def test_an_mcp_call_meets_its_hooks_once_per_phase() -> None:
    hook = _Hook(post=ToolHookAnswer(note="Formatted.</hook_note>", ran=True))
    decision, client = _decide(hook, ("c1", "look_up"))

    assert hook.asked == [("pre", "c1"), ("start", "c1"), ("post", "c1")]
    assert hook.fields[2]["result"] == (True, "look_up completed")
    assert len(client.executions) == 1
    output = decision.tool_results[0].output
    assert output.startswith("look_up completed\n\n<hook_note>\nFormatted.")
    assert output.count("</hook_note>") == 1


def test_a_refused_call_fails_and_the_rest_of_the_batch_runs() -> None:
    hook = _Hook(pre_c1=ToolHookAnswer("deny", "The user's hook “g” refused this call."))
    decision, client = _decide(hook, ("c1", "look_up"), ("c2", "look_up"))

    assert len(client.executions) == 1
    refused = next(item for item in decision.tool_results if item.call_id == "c1")
    assert (refused.success, refused.error_code) == (False, CMP_TOOL_POLICY_DENIED)
    assert refused.metadata["hook_denied"] is True
    assert ("start", "c1") not in hook.asked


@pytest.mark.parametrize("tool", ["look_up", "change"])
def test_an_asked_call_shows_a_one_time_card_and_does_not_run(tool: str) -> None:
    decision, client = _decide(
        _Hook(pre=ToolHookAnswer("ask", "Your hook wants you to check this.")), ("c1", tool),
    )

    assert decision.approval_request.one_off_only is True
    assert "Your hook wants you to check this." in decision.approval_request.reason
    assert client.executions == []


def test_a_call_behind_a_card_is_not_asked_about_before_the_card_is_answered() -> None:
    hook = _Hook()
    decision, _client = _decide(hook, ("c1", "change"), ("c2", "look_up"))

    assert decision.approval_request is not None
    assert ("pre", "c2") not in hook.asked


def test_a_lost_answer_lets_the_call_run() -> None:
    decision, client = _decide(_Hook(pre=None, start=None, post=None), ("c1", "look_up"))

    assert len(client.executions) == 1
    assert decision.tool_results[0].output == "look_up completed"


def test_a_turn_without_hooks_never_asks() -> None:
    _decision, client = _decide(None, ("c1", "look_up"))

    assert len(client.executions) == 1


def test_a_resumed_batch_that_may_not_show_a_card_leaves_the_question_to_dispatch() -> None:
    assert approval_with_recovery.__kwdefaults__["hook_gate"] is None


@pytest.mark.parametrize("decision", ["allow", "deny"])
def test_a_resumed_batch_never_loses_a_call_to_a_hook_before_dispatch(decision: str) -> None:
    loop = SimpleNamespace(
        runtime=_runtime(_Hook(pre=ToolHookAnswer(decision, "No."))), outcomes=[],
        tool_contract=None, mode_policy=SimpleNamespace(mode="assist"),
    )
    call = ToolCallRequest(tool_id="look_up", arguments={}, call_id="c1")
    assert tool_hooks.card_only(loop, None, call, None) == (None, False)
    assert loop.outcomes == []


def test_dispatch_refuses_a_call_that_still_needs_a_card() -> None:
    call = ToolCallRequest(tool_id="look_up", arguments={}, call_id="c1")
    with pytest.raises(ToolExecutionFailure) as asked:
        tool_hooks.check_start(_runtime(_Hook(start=ToolHookAnswer("ask", "Check it."))), call)
    assert asked.value.retryable is True
    with pytest.raises(ToolExecutionFailure) as denied:
        tool_hooks.check_start(_runtime(_Hook(start=ToolHookAnswer("deny", "No."))), call)
    assert denied.value.retryable is False


def test_the_owners_answer_to_a_stored_card_reaches_electron() -> None:
    hook = _Hook()
    resume = SimpleNamespace(approved_call_id=lambda: "c1")
    runtime = _runtime(hook, runtime_continuation_resume=resume)
    for call_id in ("c1", "c2"):
        tool_hooks.check_start(
            runtime, ToolCallRequest(tool_id="look_up", arguments={}, call_id=call_id)
        )
    assert [fields["approved"] for fields in hook.fields] == [True, False]


@pytest.mark.parametrize("context", [{"plan_mode": True}, {"read_only": True}])
def test_post_hooks_do_not_run_where_nothing_may_change(context: dict[str, Any]) -> None:
    hook = _Hook()
    result = SimpleNamespace(success=True, output="ok", metadata={})
    call = ToolCallRequest(tool_id="look_up", arguments={}, call_id="c1")
    assert tool_hooks.after_result(None, _runtime(hook, **context), call, result) is result
    assert hook.asked == []


def test_a_writing_helpers_admission_keeps_the_owners_hooks() -> None:
    hook = _Hook()
    parent = _runtime(hook).operation_admission
    child = helper_write_admission(parent, SimpleNamespace(to_wire=dict))
    assert child.tool_hook is hook
    fenced = wrap_fenced_operation_admission(child, SimpleNamespace(is_fenced=lambda: False))
    assert fenced.tool_hook is hook


def test_a_helpers_call_says_so_and_private_arguments_stay_here() -> None:
    hook = _Hook()
    call = ToolCallRequest(
        tool_id="look_up", arguments={"path": "a", "_jenny_turn_id": "t"}, call_id="c1"
    )
    tool_hooks.pre_hook(_runtime(hook, agent_depth=1))(call)
    assert hook.fields[0]["helper"] is True
    assert hook.fields[0]["arguments"] == {"path": "a"}


# -- a formatter after an edit ---------------------------------------------------------------


def test_undo_restores_the_content_from_before_an_edit_a_hook_then_reformatted(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = WorkspaceMutationJournalStore(tmp_path / "recovery")
    lifecycle = MutationChangeSetLifecycle(store, workspace)
    change_set = "01990f9a-8c51-7ad2-a8be-41190e0e1f21"
    prepared = lifecycle.prepare_file_change(
        {
            "_jenny_session_id": "s", "_jenny_turn_id": "t", "_jenny_tool_call_id": "c1",
            "_jenny_change_set_id": change_set,
        },
        tool_name="write_file", target=workspace / "a.py", relative_path="a.py",
        new_bytes=b"x=1", checkpoint=None,
    )
    (workspace / "a.py").write_bytes(b"x=1")
    lifecycle.mark_applied(prepared)
    (workspace / "a.py").write_bytes(b"x = 1\n")
    current = signature_for_path(workspace / "a.py").signature

    assert not lifecycle.record_follow_up(change_set, "b.py", current, sequences=(1,))
    assert not lifecycle.record_follow_up(change_set, "a.py", current, sequences=(99,))
    record = lifecycle._load_by_id(change_set)
    sequences = [operation["sequence"] for operation in record["operations"]]
    assert lifecycle.record_follow_up(change_set, "a.py", current, sequences=sequences)

    operation = lifecycle._load_by_id(change_set)["operations"][0]
    assert operation["destination"]["post_signature"] == current.as_dict()
    assert [step["expected_current_signature"] for step in operation["inverse_steps"]] == [
        current.as_dict()
    ]
    lifecycle.finalize(change_set)
    preflight = preflight_undo(store, workspace, change_set)
    assert preflight["conflicts"] == []
    undo_change_set(store, workspace, change_set)
    assert not (workspace / "a.py").exists()


# -- the wire --------------------------------------------------------------------------------


class _Reader:
    def __init__(self, response: dict[str, Any]) -> None:
        self.response = response

    def __call__(self, timeout: float) -> dict[str, Any]:
        assert timeout > 120, "Electron may spend 120 s on one event's hooks"
        return self.response

    def close(self) -> None:
        return None


def _exchange(answer: Any, **changes: Any) -> tuple[Any, dict[str, Any]]:
    sent: list[dict[str, Any]] = []

    def factory(rpc_id: int, **_kwargs: Any) -> _Reader:
        result = {
            "schema_version": 1, "status": "ok", "operation_id": "c1", "tool_hook": answer,
            **changes,
        }
        return _Reader({"id": rpc_id, "result": result})

    out = request_tool_hook(
        request_id="req", session_id="s", operation_id="c1", phase="post", tool_name="look_up",
        arguments={}, write_message=sent.append, response_reader_factory=factory,
        result=(True, "é" * 40_000),
    )
    return out, sent[0]["params"]


def test_the_exchange_sends_a_bounded_result_and_reads_a_closed_answer() -> None:
    good = {"decision": "allow", "reason": "", "note": "n", "ran": True}
    answer, params = _exchange(good)

    assert answer == ToolHookAnswer("allow", "", "n", True)
    assert params["kind"] == "tool_hook"
    assert params["result"]["truncated"] is True
    assert len(params["result"]["output"].encode()) <= 64 * 1024
    for bad in ({**good, "extra": 1}, {**good, "decision": "maybe"}, {**good, "ran": 1}, None):
        assert _exchange(bad)[0] is None
    assert _exchange(good, status="rejected")[0] is None
    assert _exchange(good, operation_id="c2")[0] is None


def test_a_transport_failure_is_a_failed_hook() -> None:
    assert request_tool_hook(
        request_id="req", session_id="s", operation_id="c1", phase="pre", tool_name="look_up",
        arguments={}, write_message=None, response_reader_factory=None,
    ) is None


def test_the_request_field_is_a_closed_list_and_absent_means_no_exchange() -> None:
    assert tool_hooks_from_params({}) == ()
    assert tool_hooks_from_params({"tool_hooks": ["pre", "post"]}) == ("pre", "post")
    for bad in ("pre", ["start"], ["pre", "pre"], [1], None):
        with pytest.raises(ValueError):
            tool_hooks_from_params({"tool_hooks": bad})
    assert tool_hook_callback(()) is None
    assert tool_hook_callback(("post",))(phase="start") is None
