"""Later phases of one tool-call round (P7): approval, execution, settling, budget.

Split from ``tool_loop_calls.py``: ``_ToolCallPhasesMixin`` inherits this mixin and
``_handle_tool_calls`` there sequences the ``_calls_*`` phases. Host attributes come from
``_ToolCallStateMixin``; hub names use a function-local import to keep this module's
import fan-out bounded and so tests can patch the hub.
"""

from __future__ import annotations

import logging
from dataclasses import replace
from typing import TYPE_CHECKING, Any, Callable

from sidecar.ai.routing import tool_explicit_pause, tool_hooks, tool_resource_deferral
from sidecar.ai.routing.tool_loop_call_state import _ToolCallStateMixin
from sidecar.runtime.turn_state import current_live_run_mode_state

logger = logging.getLogger("sidecar.ai.routing.tool_loop")

HELPER_APPROVAL_REFUSAL = (
    "a helper cannot ask for approval; report what you need and the parent can run it"
)

# Returned by a ``_calls_*`` phase that may end the round with a value (``None``
# included) to say the round carries on with the next phase.
_NEXT_PHASE: Any = object()


def _is_helper_request(request_context: Any) -> bool:
    return bool(getattr(request_context, "sub_agent_write_mode", False)) or (
        int(getattr(request_context, "agent_depth", 0) or 0) > 0
    )


def _refuse_helper_approval(loop: Any, result: Any, call: Any) -> bool:
    """A helper never suspends for a card; the call fails instead.

    Row 184 W3 made this the rule for a writing helper. A read-only helper reaches
    the gate too (an Ask rule or paranoid safety on a read-only command), and no one
    sees a card from a child turn: its round parked and the parent got a blank report.
    Row 257 Wave 4: a writing helper with its own session does suspend; Electron puts its card in
    front of the owner and the turn waits for the answer without holding the model.
    """
    if not _is_helper_request(loop.request_context):
        return False
    if getattr(getattr(loop.request_context, "runtime_helper", None), "write", None) is not None:
        return False
    import sidecar.ai.routing.tool_loop as _tl_hub

    _tl_hub.tool_loop_recovery.record_failed_tool_calls(
        loop,
        result,
        (call,),
        error_code=_tl_hub.CMP_TOOL_POLICY_DENIED,
        output_for_call=lambda refused: (
            f"Tool '{refused.tool_id}' was not executed: {HELPER_APPROVAL_REFUSAL}."
        ),
        metadata={"pre_dispatch_blocked": True},
    )
    return True


def _shared_folder_card(loop: Any, call: Any) -> Any | None:
    """Row 257 Wave 4 (D8): every typed edit of the project folder itself goes to Electron.

    Auto and an always-allow rule do not skip it: Electron shows the owner the first one and
    answers the later ones from that decision.
    """
    from sidecar.ai.routing import route_policy_runtime

    if (
        loop.approvals_pre_granted or call.tool_id not in {"write_file", "edit_file"}
        or not route_policy_runtime.writes_shared_folder(loop.request_context)
    ):
        return None
    from sidecar.ai.routing.outside_write_refusal import refuse_write_outside_root
    from sidecar.ai.routing.router import ApprovalRequest

    entry = loop.tool_contract.entry(call.tool_id)
    context = getattr(loop.request_context, "execution_context", None)
    refuse_write_outside_root(entry.descriptor, call.arguments, context)
    return route_policy_runtime.build_approval_request(
        ApprovalRequest, call, entry.descriptor, mode=loop.mode_policy.mode,
        reason="A helper wants to edit the project folder.", policy_decision=None,
    )


