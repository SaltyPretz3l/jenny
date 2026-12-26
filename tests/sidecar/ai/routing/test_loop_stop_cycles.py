"""Regression tests for production cycle detection, period-3/4 cycles, and false-positive guards.

Covers the failure modes diagnosed in ``sess_1796875777829_20d9c86fe382``:
1. ``_ToolLoopRun`` previously disabled ``StopController._check_cycle`` whenever
   ``budget_tracker`` was active (i.e. whenever default-ON ``token_budget`` ran).
2. ``_check_cycle`` only detected period-1 (3-in-4) and period-2 (A/B) cycles,
   missing period-3/4 and jittered low-novelty thrashing loops.
3. ``check_monitor`` plain-text polls and legitimate edit-test-edit-test loops must
   never false-positive once cycle detection runs in production.
"""

from __future__ import annotations

import json
from dataclasses import replace
from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.config import RuntimeConfig
from sidecar.ai.context.token_budget import BudgetTracker
from sidecar.ai.error_codes import CMP_LOOP_CYCLE_DETECTED
from sidecar.ai.mcp.models import MCPToolDescriptor
from sidecar.ai.routing.loop_events import StopEvent
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.loop_stop import (
    LoopState,
    StopController,
    StopDecision,
    _tool_call_signature,
    advance_cycle_history,
)
from sidecar.ai.routing.resource_pressure import PressureBackoffDecision
from sidecar.ai.routing.tool_execution import execute_tool
from sidecar.ai.routing.tool_observation import ToolObservationStore, result_digest
from sidecar.ai.tools.models import GenerationResult, GenerationUsage, ToolCallRequest
from tests.sidecar.ai.routing.test_tool_loop import (
    _build_router,
    _StubMCPClient,
    _ToolLoopEngine,
    _ToolPlan,
)


def _sig(tool_id: str, result: str = "same", **arguments: object) -> tuple[str, ...]:
    call = ToolCallRequest(tool_id=tool_id, arguments=dict(arguments), call_id="c")
    return (_tool_call_signature(call, result_digest(result)),)


def _controller() -> tuple[StopController, list[object]]:
    events: list[object] = []
    runtime = LoopRuntime(emit=events.append, request_id="req_cycle_reg")
    return StopController(runtime=runtime), events


# ---------------------------------------------------------------------------
# Syntactic period-3, period-4, and low-novelty thrashing
# ---------------------------------------------------------------------------


def test_cycle_detection_catches_period_three_cycle_after_three_rounds() -> None:
    sig_a = _sig("grep_search", result="line 2", pattern="shared/renderer-turn-tree-projector")
    sig_b = _sig("grep_search", result="line 2", pattern="renderer-turn-tree-projector")
    sig_c = _sig("grep_search", result="line 2", pattern="require.*renderer-turn-tree-projector")
    controller, events = _controller()

    two_rounds = (sig_a, sig_b, sig_c, sig_a, sig_b, sig_c)
    assert (
        controller.evaluate(
            LoopState(
                iteration=7, max_iterations=50, elapsed_seconds=1.0,
                tool_call_history=two_rounds, current_tool_signatures=sig_c,
            )
        )
        is None
    )

    three_rounds = two_rounds + (sig_a, sig_b, sig_c)
    degrade = controller.evaluate(
        LoopState(
            iteration=10, max_iterations=50, elapsed_seconds=2.0,
            tool_call_history=three_rounds, current_tool_signatures=sig_c,
        )
    )
    assert degrade is not None
    assert degrade.decision is StopDecision.DEGRADE
    assert degrade.code == CMP_LOOP_CYCLE_DETECTED
    assert "3-step cycle" in degrade.user_hint
    assert events == []

    stop = controller.evaluate(
        LoopState(
            iteration=19, max_iterations=50, elapsed_seconds=3.0,
            tool_call_history=three_rounds, current_tool_signatures=sig_c,
            cycle_hint_attempted=True,
        )
    )
    assert stop is not None
    assert stop.decision is StopDecision.STOP
    assert stop.code == CMP_LOOP_CYCLE_DETECTED
    assert len(events) == 1


def test_cycle_detection_catches_period_four_cycle_after_three_rounds() -> None:
    cycle = tuple(_sig("grep_search", result=f"out-{i}", pattern=f"p{i}") for i in range(4))
    controller, _events = _controller()

    assert (
        controller.evaluate(
            LoopState(
                iteration=10, max_iterations=50, elapsed_seconds=1.0,
                tool_call_history=cycle * 2 + (cycle[0],), current_tool_signatures=cycle[0],
            )
        )
        is None
    )

    reason = controller.evaluate(
        LoopState(
            iteration=13, max_iterations=50, elapsed_seconds=2.0,
            tool_call_history=cycle * 3, current_tool_signatures=cycle[-1],
        )
    )
    assert reason is not None
    assert reason.decision is StopDecision.DEGRADE
    assert reason.code == CMP_LOOP_CYCLE_DETECTED
    assert "4-step cycle" in reason.user_hint


