"""Actionable hints for a command the shell could not resolve (with a specific one
for POSIX filters cmd.exe lacks), a git diff that hit the harness's disabled
external diff, and a cmd.exe command whose bare ``^`` vanished.

Split from ``shell.py`` (file-size ceiling). run_command and
check_background_job attach the hint to a failed result; run_command also
attaches the caret note to a cmd.exe success that printed nothing.
"""

from __future__ import annotations

import os
import re
import shutil
from pathlib import Path

from sidecar.ai.tools.builtins.shell_harness import powershell_directory as _powershell_directory


# shell.py keeps its own copy: its tests fake the platform through shell.os.
def _shell_name() -> str:
    return "cmd.exe" if os.name == "nt" else "/bin/sh"


# Name groups are bounded (longer names are refused below anyway) and the
# POSIX form starts only at a token boundary: an unbounded ``[^\s:]+`` tried at
# every offset of a long space-free stdout line backtracked quadratically
# (14 s for 80 KB).
_UNRESOLVED_COMMAND_RE = re.compile(
    r"'([^'\r\n]{1,64})' is not recognized as an internal or external command"
    r"|(?<![^\s:])([^\s:]{1,64}): (?:command not found|not found)"
    r"|The term ['\"]([^'\"\r\n]{1,64})['\"] is not recognized as (?:the |a )?name of a cmdlet",
    re.IGNORECASE,
)
# The name comes from command output (untrusted) and is echoed into the
# trusted-looking ``hint``: only a short bare program name qualifies.
_HINT_COMMAND_NAME_RE = re.compile(r"[A-Za-z0-9_.\-]{1,64}")
# cmd.exe's default PATHEXT; a hint does not need the live value (env reads stay in config.py).
_WINDOWS_PROGRAM_EXTENSIONS = (".com", ".exe", ".bat", ".cmd")
# shell_harness sets GIT_EXTERNAL_DIFF="" on purpose: the variable outranks a
# repository's own `diff.external`, so a cloned repo cannot make an auto-allowed
# `git diff` run its program. Git then tries to launch the empty program and
# stops, and only `--no-ext-diff` gets past it (2026-12-10 session: the model
# had to guess the flag). The harness does not add the flag itself: an approval
# binds the command text it showed.
_EXTERNAL_DIFF_DIED_RE = re.compile(r"external diff died")
EXTERNAL_DIFF_HINT = (
    "Jenny turns off external diff programs for the commands it runs, so git stopped "
    "here. Add --no-ext-diff to git diff, git show or git log -p (for example: git "
    "--no-pager diff --no-ext-diff <base> <head> -- <path>), or use the git_show tool "
    "for one commit's changes."
)
# POSIX text filters a model pipes into out of habit; cmd.exe has none of them
# (both 2026-12-10 review sessions piped pytest into `tail`). run_command keeps
# the start and end of long output already, so the pipe is never needed.
_POSIX_FILTERS = frozenset({"tail", "head", "grep", "wc", "sed", "awk", "cut", "less"})
_POSIX_FILTER_HINT = (
    "cmd.exe has no {name!r}. run_command already keeps the start and end of long output "
    "and then saves the full text at full_output_path, so drop the pipe and run the command "
    "on its own; search saved output with read_file or grep_search, or use findstr."
)
# A ref like abc123^ loses its caret in cmd.exe (an escape character there), so
# `git diff abc123^ abc123` diffs a commit against itself: exit 0, no output.
# Double-quoted text keeps its caret, so quoted spans are left out of the check.
_QUOTED_SPAN_RE = re.compile(r'"[^"]*"')
_BARE_TRAILING_CARET_RE = re.compile(r"(?<=[\w}])\^(?=\s|$)")
CARET_NOTE = (
    "cmd.exe treats ^ as an escape character and removed it, so this command did not run "
    "as written (a git ref like abc123^ became abc123). Write abc123~1 instead, or use "
    "git_show, which takes ^ safely."
)


def cmd_caret_note(command: str, *, exit_code: object, stdout: str) -> str | None:
    """The note for a cmd.exe command whose bare ``^`` vanished and printed nothing."""
    if os.name != "nt" or exit_code != 0 or (stdout or "").strip():
        return None
    unquoted = _QUOTED_SPAN_RE.sub('""', command or "")
    return CARET_NOTE if _BARE_TRAILING_CARET_RE.search(unquoted) else None


def unresolved_command_hint(  # noqa: PLR0911 - one return per hint case.
    output: str, *, cwd: Path | None = None,
) -> str | None:
    """Turn a bare shell "not recognized" line into actionable guidance.

    Without this the model sees only the shell's own message, concludes it
    should retry with a full path, announces that, and burns another turn.
    ``output`` is stderr, then stdout: ``2>&1`` moves the shell's message there.
    A git diff stopped by the disabled external diff gets ``EXTERNAL_DIFF_HINT``.
    """
    if _EXTERNAL_DIFF_DIED_RE.search(output or ""):
        return EXTERNAL_DIFF_HINT
    match = _UNRESOLVED_COMMAND_RE.search(output or "")
    if match is None or not (
        name := (match.group(1) or match.group(2) or match.group(3) or "").strip()
    ) or _HINT_COMMAND_NAME_RE.fullmatch(name) is None:
        return None
    local = _working_directory_program_hint(name, cwd)
    if local is not None:
        return local
    powershell_error = match.group(3) is not None
    if not powershell_error and os.name == "nt" and name.lower() in _POSIX_FILTERS:
        return _POSIX_FILTER_HINT.format(name=name)
    resolved = shutil.which(name)
    if resolved:
        if powershell_error:
            escaped = resolved.replace("'", "''")
            return f"{name!r} was not found by PowerShell; invoke the executable as & '{escaped}'."
        return f"{name!r} is not on this shell's PATH; invoke it as {resolved!r}."
    if name.lower() in {"powershell", "powershell.exe", "pwsh", "pwsh.exe"}:
        directory = _powershell_directory()
        if directory is not None:
            return (
                f"{name!r} is not on this shell's PATH; invoke it as "
                f"{str(directory / 'powershell.exe')!r}."
            )
    if powershell_error:
        return (
            f"{name!r} was not found by PowerShell. Check Get-Command, the command spelling, "
            "and installation; use & 'absolute executable path' for commands outside the "
            "constructed tool PATH."
        )
    return (
        f"{name!r} could not be resolved by {_shell_name()}. Use an absolute "
        "path, or a different tool for this step."
    )


def _working_directory_program_hint(name: str, cwd: Path | None) -> str | None:
    """Name the ``.\\`` form when the program sits in the command's directory.

    The harness sets NoDefaultCurrentDirectoryInExePath (shell_harness), so
    cmd.exe never runs a program from the current directory by bare name; the
    2026-11-03 session hit that six times. ``name`` is a bare file name
    (_HINT_COMMAND_NAME_RE), so the lookup stays inside ``cwd``.
    """
    if cwd is None:
        return None
    candidates = [name]
    if os.name == "nt" and not Path(name).suffix:
        candidates += [name + extension for extension in _WINDOWS_PROGRAM_EXTENSIONS]
    if not any((cwd / candidate).is_file() for candidate in candidates):
        return None
    prefix = ".\\" if os.name == "nt" else "./"
    return (
        f"{name!r} is in the working directory, but this shell does not run programs "
        f"from the current directory by bare name. Run it as {prefix}{name}."
    )
