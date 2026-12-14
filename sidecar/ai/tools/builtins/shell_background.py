"""Background job management for the shell tool.

Handles fire-and-forget execution through the owned-process service plus a
daemon waiter thread, with status and output persisted to
``<workspace>/.jenny/tool-results/<job_id>/``.
"""

from __future__ import annotations

import atexit
import logging
import os
import threading
import time
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any, NamedTuple

from sidecar.ai.error_codes import (
    CMP_TOOL_BACKGROUND_NOT_FOUND,
    CMP_TOOL_CAP_EXCEEDED,
    CMP_TOOL_IO_FAILED,
)
from sidecar.ai.tools.builtins import owned_process as _owned_process
from sidecar.ai.tools.builtins import shell_background_jobs as _jobs
from sidecar.ai.tools.builtins import shell_background_process as _bg_process
from sidecar.ai.tools.builtins import shell_background_results as _results
from sidecar.ai.tools.builtins.shell_background_status import (
    MAX_STATUS_ERROR_CHARS,
    MAX_STATUS_FILE_BYTES,
    is_valid_job_id,
    read_background_status_bytes,
    validate_job_status_for_write,
)
from sidecar.ai.tools.builtins.shell_background_status import (
    job_status_error as _job_status_error,
)
from sidecar.ai.tools.builtins.shell_background_status import (
    parse_job_status as _parse_job_status,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace_store import (
    GuardedWorkspaceStore,
    StoreRef,
    WorkspaceStoreKind,
)
from sidecar.runtime.diagnostics import log_event

if TYPE_CHECKING:
    from sidecar.ai.tools.builtins import owned_process_settlement as _owned_process_settlement

TOOL_RESULTS_DIR = ".jenny/tool-results"
RUNNING_RECONCILIATION_GRACE_SECONDS = 5.0
RUNNING_PID_REUSE_MAX_SECONDS = 15 * 60.0
BACKGROUND_STOP_WAIT_SECONDS = 3.0
SHUTDOWN_SETTLE_WAIT_SECONDS = 1.0
SHUTDOWN_END_REASON = (
    "stopped by Jenny: the runtime that owned this job shut down or restarted, "
    "so the process was ended; start it again if it is still needed"
)
_LOST_OWNER_PREFIX = "background job ownership was lost before terminal status persisted"
LOST_OWNER_GONE_ERROR = (
    f"{_LOST_OWNER_PREFIX}: the Jenny runtime that started it is gone (for example after "
    "a restart or crash) and the process is no longer running, so why it ended is unknown; "
    "start it again if it is still needed"
)
# Job-ID validation and the status.json read cap (WIDE-011) live in
# shell_background_status.py.
logger = logging.getLogger(__name__)


def active_job_ids(*, store_key: str | None = None) -> list[str]:
    """Running job ids, optionally only the ones one workspace store registered."""
    with _jobs._lock:
        if store_key is None:
            return sorted(_jobs._active_jobs)
        return sorted(
            job_id
            for job_id in _jobs._active_jobs
            if _jobs._active_job_store_keys.get(job_id) == store_key
        )


def owned_job_running(job_id: str) -> bool:
    """True while this process owns the job and its process has not exited."""
    with _jobs._lock:
        job = _jobs._active_jobs.get(job_id)
        return job is not None and job.process.poll() is None


def _cleanup_active_jobs() -> None:
    """Best-effort cleanup of lingering background processes."""
    with _jobs._lock:
        jobs = list(_jobs._active_jobs.values())
        _jobs._active_jobs.clear()
        _jobs._active_job_store_keys.clear()
    for job in jobs:
        job.end_reason = SHUTDOWN_END_REASON
        _bg_process._terminate_background_process(job, timeout_seconds=0.5)
    # Give each waiter a bounded chance to publish the named reason before exit.
    for job in jobs:
        job.terminalized.wait(timeout=SHUTDOWN_SETTLE_WAIT_SECONDS / len(jobs))


atexit.register(_cleanup_active_jobs)


def _job_ref(store: GuardedWorkspaceStore, job_id: str) -> StoreRef:
    return store.resolve(WorkspaceStoreKind.TOOL_RESULTS, job_id)


def _write_status(
    store: GuardedWorkspaceStore,
    job_ref: StoreRef,
    status: dict[str, object],
) -> bool:
    persisted = validate_job_status_for_write(_results._sanitize_status_for_persistence(status))
    if persisted is None:
        logger.warning("background job status producer emitted an invalid v1 payload")
        return False
    try:
        store.write_json_atomic(
            store.child(job_ref, "status.json"),
            persisted,
            max_bytes=MAX_STATUS_FILE_BYTES,
        )
    except ToolExecutionFailure:
        logger.warning(
            "background job status persistence refused by guarded store",
            exc_info=True,
        )
        return False
    return True


def _remember_terminal_status(
    store: GuardedWorkspaceStore,
    status: dict[str, object],
) -> None:
    persisted = validate_job_status_for_write(_results._sanitize_status_for_persistence(status))
    if persisted is None or persisted.get("state") == "running":
        return
    job_id = str(persisted["job_id"])
    key = (store.cache_key, job_id)
    with _jobs._lock:
        _jobs._terminal_status_fallbacks[key] = persisted
        while len(_jobs._terminal_status_fallbacks) > _jobs.MAX_TERMINAL_STATUS_FALLBACKS:
            oldest = next(iter(_jobs._terminal_status_fallbacks))
            _jobs._terminal_status_fallbacks.pop(oldest, None)
    log_event(
        logger,
        logging.WARNING,
        component="ai.tools.shell_background",
        event="ai.tools.shell_background.terminal_status_degraded",
        message="Background job terminal status is available only in bounded memory.",
        data={"state": persisted.get("state")},
    )


def _publish_terminal_status(
    store: GuardedWorkspaceStore,
    job_ref: StoreRef,
    status: dict[str, object],
) -> None:
    try:
        published = _write_status(store, job_ref, status)
    except Exception:  # noqa: BLE001 - the process must still be reconciled.
        logger.warning("background terminal status publication failed", exc_info=True)
        published = False
    if not published:
        _remember_terminal_status(store, status)
    else:
        job_id = status.get("job_id")
        if isinstance(job_id, str):
            with _jobs._lock:
                _jobs._terminal_status_fallbacks.pop((store.cache_key, job_id), None)


def _process_is_alive(pid: int) -> bool:
    return _owned_process.owned_process_pid_is_alive(pid)


def _unowned_running_status_age(
    store: GuardedWorkspaceStore,
    job_ref: StoreRef,
    job_id: str,
) -> float | None:
    with _jobs._lock:
        owned_here = (
            job_id in _jobs._active_jobs
            and _jobs._active_job_store_keys.get(job_id) == store.cache_key
        )
    if owned_here:
        return None
    try:
        entry = store.stat(store.child(job_ref, "status.json"))
    except ToolExecutionFailure:
        return None
    if entry is None:
        return None
    return max(0.0, time.time() - (entry.mtime_ns / 1_000_000_000))


def _reconcile_orphaned_running_status(
    store: GuardedWorkspaceStore,
    job_ref: StoreRef,
    status: dict[str, object],
) -> dict[str, object]:
    if status.get("state") != "running":
        return status
    job_id = str(status.get("job_id") or "")
    age_seconds = _unowned_running_status_age(store, job_ref, job_id)
    if age_seconds is None:
        return status
    if age_seconds < RUNNING_RECONCILIATION_GRACE_SECONDS:
        return status
    pid = status.get("pid")
    ledger_entry = status.get("ledger_entry")
    # A job handed off across a normal restart is still supervised by its original host;
    # only a record bound to its own ledger entry can claim that (legacy records cannot).
    from sidecar.runtime.owned_process_handoff import transferred_job_live

    live_pid: int | None = None
    if isinstance(pid, int) and not isinstance(pid, bool):
        if _process_is_alive(pid):
            live_pid = pid
        if (age_seconds < RUNNING_PID_REUSE_MAX_SECONDS and live_pid is not None) or (
            isinstance(ledger_entry, str) and transferred_job_live(pid, ledger_entry)
        ):
            return status

    reconciled: dict[str, object] = {
        "job_id": job_id,
        "state": "failed",
        "exit_code": -1,
        "stdout": "",
        "stderr": "",
        "error": _lost_owner_error(live_pid),
    }
    _publish_terminal_status(store, job_ref, reconciled)
    persisted = validate_job_status_for_write(reconciled)
    log_event(
        logger,
        logging.WARNING,
        component="ai.tools.shell_background",
        event="ai.tools.shell_background.running_status_reconciled",
        message="A stale running background job status was reconciled.",
        data={"age_seconds": min(int(age_seconds), int(RUNNING_PID_REUSE_MAX_SECONDS))},
    )
    return persisted if persisted is not None else reconciled


def _lost_owner_error(alive_pid: int | None) -> str:
    """Say why an unowned job is terminal and whether a process may still hold its PID."""
    if alive_pid is None:
        return LOST_OWNER_GONE_ERROR
    return (
        f"{_LOST_OWNER_PREFIX}: Jenny restarted since this job started and no longer "
        f"supervises it. A process with its PID ({alive_pid}) is still running, but it can "
        "no longer be confirmed as this job, so Jenny cannot read its output or stop it. "
        "Check whether it still answers (for example its port) before starting it again"
    )


def _spawn_background_or_publish_failure(
    argv: list[str],
    *,
    cwd: Path,
    store: GuardedWorkspaceStore,
    job_ref: StoreRef,
    job_id: str,
    on_cleanup: _owned_process_settlement.CleanupObserver | None = None,
) -> _bg_process._ManagedBackgroundProcess:
    try:
        if on_cleanup is None:
            return _bg_process._spawn_background_process(argv, cwd=cwd)
        return _bg_process._spawn_background_process(argv, cwd=cwd, on_cleanup=on_cleanup)
    except (
        _owned_process.OwnedProcessCapacityError, _owned_process.OwnedProcessShutdownError
    ) as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_CAP_EXCEEDED,
            message=f"background process capacity unavailable: {error}",
            retryable=True,
        ) from error
    except (FileNotFoundError, OSError) as error:
        message = (
            f"command not found: {argv[0]}"
            if isinstance(error, FileNotFoundError)
            else str(error)
        )
        _publish_terminal_status(
            store,
            job_ref,
            {
                "job_id": job_id,
                "state": "failed",
                "exit_code": -1,
                "stdout": "",
                "stderr": "",
                "error": message[:MAX_STATUS_ERROR_CHARS],
            },
        )
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message=message[:MAX_STATUS_ERROR_CHARS],
            retryable=not isinstance(error, FileNotFoundError),
        ) from error


