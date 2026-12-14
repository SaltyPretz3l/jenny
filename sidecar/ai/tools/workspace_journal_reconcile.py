"""Reconciling a workspace's abandoned mutation journals, and the startup gate before it.

``reconcile_journals`` reclassifies every non-terminal change set of a workspace from its
current pre/post signatures (moved from the journal store, whose ``reconcile_workspace``
calls it). It only rewrites journal records; it never touches a workspace file.

The builtin MCP process runs its startup reconcile and recovery maintenance on a daemon
thread (row 236 W4.3) so ``initialize`` and ``tools/list`` never wait for them. While
that pass runs, the workspace's gate is closed: every journal lock taken for that
workspace from another thread waits in ``wait_for_gate``, so no mutating workspace tool
prepares a change before reconcile and maintenance finished. Reads never wait; only the
journal store's transition lock consults the gate.
"""

from __future__ import annotations

import atexit
import logging
import threading
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

from filelock import Timeout

from sidecar.ai.tools.workspace_mutation_journal_contract import workspace_identity
from sidecar.ai.tools.workspace_mutation_live_owner import reconcile_abandoned_journal

if TYPE_CHECKING:
    from sidecar.ai.tools.workspace_mutation_journal_store import (
        StoreResult,
        WorkspaceMutationJournalStore,
    )

logger = logging.getLogger(__name__)

# The startup pass is bounded (journal lock timeouts, a capped scan, best-effort
# retention); a wait past this fails closed as a journal lock timeout, never a hang.
GATE_TIMEOUT_SECONDS = 60.0
# Interpreter exit waits this long for a startup pass that is still running.
STARTUP_PASS_EXIT_JOIN_SECONDS = 10.0

_GATES: dict[str, _Gate] = {}
_GATES_LOCK = threading.Lock()


@dataclass(frozen=True)
class _Gate:
    opened: threading.Event
    owner: threading.Thread


def reconcile_journals(
    store: WorkspaceMutationJournalStore, workspace_root: str | Path
) -> tuple[StoreResult, ...]:
    """Reclassify non-terminal sets using current pre/post signatures."""
    from sidecar.ai.tools.workspace_mutation_journal_store import _store_failure

    try:
        identity = workspace_identity(workspace_root)
    except (OSError, ValueError) as error:
        return (_store_failure("workspace_identity_unavailable",
                               "Workspace identity could not be verified.",
                               (type(error).__name__,)),)
    results: list[StoreResult] = []
    try:
        with store._lock(identity.workspace_id):
            for stored in store._scan_workspace(identity.workspace_id):
                with store._lock(identity.workspace_id, stored.change_set_id):
                    result = reconcile_abandoned_journal(
                        store, Path(workspace_root), identity.workspace_id,
                        stored.change_set_id, identity.fingerprint,
                    )
                    if result is not None:
                        results.append(result)
    except Timeout:
        results.append(_store_failure("journal_lock_timeout",
                                      "Workspace journal lock timed out."))
    except (OSError, ValueError) as error:
        results.append(_store_failure("journal_reconciliation_failed",
                                      "Workspace journal reconciliation failed.",
                                      (type(error).__name__,)))
    return tuple(results)


def start_startup_pass(store: WorkspaceMutationJournalStore, workspace_root: str) -> None:
    """The builtin MCP startup pass: reconcile abandoned journals, then recovery
    maintenance, on a daemon thread behind the workspace's gate (moved from
    builtin_server_startup, where both ran inline before the server read stdin).

    The gate also orders this pass before commit maintenance and checkpoint retention,
    which only run after a journal transition."""
    from sidecar.ai.tools import workspace_retention

    def startup_pass() -> None:
        try:
            store.reconcile_workspace(workspace_root)
        except (OSError, ValueError) as error:
            logger.warning(
                "workspace_retention_maintenance_reconcile_failed",
                extra={"reason": type(error).__name__},
            )
        workspace_retention.run_recovery_maintenance(store, workspace_root)

    try:
        workspace_id = workspace_identity(workspace_root).workspace_id
    except (OSError, ValueError):
        startup_pass()  # no identity, so no journal transition to gate: run it inline
        return
    thread = run_gated(workspace_id, startup_pass, name="jenny-builtin-startup-pass")
    atexit.register(thread.join, STARTUP_PASS_EXIT_JOIN_SECONDS)


def run_gated(workspace_id: str, work: Callable[[], None], *, name: str) -> threading.Thread:
    """Run ``work`` on a daemon thread with the workspace's journal gate closed.

    The gate opens when ``work`` returns or raises; the worker thread itself passes it."""
    opened = threading.Event()

    def run() -> None:
        try:
            work()
        except Exception as error:  # noqa: BLE001 - startup recovery is best-effort
            logger.warning("workspace_journal_startup_pass_failed",
                           extra={"reason": type(error).__name__})
        finally:
            with _GATES_LOCK:
                if _GATES.get(workspace_id) is gate:
                    del _GATES[workspace_id]
            opened.set()

    thread = threading.Thread(target=run, name=name, daemon=True)
    gate = _Gate(opened=opened, owner=thread)
    with _GATES_LOCK:
        _GATES[workspace_id] = gate
    thread.start()
    return thread


def wait_for_gate(workspace_id: str, timeout: float = GATE_TIMEOUT_SECONDS) -> bool:
    """True once the workspace's startup pass finished (or none is running)."""
    gate = _GATES.get(workspace_id)
    if gate is None or gate.owner is threading.current_thread():
        return True
    return gate.opened.wait(timeout)


__all__ = [
    "GATE_TIMEOUT_SECONDS", "STARTUP_PASS_EXIT_JOIN_SECONDS", "reconcile_journals",
    "run_gated", "start_startup_pass", "wait_for_gate",
]
