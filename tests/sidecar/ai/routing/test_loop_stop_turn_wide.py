"""Regression tests for turn-wide zero-novelty detection of long-period tool loops.

Covers ``sess_1796947514738_889fb7903f24`` where a model walked ~30 files grepping
``_pending_result`` repeatedly: every 12-batch sliding window looked 100% unique,
so turn-wide seen-signature streak (>= 8) and saturated rolling window (>= 13/16)
catch the loop early without false-positiving on legitimate re-reads after edits.
"""

from __future__ import annotations

import json
from dataclasses import replace
from types import SimpleNamespace

import pytest

from sidecar.ai.context.token_budget import BudgetTracker
from sidecar.ai.error_codes import CMP_LOOP_CYCLE_DETECTED
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.loop_stop import (
    LoopState,
    StopController,
    StopDecision,
    advance_cycle_history,
)
from sidecar.ai.routing.tool_observation import ToolObservationStore
from sidecar.ai.tools.models import GenerationResult, GenerationUsage, ToolCallRequest
from tests.sidecar.ai.routing.test_loop_stop_cycles import _ScriptedGrepClient
from tests.sidecar.ai.routing.test_tool_loop import (
    _build_router,
    _ToolLoopEngine,
    _ToolPlan,
)


def _grep(path: str, pattern: str, idx: int) -> ToolCallRequest:
    return ToolCallRequest(
        tool_id="grep_search",
        arguments={"path": path, "pattern": pattern},
        call_id=f"c_{idx}",
    )


def _outcome(call_id: str, output: str) -> SimpleNamespace:
    return SimpleNamespace(call_id=call_id, output=output, metadata={})


def test_long_period_directory_walk_caught_by_turn_wide_seen_streak() -> None:
    """A period-25 file-by-file grep walk looks 100% unique inside the 12-batch
    sliding window, yet every call on lap 2 repeats an earlier identical output.
    Turn-wide seen-signature streak catches it after 8 wasted calls on lap 2."""
    controller = StopController(LoopRuntime(request_id="req_long_period_walk"))
    loop = SimpleNamespace(
        current_tool_signatures=None,
        seen_tool_signatures={},
        repeated_seen_streak=0,
        repeated_seen_window=(),
    )
    history: tuple[tuple[str, ...], ...] = ()
    errors: tuple[str, ...] = ()
    files = [f"sidecar/ai/routing/mod_{i:02d}.py" for i in range(25)]

    # Lap 1: all 25 distinct files produce novel signatures — zero stops.
    for idx, path in enumerate(files):
        call = _grep(path, "_pending_result", idx)
        outcome = _outcome(call.call_id, f"No matches in {path}")
        history, errors = advance_cycle_history(
            loop, history, errors, (call,), None, (outcome,), result_aware=True
        )
        assert controller.evaluate(
            LoopState(
                iteration=idx + 1,
                max_iterations=200,
                elapsed_seconds=1.0,
                last_tool_calls=(call,),
                tool_call_history=history,
                current_tool_signatures=loop.current_tool_signatures,
                repeated_seen_streak=loop.repeated_seen_streak,
                repeated_seen_window=loop.repeated_seen_window,
            )
        ) is None

    # Lap 2: first 7 repeated files stay below threshold 8; 8th triggers DEGRADE.
    reason = None
    triggered_at = None
    for idx, path in enumerate(files[:10]):
        call = _grep(path, "_pending_result", 100 + idx)
        outcome = _outcome(call.call_id, f"No matches in {path}")
        history, errors = advance_cycle_history(
            loop, history, errors, (call,), None, (outcome,), result_aware=True
        )
        reason = controller.evaluate(
            LoopState(
                iteration=26 + idx,
                max_iterations=200,
                elapsed_seconds=2.0,
                last_tool_calls=(call,),
                tool_call_history=history,
                current_tool_signatures=loop.current_tool_signatures,
                repeated_seen_streak=loop.repeated_seen_streak,
                repeated_seen_window=loop.repeated_seen_window,
            )
        )
        if reason is not None:
            triggered_at = idx + 1
            break

    assert triggered_at == 8
    assert reason is not None
    assert reason.decision is StopDecision.DEGRADE
    assert reason.code == CMP_LOOP_CYCLE_DETECTED
    assert "earlier in this turn" in reason.user_hint


def test_jittered_long_period_loop_caught_by_saturated_seen_window() -> None:
    """Interleaving 1 stray novel file every 5 repeats defeats a pure consecutive
    streak; the 13/16 rolling zero-novelty window still catches the loop."""
    controller = StopController(LoopRuntime(request_id="req_jittered_long_walk"))
    loop = SimpleNamespace(
        current_tool_signatures=None,
        seen_tool_signatures={},
        repeated_seen_streak=0,
        repeated_seen_window=(),
    )
    history: tuple[tuple[str, ...], ...] = ()
    errors: tuple[str, ...] = ()

    for i in range(20):
        call = _grep(f"f{i}.py", "_pending_result", i)
        history, errors = advance_cycle_history(
            loop, history, errors, (call,), None,
            (_outcome(call.call_id, "No matches"),), result_aware=True,
        )

    sequence = (
        [f"f{i}.py" for i in range(5)]
        + ["stray_a.py"]
        + [f"f{i}.py" for i in range(5, 10)]
        + ["stray_b.py"]
        + [f"f{i}.py" for i in range(10, 14)]
    )
    reason = None
    for idx, path in enumerate(sequence):
        call = _grep(path, "_pending_result", 100 + idx)
        history, errors = advance_cycle_history(
            loop, history, errors, (call,), None,
            (_outcome(call.call_id, "No matches"),), result_aware=True,
        )
        reason = controller.evaluate(
            LoopState(
                iteration=21 + idx,
                max_iterations=200,
                elapsed_seconds=2.0,
                last_tool_calls=(call,),
                tool_call_history=history,
                current_tool_signatures=loop.current_tool_signatures,
                repeated_seen_streak=loop.repeated_seen_streak,
                repeated_seen_window=loop.repeated_seen_window,
            )
        )
        if reason is not None:
            break

    assert loop.repeated_seen_streak < 8
    assert reason is not None
    assert reason.decision is StopDecision.DEGRADE
    assert reason.code == CMP_LOOP_CYCLE_DETECTED


