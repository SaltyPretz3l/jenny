"""Final-response phase (P8) for the tool loop.

Carved from ``run_tool_loop``'s no-tool-call branch. Mixed into
``_ToolLoopRun``; state and bound helpers are provided by that class. Hub
module names are reached through a function-local
``import sidecar.ai.routing.tool_loop as _tl_hub``.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from sidecar.ai.error_codes import CMP_STREAM_INCOMPLETE
from sidecar.ai.routing import tool_loop_finalize_phases as _phases
from sidecar.ai.routing.thinking_checkpoint import (
    CHECKPOINT_CARRY_CHARS,
    CHECKPOINT_CONTINUATION_BUDGET_SCALE,
    build_checkpoint_messages,
    build_reasoning_summary_messages,
    checkpoint_carry_similarity,
    checkpoint_phase_summary,
    checkpoint_stalled,
    dropped_tool_call_error,
    is_context_window_exhausted,
    is_thinking_budget_checkpoint,
    resolve_checkpoint_context_window,
    resolve_checkpoint_limit,
    thinking_budget_continuation_enabled,
    thinking_budget_exhausted_wind_down,
)
from sidecar.runtime.local_engine.request_context import set_next_provider_call_purpose
from sidecar.runtime.turn_state import TERMINAL_SUBCODE_THINKING_BUDGET

logger = logging.getLogger("sidecar.ai.routing.tool_loop")
ACCEPTED_PLAN_FALLBACK_RESPONSE = (
    "Got it. I'll hold off on building this plan until you say so."
)


class _FinalResponseMixin:
    """P8: process the final response text when the model emits no tool call."""

    # -- Host-state declarations (zero runtime effect) --------------------
    # Mixed into ``_ToolLoopRun`` (tool_loop_run.py), which owns the real
    # attributes/methods below. mypy checks this class independently and cannot
    # see the hub, so these bare annotations and the ``TYPE_CHECKING`` stub tell
    # it the host provides these at runtime. Bare ``name: Type`` lines only
    # populate ``__annotations__`` -- they create no attribute and never shadow
    # the hub's values. Types are sourced verbatim from ``_ToolLoopRun.__init__``.
    runtime: Any
    kernel: Any
    request_id: str
    session_id: str | None
    latest_user_content: str
    mode_policy: Any
    tool_payload: list[dict[str, Any]]
    tool_statuses: Any
    working_messages: list[dict[str, object]]
    outcomes: list[Any]
    usage_totals: Any | None
    streamed_event_types: set[str]
    thinking_text: str | None
    max_iterations: Any
    iteration_total: int
    tool_nudge_attempted: bool
    empty_sanitized_generations: int
    thinking_budget_checkpoints: int
    last_checkpoint_carry: str | None
    prompt_cache_enabled: bool
    reflexive_retries_used: dict[str, int]
    pending_retry_response_format: Any | None
    post_tool_continuation_attempted: bool
    sub_agent_report_finalization_requested: bool
    sub_agent_budget_finalization_requested: bool
    cycle_hint_attempted: bool
    request_context: Any | None
    gate_attempts: int
    gate_iterations_granted: int

    if TYPE_CHECKING:
        # Hub-owned methods (defined on ``_ToolLoopRun`` in tool_loop_run.py).
        # Never executed -- ``TYPE_CHECKING`` is False at runtime.
        def _finish_text(
            self,
            response_text: str,
            *,
            reason: str,
            status: str | None = None,
            reasoning: object = None,
            completion_source: str = "model",
            **terminal: Any,
        ) -> Any: ...
        def _finish_empty_generation(self, result: Any) -> Any | None: ...
        def grant_gate_iteration(self) -> bool: ...
        def release_gate_iteration(self) -> None: ...

    def _final_reason(self, reason: str) -> str:
        """A sub-agent budget finalization reports as ``budget_exhausted``."""
        return "budget_exhausted" if self.sub_agent_budget_finalization_requested else reason

    @staticmethod
    def _sub_agent_report_text(result: Any) -> str:
        """A child's report under the helper-report ceiling (row 184 W5), not the 16,000-character
        tool-output cap: the delegate settlement bounds and flags the parent's copy."""

        import sidecar.ai.routing.tool_loop as _tl_hub
        from sidecar.ai.routing.subagent_finalization import MAX_CHILD_REPORT_CHARS

        return _tl_hub.sanitize_assistant_output(
            str(result.content or ""), max_chars=MAX_CHILD_REPORT_CHARS
        )

    def _sub_agent_report_disposition(
        self,
        result: Any,
        iteration: int,
        *,
        already_finalizing: bool,
    ) -> str:
        """Classify a child response and request its one constrained retry."""

        import sidecar.ai.routing.tool_loop as _tl_hub
        from sidecar.ai.routing.iteration_limits import (
            is_sub_agent_request_context,
        )
        from sidecar.ai.routing.subagent_finalization import valid_response

        if not is_sub_agent_request_context(self.request_context):
            return "not_applicable"
        response_text = self._sub_agent_report_text(result)
        if valid_response(self.request_context, response_text):
            return "valid"
        if already_finalizing or iteration >= self.iteration_total:
            return "invalid_final"

        self.sub_agent_report_finalization_requested = True
        _tl_hub.loop_event_emit.emit_stream_reset_for_retry(
            self.runtime,
            self.streamed_event_types,
            reason="deterministic_replacement",
        )
        _tl_hub.log_event(
            logger,
            logging.WARNING,
            component="ai.router",
            event="ai.router.subagent_report_finalization_requested",
            message=(
                "Sub-agent returned an invalid completion; retrying once without tools "
                "under its configured completion contract."
            ),
            status="retry",
            data={
                "iteration": iteration,
                "max_iterations": self.iteration_total,
                "response_length": len(response_text),
                "outcome_count": len(self.outcomes),
            },
            request_id=self.request_id,
            session_id=self.session_id,
        )
        return "retry"

    def _finish_invalid_sub_agent_report(self, result: Any) -> Any:
        """End a child after its constrained report attempt remains invalid."""

        import sidecar.ai.routing.tool_loop as _tl_hub

        response_text = self._sub_agent_report_text(result)
        _tl_hub.log_event(
            logger,
            logging.WARNING,
            component="ai.router",
            event="ai.router.subagent_report_finalization_invalid",
            message="Sub-agent constrained finalization still returned an invalid report.",
            status="failed",
            data={
                "response_length": len(response_text),
                "outcome_count": len(self.outcomes),
            },
            request_id=self.request_id,
            session_id=self.session_id,
        )
        return self._finish_text(
            response_text,
            status="Sub-agent report finalization failed validation.",
            reason=self._final_reason("subagent_invalid_report"),
        )

    def _finish_valid_sub_agent_report(self, result: Any) -> Any:
        """Terminalize a validated child report without parent-response recovery."""

        import sidecar.ai.routing.tool_loop as _tl_hub

        response_text = self._sub_agent_report_text(result)
        reasoning_text = str(result.thinking_text or "").strip()
        self.runtime.audit(
            _tl_hub.KIND_TURN_COMPLETED,
            summary=(
                f"subagent_report_completed chars={len(response_text)} "
                f"outcomes={len(self.outcomes)}"
            ),
        )
        return self._finish_text(
            response_text,
            reasoning=reasoning_text,
            reason=self._final_reason(
                "final_response_with_reasoning" if reasoning_text else "final_response"
            ),
        )

    def _finish_stream_cut_off(
        self, result: Any, response_text: str, iteration: int
    ) -> Any | None:
        """Finish a generation whose stream ended without a clean terminal.

        Returns None when the finish reason is clean enough to keep the text.
        """

        import sidecar.ai.routing.tool_loop as _tl_hub

        request_id = self.request_id
        finish_reason = str(getattr(result, "finish_reason", "") or "").strip().lower()
        # A clean stop whose only tool call was dropped at a cap (sweep W3-B1).
        dropped_error = dropped_tool_call_error(result)
        cause = "tool_input_rejected" if dropped_error else finish_reason
        if dropped_error or finish_reason in {"incomplete", "error", "thinking_budget"} or (
            finish_reason == "length"
            and (
                not response_text.strip()
                or getattr(result, "tool_call_truncated", False) is True
            )
        ):
            error_message = dropped_error or {
                # TR-016: no [DONE] and no finish_reason is a closed connection; a real
                # output-token stop is classified "length" and has its own copy below.
                "incomplete": (
                    "The connection to the model server closed before the response "
                    "finished (no end-of-stream marker). Any tool call that was still "
                    "being written did not run. Retry to continue."
                ),
                "error": (
                    "The model provider reported a stream error before the response "
                    "finished. Retry to try again."
                ),
                "thinking_budget": (
                    "The model spent its entire thinking budget without reaching a final "
                    "answer, so the turn was stopped. Retry, or lower the reasoning effort."
                ),
                "length": (
                    "The model used its entire output budget before producing an answer. "
                    "Retry, or lower the reasoning effort."
                ),
            }[finish_reason]
            status_text = {
                "tool_input_rejected": "The model's tool call was over a tool-call limit.",
                "incomplete": "The model response ended before completion.",
                "error": "The model provider reported a stream error.",
                "thinking_budget": "The model exhausted its thinking budget.",
                "length": "The model exhausted its output budget.",
            }[cause]
            reasoning_text = str(result.thinking_text or "").strip()
            _tl_hub.log_event(
                logger,
                logging.WARNING,
                component="ai.router",
                event="ai.router.stream_terminal_not_clean",
                message="Model generation ended without a clean stream terminal.",
                status="failure",
                data={
                    "finish_reason": finish_reason,
                    "iteration": iteration,
                    "response_length": len(response_text),
                },
                request_id=request_id,
            )
            self.runtime.audit(
                _tl_hub.KIND_TURN_FAILED,
                summary=(
                    f"stream_{cause} iteration={iteration} "
                    f"response_length={len(response_text)}"
                ),
            )
            return self._finish_text(
                error_message,
                status=status_text,
                reasoning=reasoning_text,
                terminal_error_code=CMP_STREAM_INCOMPLETE,
                terminal_subcode=(
                    TERMINAL_SUBCODE_THINKING_BUDGET
                    if finish_reason == "thinking_budget"
                    else None
                ),
                terminal_error_retryable=True,
                reason=f"stream_{cause}",
            )
        return None

    def _finish_accepted_plan_reply(self, result: Any, iteration: int) -> Any:
        """End the turn after the one toolless reply to an accepted-not-built plan.

        No nudge, recovery, or verification path runs: the user asked Jenny to
        hold, so nothing may re-enter a tool-capable iteration.
        """

        import sidecar.ai.routing.tool_loop as _tl_hub

        response_text = _tl_hub.finalize_visible_reply(
            result.content, request_id=self.request_id, session_id=self.session_id
        )
        cut_off = self._finish_stream_cut_off(result, response_text, iteration)
        if cut_off is not None:
            return cut_off
        completion_source = "model"
        if not response_text.strip():
            response_text = ACCEPTED_PLAN_FALLBACK_RESPONSE
            completion_source = "deterministic_tool_fallback"
            _tl_hub._emit_deterministic_response_tokens(
                runtime=self.runtime,
                streamed_event_types=self.streamed_event_types,
                response_text=response_text,
            )
        self.runtime.audit(
            _tl_hub.KIND_TURN_COMPLETED,
            summary=f"accepted_plan_reply chars={len(response_text)}",
        )
        return self._finish_text(
            response_text,
            reasoning=result.thinking_text,
            completion_source=completion_source,
            reason="accepted_plan_reply",
        )

    def _run_verification_gate(self, _iteration: int) -> Any:
        """Run the turn-finalization verification gate, if it applies.

        Returns the ``GateDecision`` describing what the caller should do. This
        never raises and never finishes the turn: the gate is information attached
        to a completed turn, never a reason to withhold one.
        """
        from sidecar.ai.routing import verification_gate as _gate

        config = getattr(self.kernel, "_config", None)
        if not _gate.should_run_gate(
            feature_flags=getattr(config, "feature_flags", None),
            tools_verify_enabled=getattr(config, "tools_verify_enabled", False),
            attempts=self.gate_attempts,
            outcomes=self.outcomes,
        ):
            return _gate.NO_GATE_ACTION
        self.gate_attempts += 1
        # Ask for the carve-out BEFORE running, so "can I retry?" is answered by
        # real capacity rather than a guess the loop might not honour.
        retry_allowed = self.grant_gate_iteration()
        decision = _gate.run_gate(self, retry_allowed=retry_allowed)
        if retry_allowed and not decision.retry:
            # The grant went unused (the gate passed, was skipped, or the mode is
            # report-only). Hand it back so a later gate attempt in this same run
            # can still claim it, and so the model never inherits the slack.
            self.release_gate_iteration()
        import sidecar.ai.routing.tool_loop as _tl_hub

        _tl_hub.log_event(
            logger,
            logging.INFO if decision.status == "passed" else logging.WARNING,
            component="ai.router",
            event="ai.router.verification_gate",
            message=f"Verification gate {decision.status or 'did not run'}.",
            status=decision.status or "skipped",
            data={
                "iteration": _iteration,
                "attempt": self.gate_attempts,
                "retry": decision.retry,
                "reason": decision.reason,
            },
            request_id=self.request_id,
            session_id=self.session_id,
        )
        return decision

    def _is_continuable_checkpoint(self, result: Any) -> bool:
        """A checkpoint-shaped result while continuation is on.

        Shared with the empty-final shortcut in _handle_final_response: a post-tool
        completion cut at a thinking-budget checkpoint is not "empty", so the
        checkpoint ladder below continues it instead of winding the turn down
        (owner gate 2026-09-20: a long post-tool think died at its first
        checkpoint).
        """
        context_window = resolve_checkpoint_context_window(
            self.kernel._engine,
            self.kernel._config,
        )
        return thinking_budget_continuation_enabled() and is_thinking_budget_checkpoint(
            result,
            context_window=context_window,
        )

    def _defers_empty_final(self, result: Any) -> bool:
        """Checkpoint and context-full stops are not "empty": the ladder below owns both."""
        context_window = resolve_checkpoint_context_window(self.kernel._engine, self.kernel._config)
        return self._is_continuable_checkpoint(result) or is_context_window_exhausted(
            result,
            context_window=context_window,
        )

    def _handle_final_response(
        self,
        result: Any,
        _iteration: int,
    ) -> Any | None:
        import sidecar.ai.routing.tool_loop as _tl_hub

        decided = _phases.wind_down_empty_post_tool(self, result, _iteration)
        if decided is not _phases.PROCEED:
            return decided

        # -- No tool calls: process final response text -------------------
        raw_content = str(result.content or "")
        response_text = _tl_hub.finalize_visible_reply(
            raw_content, request_id=self.request_id, session_id=self.session_id
        )
        decided = _phases.retry_unparsed_tool_call(self, result)
        if decided is not _phases.PROCEED:
            return decided
        decided = _phases.settle_budget_stops(self, result, response_text, _iteration)
        if decided is not _phases.PROCEED:
            return decided
        decided = _phases.reject_unfinal_reply(
            self, result, raw_content, response_text, _iteration
        )
        if decided is not _phases.PROCEED:
            return decided
        gated_text = _phases.apply_verification_gate(self, response_text, _iteration)
        if gated_text is None:
            return None
        return _phases.finish_reply(self, result, gated_text)

    def _final_maybe_checkpoint_thinking_budget(self, result: Any, iteration: int) -> Any:
        """Continue a thinking-budget checkpoint, or wind down a stalled or spent ladder."""
        limit = 0
        checkpoint_shape = self._is_continuable_checkpoint(result)
        if checkpoint_shape:
            limit = resolve_checkpoint_limit(self.kernel._engine, self.kernel._config)
        # Set when the turn is a thinking-budget checkpoint that cannot continue,
        # so it winds down with a cause instead of the canned empty-generation
        # sentence or a bare retryable terminal error.
        exhausted_reason: str | None = None
        # No iteration-headroom prerequisite: a continuation widens the budget
        # itself (below), so a checkpoint on the last step continues too (TR-005).
        if self.thinking_budget_checkpoints < limit:
            text = str(result.thinking_text or "")
            carry = text[-CHECKPOINT_CARRY_CHARS:]
            previous_carry = self.last_checkpoint_carry
            if checkpoint_stalled(self, previous_carry, carry, result):
                self._final_log_stalled_checkpoint(previous_carry, carry)
                exhausted_reason = "no_progress"
            else:
                self.last_checkpoint_carry = carry
                return self._final_continue_after_checkpoint(result, text, limit, iteration)
        elif checkpoint_shape and self.thinking_budget_checkpoints >= limit:
            # Spent ladder. Running out of *iterations* instead keeps the
            # existing retryable CMP-STREAM-INCOMPLETE terminal below: the turn
            # budget, not the thinking budget, is what ended it.
            exhausted_reason = "checkpoint_limit"
        if exhausted_reason is not None:
            return thinking_budget_exhausted_wind_down(
                self, result, reason=exhausted_reason
            )
        return _phases.PROCEED

    def _final_log_stalled_checkpoint(self, previous_carry: str | None, carry: str) -> None:
        """Log that a checkpoint made no progress over the previous carry."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        similarity = checkpoint_carry_similarity(previous_carry, carry)
        _tl_hub.log_event(
            logger,
            logging.WARNING,
            component="ai.router",
            event="ai.router.thinking_budget_checkpoint_stalled",
            message="Stopped thinking-budget continuation after no progress.",
            status="stalled",
            data={
                "cycle": self.thinking_budget_checkpoints + 1,
                "similarity": similarity,
                "reason": "repeat" if carry.strip() else "empty_carry",
            },
            request_id=self.request_id,
            session_id=self.session_id,
        )

    def _final_checkpoint_summarizer(self) -> Callable[[str], str] | None:
        """The reasoning-summary generator for a checkpoint, when the kernel offers one."""
        builder = getattr(self.kernel, "_build_compaction_generate_fn", None)
        if not callable(builder):
            return None

        def summarize(elided: str) -> str:
            generate_fn = builder(
                request_id=self.request_id,
                max_tokens=1024,
                prompt_cache_enabled=getattr(
                    self, "prompt_cache_enabled", False
                ),
                runtime=self.runtime,
                purpose="reasoning_summary",
            )
            return generate_fn(build_reasoning_summary_messages(elided))

        return summarize

    def _final_continue_after_checkpoint(
        self,
        result: Any,
        text: str,
        limit: int,
        iteration: int,
    ) -> Any | None:
        """Carry the cut reasoning forward and re-enter the loop (None), or end if full."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        summarize = self._final_checkpoint_summarizer()
        self.thinking_budget_checkpoints += 1
        self.working_messages.extend(
            build_checkpoint_messages(
                text,
                summarize=summarize,
                tool_call_truncated=(
                    getattr(result, "tool_call_truncated", False) is True
                ),
                tool_call_rejected_reason=str(
                    getattr(result, "tool_call_rejected_reason", "") or ""
                ),
                # TR-015: "write your draft now" only in an approved-plan
                # build with write tools; never in Plan Mode or a review.
                allow_write_draft=_tl_hub.write_progress.nudge_applies(self),
                write_tools_available=_tl_hub.write_progress.write_tools_available(self),
            )
        )
        terminal = _tl_hub.tool_loop_compaction.check_checkpoint_context(
            self,
            result,
            iteration=iteration,
            num_tools=_tl_hub.count_full_tool_schemas(self.tool_payload),
            wind_down=_tl_hub.tool_loop_recovery.budget_exhausted_wind_down,
        )
        if terminal is not None:
            return terminal
        # A continuation resumes the SAME step's reasoning; it is not an
        # agent step, so it must not spend the turn's iteration budget
        # (TR-005: slow thinkers lost a step per checkpoint and hit the
        # cap early). Widening both counters, like the verification
        # gate's carve-out, keeps every capacity check consistent; the
        # checkpoint ladder limit bounds the extension.
        self.max_iterations += 1
        self.iteration_total += 1
        # The next provider call is the continuation, not a fresh
        # answer: tag it so the turn diagnostics keep the calls apart.
        set_next_provider_call_purpose(
            getattr(self.kernel, "_engine", None), "checkpoint_continuation"
        )
        runtime = self.runtime
        runtime.next_reasoning_phase_summary = checkpoint_phase_summary(
            self.thinking_budget_checkpoints
        )
        runtime.next_thinking_budget_scale = CHECKPOINT_CONTINUATION_BUDGET_SCALE
        _tl_hub.log_event(
            logger,
            logging.INFO,
            component="ai.router",
            event="ai.router.thinking_budget_checkpoint",
            message="Continued the tool loop after a thinking-budget checkpoint.",
            status="recovered",
            data={
                "cycle": self.thinking_budget_checkpoints,
                "limit": limit,
                "iteration": iteration,
                "finish_reason": str(getattr(result, "finish_reason", "") or ""),
            },
            request_id=self.request_id,
            session_id=self.session_id,
        )
        return None
