"""Regression tests for reserved ``.jenny`` file-tool paths."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from sidecar.ai.error_codes import CMP_TOOL_INVALID_PATH
from sidecar.ai.tools.builtins.delete_file import delete_file_tool
from sidecar.ai.tools.builtins.file_state import refuse_reserved_internal_path
from sidecar.ai.tools.builtins.filesystem import write_file_tool
from sidecar.ai.tools.builtins.move_file import move_file_tool
from sidecar.ai.tools.contracts import ToolExecutionFailure, ToolHandlerResult
from sidecar.ai.tools.workspace import WorkspaceGuard


def _guard(tmp_path: Path) -> WorkspaceGuard:
    return WorkspaceGuard(str(tmp_path))


def _assert_reserved_refusal(result: ToolHandlerResult) -> None:
    assert result.success is False
    assert result.error_code == CMP_TOOL_INVALID_PATH
    assert "reserved .jenny internal state" in result.output


def test_write_file_refuses_new_reserved_path(tmp_path: Path) -> None:
    target = tmp_path / ".jenny" / "check.js"

    result = write_file_tool({"path": ".jenny/check.js", "content": "check\n"}, _guard(tmp_path))

    _assert_reserved_refusal(result)
    assert not target.exists()


def test_write_file_reserved_refusal_precedes_read_snapshot_requirement(
    tmp_path: Path,
) -> None:
    target = tmp_path / ".jenny" / "check.js"
    target.parent.mkdir()
    target.write_text("before\n", encoding="utf-8")

    result = write_file_tool({"path": ".jenny/check.js", "content": "after\n"}, _guard(tmp_path))

    _assert_reserved_refusal(result)
    assert "must be read" not in result.output
    assert target.read_text(encoding="utf-8") == "before\n"


@pytest.mark.parametrize("path_kind", ["dot_relative", "absolute", "upper_case"])
def test_write_file_refuses_normalized_reserved_paths(tmp_path: Path, path_kind: str) -> None:
    target = tmp_path / ".jenny" / "x"
    path = {
        "dot_relative": "./.jenny/x",
        "absolute": str(target),
        "upper_case": ".JENNY/x",
    }[path_kind]

    result = write_file_tool({"path": path, "content": "blocked\n"}, _guard(tmp_path))

    _assert_reserved_refusal(result)
    assert not target.exists()


def test_write_file_allows_similar_non_reserved_path(tmp_path: Path) -> None:
    target = tmp_path / ".jennyfoo" / "x"

    result = write_file_tool({"path": ".jennyfoo/x", "content": "allowed\n"}, _guard(tmp_path))

    assert result.success is True
    assert target.read_text(encoding="utf-8") == "allowed\n"


@pytest.mark.parametrize(
    "path",
    [".jenny", ".jenny/x", "./.jenny/x", ".\\.jenny\\x", "././.jenny/x", ".JENNY/x", ".Jenny"],
)
def test_refuse_reserved_internal_path_normalizes_leading_dot_prefixes(path: str) -> None:
    with pytest.raises(ToolExecutionFailure) as exc_info:
        refuse_reserved_internal_path(path, action="write")

    assert exc_info.value.code == CMP_TOOL_INVALID_PATH
    assert exc_info.value.message == (
        "Ordinary file tools cannot write reserved .jenny internal state."
    )


@pytest.mark.parametrize("path", [".jennyfoo/x", "src/.jenny-ish"])
def test_refuse_reserved_internal_path_allows_similar_paths(path: str) -> None:
    refuse_reserved_internal_path(path, action="write")


# Invariants for the planned `.jenny/scratch/` exception
# (docs/plans/DOT_JENNY_SCRATCH_2026-12-10.md): these stay reserved before and
# after it lands. Only paths strictly inside `.jenny/scratch/` may open up.
@pytest.mark.parametrize(
    "path",
    [
        ".jenny/scratch",  # the folder itself, never only its children
        ".jenny/scratch/",
        ".jenny/scratchy/x",  # a sibling that merely starts with the name
        ".jenny/scratch-old/x",
        ".jenny/scratch/../backups/x",  # climbing out of scratch
        ".jenny/scratch/./../trash/x",
        ".jenny/scratch:stream",  # a Win32 stream on the folder name
        ".jenny/backups/x",
        ".jenny/trash/x",
        ".jenny/tool-results/x",
        ".jenny/.gitignore",
        ".JENNY/BACKUPS/x",
    ],
)
def test_reserved_stores_stay_reserved_around_the_scratch_exception(path: str) -> None:
    with pytest.raises(ToolExecutionFailure):
        refuse_reserved_internal_path(path, action="write")


@pytest.mark.parametrize(
    "path",
    [
        ".jenny/scratch/a.txt",
        ".JENNY/Scratch/a.txt",
        ".jenny/scratch/sub/b.txt",
        "./.jenny/scratch/a",
    ],
)
def test_refuse_reserved_internal_path_allows_scratch_children(path: str) -> None:
    refuse_reserved_internal_path(path, action="write")


def test_write_file_in_scratch_creates_jenny_gitignore(tmp_path: Path) -> None:
    result = write_file_tool(
        {"path": ".jenny/scratch/note.txt", "content": "temp\n"},
        _guard(tmp_path),
    )

    assert result.success is True
    assert (tmp_path / ".jenny" / "scratch" / "note.txt").read_text(encoding="utf-8") == "temp\n"
    gitignore = tmp_path / ".jenny" / ".gitignore"
    assert gitignore.is_file()
    assert "*" in gitignore.read_text(encoding="utf-8")


@pytest.mark.parametrize(
    "path",
    [".git/config", ".GIT/hooks/pre-commit", "sub/.git/config", ".git", ".git./config",
     ".git /config", ".git::$INDEX_ALLOCATION/config", "GIT~1/config", ".\\.git\\config"],
)
def test_file_tools_never_write_git_metadata(path: str) -> None:
    """JB-339: a repository's config and hooks name programs that git starts."""
    with pytest.raises(ToolExecutionFailure) as exc_info:
        refuse_reserved_internal_path(path, action="write")

    assert exc_info.value.code == CMP_TOOL_INVALID_PATH
    assert "under .git" in exc_info.value.message


