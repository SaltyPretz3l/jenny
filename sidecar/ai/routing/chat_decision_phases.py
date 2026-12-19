"""Phases of ``build_chat_decision`` that carry no patched seam of their own.

``chat_decision.build_chat_decision`` is a short sequence of named phases. The
phases that read a name tests patch on ``chat_decision`` (the current date, the
tool-search deferral set, the context-budget preflight, the tool loop) stay in
that module. The rest live here and read every ``chat_decision`` module name
through ``_cd_hub`` at call time, so a patch on ``chat_decision`` still lands
and this module adds no import edge to that module's fan-out beyond itself.
"""

from __future__ import annotations

import logging
import time
from typing import TYPE_CHECKING, Any

import sidecar.ai.routing.chat_decision as _cd_hub
from sidecar.runtime.chat_decision_support import (
    FEATURE_TOOL_SEARCH,
    BudgetTracker,
    LoopRuntime,
    apply_request_tool_trim,
    build_recall_history,
    is_feature_flag_enabled,
)
from sidecar.runtime.chat_models import ChatRequestContext
from sidecar.runtime.diagnostics import log_event

if TYPE_CHECKING:
    from sidecar.ai.context.messages import SemanticAdmissionResult


def _apply_cold_tool_trim(
    kernel: Any,
    *,
    request_context: ChatRequestContext,
    messages: list[dict[str, object]],
) -> tuple[list[dict[str, object]], str | None]:
    """The request's history with old tool output stubbed through the mark (row 230 O4).

    Returns new rows for the model and the mark in effect, which ``chat.done`` echoes in its
    usage block for Electron to keep. The caller's ``messages`` are left whole: they feed the
    recall index, so ``recall_tool_output`` still reads the originals.
    """
    return apply_request_tool_trim(  # type: ignore[return-value]
        messages,  # type: ignore[arg-type]
        request=request_context,
        engine=kernel._engine,
        feature_flags=kernel._config.feature_flags,
    )


def _admit_semantic_history(
    kernel: Any,
    *,
    request_context: ChatRequestContext,
    messages: list[dict[str, object]],
    runtime: LoopRuntime | None,
) -> SemanticAdmissionResult:
    """Prepare tool history and admit it under the semantic ceiling, reporting any narrowing."""
    # Tool-history preparation runs BEFORE admission so byte/token budgeting
    # counts the same representation the model will receive (flag on: framed;
    # flag off: pre-W1 bytes with the W1 wire fields stripped).
    semantic_admission = _cd_hub.compact_semantic_messages_with_report(
        _cd_hub.reframe_tool_history_messages(messages, config=kernel._config)
        if isinstance(messages, list)
        else messages
    )
    if not semantic_admission.input_complete:
        log_event(
            _cd_hub.logger,
            logging.WARNING,
            component="ai.router",
            event="ai.router.semantic_history_narrowed",
            message="Semantic history exceeded the bounded admission ceiling.",
            status="degraded",
            data={
                "reason_code": "semantic_history_limit",
                "dropped_messages": semantic_admission.dropped_messages,
                "dropped_bytes": semantic_admission.dropped_bytes,
            },
            request_id=request_context.request_id,
            session_id=request_context.session_id,
        )
        if runtime is not None:
            runtime.emit_safe(
                _cd_hub.ContextCompactedEvent(
                    strategy="narrowed",
                    tokens_before=0,
                    tokens_after=0,
                    summary_status="not_created",
                    reason_code="semantic_history_limit",
                    input_complete=False,
                    dropped_messages=semantic_admission.dropped_messages,
                    dropped_bytes=semantic_admission.dropped_bytes,
                )
            )
    return semantic_admission


def _is_tool_search_enabled(kernel: Any, feature_flags: dict[str, Any]) -> bool:
    """Tool search needs tools on, an engine that can call them, and the feature flag."""
    return (
        kernel._config.tools_enabled
        and (
            kernel._engine_supports_tool_calling() or kernel._engine_supports_inband_tool_calling()
        )
        and is_feature_flag_enabled(feature_flags, FEATURE_TOOL_SEARCH)
    )


