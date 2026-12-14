"""Subprocess spawn, bounded pipe capture, and process-tree teardown for Codex CLI."""

from __future__ import annotations

import json
import logging
import os
import signal
import subprocess
import threading
import time
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any, BinaryIO, Callable, Sequence, cast

from sidecar.ai.engines.codex_cli_transport import (
    _TOOL_EVENT_REJECTION_MESSAGE,
    _cli_tool_event_marker,
    _jsonl_event_counts,
)
from sidecar.ai.engines.http_utils import (
    raise_if_cancelled as _raise_if_cancelled_shared,
)
from sidecar.ai.engines.http_utils import register_cancel_callback
from sidecar.ai.utils.coercion import positive_int
from sidecar.runtime.process_containment import (
    log_containment_degraded,
    posix_process_group_exists,
)
from sidecar.runtime.process_job import WindowsJobObject
from sidecar.runtime.worker_payload import build_background_env as build_child_env

_MAX_CODEX_OUTPUT_BYTES = 16 * 1024 * 1024
_PIPE_READ_CHUNK_BYTES = 64 * 1024
_PROCESS_POLL_INTERVAL_SECONDS = 0.05
# The tripwire holds a whole unterminated record up to the stdout capture
# limit, so a large tool event still parses when its newline arrives. A longer
# record has already exceeded that capture, and the session fails closed on it.
_MAX_TRIPWIRE_LINE_BYTES = _MAX_CODEX_OUTPUT_BYTES // 2
_WINDOWS_TEARDOWN_JOIN_SECONDS = 7.0
_POSIX_GROUP_GRACE_SECONDS = 0.5

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class CodexCliProcessResult:
    exit_code: int
    stdout: str = ""
    stderr: str = ""


RunProcess = Callable[..., CodexCliProcessResult]


@dataclass
class _BoundedPipeCapture:
    max_bytes: int
    data: bytearray
    total_bytes: int = 0
    exceeded: bool = False

    @classmethod
    def create(cls, max_bytes: int) -> _BoundedPipeCapture:
        return cls(max_bytes=positive_int(max_bytes, default=1), data=bytearray())

    def append(self, chunk: bytes) -> None:
        self.total_bytes += len(chunk)
        remaining = max(0, self.max_bytes - len(self.data))
        if remaining:
            self.data.extend(chunk[:remaining])
        if self.total_bytes > self.max_bytes:
            self.exceeded = True


@dataclass
class _ToolEventTripwire:
    """Kill switch for CLI-owned tool events, armed while the process runs.

    The stdout reader sets ``tripped`` as bytes arrive; ``_CodexProcessSession._wait``
    polls it and terminates the process tree so a detected CLI-owned tool event
    cannot continue.

    Deliberately reuses ``_cli_tool_event_marker``: one vocabulary decides what
    a tool event is, whether it is caught in flight or on the parsed output.
    """

    pending: bytearray
    tripped: bool = False
    marker: str = ""

    @classmethod
    def create(cls) -> _ToolEventTripwire:
        return cls(pending=bytearray())

    def feed(self, chunk: bytes) -> None:
        if self.tripped:
            return
        start = len(self.pending)
        self.pending.extend(chunk)
        while True:
            index = self.pending.find(b"\n", start)
            if index < 0:
                break
            line = bytes(self.pending[:index])
            del self.pending[: index + 1]
            start = 0
            self._inspect(line)
            if self.tripped:
                return
        if len(self.pending) > _MAX_TRIPWIRE_LINE_BYTES:
            del self.pending[:-_MAX_TRIPWIRE_LINE_BYTES]

    def _inspect(self, line: bytes) -> None:
        text = line.decode("utf-8", errors="replace").strip()
        if not text:
            return
        try:
            event = json.loads(text)
        except json.JSONDecodeError:
            return
        if not isinstance(event, dict):
            return
        marker = _cli_tool_event_marker(event)
        if marker:
            self.tripped = True
            self.marker = marker


