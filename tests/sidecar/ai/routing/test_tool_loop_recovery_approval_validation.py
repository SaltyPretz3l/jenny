from __future__ import annotations

import os
import sys
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_tool_loop import (
    _build_router,
    _StubMCPClient,
    _ToolLoopEngine,
    _ToolPlan,
)

from sidecar.ai.error_codes import (
    CMP_LOOP_TOOL_INPUT_VALIDATION,
    CMP_TOOL_COMMAND_BLOCKED,
    CMP_TOOL_READ_SNAPSHOT_REQUIRED,
)
from sidecar.ai.execution_policy import (
    BUILTIN_MCP_SERVER_NAME,
    ELECTRON_TOOL_BRIDGE_SERVER_NAME,
)
from sidecar.ai.mcp.models import MCPToolDescriptor
from sidecar.ai.routing import tool_call_execution as tool_call_execution_module
from sidecar.ai.routing import tool_dispatch as tool_dispatch_module
from sidecar.ai.tools.builtins import shell_command_split as shell_command_split_module
from sidecar.ai.tools.models import GenerationResult, ToolCallRequest


def test_approval_plan_excludes_schema_invalid_tail_call() -> None:
    descriptor = MCPToolDescriptor(
        name="delete_file",
        description="Delete a file",
        input_schema={
            "type": "object",
            "properties": {"path": {"type": "string"}},
            "required": ["path"],
        },
        side_effecting=True,
        server_name="tools",
    )
    engine = _ToolLoopEngine(
        plans=[
            _ToolPlan(
                result=GenerationResult(
                    content="Deleting.",
                    finish_reason="tool_calls",
                    tool_calls=(
                        ToolCallRequest(
                            tool_id="delete_file",
                            arguments={"path": "old.txt"},
                            call_id="call-delete-valid",
                        ),
                        ToolCallRequest(
                            tool_id="delete_file",
                            arguments={},
                            call_id="call-delete-invalid",
                        ),
                    ),
                )
            )
        ]
    )
    router = _build_router(
        engine=engine,
        mcp_client=_StubMCPClient((descriptor,)),
        extra_snapshot_tools=("delete_file",),
    )

    decision = router.build_chat_decision(
        request_id="req_validate_approval_tail",
        messages=[{"role": "user", "content": "Delete both files."}],
        latest_user_content="Delete both files.",
        mode="assist",
        approvals_pre_granted=False,
    )

    assert decision.approval_request is not None
    assert decision.approval_plan is not None
    assert [call.call_id for call in decision.approval_plan.tool_calls] == [
        "call-delete-valid"
    ]
    assert [outcome.call_id for outcome in decision.tool_results] == ["call-delete-invalid"]
    assert decision.tool_results[0].error_code == CMP_LOOP_TOOL_INPUT_VALIDATION


@pytest.mark.parametrize(("target", "server", "asks"), [
    ("old.txt", BUILTIN_MCP_SERVER_NAME, False),  # there, never read: no answer could let it through
    ("new.txt", BUILTIN_MCP_SERVER_NAME, True),
    ("old.txt", "someone_elses_server", True),
])
def test_an_unread_overwrite_is_refused_before_its_card(
    tmp_path: Path, target: str, server: str, asks: bool
) -> None:
    (tmp_path / "old.txt").write_text("kept\n", encoding="utf-8")
    descriptor = MCPToolDescriptor(
        name="write_file", description="Write", side_effecting=True, server_name=server,
        input_schema={"type": "object", "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
                      "required": ["path", "content"]},
    )
    call = ToolCallRequest(tool_id="write_file", arguments={"path": target, "content": "x"}, call_id="call-write")
    engine = _ToolLoopEngine(plans=[
        _ToolPlan(result=GenerationResult(content="", finish_reason="tool_calls", tool_calls=(call,))),
        _ToolPlan(result=GenerationResult(content="I have to read it first.")),
    ])
    router = _build_router(engine=engine, mcp_client=_StubMCPClient((descriptor,)), extra_snapshot_tools=("write_file",))
    router._config = replace(router._config, tools_workspace_root=str(tmp_path))
    decision = router.build_chat_decision(
        request_id="req_unread", messages=[{"role": "user", "content": "Write it."}],
        latest_user_content="Write it.", mode="assist", approvals_pre_granted=False,
    )
    assert (decision.approval_request is not None) is asks
    if not asks:
        assert [r.error_code for r in decision.tool_results] == [CMP_TOOL_READ_SNAPSHOT_REQUIRED]


