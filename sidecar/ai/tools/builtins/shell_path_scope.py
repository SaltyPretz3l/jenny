"""Workspace scope of shell command arguments (security review 2026-10-25, item 1).

The command classifier sees only the command string, so a read it allows by
executable name (``type C:\\Users\\me\\.ssh\\id_rsa``, ``cat ../../secret``)
would run without approval and, with a cloud engine, send the file off the
machine. ``find_out_of_root_argument`` names the first argument that resolves
outside the bound workspace root, or that cannot be resolved statically (an
environment variable, a home-directory reference or a PowerShell provider drive),
so the approval seam can ask instead of auto-running. cmd.exe carets are dropped
first, as cmd.exe drops them (``C^:\\x`` is ``C:\\x``).
Resolution uses ``realpath``, so a junction or symlink inside the root that
points outside it counts as outside; a plain relative name is resolved too when
it exists, which is how such a link is found. Redirects inside a token
(``0<file``), ``--opt=value`` and ``-Param:value`` are unwrapped first. The
first operand of a pattern tool (grep, sed, awk) is its pattern or program, not
a file, unless ``-e``/``-f`` moved the pattern into an option. A ``cd`` segment
adds its target as a directory the rest of the chain may run in; every later
argument must stay inside the root from each of them, since a failed or piped
``cd`` leaves the chain where it was.

Fail-closed by design: a false positive costs one approval prompt; this module
never turns a NEEDS_APPROVAL verdict into ALLOWED.
"""

from __future__ import annotations

import glob
import os
import re
from pathlib import Path
from typing import TYPE_CHECKING

from sidecar.ai.tools.builtins.shell_command_split import split_compound_command
from sidecar.ai.tools.builtins.shell_security import (
    ClassificationResult,
    CommandVerdict,
    skip_git_global_options,
)
from sidecar.ai.tools.builtins.shell_security_tokens import (
    _path_basename,
    _split_powershell_commands,
    _strip_surrounding_quotes,
    is_null_device,
)
from sidecar.ai.tools.builtins.shell_words import split_shell_words
from sidecar.ai.tools.workspace_path_identity import (
    is_network_path,
    leads_to_other_pc,
    link_leads_to_other_pc,
)

if TYPE_CHECKING:
    from sidecar.ai.tools.builtins.shell_path_sensitive import SearchDirPolicy

_URL_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*://")
# The variable syntax the running shell expands: cmd.exe (run_command on Windows)
# expands only %NAME% (and %NAME:~0,2% substrings) and leaves `~` alone;
# PowerShell and sh expand $NAME and `~`.
_CMD_VARIABLE_RE = re.compile(r"%[A-Za-z_=][^%\s]*%")  # `%=C:%`: a drive's cwd
_DOLLAR_VARIABLE_RE = re.compile(r"\$\{?(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}?", re.IGNORECASE)
_DRIVE_RE = re.compile(r"^[A-Za-z]:")
# PowerShell provider drives (Env:, HKLM:\..., Cert:\...) read outside any directory. So does a
# provider by its full name: Microsoft.PowerShell.Core\FileSystem::\\host\share (JB-642).
_PROVIDER_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]+:|^[\w.\\/-]+::")
_REDIRECT_RE = re.compile(r"\d*(?:>>?|<)&?")
_SEPARATORS_RE = re.compile(r"[\\/]")
_OPTION_LETTERS_RE = re.compile(r"-[\"']*[A-Za-z0-9]*")
_MAX_OPTION_LETTERS = 16
_UNC_RE = re.compile(r"^[\\/]{2}")
_WINDOWS_SWITCH_RE = re.compile(r"^/[A-Za-z?](?::|$)")
_PATTERN_TOOLS = frozenset(
    {"grep", "egrep", "fgrep", "rg", "sed", "awk", "gawk", "mawk", "findstr"}
)
# Here `-e` takes the rest of its word as the pattern: `-e"\bfoo"` names no file.
_PATTERN_LETTER_TOOLS = frozenset({"grep", "egrep", "fgrep", "rg"})
# findstr `/c:text` and `/g:file` carry the pattern in the option, so no operand is the pattern.
_PATTERN_OPTION_RE = re.compile(
    r"^-(?:e|[a-z0-9]*f)|^--(?:regexp|file|expression)|^/[a-z]*[cg]:", re.IGNORECASE
)
# findstr switches have several letters (`/off`, `/offline`, `/si`); unquoted, they are options.
_FINDSTR_SWITCH_RE = re.compile(r"^/[A-Za-z]+(?::\S*)?$")
# Above this many words the check stops resolving and asks (bounds the approval seam).
MAX_CHECKED_TOKENS = 512
# Directories a chain may run in after its `cd` segments; past this it asks.
MAX_RUN_DIRECTORIES = 8


