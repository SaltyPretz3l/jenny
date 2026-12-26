"""Generation leases for atomically published sidecar runtime stacks."""

from __future__ import annotations

import logging
import threading
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Callable, Iterator

from sidecar.runtime.diagnostics import log_event

logger = logging.getLogger("sidecar.ai.container")


def _close_stack_resource(resource_name: str, close_func: Callable[[], object] | None) -> None:
    if not callable(close_func):
        return
    try:
        close_func()
    except Exception as error:  # noqa: BLE001
        log_event(
            logger,
            logging.WARNING,
            component="ai.container",
            event="ai.container.resource_close_failed",
            message=f"{resource_name} close failed: {type(error).__name__}",
            status="failure",
            data={
                "resource": resource_name,
                "error_type": type(error).__name__,
            },
        )


def _close_engine(engine: Any, phase: str) -> None:
    try:
        engine.unload_model()
    except Exception as error:  # noqa: BLE001
        log_event(
            logger,
            logging.WARNING,
            component="ai.container",
            event="ai.container.engine_unload_failed",
            message=f"Engine unload failed during {phase}: {type(error).__name__}",
            status="failure",
            data={"error_type": type(error).__name__},
        )
    _close_stack_resource("engine", engine.close)


def _close_replaced_stack(previous_stack: Any | None, ledger: Any = None) -> None:
    if previous_stack is None:
        return
    # A resource a later generation still uses stays open until its last user retires.
    last_user = ledger.release(previous_stack) if ledger is not None else None
    # Same order as container_reuse.REUSABLE_RESOURCES (imported lazily, so spelled out here).
    for name in ("monitor_manager", "mcp_client", "memory_store"):
        resource = getattr(previous_stack, name)
        if last_user is None or id(resource) in last_user:
            _close_stack_resource(name, resource.close)
    _close_engine(previous_stack.engine, "reconfigure")


@dataclass
class _GenerationState:
    stack: Any
    generation: int
    leases: int = 0
    retired: bool = False
    close_claimed: bool = False


class StackGenerationOwner:
    """Publish stacks transactionally and defer retirement until leases drain."""

    def __init__(self, close_stack: Callable[[Any], None]) -> None:
        self._close_stack = close_stack
        self._lock = threading.RLock()
        self._states: dict[int, _GenerationState] = {}
        self._current: _GenerationState | None = None
        self._next_generation = 1
        self._leased_stack: ContextVar[Any | None] = ContextVar(
            f"sidecar_stack_lease_{id(self)}",
            default=None,
        )

    @property
    def current_stack(self) -> Any | None:
        leased = self._leased_stack.get()
        if leased is not None:
            return leased
        return self.published_stack

    @property
    def published_stack(self) -> Any | None:
        """The current generation, whatever this context has leased."""
        with self._lock:
            return self._current.stack if self._current is not None else None

    @property
    def published_generation(self) -> int | None:
        with self._lock:
            return self._current.generation if self._current is not None else None

    def generation_of(self, stack: Any) -> int | None:
        """The generation of a stack that is current or leased; None once it was closed."""
        with self._lock:
            state = self._states.get(id(stack))
            return state.generation if state is not None else None

    def publish(self, stack: Any) -> int:
        to_close: Any | None = None
        with self._lock:
            previous = self._current
            state = _GenerationState(stack=stack, generation=self._next_generation)
            self._next_generation += 1
            self._states[id(stack)] = state
            self._current = state
            if previous is not None:
                previous.retired = True
                to_close = self._claim_close_if_ready(previous)
        if to_close is not None:
            self._close_stack(to_close)
        return state.generation

    @contextmanager
    def lease(self) -> Iterator[Any]:
        nested = self._leased_stack.get()
        if nested is not None:
            yield nested
            return
        with self._lock:
            state = self._current
            if state is None:
                raise RuntimeError("sidecar runtime stack is not configured")
            state.leases += 1
        token = self._leased_stack.set(state.stack)
        try:
            yield state.stack
        finally:
            self._leased_stack.reset(token)
            to_close: Any | None = None
            with self._lock:
                state.leases = max(state.leases - 1, 0)
                to_close = self._claim_close_if_ready(state)
            if to_close is not None:
                self._close_stack(to_close)

    def retire_all(self) -> None:
        to_close: list[Any] = []
        with self._lock:
            self._current = None
            for state in tuple(self._states.values()):
                state.retired = True
                claimed = self._claim_close_if_ready(state)
                if claimed is not None:
                    to_close.append(claimed)
        for stack in to_close:
            self._close_stack(stack)

    def _claim_close_if_ready(self, state: _GenerationState) -> Any | None:
        if not state.retired or state.leases or state.close_claimed:
            return None
        state.close_claimed = True
        self._states.pop(id(state.stack), None)
        return state.stack
