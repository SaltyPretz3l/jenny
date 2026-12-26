"""A re-initialize runs on the lifecycle worker; the dispatch loop stays live (C5).

Drives the real ``server.main()`` loop and a real multiplexer fed from a queue.
The dispatcher seam (``server.runtime_process_message``) is stubbed so an
``initialize`` reaches a stub container whose ``configure`` blocks on an event.
"""

from __future__ import annotations

import json
import queue
import threading
import time
from types import SimpleNamespace
from typing import Any

import pytest

from sidecar import server
from sidecar.ai.engines.load_cancel import bound_load_cancel_handle
from sidecar.protocol import CHAT_SEND_METHOD, MODELS_RESIDENT_METHOD, MODELS_UNLOAD_METHOD
from sidecar.runtime.inference_admission import bound_auxiliary_cancel_handle
from sidecar.runtime.multiplexer import StdioTransportMultiplexer
from sidecar.runtime.outcomes import ProcessOutcome

INLINE_METHOD = "session.example_inline"


class _StubContainer:
    def __init__(self, events: list[tuple[Any, ...]]) -> None:
        self.stack = SimpleNamespace(config=SimpleNamespace(feature_flags={}))
        self._second_generations = SimpleNamespace(published_stack=self.stack)
        self.events = events
        self.calls: list[dict[str, Any]] = []
        self.gates: dict[str, threading.Event] = {}
        self.entered: dict[str, threading.Event] = {}

    def gate(self, label: str) -> threading.Event:
        self.entered[label] = threading.Event()
        self.gates[label] = threading.Event()
        return self.gates[label]

    def configure(self, params: dict[str, Any]) -> Any:
        label = str(params.get("label"))
        handle = bound_load_cancel_handle()
        self.calls.append({
            "label": label,
            "thread": threading.current_thread().name,
            "handle": handle,
            "aux_handle": bound_auxiliary_cancel_handle(),
        })
        self.events.append(("configure_start", label))
        self.entered.setdefault(label, threading.Event()).set()
        gate = self.gates.get(label)
        try:
            if gate is not None:
                while not gate.wait(0.02):
                    if handle is not None:
                        handle.raise_if_cancelled()
            if label == "explode":
                raise RuntimeError("configure boom")
            if label == "late" and handle is not None:
                handle.cancel(reason="sidecar_cancel")  # lands after the stack was published
        finally:
            self.events.append(("configure_end", label))
        return SimpleNamespace()

    def close(self) -> None:
        return None


