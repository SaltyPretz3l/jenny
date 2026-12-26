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
    waiting = threading.Event()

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
                on_output_chunk=lambda chunk: waiting.set() if "workspace_busy_waiting" in str(chunk) else None,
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
        assert waiting.wait(timeout=5), "no queue notice while the sibling held the workspace"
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


def test_workspace_commands_queue_with_edits_without_using_waiter_threads(tmp_path: Path) -> None:
    from types import SimpleNamespace

    from sidecar.ai.mcp.builtin_request_scope import TRUSTED_EXECUTION_CONTEXT_KEY
    from sidecar.ai.mcp.builtin_server_io import (
        MutationQueue,
        needs_workspace_mutation_lock,
    )
    from sidecar.ai.tools.workspace import WorkspaceGuard

    root_a = tmp_path / "proj_a"
    root_b = tmp_path / "proj_b"
    scratch = tmp_path / "general-scratch" / "chat1"
    for folder in (root_a, root_b, scratch):
        folder.mkdir(parents=True)

    # JB-189 / JB-200: verify lock exemptions and read-only run_command bypass.
    guard_a = WorkspaceGuard(str(root_a))
    for exempt in (
        "python_execute", "todo_write", "stop_background_job",
        "browser", "computer", "verify", "monitor", "ask_user", "memory",
    ):
        assert needs_workspace_mutation_lock(exempt, guard_a, side_effecting=True) is False, exempt
    for serial in ("write_file", "edit_file", "delete_file", "move_file", "create_artifact", "run_temp_script"):
        assert needs_workspace_mutation_lock(serial, guard_a, side_effecting=True) is True, serial
    assert needs_workspace_mutation_lock(
        "run_command", guard_a, side_effecting=True, arguments={"command": "git status"},
    ) is False
    assert needs_workspace_mutation_lock(
        "run_command", guard_a, side_effecting=True, arguments={"command": "npm test"},
    ) is True

    # JB-185 / JB-189: exercise production key path (root_path & general_scratch_root with WorkspaceGuard(None)).
    scheduled = []
    completed = []
    waiting = []
    cancelled_ids = []
    executor = SimpleNamespace(submit=lambda fn, arg: scheduled.append((fn, arg)))
    queue = MutationQueue(
        executor,
        lambda item: completed.append(item["id"]),
        on_waiting=lambda request_id, _tool: waiting.append(request_id),
        on_cancelled=lambda item: cancelled_ids.append(item["id"]),
    )
    tools = {
        name: SimpleNamespace(name=name, side_effecting=True)
        for name in ("run_command", "run_temp_script", "edit_file", "python_execute")
    }
    legacy = WorkspaceGuard(None)
    ctx_a = {TRUSTED_EXECUTION_CONTEXT_KEY: {"root_path": str(root_a)}}
    ctx_b = {TRUSTED_EXECUTION_CONTEXT_KEY: {"root_path": str(root_b)}}
    ctx_scratch = {TRUSTED_EXECUTION_CONTEXT_KEY: {"root_path": None, "general_scratch_root": str(scratch)}}

    # Mutating run_command + edit_file on root_a share one drain; read-only run_command bypasses it.
    queue.submit({"id": "a-cmd", "params": {"name": "run_command", "arguments": {**ctx_a, "command": "npm test"}}}, tools, legacy)
    queue.submit({"id": "a-edit-1", "params": {"name": "edit_file", "arguments": dict(ctx_a)}}, tools, legacy)
    queue.submit({"id": "a-edit-cancel", "params": {"name": "edit_file", "arguments": dict(ctx_a)}}, tools, legacy)
    queue.submit({"id": "a-readonly", "params": {"name": "run_command", "arguments": {**ctx_a, "command": "git status"}}}, tools, legacy)
    queue.submit({"id": "b-edit", "params": {"name": "edit_file", "arguments": dict(ctx_b)}}, tools, legacy)
    queue.submit({"id": "scratch-1", "params": {"name": "edit_file", "arguments": dict(ctx_scratch)}}, tools, legacy)
    queue.submit({"id": "scratch-2", "params": {"name": "edit_file", "arguments": dict(ctx_scratch)}}, tools, legacy)
    queue.submit({"id": "py", "params": {"name": "python_execute", "arguments": dict(ctx_a)}}, tools, legacy)

    assert waiting == ["a-edit-1", "a-edit-cancel", "scratch-2"]
    # JB-185: cancel a queued item before the drain reaches it.
    assert queue.cancel_request("a-edit-cancel") is True
    assert queue.cancel_request("nonexistent") is False

    # Expected scheduled submissions: drain(root_a), dispatch(a-readonly), drain(root_b),
    # drain(scratch), dispatch(py), on_cancelled(a-edit-cancel) -> 6 items.
    assert len(scheduled) == 6
    for fn, arg in scheduled:
        fn(arg)
    assert cancelled_ids == ["a-edit-cancel"]
    assert "a-edit-cancel" not in completed
    assert completed.index("a-cmd") < completed.index("a-edit-1")
    assert completed.index("scratch-1") < completed.index("scratch-2")
    assert set(completed) == {"a-cmd", "a-edit-1", "a-readonly", "b-edit", "scratch-1", "scratch-2", "py"}


