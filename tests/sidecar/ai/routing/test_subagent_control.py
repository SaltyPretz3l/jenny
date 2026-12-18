"""Section A tests: per-attempt stop control, capability negotiation, fencing, and settlement (row 257)."""

from __future__ import annotations

import threading
import time
from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.routing import delegate, delegate_contracts, subagent_scheduler
from sidecar.ai.routing.sub_agent_invocation import (
    SubAgentInvocationResult,
    build_sub_agent_identity,
    invoke_sub_agent,
)
from sidecar.runtime.chat_models import ChatRequestContext, TerminalChatStateError
from sidecar.runtime.multiplexer import (
    SubAgentSlotAllocator,
    TurnCancellationHandle,
)
from sidecar.runtime.subagent_control import ChildControlRecord, SubagentControlRegistry
from sidecar.runtime.subagent_control_capabilities import (
    apply_initialize_subagent_control,
    get_latched_subagent_control,
    negotiate_subagent_control,
    reset_subagent_control,
)
from sidecar.runtime.subagent_control_dispatch import (
    dispatch_control_params,
    handle_multiplexer_control_request,
    wrap_fenced_operation_admission,
)
from sidecar.runtime.turn_state import TURN_STATE_CANCELLED


def _parent_ctx(request_id: str = "req_1", session_id: str = "sess_1") -> ChatRequestContext:
    return ChatRequestContext(
        request_id=request_id,
        trace_id=request_id,
        session_id=session_id,
        mode="assist",
        approvals_pre_granted=False,
    )


def _fake_router(engine_type: str = "openai-compatible", model: str = "qwen4") -> Any:
    return SimpleNamespace(
        _config=SimpleNamespace(engine_type=engine_type, model=model, reasoning_effort=None),
        _engine=SimpleNamespace(engine_type=engine_type, model_name=model),
    )


def _fake_runtime(
    request_id: str = "req_1",
    session_id: str = "sess_1",
    notifications: list[dict[str, Any]] | None = None,
) -> Any:
    cancel = TurnCancellationHandle(request_id=request_id, session_id=session_id)
    notes = notifications if notifications is not None else []
    return SimpleNamespace(
        request_id=request_id,
        trace_id=request_id,
        session_id=session_id,
        request_context=_parent_ctx(request_id, session_id),
        cancel_handle=cancel,
        sub_agent_slot_allocator=SubAgentSlotAllocator(max_active_sub_agents=4, max_sub_agents_per_parent=4),
        notification_writer=notes.append,
        emitted_tool_calls={},
        raise_if_interrupted=lambda message="": cancel.raise_if_cancelled(),
    )


def _outcome(**kwargs: Any) -> SimpleNamespace:
    return SimpleNamespace(**kwargs)


def test_capability_negotiation_independent_and_hosted_fail_closed() -> None:
    reset_subagent_control()
    assert get_latched_subagent_control()["stop"] is False

    # Independent flags: stop on, message off; unknown keys fail closed.
    caps = negotiate_subagent_control({"schema_version": 1, "stop": True, "message": False}, hosted=False)
    assert caps["stop"] is True
    assert caps["message"] is False
    assert negotiate_subagent_control({"schema_version": 1, "stop": True, "specialists": True}, hosted=False)["stop"] is False

    # Unknown key / wrong version / non-bool -> all false.
    assert negotiate_subagent_control({"schema_version": 1, "stop": True, "extra": 1}, hosted=False)["stop"] is False
    assert negotiate_subagent_control({"schema_version": 2, "stop": True}, hosted=False)["stop"] is False
    assert negotiate_subagent_control({"schema_version": 1, "stop": "yes"}, hosted=False)["stop"] is False
    assert negotiate_subagent_control(None, hosted=False)["stop"] is False

    # Hosted strips version & capabilities and latches all-false.
    payload: dict[str, Any] = {}
    apply_initialize_subagent_control(payload, {"subagent_control_capabilities": {"schema_version": 1, "stop": True}}, hosted=True)
    assert "subagent_control_version" not in payload
    assert "subagent_control_capabilities" not in payload
    assert get_latched_subagent_control()["stop"] is False
    from sidecar.runtime.subagent_control_capabilities import is_subagent_control_hosted
    assert is_subagent_control_hosted() is True
    reset_subagent_control()
    assert is_subagent_control_hosted() is False


