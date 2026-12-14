"""Display-only whole-prompt counts for the compaction divider and logs."""

from __future__ import annotations

from types import SimpleNamespace

from sidecar.ai.context.compaction_diagnostics import (
    CompactionDisplay,
    calibrated_compaction_tokens,
    fixed_prompt_tokens,
)


def _measurement(provider: int, estimate: int) -> SimpleNamespace:
    return SimpleNamespace(provider_tokens=provider, estimate=estimate)


def test_without_a_measurement_the_raw_pair_passes_through() -> None:
    assert calibrated_compaction_tokens(91_000, 8_000, measurement=None, fixed=5_000) == (
        91_000,
        8_000,
    )


def test_a_measured_window_reads_as_the_providers_whole_prompt() -> None:
    # The estimate read 91k of a prompt the provider counted at 201k (tools and all).
    before, after = calibrated_compaction_tokens(
        91_000, 8_000, measurement=_measurement(201_000, 91_000), fixed=10_000
    )
    assert before == 201_000
    # scale = 201,000 / (91,000 + 10,000); after = (8,000 + 10,000) * scale.
    assert after == round(18_000 * 201_000 / 101_000)
    assert after < before


def test_rows_appended_since_the_measurement_add_on_top() -> None:
    before, _ = calibrated_compaction_tokens(
        95_000, 8_000, measurement=_measurement(201_000, 91_000), fixed=0
    )
    assert before == 205_000


def test_the_scale_never_shrinks_and_never_passes_four() -> None:
    # A provider count under the estimate must not make the after side smaller than its estimate.
    before, after = calibrated_compaction_tokens(
        50_000, 10_000, measurement=_measurement(20_000, 50_000), fixed=0
    )
    assert (before, after) == (20_000, 10_000)
    # A wild provider count is capped at 4x on the after side.
    _, after = calibrated_compaction_tokens(
        1_000, 100, measurement=_measurement(900_000, 1_000), fixed=0
    )
    assert after == 400


def test_the_after_count_never_exceeds_the_before_count() -> None:
    before, after = calibrated_compaction_tokens(
        1_000, 990, measurement=_measurement(1_000, 1_000), fixed=5_000
    )
    assert after == before == 1_000


def test_display_pair_rejoins_a_held_row_only_when_measured() -> None:
    unmeasured = CompactionDisplay(None, 0, 12_000)
    assert unmeasured.before == 12_000
    assert unmeasured.pair(11_000, 100, held_tokens=50) == (11_000, 100)

    measured = CompactionDisplay(_measurement(30_000, 12_000), 0, 12_000)
    assert measured.before == 30_000
    _, after = measured.pair(11_000, 100, held_tokens=50)
    assert after == round(150 * 30_000 / 12_000)


def test_fixed_prompt_tokens_counts_the_tools_and_a_detached_system_prompt() -> None:
    tracker = SimpleNamespace(meter_tool_tokens=lambda: 700, backend=None)
    detached = SimpleNamespace(
        working_messages=[{"role": "user", "content": "hi"}], system_prompt="You are Jenny."
    )
    carried = SimpleNamespace(
        working_messages=[{"role": "system", "content": "You are Jenny."}],
        system_prompt="You are Jenny.",
    )
    assert fixed_prompt_tokens(detached, tracker) > 700
    assert fixed_prompt_tokens(carried, tracker) == 700