def _pieces(token: str, *, cmd: bool, tool: str = "") -> list[str]:
    """The values a token may name a path with: redirect targets, `--opt=` and `-Param:` values."""
    if cmd:
        token = token.replace("^", "")
    pieces = []
    for raw in _REDIRECT_RE.split(_strip_surrounding_quotes(token)):
        value = _strip_surrounding_quotes(raw)
        if value.startswith("-"):
            option_value = re.split(r"[=:]", value, maxsplit=1)[1:]
            attached = _attached_values(value, tool)
            value = _strip_surrounding_quotes(option_value[0]) if option_value else ""
            pieces.extend([value, *attached] if value else attached)
        elif value:
            pieces.append(value)
    if cmd:
        # A program built for a Unix shell groups by `'` too: `.e'n'v` is `.env` there.
        pieces.extend([piece.replace("'", "") for piece in pieces if "'" in piece])
    return pieces


def _attached_values(option: str, tool: str) -> list[str]:
    """What a short option may carry in its own word: ``-C../other``, ``-rf.env`` (JB-493).

    Which letters are options is the program's to know, so every place where the value may
    start among the first letters counts.
    """
    if option.startswith("--"):
        return []
    letters = _OPTION_LETTERS_RE.match(option)
    first_other = min(letters.end() if letters else 1, _MAX_OPTION_LETTERS)
    values = [
        option[at:] for at in range(2, first_other + 1)
        if tool not in _PATTERN_LETTER_TOOLS or "e" not in option[1:at]
    ]
    # `cut -d/` and `sort -t/`: a lone separator is not a folder.
    return [value for value in values if value and value.strip("\\/\"'")]


def _is_option(token: str, *, windows: bool) -> bool:
    value = _strip_surrounding_quotes(token)
    return value.startswith("-") or (windows and _WINDOWS_SWITCH_RE.match(value) is not None)


def _path_like(value: str, *, windows: bool) -> bool:
    if ".." in _SEPARATORS_RE.split(value):
        return True
    if windows:
        if _DRIVE_RE.match(value) or value.startswith("\\"):
            return True
        # `/s`, `/b` are cmd switches; `/etc/x` is a path on the current drive.
        return value.startswith("/") and _SEPARATORS_RE.search(value[1:]) is not None
    return value.startswith("/")


def _unresolvable(value: str, *, cmd: bool, powershell: bool) -> bool:
    r"""A value the shell rewrites before use, so its path cannot be checked here.

    `%USERPROFILE%\.ssh`, `$HOME/.ssh` and `Env:` qualify; git's `--format=%h%n`
    and PowerShell's `$_.Name` do not.
    """
    if powershell and _PROVIDER_RE.match(value):
        return True
    if not cmd and value.startswith("~"):
        return True
    match = (_CMD_VARIABLE_RE if cmd else _DOLLAR_VARIABLE_RE).search(value)
    return match is not None and (
        match.group(0) == value or _SEPARATORS_RE.search(value, match.end()) is not None
    )


def _segments(
    command: str, *, powershell: bool, windows: bool = os.name == "nt"
) -> list[list[str]] | None:
    split = _split_powershell_commands if powershell else split_compound_command
    argvs = []
    for segment in split(command):
        words = split_shell_words(segment, powershell=powershell, windows=windows)
        if words is None:
            return None
        argvs.append(words)
    return argvs


def _tool_name(argv: list[str]) -> str:
    if not argv:
        return ""
    return _path_basename(_strip_surrounding_quotes(argv[0])).lower().removesuffix(".exe")


def _checked_tokens(argv: list[str], *, windows: bool) -> list[str]:
    """The words of one command that may name files: all but a pattern tool's pattern."""
    if not argv:
        return []
    tool = _tool_name(argv)
    args = argv[1:]
    if tool not in _PATTERN_TOOLS or any(_PATTERN_OPTION_RE.match(arg) for arg in args):
        return argv
    for index, arg in enumerate(args):
        if not _is_option(arg, windows=windows) and not (
            tool == "findstr" and _FINDSTR_SWITCH_RE.match(arg)
        ):
            # `grep x<C:\secret` reads stdin from a file: a redirect is never a pattern.
            if _REDIRECT_RE.search(arg):
                return argv
            return [argv[0], *args[:index], *args[index + 1:]]
    return argv