def test_cycle_detection_catches_jittered_low_novelty_thrashing_without_flagging_edits() -> None:
    sig_a = _sig("grep_search", result="line 2", pattern="a")
    sig_b = _sig("grep_search", result="line 2", pattern="b")
    sig_c = _sig("grep_search", result="line 2", pattern="c")
    controller, _events = _controller()

    jittered = (sig_a, sig_b, sig_c, sig_b, sig_a, sig_c, sig_a, sig_c, sig_b)
    reason = controller.evaluate(
        LoopState(
            iteration=10, max_iterations=50, elapsed_seconds=1.5,
            tool_call_history=jittered, current_tool_signatures=sig_b,
        )
    )
    assert reason is not None
    assert reason.decision is StopDecision.DEGRADE
    assert reason.code == CMP_LOOP_CYCLE_DETECTED

    sig_d = _sig("read_file", result="new file", path="other.js")
    assert (
        controller.evaluate(
            LoopState(
                iteration=10, max_iterations=50, elapsed_seconds=1.5,
                tool_call_history=jittered[:-1] + (sig_d,), current_tool_signatures=sig_d,
            )
        )
        is None
    )

    status_sig = _sig("run_command", result=" M app.py", command="git status -s")
    edit_then_status = (
        _sig("edit_file", result="ok", path="app.py", old="0", new="1"),
        status_sig,
        _sig("edit_file", result="ok", path="app.py", old="1", new="2"),
        status_sig,
        _sig("edit_file", result="ok", path="app.py", old="2", new="3"),
        status_sig,
        _sig("edit_file", result="ok", path="app.py", old="3", new="4"),
        status_sig,
        _sig("edit_file", result="ok", path="app.py", old="4", new="5"),
    )
    assert (
        controller.evaluate(
            LoopState(
                iteration=10, max_iterations=50, elapsed_seconds=1.5,
                tool_call_history=edit_then_status,
                current_tool_signatures=edit_then_status[-1],
            )
        )
        is None
    )


