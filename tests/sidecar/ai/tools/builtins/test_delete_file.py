from __future__ import annotations

import os
from dataclasses import replace
from pathlib import Path

import pytest

from sidecar.ai.error_codes import (
    CMP_TOOL_INVALID_PATH,
    CMP_TOOL_IO_FAILED,
    CMP_TOOL_OUTSIDE_WORKSPACE,
)
from sidecar.ai.tools.builtins import delete_file as delete_module
from sidecar.ai.tools.builtins import edit_file as edit_module
from sidecar.ai.tools.builtins import filesystem as filesystem_module
from sidecar.ai.tools.builtins import move_file as move_module
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.registry import build_default_registry, build_tool_bindings
from sidecar.ai.tools.workspace import WorkspaceGuard
from sidecar.ai.tools.workspace_store import GuardedWorkspaceStore
from tests.sidecar._platform_skips import make_dir_link, requires_file_symlinks, windows_only


def _guard(tmp_path: Path) -> WorkspaceGuard:
    return WorkspaceGuard(str(tmp_path))


@pytest.fixture(autouse=True)
def _reset_filesystem_config() -> None:
    filesystem_module.configure_filesystem_tools(None)
    yield
    filesystem_module.configure_filesystem_tools(None)


def test_delete_file_moves_target_to_trash_and_is_reversible(tmp_path: Path) -> None:
    target = tmp_path / "notes.txt"
    target.write_text("hello\n", encoding="utf-8")

    result = delete_module.delete_file_tool({"path": "notes.txt"}, _guard(tmp_path))

    assert result.success is True
    assert not target.exists()
    assert result.metadata["kind"] == "file"
    trashed = tmp_path / Path(result.metadata["trashed_path"])
    assert trashed.is_file()
    assert trashed.read_text(encoding="utf-8") == "hello\n"
    assert ".jenny/trash" in str(result.metadata["trashed_path"]).replace("\\", "/")

    # Reversible: moving it back from trash restores the original.
    trashed.replace(target)
    assert target.read_text(encoding="utf-8") == "hello\n"


def test_delete_file_accepts_file_path_alias(tmp_path: Path) -> None:
    (tmp_path / "x.txt").write_text("x\n", encoding="utf-8")

    result = delete_module.delete_file_tool({"file_path": "x.txt"}, _guard(tmp_path))

    assert result.success is True
    assert not (tmp_path / "x.txt").exists()


def test_delete_file_refuses_directory_without_recursive(tmp_path: Path) -> None:
    (tmp_path / "pkg").mkdir()
    (tmp_path / "pkg" / "a.txt").write_text("a\n", encoding="utf-8")

    result = delete_module.delete_file_tool({"path": "pkg"}, _guard(tmp_path))

    assert result.success is False
    assert "recursive" in result.output.lower()
    assert (tmp_path / "pkg").is_dir()


def test_delete_file_deletes_directory_with_recursive(tmp_path: Path) -> None:
    (tmp_path / "pkg").mkdir()
    (tmp_path / "pkg" / "a.txt").write_text("a\n", encoding="utf-8")

    result = delete_module.delete_file_tool(
        {"path": "pkg", "recursive": True}, _guard(tmp_path)
    )

    assert result.success is True
    assert not (tmp_path / "pkg").exists()
    assert result.metadata["kind"] == "directory"
    trashed = tmp_path / Path(result.metadata["trashed_path"])
    assert (trashed / "a.txt").read_text(encoding="utf-8") == "a\n"


def test_delete_file_allows_directory_child_churn_before_revalidation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = tmp_path / "pkg"
    source.mkdir()
    (source / "original.txt").write_text("original\n", encoding="utf-8")

    def _add_child_before_move(
        _store: GuardedWorkspaceStore,
        _destination: object,
    ) -> None:
        if source.exists():
            (source / "late.txt").write_text("late\n", encoding="utf-8")

    monkeypatch.setattr(
        GuardedWorkspaceStore,
        "_before_operation",
        _add_child_before_move,
    )

    result = delete_module.delete_file_tool(
        {"path": "pkg", "recursive": True},
        _guard(tmp_path),
    )

    assert result.success is True
    trashed = tmp_path / Path(str(result.metadata["trashed_path"]))
    assert (trashed / "original.txt").read_text(encoding="utf-8") == "original\n"
    assert (trashed / "late.txt").read_text(encoding="utf-8") == "late\n"


