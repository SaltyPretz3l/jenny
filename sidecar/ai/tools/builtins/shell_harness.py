"""Shared shell environment and bounded output helpers; independent of shell owners."""

from __future__ import annotations

import logging
import os
import re
import time
from collections.abc import Mapping
from pathlib import Path

from sidecar.ai.config import read_environment_value
from sidecar.ai.error_codes import CMP_TOOL_COMMAND_BLOCKED
from sidecar.ai.tools.command_overlay import (
    apply_command_overlay,
    container_command_argv,
    in_container,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.distill import (
    FILTER_SNIFF_CHARS,
    FULL_OUTPUT_PATH_PLACEHOLDER,
    MAX_DISTILL_INPUT_CHARS,
    distill_command_output,
    is_distill_enabled,
    open_omission_store,
    select_filter,
)
from sidecar.ai.tools.workspace_store import GuardedWorkspaceStore, WorkspaceStoreKind

logger = logging.getLogger(__name__)

_NONINTERACTIVE_ENV = {
    "PAGER": "cat",
    "GIT_OPTIONAL_LOCKS": "0",
    "GIT_PAGER": "cat",
    "GIT_EDITOR": "false",
    "GIT_SEQUENCE_EDITOR": "false",
    "GIT_TERMINAL_PROMPT": "0",
    # Empty on purpose: it outranks a repository's `diff.external`, and git stops
    # rather than run anything. `--no-ext-diff` gets past it (shell_command_hint
    # says so); dropping the variable would let repo config launch a program.
    "GIT_EXTERNAL_DIFF": "",
    "GCM_INTERACTIVE": "never",
}
_MIDDLE_MARKER = "\n...[middle truncated]\n"
# cmd.exe (and CreateProcess through NeedCurrentDirectoryForExePath) resolves a
# bare command name from the current directory before PATH unless this is set.
# An opened repository that ships `git.cmd` or `ls.bat` would otherwise run in
# place of the allowlisted tool the classifier admitted by name.
_NO_CWD_EXE_LOOKUP = {"NoDefaultCurrentDirectoryInExePath": "1"}
_NO_CWD_EXE_LOOKUP_UPPER = frozenset(key.upper() for key in _NO_CWD_EXE_LOOKUP)


# One program and plain arguments: text that cmd.exe and the container's sh read the same way.
_SAME_IN_BOTH_SHELLS = re.compile(r"[A-Za-z0-9_./:@+-]+(?: [A-Za-z0-9_./:@+,=%-]+)*\Z")
CONTAINER_SHELL_NAME = "sh (dev container)"


def container_shell() -> str | None:
    """The shell name to report for a command that runs in the dev container."""
    return CONTAINER_SHELL_NAME if in_container() else None


def container_argv(
    command: str, cwd: object, classification: Mapping[str, str] | None,
) -> list[str] | None:
    """What to start for a command that runs in the open dev container, or None on this PC.

    The approval decision read the command as this PC's shell would. On Windows that is
    cmd.exe, and the container runs sh: text cmd.exe takes literally (``$(...)``, a
    backtick, ``^&``) is live in sh. So a command that was allowed without a person
    runs in the container only when both shells read it the same way; anything else is
    refused here, before a process exists.
    """

    argv = container_command_argv(command, cwd)
    if argv is None:
        return None
    allowed_unasked = classification is not None and classification.get("verdict") == "allowed"
    if os.name == "nt" and allowed_unasked and _SAME_IN_BOTH_SHELLS.match(command.strip()) is None:
        raise ToolExecutionFailure(
            code=CMP_TOOL_COMMAND_BLOCKED,
            message=(
                "this command runs in the project's dev container under sh, and it was not "
                "approved by a person: only one plain command with plain arguments runs that "
                "way (no quotes, pipes, redirects, variables or operators). Run it as separate "
                "plain commands."
            ),
            retryable=False,
            error_details={"failure_class": "bad_arguments", "effects": "none"},
        )
    return argv


def noninteractive_env(
    base: Mapping[str, str], *, guard_external_diff: bool = True
) -> dict[str, str]:
    """Copy inherited values and override settings that could require interaction.

    ``guard_external_diff=False`` leaves ``GIT_EXTERNAL_DIFF`` as inherited. The
    caller decides (``shell_git_guard.guards_external_diff``): the empty value protects
    a git command Jenny would run without asking, but every child inherits it, so
    an approved test suite that runs plain ``git diff`` in its own temp repos
    failed with "external diff died" (2026-12-14 session review, F4).
    """
    overrides = dict(_NONINTERACTIVE_ENV)
    if not guard_external_diff:
        overrides.pop("GIT_EXTERNAL_DIFF")
    env = dict(base)
    if os.name == "nt":
        env = {key: value for key, value in env.items() if key.upper() not in overrides}
    env.update(overrides)
    return env


def head_tail(text: str, *, head: int, tail: int, marker: str) -> str:
    """Keep both edges, inserting the caller's marker only when over budget."""
    if len(text) <= head + tail:
        return text
    return text[:head] + marker + (text[-tail:] if tail else "")


def powershell_directory() -> Path | None:
    """Canonical Windows PowerShell directory, when it exists on this host."""
    system_root = read_environment_value("SystemRoot") or read_environment_value("windir")
    if not system_root:
        return None
    candidate = Path(system_root) / "System32" / "WindowsPowerShell" / "v1.0"
    return candidate if (candidate / "powershell.exe").is_file() else None


def shell_environment(
    directory: Path | None, *, guard_external_diff: bool = True
) -> dict[str, str] | None:
    """Keep the legacy Windows PATH repair and optionally disable interaction."""
    # The project environment for this call goes in first, so the PATH repair and the
    # safety settings below are applied over it.
    inherited = apply_command_overlay(dict(os.environ))
    env = None
    if os.name == "nt":
        # Windows names are case-insensitive: drop any inherited spelling first.
        env = {key: value for key, value in inherited.items()
               if key.upper() not in _NO_CWD_EXE_LOOKUP_UPPER}
        env.update(_NO_CWD_EXE_LOOKUP)
        if directory is not None:
            entries = [entry for entry in (env.get("PATH") or "").split(os.pathsep) if entry]
            if not any(os.path.normcase(os.path.normpath(entry)) ==
                       os.path.normcase(os.path.normpath(str(directory))) for entry in entries):
                env["PATH"] = os.pathsep.join([*entries, str(directory)])
    return noninteractive_env(
        env if env is not None else inherited, guard_external_diff=guard_external_diff
    )


def background_spawn_environment(*, guard_external_diff: bool = True) -> dict[str, str] | None:
    """The background job's noninteractive environment."""
    return shell_environment(powershell_directory(), guard_external_diff=guard_external_diff)


def truncate_stream(value: str, *, failure: bool = False, display_path: str | None = None) -> str:
    """Preserve a root cause and final summary, pointing to persisted output if available."""
    marker = _middle_marker(display_path)
    head, tail = (6_000, 14_000) if failure else (14_000, 6_000)
    return head_tail(value, head=head, tail=tail, marker=marker)


def _middle_marker(display_path: str | None) -> str:
    if display_path:
        return f"\n...[middle truncated; full output: {display_path}]\n"
    return _MIDDLE_MARKER


def distill_background_output(
    *, command: str, stdout: str, stderr: str, job_id: str, store: GuardedWorkspaceStore,
) -> tuple[str, str, bool]:
    """Model-facing streams of a finished job, distilled like foreground ``run_command`` output.

    Takes already-redacted streams. Returns ``(stdout, stderr, distilled)``; when *distilled* the
    markers still carry ``FULL_OUTPUT_PATH_PLACEHOLDER`` for the caller to fill with the path of the
    verbatim capture. Any failure or a no-op run returns the input streams unchanged.
    """
    if not is_distill_enabled() or len(stdout) + len(stderr) > MAX_DISTILL_INPUT_CHARS:
        return stdout, stderr, False
    try:
        sniff = (f"{stdout}\n{stderr}" if stderr else stdout)[:FILTER_SNIFF_CHARS]
        if select_filter(command=command, content=sniff) is None:
            return stdout, stderr, False
        result = distill_command_output(
            stdout=stdout, stderr=stderr, command=command,
            store=open_omission_store(store), source=job_id,
        )
    except Exception:  # noqa: BLE001 - fallback-to-raw is the invariant
        logger.warning("background output distillation failed; using raw output", exc_info=True)
        return stdout, stderr, False
    if result.distilled:
        return result.stdout, result.stderr, True
    return stdout, stderr, False


def point_markers_at_capture(
    distilled: tuple[str, str], raw: tuple[str, str], capture_path: str | None,
) -> tuple[str, str]:
    """Fill the distilled markers with the capture's path; the raw streams when there is none."""
    if capture_path is None:  # the markers would point at nothing
        return raw
    stdout, stderr = distilled
    return (
        stdout.replace(FULL_OUTPUT_PATH_PLACEHOLDER, capture_path),
        stderr.replace(FULL_OUTPUT_PATH_PLACEHOLDER, capture_path),
    )


def sweep_stale_job_dirs(store: GuardedWorkspaceStore, *, retention_seconds: float) -> None:
    """Delete background job directories whose status has not changed within the retention."""
    cutoff = time.time() - max(0, retention_seconds)
    try:
        children = store.list_entries(store.resolve(WorkspaceStoreKind.TOOL_RESULTS))
    except ToolExecutionFailure:
        return
    for child in children:
        if not child.is_directory:
            continue
        try:
            status = store.stat(store.child(child.ref, "status.json"))
            mtime_ns = status.mtime_ns if status is not None else child.mtime_ns
        except ToolExecutionFailure:
            continue
        if (mtime_ns / 1_000_000_000) >= cutoff:
            continue
        try:
            outcome = store.delete(child.ref, recursive=True)
            if not outcome.removed:
                logger.debug("stale background job output remained quarantined")
        except ToolExecutionFailure:
            logger.debug("failed to sweep stale background shell job output", exc_info=True)


def background_output(
    value: str, *, cap: int, failure: bool = False, display_path: str | None = None,
) -> tuple[str, bool]:
    """Fit both edges and the marker in the existing persisted status envelope."""
    if len(value) <= cap:
        return value, False
    marker = _middle_marker(display_path)
    budget = cap + len("\n...[truncated]") - len(marker)
    head = int(budget * (0.3 if failure else 0.7))
    return head_tail(value, head=head, tail=budget - head, marker=marker), True
