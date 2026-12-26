"""Candidate walking, glob matching and bounded file-content scanning for ``grep_search``.

The glob matcher and link-entry rule are shared with ``glob_files``.
"""

from __future__ import annotations

import fnmatch
import os
import re
import stat
from collections import deque
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

from sidecar.ai.error_codes import CMP_TOOL_IO_FAILED
from sidecar.ai.tools.builtins.file_state import is_binary_extension, open_regular_file
from sidecar.ai.tools.builtins.filesystem_common import (
    SEARCH_IGNORE_DIRS,
    workspace_relative_path,
)
from sidecar.ai.tools.builtins.filesystem_external import is_external_folder, is_not_local
from sidecar.ai.tools.contracts import ToolExecutionFailure

if TYPE_CHECKING:
    from sidecar.ai.tools.builtins.search_ignore import SearchIgnoreFilter
    from sidecar.ai.tools.workspace import WorkspaceGuard

MAX_RENDERED_LINE_CHARS = 500
# A rendered line is ``path:12:text``. Grouped output (row 108) asks for context
# lines as ``path:12-text``, the way ripgrep marks them.
MATCH_SEPARATOR = ":"
CONTEXT_SEPARATOR = "-"
MAX_BRACE_EXPANSIONS = 32
_FILE_ATTRIBUTE_REPARSE_POINT = 0x400
_IO_REPARSE_TAG_NAME_SURROGATE = 0x20000000
_WALK_BUDGET_CHECK_INTERVAL = 256
_GLOB_METACHARACTERS = frozenset("*?[")


class BraceExpansionLimitError(ValueError):
    pass


def file_kind(workspace: WorkspaceGuard, path: Path) -> str:
    """How a search treats a candidate: ``binary``, ``not_local`` or ``text`` (read)."""
    if is_binary_extension(path):
        return "binary"
    # Row 252: a cloud file that is only online would be downloaded by reading it. Only
    # files about to be read pay for the check.
    if is_external_folder(workspace) and is_not_local(path):
        return "not_local"
    return "text"


def matches_relative_glob(relative_path: str, pattern: str) -> bool:
    """Match a search-root-relative path against one brace-expanded glob.

    A slash-free pattern matches the file name at any depth; otherwise the path
    must match segment by segment, anchored at the search root, where ``**``
    spans zero or more directories (so a leading ``**/`` also matches root files).
    """
    normalized = relative_path.replace("\\", "/")
    token = pattern.replace("\\", "/")
    if "/" not in token:
        return matches_segment(normalized.rsplit("/", 1)[-1], token)
    path_parts = tuple(part for part in normalized.split("/") if part)
    pattern_parts = tuple(part for part in token.split("/") if part)
    return matches_glob_parts(path_parts, pattern_parts)


def matches_glob_parts(
    path_parts: tuple[str, ...],
    pattern_parts: tuple[str, ...],
) -> bool:
    states: set[tuple[int, int]] = {(0, 0)}
    visited: set[tuple[int, int]] = set()
    while states:
        path_index, pattern_index = states.pop()
        state = (path_index, pattern_index)
        if state in visited:
            continue
        visited.add(state)
        if pattern_index == len(pattern_parts):
            if path_index == len(path_parts):
                return True
            continue
        pattern_part = pattern_parts[pattern_index]
        if pattern_part == "**":
            states.add((path_index, pattern_index + 1))
            if path_index < len(path_parts):
                states.add((path_index + 1, pattern_index))
            continue
        if path_index < len(path_parts) and matches_segment(
            path_parts[path_index], pattern_part
        ):
            states.add((path_index + 1, pattern_index + 1))
    return False


def matches_segment(value: str, pattern: str) -> bool:
    if os.name == "nt":
        return fnmatch.fnmatchcase(value.lower(), pattern.lower())
    return fnmatch.fnmatchcase(value, pattern)


def is_link_entry(entry: os.DirEntry[str]) -> bool:
    """A symlink, or on Windows a junction or other name-surrogate reparse point.

    Python 3.11 does not report a junction as a symlink, so a walk would follow
    it (loops, duplicates). Other reparse points (cloud-file placeholders, dedup)
    are the file itself and stay walkable; an unknown tag fails closed.
    """
    if entry.is_symlink():
        return True
    if os.name != "nt":
        return False
    return _is_name_surrogate(entry.stat(follow_symlinks=False))


