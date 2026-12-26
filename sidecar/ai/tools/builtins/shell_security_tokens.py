"""Tokenization helpers for the shell command classifier.

Quote stripping, argv splitting (POSIX and PowerShell grammars), redirect
detection, PowerShell switch/base64 handling and interpreter payload
extraction. Pure functions over command text: no policy lives here. The
verdict allowlists (``SAFE_EXECUTABLES``, the git read/write sets) stay in
``shell_security.py`` where ``check_phase3_security_invariants.py`` reads
them.
"""

from __future__ import annotations

import base64
import os
import re
import shlex
from pathlib import PurePosixPath, PureWindowsPath

from sidecar.ai.tools.builtins.shell_words import loose_value, shell_word_readings

_CONTENT_TRUNCATION_SUFFIXES: tuple[str, ...] = tuple(
    (
        ".js .ts .tsx .jsx .py .rb .go .rs .java .c .h .cpp .cs "
        ".json .yaml .yml .toml .ini .md .html .css .scss .sql .sh .ps1 .bat"
    ).split()
)
_BASE64_TOKEN_RE = re.compile(r"[A-Za-z0-9+/]+={0,2}")
_CMD_RUN_SWITCH_RE = re.compile(r"(?:/[^/]*)*?(/[ckr])", re.IGNORECASE)
_MIN_QUOTED_TOKEN_CHARS = 2
_MIN_POWERSHELL_SWITCH_CHARS = 2
_MIN_BASE64_TOKEN_CHARS = 4
# Script spellings of an executable name: a file, not the tool on PATH.
_SCRIPT_SUFFIXES: tuple[str, ...] = (".bat", ".cmd", ".ps1", ".sh", ".command")
# Absolute executable paths under these roots are the system tools the
# allowlist means; every other pathed spelling needs approval.
_TRUSTED_EXECUTABLE_PREFIXES: tuple[str, ...] = (
    "/bin/", "/usr/bin/", "/usr/local/bin/", "/opt/homebrew/bin/",
    "c:/windows/system32/", "c:/program files/", "c:/program files (x86)/",
)


def _strip_surrounding_quotes(raw: str) -> str:
    stripped = raw.strip()
    if (
        len(stripped) >= _MIN_QUOTED_TOKEN_CHARS
        and stripped[0] == stripped[-1]
        and stripped[0] in {"'", '"'}
    ):
        return stripped[1:-1]
    return stripped


def _pathed_or_script_executable(raw_executable: str) -> str | None:
    r"""A path or script spelling of an allowlisted name is not the allowlisted tool.

    The allowlist admits ``ls``, ``cat`` and ``git`` by name, resolved from PATH.
    ``.\ls.exe``, ``subdir\cat.bat``, ``C:\x\git.exe`` or a bare ``git.bat`` name
    a file the model or an opened repository may have written, so they are
    classified fail-closed and go to the user for approval.
    """
    token = _strip_surrounding_quotes(raw_executable)
    if "/" in token or "\\" in token:
        normalized = token.replace("\\", "/").lower()
        if normalized.startswith(_TRUSTED_EXECUTABLE_PREFIXES) and ".." not in normalized:
            if not normalized.endswith(_SCRIPT_SUFFIXES):
                return None
        return f"pathed executable: {token}"
    if token.lower().endswith(_SCRIPT_SUFFIXES):
        return f"script executable: {token}"
    return None


def _path_basename(raw: str) -> str:
    """Resolve a basename through both POSIX and Windows path grammars."""
    raw = _strip_surrounding_quotes(raw)
    for cls in (PurePosixPath, PureWindowsPath):
        name = cls(raw).name
        if name:
            raw = name
    return raw


_STANDALONE_WINDOWS_EXECUTABLE_RE = re.compile(
    r"^[A-Za-z]:[\\/].+\.(?:exe|bat|cmd|ps1|sh|command)$",
    re.IGNORECASE,
)


def _argv_readings(command: str, *, powershell: bool) -> list[list[str]]:
    """Every way the words of one segment may be read, as written; one empty list for none."""
    unquoted = _strip_surrounding_quotes(command.strip())
    if _STANDALONE_WINDOWS_EXECUTABLE_RE.fullmatch(unquoted):
        return [[unquoted]]
    readings = shell_word_readings(command.strip(), powershell=powershell)
    return [words.raw for words in readings] or [[]]


def _split_powershell_commands(command: str) -> list[str]:
    """Split PowerShell command words while honoring its quote and escape rules."""
    segments: list[str] = []
    current: list[str] = []
    in_single = False
    in_double = False
    i = 0
    while i < len(command):
        ch = command[i]
        if ch == "`" and i + 1 < len(command):
            if command[i + 1] in "\r\n":
                i += 3 if command[i + 1 : i + 3] == "\r\n" else 2
                continue
            current.extend((ch, command[i + 1]))
            i += 2
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            current.append(ch)
        elif ch == '"' and not in_single:
            in_double = not in_double
            current.append(ch)
        elif not in_single and not in_double and ch in ";|&\r\n":
            segment = "".join(current).strip()
            if segment:
                segments.append(segment)
            current = []
            if command[i : i + 2] in {"&&", "||"}:
                i += 1
        else:
            current.append(ch)
        i += 1
    tail = "".join(current).strip()
    if tail:
        segments.append(tail)
    return segments if segments else [command.strip()]


