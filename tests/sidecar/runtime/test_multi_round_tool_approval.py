"""A turn that needs TWO tool approvals must be asked twice.

Owner repro, twice now. On 2026-08-21 a resumed turn that needed a second
approval settled silently with no output; that was fixed one layer down, in
``resume_chat_send_response_from_approval_plan``, which now pauses and returns
``status: "awaiting_approval"`` with the next ``approval_request`` attached
(covered by test_chat.py::...reprompts_for_a_second_approval).

The dispatcher never learned to consume it. ``process_chat_send_request``
handled approvals with a single ``if``, so the second request was built,
attached to the response, and dropped -- and the turn ended carrying a status
no consumer recognized. On 2026-08-26 that surfaced as two long turns dying
with "The request was denied." seconds after the owner clicked Approve.

So the fix moved the symptom rather than removing it, and this file is the
missing coverage: the loop, at the layer that drives it.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any

import sidecar.runtime.request_dispatch as rd
import sidecar.runtime.request_dispatch_chat as dispatch_chat
from sidecar.protocol import API_VERSION
from sidecar.runtime.approval import ApprovalResolution
from sidecar.runtime.approval_plan_cache import ApprovalPlanCache
from sidecar.runtime.chat_models import ChatRequestContext

LOGGER = logging.getLogger("test.multi_round_tool_approval")


class _NullContextManager:
    def __enter__(self) -> None:
        return None

    def __exit__(self, *_args: Any) -> bool:
        return False


class _StubApprovalPlanCache:
    """Enough of the plan cache for the resume leg to find its plan."""

    # Mirrors the real signatures: put() takes the plan (which carries its own
    # ids), consume()/evict() take them separately. Only one plan is in flight
    # per round here, so a single slot is enough.
    def __init__(self) -> None:
        self.plan: Any = None

    def put(self, plan: Any, **_kwargs: Any) -> None:
        self.plan = plan

    def consume(self, _request_id: str, _call_id: str) -> Any:
        plan, self.plan = self.plan, None
        return plan

    def evict(self, _request_id: str, _call_id: str) -> None:
        self.plan = None


def test_plan_approval_context_forwards_edited_plan() -> None:
    edited_plan = {"title": "Edited", "steps": ["Build"]}
    context = ChatRequestContext(
        request_id="req", trace_id="trace", session_id="session", mode="plan",
        approvals_pre_granted=False, plan_mode=True, read_only=True,
    )

    updated = dispatch_chat._context_with_plan_approval(
        context,
        ApprovalResolution(
            approved=True,
            status="approved",
            decision="approved",
            feedback="",
            edited_plan=edited_plan,
        ),
    )

    assert updated.plan_decision == "approved"
    assert updated.edited_plan is edited_plan


def _approval_request(call_id: str, tool_name: str) -> dict[str, Any]:
    return {
        "tool_call_id": call_id,
        "tool_name": tool_name,
        "reason": f"{tool_name} requires approval",
        "request_id": "rq-two-approvals",
    }


def _response(*, approval_request: dict[str, Any] | None, status: str) -> SimpleNamespace:
    return SimpleNamespace(
        request_id="rq-two-approvals",
        result={"status": status, "request_id": "rq-two-approvals"},
        notifications=[],
        approval_request=approval_request,
        approval_plan=SimpleNamespace(approval_plan_hash="hash") if approval_request else None,
        post_settlement_callback=None,
    )


def test_a_turn_needing_two_approvals_is_asked_twice_and_completes(monkeypatch) -> None:
    approvals_asked: list[str] = []
    resume_calls: list[dict[str, Any]] = []

    # Every leg -- the initial one and each resume -- comes back through
    # _build_chat_response. The first asks for approval #1, the resumed leg asks
    # for #2, and the leg after THAT completes. Pre-fix the dispatcher stopped
    # after the first resume and returned its unconsumed "awaiting_approval".
    legs = [
        _response(approval_request=_approval_request("call-1", "edit_file"), status="awaiting_approval"),
        _response(approval_request=_approval_request("call-2", "write_file"), status="awaiting_approval"),
        _response(approval_request=None, status="completed"),
    ]

    def _fake_build_chat_response(**kwargs: Any):
        resume_calls.append(kwargs)
        return legs[len(resume_calls) - 1]

    def _fake_request_tool_approval(approval_request, **_kwargs: Any):
        approvals_asked.append(str(approval_request.get("tool_call_id")))
        return ApprovalResolution(approved=True, status="approved", decision="approved")

    monkeypatch.setattr(rd, "_build_chat_response", _fake_build_chat_response)
    monkeypatch.setattr(rd, "request_tool_approval", _fake_request_tool_approval)
    monkeypatch.setattr(rd, "_APPROVAL_PLAN_CACHE", _StubApprovalPlanCache())
    monkeypatch.setattr(
        "sidecar.runtime.request_dispatch_chat._effective_approval_wait_timeout",
        lambda *_a, **_k: 30.0,
    )

    config = SimpleNamespace(
        tools_workspace_root="/ws",
        agent_workspace_root=None,
        tools_enabled=True,
        feature_flags={},
        max_tools_per_turn=20,
        cloud_max_tools_per_turn=200,
    )
    brain = SimpleNamespace(
        stack=SimpleNamespace(config=config, engine=None, tool_observations=None),
        request_boundary=lambda *_a, **_k: _NullContextManager(),
    )

    outcome = rd.process_chat_send_request(
        message_id=1,
        params={"accept_version": API_VERSION, "request_id": "rq-two-approvals"},
        initialized=True,
        interactive_approval=True,
        brain_container=brain,  # type: ignore[arg-type]
        logger=LOGGER,
        write_message=lambda _msg: None,
        read_message=lambda: {},
    )

    assert approvals_asked == ["call-1", "call-2"], (
        "both approvals must be put to the user; pre-fix only call-1 was asked"
    )
    assert len(resume_calls) == 3, (
        "one initial leg plus one resume per approval; pre-fix there were only 2"
    )
    assert outcome.response["result"]["status"] == "completed", (
        "the turn must finish, not settle on the unconsumed awaiting_approval status"
    )


@dataclass(frozen=True)
class _RefusablePlan:
    approval_plan_hash: str = "hash"
    app_refusal: str = ""


def test_an_app_refusal_resumes_the_turn_with_the_reason_instead_of_ending_it(monkeypatch) -> None:
    """Row 94: a refusal the user never saw is the tool's answer, not "User rejected approval"."""
    legs: list[dict[str, Any]] = []
    cache = _StubApprovalPlanCache()

    def _fake_build_chat_response(**kwargs: Any):
        legs.append(kwargs)
        if len(legs) > 1:
            return _response(approval_request=None, status="completed")
        first = _response(approval_request=_approval_request("call-1", "project_create"), status="awaiting_approval")
        first.approval_plan = _RefusablePlan()
        return first

    monkeypatch.setattr(rd, "_build_chat_response", _fake_build_chat_response)
    monkeypatch.setattr(rd, "request_tool_approval", lambda *_a, **_k: ApprovalResolution(
        approved=False, status="denied", decision="app_refused", feedback='{"ok":false}'))
    monkeypatch.setattr(rd, "_APPROVAL_PLAN_CACHE", cache)
    monkeypatch.setattr(
        "sidecar.runtime.request_dispatch_chat._effective_approval_wait_timeout", lambda *_a, **_k: 30.0)
    pause_updates: list[dict[str, Any]] = []
    monkeypatch.setattr(dispatch_chat, "current_live_run_mode_state", lambda: SimpleNamespace(
        snapshot=lambda: ("auto_run", False), is_paused_unattended=lambda: True,
        update=lambda **kwargs: pause_updates.append(kwargs), reset_auto_approvals=lambda: None))
    cache.plan = _RefusablePlan()
    config = SimpleNamespace(
        tools_workspace_root="/ws", agent_workspace_root=None, tools_enabled=True, feature_flags={},
        max_tools_per_turn=20, cloud_max_tools_per_turn=200,
    )
    brain = SimpleNamespace(
        stack=SimpleNamespace(config=config, engine=None, tool_observations=None),
        request_boundary=lambda *_a, **_k: _NullContextManager(),
    )

    outcome = rd.process_chat_send_request(
        message_id=1, params={"accept_version": API_VERSION, "request_id": "rq-two-approvals"}, initialized=True,
        interactive_approval=True, brain_container=brain,  # type: ignore[arg-type]
        logger=LOGGER, write_message=lambda _msg: None, read_message=lambda: {},
    )

    assert outcome.response["result"]["status"] == "completed"
    assert outcome.notifications == []
    assert legs[1]["approval_plan"].app_refusal == '{"ok":false}'
    assert pause_updates == [], "nobody answered, so an unattended pause stays on"


