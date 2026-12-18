"""POSIX quoting/brace expansion and directory-search sensitive helpers (JB-094/111/112/116/122)."""

from __future__ import annotations

import os
import re
from collections import deque
from pathlib import Path
from typing import Callable

from sidecar.ai.tools.builtins.shell_security_tokens import _strip_surrounding_quotes

MAX_DIR_SENSITIVE_SCAN = 25_000
MAX_BRACE_EXPANSIONS = 64
_MAX_UNICODE_CODEPOINT = 0x10FFFF
_BRACE_SEQ_STEP_PARTS = 3
_RG_HIDDEN_UNRESTRICTED_COUNT = 2
DIR_SEARCH_TOOLS = frozenset({"grep", "egrep", "fgrep", "rg", "ag", "findstr", "diff"})
_SCAN_IGNORE_DIRS = frozenset(
    {".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build", ".next", "target"}
)
_SHELL_CREDENTIAL_BASENAMES = frozenset(
    {"credentials.json", "client_secret.json", "secrets.yml", "secrets.yaml"}
)


def is_shell_sensitive_parts(parts: list[str]) -> bool:
    from sidecar.ai.tools.builtins.filesystem_common import is_sensitive_file_parts

    if is_sensitive_file_parts(parts, external=False):
        return True
    cleaned = [part.split(":", 1)[0].rstrip(". ").lower() for part in parts if part and part != "."]
    return bool(cleaned) and cleaned[-1] in _SHELL_CREDENTIAL_BASENAMES


def _decode_ansi_c_escape(value: str, idx: int) -> tuple[str, int]:
    if idx >= len(value):
        return "\\", idx
    ch = value[idx]
    simple = {
        "a": "\a", "b": "\b", "e": "\x1b", "E": "\x1b", "f": "\f", "n": "\n",
        "r": "\r", "t": "\t", "v": "\v", "\\": "\\", "'": "'", '"': '"',
    }
    if ch in simple:
        return simple[ch], idx + 1
    if ch == "x":
        hex_digits = value[idx + 1 : idx + 3]
        if hex_digits and all(c in "0123456789abcdefABCDEF" for c in hex_digits):
            return chr(int(hex_digits, 16)), idx + 1 + len(hex_digits)
    if ch in ("u", "U"):
        width = 4 if ch == "u" else 8
        hex_digits = value[idx + 1 : idx + 1 + width]
        if hex_digits and all(c in "0123456789abcdefABCDEF" for c in hex_digits):
            codepoint = int(hex_digits, 16)
            if 0 <= codepoint <= _MAX_UNICODE_CODEPOINT:
                return chr(codepoint), idx + 1 + len(hex_digits)
    if ch in "01234567":
        end = idx
        while end < min(idx + 3, len(value)) and value[end] in "01234567":
            end += 1
        return chr(int(value[idx:end], 8) & 0xFF), end
    return ch, idx + 1


def unquote_shell_value(value: str, *, cmd: bool, powershell: bool) -> str:
    """Resolve embedded quotes/escapes (e.g. ``".e"nv``, ``'.e'nv``, ``$'.env'``, ``\\.env``)."""
    if cmd:
        return value.replace('"', "")
    esc = "`" if powershell else "\\"
    out: list[str] = []
    quote = ""
    ansi_c = False
    idx = 0
    length = len(value)
    while idx < length:
        ch = value[idx]
        if quote:
            if ch == quote:
                quote = ""
                ansi_c = False
            elif ansi_c and ch == "\\":
                decoded, idx = _decode_ansi_c_escape(value, idx + 1)
                out.append(decoded)
                continue
            elif ch == esc and quote == '"' and idx + 1 < length:
                idx += 1
                out.append(value[idx])
            else:
                out.append(ch)
        elif not powershell and ch == "$" and idx + 1 < length and value[idx + 1] == "'":
            quote = "'"
            ansi_c = True
            idx += 2
            continue
        elif ch in ('"', "'"):
            quote = ch
        elif ch == esc and idx + 1 < length:
            idx += 1
            out.append(value[idx])
        else:
            out.append(ch)
        idx += 1
    return "".join(out)