def _publish_initial_status_or_refuse(
    *,
    store: GuardedWorkspaceStore,
    job_ref: StoreRef,
    job_id: str,
    job: _bg_process._ManagedBackgroundProcess,
) -> None:
    # The ledger receipt binds this record to the job's own process across a restart handoff.
    ticket = job.owned_process._ledger_ticket if job.owned_process is not None else None
    binding = {"ledger_entry": ticket[1]} if ticket else {}
    try:
        published = _write_status(
            store,
            job_ref,
            {"job_id": job_id, "state": "running", "pid": job.process.pid, **binding},
        )
    except Exception:  # noqa: BLE001 - cleanup must win over persistence.
        logger.warning("background initial status publication failed", exc_info=True)
        published = False
    if published:
        return
    _jobs._remove_active_job(job_id)
    _bg_process._terminate_background_process(job, timeout_seconds=1.0)
    raise ToolExecutionFailure(
        code=CMP_TOOL_IO_FAILED,
        message="background job could not publish its initial status",
        retryable=True,
    )


def _settle_background_job(
    *,
    job_id: str,
    job: _bg_process._ManagedBackgroundProcess,
    store: GuardedWorkspaceStore,
    job_ref: StoreRef,
    timeout_seconds: float,
) -> None:
    outcome = _bg_process._capture_background_terminal(job, timeout_seconds=timeout_seconds)
    if outcome.cleanup_verdict is not None:
        job.observe_cleanup(outcome.cleanup_verdict)
    try:
        status = _results._build_terminal_status(
            job_id=job_id,
            state=outcome.state,
            exit_code=outcome.exit_code,
            stdout=outcome.stdout,
            stderr=outcome.stderr,
            error=outcome.error,
            command=job.command,
            store=store,
            job_ref=job_ref,
            source_output_truncated=outcome.output_truncated,
            output_counters=outcome.output_counters,
        )
        _publish_terminal_status(store, job_ref, status)
    finally:
        _jobs._remove_active_job(job_id)
        job.terminalized.set()
        if job.cleanup_verdict is not None and job.cleanup_verdict.cleanup == "confirmed":
            job.settled.set()


