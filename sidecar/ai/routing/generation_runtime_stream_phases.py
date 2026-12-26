"""Named phases of one streamed tool-call generation.

Split from ``generation_runtime_stream._stream_generate_with_tools`` (row 207):
opening the provider stream, the stall watchdog's decisions, the stop results,
and one handler per chunk kind. The chunk loop itself (and its ``break``,
``return``, ``raise`` and ``finally``) stays in ``generation_runtime_stream``.

Names the stream module defines or aliases, including those the test suite
patches there (watchdog constants, reader cap/counters), are read through a
function-local import of that module at call time, as are the
generation-runtime hub's ``log_event`` and helpers; this keeps both modules'
patch targets live and this module's import fan-out bounded.
"""

from __future__ import annotations

import logging
import time
from contextlib import suppress
from dataclasses import replace
from enum import Enum
from typing import Any

from sidecar.ai.routing import loop_events as _loop_events
from sidecar.ai.routing import tool_call_canonicalization as _tool_call_canonicalization
from sidecar.ai.routing.generation_runtime_stream_state import _StreamTurnState
from sidecar.ai.tools import models as _tool_models
from sidecar.runtime.local_engine.request_context import current_app_profile_behavior

# Same logger name as the stream module so the records keep their pre-split
# logger identity.
logger = logging.getLogger("sidecar.ai.routing.generation_runtime")

GenerationResult = _tool_models.GenerationResult


class _ChunkSignal(Enum):
    """What the chunk loop does after a non-terminal chunk was handled."""

    CONTINUE = "continue"
    # The thinking budget aborted the generation: leave the loop and return
    # the ``thinking_budget`` result.
    BUDGET_ABORT = "budget_abort"


def _log_sampler_params(kernel: Any, runtime: Any, reasoning_effort: str | None) -> None:
    """Log the effective sampler inputs once per generation."""
    import sidecar.ai.routing.generation_runtime as _gr_hub

    # One line per generation of the effective sampler inputs. An empty
    # app_profile_behavior means no profile bound for this model/engine pair,
    # so the engine fell back to config defaults - the exact mismatch that is
    # otherwise invisible until a degeneration shows up in llama.cpp logs.
    _gr_hub.log_event(
        logger,
        logging.DEBUG,
        component="ai.generation_runtime",
        event="ai.generation_runtime.sampler_params",
        message="Effective sampler params resolved.",
        status="start",
        data={
            "model": str(getattr(kernel._config, "model", "") or ""),
            "engine_type": str(getattr(kernel._config, "engine_type", "") or ""),
            "config_temperature": kernel._config.temperature,
            "reasoning_effort": reasoning_effort or kernel._config.reasoning_effort or "",
            "app_profile_behavior": current_app_profile_behavior(kernel._engine),
        },
        request_id=getattr(runtime, "request_id", ""),
    )


def _model_load_grace(runtime: Any, inactivity_limit: float) -> float:
    """Decide how long the wait for the FIRST chunk may stay silent."""
    # The wait for the FIRST chunk also covers a model (re)load into VRAM, which
    # on local hardware can legitimately take longer than the between-token
    # inactivity window and emits no output (the engine blocks on the provider's
    # first byte). Govern that first wait by a separate, longer model-load grace
    # so a slow load is not mistaken for an engine stall; once any chunk arrives
    # the model is alive and the unchanged inactivity window governs every
    # subsequent wait. ``max`` keeps the grace from ever being shorter than the
    # inter-token window even if misconfigured below it.
    return max(
        inactivity_limit,
        float(
            getattr(runtime, "model_load_grace_seconds", inactivity_limit)
            or inactivity_limit
        ),
    )


def _stop_with_synthetic(
    state: _StreamTurnState,
    *,
    reason: str,
    code: str,
    synthetic: str,
    finish_reason: str,
) -> tuple[GenerationResult, set[str]]:
    """Stop the generation with ``code`` and surface ``synthetic`` as its visible text."""
    state.runtime.emit(_loop_events.StopEvent(reason=reason, code=code))
    state.buffer_content(synthetic)
    state.flush_content()
    state.transition_phase(None)
    return GenerationResult(
        content=synthetic,
        finish_reason=finish_reason,
    ), state.emitted_event_types