def _expand_brace_sequence(body: str) -> list[str] | None:
    parts = body.split("..")
    if len(parts) not in (2, _BRACE_SEQ_STEP_PARTS):
        return None
    start_s, end_s = parts[0], parts[1]
    step = 1
    if len(parts) == _BRACE_SEQ_STEP_PARTS:
        if not parts[2].lstrip("+-").isdigit() or int(parts[2]) == 0:
            return None
        step = abs(int(parts[2]))
    if len(start_s) == 1 and len(end_s) == 1 and start_s.isalpha() and end_s.isalpha():
        a, b = ord(start_s), ord(end_s)
        delta = step if a <= b else -step
        if abs(b - a) // step + 1 > MAX_BRACE_EXPANSIONS:
            return []
        return [chr(code) for code in range(a, b + (1 if delta > 0 else -1), delta)]
    if start_s.lstrip("+-").isdigit() and end_s.lstrip("+-").isdigit():
        a, b = int(start_s), int(end_s)
        delta = step if a <= b else -step
        return (
            []
            if abs(b - a) // step + 1 > MAX_BRACE_EXPANSIONS
            else [str(n) for n in range(a, b + (1 if delta > 0 else -1), delta)]
        )
    return None


def _find_first_brace_group(value: str) -> tuple[int, int, list[int]] | None:
    quote = ""
    depth = 0
    start = -1
    commas: list[int] = []
    idx = 0
    length = len(value)
    while idx < length:
        ch = value[idx]
        if quote:
            quote = "" if ch == quote else quote
            idx += 2 if (quote == '"' and ch == "\\") else 1
            continue
        if ch in ('"', "'"):
            quote = ch
        elif ch == "\\":
            idx += 1
        elif ch == "{":
            if depth == 0:
                start, commas = idx, []
            depth += 1
        elif ch == "," and depth == 1:
            commas.append(idx)
        elif ch == "}" and depth > 0:
            depth -= 1
            if depth == 0:
                if commas or ".." in value[start + 1 : idx]:
                    return start, idx, commas
                start = -1
        idx += 1
    return None


def _brace_group_options(value: str, start: int, end: int, commas: list[int]) -> list[str] | None:
    if commas:
        bounds = [start, *commas, end]
        return [value[bounds[i] + 1 : bounds[i + 1]] for i in range(len(bounds) - 1)]
    return _expand_brace_sequence(value[start + 1 : end])


def expand_posix_braces(value: str) -> list[str] | None:
    """Expand unquoted POSIX ``{a,b}`` and ``{a..z}`` brace expressions; ``None`` on overflow."""
    found = _find_first_brace_group(value) if ("{" in value and "}" in value) else None
    if found is None:
        return [value]
    start, end, commas = found
    options = _brace_group_options(value, start, end, commas)
    if options is None:
        return [value]
    if not options:
        return None
    prefix, suffix = value[:start], value[end + 1 :]
    expanded: list[str] = []
    for option in options:
        sub = expand_posix_braces(f"{prefix}{option}{suffix}")
        if sub is None or len(expanded) + len(sub) > MAX_BRACE_EXPANSIONS:
            return None
        expanded.extend(sub)
    return expanded


def _rg_search_policy(args: list[str]) -> tuple[bool, bool, bool]:
    u_count, hidden, no_ignore = 0, False, False
    for arg in args:
        opt = _strip_surrounding_quotes(arg)
        if opt in ("--hidden", "-."):
            hidden = True
        elif opt == "--unrestricted":
            u_count += 1
        elif opt.startswith("--no-ignore"):
            no_ignore = True
        elif opt.startswith("-") and not opt.startswith("--"):
            u_count += opt[1:].count("u")
    include_hidden = hidden or u_count >= _RG_HIDDEN_UNRESTRICTED_COUNT
    return True, include_hidden, not (no_ignore or u_count >= 1)