class _Harness:
    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.incoming: queue.Queue[dict[str, Any]] = queue.Queue()
        self.stop = threading.Event()
        self.written: list[dict[str, Any]] = []
        self.events: list[tuple[Any, ...]] = []
        self._cond = threading.Condition()
        self.container = _StubContainer(self.events)
        self.main_thread: threading.Thread | None = None

        def make_multiplexer(**kwargs: Any) -> StdioTransportMultiplexer:
            self.events.append(("multiplexer_created",))
            return StdioTransportMultiplexer(**kwargs)

        def start_chat_worker(*, message: dict[str, Any], transport: Any, **_kw: Any) -> bool:
            self.events.append(("dispatch", CHAT_SEND_METHOD, message["id"]))
            transport.send_control({"jsonrpc": "2.0", "id": message["id"], "result": {}})
            return True

        monkeypatch.setattr(server, "configure_logging", lambda: None)
        monkeypatch.setattr(server, "emit_startup_audit_mark", lambda *_a, **_k: None)
        monkeypatch.setattr(server, "start_parent_death_watchdog", lambda **_k: None)
        monkeypatch.setattr(server, "shutdown_sidecar_logging", lambda **_k: None)
        monkeypatch.setattr(server, "read_message", self._read)
        monkeypatch.setattr(server, "write_message", self._write)
        monkeypatch.setattr(server, "write_message_body", self._write_body)
        monkeypatch.setattr(server, "_BRAIN_CONTAINER", self.container)
        monkeypatch.setattr(server, "_SUBPROCESS_MANAGER", SimpleNamespace(
            close=lambda **_k: SimpleNamespace(
                drained=True, child_count=0, reservation_count=0,
                unreaped_count=0, manager_count=1,
            )
        ))
        monkeypatch.setattr(server, "runtime_process_message", self._dispatch)
        monkeypatch.setattr(server, "StdioTransportMultiplexer", make_multiplexer)
        monkeypatch.setattr(server, "_start_chat_send_worker_if_allowed", start_chat_worker)

    # -- transport -------------------------------------------------------
    def _read(self) -> dict[str, Any]:
        while True:
            try:
                return self.incoming.get(timeout=0.02)
            except queue.Empty:
                if self.stop.is_set():
                    raise EOFError("test input closed") from None

    def _write(self, message: dict[str, Any]) -> None:
        with self._cond:
            self.written.append(message)
            self._cond.notify_all()

    def _write_body(self, body: bytes) -> None:
        self._write(json.loads(body.decode("utf-8")))

    # -- stub dispatcher -------------------------------------------------
    def _dispatch(self, message: dict[str, Any], initialized: bool, **_kw: Any) -> ProcessOutcome:
        method = message.get("method")
        message_id = message.get("id")
        params = message.get("params") or {}
        if method == "initialize":
            if params.get("label") == "explode":
                self.container.configure(params)  # escapes: a runner bug, not a failed init
            try:
                self.container.configure(params)
            except Exception:  # noqa: BLE001 -- mirrors _handle_initialize's failed re-init
                return ProcessOutcome(initialized, False, {
                    "jsonrpc": "2.0", "id": message_id,
                    "error": {"code": -32603, "message": "initialize failed"},
                }, [])
            return ProcessOutcome(
                True, False, {"jsonrpc": "2.0", "id": message_id, "result": {"ok": True}}, []
            )
        if method == "shutdown":
            return ProcessOutcome(
                initialized, True, {"jsonrpc": "2.0", "id": message_id, "result": {}}, []
            )
        self.events.append(("dispatch", method, message_id))
        return ProcessOutcome(
            initialized, False,
            {"jsonrpc": "2.0", "id": message_id, "result": {"method": method}}, [],
        )

    # -- driving ---------------------------------------------------------
    def start(self) -> None:
        self.main_thread = threading.Thread(target=server.main, name="test-sidecar-main", daemon=True)
        self.main_thread.start()
        self.send_initialize(1, "boot")
        assert self.wait_for_id(1)["result"] == {"ok": True}

    def send(self, message_id: Any, method: str, params: dict[str, Any] | None = None) -> None:
        frame: dict[str, Any] = {"jsonrpc": "2.0", "method": method, "params": params or {}}
        if message_id is not None:
            frame["id"] = message_id
        self.incoming.put(frame)

    def send_initialize(self, message_id: int, label: str) -> None:
        self.send(message_id, "initialize", {"label": label})

    def send_cancel(self, target_id: Any) -> None:
        self.send(None, "$/cancelRequest", {"id": target_id})

    def responses_for(self, message_id: Any) -> list[dict[str, Any]]:
        with self._cond:
            return [item for item in self.written if item.get("id") == message_id]

    def wait_for_id(self, message_id: Any, timeout: float = 3.0) -> dict[str, Any]:
        with self._cond:
            found = self._cond.wait_for(
                lambda: any(item.get("id") == message_id for item in self.written),
                timeout=timeout,
            )
            assert found, f"no response for id {message_id}: {self.written}"
            return next(item for item in self.written if item.get("id") == message_id)

    def shutdown(self, message_id: int = 999, timeout: float = 6.0) -> float:
        for gate in self.container.gates.values():
            gate.set()
        started = time.monotonic()
        self.send(message_id, "shutdown")
        self.stop.set()
        assert self.main_thread is not None
        self.main_thread.join(timeout=timeout)
        assert not self.main_thread.is_alive(), "main loop did not exit"
        return time.monotonic() - started

    def close(self) -> None:
        for gate in self.container.gates.values():
            gate.set()
        self.stop.set()
        if self.main_thread is not None and self.main_thread.is_alive():
            self.send(998, "shutdown")
            self.main_thread.join(timeout=6.0)


@pytest.fixture
def harness(monkeypatch: pytest.MonkeyPatch):
    instance = _Harness(monkeypatch)
    try:
        yield instance
    finally:
        instance.close()


def _assert_cancelled(response: dict[str, Any]) -> None:
    assert response["error"]["code"] == -32000
    assert response["error"]["message"] == "auxiliary request cancelled"
    assert response["error"]["data"]["reason"] == "auxiliary_cancelled"