class _CodexProcessSession:
    def __init__(
        self,
        process: subprocess.Popen[bytes],
        job_object: WindowsJobObject | None,
        *,
        input_text: str,
        cancel_handle: Any,
    ) -> None:
        self.process = process
        self.job_object = job_object
        self.input_text = input_text
        self.cancel_handle = cancel_handle
        per_stream_limit = _MAX_CODEX_OUTPUT_BYTES // 2
        self.stdout_capture = _BoundedPipeCapture.create(per_stream_limit)
        self.stderr_capture = _BoundedPipeCapture.create(
            _MAX_CODEX_OUTPUT_BYTES - per_stream_limit
        )
        self.tool_event_tripwire = _ToolEventTripwire.create()
        self.readers: list[threading.Thread] = []
        self.writer: threading.Thread | None = None

    def run(self, timeout_seconds: float) -> CodexCliProcessResult:
        process = self.process
        if process.stdout is None or process.stderr is None or process.stdin is None:
            raise RuntimeError("Codex CLI process pipes are unavailable")
        unregister_cancel = _register_process_cancel_callback(
            self.cancel_handle,
            self.terminate,
        )
        try:
            _raise_if_cancelled(self.cancel_handle)
            self.readers = [
                _start_pipe_reader(
                    cast(BinaryIO, process.stdout),
                    self.stdout_capture,
                    "stdout",
                    tripwire=self.tool_event_tripwire,
                ),
                _start_pipe_reader(
                    cast(BinaryIO, process.stderr),
                    self.stderr_capture,
                    "stderr",
                ),
            ]
            self.writer = _start_stdin_writer(
                cast(BinaryIO, process.stdin),
                self.input_text.encode("utf-8"),
            )
            self._wait(timeout_seconds)
            self._join_io(timeout=1.0)
            self._raise_if_output_exceeded()
            # Also checked here, not only in the poll loop: a process that
            # exits faster than one poll interval never reaches the loop body.
            self._raise_if_tool_event()
            _raise_if_cancelled(self.cancel_handle)
            return CodexCliProcessResult(
                exit_code=int(process.returncode if process.returncode is not None else 1),
                stdout=bytes(self.stdout_capture.data).decode("utf-8", errors="replace"),
                stderr=bytes(self.stderr_capture.data).decode("utf-8", errors="replace"),
            )
        finally:
            unregister_cancel()

    def terminate(self) -> None:
        # Runs as the turn's cancel callback on the dispatch loop: never wait.
        _terminate_codex_tree(self.process, self.job_object, wait=False)

    def close(self) -> None:
        if self.job_object is not None:
            self.job_object.close()
        for pipe in (self.process.stdin, self.process.stdout, self.process.stderr):
            if pipe is not None:
                try:
                    pipe.close()
                except OSError:
                    pass
        self._join_io(timeout=0.2)

    def _wait(self, timeout_seconds: float) -> None:
        started = time.monotonic()
        deadline = started + max(0.0, float(timeout_seconds))
        while self.process.poll() is None:
            try:
                _raise_if_cancelled(self.cancel_handle)
            except Exception:
                self._log_interrupted("cancelled", time.monotonic() - started)
                self.terminate()
                raise
            self._raise_if_output_exceeded(terminate=True)
            self._raise_if_tool_event(terminate=True)
            if time.monotonic() >= deadline:
                self._log_interrupted("request_timeout", time.monotonic() - started)
                self.terminate()
                raise RuntimeError("Codex CLI request timed out")
            time.sleep(_PROCESS_POLL_INTERVAL_SECONDS)

    def _log_interrupted(self, reason: str, elapsed_seconds: float) -> None:
        # The CLI streams no text, so what it had emitted when a turn was cut
        # short is the only evidence of where it stalled. Kinds and counts only.
        stdout = bytes(self.stdout_capture.data).decode("utf-8", errors="replace")
        logger.info(
            "Codex CLI turn interrupted (%s) after %.0fs",
            reason,
            elapsed_seconds,
            extra={
                "event": "ai.engines.codex_cli.interrupted",
                "reason": reason,
                "elapsed_seconds": round(elapsed_seconds, 1),
                "event_counts": _jsonl_event_counts(stdout),
            },
        )

    def _raise_if_output_exceeded(self, *, terminate: bool = False) -> None:
        if not (self.stdout_capture.exceeded or self.stderr_capture.exceeded):
            return
        if terminate:
            self.terminate()
        logger.warning(
            "Codex CLI output exceeded its bounded transport contract.",
            extra={
                "event": "ai.engines.codex_cli.output_bounded",
                "stdout_bytes": self.stdout_capture.total_bytes,
                "stderr_bytes": self.stderr_capture.total_bytes,
                "max_output_bytes": _MAX_CODEX_OUTPUT_BYTES,
            },
        )
        raise RuntimeError("Codex CLI output exceeded the byte limit")

    def _raise_if_tool_event(self, *, terminate: bool = False) -> None:
        if not self.tool_event_tripwire.tripped:
            return
        if terminate:
            self.terminate()
        logger.warning(
            "Codex CLI emitted a CLI-owned tool event; the subprocess was killed.",
            extra={
                "event": "ai.engines.codex_cli.tool_event_rejected",
                "marker": self.tool_event_tripwire.marker,
                "terminated": bool(terminate),
            },
        )
        raise RuntimeError(_TOOL_EVENT_REJECTION_MESSAGE)

    def _join_io(self, *, timeout: float) -> None:
        for thread in self.readers:
            thread.join(timeout=timeout)
        if self.writer is not None:
            self.writer.join(timeout=timeout)


