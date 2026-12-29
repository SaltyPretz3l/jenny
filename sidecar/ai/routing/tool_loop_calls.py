"""Tool-call phase (P7), mixed into ``_ToolLoopRun``.

Host attributes come from that class; hub names use a function-local import to
keep this module's import fan-out bounded. The cycle-state and blocked-call
helpers live in ``tool_loop_call_state`` (inherited through
``tool_loop_calls_phases``) and the approval/execute/settle phases live in
``tool_loop_calls_phases``.
"""

from __future__ import annotations

import logging
from dataclasses import replace
from typing import TYPE_CHECKING, Any

from sidecar.ai.error_codes import (
    CMP_MODE_TOOL_BLOCKED,
    CMP_TOOL_DISABLED,
)
from sidecar.ai.routing import plan_mode_transition
from sidecar.ai.routing.tool_loop_calls_phases import _NEXT_PHASE, _ToolCallRoundMixin

logger = logging.getLogger("sidecar.ai.routing.tool_loop")


class _ToolCallPhasesMixin(_ToolCallRoundMixin):
    """P7: the tool-call branch of the loop; round and cycle-state helpers come from the base."""

    def _apply_plan_mode_transition(self, outcomes: list[Any]) -> bool:
        was_plan_mode = bool(getattr(self.request_context, "plan_mode", False))
        transitioned = plan_mode_transition.transition_after_exit_outcome(
            request_context=self.request_context,
            outcomes=outcomes,
            working_messages=self.working_messages,
        )
        if transitioned is self.request_context:
            return False
        self.request_context = transitioned
        self.plan_mode = transitioned.plan_mode
        self.read_only = transitioned.read_only
        self.approvals_pre_granted = False
        return was_plan_mode and not transitioned.plan_mode

    if TYPE_CHECKING:
        # Hub methods (``_ToolLoopRun``, tool_loop_run.py). ``TYPE_CHECKING``
        # is False at runtime, so these never shadow the real implementations.
        def _finish(self, loop_result: Any, *, reason: str) -> Any: ...
        def _settle_unfinished_tool_results(self, reason: str) -> int: ...

    def _request_sub_agent_budget_finalization(
        self,
        *,
        iteration: int,
        next_tool_contract: Any,
        next_tool_payload: list[dict[str, Any]],
    ) -> bool:
        """Reserve the next child iteration for a constrained terminal report."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        if (
            not self.is_sub_agent_request
            or iteration >= self.iteration_total
            or self.sub_agent_report_finalization_requested
        ):
            return False
        self.sub_agent_report_finalization_requested = True
        self.sub_agent_budget_finalization_requested = True
        self.tool_contract = next_tool_contract
        self.tool_payload = next_tool_payload
        self.tool_statuses = next_tool_contract.status_entries
        _tl_hub.loop_event_emit.emit_stream_reset_for_retry(
            self.runtime,
            self.streamed_event_types,
            reason="deterministic_replacement",
        )
        _tl_hub.log_event(
            logger,
            logging.WARNING,
            component="ai.router",
            event="ai.router.subagent_budget_finalization_requested",
            message=(
                "Sub-agent work budget ended; using the reserved iteration for "
                "a constrained terminal report."
            ),
            status="retry",
            data={
                "iteration": iteration,
                "max_iterations": self.iteration_total,
                "outcome_count": len(self.outcomes),
            },
            request_id=self.request_id,
            session_id=self.session_id,
        )
        return True

    # -- P7: tool-call branch ----------------------------------------------

    def _handle_tool_calls(
        self,
        result: Any,
        _iteration: int,
        last_error_output: str | None,
    ) -> Any | None:
        """Run one tool-call round: admit the batch, ask or execute, then prepare the next step.

        Each phase is a ``_calls_*`` method, here or in ``tool_loop_calls_phases``.
        A phase that may end the round reports it (a ``bool``, or the round's own
        return value); the round then returns ``None`` (continue the loop) or that
        value.
        """
        result, ended = self._calls_admit_batch(result, _iteration, last_error_output)
        if ended:
            return None

        # Record the outcomes length BEFORE this iteration's tool phase so failed
        # web/browser calls can refund the per-turn web slot they consumed up-front in
        # filter_calls (only successful web work should count toward web_per_turn).
        # MUST stay AFTER the quota-block append above: quota-blocked outcomes were
        # never counted by _record_allowed, so they must be outside the refund slice.
        outcomes_len_before_tool_phase = len(self.outcomes)

        result, policy_filter, ended = self._calls_authorize_batch(
            result, last_error_output, outcomes_len_before_tool_phase
        )
        if ended:
            return None
        scan_approval_mode = self._calls_scan_approval_mode()
        result, approval_stop, ended = self._calls_resolve_approval(
            result,
            policy_filter,
            last_error_output,
            outcomes_len_before_tool_phase,
            _iteration,
        )
        if ended or approval_stop is not None:
            return approval_stop

        iteration_calls, boundary = self._calls_execute(
            result,
            _iteration,
            outcomes_len_before_tool_phase,
            policy_filter.audit_metadata_by_call,
            scan_approval_mode,
        )
        finished = self._calls_finish_turn_if_ended(
            result, boundary, outcomes_len_before_tool_phase
        )
        if finished is not _NEXT_PHASE:
            return finished

        new_outcomes, plan_mode_exited = self._calls_record_round_effects(
            result, outcomes_len_before_tool_phase
        )
        self._calls_advance_cycle_state(last_error_output, iteration_calls, new_outcomes)
        import sidecar.ai.routing.tool_loop as _tl_hub

        _tl_hub.exploration_checkpoint.observe_round(self, iteration_calls)
        _tl_hub.wikipedia_search_limit.observe_round(self, new_outcomes)
        next_tool_contract, next_tool_payload = self._calls_next_tool_contract(
            plan_mode_exited, outcomes_len_before_tool_phase
        )
        finished = self._calls_track_budget(
            result,
            _iteration,
            next_tool_contract,
            next_tool_payload,
            outcomes_len_before_tool_phase,
        )
        if finished is not _NEXT_PHASE:
            return finished
        self.tool_contract = next_tool_contract
        self.tool_payload = next_tool_payload
        self.tool_statuses = self.tool_contract.status_entries
        return None

    def _calls_admit_batch(
        self, result: Any, iteration: int, last_error_output: str | None
    ) -> tuple[Any, bool]:
        """Admit the model's batch: canonicalize, gate, route policy, unknown tools, quota."""
        result, ended = self._calls_canonicalize_batch(result, last_error_output)
        if not ended:  # a cached cycle recovery offers every tool but runs only tool_search
            result, ended = self._cycle_discovery_gate(result, last_error_output)
        if ended or self._calls_blocked_by_batch_gate(result, last_error_output):
            return result, True
        result, ended = self._calls_apply_route_policy(result)
        if ended:
            return result, True
        result, ended = self._calls_reject_unknown_tools(result, iteration, last_error_output)
        if ended:
            return result, True
        result, ended = self._calls_apply_quota(result, last_error_output)
        if ended:
            return result, True
        return self._calls_apply_wikipedia_limit(result, last_error_output)

    def _calls_authorize_batch(
        self,
        result: Any,
        last_error_output: str | None,
        outcomes_len_before_tool_phase: int,
    ) -> tuple[Any, Any, bool]:
        """Authorize the admitted calls: tool permission policy, then the turn's tool budget."""
        result, policy_filter, ended = self._calls_apply_tool_policy(
            result, last_error_output, outcomes_len_before_tool_phase
        )
        if ended:
            return result, policy_filter, True
        result, ended = self._calls_admit_for_turn(result, last_error_output)
        return result, policy_filter, ended

    def _calls_canonicalize_batch(
        self, result: Any, last_error_output: str | None
    ) -> tuple[Any, bool]:
        """Canonicalize the batch and audit each requested call.

        The well-formed count for the generation is the route policy's
        (``record_route_outcome``): one outcome per tool-bearing generation.
        """
        import sidecar.ai.routing.tool_loop as _tl_hub

        result, canonicalization_blocked = (
            _tl_hub.tool_loop_recovery.canonicalize_tool_call_batch(
                self, result, last_error_output=last_error_output
            )
        )
        if canonicalization_blocked:
            return result, True
        for _requested in result.tool_calls:
            self.runtime.audit(
                _tl_hub.KIND_MODEL_TOOL_REQUESTED,
                tool_call_id=str(_requested.call_id or ""),
                tool_name=str(_requested.tool_id or ""),
                summary=f"model_tool_requested {_requested.tool_id}",
            )
        return result, False

    def _calls_blocked_by_batch_gate(self, result: Any, last_error_output: str | None) -> bool:
        """Decide whether a whole-batch gate (mode or config) disallows tools; record it if so."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        if self.mode_policy.allow_tools and self.kernel._config.tools_enabled:
            return False
        # Turn-survival: the model called tools while a whole-batch gate
        # disallows them. Record recoverable failures and continue to a
        # graceful final response instead of raising a turn-killing error.
        _recovery = _tl_hub.tool_loop_recovery

        if not self.mode_policy.allow_tools:
            gate_code = CMP_MODE_TOOL_BLOCKED
            gate_reason = (
                f"tool execution is disabled in '{self.mode_policy.mode}' mode."
            )
        else:
            gate_code = CMP_TOOL_DISABLED
            gate_reason = "tools are disabled by configuration."
        _recovery.record_batch_gate_block(
            self,
            result,
            error_code=gate_code,
            reason=gate_reason,
            last_error_output=last_error_output,
        )
        return True

    def _calls_apply_route_policy(self, result: Any) -> tuple[Any, bool]:
        """Phase 5 route policy: gated native tools with fallback, before dispatch."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        _route_apply, self.outcome_index = _tl_hub.apply_route_policy_pre_dispatch(
            kernel=self.kernel,
            runtime=self.runtime,
            result=result,
            request_id=self.request_id,
            outcome_index=self.outcome_index,
            outcomes=self.outcomes,
            working_messages=self.working_messages,
            streamed_event_types=self.streamed_event_types,
            emit_tool_executing=_tl_hub.loop_event_emit.emit_tool_executing,
            emit_tool_result=_tl_hub.loop_event_emit.emit_tool_result,
            tool_payload=self.tool_payload,
            tool_contract=self.tool_contract,
        )
        result = _route_apply.result
        if _route_apply.blocked:
            self.last_tool_calls = result.tool_calls
            self._append_failed_tool_context_if_needed()
            self.tool_call_history, self.error_output_history = self._advance_cycle_history(
                self.tool_call_history, self.error_output_history, self.last_tool_calls, None,
            )
            return result, True
        return result, False

    def _calls_reject_unknown_tools(
        self, result: Any, iteration: int, last_error_output: str | None
    ) -> tuple[Any, bool]:
        """Split off calls to unknown tools and record them; ended when every call was invalid."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        valid_tool_calls, unknown_tool_calls = _tl_hub._partition_unknown_tool_calls(
            self.kernel,
            result.tool_calls,
            tool_resolution_context=self.tool_resolution_context,
            tool_contract=self.tool_contract,
            request_disabled_tools=self.request_disabled_tools,
        )
        if unknown_tool_calls:
            result, all_invalid = self._record_unknown_tool_calls(
                result,
                valid_tool_calls,
                unknown_tool_calls,
                iteration=iteration,
                last_error_output=last_error_output,
            )
            if all_invalid:
                return result, True
        return result, False

    def _calls_apply_quota(
        self, result: Any, last_error_output: str | None
    ) -> tuple[Any, bool]:
        """Block calls over the resource-discipline quota; ended when none are left to run."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        if self.quota_registry is None or not result.tool_calls:
            return result, False
        quota_decision = self.quota_registry.filter_calls(
            result.tool_calls,
            tool_contract=self.tool_contract,
        )
        if not quota_decision.blocked:
            return result, False
        _tl_hub.log_event(
            logger,
            logging.WARNING,
            component="ai.router",
            event="ai.router.tool_quota_blocked",
            message="Blocked model tool calls by resource discipline quota.",
            status="blocked",
            data={
                "blocked_count": len(quota_decision.blocked),
                "allowed_count": len(quota_decision.allowed),
                "quota_scopes": sorted(
                    {
                        str(blocked.metadata.get("quota_scope") or "")
                        for blocked in quota_decision.blocked
                    }
                ),
            },
            request_id=self.request_id,
            session_id=self.session_id,
        )
        emitted_blocked_calls = self._record_blocked_tool_calls(
            quota_decision.blocked,
            result,
        )
        if not quota_decision.allowed:
            _tl_hub.tool_loop_recovery.finish_all_blocked_iteration(
                self,
                emitted_blocked_calls,
                last_error_output,
            )
            return result, True
        return replace(result, tool_calls=quota_decision.allowed), False

    def _calls_apply_wikipedia_limit(
        self, result: Any, last_error_output: str | None
    ) -> tuple[Any, bool]:
        """Refuse ``wiki_search`` calls past the per-turn cap (row 288)."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        if not result.tool_calls:
            return result, False
        allowed, refused = _tl_hub.wikipedia_search_limit.filter_wiki_search_calls(
            tuple(result.tool_calls),
            used=self.wiki_search_calls,
        )
        if not refused:
            return result, False
        _tl_hub.tool_loop_recovery.record_failed_tool_calls(
            self,
            result,
            refused,
            error_code=_tl_hub.CMP_TOOL_CAP_EXCEEDED,
            output_for_call=lambda _call: _tl_hub.wikipedia_search_limit.REFUSAL_TEXT,
            metadata={
                "quota_scope": "wikipedia_search",
                "limit": _tl_hub.wikipedia_search_limit.REFUSE_AFTER,
            },
        )
        if not allowed:
            _tl_hub.tool_loop_recovery.finish_all_blocked_iteration(
                self,
                refused,
                last_error_output,
            )
            return result, True
        return replace(result, tool_calls=allowed), False

    def _calls_apply_tool_policy(
        self,
        result: Any,
        last_error_output: str | None,
        outcomes_len_before_tool_phase: int,
    ) -> tuple[Any, Any, bool]:
        """Filter calls by the tool permission policy; ended when every call was denied."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        execution_context = getattr(self.request_context, "execution_context", None)
        policy_filter = self.kernel._filter_tool_calls_by_policy(
            result.tool_calls,
            mode=self.mode_policy.mode,
            mode_allows_side_effecting=self.mode_policy.allow_side_effecting_tools,
            resolution_context=self.tool_resolution_context,
            tool_contract=self.tool_contract,
            plan_mode=self.plan_mode,
            read_only=self.read_only,
            request_disabled_tools=self.request_disabled_tools,
            policy_snapshot=getattr(execution_context, "tool_policy_snapshot", None),
        )
        policy_filter = _tl_hub.verify_after_write.escalate_after_writes(
            policy_filter, outcomes=self.outcomes, tool_contract=self.tool_contract
        )
        if not policy_filter.denied:
            return result, policy_filter, False
        _tl_hub.log_event(
            logger,
            logging.WARNING,
            component="ai.router",
            event="ai.router.tool_policy_denied",
            message="Blocked model tool calls by tool permission policy.",
            status="blocked",
            data={
                "blocked_count": len(policy_filter.denied),
                "allowed_count": len(policy_filter.allowed),
                "matched_rule_ids": _tl_hub._policy_denied_matched_rule_ids(
                    policy_filter.denied
                ),
            },
            request_id=self.request_id,
            session_id=self.session_id,
        )
        _tl_hub.tool_loop_recovery.record_policy_denied_tool_calls(
            self, policy_filter.denied, result
        )
        if not policy_filter.allowed:
            _tl_hub.tool_loop_recovery.finish_all_blocked_iteration(
                self,
                tuple(denied.call for denied in policy_filter.denied),
                last_error_output,
            )
            self._refund_failed_web_outcomes(
                outcomes_len_before_tool_phase,
                tool_contract=self.tool_contract,
            )
            return result, policy_filter, True
        return replace(result, tool_calls=policy_filter.allowed), policy_filter, False

    def _calls_admit_for_turn(
        self, result: Any, last_error_output: str | None
    ) -> tuple[Any, bool]:
        """Admit the calls against the turn's tool budget; ended when the budget is exhausted."""
        import sidecar.ai.routing.tool_loop as _tl_hub

        result, budget_exhausted = _tl_hub.tool_loop_recovery.admit_tool_calls_for_turn(
            self,
            result,
            last_error_output=last_error_output,
        )
        return result, bool(budget_exhausted)

    def _calls_next_tool_contract(
        self, plan_mode_exited: bool, outcomes_len_before_tool_phase: int
    ) -> tuple[Any, list[dict[str, Any]]]:
        """Assemble the next iteration's tool contract and payload (not yet installed on self)."""
        kernel = self.kernel
        retired_status_tools = self._retire_repeated_missing_status_tools()
        next_tool_contract = kernel._assemble_tool_contract(
            request_context=self.request_context,
            resolution_context=self.tool_resolution_context,
        )
        if plan_mode_exited:
            plan_mode_transition.widen_turn_tool_budget(
                self.runtime, kernel._config, next_tool_contract
            )
            plan_mode_transition.apply_restored_tool_contract(
                working_messages=self.working_messages,
                tool_statuses=next_tool_contract.status_entries,
            )
        if retired_status_tools and self.tool_resolution_context is not None:
            from sidecar.ai.tools.tool_search import build_search_index

            self.tool_resolution_context.search_index = build_search_index(
                self.tool_resolution_context.remaining_unexposed_names(),
                next_tool_contract.filtered_descriptors,
            )
        # A cycle gets one discovery iteration and, only when discovery succeeds,
        # one execution iteration for the newly promoted tools. Ordinary schemas
        # never silently reappear after the hint. A spent tool cap keeps the list
        # offered so the prompt prefix holds (F15); admission rejects the calls.
        next_tool_payload = self._next_cycle_recovery_payload(
            next_tool_contract,
            self.outcomes[outcomes_len_before_tool_phase:],
        )
        return next_tool_contract, next_tool_payload
