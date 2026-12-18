"""Concurrent tools/call execution and per-call slot isolation in builtin_server.

# new-test-file: dedicated regression suite for concurrent multi-session builtin
# tool dispatch, per-call cancellation/wake/output-chunk isolation, and
# StdioMCPTransport out-of-band response routing without lock starvation.
"""

from __future__ import annotations

import sys
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from sidecar.ai.config_models import MCPServerConfig
from sidecar.ai.mcp.transport_stdio import StdioMCPTransport
from sidecar.ai.tools.builtins import cancellation, output_chunk_slot

_READY_WAIT_SECONDS = 15.0
_FAST_TOOL_BUDGET_SECONDS = 10.0

_SLEEPER_SCRIPT = """\
import pathlib, time
pathlib.Path("started.flag").write_text("ready", encoding="utf-8")
time.sleep(60)
"""


class _CancelHandle:
    def __init__(self) -> None:
        self._event = threading.Event()
        self._listeners: list[Any] = []

    @property
    def cancelled(self) -> bool:
        return self._event.is_set()

    def cancel(self) -> None:
        self._event.set()
        for listener in list(self._listeners):
            listener()

    def add_cancel_listener(self, listener: Any) -> Any:
        self._listeners.append(listener)
        if self._event.is_set():
            listener()
        return lambda: self._listeners.remove(listener) if listener in self._listeners else None


def _builtin_transport(workspace_root: Path) -> StdioMCPTransport:
    config = MCPServerConfig(
        name="jenny_local_tools",
        transport="stdio",
        command=sys.executable,
        args=(
            "-m",
            "sidecar.ai.mcp.builtin_server",
            "--workspace-root",
            str(workspace_root),
            "--shell-enabled",
            "1",
        ),
        cooperative_cancel=True,
        memory_limit_mb=None,
        max_processes=16,
    )
    return StdioMCPTransport(config, request_timeout_seconds=30.0)


def test_cancellation_and_wake_slots_are_isolated_per_concurrent_call() -> None:
    both_registered = threading.Barrier(2)
    proceed_check = threading.Event()
    checked_call_2 = threading.Event()
    release_call_2 = threading.Event()
    results: dict[str, Any] = {}

    def worker(req_id: int, release: threading.Event | None) -> None:
        abort_ev = cancellation.begin_tool_call(req_id)
        try:
            wake_ev = cancellation.current_wake_event()
            assert abort_ev is cancellation.current_abort_event()
            assert wake_ev is not None
            both_registered.wait(timeout=5.0)
            assert proceed_check.wait(timeout=5.0)
            results[f"abort_{req_id}"] = abort_ev.is_set()
            results[f"wake_{req_id}"] = wake_ev.is_set()
            if release is not None:
                checked_call_2.set()
                assert release.wait(timeout=5.0)
                results[f"abort_after_{req_id}"] = abort_ev.is_set()
        finally:
            cancellation.end_tool_call(req_id)

    t1 = threading.Thread(target=worker, args=(101, None), daemon=True)
    t2 = threading.Thread(target=worker, args=(102, release_call_2), daemon=True)
    t1.start()
    t2.start()

    # Wait until both workers have registered their slots.
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        if cancellation.cancel_request(101):
            break
        time.sleep(0.01)
    else:
        pytest.fail("call 101 never registered")

    assert cancellation.wake_request(102) is True
    proceed_check.set()
    t1.join(timeout=5.0)
    assert not t1.is_alive()
    assert checked_call_2.wait(timeout=5.0)

    # Ending call 101 must not disturb call 102's active slot.
    assert cancellation.cancel_request(102) is True
    release_call_2.set()
    t2.join(timeout=5.0)
    assert not t2.is_alive()

    assert results == {
        "abort_101": True,
        "wake_101": False,
        "abort_102": False,
        "wake_102": True,
        "abort_after_102": True,
    }


def test_output_chunk_slot_is_isolated_per_concurrent_call() -> None:
    both_bound = threading.Barrier(2)
    first_ended = threading.Event()
    observed: dict[str, list[dict[str, object]]] = {"a": [], "b": []}

    def worker(tag: str, wait_for_first_end: bool) -> None:
        output_chunk_slot.begin_tool_call(observed[tag].append)
        try:
            both_bound.wait(timeout=5.0)
            if wait_for_first_end:
                assert first_ended.wait(timeout=5.0)
            writer = output_chunk_slot.current_writer()
            assert writer is not None
            writer({"tag": tag})
        finally:
            output_chunk_slot.end_tool_call()
            if not wait_for_first_end:
                first_ended.set()

    t1 = threading.Thread(target=worker, args=("a", False), daemon=True)
    t2 = threading.Thread(target=worker, args=("b", True), daemon=True)
    t1.start()
    t2.start()
    t1.join(timeout=5.0)
    t2.join(timeout=5.0)

    assert observed == {"a": [{"tag": "a"}], "b": [{"tag": "b"}]}


