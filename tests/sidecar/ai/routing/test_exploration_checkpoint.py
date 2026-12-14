"""Exploration checkpoint: a long read-only run on a local engine must report.

Regression for sess_1796960987055_1b336d606568 (2026-12-10): Qwen4-35B made 236
read-only calls without a line to the user; every call was new, so the cycle and
repeat checks stayed silent. The replay fixture holds only tool names and the
length of visible text per round (no prompt, path or output content).
"""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from sidecar.ai.error_codes import CMP_LOOP_STUCK_SUSPECTED
from sidecar.ai.routing import exploration_checkpoint as ec
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.loop_stop import (
    EXPLORATION_WIND_DOWN_AFTER,
    EXPLORATION_WIND_DOWN_HINT,
    LoopState,
    StopController,
    StopDecision,
)
from sidecar.ai.routing.tool_observation import ToolObservationStore
from sidecar.ai.tools.models import GenerationResult, GenerationUsage, ToolCallRequest
from tests.sidecar.ai.routing.test_loop_stop_cycles import _ScriptedGrepClient
from tests.sidecar.ai.routing.test_tool_loop import _build_router, _ToolLoopEngine, _ToolPlan

_FIXTURES = json.loads(
    (Path(__file__).parent / "fixtures" / "exploration_rounds.json").read_text(encoding="utf-8")
)


def _loop(enabled: bool = True) -> SimpleNamespace:
    return SimpleNamespace(
        exploration_checkpoint_enabled=enabled,
        exploration_streak=0,
        working_messages=[],
        runtime=LoopRuntime(request_id="req_exploration"),
    )


def _calls(*names: str) -> list[ToolCallRequest]:
    return [ToolCallRequest(tool_id=name, arguments={}, call_id=f"c{i}") for i, name in enumerate(names)]


def _replay(rounds: list) -> tuple[int, int | None, int | None]:
    """Max streak, first nudge round and first wind-down round over a fixture."""
    loop = _loop()
    peak, nudge_at, wind_at = 0, None, None
    for index, (names, _visible_text_len) in enumerate(rounds, start=1):
        before = len(loop.working_messages)
        ec.observe_round(loop, _calls(*names))
        peak = max(peak, loop.exploration_streak)
        if nudge_at is None and len(loop.working_messages) > before:
            nudge_at = index
        if wind_at is None and loop.exploration_streak >= EXPLORATION_WIND_DOWN_AFTER:
            wind_at = index
    return peak, nudge_at, wind_at


def test_streak_counts_only_read_only_rounds() -> None:
    assert ec.next_streak(3, ["read_file", "grep_search"]) == 4
    assert ec.next_streak(3, ["read_file", "edit_file"]) == 0
    assert ec.next_streak(3, ["run_command"]) == 0
    assert ec.next_streak(3, []) == 0


def test_nudge_is_appended_once_and_rearms_after_other_work() -> None:
    loop = _loop()
    for _ in range(ec.NUDGE_AFTER + 5):
        ec.observe_round(loop, _calls("read_file"))
    assert loop.working_messages == [{"role": "user", "content": ec.NUDGE}]
    ec.observe_round(loop, _calls("edit_file"))
    assert loop.exploration_streak == 0
    for _ in range(ec.NUDGE_AFTER):
        ec.observe_round(loop, _calls("grep_search"))
    assert len(loop.working_messages) == 2


def test_disabled_loop_never_counts() -> None:
    loop = _loop(enabled=False)
    for _ in range(EXPLORATION_WIND_DOWN_AFTER + 1):
        ec.observe_round(loop, _calls("read_file"))
    assert loop.exploration_streak == 0 and loop.working_messages == []


