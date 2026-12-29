"""Stateful driver for the tool loop.

Hoists the closure-heavy ``run_tool_loop`` orchestrator into a class:
``__init__`` performs the state initialization, ``execute`` runs the
iteration loop as a sequence of ``_run_*`` steps (``tool_loop_run_steps``),
and the per-phase tool-call / final-response branches live in sibling mixins
(``tool_loop_calls``, ``tool_loop_finalize``); the bound finish/settle/grant
helpers live in ``tool_loop_run_lifecycle``. The public
``run_tool_loop`` in ``tool_loop`` remains a thin delegator over this class.

Hub routing: names the hub module imports at module level are referenced via a function-local
``import sidecar.ai.routing.tool_loop as _tl_hub`` so this file stays within the per-module
import-fanout budget (the four mixins and the hub are the only ``sidecar.ai.*`` module-level
dependencies; ``router``, ``iteration_limits`` and ``tool_quotas`` stay function-local).
"""

from __future__ import annotations

import time
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from sidecar.ai.routing.loop_runtime import LoopRuntime
    from sidecar.ai.routing.tool_loop_compaction import RequestMeasurement

from sidecar.ai.routing.tool_loop_calls import _ToolCallPhasesMixin
from sidecar.ai.routing.tool_loop_finalize import _FinalResponseMixin
from sidecar.ai.routing.tool_loop_run_lifecycle import (
    _CLOUD_PROVIDER_ENGINE_TYPES,
    _RunLifecycleMixin,
)
from sidecar.ai.routing.tool_loop_run_steps import _RunStepsMixin, _Step