def _spawn_codex_process(
    command: str,
    args: Sequence[str],
    *,
    cwd: Path,
) -> tuple[subprocess.Popen[bytes], WindowsJobObject | None]:
    creationflags = 0
    start_new_session = False
    if os.name == "nt":
        creationflags = int(getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))
    else:
        start_new_session = True
    # Explicit env, never the inherited one. Without this the CLI receives
    # whatever credentials the developer/CI shell happened to export --
    # OPENAI_API_KEY, GH_TOKEN, AWS_*, HF_TOKEN, proxy creds -- to a vendor
    # binary Jenny only wants as a ChatGPT-authenticated model transport.
    # build_child_env is the sidecar's existing allowlist baseline (PATH, HOME/
    # USERPROFILE/APPDATA so `codex` can still find its own auth.json, plus
    # JENNY_*/LC_*), reused rather than reimplemented here.
    process = subprocess.Popen(
        [command, *args],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=cwd,
        env=build_child_env(),
        text=False,
        bufsize=0,
        creationflags=creationflags,
        start_new_session=start_new_session,
    )
    job_object: WindowsJobObject | None = None
    try:
        job_object = WindowsJobObject() if os.name == "nt" else None
        if job_object is not None:
            job_object.assign_pid(int(process.pid))
            # The assign return code is not proof of membership; only the
            # kernel's IsProcessInJob is. A refused probe must not disable
            # codex, so a miss fails open with a warning and leaves the
            # taskkill backstop to cover teardown.
            if not job_object.contains_pid(int(process.pid)):
                log_containment_degraded(
                    task_key="codex-cli",
                    stage="verify",
                    reason=f"containment could not be confirmed for pid {process.pid}",
                )
    except Exception:
        if job_object is not None:
            job_object.close()
        _terminate_codex_tree(process, None)
        try:
            process.wait(timeout=1.0)
        except (OSError, subprocess.TimeoutExpired):
            pass
        raise
    return process, job_object


def _run_codex_process(  # noqa: PLR0913 - injected transport contract.
    *,
    command: str,
    args: Sequence[str],
    input_text: str,
    cwd: Path,
    timeout_seconds: float,
    cancel_handle: Any = None,
) -> CodexCliProcessResult:
    session: _CodexProcessSession | None = None
    try:
        process, job_object = _spawn_codex_process(command, args, cwd=cwd)
        session = _CodexProcessSession(
            process,
            job_object,
            input_text=input_text,
            cancel_handle=cancel_handle,
        )
        return session.run(timeout_seconds)
    except OSError as exc:
        if session is not None:
            session.terminate()
        raise RuntimeError(f"Codex CLI failed to start: {type(exc).__name__}") from exc
    finally:
        if session is not None:
            session.close()


def _register_process_cancel_callback(
    cancel_handle: Any,
    terminate: Callable[[], None],
) -> Callable[[], None]:
    return register_cancel_callback(cancel_handle, terminate)


def _raise_if_cancelled(cancel_handle: Any) -> None:
    _raise_if_cancelled_shared(
        cancel_handle,
        make_error=lambda: RuntimeError("Codex CLI request cancelled"),
    )


