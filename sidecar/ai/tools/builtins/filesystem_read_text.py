"""Bounded text reads for ``read_file``: the decoded whole-file read and the
fast and streaming line windows."""

from __future__ import annotations

import codecs
import io
import os
import re
from pathlib import Path

from sidecar.ai.error_codes import CMP_TOOL_IO_FAILED
from sidecar.ai.tools.builtins.file_state import (
    StrictUtf8StreamValidator,
    decode_text_state_strict,
    open_regular_file,
    read_capped_bytes,
)
from sidecar.ai.tools.builtins.filesystem_read_window import (
    MAX_PAGINATED_OUTPUT_BYTES,
    READ_OUTPUT_CHAR_BUDGET,
    StreamedLineBuilder,
    build_read_window_result,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure, ToolHandlerResult

# The paginated "fast path" reads the whole file into memory to slice a window out
# of it, so it stays bounded by the streaming path's *output* cap rather than a
# separate, much larger ceiling that would buffer a big file before any truncation.
READ_WINDOW_FAST_PATH_MAX_BYTES = MAX_PAGINATED_OUTPUT_BYTES
READ_WINDOW_CHUNK_BYTES = 512 * 1024
# The streaming window stops scanning here and reports totals_known=False.
READ_WINDOW_MAX_SCAN_BYTES = 256 * 1024 * 1024
# Line breaks are \r\n, \r or \n: the same rule as the fast path and grep_search.
_LINE_BREAK = re.compile(rb"\r\n|\r|\n")


def _oversize_read_hint(resolved: Path) -> str:
    """What to send instead when a whole-file read is over the limit (a windowed read works)."""
    try:
        size = f"The file is {resolved.stat().st_size} bytes. "
    except OSError:
        size = ""
    return (
        f"{size}Read it in parts, for example read_file with offset=0 and limit=400 and then "
        "the next offset, or use grep_search to find the part you need."
    )


def _read_file_window(  # noqa: PLR0913
    *,
    resolved: Path,
    relative_path: str,
    offset: int,
    limit: int | None,
    root: Path,
    output_char_budget: int = READ_OUTPUT_CHAR_BUDGET,
) -> ToolHandlerResult:
    stat_result = _stat_file(resolved)
    file_size = stat_result.st_size
    if file_size <= READ_WINDOW_FAST_PATH_MAX_BYTES:
        return _read_file_window_fast(
            resolved=resolved,
            relative_path=relative_path,
            offset=offset,
            limit=limit,
            root=root,
            output_char_budget=output_char_budget,
        )
    return _read_file_window_streaming(
        resolved=resolved,
        relative_path=relative_path,
        stat_result=stat_result,
        offset=offset,
        limit=limit,
        root=root,
        output_char_budget=output_char_budget,
    )


def _stat_file(path: Path) -> os.stat_result:
    try:
        return path.stat()
    except OSError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message=f"failed to stat file: {error}",
            retryable=True,
        ) from error


def _read_decoded_file(
    resolved: Path,
    *,
    relative_path: str,
    max_bytes: int,
    root: Path | None,
) -> tuple[os.stat_result, bytes, str, str]:
    """Read a file's raw bytes — re-stat'd from the open handle so size/mtime stay
    coherent with the bytes that get hashed — plus its decoded text. Shared by the
    unpaginated full read and the fast windowed read so both build byte-identical
    full read snapshots. The read itself is capped and identity-checked (see
    ``read_capped_bytes``) instead of an unbounded ``fh.read()``."""
    stat_result, raw_bytes = read_capped_bytes(
        resolved, max_bytes=max_bytes, relative_path=relative_path, authorized_root=root,
    )
    decoded = decode_text_state_strict(raw_bytes, relative_path=relative_path)
    return stat_result, raw_bytes, decoded.text, decoded.encoding


def _read_file_window_fast(  # noqa: PLR0913
    *,
    resolved: Path,
    relative_path: str,
    offset: int,
    limit: int | None,
    root: Path,
    output_char_budget: int = READ_OUTPUT_CHAR_BUDGET,
) -> ToolHandlerResult:
    # Whole-file read (re-stat'd from the open handle) so a window that covers the file
    # is promoted to a full read_snapshot matching the unpaginated path; the dispatcher
    # only routes files <= READ_WINDOW_FAST_PATH_MAX_BYTES here, so the read is bounded.
    stat_result, raw_bytes, content, encoding = _read_decoded_file(
        resolved, relative_path=relative_path, max_bytes=MAX_PAGINATED_OUTPUT_BYTES, root=root,
    )
    # Not str.splitlines: it also breaks on \x0c, \x1c-\x1e, \x85 and U+2028/9.
    lines = io.StringIO(content, newline="").readlines()
    selected_lines: list[str] = []
    selected_bytes = 0
    end_line = None if limit is None else offset + limit
    truncated_by_bytes = False

    for line_index, line in enumerate(lines):
        if line_index < offset:
            continue
        if end_line is not None and line_index >= end_line:
            break
        line_bytes = len(line.encode("utf-8"))
        if selected_bytes + line_bytes > MAX_PAGINATED_OUTPUT_BYTES:
            truncated_by_bytes = True
            break
        selected_lines.append(line)
        selected_bytes += line_bytes

    return build_read_window_result(
        relative_path=relative_path,
        stat_result=stat_result,
        offset=offset,
        limit=limit,
        total_lines=len(lines),
        selected_lines=selected_lines,
        truncated_by_bytes=truncated_by_bytes,
        full_file_bytes=raw_bytes,
        encoding=encoding,
        output_char_budget=output_char_budget,
    )