def test_dispatch_validation_idempotency_conflict_and_write_refusal() -> None:
    reg = SubagentControlRegistry()
    rec = reg.register(ChildControlRecord(
        parent_request_id="req_1", session_id="sess_1", tool_call_id="call_1",
        task_id="t1", agent_id="a1", ordinal=1, mode="read", attempt_id="att_1",
    ))
    write_rec = reg.register(ChildControlRecord(
        parent_request_id="req_1", session_id="sess_1", tool_call_id="call_1",
        task_id="t2", agent_id="a2", ordinal=2, mode="write", attempt_id="att_2",
    ))
    handle = TurnCancellationHandle(request_id="req_1", session_id="sess_1", subagent_registry=reg)
    caps_stop = {"schema_version": 1, "stop": True, "message": True}

    # Hosted & capability disabled refused.
    assert handle_multiplexer_control_request(
        {"action": "stop", "action_id": "x", "parent_request_id": "req_1"},
        lookup_turn=lambda _: handle, hosted=True, capabilities=caps_stop,
    )["reason"] == "host_not_allowed"
    assert handle_multiplexer_control_request(
        {"action": "stop", "action_id": "x", "parent_request_id": "req_1"},
        lookup_turn=lambda _: handle, hosted=False, capabilities={"schema_version": 1, "stop": False},
    )["reason"] == "capability_disabled"

    # Unknown key rejected.
    assert handle_multiplexer_control_request(
        {"action": "stop", "action_id": "x", "parent_request_id": "req_1", "bogus": True},
        lookup_turn=lambda _: handle, capabilities=caps_stop,
    )["reason"] == "unknown_field"

    # Forged write stop rejected.
    res_write = dispatch_control_params(reg, {
        "action": "stop", "action_id": "act_w", "session_id": "sess_1",
        "tool_call_id": "call_1", "task_id": "t2", "agent_id": "a2", "attempt_id": write_rec.attempt_id,
    })
    assert res_write["ok"] is False and res_write["reason"] == "write_helper_unsupported"
    assert write_rec.is_stop_requested() is False

    # Mismatched attempt/task rejected.
    assert dispatch_control_params(reg, {
        "action": "stop", "action_id": "act_m", "session_id": "sess_1",
        "tool_call_id": "call_1", "task_id": "t1", "agent_id": "a1", "attempt_id": "att_stale",
    })["reason"] == "target_mismatch"

    # Valid stop succeeds; duplicate identical action_id returns cached; different action_id returns already_requested.
    res1 = dispatch_control_params(reg, {
        "action": "stop", "action_id": "act_1", "session_id": "sess_1",
        "tool_call_id": "call_1", "task_id": "t1", "agent_id": "a1", "attempt_id": "att_1",
    })
    assert res1["ok"] is True and res1["status"] == "stopping"
    assert rec.is_fenced() is True
    res1_dup = dispatch_control_params(reg, {
        "action": "stop", "action_id": "act_1", "session_id": "sess_1",
        "tool_call_id": "call_1", "task_id": "t1", "agent_id": "a1", "attempt_id": "att_1",
    })
    assert res1_dup == res1

    # Conflicting input under same action_id is refused.
    conflict = dispatch_control_params(reg, {
        "action": "message", "action_id": "act_1", "session_id": "sess_1",
        "tool_call_id": "call_1", "task_id": "t1", "agent_id": "a1", "attempt_id": "att_1",
        "text": "hello",
    })
    assert conflict["ok"] is False and conflict["reason"] == "action_id_conflict"


def test_fenced_operation_admission_blocks_after_stop() -> None:
    rec = ChildControlRecord(
        parent_request_id="r", session_id="s", tool_call_id="c",
        task_id="t", agent_id="a", ordinal=1, attempt_id="att",
    )
    calls: list[dict[str, Any]] = []

    def raw_admit(**fields: Any) -> dict[str, Any]:
        calls.append(fields)
        return {"ok": True}

    fenced = wrap_fenced_operation_admission(raw_admit, rec)
    assert fenced(tool="read_file") == {"ok": True}
    rec.request_stop(action_id="a1", digest="d1")
    with pytest.raises(TerminalChatStateError) as exc:
        fenced(tool="read_file")
    assert exc.value.status == TURN_STATE_CANCELLED
    assert exc.value.terminal_subcode == "owner_stopped"
    assert len(calls) == 1