def test_a_non_inference_auxiliary_request_is_answered_during_a_blocked_reinitialize(
    harness: _Harness,
) -> None:
    harness.container.gate("switch")
    harness.start()
    harness.send_initialize(2, "switch")
    assert harness.container.entered["switch"].wait(2.0)

    harness.send(3, MODELS_RESIDENT_METHOD)
    assert harness.wait_for_id(3, timeout=1.5)["result"] == {"method": MODELS_RESIDENT_METHOD}
    assert harness.responses_for(2) == []

    harness.container.gates["switch"].set()
    assert harness.wait_for_id(2)["result"] == {"ok": True}
    harness.shutdown()


def test_an_unload_during_an_initialize_runs_after_it_and_does_not_cancel_it(harness: _Harness) -> None:
    harness.container.gate("switch")
    harness.start()
    harness.send_initialize(2, "switch")
    assert harness.container.entered["switch"].wait(2.0)

    harness.send(3, MODELS_UNLOAD_METHOD)
    time.sleep(0.2)
    assert harness.responses_for(3) == []
    assert harness.container.calls[1]["handle"].cancelled is False
    harness.container.gates["switch"].set()
    assert harness.wait_for_id(2)["result"] == {"ok": True}
    assert harness.wait_for_id(3)["result"] == {"method": MODELS_UNLOAD_METHOD}
    order = [event for event in harness.events
             if event in {("configure_end", "switch"), ("dispatch", MODELS_UNLOAD_METHOD, 3)}]
    assert order == [("configure_end", "switch"), ("dispatch", MODELS_UNLOAD_METHOD, 3)]
    harness.shutdown()


def test_cancel_request_cancels_the_bound_load_handle_and_answers_once(
    harness: _Harness,
) -> None:
    harness.container.gate("switch")
    harness.start()
    harness.send_initialize(2, "switch")
    assert harness.container.entered["switch"].wait(2.0)

    harness.send_cancel(2)
    _assert_cancelled(harness.wait_for_id(2))
    switch_call = harness.container.calls[1]
    assert switch_call["handle"] is not None
    assert switch_call["handle"].cancelled is True
    # The same handle reaches the auxiliary binding the inference admission reads.
    assert switch_call["aux_handle"] is switch_call["handle"]

    # An id that matches nothing is ignored, and the worker serves the next initialize.
    harness.send_cancel(12345)
    harness.send_initialize(5, "again")
    assert harness.wait_for_id(5)["result"] == {"ok": True}
    assert len(harness.responses_for(2)) == 1
    assert harness.container.calls[2]["thread"] == switch_call["thread"]
    harness.shutdown()


def test_a_cancel_after_the_load_succeeded_is_answered_with_the_success(
    harness: _Harness,
) -> None:
    harness.start()
    harness.send_initialize(2, "late")

    # Configure published the new stack, so the load stands and Electron must be told so.
    assert harness.wait_for_id(2)["result"] == {"ok": True}
    assert harness.container.calls[1]["handle"].cancelled is True
    harness.send_initialize(3, "next")
    assert harness.wait_for_id(3)["result"] == {"ok": True}
    assert len(harness.responses_for(2)) == 1
    harness.shutdown()


def test_deferred_requests_dispatch_after_the_initialize_in_arrival_order(
    harness: _Harness,
) -> None:
    harness.container.gate("switch")
    harness.start()
    harness.send_initialize(2, "switch")
    assert harness.container.entered["switch"].wait(2.0)

    harness.send(3, CHAT_SEND_METHOD, {"request_id": "chat_1"})
    harness.send(4, INLINE_METHOD)
    harness.send(5, MODELS_RESIDENT_METHOD)
    assert harness.wait_for_id(5, timeout=1.5)
    time.sleep(0.2)
    assert not [event for event in harness.events if event[0] == "dispatch"
                and event[1] != MODELS_RESIDENT_METHOD]

    harness.container.gates["switch"].set()
    assert harness.wait_for_id(3)
    assert harness.wait_for_id(4)["result"] == {"method": INLINE_METHOD}
    order = [event for event in harness.events
             if event in {("configure_end", "switch"), ("dispatch", CHAT_SEND_METHOD, 3),
                          ("dispatch", INLINE_METHOD, 4)}]
    assert order == [
        ("configure_end", "switch"),
        ("dispatch", CHAT_SEND_METHOD, 3),
        ("dispatch", INLINE_METHOD, 4),
    ]
    harness.shutdown()


