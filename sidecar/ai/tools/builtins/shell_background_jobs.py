"""In-process registry of the background jobs this runtime owns: running jobs,
their workspace store keys, start reservations against the shared capacity and
the bounded in-memory terminal-status fallbacks. This module is the single owner
of that state and its lock."""

from __future__ import annotations

import threading
from dataclasses import dataclass

from sidecar.ai.error_codes import CMP_TOOL_CAP_EXCEEDED
from sidecar.ai.tools.builtins import owned_process as _owned_process
from sidecar.ai.tools.builtins.shell_background_process import _ManagedBackgroundProcess
from sidecar.ai.tools.contracts import ToolExecutionFailure

# Background jobs share the owned-process capacity with foreground commands;
# leave one slot so a full set of background jobs cannot starve run_command.
MAX_BACKGROUND_JOBS = max(1, _owned_process.DEFAULT_MAX_ACTIVE_PROCESSES - 1)
MAX_TERMINAL_STATUS_FALLBACKS = 64


# In-process tracking of running background jobs for cleanup.
_active_jobs: dict[str, _ManagedBackgroundProcess] = {}
_active_job_store_keys: dict[str, str] = {}
_terminal_status_fallbacks: dict[tuple[str, str], dict[str, object]] = {}


@dataclass
class _BackgroundCapacity:
    pending_starts: int = 0


_background_capacity = _BackgroundCapacity()
_lock = threading.Lock()


def _reserve_background_slot() -> None:
    with _lock:
        if (
            len(_active_jobs) + _background_capacity.pending_starts
            >= MAX_BACKGROUND_JOBS
        ):
            raise ToolExecutionFailure(
                code=CMP_TOOL_CAP_EXCEEDED,
                message=f"background process capacity is limited to {MAX_BACKGROUND_JOBS}",
                retryable=True,
            )
        _background_capacity.pending_starts += 1


def _release_background_start_reservation() -> None:
    with _lock:
        _background_capacity.pending_starts = max(
            0,
            _background_capacity.pending_starts - 1,
        )


def _promote_background_start(
    job_id: str,
    job: _ManagedBackgroundProcess,
    *,
    store_key: str,
) -> None:
    with _lock:
        _background_capacity.pending_starts = max(
            0,
            _background_capacity.pending_starts - 1,
        )
        _active_jobs[job_id] = job
        _active_job_store_keys[job_id] = store_key


def _remove_active_job(job_id: str) -> None:
    with _lock:
        _active_jobs.pop(job_id, None)
        _active_job_store_keys.pop(job_id, None)