def approval_with_recovery(
    loop: Any,
    result: Any,
    *,
    policy_decisions_by_call: dict[str, Any] | None,
    hook_gate: Callable[..., tuple[Any | None, bool]] | None = None,
) -> tuple[Any | None, Any]:
    """Run the approval gate, converting per-call blocks into failed outcomes.

    ``approval_if_needed``'s scan is per-call independent (documented on the
    function), so this wrapper evaluates one call at a time. A per-call
    ``ToolExecutionFailure`` (``CMP_TOOL_COMMAND_BLOCKED`` from the security
    classifier, shell disabled, unknown-descriptor desync, mode-blocked side
    effects) becomes a failed outcome for exactly that call and the scan
    continues — before 2026-07 any of these raised through the loop and killed
    the turn. The first call that needs approval suspends the iteration, as
    before; surviving calls stay in the returned result for the resume path.

    ``hook_gate`` also asks the owner's ``pre_tool`` hooks (row 244) about each call the policy
    lets through. A resumed batch that may raise no new card leaves it out and asks at dispatch.

    Returns ``(approval_request_or_none, result_with_surviving_calls)``;
    ``result.tool_calls`` is empty when every call was blocked.
    """
    import sidecar.ai.routing.tool_loop as _tl_hub
    from sidecar.ai.routing import tool_call_execution as _tce
    from sidecar.ai.routing.helper_command_policy import require_helper_command
    from sidecar.ai.routing.tool_execution_snapshots import refuse_unread_overwrite

    kernel = loop.kernel
    prevalidated: list[Any] = []
    approval: Any | None = None
    record_failed = _tl_hub.tool_loop_recovery.record_failed_tool_calls

    for call in result.tool_calls:
        # Validate arguments before the gate, not after it. Dispatch validates
        # too, but by then the user has already answered the prompt — which is
        # how an over-long exit_plan_mode payload got itself approved and then
        # discarded, stranding the turn. A malformed call now becomes a
        # recoverable outcome the model can repair silently.
        prevalidation = _tce.prevalidate_call_arguments(
            kernel=kernel, call=call, tool_contract=loop.tool_contract,
        )
        if prevalidation is not None:
            record_failed(
                loop,
                result,
                (call,),
                error_code=prevalidation.get(
                    "error_code", _tl_hub.CMP_LOOP_TOOL_INPUT_VALIDATION
                ),
                output_for_call=lambda _call, _message=prevalidation["message"]: _message,
                metadata=prevalidation["metadata"],
            )
            continue
        prevalidated.append(call)

    surviving: list[Any] = []
    for index, call in enumerate(prevalidated):
        try:
            require_helper_command(loop.request_context, call.tool_id, call.arguments)
            approval = kernel._approval_if_needed(
                (call,),
                mode=loop.mode_policy.mode,
                mode_allows_side_effecting=loop.mode_policy.allow_side_effecting_tools,
                require_approval=loop.mode_policy.require_approval_for_side_effecting,
                approvals_pre_granted=loop.approvals_pre_granted,
                resolution_context=loop.tool_resolution_context,
                tool_contract=loop.tool_contract,
                plan_mode=loop.plan_mode,
                read_only=loop.read_only,
                request_disabled_tools=loop.request_disabled_tools,
                policy_decisions_by_call=policy_decisions_by_call,
                approval_mode=str(getattr(loop.request_context, "approval_mode", "prompt")),
                execution_context=getattr(loop.request_context, "execution_context", None),
            ) or _shared_folder_card(loop, call)
            if approval is not None:
                refuse_unread_overwrite(loop, call, prevalidated[:index])
        except _tl_hub.ToolExecutionFailure as exc:
            failure_message = str(exc.message or "the harness refused the call")
            _tl_hub.log_event(
                logger,
                logging.WARNING,
                component="ai.router",
                event="ai.router.tool_call_blocked_recovered",
                message="Converted a pre-dispatch tool block into a recoverable outcome.",
                status="recovered",
                data={
                    "tool": str(getattr(call, "tool_id", "") or ""),
                    "code": exc.code,
                    "reason": failure_message,
                },
                request_id=loop.request_id,
                session_id=loop.session_id,
            )
            record_failed(
                loop,
                result,
                (call,),
                error_code=exc.code,
                output_for_call=lambda blocked_call, _message=failure_message: (
                    f"Tool '{blocked_call.tool_id}' was not executed: {_message.rstrip('.')}. "
                    "Adjust the arguments or choose a different approach, then continue."
                ),
                metadata={"pre_dispatch_blocked": True},
            )
            continue
        denied = False
        if hook_gate is not None:
            approval, denied = hook_gate(loop, result, call, approval)
        if denied or (approval is not None and _refuse_helper_approval(loop, result, call)):
            approval = None
            continue
        surviving.append(call)
        if approval is not None:
            # First approval-needing call suspends the whole iteration; the
            # prevalidated tail rides along for the post-approval resume.
            surviving.extend(prevalidated[index + 1 :])
            break
    if tuple(surviving) != tuple(result.tool_calls):
        result = replace(result, tool_calls=tuple(surviving))
    return approval, result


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
        approval, result = approval_with_recovery(
            self,
            result,
            policy_decisions_by_call=policy_filter.decisions_by_call,
            hook_gate=tool_hooks.gate_call,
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
        from sidecar.ai.routing.tool_execution_snapshots import freeze_for_approval
        frozen_inputs = tuple(
            freeze_for_approval(
                kernel,
                call,
                session_id=session_id,
                read_snapshot_cache=self.read_snapshot_cache,
                tool_contract=self.tool_contract,
                plan_mode=self.plan_mode, read_only=self.read_only,
                execution_context=execution_context,
                turn_id=runtime.logical_turn_id or request_id,
                request_context=self.request_context,
                request_outcomes=tuple(self.outcomes),
            )
            for call in approval_tool_calls
        )
        approval_plan = _tl_hub.build_approval_plan(
            quota_state_json=tool_resource_deferral._freeze_loop_quota(self),
            prompt_execution_context=getattr(runtime, "prompt_execution_context", None),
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
        first_batch = {
            "current_iteration": iteration,
            "outcomes_before_batch": outcomes_len_before_tool_phase,
            "remaining_calls": _remaining, "ordered_calls": tool_calls_to_execute}
        # Auto-checkpoint immediately before the canonical in-order dispatcher.
        _tl_hub.maybe_create_auto_checkpoint(self, _remaining)
        # Asked after it: only a checkpoint still to be taken rules out a pause or a wait (JB-370).
        allow_resource_deferral = (
            tool_explicit_pause.prepare_first_batch_pause(self, **first_batch))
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
            if (
                self.runtime.request_context is not None
                and self.runtime.request_context is not self.request_context
            ):
                prev_ec = getattr(self.request_context, "execution_context", None)
                next_ec = getattr(self.runtime.request_context, "execution_context", None)
                self.request_context = self.runtime.request_context
                if getattr(prev_ec, "root_id", None) != getattr(next_ec, "root_id", None):
                    self.approvals_pre_granted = False
                    self.checkpoint_created = False
                    self.restore_point = None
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

        # Row 258: update Computer Use pacing state and reset consecutive repetition streak only
        # after verified progress (never resetting the hard total).
        if new_outcomes:
            if getattr(self, "computer_pacing", None) is None and any(
                getattr(o, "tool_name", None) == "computer" for o in new_outcomes
            ):
                self.computer_pacing = _tl_hub.create_computer_pacing_state()
            pacing = getattr(self, "computer_pacing", None)
            if pacing is not None:
                verified = pacing.observe_round(
                    outcomes=new_outcomes,
                    calls=getattr(result, "tool_calls", ()),
                    working_messages=self.working_messages,
                )
            else:
                verified = any(getattr(o, "success", False) is True for o in new_outcomes)
            if verified:
                self.consecutive_repetition_recoveries = 0

        self._append_failed_tool_context_if_needed()
        _tl_hub.write_progress.append_write_progress_nudge(self, new_outcomes)  # TR-015 read streak
        _tl_hub.pending_todos.append_stale_checklist_reminder(self)  # open list left stale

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
        round_outcomes = self.outcomes[outcomes_len_before_tool_phase:]
        self.budget_tracker.record_iteration(
            result.usage.output_tokens if result.usage is not None else None,
            current_context_tokens,
            made_tool_progress=any(outcome.success for outcome in round_outcomes),
        )
        # E3: the per-iteration context figure the loop already paid to
        # compute, published to the composer ring instead of discarded.
        self._emit_iteration_context_usage(
            iteration=iteration,
            result=result,
            current_context_tokens=current_context_tokens,
        )
        # Row 261 CP4: on uncertain progress attempt ONE bounded safe recovery before pausing
        # with a summary and Continue / change approach / Stop guidance. Repeated failures reach
        # the budget tracker's own window on the same round, so its stop waits for that step too.
        progress_tracker = getattr(self, "_progress_recovery", None)
        if progress_tracker is None:
            progress_tracker = _tl_hub.progress_recovery.ProgressRecoveryTracker()
            self._progress_recovery = progress_tracker
        recovery_action = progress_tracker.record_round(round_outcomes)
        stop_reason_fn = getattr(self.budget_tracker, "stop_reason", None)
        stop_reason = stop_reason_fn() if callable(stop_reason_fn) else None
        if stop_reason in (None, "diminishing_returns"):
            if recovery_action == "recover" and not getattr(self, "is_sub_agent_request", False):
                if stop_reason is not None:
                    self.budget_tracker.restart_progress_window()
                self.working_messages.append(
                    {
                        "role": "user",
                        "content": _tl_hub.progress_recovery.UNCERTAIN_PROGRESS_RECOVERY_NUDGE,
                    }
                )
                _tl_hub.emit_degradation_status(
                    self,
                    text=(
                        "Uncertain progress detected; trying one safe recovery step before pausing."
                    ),
                    event="ai.router.uncertain_progress_recovery",
                    data={
                        "iteration": iteration,
                        "tool_calls_used": int(self.runtime.tool_calls_consumed),
                    },
                    log_level=_tl_hub.logging.INFO,
                )
                return _NEXT_PHASE
            if recovery_action == "pause" and stop_reason is None:
                stop_reason = "uncertain_progress"
        if stop_reason is None and self.budget_tracker.check_should_continue():
            return _NEXT_PHASE
        if self._request_sub_agent_budget_finalization(
            iteration=iteration,
            next_tool_contract=next_tool_contract,
            next_tool_payload=next_tool_payload,
        ):
            return None
        return _tl_hub.tool_loop_recovery.budget_exhausted_wind_down(
            self,
            result, reason=stop_reason or "diminishing_returns",
        )
