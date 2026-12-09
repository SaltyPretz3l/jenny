"""Refuse a tool call whose code or command would end Jenny's own processes.

2026-12-06: a local model ran ``taskkill /F /IM python.exe`` from python_execute to
"free memory" and ended Jenny's sidecar mid-turn. In Auto, Python inside a project
folder runs without a card, so the policy pre-filter refuses such a call before any
card or dispatch, and the model is told why.

This is a guard against an honest mistake, not a security boundary: it reads the
text of the code or command, and code built to dodge it will (see
``docs/SECURITY_MODEL.md``, python runtime accepted risks). What it catches:

- ending processes by image name (``taskkill /IM``, ``/FI "IMAGENAME eq …"``,
  ``Stop-Process -Name``, ``Get-Process … | Stop-Process``, ``wmic … name=… delete``,
  ``pkill``, ``killall``, a psutil/toolhelp loop that kills by name) where the name
  or wildcard matches Jenny's processes (python, pythonw, electron, jenny);
- ending this process's parent (``os.kill(os.getppid() …``, ``.parent().kill()``);
- ending Jenny's own PIDs (the sidecar and its parent) by number.

Ending any other program, by name or PID, is left to the approval card.
"""

from __future__ import annotations

import os
import re
import sys
from collections.abc import Iterable, Mapping, Sequence
from fnmatch import fnmatchcase
from pathlib import Path

# The argument that carries code or a command line, per tool.
_SOURCE_ARGUMENT = {
    "python_execute": "code",
    "run_temp_script": "script",
    "run_command": "command",
    "monitor": "command",
    "terminal_run": "command",
}
_JENNY_STEMS = frozenset({"python", "pythonw", "python3", "electron", "jenny"})
_MIN_GUARDED_PID = 100  # signal numbers and system PIDs are not Jenny
_WINDOW = 16  # tokens a kill command's options may span

# Quotes, commas, brackets, backslashes (escapes and Windows paths, so a full path
# ends in its executable's name) and statement punctuation separate tokens; a pipe
# is its own token.
_TOKEN_RE = re.compile(r"\||[^\s'\",\[\]();|`{}\\]+")
_LITERAL_RE = re.compile(r"""['"]([^'"\n]{1,64})['"]""")
_KILL_CALL_RE = re.compile(r"(?:\bos\.kill|\.kill|\.terminate|terminateprocess)\s*\(")
_PARENT_KILL_RE = re.compile(
    r"os\.kill\s*\(\s*os\.getppid|getppid\s*\(\s*\)\s*\)\s*\.\s*(?:kill|terminate)\s*\("
    r"|\.parent\s*\(\s*\)\s*\.\s*(?:kill|terminate)\s*\("
)
_STOP_VERBS = frozenset({"stop-process", "spps"})
_PS_KILL_VERBS = _STOP_VERBS | {"kill"}
_GET_PROCESS = frozenset({"get-process", "gps"})
_KILL_TOKENS = _PS_KILL_VERBS | {"taskkill", "taskkill.exe", "pkill", "killall"}


def _jenny_stems() -> frozenset[str]:
    return _JENNY_STEMS | {Path(sys.executable).stem.lower()}


def _stem(name: str) -> str:
    lowered = name.strip().lower()
    return lowered[:-4] if lowered.endswith(".exe") else lowered


def _names_jenny(name: str, stems: frozenset[str]) -> bool:
    """Whether an image name or wildcard (``py*``, ``*``) matches one of Jenny's."""
    target = _stem(name)
    return bool(target) and any(fnmatchcase(stem, target) for stem in stems)


def _pattern_hits_jenny(pattern: str, stems: frozenset[str]) -> bool:
    """pkill semantics: an extended regex searched within the process name."""
    try:
        compiled = re.compile(pattern.strip().lower())
    except re.error:
        return _names_jenny(pattern, stems)
    return any(compiled.search(stem) for stem in stems)


def _after(tokens: Sequence[str], start: int) -> Sequence[str]:
    return tokens[start + 1 : start + 1 + _WINDOW]


def _taskkill_names(tokens: Sequence[str], start: int) -> Iterable[str]:
    window = _after(tokens, start)
    for index, token in enumerate(window[:-1]):
        if token in {"/im", "-im"}:
            yield window[index + 1]
        if token in {"/fi", "-fi"} and window[index + 1 : index + 3] == ["imagename", "eq"]:
            yield from window[index + 3 : index + 4]


