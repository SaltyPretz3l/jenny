from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from sidecar.ai.routing.tool_execution_snapshots import (
    freeze_effective_execution_inputs,
    normalize_snapshot_lookup_path,
    update_read_snapshot_cache,
)
from sidecar.ai.tools.models import ToolCallRequest


def _kernel() -> SimpleNamespace:
    return SimpleNamespace(
        _config=SimpleNamespace(tools_workspace_root=None),
        _mcp_client=None,
    )


def test_move_file_invalidates_source_and_destination_read_snapshots() -> None:
    cache = {
        "source.txt": {"path": "source.txt"},
        "destination.txt": {"path": "destination.txt"},
        "unrelated.txt": {"path": "unrelated.txt"},
    }

    update_read_snapshot_cache(
        _kernel(),
        cache,
        tool_name="move_file",
        success=True,
        metadata={
            "moves": [
                {
                    "source": "source.txt",
                    "destination": "destination.txt",
                    "status": "moved",
                }
            ]
        },
    )

    assert set(cache) == {"unrelated.txt"}


def test_partial_move_file_failure_invalidates_only_completed_moves() -> None:
    cache = {
        "moved.txt": {"path": "moved.txt"},
        "moved-destination.txt": {"path": "moved-destination.txt"},
        "untouched.txt": {"path": "untouched.txt"},
    }

    update_read_snapshot_cache(
        _kernel(),
        cache,
        tool_name="move_file",
        success=False,
        metadata={
            "moves": [
                {
                    "source": "moved.txt",
                    "destination": "moved-destination.txt",
                    "status": "moved",
                },
                {
                    "source": "untouched.txt",
                    "destination": "never-created.txt",
                    "status": "failed",
                },
            ]
        },
    )

    assert set(cache) == {"untouched.txt"}


def test_move_file_receives_session_scope_for_builtin_snapshot_invalidation() -> None:
    frozen = freeze_effective_execution_inputs(
        _kernel(),
        ToolCallRequest(
            tool_id="move_file",
            arguments={"source": "source.txt", "destination": "destination.txt"},
            call_id="call-1",
        ),
        session_id="session-1",
        read_snapshot_cache={},
    )

    assert frozen.effective_tool_arguments["_jenny_session_id"] == "session-1"


def test_model_reserved_execution_scope_keys_are_removed_before_freeze() -> None:
    frozen = freeze_effective_execution_inputs(
        _kernel(),
        ToolCallRequest(
            tool_id="read_file",
            arguments={
                "path": "note.txt",
                "_jenny_execution_context": {"root_path": "forged"},
                "_jenny_operation_id": "forged",
            },
            call_id="call-2",
        ),
        session_id="session-1",
        read_snapshot_cache={},
    )

    assert frozen.visible_tool_arguments == {"path": "note.txt"}
    assert "_jenny_execution_context" not in frozen.effective_tool_arguments
    assert "_jenny_operation_id" not in frozen.effective_tool_arguments


def test_snapshot_paths_use_captured_root_instead_of_mutable_kernel_root(
    tmp_path: Path,
) -> None:
    root_a = (tmp_path / "a").resolve()
    root_b = (tmp_path / "b").resolve()
    kernel = SimpleNamespace(
        _config=SimpleNamespace(tools_workspace_root=str(root_a)),
        _mcp_client=None,
    )

    scoped = normalize_snapshot_lookup_path(
        kernel,
        str(root_b / "note.txt"),
        execution_context=SimpleNamespace(root_path=str(root_b)),
    )
    conversation_only = normalize_snapshot_lookup_path(
        kernel,
        str(root_b / "note.txt"),
        execution_context=SimpleNamespace(root_path=None),
    )

    assert scoped == "note.txt"
    assert conversation_only == (root_b / "note.txt").as_posix()