def _build_context_messages(
    kernel: Any,
    *,
    request_context: ChatRequestContext,
    tool_statuses: tuple[Any, ...] = (),
) -> tuple[list[dict[str, object]], tuple[Any, ...], bool]:
    """Render typed context blocks as system rows: (rows, trailing blocks, personality rendered)."""
    raw_blocks = _cd_hub._system_messages.filter_redundant_codebase_blocks(
        getattr(request_context, "context_blocks", ()),
        tool_statuses,
    )
    # With trailing turn context on, only LEADING_CONTEXT_BLOCK_KINDS stay leading.
    context_blocks, trailing_context_blocks = _cd_hub.split_context_blocks(
        kernel._config, raw_blocks
    )
    is_sub_agent = _cd_hub._turn_prompt.is_sub_agent_surface(request_context)
    include_personality_block = (
        not _cd_hub.uses_minimal_system_prompt(kernel._config) and not is_sub_agent
    )
    # Structural, not textual: the personality row is rendered EITHER from the
    # typed context block below OR by the runtime overlay builder, never both.
    # `resolve_personality_rendered` is the one expression; an approval plan
    # frozen on this turn records its answer for the resume path.
    personality_rendered = (
        False
        if is_sub_agent
        else _cd_hub.resolve_personality_rendered(kernel._config, context_blocks)
    )
    # `## Always-on memories` follows the personality row (else leads the typed rows).
    context_block_messages = _cd_hub._system_messages.with_always_on_message(
        kernel, request_context, _cd_hub.build_context_block_system_messages(
            context_blocks, include_personality=include_personality_block,
            agent_name=getattr(kernel._config, "assistant_name", None),
            ui_language=getattr(kernel._config, "ui_language", "en")))
    return context_block_messages, trailing_context_blocks, personality_rendered


def _log_turn_tooling(
    kernel: Any,
    *,
    request_context: ChatRequestContext,
    tool_statuses: tuple[Any, ...],
    latest_user_content: str,
) -> None:
    """Log the request's tool preferences and the final tool contract."""
    kernel._log_request_tool_preferences(
        request_id=request_context.request_id,
        session_id=request_context.session_id,
        tool_preferences=request_context.tool_preferences,
    )
    kernel._log_tool_contract(
        request_id=request_context.request_id,
        tool_statuses=tool_statuses,
        latest_user_content=latest_user_content,
    )


def _resolve_loop_runtime(
    kernel: Any,
    *,
    runtime: LoopRuntime | None,
    request_context: ChatRequestContext,
    canonical_session_messages: list[dict[str, object]] | None,
    messages: list[dict[str, object]],
) -> LoopRuntime:
    """Return the caller's loop runtime, or one built from the config limits, with recall set."""
    from sidecar.ai.routing import iteration_limits as _iteration_limits

    effective_runtime = runtime or LoopRuntime(
        request_id=request_context.request_id,
        max_iterations=_iteration_limits.max_iterations_for_agent_surface(
            kernel._config,
            mode=request_context.mode,
            agent_surface=getattr(request_context, "agent_surface", "main"),
        ),
        wall_clock_deadline=(
            (time.monotonic() + _wall_s)
            if (_wall_s := _iteration_limits.effective_max_loop_wall_seconds(kernel._config)) > 0
            else None
        ),
        chunk_inactivity_seconds=_iteration_limits.effective_chunk_inactivity_seconds(
            kernel._config
        ),
        model_load_grace_seconds=kernel._config.model_load_grace_seconds,
        observation_store=getattr(kernel._engine, "_tool_observation_store", None),
        request_context=request_context,
    )
    effective_runtime.recall_history = build_recall_history(canonical_session_messages, messages)
    return effective_runtime


def _decision_from_loop_result(
    kernel: Any,
    *,
    loop_result: Any,
    working_messages: list[dict[str, object]],
    tool_payload: list[dict[str, Any]],
    budget_tracker: BudgetTracker | None,
) -> Any:
    """Assemble the ChatDecision from the tool loop's result."""
    return _cd_hub._build_chat_decision(
        kernel,
        working_messages=working_messages,
        thinking_text=loop_result.thinking_text,
        thinking_kind=loop_result.thinking_kind,
        persist_thinking=loop_result.persist_thinking,
        response_text=loop_result.response_text,
        approval_request=loop_result.approval_request,
        approval_plan=loop_result.approval_plan,
        tool_results=tuple(loop_result.outcomes),
        usage=loop_result.usage_totals,
        tool_schema_count=len(tool_payload),
        streamed_event_types=frozenset(loop_result.streamed_event_types),
        completion_source=str(getattr(loop_result, "completion_source", "model") or "model"),
        resumable_stop=getattr(loop_result, "resumable_stop", None),
        turn_boundary=getattr(loop_result, "turn_boundary", None),
        terminal_error_code=getattr(loop_result, "terminal_error_code", None),
        terminal_subcode=getattr(loop_result, "terminal_subcode", None),
        terminal_error_retryable=bool(getattr(loop_result, "terminal_error_retryable", False)),
        budget_tracker=budget_tracker,
    )
