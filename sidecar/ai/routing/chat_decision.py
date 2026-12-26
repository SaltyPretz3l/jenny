"""Chat-decision orchestration extracted from router.py.

Contains ``build_chat_decision`` (the main entry point for a full chat turn)
and its helper ``_build_chat_decision``.  Both operate on an AgentKernel
instance passed as *kernel*. The context-budget preflight and pre-generation
compaction live in ``chat_decision_preflight``.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from dataclasses import replace
from typing import Any

from sidecar.ai import config_models as _config_models
from sidecar.ai.context import history_reframe as _history_reframe
from sidecar.ai.context import messages as _context_messages
from sidecar.ai.context import runtime_overlays as _runtime_overlays
from sidecar.ai.context.prompt_cache import resolve_current_date
from sidecar.ai.routing import chat_decision_phases as _phases
from sidecar.ai.routing import loop_events as _loop_events
from sidecar.ai.routing import system_messages as _system_messages
from sidecar.ai.routing import turn_prompt as _turn_prompt
from sidecar.ai.routing.chat_decision_preflight import (
    _BudgetPreflightContext,
    _BudgetPreflightResult,
    _prepare_context_budget,
)
from sidecar.protocol import CHAT_THINKING_KIND_STATUS
from sidecar.runtime.approval_plan import build_message_history_hash
from sidecar.runtime.chat_decision_support import (
    FEATURE_PROMPT_CACHE,
    BudgetTracker,
    GenerationUsage,
    LearnedLesson,
    LoopRuntime,
    StructuredSystemPrompt,
    ToolResolutionContext,
    budget_meter_fields,
    estimate_messages_tokens,
    is_feature_flag_enabled,
    policy_for_mode,
    resolve_request_tool_contract,
    run_tool_loop,
)
from sidecar.runtime.chat_models import ChatRequestContext

logger = logging.getLogger(__name__)

# Hub names: ``chat_decision_phases`` reads these through this module at call time.
uses_minimal_system_prompt = _config_models.uses_minimal_system_prompt
reframe_tool_history_messages = _history_reframe.reframe_tool_history_messages
compact_semantic_messages_with_report = _context_messages.compact_semantic_messages_with_report
build_context_block_system_messages = _context_messages.build_context_block_system_messages
resolve_personality_rendered = _context_messages.resolve_personality_rendered
RuntimeOverlayLogContext = _runtime_overlays.RuntimeOverlayLogContext
build_prompt_memory_recall_system_message = (
    _runtime_overlays.build_prompt_memory_recall_system_message
)
append_repository_delta_runtime_system_message = (
    _runtime_overlays.append_repository_delta_runtime_system_message
)
append_interrupted_turn_receipts_runtime_system_message = (
    _runtime_overlays.append_interrupted_turn_receipts_runtime_system_message
)
ContextCompactionStartedEvent = _loop_events.ContextCompactionStartedEvent
ContextCompactedEvent = _loop_events.ContextCompactedEvent
build_leading_runtime_overlays = _system_messages.build_leading_runtime_overlays
build_request_system_messages = _system_messages.build_request_system_messages
split_context_blocks = _system_messages.split_context_blocks
TurnPromptInput = _turn_prompt.TurnPromptInput
build_system_prompt_for_statuses = _turn_prompt.build_system_prompt_for_statuses
build_turn_context_row_for_statuses = _turn_prompt.build_turn_context_row_for_statuses
count_full_tool_schemas = _turn_prompt.count_full_tool_schemas


def _build_chat_decision(
    kernel: Any,
    *,
    working_messages: list[dict[str, object]],
    thinking_text: str | None,
    response_text: str,
    approval_request: Any | None,
    tool_results: tuple[Any, ...],
    approval_plan: Any | None = None,
    thinking_kind: str = CHAT_THINKING_KIND_STATUS,
    persist_thinking: bool = False,
    usage: GenerationUsage | None = None,
    message_count: int | None = None,
    tool_schema_count: int | None = None,
    streamed_event_types: frozenset[str] | None = None,
    completion_source: str = "model",
    resumable_stop: str | None = None,
    turn_boundary: Any | None = None,
    terminal_error_code: str | None = None,
    terminal_subcode: str | None = None,
    terminal_error_retryable: bool = False,
    budget_tracker: BudgetTracker | None = None,
) -> Any:
    from sidecar.ai.routing import router as _router

    return _router.ChatDecision(
        thinking_text=thinking_text,
        thinking_kind=thinking_kind,
        persist_thinking=persist_thinking,
        response_text=response_text,
        approval_request=approval_request,
        approval_plan=approval_plan,
        tool_results=tool_results,
        usage=usage,
        context_tokens_estimate=(
            estimate_messages_tokens(working_messages, budget_tracker.backend)
            if budget_tracker is not None and budget_tracker.backend is not None
            else kernel._context_tokens_estimate(working_messages)
        ),
        message_count=message_count if message_count is not None else len(working_messages),
        tool_schema_count=tool_schema_count,
        streamed_event_types=streamed_event_types or frozenset(),
        completion_source=str(completion_source or "model"),
        resumable_stop=str(resumable_stop or "").strip() or None,
        turn_boundary=turn_boundary,
        terminal_error_code=str(terminal_error_code or "").strip() or None,
        terminal_subcode=str(terminal_subcode or "").strip() or None,
        terminal_error_retryable=bool(terminal_error_retryable),
        context_calibration=getattr(budget_tracker, "calibration_reading", None),
        **budget_meter_fields(budget_tracker),
    )


def _build_runtime_overlay_messages(
    kernel: Any,
    request_context: ChatRequestContext,
    *,
    tool_payload: list[dict[str, Any]],
    latest_user_content: str,
    request_id: str,
    session_id: str | None,
) -> list[str]:
    runtime_system_messages = build_leading_runtime_overlays(
        kernel,
        request_context,
        tool_payload=tool_payload,
        request_id=request_id,
        session_id=session_id,
        log_logger=logger,
        component="ai.router",
    )
    memory_message = build_prompt_memory_recall_system_message(
        context_builder=kernel._context_builder,
        memory_store=getattr(kernel, "_memory_store", None),
        latest_user_content=latest_user_content,
        memory_policy=getattr(request_context, "memory_policy", None), session_id=session_id,
        log_context=RuntimeOverlayLogContext(
            logger=logger,
            component="ai.router",
            event="ai.router.memory_prompt_recall_failed",
            request_id=request_id,
            session_id=session_id,
        ),
    )
    if memory_message:
        runtime_system_messages.append(memory_message)
    # Repo-delta orientation overlay: depth-0 turns only (a per-session repo
    # signal would be noise repeated for every sub-agent), and only when a
    # session_id is present. Fail-closed inside the helper.
    if session_id and int(getattr(request_context, "agent_depth", 0) or 0) == 0:
        append_repository_delta_runtime_system_message(
            runtime_system_messages,
            config=kernel._config,
            context_builder=kernel._context_builder,
            execution_context=request_context.execution_context, session_id=session_id,
            log_context=RuntimeOverlayLogContext(
                logger=logger,
                component="ai.router",
                event="ai.router.repository_delta_overlay_failed",
                request_id=request_id,
                session_id=session_id,
            ),
        )
        # Interrupted-turn receipts overlay: depth-0 turns only (a per-session
        # resume signal). Electron only forwards receipts for a hard-interrupted
        # prior turn -- None on every clean or approval-paused turn -- so the
        # helper returns before rendering on the common path. Dead-generation
        # ledger pendings surface even when Electron journaled nothing. Fail-closed.
        append_interrupted_turn_receipts_runtime_system_message(
            runtime_system_messages,
            config=kernel._config,
            receipts=getattr(request_context, "interrupted_turn_receipts", None),
            log_context=RuntimeOverlayLogContext(
                logger=logger,
                component="ai.router",
                event="ai.router.interrupted_turn_receipts_overlay_failed",
                request_id=request_id,
                session_id=session_id,
            ),
            mcp_client=kernel._mcp_client,
        )
    return runtime_system_messages


def _resolve_request_context(
    kernel: Any,
    *,
    request_context: ChatRequestContext | None,
    request_id: str,
    session_id: str | None,
    mode: str,
    approvals_pre_granted: bool,
    reasoning_effort: str | None,
    session_start_date: str | None,
    plan_mode: bool,
    tool_preferences: dict[str, tuple[str, ...]] | None,
    canonical_session_messages: list[dict[str, object]] | None,
) -> tuple[ChatRequestContext, str]:
    """Return the request context (built from loose arguments if absent) and its pinned date."""
    if request_context is None:
        from sidecar.ai.routing import tool_quotas as _tool_quotas

        request_context = ChatRequestContext(
            request_id=request_id,
            trace_id=None,
            session_id=session_id,
            mode=mode,
            approvals_pre_granted=approvals_pre_granted,
            reasoning_effort=reasoning_effort,
            session_start_date=session_start_date,
            plan_mode=plan_mode,
            read_only=plan_mode,
            tool_preferences=tool_preferences,
            workspace_root_present=kernel._tool_has_workspace(),
            session_tool_call_count=_tool_quotas.count_session_tool_results(
                canonical_session_messages
            ),
        )
    pinned_current_date = str(request_context.current_date or "").strip()
    if not pinned_current_date:
        pinned_current_date = resolve_current_date()
        request_context = replace(request_context, current_date=pinned_current_date)
    return request_context, pinned_current_date


def _make_budget_initializer(
    kernel: Any,
    *,
    request_context: ChatRequestContext,
    feature_flags: dict[str, Any],
    tool_payload: list[dict[str, Any]],
    prompt_cache_enabled: bool,
    system_prompt_text: str,
    system_prompt: Any,
    runtime: LoopRuntime | None,
    cache_break_detector: Any,
    cache_source_key: Any,
    input_complete: bool,
    working_messages: list[dict[str, object]],
    runtime_system_messages: list[str],
) -> Callable[[], _BudgetPreflightResult]:
    """Return the context-budget preflight as a callable, so a resumed turn can defer it."""
    budget_context = _BudgetPreflightContext(
        kernel=kernel, feature_flags=feature_flags, tool_payload=tool_payload,
        prompt_cache_enabled=prompt_cache_enabled, request_id=request_context.request_id,
        session_id=request_context.session_id, system_prompt_text=system_prompt_text,
        runtime=runtime, cache_break_detector=cache_break_detector,
        cache_source_key=cache_source_key,
        reasoning_effort=request_context.reasoning_effort, input_complete=input_complete,
        context_calibration=getattr(request_context, "context_calibration", None),
        system_prompt=system_prompt,
    )

    def _initialize_deferred_budget() -> _BudgetPreflightResult:
        return _prepare_context_budget(
            budget_context, working_messages=working_messages,
            runtime_system_messages=runtime_system_messages,
            vision_token_surcharge=request_context.vision_token_surcharge,
        )

    return _initialize_deferred_budget


def _run_turn_loop(
    kernel: Any,
    *,
    effective_runtime: LoopRuntime,
    continuation_resume: Any,
    initialize_budget: Callable[[], _BudgetPreflightResult] | None,
    request_context: ChatRequestContext,
    working_messages: list[dict[str, object]],
    tool_contract: Any,
    tool_payload: list[dict[str, Any]],
    tool_resolution_context: ToolResolutionContext | None,
    mode_policy: Any,
    latest_user_content: str,
    prompt_cache_enabled: bool,
    cache_source_key: Any,
    system_prompt: str | StructuredSystemPrompt,
    cache_break_detector: Any,
    budget_tracker: BudgetTracker | None,
    read_snapshot_cache: Any,
    tool_statuses: tuple[Any, ...],
    messages: list[dict[str, object]],
) -> Any:
    """Run the tool loop (or the deferred-budget continuation resume) and return its result."""
    loop_runner = run_tool_loop if not callable(continuation_resume) else (
        lambda **kwargs: continuation_resume(
            deferred_budget_initializer=initialize_budget, **kwargs
        )
    )
    return loop_runner(
        runtime=effective_runtime,
        kernel=kernel,
        request_context=request_context,
        working_messages=working_messages,
        tool_contract=tool_contract,
        tool_payload=tool_payload,
        tool_resolution_context=tool_resolution_context,
        tool_preferences=request_context.tool_preferences,
        mode_policy=mode_policy,
        plan_mode=request_context.plan_mode,
        read_only=request_context.read_only,
        approvals_pre_granted=request_context.approvals_pre_granted,
        request_id=request_context.request_id,
        session_id=request_context.session_id,
        latest_user_content=latest_user_content,
        reasoning_effort=request_context.reasoning_effort,
        prompt_cache_enabled=prompt_cache_enabled,
        cache_source_key=cache_source_key,
        system_prompt=system_prompt,
        cache_break_detector=cache_break_detector,
        budget_tracker=budget_tracker,
        read_snapshot_cache=read_snapshot_cache,
        tool_statuses=tool_statuses,
        initial_thinking_text="Assembling semantic context and evaluating tool opportunities.",
        request_messages_hash=build_message_history_hash(messages),
    )


def build_chat_decision(
    kernel: Any,
    *,
    request_context: ChatRequestContext | None = None,
    request_id: str,
    messages: list[dict[str, object]],
    latest_user_content: str,
    mode: str,
    approvals_pre_granted: bool,
    session_id: str | None = None,
    learned_lessons: list[LearnedLesson] | None = None,
    reasoning_effort: str | None = None,
    session_start_date: str | None = None,
    canonical_session_messages: list[dict[str, object]] | None = None,
    runtime: LoopRuntime | None = None,
    plan_mode: bool = False,
    tool_preferences: dict[str, tuple[str, ...]] | None = None,
) -> Any:
    request_context, pinned_current_date = _resolve_request_context(
        kernel, request_context=request_context, request_id=request_id, session_id=session_id,
        mode=mode, approvals_pre_granted=approvals_pre_granted,
        reasoning_effort=reasoning_effort, session_start_date=session_start_date,
        plan_mode=plan_mode, tool_preferences=tool_preferences,
        canonical_session_messages=canonical_session_messages,
    )
    request_id = request_context.request_id
    from sidecar.ai.context import retained_rows as _retained_rows  # loads with the first turn

    session_id = request_context.session_id
    mode_policy = policy_for_mode(request_context.mode)
    model_messages, tool_trim_mark = _phases._apply_cold_tool_trim(
        kernel, request_context=request_context, messages=messages
    )
    semantic_admission = _phases._admit_semantic_history(
        kernel, request_context=request_context, messages=model_messages, runtime=runtime
    )
    semantic_history = _retained_rows.replay_added_rows(
        kernel, request_context, semantic_admission.messages
    )
    feature_flags = kernel._config.feature_flags or {}
    prompt_cache_enabled = is_feature_flag_enabled(feature_flags, FEATURE_PROMPT_CACHE)
    tool_search_enabled = _phases._is_tool_search_enabled(kernel, feature_flags)
    tool_contract, tool_resolution_context = resolve_request_tool_contract(
        kernel, request_context=request_context, tool_search_enabled=tool_search_enabled,
        history=canonical_session_messages or messages,
    )
    tool_payload = list(tool_contract.prompt_schemas)
    tool_statuses = tool_contract.status_entries
    context_block_messages, trailing_context_blocks, personality_rendered = (
        _phases._build_context_messages(
            kernel, request_context=request_context, tool_statuses=tuple(tool_statuses)
        )
    )
    runtime_system_messages = _build_runtime_overlay_messages(
        kernel, request_context, tool_payload=tool_payload,
        latest_user_content=latest_user_content, request_id=request_id, session_id=session_id,
    )
    turn_prompt_input = TurnPromptInput.from_kernel(
        kernel, request_context=request_context, learned_lessons=learned_lessons,
        prompt_cache_enabled=prompt_cache_enabled, pinned_current_date=pinned_current_date,
        latest_user_content=latest_user_content,
        trailing_context_blocks=trailing_context_blocks,
    )
    _phases._log_turn_tooling(
        kernel, request_context=request_context, tool_statuses=tool_statuses,
        latest_user_content=latest_user_content,
    )
    system_prompt = build_system_prompt_for_statuses(turn_prompt_input, tool_statuses)
    system_prompt_text = str(system_prompt)

    working_messages = build_request_system_messages(
        kernel,
        base_system_prompt=system_prompt_text,
        tool_statuses=tuple(tool_statuses),
        runtime_system_messages=runtime_system_messages,
        personality_rendered=personality_rendered,
        is_sub_agent=_turn_prompt.is_sub_agent_surface(request_context),
        skill_invocation=request_context.skill_invocation,
        context_block_messages=context_block_messages,
        history=semantic_history,
        turn_context_row=build_turn_context_row_for_statuses(turn_prompt_input, tool_statuses),
        execution_context=request_context.execution_context,
        latest_user_content=latest_user_content,
    )
    read_snapshot_cache = kernel._rebuild_read_snapshot_cache(
        canonical_session_messages,
        execution_context=getattr(request_context, "execution_context", None),
    )
    cache_break_detector = kernel._cache_break_detector if prompt_cache_enabled else None
    cache_source_key = kernel._cache_source_key(
        request_id=request_id, session_id=session_id, request_context=request_context
    )

    # -- Budget check (feature-flag gated) ---------------------------------
    continuation_resume = getattr(runtime, "continuation_resume", None)
    initialize_budget = _make_budget_initializer(
        kernel, request_context=request_context, feature_flags=feature_flags,
        tool_payload=tool_payload, prompt_cache_enabled=prompt_cache_enabled,
        system_prompt_text=system_prompt_text, system_prompt=system_prompt, runtime=runtime,
        cache_break_detector=cache_break_detector, cache_source_key=cache_source_key,
        input_complete=semantic_admission.input_complete,
        working_messages=working_messages,
        runtime_system_messages=runtime_system_messages,
    )
    # Only a continuation resume calls the initializer later. Otherwise it runs once here and is
    # dropped, so the pre-budget history it holds (which compaction may just have replaced) is not
    # kept alive through the tool loop.
    deferred_initializer: Callable[[], _BudgetPreflightResult] | None = None
    if callable(continuation_resume):
        budget_result = _BudgetPreflightResult(working_messages, None)
        deferred_initializer = initialize_budget
    else:
        budget_result = initialize_budget()
    del initialize_budget
    working_messages = budget_result.working_messages
    budget_tracker = budget_result.budget_tracker
    if budget_result.terminal_decision is not None:
        return budget_result.terminal_decision

    effective_runtime = _phases._resolve_loop_runtime(
        kernel, runtime=runtime, request_context=request_context,
        canonical_session_messages=canonical_session_messages, messages=messages,
    )
    loop_result = _run_turn_loop(
        kernel, effective_runtime=effective_runtime, continuation_resume=continuation_resume,
        initialize_budget=deferred_initializer, request_context=request_context,
        working_messages=working_messages, tool_contract=tool_contract,
        tool_payload=tool_payload, tool_resolution_context=tool_resolution_context,
        mode_policy=mode_policy, latest_user_content=latest_user_content,
        prompt_cache_enabled=prompt_cache_enabled, cache_source_key=cache_source_key,
        system_prompt=system_prompt, cache_break_detector=cache_break_detector,
        budget_tracker=budget_tracker, read_snapshot_cache=read_snapshot_cache,
        tool_statuses=tool_statuses, messages=messages,
    )
    decision = _phases._decision_from_loop_result(
        kernel, loop_result=loop_result, working_messages=working_messages,
        tool_payload=tool_payload, budget_tracker=budget_tracker,
    )
    # "" is reported too: it tells Electron the stored mark names no row any more.
    if tool_trim_mark is None:
        return decision
    return replace(decision, tool_trim_mark=tool_trim_mark)