def _start_pipe_reader(
    pipe: BinaryIO,
    capture: _BoundedPipeCapture,
    stream_name: str,
    *,
    tripwire: _ToolEventTripwire | None = None,
) -> threading.Thread:
    def _read() -> None:
        try:
            while True:
                chunk = pipe.read(_PIPE_READ_CHUNK_BYTES)
                if not chunk:
                    return
                capture.append(chunk)
                if tripwire is not None:
                    tripwire.feed(chunk)
        except (OSError, ValueError):
            return

    thread = threading.Thread(
        target=_read,
        daemon=True,
        name=f"codex-cli-{stream_name}",
    )
    thread.start()
    return thread


def _start_stdin_writer(pipe: BinaryIO, payload: bytes) -> threading.Thread:
    def _write() -> None:
        try:
            view = memoryview(payload)
            while view:
                written = pipe.write(view)
                if written is None:
                    written = len(view)
                if written <= 0:
                    return
                view = view[written:]
            pipe.flush()
        except (BrokenPipeError, OSError, ValueError):
            pass
        finally:
            try:
                pipe.close()
            except OSError:
                pass

    thread = threading.Thread(target=_write, daemon=True, name="codex-cli-stdin")
    thread.start()
    return thread


def _terminate_codex_tree(
    process: subprocess.Popen[bytes],
    job_object: WindowsJobObject | None,
    *,
    wait: bool = True,
) -> threading.Thread | None:
    """Tear down the codex process tree.

    On Windows the whole teardown runs on a daemon thread: ``taskkill /T /F``
    first (it walks live parent links, so the root must still be alive), then
    the job close, then the direct kill. The turn's cancel callback invokes
    this on the sidecar's single dispatch loop while the multiplexer lock is
    held, and a blocking ``taskkill`` there stalls every other RPC for its
    whole bounded duration -- the stall class 9c42c6cc closed. ``wait`` joins
    the thread (bounded) for callers that need the process gone before they
    continue; the cancel path passes ``wait=False``.
    """
    if os.name == "nt":
        thread = threading.Thread(
            target=_terminate_codex_tree_windows,
            args=(process, job_object),
            daemon=True,
            name="codex-cli-teardown",
        )
        thread.start()
        if wait:
            thread.join(timeout=_WINDOWS_TEARDOWN_JOIN_SECONDS)
        return thread
    if hasattr(os, "killpg"):
        try:
            os.killpg(int(process.pid), signal.SIGTERM)
        except OSError:
            pass
    grace_deadline = time.monotonic() + _POSIX_GROUP_GRACE_SECONDS
    _finish_codex_termination(process)
    if wait:
        _kill_surviving_codex_group(int(process.pid), grace_deadline)
        return None
    # The cancel callback runs under the dispatch lock: the grace wait for a
    # surviving group member escalates off-thread (Astra w2b R3).
    thread = threading.Thread(
        target=_kill_surviving_codex_group,
        args=(int(process.pid), grace_deadline),
        daemon=True,
        name="codex-cli-group-escalation",
    )
    thread.start()
    return thread


def _kill_surviving_codex_group(group_id: int, deadline: float) -> None:
    # Independent of the root: a SIGTERM-resistant member outlives a root that
    # exits cleanly, and the root's own wait never escalates for it.
    while hasattr(os, "killpg") and posix_process_group_exists(group_id):
        if time.monotonic() >= deadline:
            with suppress(OSError):
                os.killpg(group_id, getattr(signal, "SIGKILL", signal.SIGTERM))
            return
        time.sleep(_PROCESS_POLL_INTERVAL_SECONDS)


def _terminate_codex_tree_windows(
    process: subprocess.Popen[bytes],
    job_object: WindowsJobObject | None,
) -> None:
    if process.poll() is None:
        # Only while the root is still live, so a reused pid is never the target.
        with suppress(OSError, subprocess.SubprocessError):
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(process.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
                check=False,
            )
    if job_object is not None:
        job_object.close()
    _finish_codex_termination(process)


def _finish_codex_termination(process: subprocess.Popen[bytes]) -> None:
    if process.poll() is not None:
        return
    try:
        process.terminate()
    except OSError:
        pass
    try:
        process.wait(timeout=0.5)
    except subprocess.TimeoutExpired:
        if os.name != "nt" and hasattr(os, "killpg"):
            try:
                os.killpg(
                    int(process.pid),
                    getattr(signal, "SIGKILL", signal.SIGTERM),
                )
            except (OSError, ProcessLookupError):
                pass
        try:
            process.kill()
            process.wait(timeout=0.5)
        except (OSError, subprocess.TimeoutExpired):
            pass