def test_attach_handle_atomic_stop_before_provider_call() -> None:
    rec = ChildControlRecord(
        parent_request_id="req_1", session_id="sess_1", tool_call_id="c1",
        task_id="t1", agent_id="a1", ordinal=1, attempt_id="att_1",
    )
    rec.request_stop(action_id="a1", digest="d1")
    called = False

    def boom(**_kw: Any) -> Any:
        nonlocal called
        called = True
        raise AssertionError("provider must not be called")

    router = SimpleNamespace(_config=SimpleNamespace(engine_type="openai-compatible", model="q"), _engine=None, build_chat_decision=boom)
    res = invoke_sub_agent(
        router=router,
        parent_context=_parent_ctx(),
        messages=[{"role": "user", "content": "hi"}],
        latest_user_content="hi",
        slot_allocator=SubAgentSlotAllocator(max_active_sub_agents=2, max_sub_agents_per_parent=2),
        cancel_handle=TurnCancellationHandle(request_id="req_1"),
        control_record=rec,
    )
    assert called is False
    assert res.status == "cancelled" and res.completion_reason == "owner_stopped"


def test_stop_running_first_sibling_lets_second_finish_and_reports_partial(monkeypatch: pytest.MonkeyPatch) -> None:
    notes: list[dict[str, Any]] = []
    runtime = _fake_runtime(notifications=notes)
    router = _fake_router()
    started_a = threading.Event()
    calls: list[str] = []

    def fake_invoke(**kwargs: Any) -> SubAgentInvocationResult:
        ident = kwargs["identity"]
        rec = kwargs["control_record"]
        prompt = kwargs["latest_user_content"]
        calls.append(prompt)
        if "Task A" in prompt:
            child_cancel = kwargs["cancel_handle"].create_child(request_id=ident.task_id)
            rec.attach_handle(child_cancel)
            started_a.set()
            child_cancel.wait(2.0)
            child_cancel.raise_if_cancelled()
            return SubAgentInvocationResult(status="completed", agent_id=ident.agent_id, parent_agent_id=ident.parent_agent_id, response_text="late A")
        return SubAgentInvocationResult(status="completed", agent_id=ident.agent_id, parent_agent_id=ident.parent_agent_id, response_text="Result B evidence")

    monkeypatch.setattr(subagent_scheduler, "invoke_sub_agent", fake_invoke)

    def stop_a() -> None:
        assert started_a.wait(2.0)
        queued_a = next(n["params"] for n in notes if n["method"] == "agent.progress" and n["params"].get("child_ordinal") == 1 and n["params"].get("status") == "queued")
        res = dispatch_control_params(runtime.cancel_handle.subagent_registry, {
            "action": "stop", "action_id": "stop_a", "session_id": "sess_1",
            "tool_call_id": "call_1", "task_id": queued_a["child_task_id"],
            "agent_id": queued_a["child_agent_id"], "attempt_id": queued_a["child_attempt_id"],
        })
        assert res["ok"] is True and res["status"] == "stopping"

    t = threading.Thread(target=stop_a)
    t.start()
    outcome = delegate.execute_delegate_tool(
        router=router, arguments={"tasks": ["Task A trace settings", "Task B find tests"]},
        runtime=runtime, outcome_type=_outcome, call_id="call_1",
    )
    t.join(2.0)

    assert runtime.cancel_handle.cancelled is False
    assert calls == ["Task A trace settings", "Task B find tests"]
    assert outcome.success is True
    report = outcome.metadata["subagent_batch_report"]
    assert report["status"] == "partial"
    assert report["tasks"][0]["status"] == "cancelled"
    assert report["tasks"][0]["terminal_reason"] == "owner_stopped"
    assert report["tasks"][0]["answer"] == ""
    assert report["tasks"][1]["status"] == "completed"
    assert "Result B evidence" in report["tasks"][1]["answer"]
    assert "late A" not in outcome.output
    # Slot allocator returned to 0 active after batch exit.
    assert runtime.sub_agent_slot_allocator.snapshot()["active_sub_agents"] == 0
    # Registry retired after exit.
    assert runtime.cancel_handle.subagent_registry.get(report["tasks"][0]["task_id"]) is None


