"""Shared imports/helpers for ``sidecar.ai.routing.chat_decision``."""

from __future__ import annotations

from typing import Any

from sidecar.ai.config import resolve_effective_max_tokens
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
from sidecar.ai.routing.tool_loop import run_tool_loop
from sidecar.ai.routing.tool_recall import build_recall_history
from sidecar.ai.tools.models import GenerationUsage
from sidecar.ai.tools.tool_search import (
    ToolResolutionContext,
    build_search_index,
    compute_deferral_set,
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
    "is_feature_flag_enabled",
    "normalize_deferral_mode",
    "policy_for_mode",
    "resolve_compaction_prompt",
    "resolve_effective_max_tokens",
    "run_tool_loop",
    "scan_history_for_undeferrals",
]
