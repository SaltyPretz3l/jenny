"""Centralized stop-logic for the tool loop.

``StopController`` answers "continue, degrade, or stop" at each decision
point in the loop.  All stop policies are registered as checks and are
testable in isolation.
"""

from __future__ import annotations

import logging
import math
from dataclasses import dataclass
from enum import Enum
from typing import Any, Callable, Sequence

from sidecar.ai.error_codes import (
    CMP_LOOP_BUDGET_EXCEEDED,
    CMP_LOOP_CYCLE_DETECTED,
    CMP_LOOP_STUCK_SUSPECTED,
    CMP_LOOP_WALL_CLOCK_EXCEEDED,
    CMP_TOOL_RESOURCE_ADMISSION,
)
from sidecar.ai.routing.loop_events import StopEvent
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.stuck_loop_detector import (
    PATTERN_MICRO_READ_STEPPING,
    detect_stuck_loop,
    find_repeating_period,
)
from sidecar.ai.routing.tool_observation import (
    KIND_TURN_FAILED,
    ToolObservationStore,
    is_pending_tool_outcome,
    result_digest,
    tool_argument_fingerprint,
)
from sidecar.ai.tools.models import ToolCallRequest


def is_harness_admission_fault(outcome: Any) -> bool:
    """True for a harness-side admission failure: the call never started, so it is no model loop."""
    return getattr(outcome, "error_code", None) == CMP_TOOL_RESOURCE_ADMISSION


class StopDecision(Enum):
    CONTINUE = "continue"
    DEGRADE = "degrade"
    STOP = "stop"


@dataclass
class StopReason:
    decision: StopDecision
    message: str
    code: str
    user_hint: str = ""
    subcode: str | None = None


# Twelve entries so periodic cycle checks can see three full rounds up to
# period 4 (and low-novelty thrashing across a 9-batch tail).
CYCLE_HISTORY_DEPTH = 12
_CYCLE_MAX_PERIOD = 4
_CYCLE_REPEAT_ROUNDS = 3
_LOW_NOVELTY_WINDOW = 9
_LOW_NOVELTY_MAX_UNIQUE = 3
# Turn-wide zero-novelty tracking catches long-period loops (period > 4, e.g.
# repeating a 20-35 file grep walk) that look 100% unique inside the 12-batch
# sliding window. Threshold 8 (= max_period * (rounds - 1)) lets period-2..4
# checks fire with their specific hints first while stopping long loops early.
_MAX_SEEN_TOOL_SIGNATURES = 2048
_REPEATED_SEEN_STREAK_THRESHOLD = 8
_REPEATED_SEEN_WINDOW = 16
_REPEATED_SEEN_WINDOW_MIN_REPEATS = 13
SEMANTIC_STUCK_LOOP_WINDOW = 12
# Exploration checkpoint (``exploration_checkpoint`` owns the count and the
# earlier nudge): this many read-only rounds in a row wind the turn down once.
EXPLORATION_WIND_DOWN_AFTER = 80
EXPLORATION_WIND_DOWN_HINT = (
    f"You have spent {EXPLORATION_WIND_DOWN_AFTER} tool rounds in a row only reading "
    "and searching. Stop calling tools. Answer the user from "
    "what you have gathered, say plainly what you verified and what you could "
    "not, and name the next step you would take."
)
# Fetch enough non-delta rows to see ≥ 12 completed tool outcomes even when
# each call emits requested + started + observed rows.
_SEMANTIC_STORE_FETCH_LIMIT = 64

# Refines ``terminal_status: "runtime_error"`` for the semantic stuck-loop
# guardrail. Documented in ``docs/operations/turn-diagnostic-schema.md``.
SUBCODE_GUARDRAIL_ABORTED = "guardrail_aborted"
logger = logging.getLogger(__name__)