def _start_background_waiter(
    *,
    job_id: str,
    job: _bg_process._ManagedBackgroundProcess,
    store: GuardedWorkspaceStore,
    job_ref: StoreRef,
    timeout_seconds: float,
) -> None:
    thread = threading.Thread(
        target=_settle_background_job,
        kwargs={
            "job_id": job_id,
            "job": job,
            "store": store,
            "job_ref": job_ref,
            "timeout_seconds": timeout_seconds,
        },
        daemon=True,
        name=f"bg-job-{job_id}",
    )
    try:
        thread.start()
    except RuntimeError as error:
        _jobs._remove_active_job(job_id)
        _bg_process._terminate_background_process(job, timeout_seconds=1.0)
        _publish_terminal_status(
            store,
            job_ref,
            _results._build_terminal_status(
                job_id=job_id,
                state="failed",
                exit_code=-1,
                stdout="",
                stderr="",
                error="background waiter could not start",
                store=store,
                job_ref=job_ref,
            ),
        )
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message="background job waiter could not start",
            retryable=True,
        ) from error


class BackgroundJobStart(NamedTuple):
    """Trusted start receipt: the id plus the PID this process actually spawned.

    The PID travels to Electron inside the tool result (the framed stdio
    channel), NOT via the workspace-writable ``status.json`` — kill authority
    must never be derived from a file the background command itself (or any
    workspace writer) can rewrite.
    """

    job_id: str
    pid: int


