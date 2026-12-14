"""Semantic stuck-loop detector (Phase 6).

Pure helper that consumes a recent window of ``ToolObservationEvent`` and
returns a ``StuckLoopFinding`` when one of four semantic patterns is
recognized. The detector is **additive** to the existing syntactic
``StopController._check_cycle`` — the syntactic detector still fires first;
this module only catches patterns the syntactic check misses.

The function is pure (no clock, no I/O); given the same input it always
produces the same output. Pattern priority is most-specific first:

1. ``repeated_observation`` — same argument-aware observation signature
   appears ≥ 4 times consecutively.
2. ``repeated_errors`` — the newest event carries an ``error_code`` and the
   same ``(error_code, _result_digest)`` pair appears ≥ 3 times among the
   window's last 6 events (a digest-less failure keys on its code alone).
3. ``alternating_cycle`` — semantic signatures repeat a period-2..4 cycle
   for three full rounds at the tail of the window.
4. ``micro_read_stepping`` — ≥ 6 consecutive completed ``read_file``
   observations step through the same path in tiny line slices (``limit <= 20``).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Sequence

from sidecar.ai.error_codes import (
    CMP_LOOP_REPEATED_ERRORS,
    CMP_LOOP_REPEATED_OBSERVATIONS,
    CMP_LOOP_STUCK_SUSPECTED,
)
from sidecar.ai.routing.tool_observation import (
    KIND_MODEL_REASONING_DELTA,
    KIND_MODEL_TOOL_REQUESTED,
    KIND_MODEL_VISIBLE_TEXT_DELTA,
    KIND_TOOL_EXECUTION_FAILED,
    KIND_TOOL_EXECUTION_OBSERVED,
    KIND_TOOL_EXECUTION_STARTED,
    ToolObservationEvent,
    observation_signature,
)

PATTERN_REPEATED_OBSERVATION = "repeated_observation"
PATTERN_REPEATED_ERRORS = "repeated_errors"
PATTERN_ALTERNATING_CYCLE = "alternating_cycle"
PATTERN_MICRO_READ_STEPPING = "micro_read_stepping"
_REPEATED_OBSERVATION_THRESHOLD = 4
_REPEATED_ERROR_THRESHOLD = 3
_REPEATED_ERROR_WINDOW = 6
_ALTERNATING_CYCLE_MIN_PERIOD = 2
_ALTERNATING_CYCLE_MAX_PERIOD = 4
_ALTERNATING_CYCLE_ROUNDS = 3
_MICRO_READ_STEPPING_THRESHOLD = 6
_STREAMING_DELTA_KINDS = frozenset(
    {
        KIND_MODEL_REASONING_DELTA,
        KIND_MODEL_VISIBLE_TEXT_DELTA,
    }
)
_TOOL_LIFECYCLE_PREAMBLE_KINDS = frozenset(
    {
        KIND_MODEL_TOOL_REQUESTED,
        KIND_TOOL_EXECUTION_STARTED,
    }
)
_TOOL_OUTCOME_KINDS = frozenset(
    {
        KIND_TOOL_EXECUTION_OBSERVED,
        KIND_TOOL_EXECUTION_FAILED,
    }
)


def _recent_eligible_events(
    events: Sequence[ToolObservationEvent],
    *,
    window: int,
) -> tuple[ToolObservationEvent, ...]:
    bounded_window = max(int(window or 0), 0)
    if bounded_window <= 0:
        return ()
    eligible = tuple(
        event
        for event in events
        if event.kind not in _STREAMING_DELTA_KINDS
    )
    # Real tool streams record requested -> started -> observed/failed per call.
    # Once completed outcomes exist, strip the per-call lifecycle preamble rows
    # and pending wait-poll outcomes so the window measures actual settled tool
    # outcomes instead of interleaving three distinct kinds per call (which
    # blinds repeated-observation and cycle checks) or tripping on job polls.
    if any(event.kind in _TOOL_OUTCOME_KINDS for event in eligible):
        eligible = tuple(
            event
            for event in eligible
            if event.kind not in _TOOL_LIFECYCLE_PREAMBLE_KINDS
            and not event._pending_result
        )
    return eligible[-bounded_window:]


def _detect_repeated_observation(
    recent: tuple[ToolObservationEvent, ...],
    signatures: tuple[str, ...],
) -> StuckLoopFinding | None:
    keys = signatures
    run = 1
    for index in range(1, len(keys)):
        if keys[index] == keys[index - 1]:
            run += 1
        else:
            run = 1
        if run >= _REPEATED_OBSERVATION_THRESHOLD:
            event = recent[index]
            kind = event.kind
            tool_name = event.tool_name or ""
            error_code = event.error_code or ""
            tool_label = tool_name or "<no-tool>"
            error_label = f" error={error_code}" if error_code else ""
            return StuckLoopFinding(
                pattern=PATTERN_REPEATED_OBSERVATION,
                code=CMP_LOOP_REPEATED_OBSERVATIONS,
                summary=(
                    f"Same observation kind={kind} tool={tool_label}{error_label} "
                    f"repeated {run} times consecutively."
                ),
                signatures=signatures,
            )
    return None


def find_repeating_period(
    sequence: Sequence[object],
    *,
    min_period: int = _ALTERNATING_CYCLE_MIN_PERIOD,
    max_period: int = _ALTERNATING_CYCLE_MAX_PERIOD,
    rounds: int = _ALTERNATING_CYCLE_ROUNDS,
) -> int | None:
    """Return the smallest period in ``[min_period, max_period]`` repeated
    ``rounds`` consecutive times at the tail of *sequence*, else ``None``."""
    for period in range(min_period, max_period + 1):
        needed = period * rounds
        if len(sequence) < needed:
            continue
        tail = sequence[-needed:]
        first_round = tail[:period]
        if len(set(first_round)) > 1 and all(
            tail[round_idx * period : (round_idx + 1) * period] == first_round
            for round_idx in range(1, rounds)
        ):
            return period
    return None


def _detect_repeated_errors(
    recent: tuple[ToolObservationEvent, ...],
    signatures: tuple[str, ...],
) -> StuckLoopFinding | None:
    if not recent or not recent[-1].error_code:
        return None
    error_window = recent[-_REPEATED_ERROR_WINDOW:]
    # Key on (error_code, _result_digest) so distinct failing test outputs in an
    # edit-test-edit-test loop do not trip as stuck, while identical failures
    # (or legacy digest-less events where _result_digest == "") still match.
    error_keys = [
        (event.error_code, event._result_digest)
        for event in error_window
        if event.error_code
    ]
    if not error_keys:
        return None
    # First-seen order keeps the surfaced error stable when multiple
    # codes share the threshold count.
    seen: list[tuple[str, str]] = []
    for key in error_keys:
        if key not in seen:
            seen.append(key)
    for key in seen:
        occurrences = error_keys.count(key)
        if occurrences >= _REPEATED_ERROR_THRESHOLD:
            code = key[0]
            return StuckLoopFinding(
                pattern=PATTERN_REPEATED_ERRORS,
                code=CMP_LOOP_REPEATED_ERRORS,
                summary=(
                    f"Error {code} repeated {occurrences} times in the recent "
                    f"{len(error_window)}-event window."
                ),
                signatures=signatures,
            )
    return None


def _detect_alternating_cycle(
    signatures: tuple[str, ...],
) -> StuckLoopFinding | None:
    period = find_repeating_period(
        signatures,
        min_period=_ALTERNATING_CYCLE_MIN_PERIOD,
        max_period=_ALTERNATING_CYCLE_MAX_PERIOD,
        rounds=_ALTERNATING_CYCLE_ROUNDS,
    )
    if period is None:
        return None
    summary = (
        "Alternating cycle between two observation signatures detected "
        "for three rounds."
        if period == _ALTERNATING_CYCLE_MIN_PERIOD
        else (
            f"Repeating {period}-step cycle of observation signatures "
            "detected for three rounds."
        )
    )
    return StuckLoopFinding(
        pattern=PATTERN_ALTERNATING_CYCLE,
        code=CMP_LOOP_STUCK_SUSPECTED,
        summary=summary,
        signatures=signatures,
    )


def _detect_micro_read_stepping(
    events: Sequence[ToolObservationEvent],
    *,
    window: int,
    signatures: tuple[str, ...],
) -> StuckLoopFinding | None:
    outcomes = tuple(
        event for event in events if event.kind in _TOOL_OUTCOME_KINDS
    )[-window:]
    if len(outcomes) < _MICRO_READ_STEPPING_THRESHOLD:
        return None
    tail = outcomes[-_MICRO_READ_STEPPING_THRESHOLD:]
    target = tail[-1]._micro_read_target
    if (
        not target
        or tail[-1].kind != KIND_TOOL_EXECUTION_OBSERVED
        or tail[-1].tool_name != "read_file"
    ):
        return None
    if all(
        event.kind == KIND_TOOL_EXECUTION_OBSERVED
        and event.tool_name == "read_file"
        and event._micro_read_target == target
        for event in tail
    ):
        return StuckLoopFinding(
            pattern=PATTERN_MICRO_READ_STEPPING,
            code=CMP_LOOP_STUCK_SUSPECTED,
            summary=(
                f"Micro-read stepping on {target} "
                f"({_MICRO_READ_STEPPING_THRESHOLD} consecutive small read_file slices)."
            ),
            signatures=signatures,
        )
    return None


@dataclass(frozen=True)
class StuckLoopFinding:
    """Result of a stuck-loop pattern check."""

    pattern: str
    code: str
    summary: str
    signatures: tuple[str, ...]


def detect_stuck_loop(
    events: Sequence[ToolObservationEvent],
    *,
    window: int = 8,
) -> StuckLoopFinding | None:
    """Return a finding when a semantic stuck pattern is present, else None."""
    if not events:
        return None
    bounded_window = max(int(window or 0), 0)
    if bounded_window <= 0:
        return None
    recent = _recent_eligible_events(events, window=bounded_window)
    if not recent:
        return None
    sigs = tuple(observation_signature(event) for event in recent)

    for detector in (
        _detect_repeated_observation,
        _detect_repeated_errors,
    ):
        finding = detector(recent, sigs)
        if finding is not None:
            return finding

    alternating = _detect_alternating_cycle(sigs)
    if alternating is not None:
        return alternating

    return _detect_micro_read_stepping(events, window=bounded_window, signatures=sigs)


__all__ = [
    "PATTERN_ALTERNATING_CYCLE",
    "PATTERN_MICRO_READ_STEPPING",
    "PATTERN_REPEATED_ERRORS",
    "PATTERN_REPEATED_OBSERVATION",
    "StuckLoopFinding",
    "detect_stuck_loop",
    "find_repeating_period",
]