class _ToolLoopRun(
    _ToolCallPhasesMixin, _FinalResponseMixin, _RunLifecycleMixin, _RunStepsMixin
):
    """Owns the mutable state that ``run_tool_loop`` previously kept in
    nonlocals and cross-phase locals; ``execute`` drives the iteration loop.
    """

    def __init__(  # noqa: PLR0913, PLR0915
        self,
        *,
        runtime: LoopRuntime,
        kernel: Any,
        request_context: Any | None,
        working_messages: list[dict[str, object]],
        tool_contract: Any,
        tool_payload: list[dict[str, Any]],
        tool_resolution_context: Any | None,
        tool_preferences: dict[str, tuple[str, ...]] | None,
        mode_policy: Any,
        plan_mode: bool,
        read_only: bool,
        approvals_pre_granted: bool,
        request_id: str,
        session_id: str | None,
        latest_user_content: str,
        reasoning_effort: str | None,
        prompt_cache_enabled: bool,
        cache_source_key: str,
        system_prompt: Any,
        cache_break_detector: Any | None,
        budget_tracker: Any | None,
        read_snapshot_cache: dict[str, Any],
        tool_statuses: Any,
        initial_thinking_text: str | None,
        initial_outcomes: tuple[Any, ...] = (),
        initial_usage_totals: Any | None = None,
        initial_streamed_event_types: frozenset[str] | set[str] = frozenset(),
        request_messages_hash: str = "",
        initial_change_set_id: str | None = None,
    ) -> None:
        import sidecar.ai.routing.tool_loop as _tl_hub
        from sidecar.ai.routing.iteration_limits import (
            LoopCapScaler,
            has_wind_down_system_message,
            is_sub_agent_request_context,
            turn_tool_call_limit,
        )

        self.runtime = runtime
        self.kernel = kernel
        runtime.ensure_tool_call_budget(turn_tool_call_limit(kernel._config, tool_contract))
        self.request_context = request_context
        self.is_sub_agent_request = is_sub_agent_request_context(request_context)
        # Shared list identity with the caller is load-bearing: chat/chat_resume
        # read the post-loop message count, context-token estimate, and budget
        # messages off the same object, so the loop must append into it rather
        # than rebind. History hygiene therefore lands in place, once, before the
        # first generation -- but only the structural half. The model-facing
        # placeholder backfill stays on a per-iteration copy
        # (build_generation_messages) so "(no content)" never enters live loop
        # state or the approval-plan snapshot that resume replays.
        self.working_messages = working_messages
        self.working_messages[:] = _tl_hub.normalize_history_for_loop(self.working_messages)
        # Mid-turn compaction may summarise the trailing turn-context row away.
        self.turn_context_row: dict[str, Any] | None = None
        self.retained_turn = _tl_hub.retained_rows.retained_turn(
            kernel, request_context, self.working_messages
        )
        self._hold_turn_context_row()
        self.tool_contract = tool_contract
        self.tool_payload = tool_payload
        self.tool_resolution_context = tool_resolution_context
        self.tool_preferences = tool_preferences
        self.mode_policy = mode_policy
        self.plan_mode = plan_mode
        self.read_only = read_only
        self.approvals_pre_granted = approvals_pre_granted
        self.request_id = request_id
        self.session_id = session_id
        self._jenny_change_set_id = str(initial_change_set_id or "").strip()
        self.latest_user_content = latest_user_content
        self.reasoning_effort = reasoning_effort
        self.prompt_cache_enabled = prompt_cache_enabled
        self.cache_source_key = cache_source_key
        self.system_prompt = system_prompt
        self.cache_break_detector = cache_break_detector
        self.budget_tracker = budget_tracker
        self.read_snapshot_cache = read_snapshot_cache
        self.tool_statuses = tool_statuses
        self.request_messages_hash = request_messages_hash

        self.thinking_text: str | None = initial_thinking_text
        self.outcomes: list[Any] = list(initial_outcomes)
        self.usage_totals: Any | None = initial_usage_totals
        self.request_disabled_tools = kernel._request_tool_set(
            tool_preferences,
            "disabled_tools",
        )
        self.streamed_event_types: set[str] = set(initial_streamed_event_types)

        self.loop_start = time.monotonic()
        if runtime.observation_store is not None:
            try:
                runtime.observation_store.ensure_turn(request_id=request_id)
            except Exception:  # noqa: BLE001  # telemetry
                pass

        runtime.provider_cost_expected = (
            str(kernel._config.engine_type or "").strip().lower()
            in _CLOUD_PROVIDER_ENGINE_TYPES
        )
        # BudgetTracker only stops on context exhaustion or consecutive failed
        # low-output turns; it treats duplicate successful reads as progress.
        # Keep syntactic cycle detection enabled even when token_budget is on.
        self.stop_controller = _tl_hub.StopController(
            runtime=runtime,
            wall_clock_deadline=runtime.wall_clock_deadline,
            max_budget_usd=kernel._config.max_budget_usd,
            enable_cycle_detection=True,
            observation_store=runtime.observation_store,
        )

        self.last_tool_calls: tuple[Any, ...] = ()
        self.previous_tool_calls: tuple[Any, ...] = ()
        self.previous_error_output: str | None = None
        self.tool_call_history: tuple[tuple[str, ...], ...] = ()
        self.error_output_history: tuple[str, ...] = ()
        self.outcome_index = len(self.outcomes)
        self.completed_generations = 0
        self.tool_nudge_attempted = False
        self.empty_sanitized_generations = 0
        self.checkpoint_created = False
        self.thinking_budget_checkpoints = 0
        self.consecutive_repetition_recoveries = 0
        self.total_repetition_recoveries = 0
        self.computer_pacing: Any | None = _tl_hub.maybe_seed_computer_pacing_state(
            self.tool_payload,
            self.working_messages,
            kernel._config,
        )
        self.reflexive_retries_used: dict[str, int] = {}
        self.pending_retry_response_format: Any | None = None
        self.post_tool_continuations = 0
        self.post_tool_continuation_mark = 0
        self.sub_agent_report_finalization_requested = False
        self.sub_agent_budget_finalization_requested = False
        self.cycle_hint_attempted = False
        self.cycle_recovery_phase = ""
        self.cycle_recovery_baseline_undeferred: frozenset[str] = frozenset()
        self.degraded_transport_notified = False
        self.tool_budget_exhausted_notified = False
        self.tool_cap_tools_stripped = False
        self.compaction_stalled = False
        self.overflow_recoveries = 0  # overflow compactions this loop (row 183 W1)
        # The provider's prompt count for the last request (tool_loop_compaction).
        self.request_measurement: RequestMeasurement | None = None
        self.compaction_last_ditch_used = False
        self.current_info_context_injected = False
        self.failure_context_outcome_count = 0
        self.failure_context_nudged = False
        self.last_checkpoint_carry: str | None = None
        self.current_tool_signatures: tuple[str, ...] | None = None
        self.seen_tool_signatures: dict[str, None] = {}
        self.repeated_seen_streak = 0
        self.repeated_seen_window: tuple[bool, ...] = ()
        self.exploration_checkpoint_enabled = (
            not self.is_sub_agent_request
            and _tl_hub.exploration_checkpoint.enabled(kernel._config)
        )
        self.exploration_streak = 0
        self.wiki_search_calls = _tl_hub.wikipedia_search_limit.seed_used_count(self.outcomes)
        self.wiki_search_nudged = (
            self.wiki_search_calls >= _tl_hub.wikipedia_search_limit.NUDGE_AFTER
        )
        # The plain message estimate the composer meter shows (tool_loop_compaction).
        self.meter_estimate_tokens = 0
        self.missing_status_counter = _tl_hub.tool_loop_cycle_recovery.MissingStatusCounter()

        self.max_iterations = runtime.max_iterations
        # Approval-resume continuity: iterations are numbered absolutely as
        # ``iteration_base + 1 .. iteration_total`` so a resumed loop never
        # reuses a pre-approval iteration number within the same turn.
        self.iteration_base = max(int(getattr(runtime, "iteration_base", 0) or 0), 0)
        self.iteration_total = self.iteration_base + self.max_iterations
        # A slow local model at the default task cap earns more steps when it
        # reaches the cap (see iteration_limits.LoopCapScaler); None of the gates below change.
        self.loop_cap = LoopCapScaler.for_run(
            kernel._config,
            request_context=request_context,
            iteration_base=self.iteration_base,
            max_iterations=self.max_iterations,
        )
        # Verification-gate carve-out. The gate never spends the model's working
        # budget: when it needs the model to act on a failing verdict it claims an
        # EXTRA iteration here, at most GATE_MAX_RETRIES times per run. The model
        # cannot reach this capacity on its own -- only a gate failure grants it.
        self.gate_iterations_granted = 0
        self.gate_attempts = 0
        # A resumed leg replays this turn's history, which may already carry the row.
        self.wind_down_injected = self.iteration_base > 0 and has_wind_down_system_message(
            _tl_hub.turn_context.current_turn_rows(self.working_messages)
        )
        self.feature_flags = kernel._config.feature_flags or {}

        from sidecar.ai.routing.quota_runtime import initialize_runtime_quota

        self.quota_registry = initialize_runtime_quota(runtime, kernel._config,
            enabled=_tl_hub.is_resource_discipline_enabled(self.feature_flags),
            request_context=request_context)

        # Collaborator-owned per-run slots declared up front so the complete
        # instance shape is visible in one place (auto_checkpoint, nudges,
        # write_progress, mutation_change_set_lifecycle).
        self.restore_point: dict[str, str] | None = None
        self._plan_prose_nudged = False
        self._plan_deadline_nudged = False
        self._plan_gate_next_step = False
        self._promise_nudged = False
        self._propose_nudged = False
        self._write_progress: Any | None = None
        # pending_todos: the stale-checklist reminder and the end-of-turn closeout.
        # A resumed leg seeds the reminder mark at the outcomes it carries.
        self._checklist_reminders_sent = 0
        self._checklist_reminder_mark = len(self.outcomes)
        self._checklist_closeout_done = False
        self._checklist_gate_next = False
        self._checklist_set_aside_reply = ""
        self._checklist_set_aside_mark = 0
        self._jenny_mutation_kernel: Any | None = None
        self._jenny_mutation_attribution: Any | None = None
        self._jenny_mutation_context_token: Any | None = None

        # Publish attribution only after construction can no longer fail.
        _tl_hub.mutation_change_set_lifecycle.bind_run_context(self)

    # -- Main loop --------------------------------------------------------

    def execute(self) -> Any:
        import sidecar.ai.routing.tool_loop as _tl_hub

        _mcl = _tl_hub.mutation_change_set_lifecycle
        try:
            self._run_compact_resumed_leg()
            # A while loop, not `for ... in range(...)`: range() materializes the
            # bound once, so the verification gate's carve-out grant (which raises
            # self.max_iterations mid-run) would silently have no effect. Behaviour is
            # identical to the range form whenever max_iterations does not change.
            _local_iteration = 0
            while _local_iteration < self.max_iterations or self._extend_loop_cap():
                _local_iteration += 1
                iteration = self.iteration_base + _local_iteration
                self._run_begin_iteration(iteration)
                last_error_output = self._run_last_error_output()
                step = self._run_preflight_stop(iteration, last_error_output)
                if step is not _Step.PROCEED:
                    return step
                self._run_prepare_iteration_context(iteration)
                sub_final, tool_payload, response_format, accepted_plan = (
                    self._run_plan_generation(iteration)
                )
                step, result = self._run_generate(sub_final, tool_payload, response_format)
                if step is not _Step.PROCEED:
                    return step
                result = self._run_check_generation(iteration, sub_final, result)
                step = self._run_post_generation_stop(iteration, result, last_error_output)
                if step is _Step.CONTINUE:
                    continue
                if step is not _Step.PROCEED:
                    return step
                step, result = self._run_screen_result(
                    iteration, result, sub_final, accepted_plan
                )
                if step is _Step.CONTINUE:
                    continue
                if step is not _Step.PROCEED:
                    return step
                step = self._run_dispatch_result(result, iteration, last_error_output)
                if step is not _Step.CONTINUE:
                    return step

            return _tl_hub.tool_loop_recovery.max_iterations_summary(self)
        except Exception as error:
            self._run_settle_failed_run(_mcl, error)
            raise
        finally:
            _tl_hub.retained_rows.remember_added_rows(
                self.kernel, self.retained_turn, self.working_messages
            )
            _mcl.release_run_context(self)
