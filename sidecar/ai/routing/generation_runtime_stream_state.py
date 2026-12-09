"""Shared state of one streamed tool-call generation and the helpers that emit from it.

Split from ``generation_runtime_stream._stream_generate_with_tools`` (row 207):
the closures that shared eleven ``nonlocal`` variables are now methods of
``_StreamTurnState``, with the same names, emissions and ordering. Names the
test suite patches on ``generation_runtime_stream`` (and the hub's
``log_event``) are read through function-local hub imports at call time. The
thinking-guard, sanitization and request-context helpers are imported directly:
nothing patches them, and their old aliases on ``generation_runtime_stream`` are
gone, so patch them on their own modules.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any

from sidecar.ai import thinking_guard as _thinking_guard
from sidecar.ai.routing import loop_events as _loop_events
from sidecar.ai.routing import tool_observation as _tool_observation
from sidecar.ai.tools import sanitization as _tool_sanitization
from sidecar.protocol import CHAT_THINKING_KIND_REASONING, CHAT_THINKING_KIND_STATUS
from sidecar.runtime.local_engine.request_context import (
    current_diagnostics_store,
    set_thinking_budget_scale,
)

# Same logger name as the stream module so the records keep their pre-split
# logger identity (the test suite gates guard-trip records on this name).
logger = logging.getLogger("sidecar.ai.routing.generation_runtime")

# ``_tool_sanitization._POST_RESPONSE_ANALYSIS_RE`` is whitespace apart from at
# most four ``#`` and one keyword of at most nine letters ("Reasoning", or
# "Tool" and "Call"), so a match that runs past the end of the text so far holds
# at most 12 non-whitespace characters of it (its last letter is still to come);
# 13 keeps one spare. Re-derive it if the pattern changes
# (``test_post_response_analysis_scan_bound_matches_the_pattern``).
_ANALYSIS_MATCH_MAX_SOLID = 13
# How much of the visible text's end is kept for that window; a longer run of
# trailing whitespace falls back to joining ``content_parts``.
_CONTENT_TAIL_CHARS = 256


def _analysis_scan_start(text: str) -> int:
    """Earliest index of ``text`` where a match continuing past its end can start.

    Walks back over whitespace freely and over at most
    ``_ANALYSIS_MATCH_MAX_SOLID`` other characters.
    """
    solid = 0
    index = len(text)
    while index > 0:
        if not text[index - 1].isspace():
            if solid == _ANALYSIS_MATCH_MAX_SOLID:
                break
            solid += 1
        index -= 1
    return index


@dataclass(slots=True)
class _StreamTurnState:
    """What one generation's phase, content and thinking emitters share."""

    kernel: Any
    runtime: Any
    emitted_event_types: set[str]
    iteration: int
    thinking_id: str
    phase_events_enabled: bool
    thinking_guard: _thinking_guard.ThinkingRepetitionGuard
    thinking_budget_chars: int
    pending_phase_summary: Any
    content_parts: list[str] = field(default_factory=list)
    # The end of the visible text (``"".join(content_parts)``), and whether all
    # of it was scanned for a post-response analysis heading as one string with
    # no match. While it was, each delta only scans the tail a new match could
    # start in; a delta the sanitizers rewrote after its scan clears it, and the
    # next delta scans the whole text as before.
    content_tail: str = ""
    content_scanned_clean: bool = True
    thinking_parts: list[str] = field(default_factory=list)
    token_index: int = 0
    content_suppressed: bool = False
    current_phase: dict[str, Any] | None = None
    phase_index: int = 0
    thinking_suppression_logged: bool = False
    thinking_has_content: bool = False
    thinking_budget_aborted: bool = False
    # Cursor into ``content_parts`` so ``flush_content`` is incremental:
    # text arriving on either side of a mid-stream tool boundary surfaces
    # as separate ``chat.token`` notifications without re-emitting deltas
    # already flushed.
    content_flush_cursor: int = 0

    def transition_phase(
        self,
        next_kind: str | None,
        *,
        next_thinking_id: str | None = None,
        summary: str | None = None,
    ) -> None:
        """Close the open phase (if any) and open ``next_kind`` when given."""
        if not self.phase_events_enabled:
            return
        runtime = self.runtime
        if self.current_phase is not None:
            current_phase = self.current_phase
            runtime.emit(
                _loop_events.PhaseCompletedEvent(
                    phase_id=current_phase["phase_id"],
                    phase_kind=current_phase["phase_kind"],
                    iteration=current_phase["iteration"],
                    thinking_id=current_phase.get("thinking_id"),
                    summary=current_phase.get("summary"),
                )
            )
            self.current_phase = None
        if not next_kind:
            return
        self.phase_index += 1
        iteration = self.iteration
        phase_id = (
            f"phase_{next_kind}_{runtime.request_id}_iter{iteration}_{self.phase_index}"
            if iteration > 0
            else f"phase_{next_kind}_{runtime.request_id}_{self.phase_index}"
        )
        self.current_phase = {
            "phase_id": phase_id,
            "phase_kind": next_kind,
            "iteration": iteration,
            "thinking_id": next_thinking_id,
            "summary": summary,
        }
        runtime.emit(
            _loop_events.PhaseStartedEvent(
                phase_id=phase_id,
                phase_kind=next_kind,
                iteration=iteration,
                thinking_id=next_thinking_id,
                summary=summary,
            )
        )

    def buffer_content(self, delta: str) -> None:
        """Sanitize a visible-text delta and buffer it, or suppress the rest of the stream."""
        if not delta or self.content_suppressed:
            return
        if _tool_sanitization.has_control_tokens(delta):
            if self.content_parts:
                self.content_suppressed = True
                return
            delta = _tool_sanitization.drop_special_tokens(delta)
            if not delta:
                return
        if _tool_sanitization._POST_RESPONSE_ANALYSIS_RE.search(self._analysis_window(delta)):
            self.content_suppressed = True
            return
        scanned = delta
        delta = _tool_sanitization.drop_special_tokens(delta)
        if not self.content_parts:
            delta = _tool_sanitization.strip_visible_thought_sentinels(delta)
        if not delta:
            return
        self.content_parts.append(delta)
        self.content_tail = (self.content_tail + delta)[-_CONTENT_TAIL_CHARS:]
        self.content_scanned_clean = delta == scanned

    def _analysis_window(self, delta: str) -> str:
        """The visible text plus ``delta``, from where a new heading match could start.

        Matches the whole text plus ``delta`` scanned at once: when everything
        before was scanned clean, a new match must reach into ``delta``.
        """
        if self.content_scanned_clean:
            start = _analysis_scan_start(self.content_tail)
            if start > 0 or len(self.content_tail) < _CONTENT_TAIL_CHARS:
                return self.content_tail[start:] + delta
        text = "".join(self.content_parts)
        if self.content_scanned_clean:
            text = text[_analysis_scan_start(text):]
        return text + delta

    def flush_content(self) -> None:
        """Emit each not-yet-flushed delta in ``content_parts`` as a token.

        Incremental: tracks a cursor so calling ``flush_content`` twice
        emits only the deltas appended since the prior call.
        """
        if self.content_flush_cursor >= len(self.content_parts):
            return
        if self.current_phase is None or self.current_phase.get("phase_kind") != "text":
            self.transition_phase("text", summary="Writing response")
        runtime = self.runtime
        while self.content_flush_cursor < len(self.content_parts):
            delta = self.content_parts[self.content_flush_cursor]
            self.content_flush_cursor += 1
            if not delta:
                continue
            self.token_index += 1
            runtime.emit(_loop_events.TokenDeltaEvent(delta=delta, token_index=self.token_index))
            runtime.audit(
                _tool_observation.KIND_MODEL_VISIBLE_TEXT_DELTA, summary=f"len={len(delta)}"
            )
            self.emitted_event_types.add("chat.token")

    def record_unflushed_content(self, reason: str) -> None:
        """Stash buffered-but-unflushed text on the runtime and in the turn diagnostics."""
        unflushed_parts = self.content_parts[self.content_flush_cursor:]
        if not unflushed_parts:
            return
        # Stash on the runtime so a downstream STOP (semantic stuck-loop guard,
        # wall-clock, budget, cycle) can drain the preamble as ``chat.token``
        # events instead of leaving the user with only the stop-reason stub.
        self.runtime.last_iteration_unflushed = list(unflushed_parts)
        store = current_diagnostics_store(self.kernel._engine)
        if store is None or not hasattr(store, "record_buffered_visible_output"):
            return
        store.record_buffered_visible_output(
            request_id=self.runtime.request_id,
            text="".join(unflushed_parts),
            reason=str(reason or "").strip() or "unknown",
        )

    def end_reasoning_phase(self) -> None:
        """Close an open reasoning phase at the first tool-call output."""
        # Reasoning ends at the first tool-call output, not when the provider
        # call ends: arguments carry no visible text, so a large write kept the
        # phase (and its "Thought for Xs") open for minutes (gate B1 F19).
        if self.current_phase is not None and self.current_phase.get("phase_kind") == "reasoning":
            self.transition_phase(None)
            self.thinking_has_content = False

    def emit_thinking_status(self, text: str) -> None:
        """Emit a non-persisted status line on the live thinking row."""
        self.runtime.emit(
            _loop_events.ThinkingEvent(
                thinking_id=self.thinking_id,
                delta=text,
                kind=CHAT_THINKING_KIND_STATUS,
                persist=False,
            )
        )
        self.emitted_event_types.add("chat.thinking")

    def emit_thinking(self, delta: str, *, persist: bool) -> None:
        """Feed a reasoning delta through the guard and emit it, or suppress/abort on a trip."""
        if (
            self.phase_events_enabled
            and self.current_phase is not None
            and self.current_phase.get("phase_kind") != "reasoning"
        ):
            self.thinking_has_content = False
        if not delta.strip() and not self.thinking_has_content:
            return
        thinking_guard = self.thinking_guard
        if thinking_guard.feed(delta):
            # Either trip ends the generation when the abort is on, so the
            # checkpoint continuation runs instead of a silent row (HB-004).
            abort = (
                thinking_guard.tripped_for_abort()
                and _thinking_guard.thinking_budget_abort_enabled()
            )
            if not self.thinking_suppression_logged:
                _log_thinking_guard_trip(self, abort)
                self.thinking_suppression_logged = True
            if abort:
                self.thinking_budget_aborted = True
            elif thinking_guard.claim_hidden_notice():
                # Abort off: either trip hides the rest while generation runs on.
                self.emit_thinking_status(
                    _thinking_guard.REPETITION_HIDDEN_STATUS_TEXT
                    if thinking_guard.first_trip_reason == "repetition"
                    else _thinking_guard.BUDGET_HIDDEN_STATUS_TEXT
                )
            return
        if self.current_phase is None or self.current_phase.get("phase_kind") != "reasoning":
            phase_summary = self.pending_phase_summary
            self.pending_phase_summary = None
            self.transition_phase(
                "reasoning",
                next_thinking_id=self.thinking_id,
                summary=phase_summary or "Reasoning through the turn",
            )
        self.runtime.emit(
            _loop_events.ThinkingEvent(
                thinking_id=self.thinking_id,
                delta=delta,
                kind=CHAT_THINKING_KIND_REASONING,
                persist=persist,
                thinking_budget_chars=self.thinking_budget_chars,
            )
        )
        self.runtime.audit(
            _tool_observation.KIND_MODEL_REASONING_DELTA, summary=f"len={len(delta)}"
        )
        self.emitted_event_types.add("chat.thinking")
        self.thinking_parts.append(delta)
        self.thinking_has_content = True


