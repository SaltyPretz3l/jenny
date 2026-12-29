from __future__ import annotations

import os
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from sidecar.ai.error_codes import CMP_TOOL_INVALID_PATH, CMP_TOOL_PRECONDITION_UNMET
from sidecar.ai.tools.builtins import git_ops as git_ops_module
from sidecar.ai.tools.builtins.git_ops import (
    _GIT_METADATA_MAX_BYTES,
    MAX_OUTPUT_CHARS,
    _git_environment,
    _read_git_metadata_file,
    _run_git,
    git_diff_tool,
    git_log_tool,
    git_show_tool,
    git_status_tool,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace import WorkspaceGuard
from tests.sidecar._platform_skips import requires_file_symlinks


def _guard(tmp_path: Path) -> WorkspaceGuard:
    return WorkspaceGuard(str(tmp_path))


@pytest.fixture(autouse=True)
def _legacy_unit_process_adapter(monkeypatch: pytest.MonkeyPatch) -> None:
    """Preserve these command-shaping tests' injected subprocess seam."""

    def _run_owned(
        arguments: list[str],
        *,
        cwd: Path,
        timeout_seconds: float,
        env: dict[str, str],
        **_trust_and_cache_keys: object,
    ) -> object:
        return subprocess.run(
            arguments,
            cwd=str(cwd),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_seconds,
            check=False,
            env=env,
        )

    monkeypatch.setattr(git_ops_module, "_run_owned_process", _run_owned)


def _init_minimal_repo(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    (path / ".git").mkdir()


def _git_prefix(repo: Path) -> list[str]:
    """The fixed top-level options, including the validated checkout as work tree."""
    return ["git", "--no-pager", "--no-optional-locks", f"--work-tree={repo.resolve()}"]


def _init_real_repo(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q"], cwd=path, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=path, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=path, check=True)


def _commit_all(path: Path, message: str) -> None:
    subprocess.run(["git", "add", "."], cwd=path, check=True)
    subprocess.run(["git", "commit", "-q", "-m", message], cwd=path, check=True)


def test_git_show_path_uses_parent_ref_and_preserves_file_content(tmp_path: Path) -> None:
    repo = tmp_path / "repo with spaces"
    _init_real_repo(repo)
    target = repo / "nested" / "file name.txt"
    target.parent.mkdir()
    target.write_text("parent\n", encoding="utf-8", newline="")
    _commit_all(repo, "parent")
    target.write_text("child\n", encoding="utf-8", newline="")
    _commit_all(repo, "child")

    output = git_show_tool(
        {"cwd": "repo with spaces", "ref": "HEAD^", "path": "nested/file name.txt"},
        _guard(tmp_path),
    )
    assert output == "parent\n"


def test_git_show_path_supports_nested_cwd_and_rejects_unsafe_or_binary_paths(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    _init_real_repo(repo)
    nested = repo / "a" / "b"
    nested.mkdir(parents=True)
    (repo / "root.txt").write_text("root\n", encoding="utf-8", newline="")
    (repo / "binary.bin").write_bytes(b"a\x00b")
    (repo / "invalid.txt").write_bytes(b"bad\xfftext")
    _commit_all(repo, "files")
    assert git_show_tool(
        {"cwd": "repo/a/b", "path": "../../root.txt"}, _guard(tmp_path)
    ) == "root\n"
    for path in ("../../../escape.txt", "-option"):
        with pytest.raises(ToolExecutionFailure):
            git_show_tool({"cwd": "repo/a/b", "path": path}, _guard(tmp_path))
    with pytest.raises(ToolExecutionFailure):
        git_show_tool({"cwd": "repo", "path": "binary.bin"}, _guard(tmp_path))
    with pytest.raises(ToolExecutionFailure):
        git_show_tool({"cwd": "repo", "path": "invalid.txt"}, _guard(tmp_path))
    with pytest.raises(ToolExecutionFailure):
        git_show_tool({"cwd": "repo", "path": "missing.txt"}, _guard(tmp_path))
    with pytest.raises(ToolExecutionFailure):
        git_show_tool({"cwd": "repo", "ref": "HEAD:root.txt", "path": "root.txt"}, _guard(tmp_path))


def _repo_with_long_file(tmp_path: Path, line_count: int) -> None:
    repo = tmp_path / "repo"
    _init_real_repo(repo)
    lines = "".join(f"line {index:04d} {'x' * 60}\n" for index in range(line_count))
    (repo / "long.py").write_text(lines, encoding="utf-8", newline="")
    _commit_all(repo, "long file")


def test_git_show_path_pages_a_long_file_in_whole_lines(tmp_path: Path) -> None:
    # 2026-12-10 session: the router cut the middle out of a 21 KB file and the
    # model had no range to ask for, so it dumped the file through the shell.
    _repo_with_long_file(tmp_path, 300)

    first = git_show_tool({"cwd": "repo", "path": "long.py"}, _guard(tmp_path))

    assert len(first) < git_ops_module.BLOB_WINDOW_CHARS + 300
    assert first.startswith("path: long.py at HEAD\nreturned: lines 1-")
    shown = int(first.split("returned: lines 1-", 1)[1].split(" ", 1)[0])
    assert f"line {shown - 1:04d}" in first and f"line {shown:04d}" not in first
    assert first.endswith(f"and offset={shown}]")

    rest = git_show_tool({"cwd": "repo", "path": "long.py", "offset": shown}, _guard(tmp_path))

    assert f"returned: lines {shown + 1}-300 of 300" in rest
    assert rest.rstrip().endswith(f"line 0299 {'x' * 60}")
    assert "more lines follow" not in rest


def test_git_show_path_offset_and_limit_select_a_window(tmp_path: Path) -> None:
    _repo_with_long_file(tmp_path, 50)
    guard = _guard(tmp_path)

    window = git_show_tool({"cwd": "repo", "path": "long.py", "offset": 10, "limit": 3}, guard)
    past_end = git_show_tool({"cwd": "repo", "path": "long.py", "offset": 99}, guard)

    assert window.splitlines()[:3] == [
        "path: long.py at HEAD", "returned: lines 11-13 of 50 (offset is 0-based)", "",
    ]
    assert window.splitlines()[3] == f"line 0010 {'x' * 60}"
    assert window.endswith("and offset=13]")
    assert past_end == "path: long.py at HEAD\noffset 99 is past the end (50 lines)\n"


def test_git_show_takes_a_limit_without_a_path(tmp_path: Path) -> None:
    # Row 248: the live sample asked for the last commit with a limit in 3 of 7 runs and was refused.
    _repo_with_long_file(tmp_path, 5)
    guard = _guard(tmp_path)

    whole = git_show_tool({"cwd": "repo"}, guard)

    assert "long.py" in whole
    assert git_show_tool({"cwd": "repo", "limit": 20}, guard) == whole
    assert git_show_tool({"cwd": "repo", "limit": 20, "offset": 0}, guard) == whole


@pytest.mark.parametrize(
    "arguments",
    [{"offset": 5}, {"path": "long.py", "offset": -1}, {"path": "long.py", "limit": 0},
     {"path": "long.py", "limit": "many"}, {"path": "long.py", "offset": True}],
)
def test_git_show_rejects_a_window_without_path_or_out_of_range(
    tmp_path: Path, arguments: dict[str, object],
) -> None:
    _repo_with_long_file(tmp_path, 5)

    with pytest.raises(ToolExecutionFailure):
        git_show_tool({"cwd": "repo", **arguments}, _guard(tmp_path))


def test_git_diff_builds_staged_command(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    _init_minimal_repo(repo)
    captured: dict[str, object] = {}

    def fake_run(command, **kwargs):
        captured["command"] = command
        captured["cwd"] = kwargs["cwd"]
        return SimpleNamespace(returncode=0, stdout="diff output", stderr="")

    monkeypatch.setattr("sidecar.ai.tools.builtins.git_ops.subprocess.run", fake_run)

    output = git_diff_tool({"cwd": "repo", "staged": True}, _guard(tmp_path))

    assert output == "diff output"
    assert captured["command"] == [
        *_git_prefix(repo),
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=dirty",
        "--cached",
    ]
    assert captured["cwd"] == str(repo)


def test_git_log_disables_signature_display(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    _init_minimal_repo(repo)
    captured: dict[str, object] = {}

    def fake_run(command, **_kwargs):
        captured["command"] = command
        return SimpleNamespace(returncode=0, stdout="log output", stderr="")

    monkeypatch.setattr("sidecar.ai.tools.builtins.git_ops.subprocess.run", fake_run)

    output = git_log_tool({"cwd": "repo", "max_count": 3}, _guard(tmp_path))

    assert output == "log output"
    assert captured["command"] == [
        *_git_prefix(repo),
        "log",
        "--no-show-signature",
        "--max-count=3",
        "--format=%h %cs %s",
    ]


def test_git_diff_builds_ref_and_path_command(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    repo = tmp_path / "repo"
    subdir = repo / "subdir"
    _init_minimal_repo(repo)
    subdir.mkdir(parents=True)
    captured: dict[str, object] = {}

    def fake_run(command, **kwargs):
        captured["command"] = command
        return SimpleNamespace(returncode=0, stdout="diff output", stderr="")

    monkeypatch.setattr("sidecar.ai.tools.builtins.git_ops.subprocess.run", fake_run)

    output = git_diff_tool(
        {"cwd": "repo/subdir", "ref": "HEAD~2", "path": "../deleted.txt"},
        _guard(tmp_path),
    )

    assert output == "diff output"
    assert captured["command"] == [
        *_git_prefix(repo),
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=dirty",
        "HEAD~2",
        "--",
        ":(literal)../deleted.txt",
    ]


def test_git_diff_ref_without_path_is_terminated_as_a_revision(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    repo = tmp_path / "repo"
    _init_minimal_repo(repo)
    captured: dict[str, object] = {}

    def fake_run(command, **_kwargs):
        captured["command"] = command
        return SimpleNamespace(returncode=0, stdout="diff output", stderr="")

    monkeypatch.setattr("sidecar.ai.tools.builtins.git_ops.subprocess.run", fake_run)

    git_diff_tool({"cwd": "repo", "ref": "HEAD~1"}, _guard(tmp_path))

    assert captured["command"][-2:] == ["HEAD~1", "--"]


def test_git_diff_path_filter_is_literal_not_a_glob(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    _init_real_repo(repo)
    (repo / "a1.txt").write_text("one\n", encoding="utf-8", newline="")
    (repo / "a2.txt").write_text("two\n", encoding="utf-8", newline="")
    _commit_all(repo, "files")
    (repo / "a1.txt").write_text("one changed\n", encoding="utf-8", newline="")
    (repo / "a2.txt").write_text("two changed\n", encoding="utf-8", newline="")

    globbed = git_diff_tool({"cwd": "repo", "path": "a*.txt"}, _guard(tmp_path))
    exact = git_diff_tool({"cwd": "repo", "path": "a1.txt"}, _guard(tmp_path))

    assert globbed == "(no changes found)"
    assert "a1.txt" in exact
    assert "a2.txt" not in exact


def test_git_diff_returns_empty_state_for_blank_output(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    _init_minimal_repo(repo)
    monkeypatch.setattr(
        "sidecar.ai.tools.builtins.git_ops.subprocess.run",
        lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout="", stderr=""),
    )

    output = git_diff_tool({"cwd": "repo"}, _guard(tmp_path))

    assert output == "(no changes found)"


def test_git_show_defaults_to_head(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    _init_minimal_repo(repo)
    captured: dict[str, object] = {}

    def fake_run(command, **kwargs):
        captured["command"] = command
        return SimpleNamespace(returncode=0, stdout="commit output", stderr="")

    monkeypatch.setattr("sidecar.ai.tools.builtins.git_ops.subprocess.run", fake_run)

    output = git_show_tool({"cwd": "repo"}, _guard(tmp_path))

    assert output == "commit output"
    assert captured["command"] == [
        *_git_prefix(repo),
        "show",
        "--no-show-signature",
        "--no-ext-diff",
        "--no-textconv",
        "--stat",
        "--patch",
        "--end-of-options",
        "HEAD",
    ]


@pytest.mark.parametrize(
    ("handler", "arguments"),
    [
        (git_diff_tool, {"staged": "yes"}),
        (git_diff_tool, {"ref": 123}),
        (git_diff_tool, {"path": 456}),
        (git_show_tool, {"ref": 123}),
    ],
)
def test_git_tools_reject_invalid_argument_types(
    handler,
    arguments: dict[str, object],
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    _init_minimal_repo(repo)
    payload = {"cwd": "repo", **arguments}

    with pytest.raises(ToolExecutionFailure) as exc_info:
        handler(payload, _guard(tmp_path))

    assert "must be" in exc_info.value.message


@pytest.mark.parametrize("handler", [git_diff_tool, git_show_tool])
def test_git_tools_reject_option_like_refs(handler, tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    _init_minimal_repo(repo)

    with pytest.raises(ToolExecutionFailure) as exc_info:
        handler({"cwd": "repo", "ref": "--output=proof.patch"}, _guard(tmp_path))

    assert "must not start with '-'" in exc_info.value.message


@pytest.mark.parametrize("handler", [git_diff_tool, git_show_tool])
def test_git_tools_reject_gitdir_outside_workspace(handler, tmp_path: Path) -> None:
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    outside_repo = tmp_path / "outside-repo"
    (outside_repo / ".git").mkdir(parents=True)
    fake_repo = workspace_root / "fake-repo"
    fake_repo.mkdir()
    (fake_repo / ".git").write_text(f"gitdir: {outside_repo / '.git'}", encoding="utf-8")

    with pytest.raises(ToolExecutionFailure) as exc_info:
        handler({"cwd": "fake-repo"}, WorkspaceGuard(str(workspace_root)))

    assert "workspace root" in exc_info.value.message.lower()


@pytest.mark.parametrize(
    "handler",
    [git_status_tool, git_log_tool, git_diff_tool, git_show_tool],
)
def test_read_only_git_tools_accept_mutually_linked_worktree_metadata(
    handler,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    workspace_root = tmp_path / "workspace"
    linked = workspace_root / "linked"
    linked.mkdir(parents=True)
    common_dir = tmp_path / "primary" / ".git"
    git_dir = common_dir / "worktrees" / "linked"
    git_dir.mkdir(parents=True)
    (linked / ".git").write_text(f"gitdir: {git_dir}", encoding="utf-8")
    (git_dir / "commondir").write_text("../..", encoding="utf-8")
    (git_dir / "gitdir").write_text(str(linked / ".git"), encoding="utf-8")
    monkeypatch.setattr(
        "sidecar.ai.tools.builtins.git_ops.subprocess.run",
        lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout="", stderr=""),
    )

    output = handler({"cwd": "linked"}, WorkspaceGuard(str(workspace_root)))

    assert isinstance(output, str)


def test_linked_worktree_metadata_rejects_an_unrelated_backlink(tmp_path: Path) -> None:
    workspace_root = tmp_path / "workspace"
    linked = workspace_root / "linked"
    linked.mkdir(parents=True)
    common_dir = tmp_path / "primary" / ".git"
    git_dir = common_dir / "worktrees" / "linked"
    git_dir.mkdir(parents=True)
    (linked / ".git").write_text(f"gitdir: {git_dir}", encoding="utf-8")
    (git_dir / "commondir").write_text("../..", encoding="utf-8")
    (git_dir / "gitdir").write_text(str(tmp_path / "unrelated" / ".git"), encoding="utf-8")

    with pytest.raises(ToolExecutionFailure) as exc_info:
        git_status_tool({"cwd": "linked"}, WorkspaceGuard(str(workspace_root)))

    assert exc_info.value.code == CMP_TOOL_INVALID_PATH


@requires_file_symlinks()
def test_git_metadata_read_rejects_a_symlink_and_leaves_the_target_untouched(
    tmp_path: Path,
) -> None:
    # An out-of-workspace sentinel that a hostile symlinked pointer file would
    # otherwise expose. It must be neither read-through nor modified.
    sentinel = tmp_path / "sentinel_outside"
    sentinel.write_text("gitdir: /etc/attacker", encoding="utf-8")
    link = tmp_path / "gitfile_link"
    link.symlink_to(sentinel)

    with pytest.raises(ToolExecutionFailure) as exc_info:
        _read_git_metadata_file(link, label=".git file")

    assert exc_info.value.code == CMP_TOOL_INVALID_PATH
    assert "symlink" in exc_info.value.message.lower()
    # Sentinel is untouched: same bytes, still present.
    assert sentinel.read_text(encoding="utf-8") == "gitdir: /etc/attacker"


def test_git_metadata_read_rejects_a_fifo(tmp_path: Path) -> None:
    if not hasattr(os, "mkfifo"):
        pytest.skip("FIFOs are not supported on this platform")
    fifo = tmp_path / "fifo_pointer"
    os.mkfifo(fifo)  # type: ignore[attr-defined]

    with pytest.raises(ToolExecutionFailure) as exc_info:
        _read_git_metadata_file(fifo, label=".git file")

    assert exc_info.value.code == CMP_TOOL_INVALID_PATH
    assert "regular file" in exc_info.value.message.lower()


def test_git_metadata_read_rejects_an_oversize_file(tmp_path: Path) -> None:
    oversize = tmp_path / "oversize_pointer"
    oversize.write_bytes(b"a" * (_GIT_METADATA_MAX_BYTES + 1))

    with pytest.raises(ToolExecutionFailure) as exc_info:
        _read_git_metadata_file(oversize, label="commondir")

    assert exc_info.value.code == CMP_TOOL_INVALID_PATH
    assert "too large" in exc_info.value.message.lower()


def test_git_metadata_read_rejects_non_utf8_bytes(tmp_path: Path) -> None:
    malformed = tmp_path / "malformed_pointer"
    malformed.write_bytes(b"gitdir: \xff\xfe\x00not-utf8")

    with pytest.raises(ToolExecutionFailure) as exc_info:
        _read_git_metadata_file(malformed, label="gitdir")

    assert exc_info.value.code == CMP_TOOL_INVALID_PATH
    assert "utf-8" in exc_info.value.message.lower()


def test_git_metadata_read_accepts_an_ordinary_pointer_file(tmp_path: Path) -> None:
    pointer = tmp_path / "ordinary_pointer"
    pointer.write_text("gitdir: ../primary/.git/worktrees/x\n", encoding="utf-8")

    assert (
        _read_git_metadata_file(pointer, label=".git file")
        == "gitdir: ../primary/.git/worktrees/x"
    )


def test_git_diff_returns_summary_for_oversized_change_set(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    _init_minimal_repo(repo)
    calls: list[list[str]] = []

    def fake_run(command, **kwargs):
        calls.append(command)
        if "--shortstat" in command:
            assert kwargs["env"]["LC_ALL"] == "C"
            return SimpleNamespace(
                returncode=0,
                stdout=" 250 files changed, 12000 insertions(+), 10 deletions(-)\n",
                stderr="",
            )
        return SimpleNamespace(returncode=0, stdout="+x\n" * MAX_OUTPUT_CHARS, stderr="")

    monkeypatch.setattr("sidecar.ai.tools.builtins.git_ops.subprocess.run", fake_run)

    output = git_diff_tool({"cwd": "repo"}, _guard(tmp_path))

    assert "250 files changed" in output
    assert "Patch omitted because the diff is too large" in output
    assert "+x" not in output
    # The patch runs once; only its truncation pays for the shortstat.
    assert len(calls) == 2
    assert "--shortstat" not in calls[0]


def test_git_diff_runs_once_when_the_patch_fits(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    _init_minimal_repo(repo)
    calls: list[list[str]] = []

    def fake_run(command, **_kwargs):
        calls.append(command)
        return SimpleNamespace(returncode=0, stdout="diff --git a/x b/x\n+y\n", stderr="")

    monkeypatch.setattr("sidecar.ai.tools.builtins.git_ops.subprocess.run", fake_run)

    output = git_diff_tool({"cwd": "repo"}, _guard(tmp_path))

    assert output == "diff --git a/x b/x\n+y"
    assert len(calls) == 1


def test_git_diff_truncated_but_not_oversized_returns_the_head_with_guidance(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    _init_minimal_repo(repo)

    def fake_run(command, **_kwargs):
        if "--shortstat" in command:
            return SimpleNamespace(
                returncode=0, stdout=" 3 files changed, 900 insertions(+)\n", stderr=""
            )
        return SimpleNamespace(returncode=0, stdout="+" * (MAX_OUTPUT_CHARS + 50), stderr="")

    monkeypatch.setattr("sidecar.ai.tools.builtins.git_ops.subprocess.run", fake_run)

    output = git_diff_tool({"cwd": "repo"}, _guard(tmp_path))

    assert output.startswith("+" * 100)
    assert "...[truncated]" in output
    assert "Patch truncated" in output
    assert "3 files changed, 900 insertions(+)" in output


def test_parse_shortstat_sums_every_commit_in_a_range() -> None:
    stats = git_ops_module._parse_shortstat(
        " 150 files changed, 10 insertions(+)\n\n 100 files changed, 5 deletions(-)\n"
    )

    assert stats is not None
    assert (stats.files_changed, stats.lines_added, stats.lines_removed) == (250, 10, 5)
    assert git_ops_module._diff_is_oversized(stats)


def test_git_show_returns_summary_for_oversized_commit(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    _init_minimal_repo(repo)
    calls: list[list[str]] = []

    def fake_run(command, **kwargs):
        calls.append(command)
        if "--shortstat" in command:
            assert "--no-patch" not in command
            return SimpleNamespace(
                returncode=0,
                stdout=" 250 files changed, 12000 insertions(+), 10 deletions(-)\n",
                stderr="",
            )
        if "--no-patch" in command:
            return SimpleNamespace(
                returncode=0,
                stdout="commit deadbeef\nAuthor: Test\n\nHuge commit\n",
                stderr="",
            )
        return SimpleNamespace(returncode=0, stdout="+x\n" * MAX_OUTPUT_CHARS, stderr="")

    monkeypatch.setattr("sidecar.ai.tools.builtins.git_ops.subprocess.run", fake_run)

    output = git_show_tool({"cwd": "repo"}, _guard(tmp_path))

    assert "commit deadbeef" in output
    assert "250 files changed" in output
    assert "Patch omitted because the commit diff is too large" in output
    assert "+x" not in output
    assert len(calls) == 3
    assert all(command[-2:] == ["--end-of-options", "HEAD"] for command in calls)


def test_run_git_truncates_long_output(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    monkeypatch.setattr(
        "sidecar.ai.tools.builtins.git_ops.subprocess.run",
        lambda *args, **kwargs: SimpleNamespace(
            returncode=0,
            stdout="x" * (MAX_OUTPUT_CHARS + 10),
            stderr="",
        ),
    )

    output = _run_git(["status"], cwd=repo)

    assert output.endswith("\n...[truncated]")
    assert len(output) > MAX_OUTPUT_CHARS


def test_run_git_notes_output_cut_by_the_capture_limit(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    monkeypatch.setattr(
        "sidecar.ai.tools.builtins.git_ops.subprocess.run",
        lambda *args, **kwargs: SimpleNamespace(
            returncode=0,
            stdout="partial",
            stderr="",
            drain_incomplete=False,
            output=SimpleNamespace(truncated=True),
        ),
    )

    assert _run_git(["status"], cwd=repo) == (
        "partial\n...[output incomplete: git output exceeded the capture limit]"
    )
    # Machine-parsed output is returned untouched.
    assert git_ops_module._run_git_raw(["status"], cwd=repo) == "partial"


def test_git_environment_uses_minimal_allowlist(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PATH", "C:/Tools")
    monkeypatch.setenv("HOME", "C:/Users/example")
    monkeypatch.setenv("GITHUB_TOKEN", "secret-token")
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "secret-key")

    env = _git_environment()

    assert env["PATH"] == "C:/Tools"
    assert env["HOME"] == "C:/Users/example"
    assert env["GIT_PAGER"] == "cat"
    assert env["GIT_TERMINAL_PROMPT"] == "0"
    assert env["GIT_EXTERNAL_DIFF"] == ""
    assert "GITHUB_TOKEN" not in env
    assert "AWS_ACCESS_KEY_ID" not in env


def test_git_timeout_can_be_configured_with_bounds(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    captured_timeouts: list[float] = []

    def fake_run(*_args, **kwargs):
        captured_timeouts.append(kwargs["timeout"])
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(git_ops_module.subprocess, "run", fake_run)
    git_ops_module.configure_git_tools({"tools_git_timeout_seconds": 999})

    try:
        _run_git(["status"], cwd=repo)
    finally:
        git_ops_module.configure_git_tools({})

    assert captured_timeouts == [120.0]


def test_run_git_surfaces_non_zero_exit(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    monkeypatch.setattr(
        "sidecar.ai.tools.builtins.git_ops.subprocess.run",
        lambda *args, **kwargs: SimpleNamespace(
            returncode=1, stdout="", stderr="fatal: bad revision"
        ),
    )

    with pytest.raises(ToolExecutionFailure) as exc_info:
        _run_git(["show"], cwd=repo)

    assert exc_info.value.message == "fatal: bad revision"


def test_git_status_omitted_cwd_defaults_to_workspace_root(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    (tmp_path / ".git").mkdir()
    captured: dict[str, object] = {}

    def fake_run(command, **kwargs):
        captured["cwd"] = kwargs["cwd"]
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr("sidecar.ai.tools.builtins.git_ops.subprocess.run", fake_run)

    output = git_status_tool({}, _guard(tmp_path))

    assert output == "(clean working tree)"
    assert Path(str(captured["cwd"])).resolve() == tmp_path.resolve()


@pytest.mark.parametrize("blank_cwd", ["", "   "])
def test_git_status_blank_cwd_behaves_like_omitted(
    blank_cwd: str, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    (tmp_path / ".git").mkdir()
    captured: dict[str, object] = {}

    def fake_run(command, **kwargs):
        captured["cwd"] = kwargs["cwd"]
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr("sidecar.ai.tools.builtins.git_ops.subprocess.run", fake_run)

    output = git_status_tool({"cwd": blank_cwd}, _guard(tmp_path))

    assert output == "(clean working tree)"
    assert Path(str(captured["cwd"])).resolve() == tmp_path.resolve()


def test_git_status_rejects_nonexistent_cwd_with_remediation(tmp_path: Path) -> None:
    (tmp_path / ".git").mkdir()

    with pytest.raises(ToolExecutionFailure) as exc_info:
        git_status_tool({"cwd": "does-not-exist"}, _guard(tmp_path))

    message = exc_info.value.message
    assert exc_info.value.code == CMP_TOOL_INVALID_PATH
    assert "cwd" in message
    assert "does-not-exist" in message
    assert "list_dir" in message
    assert "Omit 'cwd'" in message
    assert str(tmp_path.resolve()) in message


def test_git_status_rejects_non_repo_dir_and_names_workspace_root(tmp_path: Path) -> None:
    # No .git anywhere under the workspace root: cwd resolves fine as a plain
    # directory but there is no repository to root the git command in. The
    # caller passed 'cwd' explicitly, so "omit it" is genuine remediation.
    plain_dir = tmp_path / "plain"
    plain_dir.mkdir()

    with pytest.raises(ToolExecutionFailure) as exc_info:
        git_status_tool({"cwd": "plain"}, _guard(tmp_path))

    message = exc_info.value.message
    assert exc_info.value.code == CMP_TOOL_PRECONDITION_UNMET
    assert exc_info.value.retryable is False
    assert "git repository" in message
    assert "Omit 'cwd'" in message
    assert str(plain_dir.resolve()) in message
    assert str(tmp_path.resolve()) in message


@pytest.mark.parametrize("arguments", [{}, {"cwd": ""}, {"cwd": "   "}])
def test_git_status_non_repo_workspace_root_omits_nonsense_remediation(
    arguments: dict[str, object], tmp_path: Path
) -> None:
    # The incident lane: the caller never passed 'cwd', so cwd defaulted to the
    # workspace root and the root itself is not a repository. Telling the model
    # to "omit 'cwd'" would tell it to repeat exactly what it just did.
    with pytest.raises(ToolExecutionFailure) as exc_info:
        git_status_tool(dict(arguments), _guard(tmp_path))

    message = exc_info.value.message
    assert exc_info.value.code == CMP_TOOL_PRECONDITION_UNMET
    assert exc_info.value.retryable is False
    assert "is not a git repository" in message
    assert "Omit 'cwd'" not in message
    assert "Pass 'cwd'" in message
    assert str(tmp_path.resolve()) in message


def test_comparison_refuses_a_path_retargeted_by_a_directory_link(tmp_path: Path) -> None:
    from tests.sidecar._platform_skips import make_dir_link

    target = tmp_path / "target"
    target.mkdir()
    make_dir_link(tmp_path / "original", target)
    with pytest.raises(ToolExecutionFailure, match="Linked comparison path"):
        git_ops_module._comparison_paths({"paths": ["original/a.js"]}, tmp_path, _guard(tmp_path))


def test_review_comparison_is_pinned_filtered_and_pageable(tmp_path: Path) -> None:
    def git(*args: str) -> str:
        return subprocess.run(
            ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", *args],
            cwd=tmp_path, check=True, capture_output=True, text=True,
        ).stdout.strip()

    git("init")
    (tmp_path / "wait.js").write_text("wait(20000)\n", encoding="utf-8")
    git("add", "wait.js")
    git("commit", "-m", "1A")
    base = git("rev-parse", "HEAD")
    (tmp_path / "exchange.js").write_text("normal(30000)\nretry(10000)\n", encoding="utf-8")
    (tmp_path / "wait.js").unlink()
    (tmp_path / "extra").write_bytes(b"\x00binary")
    git("add", "--", "wait.js", "exchange.js", "extra")
    git("commit", "-m", "1B")
    ref = git("rev-parse", "HEAD")
    args = {"base": "HEAD~1", "ref": "HEAD", "paths": ["exchange.js", "wait.js"]}
    guard = _guard(tmp_path)
    page = git_diff_tool({**args, "view": "names", "limit": 1}, guard)
    assert base in page and ref in page and "exchange.js" in page and "offset=1" in page
    assert "extra" not in page
    git("commit", "--allow-empty", "-m", "moved")
    with pytest.raises(ToolExecutionFailure):
        git_diff_tool({**args, "view": "names", "offset": 1}, guard)
    args.update(base=base, ref=ref)
    assert "wait.js" in git_diff_tool({**args, "view": "names", "offset": 1}, guard)
    assert "2\t0\texchange.js" in git_diff_tool({**args, "view": "stat"}, guard)
    assert "+retry(10000)" in git_diff_tool(args, guard)
    for change in ({"base": "--help"}, {"paths": ["../escape"]}, {"staged": True},
                   {"ref": "HEAD:wait.js"}, {"path": "wait.js"}, {"paths": ["x"] * 25}):
        with pytest.raises(ToolExecutionFailure):
            git_diff_tool({**args, **change}, guard)


def test_jb296_empty_comparison_options_keep_the_ordinary_diff(tmp_path: Path) -> None:
    _init_real_repo(tmp_path)
    (tmp_path / "a.txt").write_text("one\n", encoding="utf-8")
    _commit_all(tmp_path, "one")
    (tmp_path / "a.txt").write_text("two\n", encoding="utf-8")
    guard = _guard(tmp_path)
    for extra in ({"paths": []}, {"offset": 0}, {"limit": 50}, {"view": "patch"}, {"base": ""},
                  {"view": ""}, {"paths": ""}, {"offset": "0"},
                  {"paths": [], "offset": 0, "limit": 50, "view": "patch"}):
        assert "+two" in git_diff_tool(extra, guard)
    for extra in ({"paths": ["a.txt"]}, {"view": "names"}, {"offset": 1}):
        with pytest.raises(ToolExecutionFailure, match="Use base and ref without staged"):
            git_diff_tool(extra, guard)


def test_jb182_git_show_refuses_raw_blob_sha_and_tag_pointing_at_blob(tmp_path: Path) -> None:
    import subprocess

    repo = tmp_path / "repo"
    repo.mkdir()
    def git(*args: str) -> str:
        return subprocess.run(
            ["git", *args], cwd=repo, check=True, capture_output=True, text=True
        ).stdout.strip()
    git("init")
    git("config", "user.email", "test@example.com")
    git("config", "user.name", "Test")
    (repo / ".env").write_text("API_SECRET=super-secret-value\n", encoding="utf-8")
    (repo / "README.md").write_text("hello\n", encoding="utf-8")
    git("add", ".env", "README.md")
    git("commit", "-m", "initial")

    blob_sha = git("rev-parse", "HEAD:.env")
    git("tag", "-a", "blob-tag", "-m", "points at .env blob", blob_sha)

    from sidecar.ai.error_codes import CMP_TOOL_POLICY_DENIED

    guard = _guard(tmp_path)
    for ref in (blob_sha, "blob-tag"):
        with pytest.raises(ToolExecutionFailure) as exc_info:
            git_show_tool({"cwd": "repo", "ref": ref}, guard)
        assert exc_info.value.code == CMP_TOOL_POLICY_DENIED
        assert "sensitive_path" in exc_info.value.message
        assert "super-secret-value" not in exc_info.value.message

    # Fail-closed: if cat-file -t cannot resolve the object type, git_show fails rather than printing it.
    with pytest.raises(ToolExecutionFailure):
        git_show_tool({"cwd": "repo", "ref": "0" * 40}, guard)


@pytest.mark.skipif(os.name != "nt", reason="a share path is Windows'")
@pytest.mark.parametrize("pointer", ["gitdir", "commondir"])
def test_git_metadata_on_another_pc_is_refused_before_it_is_looked_up(
    pointer: str, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """JB-661: looking it up would sign in to that PC."""
    share = r"\\jenny-no-such-pc\share\x"
    repo = tmp_path / "repo"
    git_dir = tmp_path / "meta"
    repo.mkdir()
    git_dir.mkdir()
    named = share if pointer == "gitdir" else str(git_dir)
    (repo / ".git").write_text(f"gitdir: {named}", encoding="utf-8")
    (git_dir / "commondir").write_text(share, encoding="utf-8")
    looked: list[str] = []
    resolve = Path.resolve

    def watched(self: Path, strict: bool = False) -> Path:
        looked.append(str(self))
        return resolve(self, strict=strict)

    monkeypatch.setattr(Path, "resolve", watched)
    with pytest.raises(ToolExecutionFailure) as exc_info:
        git_status_tool({"cwd": "repo"}, WorkspaceGuard(str(tmp_path)))
    assert exc_info.value.code == CMP_TOOL_INVALID_PATH
    assert "another computer" in exc_info.value.message
    assert not [path for path in looked if "jenny-no-such-pc" in path]


def test_a_git_folder_that_is_a_link_to_another_pc_is_no_repository(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    (tmp_path / ".git").mkdir()
    assert git_ops_module._find_git_root(tmp_path, tmp_path) == tmp_path
    monkeypatch.setattr(git_ops_module, "link_leads_to_other_pc", lambda *_args: True)
    assert git_ops_module._find_git_root(tmp_path, tmp_path) is None
