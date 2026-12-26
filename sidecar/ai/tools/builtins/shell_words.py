r"""The words a program receives from one segment of a shell command (JB-476).

A classifier that compares words must see them as the program will: ``find . -""delete`` and
``sort /^o out`` reach ``find`` and ``sort`` as ``-delete`` and ``/o``. sh and PowerShell split a
line themselves, so there is one reading, or two where only bash writes a brace list out. cmd.exe
hands the program the whole line, and programs do not agree on it: a native one keeps ``'`` as
text, one built for a Unix shell groups by it, and both let ``\"`` be a plain quote, which cmd.exe
does not. There every reading is returned, and the caller goes by the strictest.
"""

from __future__ import annotations

import os
import re
from typing import NamedTuple

# After a caret these keep a meaning of their own, so the pair stays for the command splitter.
_CARET_KEEPS = frozenset("&|<>()^%!")
# bash takes `\'` inside `$'...'` for a quote mark, dash does not: where the quote ends is unknown.
_ANSI_QUOTE_ESCAPE_RE = re.compile(r"\$'[^']*\\'")


class ShellWords(NamedTuple):
    """One reading of a segment: the words as written, and as the program gets them."""

    raw: list[str]
    values: list[str]


def uses_cmd(*, powershell: bool) -> bool:
    return os.name == "nt" and not powershell


def shell_text(command: str, *, powershell: bool) -> str | None:
    r"""*command* without the carets cmd.exe drops; None when its quoting cannot be read.

    ``d^el x`` is ``del x``. A caret before a quote mark or a line break changes where words and
    commands end, so such a line is not guessed at.
    """
    if not uses_cmd(powershell=powershell):
        posix = os.name != "nt" and not powershell
        return None if posix and _ANSI_QUOTE_ESCAPE_RE.search(command) else command
    out: list[str] = []
    quoted, index = False, 0
    while index < len(command):
        char = command[index]
        following = command[index + 1 : index + 2]
        if char == '"':
            quoted = not quoted
        elif char == "^" and not quoted:
            if following and following in '"\r\n':
                return None
            if following in _CARET_KEEPS and following:
                out.append(char)
            out.append(following)
            index += 2
            continue
        out.append(char)
        index += 1
    return "".join(out)


def split_shell_words(segment: str, *, powershell: bool, windows: bool) -> list[str] | None:
    """Split on unquoted whitespace, keeping quote-joined tokens like ``".e"nv`` intact."""
    posix, words, buf, quote, idx, length = not windows, [], [], "", 0, len(segment)
    esc = "\\" if posix else ("`" if powershell else "")
    while idx < length:
        ch = segment[idx]
        if quote:
            buf.append(ch)
            if ch == quote:
                quote = ""
            elif esc and quote == '"' and ch == esc and idx + 1 < length:
                idx += 1
                buf.append(segment[idx])
        elif ch.isspace():
            if buf:
                words.append("".join(buf))
                buf = []
        elif ch == '"' or ((posix or powershell) and ch == "'"):
            quote = ch
            buf.append(ch)
        elif esc and ch == esc and idx + 1 < length:
            idx += 1
            buf.extend((ch, segment[idx]))
        else:
            buf.append(ch)
        idx += 1
    if quote:
        return None
    if buf:
        words.append("".join(buf))
    return words


def _program_words(segment: str, *, single: bool, backslash: bool) -> ShellWords:
    """A Windows program's own reading. A quote left open runs to the end of the line."""
    raw: list[str] = []
    values: list[str] = []
    word: list[str] = []
    value: list[str] = []
    quote, escapes = "", 0
    for char in segment:
        escaped = backslash and escapes % 2 == 1
        escapes = escapes + 1 if char == "\\" else 0
        if not quote and char.isspace():
            if word:
                raw.append("".join(word))
                values.append("".join(value))
                word, value = [], []
            continue
        word.append(char)
        if char == '"' and escaped:
            value[-1:] = [char]
        elif quote and char == quote:
            quote = ""
        elif not quote and (char == '"' or (single and char == "'")):
            quote = char
        else:
            value.append(char)
    if word:
        raw.append("".join(word))
        values.append("".join(value))
    return ShellWords(raw, values)


_QUOTED_RE = re.compile(r"""'[^']*'|"(?:\\.|[^"\\])*"|\\.""", re.S)
# A list or a sequence still in a word after ours were written out: bash may read it as one.
_BRACE_LIST_LEFT_RE = re.compile(r"\{[^,]*,[^}]*\}|\{[^{}.]*(?:\.(?!\.)[^{}.]*)*\.\.[^{}]*\}", re.S)


def _with_braces_expanded(words: list[str]) -> list[str] | None:
    """*words* with every unquoted brace list written out; None when that cannot be told.

    That is for too many of them, and for one that bash reads another way than we do: it takes the
    first ``}`` of ``{a},-delete}`` as text.
    """
    from sidecar.ai.tools.builtins.shell_path_sensitive import (
        MAX_BRACE_EXPANSIONS,
        expand_posix_braces,
    )

    expanded: list[str] = []
    for word in words:
        # More groups than words allowed: not worth reading one inside the other.
        options = expand_posix_braces(word) if word.count("{") <= MAX_BRACE_EXPANSIONS else None
        if options is None or any(
            _BRACE_LIST_LEFT_RE.search(_QUOTED_RE.sub("", option)) for option in options
        ):
            return None
        expanded.extend(option for option in options if option)  # bash drops an empty one
    return expanded


def brace_lists_overflow(segment: str, *, powershell: bool) -> bool:
    """Whether what bash writes the brace lists out as is not known."""
    if powershell or uses_cmd(powershell=powershell) or "{" not in segment:
        return False
    words = split_shell_words(segment, powershell=False, windows=os.name == "nt")
    return words is not None and _with_braces_expanded(words) is None


def shell_word_readings(segment: str, *, powershell: bool) -> list[ShellWords]:
    """Every way a program may read *segment*; empty when the shell itself cannot read it."""
    if not uses_cmd(powershell=powershell):
        # Imported on use: the sidecar's boot import graph stays without it.
        from sidecar.ai.tools.builtins.shell_path_sensitive import unquote_shell_value

        words = split_shell_words(segment, powershell=powershell, windows=os.name == "nt")
        if words is None:
            return []
        # bash writes `{-delete,-print}` out as two words before the program starts, dash does not
        # (JB-573): both are judged.
        written_out = words if powershell else _with_braces_expanded(words) or words
        return [
            ShellWords(reading, [
                unquote_shell_value(word, cmd=False, powershell=powershell) for word in reading
            ])
            for reading in ([words] if written_out == words else [words, written_out])
        ]
    readings: list[ShellWords] = []
    for single in (True, False):
        for backslash in (False, True):
            reading = _program_words(segment, single=single, backslash=backslash)
            if reading not in readings:
                readings.append(reading)
    return readings


def loose_value(token: str) -> str:
    """*token* without any quoting, for spotting a dangerous name: it never hides one."""
    if os.name == "nt":
        return token.replace('"', "").replace("'", "").replace("`", "")
    from sidecar.ai.tools.builtins.shell_path_sensitive import unquote_shell_value

    return unquote_shell_value(token, cmd=False, powershell=False)


__all__ = [
    "ShellWords", "brace_lists_overflow", "loose_value", "shell_text", "shell_word_readings",
    "split_shell_words", "uses_cmd",
]