def _cd_operand(argv: list[str], *, powershell: bool) -> str | None:
    # Imported on use: the sidecar's boot import graph stays without it.
    from sidecar.ai.tools.builtins.shell_read_extras import cd_operand

    return cd_operand(argv, powershell=powershell)


def _bases_after(argv: list[str], bases: list[Path], *, cmd: bool, powershell: bool) -> list[Path]:
    """Every folder the next command may run in, once this one may have changed folder."""
    target = _cd_operand(argv, powershell=powershell)
    if target is None or not bases:
        return bases
    target = target.replace("^", "") if cmd else target  # cmd.exe drops carets
    target = _unquote_shell_value(target, cmd=cmd, powershell=powershell)
    return list(dict.fromkeys([*bases, *(base / target for base in bases)]))


def _names_other_pc(value: str, *, windows: bool) -> bool:
    """A share or device name. Never looked up: that would open it over SMB."""
    return windows and (_UNC_RE.match(value) is not None or is_network_path(value))


def find_out_of_root_argument(
    command: str,
    *,
    root: str | None,
    cwd: str | None = None,
    powershell: bool = False,
    windows: bool = os.name == "nt",
) -> str | None:
    """Return the first argument naming a path outside *root*, or ``None``.

    With no bound root every path-like argument counts as outside.
    """
    if root and cwd and leads_to_other_pc(root, cwd):
        return cwd  # before anything is looked up from there (JB-617)
    argvs = _segments(command.strip(), powershell=powershell, windows=windows)
    if argvs is None:
        return command.strip()
    if sum(len(_checked_tokens(argv, windows=windows)) for argv in argvs) > MAX_CHECKED_TOKENS:
        return f"more than {MAX_CHECKED_TOKENS} arguments"
    cmd = windows and not powershell
    bases = [Path(root, cwd or "")] if root else []
    bound = os.path.normcase(os.path.realpath(root)) if root else ""
    seen: set[tuple[str, int]] = set()
    for argv in argvs:
        for token in _checked_tokens(argv, windows=windows):
            for value in _pieces(token, cmd=cmd, tool=_tool_name(argv)):
                if (value, len(bases)) in seen or _URL_RE.match(value):
                    continue
                seen.add((value, len(bases)))
                if _outside(value, bases, bound, powershell=powershell, windows=windows):
                    return value
        bases = _bases_after(argv, bases, cmd=cmd, powershell=powershell)
        if len(bases) > MAX_RUN_DIRECTORIES:
            return f"more than {MAX_RUN_DIRECTORIES} directories to check"
    return None


def _outside_single(
    value: str, bases: list[Path], bound: str, *, powershell: bool, windows: bool
) -> bool:
    cmd = windows and not powershell
    if is_null_device(value, powershell=powershell, windows=windows):
        return False  # `2>nul`: Windows resolves NUL in every directory
    if _unresolvable(value, cmd=cmd, powershell=powershell) or _names_other_pc(
        value, windows=windows
    ):
        return True
    path_like = _path_like(value, windows=windows)
    if not bases:
        return path_like
    for base in bases:
        # An existing relative name may be a junction or symlink out of the root.
        target = os.fspath(base / value)
        if link_leads_to_other_pc(base / value, Path(bound)):
            return True
        if (path_like or os.path.lexists(target)) and not _inside(target, bound):
            return True
    return False


def _outside(value: str, bases: list[Path], bound: str, *, powershell: bool, windows: bool) -> bool:
    """Whether *value* (raw or unquoted) names a path outside the root from *bases*."""
    cmd = windows and not powershell
    unquoted = _unquote_shell_value(value, cmd=cmd, powershell=powershell)
    variants = (value,) if unquoted == value else (value, unquoted)
    return any(
        _outside_single(item, bases, bound, powershell=powershell, windows=windows)
        for item in variants
        if item
    )


def _inside(path: str, bound: str) -> bool:
    if link_leads_to_other_pc(Path(path), Path(bound)):
        return False
    resolved = os.path.normcase(os.path.realpath(path))
    try:
        return os.path.commonpath([resolved, bound]) == bound
    except ValueError:  # different drives
        return False


_MAX_GLOB_SENSITIVE_MATCHES = 256


def _sensitive_mod():
    from sidecar.ai.tools.builtins import shell_path_sensitive

    return shell_path_sensitive


def _unquote_shell_value(value: str, *, cmd: bool, powershell: bool) -> str:
    return _sensitive_mod().unquote_shell_value(value, cmd=cmd, powershell=powershell)


