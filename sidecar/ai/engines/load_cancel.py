"""The cancel handle of the model load running on this thread.

``initialize`` reaches ``Engine.load_model`` through the container and the
engine factory, whose signatures are shared by every engine. The runtime worker
that runs an ``initialize`` binds its cancel handle here instead, and an engine
whose load blocks on the network (Ollama's pull and warmup) reads it to make
that work abortable. Nothing bound means the load is not cancellable.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any

_LOAD_CANCEL_HANDLE: ContextVar[Any] = ContextVar("engine_load_cancel_handle", default=None)


@contextmanager
def bind_load_cancel_handle(cancel_handle: Any) -> Iterator[None]:
    """Expose ``cancel_handle`` to the engine load this thread runs inside the block."""
    token = _LOAD_CANCEL_HANDLE.set(cancel_handle)
    try:
        yield
    finally:
        _LOAD_CANCEL_HANDLE.reset(token)


def bound_load_cancel_handle() -> Any:
    """Return the cancel handle bound for this thread's model load, or ``None``."""
    return _LOAD_CANCEL_HANDLE.get()


__all__ = ["bind_load_cancel_handle", "bound_load_cancel_handle"]
