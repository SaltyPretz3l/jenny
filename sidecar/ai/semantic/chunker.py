"""Paragraph- and heading-aware chunking of extracted sections.

Sections are ``(locator, text)`` pairs from ``extract.py``: one per line
(``L<n>-<n>``), page (``p<n>``) or docx paragraph (``para<n>``). Blank lines,
markdown headings and every non-line section boundary end a paragraph; small
paragraphs merge up to ``max_chars``; an oversize paragraph is split at a
sentence boundary (else hard at ``max_chars``). Each chunk after the first
starts with the tail of the previous one, and its locator spans the first..last
unit its text covers, the overlap tail's units included (``L3-40``, ``p2-3``,
``para4-9``).

A code file (``code_path`` with a suffix in ``CODE_SUFFIXES``) is chunked at
definition boundaries instead: a line that starts a function, class or similar
definition (or a decorator above one) begins a new block, so a chunk starts there
once the current one is a third full, and a ``# comment`` or ``#include`` line is
not a Markdown heading. Blank lines, overlap and size splitting are unchanged.
"""

from __future__ import annotations

import re
from bisect import bisect_right
from collections.abc import Iterable, Sequence
from dataclasses import dataclass

from sidecar.ai.semantic.code_paths import is_code_path
from sidecar.ai.semantic.store import MAX_CHUNKS_PER_DOCUMENT

_LOCATOR_RE = re.compile(r"^(?P<prefix>L|p|para)(?P<start>\d+)(?:-(?P<end>\d+))?$")
_HEADING_RE = re.compile(r"^\s{0,3}#{1,6}\s")
_SENTENCE_END_RE = re.compile(r"[.!?;](?=\s)|\n")
_LINE_PREFIX = "L"
_DEFINITION_SCAN_CHARS = 240  # a definition starts within the first characters of its line
# One definition start (Python, JS/TS, Rust, Go, JVM/.NET/Swift/PHP/Ruby), anchored at the
# line start. Every quantifier is a single bounded run, or a repeated keyword that must
# end in whitespace, so matching is linear in the line.
_DEFINITION_RE = re.compile(
    r"[ \t]*(?:"
    r"@[A-Za-z_]"
    r"|(?:(?:public|private|protected|internal|static|final|abstract|open|data|sealed"
    r"|override|export|default|declare|async|unsafe|extern|pub(?:\([^()\n]{0,24}\))?)"
    r"[ \t]+)*(?:"
    r"(?:func|function)(?:[ \t]+[A-Za-z_$(*]|\*)"
    r"|(?:def|class|interface|enum|object|struct|trait|impl|mod|module|namespace|type|fun|fn)"
    r"(?:[ \t]+[A-Za-z_$]|[ \t]*<)"
    r"))"
    r"|[ \t]*(?:export[ \t]+)?(?:const|let|var)[ \t]+[A-Za-z_$][\w$]*"
    r"(?:[ \t]*:[^=\n]{0,80})?[ \t]*=[ \t]*"
    r"(?:\(|async\b|function\b|[A-Za-z_$][\w$]*[ \t]*=>)"
)


@dataclass(frozen=True)
class Chunk:
    ordinal: int
    locator: str
    text: str


@dataclass(frozen=True)
class _Unit:
    """One source line with the locator unit (line/page/paragraph) it came from."""

    text: str
    prefix: str
    number: int


# ``(offset, unit)``: the unit whose text starts at ``offset`` of a block or chunk.
_Mark = tuple[int, _Unit]


@dataclass(frozen=True)
class _Block:
    """A paragraph (or a piece of one) plus where each unit it spans starts."""

    text: str
    marks: tuple[_Mark, ...]
    heading: bool = False


def _block_of(units: Sequence[_Unit], *, heading: bool = False) -> _Block:
    marks: list[_Mark] = []
    offset = 0
    for unit in units:
        marks.append((offset, unit))
        offset += len(unit.text) + 1
    return _Block("\n".join(unit.text for unit in units), tuple(marks), heading)


def _mark_offset(mark: _Mark) -> int:
    return mark[0]


def _marks_within(marks: Sequence[_Mark], start: int, end: int) -> list[_Mark]:
    """The marks of the units overlapping ``[start, end)``, re-based to ``start``.

    ``marks`` ascend by offset: a binary search finds the unit holding ``start``
    and only the overlapping marks are visited (not every mark per piece).
    """
    index = max(bisect_right(marks, start, key=_mark_offset) - 1, 0)
    picked: list[_Mark] = []
    while index < len(marks):
        offset, unit = marks[index]
        if offset >= end:
            break
        picked.append((max(offset - start, 0), unit))
        index += 1
    return picked


def _parse_locator(locator: str) -> tuple[str, int, int]:
    match = _LOCATOR_RE.match(locator)
    if match is None:
        return locator, 0, 0
    start = int(match.group("start"))
    return match.group("prefix"), start, int(match.group("end") or start)


def _format_locator(units: Sequence[_Unit]) -> str:
    prefix = units[0].prefix
    numbers = [unit.number for unit in units if unit.prefix == prefix]
    first, last = min(numbers), max(numbers)
    if prefix != _LINE_PREFIX and first == last:
        return f"{prefix}{first}"
    return f"{prefix}{first}-{last}"