def test_approval_rounds_are_bounded_by_the_turn_tool_budget(monkeypatch) -> None:
    """A turn that asks forever stops at its own tool budget, not never."""
    approvals_asked: list[str] = []

    def _always_asks(*_args: Any, **_kwargs: Any):
        return _response(
            approval_request=_approval_request("call-loop", "run_command"),
            status="awaiting_approval",
        )

    def _fake_request_tool_approval(approval_request, **_kwargs: Any):
        approvals_asked.append(str(approval_request.get("tool_call_id")))
        return ApprovalResolution(approved=True, status="approved", decision="approved")

    monkeypatch.setattr(rd, "build_chat_send_response", lambda *a, **k: _always_asks())
    monkeypatch.setattr(rd, "_build_chat_response", lambda **k: _always_asks())
    monkeypatch.setattr(rd, "request_tool_approval", _fake_request_tool_approval)
    monkeypatch.setattr(rd, "_APPROVAL_PLAN_CACHE", _StubApprovalPlanCache())
    monkeypatch.setattr(
        "sidecar.runtime.request_dispatch_chat._effective_approval_wait_timeout",
        lambda *_a, **_k: 30.0,
    )

    config = SimpleNamespace(
        tools_workspace_root="/ws",
        agent_workspace_root=None,
        tools_enabled=True,
        feature_flags={},
        max_tools_per_turn=3,
        cloud_max_tools_per_turn=3,
    )
    brain = SimpleNamespace(
        stack=SimpleNamespace(config=config, engine=None, tool_observations=None),
        request_boundary=lambda *_a, **_k: _NullContextManager(),
    )

    rd.process_chat_send_request(
        message_id=1,
        params={"accept_version": API_VERSION, "request_id": "rq-two-approvals"},
        initialized=True,
        interactive_approval=True,
        brain_container=brain,  # type: ignore[arg-type]
        logger=LOGGER,
        write_message=lambda _msg: None,
        read_message=lambda: {},
    )

    assert len(approvals_asked) == 3, (
        "the loop must terminate at the turn's tool budget rather than spinning"
    )