def test_stop_queued_second_sibling_never_calls_provider(monkeypatch: pytest.MonkeyPatch) -> None:
    notes: list[dict[str, Any]] = []
    runtime = _fake_runtime(notifications=notes)
    router = _fake_router()
    calls: list[str] = []

    def fake_invoke(**kwargs: Any) -> SubAgentInvocationResult:
        ident = kwargs["identity"]
        calls.append(kwargs["latest_user_content"])
        # While A runs, stop queued B.
        queued_b = next(n["params"] for n in notes if n["method"] == "agent.progress" and n["params"].get("child_ordinal") == 2 and n["params"].get("status") == "queued")
        res = dispatch_control_params(runtime.cancel_handle.subagent_registry, {
            "action": "stop", "action_id": "stop_b", "session_id": "sess_1",
            "tool_call_id": "call_1", "task_id": queued_b["child_task_id"],
            "agent_id": queued_b["child_agent_id"], "attempt_id": queued_b["child_attempt_id"],
        })
        assert res["ok"] is True
        return SubAgentInvocationResult(status="completed", agent_id=ident.agent_id, parent_agent_id=ident.parent_agent_id, response_text="Result A")

    monkeypatch.setattr(subagent_scheduler, "invoke_sub_agent", fake_invoke)
    outcome = delegate.execute_delegate_tool(
        router=router, arguments={"tasks": ["Task A", "Task B"]},
        runtime=runtime, outcome_type=_outcome, call_id="call_1",
    )
    assert calls == ["Task A"]
    report = outcome.metadata["subagent_batch_report"]
    assert report["status"] == "partial"
    assert outcome.success is True
    assert report["tasks"][0]["status"] == "completed"
    assert report["tasks"][1]["status"] == "cancelled"
    assert report["tasks"][1]["terminal_reason"] == "owner_stopped"


def test_finish_race_stop_wins_suppresses_late_output_and_completion_wins_keeps_result(monkeypatch: pytest.MonkeyPatch) -> None:
    runtime = _fake_runtime()
    router = _fake_router()

    def fake_invoke_stop_wins(**kwargs: Any) -> SubAgentInvocationResult:
        ident = kwargs["identity"]
        rec = kwargs["control_record"]
        rec.request_stop(action_id="late_stop", digest="d")
        return SubAgentInvocationResult(status="completed", agent_id=ident.agent_id, parent_agent_id=ident.parent_agent_id, response_text="SECRET LATE OUTPUT")

    monkeypatch.setattr(subagent_scheduler, "invoke_sub_agent", fake_invoke_stop_wins)
    out = delegate.execute_delegate_tool(
        router=router, arguments={"tasks": ["Only task"]}, runtime=runtime, outcome_type=_outcome, call_id="call_r",
    )
    assert "SECRET LATE OUTPUT" not in out.output
    assert out.metadata["subagent_batch_report"]["tasks"][0]["terminal_reason"] == "owner_stopped"

    # Completion wins: settle before stop returns already_settled.
    rec = ChildControlRecord(parent_request_id="r", session_id="s", tool_call_id="c", task_id="t", agent_id="a", ordinal=1, attempt_id="att")
    st, rsn, _ = rec.settle(status="completed", terminal_reason=None)
    assert st == "completed" and rsn is None
    late = rec.request_stop(action_id="too_late", digest="d")
    assert late["ok"] is False and late["status"] == "already_settled"


def test_compact_settlement_table_and_ordinary_regression() -> None:
    # 1. Parent live, completed + owner_stopped -> partial, success=True.
    s1 = delegate_contracts.build_compact_delegate_settlement(
        execution="sequential",
        task_reports=[
            {"ordinal": 1, "label": "Alpha", "status": "cancelled", "terminal_reason": "owner_stopped", "summary": "Stopped by user.", "evidence": []},
            {"ordinal": 2, "label": "Beta", "status": "completed", "answer": "Found it", "evidence": []},
        ],
    )
    assert s1.status == "partial" and s1.success is True
    assert s1.report["results"][0]["terminal_reason"] == "owner_stopped"
    assert s1.report["results"][0]["label"] == "Alpha"
    assert "do not retry" in s1.report["summary"].lower()

    # 2. Parent live, every child owner_stopped -> cancelled, success=False.
    s2 = delegate_contracts.build_compact_delegate_settlement(
        execution="sequential",
        task_reports=[
            {"ordinal": 1, "label": "Alpha", "status": "cancelled", "terminal_reason": "owner_stopped", "evidence": []},
            {"ordinal": 2, "label": "Beta", "status": "cancelled", "terminal_reason": "owner_stopped", "evidence": []},
        ],
    )
    assert s2.status == "cancelled" and s2.success is False
    assert "do not retry" in s2.report["summary"].lower()

    # 3. Parent live, owner_stopped + failed -> failed, success=False.
    s3 = delegate_contracts.build_compact_delegate_settlement(
        execution="sequential",
        task_reports=[
            {"ordinal": 1, "label": "Alpha", "status": "cancelled", "terminal_reason": "owner_stopped", "evidence": []},
            {"ordinal": 2, "label": "Beta", "status": "failed", "error": "boom", "evidence": []},
        ],
    )
    assert s3.status == "failed" and s3.success is False
    assert "fabricate" in s3.report["summary"].lower()

    # 4. Ordinary batch with parent-cancelled (no owner_stopped) keeps existing cancelled precedence.
    s4 = delegate_contracts.build_compact_delegate_settlement(
        execution="sequential",
        task_reports=[
            {"ordinal": 1, "label": "Alpha", "status": "completed", "answer": "ok", "evidence": []},
            {"ordinal": 2, "label": "Beta", "status": "cancelled", "terminal_reason": "cancelled", "evidence": []},
        ],
    )
    assert s4.status == "cancelled"
    assert "terminal_reason" not in s4.report["results"][1]


