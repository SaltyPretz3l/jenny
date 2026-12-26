"""Read-only next-send estimate using the request's prompt and tool owners.

No generation, recall, compaction, tool execution or transcript mutation. Dynamic
retrieval is intentionally excluded and disclosed as an estimate limitation.
"""

from __future__ import annotations

from dataclasses import replace
from typing import Any

from sidecar.ai.context.context_count import (
    ScaledTokenizerBackend,
    normalize_context_calibration,
    resolve_token_scale,
)
from sidecar.ai.context.history_reframe import reframe_tool_history_messages
from sidecar.ai.context.messages import (
    compact_semantic_messages_with_report,
    resolve_personality_rendered,
)
from sidecar.ai.context.preview_breakdown import (
    attribute_prompt_rows,
    breakdown_detail_or_none,
    preview_context_rows,
)
from sidecar.ai.context.retained_rows import preview_added_rows
from sidecar.ai.context.token_budget import (
    CharEstimationBackend,
    apply_budget_check,
    estimate_messages_tokens,
    estimate_tool_schema_tokens,
    resolve_auto_compact_ratio,
    resolve_context_window_hint,
)
from sidecar.ai.feature_flags import (
    FEATURE_CONTEXT_COMPACTION,
    FEATURE_PROMPT_CACHE,
    FEATURE_TOKEN_BUDGET,
    FEATURE_TOOL_SEARCH,
    is_feature_flag_enabled,
)
from sidecar.ai.routing.system_messages import (
    build_leading_runtime_overlays,
    build_request_system_messages,
    filter_redundant_codebase_blocks,
)
from sidecar.ai.routing.turn_prompt import (
    TurnPromptInput,
    build_system_prompt_for_statuses,
    build_turn_context_row_for_statuses,
    count_full_tool_schemas,
    is_sub_agent_surface,
)
from sidecar.ai.routing.vision_turn import image_token_limit
from sidecar.runtime.chat_decision_support import (
    apply_request_tool_trim,
    resolve_request_tool_contract,
)
from sidecar.runtime.chat_models import ChatRequestContext


def _compact_at_tokens(  # noqa: PLR0913 - keyword-only scale inputs.
    kernel: Any,
    request: ChatRequestContext,
    tool_payload: list[Any],
    tool_tokens: int,
    capacity: int | None,
    *,
    token_scale: float | None = None,
    scale_source: str = "estimate",
) -> tuple[int, str] | None:
    """New-turn auto-compact point in whole-prompt units and its reason, or ``None``.

    The reason names the term of the trigger formula that binds (``setting``, ``cost_cap``,
    ``reply_reserve``; row 230 C9). A new turn compacts when system rows plus history reach
    the new-turn threshold of the budget built below (row 230 O1), the same way
    ``chat_decision`` builds it; that threshold already sets the tool schemas aside, so
    adding them back puts it in the same units as ``used_tokens``. ``token_scale`` carries
    the same count source the send resolves, so the point is in the units of ``used_tokens``.
    """
    config = kernel._config
    flags = config.feature_flags or {}
    if not capacity or not (
        is_feature_flag_enabled(flags, FEATURE_TOKEN_BUDGET)
        and is_feature_flag_enabled(flags, FEATURE_CONTEXT_COMPACTION)
    ):
        return None
    num_tools = count_full_tool_schemas(tool_payload) if config.tools_enabled else 0
    try:
        _messages, budget, _tracker = apply_budget_check(
            [],
            config,
            kernel._engine,
            num_tools=num_tools,
            reasoning_effort=request.reasoning_effort,
            tool_payload=tool_payload,
            token_scale=token_scale,
            scale_source=scale_source,
        )
    # Engine metadata reads feed the budget; the estimate degrades, never fails.
    except (ArithmeticError, OSError, TypeError, ValueError):
        return None
    threshold = budget.new_turn_threshold(num_tools) if budget is not None else 0
    if threshold <= 0 or budget is None:
        return None
    return min(threshold + tool_tokens, capacity), budget.trigger_reason()


