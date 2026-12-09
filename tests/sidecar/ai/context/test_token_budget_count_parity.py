"""Budget numbers under the count-source ladder (row 66): the answer-floor
reservation for output-fitting engines, the pinned Qwen3.8 @ 262,144 trigger,
and the auto-compact ratio cap."""

from __future__ import annotations

import math
from types import SimpleNamespace

import pytest

from sidecar.ai.context.token_budget import (
    CharEstimationBackend,
    TokenBudget,
    apply_budget_check,
    resolve_auto_compact_ratio,
)


@pytest.fixture(autouse=True)
def _char_estimator(monkeypatch: pytest.MonkeyPatch) -> None:
    """Pin the inner estimator so the numbers do not depend on installed tokenizers."""
    monkeypatch.setattr(
        "sidecar.ai.context.token_budget._create_best_backend",
        lambda _config: CharEstimationBackend(),
    )


# -- reservation (part C) --------------------------------------------------------


def test_qwen38_reservation_is_the_answer_floor_not_answer_plus_thinking() -> None:
    budget = TokenBudget(
        context_window=262_144,
        max_output_tokens=32_768,
        output_reservation_tokens=65_536,
        fitted_output=True,
    )

    assert budget._output_reservation() == 20_480


def test_an_engine_that_does_not_fit_output_keeps_the_quarter_cap_rule() -> None:
    budget = TokenBudget(
        context_window=262_144, max_output_tokens=32_768, output_reservation_tokens=65_536
    )

    assert budget._output_reservation() == 65_536


def test_a_128k_window_keeps_its_requested_output_reservation() -> None:
    budget = TokenBudget(context_window=131_072, max_output_tokens=16_384, fitted_output=True)

    assert budget._output_reservation() == 16_384


@pytest.mark.parametrize("fitted", [False, True])
@pytest.mark.parametrize(
    ("window", "requested", "reservation", "effective"),
    [
        # Quarter-window cap binds at 64k and below: identical to the old rule.
        (32_768, 32_768, 8_192, 24_576),
        (65_536, 65_536, 16_384, 49_152),
        (16_384, 8_000, 4_096, 12_288),
    ],
)
def test_small_windows_are_unchanged(
    window: int, requested: int, reservation: int, effective: int, fitted: bool
) -> None:
    budget = TokenBudget(context_window=window, max_output_tokens=requested, fitted_output=fitted)

    assert budget._output_reservation() == reservation
    assert budget.effective_context(0) == effective


def test_a_small_requested_output_still_binds() -> None:
    budget = TokenBudget(context_window=262_144, max_output_tokens=4_096, fitted_output=True)

    assert budget._output_reservation() == 4_096


# -- pinned Qwen3.8 @ 262,144 numbers ----------------------------------------------


class _QwenEngine:
    reports_full_prompt_input_tokens = True
    fits_output_to_window = True

    def get_model_context_length(self) -> int:
        return 262_144

    def get_model_max_output_tokens(self) -> int:
        return 32_768

    def get_request_output_reservation(self, reasoning_effort: str | None = None) -> int:
        return 65_536


_QWEN_CONFIG = SimpleNamespace(
    context_length=262_144, max_tokens=32_768, model="qwen3.8", engine_type="ninfer"
)


def test_exact_scale_puts_the_qwen38_trigger_near_236k() -> None:
    _, budget, tracker = apply_budget_check(
        [],
        _QWEN_CONFIG,
        _QwenEngine(),
        num_tools=29,
        reasoning_effort="medium",
        tool_schema_tokens=4_600,
        token_scale=1.0,
        scale_source="exact",
    )

    assert budget is not None and tracker is not None
    # Window is not cut: an exact count carries no estimator headroom.
    assert budget.context_window == 262_144
    assert tracker.raw_context_window == 262_144
    assert tracker.count_source == "exact"
    # Per-tool reserve = ceil(4_600 * 1.25 / 29) = 199; tools = 199 * 29 = 5_771.
    # Effective = 262_144 - 20_480 (answer floor) - 5_771 = 235_893.
    # The one trigger formula (row 230): the same for every count source:
    # min(int(262_144 * 0.9), 262_144 - 20_480) = 235_929 whole-prompt tokens; the message
    # estimate compacts that far less the tools, 235_929 - 5_771 = 230_158.
    assert budget.tool_overhead(29) == 5_771
    assert budget.effective_context(29) == 235_893
    assert budget.trigger() == 235_929
    assert budget.auto_compact_threshold(29) == 230_158
    assert budget.meter_compact_threshold(29) == 235_929


def test_the_same_inputs_on_the_estimate_path_keep_the_estimator_headroom() -> None:
    _, budget, tracker = apply_budget_check(
        [],
        _QWEN_CONFIG,
        _QwenEngine(),
        num_tools=29,
        reasoning_effort="medium",
        tool_schema_tokens=4_600,
    )

    assert budget is not None and tracker is not None
    assert tracker.count_source == "estimate"
    # Window = int(262_144 * 0.70) = 183_500; the quarter cap (45_875) leaves the
    # 20_480 floor binding. Effective = 183_500 - 20_480 - 5_771 = 157_249.
    # One formula, on the shrunk window: trigger = min(int(0.9 * 183_500) = 165_150,
    # 183_500 - 20_480 = 163_020) = 163_020 (reply_reserve); the message estimate compacts
    # 163_020 - 5_771 = 157_249 (the whole of what is left); meter point 163_020.
    assert budget.context_window == 183_500
    assert budget.effective_context(29) == 157_249
    assert budget.trigger() == 163_020
    assert budget.trigger_reason() == "reply_reserve"
    assert budget.auto_compact_threshold(29) == 163_020 - 5_771 == 157_249
    assert budget.meter_compact_threshold(29) == 163_020


