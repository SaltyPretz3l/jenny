"""Batch 3 / C7 restore review: newest-first trash lookup, the restore byte cap,
one busy scan per Undo, and ancestors created one pinned level at a time."""

from __future__ import annotations

import os
import shutil
from pathlib import Path

import pytest

from sidecar.ai.error_codes import CMP_TOOL_CAP_EXCEEDED
from sidecar.ai.routing.mutation_change_set_lifecycle import MutationChangeSetLifecycle
from sidecar.ai.tools import workspace_reapply as reapply_module
from sidecar.ai.tools import workspace_restore as restore_module
from sidecar.ai.tools import workspace_restore_io as restore_io
from sidecar.ai.tools.builtins import delete_file, filesystem
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace import WorkspaceGuard
from sidecar.ai.tools.workspace_mutation_journal_contract import workspace_identity
from sidecar.ai.tools.workspace_mutation_live_owner import owned_mutation_attribution
from sidecar.ai.tools.workspace_restore import (
    MAX_LISTED_CHANGE_SETS,
    WorkspaceRestoreError,
    restore_trash_entry,
    undo_change_set,
)
from tests.sidecar._platform_skips import make_dir_link
from tests.sidecar.ai.tools.test_workspace_restore import (
    CHANGE_SET_ID,
    OTHER_CHANGE_SET_ID,
    _args,
    _commit,
    _edited_set,
    _setup,
)
from tests.sidecar.ai.tools.test_workspace_restore_fixes import _record


def test_trash_restore_finds_the_newest_set_behind_more_than_the_listing_cap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, guard, store, lifecycle = _setup(tmp_path)
    (root / "deleted.txt").write_text("deleted bytes\n", encoding="utf-8")
    result = delete_file.delete_file_tool(_args("delete", path="deleted.txt"), guard)
    assert result.success
    _commit(lifecycle)
    trash_name = Path(result.metadata["trashed_path"]).parts[2]
    workspace_dir = store.version_root / workspace_identity(root).workspace_id
    # Older UUIDv7 names sort first in an NTFS listing, ahead of the real set.
    for index in range(MAX_LISTED_CHANGE_SETS + 10):
        (workspace_dir / f"00000000-0000-7000-8000-{index:012x}").mkdir()
    loads: list[str] = []
    original_load = store.load
    monkeypatch.setattr(store, "load", lambda ws, cs: loads.append(cs) or original_load(ws, cs))

    receipt = restore_trash_entry(store, root, trash_name)

    assert receipt["restored"] == [{"relative_path": "deleted.txt"}]
    assert (root / "deleted.txt").read_text(encoding="utf-8") == "deleted bytes\n"
    assert loads == [CHANGE_SET_ID], "the newest set matches first and the scan stops there"


def test_restore_copy_refuses_a_file_over_the_cap_before_writing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "workspace"
    root.mkdir()
    (root / "big.bin").write_bytes(b"x" * 17)
    monkeypatch.setattr(restore_io, "MAX_RESTORE_FILE_BYTES", 16)

    with restore_io.bound_workspace(root), pytest.raises(ToolExecutionFailure) as raised:
        restore_io.copy_new(root / "big.bin", root / "copy.bin")

    assert raised.value.code == CMP_TOOL_CAP_EXCEEDED
    assert raised.value.retryable is False
    assert not (root / "copy.bin").exists()


def test_restore_copy_round_trips_a_multi_chunk_file_at_the_cap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "workspace"
    root.mkdir()
    data = os.urandom(3 * 65_536 + 7)
    (root / "source.bin").write_bytes(data)
    monkeypatch.setattr(restore_io, "MAX_RESTORE_FILE_BYTES", len(data))

    with restore_io.bound_workspace(root):
        restore_io.copy_new(root / "source.bin", root / "copy.bin")

    assert (root / "copy.bin").read_bytes() == data