def _is_name_surrogate(info: os.stat_result) -> bool:
    if not getattr(info, "st_file_attributes", 0) & _FILE_ATTRIBUTE_REPARSE_POINT:
        return False
    tag = int(getattr(info, "st_reparse_tag", 0) or 0)
    return not tag or bool(tag & _IO_REPARSE_TAG_NAME_SURROGATE)


def is_link_path(path: Path) -> bool:
    """``is_link_entry`` for a path; an unreadable entry fails closed."""
    try:
        info = os.lstat(path)
    except OSError:
        return True
    if stat.S_ISLNK(info.st_mode):
        return True
    return os.name == "nt" and _is_name_surrogate(info)


def iter_candidate_files(
    search_root: Path,
    workspace: WorkspaceGuard,
    include_patterns: Sequence[str] | None,
    *,
    budget_exhausted: Callable[[], bool] | None = None,
    ignore_filter: SearchIgnoreFilter | None = None,
) -> Iterator[Path]:
    """Files under ``search_root`` in walk order, never following links.

    Containment is resolved once per directory; a file is trusted as a regular
    non-link entry of a verified directory (the worker re-verifies the opened
    handle against the workspace root). ``budget_exhausted`` is polled every
    256 entries so a walk whose files ``include_patterns`` all reject still stops.
    When every include pattern has a literal leading directory the walk starts
    there instead (same matches, see ``literal_anchor_directories``), and
    ``ignore_filter`` prunes what git ignores below ``search_root``.
    """
    if search_root.is_file():
        if not include_patterns or any(
            matches_relative_glob(search_root.name, pattern) for pattern in include_patterns
        ):
            yield search_root
        return
    starts = _walk_starts(search_root, workspace, include_patterns, ignore_filter)
    walk = _CandidateWalk(starts, workspace, budget_exhausted, ignore_filter)
    while walk.pending:
        files = walk.next_directory()
        if files is None:
            return
        for candidate in files:
            if include_patterns and not any(
                matches_relative_glob(candidate.relative_to(search_root).as_posix(), pattern)
                for pattern in include_patterns
            ):
                continue
            yield candidate


def literal_anchor_directories(patterns: Sequence[str]) -> tuple[str, ...] | None:
    """Search-root-relative directories that hold every file the patterns can match.

    Per ``matches_relative_glob``, a pattern with a slash is anchored at the
    search root, so its literal leading directory segments bound where it can
    match. None (walk everything) when any pattern is slash-free (it matches at
    any depth), starts with a glob segment, or holds a ``.``/``..`` segment.
    Nested anchors collapse into their ancestor.
    """
    anchors: list[tuple[str, ...]] = []
    for pattern in patterns:
        token = pattern.replace("\\", "/")
        parts = tuple(part for part in token.split("/") if part)
        if "/" not in token or any(part in {".", ".."} for part in parts):
            return None
        literal: list[str] = []
        for part in parts[:-1]:
            if any(character in _GLOB_METACHARACTERS for character in part):
                break
            literal.append(part)
        if not literal:
            return None
        anchors.append(tuple(literal))
    return tuple("/".join(anchor) for anchor in _outermost(anchors))


def _outermost(anchors: Iterable[tuple[str, ...]]) -> list[tuple[str, ...]]:
    """Deduplicated anchors in walk order (the walk sorts names case-blind),
    dropping any inside another; names compare case-blind only on Windows.
    """
    def same(parts: tuple[str, ...]) -> tuple[str, ...]:
        return tuple(part.lower() for part in parts) if os.name == "nt" else parts

    kept: list[tuple[str, ...]] = []
    for anchor in sorted(anchors, key=lambda parts: tuple(part.lower() for part in parts)):
        if not any(same(anchor)[: len(outer)] == same(outer) for outer in kept):
            kept.append(anchor)
    return kept


