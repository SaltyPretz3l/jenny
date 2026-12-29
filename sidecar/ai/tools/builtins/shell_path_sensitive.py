"""POSIX quoting/brace expansion and directory-search sensitive helpers (JB-094/111/112/116/122)."""

from __future__ import annotations

import os
import re
import stat
from collections import deque
from pathlib import Path
from typing import Callable, NamedTuple

from sidecar.ai.tools.builtins.grep_search_file import is_link_entry
from sidecar.ai.tools.builtins.shell_security_tokens import _strip_surrounding_quotes

MAX_DIR_SENSITIVE_SCAN = 100_000
MAX_BRACE_EXPANSIONS = 64
_MAX_UNICODE_CODEPOINT = 0x10FFFF
_MAX_IGNORE_FILE_BYTES = 65_536
_BRACE_SEQ_STEP_PARTS = 3
# Each brace read as text reads the rest of the word again, so a longer word is not worked out.
_MAX_LITERAL_BRACE_CHARS = 1024
# An end written with a leading zero pads every number to the longer end's length, sign included
# (JB-609).
_BRACE_SEQ_PADDED_RE = re.compile(r"-?0[0-9]+")
_BRACE_SEQ_NUMBER_RE = re.compile(r"[+-]?[0-9]+")
_RG_HIDDEN_UNRESTRICTED_COUNT = 2
DIR_SEARCH_TOOLS = frozenset({"grep", "egrep", "fgrep", "rg", "ag", "findstr", "diff"})
_SHELL_CREDENTIAL_BASENAMES = frozenset(
    {
        "credentials.json",
        "credentials.yml",
        "credentials.yaml",
        "client_secret.json",
        "secrets.json",
        "secrets.yml",
        "secrets.yaml",
        "service-account.json",
        "service_account.json",
    }
)


class SearchDirPolicy(NamedTuple):
    recursive: bool
    include_hidden: bool
    respect_ignores: bool
    follow_symlinks: bool = True
    exclude_dirs: frozenset[str] = frozenset()


def is_shell_sensitive_parts(parts: list[str]) -> bool:
    from sidecar.ai.tools.builtins.filesystem_common import is_sensitive_file_parts

    cleaned = [part.split(":", 1)[0].rstrip(". ").lower() for part in parts if part and part != "."]
    if is_sensitive_file_parts(parts, external=False):
        return True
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
        elif not powershell and ch == "$" and idx + 1 < length and value[idx + 1] == '"':
            quote = '"'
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


def _brace_number_width(start: str, end: str) -> int:
    padded = any(_BRACE_SEQ_PADDED_RE.fullmatch(number) for number in (start, end))
    return max(len(start), len(end)) if padded else 1


