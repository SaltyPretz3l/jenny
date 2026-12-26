"""Request-local aggregation of cleanup proof from owned native processes."""

from __future__ import annotations

import threading
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar

from sidecar.ai.tools.builtins.owned_process_settlement import (
    CleanupObserver,
    OwnedProcessCleanupVerdict,
)

MAX_OBSERVED_CHILDREN = 256
# Tools whose every native process is spawned through the owned-process service
# on the handler's own thread, which registers the child with this observation
# BEFORE Popen (and publishes "no_child_started" if Popen fails). For them an
# invocation with zero registrations provably started no process. run_command
# (foreground and background) and run_temp_script (which delegates to it) are
# inventoried since dogfood HB-014: a run_command whose cwd failed validation
# returned an error with no cleanup verdict, its workspace lease settled
# "uncertain", and every later workspace tool was refused for the rest of the
# turn and blocked on capacity in the next one.
_NO_CHILD_PROOF_TOOLS = frozenset(
    {
        "git_diff",
        "git_log",
        "git_show",
        "git_status",
        "run_command",
        "run_temp_script",
        "workspace_change_baseline",
        "workspace_change_delta",
        "workspace_manifest_read",
    }
)
_current_observation: ContextVar[OwnedProcessInvocationObservation | None] = ContextVar(
    "owned_process_invocation_observation", default=None
)


def _is_confirmed_cleanup(value: object) -> bool:
    return (
        isinstance(value, Mapping)
        and set(value) == {
            "cleanup",
            "process_tree_terminated",
            "output_readers_terminated",
            "reason",
        }
        and value.get("cleanup") == "confirmed"
        and value.get("process_tree_terminated") is True
        and value.get("output_readers_terminated") is True
        and (value.get("reason") is None or isinstance(value.get("reason"), str))
    )


class OwnedProcessInvocationObservation:
    """Bounded child registrations and their latest owner cleanup verdicts."""

    def __init__(self, tool_name: str) -> None:
        self._tool_name = tool_name
        self._verdicts: list[OwnedProcessCleanupVerdict | None] = []
        self._overflow = False
        self._lock = threading.Lock()

    def register(self, on_cleanup: CleanupObserver | None) -> CleanupObserver | None:
        with self._lock:
            if len(self._verdicts) >= MAX_OBSERVED_CHILDREN:
                self._overflow = True
                child_index = None
            else:
                child_index = len(self._verdicts)
                self._verdicts.append(None)

        def observe(verdict: OwnedProcessCleanupVerdict) -> None:
            if child_index is not None:
                with self._lock:
                    current = self._verdicts[child_index]
                    if current is None or current.cleanup != "confirmed":
                        self._verdicts[child_index] = verdict
            if on_cleanup is not None:
                on_cleanup(verdict)

        return observe

    def resource_cleanup(self) -> dict[str, object] | None:
        with self._lock:
            verdicts = tuple(self._verdicts)
            overflow = self._overflow
        if not verdicts and not overflow:
            if self._tool_name not in _NO_CHILD_PROOF_TOOLS:
                return None
            return {
                "cleanup": "confirmed",
                "process_tree_terminated": True,
                "output_readers_terminated": True,
                "reason": "no_native_process_started",
            }
        pending = any(verdict is None for verdict in verdicts)
        observed = tuple(verdict for verdict in verdicts if verdict is not None)
        confirmed = bool(observed) and not overflow and not pending and all(
            verdict.cleanup == "confirmed"
            and verdict.process_tree_terminated
            and verdict.output_readers_terminated
            for verdict in observed
        )
        reason = None
        if not confirmed:
            if overflow:
                reason = "child_observation_overflow"
            elif pending:
                reason = "child_cleanup_pending"
            else:
                reason = next(
                    (verdict.reason for verdict in observed if verdict.reason),
                    "child_cleanup_unconfirmed",
                )
        return {
            "cleanup": "confirmed" if confirmed else "uncertain",
            "process_tree_terminated": confirmed or (
                not overflow
                and not pending
                and bool(observed)
                and all(verdict.process_tree_terminated for verdict in observed)
            ),
            "output_readers_terminated": confirmed or (
                not overflow
                and not pending
                and bool(observed)
                and all(verdict.output_readers_terminated for verdict in observed)
            ),
            "reason": reason,
        }

    def add_metadata(self, metadata: dict[str, object]) -> None:
        resource_cleanup = self.resource_cleanup()
        if resource_cleanup is None:
            return
        existing = metadata.get("resource_cleanup")
        if "resource_cleanup" not in metadata or (
            resource_cleanup["cleanup"] == "uncertain" and _is_confirmed_cleanup(existing)
        ):
            metadata["resource_cleanup"] = resource_cleanup


def create_process_cleanup_observer(
    on_cleanup: CleanupObserver | None = None,
) -> CleanupObserver | None:
    """Compose an owner callback with the active invocation collector."""
    observation = _current_observation.get()
    if observation is None:
        return on_cleanup
    return observation.register(on_cleanup)


@contextmanager
def observe_owned_process_invocation(
    tool_name: str,
) -> Iterator[OwnedProcessInvocationObservation]:
    observation = OwnedProcessInvocationObservation(tool_name)
    token = _current_observation.set(observation)
    try:
        yield observation
    finally:
        _current_observation.reset(token)


@contextmanager
def observe_probe_apart_from_invocation() -> Iterator[None]:
    """Run Jenny's own read-only probe without spending the call's zero-child proof.

    A background start in a Git project takes a ``git status`` first. Counted as
    the call's child, that finished probe hid that a refused start had launched
    nothing, so its lease stayed quarantined and locked the workspace. A probe
    whose end is not proven still counts against the call.
    """
    invocation = _current_observation.get()
    with observe_owned_process_invocation("git_status") as probe:
        try:
            yield
        finally:
            if invocation is not None and not _is_confirmed_cleanup(probe.resource_cleanup()):
                invocation.register(None)


@contextmanager
def detached_from_owned_process_invocation() -> Iterator[None]:
    """Run work that outlives the calling tool outside its cleanup proof.

    A tool lease whose cleanup is still pending at return is quarantined, and
    no late verdict releases it before a backend restart, so every later
    workspace tool in the turn is refused. Background cache upkeep (the
    manifest stale-while-revalidate refresh) is owned by the cache, not the
    call, and must not register as the call's child.
    """
    token = _current_observation.set(None)
    try:
        yield
    finally:
        _current_observation.reset(token)


__all__ = [
    "MAX_OBSERVED_CHILDREN",
    "OwnedProcessInvocationObservation",
    "create_process_cleanup_observer",
    "detached_from_owned_process_invocation",
    "observe_owned_process_invocation",
    "observe_probe_apart_from_invocation",
]
