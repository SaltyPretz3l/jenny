"""Terminal mutation settlement shared by live runs and discarded approval plans.

A logical turn may hold one live owner per workspace root it visited, all
under the turn-wide change-set ID. Settlement therefore enumerates every
held lock for the exact ``(session_id, turn_id, change_set_id)`` scope and
finalizes each journal against its own persisted workspace, releasing every
lock. The current workspace root is only a fallback when no lock is held.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from sidecar.ai.tools.workspace_mutation_checkpoint import has_runtime_checkpoint
from sidecar.ai.tools.workspace_mutation_journal_contract import workspace_identity
from sidecar.ai.tools.workspace_mutation_live_owner import (
    held_owner_paths,
    is_held_owner,
    recovery_ownership,
    release_live_owner,
    run_journal_owner,
    run_journal_store,
)

logger = logging.getLogger(__name__)


def settle_run_change_set(run: Any, *, reason: str) -> None:
    """Always release live ownership; unsuccessful durability remains recoverable."""
    from sidecar.ai.routing.mutation_change_set_lifecycle import MutationChangeSetLifecycle

    change_set_id = str(getattr(run, "_jenny_change_set_id", "") or "").strip()
    if not change_set_id:
        return
    store = run_journal_store(run)
    if store is None:
        return
    session_id, turn_id = _run_identity(run)
    paths = held_owner_paths(store.version_root, change_set_id,
                             session_id=session_id, turn_id=turn_id)
    context = _SettleContext(store=store, change_set_id=change_set_id,
                             session_id=session_id, turn_id=turn_id,
                             reason=reason, run=run, lifecycle=MutationChangeSetLifecycle)
    if paths:
        first_failure: Exception | None = None
        for path in paths:
            try:
                _settle_one(context, path)
            except Exception as error:  # noqa: BLE001 - keep settling the other locks.
                logger.warning("workspace_mutation_settlement_failed", extra={
                    "workspace_id": path.parent.parent.name,
                    "change_set_id": change_set_id,
                    "session_id": session_id,
                    "turn_id": turn_id,
                    "reason": type(error).__name__,
                })
                if first_failure is None:
                    first_failure = error
        if first_failure is not None:
            raise first_failure
        return
    # No held lock: fall back to the current root, as before. A lock can be
    # released by a checkpoint handoff while its journal stays in_progress.
    owner = run_journal_owner(run)
    if owner is None:
        return
    workspace_id = workspace_identity(owner[1]).workspace_id
    path = store.live_owner_path(workspace_id, change_set_id)
    with recovery_ownership(path) as available:
        if available:
            _finalize_workspace(context, workspace_id)


@dataclass(frozen=True)
class _SettleContext:
    """The run-wide inputs every per-lock settlement shares."""

    store: Any
    change_set_id: str
    session_id: str
    turn_id: str
    reason: str
    run: Any
    lifecycle: Any

    def unconfirmed(self, workspace_id: str, result: Any) -> None:
        logger.warning("workspace_mutation_settlement_unconfirmed", extra={
            "workspace_id": workspace_id,
            "change_set_id": self.change_set_id,
            "session_id": self.session_id,
            "turn_id": self.turn_id,
            "reason": getattr(result.failure, "reason", "unknown"),
        })


def _settle_one(context: _SettleContext, path: Path) -> None:
    """Finalize one held lock's journal against its own persisted workspace."""
    workspace_id = path.parent.parent.name
    if not is_held_owner(path, session_id=context.session_id, turn_id=context.turn_id):
        # The lock was released or re-claimed under another identity between
        # enumeration and settlement; do not mutate its journal.
        raise ValueError("workspace_mutation_live_owner_scope_changed")
    pinned = False
    try:
        pinned = _finalize_workspace(context, workspace_id)
    finally:
        if not pinned:
            release_live_owner(path, session_id=context.session_id, turn_id=context.turn_id)