def test_an_oversized_recovery_object_stops_undo_resumably(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, store = _edited_set(tmp_path)
    monkeypatch.setattr(restore_io, "MAX_RESTORE_FILE_BYTES", 1)

    with pytest.raises(WorkspaceRestoreError) as raised:
        undo_change_set(store, root, CHANGE_SET_ID, [])

    assert raised.value.reason == "recovery_object_too_large"
    assert _record(store, root)["restore"]["status"] == "in_progress"
    assert (root / "item.txt").read_text(encoding="utf-8") == "jenny\n"
    monkeypatch.setattr(restore_io, "MAX_RESTORE_FILE_BYTES", 1 << 20)
    assert undo_change_set(store, root, CHANGE_SET_ID, [])["status"] == "committed"
    assert (root / "item.txt").read_text(encoding="utf-8") == "original\n"


def test_undo_reconciles_and_checks_for_other_open_sets_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, store = _edited_set(tmp_path)
    busy_checks: list[str] = []
    reconciles: list[object] = []
    original_check = restore_module._assert_no_other_active_set
    original_reconcile = store.reconcile_workspace

    def counting_check(*args: object) -> None:
        busy_checks.append(str(args[2]))
        original_check(*args)  # type: ignore[arg-type]

    monkeypatch.setattr(restore_module, "_assert_no_other_active_set", counting_check)
    monkeypatch.setattr(store, "reconcile_workspace",
                        lambda workspace: reconciles.append(workspace) or original_reconcile(workspace))

    assert undo_change_set(store, root, CHANGE_SET_ID, [])["status"] == "committed"

    assert busy_checks == [CHANGE_SET_ID]
    assert len(reconciles) == 1


def test_redo_refuses_while_another_change_set_is_in_progress(tmp_path: Path) -> None:
    root, store = _edited_set(tmp_path)
    undo_change_set(store, root, CHANGE_SET_ID, [])
    (root / "item.txt").write_text("jenny\n", encoding="utf-8")  # the Redo safety copy
    guard = WorkspaceGuard(str(root), mutation_journal=MutationChangeSetLifecycle(store, root))
    with owned_mutation_attribution(
        store, root, change_set_id=OTHER_CHANGE_SET_ID,
        session_id="session-restore", turn_id="turn-restore",
    ) as attribution:
        assert filesystem.write_file_tool(
            {**_args("other-write", path="other.txt", content="other\n"), **attribution}, guard,
        ).success
        with pytest.raises(WorkspaceRestoreError) as raised:
            reapply_module.reapply_change_set(store, root, CHANGE_SET_ID)
    assert raised.value.reason == "restore_workspace_busy"
    assert raised.value.details == {"status": "busy"}


def _deleted_deep_set(tmp_path: Path) -> tuple[Path, object]:
    root, guard, store, lifecycle = _setup(tmp_path)
    (root / "deep" / "er").mkdir(parents=True)
    (root / "deep" / "er" / "file.txt").write_bytes(b"restore me\n")
    assert delete_file.delete_file_tool(_args("delete", path="deep/er/file.txt"), guard).success
    _commit(lifecycle)
    shutil.rmtree(root / "deep")  # the user removed the whole folder afterwards
    return root, store


def test_undo_recreates_each_missing_ancestor_through_a_pinned_create(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, store = _deleted_deep_set(tmp_path)
    created: list[Path] = []
    original_create = restore_io._create_pinned

    def recording_create(path: Path, **kwargs: object) -> None:
        created.append(path)
        original_create(path, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(restore_io, "_create_pinned", recording_create)

    undo_change_set(store, root, CHANGE_SET_ID, [])

    assert created[:2] == [root / "deep", root / "deep" / "er"]
    assert (root / "deep" / "er" / "file.txt").read_bytes() == b"restore me\n"


def test_an_ancestor_swapped_before_parents_are_created_creates_nothing_outside(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, store = _deleted_deep_set(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    original_validate = restore_io._validate_parent
    swapped: list[Path] = []

    def validate_then_swap(path: Path) -> None:
        original_validate(path)
        deep = root / "deep"
        if not swapped and (path == deep or deep in path.parents):
            swapped.append(path)  # validation passed; the missing ancestor appears as a link
            make_dir_link(deep, outside)

    monkeypatch.setattr(restore_io, "_validate_parent", validate_then_swap)

    with pytest.raises(WorkspaceRestoreError) as raised:
        undo_change_set(store, root, CHANGE_SET_ID, [])

    assert swapped
    assert raised.value.reason == "restore_path_unsafe"
    assert list(outside.rglob("*")) == []


# ── row 236 W4.3: gzip snapshot objects ─────────────────────────────────────


def _gzip_edited_set(tmp_path: Path) -> tuple[Path, object, bytes]:
    from sidecar.ai.tools.builtins import edit_file

    root, guard, store, lifecycle = _setup(tmp_path)
    original = ("original\n" + "compressible checkpoint text line\n" * 9_000).encode("utf-8")
    (root / "item.txt").write_bytes(original)
    assert edit_file.edit_file_tool(
        _args("edit", file_path="item.txt", old_string="original\n", new_string="jenny\n"),
        guard,
    ).success
    _commit(lifecycle)
    return root, store, original


def _gzip_recovery(store: object, root: Path) -> dict[str, object]:
    operation = _record(store, root)["operations"][0]  # type: ignore[arg-type,index]
    recovery = operation["recovery_objects"][0]
    assert str(recovery["workspace_relative_path"]).endswith(".bak.gz")
    return recovery


def test_undo_restores_a_gzip_snapshot_byte_for_byte(tmp_path: Path) -> None:
    root, store, original = _gzip_edited_set(tmp_path)
    _gzip_recovery(store, root)

    receipt = undo_change_set(store, root, CHANGE_SET_ID, [])

    assert receipt["status"] == "committed"
    assert (root / "item.txt").read_bytes() == original
    assert list(root.glob(".jenny-restore-*")) == []


def test_undo_refuses_a_gzip_object_over_the_decompression_ceiling(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from sidecar.ai.tools import backup_snapshot_codec as codec

    root, store, original = _gzip_edited_set(tmp_path)
    _gzip_recovery(store, root)
    monkeypatch.setattr(codec, "MAX_DECOMPRESSED_BYTES", len(original) - 1)

    with pytest.raises(WorkspaceRestoreError) as raised:
        undo_change_set(store, root, CHANGE_SET_ID, [])

    assert raised.value.reason == "recovery_object_too_large"
    assert raised.value.code == restore_module.RESTORE_ERROR_CODE
    assert (root / "item.txt").read_bytes() != original
    assert list(root.glob(".jenny-restore-*")) == []
    monkeypatch.setattr(codec, "MAX_DECOMPRESSED_BYTES", len(original))
    assert undo_change_set(store, root, CHANGE_SET_ID, [])["status"] == "committed"
    assert (root / "item.txt").read_bytes() == original


def test_undo_fails_closed_on_a_corrupt_gzip_object(tmp_path: Path) -> None:
    import hashlib

    root, store, _original = _gzip_edited_set(tmp_path)
    recovery = _gzip_recovery(store, root)
    corrupt = b"\x1f\x8b\x08\x00" + b"\x00" * 6 + b"not a deflate stream at all"
    (root / str(recovery["workspace_relative_path"])).write_bytes(corrupt)
    record = _record(store, root)
    signature = record["operations"][0]["recovery_objects"][0]["signature"]  # type: ignore[index]
    record["retention"]["reserved_bytes"] += len(corrupt) - signature["byte_size"]  # type: ignore[index]
    signature.update({"byte_size": len(corrupt), "sha256": hashlib.sha256(corrupt).hexdigest()})
    assert store.write_transition(record, workspace_root=root).ok  # type: ignore[attr-defined]
    edited = (root / "item.txt").read_bytes()

    with pytest.raises(WorkspaceRestoreError) as raised:
        undo_change_set(store, root, CHANGE_SET_ID, [])

    assert raised.value.reason == "recovery_object_changed"
    assert raised.value.code == restore_module.RESTORE_ERROR_CODE
    assert (root / "item.txt").read_bytes() == edited
    assert list(root.glob(".jenny-restore-*")) == []


def test_undo_of_a_mixed_plain_and_gzip_history_restores_each(tmp_path: Path) -> None:
    from sidecar.ai.tools.builtins import edit_file

    root, guard, store, lifecycle = _setup(tmp_path)
    large = ("large original\n" + "compressible checkpoint text line\n" * 9_000).encode("utf-8")
    (root / "large.txt").write_bytes(large)
    (root / "small.txt").write_bytes(b"small original\n")
    for name, old in (("large.txt", "large original"), ("small.txt", "small original")):
        assert edit_file.edit_file_tool(
            _args(f"edit-{name}", file_path=name, old_string=old, new_string="edited"), guard,
        ).success
    _commit(lifecycle)
    paths = sorted(
        str(item["recovery_objects"][0]["workspace_relative_path"])
        for item in _record(store, root)["operations"]  # type: ignore[union-attr]
    )
    assert [path.endswith(".bak.gz") for path in paths].count(True) == 1

    assert undo_change_set(store, root, CHANGE_SET_ID, [])["status"] == "committed"

    assert (root / "large.txt").read_bytes() == large
    assert (root / "small.txt").read_bytes() == b"small original\n"


# -- row 236 gate: a large file edited twice in one turn ---------------------------


def _twice_edited_set(tmp_path: Path, filler_lines: int) -> tuple[Path, object, bytes]:
    from sidecar.ai.tools.builtins import edit_file

    root, guard, store, lifecycle = _setup(tmp_path)
    original = ("zero\n" + "compressible checkpoint text line\n" * filler_lines).encode("utf-8")
    (root / "twice.txt").write_bytes(original)
    for call_id, old, new in (("one", "zero", "one"), ("two", "one", "two")):
        assert edit_file.edit_file_tool(
            _args(call_id, file_path="twice.txt", old_string=old, new_string=new), guard
        ).success
    _commit(lifecycle)
    return root, store, original


@pytest.mark.parametrize(("filler_lines", "gzip_count"), [(20, 0), (9_000, 2)])
def test_undo_restores_a_file_the_turn_edited_twice_without_conflict(
    tmp_path: Path, filler_lines: int, gzip_count: int
) -> None:
    root, store, original = _twice_edited_set(tmp_path, filler_lines)
    paths = [
        str(item["recovery_objects"][0]["workspace_relative_path"])
        for item in _record(store, root)["operations"]  # type: ignore[union-attr]
    ]
    assert [path.endswith(".bak.gz") for path in paths].count(True) == gzip_count

    receipt = undo_change_set(store, root, CHANGE_SET_ID, [])

    assert receipt["status"] == "committed"
    assert receipt["skipped"] == []
    assert (root / "twice.txt").read_bytes() == original


def test_a_large_file_changed_after_a_twice_edited_turn_is_still_a_conflict(tmp_path: Path) -> None:
    root, store, _original = _twice_edited_set(tmp_path, 9_000)
    (root / "twice.txt").write_bytes(b"the owner's later edit\n")

    review = restore_module.preflight_undo(store, root, CHANGE_SET_ID)

    assert [item["relative_path"] for item in review["conflicts"]] == ["twice.txt"]
    assert review["conflicts"][0]["reasons"] == ["destination_occupied"]
    decisions = [{"inverse_step_id": item["inverse_step_id"], "outcome": "skip"} for item in review["conflicts"]]
    # The older step conflicts only because the kept file was not undone (A19-F5): one decision covers both.
    assert undo_change_set(store, root, CHANGE_SET_ID, decisions)["status"] == "committed"
    assert (root / "twice.txt").read_bytes() == b"the owner's later edit\n"
