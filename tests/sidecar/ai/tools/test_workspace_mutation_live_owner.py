from __future__ import annotations

import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest

from sidecar.ai.mcp.builtin_server import _default_tools, _handle_tools_call
from sidecar.ai.routing.mutation_change_set_lifecycle import (
    MutationChangeSetLifecycle,
    bind_run_context,
    finish_run_change_set,
    inject_tool_attribution,
    release_run_context,
)
from sidecar.ai.routing.router import ToolExecutionOutcome
from sidecar.ai.routing.tool_execution_results import tool_result_message
from sidecar.ai.tools import workspace_mutation_live_owner as live
from sidecar.ai.tools.builtins.filesystem import write_file_tool
from sidecar.ai.tools.models import ToolCallRequest
from sidecar.ai.tools.workspace import WorkspaceGuard
from sidecar.ai.tools.workspace_mutation_journal_contract import workspace_identity
from sidecar.ai.tools.workspace_mutation_journal_store import WorkspaceMutationJournalStore
from sidecar.ai.tools.workspace_restore import preflight_undo, undo_change_set

CHANGE_SET = "01990f9a-8c51-7ad2-a8be-41190e0e1f21"


def _fixture(tmp_path: Path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = WorkspaceMutationJournalStore(tmp_path / "state" / "workspace-recovery")
    lifecycle = MutationChangeSetLifecycle(store, workspace)
    identity = workspace_identity(workspace)
    path = store.live_owner_path(identity.workspace_id, CHANGE_SET)
    return workspace, store, lifecycle, path


def _arguments():
    return {
        "_jenny_session_id": "session",
        "_jenny_turn_id": "turn",
        "_jenny_change_set_id": CHANGE_SET,
        "_jenny_tool_call_id": "first",
    }


def test_lock_is_inert_for_same_turn_and_blocks_recovery(tmp_path: Path):
    workspace, store, lifecycle, path = _fixture(tmp_path)
    live.acquire_live_owner(path, session_id="session", turn_id="turn")
    try:
        live.acquire_live_owner(path, session_id="session", turn_id="turn")
        with pytest.raises(ValueError, match="another live turn"):
            live.acquire_live_owner(path, session_id="session", turn_id="other")
        guard = WorkspaceGuard(str(workspace), mutation_journal=lifecycle)
        write_file_tool(
            {**_arguments(), "file_path": "effect.txt", "file_content": "effect"}, guard
        )
        journal = store.journal_path(workspace_identity(workspace).workspace_id, CHANGE_SET)
        before = journal.read_bytes()
        assert store.reconcile_workspace(workspace) == ()
        assert journal.read_bytes() == before
        with live.recovery_ownership(path) as abandoned:
            assert not abandoned
        # Thread-local filelock contexts must not turn request-thread settlement into a leak.
        with ThreadPoolExecutor(max_workers=1) as pool:
            pool.submit(
                live.release_live_owner, path, session_id="session", turn_id="turn"
            ).result()
        with live.recovery_ownership(path) as abandoned:
            assert abandoned
    finally:
        live.release_live_owner(path, session_id="session", turn_id="turn")


def test_uncertain_ownership_skips_recovery_without_touching_journal(tmp_path: Path, monkeypatch):
    workspace, store, lifecycle, _path = _fixture(tmp_path)
    guard = WorkspaceGuard(str(workspace), mutation_journal=lifecycle)
    write_file_tool({**_arguments(), "file_path": "effect.txt", "file_content": "effect"}, guard)
    journal = store.journal_path(workspace_identity(workspace).workspace_id, CHANGE_SET)
    before = journal.read_bytes()

    def uncertain(_path):
        raise PermissionError("uncertain lock access")

    monkeypatch.setattr(live, "_new_lock", uncertain)
    assert store.reconcile_workspace(workspace) == ()
    assert journal.read_bytes() == before


def test_registry_capacity_fails_closed_without_publishing(tmp_path: Path, monkeypatch):
    _workspace, _store, _lifecycle, path = _fixture(tmp_path)
    monkeypatch.setattr(live, "MAX_LIVE_OWNERS", len(live._OWNERS))
    with pytest.raises(ValueError, match="capacity"):
        live.acquire_live_owner(path, session_id="session", turn_id="turn")
    assert not path.exists()


@pytest.mark.parametrize("cancelled", [False, True])
def test_logical_turn_settlement_releases_lock_after_terminal_durability(tmp_path: Path, cancelled):
    workspace, store, lifecycle, _path = _fixture(tmp_path)
    run = SimpleNamespace(
        session_id="session",
        request_id="turn",
        outcomes=[],
        kernel=SimpleNamespace(
            _config=SimpleNamespace(
                electron_state_root=str(tmp_path / "state"), tools_workspace_root=str(workspace)
            )
        ),
        runtime=SimpleNamespace(cancel_handle=SimpleNamespace(cancelled=cancelled)),
    )
    bind_run_context(run)
    attribution = inject_tool_attribution(
        tool_name="write_file", tool_call_id="first", session_id="session"
    )
    change_set = attribution["_jenny_change_set_id"]
    path = store.live_owner_path(workspace_identity(workspace).workspace_id, change_set)
    guard = WorkspaceGuard(str(workspace), mutation_journal=lifecycle)
    try:
        assert path.exists()
        write_file_tool(
            {
                **attribution,
                "_jenny_session_id": "session",
                "file_path": "effect.txt",
                "file_content": "effect",
            },
            guard,
        )
        finish_run_change_set(run, approval_paused=True, reason="approval_required")
        with live.recovery_ownership(path) as abandoned:
            assert not abandoned
        bind_run_context(run)
        finish_run_change_set(
            run, approval_paused=False, reason="turn_cancelled" if cancelled else "done"
        )
        with live.recovery_ownership(path) as abandoned:
            assert abandoned
        record = store.load(workspace_identity(workspace).workspace_id, change_set).record
        assert record["state"] == ("interrupted" if cancelled else "committed")
        assert record["termination_reason"] == ("turn_cancelled" if cancelled else "turn_completed")
        assert store.reconcile_workspace(workspace) == ()
    finally:
        live.release_live_owner(path, session_id="session", turn_id="turn")


@pytest.mark.parametrize("apply_effect", [False, True])
def test_real_owner_process_death_permits_crash_recovery_and_undo(tmp_path: Path, apply_effect):
    workspace, store, _lifecycle, path = _fixture(tmp_path)
    ready = tmp_path / "ready"
    code = """
import sys, time
from pathlib import Path
from sidecar.ai.tools.workspace_mutation_live_owner import acquire_live_owner
from sidecar.ai.tools.workspace_mutation_journal_store import WorkspaceMutationJournalStore
from sidecar.ai.tools.workspace_mutation_journal_contract import workspace_identity
from sidecar.ai.routing.mutation_change_set_lifecycle import MutationChangeSetLifecycle
root, change_set, apply = Path(sys.argv[1]), sys.argv[2], sys.argv[3] == 'True'
workspace = root / 'workspace'
store = WorkspaceMutationJournalStore(root / 'state' / 'workspace-recovery')
identity = workspace_identity(workspace)
acquire_live_owner(store.live_owner_path(identity.workspace_id, change_set), session_id='session', turn_id='turn')
lifecycle = MutationChangeSetLifecycle(store, workspace)
lifecycle.prepare_file_change({'_jenny_session_id':'session', '_jenny_turn_id':'turn',
    '_jenny_tool_call_id':'first', '_jenny_change_set_id':change_set}, tool_name='write_file',
    target=workspace/'effect.txt', relative_path='effect.txt', new_bytes=b'effect', checkpoint=None)
if apply: (workspace/'effect.txt').write_bytes(b'effect')
(root/'ready').write_text('ready')
time.sleep(60)
"""
    child = subprocess.Popen(
        [sys.executable, "-c", code, str(tmp_path), CHANGE_SET, str(apply_effect)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    try:
        deadline = time.monotonic() + 10
        while not ready.exists() and child.poll() is None and time.monotonic() < deadline:
            time.sleep(0.02)
        assert ready.exists(), (
            child.stderr.read() if child.poll() is not None else "owner did not become ready"
        )
        journal = store.journal_path(workspace_identity(workspace).workspace_id, CHANGE_SET)
        before = journal.read_bytes()
        assert store.reconcile_workspace(workspace) == ()
        assert journal.read_bytes() == before
        child.kill()
        child.wait(timeout=10)
        recovered = store.reconcile_workspace(workspace)[0]
        assert recovered.ok
        assert recovered.record["state"] == "interrupted"
        assert recovered.record["termination_reason"] == "process_recovered"
        assert recovered.record["completed_sequences"] == ([1] if apply_effect else [])
        assert recovered.record["retention"]["protected"]
        assert preflight_undo(store, workspace, CHANGE_SET)["conflicts"] == []
        assert undo_change_set(store, workspace, CHANGE_SET)["status"] == "committed"
        assert not (workspace / "effect.txt").exists()
        with live.recovery_ownership(path) as abandoned:
            assert abandoned
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=10)
        child.stderr.close()


@pytest.mark.parametrize("tool_name", ["write_file", "edit_file", "delete_file", "move_file"])
def test_terminal_journal_rejection_is_no_effects_and_new_turn_remediation_reaches_model(
    tmp_path: Path,
    tool_name: str,
):
    workspace, store, lifecycle, _path = _fixture(tmp_path)
    guard = WorkspaceGuard(str(workspace), mutation_journal=lifecycle)
    first = write_file_tool(
        {**_arguments(), "file_path": "effect.txt", "file_content": "effect"}, guard
    )
    assert lifecycle.finalize(CHANGE_SET).ok
    before = (workspace / "effect.txt").read_bytes()
    inputs = {
        "write_file": {
            "file_path": "effect.txt",
            "file_content": "rejected",
            "expected_read_snapshot": first.metadata["written_snapshot"],
        },
        "edit_file": {"file_path": "effect.txt", "old_string": "effect", "new_string": "rejected"},
        "delete_file": {"path": "effect.txt"},
        "move_file": {"source": "effect.txt", "destination": "moved.txt"},
    }
    response = _handle_tools_call(
        "terminal",
        _default_tools(),
        guard,
        {
            "name": tool_name,
            "arguments": {**_arguments(), "_jenny_tool_call_id": "terminal", **inputs[tool_name]},
        },
    )
    if "error" in response:
        failure = response["error"]["data"]
        output = response["error"]["message"]
        code = failure["code"]
    else:
        failure = response["result"]["metadata"]
        output = response["result"]["content"][0]["text"]
        code = response["result"]["error_code"]
        assert response["result"]["success"] is False
    assert failure["journal_state"] == "mutation_change_set_terminal"
    assert failure["effects"] == "none"
    assert failure["retryable"] is False
    assert (workspace / "effect.txt").read_bytes() == before
    assert (
        store.load(workspace_identity(workspace).workspace_id, CHANGE_SET).record["operation_count"]
        == 1
    )
    outcome = ToolExecutionOutcome(
        tool_name=tool_name,
        output=output,
        success=False,
        metadata=failure,
        error_code=code,
    )
    message = tool_result_message(
        ToolCallRequest(tool_name, {}, "terminal"),
        outcome,
        SimpleNamespace(tool_result_envelope_enabled=True),
    )
    assert "start a new turn" in message["content"]
    assert "Refresh context" not in message["content"]


def test_live_lock_files_do_not_consume_journal_scan_capacity(tmp_path, monkeypatch):
    from sidecar.ai.tools import workspace_mutation_journal_store as stores
    workspace, store, lifecycle, path = _fixture(tmp_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    for index in range(4):
        (path.parent / f"000{index}.live.lock").touch()
    write_file_tool({**_arguments(), "file_path": "effect.txt", "file_content": "effect"},
                    WorkspaceGuard(str(workspace), mutation_journal=lifecycle))
    monkeypatch.setattr(stores, "MAX_SCAN_CHANGE_SETS", 1)
    assert len(store._scan_workspace(workspace_identity(workspace).workspace_id)) == 1


@pytest.mark.parametrize("reason", ["next_step_card", "text"])
def test_multi_worktree_turn_settles_every_workspace(tmp_path: Path, reason):
    from sidecar.ai.routing.turn_boundary import finish_loop_at_next_step

    workspace_a, workspace_b, store, run = _two_workspace_run(tmp_path)
    try:
        change_set = _mutate_in(store, workspace_a, "session", "first", "a.txt")
        _switch(run, workspace_b)
        assert _mutate_in(store, workspace_b, "session", "second", "b.txt") == change_set
        run.runtime = SimpleNamespace(audit=lambda *args, **kwargs: None,
                                      pending_tool_executions=lambda: [])
        run.streamed_event_types = set()
        run.usage_totals = None
        run.thinking_text = ""
        if reason == "next_step_card":
            run.outcomes.append(SimpleNamespace(tool_name="suggest_next_step", success=True))
            result = finish_loop_at_next_step(run, raw_content="Done")
        else:
            result = run._finish_text("Done", reason=reason)
        assert result.response_text == "Done"
        assert run.runtime.completion_reason == reason
        for workspace in (workspace_a, workspace_b):
            _assert_lock_free(store, workspace, change_set)
            _assert_state(store, workspace, change_set, "committed")
    finally:
        release_run_context(run)


def _two_workspace_run(tmp_path: Path, *, session_id="session", turn_id="turn"):
    """Run bound to workspace-a, with a store shared by both workspaces."""
    workspace_a = tmp_path / "workspace-a"
    workspace_b = tmp_path / "workspace-b"
    workspace_a.mkdir()
    workspace_b.mkdir()
    store = WorkspaceMutationJournalStore(tmp_path / "state" / "workspace-recovery")
    from sidecar.ai.routing.tool_loop_run_lifecycle import _RunLifecycleMixin

    class Run(_RunLifecycleMixin, SimpleNamespace):
        pass

    run = Run(
        session_id=session_id,
        request_id=turn_id,
        logical_turn_id=turn_id,
        request_context=SimpleNamespace(
            logical_turn_id=turn_id,
            execution_context=SimpleNamespace(root_path=str(workspace_a)),
        ),
        kernel=SimpleNamespace(
            _config=SimpleNamespace(
                electron_state_root=str(tmp_path / "state"),
                tools_workspace_root=str(workspace_a),
            )
        ),
        outcomes=[],
    )
    bind_run_context(run)
    return workspace_a, workspace_b, store, run


def _mutate_in(store, workspace, session_id, call_id, name):
    attribution = inject_tool_attribution(
        tool_name="write_file", tool_call_id=call_id, session_id=session_id
    )
    write_file_tool(
        {
            **attribution,
            "_jenny_session_id": session_id,
            "file_path": name,
            "file_content": name,
        },
        WorkspaceGuard(str(workspace),
                       mutation_journal=MutationChangeSetLifecycle(store, workspace)),
    )
    return attribution["_jenny_change_set_id"]


def _switch(run, workspace):
    run.request_context.execution_context.root_path = str(workspace)


def _assert_lock_free(store, workspace, change_set, session_id="session", turn_id="turn"):
    path = store.live_owner_path(workspace_identity(workspace).workspace_id, change_set)
    with live.recovery_ownership(path) as abandoned:
        assert abandoned, f"lock leaked for {workspace}"


def _assert_state(store, workspace, change_set, state, session_id="session"):
    record = store.load(workspace_identity(workspace).workspace_id, change_set).record
    assert record["state"] == state
    return record


def test_multi_worktree_a_b_a_settles_each_workspace_once(tmp_path: Path):
    workspace_a, workspace_b, store, run = _two_workspace_run(tmp_path)
    try:
        change_set = _mutate_in(store, workspace_a, "session", "first", "a1.txt")
        _switch(run, workspace_b)
        _mutate_in(store, workspace_b, "session", "second", "b1.txt")
        _switch(run, workspace_a)
        _mutate_in(store, workspace_a, "session", "third", "a2.txt")
        finish_run_change_set(run, approval_paused=False, reason="done")
        for workspace in (workspace_a, workspace_b):
            _assert_lock_free(store, workspace, change_set)
            record = _assert_state(store, workspace, change_set, "committed")
            assert record["session_id"] == "session" and record["turn_id"] == "turn"
        assert _assert_state(store, workspace_a, change_set, "committed")["operation_count"] == 2
        assert _assert_state(store, workspace_b, change_set, "committed")["operation_count"] == 1
    finally:
        release_run_context(run)


def test_switch_without_mutation_releases_orphan_lock(tmp_path: Path):
    """A typed call in B that never journals still leaves a lock; settle releases it."""
    workspace_a, workspace_b, store, run = _two_workspace_run(tmp_path)
    try:
        change_set = _mutate_in(store, workspace_a, "session", "first", "a1.txt")
        _switch(run, workspace_b)
        # Attribution alone acquires B's lock; no mutation follows.
        attribution = inject_tool_attribution(
            tool_name="write_file", tool_call_id="second", session_id="session"
        )
        assert attribution["_jenny_change_set_id"] == change_set
        path_b = store.live_owner_path(workspace_identity(workspace_b).workspace_id, change_set)
        with live.recovery_ownership(path_b) as abandoned:
            assert not abandoned
        finish_run_change_set(run, approval_paused=False, reason="done")
        _assert_lock_free(store, workspace_a, change_set)
        _assert_lock_free(store, workspace_b, change_set)
        _assert_state(store, workspace_a, change_set, "committed")
        assert store.load(workspace_identity(workspace_b).workspace_id, change_set).record is None
    finally:
        release_run_context(run)


def test_multi_worktree_cancellation_interrupts_both_roots(tmp_path: Path):
    workspace_a, workspace_b, store, run = _two_workspace_run(tmp_path)
    run.runtime = SimpleNamespace(cancel_handle=SimpleNamespace(cancelled=True))
    try:
        change_set = _mutate_in(store, workspace_a, "session", "first", "a1.txt")
        _switch(run, workspace_b)
        _mutate_in(store, workspace_b, "session", "second", "b1.txt")
        finish_run_change_set(run, approval_paused=False, reason="turn_cancelled")
        for workspace in (workspace_a, workspace_b):
            _assert_lock_free(store, workspace, change_set)
            record = _assert_state(store, workspace, change_set, "interrupted")
            assert record["termination_reason"] == "turn_cancelled"
    finally:
        release_run_context(run)


def test_multi_worktree_removed_worktree_fails_closed_and_releases(tmp_path: Path):
    workspace_a, workspace_b, store, run = _two_workspace_run(tmp_path)
    try:
        change_set = _mutate_in(store, workspace_a, "session", "first", "a1.txt")
        _switch(run, workspace_b)
        _mutate_in(store, workspace_b, "session", "second", "b1.txt")
        workspace_b_id = workspace_identity(workspace_b).workspace_id
        before_b = store.journal_path(workspace_b_id, change_set).read_bytes()
        _switch(run, workspace_a)
        # B is merged and removed before settlement; A still settles.
        import shutil
        shutil.rmtree(workspace_b)
        finish_run_change_set(run, approval_paused=False, reason="done")
        _assert_lock_free(store, workspace_a, change_set)
        path_b = store.live_owner_path(workspace_b_id, change_set)
        with live.recovery_ownership(path_b) as abandoned:
            assert abandoned, "removed worktree lock leaked"
        _assert_state(store, workspace_a, change_set, "committed")
        # B's journal is untouched: still in_progress, never applied to A.
        assert store.journal_path(workspace_b_id, change_set).read_bytes() == before_b
    finally:
        release_run_context(run)


def test_one_workspace_settlement_failure_still_settles_others(tmp_path: Path, monkeypatch):
    workspace_a, workspace_b, store, run = _two_workspace_run(tmp_path)
    try:
        change_set = _mutate_in(store, workspace_a, "session", "first", "a1.txt")
        _switch(run, workspace_b)
        _mutate_in(store, workspace_b, "session", "second", "b1.txt")
        _switch(run, workspace_a)
        original = MutationChangeSetLifecycle.finalize
        def fail_for_b(self, *args, **kwargs):
            if str(self.workspace_root).endswith("workspace-b"):
                raise OSError("durability failed for B")
            return original(self, *args, **kwargs)
        monkeypatch.setattr(MutationChangeSetLifecycle, "finalize", fail_for_b)
        with pytest.raises(OSError, match="durability failed for B"):
            finish_run_change_set(run, approval_paused=False, reason="done")
        # A settled; B's lock released despite its failure; B's journal untouched.
        _assert_lock_free(store, workspace_a, change_set)
        _assert_lock_free(store, workspace_b, change_set)
        _assert_state(store, workspace_a, change_set, "committed")
        _assert_state(store, workspace_b, change_set, "in_progress")
    finally:
        release_run_context(run)


def test_two_sessions_same_workspace_do_not_cross_settle(tmp_path: Path):
    workspace_a, workspace_b, store, run_one = _two_workspace_run(
        tmp_path, session_id="session-one", turn_id="turn-one")
    try:
        change_one = _mutate_in(store, workspace_a, "session-one", "first", "one.txt")
        _switch(run_one, workspace_b)
        _mutate_in(store, workspace_b, "session-one", "second", "one-b.txt")
        run_two = SimpleNamespace(
            session_id="session-two",
            request_id="turn-two",
            logical_turn_id="turn-two",
            request_context=SimpleNamespace(
                logical_turn_id="turn-two",
                execution_context=SimpleNamespace(root_path=str(workspace_a)),
            ),
            kernel=SimpleNamespace(
                _config=SimpleNamespace(
                    electron_state_root=str(tmp_path / "state"),
                    tools_workspace_root=str(workspace_a),
                )
            ),
            outcomes=[],
        )
        release_run_context(run_one)
        bind_run_context(run_two)
        try:
            change_two = _mutate_in(store, workspace_a, "session-two", "first", "two.txt")
            finish_run_change_set(run_one, approval_paused=False, reason="done")
            # Session one's journals settle; session two's lock and journal stay held.
            _assert_state(store, workspace_a, change_one, "committed")
            _assert_state(store, workspace_b, change_one, "committed")
            path_two = store.live_owner_path(workspace_identity(workspace_a).workspace_id, change_two)
            with live.recovery_ownership(path_two) as abandoned:
                assert not abandoned
            _assert_state(store, workspace_a, change_two, "in_progress")
            finish_run_change_set(run_two, approval_paused=False, reason="done")
            _assert_lock_free(store, workspace_a, change_two)
            _assert_state(store, workspace_a, change_two, "committed")
        finally:
            release_run_context(run_two)
    finally:
        release_run_context(run_one)


def test_repeated_terminal_cleanup_is_idempotent(tmp_path: Path):
    workspace_a, workspace_b, store, run = _two_workspace_run(tmp_path)
    try:
        change_set = _mutate_in(store, workspace_a, "session", "first", "a1.txt")
        _switch(run, workspace_b)
        _mutate_in(store, workspace_b, "session", "second", "b1.txt")
        finish_run_change_set(run, approval_paused=False, reason="done")
        bind_run_context(run)
        finish_run_change_set(run, approval_paused=False, reason="duplicate_finish")
        for workspace in (workspace_a, workspace_b):
            _assert_lock_free(store, workspace, change_set)
            _assert_state(store, workspace, change_set, "committed")
    finally:
        release_run_context(run)


def test_held_owner_paths_returns_every_workspace_sorted(tmp_path: Path):
    workspace_a, workspace_b, store, run = _two_workspace_run(tmp_path)
    try:
        change_set = _mutate_in(store, workspace_a, "session", "first", "a1.txt")
        _switch(run, workspace_b)
        _mutate_in(store, workspace_b, "session", "second", "b1.txt")
        paths = live.held_owner_paths(store.version_root, change_set,
                                      session_id="session", turn_id="turn")
        expected = tuple(sorted(
            (store.live_owner_path(workspace_identity(workspace).workspace_id, change_set)
             for workspace in (workspace_a, workspace_b)),
            key=lambda path: path.parent.parent.name,
        ))
        assert paths == expected
        assert live.held_owner_paths(store.version_root, change_set,
                                     session_id="other", turn_id="turn") == ()
    finally:
        finish_run_change_set(run, approval_paused=False, reason="done")


@pytest.mark.parametrize("held", [True, False])
def test_settlement_refuses_foreign_journal(tmp_path: Path, held):
    """Neither a newly acquired lock nor the fallback can transfer a journal."""
    workspace_a, workspace_b, store, run = _two_workspace_run(tmp_path)
    try:
        change_set = _mutate_in(store, workspace_a, "session", "first", "a1.txt")
        # Release the lock without settling, as a checkpoint handoff would.
        path = store.live_owner_path(workspace_identity(workspace_a).workspace_id, change_set)
        live.release_live_owner(path, session_id="session", turn_id="turn")
        if held:
            live.acquire_live_owner(path, session_id="other-session", turn_id="other-turn")
        foreign = SimpleNamespace(
            session_id="other-session", request_id="other-turn",
            logical_turn_id="other-turn",
            request_context=SimpleNamespace(
                logical_turn_id="other-turn",
                execution_context=SimpleNamespace(root_path=str(workspace_a))),
            kernel=SimpleNamespace(_config=SimpleNamespace(
                electron_state_root=str(tmp_path / "state"),
                tools_workspace_root=str(workspace_a))),
            outcomes=[], _jenny_change_set_id=change_set)
        with pytest.raises(ValueError, match="owner_mismatch"):
            finish_run_change_set(foreign, approval_paused=False, reason="done")
        _assert_lock_free(store, workspace_a, change_set)
        _assert_state(store, workspace_a, change_set, "in_progress")
    finally:
        release_run_context(run)


def test_busy_recovery_logs_only_reason_class(tmp_path, caplog):
    _workspace, _store, _lifecycle, path = _fixture(tmp_path)
    live.acquire_live_owner(path, session_id="session", turn_id="turn")
    try:
        with caplog.at_level("DEBUG", logger=live.__name__):
            with live.recovery_ownership(path) as abandoned:
                assert not abandoned
        record = caplog.records[-1]
        assert record.reason == "Timeout"
        assert str(path) not in record.getMessage()
    finally:
        live.release_live_owner(path, session_id="session", turn_id="turn")