def _is_resolved_sensitive(target: str, bound: str) -> bool:
    if link_leads_to_other_pc(Path(target), Path(bound)):
        return True  # not looked up, so it cannot be told
    resolved = os.path.normcase(os.path.realpath(target))
    try:
        if os.path.commonpath([resolved, bound]) != bound:
            return False
        rel = os.path.relpath(resolved, bound)
    except ValueError:
        return False
    return rel != "." and _sensitive_mod().is_shell_sensitive_parts(re.split(r"[\\/]+", rel))


def _sensitive_under_base(value: str, base: Path, bound: str, *, windows: bool) -> bool:
    candidate = os.fspath(base / value)
    if _is_resolved_sensitive(candidate, bound):
        return True
    if any(ch in value for ch in "*?["):
        for index, match in enumerate(glob.iglob(candidate, include_hidden=windows)):
            if index >= _MAX_GLOB_SENSITIVE_MATCHES:
                return True
            if _is_resolved_sensitive(match, bound):
                return True
    return False


def _sensitive_variant(item: str, bases: list[Path], bound: str, *, windows: bool) -> bool:
    if not item:
        return False
    is_sensitive = _sensitive_mod().is_shell_sensitive_parts
    if is_sensitive(re.split(r"[\\/]+", item)):
        return True
    if ":" in item and not _DRIVE_RE.match(item) and not item.startswith(("/", "\\")):
        after_colon = item.split(":", 1)[1]
        if after_colon and is_sensitive(re.split(r"[\\/]+", after_colon)):
            return True
    return bool(bound) and any(
        _sensitive_under_base(item, base, bound, windows=windows) for base in bases
    )


def _sensitive_value(
    value: str, bases: list[Path], bound: str, *, powershell: bool, windows: bool
) -> bool:
    """Whether *value* names a sensitive file or folder lexically or resolved under *bases*."""
    if is_null_device(value, powershell=powershell, windows=windows):
        return False
    if _names_other_pc(value, windows=windows):
        return True
    mod = _sensitive_mod()
    cmd = windows and not powershell
    candidates: list[str] = [value]
    if not cmd and not powershell:
        brace_expanded = mod.expand_posix_braces(value)
        if brace_expanded is None:
            return True
        candidates = brace_expanded
    for raw_item in candidates:
        unquoted = mod.unquote_shell_value(raw_item, cmd=cmd, powershell=powershell)
        if _sensitive_variant(raw_item, bases, bound, windows=windows):
            return True
        if unquoted != raw_item and _sensitive_variant(unquoted, bases, bound, windows=windows):
            return True
    return False


def _dir_contains_sensitive(directory: Path, bound: str, policy: SearchDirPolicy) -> bool:
    return _sensitive_mod().dir_contains_sensitive(
        directory, bound, policy=policy, guards=(_inside, _is_resolved_sensitive),
    )


def _search_operands(
    argv: list[str], *, tool: str, cmd: bool, powershell: bool, windows: bool
) -> list[str]:
    unquote = _sensitive_mod().unquote_shell_value
    operands: list[str] = []
    for token in _checked_tokens(argv, windows=windows)[1:]:
        if _is_option(token, windows=windows) or (
            tool == "findstr" and _FINDSTR_SWITCH_RE.match(_strip_surrounding_quotes(token))
        ):
            continue
        for piece in _pieces(token, cmd=cmd):
            unquoted = unquote(piece, cmd=cmd, powershell=powershell)
            if unquoted:
                operands.append(unquoted)
    return operands


def _glob_hits_sensitive_dir(candidate: Path, bound: str, policy: SearchDirPolicy) -> bool:
    include_hidden = policy.include_hidden
    for index, match in enumerate(glob.iglob(os.fspath(candidate), include_hidden=include_hidden)):
        if index >= _MAX_GLOB_SENSITIVE_MATCHES:
            return True
        match_path = Path(match)
        if match_path.is_dir() and _dir_contains_sensitive(match_path, bound, policy):
            return True
    return False


def _find_git_show_sensitive_dir(
    argv: list[str], bases: list[Path], *, cmd: bool, powershell: bool,
) -> str | None:
    resolved = skip_git_global_options(argv)
    if not resolved or resolved[0] != "show":
        return None
    sub_args = argv[resolved[1] + 1 :]
    unquoted_sub = [_strip_surrounding_quotes(tok) for tok in sub_args]
    if "--" not in unquoted_sub:
        return None
    mod = _sensitive_mod()
    for token in sub_args[unquoted_sub.index("--") + 1 :]:
        for piece in _pieces(token, cmd=cmd):
            unquoted = mod.unquote_shell_value(piece, cmd=cmd, powershell=powershell)
            if any((base / unquoted).is_dir() for base in bases):
                return unquoted
    return None