def _normalize_provider_cost(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        return None
    try:
        normalized = float(value)
    except (TypeError, ValueError):
        return None
    return normalized if math.isfinite(normalized) and normalized >= 0.0 else None


@dataclass
class LoopState:
    """Snapshot of loop state passed to stop-policy checks."""

    iteration: int
    max_iterations: int
    elapsed_seconds: float
    last_tool_calls: tuple[ToolCallRequest, ...] = ()
    previous_tool_calls: tuple[ToolCallRequest, ...] = ()
    last_error_output: str | None = None
    previous_error_output: str | None = None
    provider_cost_usd: float | None = None
    completed_generations: int = 0
    phase: str = "preflight"
    tool_call_history: tuple[tuple[str, ...], ...] = ()
    error_output_history: tuple[str, ...] = ()
    current_tool_signatures: tuple[str, ...] | None = None
    # Turn-wide zero-novelty counters (maintained by advance_cycle_history).
    repeated_seen_streak: int = 0
    repeated_seen_window: tuple[bool, ...] = ()
    # True once the runner has already spent its one summarize-and-stop
    # cycle hint this turn; cycle detections then become terminal STOPs
    # instead of recoverable DEGRADEs.
    cycle_hint_attempted: bool = False
    # Consecutive read-only rounds (exploration_checkpoint).
    exploration_streak: int = 0


def _tool_call_signature(call: ToolCallRequest, digest: str | None = None) -> str:
    """Fingerprint a call, optionally including its normalized result digest."""
    signature = f"{call.tool_id}:{tool_argument_fingerprint(call.arguments)}"
    return signature if digest is None else f"{signature}:{digest}"


def _result_aware_signatures(
    calls: tuple[ToolCallRequest, ...], outcomes: Sequence[Any],
) -> tuple[str, ...]:
    by_call_id = {outcome.call_id: outcome for outcome in outcomes}
    signatures = []
    for call in calls:
        outcome = by_call_id.get(call.call_id)
        if is_pending_tool_outcome(outcome) or is_harness_admission_fault(outcome):
            continue  # a wait poll or a harness fault: neither counts toward a cycle
        output = outcome.output if outcome is not None else ""
        signatures.append(_tool_call_signature(call, result_digest(output)))
    return tuple(signatures)


def advance_cycle_history(  # noqa: PLR0913 - explicit cycle state and execution batch.
    loop: Any,
    history: tuple[tuple[str, ...], ...],
    errors: tuple[str, ...],
    calls: tuple[ToolCallRequest, ...],
    error_output: str | None,
    outcomes: Sequence[Any] = (),
    *,
    result_aware: bool = True,
) -> tuple[tuple[tuple[str, ...], ...], tuple[str, ...]]:
    """Record a batch and retain exactly the signatures the next check should use."""
    signatures = (
        _result_aware_signatures(calls, outcomes) if result_aware
        else tuple(_tool_call_signature(call) for call in calls)
    )
    # None selects legacy request-only checks; () explicitly represents a wait batch.
    loop.current_tool_signatures = signatures if result_aware else None
    if signatures:
        history = (*history, signatures)[-CYCLE_HISTORY_DEPTH:]
        if result_aware:
            seen = getattr(loop, "seen_tool_signatures", None)
            if not isinstance(seen, dict):
                seen = {}
                loop.seen_tool_signatures = seen
            all_seen_before = all(sig in seen for sig in signatures)
            for sig in signatures:
                if sig in seen:
                    seen.pop(sig, None)
                seen[sig] = None
            while len(seen) > _MAX_SEEN_TOOL_SIGNATURES:
                seen.pop(next(iter(seen)), None)
            prior_streak = int(getattr(loop, "repeated_seen_streak", 0) or 0)
            loop.repeated_seen_streak = prior_streak + 1 if all_seen_before else 0
            prior_window = tuple(getattr(loop, "repeated_seen_window", ()) or ())
            loop.repeated_seen_window = (
                *prior_window,
                all_seen_before,
            )[-_REPEATED_SEEN_WINDOW:]
    if error_output is not None:
        # A harness admission fault is not the model repeating itself: no count, no reset.
        if not any(is_harness_admission_fault(o) and o.output == error_output for o in outcomes):
            errors = (*errors, error_output)[-CYCLE_HISTORY_DEPTH:]
    elif signatures:
        # A non-wait batch succeeded: reset the consecutive-error buffer so an
        # earlier deterministic failure separated by successful edits does not
        # trip the 2-strike error check on a later retry.
        errors = ()
    return history, errors


class StopController:
    """Evaluates all registered stop policies per iteration."""

    def __init__(
        self,
        runtime: LoopRuntime,
        wall_clock_deadline: float | None = None,
        max_budget_usd: float | None = None,
        *,
        enable_cycle_detection: bool = True,
        observation_store: ToolObservationStore | None = None,
    ) -> None:
        self._runtime = runtime
        self._wall_clock_deadline = wall_clock_deadline
        self._max_budget_usd = max_budget_usd
        self._enable_cycle_detection = enable_cycle_detection
        self._observation_store = observation_store
        self._budget_unavailable_logged = False
        self._semantic_hint_sequence = 0
        self._checks: list[Callable[[LoopState], StopReason | None]] = []
        self._register_defaults()

    def _register_defaults(self) -> None:
        if self._wall_clock_deadline is not None:
            self._checks.append(self._check_wall_clock)
        if self._max_budget_usd is not None:
            self._checks.append(self._check_budget)
        if self._enable_cycle_detection:
            self._checks.append(self._check_cycle)
            self._checks.append(self._check_exploration)

    def evaluate(self, state: LoopState) -> StopReason | None:
        """Run all checks.  Return first non-None stop reason, or None.

        After the syntactic checks, consult the semantic
        ``stuck_loop_detector`` over the recent observation buffer. The
        syntactic detector wins when both fire — the semantic detector
        only catches patterns the syntactic check misses.
        """
        for check in self._checks:
            reason = check(state)
            if reason is not None:
                # DEGRADE reasons are recoverable: the runner pauses tools
                # and injects the summarize hint, then the turn continues to
                # a graceful finish. Emitting a terminal StopEvent or a
                # ``turn_failed`` audit row here would mislabel a turn that
                # goes on to complete.
                if reason.decision is not StopDecision.STOP:
                    self._record_semantic_hint_watermark()
                    return reason
                self._runtime.emit(
                    StopEvent(
                        reason=reason.message,
                        code=reason.code,
                        user_hint=reason.user_hint,
                        subcode=reason.subcode,
                    )
                )
                # The promotion bridge feeds off ``ToolObservationStore``;
                # syntactic stops must record an audit row so the Electron
                # collector can promote them into ``turn_events``.
                # ``_check_semantic_stuck_loop`` audits its own row, so this
                # path stays scoped to the syntactic checks. Summary mirrors
                # the semantic-detector richness — code first for grep, then
                # the human-readable reason capped to keep the audit buffer
                # bounded.
                if reason.code:
                    summary_message = (reason.message or "")[:120]
                    summary = (
                        f"turn_failed {reason.code} {summary_message}".rstrip()
                    )
                    self._runtime.audit(
                        KIND_TURN_FAILED,
                        error_code=reason.code,
                        summary=summary,
                    )
                return reason
        semantic_reason = self._check_semantic_stuck_loop(state)
        if semantic_reason is not None:
            if semantic_reason.decision is not StopDecision.STOP:
                return semantic_reason
            self._runtime.emit(
                StopEvent(
                    reason=semantic_reason.message,
                    code=semantic_reason.code,
                    user_hint=semantic_reason.user_hint,
                    subcode=semantic_reason.subcode,
                )
            )
            return semantic_reason
        return None

    def _record_semantic_hint_watermark(self) -> None:
        store = self._observation_store
        if store is None:
            return
        try:
            recent = store.recent_events(
                request_id=self._runtime.request_id,
                limit=SEMANTIC_STUCK_LOOP_WINDOW,
            )
        except Exception:  # noqa: BLE001  # telemetry
            return
        self._semantic_hint_sequence = max(
            (event.sequence for event in recent),
            default=self._semantic_hint_sequence,
        )

    def _check_semantic_stuck_loop(self, state: LoopState) -> StopReason | None:
        store = self._observation_store
        if store is None:
            return None
        try:
            recent = store.recent_events(
                request_id=self._runtime.request_id,
                limit=_SEMANTIC_STORE_FETCH_LIMIT,
                exclude_deltas=True,
            )
            if state.cycle_hint_attempted and self._semantic_hint_sequence:
                recent = tuple(
                    event
                    for event in recent
                    if event.sequence > self._semantic_hint_sequence
                )
            finding = detect_stuck_loop(recent, window=SEMANTIC_STUCK_LOOP_WINDOW)
        except Exception:  # noqa: BLE001  # telemetry
            return None
        if finding is None:
            return None
        user_hint = (
            (
                "You stepped through the same file in many tiny read_file slices. "
                "Stop calling tools, summarize what you found so far, and tell the "
                "user what remains unread."
            )
            if finding.pattern == PATTERN_MICRO_READ_STEPPING
            else (
                "The recent observation pattern suggests the model is stuck. "
                "Stop calling tools, summarize what you have, and tell the "
                "user what you could not resolve."
            )
        )
        if not state.cycle_hint_attempted:
            self._record_semantic_hint_watermark()
            return StopReason(
                decision=StopDecision.DEGRADE,
                message=(
                    "I may be repeating tool activity, so I am pausing tools "
                    "and summarizing the work completed so far."
                ),
                code=finding.code,
                user_hint=user_hint,
                subcode=SUBCODE_GUARDRAIL_ABORTED,
            )
        self._runtime.audit(
            KIND_TURN_FAILED,
            error_code=finding.code,
            summary=(
                f"semantic_stuck_loop pattern={finding.pattern} "
                f"summary={finding.summary}"
            ),
        )
        return StopReason(
            decision=StopDecision.STOP,
            message=(
                "I got stuck repeating tool activity, so I stopped before "
                "making more tool calls."
            ),
            code=finding.code,
            user_hint=user_hint,
            subcode=SUBCODE_GUARDRAIL_ABORTED,
        )

    def _check_wall_clock(self, state: LoopState) -> StopReason | None:
        # Read the runtime's deadline live rather than ``self._wall_clock_deadline``
        # (the constructor-time copy): an ask_user wait is credited back onto
        # ``runtime.wall_clock_deadline`` after it settles (tool_execution.py's
        # human-interaction credit, mirroring approval-wait crediting), and this
        # check must see that credit immediately rather than judge the turn
        # against a deadline frozen before the wait happened.
        deadline = self._runtime.wall_clock_deadline
        if deadline is None:
            deadline = self._wall_clock_deadline
        if deadline is None:
            return None
        if self._runtime.clock() >= deadline:
            return StopReason(
                decision=StopDecision.STOP,
                message=(f"Loop wall-clock limit exceeded after {state.elapsed_seconds:.1f}s."),
                code=CMP_LOOP_WALL_CLOCK_EXCEEDED,
            )
        return None

    def _check_budget(self, state: LoopState) -> StopReason | None:
        max_budget_usd = self._max_budget_usd
        if max_budget_usd is None:
            return None
        provider_cost_usd = _normalize_provider_cost(state.provider_cost_usd)
        if provider_cost_usd is None:
            if (
                self._runtime.provider_cost_expected
                and state.completed_generations > 0
                and not self._budget_unavailable_logged
            ):
                self._budget_unavailable_logged = True
                logger.warning(
                    "Provider cost unavailable; configured max_budget_usd cannot be evaluated "
                    "(request_id=%s).",
                    str(self._runtime.request_id or "")[:160],
                )
            return None
        if provider_cost_usd <= 0.0:
            return None

        if state.phase == "preflight" and state.completed_generations > 0:
            average_cost = provider_cost_usd / float(state.completed_generations)
            remaining_budget = max_budget_usd - provider_cost_usd
            if remaining_budget < average_cost:
                return StopReason(
                    decision=StopDecision.STOP,
                    message=(
                        f"Budget limit (${max_budget_usd:g}) nearly exhausted "
                        f"(used ${provider_cost_usd:.6f})."
                    ),
                    code=CMP_LOOP_BUDGET_EXCEEDED,
                )

        if state.phase == "post_generation" and provider_cost_usd > max_budget_usd:
            return StopReason(
                decision=StopDecision.STOP,
                message=(
                    f"Budget limit (${max_budget_usd:g}) exceeded (used ${provider_cost_usd:.6f})."
                ),
                code=CMP_LOOP_BUDGET_EXCEEDED,
            )
        return None

    @staticmethod
    def _cycle_reason(state: LoopState, *, message: str, user_hint: str) -> StopReason:
        """Cycle detections degrade (pause tools + summarize hint) before the
        one-per-turn hint is spent; after that they are terminal stops."""
        decision = (
            StopDecision.STOP if state.cycle_hint_attempted else StopDecision.DEGRADE
        )
        return StopReason(
            decision=decision,
            message=message,
            code=CMP_LOOP_CYCLE_DETECTED,
            user_hint=user_hint,
        )

    @staticmethod
    def _check_exploration(state: LoopState) -> StopReason | None:
        """A long read-only run that never reports winds down once (exploration_checkpoint)."""
        if state.exploration_streak < EXPLORATION_WIND_DOWN_AFTER or state.cycle_hint_attempted:
            return None
        return StopReason(
            decision=StopDecision.DEGRADE,
            message="Read-only exploration ran long.",
            code=CMP_LOOP_STUCK_SUSPECTED,
            user_hint=EXPLORATION_WIND_DOWN_HINT,
        )

    def _check_cycle(self, state: LoopState) -> StopReason | None:
        current_signatures = state.current_tool_signatures
        if current_signatures is None:
            current_signatures = tuple(_tool_call_signature(c) for c in state.last_tool_calls)
        signature_history: list[tuple[str, ...]] = [
            tuple(entry) for entry in state.tool_call_history
        ]
        if current_signatures and (
            not signature_history or signature_history[-1] != current_signatures
        ):
            signature_history.append(current_signatures)

        # The runner advances ``tool_call_history`` after execution, so at
        # the preflight check ``last_tool_calls`` is already the newest
        # history entry: N matching window entries mean N real executions.
        # Two identical batches in a row are legitimate (small local models
        # routinely re-read a file they just wrote); intervene at three.
        last_four_signatures = signature_history[-4:]
        if current_signatures and last_four_signatures.count(current_signatures) >= 3:
            return self._cycle_reason(
                state,
                message="Detected repeated tool calls. Please review and adjust.",
                user_hint=(
                    "The same tool call has now run three times without new "
                    "information. Stop calling tools, summarize what you "
                    "found so far, and tell the user what you could not "
                    "resolve."
                ),
            )

        # Periodic cycles (period 2..4 repeated 3 full rounds): covers A/B
        # alternation as well as A/B/C and A/B/C/D cycles that escape the
        # 3-in-4 burst check. Batch signatures include the args hash and
        # result digest, so an A/B/A compare-two-files pattern or a loop whose
        # results change stays legitimate.
        if current_signatures:
            period = find_repeating_period(
                signature_history,
                min_period=2,
                max_period=_CYCLE_MAX_PERIOD,
                rounds=_CYCLE_REPEAT_ROUNDS,
            )
            if period is not None:
                user_hint = (
                    (
                        "The last several tool calls alternated between the same "
                        "two requests without new information. Stop calling "
                        "tools, summarize what you found so far, and tell the "
                        "user what you could not resolve."
                    )
                    if period == 2
                    else (
                        f"The last several tool calls repeated the same "
                        f"{period}-step cycle without new information. Stop "
                        "calling tools, summarize what you found so far, and "
                        "tell the user what you could not resolve."
                    )
                )
                return self._cycle_reason(
                    state,
                    message="Detected repeated tool calls. Please review and adjust.",
                    user_hint=user_hint,
                )

        # Low-novelty thrashing: nine consecutive batches drawn from at most
        # three identical (tool, args, result) signatures catches jittered
        # loops (e.g. A,B,C,B,A,C,A,C,B) without flagging legitimate edit+test
        # cycles where each edit has distinct arguments.
        if current_signatures and len(signature_history) >= _LOW_NOVELTY_WINDOW:
            recent_tail = signature_history[-_LOW_NOVELTY_WINDOW:]
            if (
                len(set(recent_tail)) <= _LOW_NOVELTY_MAX_UNIQUE
                and recent_tail.count(current_signatures) >= 2
            ):
                return self._cycle_reason(
                    state,
                    message="Detected repeated tool calls. Please review and adjust.",
                    user_hint=(
                        "The last several tool calls kept repeating the same few "
                        "requests without new information. Stop calling tools, "
                        "summarize what you found so far, and tell the user what "
                        "you could not resolve."
                    ),
                )

        # Turn-wide zero-novelty loop: catches long-period cycles (period > 4)
        # where every call in a sustained streak — or >= 13 of the last 16
        # non-pending batches — repeats an earlier (tool, args, output) pair
        # from this same turn with identical results.
        if current_signatures and (
            state.repeated_seen_streak >= _REPEATED_SEEN_STREAK_THRESHOLD
            or (
                len(state.repeated_seen_window) >= _REPEATED_SEEN_WINDOW
                and state.repeated_seen_window[-1]
                and sum(state.repeated_seen_window) >= _REPEATED_SEEN_WINDOW_MIN_REPEATS
            )
        ):
            return self._cycle_reason(
                state,
                message="Detected repeated tool calls. Please review and adjust.",
                user_hint=(
                    "The recent tool calls kept repeating searches or reads "
                    "already run earlier in this turn with identical results. "
                    "Stop calling tools, summarize what you found so far, and "
                    "tell the user what you could not resolve."
                ),
            )

        error_history: list[str] = [entry for entry in state.error_output_history]
        if state.last_error_output is not None and (
            not error_history or error_history[-1] != state.last_error_output
        ):
            error_history.append(state.last_error_output)
        recent_errors = [entry for entry in error_history[-3:] if entry]
        if state.last_error_output and recent_errors.count(state.last_error_output) >= 2:
            return self._cycle_reason(
                state,
                message="Detected repeated error output. Breaking to avoid loop.",
                user_hint=(
                    "The last tool calls kept failing with the same error. "
                    "Stop calling tools, summarize what you learned, and tell "
                    "the user what you could not resolve."
                ),
            )
        return None