def _reject_for_reader_capacity(
    state: _StreamTurnState, stream: Any
) -> tuple[GenerationResult, set[str]]:
    """Fail closed when every provider stream reader slot is taken."""
    import sidecar.ai.routing.generation_runtime_stream as _grs_hub

    close_stream = getattr(stream, "close", None)
    if callable(close_stream):
        try:
            close_stream()
        except Exception:  # noqa: BLE001 - provider close is best-effort.
            pass
    reason = "Provider stream reader capacity exhausted"
    logger.warning(
        reason,
        extra={
            "event": "generation.stream_reader_capacity_rejected",
            "request_id": str(getattr(state.runtime, "request_id", "") or ""),
            "reader_limit": _grs_hub._STREAM_READER_CAP,
            "live_reader_count": _grs_hub.live_stream_reader_count(),
            "quarantined_reader_count": _grs_hub.quarantined_reader_count(),
        },
    )
    return _stop_with_synthetic(
        state,
        reason=reason,
        code=_grs_hub.CMP_RESOURCE_EXCEEDED,
        synthetic="Generation could not start because provider stream capacity is exhausted.",
        finish_reason="error",
    )


def _record_interruption(state: _StreamTurnState, default_reason: str) -> None:
    """Best effort before an interruption re-raises: stash unflushed text, close the phase."""
    with suppress(Exception):  # Preserve the original interruption.
        state.record_unflushed_content(
            getattr(state.runtime.cancel_handle, "reason", default_reason)
        )
        state.transition_phase(None)


def _queue_wait_timeout(runtime: Any, prefill_status: Any, next_watchdog_at: float) -> float:
    """Decide how long the next queue read may block (watchdog, deadline, cancel poll)."""
    import sidecar.ai.routing.generation_runtime_stream as _grs_hub

    now = time.monotonic()
    prefill_status.flush(now)
    wait_timeout = prefill_status.wait_timeout(now, max(0.001, next_watchdog_at - now))
    remaining_deadline = runtime.remaining_wall_clock_seconds(now=now)
    if remaining_deadline is not None:
        wait_timeout = min(wait_timeout, max(0.001, remaining_deadline))
    if getattr(runtime, "cancel_handle", None) is not None:
        wait_timeout = min(wait_timeout, _grs_hub._STREAM_CANCEL_POLL_SECONDS)
    return wait_timeout


def _engine_on_this_pc(kernel: Any) -> bool:
    """False for a cloud engine, whose streams the local activity clock says nothing about."""
    from sidecar.ai.config_models import is_cloud_engine_type

    return not is_cloud_engine_type(getattr(kernel._config, "engine_type", None))


def _fresh_engine_activity_age(
    silent_for: float,
    *,
    request_id: str | None = None,
    silence_started: float | None = None,
    base_window: float | None = None,
    on_this_pc: bool = True,
) -> float | None:
    """Return the engine-activity age when it may defer the stall verdict, else ``None``."""
    import sidecar.ai.routing.generation_runtime_stream as _grs_hub

    engine_liveness = _grs_hub._engine_liveness
    # Unambiguous per-request telemetry always gets the full solo ceiling.
    request_age = engine_liveness.seconds_since_request_activity(request_id)
    if (
        request_age is not None
        and request_age <= _grs_hub._ENGINE_ACTIVITY_FRESH_SECONDS
        and silent_for < _grs_hub._ENGINE_SILENCE_CEILING_SECONDS
    ):
        return request_age
    if not on_this_pc:
        return None  # the clock is a local engine's; it says nothing about a cloud stream

    engine_age = engine_liveness.seconds_since_engine_activity()
    if engine_age is None or engine_age > _grs_hub._ENGINE_ACTIVITY_FRESH_SECONDS:
        return None
    if engine_liveness.active_generation_count() <= 1:
        return engine_age if silent_for < _grs_hub._ENGINE_SILENCE_CEILING_SECONDS else None

    # Concurrent generations share one managed server clock: only defer when
    # fresh activity arrived *during* this silence window (never a stale
    # pre-silence stamp), and bound deferral tightly so a wedged slot still
    # trips promptly instead of hiding behind a healthy sibling for 30 minutes.
    last_stamp = engine_liveness.last_activity_timestamp()
    if silence_started is None or last_stamp is None or last_stamp <= silence_started:
        return None
    concurrent_cap = _grs_hub._ENGINE_CONCURRENT_SILENCE_CEILING_SECONDS
    if base_window is not None and base_window > 0:
        concurrent_cap = min(concurrent_cap, base_window * 3.0)
    return engine_age if silent_for < concurrent_cap else None


