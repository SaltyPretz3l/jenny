"""The managed background-job process: spawn it through the owned-process
service, wait for it, capture its terminal outcome, terminate or release it.

Holds no job registry state (that lives in ``shell_background_jobs``), so the
monitor manager can spawn managed processes without importing the
background-job tool.
"""

from __future__ import annotations

import logging
import subprocess
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from sidecar.ai.tools.builtins import owned_process as _owned_process
from sidecar.ai.tools.builtins import owned_process_settlement as _owned_process_settlement
from sidecar.ai.tools.builtins import shell_harness
from sidecar.ai.tools.builtins.shell_background_status import BACKGROUND_JOB_CANCELLED_ERROR

# Background jobs log under the shell_background logger, as before the split.
logger = logging.getLogger("sidecar.ai.tools.builtins.shell_background")


@dataclass
class _ManagedBackgroundProcess:
    process: subprocess.Popen[str]
    # Every production job is spawned through the owned-process service; a
    # bare ``process`` (no owner) exists only for injected test fakes.
    owned_process: _owned_process.OwnedProcess | None = None
    owned_result: _owned_process.OwnedProcessResult | None = None
    cleanup_verdict: _owned_process_settlement.OwnedProcessCleanupVerdict | None = None
    stop_requested: threading.Event = field(default_factory=threading.Event)
    terminalized: threading.Event = field(default_factory=threading.Event)
    settled: threading.Event = field(default_factory=threading.Event)
    # Row 96: optional shell_test_progress.BackgroundProgressTap (tracker + progress.json).
    progress_tap: Any = None
    # Set when Jenny itself ends the job outside an explicit stop (runtime shutdown), so the
    # terminal status names the cause instead of a bare kill exit code (1 on Windows).
    end_reason: str | None = None
    command: str = ""  # the shell command text, for distilling the job's output

    def observe_cleanup(
        self, verdict: _owned_process_settlement.OwnedProcessCleanupVerdict
    ) -> None:
        if self.cleanup_verdict is None or self.cleanup_verdict.cleanup != "confirmed":
            self.cleanup_verdict = verdict
        if verdict.cleanup == "confirmed" and self.terminalized.is_set():
            self.settled.set()


def _spawn_background_process(
    argv: list[str],
    *,
    cwd: Path,
    on_cleanup: _owned_process_settlement.CleanupObserver | None = None,
) -> _ManagedBackgroundProcess:
    managed: list[_ManagedBackgroundProcess] = []

    def _observe_cleanup(verdict: _owned_process_settlement.OwnedProcessCleanupVerdict) -> None:
        if managed:
            managed[0].observe_cleanup(verdict)
        if on_cleanup is not None:
            on_cleanup(verdict)

    # Loaded on first spawn: the git guard is not part of the sidecar's boot graph.
    from sidecar.ai.tools.builtins import shell_git_guard

    owned = _owned_process.get_owned_process_service().spawn(
        argv,
        cwd=cwd,
        allow_queue=False,
        process_kind="background_job",
        env=shell_harness.background_spawn_environment(
            guard_external_diff=shell_git_guard.guards_external_diff(argv)),
        on_cleanup=_observe_cleanup,
    )
    job = _ManagedBackgroundProcess(
        process=owned.process,  # type: ignore[arg-type]
        owned_process=owned,
    )
    managed.append(job)
    return job


def _wait_for_background_exit(
    job: _ManagedBackgroundProcess, timeout_seconds: float
) -> tuple[str, str]:
    if job.owned_process is not None:
        try:
            result = _owned_process.get_owned_process_service().wait(
                job.owned_process,
                timeout_seconds=timeout_seconds,
                abort_event=job.stop_requested,
                on_output_chunk=job.progress_tap.on_chunk if job.progress_tap else None,
            )
        finally:
            if job.progress_tap is not None:
                job.progress_tap.close()  # final partial line + last progress.json write
        job.owned_result = result
        job.observe_cleanup(result.cleanup_verdict)
        return result.stdout, result.stderr
    process = job.process
    try:
        return process.communicate(timeout=timeout_seconds)
    except ValueError:
        return process.communicate()