def test_a_second_initialize_queues_behind_the_first_and_a_queued_one_can_be_dropped(
    harness: _Harness,
) -> None:
    harness.container.gate("switch")
    harness.start()
    harness.send_initialize(2, "switch")
    assert harness.container.entered["switch"].wait(2.0)
    harness.send_initialize(3, "dropped")
    harness.send_initialize(4, "third")
    time.sleep(0.2)
    assert [call["label"] for call in harness.container.calls] == ["boot", "switch"]

    harness.send_cancel(3)
    _assert_cancelled(harness.wait_for_id(3))
    harness.container.gates["switch"].set()
    assert harness.wait_for_id(2)["result"] == {"ok": True}
    assert harness.wait_for_id(4)["result"] == {"ok": True}
    assert [call["label"] for call in harness.container.calls] == ["boot", "switch", "third"]
    assert harness.events.index(("configure_end", "switch")) < harness.events.index(
        ("configure_start", "third")
    )
    assert len(harness.responses_for(3)) == 1
    harness.shutdown()


def test_shutdown_cancels_a_blocked_initialize_and_the_loop_exits(harness: _Harness) -> None:
    harness.container.gate("switch")
    harness.start()
    harness.send_initialize(2, "switch")
    assert harness.container.entered["switch"].wait(2.0)
    harness.send_initialize(3, "queued")
    harness.send(4, INLINE_METHOD)
    time.sleep(0.1)

    started = time.monotonic()
    harness.send(9, "shutdown")
    harness.stop.set()
    assert harness.main_thread is not None
    harness.main_thread.join(timeout=4.0)
    assert not harness.main_thread.is_alive()
    assert time.monotonic() - started < 4.0
    assert harness.container.calls[1]["handle"].cancelled is True
    assert harness.wait_for_id(9)["result"] == {}
    # Nothing for the cancelled, queued or deferred requests after the acknowledgement.
    ack_index = harness.written.index(harness.responses_for(9)[0])
    assert all(item.get("id") not in {2, 3, 4} for item in harness.written[ack_index + 1:])
    assert [call["label"] for call in harness.container.calls] == ["boot", "switch"]
    assert ("dispatch", INLINE_METHOD, 4) not in harness.events


def test_the_first_initialize_stays_inline_and_later_ones_use_the_worker(
    harness: _Harness,
) -> None:
    harness.start()
    harness.send_initialize(2, "switch")
    assert harness.wait_for_id(2)["result"] == {"ok": True}
    boot, switch = harness.container.calls
    assert boot["thread"] == "test-sidecar-main"
    assert boot["handle"] is None
    assert harness.events.index(("configure_end", "boot")) < harness.events.index(
        ("multiplexer_created",)
    )
    assert switch["thread"] != "test-sidecar-main"
    assert switch["handle"] is not None
    harness.shutdown()


def test_a_runner_error_answers_internal_error_and_the_worker_survives(
    harness: _Harness,
) -> None:
    harness.start()
    harness.send_initialize(2, "explode")
    response = harness.wait_for_id(2)
    assert response["error"] == {"code": -32603, "message": "internal error: RuntimeError"}
    harness.send_initialize(3, "after")
    assert harness.wait_for_id(3)["result"] == {"ok": True}
    harness.send(4, INLINE_METHOD)
    assert harness.wait_for_id(4)["result"] == {"method": INLINE_METHOD}
    assert harness.container.calls[-1]["thread"] == harness.container.calls[1]["thread"]
    harness.shutdown()