def test_no_model_written_private_key_survives_freeze_with_or_without_an_execution_context(
) -> None:
    """I9 (team host file tools): every `_jenny_*` value a model writes is dropped at
    the one place a call's arguments are frozen, so it never reaches the worker,
    whether or not the request carries an execution context."""
    forged = {f"_jenny_{name}": "forged" for name in (
        "execution_context", "operation_id", "session_id", "trace_id", "read_only",
        "approved_plan", "live_suggestions", "session_offline_lockdown", "idempotency_key",
        "turn_id", "tool_call_id", "change_set_id", "anything_new")}
    contexts = (None, SimpleNamespace(
        root_path=None, authority_revision="rev", project_id="project_general",
        root_id=None, root_revision=0))
    for context in contexts:
        for tool_id in ("read_file", "write_file", "edit_file", "list_dir", "grep_search"):
            frozen = freeze_effective_execution_inputs(
                _kernel(),
                ToolCallRequest(tool_id=tool_id, arguments={"path": "note.txt", **forged},
                                call_id="call-3"),
                session_id="session-1",
                read_snapshot_cache={},
                execution_context=context,
            )
            visible = frozen.visible_tool_arguments
            assert list(visible.values()) == ["note.txt"], (tool_id, context)
            assert not [key for key in visible if key.startswith("_jenny_")], (tool_id, context)
            assert "forged" not in repr(frozen.effective_tool_arguments), (tool_id, context)


def _shared_context() -> SimpleNamespace:
    write = SimpleNamespace(kind="shared")
    return SimpleNamespace(
        runtime_helper=SimpleNamespace(write=write),
        suggested_changes_context=(
            {"id": "s1", "path": "a.py", "kind": "edit", "old_string": "x"},
        ),
        plan_mode=False,
        read_only=False,
        execution_context=None,
        logical_turn_id="turn-1",
    )


_FORGED = {"path": "a.py", "sha256": "f" * 64}


def _forged_calls() -> tuple[ToolCallRequest, ...]:
    return (
        ToolCallRequest(
            tool_id="edit_file",
            arguments={"file_path": "a.py", "expected_read_snapshot": dict(_FORGED)},
            call_id="c1",
        ),
        ToolCallRequest(tool_id="propose_change", arguments={"path": "a.py"}, call_id="c2"),
    )


def _router_like_kernel() -> SimpleNamespace:
    """The router's own freeze wrapper, which takes no request context."""
    kernel = _kernel()
    kernel._config.max_tokens = 1024
    kernel._engine = SimpleNamespace(get_model_max_output_tokens=lambda: 1024)
    kernel._freeze_effective_execution_inputs = lambda call, **kwargs: (
        freeze_effective_execution_inputs(kernel, call, **kwargs)
    )
    return kernel


def _assert_bound_and_stripped(frozen: tuple) -> None:
    # JB-495: a helper's forged snapshot is gone and the proposal keeps its bounds.
    edit, propose = frozen
    assert "expected_read_snapshot" not in edit.visible_tool_arguments
    assert "expected_read_snapshot" not in edit.effective_tool_arguments
    assert propose.effective_tool_arguments["_jenny_live_suggestions"]["live"][0]["id"] == "s1"


def test_the_approval_pause_freezes_with_the_request_context(monkeypatch) -> None:
    from sidecar.ai.routing import tool_loop, tool_resource_deferral
    from sidecar.ai.routing.tool_loop_calls_phases import _ToolCallRoundMixin

    captured: dict = {}

    def _capture(**kwargs):
        captured.update(kwargs)
        raise RuntimeError("captured")

    monkeypatch.setattr(tool_loop, "build_approval_plan", _capture)
    monkeypatch.setattr(tool_resource_deferral, "_freeze_loop_quota", lambda _loop: "")
    calls = _forged_calls()

    class _Loop(_ToolCallRoundMixin):
        def __getattr__(self, _name):  # state the captured plan never reads
            return None

    loop = _Loop.__new__(_Loop)
    loop.__dict__.update(
        runtime=SimpleNamespace(
            audit=lambda *_a, **_k: None, raise_if_cancelled=lambda: None,
            logical_turn_id="turn-1", wall_clock_deadline=None, tool_call_limit=0,
            remaining_tool_calls=0,
        ),
        kernel=_router_like_kernel(), request_id="r", session_id="session-1",
        request_context=_shared_context(), read_snapshot_cache={}, tool_contract=None,
        plan_mode=False, read_only=False, outcomes=[], latest_user_content="",
        request_messages_hash="h", working_messages=[], streamed_event_types=set(),
        iteration_total=1, tool_statuses=(), tool_payload=[],
    )

    with pytest.raises(RuntimeError, match="captured"):
        loop._calls_approval_round_result(
            SimpleNamespace(tool_call_id="c1", tool_name="edit_file"),
            SimpleNamespace(tool_calls=calls),
            0,
        )

    _assert_bound_and_stripped(captured["frozen_inputs"])


