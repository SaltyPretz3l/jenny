"""A program in the working directory gets the ``.\\name`` hint, wherever the error lands.

2026-11-03 session: cmd.exe here never runs a program from the current
directory by bare name (NoDefaultCurrentDirectoryInExePath), so
``aegis_kv_test.exe`` failed six times. With ``2>&1`` the shell's message went
to stdout and no hint fired; when one did, it said "use an absolute path";
background jobs got none.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest

from sidecar.ai.tools.builtins import shell_command_hint as hint_module
from sidecar.ai.tools.builtins.shell import check_background_job_tool, run_command_tool
from sidecar.ai.tools.builtins.shell_command_hint import (
    CARET_NOTE,
    EXTERNAL_DIFF_HINT,
    cmd_caret_note,
    unresolved_command_hint,
)
from sidecar.ai.tools.workspace import WorkspaceGuard

_PREFIX = ".\\" if os.name == "nt" else "./"
_CMD_MESSAGE = (
    "'local_tool.exe' is not recognized as an internal or external command,\r\n"
    "operable program or batch file.\r\n"
)


def test_program_in_the_working_directory_gets_the_relative_form(tmp_path: Path) -> None:
    (tmp_path / "local_tool.exe").write_bytes(b"")

    hint = unresolved_command_hint(_CMD_MESSAGE, cwd=tmp_path)

    assert hint is not None
    assert f"{_PREFIX}local_tool.exe" in hint


def test_missing_program_keeps_the_generic_hint(tmp_path: Path) -> None:
    hint = unresolved_command_hint(_CMD_MESSAGE, cwd=tmp_path)

    assert hint is not None
    assert _PREFIX + "local_tool.exe" not in hint
    assert "absolute path" in hint


def test_a_directory_with_the_name_is_not_a_program(tmp_path: Path) -> None:
    (tmp_path / "local_tool.exe").mkdir()

    hint = unresolved_command_hint(_CMD_MESSAGE, cwd=tmp_path)

    assert hint is not None and "absolute path" in hint


def test_long_space_free_output_is_searched_in_linear_time() -> None:
    # The unbounded pattern took minutes on this input (14 s already at 80 KB).
    started = time.perf_counter()

    assert unresolved_command_hint("A" * 200_000 + "\n" + "'x" * 50_000) is None

    assert time.perf_counter() - started < 1.0


def test_posix_message_after_a_shell_prefix_still_matches(tmp_path: Path) -> None:
    hint = unresolved_command_hint("/bin/sh: 1: frobnicate: not found\n", cwd=tmp_path)

    assert hint is not None and "frobnicate" in hint


def test_run_command_finds_the_message_after_2_to_1(tmp_path: Path) -> None:
    (tmp_path / "local_tool.exe").write_bytes(b"")

    result = run_command_tool({"command": "local_tool.exe 2>&1"}, WorkspaceGuard(str(tmp_path)))

    body = json.loads(result.output)
    assert body["exit_code"] != 0
    assert body["stderr"] == ""
    assert f"{_PREFIX}local_tool.exe" in body["hint"]


def test_failed_background_job_gets_the_hint(tmp_path: Path) -> None:
    (tmp_path / "local_tool.exe").write_bytes(b"")
    job_id = "0123456789ab"
    job_dir = tmp_path / ".jenny" / "tool-results" / job_id
    job_dir.mkdir(parents=True)
    (job_dir / "status.json").write_text(
        json.dumps({
            "job_id": job_id, "state": "failed", "exit_code": 1,
            "stdout": "", "stderr": _CMD_MESSAGE,
        }),
        encoding="utf-8",
    )

    result = check_background_job_tool({"job_id": job_id}, WorkspaceGuard(str(tmp_path)))

    assert f"{_PREFIX}local_tool.exe" in json.loads(result.output)["hint"]


# ── Disabled external diff (2026-12-10 session review) ─────────────────

_GIT_EXTERNAL_DIFF_DIED = (
    "error: cannot spawn : No such file or directory\n"
    "fatal: external diff died, stopping at sidecar/ai/routing/loop_stop.py\n"
)


def test_external_diff_failure_names_the_flag() -> None:
    hint = unresolved_command_hint(_GIT_EXTERNAL_DIFF_DIED)

    assert hint == EXTERNAL_DIFF_HINT
    assert "--no-ext-diff" in hint


def _git(repo: Path, *args: str, env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", "-C", str(repo), *args], capture_output=True, text=True, env=env, check=False,
    )


def _repo_with_two_commits(tmp_path: Path) -> Path:
    repo = tmp_path / "repo"
    repo.mkdir()
    _git(repo, "init", "-q")
    for text in ("one\n", "two\n"):
        (repo / "a.txt").write_text(text, encoding="utf-8")
        _git(repo, "add", "a.txt")
        _git(repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid",
             "commit", "-q", "-m", text.strip())
    return repo


@pytest.mark.skipif(shutil.which("git") is None, reason="git is not installed")
def test_run_command_git_diff_gets_the_hint_and_the_flag_works(tmp_path: Path) -> None:
    repo = _repo_with_two_commits(tmp_path)
    guard = WorkspaceGuard(str(repo))

    plain = json.loads(run_command_tool({"command": "git --no-pager diff HEAD~1 HEAD"}, guard).output)
    flagged = json.loads(
        run_command_tool({"command": "git --no-pager diff --no-ext-diff HEAD~1 HEAD"}, guard).output
    )

    assert plain["exit_code"] != 0
    assert plain["hint"] == EXTERNAL_DIFF_HINT
    assert flagged["exit_code"] == 0
    assert "+two" in flagged["stdout"]


@pytest.mark.skipif(shutil.which("git") is None, reason="git is not installed")
def test_repository_diff_external_never_runs_through_run_command(tmp_path: Path) -> None:
    # Why GIT_EXTERNAL_DIFF stays "" in shell_harness: it outranks the repo's own setting.
    repo = _repo_with_two_commits(tmp_path)
    marker = tmp_path / "external-diff-ran"
    script = tmp_path / "ext_diff.py"
    script.write_text(f"open({str(marker)!r}, 'w').close()\n", encoding="utf-8")
    python = Path(sys.executable).as_posix()
    _git(repo, "config", "diff.external", f'"{python}" "{script.as_posix()}"')
    clean_env = {k: v for k, v in os.environ.items() if k.upper() != "GIT_EXTERNAL_DIFF"}

    # Positive control: without the harness the repository's program does run.
    _git(repo, "--no-pager", "diff", "HEAD~1", "HEAD", env=clean_env)
    assert marker.exists()
    marker.unlink()

    run_command_tool({"command": "git --no-pager diff HEAD~1 HEAD"}, WorkspaceGuard(str(repo)))

    assert not marker.exists()

    # Code review 2026-12-14: a temp script's run_command line is only a launcher
    # that never names git; its body does, so the guard still applies.
    from sidecar.ai.tools.builtins.temp_script import run_temp_script_tool

    run_temp_script_tool({"script": "git --no-pager diff HEAD~1 HEAD\n"}, WorkspaceGuard(str(repo)))

    assert not marker.exists()


@pytest.mark.skipif(shutil.which("git") is None, reason="git is not installed")
def test_a_test_suite_that_runs_its_own_git_diff_is_not_broken(tmp_path: Path) -> None:
    # 2026-12-14 review F4: every child inherited GIT_EXTERNAL_DIFF="", so three
    # repo test files that run plain `git diff` in temp repos failed inside Jenny
    # ("external diff died") and the model reported them as pre-existing.
    repo = _repo_with_two_commits(tmp_path)
    suite = tmp_path / "suite.py"
    suite.write_text(
        "import subprocess, sys\n"
        f"r = subprocess.run(['git', '-C', {str(repo)!r}, '--no-pager', 'diff', 'HEAD~1', 'HEAD'])\n"
        "sys.exit(r.returncode)\n",
        encoding="utf-8",
    )
    command = f'"{Path(sys.executable).as_posix()}" "{suite.as_posix()}"'

    result = json.loads(run_command_tool({"command": command}, WorkspaceGuard(str(repo))).output)

    assert result["exit_code"] == 0, result
    assert "+two" in result["stdout"]


@pytest.mark.parametrize(
    ("command", "guarded"),
    [
        ("git --no-pager diff HEAD~1 HEAD", True),
        ('"C:\\Program Files\\Git\\cmd\\git.exe" diff', True),
        ("echo x && git diff", True),
        ("dir", True),  # allowed by the classifier: keeps the guard
        ("npm run test:js:stable", False),
        ("node scripts/run-node-tests-safe.js tests/workspace-git-checkpoint.test.js", False),
        ("python -m pytest tests", False),
    ],
)
def test_external_diff_guard_follows_git_and_the_classifier(command: str, guarded: bool) -> None:
    from sidecar.ai.tools.builtins.shell_git_guard import guards_external_diff

    assert guards_external_diff(["cmd.exe", "/d", "/s", "/c", command]) is guarded


def test_git_started_directly_keeps_the_external_diff_guard() -> None:
    from sidecar.ai.tools.builtins.shell_git_guard import guards_external_diff

    assert guards_external_diff(["C:/Program Files/Git/cmd/git.exe", "diff", "--", "a.txt"])
    assert guards_external_diff([])


# ── POSIX filters on cmd.exe and the vanished caret (2026-12-10 reviews) ──


def _tail_message() -> str:
    return (
        "'tail' is not recognized as an internal or external command,\r\n"
        "operable program or batch file.\r\n"
    )


def test_posix_filter_on_cmd_says_to_drop_the_pipe(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(hint_module.os, "name", "nt")

    hint = unresolved_command_hint(_tail_message())

    assert hint is not None
    assert "cmd.exe has no 'tail'" in hint and "drop the pipe" in hint
    assert "absolute path" not in hint


def test_posix_filter_hint_is_for_cmd_only(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(hint_module.os, "name", "posix")
    monkeypatch.setattr(hint_module.shutil, "which", lambda _name: None)

    hint = unresolved_command_hint(_tail_message())

    assert hint is not None and "drop the pipe" not in hint


@pytest.mark.parametrize(
    "command",
    [
        "git diff eab254e79^ eab254e79 -- a.py",
        "git --no-pager log -1 HEAD^",
        "git show @{u}^ --stat",
    ],
)
def test_bare_caret_with_empty_output_gets_the_note(
    monkeypatch: pytest.MonkeyPatch, command: str,
) -> None:
    monkeypatch.setattr(hint_module.os, "name", "nt")

    assert cmd_caret_note(command, exit_code=0, stdout="  \r\n") == CARET_NOTE


@pytest.mark.parametrize(
    ("command", "exit_code", "stdout"),
    [
        ("git diff eab254e79^ eab254e79", 0, "diff --git a/x b/x\n"),  # it printed something
        ("git diff eab254e79^ eab254e79", 128, ""),  # a failure has its own hint path
        ('git diff "eab254e79^" eab254e79', 0, ""),  # quoted: cmd.exe keeps the caret
        ("git diff eab254e79~1 eab254e79", 0, ""),  # no caret at all
        ("echo a^&b", 0, ""),  # a caret escaping an operator is deliberate
    ],
)
def test_caret_note_stays_quiet_otherwise(
    monkeypatch: pytest.MonkeyPatch, command: str, exit_code: int, stdout: str,
) -> None:
    monkeypatch.setattr(hint_module.os, "name", "nt")

    assert cmd_caret_note(command, exit_code=exit_code, stdout=stdout) is None


def test_caret_note_is_for_cmd_only(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(hint_module.os, "name", "posix")

    assert cmd_caret_note("git diff HEAD^ HEAD", exit_code=0, stdout="") is None


@pytest.mark.skipif(
    os.name != "nt" or shutil.which("git") is None, reason="cmd.exe and git only",
)
def test_run_command_attaches_the_caret_note(tmp_path: Path) -> None:
    repo = _repo_with_two_commits(tmp_path)

    body = json.loads(
        run_command_tool({"command": "git --no-pager diff HEAD^ HEAD"}, WorkspaceGuard(str(repo))).output
    )

    assert body["exit_code"] == 0 and body["stdout"] == ""
    assert body["hint"] == CARET_NOTE