@requires_file_symlinks()
def test_delete_file_moves_same_root_symlink_object_not_target(tmp_path: Path) -> None:
    target = tmp_path / "important.txt"
    target.write_text("keep\n", encoding="utf-8")
    link = tmp_path / "alias.txt"
    os.symlink(target, link)

    result = delete_module.delete_file_tool({"path": "alias.txt"}, _guard(tmp_path))

    assert result.success is True
    assert target.read_text(encoding="utf-8") == "keep\n"
    assert not link.is_symlink()
    trashed = tmp_path / Path(str(result.metadata["trashed_path"]))
    assert trashed.is_symlink()
    assert trashed.resolve(strict=True) == target.resolve(strict=True)


@requires_file_symlinks()
def test_delete_file_moves_broken_symlink_object(tmp_path: Path) -> None:
    missing_target = tmp_path / "missing.txt"
    link = tmp_path / "broken.txt"
    os.symlink(missing_target, link)

    result = delete_module.delete_file_tool({"path": "broken.txt"}, _guard(tmp_path))

    assert result.success is True
    assert not link.is_symlink()
    trashed = tmp_path / Path(str(result.metadata["trashed_path"]))
    assert trashed.is_symlink()
    assert not trashed.exists()


@requires_file_symlinks()
def test_delete_file_moves_outside_target_link_without_touching_target(tmp_path: Path) -> None:
    outside = tmp_path.parent / f"{tmp_path.name}-outside-target.txt"
    outside.write_text("outside\n", encoding="utf-8")
    link = tmp_path / "outside-alias.txt"
    try:
        os.symlink(outside, link)

        result = delete_module.delete_file_tool(
            {"path": "outside-alias.txt"}, _guard(tmp_path)
        )

        assert result.success is True
        assert outside.read_text(encoding="utf-8") == "outside\n"
        assert not link.is_symlink()
        trashed = tmp_path / Path(str(result.metadata["trashed_path"]))
        assert trashed.is_symlink()
    finally:
        outside.unlink(missing_ok=True)


@pytest.mark.parametrize(
    "reserved_path",
    [
        ".JENNY/backups",
        ".Jenny/trash",
        ".jenny",
        r".jenny\backups",
        ".jenny./backups",
        ".jenny /trash",
        ".jenny. ",
        ".jenny:stream",
    ],
    ids=[
        "uppercase-backups",
        "mixed-case-trash",
        "store-root",
        "backslash",
        "trailing-dot",
        "trailing-space",
        "trailing-dot-space-root",
        "stream-suffix",
    ],
)
def test_delete_file_refuses_jenny_directory_in_any_spelling(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    reserved_path: str,
) -> None:
    target = tmp_path / "reserved-target"
    target.mkdir()
    leaf = delete_module.resolve_workspace_leaf(tmp_path, "reserved-target")
    monkeypatch.setattr(
        delete_module,
        "resolve_workspace_leaf",
        lambda _root, _path: replace(leaf, relative_path=reserved_path),
    )

    result = delete_module.delete_file_tool(
        {"path": reserved_path, "recursive": True}, _guard(tmp_path)
    )

    assert result.success is False
    assert "the .jenny directory holds Jenny's backups and trash" in result.output
    assert target.exists()