def _find_line_break(data: bytes, start: int) -> tuple[int, int] | None:
    match = _LINE_BREAK.search(data, start)
    # A lone \r ending the chunk may be half of a CRLF: defer it to the next chunk.
    if match is None or (match.start() == len(data) - 1 and data.endswith(b"\r")):
        return None
    return match.start(), match.end() - match.start()


def _read_file_window_streaming(  # noqa: C901, PLR0912, PLR0913, PLR0915
    *,
    resolved: Path,
    relative_path: str,
    stat_result: os.stat_result,
    offset: int,
    limit: int | None,
    root: Path,
    output_char_budget: int = READ_OUTPUT_CHAR_BUDGET,
) -> ToolHandlerResult:
    selected_lines: list[str] = []
    line_builder = StreamedLineBuilder()
    selected_bytes = 0
    scanned_bytes = 0
    total_lines = 0
    truncated_by_bytes = False
    end_line = None if limit is None else offset + limit
    buffer = b""
    has_open_line_fragment = False
    has_unscanned_content = False
    utf8_validator = StrictUtf8StreamValidator(relative_path=relative_path)
    has_utf8_bom = False

    def should_collect_line(line_index: int) -> bool:
        if truncated_by_bytes or line_index < offset:
            return False
        return end_line is None or line_index < end_line

    try:
        with open_regular_file(resolved, "rb", authorized_root=root) as handle:
            while True:
                if scanned_bytes >= READ_WINDOW_MAX_SCAN_BYTES and handle.read(1):
                    has_unscanned_content = True
                    break
                chunk = handle.read(READ_WINDOW_CHUNK_BYTES)
                if not chunk:
                    break
                scanned_bytes += len(chunk)
                if scanned_bytes == len(chunk) and chunk.startswith(codecs.BOM_UTF8):
                    has_utf8_bom = True
                    chunk = chunk[len(codecs.BOM_UTF8) :]
                utf8_validator.feed(chunk)
                data = buffer + chunk if buffer else chunk
                cursor = 0
                buffer = b""
                while True:
                    boundary = _find_line_break(data, cursor)
                    if boundary is None:
                        break
                    line_end, separator_length = boundary
                    if should_collect_line(total_lines):
                        line_builder.feed(data[cursor:line_end])
                        line = line_builder.finish(data[line_end : line_end + separator_length])
                        line_size = len(line.encode("utf-8"))
                        if selected_bytes + line_size > MAX_PAGINATED_OUTPUT_BYTES:
                            truncated_by_bytes = True
                        else:
                            selected_lines.append(line)
                            selected_bytes += line_size
                    total_lines += 1
                    cursor = line_end + separator_length
                    if end_line is not None and total_lines >= end_line:
                        has_unscanned_content = cursor < len(data) or bool(handle.read(1))
                        buffer = b""
                        has_open_line_fragment = False
                        break

                if has_unscanned_content:
                    break

                remainder = data[cursor:]
                has_open_line_fragment = bool(remainder)
                # Keep a trailing CR out of the line so a CRLF split across chunk
                # boundaries still counts as one preserved line ending.
                buffer = b"\r" if remainder.endswith(b"\r") else b""
                if should_collect_line(total_lines):
                    line_builder.feed(remainder[: len(remainder) - len(buffer)])
    except OSError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message=f"failed to read file: {error}",
            retryable=True,
        ) from error

    if has_open_line_fragment and not has_unscanned_content:
        if should_collect_line(total_lines):
            line = line_builder.finish(buffer)
            if selected_bytes + len(line.encode("utf-8")) > MAX_PAGINATED_OUTPUT_BYTES:
                truncated_by_bytes = True
            else:
                selected_lines.append(line)
        total_lines += 1

    if not has_unscanned_content:
        # Only finalize the incremental decoder when every fed byte really is the
        # end of the file. When we stopped early (has_unscanned_content), the last
        # fed chunk's tail can be a valid multibyte sequence split at our arbitrary
        # chunk-read boundary, continued by bytes we deliberately never read; calling
        # finish() there would wrongly report a truncation error for perfectly valid
        # UTF-8 that just hasn't finished arriving yet. A genuine mid-content encoding
        # error is still caught immediately by feed() above, regardless of this.
        utf8_validator.finish()

    return build_read_window_result(
        relative_path=relative_path,
        stat_result=stat_result,
        offset=offset,
        limit=limit,
        total_lines=total_lines,
        selected_lines=selected_lines,
        truncated_by_bytes=truncated_by_bytes,
        totals_known=not has_unscanned_content,
        has_more=has_unscanned_content,
        encoding="utf-8-sig" if has_utf8_bom else "utf-8",
        output_char_budget=output_char_budget,
    )
