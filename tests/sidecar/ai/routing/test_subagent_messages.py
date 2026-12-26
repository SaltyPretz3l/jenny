"""Section B tests: isolated per-attempt messaging, prompt assembly ack, truncation, and route rules (row 257)."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

from sidecar.ai.routing.subagent_messages import (
    MESSAGE_ID_FIELD,
    drain_child_messages,
    prepare_child_generation_messages,
)
from sidecar.ai.routing.user_steers import drain_user_steers
from sidecar.runtime.subagent_control import ChildControlRecord, SubagentControlRegistry
from sidecar.runtime.subagent_control_dispatch import (
    bind_active_child_control,
    dispatch_control_params,
)
from sidecar.runtime.turn_steers import PendingSteerQueue, SteerItem, bind_pending_steers


def _make_record(attempt_id: str, events: list[dict[str, Any]], *, route_bound: bool = True) -> ChildControlRecord:
    rec = ChildControlRecord(
        parent_request_id="req_1", session_id="sess_1", tool_call_id="call_1",
        task_id=f"t_{attempt_id}", agent_id=f"a_{attempt_id}", ordinal=1,
        attempt_id=attempt_id, _on_message_status=events.append,
    )
    if route_bound:
        rec.bind_route(provider="openai-compatible", model="qwen4")
    return rec


def test_isolation_between_siblings_and_parent_steers() -> None:
    events_a: list[dict[str, Any]] = []
    events_b: list[dict[str, Any]] = []
    rec_a = _make_record("att_a", events_a)
    rec_b = _make_record("att_b", events_b)
    parent_steers = PendingSteerQueue()
    parent_steers.push([SteerItem(item_id="outbox_parent_1", content="PARENT_MARKER", images=())])

    # Queue distinct markers to B (in order) while A stays untouched.
    assert rec_b.enqueue_message(action_id="m1", text="B_FIRST", digest="d1")["status"] == "queued"
    assert rec_b.enqueue_message(action_id="m2", text="B_SECOND", digest="d2")["status"] == "queued"

    # A sees neither B's messages nor parent steer.
    loop_a = SimpleNamespace(is_sub_agent_request=True, working_messages=[], runtime=SimpleNamespace(current_iteration=1, emit=lambda _e: None), kernel=SimpleNamespace(_engine=None), request_id="ra", session_id="sess_1")
    with bind_pending_steers(parent_steers), bind_active_child_control(rec_a):
        drain_user_steers(loop_a, 1)  # type: ignore[arg-type]
        assert drain_child_messages(loop_a, 1) == 0
    assert loop_a.working_messages == []

    # B drains B_FIRST then B_SECOND in order, strips internal tag, and acks included; never sees parent steer.
    loop_b = SimpleNamespace(is_sub_agent_request=True, working_messages=[{"role": "user", "content": "task"}], runtime=SimpleNamespace(current_iteration=1, emit=lambda _e: None), kernel=SimpleNamespace(_engine=None), request_id="rb", session_id="sess_1")
    with bind_pending_steers(parent_steers), bind_active_child_control(rec_b):
        drain_user_steers(loop_b, 1)  # type: ignore[arg-type]
        assert drain_child_messages(loop_b, 1) == 2
        outgoing = prepare_child_generation_messages(loop_b, list(loop_b.working_messages))
    assert [m["content"] for m in outgoing] == ["task", "B_FIRST", "B_SECOND"]
    assert all(MESSAGE_ID_FIELD not in m for m in outgoing)
    assert events_b[-1]["status"] == "included"
    assert events_b[-1]["action_ids"] == ["m1", "m2"]
    assert rec_b.included_message_count() == 2
    # Draining again on next iteration produces no duplicate inclusion.
    with bind_active_child_control(rec_b):
        assert drain_child_messages(loop_b, 2) == 0
    # Parent steer is still intact in parent_steers.
    assert [s.content for s in parent_steers.drain()] == ["PARENT_MARKER"]


def test_truncation_and_overflow_retry_downgrade_to_not_delivered() -> None:
    events: list[dict[str, Any]] = []
    rec = _make_record("att_t", events)
    rec.enqueue_message(action_id="m_keep", text="KEEP", digest="d1")
    rec.enqueue_message(action_id="m_drop", text="DROP", digest="d2")
    loop = SimpleNamespace(is_sub_agent_request=True, working_messages=[], runtime=SimpleNamespace(current_iteration=1), request_id="rt", session_id="sess_1")
    with bind_active_child_control(rec):
        drain_child_messages(loop, 1)
        # Simulate prompt compaction dropping m_drop before first send.
        outgoing = prepare_child_generation_messages(loop, [loop.working_messages[0]])
        assert [m["content"] for m in outgoing] == ["KEEP"]
    assert any(e["status"] == "included" and e["action_ids"] == ["m_keep"] for e in events)
    assert any(e["status"] == "not_delivered" and e["reason"] == "truncated_from_prompt" and e["action_ids"] == ["m_drop"] for e in events)

    # Overflow retry drops m_keep too -> reconcile downgrades it.
    with bind_active_child_control(rec):
        prepare_child_generation_messages(loop, [], retry=True)
    assert any(e["status"] == "not_delivered" and e["reason"] == "truncated_from_prompt" and e["action_ids"] == ["m_keep"] for e in events)
    assert rec.included_message_count() == 0


def test_unbound_route_and_route_change_refusal_and_queue_bounds() -> None:
    events: list[dict[str, Any]] = []
    rec = _make_record("att_r", events, route_bound=False)
    reg = SubagentControlRegistry()
    reg.register(rec)
    base = {"action": "message", "session_id": "sess_1", "tool_call_id": "call_1", "task_id": "t_att_r", "agent_id": "a_att_r", "attempt_id": "att_r"}
    # Queued with unbound route -> refused.
    assert dispatch_control_params(reg, {**base, "action_id": "u1", "text": "hi"})["reason"] == "route_unbound"
    # Bind route -> pre-start message accepted.
    rec.bind_route(provider="openai-compatible", model="qwen4")
    assert dispatch_control_params(reg, {**base, "action_id": "b1", "text": "hello", "expected_provider": "openai-compatible", "expected_model": "qwen4"})["status"] == "queued"
    # Expected route mismatch rejected.
    assert dispatch_control_params(reg, {**base, "action_id": "bm", "text": "hello", "expected_model": "other"})["reason"] == "route_mismatch"
    # If route shifts before dispatch, pending pre-start messages become not_delivered/route_changed.
    ok, dropped = rec.bind_route(provider="chatgpt", model="gpt-5")
    assert ok is False and dropped == ["b1"]
    assert events[-1]["status"] == "not_delivered" and events[-1]["reason"] == "route_changed"

    # Empty / oversized (>4 KiB) rejected before enqueueing.
    assert dispatch_control_params(reg, {**base, "action_id": "e1", "text": "  "})["reason"] == "empty_message"
    assert dispatch_control_params(reg, {**base, "action_id": "o1", "text": "x" * 4097})["reason"] == "message_too_large"
    # Settle while a message is pending -> not_delivered/settled_before_inclusion.
    rec.enqueue_message(action_id="last", text="too late", digest="dl")
    _st, _rsn, undelivered = rec.settle(status="completed")
    assert undelivered == ["last"]


def test_a_record_whose_helper_runs_as_a_session_refuses_messages_its_queue_would_lose() -> None:
    # Row 257 1F: an Electron helper session reads owner messages as mail, never this queue.
    rec = _make_record("att_h", [])
    rec.runtime_helper = True
    refused = rec.enqueue_message(action_id="h1", text="note", digest="dh")
    assert (refused["ok"], refused["status"], refused["reason"]) == (False, "not_delivered", "helper_unavailable")
    assert rec.drain_pending_messages() == []


def test_stop_between_drain_and_prompt_assembly_never_marks_included() -> None:
    events: list[dict[str, Any]] = []
    rec = _make_record("att_stop_race", events)
    rec.enqueue_message(action_id="m_race", text="guidance before stop", digest="d_race")
    loop = SimpleNamespace(is_sub_agent_request=True, working_messages=[], request_id="req_1", session_id="sess_1", runtime=SimpleNamespace(current_iteration=1))
    with bind_active_child_control(rec):
        assert drain_child_messages(loop, 1) == 1
        rec.request_stop(action_id="s_race", digest="ds")
        outgoing = prepare_child_generation_messages(loop, list(loop.working_messages))
    assert [m["content"] for m in outgoing] == ["guidance before stop"]
    assert rec.included_message_count() == 0
    assert not any(e["status"] == "included" for e in events)
    _st, _rsn, undelivered = rec.settle(status="cancelled", terminal_reason="owner_stopped")
    assert undelivered == ["m_race"]
    assert any(e["status"] == "not_delivered" and e["reason"] == "owner_stopped" for e in events)
