"""The container's two stack slots and the one a request is bound to (row 212).

``primary`` is the stack this process has always had. ``second`` lets a turn on another engine run
beside it. A request is bound to one slot where it enters; every later read of the stack, in that
thread and in the threads that copy its context, resolves through the binding. A request bound to
a slot that holds no stack is refused. It never falls back to the other slot: that could hand one
chat's text to the other chat's model.
"""

from __future__ import annotations

from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
from pathlib import Path
from typing import TYPE_CHECKING, Any, Iterator

from sidecar.ai.execution_policy import desktop_policy_from_config
from sidecar.ai.host_policy import host_policy_from_config

if TYPE_CHECKING:
    from sidecar.ai.config import RuntimeConfig

PRIMARY_SLOT = "primary"
SECOND_SLOT = "second"
STACK_SLOTS = (PRIMARY_SLOT, SECOND_SLOT)

_bound_slot: ContextVar[str] = ContextVar("sidecar_stack_slot", default=PRIMARY_SLOT)


class StackSlotError(RuntimeError):
    """A slot request that cannot be served. ``reason`` is the wire reason."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason


def slot_unknown() -> StackSlotError:
    return StackSlotError("stack_slot_unknown", "unknown stack slot")


def slot_not_ready() -> StackSlotError:
    # "not configured" is what lease_configured_stack reads as "initialize first".
    return StackSlotError("stack_slot_not_ready", "the second stack slot is not configured")


def slot_replaced() -> StackSlotError:
    return StackSlotError("stack_slot_replaced", "the model this request was sent to was replaced")


def bound_slot() -> str:
    return _bound_slot.get()


@contextmanager
def bind_slot(slot: str) -> Iterator[None]:
    """Resolve every stack read in this context to ``slot``."""
    if slot not in STACK_SLOTS:
        raise slot_unknown()
    token = _bound_slot.set(slot)
    try:
        yield
    finally:
        _bound_slot.reset(token)


@contextmanager
def lease_generation(container: Any, generation: int | None) -> Iterator[None]:
    """Hold the bound slot's stack; when ``generation`` is given, that one or none."""
    with container.stack_lease(auto_configure=False) as stack:
        if generation not in (None, container._stack_generation_owner().generation_of(stack)):
            raise slot_replaced()
        yield


def resolve_workspace_root(config: RuntimeConfig) -> Path | None:
    """Resolve an explicitly configured workspace root for tool execution."""
    raw_workspace = config.tools_workspace_root or config.agent_workspace_root
    return None if raw_workspace is None else Path(raw_workspace).expanduser()


def _boundary_of(config: RuntimeConfig) -> tuple[Any, ...]:
    """What both slots must share: who may execute what, and where."""
    return (
        host_policy_from_config(config),
        desktop_policy_from_config(config),
        resolve_workspace_root(config),
    )


def _require_primary_boundary(primary: RuntimeConfig, candidate: RuntimeConfig) -> None:
    if host_policy_from_config(primary).enforced or host_policy_from_config(candidate).enforced:
        raise StackSlotError("stack_slot_hosted", "a hosted runtime has one stack")
    if _boundary_of(primary) != _boundary_of(candidate):
        raise StackSlotError(
            "stack_slot_policy_mismatch",
            "the second stack must use the first one's execution policy and workspace",
        )


def configure_second(container: Any, raw_config: Any, **options: Any) -> Any:
    """Build and publish the second stack, leaving the first and every process default alone.

    The first stack is leased for the build: the second reuses its memory store, tool client and
    monitors, so they must not close while it is being built.
    """
    from sidecar.ai.container import _parse_candidate_config
    from sidecar.ai.container_reuse import raise_if_load_cancelled

    if container._stack is None:
        raise StackSlotError("stack_slot_primary_missing", "the first stack is not configured")
    with container._stack_generations.lease() as primary, ExitStack() as staged:
        config, _scrubbed, _secrets = _parse_candidate_config(raw_config, options.get("secrets"))
        _require_primary_boundary(primary.config, config)  # before a model is loaded for nothing
        candidate = container._build_candidate_stack(raw_config, staged, **options)
        raise_if_load_cancelled()
        container._resource_ledger.acquire(candidate)
        try:
            container._second_generations.publish(candidate)
        except BaseException:
            container._resource_ledger.release(candidate)
            raise
        staged.pop_all()
        return candidate


def release_second(container: Any) -> str:
    """Retire the second stack and name its model; '' when the slot was already empty.

    A turn still running on it finishes first; its engine is unloaded after that.
    """
    stack = container._second_generations.published_stack
    if stack is None:
        return ""
    container._second_generations.retire_all()
    return str(stack.config.model or "")


def retire_second_unless_current(container: Any, primary: Any) -> None:
    """After the first stack changed: a second one on the old policy, tools or memory goes.

    A turn already running on it finishes; the next one needs a fresh load.
    """
    from sidecar.ai.container_reuse import REUSABLE_RESOURCES

    second = container._second_generations.published_stack
    if second is None:
        return
    if _boundary_of(second.config) != _boundary_of(primary.config) or any(
        getattr(second, name) is not getattr(primary, name) for name in REUSABLE_RESOURCES
    ):
        container._second_generations.retire_all()


__all__ = [
    "PRIMARY_SLOT",
    "SECOND_SLOT",
    "STACK_SLOTS",
    "StackSlotError",
    "bind_slot",
    "bound_slot",
    "configure_second",
    "lease_generation",
    "release_second",
    "resolve_workspace_root",
    "retire_second_unless_current",
    "slot_not_ready",
    "slot_replaced",
]
