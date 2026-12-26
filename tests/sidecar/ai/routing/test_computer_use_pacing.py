"""Row 258: Computer Use pacing, action-loop repetition guard, recovery, and shared headroom."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

from sidecar.ai.routing.computer_use_pacing import (
    ComputerUsePacingState,
    build_repetition_recovery_messages,
    handle_repetition_checkpoint,
    is_repetition_checkpoint,
    strip_repetitive_tail,
)
from sidecar.ai.routing.iteration_limits import (
    BROWSER_USE_TURN_STEPS,
    COMPUTER_USE_TOOL_ID,
    COMPUTER_USE_TURN_HEADROOM_STEPS,
    COMPUTER_USE_TURN_STEPS,
    MAX_CHECKPOINTED_TOOL_CALLS,
    turn_tool_call_limit,
)
from sidecar.ai.routing.router import ToolExecutionOutcome
from sidecar.ai.routing.thinking_checkpoint import (
    _ensure_repetition_stop_explained,
    _thinking_budget_fallback_response,
    build_checkpoint_messages,
)
from sidecar.ai.thinking_guard import ThinkingRepetitionGuard
from sidecar.ai.tools.models import GenerationResult, ToolCallRequest


def _local_engine(efforts: tuple[str, ...] = ("none", "low", "medium", "high", "xhigh")) -> Any:
    return SimpleNamespace(capabilities={"reasoning": True, "reasoning_efforts": list(efforts)})


def _cfg(engine_type: str = "openai-compatible", max_tools: int = 500) -> Any:
    return SimpleNamespace(engine_type=engine_type, max_tools_per_turn=max_tools, cloud_max_tools_per_turn=max_tools)


def _computer_outcome(
    call_id: str,
    *,
    status: str = "done",
    screen_changed: bool | None = True,
    summary: str = "Computer: click game done",
    picture: bool = True,
) -> ToolExecutionOutcome:
    lines = [f"Computer click: {status}"]
    if picture:
        if screen_changed is None:
            lines.append("Picture: 1280 x 720 pixels; signature sig1")
        else:
            lines.append(
                f"Picture: 1280 x 720 pixels; signature sig1, screen changed: {'yes' if screen_changed else 'no'}"
            )
    return ToolExecutionOutcome(
        call_id=call_id,
        tool_name="computer",
        success=(status == "done"),
        output="\n".join(lines),
        metadata={"result_kind": "computer", "status": status, "step_summary": summary},
    )


# ---- 1. Effort pacing policy ---------------------------------------------------------------------


def test_effort_pacing_activates_only_after_real_computer_result_and_respects_bounds() -> None:
    engine = _local_engine()
    cfg = _cfg("openai-compatible")
    pacing = ComputerUsePacingState()

    # Offering the tool alone changes nothing.
    assert pacing.resolve_effort(owner_effort="xhigh", engine=engine, config=cfg) == ("xhigh", "owner_selected")

    # After a real computer result, routine local action selection uses Low.
    click = ToolCallRequest(tool_id="computer", call_id="c1", arguments={"action": "click", "x": 100, "y": 100})
    assert pacing.observe_round(outcomes=[_computer_outcome("c1", screen_changed=True)], calls=[click]) is True
    assert pacing.resolve_effort(owner_effort="xhigh", engine=engine, config=cfg) == ("low", "computer_routine")

    # Respects lower or disabled owner effort.
    assert pacing.resolve_effort(owner_effort="none", engine=engine, config=cfg) == ("none", "owner_floor")
    assert pacing.resolve_effort(owner_effort="minimal", engine=engine, config=cfg) == ("minimal", "owner_floor")
    assert pacing.resolve_effort(owner_effort="low", engine=engine, config=cfg) == ("low", "owner_floor")

    # Cloud engines are untouched.
    assert pacing.resolve_effort(owner_effort="high", engine=engine, config=_cfg("chatgpt")) == ("high", "cloud_unchanged")
    assert pacing.resolve_effort(owner_effort="high", engine=engine, config=_cfg("api-provider")) == ("high", "cloud_unchanged")

    # Unsupported engine never assumes a requested effort took effect.
    no_caps_engine = SimpleNamespace(capabilities={})
    assert pacing.resolve_effort(owner_effort="high", engine=no_caps_engine, config=cfg) == ("high", "unsupported_effort")

    # Non-computer tool restores owner's selected effort.
    file_outcome = ToolExecutionOutcome(call_id="f1", tool_name="read_file", success=True, output="ok", metadata={})
    assert pacing.observe_round(outcomes=[file_outcome]) is True
    assert pacing.resolve_effort(owner_effort="xhigh", engine=engine, config=cfg) == ("xhigh", "owner_selected")


def test_steady_low_on_prefix_sensitive_local_and_nudge_on_stalled_attempts() -> None:
    engine = _local_engine()
    local_cfg = _cfg("openai-compatible")
    pacing = ComputerUsePacingState()
    working: list[dict[str, object]] = []
    click = ToolCallRequest(tool_id="computer", call_id="c1", arguments={"action": "click", "x": 200, "y": 150})
    click2 = ToolCallRequest(tool_id="computer", call_id="c2", arguments={"action": "click", "x": 202, "y": 148})

    # Two equivalent attempts with no screen change inject the append-only pacing note.
    assert pacing.observe_round(outcomes=[_computer_outcome("c1", screen_changed=False)], calls=[click], working_messages=working) is False
    assert not working
    assert pacing.observe_round(outcomes=[_computer_outcome("c2", screen_changed=False)], calls=[click2], working_messages=working) is False
    assert len(working) == 1
    assert "two equivalent computer attempts" in str(working[0]["content"]).lower()

    # On prefix-sensitive local engines (llama-server / openai-compatible), stay steady at Low
    # instead of bouncing to Medium and invalidating the KV cache.
    assert pacing.resolve_effort(owner_effort="xhigh", engine=engine, config=local_cfg) == ("low", "computer_routine")

    # Pause, resume, and stopped_by_user never request a mid-turn effort bump either.
    for status in ("paused_by_user", "resumed", "stopped_by_user"):
        pacing.reassessment_pending = False
        pacing.reassessment_used_in_episode = False
        pacing.observe_round(outcomes=[_computer_outcome("c_ctl", status=status, picture=False)], calls=[click])
        assert pacing.reassessment_pending is False
        assert pacing.resolve_effort(owner_effort="xhigh", engine=engine, config=local_cfg) == ("low", "computer_routine")

    # Productive repeated actions (e.g. drilling while state changes) reset the streak and inject no nudge.
    working.clear()
    for idx in range(3, 7):
        drill = ToolCallRequest(tool_id="computer", call_id=f"c{idx}", arguments={"action": "click", "x": 200, "y": 150})
        assert pacing.observe_round(outcomes=[_computer_outcome(f"c{idx}", screen_changed=True)], calls=[drill], working_messages=working) is True
    assert not working


def test_continuation_turn_seeds_steady_low_only_after_prior_computer_history() -> None:
    from sidecar.ai.routing.computer_use_pacing import computer_continuation
    from sidecar.ai.routing.tool_loop import maybe_seed_computer_pacing_state

    computer_tool = [{"type": "function", "function": {"name": "computer"}}]
    other_tool = [{"type": "function", "function": {"name": "read_file"}}]
    local_cfg = _cfg("openai-compatible")

    # Offering computer alone with no prior computer history does NOT seed pacing.
    fresh_msgs = [{"role": "user", "content": "Open Steam"}]
    assert computer_continuation(fresh_msgs) == ""
    assert maybe_seed_computer_pacing_state(computer_tool, fresh_msgs, local_cfg) is None

    # After a prior computer turn, a continuation prompt ("go") starts directly at steady Low.
    cont_msgs = [
        {"role": "user", "content": "Open Steam"},
        {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "function": {"name": "computer"}}]},
        {"role": "tool", "name": "computer", "tool_call_id": "c1", "content": "Computer: open Steam done"},
        {"role": "assistant", "content": "Steam is open."},
        {"role": "user", "content": "go"},
    ]
    assert computer_continuation(cont_msgs) == "continued"
    seeded = maybe_seed_computer_pacing_state(computer_tool, cont_msgs, local_cfg)
    assert seeded is not None
    assert seeded.resolve_effort(owner_effort="medium", engine=_local_engine(), config=local_cfg) == (
        "low",
        "computer_routine",
    )

    # Without the computer tool in payload, or on cloud engines, or after a later non-computer tool: no seed.
    assert maybe_seed_computer_pacing_state(other_tool, cont_msgs, local_cfg) is None
    assert maybe_seed_computer_pacing_state(computer_tool, cont_msgs, _cfg("chatgpt")) is None
    moved_on = [
        *cont_msgs,
        {"role": "assistant", "content": "", "tool_calls": [{"id": "r1", "function": {"name": "read_file"}}]},
        {"role": "tool", "name": "read_file", "tool_call_id": "r1", "content": "file text"},
        {"role": "assistant", "content": "Read it."},
        {"role": "user", "content": "next"},
    ]
    assert computer_continuation(moved_on) == ""
    assert maybe_seed_computer_pacing_state(computer_tool, moved_on, local_cfg) is None

    # A tool result row omitting `name` does not shadow the preceding assistant `computer` tool call.
    nameless_tool_msgs = [
        {"role": "user", "content": "Open Steam"},
        {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "function": {"name": "computer"}}]},
        {"role": "tool", "tool_call_id": "c1", "content": "Computer: open Steam done"},
        {"role": "assistant", "content": "Steam is open."},
        {"role": "user", "content": "go"},
    ]
    assert computer_continuation(nameless_tool_msgs) == "continued"


# ---- 2. Action-loop repetition guard & false-stop replay -----------------------------------------


def test_action_loop_guard_detects_varied_short_action_declarations_within_5s() -> None:
    now = [0.0]
    guard = ThinkingRepetitionGuard(
        max_chars=32_000,
        action_loop_check=True,
        clock=lambda: now[0],
    )
    # Useful opening reasoning before loop onset.
    prefix = "The inventory panel is open on the right side and shows 14 ore units.\n"
    assert guard.feed(prefix) is False

    varied_loop = [
        "Let's click the recall button at 420, 310.\n",
        "Actually let me click 420, 310 now.\n",
        "Okay I'll click the recall button at 420 310.\n",
        "Now going to click 420 310.\n",
        "Let's try clicking recall at 420, 310.\n",
    ]
    tripped = False
    for idx, line in enumerate(varied_loop):
        now[0] = 1.2 * idx  # reaches 4.8s..6.0s from onset
        if idx == len(varied_loop) - 1:
            now[0] = 5.2
        if guard.feed(line):
            tripped = True
            break
    assert tripped is True
    assert guard.first_trip_reason == "repetition"
    assert guard.trip_subreason == "action_loop"
    assert guard.repetition_onset_offset_chars is not None
    assert guard.repetition_onset_offset_chars >= len(prefix) - 2
    assert guard.verdict_data()["trip_subreason"] == "action_loop"


def test_action_loop_guard_stays_off_by_default_and_avoids_false_stops_on_planning_data_and_code() -> None:
    # Off by default outside Computer Use.
    default_guard = ThinkingRepetitionGuard(max_chars=32_000)
    spiral = "Let's click 420 310. " * 10
    assert default_guard.feed(spiral) is False

    # Opt-in ON: legitimate planning, repetitive tabular data, and code must NOT falsely trip.
    legit_planning = (
        "First inspect the config loader in services/shell-config-service.js.\n"
        "Next check how renderer-settings-tool-config.js renders the toggle row.\n"
        "Then verify shell-config-normalizers.js rejects 0 and negative values.\n"
        "After that wire getMaxStepsPerTurn through computer-use-composition.js.\n"
        "Finally update iteration_limits.py to keep 1090 compatibility headroom.\n"
        "Check that changed-settings review shows No computer step limit as default.\n"
    )
    repetitive_data = (
        "| item | qty | price | total |\n"
        "| iron_ore | 10 | 5 | 50 |\n"
        "| copper_ore | 12 | 4 | 48 |\n"
        "| silver_ore | 8 | 15 | 120 |\n"
        "| gold_ore | 3 | 50 | 150 |\n"
        "| titanium | 2 | 90 | 180 |\n"
        "| quartz | 20 | 3 | 60 |\n"
    )
    code_sample = (
        "```python\n"
        "def click_button(x, y):\n"
        "    return send_click(x, y)\n"
        "def click_button_b(x, y):\n"
        "    return send_click(x, y)\n"
        "def click_button_c(x, y):\n"
        "    return send_click(x, y)\n"
        "def click_button_d(x, y):\n"
        "    return send_click(x, y)\n"
        "```\n"
    )
    for label, sample in [("planning", legit_planning), ("data", repetitive_data), ("code", code_sample)]:
        guard = ThinkingRepetitionGuard(max_chars=32_000, action_loop_check=True)
        for line in sample.splitlines(keepends=True):
            assert guard.feed(line) is False, f"false stop on {label}: {line!r}"


# ---- 3. Repetition recovery, streak vs hard total, forced-stop explanation -----------------------


def test_repetition_checkpoint_omits_tail_retries_once_at_minimal_effort_and_explains_exhaustion() -> None:
    rep_result = GenerationResult(
        content="",
        finish_reason="thinking_budget",
        thinking_text="Verified hub screen. Let's click 420 310. Let's click 420 310.",
        thinking_guard_reason="repetition",
        thinking_repetition_onset_chars=21,
    )
    budget_result = GenerationResult(
        content="",
        finish_reason="thinking_budget",
        thinking_text="Long productive analysis...",
        thinking_guard_reason="char_limit",
    )
    assert is_repetition_checkpoint(rep_result) is True
    assert is_repetition_checkpoint(budget_result) is False
    assert strip_repetitive_tail(rep_result.thinking_text, rep_result.thinking_repetition_onset_chars) == "Verified hub screen."

    # Ordinary char_limit recovery still uses build_checkpoint_messages (preserves carry).
    ordinary = build_checkpoint_messages(budget_result.thinking_text)
    assert any("Long productive analysis" in str(m.get("content")) for m in ordinary)

    # Repetition recovery omits the repetitive tail and includes takeover reobserve rule when set.
    msgs = build_repetition_recovery_messages(
        objective="Bank the ore in the hub",
        verified_progress="- Computer: focus game done",
        latest_observation="Computer: click game done; screen changed: no",
        after_takeover=True,
    )
    content = str(msgs[0]["content"])
    assert "Let's click 420 310" not in content
    assert "Bank the ore in the hub" in content
    assert "Computer: focus game done" in content
    assert "fresh screenshot before sending any input" in content

    # Forced-stop explanation is preserved even on summary-only output.
    assert "repetition loop" in _ensure_repetition_stop_explained("Verified 23 m depth; recall remaining.").lower()
    assert "repetition loop" in _thinking_budget_fallback_response(rep_result, reason="repetition_exhausted").lower()


def test_consecutive_repetition_streak_resets_on_verified_progress_while_hard_total_persists(monkeypatch: Any) -> None:
    wind_downs: list[str] = []

    def _fake_wind_down(_loop: Any, _result: Any, *, reason: str) -> str:
        wind_downs.append(reason)
        return f"wound_down:{reason}"

    monkeypatch.setattr(
        "sidecar.ai.routing.thinking_checkpoint.thinking_budget_exhausted_wind_down",
        _fake_wind_down,
    )
    monkeypatch.setattr(
        "sidecar.ai.routing.tool_loop.tool_loop_compaction.check_checkpoint_context",
        lambda *_a, **_k: None,
    )

    pacing = ComputerUsePacingState(has_computer_result=True, last_tool_was_computer=True)
    loop = SimpleNamespace(
        consecutive_repetition_recoveries=0,
        total_repetition_recoveries=0,
        thinking_budget_checkpoints=0,
        computer_pacing=pacing,
        reasoning_effort="xhigh",
        kernel=SimpleNamespace(_engine=_local_engine(), _config=_cfg()),
        working_messages=[],
        latest_user_content="Mine to 25m",
        tool_payload=[],
        max_iterations=10,
        iteration_total=10,
        runtime=SimpleNamespace(next_reasoning_phase_summary=None, next_thinking_budget_scale=None),
        request_id="req-rep",
        session_id="sess-rep",
    )
    rep = GenerationResult(finish_reason="thinking_budget", thinking_guard_reason="repetition")

    # 1st repetition -> retries once at minimal supported effort ("none").
    assert handle_repetition_checkpoint(loop, rep, limit=3, iteration=1) is None
    assert loop.consecutive_repetition_recoveries == 1
    assert loop.total_repetition_recoveries == 1
    assert pacing.resolve_effort(owner_effort="xhigh", engine=loop.kernel._engine, config=loop.kernel._config) == ("none", "repetition_retry")

    # 2nd consecutive repetition with NO progress -> exhausted immediately!
    assert handle_repetition_checkpoint(loop, rep, limit=3, iteration=2) == "wound_down:repetition_exhausted"
    assert wind_downs == ["repetition_exhausted"]

    # Verified progress resets only consecutive streak, NOT hard total.
    loop.consecutive_repetition_recoveries = 0
    assert handle_repetition_checkpoint(loop, rep, limit=3, iteration=3) is None
    assert loop.total_repetition_recoveries == 2
    loop.consecutive_repetition_recoveries = 0
    assert handle_repetition_checkpoint(loop, rep, limit=3, iteration=4) is None
    assert loop.total_repetition_recoveries == 3
    # Hard total now at limit (3) -> even after verified progress, next repetition stops.
    loop.consecutive_repetition_recoveries = 0
    assert handle_repetition_checkpoint(loop, rep, limit=3, iteration=5) == "wound_down:repetition_exhausted"


# ---- 4. Shared headroom compatibility (Section 1.3) ----------------------------------------------


def test_computer_headroom_is_named_fixed_at_60_and_never_exceeds_checkpoint_bound() -> None:
    assert COMPUTER_USE_TURN_HEADROOM_STEPS == 60
    assert COMPUTER_USE_TURN_STEPS == 60
    assert BROWSER_USE_TURN_STEPS == 30
    assert MAX_CHECKPOINTED_TOOL_CALLS == 1_990

    both = SimpleNamespace(executable_descriptor=lambda name: object() if name in ("browser", COMPUTER_USE_TOOL_ID) else None)
    comp_only = SimpleNamespace(executable_descriptor=lambda name: object() if name == COMPUTER_USE_TOOL_ID else None)
    none_tools = SimpleNamespace(executable_descriptor=lambda _name: None)

    assert turn_tool_call_limit(_cfg(max_tools=100), none_tools) == 100
    assert turn_tool_call_limit(_cfg(max_tools=100), comp_only) == 160
    assert turn_tool_call_limit(_cfg(max_tools=100), both) == 190
    assert turn_tool_call_limit(_cfg(max_tools=1000), both) == 1090
    assert turn_tool_call_limit(_cfg(max_tools=0), both) == 1_990
    assert turn_tool_call_limit(_cfg(max_tools=100_000), both) == 1_990


# ---- 5. Review-hardening regressions ------------------------------------------------------------


def test_real_local_engine_thinking_control_and_thinking_capability_drive_pacing() -> None:
    from sidecar.ai.engines.local_server_props import ThinkingControl
    from sidecar.ai.routing.computer_use_pacing import (
        minimal_supported_effort,
        supported_efforts_for_engine,
    )

    qwen4_engine = SimpleNamespace(
        capabilities={"thinking": True},
        _thinking_control=lambda: ThinkingControl(
            native_effort=True, toggle=True, effort_levels=("low", "high", "xhigh")
        ),
    )
    assert supported_efforts_for_engine(qwen4_engine, _cfg()) == ("none", "low", "high", "xhigh")

    pacing = ComputerUsePacingState(has_computer_result=True, last_tool_was_computer=True)
    assert pacing.resolve_effort(owner_effort="xhigh", engine=qwen4_engine, config=_cfg()) == (
        "low",
        "computer_routine",
    )
    pacing.reassessment_pending = True
    # Prefix-sensitive local engine holds steady Low even when reassessment_pending is set.
    assert pacing.resolve_effort(owner_effort="xhigh", engine=qwen4_engine, config=_cfg()) == (
        "low",
        "computer_routine",
    )
    # Non-prefix-sensitive non-cloud engine still allows one reassessment step within owner ceiling.
    assert pacing.resolve_effort(owner_effort="xhigh", engine=qwen4_engine, config=_cfg("custom-local")) == (
        "high",
        "computer_reassessment",
    )

    ollama_engine = SimpleNamespace(capabilities={"thinking": True})
    assert supported_efforts_for_engine(ollama_engine, _cfg("ollama")) == (
        "none",
        "low",
        "medium",
        "high",
    )

    plain_engine = SimpleNamespace(capabilities={"thinking": False})
    assert supported_efforts_for_engine(plain_engine, _cfg()) == ()
    assert minimal_supported_effort(owner_effort="high", engine=plain_engine, config=_cfg()) is None


def test_screenshot_does_not_reset_no_change_streak_and_input_variants_differ() -> None:
    pacing = ComputerUsePacingState()
    working: list[dict[str, object]] = []
    c1 = ToolCallRequest(call_id="c1", tool_id="computer", arguments={"action": "click", "x": 100, "y": 100, "hold_ms": 0})
    o1 = _computer_outcome(call_id="c1", screen_changed=False)
    assert pacing.observe_round(outcomes=[o1], calls=[c1], working_messages=working) is False
    assert pacing.no_change_streak == 1

    # Interleaved screenshot is neutral: does not reset streak or mark verified progress.
    c_shot = ToolCallRequest(call_id="c_shot", tool_id="computer", arguments={"action": "screenshot"})
    o_shot = _computer_outcome(call_id="c_shot", summary="Looked at window", screen_changed=None)
    assert pacing.observe_round(outcomes=[o_shot], calls=[c_shot], working_messages=working) is False
    assert pacing.no_change_streak == 1

    # Held click vs tap at same point is NOT an equivalent repeat.
    c_hold = ToolCallRequest(call_id="c_hold", tool_id="computer", arguments={"action": "click", "x": 100, "y": 100, "hold_ms": 400})
    o_hold = _computer_outcome(call_id="c_hold", screen_changed=False)
    pacing.observe_round(outcomes=[o_hold], calls=[c_hold], working_messages=working)
    assert pacing.no_change_streak == 1

    # Repeating the same held click triggers the 2-attempt nudge.
    c_hold2 = ToolCallRequest(call_id="c_hold2", tool_id="computer", arguments={"action": "click", "x": 102, "y": 101, "hold_ms": 400})
    o_hold2 = _computer_outcome(call_id="c_hold2", screen_changed=False)
    pacing.observe_round(outcomes=[o_hold2], calls=[c_hold2], working_messages=working)
    assert pacing.no_change_streak == 2
    assert len(working) == 1


def test_action_loop_guard_handles_inline_fences_and_alternating_short_clauses() -> None:
    now = [0.0]
    guard = ThinkingRepetitionGuard(
        max_chars=20_000,
        action_loop_check=True,
        action_loop_elapsed_seconds=5.0,
        clock=lambda: now[0],
    )
    # Inline fenced token must NOT latch _in_code_fence=True.
    assert guard.feed("Saw ```ok``` status.\n") is False
    clauses = [
        "Let's click the play button. ",
        "I'll press the play button. ",
        "Let's click the play button. ",
        "I'll press the play button. ",
        "Let's click the play button. ",
        "I'll press the play button. ",
    ]
    tripped = False
    for idx, clause in enumerate(clauses):
        now[0] = idx * 1.2
        if guard.feed(clause):
            tripped = True
            break
    assert tripped is True
    assert guard.first_trip_reason == "repetition"
    assert guard.trip_subreason == "action_loop"


def test_router_thinking_budget_result_preserves_repetition_reason_and_onset() -> None:
    from sidecar.ai.routing.generation_runtime_stream_phases import _thinking_budget_result

    guard = ThinkingRepetitionGuard(max_chars=20_000, action_loop_check=True)
    guard._trip("repetition", subreason="action_loop", onset_chars=42)
    state = SimpleNamespace(
        transition_phase=lambda _p: None,
        content_parts=[],
        thinking_parts=["prefix... repeated loop"],
        emitted_event_types={"chat.thinking"},
        thinking_guard=guard,
    )
    res, _ = _thinking_budget_result(state)
    assert res.finish_reason == "thinking_budget"
    assert res.thinking_guard_reason == "repetition"
    assert res.thinking_repetition_onset_chars == 42
    assert is_repetition_checkpoint(res) is True


def test_jb092_jb106_real_outcome_activates_pacing_and_missing_screen_changed_is_not_progress(
    monkeypatch: Any,
) -> None:
    from sidecar.ai.routing.tool_loop_calls_phases import _ToolCallRoundMixin

    monkeypatch.setattr("sidecar.ai.routing.tool_loop.write_progress.append_write_progress_nudge", lambda *_a, **_k: None)
    monkeypatch.setattr("sidecar.ai.routing.tool_loop.pending_todos.append_stale_checklist_reminder", lambda *_a, **_k: None)
    monkeypatch.setattr("sidecar.ai.routing.tool_call_retry.run_reflexive_retry", lambda **_k: (False, ()))

    class _FakeLoop(_ToolCallRoundMixin):
        def __init__(self) -> None:
            self.runtime = SimpleNamespace(streaming=False)
            self.tool_contract = None
            self.outcomes = [_computer_outcome("c1", screen_changed=False)]
            self.computer_pacing = None
            self.working_messages: list[dict[str, object]] = []
            self.consecutive_repetition_recoveries = 1
            self.streamed_event_types: set[str] = set()
            self.kernel = SimpleNamespace(_config=_cfg())
            self.tool_payload: list[dict[str, object]] = []
            self.reflexive_retries_used = 0
            self.request_id = "req-jb092"
            self.session_id = "sess-jb092"

        def _refund_failed_web_outcomes(self, *_a: Any, **_k: Any) -> None:
            return None

        def _apply_plan_mode_transition(self, *_a: Any, **_k: Any) -> bool:
            return False

        def _append_failed_tool_context_if_needed(self) -> None:
            return None

    # JB-092: real ToolExecutionOutcome (tool_name, no tool_id) must create and drive computer_pacing.
    loop = _FakeLoop()
    click = ToolCallRequest(call_id="c1", tool_id="computer", arguments={"action": "click", "x": 10, "y": 10})
    assert not hasattr(loop.outcomes[0], "tool_id")
    loop._calls_record_round_effects(SimpleNamespace(tool_calls=[click], content=""), 0)
    assert loop.computer_pacing is not None
    assert loop.computer_pacing.has_computer_result is True
    assert loop.computer_pacing.no_change_streak == 1
    assert loop.consecutive_repetition_recoveries == 1

    # JB-106: a done result without "screen changed:" (e.g. picture unavailable or look-first)
    # must NOT count as verified progress or reset no_change_streak or repetition counter.
    no_pic = ToolExecutionOutcome(
        call_id="c2",
        tool_name="computer",
        success=True,
        output="Computer click: done\nThe new picture could not be taken.",
        metadata={"result_kind": "computer", "status": "done", "step_summary": "click done"},
    )
    c2 = ToolCallRequest(call_id="c2", tool_id="computer", arguments={"action": "click", "x": 10, "y": 10})
    loop.outcomes.append(no_pic)
    loop._calls_record_round_effects(SimpleNamespace(tool_calls=[c2], content=""), 1)
    assert loop.computer_pacing.no_change_streak == 1
    assert loop.consecutive_repetition_recoveries == 1


def test_jb093_plain_chat_repetition_uses_normal_continuation_ladder_not_computer_handler() -> None:
    from sidecar.ai.routing.tool_loop_finalize import _FinalResponseMixin

    continued: list[str] = []

    class _PlainLoop(_FinalResponseMixin):
        def __init__(self) -> None:
            self.kernel = SimpleNamespace(_engine=_local_engine(), _config=_cfg())
            self.computer_pacing = None
            self.thinking_budget_checkpoints = 0
            self.last_checkpoint_carry = None
            self.working_messages: list[dict[str, object]] = []

        def _is_continuable_checkpoint(self, _result: Any) -> bool:
            return True

        def _final_continue_after_checkpoint(self, _result: Any, text: str, _limit: int, _iter: int) -> str:
            continued.append(text)
            return "normal_continuation"

    loop = _PlainLoop()
    rep = GenerationResult(
        content="",
        finish_reason="thinking_budget",
        thinking_text="Thinking through refactor...",
        thinking_guard_reason="repetition",
    )
    assert loop._final_maybe_checkpoint_thinking_budget(rep, iteration=1) == "normal_continuation"
    assert continued == ["Thinking through refactor..."]
    assert loop.computer_pacing is None


def test_pacing_is_seeded_only_for_a_turn_that_continues_computer_work() -> None:
    # JB-551: an unrelated follow-up gets the chosen effort and no computer heuristics.
    from sidecar.ai.routing.tool_loop import maybe_seed_computer_pacing_state

    tools = [{"name": "computer"}]
    cfg = _cfg("openai-compatible")
    finished = [
        {"role": "user", "content": "Open Steam"},
        {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "name": "computer"}]},
        {"role": "tool", "tool_call_id": "c1", "content": "done"},
        {"role": "assistant", "content": "Steam is open."},
    ]
    unrelated = [*finished, {"role": "user", "content": "What is the capital of Peru?"}]
    assert maybe_seed_computer_pacing_state(tools, unrelated, cfg) is None

    older = [*unrelated, {"role": "assistant", "content": "Lima."},
             {"role": "user", "content": "continue"}]
    assert maybe_seed_computer_pacing_state(tools, older, cfg) is None

    said_continue = maybe_seed_computer_pacing_state(
        tools,
        [*finished, {"role": "user", "content": "Please continue from where you stopped."}],
        cfg,
    )
    stopped_midway = maybe_seed_computer_pacing_state(
        tools, [*finished[:3], {"role": "user", "content": "now the library tab"}], cfg
    )
    for seeded in (said_continue, stopped_midway):
        assert seeded is not None
        # Nothing has run in this turn yet, so the computer-only recovery stays off.
        assert seeded.has_computer_result is False
        assert seeded.resolve_effort(
            owner_effort="medium", engine=_local_engine(), config=cfg
        ) == ("low", "computer_routine")

    resumed = maybe_seed_computer_pacing_state(tools, finished[:3], cfg)
    assert resumed is not None and resumed.has_computer_result is True
