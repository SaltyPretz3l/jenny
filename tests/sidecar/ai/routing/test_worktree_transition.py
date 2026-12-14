"""Tests for Row 237 sidecar mid-turn worktree rebinding, admission refresh, and hints."""

from __future__ import annotations

from dataclasses import replace
from types import SimpleNamespace
from typing import Any

from sidecar.ai.mcp.models import MCPToolDescriptor, MCPToolResult
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.router import ToolExecutionOutcome
from sidecar.ai.routing.tool_call_execution import (
    OUTSIDE_ROOT_HINT,
    _outside_root_hint,
    execute_tool_calls_sequentially,
)
from sidecar.ai.routing.tool_execution_io import record_worktree_transition
from sidecar.ai.routing.worktree_transition import consume_and_apply_transition
from sidecar.ai.tools.models import GenerationResult, ToolCallRequest
from sidecar.runtime.chat_models import ChatRequestContext
from sidecar.runtime.continuation_context import (
    AuthorityReference,
    ContinuationContext,
    RouteReference,
    SourceAttempt,
)
from sidecar.runtime.electron_tool_bridge import _normalize_result_payload
from sidecar.runtime.execution_context import ExecutionContext, execution_context_from_params
from sidecar.runtime.operation_admission import build_operation_admission_callback


def _make_execution_context(
    *,
    root_path: str,
    root_id: str,
    authority_revision: str,
    project_id: str = "project_1",
    root_revision: int = 1,
) -> ExecutionContext:
    parsed = execution_context_from_params(
        {
            "execution_context": {
                "schema_version": 1,
                "authority_revision": authority_revision,
                "project_id": project_id,
                "root_path": root_path,
                "root_id": root_id,
                "root_revision": root_revision,
                "device_id": "1",
                "inode": "100",
                "tool_policy_snapshot": {"version": 1, "legacy_policies": {}, "rules": []},
                "knowledge_roots": [],
                "skills_config": {
                    "skills_bundled_root": None,
                    "skills_user_root": None,
                    "skills_project_root": None,
                    "skills_bundled_enabled": False,
                    "skills_user_enabled": False,
                    "skills_project_enabled": False,
                    "skills_disabled_ids": [],
                    "skills_auto_index": "auto",
                },
            }
        }
    )
    assert parsed is not None
    return parsed


def _make_continuation_context(ec: ExecutionContext) -> ContinuationContext:
    return ContinuationContext(
        schema_version=1,
        work_id="work_1",
        turn_id="turn_1",
        source_attempt=SourceAttempt(
            attempt_id="att_1",
            stream_id="req_1",
            incarnation="inc_1",
            authority_revision=ec.authority_revision,
        ),
        authority=AuthorityReference(
            project_id=ec.project_id,
            root_id=ec.root_id,
            root_revision=ec.root_revision,
            sha256="a" * 64,
        ),
        route=RouteReference(route_id="r1", route_revision="rr1", sha256="b" * 64),
        enclosing_session_id="sess_1",
    )


def test_bridge_admits_worktree_root_transition_only_for_matching_worktree_call() -> None:
    next_ec = _make_execution_context(
        root_path="D:/scratch/jenny-wt/row236-int",
        root_id="root_wt",
        authority_revision="rev_2",
    )
    payload = {
        "tool_name": "worktree_select",
        "output": 'Selected worktree "wt/row236-int".',
        "success": True,
        "metadata": {
            "result_kind": "worktree_select",
            "worktree_root_transition": {"spoof": True},
        },
        "worktree_root_transition": {
            "call_id": "call_wt",
            "execution_context": next_ec.to_wire(),
        },
    }
    accepted = _normalize_result_payload(
        payload, fallback_tool_name="worktree_select", worktree_call_id="call_wt"
    )
    assert accepted.worktree_root_transition is not None
    assert accepted.worktree_root_transition["call_id"] == "call_wt"
    # Metadata smuggling is stripped unconditionally.
    assert "worktree_root_transition" not in accepted.metadata

    # Mismatched call_id or non-worktree tool is ignored fail-closed.
    wrong_call = _normalize_result_payload(
        payload, fallback_tool_name="worktree_select", worktree_call_id="call_other"
    )
    assert wrong_call.worktree_root_transition is None

    wrong_tool = _normalize_result_payload(
        {**payload, "tool_name": "read_file"},
        fallback_tool_name="read_file",
        worktree_call_id="call_wt",
    )
    assert wrong_tool.worktree_root_transition is None