def _terminate_background_process(
    job: _ManagedBackgroundProcess,
    *,
    timeout_seconds: float,
) -> None:
    if job.owned_process is not None:
        job.cleanup_verdict = _owned_process.get_owned_process_service().cancel(
            job.owned_process,
            timeout_seconds=timeout_seconds,
        )
        return
    # Unowned fake (tests only): stop its own handle, never by name.
    process = job.process
    try:
        if process.poll() is not None:
            return
        process.terminate()
        try:
            process.wait(timeout=max(0.1, timeout_seconds))
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=max(0.1, timeout_seconds))
    except Exception:  # noqa: BLE001
        logger.debug("failed to terminate background shell job", exc_info=True)


ManagedBackgroundProcess = _ManagedBackgroundProcess


def spawn_managed_background_process(
    argv: list[str],
    *,
    cwd: Path,
) -> ManagedBackgroundProcess:
    return _spawn_background_process(argv, cwd=cwd)


def terminate_managed_background_process(
    job: ManagedBackgroundProcess,
    *,
    timeout_seconds: float,
) -> None:
    _terminate_background_process(job, timeout_seconds=timeout_seconds)


def release_managed_background_process(job: ManagedBackgroundProcess) -> None:
    """Release a job whose root process the caller already reaped.

    Frees the owned-process capacity lease and closes containment without
    signalling the reaped root PID (a recycled PID must never be killed).
    """
    if job.owned_process is not None:
        _owned_process.get_owned_process_service().release(job.owned_process)


@dataclass(frozen=True)
class _BackgroundTerminalOutcome:
    state: str
    exit_code: int
    stdout: str
    stderr: str
    error: str | None = None
    output_truncated: bool = False
    output_counters: dict[str, int] | None = None
    cleanup_verdict: _owned_process_settlement.OwnedProcessCleanupVerdict | None = None


def _capture_background_terminal(
    job: _ManagedBackgroundProcess,
    *,
    timeout_seconds: float,
) -> _BackgroundTerminalOutcome:
    try:
        stdout, stderr = _wait_for_background_exit(job, timeout_seconds)
        result = job.owned_result
        if result is not None and result.timed_out:
            return _BackgroundTerminalOutcome(
                "failed",
                -1,
                stdout,
                stderr,
                error=f"timed out after {timeout_seconds:.0f}s",
                output_truncated=result.output.truncated or result.drain_incomplete,
                output_counters=result.output.counters(),
                cleanup_verdict=result.cleanup_verdict,
            )
        if result is not None and result.aborted:
            return _BackgroundTerminalOutcome(
                "failed",
                -1,
                stdout,
                stderr,
                error=BACKGROUND_JOB_CANCELLED_ERROR,
                output_truncated=result.output.truncated or result.drain_incomplete,
                output_counters=result.output.counters(),
                cleanup_verdict=result.cleanup_verdict,
            )
        exit_code = int(job.process.returncode or 0)
        return _BackgroundTerminalOutcome(
            "completed" if exit_code == 0 else "failed",
            exit_code,
            stdout,
            stderr,
            error=job.end_reason if exit_code != 0 else None,
            output_truncated=bool(
                result is not None
                and (result.output.truncated or result.drain_incomplete)
            ),
            output_counters=(result.output.counters() if result is not None else None),
            cleanup_verdict=(result.cleanup_verdict if result is not None else None),
        )
    except subprocess.TimeoutExpired:
        _terminate_background_process(job, timeout_seconds=1.0)
        try:
            stdout, stderr = _wait_for_background_exit(job, 1.0)
        except (subprocess.TimeoutExpired, ValueError):
            stdout, stderr = "", ""
        return _BackgroundTerminalOutcome(
            "failed",
            -1,
            stdout,
            stderr,
            error=f"timed out after {timeout_seconds:.0f}s",
        )
    except Exception as error:  # noqa: BLE001 - terminalize every owned job.
        _terminate_background_process(job, timeout_seconds=1.0)
        return _BackgroundTerminalOutcome(
            "failed",
            -1,
            "",
            "",
            error=job.end_reason or f"background job wait failed: {type(error).__name__}",
        )
