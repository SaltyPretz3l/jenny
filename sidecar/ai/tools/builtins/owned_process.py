"""Bounded, contained ownership for sidecar tool subprocesses.

Every process started here owns a concurrency lease, a supervised POSIX process
group or Windows Job Object, and concurrent bounded drains for stdout and stderr.  The
service never calls ``communicate()`` and never retains more than the configured
aggregate capture budget, while still counting all drained bytes.
"""

from __future__ import annotations

import atexit
import logging
import os
import subprocess
import threading
import time
from pathlib import Path
from typing import Callable, Mapping, Sequence

from sidecar._owned_process_supervisor import (
    READY_FD_ENVIRONMENT_VARIABLE,
    supervisor_command,
    supervisor_containment,
)
from sidecar.ai.tools.builtins.owned_process_capture import (
    CapturedProcessOutput,
    StreamCapture,
    captured_output_with_diagnostics,
    start_output_reader,
)
from sidecar.ai.tools.builtins.owned_process_observation import (
    create_process_cleanup_observer,
)
from sidecar.ai.tools.builtins.owned_process_settlement import (
    CleanupObservation,
    CleanupObserver,
    OwnedProcessCleanupVerdict,
)
from sidecar.ai.tools.builtins.owned_process_termination import (
    DEFAULT_TERMINATION_GRACE_SECONDS,
    OwnedProcessTermination,
    preflight_posix_target,
)
from sidecar.ai.tools.builtins.owned_process_types import (
    OwnedProcess,
    OwnedProcessAbortedBeforeStart,
    OwnedProcessCapacityError,
    OwnedProcessError,
    OwnedProcessResult,
    OwnedProcessShutdownError,
    ProcessCapacitySnapshot,
    _CapacityLease,
)
from sidecar.ai.tools.builtins.owned_process_windows import (
    WindowsJobObject,
    encode_windows_bootstrap_payload,
    release_windows_bootstrap_target,
    windows_bootstrap_command,
    windows_process_is_alive,
)
from sidecar.runtime.diagnostics import log_event
from sidecar.runtime.external_child_env import external_child_environment

DEFAULT_MAX_ACTIVE_PROCESSES = 4
DEFAULT_MAX_QUEUED_PROCESSES = 8
DEFAULT_QUEUE_WAIT_SECONDS = 5.0
DEFAULT_MAX_CAPTURE_BYTES = 4 * 1024 * 1024
MIN_CAPTURE_BYTES = 2
PIPE_DRAIN_GRACE_SECONDS = 1.0

logger = logging.getLogger(__name__)
_WINDOWS_TRANSPORT_FLAGS = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0) | getattr(
    subprocess, "CREATE_NO_WINDOW", 0
)


def _launch_argv(argv: Sequence[str]) -> tuple[str, ...]:
    # Imported at the first launch, to stay inside the server's startup module budget.
    from sidecar.ai.tools.builtins.executable_lookup import resolve_windows_program

    return (resolve_windows_program(str(argv[0])), *map(str, argv[1:]))