def _walk_starts(
    search_root: Path,
    workspace: WorkspaceGuard,
    include_patterns: Sequence[str] | None,
    ignore_filter: SearchIgnoreFilter | None,
) -> list[Path]:
    """The directories the walk starts from: the search root, or its literal anchors.

    An anchor is kept only where the full walk would reach it: through no link,
    ``SEARCH_IGNORE_DIRS`` entry or gitignored directory, and inside the root.
    """
    anchors = literal_anchor_directories(include_patterns) if include_patterns else None
    if anchors is None:
        return [search_root]
    resolved: list[tuple[tuple[str, ...], Path]] = []
    for anchor in anchors:
        lexical = search_root / anchor
        try:
            target = workspace.ensure_within_root(lexical)
            parts = target.relative_to(search_root).parts
        except (ToolExecutionFailure, ValueError):
            continue
        chain = [search_root.joinpath(*parts[: index + 1]) for index in range(len(parts))]
        if (
            not parts
            or not target.is_dir()
            or any(part in SEARCH_IGNORE_DIRS for part in parts)
            or any(is_link_path(step) for step in chain)
            or (ignore_filter is not None and not ignore_filter.allows_directory_chain(target))
        ):
            continue
        resolved.append((parts, target))
    by_parts = {parts: target for parts, target in resolved}
    return [by_parts[parts] for parts in _outermost(by_parts)]


class _CandidateWalk:
    def __init__(
        self,
        roots: Sequence[Path],
        workspace: WorkspaceGuard,
        budget_exhausted: Callable[[], bool] | None,
        ignore_filter: SearchIgnoreFilter | None = None,
    ) -> None:
        self._workspace = workspace
        self._budget_exhausted = budget_exhausted
        self._ignore_filter = ignore_filter
        # What the owner left out of an outside folder (row 252); empty for a project.
        self._left_out: tuple[str, ...] = getattr(workspace, "excluded", ())
        self._entries = 0
        self.pending = list(reversed(roots))
        # Backstop against any link shape the entry check misses.
        self._seen = {os.path.normcase(str(root)) for root in roots}

    def next_directory(self) -> list[Path] | None:
        """The next directory's files, sorted; queues its subdirectories.

        None once the runtime budget is exhausted.
        """
        directory = self.pending.pop()
        try:
            with os.scandir(directory) as iterator:
                entries = list(iterator)
        except OSError:
            return []
        files: list[str] = []
        subdirectories: list[str] = []
        for entry in entries:
            self._entries += 1
            if self._entries % _WALK_BUDGET_CHECK_INTERVAL == 0 and self._over_budget():
                return None
            try:
                if is_link_entry(entry):
                    continue
                if entry.is_dir(follow_symlinks=False):
                    if entry.name not in SEARCH_IGNORE_DIRS and self._allows_directory(
                        directory / entry.name
                    ):
                        subdirectories.append(entry.name)
                elif entry.is_file(follow_symlinks=False):
                    files.append(entry.name)
            except OSError:
                continue
        self._queue(directory, subdirectories)
        paths = [directory / name for name in sorted(files, key=str.lower)]
        if self._ignore_filter is None:
            return paths
        return [path for path in paths if self._ignore_filter.allows_file(path)]

    def _allows_directory(self, path: Path) -> bool:
        if self._left_out:
            # Lazy, as in filesystem_common. Before git is asked: an ignored folder is counted
            # in the result, a left-out one must not be (JB-460).
            from sidecar.ai.tools.external_read_grant import is_left_out

            if is_left_out(str(path), self._left_out):
                return False
        return self._ignore_filter is None or self._ignore_filter.allows_directory(path)

    def _over_budget(self) -> bool:
        return self._budget_exhausted is not None and self._budget_exhausted()

    def _queue(self, directory: Path, names: list[str]) -> None:
        kept: list[Path] = []
        for name in sorted(names, key=str.lower):
            try:
                resolved = self._workspace.ensure_within_root(directory / name)
            except ToolExecutionFailure:
                continue
            key = os.path.normcase(str(resolved))
            if key not in self._seen:
                self._seen.add(key)
                kept.append(resolved)
        self.pending.extend(reversed(kept))