def _redirect_target(command: str, target_index: int, *, powershell: bool) -> str | None:
    remainder = command[target_index:].strip()
    if not remainder:
        return None
    try:
        argv = shlex.split(remainder, posix=os.name != "nt" and not powershell)
    except ValueError:
        return None
    if not argv:
        return None
    return _strip_surrounding_quotes(argv[0])


def is_null_device(
    target: str | None, *, powershell: bool, windows: bool = os.name == "nt"
) -> bool:
    """Whether *target* discards output in this shell: `nul` on Windows, `/dev/null`
    elsewhere, `$null` in PowerShell. Elsewhere each is an ordinary file name."""
    value = (target or "").lower()
    if powershell and value == "$null":
        return True
    return value == ("nul" if windows else "/dev/null")


def _has_truncating_redirect(
    command: str,
    *,
    powershell: bool,
    sensitive_only: bool = True,
) -> bool:
    windows_cmd = os.name == "nt" and not powershell
    escape_char = "`" if powershell else ("^" if windows_cmd else "\\")
    in_single = False
    in_double = False
    escape_run = 0
    i = 0
    while i < len(command):
        ch = command[i]
        escaped = escape_run % 2 == 1
        if ch == "'" and not windows_cmd and not in_double and not escaped:
            in_single = not in_single
        elif ch == '"' and not in_single and not escaped:
            in_double = not in_double
        elif ch == ">" and not in_single and not in_double and not escaped:
            target_index = i + 2 if command[i : i + 2] == ">>" else i + 1
            while target_index < len(command) and command[target_index].isspace():
                target_index += 1
            if target_index < len(command) and command[target_index] == "&":
                escape_run = 0
                i += 1
                continue
            target = _redirect_target(command, target_index, powershell=powershell)
            if is_null_device(target, powershell=powershell):
                escape_run = 0
                i += 1
                continue
            if not sensitive_only:
                return True
            if target is not None and _path_basename(target).lower().endswith(
                _CONTENT_TRUNCATION_SUFFIXES
            ):
                return True
        escape_run = escape_run + 1 if ch == escape_char else 0
        i += 1
    return False


def _is_switch_prefix(token: str, canonical: str) -> bool:
    return len(token) >= _MIN_POWERSHELL_SWITCH_CHARS and canonical.startswith(token)


def _looks_like_base64(token: str) -> bool:
    return len(token) >= _MIN_BASE64_TOKEN_CHARS and _BASE64_TOKEN_RE.fullmatch(token) is not None


def _decode_powershell_command(token: str) -> str | None:
    if not token:
        return None
    try:
        payload = base64.b64decode(token, validate=True)
        return payload.decode("utf-16-le")
    except (UnicodeDecodeError, ValueError):
        return None


def _cmd_payload(argv: list[str]) -> tuple[str, str, bool] | None:
    """What ``cmd`` runs: `/c` may follow other switches, and the command may follow it
    (``cmd /q/cdel x``)."""
    for index, token in enumerate(argv[1:], start=1):
        word = loose_value(token)
        found = _CMD_RUN_SWITCH_RE.match(word)
        if found is None:
            continue
        rest = " ".join([word[found.end():], *argv[index + 1 :]]).strip()
        remainder = _strip_surrounding_quotes(rest)
        if remainder.count('"') % 2:
            remainder = remainder.removeprefix('"')  # as cmd.exe does
        return (found[1].lower(), remainder, False) if remainder else None
    return None


def _interpreter_payload(
    argv: list[str],
    executable: str,
) -> tuple[str, str, bool] | None:
    if executable == "cmd":
        return _cmd_payload(argv)
    for index, token in enumerate(argv[1:], start=1):
        switch = loose_value(token).lower()
        if executable in {"bash", "sh", "dash", "zsh"}:
            if switch.startswith("--") or not switch.startswith("-") or "c" not in switch[1:]:
                continue
        if executable == "wsl" and switch not in {"--", "-e", "--exec"}:
            continue
        if executable in {"powershell", "pwsh"}:
            encoded_prefix = _is_switch_prefix(switch, "-encodedcommand")
            next_token = (
                _strip_surrounding_quotes(argv[index + 1])
                if index + 1 < len(argv)
                else ""
            )
            if encoded_prefix and (switch != "-e" or _looks_like_base64(next_token)):
                decoded = _decode_powershell_command(next_token)
                if decoded is None:
                    return "-EncodedCommand", "", True
                return "-EncodedCommand", decoded, False
            if not _is_switch_prefix(switch, "-command"):
                continue
        remainder = _strip_surrounding_quotes(" ".join(argv[index + 1 :]).strip())
        if remainder:
            return switch, remainder, False
        return None
    return None
