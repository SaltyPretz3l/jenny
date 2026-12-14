"""Bounded cleanup for guarded workspace-local generated state."""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace_store import (
    GuardedWorkspaceStore,
    StoreEntry,
    StoreRef,
    WorkspaceStoreKind,
)
from sidecar.runtime.diagnostics import log_event

logger = logging.getLogger(__name__)

TOOL_RESULTS_MAX_AGE_SECONDS = 24 * 60 * 60
SCRATCH_MAX_AGE_SECONDS = 7 * 24 * 60 * 60
SCRATCH_MAX_TOTAL_BYTES = 256 * 1024 * 1024
MAX_SIZE_WALK_ENTRIES = 5_000


@dataclass(frozen=True)
class CleanupResult:
    tool_results_removed: int = 0
    artifact_sessions_found: int = 0
    scratch_removed: int = 0


def cleanup_workspace_artifacts(
    workspace: Path | GuardedWorkspaceStore | None,
) -> CleanupResult:
    """Prune stale generated state without following workspace link objects."""

    if workspace is None:
        return CleanupResult()
    try:
        store = (
            workspace
            if isinstance(workspace, GuardedWorkspaceStore)
            else GuardedWorkspaceStore(workspace)
        )
    except ToolExecutionFailure as error:
        _log_cleanup_failure("store_open", error)
        return CleanupResult()
    try:
        tool_results_removed = _prune_stale_tool_results(store)
    except ToolExecutionFailure as error:
        _log_cleanup_failure("tool_results", error)
        tool_results_removed = 0
    try:
        artifact_sessions_found = _report_artifact_sessions(store)
    except ToolExecutionFailure as error:
        _log_cleanup_failure("artifacts", error)
        artifact_sessions_found = 0
    try:
        scratch_removed = _prune_scratch(store)
    except ToolExecutionFailure as error:
        _log_cleanup_failure("scratch", error)
        scratch_removed = 0
    return CleanupResult(
        tool_results_removed=tool_results_removed,
        artifact_sessions_found=artifact_sessions_found,
        scratch_removed=scratch_removed,
    )


def _prune_stale_tool_results(
    store: GuardedWorkspaceStore,
    *,
    now: float | None = None,
) -> int:
    """Remove tool-result entries older than the configured max age."""

    parent = store.resolve(WorkspaceStoreKind.TOOL_RESULTS)
    cutoff = (time.time() if now is None else now) - TOOL_RESULTS_MAX_AGE_SECONDS
    removed = 0
    for entry in store.list_entries(parent):
        try:
            status = (
                store.stat(store.child(entry.ref, "status.json"))
                if entry.is_directory
                else None
            )
        except ToolExecutionFailure as error:
            _log_cleanup_failure("tool_result_status", error)
            continue
        mtime_ns = status.mtime_ns if status is not None else entry.mtime_ns
        if (mtime_ns / 1_000_000_000) >= cutoff:
            continue
        try:
            outcome = store.delete(entry.ref, recursive=entry.is_directory)
        except ToolExecutionFailure:
            logger.warning(
                "failed to prune a stale workspace tool-result entry",
                exc_info=True,
            )
            continue
        if outcome.removed:
            removed += 1
    if removed:
        logger.debug("Pruned %d stale workspace tool-result entries", removed)
    return removed


def _scratch_entry_bytes(store: GuardedWorkspaceStore, entry: StoreEntry) -> int:
    """Sum a scratch entry's file sizes with a bounded walk (mirrors trash_maintenance)."""
    if not entry.is_directory:
        return entry.size_bytes
    total = 0
    seen = 0
    stack: list[StoreRef] = [entry.ref]
    while stack:
        current = stack.pop()
        try:
            children = store.list_entries(current, quarantine_links=False)
        except ToolExecutionFailure:
            continue
        for child in children:
            seen += 1
            if seen > MAX_SIZE_WALK_ENTRIES:
                log_event(
                    logger,
                    logging.WARNING,
                    component="ai.tools.workspace_cleanup",
                    event="ai.tools.workspace_cleanup.scratch_size_walk_bounded",
                    message="Scratch entry size walk exceeded its entry bound",
                    status="degraded",
                    data={"max_entries": MAX_SIZE_WALK_ENTRIES},
                )
                return total
            if child.is_directory:
                stack.append(child.ref)
            else:
                total += child.size_bytes
    return total


