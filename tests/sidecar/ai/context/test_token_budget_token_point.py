"""Row 166 P2b: the per-model compaction point in tokens (the lower of it and the ratio wins)."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from sidecar.ai.context.token_budget import (
    API_PROVIDER_DEFAULT_COMPACT_TOKENS,
    NEW_TURN_COMPACT_SHARE,
    TokenBudget,
    apply_budget_check,
    provider_compact_threshold,
    resolve_auto_compact_tokens,
)


def _cfg(engine_type: str = "api-provider", model: str = "m", **extra: object) -> SimpleNamespace:
    return SimpleNamespace(engine_type=engine_type, model=model, **extra)


def _budget(window: int, tokens: int | None, **extra: object) -> TokenBudget:
    return TokenBudget(
        context_window=window,
        max_output_tokens=64_000,
        fitted_output=True,
        auto_compact_tokens=tokens,
        **extra,  # type: ignore[arg-type]
    )


class TestResolveAutoCompactTokens:
    def test_api_provider_default(self) -> None:
        assert API_PROVIDER_DEFAULT_COMPACT_TOKENS == 200_000
        assert resolve_auto_compact_tokens(_cfg(), model_id="m") == 200_000

    def test_local_engine_without_entry_is_none(self) -> None:
        assert resolve_auto_compact_tokens(_cfg("ollama"), model_id="m") is None

    def test_per_model_entry_wins_on_any_engine(self) -> None:
        by_model = {"m": 400_000}
        api = _cfg(token_budget_auto_compact_tokens_by_model=by_model)
        local = _cfg("ollama", token_budget_auto_compact_tokens_by_model=by_model)
        assert resolve_auto_compact_tokens(api, model_id="m") == 400_000
        assert resolve_auto_compact_tokens(local, model_id="m") == 400_000

    def test_other_model_entry_does_not_apply(self) -> None:
        cfg = _cfg(token_budget_auto_compact_tokens_by_model={"other": 400_000})
        assert resolve_auto_compact_tokens(cfg, model_id="m") == 200_000

    def test_invalid_entry_falls_back(self) -> None:
        # The range is the config parser's (tests/sidecar/ai/test_config.py); here only shape.
        for bad in (True, 0, -5, 1.5, "300000", None):
            cfg = _cfg(token_budget_auto_compact_tokens_by_model={"m": bad})
            assert resolve_auto_compact_tokens(cfg, model_id="m") == 200_000, bad
            local = _cfg("ollama", token_budget_auto_compact_tokens_by_model={"m": bad})
            assert resolve_auto_compact_tokens(local, model_id="m") is None, bad

    def test_blank_model_id_uses_default(self) -> None:
        assert resolve_auto_compact_tokens(_cfg(), model_id=None) == 200_000
        assert resolve_auto_compact_tokens(_cfg("ollama"), model_id="  ") is None

    def test_pinned_context_window_beats_the_provider_default(self) -> None:
        pinned = _cfg(api_provider_model_limits={"context_length": 350_000, "sources": {"context_length": "pin"}})
        assert resolve_auto_compact_tokens(pinned, model_id="m") is None

    def test_unpinned_or_missing_limits_keep_the_provider_default(self) -> None:
        for limits in (
            None,
            {},
            {"sources": None},
            {"context_length": 1_000_000, "sources": {"context_length": "catalog"}},
        ):
            cfg = _cfg(api_provider_model_limits=limits)
            assert resolve_auto_compact_tokens(cfg, model_id="m") == 200_000, limits

    def test_per_model_entry_still_beats_a_pin(self) -> None:
        cfg = _cfg(
            api_provider_model_limits={"sources": {"context_length": "pin"}},
            token_budget_auto_compact_tokens_by_model={"m": 250_000},
        )
        assert resolve_auto_compact_tokens(cfg, model_id="m") == 250_000


class TestProviderPath:
    def test_default_point_binds_on_a_million_token_window(self) -> None:
        assert _budget(1_000_000, 200_000).trigger() == 200_000
        assert _budget(1_000_000, None).trigger() == 900_000

    def test_larger_entry_binds(self) -> None:
        assert _budget(1_000_000, 400_000).trigger() == 400_000

    def test_small_window_unchanged_when_the_ratio_point_is_lower(self) -> None:
        today = _budget(200_000, None).trigger()
        assert today == 179_520
        assert _budget(200_000, 200_000).trigger() == today

    def test_warning_scales_off_the_lower_point(self) -> None:
        budget = _budget(1_000_000, 200_000)
        assert budget.warning_threshold(0) == int(200_000 * (0.80 / 0.90))
        assert budget.warning_threshold(0) < budget.auto_compact_threshold(0)

    def test_error_line_stays_above_the_trigger_and_the_old_edge(self) -> None:
        budget = _budget(1_000_000, 200_000)
        assert budget.error_line() == _budget(1_000_000, None).error_line()
        assert budget.error_threshold(0) > budget.auto_compact_threshold(0)

    def test_meter_threshold_is_the_whole_prompt_point(self) -> None:
        budget = _budget(1_000_000, 200_000, tool_overhead_per_tool=500)
        assert budget.meter_compact_threshold(10) == 200_000

    def test_provider_compact_threshold_carries_the_field(self) -> None:
        budget = _budget(1_000_000, 200_000)
        assert provider_compact_threshold(budget, 1_000_000, 0) == 200_000

    def test_reserved_tokens_lower_the_point(self) -> None:
        reserved = _budget(1_000_000, 200_000).with_reserved_tokens(5_000)
        assert reserved.auto_compact_tokens == 195_000
        assert reserved.trigger() == 195_000
        assert _budget(1_000_000, 200_000).with_reserved_tokens(0).auto_compact_tokens == 200_000
        assert _budget(1_000_000, None).with_reserved_tokens(5_000).auto_compact_tokens is None
        assert _budget(1_000_000, 3_000).with_reserved_tokens(5_000).auto_compact_tokens == 1


class TestOneTriggerFormula:
    """Row 230 Pillar 2: ``min(ratio * W, W - reply_floor, cost point)`` for every engine."""

    @pytest.mark.parametrize(
        ("window", "trigger", "reason"),
        [
            (32_768, 24_576, "reply_reserve"),  # floor = quarter cap 8_192; 32_768 - 8_192
            (65_536, 49_152, "reply_reserve"),  # floor = quarter cap 16_384; 0.9*W = 58_982
            (262_144, 235_929, "setting"),  # floor 20_480: 0.9*W = 235_929 < 241_664
        ],
    )
    def test_a_fitted_engine_with_a_32k_reply_triggers_per_the_table(
        self, window: int, trigger: int, reason: str
    ) -> None:
        budget = TokenBudget(context_window=window, max_output_tokens=32_768, fitted_output=True)
        assert budget.trigger() == trigger
        assert budget.trigger_reason() == reason

    def test_a_non_fitted_engine_uses_the_same_formula_not_the_effective_context(self) -> None:
        budget = TokenBudget(context_window=65_536, max_output_tokens=8_192, fitted_output=False)
        # floor = max(8_192 output, 8_192 + 1_200 summary request) = 9_392
        assert budget.reply_floor() == 9_392
        # error line 65_536 - 9_392 = 56_144; trigger = min(int(0.9 * 65_536) = 58_982,
        # 56_144, 56_144 - 1) = 56_143
        assert budget.trigger() == 56_143
        assert budget.trigger_reason() == "reply_reserve"
        assert budget.auto_compact_threshold(0) == budget.trigger()
        # The old shape was int(effective_context * 0.9) = 46_080 less than the trigger.
        assert budget.auto_compact_threshold(0) != int(budget.effective_context(0) * 0.9)

    def test_a_cost_point_below_both_other_terms_binds(self) -> None:
        budget = _budget(1_000_000, 100_000)
        assert budget.trigger() == 100_000
        assert budget.trigger_reason() == "cost_cap"

    def test_the_setting_wins_a_tie(self) -> None:
        # 0.9 * 1_000_000 = 900_000 and the cost point is 900_000: the owner's ratio is named.
        assert _budget(1_000_000, 900_000).trigger() == 900_000
        assert _budget(1_000_000, 900_000).trigger_reason() == "setting"

    def test_the_cost_point_above_the_ratio_does_not_bind(self) -> None:
        assert _budget(1_000_000, 950_000).trigger_reason() == "setting"

    def test_the_summary_request_sets_the_error_line_when_it_is_larger_than_the_reply(self) -> None:
        # Output 2_048 < 8_192 + 1_200 summary request = 9_392, fitted or not.
        for fitted in (False, True):
            budget = TokenBudget(context_window=65_536, max_output_tokens=2_048, fitted_output=fitted)
            assert budget.reply_floor() == 9_392
            assert budget.error_line() == 65_536 - 9_392 == 56_144
            assert budget.trigger() == 56_143

    def test_a_fitted_engine_keeps_half_the_floor_free_at_the_error_line(self) -> None:
        budget = _budget(1_000_000, None)
        assert budget.reply_floor() == 20_480
        assert budget.error_line() == 1_000_000 - 20_480 // 2 == 989_760

    def test_a_non_fitted_engine_keeps_the_whole_floor_free_at_the_error_line(self) -> None:
        budget = TokenBudget(context_window=200_000, max_output_tokens=16_384)
        # trigger = min(180_000, 200_000 - 16_384) = 180_000, below W - floor = 183_616.
        assert budget.error_line() == 200_000 - 16_384 == 183_616

    @pytest.mark.parametrize("fitted", [False, True])
    @pytest.mark.parametrize(
        ("window", "point"),
        [(1_000_000, None), (1_000_000, 100_000), (65_536, None), (32_768, None), (8_192, None)],
    )
    def test_the_error_line_is_always_past_the_trigger(
        self, window: int, point: int | None, fitted: bool
    ) -> None:
        budget = TokenBudget(
            context_window=window, max_output_tokens=64_000, fitted_output=fitted,
            auto_compact_tokens=point,
        )
        assert budget.error_line() > budget.trigger()
        assert budget.error_threshold(0) > budget.auto_compact_threshold(0)

    def test_the_error_line_stays_far_above_a_cost_point_that_binds_low(self) -> None:
        budget = _budget(1_000_000, 100_000)
        assert budget.trigger() == 100_000
        assert budget.error_line() == 989_760

    @pytest.mark.parametrize("num_tools", [0, 12, 40])
    def test_a_new_turn_compacts_at_ninety_percent_of_the_threshold(self, num_tools: int) -> None:
        budget = _budget(262_144, None, tool_overhead_per_tool=200)
        assert NEW_TURN_COMPACT_SHARE == 0.9
        assert budget.new_turn_threshold(num_tools) == int(
            budget.auto_compact_threshold(num_tools) * 0.9
        )
        assert 0 < budget.new_turn_threshold(num_tools) < budget.auto_compact_threshold(num_tools)

    def test_the_tick_takes_the_share_of_the_message_part_and_keeps_the_tools_on_top(self) -> None:
        budget = _budget(262_144, None, tool_overhead_per_tool=200)
        assert budget.tool_overhead(10) == 2_000
        # (235_929 - 2_000) = 233_929 of messages -> int(* 0.9) = 210_536, plus the 2_000 of tools
        assert budget.new_turn_tick(235_929, 10) == 210_536 + 2_000 == 212_536
        assert budget.new_turn_tick(235_929, 0) == int(235_929 * 0.9)
        # The tool reserve never exceeds the whole point; a closed point has no tick.
        assert budget.new_turn_tick(1_500, 10) == 1_500
        assert budget.new_turn_tick(0, 10) == 0

    def test_a_new_turn_threshold_of_a_closed_window_is_zero(self) -> None:
        assert TokenBudget(context_window=0, max_output_tokens=0).new_turn_threshold(0) == 0


class TestEstimatePath:
    def _plain(self, tokens: int | None) -> TokenBudget:
        return TokenBudget(
            context_window=1_000_000,
            max_output_tokens=8_192,
            auto_compact_tokens=tokens,
        )

    def test_none_keeps_todays_numbers(self) -> None:
        base = TokenBudget(context_window=1_000_000, max_output_tokens=8_192)
        none = self._plain(None)
        for tools in (0, 10):
            assert none.auto_compact_threshold(tools) == base.auto_compact_threshold(tools)
            assert none.warning_threshold(tools) == base.warning_threshold(tools)

    def test_token_point_binds_net_of_the_tool_reserve(self) -> None:
        budget = self._plain(200_000)
        assert budget.auto_compact_threshold(0) == 200_000
        overhead = budget.tool_overhead(10)
        assert budget.auto_compact_threshold(10) == 200_000 - overhead
        assert budget.meter_compact_threshold(10) == 200_000

    def test_warning_never_sits_above_the_compaction_point(self) -> None:
        budget = self._plain(200_000)
        compact = budget.auto_compact_threshold(0)
        assert budget.warning_threshold(0) == int(compact * (0.80 / 0.90))
        assert budget.warning_threshold(0) < compact

    def test_ratio_point_wins_when_lower(self) -> None:
        small = TokenBudget(context_window=100_000, max_output_tokens=8_192)
        high = TokenBudget(context_window=100_000, max_output_tokens=8_192, auto_compact_tokens=500_000)
        assert high.auto_compact_threshold(3) == small.auto_compact_threshold(3)
        assert high.warning_threshold(3) == small.warning_threshold(3)


class _Engine:
    fits_output_to_window = False

    def get_model_context_length(self) -> int:
        return 1_000_000

    def get_model_max_output_tokens(self) -> int:
        return 64_000


class TestBudgetBuild:
    def test_api_provider_budget_carries_the_default(self) -> None:
        _, budget, _ = apply_budget_check([], _cfg(), _Engine())  # type: ignore[arg-type]
        assert budget is not None
        # A cost point in provider tokens: the estimator's headroom does not scale it.
        assert budget.auto_compact_tokens == 200_000

    def test_local_engine_budget_is_untouched(self) -> None:
        _, budget, _ = apply_budget_check([], _cfg("ollama"), _Engine())  # type: ignore[arg-type]
        assert budget is not None
        assert budget.auto_compact_tokens is None