def expand_brace_patterns(pattern: str) -> tuple[str, ...]:
    """Expand comma lists and brace alternatives without invoking a shell.

    A top-level comma (outside braces and brackets) separates alternatives, so
    ``"a.js, b.js"`` reads like ``{a.js,b.js}``.
    """
    pending = list(reversed(split_top_level_commas(pattern)))
    if len(pending) > MAX_BRACE_EXPANSIONS:
        raise BraceExpansionLimitError
    expanded: list[str] = []
    while pending:
        candidate = pending.pop()
        brace = _find_expandable_brace(candidate)
        if brace is None:
            expanded.append(candidate)
            continue
        start, end, alternatives = brace
        if len(pending) + len(expanded) + len(alternatives) > MAX_BRACE_EXPANSIONS:
            raise BraceExpansionLimitError
        prefix = candidate[:start]
        suffix = candidate[end + 1 :]
        pending.extend(f"{prefix}{alternative}{suffix}" for alternative in alternatives)
    return tuple(dict.fromkeys(expanded))


def split_top_level_commas(pattern: str) -> tuple[str, ...]:
    """Split on commas outside braces and brackets, trimming each alternative.

    Empty alternatives are dropped; a pattern with none left stays whole, and
    so does one where any part has no ``.``, ``/`` or glob character, so a
    literal name such as ``Smith, John.docx`` still matches itself.
    """
    parts: list[str] = []
    depth = 0
    in_bracket = False
    start = 0
    for index, character in enumerate(pattern):
        if in_bracket:
            in_bracket = character != "]"
        elif character == "[":
            in_bracket = True
        elif character == "{":
            depth += 1
        elif character == "}" and depth:
            depth -= 1
        elif character == "," and not depth:
            parts.append(pattern[start:index])
            start = index + 1
    parts.append(pattern[start:])
    alternatives = tuple(part.strip() for part in parts if part.strip())
    if len(alternatives) > 1 and not all(_looks_like_file_pattern(part) for part in alternatives):
        return (pattern,)
    return alternatives or (pattern,)


def _looks_like_file_pattern(part: str) -> bool:
    return any(character in part for character in "./\\*?[{")


def _find_expandable_brace(pattern: str) -> tuple[int, int, tuple[str, ...]] | None:
    stack: list[int] = []
    for index, character in enumerate(pattern):
        if character == "{":
            stack.append(index)
            continue
        if character != "}" or not stack:
            continue
        start = stack.pop()
        alternatives = tuple(pattern[start + 1 : index].split(","))
        if len(alternatives) > 1:
            return start, index, alternatives
    return None


@dataclass(frozen=True)
class FileSearchResult:
    lines: list[str]
    returned_match_count: int
    total_match_count: int
    truncated: bool
    truncated_by_bytes: bool
    truncated_by_line_length: bool
    output_bytes_used: int
    # Set only by a match-summary request: the index of the first summarized text
    # the pattern matches (None for none) and its distinct non-empty matches.
    first_match_index: int | None = None
    distinct_match_count: int | None = None


def search_file(  # noqa: PLR0913
    path: Path,
    compiled: re.Pattern[str],
    workspace_root: Path | None,
    context_lines: int,
    max_output_matches: int,
    max_output_bytes: int,
) -> FileSearchResult:
    display_path = workspace_relative_path(path, workspace_root)
    with open_regular_file(
        path, "r", authorized_root=workspace_root, encoding="utf-8", errors="replace", newline="",
    ) as handle:
        return search_lines(
            handle,
            compiled,
            display_path,
            context_lines,
            max_output_matches,
            max_output_bytes,
        )


def search_lines(  # noqa: PLR0913
    lines: Iterable[str],
    compiled: re.Pattern[str],
    display_path: str,
    context_lines: int,
    max_output_matches: int,
    max_output_bytes: int,
    *,
    line_label: str = "",
    first_line: int = 1,
    context_separator: str = MATCH_SEPARATOR,
) -> FileSearchResult:
    """Search already-extracted lines, e.g. one PDF page, numbered from ``first_line``.

    ``line_label`` prefixes each rendered line number (``L`` gives ``p3:L7``).
    ``context_separator`` ends a context line's prefix (``12-text``); the default
    renders context lines like matches (``12:text``).
    """
    if context_lines <= 0:
        return _search_without_context(
            lines,
            compiled,
            display_path,
            max_output_matches,
            max_output_bytes,
            line_label=line_label,
            first_line=first_line,
        )
    return _search_with_context(
        lines,
        compiled,
        display_path,
        context_lines,
        max_output_matches,
        max_output_bytes,
        line_label=line_label,
        first_line=first_line,
        context_separator=context_separator,
    )