class _FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


@dataclass(frozen=True)
class _CachedPlan:
    request_id: str = "rq-late-answer"
    call_id: str = "call-late"
    session_id: str = "session-late"
    approval_plan_hash: str = "hash"


class _LiveRunMode:
    """The slice of the live run-mode state the approval loop touches."""

    def __init__(self, *, unattended: bool) -> None:
        self.unattended = unattended

    def is_paused_unattended(self) -> bool:
        return self.unattended

    def snapshot(self) -> tuple[str, bool]:
        return ("auto_run", False)

    def update(self, **_kwargs: Any) -> None:
        self.unattended = False

    def reset_auto_approvals(self) -> None:
        return None


def _drive_a_late_answer(
    monkeypatch, *, live_run_mode: _LiveRunMode, answer_after_seconds: Any,
) -> tuple[Any, list[dict[str, Any]]]:
    """Run one approval whose answer arrives after the fake clock has moved.

    The real plan cache and the dispatcher's real wait computation are in play;
    only the waiter, the model legs and the clock are fake.
    """
    clock = _FakeClock()
    plan = _CachedPlan()
    legs: list[dict[str, Any]] = []

    def _fake_build_chat_response(**kwargs: Any):
        legs.append(kwargs)
        if len(legs) == 1:
            first = _response(
                approval_request={**_approval_request("call-late", "read_file"), "request_id": plan.request_id},
                status="awaiting_approval",
            )
            first.approval_plan = plan
            return first
        return _response(approval_request=None, status="completed")

    def _fake_request_tool_approval(_request, **kwargs: Any):
        answer_after_seconds(clock, kwargs["extra_wait_seconds"], live_run_mode)
        return ApprovalResolution(approved=True, status="approved", decision="approved")

    monkeypatch.setattr(rd, "_build_chat_response", _fake_build_chat_response)
    monkeypatch.setattr(rd, "request_tool_approval", _fake_request_tool_approval)
    monkeypatch.setattr(rd, "_APPROVAL_PLAN_CACHE", ApprovalPlanCache(now_fn=clock, size_fn=lambda _plan: 1))
    monkeypatch.setattr(dispatch_chat, "current_live_run_mode_state", lambda: live_run_mode)
    config = SimpleNamespace(
        tools_workspace_root="/ws", agent_workspace_root=None, tools_enabled=True, feature_flags={},
        max_tools_per_turn=20, cloud_max_tools_per_turn=200,
    )
    brain = SimpleNamespace(
        stack=SimpleNamespace(config=config, engine=None, tool_observations=None),
        request_boundary=lambda *_a, **_k: _NullContextManager(),
    )
    outcome = rd.process_chat_send_request(
        message_id=1, params={"accept_version": API_VERSION, "request_id": plan.request_id}, initialized=True,
        interactive_approval=True, brain_container=brain,  # type: ignore[arg-type]
        logger=LOGGER, write_message=lambda _msg: None, read_message=lambda: {},
    )
    return outcome, legs


