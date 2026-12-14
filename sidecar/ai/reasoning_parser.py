"""Shared helpers for reasoning markers and delimiter-based extraction."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

THINK_START_TOKEN = "<think>"
THINK_END_TOKEN = "</think>"
REASONING_START_TOKEN = "<reasoning>"
REASONING_END_TOKEN = "</reasoning>"
THINKING_START_TOKEN = "<thinking>"
THINKING_END_TOKEN = "</thinking>"
PIPE_THINKING_START_TOKEN = "<|thinking|>"
PIPE_THINKING_END_TOKEN = "<|/thinking|>"
BRACKET_THOUGHT_START_TOKEN = "[thought]"
BRACKET_THOUGHT_END_TOKEN = "[/thought]"
GEMMA_REASONING_START_TOKEN = "<|channel>thought"
GEMMA_REASONING_END_TOKEN = "<channel|>"
KNOWN_REASONING_MARKER_PAIRS = (
    (THINK_START_TOKEN, THINK_END_TOKEN),
    (REASONING_START_TOKEN, REASONING_END_TOKEN),
    (THINKING_START_TOKEN, THINKING_END_TOKEN),
    (PIPE_THINKING_START_TOKEN, PIPE_THINKING_END_TOKEN),
    (BRACKET_THOUGHT_START_TOKEN, BRACKET_THOUGHT_END_TOKEN),
    (GEMMA_REASONING_START_TOKEN, GEMMA_REASONING_END_TOKEN),
)


def _trailing_partial_marker_length(text: str, marker: str) -> int:
    max_length = min(len(text), max(len(marker) - 1, 0))
    for length in range(max_length, 0, -1):
        if marker.startswith(text[-length:]):
            return length
    return 0


@dataclass(frozen=True)
class ReasoningExtraction:
    reasoning_text: str = ""
    visible_text: str = ""
    used_markers: bool = False


class DelimitedReasoningParser:
    """Incrementally split visible text from hidden reasoning spans."""

    __slots__ = ("_buffer", "_in_reasoning", "_used_markers", "end_token", "start_token")

    def __init__(self, *, start_token: str, end_token: str) -> None:
        self.start_token = str(start_token or "")
        self.end_token = str(end_token or "")
        self._buffer = ""
        self._in_reasoning = False
        self._used_markers = False

    @property
    def used_markers(self) -> bool:
        return self._used_markers

    def feed(self, chunk: str) -> tuple[str, str]:
        if not chunk:
            return ("", "")
        if not self.start_token or not self.end_token:
            return ("", chunk)

        self._buffer += chunk
        reasoning_parts: list[str] = []
        visible_parts: list[str] = []

        while self._buffer:
            marker = self.end_token if self._in_reasoning else self.start_token
            marker_index = self._buffer.find(marker)
            if marker_index != -1:
                prefix = self._buffer[:marker_index]
                if prefix:
                    if self._in_reasoning:
                        reasoning_parts.append(prefix)
                    else:
                        visible_parts.append(prefix)
                self._buffer = self._buffer[marker_index + len(marker) :]
                self._in_reasoning = not self._in_reasoning
                self._used_markers = True
                continue

            tail_length = _trailing_partial_marker_length(self._buffer, marker)
            emit = self._buffer[:-tail_length] if tail_length else self._buffer
            self._buffer = self._buffer[-tail_length:] if tail_length else ""
            if emit:
                if self._in_reasoning:
                    reasoning_parts.append(emit)
                else:
                    visible_parts.append(emit)
            break

        return ("".join(reasoning_parts), "".join(visible_parts))

    def flush(self) -> tuple[str, str]:
        buffered = self._buffer
        self._buffer = ""
        if not buffered:
            return ("", "")
        if self._in_reasoning:
            return (buffered, "")
        return ("", buffered)


def extract_delimited_reasoning(
    text: str,
    *,
    start_token: str,
    end_token: str,
) -> ReasoningExtraction:
    parser = DelimitedReasoningParser(
        start_token=start_token,
        end_token=end_token,
    )
    reasoning_text, visible_text = parser.feed(str(text or ""))
    tail_reasoning, tail_visible = parser.flush()
    return ReasoningExtraction(
        reasoning_text=f"{reasoning_text}{tail_reasoning}",
        visible_text=f"{visible_text}{tail_visible}",
        used_markers=parser.used_markers,
    )


_MIN_FENCE_LEN = 3
_MAX_FENCE_INDENT = 3


def _parse_opening_fence(text: str, start: int) -> tuple[str, int, int] | None:
    if start > 0 and text[start - 1] != "\n":
        return None
    length = len(text)
    pos = start
    while pos < length and pos - start < _MAX_FENCE_INDENT and text[pos] == " ":
        pos += 1
    if pos >= length or text[pos] not in ("`", "~"):
        return None
    fence_char = text[pos]
    fence_end = pos
    while fence_end < length and text[fence_end] == fence_char:
        fence_end += 1
    fence_len = fence_end - pos
    line_end = text.find("\n", fence_end)
    if (
        fence_len < _MIN_FENCE_LEN
        or line_end == -1
        or (fence_char == "`" and "`" in text[fence_end:line_end])
    ):
        return None
    return fence_char, fence_len, line_end + 1


def _find_fenced_code_end(text: str, start: int) -> int | None:
    opened = _parse_opening_fence(text, start)
    if opened is None:
        return None
    fence_char, fence_len, cursor = opened
    length = len(text)
    while cursor < length:
        next_nl = text.find("\n", cursor)
        end_of_line = length if next_nl == -1 else next_nl
        line = text[cursor:end_of_line]
        stripped = line.lstrip(" ")
        indent = len(line) - len(stripped)
        if indent <= _MAX_FENCE_INDENT and stripped.startswith(fence_char * fence_len):
            rest = stripped.lstrip(fence_char)
            if not rest.strip(" \t\r"):
                return length if next_nl == -1 else next_nl + 1
        if next_nl == -1:
            break
        cursor = next_nl + 1
    return length


def _find_inline_code_end(text: str, start: int) -> int | None:
    if text[start] != "`":
        return None
    length = len(text)
    tick_end = start
    while tick_end < length and text[tick_end] == "`":
        tick_end += 1
    tick_len = tick_end - start
    limit = text.find("\n\n", tick_end)
    search_end = length if limit == -1 else limit
    cursor = tick_end
    while cursor < search_end:
        found = text.find("`", cursor, search_end)
        if found == -1:
            return None
        run_end = found
        while run_end < search_end and text[run_end] == "`":
            run_end += 1
        if run_end - found == tick_len:
            return run_end
        cursor = run_end
    return None


def _find_code_end(text: str, start: int) -> int | None:
    fenced = _find_fenced_code_end(text, start)
    if fenced is not None:
        return fenced
    if text[start] == "`":
        return _find_inline_code_end(text, start)
    return None


def _strip_single_reasoning_block(text: str, start_token: str, end_token: str) -> str:
    if start_token not in text:
        return text
    if "`" not in text and "~" not in text:
        return extract_delimited_reasoning(
            text, start_token=start_token, end_token=end_token
        ).visible_text
    out: list[str] = []
    length = len(text)
    index = 0
    while index < length:
        if text.startswith(start_token, index):
            close_index = text.find(end_token, index + len(start_token))
            if close_index == -1:
                break
            index = close_index + len(end_token)
            continue
        code_end = _find_code_end(text, index)
        if code_end is not None:
            out.append(text[index:code_end])
            index = code_end
            continue
        out.append(text[index])
        index += 1
    return "".join(out)


def _strip_markers_plain(text: str) -> str:
    cleaned = text
    for start_token, end_token in KNOWN_REASONING_MARKER_PAIRS:
        cleaned = cleaned.replace(start_token, "").replace(end_token, "")
    return cleaned


def strip_known_reasoning_blocks(text: str) -> str:
    visible_text = str(text or "")
    for start_token, end_token in KNOWN_REASONING_MARKER_PAIRS:
        visible_text = _strip_single_reasoning_block(visible_text, start_token, end_token)
    return visible_text


def strip_known_reasoning_markers(text: str) -> str:
    cleaned = str(text or "")
    if "`" not in cleaned and "~" not in cleaned:
        return _strip_markers_plain(cleaned)
    out: list[str] = []
    plain_start = 0
    length = len(cleaned)
    index = 0
    while index < length:
        code_end = _find_code_end(cleaned, index)
        if code_end is not None:
            if plain_start < index:
                out.append(_strip_markers_plain(cleaned[plain_start:index]))
            out.append(cleaned[index:code_end])
            index = code_end
            plain_start = index
            continue
        index += 1
    if plain_start < length:
        out.append(_strip_markers_plain(cleaned[plain_start:]))
    return "".join(out)


class MarkdownCodeSanitizer:
    """Apply a text sanitizer across streamed chunks while preserving Markdown code.

    Tracks open fenced code blocks (````` / ``~~~``) and inline backtick spans
    across chunk boundaries so literal reasoning markers inside quoted code
    (for example ``/<think>[\\s\\S]*?<\\/think>/gi``) survive token-by-token
    streaming untouched while leaked prose markers are still stripped.
    """

    __slots__ = (
        "_fence_char",
        "_fence_len",
        "_inline_ticks",
        "_line_head",
        "_line_start",
        "_prev_newline",
    )

    def __init__(self) -> None:
        self._fence_char = ""
        self._fence_len = 0
        self._inline_ticks = 0
        self._line_start = True
        self._line_head = ""
        self._prev_newline = False

    def sanitize(self, chunk: str, sanitize_fn: Callable[[str], str]) -> str:
        if not chunk:
            return ""
        if self._can_fast_sanitize(chunk):
            return sanitize_fn(chunk)
        out: list[str] = []
        plain: list[str] = []
        index = 0
        length = len(chunk)
        while index < length:
            ch = chunk[index]
            if self._fence_char:
                out.append(ch)
                self._advance_in_fence(ch)
                index += 1
            elif self._inline_ticks:
                index = self._consume_inline_code(chunk, index, out)
            elif ch == "`" or (ch == "~" and self._line_start):
                index = self._consume_code_opener(chunk, index, plain, out, sanitize_fn)
            else:
                plain.append(ch)
                self._advance_plain(ch)
                index += 1
        if plain:
            out.append(sanitize_fn("".join(plain)))
        return "".join(out)

    def _can_fast_sanitize(self, chunk: str) -> bool:
        return (
            not self._fence_char
            and self._inline_ticks == 0
            and "`" not in chunk
            and "~" not in chunk
            and "\n" not in chunk
            and not self._line_start
        )

    def _consume_inline_code(self, chunk: str, index: int, out: list[str]) -> int:
        ch = chunk[index]
        if ch == "`":
            run_end = _run_end(chunk, index, "`")
            out.append(chunk[index:run_end])
            if run_end - index == self._inline_ticks:
                self._inline_ticks = 0
            self._prev_newline = False
            self._line_start = False
            return run_end
        out.append(ch)
        if ch == "\n":
            if self._prev_newline:
                self._inline_ticks = 0
            self._prev_newline = True
            self._line_start = True
            self._line_head = ""
        else:
            self._prev_newline = False
            self._line_start = False
        return index + 1

    def _consume_code_opener(
        self,
        chunk: str,
        index: int,
        plain: list[str],
        out: list[str],
        sanitize_fn: Callable[[str], str],
    ) -> int:
        ch = chunk[index]
        run_end = _run_end(chunk, index, ch)
        run_len = run_end - index
        if self._line_start and self._try_open_fence(ch, run_len):
            self._flush_plain(plain, out, sanitize_fn)
            out.append(chunk[index:run_end])
            return run_end
        if ch == "`":
            self._flush_plain(plain, out, sanitize_fn)
            self._inline_ticks = run_len
            self._line_start = False
            self._prev_newline = False
            out.append(chunk[index:run_end])
            return run_end
        plain.append(ch)
        self._advance_plain(ch)
        return index + 1

    @staticmethod
    def _flush_plain(
        plain: list[str], out: list[str], sanitize_fn: Callable[[str], str]
    ) -> None:
        if plain:
            out.append(sanitize_fn("".join(plain)))
            plain.clear()

    def _try_open_fence(self, char: str, run_len: int) -> bool:
        if run_len < _MIN_FENCE_LEN:
            return False
        if len(self._line_head) > _MAX_FENCE_INDENT or any(c != " " for c in self._line_head):
            return False
        self._fence_char = char
        self._fence_len = run_len
        self._line_start = False
        self._line_head = ""
        self._prev_newline = False
        return True

    def _advance_plain(self, ch: str) -> None:
        if ch == "\n":
            self._line_start = True
            self._line_head = ""
            self._prev_newline = True
        elif self._line_start and ch == " " and len(self._line_head) < _MAX_FENCE_INDENT:
            self._line_head += ch
            self._prev_newline = False
        else:
            self._line_start = False
            self._prev_newline = False

    def _advance_in_fence(self, ch: str) -> None:
        if ch == "\n":
            if self._is_closing_fence_line():
                self._fence_char = ""
                self._fence_len = 0
            self._line_start = True
            self._line_head = ""
            self._prev_newline = True
            return
        if self._line_start:
            self._line_head += ch
            if len(self._line_head) > _MAX_FENCE_INDENT + self._fence_len + 8:
                self._line_start = False
        self._prev_newline = False

    def _is_closing_fence_line(self) -> bool:
        if not self._line_start or not self._line_head:
            return False
        stripped = self._line_head.lstrip(" ")
        indent = len(self._line_head) - len(stripped)
        fence = self._fence_char * self._fence_len
        if indent > _MAX_FENCE_INDENT or not stripped.startswith(fence):
            return False
        return not stripped.lstrip(self._fence_char).strip(" \t\r")


def _run_end(text: str, start: int, char: str) -> int:
    end = start
    length = len(text)
    while end < length and text[end] == char:
        end += 1
    return end