def _ag_search_policy(args: list[str]) -> tuple[bool, bool, bool]:
    hidden, unrestricted, skip_ignores = False, False, False
    for arg in args:
        opt = _strip_surrounding_quotes(arg)
        if opt == "--hidden":
            hidden = True
        elif opt in ("--unrestricted", "--skip-vcs-ignores"):
            skip_ignores = True
            unrestricted = unrestricted or opt == "--unrestricted"
        elif opt.startswith("-") and not opt.startswith("--"):
            if "u" in opt[1:]:
                unrestricted = skip_ignores = True
            if "U" in opt[1:]:
                skip_ignores = True
    return True, hidden or unrestricted, not skip_ignores


def _grep_search_policy(args: list[str]) -> tuple[bool, bool, bool]:
    recursive = False
    for index, arg in enumerate(args):
        opt = _strip_surrounding_quotes(arg)
        next_arg = _strip_surrounding_quotes(args[index + 1]) if index + 1 < len(args) else ""
        if (
            opt in ("--recursive", "--dereference-recursive", "--directories=recurse")
            or (opt == "-d" and next_arg == "recurse")
            or (
                opt.startswith("-")
                and not opt.startswith("--")
                and any(c in opt[1:] for c in "rR")
            )
        ):
            recursive = True
    return recursive, True, False


def search_dir_policy(tool: str, args: list[str]) -> tuple[bool, bool, bool]:
    """Return ``(recursive, include_hidden, respect_ignores)`` for a directory-capable tool."""
    if tool == "rg":
        return _rg_search_policy(args)
    if tool == "ag":
        return _ag_search_policy(args)
    if tool == "findstr":
        rec = any(
            re.match(r"^/[a-z]*s[a-z]*$", _strip_surrounding_quotes(a), re.IGNORECASE) for a in args
        )
        return rec, True, False
    if tool == "diff":
        rec = any(
            o == "--recursive" or (o.startswith("-") and not o.startswith("--") and "r" in o[1:])
            for o in (_strip_surrounding_quotes(a) for a in args)
        )
        return rec, True, False
    return _grep_search_policy(args)


def _scan_dir_entry(
    entry: os.DirEntry[str],
    bound: str,
    queue: deque[str],
    guards: tuple[Callable[[str, str], bool], Callable[[str, str], bool]],
) -> bool:
    inside_fn, resolved_sensitive_fn = guards
    name = entry.name
    try:
        if entry.is_symlink():
            return not inside_fn(entry.path, bound) or resolved_sensitive_fn(entry.path, bound)
        if entry.is_dir(follow_symlinks=False):
            if is_shell_sensitive_parts([name, "x"]):
                return True
            queue.append(entry.path)
            return False
        return is_shell_sensitive_parts([name])
    except OSError:
        return False


def dir_contains_sensitive(
    directory: Path,
    bound: str,
    *,
    include_hidden: bool,
    respect_ignores: bool,
    guards: tuple[Callable[[str, str], bool], Callable[[str, str], bool]],
) -> bool:
    """Bounded BFS check for workspace sensitive files under *directory*."""
    inside_fn = guards[0]
    resolved_dir = os.path.realpath(os.fspath(directory))
    if not inside_fn(resolved_dir, bound) or not os.path.isdir(resolved_dir):
        return False
    queue: deque[str] = deque([resolved_dir])
    visited = 0
    while queue:
        current = queue.popleft()
        try:
            with os.scandir(current) as it:
                for entry in it:
                    name = entry.name
                    if (not include_hidden and name.startswith(".")) or (
                        respect_ignores and name in _SCAN_IGNORE_DIRS
                    ):
                        continue
                    visited += 1
                    if visited > MAX_DIR_SENSITIVE_SCAN or _scan_dir_entry(
                        entry, bound, queue, guards
                    ):
                        return True
        except OSError:
            continue
    return False