def _finalize_workspace(context: _SettleContext, workspace_id: str) -> bool:
    """Return True only when a durable checkpoint still needs the live lease."""
    store, change_set_id = context.store, context.change_set_id
    loaded = store.load(workspace_id, change_set_id)
    if not loaded.ok:
        if getattr(loaded.failure, "reason", None) == "journal_not_found":
            # Attribution can reserve a lease before a tool makes any change.
            return False
        raise ValueError("workspace_mutation_journal_load_failed")
    record = loaded.record
    if (record is None or record["session_id"] != context.session_id
            or record["turn_id"] != context.turn_id
            or record["change_set_id"] != change_set_id
            or record["workspace"]["workspace_id"] != workspace_id):
        raise ValueError("workspace_mutation_journal_owner_mismatch")
    if has_runtime_checkpoint(record, allow_preparing=True):
        return True
    root = record["workspace"]["real_path"]
    try:
        identity = workspace_identity(root)
    except FileNotFoundError:
        # A merged worktree may have been removed before the turn ended.
        # Keep the journal intact for recovery, without failing the reply.
        logger.warning("workspace_mutation_settlement_root_missing", extra={
            "workspace_id": workspace_id, "change_set_id": change_set_id,
            "session_id": context.session_id, "turn_id": context.turn_id,
        })
        return False
    if identity.workspace_id != workspace_id:
        raise ValueError("workspace_mutation_journal_identity_mismatch")
    result = context.lifecycle(store, root).finalize(
        change_set_id, interrupted=_is_interrupted(context.run, context.reason),
        tool_failed=_tool_failed(context.run))
    if not result.ok:
        context.unconfirmed(workspace_id, result)
        return getattr(result.failure, "reason", None) == "journal_checkpoint_pinned"
    if result.record is not None and result.record["state"] == "committed":
        _maintain(store, root)
    return False


def _is_interrupted(run: Any, reason: str) -> bool:
    cancelled = bool(getattr(getattr(getattr(run, "runtime", None), "cancel_handle", None),
                             "cancelled", False))
    return cancelled or any(word in reason for word in ("interrupt", "cancel", "discard"))


def _tool_failed(run: Any) -> bool:
    return any(not bool(getattr(item, "success", True))
               for item in getattr(run, "outcomes", ()))


def discard_approval_mutations(plan: Any, *, config: Any) -> None:
    """Terminate a process-local plan, while durable checkpoint handoffs stay pinned."""
    run = SimpleNamespace(_jenny_change_set_id=getattr(plan, "change_set_id", ""),
        session_id=getattr(plan, "session_id", ""), request_id=getattr(plan, "request_id", ""),
        request_context=getattr(plan, "request_context", None),
        outcomes=getattr(plan, "outcomes", ()), kernel=SimpleNamespace(_config=config))
    try:
        settle_run_change_set(run, reason="approval_discarded")
    except Exception as error:  # noqa: BLE001 - terminal cleanup cannot mask the turn result.
        logger.warning("workspace_mutation_approval_cleanup_failed",
                       extra={"reason": type(error).__name__})


def _maintain(store: Any, root: str) -> None:
    try:
        from sidecar.ai.tools.workspace_retention import run_recovery_maintenance
        run_recovery_maintenance(store, root)
    except Exception as error:  # noqa: BLE001 - maintenance is best-effort.
        logger.warning("workspace_recovery_maintenance_failed",
                       extra={"reason": type(error).__name__})


def _run_identity(run: Any) -> tuple[str, str]:
    attribution = getattr(run, "_jenny_mutation_attribution", None)
    context = getattr(run, "request_context", None)
    session_id = str(getattr(attribution, "session_id", None)
                     or getattr(run, "session_id", "") or "")
    turn_id = str(getattr(attribution, "turn_id", None)
        or getattr(run, "logical_turn_id", None) or getattr(context, "logical_turn_id", None)
        or getattr(getattr(run, "runtime", None), "logical_turn_id", None)
        or getattr(run, "request_id", "") or "")
    return session_id, turn_id
