"""Reading ``grep_search`` output back as ``(path, line, text)`` for delegate evidence.

Two shapes: a path on every line, and row 108's grouped output (a path line, then
``12:text`` rows), told apart by the result's ``output_format`` metadata.
"""

from __future__ import annotations

import re
from typing import Any, Iterator

_GREP_LINE_RE = re.compile(r"^(?P<path>.+?):(?P<line>[1-9][0-9]*):(?P<quote>.*)$")
# A PDF's ``p3:L7:text`` rows are not evidence: L7 is a line of the page, not of the file.
_GROUPED_GREP_LINE_RE = re.compile(r"^(?P<line>[1-9][0-9]*):(?P<quote>.*)$")
_GROUPED_GREP_HEADING_RE = re.compile(r"^Found [0-9]+ matches in [0-9]+ files for pattern '")
_GROUPED_GREP_COUNT_RE = re.compile(r" \([0-9]+ of [0-9]+ matches\)$")


def grep_matches(outcome: Any) -> Iterator[tuple[str, re.Match[str]]]:
    """Each ``(path, line match)`` in a grep_search result, in either output format."""
    output = str(getattr(outcome, "output", "") or "")
    metadata = getattr(outcome, "metadata", None)
    if not isinstance(metadata, dict) or metadata.get("output_format") != "grouped":
        for raw_line in output.splitlines():
            match = _GREP_LINE_RE.match(raw_line.strip())
            if match is not None:
                yield match.group("path"), match
        return
    # Grouped: after the heading, the line that follows a blank line names a file.
    # Split on "\n" only: a form feed inside a matched line must not end the file.
    lines = iter(output.split("\n"))
    heading = next((line for line in lines if _GROUPED_GREP_HEADING_RE.match(line)), None)
    # A pattern holding a line break spreads the heading over several lines.
    while heading is not None and not heading.endswith("':"):
        heading = next(lines, None)
    if heading is None:
        return
    path, expect_path = "", True
    for raw_line in lines:
        if not raw_line.strip():
            path, expect_path = "", True
        elif expect_path:
            path, expect_path = _GROUPED_GREP_COUNT_RE.sub("", raw_line.strip()), False
        elif path:
            match = _GROUPED_GREP_LINE_RE.match(raw_line)
            if match is not None:
                yield path, match
