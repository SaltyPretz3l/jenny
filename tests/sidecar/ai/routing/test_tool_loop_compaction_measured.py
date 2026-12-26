"""Mid-turn compaction judges the provider's own prompt count, when it has one.

Gate 2026-10-14 F16: on a 32k llama-server window the char estimator's 30%
headroom compacted at ~11k estimated tokens, and the shrunken history let one
file read re-trigger it.
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock

import pytest

from sidecar.ai.context.compaction import compact_context
from sidecar.ai.context.compaction_micro import compaction_policy
from sidecar.ai.context.token_budget import (
    BudgetTracker,
    TokenBudget,
    estimate_messages_tokens,
)
from sidecar.ai.routing import tool_loop_compaction
from sidecar.ai.routing.tool_loop_compaction import (
    RequestMeasurement,
    compact_tool_loop_context,
    note_request_measurement,
)

RAW_WINDOW = 32_768
NUM_TOOLS = 52


class _Compacted(Exception):
    pass


def _budget() -> TokenBudget:
    return TokenBudget(
        context_window=int(RAW_WINDOW * 0.7),
        max_output_tokens=8_192,
        tool_overhead_per_tool=200,
    )


def _history(tokens: int) -> list[dict[str, Any]]:
    # Several mid-sized rows so the estimate lands near the asked size.
    rows = [{"role": "user", "content": "task"}]
    while estimate_messages_tokens(rows, None) < tokens:
        rows.append({"role": "tool", "content": "line of file content\n" * 100})
    return rows


def _loop(messages: list[dict[str, Any]], raw_window: int = RAW_WINDOW) -> Any:
    kernel = MagicMock()
    kernel._config.max_tokens = 8_192
    kernel._config.resolved_user_max_output_tokens = None
    kernel._engine.get_model_max_output_tokens.return_value = 8_192
    runtime = MagicMock()
    runtime._preview_context_tokens.return_value = 0
    return SimpleNamespace(
        budget_tracker=BudgetTracker(
            budget=_budget(), num_tools=NUM_TOOLS, backend=None, raw_context_window=raw_window,
        ),
        runtime=runtime,
        working_messages=messages,
        feature_flags={"context_compaction": True},
        compaction_stalled=False,
        request_id="request",
        session_id="session",
        system_prompt="system",
        latest_user_content="task",
        prompt_cache_enabled=False,
        kernel=kernel,
        request_context=None,
        request_measurement=None,
    )


@pytest.fixture
def compactions(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    seen: list[dict[str, Any]] = []

    def _fake_compact(*_args: Any, **kwargs: Any) -> Any:
        seen.append(kwargs)
        raise _Compacted

    monkeypatch.setattr(tool_loop_compaction, "compact_context", _fake_compact)
    monkeypatch.setattr(tool_loop_compaction, "resolve_compaction_prompt", lambda _config: None)
    return seen


def test_the_padded_estimate_compacts_a_32k_window_near_11k() -> None:
    # Window 22,937, floor = max(5,734 reply, 2,867 + 1,200 summary request) = 5,734; error line
    # 22,937 - 5,734 = 17,203; trigger = min(int(0.9 * 22,937) = 20,643, 17,203, 17,202) =
    # 17,202; the 52 tools' reserve is capped at a quarter (5,734), so the message estimate
    # compacts at 17,202 - 5,734 = 11,468.
    assert _budget().trigger() == 17_202
    assert _budget().auto_compact_threshold(NUM_TOOLS) == 17_202 - 5_734 == 11_468


def test_a_provider_count_well_under_the_window_does_not_compact(compactions: list[Any]) -> None:
    messages = _history(9_000)
    loop = _loop(messages)
    # The request carried those messages plus ~5.7k of tool schemas.
    note_request_measurement(loop, SimpleNamespace(last_request_input_tokens=14_000))
    messages.extend(_history(2_500)[1:])  # one more file read since that request
    assert estimate_messages_tokens(messages, None) > _budget().auto_compact_threshold(NUM_TOOLS)

    current = compact_tool_loop_context(loop, num_tools=NUM_TOOLS)

    assert compactions == []
    # The figure the stop rule reads stays clear of the error line.
    assert current < _budget().error_threshold(NUM_TOOLS)


def test_the_measured_trigger_sits_near_the_unpadded_window(compactions: list[Any]) -> None:
    messages = _history(1_000)
    loop = _loop(messages)
    note_request_measurement(loop, SimpleNamespace(last_request_input_tokens=22_000))
    compact_tool_loop_context(loop, num_tools=NUM_TOOLS)
    assert compactions == []

    # The provider's trigger on the raw window: floor 8,192 (output; the summary request is
    # 4,096 + 1,200), error line 24,576, min(int(0.9 * 32,768) = 29,491, 24,576, 24,575) =
    # 24,575 whole-prompt tokens (was ~23k under the reserved shape).
    assert loop.budget_tracker.provider_compact_threshold(NUM_TOOLS) == 24_575
    note_request_measurement(loop, SimpleNamespace(last_request_input_tokens=25_000))
    with pytest.raises(_Compacted):
        compact_tool_loop_context(loop, num_tools=NUM_TOOLS)
    # Over the line by the provider's count: compact even if the estimate is not.
    assert compactions[-1]["force"] is True


def test_without_a_provider_count_the_estimate_still_decides(compactions: list[Any]) -> None:
    loop = _loop(_history(12_000))  # past the 11,469 threshold
    note_request_measurement(loop, SimpleNamespace(last_request_input_tokens=0))
    assert loop.request_measurement is None
    with pytest.raises(_Compacted):
        compact_tool_loop_context(loop, num_tools=NUM_TOOLS)


def test_a_rewritten_history_drops_the_provider_count(compactions: list[Any]) -> None:
    messages = _history(12_000)  # past the 11,469 threshold
    loop = _loop(messages)
    note_request_measurement(loop, SimpleNamespace(last_request_input_tokens=12_000))
    messages[1] = {"role": "system", "content": "summary of earlier work"}
    with pytest.raises(_Compacted):
        compact_tool_loop_context(loop, num_tools=NUM_TOOLS)


def test_an_unknown_raw_window_keeps_the_estimate_path(compactions: list[Any]) -> None:
    loop = _loop(_history(12_000), raw_window=0)  # past the 11,469 threshold
    note_request_measurement(loop, SimpleNamespace(last_request_input_tokens=12_000))
    assert isinstance(loop.request_measurement, RequestMeasurement)
    with pytest.raises(_Compacted):
        compact_tool_loop_context(loop, num_tools=NUM_TOOLS)


def test_a_completed_compaction_clears_the_provider_count(monkeypatch: pytest.MonkeyPatch) -> None:
    compacted = [{"role": "user", "content": "summary"}]
    monkeypatch.setattr(
        tool_loop_compaction,
        "compact_context",
        lambda *_args, **_kwargs: SimpleNamespace(
            messages=compacted, tokens_before=11_000, tokens_after=100, error=None,
            strategy="full", summary_status="ok", summary_failure_code=None,
            summary_message="summary", covered_through_tool_call_id=None,
            summary_input_dropped_messages=0,
        ),
    )
    monkeypatch.setattr(tool_loop_compaction, "resolve_compaction_prompt", lambda _config: None)
    loop = _loop(_history(1_000))
    loop.cache_break_detector = None
    note_request_measurement(loop, SimpleNamespace(last_request_input_tokens=30_000))
    compact_tool_loop_context(loop, num_tools=NUM_TOOLS)
    assert loop.working_messages == compacted
    assert loop.request_measurement is None


def test_the_divider_and_logs_show_the_providers_whole_prompt_counts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Wave 2 item 5: the pass counts messages with the char estimator (about 2x low), so the
    # divider read "11k -> 100" beside a 30k Context meter. With a provider count it shows that.
    from sidecar.ai.routing.loop_events import ContextCompactedEvent, ContextCompactionStartedEvent

    compacted = [{"role": "user", "content": "summary"}]
    monkeypatch.setattr(
        tool_loop_compaction,
        "compact_context",
        lambda *_args, **_kwargs: SimpleNamespace(
            messages=compacted, tokens_before=11_000, tokens_after=100, error=None,
            strategy="full", summary_status="ok", summary_failure_code=None,
            summary_message="summary", covered_through_tool_call_id=None,
            summary_input_dropped_messages=0,
        ),
    )
    monkeypatch.setattr(tool_loop_compaction, "resolve_compaction_prompt", lambda _config: None)
    logged: dict[str, dict[str, Any]] = {}
    monkeypatch.setattr(
        tool_loop_compaction,
        "log_event",
        lambda *_args, **kwargs: logged.__setitem__(kwargs["event"], kwargs["data"]),
    )
    loop = _loop(_history(1_000))
    loop.cache_break_detector = None
    note_request_measurement(loop, SimpleNamespace(last_request_input_tokens=30_000))
    compact_tool_loop_context(loop, num_tools=NUM_TOOLS)

    events = [call.args[0] for call in loop.runtime.emit_safe.call_args_list]
    started = next(e for e in events if isinstance(e, ContextCompactionStartedEvent))
    done = next(e for e in events if isinstance(e, ContextCompactedEvent))
    assert started.tokens_before == 30_000
    assert done.tokens_before == 30_000
    assert 100 < done.tokens_after < 30_000
    assert logged["ai.router.compaction_triggered"]["tokens_used"] == 30_000
    assert logged["ai.router.compaction_completed"]["tokens_before"] == 30_000
    assert logged["ai.router.compaction_completed"]["tokens_after"] == done.tokens_after


def test_a_pass_the_provider_forces_aims_at_the_provider_trigger(compactions: list[Any]) -> None:
    # The estimate sits under its own threshold while the provider's count is over the
    # unpadded trigger: the pass gets a scale that moves its target to match.
    messages = _history(8_000)
    loop = _loop(messages)
    note_request_measurement(loop, SimpleNamespace(last_request_input_tokens=26_000))
    tokens_now = estimate_messages_tokens(messages, None)
    assert tokens_now < _budget().auto_compact_threshold(NUM_TOOLS)
    with pytest.raises(_Compacted):
        compact_tool_loop_context(loop, num_tools=NUM_TOOLS)
    trigger = loop.budget_tracker.provider_compact_threshold(NUM_TOOLS)
    estimate_threshold = _budget().auto_compact_threshold(NUM_TOOLS)
    fixed = tool_loop_compaction._fixed_prompt_tokens(loop, loop.budget_tracker)
    # No leading system row here, so the separate system prompt joins the tool schemas.
    assert fixed > loop.budget_tracker.meter_tool_tokens() > 0
    scale = compactions[-1]["threshold_scale"]
    assert 0 < scale < 1
    # Read in the provider's units (the same ratio for every part of the prompt), the pass
    # target plus the part it cannot shrink lands at two-thirds of the trigger (row 183 W3).
    ratio = 26_000 / (tokens_now + fixed)
    target = estimate_threshold * scale * 2 / 3
    assert ratio * (target + fixed) == pytest.approx(trigger * 2 / 3, rel=0.001)


def test_an_unforced_estimate_pass_keeps_its_own_target(compactions: list[Any]) -> None:
    loop = _loop(_history(12_000))  # past the 11,469 threshold
    with pytest.raises(_Compacted):
        compact_tool_loop_context(loop, num_tools=NUM_TOOLS)
    assert compactions[-1]["threshold_scale"] == 1.0


def test_a_scaled_pass_trims_to_the_scaled_micro_target() -> None:
    budget = _budget()
    messages = _history(14_000) + [{"role": "user", "content": "tail"}] * 6
    policy = compaction_policy({})
    full = compact_context(messages, budget, None, num_tools=NUM_TOOLS, force=True, policy=policy)
    scaled = compact_context(
        messages, budget, None, num_tools=NUM_TOOLS, force=True, policy=policy, threshold_scale=0.6,
    )
    assert full.strategy == scaled.strategy == "micro"
    assert scaled.tokens_after < full.tokens_after
    assert scaled.tokens_after <= int(budget.auto_compact_threshold(NUM_TOOLS) * 0.6 * 2 / 3)


def test_the_meter_shows_the_trigger_compaction_uses_once_the_provider_counts() -> None:
    # A 350k Anthropic window: the estimate's headroom leaves 245k, and the meter reads the
    # estimate's new-turn tick until compaction fires on the provider's count of the raw window.
    tracker = BudgetTracker(
        budget=TokenBudget(context_window=245_000, max_output_tokens=128_000,
                           tool_overhead_per_tool=500),
        num_tools=44, backend=None, raw_context_window=350_000,
    )
    estimate_trigger = tracker.meter_compact_threshold()
    # Window 245,000, floor = max(61,250 quarter cap, 9,392) = 61,250, error line 183,750:
    # trigger = min(220,500, 183,750, 183,749) = 183,749 (reply_reserve), less 44 * 500 =
    # 22,000 of tools = 161,749; the tick is int(161,749 * 0.9) = 145,574 plus the 22,000.
    assert estimate_trigger == 145_574 + 22_000 == 167_574
    assert 160_000 < estimate_trigger < 175_000
    loop = _loop(_history(1_000))
    loop.budget_tracker = tracker
    note_request_measurement(loop, SimpleNamespace(last_request_input_tokens=200_000))
    assert tracker.provider_counted is True
    # Raw window 350,000: floor = max(87,500, 9,392), error line 262,500;
    # min(315,000, 262,500, 262,499) = 262,499 whole-prompt tokens drive compaction; the tick
    # is int((262,499 - 22,000) * 0.9) + 22,000 = 216,449 + 22,000 = 238,449.
    assert tracker.provider_compact_threshold() == 262_499
    assert tracker.meter_compact_threshold() == 238_449
    assert tracker.meter_compact_threshold() > 235_000  # the old reading of the provider's trigger
    assert tracker.meter_compact_threshold() == tracker.budget.new_turn_tick(262_499, 44)


# -- a provider overflow compacts once and retries once (row 183 W1) ---------------------------


class _Overflow(Exception):
    classification = "prompt_too_long"
    status_code: int | None = 400


class _InBandOverflow(_Overflow):
    classification = "context_overflow"
    status_code = None


def _recovering(monkeypatch: pytest.MonkeyPatch, *, frees: bool = True) -> list[bool]:
    forced: list[bool] = []

    def _fake(loop: Any, *, num_tools: int, force: bool = False) -> int:
        forced.append(force)
        if frees:
            loop.working_messages = [{"role": "user", "content": "summary"}]
        return 0

    monkeypatch.setattr(tool_loop_compaction, "compact_tool_loop_context", _fake)
    return forced


def _generator(*outcomes: Any) -> tuple[Any, list[Any]]:
    seen: list[Any] = []
    queue = list(outcomes)

    def generate(*, working_messages: Any, **_step: Any) -> Any:
        seen.append(working_messages)
        outcome = queue.pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    return generate, seen


def _recover(loop: Any, generate: Any) -> Any:
    return tool_loop_compaction.generate_with_overflow_recovery(
        loop, generate, lambda rows: [dict(row) for row in rows], runtime="r"
    )


def test_an_overflow_compacts_with_force_and_retries_with_the_new_history(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    forced = _recovering(monkeypatch)
    loop = _loop(_history(1_000))
    generate, seen = _generator(_Overflow("prompt is too long"), "answer")
    assert _recover(loop, generate) == "answer"
    assert forced == [True]
    assert seen[1] == [{"role": "user", "content": "summary"}]
    assert loop.overflow_recoveries == 1


def test_the_tool_loop_failure_wrapping_the_provider_error_is_recognised(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from sidecar.ai.tools.contracts import ToolExecutionFailure

    forced = _recovering(monkeypatch)
    loop = _loop(_history(1_000))
    wrapped = ToolExecutionFailure(
        code="CMP-LOOP-0001", message="model generation failed",
        error_details={"classification": "prompt_too_long"},
    )
    wrapped.__cause__ = _Overflow("prompt is too long")
    generate, _seen = _generator(wrapped, "answer")
    assert _recover(loop, generate) == "answer"
    assert forced == [True]


def test_an_overflow_on_the_retry_and_past_the_cap_is_not_retried(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    forced = _recovering(monkeypatch)
    loop = _loop(_history(1_000))
    generate, _seen = _generator(_Overflow("first"), _Overflow("second"))
    with pytest.raises(_Overflow, match="second"):
        _recover(loop, generate)
    loop.working_messages = _history(1_000)
    generate, _seen = _generator(_Overflow("third"), "answer")
    assert _recover(loop, generate) == "answer"
    loop.working_messages = _history(1_000)
    generate, _seen = _generator(_Overflow("fourth"))
    with pytest.raises(_Overflow, match="fourth"):
        _recover(loop, generate)
    assert forced == [True] * tool_loop_compaction.MAX_OVERFLOW_RECOVERIES


@pytest.mark.parametrize("error", [RuntimeError("rate limited"), _InBandOverflow("in band")])
def test_other_failures_are_not_retried(monkeypatch: pytest.MonkeyPatch, error: Exception) -> None:
    # An in-band overflow can follow streamed text, so a resend could show it twice.
    forced = _recovering(monkeypatch)
    loop = _loop(_history(1_000))
    generate, seen = _generator(error)
    with pytest.raises(type(error)):
        _recover(loop, generate)
    assert forced == [] and len(seen) == 1


def test_a_compaction_that_frees_nothing_raises_the_overflow(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    forced = _recovering(monkeypatch, frees=False)
    loop = _loop(_history(1_000))
    generate, seen = _generator(_Overflow("prompt is too long"))
    with pytest.raises(_Overflow):
        _recover(loop, generate)
    assert forced == [True] and len(seen) == 1


def test_a_leading_system_row_is_not_counted_twice_in_the_fixed_part() -> None:
    loop = _loop([{"role": "system", "content": "system " * 2_000}, *_history(1_000)])
    loop.system_prompt = "system " * 2_000
    assert tool_loop_compaction._fixed_prompt_tokens(loop, loop.budget_tracker) == (
        loop.budget_tracker.meter_tool_tokens()
    )


def test_a_compaction_that_frees_nothing_closes_with_a_stalled_divider(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Row 230 audit M5: the stall returned without a ContextCompactedEvent, leaving the live
    # "Compacting" activity open and no divider saying why.
    from sidecar.ai.context.compaction import CompactionResult
    from sidecar.ai.routing.loop_events import ContextCompactedEvent

    messages = _history(12_000)
    tokens = estimate_messages_tokens(messages, None)
    monkeypatch.setattr(
        tool_loop_compaction,
        "compact_context",
        lambda rows, *_args, **_kwargs: CompactionResult(
            messages=list(rows), strategy="micro", tokens_before=tokens, tokens_after=tokens,
            summary_status="failed", summary_failure_code="no_reduction",
        ),
    )
    monkeypatch.setattr(tool_loop_compaction, "resolve_compaction_prompt", lambda _config: None)
    loop = _loop(messages)

    compact_tool_loop_context(loop, num_tools=NUM_TOOLS)

    assert loop.compaction_stalled is True
    events = [call.args[0] for call in loop.runtime.emit_safe.call_args_list]
    closed = [event for event in events if isinstance(event, ContextCompactedEvent)]
    assert len(closed) == 1
    assert closed[0].reason_code == "compaction_stalled" and closed[0].strategy == "none"
    assert closed[0].summary_message is None and closed[0].covered_through_tool_call_id is None


def _measured_screenshot_loop(provider_tokens: int) -> Any:
    import base64

    from sidecar.ai.engines.vision_input import VisionImage
    from sidecar.ai.routing.loop_runtime import LoopRuntime
    from sidecar.ai.routing.preview_vision import PreviewObservation

    png = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8AAQv8BD/kD/YURmXYAAAAASUVORK5CYII="
    )
    keys = ["s1", "s2", "s3"]
    messages = _history(8_000)
    for key in keys:
        messages.extend([
            {"role": "assistant", "content": "", "tool_calls": [
                {"id": key, "name": "browser", "arguments": {"action": "screenshot"}}]},
            {"role": "tool", "name": "browser", "tool_call_id": key, "content": f"shot {key}"},
        ])
    runtime = LoopRuntime(request_id="req-mshot", session_id="sess-mshot")
    for key in keys:
        runtime.preview_images[key] = PreviewObservation(
            image=VisionImage("image/png", 920, 720, 1, png),
            supplied=True,
            tool_id="browser",
        )
    loop = _loop(messages)
    loop.runtime = runtime
    note_request_measurement(loop, SimpleNamespace(last_request_input_tokens=provider_tokens))
    return loop


def test_measured_compaction_skips_when_releasing_supplied_screenshots_recovers_headroom(
    compactions: list[Any],
) -> None:
    # Provider trigger is 24,575; 3 supplied 920x720 screenshots = 3,312 tokens (under 4,096 floor).
    # At 26,000 provider tokens, freeing 3,312 drops the next prompt to ~22,688 <= 24,575.
    loop = _measured_screenshot_loop(provider_tokens=26_000)

    current = compact_tool_loop_context(loop, num_tools=NUM_TOOLS)

    assert compactions == []
    assert loop.runtime.preview_images == {}
    assert loop.request_measurement is None
    assert current <= _budget().auto_compact_threshold(NUM_TOOLS)


def test_measured_compaction_still_runs_when_releasing_screenshots_leaves_provider_over_trigger(
    compactions: list[Any],
) -> None:
    # At 30,000 provider tokens, freeing 3,312 still leaves ~26,688 > 24,575 -> must compact.
    loop = _measured_screenshot_loop(provider_tokens=30_000)

    with pytest.raises(_Compacted):
        compact_tool_loop_context(loop, num_tools=NUM_TOOLS)

    assert loop.runtime.preview_images == {}
    assert loop.request_measurement is None
    assert compactions[-1]["force"] is True
    assert 0 < compactions[-1]["threshold_scale"] < 1


def test_an_overflow_frees_room_even_when_stalled_and_the_estimate_undershot() -> None:
    # JB-534: the provider refused a prompt the local estimate puts under its trigger.
    messages = _history(9_000)
    for index, row in enumerate(messages[1:], start=1):
        row["tool_call_id"] = f"c{index}"
    loop = _loop(messages)
    loop.kernel._build_compaction_generate_fn.return_value = None
    loop.kernel._compaction_breakers.for_key.return_value = None
    loop.compaction_stalled = True
    loop.cache_break_detector = None
    before = estimate_messages_tokens(messages, None)
    assert before < _budget().auto_compact_threshold(NUM_TOOLS)
    generate, seen = _generator(_Overflow("prompt is too long"), "answer")

    assert _recover(loop, generate) == "answer"

    assert estimate_messages_tokens(seen[1], None) < before