def _named_list(window: Sequence[str]) -> Iterable[str]:
    """Names after a ``-Name`` switch, or bare names, up to the next switch or pipe."""
    for token in window:
        if token == "|":
            return
        if token.startswith("-"):
            if token.startswith(("-n", "-processn")):
                continue
            return
        yield token


def _ps_stop_names(tokens: Sequence[str], start: int) -> Iterable[str]:
    window = list(_after(tokens, start))
    for index, token in enumerate(window):
        if token == "|":
            return
        if token.startswith(("-n", "-processn")):
            yield from _named_list(window[index + 1 :])
            return


def _wmic_names(tokens: Sequence[str]) -> Iterable[str]:
    for index, token in enumerate(tokens):
        if token == "name=" and index + 1 < len(tokens):
            yield tokens[index + 1]
        elif token.startswith("name=") and len(token) > len("name="):
            yield token[len("name=") :]
        elif token == "name" and tokens[index + 1 : index + 2] == ["="]:
            yield from tokens[index + 2 : index + 3]


def _kill_command_by_name(tokens: Sequence[str], stems: frozenset[str]) -> str | None:
    """A kill command (taskkill, Stop-Process, pkill, killall) naming Jenny's image."""
    stops_piped = any(token in _STOP_VERBS for token in tokens)
    for index, token in enumerate(tokens):
        if token in {"taskkill", "taskkill.exe"} and any(
            _names_jenny(name, stems) for name in _taskkill_names(tokens, index)
        ):
            return "taskkill by image name"
        if token in _PS_KILL_VERBS and any(
            _names_jenny(name, stems) for name in _ps_stop_names(tokens, index)
        ):
            return "Stop-Process by name"
        if (
            token in _GET_PROCESS
            and stops_piped
            and any(_names_jenny(name, stems) for name in _named_list(_after(tokens, index)))
        ):
            return "Get-Process piped to Stop-Process"
        if token in {"pkill", "killall"}:
            target = next((t for t in _after(tokens, index) if not t.startswith("-")), "")
            hit = _pattern_hits_jenny if token == "pkill" else _names_jenny
            if target and hit(target, stems):
                return f"{token} by name"
    return None


def _kill_by_name(tokens: Sequence[str], lowered: str, stems: frozenset[str]) -> str | None:
    command = _kill_command_by_name(tokens, stems)
    if command is not None:
        return command
    if ("delete" in tokens or "terminate" in tokens or "invoke-cimmethod" in tokens) and any(
        _names_jenny(name, stems) for name in _wmic_names(tokens)
    ):
        return "ending processes by name"
    if (
        ("process_iter" in lowered or "process32" in lowered)
        and _KILL_CALL_RE.search(lowered)
        and any(_names_jenny(literal, stems) for literal in _LITERAL_RE.findall(lowered))
    ):
        return "a loop that kills processes by name"
    return None


def _kill_by_pid(tokens: Sequence[str], lowered: str, pids: Sequence[int]) -> str | None:
    if _PARENT_KILL_RE.search(lowered):
        return "ending this process's parent"
    guarded = {str(pid) for pid in pids if pid >= _MIN_GUARDED_PID}
    kills = _KILL_CALL_RE.search(lowered) is not None or any(t in _KILL_TOKENS for t in tokens)
    if kills and guarded.intersection(tokens):
        return "ending Jenny's PID"
    return None


def self_kill_reason(
    tool_name: str,
    arguments: Mapping[str, object],
    *,
    jenny_pids: Sequence[int] | None = None,
) -> str | None:
    """The refusal reason when this call would end Jenny itself, else None."""
    argument = _SOURCE_ARGUMENT.get(str(tool_name or ""))
    source = arguments.get(argument) if argument else None
    if not isinstance(source, str) or not source.strip():
        return None
    pids = tuple(jenny_pids) if jenny_pids is not None else (os.getpid(), os.getppid())
    lowered = source.lower()
    tokens = _TOKEN_RE.findall(lowered)
    what = _kill_by_name(tokens, lowered, _jenny_stems()) or _kill_by_pid(tokens, lowered, pids)
    if what is None:
        return None
    sidecar_pid, *rest = pids
    app = f", app PID {rest[0]}" if rest else ""
    return (
        f"refused before it ran: {what} would end Jenny itself (python.exe PID "
        f"{sidecar_pid}{app}) and stop this chat. To end another program, end its own "
        "PID; never python.exe by name. To free memory, ask the owner."
    )


__all__ = ["self_kill_reason"]