def start_background_job(
    argv: list[str],
    *,
    cwd: Path,
    workspace_root: Path,
    timeout_seconds: float,
    on_cleanup: _owned_process_settlement.CleanupObserver | None = None,
    progress_tap: Any = None,
) -> BackgroundJobStart:
    """Launch *argv* in the background; return the id + trusted spawned PID."""
    store = GuardedWorkspaceStore(workspace_root)
    _results.sweep_stale_job_dirs(store)
    job_id = uuid.uuid4().hex[:12]
    job_ref = _job_ref(store, job_id)
    reservation_held = True
    _jobs._reserve_background_slot()
    try:
        job = _spawn_background_or_publish_failure(
            argv,
            cwd=cwd,
            store=store,
            job_ref=job_ref,
            job_id=job_id,
            on_cleanup=on_cleanup,
        )
        # Before promotion: a job that settles at once distills with its command.
        job.command = argv[-1] if argv else ""
        _jobs._promote_background_start(job_id, job, store_key=store.cache_key)
        reservation_held = False
        if progress_tap is not None:
            job.progress_tap = progress_tap
            progress_tap.bind(job_id, store, job_ref)
        _publish_initial_status_or_refuse(
            store=store,
            job_ref=job_ref,
            job_id=job_id,
            job=job,
        )
        _start_background_waiter(
            job_id=job_id,
            job=job,
            store=store,
            job_ref=job_ref,
            timeout_seconds=timeout_seconds,
        )
        return BackgroundJobStart(job_id=job_id, pid=int(job.process.pid))
    finally:
        if reservation_held:
            _jobs._release_background_start_reservation()