def test_consume_and_apply_transition_updates_context_admission_and_clears_cache() -> None:
    ec_main = _make_execution_context(
        root_path="D:/Work/jenny",
        root_id="root_main",
        authority_revision="rev_1",
    )
    ec_wt = _make_execution_context(
        root_path="D:/scratch/jenny-wt/row236-int",
        root_id="root_wt",
        authority_revision="rev_2",
    )
    sent_messages: list[dict[str, Any]] = []

    def fake_writer(msg: dict[str, Any]) -> None:
        sent_messages.append(msg)

    def fake_reader_factory(expected_id: int, **_kwargs: Any):
        def _read(_timeout: float) -> dict[str, Any]:
            op_id = sent_messages[-1]["params"]["operation_id"]
            return {
                "jsonrpc": "2.0",
                "id": expected_id,
                "result": {
                    "schema_version": 1,
                    "status": "granted",
                    "operation_id": op_id,
                },
            }

        return _read

    admission = build_operation_admission_callback(
        request_id="req_1",
        session_id="sess_1",
        execution_context=ec_main,
        write_message=fake_writer,
        response_reader_factory=fake_reader_factory,
        cancel_handle=None,
        continuation_enabled=True,
    )
    assert admission is not None

    req_ctx = ChatRequestContext(
        request_id="req_1",
        trace_id="trace_1",
        session_id="sess_1",
        mode="assist",
        approvals_pre_granted=False,
        execution_context=ec_main,
        continuation_context=_make_continuation_context(ec_main),
        workspace_root_present=True,
    )
    runtime = LoopRuntime(
        request_id="req_1",
        session_id="sess_1",
        request_context=req_ctx,
        operation_admission=admission,
        continuation_checkpoint=lambda _payload: {"ok": True},
    )
    snapshot_cache = {"app.txt": {"path": "app.txt", "hash": "old"}}
    call = ToolCallRequest(call_id="call_wt", tool_id="worktree_select", arguments={"branch": "wt/row236-int"})
    tool_res = MCPToolResult(
        tool_name="worktree_select",
        output="Selected",
        success=True,
        worktree_root_transition={"call_id": "call_wt", "execution_context": ec_wt.to_wire()},
    )
    record_worktree_transition(runtime, call, tool_res)
    next_ctx, root_changed = consume_and_apply_transition(runtime, req_ctx, snapshot_cache)

    assert root_changed is True
    assert next_ctx is not None
    assert next_ctx.execution_context == ec_wt
    assert next_ctx.continuation_context is None
    assert runtime.continuation_checkpoint is None
    assert runtime.prompt_execution_context == ec_main
    assert runtime.request_context == next_ctx
    assert snapshot_cache == {}

    # Subsequent admission uses the updated authority_revision and root_path!
    admitted_wire = admission(operation_id="op_read", tool_name="read_file", arguments={"path": "app.txt"})
    assert admitted_wire["root_path"] == "D:/scratch/jenny-wt/row236-int"
    assert admitted_wire["authority_revision"] == "rev_2"
    assert sent_messages[-1]["params"]["authority_revision"] == "rev_2"


def test_consume_and_apply_transition_rejects_cross_project_or_stale_revision() -> None:
    ec_main = _make_execution_context(
        root_path="D:/Work/jenny",
        root_id="root_main",
        authority_revision="rev_1",
    )
    req_ctx = ChatRequestContext(
        request_id="req_1",
        trace_id="trace_1",
        session_id="sess_1",
        mode="assist",
        approvals_pre_granted=False,
        execution_context=ec_main,
    )
    runtime = LoopRuntime(request_id="req_1", session_id="sess_1", request_context=req_ctx)
    cache = {"a.txt": {"hash": "1"}}

    # Cross-project attempt rejected
    other_project = _make_execution_context(
        root_path="D:/Work/other",
        root_id="root_other",
        authority_revision="rev_2",
        project_id="project_2",
    )
    runtime.pending_worktree_transition = {
        "call_id": "c1",
        "execution_context": other_project.to_wire(),
    }
    unchanged, changed = consume_and_apply_transition(runtime, req_ctx, cache)
    assert changed is False
    assert unchanged is req_ctx
    assert "a.txt" in cache

    # Same authority_revision rejected
    same_rev = replace(ec_main, root_path="D:/scratch/jenny-wt/x", root_id="root_x")
    runtime.pending_worktree_transition = {
        "call_id": "c2",
        "execution_context": same_rev.to_wire(),
    }
    unchanged2, changed2 = consume_and_apply_transition(runtime, req_ctx, cache)
    assert changed2 is False
    assert unchanged2 is req_ctx


