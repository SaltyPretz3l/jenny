"""Focused failure-redaction regressions for the Python runtime tool."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

from sidecar.ai.error_codes import CMP_TOOL_PYTHON_EXECUTION_FAILED
from sidecar.ai.tools.builtins.python_runtime import tool
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace import WorkspaceGuard


def test_python_execute_unexpected_failure_redacts_configured_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    private_path = tmp_path / "private" / "missing-wheelhouse"

    def fail_runtime(_config: object, **_kwargs: object) -> Path:
        raise RuntimeError(f"Configured python runtime wheelhouse not found: {private_path}")

    monkeypatch.setattr(tool.sys, "platform", "win32")
    monkeypatch.setattr(
        tool,
        "_PYTHON_RUNTIME_CONFIG",
        {"tools_python_runtime_wheelhouse_dir": str(private_path)},
    )
    monkeypatch.setattr(tool, "ensure_runtime_venv", fail_runtime)

    with pytest.raises(ToolExecutionFailure) as exc_info:
        tool.python_execute_tool({"code": "print(1)"}, WorkspaceGuard(str(tmp_path)))

    assert exc_info.value.code == CMP_TOOL_PYTHON_EXECUTION_FAILED
    assert str(private_path) not in exc_info.value.message
    assert exc_info.value.error_type == "RuntimeError"
    # The detail field reaches the model and the transcript exactly like
    # the message does; redaction that stops at the message is no redaction.
    details = exc_info.value.to_error_data()
    assert str(private_path) not in details.get("error_message", "")
    assert "[redacted:path]" in details.get("error_message", "")


def test_bootstrap_lock_timeout_between_phases_is_redacted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A failure raised outside every telemetry phase still gets redacted.

    The lock wait raises a bare TimeoutError naming the lock path; nothing has
    stamped a bootstrap_error_message on it, so the sink must do the work.
    """
    lock_path = tmp_path / "private" / ".bootstrap.lock"

    def fail_runtime(_config: object, **_kwargs: object) -> Path:
        raise TimeoutError(f"Timed out waiting for python runtime bootstrap lock: {lock_path}")

    monkeypatch.setattr(tool.sys, "platform", "win32")
    monkeypatch.setattr(tool, "_PYTHON_RUNTIME_CONFIG", {})
    monkeypatch.setattr(tool, "ensure_runtime_venv", fail_runtime)

    with pytest.raises(ToolExecutionFailure) as exc_info:
        tool.python_execute_tool({"code": "print(1)"}, WorkspaceGuard(str(tmp_path)))

    details = exc_info.value.to_error_data()
    assert str(lock_path) not in details["error_message"]
    assert str(tmp_path) not in exc_info.value.message
    assert details["error_type"] == "TimeoutError"