def _log_stall_deferred(silent_for: float, engine_age: float, liveness_deferrals: int) -> None:
    """Log the first and every eighth engine-liveness deferral of the stall verdict."""
    if liveness_deferrals == 1 or liveness_deferrals % 8 == 0:
        logger.info(
            "Stream silent %.0fs but the managed engine reported "
            "activity %.1fs ago; deferring the stall verdict "
            "(deferral %d)",
            silent_for,
            engine_age,
            liveness_deferrals,
            extra={
                "event": "generation.stall_deferred_engine_active",
                "silent_seconds": round(silent_for, 1),
                "engine_activity_age_seconds": round(engine_age, 1),
                "deferral_count": liveness_deferrals,
            },
        )


def _record_stall(
    runtime: Any,
    *,
    received_first_chunk: bool,
    current_timeout: float,
    silent_for: float,
    liveness_deferrals: int,
) -> tuple[str, str]:
    """Decide the stall's phase and wording and record it on the runtime.

    Returns ``(stop_reason, synthetic_visible_text)``.
    """
    stall_phase = "inactivity" if received_first_chunk else "model_load"
    if stall_phase == "model_load":
        stall_reason = (
            f"Model load stalled (no output for {current_timeout:.0f}s "
            "while loading the model)"
        )
        synthetic = "Generation timed out before the model produced any output."
    else:
        stall_reason = f"Engine stalled (no output for {current_timeout:.0f}s)"
        synthetic = "Generation timed out due to engine inactivity."
    if liveness_deferrals:
        stall_reason += (
            f" after {silent_for:.0f}s of silence"
            f" ({liveness_deferrals} engine-liveness deferrals)"
        )
    # Record the phase so ``tool_loop`` builds a phase-accurate user
    # message, and whether the engine was provably still working while
    # the stream was silent -- blaming the machine is wrong when it
    # was. Never let a diagnostics write break the turn.
    try:
        runtime.stall_phase = stall_phase
        runtime.stall_engine_was_active = bool(liveness_deferrals)
    except Exception:  # noqa: BLE001 - diagnostics are best-effort
        pass
    return stall_reason, synthetic


def _thinking_budget_result(state: _StreamTurnState) -> tuple[GenerationResult, set[str]]:
    """Close the generation the thinking budget aborted, keeping what streamed so far."""
    state.transition_phase(None)
    guard = getattr(state, "thinking_guard", None)
    guard_reason = str(
        getattr(guard, "first_trip_reason", None)
        or getattr(guard, "stop_reason", None)
        or ""
    )
    onset_chars = getattr(guard, "repetition_onset_offset_chars", None)
    return GenerationResult(
        content="".join(state.content_parts).strip(),
        finish_reason="thinking_budget",
        thinking_text="".join(state.thinking_parts).strip(),
        thinking_guard_reason=guard_reason,
        thinking_repetition_onset_chars=onset_chars,
    ), state.emitted_event_types