@pytest.mark.parametrize(("cached", "earlier"), [
    ("old.txt", None), ("", "read_file"), ("", "delete_file"), ("", "move_file"),
])
def test_a_read_or_removed_file_is_not_refused(tmp_path: Path, cached: str, earlier: str | None) -> None:
    from sidecar.ai.routing.tool_execution_snapshots import refuse_unread_overwrite

    (tmp_path / "old.txt").write_text("kept\n", encoding="utf-8")
    descriptor = SimpleNamespace(server_name=BUILTIN_MCP_SERVER_NAME)
    loop = SimpleNamespace(
        tool_contract=SimpleNamespace(entry=lambda _name: SimpleNamespace(descriptor=descriptor)),
        kernel=SimpleNamespace(_config=SimpleNamespace(tools_workspace_root=str(tmp_path)), _mcp_client=None),
        request_context=None, read_snapshot_cache={cached: {}} if cached else {},
    )
    name = "OLD.txt" if cached and os.name == "nt" else "old.txt"
    call = ToolCallRequest(tool_id="write_file", arguments={"path": name, "content": "x"}, call_id="w")
    before = [ToolCallRequest(tool_id=earlier, arguments={"path": "old.txt"}, call_id="e")] if earlier else []
    refuse_unread_overwrite(loop, call, before)


class _StreamingStubMCPClient(_StubMCPClient):
    """run_command dispatch passes an output-chunk writer; the base stub has none."""

    def execute_tool(self, tool_name, arguments, *, on_output_chunk=None, **kwargs):
        _ = on_output_chunk
        return super().execute_tool(tool_name, arguments, **kwargs)


def _run_command_descriptor(server_name: str) -> MCPToolDescriptor:
    return MCPToolDescriptor(
        name="run_command",
        description="Run a shell command",
        input_schema={
            "type": "object",
            "properties": {"command": {"type": "string"}},
            "required": ["command"],
        },
        side_effecting=True,
        server_name=server_name,
    )


def test_windows_multiline_run_command_is_refused_before_admission_and_dispatch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """HB-013: cmd.exe would run only line one and report exit 0.

    The refusal is a recoverable CMP-TOOL outcome recorded before the approval
    gate, so no runtime operation is admitted, no resource lease is taken, and
    the next workspace tool call in the same turn still dispatches.
    """
    monkeypatch.setattr(shell_command_split_module, "os", SimpleNamespace(name="nt"))
    admitted: list[str] = []
    original_admit = tool_dispatch_module.admit_scoped_tool_call

    def _recording_admit(**kwargs):
        admitted.append(str(kwargs["call"].call_id))
        return original_admit(**kwargs)

    monkeypatch.setattr(tool_dispatch_module, "admit_scoped_tool_call", _recording_admit)
    mcp_client = _StreamingStubMCPClient((_run_command_descriptor(BUILTIN_MCP_SERVER_NAME),))
    engine = _ToolLoopEngine(
        plans=[
            _ToolPlan(
                result=GenerationResult(
                    content="Verifying.",
                    finish_reason="tool_calls",
                    tool_calls=(
                        ToolCallRequest(
                            tool_id="run_command",
                            arguments={
                                "command": "py synth --out run1\npy synth --out run2\n"
                                "python -c \"\nprint('same')\n\"",
                            },
                            call_id="call-multiline",
                        ),
                        ToolCallRequest(
                            tool_id="run_command",
                            arguments={"command": "git status"},
                            call_id="call-single-line",
                        ),
                    ),
                )
            ),
            _ToolPlan(result=GenerationResult(content="Done.", finish_reason="stop")),
        ]
    )
    router = _build_router(
        engine=engine, mcp_client=mcp_client, extra_snapshot_tools=("run_command",),
    )
    router._config = replace(router._config, tools_shell_enabled=True)

    decision = router.build_chat_decision(
        request_id="req_multiline_run_command",
        messages=[{"role": "user", "content": "Verify determinism."}],
        latest_user_content="Verify determinism.",
        mode="assist",
        approvals_pre_granted=True,
    )

    assert [
        (name, arguments["command"]) for name, arguments in mcp_client.executions
    ] == [("run_command", "git status")]
    assert admitted == ["call-single-line"]
    refused = [outcome for outcome in decision.tool_results if outcome.call_id == "call-multiline"]
    assert len(refused) == 1
    assert refused[0].success is False
    assert refused[0].error_code == CMP_TOOL_COMMAND_BLOCKED
    assert "was not executed" in refused[0].output
    assert "first line" in refused[0].output
    assert "run_temp_script" in refused[0].output
    assert refused[0].metadata.get("pre_dispatch_blocked") is True
    # HB-039: a one-line rewrite fixes it, so it is not a permission denial.
    assert refused[0].metadata.get("failure_class") == "bad_arguments"
    assert refused[0].metadata.get("effects") == "none"
    ran = [outcome for outcome in decision.tool_results if outcome.call_id == "call-single-line"]
    assert len(ran) == 1 and ran[0].success is True