def test_a_calibrated_scale_judges_a_window_five_percent_short_of_the_raw_one() -> None:
    # A calibrated scale comes from the last answered request, so the budget judges a window
    # CALIBRATED_HEADROOM (5%) smaller (row 230); the tracker still knows the raw window.
    _, budget, tracker = apply_budget_check(
        [], _QWEN_CONFIG, _QwenEngine(), token_scale=1.4, scale_source="calibrated"
    )

    assert budget is not None and tracker is not None
    assert tracker.raw_context_window == 262_144
    assert budget.context_window == int(262_144 * 0.95) == 249_036
    assert tracker.count_source == "calibrated"
    assert tracker.backend.count_tokens("x" * 400) == math.ceil(100 * 1.4)
    assert tracker.backend.is_exact_match is False


def test_an_exact_scale_marks_the_backend_exact() -> None:
    _, _budget, tracker = apply_budget_check(
        [], _QWEN_CONFIG, _QwenEngine(), token_scale=1.2, scale_source="exact"
    )

    assert tracker is not None and tracker.backend.is_exact_match is True


def test_a_scale_without_a_scaling_source_is_ignored() -> None:
    _, budget, tracker = apply_budget_check(
        [], _QWEN_CONFIG, _QwenEngine(), token_scale=2.0, scale_source="estimate"
    )

    assert budget is not None and tracker is not None
    assert isinstance(tracker.backend, CharEstimationBackend)
    assert budget.context_window == 183_500


@pytest.mark.parametrize("window", [32_768, 65_536])
def test_small_window_thresholds_are_unchanged(window: int) -> None:
    engine = SimpleNamespace(
        get_model_context_length=lambda: window,
        get_model_max_output_tokens=lambda: 32_768,
    )
    config = SimpleNamespace(context_length=window, max_tokens=32_768)

    _, budget, _ = apply_budget_check([], config, engine, num_tools=0)

    assert budget is not None
    cut = int(window * 0.70)
    reservation = min(32_768, max(cut // 4, 1_024))  # the old rule: the quarter cap binds
    assert budget._output_reservation() == reservation
    assert budget.effective_context(0) == cut - max(reservation, budget.summary_reservation())


# -- ratio clamp -------------------------------------------------------------------


def _ratio(value: float, by_model: dict[str, float] | None = None, model: str | None = None) -> float:
    config = SimpleNamespace(
        token_budget_auto_compact_ratio=value, token_budget_auto_compact_ratio_by_model=by_model
    )
    return resolve_auto_compact_ratio(config, model_id=model)


def test_auto_compact_ratio_never_meets_the_error_threshold() -> None:
    assert _ratio(0.99) == 0.93
    assert _ratio(0.95) == 0.93
    assert _ratio(0.5, {"m": 0.97}, "m") == 0.93


def test_auto_compact_ratio_keeps_its_floor_and_precedence() -> None:
    assert _ratio(0.85) == 0.85
    assert _ratio(0.05) == 0.90
    assert _ratio(0.8, {"m": 0.7}, "m") == 0.7
    assert _ratio(0.8, {"m": 0.7}, "other") == 0.8


@pytest.mark.parametrize("source", ["estimate", "exact", "calibrated"])
def test_the_live_tick_adds_the_measured_tool_tokens_like_the_preview(source: str) -> None:
    # Row 230 review: the exact / calibrated tick added the 1.25x reserve while
    # context.preview added the measured schemas, so the tick moved between idle and live.
    from sidecar.ai.context.token_budget import BudgetTracker

    budget = TokenBudget(context_window=131_072, max_output_tokens=8_192, tool_overhead_per_tool=500)
    tracker = BudgetTracker(budget=budget, num_tools=20, count_source=source, tool_schema_tokens=6_000)

    assert tracker.meter_compact_threshold() == budget.new_turn_threshold(20) + 6_000


def test_tool_schemas_are_measured_in_the_budgets_own_units() -> None:
    # Row 230 audit M1: the reserve came from the plain estimator while every message count
    # used the scaled backend, so a model whose scale is above 1.25 was under-reserved.
    from sidecar.ai.context.token_budget import estimate_tool_schema_tokens

    tools = [
        {"name": f"tool_{index}", "description": "d" * 400, "parameters": {"type": "object"}}
        for index in range(10)
    ]
    _, budget, tracker = apply_budget_check(
        [],
        _QWEN_CONFIG,
        _QwenEngine(),
        num_tools=10,
        reasoning_effort="medium",
        tool_payload=tools,
        token_scale=2.0,
        scale_source="calibrated",
    )

    assert budget is not None and tracker is not None and tracker.backend is not None
    scaled = estimate_tool_schema_tokens(tools, tracker.backend)
    assert scaled > estimate_tool_schema_tokens(tools) * 1.5
    assert budget.tool_overhead_per_tool == math.ceil(scaled * 1.25 / 10)