def test_delete_file_jenny_refusal_precedes_store_destination_resolution(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    target = tmp_path / ".JENNY" / "backups"
    target.mkdir(parents=True)

    def _fail_if_reached(*_args: object, **_kwargs: object) -> object:
        raise AssertionError("store destination resolver must not be called")

    monkeypatch.setattr(GuardedWorkspaceStore, "resolve", _fail_if_reached)

    result = delete_module.delete_file_tool(
        {"path": ".JENNY/backups", "recursive": True}, _guard(tmp_path)
    )

    assert result.success is False
    assert "the .jenny directory holds Jenny's backups and trash" in result.output
    assert target.exists()


def test_delete_file_allows_jenny_prefix_sibling(tmp_path: Path) -> None:
    target = tmp_path / ".jennyx" / "file.txt"
    target.parent.mkdir()
    target.write_text("delete me\n", encoding="utf-8")

    result = delete_module.delete_file_tool(
        {"path": ".jennyx/file.txt"}, _guard(tmp_path)
    )

    assert result.success is True
    assert not target.exists()


def test_delete_file_reports_missing_path(tmp_path: Path) -> None:
    with pytest.raises(ToolExecutionFailure) as excinfo:
        delete_module.delete_file_tool({"path": "nope.txt"}, _guard(tmp_path))
    assert excinfo.value.code == CMP_TOOL_INVALID_PATH


def test_delete_file_rejects_path_outside_workspace(tmp_path: Path) -> None:
    outside = tmp_path.parent / f"{tmp_path.name}_outside.txt"
    outside.write_text("secret\n", encoding="utf-8")
    try:
        with pytest.raises(ToolExecutionFailure) as excinfo:
            delete_module.delete_file_tool(
                {"path": f"../{outside.name}"}, _guard(tmp_path)
            )
        assert excinfo.value.code == CMP_TOOL_OUTSIDE_WORKSPACE
        assert outside.read_text(encoding="utf-8") == "secret\n"
    finally:
        outside.unlink(missing_ok=True)


def test_delete_file_requires_non_empty_path(tmp_path: Path) -> None:
    with pytest.raises(ToolExecutionFailure) as excinfo:
        delete_module.delete_file_tool({"path": "   "}, _guard(tmp_path))
    assert excinfo.value.code == CMP_TOOL_INVALID_PATH


def test_delete_file_reports_guarded_store_refusal_without_moving_source(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "notes.txt"
    target.write_text("hello\n", encoding="utf-8")

    def _fail(*_args: object, **_kwargs: object) -> object:
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message="workspace store parent changed before use",
            retryable=True,
        )

    # WIDE-044: delete_file builds its store via workspace.internal_store()
    # now, so the patch targets the class where it is defined.
    monkeypatch.setattr(
        GuardedWorkspaceStore,
        "move_workspace_leaf_atomic",
        _fail,
    )

    result = delete_module.delete_file_tool({"path": "notes.txt"}, _guard(tmp_path))

    assert result.success is False
    assert target.exists()
    assert target.read_text(encoding="utf-8") == "hello\n"


@windows_only("junctioned .jenny root quarantine")
def test_delete_file_quarantines_junctioned_jenny_root(tmp_path: Path) -> None:
    target = tmp_path / "notes.txt"
    target.write_text("hello\n", encoding="utf-8")
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()

    make_dir_link(tmp_path / ".jenny", elsewhere)
    result = delete_module.delete_file_tool({"path": "notes.txt"}, _guard(tmp_path))

    assert result.success is True
    assert not target.exists()
    assert list(elsewhere.iterdir()) == []
    quarantine = tmp_path / ".jenny" / "quarantine"
    assert quarantine.is_dir()
    assert any(entry.name.startswith("layout-jenny") for entry in quarantine.iterdir())


@windows_only("directory junction object")
def test_delete_file_moves_directory_junction_object_not_target(tmp_path: Path) -> None:
    target = tmp_path / "important-dir"
    target.mkdir()
    sentinel = target / "keep.txt"
    sentinel.write_text("keep", encoding="utf-8")
    junction = tmp_path / "alias-dir"
    make_dir_link(junction, target)

    result = delete_module.delete_file_tool({"path": "alias-dir"}, _guard(tmp_path))

    assert result.success is True
    assert sentinel.read_text(encoding="utf-8") == "keep"
    assert not junction.exists()
    trashed = tmp_path / Path(str(result.metadata["trashed_path"]))
    assert trashed.is_dir()
    assert (trashed / "keep.txt").read_text(encoding="utf-8") == "keep"
    os.rmdir(trashed)


def test_delete_file_bound_by_default_and_gated_by_flag() -> None:
    assert "delete_file" in build_tool_bindings(config=None)
    assert "delete_file" not in build_tool_bindings(
        config={"tools_delete_file_enabled": False}
    )


def test_delete_file_present_in_default_registry() -> None:
    # Confirms the manifest entry and the handler binding agree by name.
    assert "delete_file" in build_default_registry(config=None)


def test_delete_file_allows_file_inside_scratch(tmp_path: Path) -> None:
    target = tmp_path / ".jenny" / "scratch" / "temp.txt"
    target.parent.mkdir(parents=True)
    target.write_text("scratch\n", encoding="utf-8")

    result = delete_module.delete_file_tool({"path": ".jenny/scratch/temp.txt"}, _guard(tmp_path))

    assert result.success is True
    assert not target.exists()


def test_delete_file_refusal_hints_at_scratch(tmp_path: Path) -> None:
    target = tmp_path / ".jenny" / "backups" / "keep.txt"
    target.parent.mkdir(parents=True)
    target.write_text("keep\n", encoding="utf-8")

    result = delete_module.delete_file_tool({"path": ".jenny/backups/keep.txt"}, _guard(tmp_path))

    assert result.success is False
    assert ".jenny/scratch/" in result.output
    assert target.exists()


@windows_only("junctioned .jenny/scratch refusal")
def test_scratch_junction_is_refused_for_write_and_delete(tmp_path: Path) -> None:
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    victim = elsewhere / "keep.txt"
    victim.write_text("do not touch\n", encoding="utf-8")
    (tmp_path / ".jenny").mkdir()
    make_dir_link(tmp_path / ".jenny" / "scratch", elsewhere)

    write_result = filesystem_module.write_file_tool(
        {"path": ".jenny/scratch/new.txt", "content": "evil\n"},
        _guard(tmp_path),
    )
    with pytest.raises(ToolExecutionFailure) as leading_slash_exc:
        filesystem_module.write_file_tool(
            {"path": "/.jenny/scratch/new.txt", "content": "evil\n"},
            _guard(tmp_path),
        )
    delete_result = delete_module.delete_file_tool(
        {"path": ".jenny/scratch/keep.txt"},
        _guard(tmp_path),
    )

    assert write_result.success is False
    assert write_result.error_code == CMP_TOOL_INVALID_PATH
    assert leading_slash_exc.value.code == CMP_TOOL_INVALID_PATH
    assert not (elsewhere / "new.txt").exists()
    assert delete_result.success is False
    assert delete_result.error_code == CMP_TOOL_INVALID_PATH
    assert victim.read_text(encoding="utf-8") == "do not touch\n"


def test_scratch_write_edit_move_delete_round_trip(tmp_path: Path) -> None:
    guard = _guard(tmp_path)

    written = filesystem_module.write_file_tool(
        {"path": ".jenny/scratch/draft.txt", "content": "hello world\n"},
        guard,
    )
    assert written.success is True

    edited = edit_module.edit_file_tool(
        {
            "file_path": ".jenny/scratch/draft.txt",
            "old_string": "hello",
            "new_string": "hi",
        },
        guard,
    )
    assert edited.success is True
    assert (tmp_path / ".jenny" / "scratch" / "draft.txt").read_text(encoding="utf-8") == "hi world\n"

    moved = move_module.move_file_tool(
        {"source": ".jenny/scratch/draft.txt", "destination": ".jenny/scratch/sub/final.txt"},
        guard,
    )
    assert moved.success is True
    assert not (tmp_path / ".jenny" / "scratch" / "draft.txt").exists()
    assert (tmp_path / ".jenny" / "scratch" / "sub" / "final.txt").read_text(encoding="utf-8") == "hi world\n"

    deleted = delete_module.delete_file_tool(
        {"path": ".jenny/scratch/sub/final.txt"},
        guard,
    )
    assert deleted.success is True
    assert not (tmp_path / ".jenny" / "scratch" / "sub" / "final.txt").exists()


def test_move_from_scratch_into_backups_is_refused(tmp_path: Path) -> None:
    source = tmp_path / ".jenny" / "scratch" / "draft.txt"
    source.parent.mkdir(parents=True)
    source.write_text("scratch\n", encoding="utf-8")

    result = move_module.move_file_tool(
        {"source": ".jenny/scratch/draft.txt", "destination": ".jenny/backups/hijack.txt"},
        _guard(tmp_path),
    )

    assert result.success is False
    assert result.error_code == CMP_TOOL_INVALID_PATH
    assert source.exists()
    assert not (tmp_path / ".jenny" / "backups" / "hijack.txt").exists()