def _find_sensitive_search_dir(
    argv: list[str],
    bases: list[Path],
    bound: str,
    *,
    powershell: bool,
    windows: bool,
) -> str | None:
    """Check explicit directory, wildcard, or implicit cwd operands of search tools (JB-094)."""
    if not argv or not bound:
        return None
    mod = _sensitive_mod()
    cmd = windows and not powershell
    tool = _path_basename(_strip_surrounding_quotes(argv[0])).lower().removesuffix(".exe")
    if tool not in mod.DIR_SEARCH_TOOLS:
        return (
            _find_git_show_sensitive_dir(argv, bases, cmd=cmd, powershell=powershell)
            if tool == "git"
            else None
        )
    policy = mod.search_dir_policy(tool, argv[1:])
    operands = _search_operands(argv, tool=tool, cmd=cmd, powershell=powershell, windows=windows)
    matched_existing_path = False
    for operand in operands:
        is_glob = any(ch in operand for ch in "*?[")
        for base in bases:
            candidate = base / operand
            if candidate.is_dir():
                matched_existing_path = True
                if _dir_contains_sensitive(candidate, bound, policy):
                    return operand
            elif candidate.exists():
                matched_existing_path = True
            elif policy.recursive and is_glob:
                matched_existing_path = True
                if _glob_hits_sensitive_dir(candidate, bound, policy) or (
                    tool == "findstr"
                    and _dir_contains_sensitive(candidate.parent, bound, policy)
                ):
                    return operand
    if policy.recursive and not matched_existing_path and any(
        _dir_contains_sensitive(base, bound, policy) for base in bases
    ):
        return "."
    return None


def find_sensitive_argument(
    command: str,
    *,
    root: str | None,
    cwd: str | None = None,
    powershell: bool = False,
    windows: bool = os.name == "nt",
) -> str | None:
    """Return the first argument naming a sensitive path (JB-068/JB-094), or ``None``."""
    from sidecar.ai.tools.builtins.filesystem_common import guard_enabled

    if not guard_enabled():
        return None
    if root and cwd and leads_to_other_pc(root, cwd):
        return cwd
    argvs = _segments(command.strip(), powershell=powershell, windows=windows)
    if argvs is None:
        return command.strip()
    if sum(len(_checked_tokens(argv, windows=windows)) for argv in argvs) > MAX_CHECKED_TOKENS:
        return f"more than {MAX_CHECKED_TOKENS} arguments"
    cmd = windows and not powershell
    bases = [Path(root, cwd or "")] if root else []
    bound = os.path.normcase(os.path.realpath(root)) if root else ""
    seen: set[tuple[str, int]] = set()
    hit: str | None = None
    for argv in argvs:
        for token in _checked_tokens(argv, windows=windows):
            for value in _pieces(token, cmd=cmd, tool=_tool_name(argv)):
                if (value, len(bases)) in seen or _URL_RE.match(value):
                    continue
                seen.add((value, len(bases)))
                if _sensitive_value(value, bases, bound, powershell=powershell, windows=windows):
                    return value
        hit = _find_sensitive_search_dir(
            argv, bases, bound, powershell=powershell, windows=windows
        )
        if hit is not None:
            break
        bases = _bases_after(argv, bases, cmd=cmd, powershell=powershell)
        if len(bases) > MAX_RUN_DIRECTORIES:
            hit = f"more than {MAX_RUN_DIRECTORIES} directories to check"
            break
    return hit


def escalate_out_of_root(
    result: ClassificationResult,
    *,
    root: str | None,
    cwd: str | None,
    powershell: bool,
) -> ClassificationResult:
    """Turn ALLOWED into NEEDS_APPROVAL when an argument leaves *root* or hits a sensitive path."""
    if result.verdict is not CommandVerdict.ALLOWED:
        return result
    outside = find_out_of_root_argument(
        result.raw_command, root=root, cwd=cwd, powershell=powershell
    )
    if outside is not None:
        return ClassificationResult(
            CommandVerdict.NEEDS_APPROVAL,
            f"argument outside the workspace: {outside}",
            result.executable,
            result.raw_command,
        )
    sensitive = find_sensitive_argument(
        result.raw_command, root=root, cwd=cwd, powershell=powershell
    )
    if sensitive is None:
        return result
    return ClassificationResult(
        CommandVerdict.NEEDS_APPROVAL,
        f"argument references a sensitive path: {sensitive}",
        result.executable,
        result.raw_command,
    )