def test_check_monitor_quiet_polls_never_trip_syntactic_or_semantic_detectors(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Plain-text check_monitor polls with terminal=False must pass both detectors."""
    # Not the real reading: a loaded machine delays the poll, and a delayed poll is told to stop.
    monkeypatch.setattr(
        "sidecar.ai.routing.tool_execution.build_tool_pressure_backoff_decision",
        lambda **_kwargs: PressureBackoffDecision(
            should_backoff=False, delay_seconds=0.0, severity="none", warnings=(), snapshot={},
        ),
    )
    descriptor = SimpleNamespace(
        name="check_monitor",
        side_effecting=False,
        input_schema={
            "type": "object",
            "properties": {
                "monitor_id": {"type": "string"},
                "since_sequence": {"type": "integer"},
                "wait_ms": {"type": "integer"},
            },
            "required": ["monitor_id"],
        },
        source_kind="synthetic",
        tool_family="shell",
    )

    class _QuietMonitorManager:
        def poll_monitor(self, monitor_id: str, **_kwargs: object) -> dict[str, Any]:
            return {
                "monitor_id": monitor_id, "state": "running", "terminal": False,
                "since_sequence": 0, "cursor": 0, "new_events": [],
                "new_event_count": 0, "event_count": 0,
                "suppressed_event_count": 0, "dropped_event_count": 0,
                "exit_code": None, "success": None, "terminal_reason": None,
            }

    contract = SimpleNamespace(
        entry=lambda name: SimpleNamespace(available=True, descriptor=descriptor)
        if name == "check_monitor" else None
    )
    kernel = SimpleNamespace(
        _config=RuntimeConfig(tools_workspace_root=str(tmp_path), agent_workspace_root=str(tmp_path)),
        _monitor_manager=_QuietMonitorManager(),
        _active_cancel_handle=None,
        _mcp_client=SimpleNamespace(tool_descriptor=lambda _n: descriptor),
    )
    store = ToolObservationStore()
    store.ensure_turn(request_id="req_mon")
    runtime = LoopRuntime(request_id="req_mon", observation_store=store)
    controller = StopController(runtime=runtime, enable_cycle_detection=True, observation_store=store)
    history: tuple[tuple[str, ...], ...] = ()
    errors: tuple[str, ...] = ()
    loop_stub = SimpleNamespace(current_tool_signatures=None)

    for step in range(5):
        call = ToolCallRequest(
            tool_id="check_monitor",
            call_id=f"poll_{step}",
            arguments={"monitor_id": "mon_1", "since_sequence": 0, "wait_ms": 5000},
        )
        runtime.record_tool_executing(call_id=call.call_id, tool_name=call.tool_id, arguments=dict(call.arguments))
        outcome = execute_tool(
            kernel, call, request_id="req_mon", session_id="s1",
            read_snapshot_cache={}, tool_contract=contract, runtime=runtime,
        )
        history, errors = advance_cycle_history(
            loop_stub, history, errors, (call,), None, (outcome,), result_aware=True,
        )
        reason = controller.evaluate(
            LoopState(
                iteration=step + 2, max_iterations=20, elapsed_seconds=float(step),
                last_tool_calls=(call,), tool_call_history=history,
                error_output_history=errors,
                current_tool_signatures=loop_stub.current_tool_signatures,
            )
        )
        assert reason is None
    assert history == ()


# ---------------------------------------------------------------------------
# End-to-end production tool loop WITH token_budget enabled (budget_tracker != None)
# ---------------------------------------------------------------------------


class _ScriptedGrepClient(_StubMCPClient):
    def __init__(self, outputs: list[str] | None = None) -> None:
        super().__init__(
            (
                MCPToolDescriptor(
                    name="grep_search",
                    description="Search workspace files.",
                    input_schema={
                        "type": "object",
                        "properties": {
                            "pattern": {"type": "string"},
                            "path": {"type": "string"},
                        },
                    },
                    side_effecting=False,
                    server_name="scripted",
                ),
            )
        )
        self._outputs = iter(outputs) if outputs is not None else None

    def execute_tool(self, tool_name: str, arguments: dict[str, Any], **_kwargs: Any) -> object:
        result = super().execute_tool(tool_name, arguments)
        assert isinstance(result, SimpleNamespace)
        if self._outputs is not None:
            result.output = next(self._outputs)
        else:
            result.output = (
                f"Found 1 matches in 1 files for pattern '{arguments.get('pattern')}':\n"
                "tests/helpers/renderer-turn-row-projector-helpers.js\n"
                "2:const { projectTurnTree } = require('../../shared/renderer-turn-tree-projector');"
            )
        return result


class _ToolAwareCycleEngine(_ToolLoopEngine):
    """Emits up to 20 period-3 grep_search calls while grep_search is offered, and
    returns the final summary only once the cycle-recovery hint strips grep_search."""

    def __init__(self, patterns: tuple[str, ...], max_calls: int = 20) -> None:
        super().__init__(plans=[])
        self._patterns = patterns
        self._max_calls = max_calls
        self._emitted = 0

    def _next_plan(self) -> _ToolPlan:
        latest_request = self.requests[-1] if self.requests else {}
        tool_names = [
            (t.get("function") or {}).get("name") or t.get("name")
            for t in (latest_request.get("tools") or [])
        ]
        if "grep_search" not in tool_names or self._emitted >= self._max_calls:
            return _ToolPlan(
                result=GenerationResult(
                    content="Here is my code review summary of 91782d5.",
                    finish_reason="stop",
                )
            )
        idx = self._emitted
        self._emitted += 1
        return _ToolPlan(
            result=GenerationResult(
                content="",
                finish_reason="tool_calls",
                tool_calls=(
                    ToolCallRequest(
                        tool_id="grep_search",
                        arguments={
                            "path": "tests/helpers/renderer-turn-row-projector-helpers.js",
                            "pattern": self._patterns[idx % len(self._patterns)],
                        },
                        call_id=f"call_p3_{idx}",
                    ),
                ),
                usage=GenerationUsage(output_tokens=65),
            )
        )


def test_real_tool_loop_breaks_period_three_cycle_with_token_budget_enabled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reproduces production config (token_budget ON + live BudgetTracker + live
    ToolObservationStore) against 20 scripted A->B->C grep_search calls; must break
    early at 9 calls instead of running all 20."""
    tracker = BudgetTracker()
    monkeypatch.setattr(
        "sidecar.ai.routing.chat_decision_preflight.apply_budget_check",
        lambda messages, _config, _engine, **_kwargs: (messages, None, tracker),
    )
    engine = _ToolAwareCycleEngine(
        (
            "shared/renderer-turn-tree-projector",
            "renderer-turn-tree-projector",
            "require.*renderer-turn-tree-projector",
        ),
        max_calls=20,
    )
    client = _ScriptedGrepClient()
    router = _build_router(
        engine=engine, mcp_client=client, max_tools_per_turn=50,
        extra_snapshot_tools=("grep_search",),
    )
    router._config = replace(router._config, feature_flags={"token_budget": True})
    decision = router.build_chat_decision(
        request_id="req_prod_p3_budget_on",
        messages=[{"role": "user", "content": "Review commit 91782d5."}],
        latest_user_content="Review commit 91782d5.",
        mode="assist",
        approvals_pre_granted=True,
        runtime=LoopRuntime(
            request_id="req_prod_p3_budget_on",
            max_iterations=30,
            observation_store=ToolObservationStore(),
        ),
    )

    assert len(client.executions) == 9
    assert decision.response_text == "Here is my code review summary of 91782d5."
    assert any("3-step cycle" in json.dumps(req) for req in engine.requests)
    final_tools = [
        (tool.get("function") or {}).get("name") or tool.get("name")
        for tool in (engine.requests[-1].get("tools") or [])
    ]
    assert "grep_search" not in final_tools


def test_real_tool_loop_allows_tdd_edit_test_and_spaced_deterministic_failures(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """With token_budget ON and ToolObservationStore wired, a normal TDD edit-test
    sequence (3 distinct CMP-TOOL-0008 test failures + 2 identical deterministic
    failures separated by an edit) must complete without tripping cycle guardrails."""

    class _TddClient(_StubMCPClient):
        def __init__(self) -> None:
            super().__init__(
                (
                    MCPToolDescriptor(
                        name="run_tests", description="Run tests.",
                        input_schema={"type": "object", "properties": {"cmd": {"type": "string"}}},
                        side_effecting=False, server_name="scripted",
                    ),
                    MCPToolDescriptor(
                        name="patch_code", description="Edit code.",
                        input_schema={"type": "object", "properties": {"step": {"type": "integer"}}},
                        side_effecting=False, server_name="scripted",
                    ),
                )
            )
            self._test_outcomes = iter(
                [
                    (False, "FAILED test_one: assert 1 == 2"),
                    (False, "FAILED test_two: assert 2 == 3"),
                    (False, "FAILED test_two: assert 2 == 3"),  # same deterministic error after edit
                    (True, "All tests passed."),
                ]
            )

        def execute_tool(self, tool_name: str, arguments: dict[str, Any], **_kwargs: Any) -> object:
            res = super().execute_tool(tool_name, arguments)
            assert isinstance(res, SimpleNamespace)
            if tool_name == "run_tests":
                ok, out = next(self._test_outcomes)
                res.success = ok
                res.output = out
                res.error_code = None if ok else "CMP-TOOL-0008"
            else:
                res.success = True
                res.output = f"patched step {arguments.get('step')}"
            return res

    tracker = BudgetTracker()
    monkeypatch.setattr(
        "sidecar.ai.routing.chat_decision_preflight.apply_budget_check",
        lambda messages, _config, _engine, **_kwargs: (messages, None, tracker),
    )
    script = [
        ToolCallRequest(tool_id="run_tests", arguments={"cmd": "pytest"}, call_id="t1"),
        ToolCallRequest(tool_id="patch_code", arguments={"step": 1}, call_id="e1"),
        ToolCallRequest(tool_id="run_tests", arguments={"cmd": "pytest"}, call_id="t2"),
        ToolCallRequest(tool_id="patch_code", arguments={"step": 2}, call_id="e2"),
        ToolCallRequest(tool_id="run_tests", arguments={"cmd": "pytest"}, call_id="t3"),
        ToolCallRequest(tool_id="patch_code", arguments={"step": 3}, call_id="e3"),
        ToolCallRequest(tool_id="run_tests", arguments={"cmd": "pytest"}, call_id="t4"),
    ]
    plans = [
        _ToolPlan(
            result=GenerationResult(
                content="", finish_reason="tool_calls",
                tool_calls=(call,), usage=GenerationUsage(output_tokens=80),
            )
        )
        for call in script
    ] + [_ToolPlan(result=GenerationResult(content="All tests now pass.", finish_reason="stop"))]

    engine = _ToolLoopEngine(plans=plans)
    client = _TddClient()
    router = _build_router(
        engine=engine, mcp_client=client, max_tools_per_turn=50,
        extra_snapshot_tools=("run_tests", "patch_code"),
    )
    router._config = replace(router._config, feature_flags={"token_budget": True})
    decision = router.build_chat_decision(
        request_id="req_tdd_no_false_positive",
        messages=[{"role": "user", "content": "Fix the failing tests."}],
        latest_user_content="Fix the failing tests.",
        mode="assist",
        approvals_pre_granted=True,
        runtime=LoopRuntime(
            request_id="req_tdd_no_false_positive",
            max_iterations=15,
            observation_store=ToolObservationStore(),
        ),
    )

    assert len(client.executions) == 7
    assert decision.response_text == "All tests now pass."


def test_real_tool_loop_allows_pending_polls_and_changing_outputs_with_observation_store(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """With token_budget ON and ToolObservationStore wired, 5 pending polls or 5
    changing outputs for the same tool+args must complete without false stops."""
    for outputs in (
        ['{"state":"running","job_id":"j1"}'] * 5,
        [f"value={index}" for index in range(5)],
    ):
        tracker = BudgetTracker()
        monkeypatch.setattr(
            "sidecar.ai.routing.chat_decision_preflight.apply_budget_check",
            lambda messages, _config, _engine, _t=tracker, **_kwargs: (messages, None, _t),
        )
        plans = [
            _ToolPlan(
                result=GenerationResult(
                    content="", finish_reason="tool_calls",
                    tool_calls=(
                        ToolCallRequest(
                            tool_id="grep_search",
                            arguments={"path": "status.txt", "pattern": "done"},
                            call_id=f"call_ok_{index}",
                        ),
                    ),
                    usage=GenerationUsage(output_tokens=65),
                )
            )
            for index in range(5)
        ] + [_ToolPlan(result=GenerationResult(content="Finished cleanly.", finish_reason="stop"))]
        engine = _ToolLoopEngine(plans=plans)
        client = _ScriptedGrepClient(outputs=outputs)
        router = _build_router(
            engine=engine, mcp_client=client, max_tools_per_turn=50,
            extra_snapshot_tools=("grep_search",),
        )
        router._config = replace(router._config, feature_flags={"token_budget": True})
        decision = router.build_chat_decision(
            request_id="req_prod_no_false_positive",
            messages=[{"role": "user", "content": "Wait for completion."}],
            latest_user_content="Wait for completion.",
            mode="assist",
            approvals_pre_granted=True,
            runtime=LoopRuntime(
                request_id="req_prod_no_false_positive",
                max_iterations=15,
                observation_store=ToolObservationStore(),
            ),
        )
        assert len(client.executions) == 5
        assert decision.response_text == "Finished cleanly."


def test_real_tool_loop_stops_terminally_when_model_ignores_cycle_hint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """If the model keeps emitting the period-3 cycle even after the first DEGRADE
    hint, StopController escalates to a terminal STOP instead of looping forever."""
    tracker = BudgetTracker()
    monkeypatch.setattr(
        "sidecar.ai.routing.chat_decision_preflight.apply_budget_check",
        lambda messages, _config, _engine, **_kwargs: (messages, None, tracker),
    )
    patterns = ("shared/projector", "projector", "require.*projector")
    plans = [
        _ToolPlan(
            result=GenerationResult(
                content="", finish_reason="tool_calls",
                tool_calls=(
                    ToolCallRequest(
                        tool_id="grep_search",
                        arguments={"path": "helper.js", "pattern": patterns[index % 3]},
                        call_id=f"call_stubborn_{index}",
                    ),
                ),
                usage=GenerationUsage(output_tokens=65),
            )
        )
        for index in range(30)
    ]
    engine = _ToolLoopEngine(plans=plans)
    client = _ScriptedGrepClient()
    router = _build_router(
        engine=engine, mcp_client=client, max_tools_per_turn=50,
        extra_snapshot_tools=("grep_search",),
    )
    router._config = replace(router._config, feature_flags={"token_budget": True})
    events: list[object] = []
    decision = router.build_chat_decision(
        request_id="req_prod_p3_terminal_stop",
        messages=[{"role": "user", "content": "Review commit 91782d5."}],
        latest_user_content="Review commit 91782d5.",
        mode="assist",
        approvals_pre_granted=True,
        runtime=LoopRuntime(
            emit=events.append,
            request_id="req_prod_p3_terminal_stop",
            max_iterations=30,
            observation_store=ToolObservationStore(),
        ),
    )

    # 9 calls trigger the first DEGRADE hint (period-3 x 3); after the hint
    # resets the rolling window while retaining turn-wide seen signatures,
    # 8 more repeated already-seen calls escalate to terminal STOP (call 17).
    assert len(client.executions) == 17
    assert "Detected repeated tool calls" in decision.response_text
    assert any(
        isinstance(event, StopEvent) and event.code == CMP_LOOP_CYCLE_DETECTED
        for event in events
    )
