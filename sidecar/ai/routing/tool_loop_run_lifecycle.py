"""Run lifecycle helpers for the tool loop, mixed into ``_ToolLoopRun``.

Finishing and settling a run, the loop-state snapshot the stop policy reads, the
iteration grants (verification gate, slow-model cap extension), the mid-turn
mail drain and the engine-stall terminal. Hub module names are reached through
a function-local ``import sidecar.ai.routing.tool_loop as _tl_hub`` like the
other mixins (``tool_loop_calls``, ``tool_loop_finalize``).
"""

from __future__ import annotations

import logging
import time
from typing import TYPE_CHECKING, Any, NoReturn

from sidecar.runtime.turn_state import current_pending_mail

if TYPE_CHECKING:
    from sidecar.ai.routing.loop_runtime import LoopRuntime
    from sidecar.ai.routing.tool_loop_compaction import RequestMeasurement

    class _ToolLoopHost:
        """Canonical typing contract for the state ``_ToolLoopRun.__init__`` owns.

        Inherited by the tool-loop mixins only under ``TYPE_CHECKING`` so
        ``mypy`` checks every split module against one source of truth with zero
        runtime MRO, attribute-shadowing, or import-fanout cost.
        """

        runtime: LoopRuntime
        kernel: Any
        request_context: Any | None
        is_sub_agent_request: bool
        working_messages: list[dict[str, object]]
        turn_context_row: dict[str, Any] | None
        retained_turn: Any | None
        tool_contract: Any
        tool_payload: list[dict[str, Any]]
        tool_resolution_context: Any | None
        tool_preferences: dict[str, tuple[str, ...]] | None
        mode_policy: Any
        plan_mode: bool
        read_only: bool
        approvals_pre_granted: bool
        request_id: str
        session_id: str | None
        _jenny_change_set_id: str
        latest_user_content: str
        reasoning_effort: str | None
        prompt_cache_enabled: bool
        cache_source_key: str
        system_prompt: Any
        cache_break_detector: Any | None
        budget_tracker: Any | None
        read_snapshot_cache: dict[str, Any]
        tool_statuses: Any
        request_messages_hash: str
        thinking_text: str | None
        outcomes: list[Any]
        usage_totals: Any | None
        request_disabled_tools: frozenset[str]
        streamed_event_types: set[str]
        loop_start: float
        stop_controller: Any
        last_tool_calls: tuple[Any, ...]
        previous_tool_calls: tuple[Any, ...]
        previous_error_output: str | None
        tool_call_history: tuple[tuple[str, ...], ...]
        error_output_history: tuple[str, ...]
        outcome_index: int
        completed_generations: int
        tool_nudge_attempted: bool
        empty_sanitized_generations: int
        checkpoint_created: bool
        thinking_budget_checkpoints: int
        consecutive_repetition_recoveries: int
        total_repetition_recoveries: int
        computer_pacing: Any | None
        reflexive_retries_used: dict[str, int]
        pending_retry_response_format: Any | None
        post_tool_continuations: int
        post_tool_continuation_mark: int
        sub_agent_report_finalization_requested: bool
        sub_agent_budget_finalization_requested: bool
        cycle_hint_attempted: bool
        cycle_recovery_phase: str
        cycle_recovery_baseline_undeferred: frozenset[str]
        degraded_transport_notified: bool
        tool_budget_exhausted_notified: bool
        tool_cap_tools_stripped: bool
        compaction_stalled: bool
        overflow_recoveries: int
        request_measurement: RequestMeasurement | None
        compaction_last_ditch_used: bool
        current_info_context_injected: bool
        failure_context_outcome_count: int
        failure_context_nudged: bool
        last_checkpoint_carry: str | None
        current_tool_signatures: tuple[str, ...] | None
        seen_tool_signatures: dict[str, None]
        repeated_seen_streak: int
        repeated_seen_window: tuple[bool, ...]
        exploration_checkpoint_enabled: bool
        exploration_streak: int
        wiki_search_calls: int
        wiki_search_nudged: bool
        meter_estimate_tokens: int
        missing_status_counter: Any
        max_iterations: int
        iteration_base: int
        iteration_total: int
        loop_cap: Any
        gate_iterations_granted: int
        gate_attempts: int
        wind_down_injected: bool
        feature_flags: dict[str, Any]
        quota_registry: Any
        restore_point: dict[str, str] | None
        _plan_prose_nudged: bool
        _plan_deadline_nudged: bool
        _plan_gate_next_step: bool
        _promise_nudged: bool
        _propose_nudged: bool
        _write_progress: Any | None
        _checklist_reminders_sent: int
        _checklist_reminder_mark: int
        _checklist_closeout_done: bool
        _checklist_gate_next: bool
        _checklist_set_aside_reply: str
        _checklist_set_aside_mark: int
        _jenny_mutation_kernel: Any | None
        _jenny_mutation_attribution: Any | None
        _jenny_mutation_context_token: Any | None
