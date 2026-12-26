"""Which git protections a shell command gets (2026-12-14 harness review, F4 and F7).

``guards_external_diff`` decides whether a process runs with
``GIT_EXTERNAL_DIFF=""``; ``runs_git_hooks`` whether a foreground command is a
git subcommand that runs repository hooks and so gets the longer timeout.
"""

from __future__ import annotations

import contextlib
import contextvars
import re
from collections.abc import Iterator, Sequence

from sidecar.ai.tools.builtins.shell_command_split import split_compound_command
from sidecar.ai.tools.builtins.shell_security import (
    CommandVerdict,
    _skip_git_global_options,
    classify_command,
)

# A git subcommand that runs repository hooks: this repo's pre-commit suite takes
# ~18 s, and the 10 s default stopped `git commit` mid-hook (F7).
GIT_HOOK_TIMEOUT_SECONDS = 300.0
_GIT_HOOK_SUBCOMMANDS = frozenset(
    {"commit", "merge", "rebase", "cherry-pick", "am", "revert", "pull", "push"}
)
_GIT_NAMES = frozenset({"git", "git.exe", "git.cmd"})
_COMMAND_TOKEN_SPLIT = re.compile(r"[\s&|;()<>]+")
# The body of a run_temp_script call, whose run_command line is only a launcher.
_SCRIPT_BODY: contextvars.ContextVar[str] = contextvars.ContextVar(
    "shell_script_body", default=""
)


def names_git(word: str) -> bool:
    """True when *word* (quoted or a path) names the git executable."""
    return word.strip("\"'`").replace("\\", "/").rsplit("/", 1)[-1].lower() in _GIT_NAMES


@contextlib.contextmanager
def script_body_for_guard(body: str) -> Iterator[None]:
    """While a temp script runs, its body counts toward ``guards_external_diff``."""
    token = _SCRIPT_BODY.set(body)
    try:
        yield
    finally:
        _SCRIPT_BODY.reset(token)


def guards_external_diff(argv: Sequence[str]) -> bool:
    """Whether a process started with *argv* gets ``GIT_EXTERNAL_DIFF=""`` (F4).

    The empty value stops a repository's ``diff.external`` from launching a
    program, which matters for a git command Jenny may run without asking. It is
    kept for git started directly, for any shell command (or temp script body)
    that names git, and for any command the classifier reads as allowed. A
    command that needs approval and never names git (a test suite, an npm
    script) already runs project code, so the guard protects nothing there; it
    only broke the suite's own ``git diff`` in temp repos ("external diff died").
    """
    if not argv:
        return True
    if any(names_git(word) for word in argv[:-1]):
        return True
    command = argv[-1]
    for text in (command, _SCRIPT_BODY.get()):
        if any(names_git(token) for token in _COMMAND_TOKEN_SPLIT.split(text)):
            return True
    try:
        return classify_command(command).verdict is not CommandVerdict.NEEDS_APPROVAL
    except Exception:  # noqa: BLE001 - an unreadable command keeps the guard
        return True


def _quoted_words(text: str) -> list[str]:
    """Words of *text*, a quote anywhere grouping spaces and then dropped.

    ``-C "C:\\my repo"``, ``-c user.name="Jenny Bot"`` and a quoted program path
    each stay one word; backslashes stay literal, as cmd.exe reads them.
    """
    words: list[str] = []
    current: list[str] = []
    quote = ""
    for char in text:
        if quote:
            if char == quote:
                quote = ""
            else:
                current.append(char)
        elif char in "\"'":
            quote = char
        elif char.isspace():
            if current:
                words.append("".join(current))
                current = []
        else:
            current.append(char)
    if current:
        words.append("".join(current))
    return words


def runs_git_hooks(command: str) -> bool:
    """True when any segment of *command* is a git subcommand that runs hooks (F7)."""
    for segment in split_compound_command(command):
        words = _quoted_words(segment)
        if not words or not names_git(words[0]):
            continue
        found = _skip_git_global_options(words)
        # An option before the subcommand that is not known: any word may be the subcommand.
        named = [found[0]] if found is not None else [word.lower() for word in words[1:]]
        if not _GIT_HOOK_SUBCOMMANDS.isdisjoint(named):
            return True
    return False