def _prune_scratch(
    store: GuardedWorkspaceStore,
    *,
    now: float | None = None,
) -> int:
    """Remove scratch entries older than max age, then oldest-first above the byte cap."""

    parent = store.resolve(WorkspaceStoreKind.SCRATCH)
    cutoff = (time.time() if now is None else now) - SCRATCH_MAX_AGE_SECONDS
    removed = 0
    survivors: list[tuple[int, str, StoreEntry, int]] = []
    for entry in store.list_entries(parent):
        if entry.mtime_ns > 0 and (entry.mtime_ns / 1_000_000_000) < cutoff:
            try:
                outcome = store.delete(entry.ref, recursive=entry.is_directory)
            except ToolExecutionFailure:
                logger.warning(
                    "failed to prune a stale workspace scratch entry",
                    exc_info=True,
                )
                continue
            if outcome.removed:
                removed += 1
            continue
        survivors.append((entry.mtime_ns, entry.name, entry, _scratch_entry_bytes(store, entry)))

    total_bytes = sum(item[3] for item in survivors)
    if total_bytes > SCRATCH_MAX_TOTAL_BYTES:
        survivors.sort(key=lambda item: (item[0], item[1]))
        for _mtime_ns, _name, entry, size_bytes in survivors:
            if total_bytes <= SCRATCH_MAX_TOTAL_BYTES:
                break
            try:
                outcome = store.delete(entry.ref, recursive=entry.is_directory)
            except ToolExecutionFailure:
                logger.warning(
                    "failed to evict an over-quota workspace scratch entry",
                    exc_info=True,
                )
                continue
            if outcome.removed:
                removed += 1
                total_bytes -= size_bytes

    if removed:
        logger.debug("Pruned %d workspace scratch entries", removed)
    return removed


def _log_cleanup_failure(stage: str, error: ToolExecutionFailure) -> None:
    log_event(
        logger,
        logging.WARNING,
        component="ai.tools.workspace_cleanup",
        event="ai.tools.workspace_cleanup.stage_failed",
        message="A guarded workspace cleanup stage was skipped",
        status="degraded",
        data={"stage": stage, "error_code": error.code},
    )


def _report_artifact_sessions(store: GuardedWorkspaceStore) -> int:
    """Report artifact session directories as telemetry.

    Electron owns generated-artifact references. The sidecar cannot prove a
    directory is unreferenced and therefore must not delete it.
    """

    parent = store.resolve(WorkspaceStoreKind.ARTIFACTS)
    found = sum(1 for entry in store.list_entries(parent) if entry.is_directory)
    if found:
        log_event(
            logger,
            logging.DEBUG,
            component="ai.tools.workspace_cleanup",
            event="ai.tools.workspace_cleanup.artifact_sessions_reported",
            message="Artifact session directories counted; retention is Electron-owned",
            status="ok",
            data={"artifact_sessions_found": found},
        )
    return found


_sweep_lock = threading.Lock()
_sweep_thread: threading.Thread | None = None


def _run_sweep(root: Path) -> None:
    try:
        cleanup_workspace_artifacts(root)
    except Exception:  # noqa: BLE001
        pass  # best-effort; it never affects initialization


def start_workspace_cleanup(root: Path | None) -> threading.Thread | None:
    """Prune stale workspace state on a background thread (initialize uses this).

    It only removes tool-result entries older than a day, which no tool of
    this process is writing, so it can run while tools start. Every config
    refresh re-sends initialize: one sweep at a time, a refresh during a sweep
    starts none.
    """

    global _sweep_thread  # noqa: PLW0603 - one process-wide sweep
    if root is None:
        return None
    with _sweep_lock:
        if _sweep_thread is not None and _sweep_thread.is_alive():
            return None
        thread = threading.Thread(
            target=_run_sweep, args=(root,), name="workspace-cleanup", daemon=True
        )
        _sweep_thread = thread
        thread.start()
        return thread


__all__ = [
    "CleanupResult",
    "MAX_SIZE_WALK_ENTRIES",
    "SCRATCH_MAX_AGE_SECONDS",
    "SCRATCH_MAX_TOTAL_BYTES",
    "TOOL_RESULTS_MAX_AGE_SECONDS",
    "cleanup_workspace_artifacts",
    "start_workspace_cleanup",
]