def test_bootstrap_timeout_reports_the_phase_that_ran_out_of_time(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A pip timeout is the likeliest bootstrap failure; it must not be reported
    as a bare "bootstrap" timeout when the phase context already knows more."""
    private = tmp_path / "private" / "wheelhouse"

    def fail_runtime(_config: object, **_kwargs: object) -> Path:
        error = subprocess.TimeoutExpired(cmd=["python", "-m", "pip"], timeout=120)
        error.failed_phase = "install_finished"  # type: ignore[attr-defined]
        error.bootstrap_error_message = (  # type: ignore[attr-defined]
            "TimeoutExpired: pip timed out; stderr tail: [redacted:path]"
        )
        error.phase_timings_json = '{"install_finished": 120000.0}'  # type: ignore[attr-defined]
        error.stderr = f"looking in {private}"  # type: ignore[attr-defined]
        raise error

    monkeypatch.setattr(tool.sys, "platform", "win32")
    monkeypatch.setattr(tool, "_PYTHON_RUNTIME_CONFIG", {})
    monkeypatch.setattr(tool, "ensure_runtime_venv", fail_runtime)

    with pytest.raises(ToolExecutionFailure) as exc_info:
        tool.python_execute_tool({"code": "print(1)"}, WorkspaceGuard(str(tmp_path)))

    details = exc_info.value.to_error_data()
    assert details["failed_phase"] == "install_finished"
    assert details["failure_class"] == "limit_exceeded"
    assert details["phase_timings_json"] == '{"install_finished": 120000.0}'
    assert "package installation" in exc_info.value.message
    assert str(private) not in details["error_message"]


# ---- the sandbox note: programs ended at the call's end, the memory cap (2026-12-06) ----


class _SandboxSeen:
    def __init__(self, ended: int = 0, reached: bool = False) -> None:
        self.ended_processes = ended
        self.memory_limit_reached = reached


def test_sandbox_note_names_programs_ended_when_the_call_returned() -> None:
    payload: dict[str, object] = {"stdout": "launched\n"}
    tool.attach_sandbox_note(payload, _SandboxSeen(ended=1), memory_limit_mb=512)
    note = str(payload[tool.SANDBOX_NOTE_KEY])
    assert note.startswith("1 program(s) this code started were still running")
    assert "computer tool's open" in note
    assert "memory cap" not in note


def test_sandbox_note_names_the_memory_cap_with_its_size() -> None:
    payload: dict[str, object] = {}
    tool.attach_sandbox_note(payload, _SandboxSeen(reached=True), memory_limit_mb=512)
    note = str(payload[tool.SANDBOX_NOTE_KEY])
    assert "memory cap (512 MB" in note
    assert "not from the computer running out of memory" in note


def test_sandbox_note_on_the_cap_says_where_to_start_a_program_and_not_to_end_processes() -> None:
    # 2026-12-06: told only "the cap", a model ran `taskkill /F /IM python.exe` and ended
    # Jenny's own sidecar. The cap line must name the way out and close that one.
    payload: dict[str, object] = {"stderr": "memory allocation of 3670016 bytes failed\n"}
    tool.attach_sandbox_note(payload, _SandboxSeen(), memory_limit_mb=512)
    note = str(payload[tool.SANDBOX_NOTE_KEY])
    assert "computer tool's open" in note
    assert "Ending other processes frees none of it" in note
    assert "python.exe" in note


def test_sandbox_note_gives_the_way_out_once_when_both_lines_apply() -> None:
    payload: dict[str, object] = {}
    tool.attach_sandbox_note(payload, _SandboxSeen(ended=1, reached=True), memory_limit_mb=512)
    note = str(payload[tool.SANDBOX_NOTE_KEY])
    assert note.count("computer tool's open") == 1
    assert "memory cap (512 MB" in note


def test_sandbox_note_names_the_cap_when_the_output_shows_a_failed_allocation() -> None:
    # One allocation bigger than what is left fails at once, the peak far below the cap.
    for stderr in ("memory allocation of 3670016 bytes failed\n", "Traceback ...\nMemoryError\n"):
        payload: dict[str, object] = {"stdout": "", "stderr": stderr}
        tool.attach_sandbox_note(payload, _SandboxSeen(), memory_limit_mb=512)
        assert "memory cap (512 MB" in str(payload[tool.SANDBOX_NOTE_KEY])


def test_sandbox_note_is_absent_when_nothing_happened() -> None:
    payload: dict[str, object] = {"stdout": "1\n"}
    tool.attach_sandbox_note(payload, _SandboxSeen(), memory_limit_mb=512)
    tool.attach_sandbox_note(payload, object(), memory_limit_mb=512)
    assert tool.SANDBOX_NOTE_KEY not in payload


def test_job_limits_seen_reads_the_job_and_fails_quiet() -> None:
    from sidecar.ai.tools.builtins.python_runtime import sandbox

    class _Job:
        def active_process_count(self) -> int:
            return 2

        def memory_limit_reached(self) -> bool:
            return True

    class _Broken:
        def active_process_count(self) -> int:
            raise OSError("closed")

    assert sandbox._job_limits_seen(_Job()) == (2, True)
    assert sandbox._job_limits_seen(object()) == (0, False), "a fake job without the queries"
    assert sandbox._job_limits_seen(_Broken()) == (0, False)


windows_only = pytest.mark.skipif(not sys.platform.startswith("win"), reason="Windows Job Object")


@windows_only
def test_job_object_counts_a_child_still_running_and_closing_ends_it() -> None:
    from sidecar.ai.tools.builtins.python_runtime.job_object import JobObject

    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    try:
        with JobObject(memory_limit_mb=None, max_processes=5) as job:
            job.assign(child)
            assert job.active_process_count() >= 1  # a venv launcher may add the real interpreter
            assert job.memory_limit_reached() is False, "no cap: never reached"
        # Closing the job ends the child long before its 30 s sleep (the exit code is the job's, 0).
        child.wait(timeout=10)
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=10)


@windows_only
def test_job_object_reports_the_memory_cap_reached_after_a_failed_allocation() -> None:
    from sidecar.ai.tools.builtins.python_runtime.job_object import JobObject

    code = (
        "import sys, time\n"
        "chunks = []\n"
        "try:\n"
        "    while True: chunks.append(bytearray(4 * 1024 * 1024))\n"
        "except MemoryError:\n"
        "    chunks.clear(); sys.exit(3)\n"
    )
    child = subprocess.Popen(
        [sys.executable, "-c", code],
        creationflags=getattr(subprocess, "CREATE_SUSPENDED", 0x4),
    )
    try:
        with JobObject(memory_limit_mb=96, max_processes=5) as job:
            job.assign(child)
            job.resume(child)
            assert child.wait(timeout=30) == 3, "the child ran into the cap"
            assert job.memory_limit_reached() is True
            assert job.active_process_count() == 0
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=10)