def test_f15_memory_and_harness_pass_through_during_blocked_initialize_while_fence_methods_defer(
    harness: _Harness,
) -> None:
    from sidecar.protocol import (
        HARNESS_INSPECT_METHOD,
        MEMORY_APPLY_METHOD,
        MEMORY_POLICY_EPOCH_METHOD,
        MEMORY_STATUS_METHOD,
        MEMORY_UPDATE_METHOD,
    )
    from sidecar.runtime.server_lifecycle_worker import PASS_THROUGH_METHODS

    assert MEMORY_STATUS_METHOD in PASS_THROUGH_METHODS
    assert MEMORY_UPDATE_METHOD in PASS_THROUGH_METHODS
    assert HARNESS_INSPECT_METHOD in PASS_THROUGH_METHODS
    assert MEMORY_POLICY_EPOCH_METHOD not in PASS_THROUGH_METHODS
    assert MEMORY_APPLY_METHOD not in PASS_THROUGH_METHODS

    harness.container.gate("warmup")
    harness.start()
    harness.send_initialize(2, "warmup")
    assert harness.container.entered["warmup"].wait(2.0)

    harness.send(3, MEMORY_STATUS_METHOD)
    harness.send(4, MEMORY_UPDATE_METHOD)
    harness.send(5, HARNESS_INSPECT_METHOD)
    harness.send(6, MEMORY_POLICY_EPOCH_METHOD)
    harness.send(7, MEMORY_APPLY_METHOD)

    assert harness.wait_for_id(3, timeout=1.5)["result"] == {"method": MEMORY_STATUS_METHOD}
    assert harness.wait_for_id(4, timeout=1.5)["result"] == {"method": MEMORY_UPDATE_METHOD}
    assert harness.wait_for_id(5, timeout=1.5)["result"] == {"method": HARNESS_INSPECT_METHOD}
    time.sleep(0.15)
    assert harness.responses_for(2) == []
    assert harness.responses_for(6) == []
    assert harness.responses_for(7) == []

    harness.container.gates["warmup"].set()
    assert harness.wait_for_id(2)["result"] == {"ok": True}
    assert harness.wait_for_id(6)["result"] == {"method": MEMORY_POLICY_EPOCH_METHOD}
    assert harness.wait_for_id(7)["result"] == {"method": MEMORY_APPLY_METHOD}
    harness.shutdown()


def test_jb078_fatal_read_error_does_not_reply_with_previous_message_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from sidecar import server

    calls = [0]
    written: list[dict[str, object]] = []

    def _read_message() -> dict[str, object]:
        calls[0] += 1
        if calls[0] == 1:
            return {"jsonrpc": "2.0", "id": 101, "method": "health.ping", "params": {}}
        raise RuntimeError("boom reading next frame")

    monkeypatch.setattr(server, "read_message", _read_message)
    monkeypatch.setattr(server, "write_message", written.append)
    monkeypatch.setattr(server, "configure_logging", lambda: None)
    monkeypatch.setattr(server, "shutdown_sidecar_logging", lambda: None)
    monkeypatch.setattr(server, "start_parent_death_watchdog", lambda **_kw: None)
    monkeypatch.setattr(server, "capture_exception", lambda _err: None)

    server.main()

    id_101_responses = [msg for msg in written if msg.get("id") == 101]
    assert len(id_101_responses) == 1
    assert "error" not in id_101_responses[0] or id_101_responses[0]["error"]["code"] != -32603


def test_a_slow_load_of_the_second_slot_holds_back_only_requests_for_that_slot(
    harness: _Harness,
) -> None:
    second = {"stack_slot": "second"}
    harness.container.gate("cloud")
    harness.start()
    harness.send(2, "initialize", {"label": "cloud", **second})
    assert harness.container.entered["cloud"].wait(2.0)
    harness.send(3, CHAT_SEND_METHOD, {"request_id": "beside", **second})
    harness.send(4, CHAT_SEND_METHOD, {"request_id": "local"})
    assert harness.wait_for_id(4, timeout=1.5), "a turn on the first stack starts during the load"
    assert not harness.responses_for(3)
    harness.container.gates["cloud"].set()
    assert harness.wait_for_id(3)
    harness.shutdown()


def test_a_request_deferred_by_one_load_does_not_wait_for_the_other_slots_load(
    harness: _Harness,
) -> None:
    harness.container.gate("local")
    harness.container.gate("cloud")
    harness.start()
    harness.send_initialize(2, "local")
    assert harness.container.entered["local"].wait(2.0)
    harness.send(3, "initialize", {"label": "cloud", "stack_slot": "second"})
    harness.send(4, CHAT_SEND_METHOD, {"request_id": "local"})
    harness.container.gates["local"].set()
    assert harness.container.entered["cloud"].wait(2.0), "two loads run one after the other"
    assert harness.wait_for_id(4, timeout=1.5)
    assert not harness.responses_for(3)
    harness.container.gates["cloud"].set()
    assert harness.wait_for_id(3)
    harness.shutdown()
