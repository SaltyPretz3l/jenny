"""Row 257 Wave 5: whether the running request keeps its own specialist notes.

A read-only helper changes nothing in the project. A specialist with memory may still
save to its own notes, which are neither the project's nor Jenny's. The read-only checks
ask here instead of taking the request through every signature between them.
"""

from __future__ import annotations

from contextvars import ContextVar, Token

_KEEPS_NOTES: ContextVar[bool] = ContextVar("specialist_keeps_notes", default=False)


def bind_own_notes(keeps: bool) -> Token[bool]:
    return _KEEPS_NOTES.set(keeps)


def reset_own_notes(token: Token[bool]) -> None:
    _KEEPS_NOTES.reset(token)


def keeps_own_notes() -> bool:
    return _KEEPS_NOTES.get()


__all__ = ["bind_own_notes", "keeps_own_notes", "reset_own_notes"]