def _merge_streamed_output(
    state: _StreamTurnState, result: GenerationResult, final_thinking: str
) -> GenerationResult:
    """Reconcile the terminal result with what streamed: one source for text and thinking."""
    if final_thinking and not state.thinking_parts:
        # No budget-abort break here: this is the provider's clean
        # terminal, so generation is already over and the result may
        # carry tool calls that must dispatch (mirrors the engine
        # guards, which gate their aborts on ``not chunk_done``).
        state.emit_thinking(final_thinking, persist=True)
    if str(result.content or "") and not state.content_parts:
        state.buffer_content(str(result.content))
    if state.content_parts and not str(result.content or ""):
        result = replace(
            result,
            content="".join(state.content_parts).strip(),
        )
    if state.thinking_parts and not final_thinking:
        result = replace(
            result,
            thinking_text="".join(state.thinking_parts).strip(),
        )
    return result


def _stopped_on_terminal_shape(
    state: _StreamTurnState, result: GenerationResult, final_thinking: str
) -> bool:
    """Emit the fail-closed stop for a malformed or reasoning-only terminal; True if it did."""
    import sidecar.ai.routing.generation_runtime_stream as _grs_hub

    # Two terminal-shape fail-closed signals: ``finish_reason ==
    # "tool_calls"`` with no parsed tool_calls (the normalizer
    # suppressed them as malformed), and reasoning-only completions
    # (thinking only, no content, no tool). Either short-circuits
    # the visible-text flush.
    finish_reason_lower = str(result.finish_reason or "").strip().lower()
    has_visible = bool(state.content_parts) or bool(
        str(result.content or "").strip()
    )
    has_tool_calls = bool(result.tool_calls)
    has_thinking = bool(state.thinking_parts) or bool(final_thinking)
    if finish_reason_lower == "tool_calls" and not has_tool_calls:
        state.record_unflushed_content("malformed_tool_arguments")
        state.runtime.emit(
            _loop_events.StopEvent(
                reason="tool_call arguments could not be parsed",
                code=_grs_hub.CMP_LOOP_INVALID_TOOL_CALL,
            )
        )
        return True
    if (
        not has_visible
        and not has_tool_calls
        and has_thinking
        # A reasoning-only shape with a bad stream terminal is surfaced
        # by the tool-loop fence as retryable CMP-STREAM-INCOMPLETE.
        # This non-retryable stop is reserved for clean terminals.
        and finish_reason_lower
        not in ("incomplete", "error", "thinking_budget", "length")
    ):
        state.runtime.emit(
            _loop_events.StopEvent(
                reason=(
                    "Reasoning-only completion (no visible text "
                    "and no tool call)"
                ),
                code=_grs_hub.CMP_STREAM_REASONING_ONLY,
            )
        )
        return True
    return False


def _handle_terminal_chunk(
    state: _StreamTurnState, provider_result: Any
) -> tuple[GenerationResult, set[str]]:
    """Finish on the provider's clean terminal: merge, canonicalize, fail closed or flush."""
    import sidecar.ai.routing.generation_runtime as _gr_hub

    result = _gr_hub._to_generation_result(provider_result)
    final_thinking = str(result.thinking_text or "").strip()
    result = _merge_streamed_output(state, result, final_thinking)
    result = _tool_call_canonicalization.canonicalize_generation_result(
        result, request_id=getattr(state.runtime, "request_id", ""),
        log_event=_gr_hub.log_event, logger=logger,
    )
    if not _stopped_on_terminal_shape(state, result, final_thinking):
        # Visible text always surfaces as ``chat.token`` before the loop
        # dispatches tool calls, whether it streamed mid-flight or arrived
        # only in the terminal result; the tool loop's stream reset clears
        # the provisional preamble when the loop continues past the tools.
        state.flush_content()
    state.transition_phase(None)
    return result, state.emitted_event_types


def _budget_signal(state: _StreamTurnState) -> _ChunkSignal:
    """Leave the loop when the last thinking delta aborted the generation."""
    return _ChunkSignal.BUDGET_ABORT if state.thinking_budget_aborted else _ChunkSignal.CONTINUE