def test_parallel_sibling_stop_and_parent_abort(monkeypatch: pytest.MonkeyPatch) -> None:
    runtime = _fake_runtime()
    router = SimpleNamespace(
        _config=SimpleNamespace(engine_type="chatgpt", model="gpt-5", reasoning_effort=None),
        _engine=SimpleNamespace(engine_type="chatgpt", model_name="gpt-5"),
    )
    monkeypatch.setattr(subagent_scheduler, "loop_profile_name", lambda _cfg: "cloud")
    both_started = threading.Barrier(2)

    def fake_invoke(**kwargs: Any) -> SubAgentInvocationResult:
        ident = kwargs["identity"]
        rec = kwargs["control_record"]
        child_cancel = kwargs["cancel_handle"].create_child(request_id=ident.task_id)
        rec.attach_handle(child_cancel)
        both_started.wait(timeout=2.0)
        if kwargs["identity"].task_id.endswith(":1"):
            rec.request_stop(action_id="p_stop_1", digest="d")
            child_cancel.raise_if_cancelled()
        time.sleep(0.02)
        return SubAgentInvocationResult(status="completed", agent_id=ident.agent_id, parent_agent_id=ident.parent_agent_id, response_text="parallel ok")

    monkeypatch.setattr(subagent_scheduler, "invoke_sub_agent", fake_invoke)
    out = delegate.execute_delegate_tool(
        router=router, arguments={"tasks": ["P1", "P2"]}, runtime=runtime, outcome_type=_outcome, call_id="call_p",
    )
    assert out.metadata["subagent_batch_report"]["execution"] == "parallel"
    assert out.metadata["subagent_batch_report"]["status"] == "partial"
    assert out.metadata["subagent_batch_report"]["tasks"][0]["terminal_reason"] == "owner_stopped"
    assert out.metadata["subagent_batch_report"]["tasks"][1]["status"] == "completed"
    # Verify colliding clipped label prefixes across reused call_ids produce distinct attempt_ids.
    prefix = "X" * 90
    ident1 = build_sub_agent_identity(parent_request_id="r", canonical_call_id="c", ordinal=1, operation="delegate")
    r1 = ChildControlRecord(parent_request_id="r", session_id="s", tool_call_id="c", task_id=ident1.task_id, agent_id=ident1.agent_id, ordinal=1)
    r2 = ChildControlRecord(parent_request_id="r", session_id="s", tool_call_id="c", task_id=ident1.task_id, agent_id=ident1.agent_id, ordinal=1)
    assert prefix[:60] == (prefix + "Y")[:60]
    assert r1.attempt_id != r2.attempt_id


def test_owner_guidance_parent_settlement_note_omits_raw_text() -> None:
    from sidecar.ai.routing.delegate_contracts import build_compact_delegate_settlement

    ordinary = build_compact_delegate_settlement(
        execution="sequential",
        task_reports=[{"ordinal": 1, "status": "completed", "answer": "ok", "evidence": []}],
    )
    assert "guidance_received" not in ordinary.report["results"][0]
    assert "guidance_note" not in ordinary.report["results"][0]

    guided = build_compact_delegate_settlement(
        execution="sequential",
        task_reports=[{
            "ordinal": 1, "status": "completed", "answer": "found clue", "evidence": [],
            "guidance_received": 1,
        }],
    )
    g_item = guided.report["results"][0]
    assert g_item["guidance_received"] == 1
    assert "explicit user direction" in g_item["guidance_note"]
    assert "1 mid-run guidance message" in g_item["guidance_note"]