def test_the_resume_check_freezes_with_the_request_context(monkeypatch) -> None:
    from sidecar.runtime import chat_resume, chat_resume_snapshots, chat_resume_validate

    calls = _forged_calls()
    monkeypatch.setattr(
        chat_resume_snapshots,
        "rebuild_approval_resume_read_snapshot_cache",
        lambda *_a, **_k: {},
    )
    monkeypatch.setattr(chat_resume, "_approval_resume_call_window", lambda *_a, **_k: (calls, ()))
    plan = SimpleNamespace(
        session_id="session-1", request_id="r", request_context=_shared_context(),
        outcomes=(), frozen_input_for_call=lambda _call_id: None,
    )

    current, _expected = chat_resume_validate._freeze_live_and_expected_inputs(
        plan, kernel=_router_like_kernel(), tool_contract=None, canonical_session_messages=None
    )

    _assert_bound_and_stripped(current)


def test_a_restored_call_cannot_bind_a_forged_snapshot_in_a_shared_folder() -> None:
    from sidecar.ai.routing.tool_execution_snapshots import resolve_execution_inputs
    from sidecar.ai.routing.tool_restored_inputs import RestoredToolInputError

    seen: list[ToolCallRequest] = []

    def _bind(*, call, **_kwargs):
        seen.append(call)
        raise RestoredToolInputError("restored_tool_input_scope_mismatch")

    with pytest.raises(RestoredToolInputError):
        resolve_execution_inputs(
            _kernel(), _forged_calls()[0], session_id="session-1", logical_turn_id="turn-1",
            read_snapshot_cache={}, tool_contract=None, trusted_plan_artifact_write=False,
            request_context=_shared_context(), execution_context=None,
            restored_inputs=SimpleNamespace(bind_for_attempt=_bind), request_outcomes=(),
        )

    assert seen[0].arguments == {"file_path": "a.py"}


def test_a_restored_proposal_ignores_a_moved_live_suggestion_list() -> None:
    # JB-495: the list is Electron's current state, not part of what the owner approved.
    from sidecar.runtime.decision_restore import frozen_input_changed

    call = _forged_calls()[1]
    before, after = (
        freeze_effective_execution_inputs(
            _kernel(), call, session_id="session-1", read_snapshot_cache={},
            request_context=context,
        )
        for context in (_shared_context(), SimpleNamespace(suggested_changes_context=()))
    )

    assert frozen_input_changed(after, before) is False


def test_the_carried_calls_are_frozen_with_the_request_context() -> None:
    # JB-495: a shared-folder helper's forged snapshot must not be frozen as sent.
    calls = (
        ToolCallRequest(
            tool_id="edit_file",
            arguments={"file_path": "a", "expected_read_snapshot": {"path": "a"}},
            call_id="c2",
        ),
    )
    from sidecar.runtime.approval_round_carry import RoundCarry, run_loop_or_pause_round
    from tests.sidecar.runtime.test_approval_round_carry import _loop_kwargs

    loop = {k: v for k, v in _loop_kwargs(calls).items() if not k.startswith("_")}
    loop["request_context"].runtime_helper = SimpleNamespace(write=SimpleNamespace(kind="shared"))
    seen: list = []

    def _record(call, **_kwargs) -> None:
        seen.append(call)
        raise RuntimeError("frozen")

    loop["kernel"]._freeze_effective_execution_inputs = _record

    with pytest.raises(RuntimeError, match="frozen"):
        run_loop_or_pause_round(
            RoundCarry(calls=calls, approval=SimpleNamespace(tool_call_id="c2")),
            None, None, **loop,
        )

    assert seen[0].arguments == {"file_path": "a"}