def test_sequential_batch_settles_trailing_calls_after_worktree_switch() -> None:
    ec_main = _make_execution_context(
        root_path="D:/Work/jenny",
        root_id="root_main",
        authority_revision="rev_1",
    )
    ec_wt = _make_execution_context(
        root_path="D:/scratch/jenny-wt/row236-int",
        root_id="root_wt",
        authority_revision="rev_2",
    )

    def _run_batch(*, approvals_pre_granted: bool):
        seen_roots: list[str] = []
        req_ctx = ChatRequestContext(
            request_id="req_1",
            trace_id="trace_1",
            session_id="sess_1",
            mode="assist",
            approvals_pre_granted=approvals_pre_granted,
            execution_context=ec_main,
            approval_mode="prompt" if approvals_pre_granted else "auto_run",
        )
        runtime = LoopRuntime(request_id="req_1", session_id="sess_1", request_context=req_ctx)

        class _FakeKernel:
            _config = SimpleNamespace(tool_result_envelope_enabled=True)

            def _execute_tool(self, call, *, runtime, on_dispatch_ready, **_kwargs):
                on_dispatch_ready()
                seen_roots.append(runtime.request_context.execution_context.root_path)
                if call.tool_id == "worktree_select":
                    runtime.pending_worktree_transition = {
                        "call_id": call.call_id,
                        "execution_context": ec_wt.to_wire(),
                    }
                return ToolExecutionOutcome(
                    tool_name=call.tool_id,
                    output=f"ok:{call.tool_id}",
                    success=True,
                    tool_input=dict(call.arguments),
                    error_code=None,
                    metadata={},
                    call_id=call.call_id,
                )

            def _update_read_snapshot_cache(self, *_args, **_kwargs):
                return None

            def _assistant_tool_call_message(self, _res, call):
                return {"role": "assistant", "tool_call": call.tool_id}

            def _tool_result_message(self, call, outcome):
                return {"role": "tool", "tool": call.tool_id, "output": outcome.output}

        c1 = ToolCallRequest(call_id="c1", tool_id="worktree_select", arguments={"branch": "wt/row236-int"})
        c2 = ToolCallRequest(call_id="c2", tool_id="edit_file", arguments={"path": "app.txt"})
        outcomes: list[Any] = []
        working_messages: list[dict[str, Any]] = []
        iteration_calls: list[Any] = []
        execute_tool_calls_sequentially(
            indexed_calls=[(c1, 0), (c2, 1)],
            runtime=runtime,
            kernel=_FakeKernel(),
            result=GenerationResult(content="", tool_calls=(c1, c2)),
            request_id="req_1",
            session_id="sess_1",
            tool_resolution_context=None,
            tool_contract=None,
            read_snapshot_cache={"old.txt": {"hash": "old"}},
            outcomes=outcomes,
            working_messages=working_messages,
            iteration_calls=iteration_calls,
            streamed_event_types=set(),
            tool_payload_ref=[],
            tool_preferences=None,
            request_context=req_ctx,
            approvals_pre_granted=approvals_pre_granted,
        )
        return seen_roots, outcomes, runtime

    # Both Auto and Ask settle trailing batch calls so the next iteration runs fresh
    # auto_checkpoint, tool_policy_snapshot, and approval gates against the new worktree (H4).
    for pre_granted in (False, True):
        roots, outcomes, runtime = _run_batch(approvals_pre_granted=pre_granted)
        assert roots == ["D:/Work/jenny"]
        assert outcomes[0].success is True
        assert outcomes[1].success is False
        assert outcomes[1].metadata.get("worktree_switch_reissue_required") is True
        assert runtime.request_context.execution_context.root_path == "D:/scratch/jenny-wt/row236-int"


def test_outside_root_hint_adapts_to_auto_mode_and_worktree_availability() -> None:
    from sidecar.ai.error_codes import CMP_TOOL_OUTSIDE_WORKSPACE

    prompt_ctx = ChatRequestContext(
        request_id="r1", trace_id=None, session_id="s1", mode="assist",
        approvals_pre_granted=False, approval_mode="prompt",
    )
    auto_ctx = ChatRequestContext(
        request_id="r2", trace_id=None, session_id="s1", mode="assist",
        approvals_pre_granted=False, approval_mode="auto_run",
    )
    wt_contract = SimpleNamespace(
        entry=lambda name: SimpleNamespace(
            available=(name == "worktree_select"),
            descriptor=MCPToolDescriptor(
                name="worktree_select", description="", input_schema={},
                side_effecting=True, server_name="electron_tool_bridge",
            ),
        )
    )

    # Prompt mode without worktree_select preserves the exact legacy hint.
    assert _outside_root_hint(CMP_TOOL_OUTSIDE_WORKSPACE, prompt_ctx, None) == f" {OUTSIDE_ROOT_HINT}"

    # Auto mode without worktree_select never claims commands ask first.
    auto_plain = _outside_root_hint(CMP_TOOL_OUTSIDE_WORKSPACE, auto_ctx, None)
    assert "asks first" not in auto_plain
    assert "git -C <path>" in auto_plain

    # Auto mode with worktree_select recommends worktree_list/worktree_select and never claims asks first.
    auto_wt = _outside_root_hint(CMP_TOOL_OUTSIDE_WORKSPACE, auto_ctx, wt_contract)
    assert "worktree_list" in auto_wt
    assert "worktree_select" in auto_wt
    assert "asks first" not in auto_wt

    # Prompt mode with worktree_select mentions worktree_list/worktree_select and notes command asks first.
    prompt_wt = _outside_root_hint(CMP_TOOL_OUTSIDE_WORKSPACE, prompt_ctx, wt_contract)
    assert "worktree_list" in prompt_wt
    assert "worktree_select" in prompt_wt
    assert "asks first" in prompt_wt


