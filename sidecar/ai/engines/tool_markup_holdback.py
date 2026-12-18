"""Hold tool-call markup back from the live stream until the stream ends.

Qwen-family chat templates write a call as text (``<tool_call>`` or
``<function=NAME>``). Streamed chunk by chunk, that markup showed live and was
saved as the turn's text at the tool boundary. ``ToolMarkupHoldback`` sits
between the visible text and the ``content`` events: from the first opener at a
line start (outside a code fence) it holds everything, and ``flush`` emits the
held text without the complete calls to known tools. The raw text still goes to
the result, so the post-stream recovery sees what it always saw.

Work is linear in the stream: each ``feed`` reads only the new text and the
undecided tail of one line, and the held text is joined once, at flush.

While it holds, nothing reaches the stream queue, so a long call written as text
would look like a stalled engine. ``feed`` stamps the engine-liveness clock (at
most once a second) for the watchdog's deferral, as the managed-engine capture
does for a call Ollama buffers.
"""

from __future__ import annotations

import time
from collections.abc import Iterable
from typing import Any

from sidecar.ai.engine_liveness import record_engine_activity
from sidecar.ai.tools.text_tool_calls import strip_text_tool_calls

_OPENERS = ("<tool_call", "<function=")
_FENCES = ("```", "~~~")
_CLOSERS = ("</function>", "</tool_call>")
_LIVENESS_INTERVAL_S = 1.0
# Leading whitespace past this is not an indented opener; it bounds the tail.
_MAX_INDENT = 256
_LOOKAHEAD = _MAX_INDENT + 16


def tool_names(tools: Iterable[Any] | None) -> frozenset[str]:
    """Function names of a request's ``tools`` payload (``function`` wrapper optional)."""
    names = {
        str((tool.get("function") or tool).get("name") or "")
        for tool in tools or ()
        if isinstance(tool, dict)
    }
    return frozenset(names - {""})


class ToolMarkupHoldback:
    """One instance per stream: ``feed`` visible text, ``flush`` at the end."""

    def __init__(self, *, request_id: str | None = None) -> None:
        self._holding = False
        self._held: list[str] = []
        self._tail = ""  # the undecided start of the current line
        self._mid_line = False  # a prefix of the current line is already emitted
        self._fence = ""  # the open code fence's marker, or ""
        self._stamped_at = 0.0
        self._request_id = request_id

    def feed(self, text: str) -> str:
        """Return the part of ``text`` that is safe to emit now (may be empty)."""
        if self._holding:
            self._held.append(text)
            self._stamp_liveness()
            return ""
        buffer = self._tail + text
        self._tail = ""
        out: list[str] = []
        position, size = 0, len(buffer)
        while position < size:
            newline = buffer.find("\n", position)
            line_end = size if newline < 0 else newline + 1
            if self._mid_line:
                out.append(buffer[position:line_end])
                self._mid_line = newline < 0
                position = line_end
                continue
            verdict = self._classify(
                buffer[position : min(line_end, position + _LOOKAHEAD)], newline < 0
            )
            if verdict == "hold":
                self._holding = True
                self._held.append(buffer[position:])
                self._stamp_liveness()
                break
            if verdict == "wait":
                self._tail = buffer[position:]
                break
            out.append(buffer[position:line_end])
            self._mid_line = newline < 0
            position = line_end
        return "".join(out)

    def flush(self, known_names: Iterable[str]) -> str:
        """Return what is still held, with complete calls to known tools removed."""
        text = self._tail + "".join(self._held)
        self._tail, self._held, self._holding = "", [], False
        if not text or not any(closer in text for closer in _CLOSERS):
            return text  # nothing complete to strip; skip the parser's scan
        prose, calls = strip_text_tool_calls(text, known_names)
        return prose if any(call.complete for call in calls) else text

    def release(self) -> str:
        """Return everything still held, unchanged: a failed or cancelled stream shows it all."""
        return self.flush(())

    def _classify(self, head: str, more_may_come: bool) -> str:
        """Decide a line from its start: ``hold``, ``wait`` (undecided) or ``emit``."""
        stripped = head.lstrip(" \t")
        if len(head) - len(stripped) > _MAX_INDENT:
            return "emit"
        if not stripped:
            return "wait" if more_may_come else "emit"
        first = stripped[0]
        if first == "<" and not self._fence:
            if stripped.startswith(_OPENERS):
                return "hold"
            undecided = more_may_come and any(opener.startswith(stripped) for opener in _OPENERS)
            return "wait" if undecided else "emit"
        if first in "`~":
            # A fence line is the marker and an info string; a second marker on the line
            # (```code``` inline) makes it ordinary text, as in CommonMark.
            if stripped.startswith(_FENCES) and stripped[:3] not in stripped[3:]:
                self._toggle_fence(stripped[:3])
            elif more_may_come and any(fence.startswith(stripped) for fence in _FENCES):
                return "wait"
        return "emit"

    def _stamp_liveness(self) -> None:
        now = time.monotonic()
        if now - self._stamped_at >= _LIVENESS_INTERVAL_S:
            self._stamped_at = now
            record_engine_activity(request_id=self._request_id)

    def _toggle_fence(self, marker: str) -> None:
        if not self._fence:
            self._fence = marker
        elif marker == self._fence:
            self._fence = ""
