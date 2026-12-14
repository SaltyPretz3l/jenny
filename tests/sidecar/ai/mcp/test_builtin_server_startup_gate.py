"""Row 236 W4.3: builtin MCP cold start never waits on journal reconcile or recovery.

# new-test-file: a new surface (the one-shot startup gate); the existing startup tests live
# in tests/sidecar/ai/tools/test_workspace_retention.py, already past 600 lines.

``_build_workspace_guard`` returns at once; ``reconcile_workspace`` and the recovery
maintenance pass run on a daemon thread, and every journal transition for that workspace
from any other thread waits until both finished.
"""

from __future__ import annotations

import threading
from argparse import Namespace
from pathlib import Path

import pytest

from sidecar.ai.mcp import builtin_server_startup
from sidecar.ai.routing.mutation_change_set_lifecycle import MutationChangeSetLifecycle
from sidecar.ai.tools import workspace_retention as retention_module
from sidecar.ai.tools.workspace_mutation_journal_contract import workspace_identity
from sidecar.ai.tools.workspace_mutation_journal_store import WorkspaceMutationJournalStore
from tests._concurrency import join_or_fail

CHANGE_SET_ID = "01990f9a-8c51-7ad2-a8be-41190e0e3601"


def _namespace(workspace: Path, recovery: Path) -> Namespace:
    return Namespace(
        workspace_root=str(workspace),
        pre_change_snapshot_root=None,
        workspace_recovery_root=str(recovery),
    )


def _prepare_write(lifecycle: MutationChangeSetLifecycle, workspace: Path, name: str) -> object:
    return lifecycle.prepare_file_change(
        {
            "_jenny_session_id": "session",
            "_jenny_turn_id": "turn",
            "_jenny_tool_call_id": f"call-{name}",
            "_jenny_change_set_id": CHANGE_SET_ID,
        },
        tool_name="write_file",
        target=workspace / name,
        relative_path=name,
        new_bytes=b"body",
        checkpoint=None,
    )


def test_guard_returns_before_reconcile_and_the_first_journal_write_waits_for_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    release = threading.Event()
    order: list[str] = []
    original_reconcile = WorkspaceMutationJournalStore.reconcile_workspace

    def slow_reconcile(store: WorkspaceMutationJournalStore, root: object) -> object:
        order.append("reconcile-start")
        assert release.wait(10.0)
        result = original_reconcile(store, root)  # type: ignore[arg-type]
        order.append("reconcile-done")
        return result

    monkeypatch.setattr(WorkspaceMutationJournalStore, "reconcile_workspace", slow_reconcile)
    monkeypatch.setattr(
        retention_module, "run_recovery_maintenance",
        lambda _store, _root: order.append("maintenance"),
    )
    built: list[object] = []
    builder = threading.Thread(
        target=lambda: built.append(builtin_server_startup._build_workspace_guard(
            _namespace(workspace, tmp_path / "recovery" / "v1"))),
        daemon=True,
    )
    builder.start()
    try:
        join_or_fail(builder, timeout=5.0, what="guard build while reconcile is blocked")
        guard = built[0]
        writer_done = threading.Event()

        def write() -> None:
            _prepare_write(guard.mutation_journal, workspace, "first.txt")  # type: ignore[attr-defined]
            order.append("journal-write")
            writer_done.set()

        writer = threading.Thread(target=write, daemon=True)
        writer.start()
        assert not writer_done.wait(0.3), "a journal write ran before reconcile finished"
    finally:
        release.set()
    join_or_fail(writer, what="first journal write after reconcile")
    assert order == ["reconcile-start", "reconcile-done", "maintenance", "journal-write"]


def test_a_request_scoped_store_for_the_same_root_also_waits(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    recovery = tmp_path / "recovery" / "v1"
    release = threading.Event()
    monkeypatch.setattr(
        retention_module, "run_recovery_maintenance",
        lambda _store, _root: release.wait(10.0),
    )
    builtin_server_startup._build_workspace_guard(_namespace(workspace, recovery))
    other_store = WorkspaceMutationJournalStore.from_version_root(recovery)
    done = threading.Event()
    writer = threading.Thread(
        target=lambda: (_prepare_write(MutationChangeSetLifecycle(other_store, workspace),
                                       workspace, "scoped.txt"), done.set()),
        daemon=True,
    )
    writer.start()
    try:
        assert not done.wait(0.3), "another store instance skipped the startup gate"
    finally:
        release.set()
    join_or_fail(writer, what="request-scoped journal write")
    assert done.is_set()


def test_reads_and_other_workspaces_never_wait_on_the_gate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    other = tmp_path / "other"
    other.mkdir()
    recovery = tmp_path / "recovery" / "v1"
    release = threading.Event()
    monkeypatch.setattr(
        retention_module, "run_recovery_maintenance",
        lambda _store, _root: release.wait(10.0),
    )
    guard = builtin_server_startup._build_workspace_guard(_namespace(workspace, recovery))
    try:
        store = guard.mutation_journal.store  # type: ignore[union-attr]
        assert store.pinned_recovery_object_ids(workspace_identity(workspace).workspace_id) == (
            frozenset()
        )
        other_lifecycle = MutationChangeSetLifecycle(store, other)
        _prepare_write(other_lifecycle, other, "free.txt")  # a different workspace: no wait
    finally:
        release.set()


def test_a_failing_startup_pass_still_opens_the_gate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()

    def boom(_store: object, _root: object) -> None:
        raise RuntimeError("maintenance broke")

    monkeypatch.setattr(retention_module, "run_recovery_maintenance", boom)
    guard = builtin_server_startup._build_workspace_guard(
        _namespace(workspace, tmp_path / "recovery" / "v1"))
    done = threading.Event()
    writer = threading.Thread(
        target=lambda: (_prepare_write(guard.mutation_journal, workspace, "after.txt"),
                        done.set()),
        daemon=True,
    )
    writer.start()
    join_or_fail(writer, what="journal write after a failed startup pass")
    assert done.is_set()