def stop_background_job(workspace_root: Path, job_id: str) -> dict[str, object]:
    """Stop one active workspace-owned job and return its terminal status."""
    store = GuardedWorkspaceStore(workspace_root)
    with _jobs._lock:
        job = _jobs._active_jobs.get(job_id)
        if _jobs._active_job_store_keys.get(job_id) != store.cache_key:
            job = None

    if job is None:
        status = read_background_job(workspace_root, job_id)
        if status.get("state") == "running":
            raise ToolExecutionFailure(
                code=CMP_TOOL_BACKGROUND_NOT_FOUND,
                message="background job is not owned by this sidecar runtime",
                retryable=False,
            )
        return {**status, "stop_requested": False}

    job.stop_requested.set()
    if not job.settled.wait(timeout=BACKGROUND_STOP_WAIT_SECONDS):
        _bg_process._terminate_background_process(job, timeout_seconds=1.0)
        if not job.settled.wait(timeout=BACKGROUND_STOP_WAIT_SECONDS):
            log_event(
                logger,
                logging.WARNING,
                component="ai.tools.shell_background",
                event="ai.tools.shell_background.stop_settlement_failed",
                message="Background job termination did not reach terminal settlement.",
                data={"job_id": job_id},
            )
            raise ToolExecutionFailure(
                code=CMP_TOOL_IO_FAILED,
                message="background job termination did not settle",
                retryable=True,
            )
    return {**read_background_job(workspace_root, job_id), "stop_requested": True}


def read_background_job(workspace_root: Path, job_id: str) -> dict[str, object]:
    """Read status of a background job.  Returns a dict suitable for JSON.

    Fail-closed against a hostile ``job_id`` (path traversal, absolute
    drive/UNC paths, separators) or a hostile/corrupt ``status.json``
    (oversized, non-dict top level, malformed) — every branch below returns
    a typed dict; none of them raise (WIDE-011).
    """
    if not is_valid_job_id(job_id):
        return {
            "job_id": "",
            "state": "invalid_id",
            "error": "job_id must be exactly 12 lowercase hex characters",
            "reason_code": "invalid_job_id",
        }

    try:
        canonical_root = Path(workspace_root).resolve(strict=True)
        store = GuardedWorkspaceStore(canonical_root)
    except (OSError, ToolExecutionFailure):
        return _job_status_error(job_id, "failed to read status", "read_failed")
    with _jobs._lock:
        fallback = _jobs._terminal_status_fallbacks.get((store.cache_key, job_id))
    if fallback is not None:
        return dict(fallback)
    job_ref = _job_ref(store, job_id)
    status_result = read_background_status_bytes(
        store,
        store.child(job_ref, "status.json"),
        job_id=job_id,
    )
    if isinstance(status_result, dict):
        return status_result

    expected_output_path = os.path.abspath(
        os.fspath(
            canonical_root
            / TOOL_RESULTS_DIR
            / job_id
            / _results.FULL_OUTPUT_FILE
        )
    )
    parsed = _parse_job_status(
        job_id,
        status_result,
        expected_output_path=expected_output_path,
    )
    status = _reconcile_orphaned_running_status(store, job_ref, parsed)
    status.pop("ledger_entry", None)  # internal binding, never model-facing
    return status


def job_progress(job_id: str) -> dict[str, object] | None:
    """Live test-run progress of a job this process owns (None without a detected runner)."""
    with _jobs._lock:
        job = _jobs._active_jobs.get(job_id)
    tap = job.progress_tap if job is not None else None
    return tap.progress() if tap is not None else None


def has_active_background_jobs() -> bool:
    with _jobs._lock:
        return bool(_jobs._active_jobs)