def _blocks(sections: Iterable[tuple[str, str]], *, code: bool = False) -> list[_Block]:
    blocks: list[_Block] = []
    current: list[_Unit] = []
    opens_definition = False  # the paragraph being built starts at a definition
    after_decorator = False  # the previous line was a decorator: its definition joins it

    def flush() -> None:
        nonlocal opens_definition, after_decorator
        if current:
            blocks.append(_block_of(current, heading=opens_definition))
            current.clear()
        opens_definition = after_decorator = False

    for locator, text in sections:
        prefix, start, _end = _parse_locator(locator)
        if prefix != _LINE_PREFIX:
            flush()
        for line in str(text).splitlines() or [""]:
            if not line.strip():
                flush()
                continue
            if code:
                if _DEFINITION_RE.match(line[:_DEFINITION_SCAN_CHARS]):
                    if not after_decorator:
                        flush()
                        opens_definition = True
                    after_decorator = line.lstrip().startswith("@")
                else:
                    after_decorator = False
            elif _HEADING_RE.match(line):
                flush()
                blocks.append(_block_of([_Unit(line, prefix, start)], heading=True))
                continue
            current.append(_Unit(line, prefix, start))
    flush()
    return blocks


def _split_point(text: str, max_chars: int) -> int:
    window = text[: max_chars + 1]
    best = -1
    for match in _SENTENCE_END_RE.finditer(window):
        if match.end() > max_chars // 2:
            best = match.end()
    return best if 0 < best <= max_chars else max_chars


def _split_oversize(block: _Block, max_chars: int) -> list[_Block]:
    """Split one paragraph into pieces of at most ``max_chars``, keeping unit spans."""
    text = block.text
    pieces: list[_Block] = []
    offset = 0
    while offset < len(text):
        window = text[offset : offset + max_chars + 1]
        cut = len(window) if len(text) - offset <= max_chars else _split_point(window, max_chars)
        raw = text[offset : offset + cut]
        piece = raw.strip()
        if piece:
            start = offset + len(raw) - len(raw.lstrip())
            marks = _marks_within(block.marks, start, start + len(piece))
            pieces.append(_Block(piece, tuple(marks), block.heading))
        offset += cut
    return pieces


def _overlap_tail(text: str, overlap_chars: int) -> str:
    if overlap_chars <= 0 or not text:
        return ""
    tail = text[-overlap_chars:]
    space = tail.find(" ")
    if len(text) > overlap_chars and 0 <= space < len(tail) - 1:
        tail = tail[space + 1 :]
    return tail.strip()


class _Assembler:
    def __init__(self, max_chars: int, overlap_chars: int) -> None:
        self.max_chars = max_chars
        self.overlap_chars = overlap_chars
        self.chunks: list[Chunk] = []
        self._texts: list[str] = []
        self._marks: list[_Mark] = []  # offsets into the "\n\n"-joined texts
        self._size = 0
        self._last_marks: list[_Mark] = []  # the previous chunk's, for its overlap tail

    def add(self, block: _Block) -> None:
        text = block.text
        if block.heading and self._size >= self.max_chars // 3:
            self.flush()
        if self._size and self._size + len(text) + 2 > self.max_chars:
            self.flush()
        base = self._size + (2 if self._size else 0)
        self._texts.append(text)
        self._marks.extend((base + offset, unit) for offset, unit in block.marks)
        self._size = base + len(text)

    def flush(self) -> None:
        if not self._texts:
            return
        joined = "\n\n".join(self._texts)
        body = joined.strip()
        if body:
            lead = len(joined) - len(joined.lstrip())
            marks = [(max(offset - lead, 0), unit) for offset, unit in self._marks]
            previous = self.chunks[-1].text if self.chunks else ""
            tail = _overlap_tail(previous, self.overlap_chars)
            if tail:
                # The tail's own units come first, so the locator covers the overlap.
                start = previous.rfind(tail)
                marks = _marks_within(self._last_marks, start, start + len(tail)) + [
                    (offset + len(tail) + 1, unit) for offset, unit in marks]
            text = f"{tail}\n{body}" if tail else body
            units = [unit for _offset, unit in marks]
            self.chunks.append(Chunk(len(self.chunks), _format_locator(units), text))
            self._last_marks = marks
        self._texts, self._marks, self._size = [], [], 0


def chunk_sections(
    sections: Sequence[tuple[str, str]],
    *,
    max_chars: int = 1500,
    overlap_chars: int = 200,
) -> list[Chunk]:
    """Chunk extracted sections; at most ``MAX_CHUNKS_PER_DOCUMENT`` chunks."""
    return chunk_document(sections, max_chars=max_chars, overlap_chars=overlap_chars)[0]


def chunk_document(
    sections: Sequence[tuple[str, str]],
    *,
    max_chars: int = 1500,
    overlap_chars: int = 200,
    code_path: str | None = None,
) -> tuple[list[Chunk], bool]:
    """``chunk_sections`` plus whether ``MAX_CHUNKS_PER_DOCUMENT`` cut off text.

    ``code_path`` is the file's relative path; a code suffix chunks at definitions.
    """
    if max_chars < 1 or overlap_chars < 0:
        raise ValueError("max_chars must be positive and overlap_chars non-negative")
    assembler = _Assembler(max_chars, min(overlap_chars, max_chars // 2))
    truncated = False
    for block in _blocks(sections, code=is_code_path(code_path or "")):
        if len(assembler.chunks) >= MAX_CHUNKS_PER_DOCUMENT:
            truncated = True
            break
        pieces = [block] if len(block.text) <= max_chars else _split_oversize(block, max_chars)
        for piece in pieces:
            assembler.add(piece)
    assembler.flush()
    truncated = truncated or len(assembler.chunks) > MAX_CHUNKS_PER_DOCUMENT
    return assembler.chunks[:MAX_CHUNKS_PER_DOCUMENT], truncated