def _handle_engine_event(state: _StreamTurnState, chunk: Any) -> _ChunkSignal:
    """Route one normalized engine event (text, reasoning, tool-call progress, failure)."""
    import sidecar.ai.routing.generation_runtime_stream as _grs_hub

    kind = str(chunk.kind or "").strip().lower()
    if kind == _grs_hub.ENGINE_EVENT_TEXT_DELTA:
        state.buffer_content(str(chunk.text or ""))
        state.flush_content()
    elif kind == _grs_hub.ENGINE_EVENT_REASONING_DELTA:
        state.emit_thinking(str(chunk.text or ""), persist=bool(chunk.is_complete))
        return _budget_signal(state)
    elif kind == _grs_hub.ENGINE_EVENT_TOOL_CALL_BOUNDARY:
        state.end_reasoning_phase()
        if state.content_parts:
            state.flush_content()
    elif kind == _grs_hub.ENGINE_EVENT_TOOL_CALL_DELTA:
        state.end_reasoning_phase()
        state.runtime.emit(
            _loop_events.ToolCallDeltaEvent(
                call_id=str(chunk.tool_call_id or ""),
                tool_name=chunk.tool_name,
                arguments_delta=str(chunk.arguments_delta or ""),
                sequence=int(chunk.sequence),
            )
        )
    elif kind == _grs_hub.ENGINE_EVENT_TOOL_CALL_COMPLETED:
        state.end_reasoning_phase()
        state.runtime.emit(
            _loop_events.ToolCallCompletedEvent(
                call_id=str(chunk.tool_call_id or ""),
                tool_name=str(chunk.tool_name or ""),
                arguments=dict(chunk.arguments),
                sequence=int(chunk.sequence),
            )
        )
    elif kind == _grs_hub.ENGINE_EVENT_FAILED:
        state.runtime.emit(
            _loop_events.StopEvent(
                reason=str(chunk.text or "Engine stream failed."),
                code=_grs_hub.CMP_LOOP_GENERATION_FAILED,
            )
        )
    # ENGINE_EVENT_DONE and unknown kinds need no action.
    return _ChunkSignal.CONTINUE


def _handle_streaming_event(
    state: _StreamTurnState, chunk: _tool_models.StreamingEvent
) -> _ChunkSignal:
    """Route one legacy ``StreamingEvent`` (thinking, content, tool progress, status)."""
    import sidecar.ai.routing.generation_runtime_stream as _grs_hub

    kind = str(chunk.kind or "content").strip().lower()
    if kind == "thinking":
        state.emit_thinking(str(chunk.text or ""), persist=True)
        return _budget_signal(state)
    if kind == "content":
        state.buffer_content(str(chunk.text or ""))
        state.flush_content()
    elif kind == _tool_models.STREAMING_EVENT_KIND_TOOL_ARGUMENTS_PROGRESS:
        state.end_reasoning_phase()
    elif kind == _grs_hub.THINKING_STATUS_EVENT_KIND and str(chunk.text or "").strip():
        # The engine's guard hid the rest of the reasoning without
        # ending the generation: say so on the live row.
        state.emit_thinking_status(str(chunk.text))
    return _ChunkSignal.CONTINUE


def _handle_stream_chunk(state: _StreamTurnState, chunk: Any) -> _ChunkSignal:
    """Dispatch one non-terminal, non-failure chunk to its handler by type."""
    import sidecar.ai.routing.generation_runtime_stream as _grs_hub

    if isinstance(chunk, _grs_hub.EngineEvent):
        return _handle_engine_event(state, chunk)
    if isinstance(chunk, _tool_models.ToolCallRequest):
        # Mid-stream tool boundary: flush pre-boundary text so it
        # surfaces before the tool-call signal reaches the loop.
        state.end_reasoning_phase()
        if state.content_parts:
            state.flush_content()
        return _ChunkSignal.CONTINUE
    if isinstance(chunk, _tool_models.ThinkingDelta):
        state.emit_thinking(str(chunk.text or ""), persist=chunk.is_complete)
        return _budget_signal(state)
    if isinstance(chunk, _tool_models.StreamingEvent):
        return _handle_streaming_event(state, chunk)
    state.buffer_content(str(chunk or ""))
    state.flush_content()
    return _ChunkSignal.CONTINUE