def test_an_answer_after_the_extended_unattended_wait_still_finds_its_plan(monkeypatch) -> None:
    """A wait that starts at 10 minutes and is extended to 4 hours when the stream pauses."""

    def _answer(clock: _FakeClock, extra_wait_seconds: Any, live_run_mode: _LiveRunMode) -> None:
        clock.now += 600.0  # the normal window runs out ...
        live_run_mode.unattended = True  # ... the idle guard has paused the stream ...
        assert extra_wait_seconds() > 0.0  # ... so the waiter extends the wait.
        clock.now += 3600.0  # the owner answers an hour later.

    outcome, legs = _drive_a_late_answer(
        monkeypatch, live_run_mode=_LiveRunMode(unattended=False), answer_after_seconds=_answer)

    assert outcome.response.get("result", {}).get("status") == "completed", outcome.response
    assert len(legs) == 2 and legs[1]["approval_plan"] == _CachedPlan()


def test_an_answer_late_in_a_wait_that_started_unattended_still_finds_its_plan(monkeypatch) -> None:
    """A wait that is 4 hours from the start, answered after 700 seconds."""

    def _answer(clock: _FakeClock, _extra_wait_seconds: Any, _live_run_mode: _LiveRunMode) -> None:
        clock.now += 700.0

    outcome, legs = _drive_a_late_answer(
        monkeypatch, live_run_mode=_LiveRunMode(unattended=True), answer_after_seconds=_answer)

    assert outcome.response.get("result", {}).get("status") == "completed", outcome.response
    assert len(legs) == 2 and legs[1]["approval_plan"] == _CachedPlan()


def test_unapproved_resolution_maps_to_its_terminal_state() -> None:
    from sidecar.runtime import turn_state as ts
    from sidecar.runtime.request_dispatch_chat_decision import _unapproved_terminal_state

    cases = {
        ts.TURN_STATE_DENIED: (ts.TURN_STATE_DENIED, ts.TERMINAL_SUBCODE_DENIED_USER_EXPLICIT),
        ts.TURN_STATE_TIMEOUT: (ts.TURN_STATE_TIMEOUT, ts.TERMINAL_SUBCODE_TIMEOUT_APPROVAL),
        ts.TURN_STATE_CANCELLED: (ts.TURN_STATE_CANCELLED, None),
        ts.TURN_STATE_PREEMPTED: (ts.TURN_STATE_PREEMPTED, None),
        ts.TURN_STATE_RUNTIME_ERROR: (ts.TURN_STATE_RUNTIME_ERROR, None),
        "something_else": (ts.TURN_STATE_DENIED, ts.TERMINAL_SUBCODE_DENIED_USER_EXPLICIT),
    }
    for status, expected in cases.items():
        assert _unapproved_terminal_state(status) == expected, status