def _queue_tools_and_context(tmp_path: Path) -> tuple[Any, dict[str, Any], Any, dict[str, Any]]:
    from types import SimpleNamespace

    from sidecar.ai.mcp.builtin_request_scope import TRUSTED_EXECUTION_CONTEXT_KEY
    from sidecar.ai.tools.workspace import WorkspaceGuard

    root = tmp_path / "proj"
    root.mkdir()
    tools = {"edit_file": SimpleNamespace(name="edit_file", side_effecting=True)}
    return (
        tools,
        {TRUSTED_EXECUTION_CONTEXT_KEY: {"root_path": str(root)}},
        WorkspaceGuard(None),
        {},
    )


def test_jb223_queued_mutation_expires_with_busy_error_after_wait_limit(tmp_path: Path) -> None:
    from types import SimpleNamespace

    from sidecar.ai.mcp.builtin_server_io import (
        WORKSPACE_WAIT_LIMIT_SECONDS,
        MutationQueue,
    )

    assert WORKSPACE_WAIT_LIMIT_SECONDS == 120.0
    tools, ctx, legacy, _ = _queue_tools_and_context(tmp_path)
    scheduled: list[Any] = []
    completed: list[str] = []
    expired: list[str] = []
    expired_event = threading.Event()

    def on_expired(item: dict[str, Any]) -> None:
        expired.append(item["id"])
        expired_event.set()

    queue = MutationQueue(
        SimpleNamespace(submit=lambda fn, arg: scheduled.append((fn, arg))),
        lambda item: completed.append(item["id"]),
        on_expired=on_expired,
        wait_limit_seconds=0.05,
    )
    queue.submit({"id": "first", "params": {"name": "edit_file", "arguments": dict(ctx)}}, tools, legacy)
    queue.submit({"id": "second", "params": {"name": "edit_file", "arguments": dict(ctx)}}, tools, legacy)
    # The first drain never started (the workspace is busy); the second must not wait forever.
    assert expired_event.wait(timeout=5.0)
    assert expired == ["second"]
    for fn, arg in scheduled:
        fn(arg)
    assert completed == ["first"]
    assert queue.pending == {}


def test_jb223_queue_drain_cancels_expiry_timers_for_items_it_reaches(tmp_path: Path) -> None:
    from types import SimpleNamespace

    from sidecar.ai.mcp.builtin_server_io import MutationQueue

    tools, ctx, legacy, _ = _queue_tools_and_context(tmp_path)
    scheduled: list[Any] = []
    expired: list[str] = []
    queue = MutationQueue(
        SimpleNamespace(submit=lambda fn, arg: scheduled.append((fn, arg))),
        lambda _item: None,
        on_expired=lambda item: expired.append(item["id"]),
        wait_limit_seconds=0.3,
    )
    for name in ("a", "b", "c"):
        queue.submit({"id": name, "params": {"name": "edit_file", "arguments": dict(ctx)}}, tools, legacy)
    for fn, arg in scheduled:
        fn(arg)
    time.sleep(0.5)
    assert expired == []
    assert queue.timers == {}


def test_jb223_busy_error_and_waiting_notice_are_structured(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json

    from sidecar.ai.mcp import builtin_server_protocol as protocol

    lines: list[str] = []
    monkeypatch.setattr(protocol, "write_protocol_line", lines.append)
    protocol._report_wait("req-1", "edit_file")
    notification = json.loads(lines[0])
    assert notification["method"] == protocol.OUTPUT_CHUNK_NOTIFICATION_METHOD
    partial = notification["params"]["partial"]
    assert partial.startswith(protocol.PROGRESS_NOTICE_PREFIX)
    notice = json.loads(partial[len(protocol.PROGRESS_NOTICE_PREFIX):])
    assert notice == {
        "code": "workspace_busy_waiting",
        "params": {"tool": "edit_file", "waited_seconds": 0, "limit_seconds": 120},
    }
    assert "Waiting for another" not in partial

    response = protocol.queued_busy_response({"id": "req-2"})
    data = response["error"]["data"]
    assert response["id"] == "req-2"
    assert data["code"] == "CMP-TOOL-0008"
    assert data["retryable"] is True
    assert data["completion_status"] == "not_started"
    assert data["reason"] == "workspace_busy_timeout"
