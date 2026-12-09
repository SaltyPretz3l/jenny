"""Row 224 C8b: a builtin write's result gains the file's errors from Electron's language servers.

The bridge is driven through its real request path (``execute_electron_tool``) with a recording
writer and a canned reader, so the op name, the per-write call id and the path argument are the
ones Electron's ``__jenny_lsp_file_errors`` handler sees.
"""

from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.config import RuntimeConfig
from sidecar.ai.mcp.models import MCPToolResult
from sidecar.ai.routing import edit_errors
from sidecar.ai.routing.edit_errors import FILE_ERRORS_OP, add_edit_errors
from sidecar.ai.tools.catalog import BUILTIN_MCP_SERVER_NAME
from sidecar.ai.tools.models import ToolCallRequest

BUILTIN = SimpleNamespace(name="edit_file", server_name=BUILTIN_MCP_SERVER_NAME)


def written(path: str = "src/main.c", **metadata: Any) -> MCPToolResult:
    return MCPToolResult(
        "edit_file",
        f"The file {path} has been updated.",
        True,
        metadata={"path": path, "bytes_written": 12, "changed": True, **metadata},
    )


def bridge(answer: Any, *, success: bool = True) -> tuple[SimpleNamespace, list[dict[str, Any]]]:
    """A runtime whose Electron bridge answers ``answer`` (a dict is sent as the op's JSON output)."""
    sent: list[dict[str, Any]] = []

    def reader_factory(expected_id: Any, **_: Any):
        def read(_timeout: float) -> dict[str, Any]:
            output = answer if isinstance(answer, str) else json.dumps(answer)
            return {
                "jsonrpc": "2.0",
                "id": expected_id,
                "result": {
                    "tool_name": FILE_ERRORS_OP,
                    "output": output,
                    "success": success,
                    "content_type": "text",
                    "generated_artifacts": [],
                    "error_code": None if success else "CMP-TOOL-0002",
                    "metadata": {"result_kind": "lsp_file_errors"},
                },
            }

        return read

    runtime = SimpleNamespace(
        electron_tool_writer=sent.append,
        electron_tool_reader=None,
        electron_tool_reader_factory=reader_factory,
        trace_id="trace-1",
        cancel_handle=SimpleNamespace(cancelled=False),
        tool_timeout_seconds=lambda configured: configured,
    )
    return runtime, sent


def run(result: Any, runtime: Any, *, tool: str = "edit_file", descriptor: Any = BUILTIN,
        config: Any = None) -> Any:
    return add_edit_errors(
        result,
        call=ToolCallRequest(tool_id=tool, arguments={}, call_id="call-7"),
        descriptor=descriptor,
        runtime=runtime,
        request_id="req-1",
        session_id="sess-1",
        config=config if config is not None else RuntimeConfig(),
    )


READY = {
    "status": "ready",
    "server": "clangd",
    "errors": [
        {"line": 3, "character": 9, "message": "expected ';' after expression", "code": "expected_semi"},
        {"line": 7, "character": 1, "message": "use of undeclared identifier 'x'"},
    ],
    "errorCount": 2,
    "warningCount": 1,
    "truncated": False,
}


def test_errors_are_listed_under_the_edit_result_and_the_op_gets_the_path_and_a_per_write_id():
    runtime, sent = bridge(READY)
    result = run(written(), runtime)
    assert result.output == (
        "The file src/main.c has been updated.\n\n"
        "clangd found 2 errors in src/main.c after this change:\n"
        "- line 3, column 9: expected ';' after expression [expected_semi]\n"
        "- line 7, column 1: use of undeclared identifier 'x'\n"
        "(1 warning not listed.)"
    )
    assert result.metadata["lsp_diagnostics"] == {
        "status": "ready", "server": "clangd", "errors": 2, "warnings": 1,
    }
    assert result.metadata["path"] == "src/main.c"
    (message,) = sent
    params = message["params"]
    assert message["method"] == "tool.execute_electron"
    assert params["tool_name"] == FILE_ERRORS_OP
    assert params["arguments"] == {"path": "src/main.c"}
    assert params["tool_call_id"] == f"{FILE_ERRORS_OP}:call-7"
    assert params["request_id"] == "req-1"


def test_no_errors_says_so_and_more_than_listed_says_how_many_more():
    runtime, _ = bridge({"status": "ready", "server": "rust-analyzer", "errors": [], "errorCount": 0,
                         "warningCount": 2})
    assert run(written("src/lib.rs"), runtime).output.endswith(
        "\n\nrust-analyzer: no errors in src/lib.rs. (2 warnings not listed.)"
    )
    many = [{"line": i + 1, "character": 1, "message": f"e{i}"} for i in range(10)]
    runtime, _ = bridge({"status": "ready", "server": "pyright", "errors": many, "errorCount": 13})
    output = run(written("a.py"), runtime).output
    assert "pyright found 13 errors in a.py after this change:" in output
    assert output.count("\n- line ") == 10
    assert output.endswith("\n- and 3 more errors")


