"""Read-only shell forms the classifier admits beyond its executable allowlists.

Local models start most commands with ``cd /d <project> && ...`` and probe
versions with ``python --version``; each of those asked for approval although
nothing in them writes (2026-12-11 session review: every card in a read-only
bug hunt was a ``cd`` prefix). This module returns a verdict for:

- ``cd`` / ``chdir`` with exactly one operand (``/d`` allowed for cmd.exe). The
  workspace scope check (``shell_path_scope``) resolves the operand and every
  later argument against each directory the chain may run in, so a ``cd`` out
  of the project, or into a link that leaves it, still asks.
- ``findstr``, unless ``/f:``, ``/g:`` or ``/d:`` names a file or directory list
  the scope check cannot see.
- ``<tool> --version`` for the interpreters that otherwise need approval, with
  no other argument (a ``2>nul`` redirect aside). Not cargo, rustc or go: a
  rustup proxy or a ``go.mod`` toolchain line can download a toolchain first;
  not dotnet: a project ``global.json`` can pick the SDK that runs.
  The shell harness turns off cmd.exe's current-directory lookup, so a
  ``python.bat`` in the project is not what runs.
- ``git grep`` with ``-O`` / ``--open-files-in-pager``, which runs a program:
  approval. Plain ``git grep`` is a git read verb in ``shell_security``.

It returns ``(allowed, reason)`` or ``None`` (no opinion). It does not check
for blocked patterns, substitution or redirects: ``shell_security`` must run
those first, so its caller never reaches here for such a command.
"""

from __future__ import annotations

import re

from sidecar.ai.tools.builtins.shell_security_tokens import (
    _strip_surrounding_quotes,
    is_null_device,
)

_CD_EXECUTABLES = frozenset({"cd", "chdir"})
_VERSION_PROBE_EXECUTABLES = frozenset({
    "node", "npm", "npx", "python", "python3", "py", "pip", "pip3", "java", "javac",
})
_FINDSTR_LIST_OPTIONS = frozenset("fgd")
_REDIRECT_PREFIX_RE = re.compile(r"\d*>>?")
_GIT_PAGER_LONG_OPTION = "--open-files-in-pager"
# A cd operand cmd.exe or PowerShell would expand or split (wildcards, `%VAR%`, `!VAR!`,
# `(cmd)`, `$x`, `@(...)`, delimiters), or a component Win32 rewrites (`...`, a trailing
# dot or space): the directory cannot be checked.
_UNCHECKABLE_CD_RE = re.compile(
    r"[*?\[%!()$@{},;=]|(?:^|[\\/])(?:\.{3,}|[^\\/]*[^.\\/][. ])(?:[\\/]|$)"
)


def read_extra_verdict(
    executable: str, argv: list[str], *, powershell: bool = False
) -> tuple[bool, str] | None:
    """``(allowed, reason)`` for a form this module owns, else ``None``."""
    arguments = [_strip_surrounding_quotes(token) for token in argv[1:]]
    if executable in _CD_EXECUTABLES:
        return _cd_verdict(argv[0], arguments, powershell=powershell)
    if executable == "findstr":
        listed = [arg for arg in arguments if _findstr_list_option(arg)]
        if listed:
            return False, f"findstr reads a file or directory list: {listed[0]}"
        return True, "known safe executable: findstr"
    probe = [arg for arg in arguments if not _null_redirect(arg, powershell=powershell)]
    if executable in _VERSION_PROBE_EXECUTABLES and probe == ["--version"]:
        return True, f"version probe: {executable}"
    if executable == "git" and "grep" in (arg.lower() for arg in arguments):
        return _git_grep_verdict(arguments)
    return None


def _git_grep_verdict(arguments: list[str]) -> tuple[bool, str] | None:
    pre_dash = arguments[: arguments.index("--")] if "--" in arguments else arguments
    if any(map(_git_pager_option, pre_dash)):
        return False, "git grep pager option runs a program"
    if any(_git_grep_untracked_option(arg) for arg in pre_dash):
        return False, "git grep searches untracked or ignored files"
    return None


def cd_operand(argv: list[str], *, powershell: bool = False) -> str | None:
    """The directory a ``cd``/``chdir`` segment changes to, or ``None``."""
    if not argv or _strip_surrounding_quotes(argv[0]).lower() not in _CD_EXECUTABLES:
        return None
    operands = _cd_operands([_strip_surrounding_quotes(t) for t in argv[1:]], powershell)
    return operands[0] if len(operands) == 1 else None


def _cd_operands(arguments: list[str], powershell: bool) -> list[str]:
    return [arg for arg in arguments if powershell or arg.lower() != "/d"]


def _cd_verdict(command_word: str, arguments: list[str], *, powershell: bool) -> tuple[bool, str]:
    if _strip_surrounding_quotes(command_word).lower() not in _CD_EXECUTABLES:
        # `cd.exe` is not the builtin, and cd_operand would not follow it.
        return False, f"not the cd builtin: {command_word}"
    operands = _cd_operands(arguments, powershell)
    if len(operands) != 1 or not operands[0] or operands[0].startswith("-"):
        # No operand goes home (sh, PowerShell); `cd -` goes back; more than one
        # operand is a path with spaces cmd.exe would join: none is checkable.
        return False, "cd needs exactly one directory operand"
    if _UNCHECKABLE_CD_RE.search(operands[0]):
        return False, "cd operand the shell would rewrite"
    return True, "changes directory"


def _null_redirect(argument: str, *, powershell: bool) -> bool:
    match = _REDIRECT_PREFIX_RE.match(argument)
    return match is not None and is_null_device(argument[match.end():], powershell=powershell)


def _git_pager_option(argument: str) -> bool:
    """``-O[pager]`` (also in a cluster such as ``-nO``), ``--open-files-in-pager`` or any
    abbreviation git accepts for it (``--op=sh``)."""
    name = argument.split("=", 1)[0].lower()
    if name.startswith("--") and name != "--" and _GIT_PAGER_LONG_OPTION.startswith(name):
        return True
    return argument.startswith("-") and not argument.startswith("--") and "O" in argument


def _git_grep_untracked_option(argument: str) -> bool:
    """``--no-index`` or ``--untracked`` (or any unique prefix git accepts) in ``git grep`` (JB-112/134)."""
    lowered = argument.split("=", 1)[0].lower()
    if lowered.startswith("--no-i") and "--no-index".startswith(lowered):
        return True
    return lowered.startswith("--u") and "--untracked".startswith(lowered)


def _findstr_list_option(argument: str) -> bool:
    if not argument.startswith("/") or ":" not in argument:
        return False
    switches = argument[1 : argument.index(":")].lower()
    return bool(_FINDSTR_LIST_OPTIONS.intersection(switches))


__all__ = ["cd_operand", "read_extra_verdict"]