else:
    _ToolLoopHost = object

logger = logging.getLogger("sidecar.ai.routing.tool_loop")
_CLOUD_PROVIDER_ENGINE_TYPES = frozenset({"chatgpt", "codex-cli", "api-provider"})


def _engine_stall_message(
    *,
    config: Any,
    stall_phase: str,
    inactivity_seconds: int,
    model_load_grace_seconds: float,
    engine_was_active: bool = False,
) -> str:
    engine_type = str(getattr(config, "engine_type", "") or "").strip().lower()
    if engine_was_active and stall_phase != "model_load":
        # The engine kept reporting activity through the silence, so the
        # machine is not the suspect: something between the engine and this
        # stream stopped delivering chunks, or the window is simply too short
        # for this turn's output.
        return (
            f"The turn timed out after {inactivity_seconds}s without new streamed output, "
            "even though the model engine was still reporting activity. Retry the turn, "
            "or raise the stream inactivity timeout in Settings > Models > Model Library "
            "> Advanced."
        )
    if engine_type in _CLOUD_PROVIDER_ENGINE_TYPES:
        if stall_phase == "model_load":
            grace_seconds = int(max(float(inactivity_seconds), model_load_grace_seconds))
            return (
                f"The cloud model provider did not begin streaming within {grace_seconds}s. "
                "The provider request may be stalled or unavailable; retry the turn, check "
                "the provider connection, or try a lower reasoning effort."
            )
        return (
            f"The cloud model provider produced no new output for {inactivity_seconds}s. "
            "The request may be stalled or still reasoning; retry the turn, check the "
            "provider connection, try a lower reasoning effort, or review the stream "
            "inactivity timeout in Settings > Models > Model Library > Advanced."
        )
    if stall_phase == "model_load":
        grace_seconds = int(max(float(inactivity_seconds), model_load_grace_seconds))
        return (
            f"The local model did not start producing output within {grace_seconds}s while "
            "loading. The model may be too large to load on this machine, or the load was "
            "interrupted; try a smaller or faster model, or free up VRAM so it loads faster."
        )
    return (
        f"The local model produced no new output for {inactivity_seconds}s and the turn "
        "timed out. This usually means the model is too large or slow for this machine; "
        "try a smaller or faster model, lower the reasoning effort, or raise the stream "
        "inactivity timeout in Settings > Models > Model Library > Advanced."
    )