def test_real_builtin_read_and_git_follow_mid_turn_worktree_switch(tmp_path) -> None:
    """Real filesystem + git worktree check: file and git tools follow a mid-turn switch."""
    import subprocess

    from sidecar.ai.tools.builtins.filesystem import read_file_tool
    from sidecar.ai.tools.builtins.git_ops import git_status_tool
    from sidecar.ai.tools.workspace import WorkspaceGuard

    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.email", "t@jenny.local"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.name", "Jenny"], cwd=repo, check=True)
    (repo / "note.txt").write_text("main-content\n", encoding="utf-8")
    subprocess.run(["git", "add", "note.txt"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)

    wt = tmp_path / "external-wt"
    subprocess.run(
        ["git", "worktree", "add", "-b", "wt/row236-int", str(wt), "HEAD"],
        cwd=repo,
        check=True,
        capture_output=True,
    )
    (wt / "note.txt").write_text("worktree-updated\n", encoding="utf-8")

    ec_main = _make_execution_context(
        root_path=str(repo.resolve()),
        root_id="root_main",
        authority_revision="rev_main",
    )
    ec_wt = _make_execution_context(
        root_path=str(wt.resolve()),
        root_id="root_wt",
        authority_revision="rev_wt",
    )
    sent: list[dict[str, Any]] = []

    def fake_writer(msg: dict[str, Any]) -> None:
        sent.append(msg)

    def fake_reader_factory(expected_id: int, **_kwargs: Any):
        def _read(_timeout: float) -> dict[str, Any]:
            return {
                "jsonrpc": "2.0",
                "id": expected_id,
                "result": {
                    "schema_version": 1,
                    "status": "granted",
                    "operation_id": sent[-1]["params"]["operation_id"],
                },
            }

        return _read

    admission = build_operation_admission_callback(
        request_id="req_real",
        session_id="sess_real",
        execution_context=ec_main,
        write_message=fake_writer,
        response_reader_factory=fake_reader_factory,
        cancel_handle=None,
    )
    assert admission is not None
    req_ctx = ChatRequestContext(
        request_id="req_real",
        trace_id="trace_real",
        session_id="sess_real",
        mode="assist",
        approvals_pre_granted=False,
        execution_context=ec_main,
        workspace_root_present=True,
    )
    runtime = LoopRuntime(
        request_id="req_real",
        session_id="sess_real",
        request_context=req_ctx,
        operation_admission=admission,
    )
    # Before switch: admitted root is main, read_file and git_status see main.
    env_main = admission(operation_id="op1", tool_name="read_file", arguments={"path": "note.txt"})
    main_guard = WorkspaceGuard(env_main["root_path"])
    assert "main-content" in read_file_tool({"path": "note.txt"}, main_guard).output
    assert "main" in git_status_tool({}, main_guard)

    # Mid-turn switch to external worktree.
    runtime.pending_worktree_transition = {
        "call_id": "call_switch",
        "execution_context": ec_wt.to_wire(),
    }
    cache = {"note.txt": {"hash": "stale"}}
    next_ctx, changed = consume_and_apply_transition(runtime, req_ctx, cache)
    assert changed is True
    assert next_ctx is not None
    assert cache == {}

    # After switch: admitted root is wt; read_file & git_status see the linked worktree natively!
    env_wt = admission(operation_id="op2", tool_name="read_file", arguments={"path": "note.txt"})
    wt_guard = WorkspaceGuard(env_wt["root_path"])
    assert "worktree-updated" in read_file_tool({"path": "note.txt"}, wt_guard).output
    wt_status = git_status_tool({}, wt_guard)
    assert "wt/row236-int" in wt_status
    assert "note.txt" in wt_status
    # Main remains completely untouched.
    assert (repo / "note.txt").read_text(encoding="utf-8") == "main-content\n"