class _OutputAccumulator:
    def __init__(self, *, max_bytes: int) -> None:
        self._max_bytes = max(0, max_bytes)
        self.lines: list[str] = []
        self.bytes_used = 0
        self.truncated = False

    def add_line(self, line: str) -> bool:
        additional_bytes = len(line.encode("utf-8"))
        if self.lines:
            additional_bytes += 1
        if self.bytes_used + additional_bytes > self._max_bytes:
            self.truncated = True
            return False
        self.lines.append(line)
        self.bytes_used += additional_bytes
        return True


def _line_window(content: str, match_start: int) -> tuple[int, int]:
    """Return the ``[start, end)`` slice of ``content`` to show around a match."""
    limit = MAX_RENDERED_LINE_CHARS
    start = max(0, min(match_start, len(content)) - limit // 3)
    end = min(len(content), start + limit)
    if end == len(content):
        start = max(0, end - limit)
    return start, end


def _render_search_line(
    display_path: str,
    line_number: int,
    line: str,
    match_start: int | None = None,
    line_label: str = "",
) -> tuple[str, bool]:
    """Render one result line; long matched lines show a window around the match.

    Context lines (``match_start`` is None) keep the head clip.
    """
    content = line.rstrip("\r\n")
    prefix = f"{display_path}:{line_label}{line_number}{MATCH_SEPARATOR}"
    if len(content) <= MAX_RENDERED_LINE_CHARS:
        return f"{prefix}{content}", False
    if match_start is None:
        return f"{prefix}{content[:MAX_RENDERED_LINE_CHARS]} [truncated]", True
    start, end = _line_window(content, match_start)
    column_marker = f"[col {start + 1}] ..." if start > 0 else ""
    tail_marker = " [truncated]" if end < len(content) else ""
    return f"{prefix}{column_marker}{content[start:end]}{tail_marker}", True


def _search_without_context(  # noqa: PLR0913
    lines: Iterable[str],
    compiled: re.Pattern[str],
    display_path: str,
    max_output_matches: int,
    max_output_bytes: int,
    *,
    line_label: str = "",
    first_line: int = 1,
) -> FileSearchResult:
    output = _OutputAccumulator(max_bytes=max_output_bytes)
    returned_match_count = 0
    total_match_count = 0
    truncated_by_line_length = False
    for line_number, line in enumerate(lines, start=first_line):
        match = compiled.search(line)
        if match is None:
            continue
        total_match_count += 1
        if returned_match_count >= max_output_matches or output.truncated:
            continue
        rendered_line, line_truncated = _render_search_line(
            display_path, line_number, line, match.start(), line_label
        )
        if not output.add_line(rendered_line):
            continue
        truncated_by_line_length = truncated_by_line_length or line_truncated
        returned_match_count += 1
    truncated = (
        total_match_count > returned_match_count or output.truncated or truncated_by_line_length
    )
    return FileSearchResult(
        lines=list(output.lines),
        returned_match_count=returned_match_count,
        total_match_count=total_match_count,
        truncated=truncated,
        truncated_by_bytes=output.truncated,
        truncated_by_line_length=truncated_by_line_length,
        output_bytes_used=output.bytes_used,
    )


def _search_with_context(  # noqa: PLR0913
    lines: Iterable[str],
    compiled: re.Pattern[str],
    display_path: str,
    context_lines: int,
    max_output_matches: int,
    max_output_bytes: int,
    *,
    line_label: str = "",
    first_line: int = 1,
    context_separator: str = MATCH_SEPARATOR,
) -> FileSearchResult:
    before: deque[tuple[int, str]] = deque(maxlen=context_lines)
    block_lines: list[_BlockLine] = []
    output = _OutputAccumulator(max_bytes=max_output_bytes)
    last_added_line = 0
    pending_after = 0
    render_slots_used = 0
    visible_match_count = 0
    total_match_count = 0
    truncated_by_line_length = False

    for line_number, line in enumerate(lines, start=first_line):
        match = compiled.search(line)
        is_match = match is not None
        if match is not None:
            total_match_count += 1

        if is_match and render_slots_used < max_output_matches and not output.truncated:
            for buffered_line in before:
                last_added_line = _append_context_line(
                    block_lines,
                    buffered_line,
                    last_added_line,
                )
            last_added_line = _append_context_line(
                block_lines,
                (line_number, line),
                last_added_line,
                match_start=match.start() if match is not None else None,
            )
            render_slots_used += 1
            pending_after = context_lines
        elif pending_after > 0 and block_lines:
            last_added_line = _append_context_line(
                block_lines,
                (line_number, line),
                last_added_line,
            )
            pending_after -= 1
            if pending_after == 0:
                visible_count, block_line_truncated = _flush_block(
                    display_path,
                    block_lines,
                    output,
                    line_label,
                    context_separator,
                )
                visible_match_count += visible_count
                truncated_by_line_length = truncated_by_line_length or block_line_truncated
                block_lines = []
        before.append((line_number, line))

    if block_lines:
        visible_count, block_line_truncated = _flush_block(
            display_path, block_lines, output, line_label, context_separator
        )
        visible_match_count += visible_count
        truncated_by_line_length = truncated_by_line_length or block_line_truncated

    truncated = (
        total_match_count > visible_match_count or output.truncated or truncated_by_line_length
    )
    return FileSearchResult(
        lines=list(output.lines),
        returned_match_count=visible_match_count,
        total_match_count=total_match_count,
        truncated=truncated,
        truncated_by_bytes=output.truncated,
        truncated_by_line_length=truncated_by_line_length,
        output_bytes_used=output.bytes_used,
    )


# (line number, raw line, match start column or None for a context line)
_BlockLine = tuple[int, str, int | None]


def _append_context_line(
    block_lines: list[_BlockLine],
    candidate: tuple[int, str],
    last_added_line: int,
    *,
    match_start: int | None = None,
) -> int:
    line_number, line = candidate
    if line_number <= last_added_line:
        return last_added_line
    block_lines.append((line_number, line, match_start))
    return line_number


def _flush_block(
    display_path: str,
    block_lines: list[_BlockLine],
    output: _OutputAccumulator,
    line_label: str = "",
    context_separator: str = MATCH_SEPARATOR,
) -> tuple[int, bool]:
    visible_match_count = 0
    truncated_by_line_length = False
    appended_any = False
    for line_number, line, match_start in block_lines:
        rendered_line, line_truncated = _render_search_line(
            display_path, line_number, line, match_start, line_label
        )
        if match_start is None and context_separator != MATCH_SEPARATOR:
            # The separator after the line number marks this as a context line.
            head = len(f"{display_path}:{line_label}{line_number}")
            rendered_line = f"{rendered_line[:head]}{context_separator}{rendered_line[head + 1:]}"
        if not output.add_line(rendered_line):
            break
        appended_any = True
        truncated_by_line_length = truncated_by_line_length or line_truncated
        if match_start is not None:
            visible_match_count += 1
    if appended_any and not output.truncated:
        output.add_line("")
    return visible_match_count, truncated_by_line_length


# Worker protocol: grep_search's regex worker runs these in its own process.

MATCH_SUMMARY_OP = "match_summary"


def run_lines_request(request: dict[str, object]) -> dict[str, object]:
    """Worker side of a ``lines`` request: one chunk of extracted text, e.g. a PDF page."""
    if request.get("op") == MATCH_SUMMARY_OP:
        return run_match_summary_request(request)
    lines_value = request.get("lines")
    display_path = request.get("display_path")
    pattern_value = request.get("pattern")
    if (
        not isinstance(lines_value, list)
        or not all(isinstance(line, str) for line in lines_value)
        or not isinstance(display_path, str)
        or not isinstance(pattern_value, str)
    ):
        return worker_error_response(
            code=CMP_TOOL_IO_FAILED,
            message="grep worker received invalid lines, display path or pattern",
            retryable=True,
        )
    try:
        result = search_lines(
            lines_value,
            re.compile(pattern_value, int(str(request.get("flags", 0)))),
            display_path,
            int(str(request.get("context_lines", 0))),
            int(str(request.get("max_output_matches", 0))),
            int(str(request.get("max_output_bytes", 0))),
            line_label=str(request.get("line_label") or ""),
            first_line=int(str(request.get("first_line", 1))),
            context_separator=request_context_separator(request),
        )
    except Exception as error:  # noqa: BLE001
        return worker_error_response(
            code=CMP_TOOL_IO_FAILED,
            message=f"grep worker failed: {error}",
            retryable=True,
        )
    return worker_ok_response(result)


def request_context_separator(request: dict[str, object]) -> str:
    """The request's context-line separator: only ``-`` is accepted besides the default."""
    asked = request.get("context_separator") == CONTEXT_SEPARATOR
    return CONTEXT_SEPARATOR if asked else MATCH_SEPARATOR


def run_match_summary_request(request: dict[str, object]) -> dict[str, object]:
    """Worker side of knowledge_search's per-file snippet and term-count pass.

    Over already-rendered line texts: the first one the pattern matches and how
    many distinct non-empty matches (casefolded) they hold. It runs here, under
    the worker's timeout, so the model's regex never executes in the parent.
    """
    texts = request.get("lines")
    pattern_value = request.get("pattern")
    if (
        not isinstance(texts, list)
        or not all(isinstance(text, str) for text in texts)
        or not isinstance(pattern_value, str)
    ):
        return worker_error_response(
            code=CMP_TOOL_IO_FAILED,
            message="grep worker received invalid summary lines or pattern",
            retryable=True,
        )
    try:
        compiled = re.compile(pattern_value, int(str(request.get("flags", 0))))
        first_match_index = next(
            (index for index, text in enumerate(texts) if compiled.search(text)), None
        )
        distinct = {
            match.group(0).casefold()
            for text in texts
            for match in compiled.finditer(text)
            if match.group(0)
        }
    except Exception as error:  # noqa: BLE001
        return worker_error_response(
            code=CMP_TOOL_IO_FAILED,
            message=f"grep worker failed: {error}",
            retryable=True,
        )
    return worker_ok_response(FileSearchResult(
        lines=[],
        returned_match_count=0,
        total_match_count=0,
        truncated=False,
        truncated_by_bytes=False,
        truncated_by_line_length=False,
        output_bytes_used=0,
        first_match_index=first_match_index,
        distinct_match_count=len(distinct),
    ))


def worker_ok_response(result: FileSearchResult) -> dict[str, object]:
    response: dict[str, object] = {
        "status": "ok",
        "lines": list(result.lines),
        "returned_match_count": result.returned_match_count,
        "total_match_count": result.total_match_count,
        "truncated": result.truncated,
        "truncated_by_bytes": result.truncated_by_bytes,
        "truncated_by_line_length": result.truncated_by_line_length,
        "output_bytes_used": result.output_bytes_used,
    }
    if result.distinct_match_count is not None:
        response["first_match_index"] = result.first_match_index
        response["distinct_match_count"] = result.distinct_match_count
    return response


def search_result_from_response(response: object) -> FileSearchResult:
    """Parent side of a worker response; the inverse of ``worker_ok_response``."""
    if not isinstance(response, dict):
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message="grep worker returned an invalid response payload",
            retryable=True,
        )
    if response.get("status") != "ok":
        raise ToolExecutionFailure(
            code=str(response.get("error_code") or CMP_TOOL_IO_FAILED),
            message=str(response.get("message") or "grep worker failed"),
            retryable=bool(response.get("retryable", True)),
        )
    lines = response.get("lines")
    if not isinstance(lines, list) or not all(isinstance(line, str) for line in lines):
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message="grep worker returned invalid search lines",
            retryable=True,
        )
    return FileSearchResult(
        lines=list(lines),
        returned_match_count=int(response.get("returned_match_count", 0)),
        total_match_count=int(response.get("total_match_count", 0)),
        truncated=bool(response.get("truncated", False)),
        truncated_by_bytes=bool(response.get("truncated_by_bytes", False)),
        truncated_by_line_length=bool(response.get("truncated_by_line_length", False)),
        output_bytes_used=int(response.get("output_bytes_used", 0)),
        first_match_index=_optional_count(response.get("first_match_index")),
        distinct_match_count=_optional_count(response.get("distinct_match_count")),
    )


def _optional_count(value: object) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def worker_error_response(*, code: str, message: str, retryable: bool) -> dict[str, object]:
    return {
        "status": "error",
        "error_code": code,
        "message": message,
        "retryable": retryable,
    }