def preview_context(
    kernel: Any,
    request: ChatRequestContext,
    history: list[dict[str, Any]],
    *,
    context_calibration: Any = None,
    canonical_session_messages: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    config = kernel._config
    # The send reads tool_search loads from the canonical rows and falls back to the provider
    # rows only when there are none (``canonical_session_messages or messages``); the provider
    # rows carry no tool_result metadata, so a load is invisible in them (row 242).
    canonical_history = canonical_session_messages or history
    # Row 230: count the stored cold-trim mark like the send does; the preview never moves it.
    history, _mark = apply_request_tool_trim(
        history, request=request, engine=kernel._engine,
        feature_flags=config.feature_flags, move=False,
    )
    history = compact_semantic_messages_with_report(
        reframe_tool_history_messages(history, config=config)
    ).messages
    # A local engine is sent earlier turns' rows again, up to 25k tokens: the ring counts them.
    history = preview_added_rows(kernel, request, history)
    inner_backend = kernel._tokenizer_backend() or CharEstimationBackend()
    flags = config.feature_flags or {}
    search = bool(
        config.tools_enabled
        and is_feature_flag_enabled(flags, FEATURE_TOOL_SEARCH)
        and (
            kernel._engine_supports_tool_calling() or kernel._engine_supports_inband_tool_calling()
        )
    )
    # The window the request budget is built from (the configured num_ctx clamp,
    # not the native window); tool deferral keeps the send's own window read.
    capacity = resolve_context_window_hint(kernel._engine, config)
    # The same count source the send resolves, so the composer's next-send figure
    # and its compaction point share units. No exact round trip on a preview.
    token_scale, scale_source = resolve_token_scale(
        engine=kernel._engine,
        config=config,
        messages=[],
        tool_payload=(),
        inner_backend=inner_backend,
        calibration=normalize_context_calibration(context_calibration),
        raw_window=capacity or 0,
        allow_exact=False,
    )
    backend = (
        ScaledTokenizerBackend(inner_backend, token_scale)
        if token_scale is not None
        else inner_backend
    )
    # The send's own helper, so the list shown is the list the request sends (row 242).
    contract, resolution = resolve_request_tool_contract(
        kernel, request_context=request, tool_search_enabled=search, history=canonical_history
    )
    tool_statuses = contract.status_entries
    is_sub_agent = is_sub_agent_surface(request)
    personality_rendered = (
        False if is_sub_agent else resolve_personality_rendered(config, request.context_blocks)
    )
    filtered_context_blocks = filter_redundant_codebase_blocks(
        request.context_blocks, tool_statuses
    )
    # Jenny's always-on memories are placed as a send would place them, never admitted.
    blocks, trailing_blocks, always_on = preview_context_rows(
        kernel,
        request,
        include_personality=personality_rendered,
        context_blocks=filtered_context_blocks,
    )
    tool_payload = list(contract.prompt_schemas)
    overlays = build_leading_runtime_overlays(
        kernel,
        request,
        tool_payload=tool_payload,
        request_id=request.request_id,
        session_id=None,
        component="ai.context.preview",
    )
    context = TurnPromptInput.from_kernel(
        kernel,
        request_context=request,
        learned_lessons=[],
        prompt_cache_enabled=is_feature_flag_enabled(flags, FEATURE_PROMPT_CACHE),
        pinned_current_date=request.current_date or "",
        latest_user_content="",
        trailing_context_blocks=trailing_blocks,
    )
    prompt = build_system_prompt_for_statuses(context, tool_statuses)
    messages = build_request_system_messages(
        kernel,
        base_system_prompt=str(prompt),
        tool_statuses=tool_statuses,
        context_block_messages=blocks,
        # Attribute prompt rows separately. Canonical placement copies history
        # dictionaries; identity cannot distinguish those copies from overlays.
        # The token counter is additive, so placement does not affect the sum.
        history=(),
        runtime_system_messages=overlays,
        personality_rendered=personality_rendered,
        is_sub_agent=is_sub_agent,
        turn_context_row=build_turn_context_row_for_statuses(context, tool_statuses),
        execution_context=request.execution_context,
    )
    counts = {
        key: 0 for key in ("messages", "system_prompt", "tools", "instructions", "skills", "other")
    }
    counts["messages"] = estimate_messages_tokens(history, backend)
    counts["tools"] = estimate_tool_schema_tokens(tool_payload, backend)
    # The runtime drops section metadata when prompt caching is disabled.
    # Reuse the builder's structured projection solely to attribute counts;
    # the counted request above still uses the actual cache configuration.
    attributed = (
        prompt
        if hasattr(prompt, "sections")
        else build_system_prompt_for_statuses(
            replace(context, prompt_cache_enabled=True), tool_statuses
        )
    )
    instruction_sections, memory_tokens, skill_rows = attribute_prompt_rows(
        counts, attributed, messages, backend
    )
    total = estimate_messages_tokens(messages, backend) + counts["messages"] + counts["tools"]
    # Framing, cache boundaries and inter-section separators belong to the prompt.
    counts["system_prompt"] += total - sum(counts.values())
    compact_point = _compact_at_tokens(
        kernel,
        request,
        tool_payload,
        counts["tools"],
        capacity,
        token_scale=token_scale,
        scale_source=scale_source,
    )
    compact_at, compact_reason = compact_point if compact_point is not None else (None, None)
    return {
        "status": "estimated",
        "measurement": "estimated",
        "scope": "next_send",
        "used_tokens": total,
        "capacity_tokens": capacity,
        "available_tokens": max(0, capacity - total) if capacity else None,
        "compact_at_tokens": compact_at,
        "compact_at_reason": compact_reason,
        # Window space held back above the compaction point.
        "reserve_tokens": capacity - compact_at if capacity and compact_at is not None else None,
        # What one picture in the draft can cost here; the renderer counts the draft itself.
        "image_token_limit": image_token_limit(kernel._engine),
        "breakdown": counts,
        "breakdown_detail": breakdown_detail_or_none(
            counts=counts,
            tool_payload=tool_payload,
            tool_contract=contract,
            resolution=resolution,
            instruction_sections=instruction_sections,
            memory=always_on,
            memory_tokens=memory_tokens,
            backend=backend,
            skill_rows=skill_rows,
        ),
        "auto_compact_ratio": (
            resolve_auto_compact_ratio(config, model_id=config.model)
            if compact_at is not None
            else None
        ),
        # The id the ratio map is keyed by: a save from the chat names this model.
        "auto_compact_model": str(config.model or "") or None if compact_at is not None else None,
        "provenance": "canonical_prompt_estimate",
        "retrieval_pending": True,
    }
