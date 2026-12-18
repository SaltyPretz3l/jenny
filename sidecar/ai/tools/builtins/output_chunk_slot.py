"""Per-call live-output writer slot for the builtin server's active tool calls.

Companion to :mod:`cancellation` (same per-call ContextVar pattern, same
bootstrap-cost constraint: stdlib only). The builtin server binds a
notification writer when a ``tools/call`` begins on its worker thread;
streaming-capable handlers (``run_command``) fetch it via
:func:`current_writer` and feed it batched, sanitized output payloads. The
writer is ``None`` for nested/uninstrumented contexts, in which case handlers
simply do not stream (W2-1).
"""

from __future__ import annotations

from contextvars import ContextVar
from typing import Callable

_CURRENT_WRITER: ContextVar[Callable[[dict[str, object]], None] | None] = ContextVar(
    "builtin_output_chunk_writer",
    default=None,
)


def begin_tool_call(writer: Callable[[dict[str, object]], None] | None) -> None:
    """Bind the live-output writer for the current thread's in-flight call."""
    _CURRENT_WRITER.set(writer)


def end_tool_call() -> None:
    """Clear the live-output writer once the current call has produced its response."""
    _CURRENT_WRITER.set(None)


def current_writer() -> Callable[[dict[str, object]], None] | None:
    """Live-output writer of the current thread's in-flight tool call, if any."""
    return _CURRENT_WRITER.get()


__all__ = ["begin_tool_call", "current_writer", "end_tool_call"]
