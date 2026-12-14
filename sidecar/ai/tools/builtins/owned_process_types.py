"""Errors and records of the owned-process service: the failure classes, the
capacity snapshot and lease, the finished-run result and the live owned process."""

from __future__ import annotations

import subprocess
import threading
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from sidecar.ai.tools.builtins.owned_process_capture import CapturedProcessOutput
from sidecar.ai.tools.builtins.owned_process_settlement import (
    CleanupObservation,
    OwnedProcessCleanupVerdict,
)

if TYPE_CHECKING:
    from sidecar.ai.tools.builtins.owned_process import OwnedProcessService
    from sidecar.ai.tools.builtins.owned_process_windows import WindowsJobObject


class OwnedProcessError(RuntimeError):
    """Base class for process-owner failures."""


class OwnedProcessCapacityError(OwnedProcessError):
    """Raised when both active and queued process budgets are exhausted."""


class OwnedProcessShutdownError(OwnedProcessError):
    """Raised when a process start races service shutdown."""


class OwnedProcessAbortedBeforeStart(OwnedProcessError):
    """Raised when the caller's abort event fires before any child exists."""


@dataclass(frozen=True)
class ProcessCapacitySnapshot:
    active: int
    queued: int
    max_active: int
    max_queued: int
    shutting_down: bool


@dataclass(frozen=True)
class OwnedProcessResult:
    args: tuple[str, ...]
    returncode: int
    output: CapturedProcessOutput
    pid: int
    containment: str
    duration_seconds: float
    timed_out: bool = False
    aborted: bool = False
    drain_incomplete: bool = False
    cleanup_verdict: OwnedProcessCleanupVerdict = field(
        default_factory=lambda: OwnedProcessCleanupVerdict(
            cleanup="uncertain",
            process_tree_terminated=False,
            output_readers_terminated=False,
            reason="cleanup_evidence_unavailable",
        )
    )

    @property
    def stdout(self) -> str:
        return self.output.stdout

    @property
    def stderr(self) -> str:
        return self.output.stderr


class _CapacityLease:
    def __init__(self, service: OwnedProcessService) -> None:
        self._service = service
        self._released = False
        self._lock = threading.Lock()

    def release(self) -> None:
        with self._lock:
            if self._released:
                return
            self._released = True
        self._service._release_capacity()


@dataclass
class OwnedProcess:
    process: subprocess.Popen[bytes]
    args: tuple[str, ...]
    containment: str
    process_group_id: int | None
    job_object: WindowsJobObject | None
    _service: OwnedProcessService
    _lease: _CapacityLease
    _cleanup_observation: CleanupObservation = field(default_factory=CleanupObservation)
    _output_readers: tuple[threading.Thread, ...] = ()
    _finalized: bool = False
    _finalize_lock: threading.Lock = field(default_factory=threading.Lock)
    _supervisor_ready_fd: int | None = None
    _supervisor_report: bytes = b""
    _ledger_ticket: Any = None
    _supervisor_ready_lock: threading.Lock = field(default_factory=threading.Lock)