def test_legitimate_reread_with_changed_output_resets_seen_streak() -> None:
    """Re-running previously seen tools after an edit changes output (novel
    digest) or executes a novel edit, resetting the turn-wide repeat streak."""
    controller = StopController(LoopRuntime(request_id="req_reread_ok"))
    loop = SimpleNamespace(
        current_tool_signatures=None,
        seen_tool_signatures={},
        repeated_seen_streak=0,
        repeated_seen_window=(),
    )
    history: tuple[tuple[str, ...], ...] = ()
    errors: tuple[str, ...] = ()

    for i in range(10):
        call = _grep(f"src_{i}.py", "needle", i)
        history, errors = advance_cycle_history(
            loop, history, errors, (call,), None,
            (_outcome(call.call_id, "old hit"),), result_aware=True,
        )

    for idx in range(5):
        call = _grep(f"src_{idx}.py", "needle", 50 + idx)
        history, errors = advance_cycle_history(
            loop, history, errors, (call,), None,
            (_outcome(call.call_id, "old hit"),), result_aware=True,
        )
        assert controller.evaluate(
            LoopState(
                iteration=11 + idx, max_iterations=100, elapsed_seconds=1.0,
                last_tool_calls=(call,), tool_call_history=history,
                current_tool_signatures=loop.current_tool_signatures,
                repeated_seen_streak=loop.repeated_seen_streak,
                repeated_seen_window=loop.repeated_seen_window,
            )
        ) is None

    changed_call = _grep("src_5.py", "needle", 60)
    history, errors = advance_cycle_history(
        loop, history, errors, (changed_call,), None,
        (_outcome(changed_call.call_id, "updated hit after edit"),), result_aware=True,
    )
    assert loop.repeated_seen_streak == 0

    for idx in range(6, 10):
        call = _grep(f"src_{idx}.py", "needle", 70 + idx)
        history, errors = advance_cycle_history(
            loop, history, errors, (call,), None,
            (_outcome(call.call_id, "old hit"),), result_aware=True,
        )
        assert controller.evaluate(
            LoopState(
                iteration=20 + idx, max_iterations=100, elapsed_seconds=1.0,
                last_tool_calls=(call,), tool_call_history=history,
                current_tool_signatures=loop.current_tool_signatures,
                repeated_seen_streak=loop.repeated_seen_streak,
                repeated_seen_window=loop.repeated_seen_window,
            )
        ) is None


def test_real_tool_loop_catches_long_period_pending_result_grep_walk(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """End-to-end replay of sess_1796947514738_889fb7903f24: model walks 15
    distinct files grepping `_pending_result` twice with token_budget enabled.
    The loop degrades with a summarize hint on lap 2 and finishes gracefully."""
    tracker = BudgetTracker()
    monkeypatch.setattr(
        "sidecar.ai.routing.chat_decision_preflight.apply_budget_check",
        lambda messages, _config, _engine, **_kwargs: (messages, None, tracker),
    )
    files = [f"sidecar/ai/routing/file_{i:02d}.py" for i in range(15)]
    plans = [
        _ToolPlan(
            result=GenerationResult(
                content="",
                finish_reason="tool_calls",
                tool_calls=(
                    ToolCallRequest(
                        tool_id="grep_search",
                        arguments={"pattern": "_pending_result", "path": files[idx % 15]},
                        call_id=f"call_walk_{idx}",
                    ),
                ),
                usage=GenerationUsage(output_tokens=50),
            )
        )
        for idx in range(23)
    ] + [
        _ToolPlan(
            result=GenerationResult(
                content="Review complete after pause.",
                finish_reason="stop",
                usage=GenerationUsage(output_tokens=40),
            )
        )
    ]
    engine = _ToolLoopEngine(plans=plans)
    client = _ScriptedGrepClient()
    router = _build_router(
        engine=engine, mcp_client=client, max_tools_per_turn=60,
        extra_snapshot_tools=("grep_search",),
    )
    router._config = replace(router._config, feature_flags={"token_budget": True})

    decision = router.build_chat_decision(
        request_id="req_prod_long_walk",
        messages=[{"role": "user", "content": "Review commit eab254e79."}],
        latest_user_content="Review commit eab254e79.",
        mode="assist",
        approvals_pre_granted=True,
        runtime=LoopRuntime(
            request_id="req_prod_long_walk",
            max_iterations=50,
            observation_store=ToolObservationStore(),
        ),
    )

    assert len(client.executions) == 23
    assert decision.response_text == "Review complete after pause."
    assert any("earlier in this turn" in json.dumps(req) for req in engine.requests)
