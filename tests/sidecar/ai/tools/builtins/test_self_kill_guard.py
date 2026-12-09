"""Refusing code or commands that would end Jenny's own processes (2026-12-06).

A model ran ``taskkill /F /IM python.exe`` from python_execute and ended Jenny's
sidecar mid-turn. The guard runs in the policy pre-filter, before any card.
"""

from __future__ import annotations

import pytest

from sidecar.ai.tools.builtins import self_kill_guard as guard

_SIDECAR_PID = 4242
_APP_PID = 1717


def _reason(tool: str, text: str) -> str | None:
    argument = {"python_execute": "code", "run_temp_script": "script"}.get(tool, "command")
    return guard.self_kill_reason(tool, {argument: text}, jenny_pids=(_SIDECAR_PID, _APP_PID))


@pytest.mark.parametrize(
    "code",
    [
        # The incident, verbatim.
        'import subprocess\nout = subprocess.run(["taskkill", "/F", "/IM", "python.exe"], '
        "capture_output=True, text=True)",
        "import os\nos.system('taskkill /f /im pythonw.exe /t')",
        'subprocess.run("taskkill /F /FI \\"IMAGENAME eq python.exe\\"", shell=True)',
        'subprocess.run(["taskkill", "/IM", "py*"])',
        'subprocess.run([r"C:\\Windows\\System32\\taskkill.exe", "/F", "/IM", "Electron.exe"])',
        'subprocess.run(["powershell", "-Command", "Stop-Process -Name python -Force"])',
        'subprocess.run(["powershell", "-c", "Get-Process python | Stop-Process"])',
        "subprocess.run(['wmic', 'process', 'where', \"name='python.exe'\", 'delete'])",
        "subprocess.run(['pkill', '-f', 'python'])",
        "subprocess.run(['killall', 'Jenny'])",
        "import psutil\nfor p in psutil.process_iter(['name']):\n"
        "    if p.info['name'] == 'python.exe':\n        p.kill()",
        "import os, signal\nos.kill(os.getppid(), signal.SIGTERM)",
        "import psutil\npsutil.Process().parent().terminate()",
        f"import os\nos.kill({_SIDECAR_PID}, 9)",
        f"subprocess.run(['taskkill', '/T', '/F', '/PID', '{_APP_PID}'])",
    ],
)
def test_python_execute_code_that_would_end_jenny_is_refused(code: str) -> None:
    reason = _reason("python_execute", code)
    assert reason is not None
    assert "Jenny" in reason
    assert str(_SIDECAR_PID) in reason


@pytest.mark.parametrize(
    ("tool", "text"),
    [
        ("run_command", "taskkill /F /IM python.exe"),
        ("run_command", "Stop-Process -Name electron,pythonw"),
        ("terminal_run", "kill -Name python"),
        ("monitor", "pkill python3"),
        ("run_temp_script", "Get-Process -Name py* | Stop-Process -Force"),
    ],
)
def test_shell_tools_that_would_end_jenny_are_refused(tool: str, text: str) -> None:
    assert _reason(tool, text) is not None


@pytest.mark.parametrize(
    ("tool", "text"),
    [
        # Ending another program, by name or by its own PID, is the owner's call (card).
        ("python_execute", 'subprocess.run(["taskkill", "/F", "/IM", "gtr.exe"])'),
        ("run_command", "taskkill /F /PID 9876"),
        ("run_command", "Stop-Process -Name chrome"),
        ("run_command", "pkill -f llama-server"),
        # Starting Python, or ending a child this code started, is not ending Jenny.
        ("python_execute", "p = subprocess.Popen(['python.exe', 'x.py'])\np.kill()"),
        ("python_execute", "print(os.getppid())"),
        ("python_execute", f"print('{_SIDECAR_PID} python.exe')"),
        ("run_command", "Get-Process python"),
        ("run_command", 'tasklist /FI "IMAGENAME eq python.exe"'),
    ],
)
def test_calls_that_do_not_end_jenny_pass(tool: str, text: str) -> None:
    assert _reason(tool, text) is None


def test_other_tools_and_missing_or_odd_arguments_pass() -> None:
    assert guard.self_kill_reason("read_file", {"command": "taskkill /IM python.exe"}) is None
    assert guard.self_kill_reason("python_execute", {}) is None
    assert guard.self_kill_reason("python_execute", {"code": 42}) is None
    assert guard.self_kill_reason("run_command", {"command": "   "}) is None


def test_the_reason_fits_the_policy_reason_cap_whole() -> None:
    # policy._MAX_POLICY_REASON_CHARS is 240; a cut reason loses its advice.
    reason = guard.self_kill_reason(
        "run_command",
        {"command": "Get-Process python | Stop-Process"},
        jenny_pids=(4_194_304, 4_194_303),
    )
    assert reason is not None
    assert len(reason) <= 240
    assert reason.endswith("ask the owner.")


def test_default_pids_are_this_process_and_its_parent() -> None:
    import os

    reason = guard.self_kill_reason("run_command", {"command": f"taskkill /F /PID {os.getpid()}"})
    assert reason is not None
    assert str(os.getpid()) in reason