class _RunLifecycleMixin(_ToolLoopHost):
    """Bound helpers of ``_ToolLoopRun`` that are not an iteration phase."""

    def _interrupted_tool_outcome(self, record: dict[str, Any], output: str) -> Any:
        # Delegates to the shared builder so the approval-resume dispatch path
        # settles orphaned tool rows with byte-identical shape.
        import sidecar.ai.routing.tool_loop as _tl_hub

        return _tl_hub.loop_event_emit.build_interrupted_tool_outcome(record, output)

    def _hold_turn_context_row(self) -> dict[str, Any] | None:
        """The turn-context row in the window, kept to be restored after compaction."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        # The last row: earlier turns' rows (retained_rows.py) come before it.
        row = next(
            (
                m
                for m in reversed(self.working_messages)
                if _tl_hub.turn_context.is_turn_context_row(m)
            ),
            None,
        )
        if row is not None:
            self.turn_context_row = dict(row)
        return row

    def _after_context_compaction(self) -> None:
        """Called by tool_loop_compaction once the rebuilt window is in place (TR-015)."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        _tl_hub.turn_context.restore_turn_context_row(
            self.working_messages, getattr(self, "turn_context_row", None)
        )
        _tl_hub.write_progress.repin_after_compaction(self)
        # The rebuilt window dropped the nudge row; the next failure re-pins it.
        self.failure_context_nudged = False

    def _settle_unfinished_tool_results(self, reason: str) -> int:
        import sidecar.ai.routing.tool_loop as _tl_hub

        settled = _tl_hub.loop_event_emit.emit_interrupted_results_for_pending_calls(
            runtime=self.runtime,
            outcomes=self.outcomes,
            streamed_event_types=self.streamed_event_types,
            outcome_factory=self._interrupted_tool_outcome,
        )
        if settled:
            _tl_hub.log_event(
                logger,
                logging.WARNING,
                component="ai.router",
                event="ai.router.orphaned_tool_calls_settled",
                message="Settled tool calls that had no terminal tool.result.",
                status="recovered",
                data={
                    "reason": reason,
                    "settled_count": settled,
                    "code": _tl_hub.CMP_LOOP_TOOL_INTERRUPTED,
                },
                request_id=self.request_id,
                session_id=self.session_id,
            )
        return settled

    def _finish(self, loop_result: Any, *, reason: str) -> Any:
        import sidecar.ai.routing.tool_loop as _tl_hub

        self.runtime.completion_reason = str(reason or "").strip() or None
        if loop_result.approval_request is None:
            self._settle_unfinished_tool_results(reason)
        _tl_hub.mutation_change_set_lifecycle.finish_run_change_set(
            self,
            approval_paused=loop_result.approval_request is not None,
            reason=reason,
        )
        return loop_result

    def _finish_text(
        self,
        response_text: str,
        *,
        reason: str,
        status: str | None = None,
        reasoning: object = None,
        completion_source: str = "model",
        **terminal: Any,
    ) -> Any:
        """Finish the turn with a text reply and no approval.

        Non-blank ``reasoning`` is persisted as the reasoning block; otherwise
        the thinking row is the ``status`` line, or the run's own thinking text
        when no status is given. ``terminal`` carries the terminal_* fields.
        """
        import sidecar.ai.routing.tool_loop as _tl_hub

        reasoning_text = str(reasoning or "").strip()
        return self._finish(
            _tl_hub.ToolLoopResult(
                thinking_text=reasoning_text
                or (self.thinking_text if status is None else status),
                thinking_kind=(
                    _tl_hub.CHAT_THINKING_KIND_REASONING
                    if reasoning_text
                    else _tl_hub.CHAT_THINKING_KIND_STATUS
                ),
                persist_thinking=bool(reasoning_text),
                response_text=response_text,
                approval_request=None,
                approval_plan=None,
                outcomes=self.outcomes,
                usage_totals=self.usage_totals,
                streamed_event_types=self.streamed_event_types,
                completion_source=completion_source,
                **terminal,
            ),
            reason=reason,
        )

    def _finish_empty_generation(self, result: Any) -> Any | None:
        import sidecar.ai.routing.tool_loop as _tl_hub

        finish_reason = str(getattr(result, "finish_reason", "") or "").strip().lower()
        if (
            not result.content
            and not result.tool_calls
            and not self.outcomes
            # A truncated/aborted stream must reach the finalize fence
            # instead of settling as a canned success.
            and finish_reason not in ("incomplete", "error", "thinking_budget", "length")
        ):
            if _tl_hub.thinking_checkpoint.stopped_inside_reasoning(result):
                # Stopped inside its reasoning: answer from it, not canned text.
                return _tl_hub.thinking_checkpoint.reasoning_only_stop_wind_down(
                    self, result
                )
            return self._finish_text(
                "I could not produce a valid response for that request.",
                completion_source="deterministic_tool_fallback",
                reason="empty_generation",
            )
        return None

    def _build_loop_state(
        self,
        iteration: int,
        *,
        phase: str,
        last_error_output: str | None,
    ) -> Any:
        import sidecar.ai.routing.tool_loop as _tl_hub

        return _tl_hub.LoopState(
            iteration=iteration,
            max_iterations=self.iteration_total,
            elapsed_seconds=time.monotonic() - self.loop_start,
            last_tool_calls=self.last_tool_calls,
            previous_tool_calls=self.previous_tool_calls,
            last_error_output=last_error_output,
            previous_error_output=self.previous_error_output,
            provider_cost_usd=(
                self.usage_totals.provider_cost_usd
                if self.usage_totals is not None
                else None
            ),
            completed_generations=self.completed_generations,
            phase=phase,
            tool_call_history=self.tool_call_history,
            current_tool_signatures=self.current_tool_signatures,
            repeated_seen_streak=self.repeated_seen_streak,
            repeated_seen_window=self.repeated_seen_window,
            error_output_history=self.error_output_history,
            cycle_hint_attempted=self.cycle_hint_attempted,
            exploration_streak=self.exploration_streak,
        )

    def grant_gate_iteration(self) -> bool:
        """Claim one carve-out iteration for the verification gate.

        Returns False once the cap is spent, which is how the retry cap stays a
        cap. Widening both counters keeps every existing capacity check
        (``iteration < self.iteration_total``) correct without special-casing;
        the main loop re-reads ``self.max_iterations`` each pass, so the grant
        takes effect immediately.
        """
        from sidecar.ai.routing.verification_gate import GATE_MAX_RETRIES

        if self.gate_iterations_granted >= GATE_MAX_RETRIES:
            return False
        self.gate_iterations_granted += 1
        self.max_iterations += 1
        self.iteration_total += 1
        return True

    def release_gate_iteration(self) -> None:
        """Hand back an unused ``grant_gate_iteration`` claim."""
        self.gate_iterations_granted -= 1
        self.max_iterations -= 1
        self.iteration_total -= 1

    def _extend_loop_cap(self) -> bool:
        """At the step cap, grant a slow local model its speed-scaled extension.

        Widens both counters like the other grants, so every capacity check
        stays consistent; the working-time deadline is untouched and still ends
        the turn. Returns False (the loop ends as before) when nothing is added.
        """
        import sidecar.ai.routing.tool_loop as _tl_hub

        delta = self.loop_cap.claim_extension()
        if delta <= 0:
            return False
        self.max_iterations += delta
        self.iteration_total += delta
        mean = self.loop_cap.mean_seconds() or 0.0
        _tl_hub.log_event(
            logger,
            logging.INFO,
            component="ai.router",
            event="ai.router.loop_cap_extended",
            message="Extended the local task step limit for a slow model.",
            status="active",
            data={
                "base": self.loop_cap.base,
                "mean_s": round(mean, 1),
                "new_cap": self.loop_cap.allowed_total,
                "added": delta,
                "max_iterations": self.iteration_total,
            },
            request_id=self.request_id,
            session_id=self.session_id,
        )
        return True

    def _drain_pending_mail(self, iteration: int) -> None:
        """Append mid-turn mail (row 70 W2a) before the next generation.

        ``session.mail_arrived`` rows were validated by the multiplexer. They join
        the working messages exactly as next-turn mail does, as canonical
        ``role:"context"`` rows the provider seam renders into the user-role data
        entry (``engine_messages``), so compaction exclusion, history hashing and
        the vision anchor keep their context-row rules. An in-process sub-agent
        never drains its parent's mail; a unified helper (row 257 1D) is its own
        turn with its own queue, so it drains its own. Logs carry ids and counts,
        never a body.
        """
        import sidecar.ai.routing.tool_loop as _tl_hub

        own_turn = getattr(self.request_context, "runtime_helper", None) is not None
        if self.is_sub_agent_request and not own_turn:
            return
        pending = current_pending_mail()
        if pending is None:
            return
        rows = pending.drain()
        if not rows:
            return
        self.working_messages.extend(rows)
        message_ids = [str(row["session_message"]["message_id"]) for row in rows]
        self.runtime.emit(_tl_hub.MailConsumedEvent(message_ids=message_ids, iteration=iteration))
        _tl_hub.log_event(
            logger,
            logging.INFO,
            component="ai.router",
            event="ai.router.mail_consumed",
            message="Mid-turn mail joined the working messages.",
            status="active",
            data={"count": len(message_ids), "iteration": iteration},
            request_id=self.request_id,
            session_id=self.session_id,
        )

    def _raise_engine_stall(self) -> NoReturn:
        """Settle open tool rows and end the turn with the engine-stall failure."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        runtime = self.runtime
        self._settle_unfinished_tool_results("engine_stalled")
        inactivity_seconds = int(getattr(runtime, "chunk_inactivity_seconds", 120.0))
        message = _engine_stall_message(
            config=self.kernel._config,
            stall_phase=str(getattr(runtime, "stall_phase", "") or ""),
            inactivity_seconds=inactivity_seconds,
            model_load_grace_seconds=float(
                getattr(runtime, "model_load_grace_seconds", 300.0)
            ),
            engine_was_active=bool(
                getattr(runtime, "stall_engine_was_active", False)
            ),
        )
        raise _tl_hub.ToolExecutionFailure(
            code=_tl_hub.CMP_LOOP_ENGINE_STALLED,
            message=message,
            retryable=True,
        )