@pytest.mark.parametrize(
    ("platform", "server_name", "refused"),
    [
        ("nt", BUILTIN_MCP_SERVER_NAME, True),
        # The desktop sandbox and hosted worker run /bin/sh in Linux: every line runs.
        ("nt", ELECTRON_TOOL_BRIDGE_SERVER_NAME, False),
        ("posix", BUILTIN_MCP_SERVER_NAME, False),
    ],
)
def test_multiline_prevalidation_follows_the_launching_shell(
    monkeypatch: pytest.MonkeyPatch, platform: str, server_name: str, refused: bool,
) -> None:
    monkeypatch.setattr(shell_command_split_module, "os", SimpleNamespace(name=platform))
    router = _build_router(
        engine=_ToolLoopEngine(plans=[]),
        mcp_client=_StubMCPClient((_run_command_descriptor(server_name),)),
    )

    outcome = tool_call_execution_module.prevalidate_call_arguments(
        kernel=router,
        call=ToolCallRequest(
            tool_id="run_command",
            arguments={"command": "echo one\necho two"},
            call_id="call-1",
        ),
        tool_contract=None,
    )

    assert (outcome is not None) is refused
    if refused:
        assert outcome["error_code"] == CMP_TOOL_COMMAND_BLOCKED


@pytest.mark.parametrize(
    "helper_fields",
    [
        {"sub_agent_write_mode": True},
        # Open WebUI 0.13.4 review (2026-12-07): any depth-1 helper, the read-only kind
        # included, parked its round on a card no one saw and handed back a blank report.
        # A read-only helper reaches the gate through an Ask rule or paranoid safety
        # (test_read_only_command_grant.py); the refusal keys on depth alone.
        {"agent_depth": 1, "agent_surface": "sub_agent"},
    ],
    ids=["writing_helper", "depth_one_helper"],
)
def test_a_helper_never_suspends_for_approval(
    tmp_path: Path, helper_fields: dict[str, object]
) -> None:
    """Row 184 W3: the call that would need a card fails, and the helper carries on."""
    import hashlib

    from sidecar.ai.routing.tool_loop_calls_phases import HELPER_APPROVAL_REFUSAL
    from sidecar.runtime.chat_models import ChatRequestContext
    from sidecar.runtime.execution_context import execution_context_from_params

    root = tmp_path.resolve()
    identity = str(root).lower() if os.name == "nt" else str(root)
    worktree_context = execution_context_from_params({"execution_context": {
        "schema_version": 1, "authority_revision": "rev", "project_id": "project_alpha",
        "root_path": str(root), "root_revision": 1, "device_id": None, "inode": None,
        "root_id": "root_" + hashlib.sha256(identity.encode()).hexdigest()[:24],
        "tool_policy_snapshot": {"version": 1}, "knowledge_roots": [],
    }})

    descriptor = MCPToolDescriptor(
        name="delete_file",
        description="Delete a file",
        input_schema={
            "type": "object",
            "properties": {"path": {"type": "string"}},
            "required": ["path"],
        },
        side_effecting=True,
        server_name="tools",
    )
    engine = _ToolLoopEngine(
        plans=[
            _ToolPlan(
                result=GenerationResult(
                    content="Deleting.",
                    finish_reason="tool_calls",
                    tool_calls=(
                        ToolCallRequest(
                            tool_id="delete_file",
                            arguments={"path": "old.txt"},
                            call_id="call-helper-delete",
                        ),
                    ),
                )
            ),
            _ToolPlan(result=GenerationResult(content="I could not delete old.txt.")),
            # A depth-1 helper whose answer is not a structured report retries once.
            _ToolPlan(result=GenerationResult(content="I could not delete old.txt.")),
        ]
    )
    router = _build_router(
        engine=engine,
        mcp_client=_StubMCPClient((descriptor,)),
        extra_snapshot_tools=("delete_file",),
    )
    decision = router.build_chat_decision(
        request_id="req_helper_no_card",
        messages=[{"role": "user", "content": "Delete old.txt."}],
        latest_user_content="Delete old.txt.",
        mode="assist",
        approvals_pre_granted=False,
        request_context=ChatRequestContext(
            request_id="req_helper_no_card",
            trace_id=None,
            session_id=None,
            mode="assist",
            approvals_pre_granted=False,
            execution_context=worktree_context,
            workspace_root_present=True,
            **helper_fields,  # type: ignore[arg-type]
        ),
    )

    assert decision.approval_request is None
    assert [outcome.call_id for outcome in decision.tool_results] == ["call-helper-delete"]
    assert decision.tool_results[0].success is False
    assert HELPER_APPROVAL_REFUSAL in decision.tool_results[0].output
    assert decision.response_text == "I could not delete old.txt."