@pytest.mark.parametrize(
    "status", ["not_checked", "starting", "editor_unsaved", "needs_trust", "servers_busy", "too_large"]
)
def test_any_other_answer_leaves_the_text_and_records_the_status(status):
    runtime, _ = bridge({"status": status, "server": "clangd"})
    original = written()
    result = run(original, runtime)
    assert result.output == original.output
    assert result.metadata["lsp_diagnostics"] == {"status": status, "server": "clangd"}


@pytest.mark.parametrize(
    ("answer", "success", "expected"),
    [
        ({"status": "ready"}, False, "unavailable"),  # Electron refused the op (sandbox, hosted)
        ("not json", True, "failed"),
        ("[1, 2]", True, "failed"),
    ],
)
def test_a_refusal_or_a_bad_answer_never_changes_the_write(answer, success, expected):
    runtime, _ = bridge(answer, success=success)
    original = written()
    result = run(original, runtime)
    assert result.output == original.output
    assert result.metadata["lsp_diagnostics"] == {"status": expected}


def test_a_bridge_that_raises_leaves_the_write_as_it_was(monkeypatch):
    runtime, _ = bridge(READY)

    def boom(_request):
        raise TimeoutError("late")

    monkeypatch.setattr(edit_errors, "execute_electron_tool", boom)
    original = written()
    result = run(original, runtime)
    assert result.output == original.output
    assert result.metadata["lsp_diagnostics"] == {"status": "failed"}


def test_server_text_is_kept_on_one_clipped_line():
    long = "first line\n\tsecond " + "x" * 400
    runtime, _ = bridge({"status": "ready", "server": "clangd\nlabel", "errorCount": 1,
                         "errors": [{"line": 1, "character": 2, "message": long, "code": "c\nd"}]})
    output = run(written(), runtime).output
    error_line = output.splitlines()[-1]
    assert error_line.startswith("- line 1, column 2: first line second x")
    assert len(error_line) < 260
    assert error_line.endswith("... [c d]")
    assert "clangd label found 1 error" in output


@pytest.mark.parametrize(
    ("result", "tool", "descriptor"),
    [
        (written(changed=False), "edit_file", BUILTIN),
        (written(bytes_written=0), "edit_file", BUILTIN),
        (written(bytes_written=True), "edit_file", BUILTIN),
        (MCPToolResult("edit_file", "failed", False, metadata={"path": "a.c", "bytes_written": 3}),
         "edit_file", BUILTIN),
        (MCPToolResult("edit_file", "done", True, metadata={"bytes_written": 3}), "edit_file", BUILTIN),
        (written(), "read_file", BUILTIN),
        (written(), "edit_file", SimpleNamespace(server_name="someone_elses_mcp")),
    ],
)
def test_only_a_successful_changing_builtin_write_is_asked_about(result, tool, descriptor):
    runtime, sent = bridge(READY)
    assert run(result, runtime, tool=tool, descriptor=descriptor) is result
    assert sent == []


def test_nothing_is_asked_without_a_bridge_with_the_flag_off_on_a_team_host_or_after_a_cancel():
    plain = written()
    assert run(plain, SimpleNamespace(electron_tool_writer=None)) is plain
    runtime, sent = bridge(READY)
    off = RuntimeConfig(feature_flags={"lsp_edit_diagnostics": False})
    assert run(plain, runtime, config=off) is plain
    assert run(plain, runtime, config=RuntimeConfig(host_mode="server")) is plain
    runtime.cancel_handle.cancelled = True
    assert run(plain, runtime) is plain
    assert sent == []


def test_the_router_adds_the_errors_to_a_dispatched_builtin_write(monkeypatch):
    """tool_execution.execute_tool runs the hook on the dispatched result, before it is bounded."""
    from sidecar.ai.routing import tool_execution

    seen: list[dict[str, Any]] = []

    def fake_hook(result, **context):
        seen.append(context)
        return MCPToolResult(result.tool_name, result.output + " [errors]", True, metadata=result.metadata)

    monkeypatch.setattr(tool_execution._edit_errors, "add_edit_errors", fake_hook)
    descriptor = SimpleNamespace(
        name="read_file", side_effecting=False, server_name="tools", source_kind="mcp",
        tool_family="filesystem", input_schema={"type": "object", "properties": {"path": {"type": "string"}}},
    )

    class Client:
        def tool_descriptor(self, name):
            return descriptor if name == "read_file" else None

        def execute_tool(self, tool_id, arguments, **_):
            return MCPToolResult(tool_id, "body", True, metadata={"path": "README.md"})

    class Contract:
        def entry(self, name):
            return SimpleNamespace(available=True, descriptor=descriptor, reason="") if name == "read_file" else None

    config = RuntimeConfig()
    kernel = SimpleNamespace(_config=config, _mcp_client=Client(), _monitor_manager=None)
    outcome = tool_execution.execute_tool(
        kernel,
        ToolCallRequest(tool_id="read_file", arguments={"path": "README.md"}, call_id="c1"),
        request_id="req-1",
        session_id="sess-1",
        read_snapshot_cache={},
        tool_contract=Contract(),
        runtime=None,
    )
    assert outcome.output == "body [errors]"
    (context,) = seen
    assert context["request_id"] == "req-1"
    assert context["session_id"] == "sess-1"
    assert context["config"] is config
    assert context["call"].call_id == "c1"
