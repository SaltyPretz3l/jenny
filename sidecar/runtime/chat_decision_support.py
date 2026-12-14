"""Shared imports/helpers for ``sidecar.ai.routing.chat_decision``."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from sidecar.ai.config import resolve_effective_max_tokens
from sidecar.ai.config_models import resolve_auto_compact_ratio
from sidecar.ai.context.builder import LearnedLesson
from sidecar.ai.context.compaction import compact_context, compaction_policy
from sidecar.ai.context.compaction_micro import apply_request_tool_trim
from sidecar.ai.context.compaction_prompts import resolve_compaction_prompt
from sidecar.ai.context.prompt_cache import StructuredSystemPrompt
from sidecar.ai.context.token_budget import (
    BudgetTracker,
    apply_budget_check,
    check_budget,
    estimate_messages_tokens,
    estimate_tool_schema_tokens,
    resolve_context_window_hint,
)
from sidecar.ai.error_codes import CMP_CTX_BUDGET_EXHAUSTED
from sidecar.ai.feature_flags import (
    FEATURE_CONTEXT_COMPACTION,
    FEATURE_PROMPT_CACHE,
    FEATURE_TOKEN_BUDGET,
    FEATURE_TOOL_SEARCH,
    is_feature_flag_enabled,
)
from sidecar.ai.mode_policy import policy_for_mode
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.tool_recall import build_recall_history
from sidecar.ai.tools.assembly import TOOL_NOT_EXPOSED_REASON, schema_from_descriptor
from sidecar.ai.tools.models import GenerationUsage
from sidecar.ai.tools.tool_search import (
    TOOL_SEARCH_TOOL_NAME,
    DeferralMode,
    ToolResolutionContext,
    build_search_index,
    compute_deferral_set,
    fixed_tool_list_enabled,
    normalize_deferral_mode,
    scan_history_for_undeferrals,
)


def budget_meter_fields(budget_tracker: BudgetTracker | None) -> dict[str, Any]:
    """ChatDecision's context-meter fields for the request's budget.

    ``compact_threshold_tokens`` is the compaction trigger in whole-prompt
    tokens (``BudgetTracker.meter_compact_threshold``) and
    ``context_tool_overhead_tokens`` the tool-schema tokens inside it; both
    ``None`` when the request is unbudgeted or the trigger is empty.
    """
    fields: dict[str, int | None] = {
        "compact_threshold_tokens": None,
        "context_tool_overhead_tokens": None,
    }
    if budget_tracker is None or budget_tracker.budget is None:
        return fields
    try:
        threshold = int(budget_tracker.meter_compact_threshold())
        tool_overhead = int(budget_tracker.meter_tool_tokens())
    except Exception:  # noqa: BLE001 — meter hint must never break a turn
        return fields
    if threshold > 0:
        fields["compact_threshold_tokens"] = threshold
        fields["context_tool_overhead_tokens"] = tool_overhead
    return fields


def run_tool_loop(*args: Any, **kwargs: Any) -> Any:
    """Lazy entrypoint so ``sidecar.server`` stays off the tool-loop import graph at boot.

    Resolves ``sidecar.ai.routing.tool_loop.run_tool_loop`` on call so patches on
    either ``chat_decision.run_tool_loop`` or ``tool_loop.run_tool_loop`` take effect.
    """
    from sidecar.ai.routing import tool_loop as _tool_loop

    return _tool_loop.run_tool_loop(*args, **kwargs)


__all__ = [
    "apply_request_tool_trim",
    "BudgetTracker",
    "CMP_CTX_BUDGET_EXHAUSTED",
    "FEATURE_CONTEXT_COMPACTION",
    "FEATURE_PROMPT_CACHE",
    "FEATURE_TOKEN_BUDGET",
    "FEATURE_TOOL_SEARCH",
    "GenerationUsage",
    "LearnedLesson",
    "LoopRuntime",
    "StructuredSystemPrompt",
    "ToolResolutionContext",
    "apply_budget_check",
    "budget_meter_fields",
    "build_search_index",
    "build_recall_history",
    "check_budget",
    "compact_context",
    "compaction_policy",
    "compute_deferral_set",
    "estimate_messages_tokens",
    "estimate_tool_schema_tokens",
    "fixed_tool_list_enabled",
    "is_feature_flag_enabled",
    "normalize_deferral_mode",
    "policy_for_mode",
    "resolve_compaction_prompt",
    "resolve_effective_max_tokens",
    "resolve_request_tool_contract",
    "run_tool_loop",
    "scan_history_for_undeferrals",
]


# Row 242: one request's tool contract, resolved the same way for the send and
# ``context.preview``, so the list the preview shows is the list the request sends.
def _small_window_trim(
    kernel: Any,
    base: Any,
    *,
    deferred: frozenset[str],
    loaded: frozenset[str],
) -> frozenset[str]:
    """Built-ins a small served window defers so the conversation keeps its room."""
    # Imported here, not at module load: the sidecar's startup import graph is budgeted.
    from sidecar.ai.tools.small_window_tools import (
        LARGE_WINDOW_TOKENS,
        small_window_deferrals,
        small_window_tool_trim_enabled,
    )

    config = kernel._config
    window = resolve_context_window_hint(kernel._engine, config) or 0
    if window <= 0 or window >= LARGE_WINDOW_TOKENS or not small_window_tool_trim_enabled():
        return frozenset()
    # A trimmed tool must stay loadable: no trim unless tool_search can be offered (it is
    # absent on a hosted host and refused when switched off or outside an allow-list).
    search = base.entry(TOOL_SEARCH_TOOL_NAME)
    if search is None or search.reason not in (None, TOOL_NOT_EXPOSED_REASON):
        return frozenset()
    hidden = deferred - loaded
    sent = {
        str(schema.get("name")): schema
        for schema in base.prompt_schemas
        if str(schema.get("name")) not in hidden
    }
    # tool_search goes out in full whenever anything is deferred, so it counts as sent.
    sent[TOOL_SEARCH_TOOL_NAME] = schema_from_descriptor(search.descriptor)
    return small_window_deferrals(
        window=window,
        sent_schemas=sent,
        loaded_names=loaded,
        count_tokens=estimate_tool_schema_tokens,
        compact_ratio=resolve_auto_compact_ratio(config, model_id=str(config.model or "")),
    )


def resolve_request_tool_contract(
    kernel: Any,
    *,
    request_context: Any,
    tool_search_enabled: bool,
    history: Sequence[dict[str, Any]],
) -> tuple[Any, ToolResolutionContext | None]:
    """Return the request's final tool contract and its resolution context (or ``None``).

    The Claude API route sends one fixed, full tool list: no resolution context, so no
    ``tool_search``, no "Not loaded this turn" line and no small-window trim (row 166 P2f A).
    """
    config = kernel._config
    resolution: ToolResolutionContext | None = None
    if tool_search_enabled and not fixed_tool_list_enabled(config):
        base = kernel._assemble_tool_contract(
            request_context=request_context,
            resolution_context=None,
            include_deferred_tools=False,
        )
        descriptors = base.filtered_descriptors
        mode = normalize_deferral_mode(config.tool_search_mode)
        deferred = compute_deferral_set(
            mode,
            descriptors,
            frozenset(d.name for d in descriptors if d.availability.defer_eligible is not True),
            context_window=(
                config.context_length or kernel._engine.get_model_context_length() or 0
            ),
            tool_token_threshold_pct=config.tool_search_auto_threshold_pct,
        )
        loaded = scan_history_for_undeferrals(history)
        trimmed = (
            _small_window_trim(kernel, base, deferred=deferred, loaded=loaded)
            if mode != DeferralMode.STANDARD
            else frozenset()
        )
        hidden = deferred | trimmed
        resolution = ToolResolutionContext(
            deferred_names=hidden,
            un_deferred_names=set(loaded),
            search_index=build_search_index(hidden, descriptors) if hidden else None,
            small_window_names=trimmed,
        )
    contract = kernel._assemble_tool_contract(
        request_context=request_context,
        resolution_context=resolution,
    )
    return contract, resolution
