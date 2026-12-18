"""Sandboxed subprocess execution for python runtime tool.

Windows enforcement is via the Job Object created in
``python_runtime.job_object.JobObject`` (process-count and memory cap,
kill-on-job-close).  On POSIX the equivalent is a ``preexec_fn`` that
calls ``resource.setrlimit`` to cap CPU time, address space, file
descriptors, and core-dump size, plus ``os.setsid()`` so cleanup can
signal the child's entire process group, including grandchildren.

See ``docs/SECURITY_MODEL.md`` for the full
threat model, accepted risks, and deferred hardening.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import signal
import stat
import subprocess
import tempfile
import threading
import time
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from sidecar.ai.config import read_environment_value
from sidecar.ai.error_codes import CMP_TOOL_DISABLED
from sidecar.ai.tools.builtins.python_runtime import bootstrap_subprocess
from sidecar.ai.tools.builtins.python_runtime.job_object import JobObject
from sidecar.ai.tools.builtins.python_runtime.posix_limits import (  # noqa: F401 - constants re-exported
    _POSIX_CPU_GRACE_SECONDS,
    _POSIX_NOFILE_LIMIT,
    _posix_preexec_fn,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure

PYTHON_RESULT_SCHEMA_VERSION = 1
MAX_RESULT_JSON_BYTES = 4 * 1024 * 1024
MAX_WRAPPER_PIPE_BYTES = 512 * 1024
NOT_STARTED_SUFFIX = " before user code started"
_WRAPPER_PIPE_READ_CHUNK_BYTES = 64 * 1024

logger = logging.getLogger(__name__)


class SandboxExecutionCancelled(RuntimeError):
    def __init__(self, *, cleanup_confirmed: bool) -> None:
        super().__init__("python execution aborted by user cancellation")
        self.cleanup_confirmed = cleanup_confirmed


@dataclass(frozen=True)
class SandboxExecutionResult:
    work_dir: Path
    payload: dict[str, object]
    returncode: int
    # Windows only: programs the code started that were still running when the
    # call returned (closing the job ended them), and whether the job's memory
    # cap was reached. Both feed the model-facing sandbox note.
    ended_processes: int = 0
    memory_limit_reached: bool = False

    def cleanup(self) -> None:
        _remove_tree(self.work_dir)


@dataclass
class _PipeCapture:
    max_bytes: int
    data: bytearray
    total_bytes: int = 0

    @property
    def exceeded(self) -> bool:
        return self.total_bytes > self.max_bytes

    def append(self, chunk: bytes) -> None:
        self.total_bytes += len(chunk)
        remaining = max(0, self.max_bytes - len(self.data))
        if remaining:
            self.data.extend(chunk[:remaining])


def _kill_sandbox_tree(proc: subprocess.Popen[Any]) -> None:
    """Kill the sandboxed child and, on POSIX, everything it started.

    ``setsid`` in the preexec_fn makes the child a group leader, so its PGID
    equals its PID and one ``killpg`` reaches the grandchildren too. When
    ``setsid`` was unavailable there is no such group, and ``killpg`` would
    raise rather than kill anything -- so fall back to the direct kill this
    replaced, instead of silently killing nothing.
    """
    if os.name == "nt":
        proc.kill()
        return
    # Looked up rather than referenced: neither name exists on Windows, and
    # this module is type-checked there too.
    killpg = getattr(os, "killpg", None)
    sigkill = getattr(signal, "SIGKILL", None)
    try:
        if killpg is None or sigkill is None:
            raise OSError("process groups are unavailable on this platform")
        killpg(proc.pid, sigkill)
    except OSError:
        with suppress(OSError):
            proc.kill()


def _wait_for_wrapper_process(
    proc: subprocess.Popen,
    captures: tuple[_PipeCapture, _PipeCapture],
    *,
    timeout_seconds: int,
    abort_event: threading.Event | None = None,
) -> None:
    deadline = time.monotonic() + max(0.0, float(timeout_seconds))
    while proc.poll() is None:
        if abort_event is not None and abort_event.is_set():
            with suppress(OSError):
                _kill_sandbox_tree(proc)
            try:
                proc.wait(timeout=5.0)
            except subprocess.TimeoutExpired as error:
                raise SandboxExecutionCancelled(cleanup_confirmed=False) from error
            raise SandboxExecutionCancelled(cleanup_confirmed=True)
        if any(capture.exceeded for capture in captures):
            with suppress(OSError, subprocess.TimeoutExpired):
                _kill_sandbox_tree(proc)
                proc.wait(timeout=1.0)
            raise RuntimeError("python runtime wrapper output exceeded the byte limit")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise subprocess.TimeoutExpired(proc.args, timeout_seconds)
        try:
            proc.wait(timeout=min(0.05, remaining))
        except subprocess.TimeoutExpired:
            continue


def _capture_wrapper_output(
    proc: subprocess.Popen,
    *,
    timeout_seconds: int,
    abort_event: threading.Event | None = None,
) -> tuple[str, str]:
    stdout = getattr(proc, "stdout", None)
    stderr = getattr(proc, "stderr", None)
    if stdout is None or stderr is None:
        raise RuntimeError("python runtime wrapper pipes are unavailable")

    per_stream_limit = MAX_WRAPPER_PIPE_BYTES // 2
    captures = (
        _PipeCapture(per_stream_limit, bytearray()),
        _PipeCapture(MAX_WRAPPER_PIPE_BYTES - per_stream_limit, bytearray()),
    )

    def _reader(pipe, capture: _PipeCapture) -> None:
        try:
            while True:
                chunk = pipe.read(_WRAPPER_PIPE_READ_CHUNK_BYTES)
                if not chunk:
                    return
                if isinstance(chunk, str):
                    chunk = chunk.encode("utf-8", errors="replace")
                capture.append(chunk)
        except (OSError, ValueError):
            return

    readers = [
        threading.Thread(target=_reader, args=(stdout, captures[0]), daemon=True),
        threading.Thread(target=_reader, args=(stderr, captures[1]), daemon=True),
    ]
    for reader in readers:
        reader.start()
    _wait_for_wrapper_process(
        proc,
        captures,
        timeout_seconds=timeout_seconds,
        abort_event=abort_event,
    )
    for reader in readers:
        reader.join(timeout=1.0)
    if any(capture.exceeded for capture in captures):
        raise RuntimeError("python runtime wrapper output exceeded the byte limit")
    decoded = tuple(
        bytes(capture.data).decode("utf-8", errors="replace")
        for capture in captures
    )
    return decoded[0], decoded[1]


def _force_remove_readonly(func, path, _excinfo) -> None:
    os.chmod(path, stat.S_IWRITE)
    func(path)


def _remove_tree(path: Path) -> None:
    if path.exists():
        shutil.rmtree(path, onerror=_force_remove_readonly)


def _read_result_payload(
    result_path: Path,
    validate: Callable[[object], dict[str, object]] | None = None,
) -> dict[str, object]:
    try:
        initial_stat = result_path.lstat()
    except OSError as error:
        raise RuntimeError("python runtime result file is unavailable") from error
    if not stat.S_ISREG(initial_stat.st_mode) or result_path.is_symlink():
        raise RuntimeError("python runtime result is not a regular file")
    if initial_stat.st_size > MAX_RESULT_JSON_BYTES:
        raise RuntimeError("python runtime result exceeds the parent byte limit")
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(str(result_path), flags)
    except OSError as error:
        raise RuntimeError("python runtime result file could not be opened") from error
    try:
        opened_stat = os.fstat(fd)
        if (
            not stat.S_ISREG(opened_stat.st_mode)
            or (initial_stat.st_dev, initial_stat.st_ino)
            != (opened_stat.st_dev, opened_stat.st_ino)
        ):
            raise RuntimeError("python runtime result identity changed before read")
        chunks: list[bytes] = []
        total = 0
        while total <= MAX_RESULT_JSON_BYTES:
            chunk = os.read(fd, min(64 * 1024, MAX_RESULT_JSON_BYTES + 1 - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        if total > MAX_RESULT_JSON_BYTES:
            raise RuntimeError("python runtime result exceeds the parent byte limit")
    finally:
        os.close(fd)
    try:
        payload = json.loads(b"".join(chunks).decode("utf-8", errors="strict"))
    except (UnicodeDecodeError, ValueError, RecursionError) as error:
        raise RuntimeError("python runtime wrapper returned malformed JSON") from error
    return (validate or _validate_result_payload)(payload)


def _validate_result_payload(payload: object) -> dict[str, object]:
    if not isinstance(payload, dict):
        raise RuntimeError("python runtime wrapper returned an invalid payload")
    if payload.get("schema_version") != PYTHON_RESULT_SCHEMA_VERSION:
        raise RuntimeError("python runtime result schema is unsupported")
    expected_types = {
        "stdout": str,
        "stderr": str,
        "images": list,
        "tables": list,
    }
    if any(not isinstance(payload.get(key), expected) for key, expected in expected_types.items()):
        raise RuntimeError("python runtime wrapper returned an invalid payload")
    if not (payload.get("error") is None or isinstance(payload.get("error"), dict)):
        raise RuntimeError("python runtime wrapper returned an invalid error payload")
    if not (
        payload.get("last_expr_repr") is None
        or isinstance(payload.get("last_expr_repr"), str)
    ):
        raise RuntimeError("python runtime wrapper returned an invalid expression payload")
    return {str(key): value for key, value in payload.items()}


def _minimal_path(venv_python: Path, *, posix: bool) -> str:
    python_dir = str(venv_python.parent)
    if posix:
        return os.pathsep.join([python_dir, "/usr/local/bin", "/usr/bin", "/bin"])
    system_root = read_environment_value("SYSTEMROOT")
    segments = [python_dir]
    if system_root:
        segments.extend(
            [
                os.path.join(system_root, "System32"),
                system_root,
            ]
        )
    return os.pathsep.join(segment for segment in segments if segment)


def _matplotlib_config_dir(venv_python: Path) -> Path | None:
    """A runtime-owned matplotlib config/cache dir that outlives one run.

    Pointing ``MPLCONFIGDIR`` at the per-run scratch dir made matplotlib
    rebuild its font cache on every call. The runtime venv dir is ours and
    is replaced wholesale on a rebuild, which also drops a stale cache.
    """
    # ``<venv>/Scripts/python.exe`` or ``<venv>/bin/python``; the embeddable
    # runtime keeps ``python.exe`` at the venv dir itself.
    interpreter_dir = venv_python.parent
    venv_dir = (
        interpreter_dir.parent
        if interpreter_dir.name.lower() in {"scripts", "bin"}
        else interpreter_dir
    )
    config_dir = venv_dir / ".mplconfig"
    try:
        config_dir.mkdir(parents=True, exist_ok=True)
    except OSError:
        return None
    return config_dir


def _child_environment(
    venv_python: Path,
    work_dir: Path,
    working_directory: Path | None,
    *,
    posix: bool,
) -> dict[str, str]:
    mpl_config_dir = _matplotlib_config_dir(venv_python) or work_dir
    env = {
        "PATH": _minimal_path(venv_python, posix=posix),
        "TEMP": str(work_dir),
        "TMP": str(work_dir),
        "JENNY_OUTPUT_DIR": str(work_dir),
        "MPLCONFIGDIR": str(mpl_config_dir),
        "VIRTUAL_ENV": str(venv_python.parent.parent),
        # Bound native scientific worker pools within the sandbox memory budget.
        "OPENBLAS_NUM_THREADS": "1",
        "OMP_NUM_THREADS": "1",
        "MKL_NUM_THREADS": "1",
        "NUMEXPR_NUM_THREADS": "1",
    }
    if posix:
        env.update(
            HOME=str(work_dir),
            TMPDIR=str(work_dir),
            LANG="C.UTF-8",
            LC_ALL="C.UTF-8",
        )
    else:
        system_root = read_environment_value("SYSTEMROOT")
        env.update(
            SYSTEMROOT=system_root,
            # Matplotlib's Windows font discovery reads WINDIR directly.
            WINDIR=read_environment_value("WINDIR") or system_root,
            COMSPEC=read_environment_value("COMSPEC"),
        )
    if working_directory is not None:
        # Tell user code where the configured workspace is without passing
        # through the parent's broader environment.
        env["JENNY_WORKSPACE_ROOT"] = str(working_directory)
    return env


def create_scratch_dir() -> Path:
    """A fresh per-run scratch directory, the authority root when no workspace is bound."""
    return Path(tempfile.mkdtemp(prefix="jenny-pyexec-"))


def _refuse_before_launch(work_dir: Path | None, error: Exception) -> Exception:
    if work_dir is not None:
        _cleanup_failed_execution(None, work_dir, error)
    return error


def execute_sandboxed(  # noqa: PLR0913 - keyword-only sandbox inputs.
    *,
    code: str,
    venv_python: Path,
    timeout_seconds: int,
    memory_limit_mb: int,
    working_directory: Path,
    work_dir: Path | None = None,
    abort_event: threading.Event | None = None,
) -> SandboxExecutionResult:
    """Run ``code`` with ``working_directory`` as its explicit authority root.

    The root is the bound workspace or, in a chat with no project, the run's own
    scratch directory (``create_scratch_dir``, passed as both ``working_directory``
    and ``work_dir``). A passed ``work_dir`` is owned from here on: removed on any
    failure and by ``cleanup``. A null or missing root fails closed before launch
    (security review item 11): no run starts without bound authority.
    """
    if working_directory is None or not Path(working_directory).is_dir():
        raise _refuse_before_launch(work_dir, ToolExecutionFailure(
            code=CMP_TOOL_DISABLED,
            message="tools workspace root is not configured",
            retryable=False,
        ))
    if abort_event is not None and abort_event.is_set():
        raise _refuse_before_launch(work_dir, SandboxExecutionCancelled(cleanup_confirmed=True))
    work_dir = work_dir or create_scratch_dir()
    script_path = work_dir / "_script.py"
    result_path = work_dir / "_result.json"
    wrapper_path = Path(__file__).with_name("_exec_wrapper.py")
    script_path.write_text(code, encoding="utf-8")
    env = _child_environment(
        venv_python,
        work_dir,
        # JENNY_WORKSPACE_ROOT names a bound workspace only, never the scratch root.
        None if working_directory == work_dir else working_directory,
        posix=(os.name != "nt"),
    )
    return run_managed_child(
        track_start=True,
        script_args=[str(wrapper_path), str(script_path), str(result_path), str(work_dir)],
        venv_python=venv_python,
        env=env,
        launch_directory=working_directory,
        work_dir=work_dir,
        result_path=result_path,
        timeout_seconds=timeout_seconds,
        memory_limit_mb=memory_limit_mb,
        abort_event=abort_event,
    )


def run_managed_child(  # noqa: PLR0913 - keyword-only launch inputs.
    *,
    script_args: list[str],
    venv_python: Path,
    env: dict[str, str],
    launch_directory: Path,
    work_dir: Path,
    result_path: Path,
    timeout_seconds: int,
    memory_limit_mb: int,
    abort_event: threading.Event | None = None,
    validate_result: Callable[[object], dict[str, object]] | None = None,
    ledger_label: str = "python_sandbox",
    cpu_seconds: int | None = None,
    track_start: bool = False,
) -> SandboxExecutionResult:
    """Run one managed-runtime script under the sandbox limits and read its result file.

    The one launch path for ``python_execute`` and the dataset worker: the Job
    Object (or POSIX rlimits), the deadline, the abort event, the pipe byte
    cap and the owned-process ledger. ``work_dir`` is owned from here on:
    removed on any failure and by the result's ``cleanup``.
    """
    preexec_fn: Callable[[], None] | None = None
    if os.name != "nt":
        preexec_fn = _posix_preexec_fn(
            memory_limit_mb=memory_limit_mb,
            timeout_seconds=timeout_seconds,
            cpu_seconds=cpu_seconds,
        )
    creationflags = 0
    if os.name == "nt":
        creationflags = int(getattr(subprocess, "CREATE_SUSPENDED", 0x00000004))

    proc: subprocess.Popen[str] | None = None
    wrapper_stderr = ""
    ledger_ticket = None
    ledger_confirmed = False
    from sidecar.runtime import owned_process_tracking
    ticket: Path | None = None
    try:
        if track_start:
            # Positive evidence of a pre-exec fault, outside the child's output/temp tree.
            with tempfile.NamedTemporaryFile(prefix="jenny-before-", delete=False) as marker:
                ticket = Path(marker.name)
                nonce = os.urandom(32)
                marker.write(nonce)
            script_args = [script_args[0], str(ticket), *script_args[1:]]
        with JobObject(memory_limit_mb=memory_limit_mb, max_processes=5) as job:
            proc = subprocess.Popen(
                [*bootstrap_subprocess.managed_python_argv(venv_python), *script_args],
                cwd=str(launch_directory),
                env=env,
                # The sidecar's own stdin is the JSON-RPC pipe; user code
                # must never read from it.
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                preexec_fn=preexec_fn,
                creationflags=creationflags,
            )
            ledger_ticket = owned_process_tracking.record(proc.pid, ledger_label)
            job.assign(proc)
            job.resume(proc)
            _, wrapper_stderr = _capture_wrapper_output(
                proc,
                timeout_seconds=timeout_seconds,
                abort_event=abort_event,
            )
            # Read before the job closes: its close ends whatever is still running.
            ended_processes, memory_limit_reached = _job_limits_seen(job)
        # The root exited on its own (cancel, timeout and the byte limit all
        # raise above); the ledger entry is settled only if nothing it
        # started is still alive in its group.
        ledger_confirmed = _sandbox_tree_exited(proc)
        if not result_path.exists():
            before_start = False
            if ticket is not None:
                with suppress(OSError):
                    with ticket.open("rb") as marker_file:
                        before_start = marker_file.read(33) == nonce
            raise RuntimeError(
                "python runtime wrapper did not produce a result file"
                + (NOT_STARTED_SUFFIX if before_start else "")
                + (f": {wrapper_stderr.strip()}" if wrapper_stderr.strip() else "")
            )
        payload = _read_result_payload(result_path, validate_result)
        return SandboxExecutionResult(
            work_dir=work_dir,
            payload=payload,
            returncode=int(proc.returncode if proc is not None else 1),
            ended_processes=ended_processes,
            memory_limit_reached=memory_limit_reached,
        )
    except Exception as error:
        _cleanup_failed_execution(proc, work_dir, error)
        raise
    finally:
        if ticket is not None:
            with suppress(OSError):
                ticket.unlink(missing_ok=True)
        owned_process_tracking.settle(ledger_ticket, confirmed=ledger_confirmed)


def _job_limits_seen(job: object) -> tuple[int, bool]:
    """(programs still alive in the job, memory cap reached); (0, False) when unreadable."""
    try:
        active = getattr(job, "active_process_count", None)
        count = active() if callable(active) else None
        reached = getattr(job, "memory_limit_reached", None)
        return (max(0, int(count or 0)), bool(reached()) if callable(reached) else False)
    except Exception:  # noqa: BLE001 - best effort: the call already succeeded.
        return (0, False)


def _sandbox_tree_exited(proc: subprocess.Popen[str] | None) -> bool:
    """True when the root exited and, on POSIX, its process group is empty."""
    if proc is None or proc.poll() is None:
        return False
    killpg = getattr(os, "killpg", None)
    if os.name == "nt" or killpg is None:
        return True
    try:
        killpg(proc.pid, 0)
    except ProcessLookupError:
        return True
    except OSError:
        return False
    return False


def _cleanup_failed_execution(
    proc: subprocess.Popen[str] | None,
    work_dir: Path,
    error: Exception,
) -> None:
    """Kill, close and remove after a failure without replacing ``error``."""
    try:
        if proc is not None and proc.poll() is None:
            with suppress(OSError, subprocess.TimeoutExpired):
                _kill_sandbox_tree(proc)
                proc.wait(timeout=1.0)
    finally:
        if proc is not None:
            for pipe in (getattr(proc, "stdout", None), getattr(proc, "stderr", None)):
                if pipe is not None:
                    with suppress(OSError):
                        pipe.close()
        try:
            _remove_tree(work_dir)
        except OSError as cleanup_error:
            if isinstance(error, SandboxExecutionCancelled):
                error.cleanup_confirmed = False
            logger.warning(
                "Python runtime scratch cleanup failed after a failed execution.",
                extra={
                    "component": "ai.tools.python_runtime",
                    "event": "ai.tools.python_runtime.cleanup_degraded",
                    "status": "degraded",
                    "data": {"error_type": type(cleanup_error).__name__},
                },
            )
