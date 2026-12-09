"""Later phases of one tool-call round (P7): approval, execution, settling, budget.

Split from ``tool_loop_calls.py``: ``_ToolCallPhasesMixin`` inherits this mixin and
``_handle_tool_calls`` there sequences the ``_calls_*`` phases. Host attributes come from
``_ToolCallStateMixin``; hub names use a function-local import to keep this module's
import fan-out bounded and so tests can patch the hub.
"""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING, Any

from sidecar.ai.routing import tool_explicit_pause, tool_resource_deferral
from sidecar.ai.routing.tool_loop_call_state import _ToolCallStateMixin
from sidecar.runtime.turn_state import current_live_run_mode_state

# Returned by a ``_calls_*`` phase that may end the round with a value (``None``
# included) to say the round carries on with the next phase.
_NEXT_PHASE: Any = object()


class _ToolCallRoundMixin(_ToolCallStateMixin):
    """P7: approval, execution, settling and budget phases of a tool-call round."""

    if TYPE_CHECKING:
        # Methods of the sibling mixin and the hub (``_ToolLoopRun``). ``TYPE_CHECKING``
        # is False at runtime, so these never shadow the real implementations.
        def _apply_plan_mode_transition(self, outcomes: list[Any]) -> bool: ...
        def _request_sub_agent_budget_finalization(
            self,
            *,
            iteration: int,
            next_tool_contract: Any,
            next_tool_payload: list[dict[str, Any]],
        ) -> bool: ...
        def _settle_unfinished_tool_results(self, reason: str) -> int: ...

    def _calls_scan_approval_mode(self) -> str:
        """Read the approval mode the sequential dispatcher scans with (live run mode wins)."""
        live_run_mode = current_live_run_mode_state()
        return (
            live_run_mode.snapshot()[0] if live_run_mode is not None
            else str(getattr(self.request_context, "approval_mode", "prompt"))
        )

    def _calls_resolve_approval(
        self,
        result: Any,
        policy_filter: Any,
        last_error_output: str | None,
        outcomes_len_before_tool_phase: int,
        iteration: int,
    ) -> tuple[Any, Any, bool]:
        """Resolve the approval the batch needs; return the stop that parks the round on it.

        Returns ``(result, approval_stop, ended)``: ``approval_stop`` is the round's result
        when a user approval parks it, ``ended`` is True when every call was blocked.
        """
        import sidecar.ai.routing.tool_loop as _tl_hub

        _recovery = _tl_hub.tool_loop_recovery
        calls_before_approval = result.tool_calls
        approval, result = _recovery.approval_with_recovery(
            self,
            result,
            policy_decisions_by_call=policy_filter.decisions_by_call,
        )
        if not result.tool_calls:
            # Every call was blocked pre-dispatch and recorded as a
            # recoverable failure; finish the iteration so the model can
            # react to the failure context on its next generation.
            _recovery.finish_all_blocked_iteration(
                self,
                tuple(calls_before_approval),
                last_error_output,
            )
            self._refund_failed_web_outcomes(
                outcomes_len_before_tool_phase,
                tool_contract=self.tool_contract,
            )
            return result, None, True
        if approval is not None:
            return result, self._calls_approval_round_result(approval, result, iteration), False
        return result, None, False

    def _calls_approval_round_result(
        self, approval: Any, result: Any, iteration: int
    ) -> Any:
        """Park the round on a user approval: freeze the calls, build the plan, return the stop."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        runtime = self.runtime
        kernel = self.kernel
        request_id = self.request_id
        session_id = self.session_id
        execution_context = getattr(self.request_context, "execution_context", None)
        runtime.audit(
            _tl_hub.KIND_USER_APPROVAL_REQUESTED,
            tool_call_id=str(getattr(approval, "tool_call_id", "") or ""),
            summary="user_approval_requested",
        )
        runtime.raise_if_cancelled()
        approval_tool_calls = _tl_hub._bind_missing_approval_call_id(
            result.tool_calls, approval.tool_call_id)
        # D10: the card may list the round's later edits of the same tool.
        from sidecar.runtime.approval_round_carry import with_round_hint
        approval = with_round_hint(approval, tuple(approval_tool_calls))
        approval_result = (
            replace(result, tool_calls=approval_tool_calls)
            if approval_tool_calls != result.tool_calls
            else result
        )
        frozen_inputs = tuple(
            kernel._freeze_effective_execution_inputs(
                call,
                session_id=session_id,
                read_snapshot_cache=self.read_snapshot_cache,
                tool_contract=self.tool_contract,
                plan_mode=self.plan_mode, read_only=self.read_only,
                execution_context=execution_context,
                turn_id=runtime.logical_turn_id or request_id,
            )
            for call in approval_tool_calls
        )
        approval_plan = _tl_hub.build_approval_plan(
            quota_state_json=tool_resource_deferral._freeze_loop_quota(self),
            approved_call_id=str(approval.tool_call_id or "").strip(),
            request_context=self.request_context,
            latest_user_content=self.latest_user_content,
            request_messages_hash=(
                str(self.request_messages_hash or "").strip()
                or _tl_hub.build_message_history_hash(self.working_messages)
            ),
            working_messages=self.working_messages,
            generation_result=approval_result,
            tool_calls=approval_tool_calls,
            frozen_inputs=frozen_inputs,
            tool_contract=self.tool_contract,
            tool_resolution_context=self.tool_resolution_context,
            read_snapshot_cache=self.read_snapshot_cache,
            outcomes=tuple(self.outcomes),
            usage_totals=self.usage_totals,
            streamed_event_types=frozenset(self.streamed_event_types),
            system_prompt=self.system_prompt,
            prompt_cache_enabled=self.prompt_cache_enabled,
            cache_source_key=self.cache_source_key,
            remaining_iterations=max(self.iteration_total - iteration, 0),
            completed_iterations=iteration,
            wall_clock_deadline=runtime.wall_clock_deadline,
            tool_call_limit=runtime.tool_call_limit or 0,
            remaining_tool_calls=runtime.remaining_tool_calls,
            tool_payload=self.tool_payload,
            tool_statuses=self.tool_statuses,
            parent_approval_plan_hash=getattr(
                self.request_context,
                "parent_approval_plan_hash",
                "",
            ),
            config=kernel._config,
            engine=kernel._engine,
            resolved_max_tokens=_tl_hub.resolve_effective_max_tokens(
                kernel._config.max_tokens,
                kernel._engine.get_model_max_output_tokens(),
                user_override=getattr(kernel._config, "resolved_user_max_output_tokens", None),
            ),
        )
        return _tl_hub.ToolLoopResult(
            thinking_text=None,
            thinking_kind=_tl_hub.CHAT_THINKING_KIND_STATUS,
            persist_thinking=False,
            response_text="",
            approval_request=approval,
            approval_plan=approval_plan,
            outcomes=self.outcomes,
            usage_totals=self.usage_totals,
            streamed_event_types=self.streamed_event_types,
        )

    def _calls_execute(
        self,
        result: Any,
        iteration: int,
        outcomes_len_before_tool_phase: int,
        audit_metadata_by_call: Any,
        scan_approval_mode: str,
    ) -> tuple[list[Any], Any]:
        """Pre-filter, checkpoint and run the calls in order; return them and any turn boundary."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        tool_calls_to_execute = result.tool_calls
        iteration_calls: list[Any] = []
        from sidecar.ai.routing import tool_call_execution as _tce
        _remaining, self.outcome_index = _tce.pre_filter_tool_calls(
            tool_calls_to_execute,
            kernel=self.kernel,
            runtime=self.runtime,
            result=result,
            request_id=self.request_id,
            tool_resolution_context=self.tool_resolution_context,
            tool_contract=self.tool_contract,
            plan_mode=self.plan_mode,
            read_only=self.read_only,
            request_disabled_tools=self.request_disabled_tools,
            session_id=self.session_id,
            outcomes=self.outcomes,
            working_messages=self.working_messages,
            iteration_calls=iteration_calls,
            streamed_event_types=self.streamed_event_types,
            outcome_index=self.outcome_index,
        )
        allow_resource_deferral = tool_explicit_pause.prepare_tool_continuation(
                self, current_iteration=iteration,
                outcomes_before_batch=outcomes_len_before_tool_phase,
                remaining_calls=_remaining, ordered_calls=tool_calls_to_execute)
        # Auto-checkpoint immediately before the canonical in-order dispatcher.
        _tl_hub.maybe_create_auto_checkpoint(self, _remaining)
        boundary = None
        if _remaining:
            try:
                boundary = _tce.execute_tool_calls_sequentially(
                    indexed_calls=_remaining,
                    runtime=self.runtime, kernel=self.kernel, result=result,
                    request_id=self.request_id, session_id=self.session_id,
                    tool_resolution_context=self.tool_resolution_context,
                    tool_contract=self.tool_contract,
                    read_snapshot_cache=self.read_snapshot_cache,
                    outcomes=self.outcomes,
                    working_messages=self.working_messages,
                    iteration_calls=iteration_calls,
                    streamed_event_types=self.streamed_event_types,
                    tool_payload_ref=self.tool_payload,
                    tool_preferences=self.tool_preferences,
                    request_context=self.request_context,
                    audit_metadata_by_call=audit_metadata_by_call,
                    approvals_pre_granted=self.approvals_pre_granted,
                    scan_approval_mode=scan_approval_mode,
                    allow_resource_deferral=allow_resource_deferral,
                    on_resource_deferral=tool_explicit_pause.resource_callback(self, iteration),
                )
            except tool_resource_deferral.ToolResourceDeferred as error:
                raise tool_resource_deferral.suspend_loop_for_resource(
                    self, error, ordered_calls=tool_calls_to_execute,
                    current_iteration=iteration) from error
            except (tool_resource_deferral.ToolLoopSuspended,
                    tool_resource_deferral.DecisionSuspensionError):
                raise
            except Exception:  # pair any pre-dispatch event before re-raising
                self._settle_unfinished_tool_results("sequential_execution_interrupted")
                raise
        return iteration_calls, boundary

    def _calls_finish_turn_if_ended(
        self, result: Any, boundary: Any, outcomes_len_before_tool_phase: int
    ) -> Any:
        """End the turn when a session proposal or the next step closes it; else ``_NEXT_PHASE``."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        if boundary is not None:  # a session proposal ended the turn: no further generation
            return _tl_hub.finish_loop_at_boundary(
                self, boundary, raw_content=str(result.content or ""))
        if _tl_hub.ends_turn_at_next_step(
                self.outcomes[outcomes_len_before_tool_phase:], result.tool_calls):
            return _tl_hub.finish_loop_at_next_step(self, raw_content=str(result.content or ""))
        return _NEXT_PHASE

    def _calls_record_round_effects(
        self, result: Any, outcomes_len_before_tool_phase: int
    ) -> tuple[list[Any], bool]:
        """Settle the executed round: refunds, plan-mode exit, nudges, stream reset, retry."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        runtime = self.runtime
        self._refund_failed_web_outcomes(
            outcomes_len_before_tool_phase, tool_contract=self.tool_contract)

        new_outcomes = self.outcomes[outcomes_len_before_tool_phase:]
        plan_mode_exited = self._apply_plan_mode_transition(new_outcomes)

        self._append_failed_tool_context_if_needed()
        _tl_hub.write_progress.append_write_progress_nudge(self, new_outcomes)  # TR-015 read streak

        if (
            runtime.streaming
            and "chat.token" in self.streamed_event_types
            and str(result.content or "").strip()
        ):
            # tool_continuation: the model streamed visible preamble before a
            # real tool call and the loop is continuing -- this is the ONLY
            # reset the Electron capture path preserves (genuine commentary).
            _tl_hub.loop_event_emit.emit_stream_reset_for_retry(
                runtime,
                self.streamed_event_types,
                reason="tool_continuation",
            )

        from sidecar.ai.routing import tool_call_retry as _reflexive_b
        _did_retry_b, _pending_b = _reflexive_b.run_reflexive_retry(
            kernel=self.kernel, inband_tool_call_parse_failed=False, surviving_calls=(),
            validation_errors=_reflexive_b.collect_validation_errors(
                self.outcomes[outcomes_len_before_tool_phase:]),
            tool_payload=self.tool_payload, working_messages=self.working_messages,
            retries_used=self.reflexive_retries_used, request_id=self.request_id,
            session_id=self.session_id, emit_reliability_event=True,
            parse_diagnostics=getattr(result, "tool_call_parse_diagnostics", None))
        if _did_retry_b:
            self.pending_retry_response_format = _pending_b
        return new_outcomes, plan_mode_exited

    def _calls_advance_cycle_state(
        self,
        last_error_output: str | None,
        iteration_calls: list[Any],
        new_outcomes: list[Any],
    ) -> None:
        """Update the cycle-detection state with this round's calls and last error."""
        iteration_error_output = None
        if self.outcomes and not self.outcomes[-1].success:
            iteration_error_output = str(self.outcomes[-1].output)
        self.previous_error_output = last_error_output
        self.previous_tool_calls = self.last_tool_calls
        self.last_tool_calls = tuple(iteration_calls)
        self.tool_call_history, self.error_output_history = self._advance_cycle_history(
            self.tool_call_history,
            self.error_output_history,
            self.last_tool_calls,
            iteration_error_output,
            new_outcomes,
        )

    def _calls_track_budget(
        self,
        result: Any,
        iteration: int,
        next_tool_contract: Any,
        next_tool_payload: list[dict[str, Any]],
        outcomes_len_before_tool_phase: int,
    ) -> Any:
        """Charge the budget tracker; wind the turn down when it says stop, else ``_NEXT_PHASE``."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        if self.budget_tracker is None:
            return _NEXT_PHASE
        # tool_search can promote deferred entries to full schemas between
        # iterations. Charge the prospective payload before deciding
        # whether the expanded request still fits the context window.
        self.budget_tracker.charge_tool_schemas(
            next_tool_payload, _tl_hub.count_full_tool_schemas(next_tool_payload)
        )
        current_context_tokens = _tl_hub.tool_loop_compaction.compact_tool_loop_context(
            self,
            num_tools=self.budget_tracker.num_tools,
        )
        self.budget_tracker.record_iteration(
            result.usage.output_tokens if result.usage is not None else None,
            current_context_tokens,
            made_tool_progress=any(
                outcome.success
                for outcome in self.outcomes[outcomes_len_before_tool_phase:]
            ),
        )
        # E3: the per-iteration context figure the loop already paid to
        # compute, published to the composer ring instead of discarded.
        self._emit_iteration_context_usage(
            iteration=iteration,
            result=result,
            current_context_tokens=current_context_tokens,
        )
        if self.budget_tracker.check_should_continue():
            return _NEXT_PHASE
        if self._request_sub_agent_budget_finalization(
            iteration=iteration,
            next_tool_contract=next_tool_contract,
            next_tool_payload=next_tool_payload,
        ):
            return None
        return _tl_hub.tool_loop_recovery.budget_exhausted_wind_down(
            self,
            result, reason=self.budget_tracker.stop_reason() or "diminishing_returns",
        )
