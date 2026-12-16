"""A cut tool result's spill file: who it belongs to, and when it is not written at all."""

from __future__ import annotations

import re
from pathlib import Path
from types import SimpleNamespace

import pytest

from sidecar.ai.config import RuntimeConfig
from sidecar.ai.routing import tool_execution
from sidecar.ai.routing.tool_result_spill import save_cut_result
from sidecar.ai.tools.models import ToolCallRequest
from sidecar.runtime.turn_state import LiveRunModeState, bind_live_run_mode_state

# sha256("sess-fixed-1")[:12]; services/backend/session-delete-purges.js pins the same value.
_FIXED_TAG = "b15212029f75"
_TOOL = "mcp__web__fetch"


def _run_cut_tool(
    monkeypatch: pytest.MonkeyPatch,
    root: Path,
    *,
    session_id: str | None = None,
    request_context: object | None = None,
    tool_id: str = _TOOL,
):
    descriptor = SimpleNamespace(
        name=tool_id, side_effecting=False, input_schema={"type": "object"},
        source_kind="mcp", tool_family="web", server_name="external_mcp",
    )
    result = SimpleNamespace(
        tool_name=tool_id, output="page text\n" * 5_000, success=True, content_type="text",
        ui_payload=None, generated_artifacts=(), error_code=None,
        metadata={}, trusted_attachments=(),
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(tools_workspace_root=str(root)),
        _mcp_client=SimpleNamespace(tool_descriptor=lambda _name: descriptor),
    )
    contract = SimpleNamespace(
        entry=lambda _name: SimpleNamespace(available=True, descriptor=descriptor, reason="")
    )
    monkeypatch.setattr(tool_execution, "_dispatch_tool_call", lambda **_kwargs: result)
    monkeypatch.setattr(tool_execution, "apply_tool_pressure_backoff", lambda **_kwargs: None)
    runtime = (
        SimpleNamespace(
            request_context=request_context,
            raise_if_interrupted=lambda: None,
            remaining_wall_clock_seconds=lambda: None,
            tool_timeout_seconds=lambda configured: configured,
            audit=lambda *_args, **_kwargs: None,
        )
        if request_context is not None
        else None
    )
    call = ToolCallRequest(tool_id=tool_id, arguments={}, call_id="c-spill")
    return tool_execution.execute_tool(
        kernel, call, request_id="req-spill", session_id=session_id,
        read_snapshot_cache={}, tool_contract=contract, runtime=runtime,
    )


def _spill_names(root: Path) -> list[str]:
    folder = root / ".jenny" / "tool-results"
    return sorted(path.name for path in folder.glob("*")) if folder.exists() else []


def test_a_cut_result_in_a_read_only_turn_writes_no_file_and_no_note(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    with bind_live_run_mode_state(LiveRunModeState(read_only=True)):
        outcome = _run_cut_tool(monkeypatch, tmp_path, session_id="sess-fixed-1")

    assert outcome.metadata["router_output_truncated"] is True
    assert _spill_names(tmp_path) == []
    assert "full_result_note" not in outcome.metadata


def test_a_request_marked_read_only_writes_no_file(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    context = SimpleNamespace(plan_mode=False, read_only=True, execution_context=None)
    outcome = _run_cut_tool(monkeypatch, tmp_path, session_id="sess-fixed-1", request_context=context)

    assert outcome.metadata["router_output_truncated"] is True
    assert _spill_names(tmp_path) == []
    assert "full_result_note" not in outcome.metadata


def test_a_cut_result_in_plan_mode_writes_no_file_and_no_note(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    context = SimpleNamespace(plan_mode=True, read_only=False, execution_context=None)
    outcome = _run_cut_tool(monkeypatch, tmp_path, session_id="sess-fixed-1", request_context=context)

    assert outcome.metadata["router_output_truncated"] is True
    assert _spill_names(tmp_path) == []
    assert "full_result_note" not in outcome.metadata


def test_a_normal_turn_still_saves_and_names_the_note(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    context = SimpleNamespace(plan_mode=False, read_only=False, execution_context=None)
    outcome = _run_cut_tool(monkeypatch, tmp_path, session_id="sess-fixed-1", request_context=context)

    (name,) = _spill_names(tmp_path)
    assert outcome.metadata["full_result_note"].endswith(
        f".jenny/tool-results/{name} (read it with read_file)]"
    )


def test_a_spill_made_for_a_chat_carries_the_chats_tag(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _run_cut_tool(monkeypatch, tmp_path, session_id="sess-fixed-1")

    (name,) = _spill_names(tmp_path)
    assert re.fullmatch(rf"{_TOOL}-s{_FIXED_TAG}-[0-9a-f]{{16}}\.txt", name)


def test_a_spill_with_no_session_keeps_the_untagged_name(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _run_cut_tool(monkeypatch, tmp_path, session_id=None)

    (name,) = _spill_names(tmp_path)
    assert re.fullmatch(rf"{_TOOL}-[0-9a-f]{{16}}\.txt", name)


def test_a_long_tool_name_still_gives_a_name_the_pruner_recognises(tmp_path: Path) -> None:
    result = SimpleNamespace(success=True, metadata={}, output="x")
    path = save_cut_result(
        tmp_path, result, "mcp__" + "a" * 60 + "__run", "full text", session_id="sess-fixed-1"
    )

    assert path is not None
    name = Path(path).name
    assert re.fullmatch(r"[a-z0-9_-]{1,40}-[0-9a-f]{16}\.txt", name)
    assert f"-s{_FIXED_TAG}-" in name