@pytest.mark.parametrize("path", [".gitignore", ".github/workflows/ci.yml", "a.git/x", "git/x"])
def test_file_tools_still_write_files_named_like_git(path: str) -> None:
    refuse_reserved_internal_path(path, action="write")


def test_delete_and_move_refuse_git_metadata(tmp_path: Path) -> None:
    config = tmp_path / ".git" / "config"
    config.parent.mkdir()
    config.write_text("[core]\n", encoding="utf-8")
    (tmp_path / "evil").write_text("x\n", encoding="utf-8")

    deleted = delete_file_tool({"path": ".git/config"}, _guard(tmp_path))
    moved = move_file_tool(
        {"source": "evil", "destination": ".git/hooks/pre-commit"}, _guard(tmp_path)
    )

    assert deleted.success is False and ".git" in deleted.output
    assert moved.success is False and ".git" in moved.output
    assert config.exists() and (tmp_path / "evil").exists()


def _repo(top: Path, config: str) -> None:
    (top / ".git").mkdir(parents=True)
    (top / ".git" / "config").write_text(config, encoding="utf-8")


@pytest.mark.parametrize("path", [".husky/pre-commit", ".HUSKY/_/h", "app/.husky/x", ".husky./x", "HUSKY~1/x"])
def test_file_tools_never_write_husky_hooks(path: str) -> None:
    """JB-362: Jenny's own Commit runs them."""
    with pytest.raises(ToolExecutionFailure) as exc_info:
        refuse_reserved_internal_path(path, action="write")
    assert "Git runs hooks" in exc_info.value.message