def _expand_brace_sequence(body: str) -> list[str] | None:
    parts = body.split("..")
    if len(parts) not in (2, _BRACE_SEQ_STEP_PARTS):
        return None
    start_s, end_s = parts[0], parts[1]
    step = 1
    if len(parts) == _BRACE_SEQ_STEP_PARTS:
        if not _BRACE_SEQ_NUMBER_RE.fullmatch(parts[2]):
            return None
        step = abs(int(parts[2])) or 1  # bash counts by one for a step of zero (JB-589)
    if len(start_s) == 1 and len(end_s) == 1 and start_s.isalpha() and end_s.isalpha():
        a, b = ord(start_s), ord(end_s)
        delta = step if a <= b else -step
        if abs(b - a) // step + 1 > MAX_BRACE_EXPANSIONS:
            return []
        return [chr(code) for code in range(a, b + (1 if delta > 0 else -1), delta)]
    if _BRACE_SEQ_NUMBER_RE.fullmatch(start_s) and _BRACE_SEQ_NUMBER_RE.fullmatch(end_s):
        a, b = int(start_s), int(end_s)
        width = _brace_number_width(start_s, end_s)
        delta = step if a <= b else -step
        return (
            []
            if abs(b - a) // step + 1 > MAX_BRACE_EXPANSIONS
            else [f"{n:0{width}d}" for n in range(a, b + (1 if delta > 0 else -1), delta)]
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
                body = value[start + 1 : idx]
                if commas or ".." in body or "{" in body:
                    return start, idx, commas
                start = -1
        idx += 1
    if depth > 0 and "{" in value[start + 1 :]:
        return start, length, []  # never closed, so it is text, and a list after it still counts
    return None


def _brace_group_options(value: str, start: int, end: int, commas: list[int]) -> list[str] | None:
    if commas:
        bounds = [start, *commas, end]
        return [value[bounds[i] + 1 : bounds[i + 1]] for i in range(len(bounds) - 1)]
    return _expand_brace_sequence(value[start + 1 : end])


def _safe_numeric_brace_endpoints(body: str, prefix: str, suffix: str) -> list[str] | None:
    """Return endpoints for a benign overflowing numeric brace range like ``{1..100}`` (JB-145)."""
    if prefix or suffix:
        return None
    parts = body.split("..")
    if len(parts) not in (2, _BRACE_SEQ_STEP_PARTS):
        return None
    start_s, end_s = parts[0], parts[1]
    if _BRACE_SEQ_NUMBER_RE.fullmatch(start_s) and _BRACE_SEQ_NUMBER_RE.fullmatch(end_s):
        width = _brace_number_width(start_s, end_s)
        return [f"{int(end):0{width}d}" for end in (start_s, end_s)]
    return None


def expand_posix_braces(value: str, *, _literal: int = 0) -> list[str] | None:
    """Expand unquoted POSIX ``{a,b}`` and ``{a..z}`` brace expressions; ``None`` on overflow."""
    found = _find_first_brace_group(value) if ("{" in value and "}" in value) else None
    if found is None:
        return [value]
    start, end, commas = found
    options = _brace_group_options(value, start, end, commas)
    if options is None:
        # No list of its own: bash keeps this brace as text and still writes out what is in it
        # and after it, so `{{a..b}}` is `{a} {b}` (JB-589).
        if _literal >= MAX_BRACE_EXPANSIONS or len(value) > _MAX_LITERAL_BRACE_CHARS:
            return None
        rest = expand_posix_braces(value[start + 1 :], _literal=_literal + 1)
        return None if rest is None else [f"{value[: start + 1]}{option}" for option in rest]
    prefix, suffix = value[:start], value[end + 1 :]
    if not options:
        return None if commas else _safe_numeric_brace_endpoints(
            value[start + 1 : end], prefix, suffix,
        )
    expanded: list[str] = []
    for option in options:
        sub = expand_posix_braces(f"{prefix}{option}{suffix}")
        if sub is None or len(expanded) + len(sub) > MAX_BRACE_EXPANSIONS:
            return None
        expanded.extend(sub)
    return expanded


def _rg_search_policy(args: list[str]) -> SearchDirPolicy:
    u_count, hidden, no_ignore, follow = 0, False, False, False
    for arg in args:
        opt = _strip_surrounding_quotes(arg)
        if opt in ("--hidden", "-."):
            hidden = True
        elif opt == "--unrestricted":
            u_count += 1
        elif opt.startswith("--no-ignore"):
            no_ignore = True
        elif opt in ("-L", "--follow"):
            follow = True
        elif opt.startswith("-") and not opt.startswith("--"):
            u_count += opt[1:].count("u")
            if "L" in opt[1:]:
                follow = True
    include_hidden = hidden or u_count >= _RG_HIDDEN_UNRESTRICTED_COUNT
    return SearchDirPolicy(True, include_hidden, not (no_ignore or u_count >= 1), follow)


def _ag_search_policy(args: list[str]) -> SearchDirPolicy:
    hidden, unrestricted, skip_ignores, follow = False, False, False, False
    for arg in args:
        opt = _strip_surrounding_quotes(arg)
        if opt == "--hidden":
            hidden = True
        elif opt in ("--unrestricted", "--skip-vcs-ignores"):
            skip_ignores = True
            unrestricted = unrestricted or opt == "--unrestricted"
        elif opt in ("-f", "--follow"):
            follow = True
        elif opt.startswith("-") and not opt.startswith("--"):
            if "u" in opt[1:]:
                unrestricted = skip_ignores = True
            if "U" in opt[1:]:
                skip_ignores = True
            if "f" in opt[1:]:
                follow = True
    return SearchDirPolicy(True, hidden or unrestricted, not skip_ignores, follow)


def _grep_search_policy(args: list[str]) -> SearchDirPolicy:
    recursive, follow = False, False
    excludes: set[str] = set()
    for index, arg in enumerate(args):
        opt = _strip_surrounding_quotes(arg)
        next_arg = _strip_surrounding_quotes(args[index + 1]) if index + 1 < len(args) else ""
        if opt in ("--dereference-recursive",):
            recursive = follow = True
        elif opt in ("--recursive", "--directories=recurse") or (
            opt == "-d" and next_arg == "recurse"
        ):
            recursive = True
        elif opt.startswith("--exclude-dir="):
            pat = opt.split("=", 1)[1].strip("/")
            if pat and not any(c in pat for c in "*?[/\\"):
                excludes.add(pat)
        elif opt == "--exclude-dir" and next_arg:
            pat = next_arg.strip("/")
            if pat and not any(c in pat for c in "*?[/\\"):
                excludes.add(pat)
        elif opt.startswith("-") and not opt.startswith("--"):
            if "R" in opt[1:]:
                recursive = follow = True
            elif "r" in opt[1:]:
                recursive = True
    return SearchDirPolicy(recursive, True, False, follow, frozenset(excludes))


def search_dir_policy(tool: str, args: list[str]) -> SearchDirPolicy:
    """Return directory-search policy for a directory-capable tool."""
    if tool == "rg":
        return _rg_search_policy(args)
    if tool == "ag":
        return _ag_search_policy(args)
    if tool == "findstr":
        rec = any(
            re.match(r"^/[a-z]*s[a-z]*$", _strip_surrounding_quotes(a), re.IGNORECASE) for a in args
        )
        return SearchDirPolicy(rec, True, False, True)
    if tool == "diff":
        rec = any(
            o == "--recursive" or (o.startswith("-") and not o.startswith("--") and "r" in o[1:])
            for o in (_strip_surrounding_quotes(a) for a in args)
        )
        return SearchDirPolicy(rec, True, False, True)
    return _grep_search_policy(args)


def _load_ignored_dir_names(bound: str) -> frozenset[str]:
    """Read simple root-directory exclusions shared by rg and ag."""
    root = Path(bound)
    ignore_files: list[Path] = []
    ignored: set[str] = set()
    if (root / ".git").exists():
        ignored.add(".git")
        ignore_files.append(root / ".gitignore")
    # Only rely on rules shared by both search engines.
    ignore_files.extend((root / ".ignore", root / ".rgignore"))
    for path in ignore_files:
        try:
            if path.is_symlink() or path.stat().st_size > _MAX_IGNORE_FILE_BYTES:
                return frozenset()
            text = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            continue
        except (OSError, UnicodeError):
            return frozenset()
        for raw_line in text.splitlines():
            if raw_line.startswith("!"):
                return frozenset()
            line = raw_line.rstrip()
            if path.name == ".rgignore" or not line or line.startswith("#"):
                continue
            cleaned = line.removeprefix("/").removesuffix("/")
            if cleaned and not any(ch in cleaned for ch in ("/", "\\", "*", "?", "[")):
                ignored.add(cleaned)
    return frozenset(ignored)


_MAX_PUBLIC_CA_BUNDLE_BYTES = 2 * 1024 * 1024
_PUBLIC_CA_BUNDLE_NAMES = frozenset({"cacert.pem", "ca-certificates.pem", "ca-bundle.pem"})
_BASE64_LINE_RE = re.compile(r"^[A-Za-z0-9+/=]+$")


def _is_verified_public_ca_bundle(path: str) -> bool:
    """True only when *path* is a bounded PEM file containing solely public CERTIFICATE blocks."""
    try:
        info = os.lstat(path)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_size == 0
            or info.st_size > _MAX_PUBLIC_CA_BUNDLE_BYTES
        ):
            return False
        with open(path, encoding="utf-8") as handle:
            in_cert = False
            cert_count = 0
            for raw_line in handle:
                line = raw_line.strip()
                if not line:
                    continue
                if in_cert:
                    if line == "-----END CERTIFICATE-----":
                        in_cert = False
                        cert_count += 1
                    elif not _BASE64_LINE_RE.fullmatch(line):
                        return False
                elif line == "-----BEGIN CERTIFICATE-----":
                    in_cert = True
                elif not line.startswith("#") or "PRIVATE" in line.upper():
                    return False
        return cert_count > 0 and not in_cert
    except (OSError, UnicodeDecodeError):
        return False


