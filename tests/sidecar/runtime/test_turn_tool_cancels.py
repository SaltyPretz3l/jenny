"""Tests for per-call foreground tool cancellation (row 259)."""

from __future__ import annotations

import logging
import threading
from types import SimpleNamespace

from sidecar.ai.mcp.transport_stdio_wake import (
    CANCEL_NOTIFICATION_METHOD,
    arm_tool_call_cancel,
    bind_active_tool_call_id,
)
from sidecar.runtime.multiplexer import TurnCancellationHandle
from sidecar.runtime.turn_tool_cancels import (
    PendingToolCallCancelRegistry,
    admit_tool_call_cancelled,
)


def test_registry_arm_cancel_and_pre_cancel() -> None:
    registry = PendingToolCallCancelRegistry()
    fired: list[str] = []

    remove = registry.arm("call_1", lambda: fired.append("call_1"))
    assert registry.cancel("call_1") is True
    assert fired == ["call_1"]
    remove()

    # Pre-cancel before arm fires immediately on arm.
    assert registry.cancel("call_2") is False
    registry.arm("call_2", lambda: fired.append("call_2"))
    assert fired == ["call_1", "call_2"]


def test_admit_tool_call_cancelled_does_not_cancel_turn() -> None:
    handle = TurnCancellationHandle(request_id="stream_1", session_id="sess_1")
    fired = threading.Event()
    handle.tool_call_cancels.arm("call_abc", fired.set)

    ok = admit_tool_call_cancelled(
        {"session_id": "sess_1", "tool_call_id": "call_abc", "request_id": "stream_1"},
        lambda sid: handle if sid == "sess_1" else None,
        logging.getLogger("test"),
    )

    assert ok is True
    assert fired.is_set() is True
    assert handle.cancelled is False


def test_admit_tool_call_cancelled_rejects_mismatched_request_id() -> None:
    handle = TurnCancellationHandle(request_id="stream_1", session_id="sess_1")
    fired = threading.Event()
    handle.tool_call_cancels.arm("call_abc", fired.set)

    ok = admit_tool_call_cancelled(
        {"session_id": "sess_1", "tool_call_id": "call_abc", "request_id": "stream_other"},
        lambda sid: handle if sid == "sess_1" else None,
        logging.getLogger("test"),
    )

    assert ok is False
    assert fired.is_set() is False


def test_arm_tool_call_cancel_writes_mcp_cancelled_notification() -> None:
    handle = TurnCancellationHandle(request_id="stream_1", session_id="sess_1")
    written: list[dict] = []
    done = threading.Event()

    class _FakeTransport:
        server_name = "builtin"
        _config = SimpleNamespace(cooperative_cancel=True)
        _request_lock = threading.Lock()
        _pending_lock = threading.Lock()
        _pending_responses = {42: object()}

        def _write_line(self, payload: dict, *, deadline: float) -> None:
            written.append(payload)
            done.set()

    transport = _FakeTransport()
    with bind_active_tool_call_id("call_xyz"):
        removers = arm_tool_call_cancel(transport, "tools/call", handle, 42)
    assert len(removers) == 1

    assert handle.tool_call_cancels.cancel("call_xyz") is True
    assert done.wait(timeout=2.0) is True
    assert written == [
        {
            "jsonrpc": "2.0",
            "method": CANCEL_NOTIFICATION_METHOD,
            "params": {"requestId": 42, "reason": "user_stopped_tool_call"},
        }
    ]
    assert handle.cancelled is False
    for remove in removers:
        remove()