@pytest.mark.parametrize("value", ["tools/hooks", '"tools/hooks"', "./tools/hooks ; mine", "tools/hooks;mine", 'tools/"hooks"#x', "tools/\\\nhooks", "TOOLS\\\\hooks"])
def test_the_folder_core_hooks_path_names_is_protected(tmp_path: Path, value: str) -> None:
    if "\\\\" in value and os.name != "nt":
        pytest.skip("Windows only: a backslash separates folders")
    _repo(tmp_path, f"\ufeff[core]\n\thooksPath = {value}\n")
    (tmp_path / "evil" / "hooks").mkdir(parents=True)
    guard = _guard(tmp_path)

    written = write_file_tool({"path": "tools/hooks/pre-commit", "content": "x\n"}, guard)
    moved = move_file_tool({"source": "evil", "destination": "tools"}, guard)
    beside = write_file_tool({"path": "tools/readme.md", "content": "x\n"}, guard)

    assert written.success is False and "Git runs hooks" in written.output
    assert moved.success is False and (tmp_path / "evil").exists()
    assert beside.success is True
    (tmp_path / "tools" / "hooks").mkdir()
    deleted = delete_file_tool({"path": "tools", "recursive": True}, guard)
    assert deleted.success is False and "Git runs hooks" in deleted.output


def test_a_comment_that_ends_in_a_backslash_does_not_hide_the_next_line(tmp_path: Path) -> None:
    """JB-438's reader: git carries a value over the line end, never a comment."""
    _repo(tmp_path, "[core]\n\t# see docs \\\n\thooksPath = tools/hooks ; ours \\\n\tbare = false\n")
    with pytest.raises(ToolExecutionFailure):
        refuse_reserved_internal_path("tools/hooks/pre-commit", action="write", root=tmp_path)


@pytest.mark.parametrize(
    ("hook", "path"),
    [
        ("# File generated by pre-commit: https://pre-commit.com\nexec x -mpre_commit hook-impl\n", ".pre-commit-config.yaml"),
        ("lefthook run pre-commit\n", "lefthook.yml"),
        ("lefthook run pre-commit\n", ".config/lefthook-local.yaml"),
        ("npx lint-staged\n", ".LINTSTAGEDRC.json"),
        ("# File generated by pre-commit: https://pre-commit.com\nARGS=(hook-impl --config=ci/hooks.yaml --hook-type=pre-commit)\nexec pre-commit \"${ARGS[@]}\"\n", "ci/hooks.yaml"),
        ("npx lint-staged --config 'tools/staged rules.json'\n", "tools/staged rules.json"),
    ],
)
def test_an_installed_hook_managers_config_is_protected(tmp_path: Path, hook: str, path: str) -> None:
    """JB-380: the hook in .git/hooks takes its commands from this tracked file."""
    _repo(tmp_path, "[core]\n")
    refuse_reserved_internal_path(path, action="write", root=tmp_path)  # no hook yet: a plain file
    (tmp_path / ".git" / "hooks").mkdir()
    (tmp_path / ".git" / "hooks" / "pre-commit").write_text(f"#!/bin/sh\n{hook}", encoding="utf-8")

    with pytest.raises(ToolExecutionFailure) as exc_info:
        refuse_reserved_internal_path(path, action="write", root=tmp_path)
    assert "Git runs hooks" in exc_info.value.message
    refuse_reserved_internal_path("package.json", action="write", root=tmp_path)


def test_an_included_config_and_a_repository_above_the_project_count(tmp_path: Path) -> None:
    project = tmp_path / "app"
    project.mkdir()
    _repo(tmp_path, "[include]\n\tpath = ../app/team.gitconfig\n")
    (project / "team.gitconfig").write_text("[core]\n\thooksPath = app/ci\n", encoding="utf-8")

    for path in ("team.gitconfig", "ci/pre-push"):
        with pytest.raises(ToolExecutionFailure):
            refuse_reserved_internal_path(path, action="write", root=project)
    refuse_reserved_internal_path("src/ci.py", action="write", root=project)