def _log_thinking_guard_trip(state: _StreamTurnState, abort: bool) -> None:
    """Log the one-per-generation record that the thinking guard tripped."""
    import sidecar.ai.routing.generation_runtime as _gr_hub

    kernel = state.kernel
    thinking_guard = state.thinking_guard
    _gr_hub.log_event(
        logger,
        logging.INFO,
        component="ai.router",
        event="ai.router.thinking_guard_tripped",
        message="Suppressing tool-loop thinking after guard tripped.",
        status="degraded",
        data={
            "provider": getattr(kernel._config, "engine_type", ""),
            "reason": thinking_guard.stop_reason,
            "abort": abort,
            **thinking_guard.verdict_data(),
            "model": getattr(kernel._config, "model", ""),
        },
        request_id=getattr(state.runtime, "request_id", ""),
    )


def _begin_stream_turn(
    kernel: Any,
    *,
    runtime: Any,
    max_tokens: int,
    event_types_sink: set[str] | None,
) -> _StreamTurnState:
    """Reset the per-generation runtime one-shots and build this generation's state."""
    import sidecar.ai.routing.generation_runtime_stream as _grs_hub

    emitted_event_types = event_types_sink if event_types_sink is not None else set()
    emitted_event_types.clear()
    iteration = max(int(getattr(runtime, "current_iteration", 0) or 0), 0)
    # Drop the prior iteration's unflushed buffer: if a STOP needed it,
    # ``tool_loop.run_tool_loop`` already drained it before reaching here.
    runtime.last_iteration_unflushed = []
    thinking_id = (
        f"think_{runtime.request_id}_iter{iteration}"
        if iteration > 0
        else f"think_{runtime.request_id}_model"
    )
    phase_events_enabled = _grs_hub.is_feature_flag_enabled(
        getattr(kernel._config, "feature_flags", {}) or {},
        _grs_hub.FEATURE_PHASE_EVENTS,
    )
    # One-shot like the phase summary below: a checkpoint leg's reduced budget.
    set_thinking_budget_scale(kernel._engine, getattr(runtime, "next_thinking_budget_scale", None))
    runtime.next_thinking_budget_scale = None
    thinking_budget_chars = _grs_hub.resolve_thinking_budget_chars(kernel._engine, max_tokens)
    thinking_guard = _grs_hub.ThinkingRepetitionGuard(
        max_chars=thinking_budget_chars,
        repetition_check=not _thinking_guard.provider_bounds_thinking(kernel._engine),
    )
    # One-shot phase summary staged by the checkpoint rung for THIS generation
    # only: pop it unconditionally so a generation that never enters a
    # reasoning phase cannot leak it onto a later, unrelated phase.
    pending_phase_summary = getattr(runtime, "next_reasoning_phase_summary", None)
    runtime.next_reasoning_phase_summary = None
    return _StreamTurnState(
        kernel=kernel,
        runtime=runtime,
        emitted_event_types=emitted_event_types,
        iteration=iteration,
        thinking_id=thinking_id,
        phase_events_enabled=phase_events_enabled,
        thinking_guard=thinking_guard,
        thinking_budget_chars=thinking_budget_chars,
        pending_phase_summary=pending_phase_summary,
    )