class OwnedProcessService(OwnedProcessTermination):
    """Own child lifecycle, containment, capacity, and bounded output drains."""

    def __init__(
        self,
        *,
        max_active: int = DEFAULT_MAX_ACTIVE_PROCESSES,
        max_queued: int = DEFAULT_MAX_QUEUED_PROCESSES,
        max_capture_bytes: int = DEFAULT_MAX_CAPTURE_BYTES,
    ) -> None:
        if max_active < 1 or max_queued < 0 or max_capture_bytes < MIN_CAPTURE_BYTES:
            raise ValueError("owned process limits must be positive and bounded")
        self._max_active = int(max_active)
        self._max_queued = int(max_queued)
        self._max_capture_bytes = int(max_capture_bytes)
        self._condition = threading.Condition()
        self._active_count = 0
        self._queued_count = 0
        self._shutting_down = False
        self._active: dict[int, OwnedProcess] = {}

    def snapshot(self) -> ProcessCapacitySnapshot:
        with self._condition:
            return ProcessCapacitySnapshot(
                active=self._active_count,
                queued=self._queued_count,
                max_active=self._max_active,
                max_queued=self._max_queued,
                shutting_down=self._shutting_down,
            )

    def spawn(  # noqa: PLR0913 -- explicit process ownership contract.
        self,
        argv: Sequence[str],
        *,
        cwd: Path,
        env: Mapping[str, str] | None = None,
        allow_queue: bool = True,
        queue_timeout_seconds: float = DEFAULT_QUEUE_WAIT_SECONDS,
        on_cleanup: CleanupObserver | None = None,
        input_data: bytes | None = None,
        process_kind: str = "owned_process",
        abort_event: threading.Event | None = None,
    ) -> OwnedProcess:
        if not argv:
            raise ValueError("argv cannot be empty")
        if input_data is not None and not isinstance(input_data, bytes):
            raise TypeError("owned process input_data must be bytes or None")
        normalized_argv = _launch_argv(argv)
        # The bootstrap encoder owns the single 1 MiB launch-envelope bound on
        # every platform. On POSIX the supervisor inherits the sidecar's own
        # environment to start, so the target's environment travels in the
        # payload instead.
        bootstrap_payload = encode_windows_bootstrap_payload(
            normalized_argv,
            cwd=cwd,
            env=env if os.name == "nt" else external_child_environment(env),
            input_data=input_data,
        )
        if os.name != "nt":
            self._preflight_posix_target(normalized_argv, cwd, env)
        lease = self._acquire_capacity(
            allow_queue=allow_queue,
            timeout_seconds=max(0.0, float(queue_timeout_seconds)),
            abort_event=abort_event,
        )
        cleanup_observation = CleanupObservation(
            create_process_cleanup_observer(on_cleanup)
        )
        job_object: WindowsJobObject | None = None
        process_group_id: int | None = None
        owned: OwnedProcess | None = None
        process: subprocess.Popen[bytes] | None = None
        ready_fd: int | None = None
        try:
            containment = supervisor_containment()
            if os.name == "nt":
                job_object = WindowsJobObject()
                containment = "windows_job_object_bootstrap"
            process, ready_fd = self._start_transport(job_object)
            from sidecar.runtime import owned_process_tracking

            process_group_id = int(process.pid) if os.name != "nt" else None
            owned = OwnedProcess(
                process=process,
                args=normalized_argv,
                containment=containment,
                process_group_id=process_group_id,
                job_object=job_object,
                _service=self,
                _lease=lease,
                _cleanup_observation=cleanup_observation,
                _supervisor_ready_fd=ready_fd,
            )
            ready_fd = None
            # Recorded only once ``owned`` exists: a ledger failure must reach
            # the cancel path below, never orphan the live bootstrap child.
            owned._ledger_ticket = owned_process_tracking.record(process.pid, process_kind)
            with self._condition:
                self._active[id(owned)] = owned
                if self._shutting_down:
                    raise OwnedProcessShutdownError(
                        "owned process service is shutting down"
                    )
            self._release_bootstrap(job_object, process, bootstrap_payload)
            return owned
        except BaseException:
            if owned is not None:
                self.cancel(owned)
            else:
                if ready_fd is not None:
                    os.close(ready_fd)
                # A transport that started but never became ``owned`` has not
                # received its target payload yet, so it has no descendants:
                # reaping the root is the whole tree.
                reason: str | None = "no_child_started"
                transport_reaped = True
                if process is not None:
                    transport_reaped = self._kill_unowned_transport(process)
                    reason = None if transport_reaped else "process_tree_termination_unconfirmed"
                if job_object is not None:
                    try:
                        job_object.close()
                    except Exception:  # noqa: BLE001 - no child exists to quarantine.
                        logger.warning("empty owned Job handle cleanup degraded", exc_info=True)
                cleanup_observation.publish(
                    OwnedProcessCleanupVerdict(
                        cleanup="confirmed" if transport_reaped else "uncertain",
                        process_tree_terminated=transport_reaped,
                        output_readers_terminated=True,
                        reason=reason,
                    )
                )
                lease.release()
            raise

    @staticmethod
    def _kill_unowned_transport(process: subprocess.Popen[bytes]) -> bool:
        """Kill and reap a bootstrap transport that never became owned."""
        try:
            if process.poll() is None:
                process.kill()
            process.wait(timeout=DEFAULT_TERMINATION_GRACE_SECONDS)
        except (OSError, subprocess.SubprocessError):
            logger.warning("unowned bootstrap transport cleanup degraded", exc_info=True)
            return False
        finally:
            for pipe in (process.stdin, process.stdout, process.stderr):
                if pipe is not None:
                    try:
                        pipe.close()
                    except OSError:
                        pass
        return True

    @staticmethod
    def _start_transport(
        job_object: WindowsJobObject | None,
    ) -> tuple[subprocess.Popen[bytes], int | None]:
        """Start the trusted child that will receive the target over stdin.

        Both transports run it in the sidecar's own environment. The POSIX
        supervisor also gets the write end of a pipe on which it reports that
        its termination handlers are installed; the read end is returned.
        """
        if job_object is not None:
            return (
                subprocess.Popen(
                    windows_bootstrap_command(),
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=False,
                    bufsize=0,
                    # Its own hidden console: a console control event raised inside
                    # a command's tree (Ctrl+C to group 0) would otherwise reach the
                    # sidecar and every process on its console (2026-12-14 review, F1).
                    creationflags=_WINDOWS_TRANSPORT_FLAGS,
                ),
                None,
            )
        ready_fd, ready_write_fd = os.pipe()
        try:
            process = subprocess.Popen(
                supervisor_command(),
                env={**os.environ, READY_FD_ENVIRONMENT_VARIABLE: str(ready_write_fd)},
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=False,
                bufsize=0,
                start_new_session=True,
                pass_fds=(ready_write_fd,),
            )
        except BaseException:
            os.close(ready_fd)
            raise
        finally:
            os.close(ready_write_fd)
        return process, ready_fd

    @staticmethod
    def _release_bootstrap(
        job_object: WindowsJobObject | None, process: subprocess.Popen, payload: bytes | None,
    ) -> None:
        if job_object is not None:
            job_object.assign_pid(int(process.pid))
        if process.stdin is None:
            raise OwnedProcessError("owned process bootstrap pipe is unavailable")
        if payload is None:
            raise OwnedProcessError("owned process bootstrap payload is unavailable")
        release_windows_bootstrap_target(process.stdin, payload)

    def run(  # noqa: PLR0913 - explicit process lifecycle contract.
        self,
        argv: Sequence[str],
        *,
        cwd: Path,
        timeout_seconds: float,
        env: Mapping[str, str] | None = None,
        abort_event: threading.Event | None = None,
        on_output_chunk: Callable[[str, bytes], None] | None = None,
        on_cleanup: CleanupObserver | None = None,
        input_data: bytes | None = None,
    ) -> OwnedProcessResult:
        try:
            # A call cancelled before or while it queues for capacity must not
            # spawn a child only to kill it.
            if abort_event is not None and abort_event.is_set():
                raise OwnedProcessAbortedBeforeStart("owned process start was aborted")
            owned = self.spawn(
                argv,
                cwd=cwd,
                env=env,
                allow_queue=True,
                queue_timeout_seconds=min(
                    max(0.0, float(timeout_seconds)), DEFAULT_QUEUE_WAIT_SECONDS
                ),
                on_cleanup=on_cleanup,
                input_data=input_data,
                abort_event=abort_event,
            )
        except OwnedProcessAbortedBeforeStart:
            return OwnedProcessResult(
                args=tuple(str(argument) for argument in argv),
                returncode=-1,
                output=CapturedProcessOutput("", "", 0, 0, 0, 0),
                pid=0,
                containment="not_started",
                duration_seconds=0.0,
                aborted=True,
                cleanup_verdict=OwnedProcessCleanupVerdict(
                    cleanup="confirmed",
                    process_tree_terminated=True,
                    output_readers_terminated=True,
                    reason="no_child_started",
                ),
            )
        return self.wait(
            owned,
            timeout_seconds=timeout_seconds,
            abort_event=abort_event,
            on_output_chunk=on_output_chunk,
        )

    def wait(  # noqa: C901, PLR0912, PLR0915 -- one owned lifecycle.
        self,
        owned: OwnedProcess,
        *,
        timeout_seconds: float,
        abort_event: threading.Event | None = None,
        on_output_chunk: Callable[[str, bytes], None] | None = None,
    ) -> OwnedProcessResult:
        process = owned.process
        if process.stdout is None or process.stderr is None:
            self.cancel(owned)
            raise OwnedProcessError("owned process pipes are unavailable")

        per_stream_limit = self._max_capture_bytes // 2
        stdout_capture = StreamCapture(per_stream_limit)
        stderr_capture = StreamCapture(self._max_capture_bytes - per_stream_limit)
        readers: list[threading.Thread] = []
        started_at = time.monotonic()
        timed_out = False
        aborted = False
        drain_incomplete = False
        cleanup_verdict: OwnedProcessCleanupVerdict | None = None
        try:
            readers.append(
                self._start_reader(
                    process.stdout, stdout_capture, "stdout", on_chunk=on_output_chunk
                )
            )
            owned._output_readers = tuple(readers)
            readers.append(
                self._start_reader(
                    process.stderr, stderr_capture, "stderr", on_chunk=on_output_chunk
                )
            )
            owned._output_readers = tuple(readers)
            deadline = started_at + max(0.0, float(timeout_seconds))
            while True:
                if abort_event is not None and abort_event.is_set():
                    aborted = True
                    self.terminate(owned)
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    timed_out = True
                    self.terminate(owned)
                    break
                try:
                    process.wait(timeout=min(0.1, remaining))
                    break
                except subprocess.TimeoutExpired:
                    continue

            self._close_containment(owned)
            io_threads = self._io_threads(owned)
            for io_thread in io_threads:
                io_thread.join(timeout=PIPE_DRAIN_GRACE_SECONDS)
            if any(io_thread.is_alive() for io_thread in io_threads):
                drain_incomplete = True
                self._close_pipes(owned)
                for io_thread in io_threads:
                    io_thread.join(timeout=0.2)

            output, drain_incomplete, read_error_types = captured_output_with_diagnostics(
                already_incomplete=drain_incomplete,
                stdout_capture=stdout_capture,
                stderr_capture=stderr_capture,
            )
            if output.truncated or drain_incomplete:
                log_event(
                    logger,
                    logging.WARNING,
                    component="ai.tools.owned_process",
                    event="ai.tools.owned_process.output_bounded",
                    message="Owned process output exceeded a bounded capture contract.",
                    data={
                        **output.counters(),
                        "drain_incomplete": drain_incomplete,
                        "read_error_types": read_error_types,
                    },
                )
            cleanup_verdict = self._finalize(owned)
            return OwnedProcessResult(
                args=owned.args,
                returncode=int(process.returncode if process.returncode is not None else -1),
                output=output,
                pid=int(process.pid),
                containment=owned.containment,
                duration_seconds=max(0.0, time.monotonic() - started_at),
                timed_out=timed_out,
                aborted=aborted,
                drain_incomplete=drain_incomplete,
                cleanup_verdict=cleanup_verdict,
            )
        except BaseException:
            self.terminate(owned)
            self._close_pipes(owned)
            for io_thread in self._io_threads(owned):
                io_thread.join(timeout=0.2)
            raise
        finally:
            if cleanup_verdict is None:
                self._finalize(owned)

    def _acquire_capacity(
        self,
        *,
        allow_queue: bool,
        timeout_seconds: float,
        abort_event: threading.Event | None = None,
    ) -> _CapacityLease:
        with self._condition:
            if self._shutting_down:
                raise OwnedProcessShutdownError("owned process service is shutting down")
            if self._active_count < self._max_active:
                self._active_count += 1
                return _CapacityLease(self)
            if not allow_queue or self._queued_count >= self._max_queued:
                self._log_capacity_refusal()
                raise OwnedProcessCapacityError("owned process capacity is exhausted")

            deadline = time.monotonic() + timeout_seconds
            self._queued_count += 1
            try:
                while self._active_count >= self._max_active:
                    if self._shutting_down:
                        raise OwnedProcessShutdownError(
                            "owned process service is shutting down"
                        )
                    if abort_event is not None and abort_event.is_set():
                        raise OwnedProcessAbortedBeforeStart(
                            "owned process start was aborted while queued"
                        )
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        self._log_capacity_refusal()
                        raise OwnedProcessCapacityError(
                            "owned process queue wait timed out"
                        )
                    # Nothing notifies the condition on abort, so wake often
                    # enough to notice a cancelled call while it queues.
                    wait_slice = remaining if abort_event is None else min(remaining, 0.05)
                    self._condition.wait(timeout=wait_slice)
                self._active_count += 1
                return _CapacityLease(self)
            finally:
                self._queued_count -= 1

    def _release_capacity(self) -> None:
        with self._condition:
            self._active_count = max(0, self._active_count - 1)
            self._condition.notify()

    _preflight_posix_target = staticmethod(preflight_posix_target)

    _start_reader = staticmethod(start_output_reader)

    def _log_capacity_refusal(self) -> None:
        log_event(
            logger,
            logging.WARNING,
            component="ai.tools.owned_process",
            event="ai.tools.owned_process.capacity_refused",
            message="Owned process capacity was exhausted.",
            data={
                "active": self._active_count,
                "queued": self._queued_count,
                "max_active": self._max_active,
                "max_queued": self._max_queued,
            },
        )


_DEFAULT_OWNED_PROCESS_SERVICE = OwnedProcessService()
atexit.register(_DEFAULT_OWNED_PROCESS_SERVICE.shutdown)


def get_owned_process_service() -> OwnedProcessService:
    return _DEFAULT_OWNED_PROCESS_SERVICE


def owned_process_pid_is_alive(pid: int) -> bool:
    if os.name == "nt":
        return windows_process_is_alive(pid)
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except (OSError, ValueError):
        return False


__all__ = [
    "CapturedProcessOutput",
    "DEFAULT_MAX_ACTIVE_PROCESSES",
    "DEFAULT_MAX_CAPTURE_BYTES",
    "DEFAULT_MAX_QUEUED_PROCESSES",
    "OwnedProcess",
    "OwnedProcessAbortedBeforeStart",
    "OwnedProcessCapacityError",
    "OwnedProcessCleanupVerdict",
    "OwnedProcessError",
    "OwnedProcessResult",
    "OwnedProcessService",
    "OwnedProcessShutdownError",
    "ProcessCapacitySnapshot",
    "get_owned_process_service",
    "owned_process_pid_is_alive",
]