def _scan_dir_entry(
    entry: os.DirEntry[str],
    bound: str,
    queue: deque[str],
    guards: tuple[Callable[[str, str], bool], Callable[[str, str], bool]],
    *,
    follow_symlinks: bool,
) -> bool:
    inside_fn, resolved_sensitive_fn = guards
    name = entry.name
    try:
        # A junction is a link too, though not a "symlink" to Python (JB-459).
        if is_link_entry(entry):
            return follow_symlinks and (
                not inside_fn(entry.path, bound) or resolved_sensitive_fn(entry.path, bound)
            )
        if entry.is_dir(follow_symlinks=False):
            if is_shell_sensitive_parts([name, "x"]):
                return True
            queue.append(entry.path)
            return False
        if not is_shell_sensitive_parts([name]):
            return False
        return not (
            name.lower() in _PUBLIC_CA_BUNDLE_NAMES and _is_verified_public_ca_bundle(entry.path)
        )
    except OSError:
        return False


def dir_contains_sensitive(
    directory: Path,
    bound: str,
    *,
    policy: SearchDirPolicy,
    guards: tuple[Callable[[str, str], bool], Callable[[str, str], bool]],
) -> bool:
    """Bounded BFS check for workspace sensitive files under *directory*."""
    _, include_hidden, respect_ignores, follow_symlinks, exclude_dirs = policy
    inside_fn = guards[0]
    resolved_dir = os.path.realpath(os.fspath(directory))
    if not inside_fn(resolved_dir, bound) or not os.path.isdir(resolved_dir):
        return False
    ignored_dirs = _load_ignored_dir_names(bound) if respect_ignores else frozenset()
    queue: deque[str] = deque([resolved_dir])
    visited = 0
    while queue:
        current = queue.popleft()
        excluded = exclude_dirs
        if os.path.normcase(current) == os.path.normcase(bound):
            excluded |= ignored_dirs
        try:
            with os.scandir(current) as it:
                for entry in it:
                    name = entry.name
                    if (not include_hidden and name.startswith(".")) or (
                        name in excluded
                        and entry.is_dir(follow_symlinks=False)
                    ):
                        continue
                    visited += 1
                    if visited > MAX_DIR_SENSITIVE_SCAN or _scan_dir_entry(
                        entry, bound, queue, guards, follow_symlinks=follow_symlinks
                    ):
                        return True
        except OSError:
            continue
    return False