def test_builtin_server_executes_tools_concurrently_without_head_of_line_blocking(
    tmp_path: Path,
) -> None:
    (tmp_path / "sleeper.py").write_text(_SLEEPER_SCRIPT, encoding="utf-8")
    (tmp_path / "hello.txt").write_text("concurrent-read-ok\n", encoding="utf-8")

    transport = _builtin_transport(tmp_path)
    slow_cancel = _CancelHandle()
    slow_outcome: dict[str, Any] = {}

    def run_slow() -> None:
        try:
            slow_outcome["result"] = transport.call_tool(
                "run_command",
                {"command": f'"{sys.executable}" sleeper.py', "timeout_seconds": 60},
                timeout_seconds=60.0,
                cancel_handle=slow_cancel,
            )
        except Exception as error:  # noqa: BLE001
            slow_outcome["error"] = error

    try:
        # Warm up initialize before launching concurrent calls.
        transport.list_tools()

        slow_thread = threading.Thread(target=run_slow, daemon=True)
        slow_thread.start()

        flag = tmp_path / "started.flag"
        deadline = time.monotonic() + _READY_WAIT_SECONDS
        while time.monotonic() < deadline and not flag.exists():
            time.sleep(0.05)
        assert flag.exists(), "slow run_command never started"

        # While run_command is blocked inside builtin_server, read_file must
        # execute concurrently and return immediately via the same transport.
        t0 = time.monotonic()
        read_result = transport.call_tool(
            "read_file",
            {"path": "hello.txt"},
            timeout_seconds=_FAST_TOOL_BUDGET_SECONDS,
        )
        elapsed = time.monotonic() - t0
        assert elapsed < _FAST_TOOL_BUDGET_SECONDS
        assert "concurrent-read-ok" in str(read_result)

        # Now cancel the slow call and verify clean teardown.
        slow_cancel.cancel()
        slow_thread.join(timeout=15.0)
        assert not slow_thread.is_alive()
    finally:
        slow_cancel.cancel()
        transport.close()


def test_cancelling_one_concurrent_call_does_not_abort_sibling_call(
    tmp_path: Path,
) -> None:
    (tmp_path / "sleeper.py").write_text(_SLEEPER_SCRIPT, encoding="utf-8")
    (tmp_path / "sibling.py").write_text(
        'import time\ntime.sleep(0.4)\nprint("sibling-ok")\n',
        encoding="utf-8",
    )

    transport = _builtin_transport(tmp_path)
    slow_cancel = _CancelHandle()
    sibling_outcome: dict[str, Any] = {}

    def run_slow() -> None:
        try:
            transport.call_tool(
                "run_command",
                {"command": f'"{sys.executable}" sleeper.py', "timeout_seconds": 60},
                timeout_seconds=60.0,
                cancel_handle=slow_cancel,
            )
        except Exception:  # noqa: BLE001
            pass

    def run_sibling() -> None:
        try:
            sibling_outcome["result"] = transport.call_tool(
                "run_command",
                {"command": f'"{sys.executable}" sibling.py', "timeout_seconds": 20},
                timeout_seconds=20.0,
            )
        except Exception as error:  # noqa: BLE001
            sibling_outcome["error"] = error

    try:
        transport.list_tools()

        slow_thread = threading.Thread(target=run_slow, daemon=True)
        slow_thread.start()

        flag = tmp_path / "started.flag"
        deadline = time.monotonic() + _READY_WAIT_SECONDS
        while time.monotonic() < deadline and not flag.exists():
            time.sleep(0.05)
        assert flag.exists(), "slow run_command never started"

        sibling_thread = threading.Thread(target=run_sibling, daemon=True)
        sibling_thread.start()
        time.sleep(0.1)
        slow_cancel.cancel()

        sibling_thread.join(timeout=15.0)
        slow_thread.join(timeout=15.0)
        assert not sibling_thread.is_alive()
        assert not slow_thread.is_alive()
        assert "error" not in sibling_outcome
        assert "sibling-ok" in str(sibling_outcome.get("result"))
    finally:
        slow_cancel.cancel()
        transport.close()
