"""Turn-start preflight and preview on the count-source ladder (row 66)."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.context.compaction import CompactionCircuitBreaker, CompactionResult
from sidecar.ai.context.context_count import ContextCalibration
from sidecar.ai.context.preview import _compact_at_tokens
from sidecar.ai.context.runtime_message_markers import CONTEXT_PRESSURE_ADVISORY_HEADING
from sidecar.ai.context.token_budget import (
    CharEstimationBackend,
    check_budget,
    estimate_messages_tokens,
)
from sidecar.ai.feature_flags import FEATURE_CONTEXT_COMPACTION, FEATURE_TOKEN_BUDGET
from sidecar.ai.routing import chat_decision as _chat_decision
from sidecar.ai.routing import chat_decision_preflight as _chat_decision_preflight
from sidecar.ai.routing.loop_events import ContextCompactedEvent


@pytest.fixture(autouse=True)
def _char_estimator(monkeypatch: pytest.MonkeyPatch) -> None:
    """Pin the inner estimator so the numbers do not depend on installed tokenizers."""
    monkeypatch.setattr(
        "sidecar.ai.context.token_budget._create_best_backend",
        lambda _config: CharEstimationBackend(),
    )


_SUMMARY = (
    "<summary>\n" + "\n".join(f"{i}. **Section {i}** kept." for i in range(1, 10)) + "\n</summary>"
)
_CALIBRATION = ContextCalibration(15_000, 10_000, "ninfer", "qwen3.8", "CharEstimationBackend")


class _PreflightEngine:
    def __init__(
        self, *, window: int, exact_scale: float | None = None, full_prompt: bool = False
    ) -> None:
        self._window = window
        self._exact_scale = exact_scale
        self.reports_full_prompt_input_tokens = full_prompt
        self.count_calls = 0
        self.request_context: dict[str, Any] = {}
        if exact_scale is not None:
            self.count_request_tokens = self._count  # type: ignore[assignment]

    def _count(self, *, messages: Any, tools: Any) -> int:
        self.count_calls += 1
        assert self._exact_scale is not None
        return int(estimate_messages_tokens(messages, CharEstimationBackend()) * self._exact_scale)

    def _current_request_context(self) -> dict[str, Any]:
        return self.request_context

    def get_model_context_length(self) -> int:
        return self._window

    def get_model_max_output_tokens(self) -> int:
        return 512


def _preflight_context(
    engine: Any,
    *,
    emitted: list[object],
    calibration: ContextCalibration | None = None,
    window: int = 8_000,
) -> _chat_decision._BudgetPreflightContext:
    config = SimpleNamespace(
        tools_enabled=False,
        engine_type="ninfer",
        model="qwen3.8",
        context_length=window,
        max_tokens=512,
        resolved_user_max_output_tokens=None,
        feature_flags={FEATURE_TOKEN_BUDGET: True, FEATURE_CONTEXT_COMPACTION: True},
    )
    kernel = SimpleNamespace(
        _config=config,
        _engine=engine,
        _context_builder=SimpleNamespace(
            build_context_pressure_advisory=lambda _status: "",
            insert_runtime_system_messages=lambda messages, _rt: list(messages),
        ),
        _compaction_breakers=SimpleNamespace(for_key=lambda _key: CompactionCircuitBreaker()),
        _build_compaction_generate_fn=lambda **_kwargs: (lambda _messages: _SUMMARY),
    )
    return _chat_decision._BudgetPreflightContext(
        kernel=kernel,
        feature_flags=config.feature_flags,
        tool_payload=[],
        prompt_cache_enabled=False,
        request_id="req-ladder",
        session_id=None,
        system_prompt_text="",
        runtime=SimpleNamespace(emit_safe=emitted.append, current_iteration=0),
        cache_break_detector=None,
        cache_source_key="",
        reasoning_effort=None,
        input_complete=True,
        context_calibration=calibration,
    )


def _long_history(turns: int = 20) -> list[dict[str, object]]:
    rows: list[dict[str, object]] = []
    for index in range(turns):
        rows.append({"role": "user", "content": f"question {index} " + "word " * 80})
        rows.append({"role": "assistant", "content": f"answer {index} " + "word " * 80})
    rows.append({"role": "user", "content": "continue"})
    return rows


@pytest.fixture
def _quiet_preflight(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(_chat_decision_preflight, "_emit_preflight_context_usage", lambda *_a, **_k: None)
    monkeypatch.setattr(_chat_decision_preflight, "resolve_compaction_prompt", lambda _config: "compact")


def _prepare(context: Any, history: list[dict[str, object]], **kwargs: Any) -> Any:
    return _chat_decision._prepare_context_budget(
        context, working_messages=history, runtime_system_messages=[], **kwargs
    )


def test_preflight_uses_the_exact_count_against_the_raw_window(_quiet_preflight: None) -> None:
    engine = _PreflightEngine(window=8_000, exact_scale=1.25)

    result = _prepare(_preflight_context(engine, emitted=[]), _long_history(20))

    tracker = result.budget_tracker
    assert tracker is not None and tracker.budget is not None
    assert engine.count_calls == 1
    assert tracker.count_source == "exact"
    assert tracker.raw_context_window == 8_000
    # The raw window, not the estimator's 30% haircut.
    assert tracker.budget.context_window == 8_000
    assert tracker.backend.count_tokens("x" * 400) == 125  # 100 estimator tokens x 1.25
    # The engine sizes max_tokens from the same scale.
    assert engine.request_context["prompt_token_scale"] == pytest.approx(1.25, abs=0.01)


def test_preflight_judges_a_matching_calibration_on_a_window_five_percent_short(
    _quiet_preflight: None,
) -> None:
    engine = _PreflightEngine(window=8_000, full_prompt=True)

    result = _prepare(
        _preflight_context(engine, emitted=[], calibration=_CALIBRATION), _long_history(4)
    )

    tracker = result.budget_tracker
    assert tracker is not None and tracker.budget is not None
    assert tracker.count_source == "calibrated"
    # The scale comes from the last answered request: it judges int(8_000 * 0.95) = 7_600 (row 230).
    assert tracker.raw_context_window == 8_000
    assert tracker.budget.context_window == 7_600
    assert tracker.backend.count_tokens("x" * 400) == 150
    assert engine.request_context["prompt_token_scale"] == 1.5


@pytest.mark.parametrize(
    "calibration",
    [
        ContextCalibration(15_000, 10_000, "ollama", "qwen3.8", "CharEstimationBackend"),
        ContextCalibration(15_000, 10_000, "ninfer", "other-model", "CharEstimationBackend"),
        ContextCalibration(15_000, 10_000, "ninfer", "qwen3.8", "TiktokenBackend"),
        ContextCalibration(4_000, 10_000, "ninfer", "qwen3.8", "CharEstimationBackend"),
    ],
    ids=["engine", "model", "estimator", "uncached-tail ratio"],
)
def test_preflight_ignores_an_unusable_calibration(
    _quiet_preflight: None, calibration: ContextCalibration
) -> None:
    engine = _PreflightEngine(window=8_000, full_prompt=True)

    result = _prepare(
        _preflight_context(engine, emitted=[], calibration=calibration), _long_history(4)
    )

    assert result.budget_tracker is not None
    assert result.budget_tracker.count_source == "estimate"
    assert engine.request_context["prompt_token_scale"] is None


def test_preflight_ignores_calibration_on_an_engine_without_full_prompt_counts(
    _quiet_preflight: None,
) -> None:
    ollama_like = _PreflightEngine(window=8_000, full_prompt=False)

    result = _prepare(
        _preflight_context(ollama_like, emitted=[], calibration=_CALIBRATION), _long_history(4)
    )

    assert result.budget_tracker is not None
    assert result.budget_tracker.count_source == "estimate"


def test_a_ladder_triggered_compaction_is_not_a_no_op(_quiet_preflight: None) -> None:
    """The scaled count crosses the threshold the plain estimate would not, and
    the compactor must judge with the same scaled backend or it returns early."""
    history = _long_history(20)
    inner_total = estimate_messages_tokens(history, CharEstimationBackend())
    engine = _PreflightEngine(window=8_000, exact_scale=2.0)
    emitted: list[object] = []
    # 8_000 window, no cut: floor = max(512, 1_024 + 1_200 summary request) = 2_224, error line
    # 5_776, trigger = min(7_200, 5_776, 5_775) = 5_775, new-turn point int(5_775 * 0.9) =
    # 5_197. The estimate alone sits below it; the exact (2x) count sits above it.
    assert 3_600 <= inner_total < 5_197 < inner_total * 2

    result = _prepare(_preflight_context(engine, emitted=emitted), history)

    assert result.terminal_decision is None
    assert result.budget_tracker is not None and result.budget_tracker.count_source == "exact"
    events = [event for event in emitted if isinstance(event, ContextCompactedEvent)]
    assert len(events) == 1
    assert events[0].tokens_after < events[0].tokens_before
    assert len(result.working_messages) < len(history)


def test_compaction_does_not_run_below_the_scaled_threshold(_quiet_preflight: None) -> None:
    history = _long_history(20)
    # A low exact count is floored at 1.0, so this judges on the plain estimate.
    engine = _PreflightEngine(window=8_000, exact_scale=0.5)
    emitted: list[object] = []

    result = _prepare(_preflight_context(engine, emitted=emitted), history)

    assert [event for event in emitted if isinstance(event, ContextCompactedEvent)] == []
    assert result.working_messages == history


def test_the_terminal_meter_estimate_counts_with_the_trackers_backend() -> None:
    engine = _PreflightEngine(window=8_000, exact_scale=0.5)
    context = _preflight_context(engine, emitted=[])
    history = _long_history(20)
    tracker = _prepare(context, history).budget_tracker
    kernel = SimpleNamespace(_context_tokens_estimate=lambda _messages: -1)

    decision = _chat_decision._build_chat_decision(
        kernel,
        working_messages=history,
        thinking_text=None,
        response_text="",
        approval_request=None,
        tool_results=(),
        budget_tracker=tracker,
    )

    assert decision.context_tokens_estimate == estimate_messages_tokens(history, tracker.backend)


# -- preview ----------------------------------------------------------------------


class _QwenEngine:
    reports_full_prompt_input_tokens = True
    fits_output_to_window = True

    def get_model_context_length(self) -> int:
        return 262_144

    def get_model_max_output_tokens(self) -> int:
        return 32_768

    def get_request_output_reservation(self, reasoning_effort: str | None = None) -> int:
        return 65_536


def test_preview_compact_point_follows_the_scaled_count_source() -> None:
    kernel = SimpleNamespace(
        _config=SimpleNamespace(
            tools_enabled=False,
            engine_type="ninfer",
            model="qwen3.8",
            context_length=262_144,
            max_tokens=32_768,
            feature_flags={FEATURE_TOKEN_BUDGET: True, FEATURE_CONTEXT_COMPACTION: True},
        ),
        _engine=_QwenEngine(),
    )
    request = SimpleNamespace(reasoning_effort="medium")

    plain = _compact_at_tokens(kernel, request, [], 0, 262_144)  # type: ignore[arg-type]
    scaled = _compact_at_tokens(
        kernel, request, [], 0, 262_144, token_scale=1.2, scale_source="calibrated"  # type: ignore[arg-type]
    )

    # Estimate path (window 183_500): error line 183_500 - 20_480 / 2 = 173_260 (fitted keeps half
    # the floor), trigger = min(165_150, 183_500 - 20_480 = 163_020, 173_259) = 163_020
    # (reply_reserve) -> new-turn point int(163_020 * 0.9) = 146_718.
    assert plain == (146_718, "reply_reserve")
    # Calibrated: the window is 5% short, int(262_144 * 0.95) = 249_036; trigger =
    # min(int(0.9 * 249_036) = 224_132, 249_036 - 20_480) = 224_132 (setting) -> int(* 0.9) = 201_718.
    assert scaled == (201_718, "setting")
    # Exact: the whole window; trigger min(235_929, 241_664) = 235_929 -> int(* 0.9) = 212_336.
    exact = _compact_at_tokens(
        kernel, request, [], 0, 262_144, token_scale=1.2, scale_source="exact"  # type: ignore[arg-type]
    )
    assert exact == (212_336, "setting")



# -- compaction ahead of the edge at turn start (row 183 D2, row 230 O1) ----------------------------


@pytest.mark.parametrize(("share", "compacts"), [(0.95, True), (0.85, False)])
def test_a_provider_counted_turn_near_its_trigger_compacts_first(
    _quiet_preflight: None, share: float, compacts: bool
) -> None:
    history = _long_history(20)
    inner = estimate_messages_tokens(history, CharEstimationBackend())
    # 8,000 window, fitted 512-token reply: floor = max(512, 1,024 + 1,200 summary request) =
    # 2,224, error line 8,000 - 2,224 = 5,776, so the trigger is min(7,200, 5,776, 5,775) = 5,775
    # and a new turn compacts from int(5,775 * 0.9) = 5,197.
    engine = _PreflightEngine(window=8_000, exact_scale=5_775 * share / inner)
    engine.fits_output_to_window = True  # type: ignore[attr-defined]
    emitted: list[object] = []

    result = _prepare(_preflight_context(engine, emitted=emitted), history)

    tracker = result.budget_tracker
    assert tracker is not None and tracker.count_source == "exact"
    assert tracker.budget.auto_compact_threshold(0) == 5_775
    assert tracker.budget.new_turn_threshold(0) == 5_197
    events = [event for event in emitted if isinstance(event, ContextCompactedEvent)]
    assert len(events) == (1 if compacts else 0)
    if compacts:
        assert len(result.working_messages) < len(history)


def _history_of(tokens: int) -> list[dict[str, object]]:
    """A long history whose estimate (CharEstimationBackend) is exactly ``tokens``."""
    rows = _long_history(10)
    base = estimate_messages_tokens(rows, CharEstimationBackend())
    assert base <= tokens
    rows[0] = {**rows[0], "content": str(rows[0]["content"]) + "y" * 4 * (tokens - base)}
    assert estimate_messages_tokens(rows, CharEstimationBackend()) == tokens
    return rows


@pytest.mark.parametrize("offset", [0, 300])  # 3_037 and 3_337, both under the 3_375 trigger
def test_an_estimate_turn_between_the_new_turn_point_and_the_trigger_compacts_first(
    _quiet_preflight: None, offset: int
) -> None:
    engine = _PreflightEngine(window=8_000)  # no exact count, no calibration: the estimate path
    probe = _prepare(_preflight_context(engine, emitted=[]), _long_history(2))
    budget = probe.budget_tracker.budget  # type: ignore[union-attr]
    assert probe.budget_tracker.count_source == "estimate"  # type: ignore[union-attr]
    # Window 5_600 after the 30% headroom; floor = max(512, 1_024 + 1_200) = 2_224; error line
    # 3_376; trigger = min(int(0.9 * 5_600) = 5_040, 3_376, 3_375) = 3_375; new-turn point
    # int(3_375 * 0.9) = 3_037.
    assert budget.auto_compact_threshold(0) == 3_375
    assert budget.new_turn_threshold(0) == 3_037
    history = _history_of(budget.new_turn_threshold(0) + offset)
    emitted: list[object] = []

    result = _prepare(_preflight_context(_PreflightEngine(window=8_000), emitted=emitted), history)

    events = [event for event in emitted if isinstance(event, ContextCompactedEvent)]
    assert len(events) == 1
    assert len(result.working_messages) < len(history)


def test_an_estimate_turn_just_under_the_new_turn_point_does_not_compact(
    _quiet_preflight: None,
) -> None:
    history = _history_of(3_036)  # new-turn point 3_037 on this window (see the test above)
    emitted: list[object] = []

    result = _prepare(_preflight_context(_PreflightEngine(window=8_000), emitted=emitted), history)

    assert result.budget_tracker is not None and result.budget_tracker.count_source == "estimate"
    assert result.budget_tracker.budget.new_turn_threshold(0) == 3_037
    assert [event for event in emitted if isinstance(event, ContextCompactedEvent)] == []
    assert result.working_messages == history


# -- the context-pressure advisory on a compacting turn (2026-12-05) ------------------------------
# A session at 469k on a 350k window compacted to 207k at turn start and the model was still
# told "Estimated context use is 100% (469,898 used; 0 available)": the advisory was built from
# the pre-compaction count and re-inserted after compaction.

_ADVISORY = CONTEXT_PRESSURE_ADVISORY_HEADING


def _advisory_context(engine: Any, *, emitted: list[object]) -> Any:
    context = _preflight_context(engine, emitted=emitted)

    def advisory(status: Any) -> str:
        return "" if status.level == "ok" else f"{_ADVISORY}\nused={status.tokens_used}"

    context.kernel._context_builder = SimpleNamespace(
        build_context_pressure_advisory=advisory,
        insert_runtime_system_messages=lambda messages, overlays: [
            *({"role": "system", "content": text} for text in overlays),
            *messages,
        ],
    )
    return context


def _advisories(messages: list[dict[str, object]]) -> list[str]:
    return [
        str(message.get("content") or "")
        for message in messages
        if str(message.get("content") or "").startswith(_ADVISORY)
    ]


def test_a_compaction_that_makes_room_sends_no_stale_pressure_advisory(
    _quiet_preflight: None,
) -> None:
    emitted: list[object] = []
    # The ladder case above: the exact (2x) count is over the trigger, compaction runs.
    engine = _PreflightEngine(window=8_000, exact_scale=2.0)

    result = _prepare(_advisory_context(engine, emitted=emitted), _long_history(20))

    events = [event for event in emitted if isinstance(event, ContextCompactedEvent)]
    assert len(events) == 1 and events[0].tokens_after < events[0].tokens_before
    assert result.terminal_decision is None
    tracker = result.budget_tracker
    assert tracker is not None and tracker.budget is not None
    compacted_status = check_budget(
        estimate_messages_tokens(result.working_messages, tracker.backend), tracker.budget
    )
    assert compacted_status.level == "ok", "precondition: compaction made room"
    assert _advisories(result.working_messages) == []


def test_an_advisory_after_compaction_reports_the_compacted_count(
    _quiet_preflight: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    history = _long_history(20)
    emitted: list[object] = []
    engine = _PreflightEngine(window=8_000, exact_scale=2.0)
    compacted: dict[str, int] = {}

    def compact_into_the_warning_band(messages: Any, budget: Any, backend: Any, **_kwargs: Any) -> Any:
        floor = budget.warning_threshold(0)
        ceiling = budget.auto_compact_threshold(0)
        kept: list[dict[str, object]] = []
        for row in reversed(history):
            kept.insert(0, row)
            if estimate_messages_tokens(kept, backend) >= floor + (ceiling - floor) // 3:
                break
        compacted["before"] = estimate_messages_tokens(messages, backend)
        compacted["after"] = estimate_messages_tokens(kept, backend)
        assert floor <= compacted["after"] < ceiling
        return CompactionResult(
            messages=kept,
            strategy="micro",
            tokens_before=compacted["before"],
            tokens_after=compacted["after"],
        )

    monkeypatch.setattr(_chat_decision_preflight, "compact_context", compact_into_the_warning_band)

    result = _prepare(_advisory_context(engine, emitted=emitted), history)

    assert result.terminal_decision is None
    advisories = _advisories(result.working_messages)
    assert len(advisories) == 1, "exactly one advisory, and not the pre-compaction one"
    used = int(advisories[0].rsplit("used=", 1)[1])
    assert compacted["after"] <= used < compacted["before"]


def test_a_failed_compaction_carries_one_advisory_measured_on_what_is_sent(
    _quiet_preflight: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The error exit (soft overrun here) goes through the same re-insert: one advisory, not two."""
    history = _long_history(20)
    emitted: list[object] = []
    engine = _PreflightEngine(window=8_000, exact_scale=2.0)
    sent: dict[str, int] = {}

    def fail_in_the_error_band(_messages: Any, budget: Any, backend: Any, **_kwargs: Any) -> Any:
        kept: list[dict[str, object]] = []
        for row in reversed(history):
            kept.insert(0, row)
            if estimate_messages_tokens(kept, backend) >= budget.error_threshold(0):
                break
        sent["tokens"] = estimate_messages_tokens(kept, backend)
        assert budget.error_threshold(0) <= sent["tokens"] < budget.hard_prompt_limit()
        return CompactionResult(
            messages=kept,
            strategy="micro",
            tokens_before=sent["tokens"],
            tokens_after=sent["tokens"],
            error="Context remained too large after compaction.",
        )

    monkeypatch.setattr(_chat_decision_preflight, "compact_context", fail_in_the_error_band)

    result = _prepare(_advisory_context(engine, emitted=emitted), history)

    assert result.terminal_decision is None, "under the physical limit the turn proceeds"
    advisories = _advisories(result.working_messages)
    assert len(advisories) == 1
    assert int(advisories[0].rsplit("used=", 1)[1]) == sent["tokens"]
