"""Per-iteration steps of the tool loop, mixed into ``_ToolLoopRun``.

``execute`` (tool_loop_run.py) keeps the loop, try/except/finally and every
``return``/``continue``; each ``_run_`` step here is one phase of an iteration
and hands back a ``_Step`` signal or the loop's final result. Hub module names
are reached through a function-local ``import sidecar.ai.routing.tool_loop as
_tl_hub`` like the other mixins (``tool_loop_calls``, ``tool_loop_finalize``).
"""

from __future__ import annotations

import enum
import logging
import time
from dataclasses import replace
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, NoReturn, cast

if TYPE_CHECKING:
    from sidecar.ai.routing.tool_loop_run import _ToolLoopRun
    from sidecar.ai.routing.tool_loop_run_lifecycle import _ToolLoopHost
else:
    _ToolLoopHost = object

logger = logging.getLogger("sidecar.ai.routing.tool_loop")


class _Step(enum.Enum):
    """Signal a ``_run_`` step hands back to the loop in ``execute``."""

    PROCEED = "proceed"  # carry on with the rest of this iteration
    CONTINUE = "continue"  # skip to the next iteration


class _RunStepsMixin(_ToolLoopHost):
    """The ``_run_`` phases ``execute`` strings together each iteration."""

    if TYPE_CHECKING:
        # Sibling-mixin and ``_ToolLoopRun`` methods the steps call.
        # ``TYPE_CHECKING`` is False at runtime, so these never shadow the real ones.
        def _drain_pending_mail(self, iteration: int) -> None: ...
        def _build_loop_state(
            self, iteration: int, *, phase: str, last_error_output: str | None
        ) -> Any: ...
        def _apply_cycle_hint(
            self, stop_reason: Any, iteration: int, *, reset_visible_text: bool
        ) -> None: ...
        def _finish(self, loop_result: Any, *, reason: str) -> Any: ...
        def _cycle_recovery_generation_payload(self) -> list[dict[str, Any]]: ...
        def _finish_invalid_sub_agent_report(self, result: Any) -> Any: ...
        def _finish_valid_sub_agent_report(self, result: Any) -> Any: ...
        def _finish_accepted_plan_reply(self, result: Any, iteration: int) -> Any: ...
        def _finish_empty_generation(self, result: Any) -> Any | None: ...
        def _sub_agent_report_disposition(
            self, result: Any, iteration: int, *, already_finalizing: bool
        ) -> str | None: ...
        def _settle_unfinished_tool_results(self, reason: str) -> int: ...
        def _raise_engine_stall(self) -> NoReturn: ...
        def _handle_tool_calls(
            self, result: Any, iteration: int, last_error_output: str | None
        ) -> Any | None: ...
        def _handle_final_response(self, result: Any, iteration: int) -> Any | None: ...

    # -- Per-iteration steps ----------------------------------------------
    #
    # Each ``_run_`` step is one phase of an iteration. A step that can end or
    # skip the iteration returns a ``_Step`` signal (or the loop's final result,
    # which ``execute`` returns unchanged); ``execute`` owns every
    # ``continue``/``return``.

    def _run_compact_resumed_leg(self) -> None:
        """Run the post-tool compaction check a resumed leg owes before its first call."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        # F26: a resumed leg starts with the approved tools' results appended,
        # so it runs the post-tool compaction check before its first call.
        if self.budget_tracker is not None and self.iteration_base > 0:
            _tl_hub.tool_loop_compaction.compact_tool_loop_context(
                self, num_tools=self.budget_tracker.num_tools,
            )

    def _run_begin_iteration(self, iteration: int) -> None:
        """Stamp the iteration, add wind-down and plan-deadline rows, drain mail, emit start."""
        import sidecar.ai.routing.tool_loop as _tl_hub
        from sidecar.ai.routing.iteration_limits import (
            append_wind_down_system_message,
            should_emit_wind_down,
            wind_down_enabled,
        )

        runtime = self.runtime
        kernel = self.kernel
        runtime.current_iteration = iteration
        runtime.phase_events_enabled = True
        runtime.raise_if_cancelled()
        if wind_down_enabled(kernel._config) and should_emit_wind_down(
            iteration=iteration,
            # A slow model that will earn more steps is not told to
            # wrap up at 75% of the base cap.
            max_iterations=self.iteration_total + self.loop_cap.pending_extension(),
            already_emitted=self.wind_down_injected,
        ):
            append_wind_down_system_message(self.working_messages)
            _tl_hub.heuristic_fires.emit_heuristic_fire(
                runtime, "wind_down_row",
            )
            self.wind_down_injected = True
            _tl_hub.log_event(
                logger,
                logging.INFO,
                component="ai.router",
                event="ai.router.iteration_wind_down_injected",
                message="Injected iteration wind-down system message.",
                status="active",
                data={"iteration": iteration, "max_iterations": self.iteration_total},
                request_id=self.request_id,
                session_id=self.session_id,
            )
        # Plan Mode near its working-time or step limit: submit the plan now.
        plan_deadline_row = _tl_hub.plan_presentation.deadline_nudge_row(self, iteration)
        if plan_deadline_row is not None:
            self.working_messages.append(plan_deadline_row)
        self._drain_pending_mail(iteration)
        _tl_hub.background_job_notices.drain_job_notices(
            cast("_ToolLoopRun", self), iteration
        )
        # -- Emit iteration-start *before* model call -----------------
        runtime.emit(
            _tl_hub.IterationStartEvent(
                iteration=iteration,
                max_iterations=self.iteration_total,
            )
        )
        if runtime.streaming:
            self.streamed_event_types.add("chat.thinking")

    def _run_last_error_output(self) -> str | None:
        """Return the output of the latest tool outcome when it failed, else None."""
        if self.outcomes:
            last_outcome = self.outcomes[-1]
            if not last_outcome.success:
                return last_outcome.output
        return None

    def _run_preflight_stop(self, iteration: int, last_error_output: str | None) -> Any:
        """Apply the pre-generation stop policy: PROCEED, or the stopped result to return."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        # -- Stop-policy check ----------------------------------------
        stop_reason = self.stop_controller.evaluate(
            self._build_loop_state(
                iteration,
                phase="preflight",
                last_error_output=last_error_output,
            )
        )
        if (
            stop_reason is not None
            and stop_reason.decision == _tl_hub.StopDecision.DEGRADE
            and stop_reason.user_hint
            and not self.cycle_hint_attempted
        ):
            # Recoverable cycle detection: pause tools, inject the
            # summarize-and-stop hint, and let this iteration generate a
            # graceful final answer instead of killing the turn with the
            # raw guardrail message.
            self._apply_cycle_hint(
                stop_reason,
                iteration,
                reset_visible_text=False,
            )
            stop_reason = None
        if stop_reason is not None and stop_reason.decision == _tl_hub.StopDecision.STOP:
            return self._finish(
                _tl_hub._build_stopped_tool_loop_result(
                    runtime=self.runtime,
                    kernel=self.kernel,
                    stop_reason=stop_reason,
                    streamed_event_types=self.streamed_event_types,
                    outcomes=self.outcomes,
                    usage_totals=self.usage_totals,
                ),
                reason="stop_policy",
            )
        return _Step.PROCEED

    def _run_prepare_iteration_context(self, iteration: int) -> None:
        """Drain user steers, log the iteration and add the current-info unavailability row."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        _tl_hub.user_steers.drain_user_steers(cast("_ToolLoopRun", self), iteration)
        if self.is_sub_agent_request:
            from sidecar.ai.routing.subagent_messages import drain_child_messages
            drain_child_messages(self, iteration)

        _tl_hub.log_event(
            logger,
            logging.DEBUG,
            component="ai.router",
            event="ai.router.loop_iteration",
            message=f"Agent loop iteration {iteration}/{self.iteration_total}",
            status="start",
            data={"iteration": iteration, "max_iterations": self.iteration_total},
        )

        if not self.current_info_context_injected and not self.outcomes:
            context_message = _tl_hub._current_info_unavailability_context(
                latest_user_content=self.latest_user_content,
                tool_statuses=self.tool_statuses,
            )
            if context_message:
                self.current_info_context_injected = True
                self.working_messages.append({"role": "system", "content": context_message})
                _tl_hub.heuristic_fires.emit_heuristic_fire(
                    self.runtime, "current_info_context_row",
                )

    def _run_plan_generation(
        self, iteration: int
    ) -> tuple[bool, list[dict[str, Any]], Any, bool]:
        """Decide this call's tools and format: (sub_agent_final, tools, format, accepted)."""
        import sidecar.ai.routing.tool_loop as _tl_hub
        from sidecar.ai.routing.iteration_limits import (
            append_sub_agent_finalization_message,
            is_sub_agent_final_iteration,
            sub_agent_report_response_format,
        )

        sub_agent_final_iteration = is_sub_agent_final_iteration(
            iteration=iteration,
            max_iterations=self.iteration_total,
            request_context=self.request_context,
        ) or self.sub_agent_report_finalization_requested
        generation_tool_payload = _tl_hub.plan_presentation.gated_generation_payload(
            self,
            _tl_hub.write_progress.gated_generation_payload(
                self,
                _tl_hub.pending_todos.gated_generation_payload(
                    self, self._cycle_recovery_generation_payload()
                ),
            ),
        )
        generation_response_format = self.pending_retry_response_format
        # Accepted-not-built plan: the one remaining generation gets no tools.
        accepted_plan_reply = bool(
            getattr(self.request_context, "final_toolless_reply", False)
        )
        if accepted_plan_reply:
            generation_tool_payload = []
        if sub_agent_final_iteration:
            append_sub_agent_finalization_message(
                self.working_messages,
                self.request_context,
            )
            generation_tool_payload = []
            generation_response_format = sub_agent_report_response_format(
                self.request_context
            )
            _tl_hub.log_event(
                logger,
                logging.INFO,
                component="ai.router",
                event="ai.router.subagent_finalization_injected",
                message="Reserved final sub-agent iteration for report synthesis.",
                status="active",
                data={"iteration": iteration, "max_iterations": self.iteration_total},
                request_id=self.request_id,
                session_id=self.session_id,
            )
        return (
            sub_agent_final_iteration,
            generation_tool_payload,
            generation_response_format,
            accepted_plan_reply,
        )

    def _run_generate(
        self,
        sub_agent_final_iteration: bool,
        tool_payload: list[dict[str, Any]],
        response_format: Any,
    ) -> tuple[Any, Any]:
        """Call the model and book its usage: (PROCEED, result), or (final result, None)."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        runtime = self.runtime
        generation_clock = getattr(runtime, "clock", time.monotonic)
        generation_started = generation_clock()
        recover = _tl_hub.tool_loop_compaction.generate_with_overflow_recovery
        from sidecar.runtime.local_engine.request_context import set_thinking_action_loop_check

        engine = getattr(self.kernel, "_engine", None)
        pacing = getattr(self, "computer_pacing", None)
        step_effort = self.reasoning_effort
        if pacing is not None:
            step_effort, _effort_reason = pacing.resolve_effort(
                owner_effort=self.reasoning_effort,
                engine=engine,
                config=self.kernel._config,
            )
        set_thinking_action_loop_check(
            engine,
            bool(
                pacing is not None
                and pacing.has_computer_result
                and pacing.last_tool_was_computer
            ),
        )
        prepare_child_msgs = None
        if self.is_sub_agent_request:
            from sidecar.ai.routing.subagent_messages import prepare_child_generation_messages

            def _prepare_child_msgs(msgs: Any, retry: bool) -> Any:
                return prepare_child_generation_messages(self, msgs, retry=retry)

            prepare_child_msgs = _prepare_child_msgs
        try:
            result, streamed_generation_types = recover(
                self, self.kernel._generate_step, _tl_hub.build_generation_messages,
                prepare_messages=prepare_child_msgs,
                latest_user_content=self.latest_user_content,
                reasoning_effort=step_effort,
                prompt_cache_enabled=self.prompt_cache_enabled,
                source_key=self.cache_source_key, system_prompt=self.system_prompt,
                tool_schemas=tool_payload,
                cache_break_detector=self.cache_break_detector, runtime=runtime,
                response_format=response_format,
            )
        except _tl_hub.TerminalChatStateError:
            raise
        except Exception as error:
            if not (
                sub_agent_final_iteration
                and self.sub_agent_budget_finalization_requested
            ):
                raise
            _tl_hub.log_event(
                logger,
                logging.WARNING,
                component="ai.router",
                event="ai.router.subagent_budget_finalization_failed",
                message="Constrained sub-agent budget finalization failed.",
                status="failed",
                data={"exception_type": type(error).__name__},
                request_id=self.request_id,
                session_id=self.session_id,
            )
            return self._finish_invalid_sub_agent_report(SimpleNamespace(content="")), None
        finally:
            set_thinking_action_loop_check(engine, False)
        self.loop_cap.record_generation(generation_clock() - generation_started)
        self.pending_retry_response_format = None
        self.streamed_event_types.update(streamed_generation_types)
        self.usage_totals = _tl_hub._merge_generation_usage(self.usage_totals, result.usage)
        _tl_hub.tool_loop_compaction.note_request_measurement(
            self, result.usage, tool_payload=tool_payload
        )
        runtime.report_generation_usage(self.usage_totals, result.usage, self.kernel._config)
        try:
            runtime.raise_if_cancelled()
        except _tl_hub.TerminalChatStateError:
            self._settle_unfinished_tool_results("cancelled_after_generation")
            raise
        self.completed_generations += 1
        return _Step.PROCEED, result

    def _run_check_generation(
        self, iteration: int, sub_agent_final_iteration: bool, result: Any
    ) -> Any:
        """Vet a finished generation: drop child-report tool calls, note degraded transport."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        if sub_agent_final_iteration and result.tool_calls:
            _tl_hub.log_event(
                logger,
                logging.WARNING,
                component="ai.router",
                event="ai.router.subagent_finalization_tool_calls_suppressed",
                message=(
                    "Suppressed tool calls returned during the reserved child report "
                    "iteration."
                ),
                status="degraded",
                data={
                    "iteration": iteration,
                    "max_iterations": self.iteration_total,
                    "tool_call_count": len(result.tool_calls),
                },
                request_id=self.request_id,
                session_id=self.session_id,
            )
            result = replace(result, tool_calls=())

        if (
            getattr(result, "degraded_tool_transport", False)
            and not self.degraded_transport_notified
        ):
            self.degraded_transport_notified = True
            _tl_hub.emit_degradation_status(
                self,
                text=(
                    "The model server rejected native tool calling for this "
                    "request; falling back to text-only output."
                ),
                event="ai.router.tool_transport_degraded",
                data={"iteration": iteration},
            )

        if str(getattr(result, "finish_reason", "") or "") == "timeout":
            # Engine stall: generation_runtime already emitted the
            # CMP_LOOP_ENGINE_STALLED StopEvent and a synthetic timeout
            # sentence. Terminate the turn instead of promoting that
            # sentence to assistant content -- another iteration would just
            # stall again until the Electron idle watchdog kills the stream
            # with a misleading transport error.
            self._raise_engine_stall()
        return result

    def _run_post_generation_stop(
        self, iteration: int, result: Any, last_error_output: str | None
    ) -> Any:
        """Apply the post-generation stop policy: PROCEED, CONTINUE or the stopped result."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        stop_reason = self.stop_controller.evaluate(
            self._build_loop_state(
                iteration,
                phase="post_generation",
                last_error_output=last_error_output,
            )
        )
        if stop_reason is None or stop_reason.decision != _tl_hub.StopDecision.STOP:
            return _Step.PROCEED
        if stop_reason.user_hint and not self.cycle_hint_attempted:
            self._apply_cycle_hint(
                stop_reason,
                iteration,
                reset_visible_text=True,
            )
            return _Step.CONTINUE
        # Stop-policy cancellation happens before normal dispatch; emit
        # paired cancellation events so backend pending-tool state remains
        # terminal.
        return self._finish(
            _tl_hub._build_stopped_tool_loop_result(
                runtime=self.runtime,
                kernel=self.kernel,
                stop_reason=stop_reason,
                streamed_event_types=self.streamed_event_types,
                outcomes=self.outcomes,
                usage_totals=self.usage_totals,
                pending_tool_calls=tuple(result.tool_calls or ()),
                generated_response_text=str(result.content or ""),
            ),
            reason="post_generation_stop",
        )

    def _run_screen_result(
        self,
        iteration: int,
        result: Any,
        sub_agent_final_iteration: bool,
        accepted_plan_reply: bool,
    ) -> tuple[Any, Any]:
        """Settle replies that never reach dispatch: (PROCEED|CONTINUE|final result, result)."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        if accepted_plan_reply:
            return self._finish_accepted_plan_reply(result, iteration), result

        if not sub_agent_final_iteration:
            result = _tl_hub.tool_loop_wind_down.recover_text_tool_calls(self, result)
        if not result.tool_calls:
            report_disposition = self._sub_agent_report_disposition(
                result,
                iteration,
                already_finalizing=sub_agent_final_iteration,
            )
            if report_disposition == "retry":
                return _Step.CONTINUE, result
            if report_disposition == "invalid_final":
                return self._finish_invalid_sub_agent_report(result), result
            if report_disposition == "valid":
                return self._finish_valid_sub_agent_report(result), result

        if not result.inband_tool_call_parse_failed:
            outcome = self._finish_empty_generation(result)
            if outcome is not None:
                return outcome, result
        return _Step.PROCEED, result

    def _run_dispatch_result(
        self, result: Any, iteration: int, last_error_output: str | None
    ) -> Any:
        """Route the reply to tool-call or final-response handling: CONTINUE or the result."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        finish_reason = str(
            getattr(result, "finish_reason", "") or ""
        ).strip().lower()
        # A batch parsed from a stream that ended early or in error is not
        # a verdict to act on; the finalize fence turns it into a retry.
        if result.tool_calls and finish_reason not in ("incomplete", "error"):
            outcome = self._handle_tool_calls(result, iteration, last_error_output)
            return _Step.CONTINUE if outcome is None else outcome

        # Plan Mode prose plan: ask once for an exit_plan_mode call instead.
        if _tl_hub.plan_presentation.final_prose_nudge(self, result, iteration):
            return _Step.CONTINUE
        # Propose mode prose with no suggestion recorded: ask once for the calls.
        if _tl_hub.propose_presentation.final_propose_nudge(self, result, iteration):
            return _Step.CONTINUE
        # A promise of work with nothing done: ask once to do it or name the blocker.
        if _tl_hub.promise_nudge.final_promise_nudge(self, result, iteration):
            return _Step.CONTINUE
        # A final reply with checklist steps still open: one step to update the list.
        if _tl_hub.pending_todos.final_checklist_closeout(self, result, iteration):
            return _Step.CONTINUE
        outcome = self._handle_final_response(result, iteration)
        return _Step.CONTINUE if outcome is None else outcome

    def _run_settle_failed_run(self, _mcl: Any, error: Exception) -> None:
        """Settle the change-set journal for a run that escaped with an exception."""
        from sidecar.ai.routing.tool_resource_deferral import ToolLoopSuspended

        # Cancellation and provider failures escape without _finish; settle
        # the journal here so the change set is never stranded in_progress.
        try:
            _mcl.finish_run_change_set(
                self,
                approval_paused=isinstance(error, ToolLoopSuspended),
                reason=f"exception:{type(error).__name__}",
            )
        except Exception as settle_error:  # noqa: BLE001 - preserve original error.
            logger.warning(
                "workspace_change_set_exception_settlement_failed",
                extra={"reason": type(settle_error).__name__},
            )