def test_enabled_is_local_profile_only_and_has_a_kill_switch(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("sidecar.ai.routing.iteration_limits.loop_profile_name", lambda _c: "local")
    monkeypatch.delenv(ec.FLAG, raising=False)
    assert ec.enabled(object()) is True
    monkeypatch.setenv(ec.FLAG, "0")
    assert ec.enabled(object()) is False
    monkeypatch.delenv(ec.FLAG)
    monkeypatch.setattr("sidecar.ai.routing.iteration_limits.loop_profile_name", lambda _c: "cloud")
    assert ec.enabled(object()) is False


def test_stop_controller_winds_down_once_at_the_threshold() -> None:
    controller = StopController(LoopRuntime(request_id="req_exploration_stop"))
    below = LoopState(iteration=90, max_iterations=300, elapsed_seconds=1.0,
                      exploration_streak=EXPLORATION_WIND_DOWN_AFTER - 1)
    assert controller.evaluate(below) is None
    at = LoopState(iteration=90, max_iterations=300, elapsed_seconds=1.0,
                   exploration_streak=EXPLORATION_WIND_DOWN_AFTER)
    reason = controller.evaluate(at)
    assert reason is not None
    assert reason.decision is StopDecision.DEGRADE
    assert reason.code == CMP_LOOP_STUCK_SUSPECTED
    assert reason.user_hint == EXPLORATION_WIND_DOWN_HINT
    spent = LoopState(iteration=90, max_iterations=300, elapsed_seconds=1.0,
                      exploration_streak=EXPLORATION_WIND_DOWN_AFTER, cycle_hint_attempted=True)
    assert controller.evaluate(spent) is None


@pytest.mark.parametrize(("name", "nudge", "wind"), [
    ("stalled_bug_hunt_2026_12_10", 44, 84),  # silent: 236 rounds, no answer
    ("narrating_review_ab_head_2026_12_11", 57, 97),  # narrated each read, 189 rounds, no answer
])
def test_replay_of_stalled_turns_nudges_then_winds_down(name: str, nudge: int, wind: int) -> None:
    peak, nudge_at, wind_at = _replay(_FIXTURES[name])
    assert peak > EXPLORATION_WIND_DOWN_AFTER
    assert (nudge_at, wind_at) == (nudge, wind)


@pytest.mark.parametrize("name", ["qwen4_overview_2026_12_06", "opus_implementation_2026_11_20"])
def test_replay_of_healthy_long_turns_never_nudges(name: str) -> None:
    peak, nudge_at, wind_at = _replay(_FIXTURES[name])
    assert peak < ec.NUDGE_AFTER  # healthy turns peaked at 7 and 21
    assert nudge_at is None and wind_at is None


class _EndlessGrepEngine(_ToolLoopEngine):
    """Greps a new pattern every round, silently, for as long as grep_search is offered."""

    def __init__(self) -> None:
        super().__init__(plans=[])
        self.emitted = 0

    def _next_plan(self) -> _ToolPlan:
        latest = self.requests[-1] if self.requests else {}
        offered = [(t.get("function") or {}).get("name") or t.get("name") for t in latest.get("tools") or []]
        if "grep_search" not in offered:
            return _ToolPlan(result=GenerationResult(content="Findings so far, unverified.", finish_reason="stop"))
        self.emitted += 1
        return _ToolPlan(result=GenerationResult(
            content="", finish_reason="tool_calls",
            tool_calls=(ToolCallRequest(tool_id="grep_search",
                                        arguments={"pattern": f"symbol_{self.emitted}", "path": "src"},
                                        call_id=f"call_g{self.emitted}"),),
            usage=GenerationUsage(output_tokens=40),
        ))


def test_real_tool_loop_nudges_then_winds_down_an_endless_silent_search(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("sidecar.ai.routing.iteration_limits.loop_profile_name", lambda _c: "local")
    monkeypatch.delenv(ec.FLAG, raising=False)
    engine = _EndlessGrepEngine()
    client = _ScriptedGrepClient(outputs=[f"src/m{i}.py:1: symbol_{i}" for i in range(1, 200)])
    router = _build_router(engine=engine, mcp_client=client, max_tools_per_turn=200,
                           extra_snapshot_tools=("grep_search",))
    decision = router.build_chat_decision(
        request_id="req_endless_search",
        messages=[{"role": "user", "content": "Find a bug."}],
        latest_user_content="Find a bug.",
        mode="assist",
        approvals_pre_granted=True,
        runtime=LoopRuntime(request_id="req_endless_search", max_iterations=200,
                            observation_store=ToolObservationStore()),
    )
    assert len(client.executions) == EXPLORATION_WIND_DOWN_AFTER
    assert decision.response_text == "Findings so far, unverified."
    requests = [json.dumps(req) for req in engine.requests]
    first_nudged = next(i for i, req in enumerate(requests) if "Harness note" in req)
    assert first_nudged == ec.NUDGE_AFTER  # request after the 40th round carries it, tools still offered
    assert "grep_search" in requests[first_nudged]
    assert any(EXPLORATION_WIND_DOWN_HINT[:40] in req for req in requests)
