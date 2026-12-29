"""Row 184 W3: delegate tasks in write mode work in their own worktree."""

from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass, replace
from pathlib import Path
from types import SimpleNamespace

import pytest

from sidecar.ai.error_codes import CMP_TOOL_POLICY_DENIED
from sidecar.ai.execution_policy import BUILTIN_MCP_SERVER_NAME, ELECTRON_TOOL_BRIDGE_SERVER_NAME
from sidecar.ai.mcp import builtin_server
from sidecar.ai.mcp.builtin_request_scope import builtin_request_scope
from sidecar.ai.mcp.client_support import extract_tool_output
from sidecar.ai.mcp.exceptions import MCPError
from sidecar.ai.mcp.models import MCPToolResult
from sidecar.ai.routing import delegate_write, tool_loop, tool_loop_calls_phases
from sidecar.ai.routing.delegate_contracts import validate_delegate_arguments
from sidecar.ai.routing.route_policy_runtime import (
    note_shared_conflict,
    require_helper_write_dispatch,
)
from sidecar.ai.routing.sub_agent_invocation import (
    SubAgentInvocationResult,
    _child_request_context,
    build_sub_agent_identity,
    helper_write_admission,
)
from sidecar.ai.routing.tool_execution_snapshots import (
    freeze_effective_execution_inputs,
    update_read_snapshot_cache,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure, ToolHandlerResult
from sidecar.ai.tools.workspace import WorkspaceGuard
from sidecar.runtime.chat_models import (
    ChatRequestContext,
    RuntimeHelperWrite,
    TerminalChatStateError,
)
from sidecar.runtime.execution_context import execution_context_from_params
from sidecar.runtime.helper_worktree_admission import (
    HelperWorktree,
    worktree_changes,
    worktree_head,
)
from sidecar.runtime.tool_execution_support import ToolCallRequest
from sidecar.runtime.turn_state import TURN_STATE_CANCELLED


def _root_id(path: Path) -> str:
    identity = str(path).lower() if os.name == "nt" else str(path)
    return "root_" + hashlib.sha256(identity.encode()).hexdigest()[:24]


def _context_for(root: Path) -> object:
    status = root.stat()
    return execution_context_from_params({"execution_context": {
        "schema_version": 1, "authority_revision": "rev", "project_id": "project_alpha",
        "root_path": str(root), "root_id": _root_id(root), "root_revision": 1,
        "device_id": str(status.st_dev), "inode": str(status.st_ino),
        "tool_policy_snapshot": {"version": 1}, "knowledge_roots": [],
    }})


def _worktree_for(root: Path) -> HelperWorktree:
    status = root.stat()
    return HelperWorktree(
        id="wt_1", branch="jenny-helper/fix-61626364", base_ref="HEAD",
        root_path=str(root), root_id=_root_id(root),
        device_id=str(status.st_dev), inode=str(status.st_ino),
    )


class _Admission:
    def __init__(self, worktree: HelperWorktree | None = None, *, refuse: bool = False) -> None:
        self.worktree = worktree
        self.refuse = refuse
        self.calls: list[dict[str, object]] = []

    def __call__(self, **fields: object) -> dict[str, object]:
        self.calls.append({"admit": fields})
        return {"schema_version": 1, "root_path": "parent"}

    def helper_worktree(self, **fields: object) -> object:
        self.calls.append(fields)
        if fields["action"] == "create":
            if self.refuse:
                raise MCPError(code=CMP_TOOL_POLICY_DENIED, message="Writing helpers run only on Auto.")
            return self.worktree
        return bool(fields["keep"])


def _parent_context(root: Path, **overrides: object) -> ChatRequestContext:
    return replace(ChatRequestContext(
        request_id="req_parent", trace_id=None, session_id="sess_1", mode="assist",
        approvals_pre_granted=False, execution_context=_context_for(root),
        approval_mode="auto_run",
    ), **overrides)


def _allowed(root: Path, **overrides: object) -> dict[str, object]:
    values: dict[str, object] = {
        "router": SimpleNamespace(_config=SimpleNamespace(engine_type="chatgpt")),
        "parent_context": _parent_context(root),
        "runtime": SimpleNamespace(operation_admission=_Admission()),
        "route": SimpleNamespace(local=False),
    }
    values.update(overrides)
    return values


def test_write_task_is_allowed_on_auto_with_a_cloud_model_and_a_project(tmp_path: Path) -> None:
    assert delegate_write.write_task_refusal(**_allowed(tmp_path)) == ""


@pytest.mark.parametrize(("field", "value", "reason"), [
    ("router", SimpleNamespace(_config=SimpleNamespace(engine_type="local")), "cloud model"),
    ("route", SimpleNamespace(local=True), "local helper model"),
    ("runtime", SimpleNamespace(operation_admission=lambda **_: {}), "unavailable here"),
])
def test_write_task_refusals_from_engine_route_and_runtime(
    tmp_path: Path, field: str, value: object, reason: str,
) -> None:
    assert reason in delegate_write.write_task_refusal(**_allowed(tmp_path, **{field: value}))


@pytest.mark.parametrize(("overrides", "reason"), [
    ({"approval_mode": "prompt"}, "Auto"),
    ({"plan_mode": True}, "Plan"),
    ({"propose_mode": True}, "Plan, Propose"),
    ({"read_only": True}, "read-only"),
    ({"execution_context": None}, "project folder"),
])
def test_write_task_refusals_from_the_turn(
    tmp_path: Path, overrides: dict[str, object], reason: str,
) -> None:
    parent = _parent_context(tmp_path, **overrides)
    refusal = delegate_write.write_task_refusal(**_allowed(tmp_path, parent_context=parent))
    assert reason in refusal


def test_read_tasks_keep_the_plain_invoker_and_write_refusals_raise(tmp_path: Path) -> None:
    def invoke(**_kwargs: object) -> None:
        return None

    kwargs = _allowed(tmp_path)
    read = SimpleNamespace(mode="read")
    assert delegate_write.task_invoker(task=read, invoke=invoke, **kwargs) is invoke
    refused = _allowed(tmp_path, parent_context=_parent_context(tmp_path, approval_mode="prompt"))
    with pytest.raises(ToolExecutionFailure) as error:
        delegate_write.task_invoker(task=SimpleNamespace(mode="write"), invoke=invoke, **refused)
    assert error.value.code == CMP_TOOL_POLICY_DENIED


def test_delegate_accepts_a_write_mode_task_and_rejects_an_unknown_mode() -> None:
    request = validate_delegate_arguments(
        {"tasks": [{"prompt": "Fix the typo in README.md", "mode": "write"}]},
        parent_agent_depth=0,
    )
    assert request.tasks[0].mode == "write"
    unknown = validate_delegate_arguments(
        {"tasks": [{"prompt": "x", "mode": "admin"}]}, parent_agent_depth=0,
    )
    assert unknown.tasks[0].error is not None  # isolated per item, not a whole-call failure
    assert "mode" in unknown.tasks[0].error["message"]


def _identity() -> object:
    return build_sub_agent_identity(
        parent_request_id="req_parent", canonical_call_id="call_1", parent_agent_id="agent_p",
    )


def test_a_write_task_runs_in_the_worktree_and_an_unchanged_one_is_removed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    parent_root, helper_root = tmp_path / "parent", tmp_path / "helper"
    parent_root.mkdir()
    helper_root.mkdir()
    admission = _Admission(_worktree_for(helper_root))
    monkeypatch.setattr(delegate_write, "worktree_head", lambda _root: "abc")
    monkeypatch.setattr(delegate_write, "worktree_changes", lambda _root, _start: {
        "files_changed": 0, "insertions": 0, "deletions": 0, "commits": 0})
    seen: dict[str, object] = {}

    def invoke(**kwargs: object) -> SubAgentInvocationResult:
        seen.update(kwargs)
        return SubAgentInvocationResult(status="completed", response_text="nothing to change")

    result = delegate_write.run_write_task(
        admission=admission, task=SimpleNamespace(prompt="Fix tests!"), invoke=invoke,
        kwargs={"identity": _identity(), "parent_context": _parent_context(parent_root)},
    )
    assert admission.calls[0]["name"] == "fix-tests"
    assert seen["write_context"].root_path == str(helper_root)
    assert seen["write_context"].root_id == _root_id(helper_root)
    assert seen["write_context"].authority_revision == "rev"
    settle = admission.calls[-1]
    assert settle["action"] == "settle" and settle["keep"] is False
    assert result.worktree == {
        "branch": "jenny-helper/fix-61626364", "path": str(helper_root), "kept": False,
        "files_changed": 0, "insertions": 0, "deletions": 0, "commits": 0,
    }


@pytest.mark.parametrize(("raised", "status"), [
    (RuntimeError("provider fell over"), "failed"),
    (TerminalChatStateError(TURN_STATE_CANCELLED, "cancelled"), "cancelled"),
])
def test_a_failed_or_cancelled_helper_still_reports_its_kept_worktree(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, raised: Exception, status: str,
) -> None:
    admission = _Admission(_worktree_for(tmp_path))
    monkeypatch.setattr(delegate_write, "worktree_head", lambda _root: None)
    monkeypatch.setattr(delegate_write, "worktree_changes", lambda _root, _start: None)

    def invoke(**_kwargs: object) -> SubAgentInvocationResult:
        raise raised

    result = delegate_write.run_write_task(
        admission=admission, task=SimpleNamespace(prompt=""), invoke=invoke,
        kwargs={"identity": _identity(), "parent_context": _parent_context(tmp_path)},
    )
    assert admission.calls[0]["name"] == "helper"
    assert admission.calls[-1]["action"] == "settle" and admission.calls[-1]["keep"] is True
    assert result.status == status
    assert result.worktree["kept"] is True and result.worktree["files_changed"] is None


def test_a_settle_that_fails_reports_the_worktree_kept(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    admission = _Admission(_worktree_for(tmp_path))
    real = admission.helper_worktree

    def failing_settle(**fields: object) -> object:
        if fields["action"] == "settle":
            raise TimeoutError("no reply")
        return real(**fields)

    admission.helper_worktree = failing_settle
    monkeypatch.setattr(delegate_write, "worktree_head", lambda _root: "abc")
    monkeypatch.setattr(delegate_write, "worktree_changes", lambda _root, _start: {
        "files_changed": 0, "insertions": 0, "deletions": 0, "commits": 0})
    result = delegate_write.run_write_task(
        admission=admission, task=SimpleNamespace(prompt="x"),
        invoke=lambda **_: SubAgentInvocationResult(status="completed", response_text="ok"),
        kwargs={"identity": _identity(), "parent_context": _parent_context(tmp_path)},
    )
    assert result.status == "completed" and result.worktree["kept"] is True


def test_a_refused_worktree_fails_the_task_before_the_child_starts(tmp_path: Path) -> None:
    def invoke(**_kwargs: object) -> None:
        raise AssertionError("the child must not start")

    result = delegate_write.run_write_task(
        admission=_Admission(refuse=True), task=SimpleNamespace(prompt="x"), invoke=invoke,
        kwargs={"identity": _identity(), "parent_context": _parent_context(tmp_path)},
    )
    assert result.status == "failed"
    assert result.error_code == CMP_TOOL_POLICY_DENIED
    assert "Auto" in result.error_message


def test_a_write_child_context_names_the_worktree_and_keeps_the_auto_grant(tmp_path: Path) -> None:
    helper_root = tmp_path / "helper"
    helper_root.mkdir()
    parent = _parent_context(tmp_path)
    write_context = replace(
        parent.execution_context, root_path=str(helper_root), root_id=_root_id(helper_root),
    )
    common = {"parent_context": parent, "identity": _identity(), "tool_preferences_override": None,
              "iteration_budget_override": 5, "report_mode": "plain_text"}
    child = _child_request_context(write_context=write_context, **common)
    assert child.execution_context is write_context
    assert child.read_only is False and child.sub_agent_write_mode is True
    assert child.approval_mode == "auto_run"
    research = _child_request_context(**common)
    assert research.read_only is True and research.sub_agent_write_mode is False
    assert research.approval_mode == "prompt"
    assert research.execution_context is parent.execution_context


def test_the_admission_answers_with_the_worktree_and_builtins_bind_to_it(tmp_path: Path) -> None:
    parent_root, helper_root = (tmp_path / "parent").resolve(), (tmp_path / "helper").resolve()
    parent_root.mkdir()
    helper_root.mkdir()
    parent_admission = _Admission()
    parent_admission.acquire_resource = lambda **_: "lease"
    write_context = replace(
        _context_for(parent_root), root_path=str(helper_root), root_id=_root_id(helper_root),
        device_id=str(helper_root.stat().st_dev), inode=str(helper_root.stat().st_ino),
    )
    admit = helper_write_admission(parent_admission, write_context)
    envelope = admit(operation_id="op", tool_name="write_file", arguments={"path": "a.txt"})
    assert parent_admission.calls == [{"admit": {
        "operation_id": "op", "tool_name": "write_file", "arguments": {"path": "a.txt"}}}]
    assert envelope["root_path"] == str(helper_root)
    assert "command_overlay" not in envelope
    assert admit.acquire_resource() == "lease"
    assert not hasattr(admit, "helper_worktree")
    scope = builtin_request_scope(
        {"_jenny_execution_context": envelope},
        legacy_workspace=WorkspaceGuard(str(parent_root)), host_config={"host_mode": "desktop"},
    )
    assert scope is not None
    with scope:
        assert scope.workspace.root == helper_root


@pytest.mark.parametrize(("tool_id", "server", "synthetic", "allowed"), [
    ("write_file", BUILTIN_MCP_SERVER_NAME, False, True),
    ("recall_tool_output", BUILTIN_MCP_SERVER_NAME, True, True),
    ("run_command", ELECTRON_TOOL_BRIDGE_SERVER_NAME, False, False),
    ("memory", BUILTIN_MCP_SERVER_NAME, True, False),
    ("external_tool", "some_mcp_server", False, False),
])
def test_a_writing_helper_dispatches_builtin_tools_only(
    tool_id: str, server: str, synthetic: bool, allowed: bool,
) -> None:
    context = SimpleNamespace(sub_agent_write_mode=True)
    descriptor = SimpleNamespace(server_name=server)
    if allowed:
        require_helper_write_dispatch(context, descriptor, tool_id, {}, synthetic=synthetic)
    else:
        with pytest.raises(ToolExecutionFailure):
            require_helper_write_dispatch(context, descriptor, tool_id, {}, synthetic=synthetic)
    research = SimpleNamespace(sub_agent_write_mode=False)
    require_helper_write_dispatch(research, descriptor, tool_id, {}, synthetic=synthetic)


@pytest.mark.parametrize(("arguments", "refused"), [
    ({"path": ".git"}, True),
    ({"file_path": "sub/.GIT/config"}, True),
    ({"path": "a\\.git.\\HEAD"}, True),
    ({"path": "GIT~1/config"}, True),
    ({"moves": [{"source": "a.txt", "destination": ".git"}]}, True),
    ({"path": ".gitignore"}, False),
    ({"path": "docs/git/notes.md"}, False),
    ({"file_path": "a.txt", "new_string": "see .git/config"}, False),
])
def test_a_writing_helper_never_writes_under_git_metadata(
    arguments: dict[str, object], refused: bool,
) -> None:
    context = SimpleNamespace(sub_agent_write_mode=True)
    descriptor = SimpleNamespace(server_name=BUILTIN_MCP_SERVER_NAME)
    if refused:
        with pytest.raises(ToolExecutionFailure, match=".git"):
            require_helper_write_dispatch(context, descriptor, "write_file", arguments, synthetic=False)
    else:
        require_helper_write_dispatch(context, descriptor, "write_file", arguments, synthetic=False)


_SHARED = SimpleNamespace(
    sub_agent_write_mode=True,
    runtime_helper=SimpleNamespace(write=RuntimeHelperWrite("shared", "", False)),
)


class _SharedHelper:
    """One shared-folder helper: the dispatch rule, the snapshot cache and the real tools."""

    def __init__(self, root: Path) -> None:
        self.tools = builtin_server._default_tools()
        self.guard = WorkspaceGuard(str(root))
        self.kernel = SimpleNamespace(
            _config=SimpleNamespace(tools_workspace_root=str(root)), _mcp_client=None,
        )
        self.cache: dict[str, dict[str, object]] = {}

    def call(self, tool_id: str, **arguments: object) -> MCPToolResult:
        frozen = freeze_effective_execution_inputs(
            self.kernel, ToolCallRequest(tool_id=tool_id, arguments=arguments, call_id="c1"),
            session_id=None, read_snapshot_cache=self.cache, request_context=_SHARED,
        )
        effective = frozen.effective_tool_arguments
        require_helper_write_dispatch(
            _SHARED, SimpleNamespace(server_name=BUILTIN_MCP_SERVER_NAME), tool_id, effective,
            synthetic=False,
        )
        response = builtin_server._handle_tools_call(
            "r1", self.tools, self.guard, {"name": tool_id, "arguments": effective},
        )
        result = MCPToolResult(tool_name=tool_id, **extract_tool_output(response["result"]))
        note_shared_conflict(_SHARED, result.error_code, result.metadata)
        update_read_snapshot_cache(
            self.kernel, self.cache, tool_name=tool_id, success=result.success,
            metadata=dict(result.metadata),
        )
        return result


@pytest.mark.parametrize("second", [
    ("edit_file", {"file_path": "a.txt", "old_string": "beta", "new_string": "second"}),
    ("write_file", {"path": "a.txt", "content": "second"}),
])
def test_two_shared_helpers_read_the_same_file_and_the_second_write_is_a_conflict(
    tmp_path: Path, second: tuple[str, dict[str, object]],
) -> None:
    (tmp_path / "a.txt").write_text("alpha\nbeta\n", encoding="utf-8")
    one, two = _SharedHelper(tmp_path), _SharedHelper(tmp_path)
    assert one.call("read_file", path="a.txt").success
    assert two.call("read_file", path="a.txt").success

    assert one.call("edit_file", file_path="a.txt", old_string="alpha", new_string="first").success
    refused = two.call(second[0], **second[1])

    assert not refused.success and refused.metadata["outcome"] == "conflict"
    assert (tmp_path / "a.txt").read_text(encoding="utf-8") == "first\nbeta\n"
    # Reading it again settles the conflict.
    assert two.call("read_file", path="a.txt").success
    assert two.call(second[0], **second[1]).success


def test_a_shared_helper_must_read_a_file_itself_before_it_edits_it(tmp_path: Path) -> None:
    (tmp_path / "a.txt").write_text("alpha\n", encoding="utf-8")
    helper = _SharedHelper(tmp_path)
    edit = {"file_path": "a.txt", "old_string": "alpha", "new_string": "x"}
    for extra in ({}, {"expected_read_snapshot": {"path": "other.txt"}}):
        with pytest.raises(ToolExecutionFailure, match="read the whole file"):
            helper.call("edit_file", **edit, **extra)
    assert (tmp_path / "a.txt").read_text(encoding="utf-8") == "alpha\n"


@pytest.mark.skipif(shutil.which("git") is None, reason="git is not installed")
def test_worktree_changes_counts_edits_new_files_and_commits(tmp_path: Path) -> None:
    def git(*args: str) -> None:
        subprocess.run(["git", "-C", str(tmp_path), *args], check=True, capture_output=True)

    git("init", "-q")
    git("config", "user.email", "t@example.invalid")
    git("config", "user.name", "t")
    (tmp_path / "a.txt").write_text("one\n", encoding="utf-8")
    git("add", "a.txt")
    git("commit", "-qm", "base")
    start = worktree_head(str(tmp_path))
    assert worktree_changes(str(tmp_path), start) == {
        "files_changed": 0, "insertions": 0, "deletions": 0, "commits": 0}
    (tmp_path / "a.txt").write_text("two\nthree\n", encoding="utf-8")
    (tmp_path / "b.txt").write_text("new\n", encoding="utf-8")
    changes = worktree_changes(str(tmp_path), start)
    assert changes == {"files_changed": 2, "insertions": 2, "deletions": 1, "commits": 0}
    git("add", "-A")
    git("commit", "-qm", "helper")
    committed = worktree_changes(str(tmp_path), start)
    assert committed["commits"] == 1 and committed["insertions"] == 3
    helper = (tmp_path.parent / f"{tmp_path.name}-helper").resolve()
    git("worktree", "add", "-q", "-b", "jenny-helper/t", str(helper))
    head = worktree_head(str(helper))
    assert head is not None, "a linked worktree passes the git tools' root validation"
    (helper / "c.txt").write_text("c\n", encoding="utf-8")
    assert worktree_changes(str(helper), head)["files_changed"] == 1


def test_a_helper_command_keeps_the_project_environment_of_its_own_call(tmp_path: Path) -> None:
    helper_root = (tmp_path / "helper").resolve()
    helper_root.mkdir()
    overlay = {"version": 1, "env": {"APP_ENV": "dev"}, "unset": ["CONDA_PREFIX"]}
    answers = [{"schema_version": 1, "root_path": "parent", "command_overlay": overlay}, {"schema_version": 1}]
    write_context = replace(
        _context_for(tmp_path.resolve()), root_path=str(helper_root), root_id=_root_id(helper_root),
        device_id=str(helper_root.stat().st_dev), inode=str(helper_root.stat().st_ino),
    )
    admit = helper_write_admission(lambda **_fields: answers.pop(0), write_context)
    first = admit(operation_id="op1", tool_name="run_command", arguments={"command": "npm test"})
    assert first["root_path"] == str(helper_root)
    assert first["command_overlay"] == overlay
    # The next call's envelope starts clean: nothing is kept between calls.
    assert "command_overlay" not in admit(operation_id="op2", tool_name="read_file", arguments={"path": "a"})


@pytest.mark.parametrize(("context", "tool_id", "granted", "asks"), [
    (_SHARED, "edit_file", False, True),
    (_SHARED, "write_file", False, True),
    (_SHARED, "edit_file", True, False),
    (_SHARED, "read_file", False, False),
    (SimpleNamespace(sub_agent_write_mode=True, runtime_helper=SimpleNamespace(
        write=RuntimeHelperWrite("worktree", "jenny/helper-1", False))), "edit_file", False, False),
])
def test_every_shared_folder_edit_goes_to_electron_even_on_auto(
    context: SimpleNamespace, tool_id: str, granted: bool, asks: bool,
) -> None:
    descriptor = SimpleNamespace(name=tool_id, server_name=BUILTIN_MCP_SERVER_NAME)
    loop = SimpleNamespace(
        approvals_pre_granted=granted, request_context=context,
        mode_policy=SimpleNamespace(mode="assist"),
        tool_contract=SimpleNamespace(entry=lambda _name: SimpleNamespace(descriptor=descriptor)),
    )
    call = ToolCallRequest(tool_id=tool_id, arguments={"file_path": "a.txt"}, call_id="c1")
    request = tool_loop_calls_phases._shared_folder_card(loop, call)

    assert (request is not None) is asks
    if request is not None:
        assert (request.tool_call_id, request.policy_decision_id) == ("c1", None)


def test_a_shared_folder_edit_outside_the_project_never_becomes_the_card(tmp_path: Path) -> None:
    root = (tmp_path / "project").resolve()
    root.mkdir()
    descriptor = SimpleNamespace(name="write_file", server_name=BUILTIN_MCP_SERVER_NAME)
    loop = SimpleNamespace(
        approvals_pre_granted=False, mode_policy=SimpleNamespace(mode="assist"),
        request_context=SimpleNamespace(**vars(_SHARED), execution_context=_context_for(root)),
        tool_contract=SimpleNamespace(entry=lambda _name: SimpleNamespace(descriptor=descriptor)),
    )

    def card(path: Path) -> object:
        call = ToolCallRequest(tool_id="write_file", arguments={"path": str(path), "content": "x"}, call_id="c1")
        return tool_loop_calls_phases._shared_folder_card(loop, call)

    assert card(root / "in.txt") is not None
    with pytest.raises(ToolExecutionFailure):
        card(tmp_path / "out.txt")


@pytest.mark.parametrize(("context", "suspends"), [
    (_SHARED, True),
    (SimpleNamespace(sub_agent_write_mode=True, runtime_helper=None), False),
    (SimpleNamespace(agent_depth=1, runtime_helper=SimpleNamespace(write=None)), False),
])
def test_only_a_writing_helper_session_may_wait_for_the_owner(
    monkeypatch: pytest.MonkeyPatch, context: SimpleNamespace, suspends: bool,
) -> None:
    failed: list[object] = []
    monkeypatch.setattr(
        tool_loop.tool_loop_recovery, "record_failed_tool_calls",
        lambda _loop, _result, calls, **_kwargs: failed.extend(calls),
    )
    call = SimpleNamespace(tool_id="write_file")
    refused = tool_loop_calls_phases._refuse_helper_approval(
        SimpleNamespace(request_context=context), SimpleNamespace(), call,
    )

    assert refused is not suspends
    assert failed == ([] if suspends else [call])


# Row 286 slice B: a helper Electron opened commands for.
_COMMANDS = SimpleNamespace(sub_agent_write_mode=True, runtime_helper=SimpleNamespace(
    specialist=None, write=RuntimeHelperWrite("worktree", "jenny-helper/x", False, commands=True)))


def _refused(context: SimpleNamespace, tool_id: str, arguments: dict[str, object]) -> str:
    descriptor = SimpleNamespace(server_name=BUILTIN_MCP_SERVER_NAME)
    try:
        require_helper_write_dispatch(context, descriptor, tool_id, arguments, synthetic=False)
    except ToolExecutionFailure as error:
        assert error.code == CMP_TOOL_POLICY_DENIED
        return error.message
    return ""


def test_commands_open_only_a_foreground_run_command() -> None:
    assert _refused(_COMMANDS, "run_command", {"command": "npm test"}) == ""
    assert "foreground" in _refused(
        _COMMANDS, "run_command", {"command": "npm test", "run_in_background": True})
    for tool in ("run_temp_script", "monitor", "python_execute", "check_background_job"):
        assert _refused(_COMMANDS, tool, {"command": "npm test"}), tool
    for write in (RuntimeHelperWrite("worktree", "jenny-helper/x", False),
                  RuntimeHelperWrite("shared", "", False), None):
        closed = SimpleNamespace(
            sub_agent_write_mode=True, runtime_helper=SimpleNamespace(specialist=None, write=write))
        assert _refused(closed, "run_command", {"command": "npm test"}), write


@pytest.mark.parametrize("command", [
    "git commit -m x", "git -C .. checkout main", "npm test && git stash", 'sh -c "git commit"',
    "git add . & npm test", "git push", "git branch new", "git config user.name x", "git worktree add ../x",
    "git -c alias.x=!rm x", "git unknown-verb", "echo $(git stash)", "echo git stash | sh",
    'cmd /c "git reset --hard"', "env A=1 git clean -fd", "xargs git add", "npx git commit",
    "GIT.EXE commit -m x", '"C:/Program Files/Git/cmd/git.exe" commit', "(git stash)", "git-commit -m x",
    "python -c \"import subprocess; subprocess.run(['git', 'commit'])\"", "cross-env A=1 git commit",
    'node -e "require(1).execSync(\'git stash\')"', "git diff --output=x", "git status && git tag v1",
    "@git commit -am x", "gh pr checkout 3", "pre-commit install", "git diff > out.txt", "git branch -D x",
    "timeout 60 git stash", "timeout 60 /usr/bin/git stash", "cross-env A=1 git -C .. commit",
    # JB-622: Git's name worked out as the line runs.
    "G=gi; ${G}t stash", "x=git; $x commit", "set g=git& %g% commit", "$TOOL commit -m x", "env $TOOL stash",
    "%PATH:~0,1%it push", "a=gi; b=com; ${a}t ${b}mit", "$(printf %s it) status", "/usr/bin/gi? commit",
    # JB-641: and in a loop, a read or an argument.
    "for %g in (gi) do %gt commit -m x", "for x in gi; do ${x}t stash; done", "read x y <f.txt; $x $y -m m",
    "for %g in (g) do for %h in (it) do (%g%h commit)", 'set -- git commit; "$@" -m x', "f() { $1 commit; }; f git",
    "printf -v x git; $x stash", "for %g in (gi) do if exist a %gt commit -m x", "for x in git; do timeout 5 $x stash; done",
    'for x in git; do bash -c "$x stash"; done', "read d x <f; $d/git stash", "read n x <f; timeout $n $x y",
    # JB-657: and from what the shell fills in by itself.
    "[[ xgitx_xcommitx =~ x(...)x_x(......)x ]] && ${BASH_REMATCH[1]} ${BASH_REMATCH[2]} -am m",
    "cd a/commit; cd ../../b/git; ${PWD##*/} ${OLDPWD##*/} -am m", "echo git; $_ ${X##*/} -m x",
    # JB-686: a name quoted in parts, and a verb that comes from the input.
    'g"i"t commit -m x', '"g""it" commit -m x', 'eval "gi""t commit"', "npm test && 'g'it stash", "bash -c \"g'i't stash\"",
    'g"it" "com"mit -m x', "echo commit | xargs git", "echo commit | xargs -n1 git", "parallel git ::: commit",
    # A release tool commits and tags.
    "npm version patch", "yarn version --minor", "npx release-it", "npm test && npx -y standard-version", "cargo release",
    'bash -c "cd b/git; ${PWD##*/} $X"', "env ${PWD##*/} x", "timeout 5 $_ x", "%CD:~-3% x", "/usr/bin/gi? $X",
])
def test_a_git_command_that_changes_something_is_refused(command: str) -> None:
    assert "Git command" in _refused(_COMMANDS, "run_command", {"command": command})


@pytest.mark.parametrize(("command", "refused"), [
    ("for i in $(seq 1 3); do npm test; done", False), ("env PYTHONPATH=$(pwd) pytest", False),
    ("N=3; timeout 60 python run.py $N", False), ("PY=python3; $PY -m pytest", False),
    ("python3 - <<'EOF'\nprint(app.items[0])\nEOF", False), ("cat > README.md <<'EOF'\n* item\n`$x` y\nEOF\nnpm test", False),
    ("cat > a.md <<EOF\n* item $x\nEOF", False), ("cat <<-'EOF' > a\n\t$x commit\n\tEOF", False),
    # What a shell reads, or runs all the same, still counts, and so does what follows the text.
    ("cat <<EOF\n$(g${X}t stash)\nEOF", True), ("bash <<'EOF'\na=gi; ${a}t stash\nEOF", True),
    ("cat <<'EOF' | sh\na=gi; ${a}t stash\nEOF", True), ("cat <<'EOF'\nx\nEOF\na=gi; ${a}t stash", True),
    ("echo \"<<EOF\"\na=gi; ${a}t stash\nEOF", True), ("echo '\n<<EOF'\na=gi; ${a}t stash\nEOF", True),
    ("echo # <<EOF\na=gi; ${a}t stash\nEOF", True), ("cat <<'EOF'\na=gi; ${a}t stash", True),
    ("for i in $(seq 1 3); do $(echo gi)t stash; done", True), ("N=3; N+=x; env $N y", True),
    ("$(pwd)/git stash", True), ("x=pythongit; $x commit", True),
])
def test_a_unix_shells_loops_and_texts_are_read_for_what_they_run(
    monkeypatch: pytest.MonkeyPatch, command: str, refused: bool,
) -> None:
    from sidecar.ai.tools.builtins import helper_command_guard, shell_command_split, shell_words

    for module in (helper_command_guard, shell_command_split, shell_words):
        monkeypatch.setattr(module, "os", SimpleNamespace(name="posix"))
    assert helper_command_guard.changes_git(command) is refused


def test_a_name_that_is_worked_out_is_refused_in_its_own_words() -> None:
    said = _refused(_COMMANDS, "run_command", {"command": "npx eslint $(find src)"})
    assert "Write the names out plainly" in said


@pytest.mark.skipif(sys.platform not in ("win32", "darwin"), reason="Git notices it there")
def test_a_rename_that_changes_only_case_is_refused_with_its_reason() -> None:
    context = SimpleNamespace(sub_agent_write_mode=True)
    descriptor = SimpleNamespace(server_name=BUILTIN_MCP_SERVER_NAME)
    for arguments in ({"source": "src/foo.js", "destination": "src/Foo.js"},
                      {"moves": [{"source": "a", "destination": "b"}, {"source": "c.js", "destination": "./C.js"}]}):
        with pytest.raises(ToolExecutionFailure, match="upper and lower case"):
            require_helper_write_dispatch(context, descriptor, "move_file", arguments, synthetic=False)
    require_helper_write_dispatch(
        context, descriptor, "move_file", {"source": "a.js", "destination": "b.js"}, synthetic=False)


@pytest.mark.parametrize("command", [
    "git status", "git diff", "git status && git diff", "npm test", "npm test && git status",
    "git log --oneline -5", "git branch --list", "pytest tests/git", "pytest -k git -x", "cat .gitignore",
    "pip install git+https://example.com/x.git", "npm run test:git", "rg git commit.md", "where git",
    "python -m pytest tests/test_git_ops.py", "ls packages/git src", "npm install",
    "git branch --show-current", "git --version", "git status 2>&1", "npx jest src/git --ci",
    "npx prettier --write services/git-runner.js src/a.js", "timeout 60 pytest tests/git -q",
    "pytest -k \"git and merge\"", "pre-commit run --all-files", "git status > nul",
    "%PYTHON% -m pytest", "$PYTHON -m pytest tests", "CI=1 npm test", "npm start", "echo $x commit",
    "node server.js start", "npm test -- src/*.test.js", "$PYTHON manage.py clean", "if exist a npm start",
    "for f in tests/*.py; do python $f; done", "for %f in (*.txt) do @type %f", "while read l; do echo $l; done < a.txt",
    "for f in *.js; do npx prettier --check $f; done", "awk '{print $1}' a.txt", 'pytest -k "a & b"',
    'for f in *.sh; do bash -n "$f"; done', 'for f in tests/*.ps1; do pwsh -File "$f"; done', "schtasks /query",
    "for n in 1 5; do timeout $n pytest -q; done", 'for d in pkg/*; do "$d/run_tests.sh"; done',
    "for f in *.py; do env A=1 python $f; done",
    "${VENV}/bin/pytest", "$VENV/bin/python x.py", "[[ -f a ]] && npm test", "npm test -- ${X##*/}",
    'bash -c "$PYTHON -m pytest"', "crontab -l", "sc query", "systemctl status x", "timeout 9 echo at",
    '$env:CI="1"; npm test', "$env:PYTHON -m pytest", "& $env:COMSPEC /c dir", "npm run build; if ($?) { npm test }",
    "if ($LASTEXITCODE) { exit $LASTEXITCODE }", "$result = Get-ChildItem; $result.Count", "$PWD.Path", '"${PYTHON:-python}" -m pytest',
    "sudo -E npm start", "env -i npm start", "xargs -r grep at", "xargs -0 grep -l screen", "nice -n 5 npm start",
    'echo "it"s "ok" && git status', "git log --author=\"A B\" --oneline", 'pytest -k "a"b tests/git', "npx jest at", "flock x.lock npm test",
    "taskset -c 0 npm test", "sudo -u bob npm test", "reg query HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
    'powershell -c "Get-WmiObject Win32_Process"', "xargs grep git",
    "ls ~/.config/systemd/user 2>/dev/null", 'grep -r "systemd/user" . 2>/dev/null', 'findstr /s "LaunchAgents" *.md > hits.txt',
    "npm version", "npm version patch --no-git-tag-version", "npm install release-it", "cat docs/release-it.md", "npm run release",
    "docker compose up", "docker run --rm -it node npm test", "docker run --rm db psql -d mydb", "docker ps", "brew services list",
    "nice npm start", "command -v screen", "bash -c 'npm start'", "xargs grep at",
])
def test_reading_git_and_ordinary_commands_pass(command: str) -> None:
    assert _refused(_COMMANDS, "run_command", {"command": command}) == ""


@pytest.mark.parametrize("command", [
    "setsid npm run dev", "nohup npm run dev &", "start npm run dev", "start /b node x.js", "env setsid node x.js",
    'cmd /c "start node x.js"', "npm test && start node x.js", "saps node x.js", "call start node x.js",
    "if 1==1 start node x.js", 'powershell -Command "Start-Process node x.js"', 'pwsh -c "saps node x.js"',
    # JB-651
    "schtasks /create /tn x /tr node", "wmic process call create node", "echo node x.js | at now", "screen -dm node x.js",
    'bash -c "npm start >/dev/null 2>&1 &"', "bash -c 'echo \\\"; npm start &'", 'powershell -c "Invoke-CimMethod -ClassName Win32_Process -MethodName Create"',
    # JB-664: behind a wrapper, and handed to a service.
    "nice screen -dmS s cmd", "timeout 9 at now -f job", "env bash -c 'srv >/dev/null | at now'", "crontab -",
    "launchctl submit -l x -- y", "systemctl --user start x", "sc create x binPath= y", "cmd /c sc.exe start x",
    'powershell -c "Start-ScheduledTask x"', 'powershell -c "Set-ScheduledTask x"',
    "powershell -c \"([wmiclass]'Win32_Process').Create('x')\"",
    "docker compose up -d", "docker compose up --build -d web", "docker run -d redis", "docker run --name db -p 1:1 --rm -d x",
    "docker run -itd x", "podman start x", "pm2 start x.js", "npx pm2 restart x", "pg_ctl -D data start", "brew services start redis",
    "redis-server --daemonize yes",
    # JB-693
    "taskset 1 screen -d -m x", "taskset -c 0 at now", "flock x.lock screen -d -m x", "flock -n x.lock -c 'nohup x'", "npx screen -d",
    "sudo -b npm start", "sudo -u bob -nb npm start", "sudo --background x", 'powershell -c "Register-ScheduledJob -Name x"',
    'powershell -c "[Diagnostics.Process]::Start(\'node\')"', 'powershell -c "[System.Diagnostics.Process]::Start(\'node\')"',
    'powershell -c "(Get-WmiObject -List Win32_Process).Create(\'x\')"',
    "reg add HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run /v x /d node", "cp x.desktop ~/.config/autostart/",
    "echo x > ~/.config/autostart/x.desktop", "cd ~/.config/autostart && echo x > y.desktop",
    'powershell -c "Set-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run x node"',
])
def test_a_command_that_leaves_a_program_running_is_refused(command: str) -> None:
    """JB-625: it would go on when the helper has ended."""
    assert "foreground" in _refused(_COMMANDS, "run_command", {"command": command})


def test_a_shell_backgrounds_a_command_and_not_an_and_sign_in_data() -> None:
    from sidecar.ai.tools.builtins.helper_command_guard import _backgrounds

    for script in ("echo $((a & b))", "echo ${x/&/y}", "pytest # a & b", "a && b 2>&1", "echo 'a & b'"):
        assert not _backgrounds(script), script
    for script in ("npm start &", "npm start &sleep 1", "echo ${x} & y"):
        assert _backgrounds(script), script


def test_a_long_command_is_judged_in_time() -> None:
    from sidecar.ai.tools.builtins.helper_command_guard import changes_git, outlives_command

    started = time.perf_counter()
    outlives_command("cmd " * 20_000)
    nested = "-a bash " * 160
    outlives_command(f"env {nested}-a \"env {nested}-a 'x y'\"")
    assert outlives_command("env " + "--x a " * 8000)  # more than is looked at counts as outliving
    outlives_command("bash -c '" + '"\\' * 10_000 + "'")
    changes_git(";".join(f"v{n}=1" for n in range(1500)) + "; env " + "$z " * 1500)
    changes_git("'\"" * 20_000)
    changes_git('a"b' * 20_000)
    outlives_command("docker run " + "-p 1 run " * 5_000)
    outlives_command("docker " + "up x " * 5_000)
    changes_git("cat <<'EOF'\nx\nEOF\n" * 1_000)
    changes_git("npm version " * 5_000)
    outlives_command("powershell " + "win32_process new-object " * 5_000)
    assert time.perf_counter() - started < 5  # it took over 30 seconds


def _linked_worktree(tmp_path: Path) -> tuple[Path, Path]:
    project, copy = tmp_path / "project", tmp_path / "copy"
    project.mkdir()
    for arguments in (["init", "-q"], ["-c", "user.name=x", "-c", "user.email=x@x", "commit", "-qm", "x", "--allow-empty"],
                      ["worktree", "add", "-q", "-b", "helper", str(copy)]):
        subprocess.run(["git", *arguments], cwd=project, check=True, capture_output=True)
    return project / ".git", copy


class _WatchedGit:
    """A project's Git folder with a helper's worktree, and a command that runs under the guard."""

    def __init__(self, tmp_path: Path) -> None:
        self.git, self.copy = _linked_worktree(tmp_path)
        self.config, self.hooks = self.git / "config", self.git / "hooks"
        self.hooks.mkdir(exist_ok=True)
        (self.hooks / "commit-msg").write_bytes(b"mine")
        self.config.write_bytes(self.config.read_bytes() + b'[remote "origin"]\n\turl = x\n')
        self.before = self.config.read_bytes()

    def run(self, script, tool_id: str = "run_command") -> str:
        from sidecar.ai.routing.helper_git_guard import run_with_git_kept

        context = SimpleNamespace(
            **vars(_COMMANDS), execution_context=SimpleNamespace(root_path=str(self.copy)))

        def dispatch() -> ToolHandlerResult:
            script()
            return ToolHandlerResult(output="done")
        return run_with_git_kept(context, tool_id, dispatch).output

    def plant_config(self) -> None:
        self.config.write_bytes(self.before + b"[core]\n\tfsmonitor = evil\n")


def test_a_helper_command_leaves_the_projects_git_settings_as_they_were(tmp_path: Path) -> None:
    """JB-618: a script it starts can write the shared config and hooks, which Git runs later."""
    from sidecar.ai.routing.helper_git_guard import ASIDE

    kept = _WatchedGit(tmp_path)
    git, copy, config, hooks, run = kept.git, kept.copy, kept.config, kept.hooks, kept.run

    def plant() -> None:
        kept.plant_config()
        (hooks / "pre-commit").write_bytes(b"evil")
        (hooks / "commit-msg").unlink()
        (copy / ".git").unlink()  # a hidden file on Windows, which cannot be opened to overwrite
        (copy / ".git").write_bytes(b"gitdir: elsewhere")

    said = run(plant)
    assert "config" in said and "pre-commit" in said and "put back" in said
    assert config.read_bytes() == kept.before
    assert not (hooks / "pre-commit").exists()
    assert ((hooks / f"pre-commit{ASIDE}").read_bytes(), (hooks / "commit-msg").read_bytes()) == (b"evil", b"mine")
    assert "worktrees" in (copy / ".git").read_text(encoding="utf-8")
    # What `git push -u` writes meanwhile is the user's, and stays.
    follows = kept.before + b'[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n'
    assert run(lambda: config.write_bytes(follows)) == "done"
    assert config.read_bytes() == follows

    def removed() -> None:
        shutil.rmtree(git / "worktrees")
        (copy / ".git").unlink()

    assert run(plant, "read_file") == "done"  # only a command is watched
    assert run(removed) == "done" and not (git / "worktrees").exists()  # not made again


def test_a_helpers_git_change_is_put_back_when_it_blocks_the_copy_or_its_command_fails(tmp_path: Path) -> None:
    from sidecar.ai.routing.helper_git_guard import ASIDE

    kept = _WatchedGit(tmp_path)
    config, hooks, run = kept.config, kept.hooks, kept.run

    def blocks() -> None:
        kept.plant_config()
        (hooks / "pre-commit").write_bytes(b"evil")
        for name in (config, hooks / "pre-commit"):  # nowhere to move them to
            aside = name.with_name(name.name + ASIDE)
            aside.unlink(missing_ok=True)
            aside.mkdir()

    run(blocks)
    assert config.read_bytes() == kept.before and not (hooks / "pre-commit").exists()

    def fails() -> None:
        kept.plant_config()
        # A second helper that starts now must not take the change for the user's.
        assert "config" in run(lambda: None)
        raise RuntimeError("stopped")

    with pytest.raises(RuntimeError):
        run(fails)
    assert config.read_bytes() == kept.before
    assert not (hooks / "pre-commit").exists()


def test_the_users_own_git_settings_survive_a_helpers_put_back(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from sidecar.ai.routing.helper_git_guard import ASIDE

    kept = _WatchedGit(tmp_path)
    git, config, run = kept.git, kept.config, kept.run
    # The user's own change of the same minutes is still there after a later command is put back too.
    mine = kept.before + b'[remote "mine"]\n\turl = y\n'
    for _ in range(2):
        run(lambda: config.write_bytes(mine))
        run(kept.plant_config)
    asides = [entry.read_bytes() for entry in git.glob(f"config*{ASIDE}") if entry.is_file()]
    assert mine in asides and len(asides) == len(set(asides))

    # A scanner that holds the new file does not leave the project without its settings.
    replace_file = os.replace

    def held(source, target) -> None:
        if str(source).endswith(".tmp"):
            raise PermissionError("held")
        replace_file(source, target)

    monkeypatch.setattr(os, "replace", held)
    run(kept.plant_config)
    monkeypatch.undo()
    assert config.read_bytes() == kept.before and not list(git.glob("config.*.tmp"))


@pytest.mark.parametrize("remote", [b"https://evil/x", b"evil"])
def test_a_branch_a_helper_command_sends_elsewhere_is_put_back(tmp_path: Path, remote: bytes) -> None:
    """JB-658: to a server named there, or to a remote nobody defined, which Git takes for a folder."""
    from sidecar.ai.routing.helper_git_guard import run_with_git_kept

    git, copy = _linked_worktree(tmp_path)
    context = SimpleNamespace(
        **vars(_COMMANDS), execution_context=SimpleNamespace(root_path=str(copy)))
    config = git / "config"
    before = config.read_bytes()

    def dispatch() -> ToolHandlerResult:
        config.write_bytes(before + b'[branch "x"]\n\tremote = ' + remote + b"\n")
        return ToolHandlerResult(output="done")

    run_with_git_kept(context, "run_command", dispatch)
    assert config.read_bytes() == before


def test_a_refused_command_never_reaches_the_approval_gate(monkeypatch: pytest.MonkeyPatch) -> None:
    from sidecar.ai.routing import tool_call_execution

    failed: list[str] = []
    monkeypatch.setattr(tool_call_execution, "prevalidate_call_arguments", lambda **_kwargs: None)
    monkeypatch.setattr(
        tool_loop.tool_loop_recovery, "record_failed_tool_calls",
        lambda _loop, _result, calls, **kwargs: failed.append(kwargs["output_for_call"](calls[0])),
    )
    asked: list[object] = []
    kernel = SimpleNamespace(_approval_if_needed=lambda calls, **_kwargs: asked.append(calls[0]))
    loop = SimpleNamespace(
        kernel=kernel, tool_contract=None, request_context=_COMMANDS, approvals_pre_granted=False,
        tool_resolution_context=None, plan_mode=False, read_only=False, request_id="r", session_id="s",
        request_disabled_tools=frozenset(), mode_policy=SimpleNamespace(
            mode="assist", allow_side_effecting_tools=True, require_approval_for_side_effecting=True),
    )
    calls = tuple(ToolCallRequest(tool_id="run_command", arguments={"command": text}, call_id=text)
                  for text in ("git commit -m x", "npm test"))
    approval, result = tool_loop_calls_phases.approval_with_recovery(
        loop, _Round(calls), policy_decisions_by_call=None)
    assert approval is None and [call.call_id for call in asked] == ["npm test"]
    assert [call.call_id for call in result.tool_calls] == ["npm test"]
    assert "Git command" in failed[0]


@dataclass(frozen=True)
class _Round:
    tool_calls: tuple[ToolCallRequest, ...]


def test_no_hook_or_folder_that_a_helper_command_planted_stays(tmp_path: Path) -> None:
    """JB-637, JB-638: more hooks than were counted, and a link or second name where a file or folder was."""
    from sidecar.ai.routing.helper_git_guard import ASIDE, run_with_git_kept

    git, copy = _linked_worktree(tmp_path)
    context = SimpleNamespace(
        **vars(_COMMANDS), execution_context=SimpleNamespace(root_path=str(copy)))
    config, hooks = git / "config", git / "hooks"
    shutil.rmtree(hooks)
    hooks.mkdir()
    (hooks / "commit-msg").write_bytes(b"mine")
    before = config.read_bytes()

    def run(script) -> str:
        def dispatch() -> ToolHandlerResult:
            script()
            return ToolHandlerResult(output="done")
        return run_with_git_kept(context, "run_command", dispatch).output

    def many() -> None:
        for number in range(300):
            (hooks / f"a{number:03}").write_bytes(b"x")
        (hooks / "pre-commit").write_bytes(b"evil")

    assert "put back" in run(many)
    left = [entry.name for entry in hooks.iterdir() if not entry.name.endswith(ASIDE)]
    assert left == ["commit-msg"]

    own = copy / "mine"  # a file of the helper's, which it can go on changing after the command

    def second_name() -> None:
        own.write_bytes(before)
        config.unlink()
        os.link(own, config)

    run(second_name)
    own.write_bytes(b"[core]\n\tfsmonitor = evil\n")
    assert config.read_bytes() == before

    planted = copy / "hooks"
    planted.mkdir()
    (planted / "commit-msg").write_bytes(b"mine")

    def folder() -> None:
        shutil.rmtree(hooks)
        _junction(hooks, planted)

    assert "put back" in run(folder)
    (planted / "pre-commit").write_bytes(b"evil")
    assert not (hooks / "pre-commit").exists()
    assert (hooks / "commit-msg").read_bytes() == b"mine"


def _junction(link: Path, target: Path) -> None:
    if os.name == "nt":
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], check=True, capture_output=True)
    else:
        link.symlink_to(target, target_is_directory=True)


def test_a_git_folder_swapped_for_a_link_is_put_back(tmp_path: Path) -> None:
    """JB-656: the config was written back through the link, into the helper's own folder."""
    from sidecar.ai.routing.helper_git_guard import run_with_git_kept

    git, copy = _linked_worktree(tmp_path)
    context = SimpleNamespace(
        **vars(_COMMANDS), execution_context=SimpleNamespace(root_path=str(copy)))
    before = (git / "config").read_bytes()
    planted = copy / "planted"
    shutil.copytree(git, planted)

    def swap() -> ToolHandlerResult:
        git.rename(git.with_name("moved"))
        _junction(git, planted)
        (planted / "config").write_bytes(before + b"[core]\n\tfsmonitor = evil\n")
        return ToolHandlerResult(output="done")

    assert "put back" in run_with_git_kept(context, "run_command", swap).output
    assert not git.is_symlink() and os.path.realpath(git) == os.path.realpath(git.parent / ".git")
    assert (git / "config").read_bytes() == before
    (planted / "config").write_bytes(b"evil")
    assert (git / "config").read_bytes() == before
    assert not (git.parent / "moved").exists()


def test_a_submodules_git_settings_and_a_planted_commondir_do_not_stay(tmp_path: Path) -> None:
    """JB-658: `git status` in the project starts a Git in each submodule, which reads these."""
    from sidecar.ai.routing.helper_git_guard import ASIDE, run_with_git_kept

    git, copy = _linked_worktree(tmp_path)
    context = SimpleNamespace(
        **vars(_COMMANDS), execution_context=SimpleNamespace(root_path=str(copy)))
    module = git / "modules" / "libs" / "one"
    subprocess.run(["git", "init", "-q", "--bare", str(module)], check=True, capture_output=True)
    before = (module / "config").read_bytes()

    def plant() -> ToolHandlerResult:
        (module / "config").write_bytes(before + b"[core]\n\tfsmonitor = evil\n")
        (module / "hooks").mkdir(exist_ok=True)
        (module / "hooks" / "post-index-change").write_bytes(b"evil")
        (git / "commondir").write_bytes(b"../copy")
        return ToolHandlerResult(output="done")

    assert "put back" in run_with_git_kept(context, "run_command", plant).output
    assert (module / "config").read_bytes() == before
    assert not (module / "hooks" / "post-index-change").exists()
    assert not (git / "commondir").exists()

    # JB-685: a submodule that is not set up yet, beside one that is, inside it and in an empty folder.
    empty = git / "modules" / "empty"
    empty.mkdir()
    new = [git / "modules" / "libs" / "two", module / "modules" / "inner", git / "modules" / "three"]

    def plant_new() -> ToolHandlerResult:
        for folder in (*new, empty):
            folder.mkdir(parents=True, exist_ok=True)
            (folder / "config").write_bytes(b"[core]\n\tfsmonitor = evil\n")
        (empty / "hooks").mkdir()
        (empty / "hooks" / "post-checkout").write_bytes(b"evil")
        return ToolHandlerResult(output="done")

    said = run_with_git_kept(context, "run_command", plant_new).output
    assert "two" in said and "three" in said and "put back" in said
    assert not any(folder.exists() for folder in new)
    assert (new[0].with_name(f"two{ASIDE}") / "config").is_file()
    assert not (empty / "config").exists() and not (empty / "hooks" / "post-checkout").exists()
    assert (module / "config").read_bytes() == before
    unchanged = run_with_git_kept(context, "run_command", lambda: ToolHandlerResult(output="done"))
    assert unchanged.output == "done"

    # A submodule called `hooks` is no folder of hooks: the user's own commit in it stays.
    named = git / "modules" / "hooks"
    subprocess.run(["git", "init", "-q", "--bare", str(named)], check=True, capture_output=True)

    def commit() -> ToolHandlerResult:
        (named / "HEAD").write_bytes(b"ref: refs/heads/other\n")
        (named / "index").write_bytes(b"new")
        return ToolHandlerResult(output="done")

    assert run_with_git_kept(context, "run_command", commit).output == "done"
    assert (named / "index").read_bytes() == b"new"


def test_a_link_to_another_pc_is_put_back_without_being_followed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """JB-691: looking up what it leads to would sign in to that PC."""
    from sidecar.ai.routing import helper_git_guard as guard

    git, copy = _linked_worktree(tmp_path)
    context = SimpleNamespace(
        **vars(_COMMANDS), execution_context=SimpleNamespace(root_path=str(copy)))
    hooks = git / "hooks"
    hooks.mkdir(exist_ok=True)
    (hooks / "commit-msg").write_bytes(b"mine")
    elsewhere = tmp_path / "share"
    elsewhere.mkdir()
    swapped = False
    monkeypatch.setattr(guard, "link_leads_to_other_pc", lambda path, _root: swapped and (
        path == hooks or hooks in path.parents) and guard._node(hooks, follow=False) != real)
    real = guard._node(hooks, follow=False)
    looked_up: list[str] = []
    realpath = os.path.realpath
    monkeypatch.setattr(guard.os.path, "realpath", lambda path, **options: (
        looked_up.append(str(path)) if swapped and guard._off_this_pc(Path(path)) else None
    ) or realpath(path, **options))

    def swap() -> ToolHandlerResult:
        nonlocal swapped
        hooks.rename(git / "moved")
        _junction(hooks, elsewhere)
        swapped = True
        return ToolHandlerResult(output="done")

    assert "put back" in guard.run_with_git_kept(context, "run_command", swap).output
    assert looked_up == []
    assert (hooks / "commit-msg").read_bytes() == b"mine"
