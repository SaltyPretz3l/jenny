"""Bounded recovery helpers for repeated tool-call cycles."""

from __future__ import annotations

from dataclasses import replace
from typing import Any

from sidecar.ai.error_codes import CMP_TOOL_BACKGROUND_NOT_FOUND, CMP_TOOL_DISABLED

_STATUS_TOOLS_WITH_MISSING_IDENTIFIERS = (
    "check_background_job",
    "check_monitor",
)
_MISSING_STATUS_RETIRE_THRESHOLD = 3


def discovery_generation_payload(
    phase: str,
    tool_payload: list[dict[str, Any]],
    tool_contract: Any,
    *,
    cache_enabled: bool = False,
) -> list[dict[str, Any]]:
    """Offer only discovery during the first cycle-recovery generation.

    With prompt caching on, the identical tool payload is kept (changing the tools
    prefix would discard the cached prompt) and ``discovery_gate`` enforces the rule.
    """
    if phase != "discover" or cache_enabled:
        return tool_payload
    entry = tool_contract.entry("tool_search")
    schema = getattr(entry, "prompt_schema", None)
    return [schema] if isinstance(schema, dict) and "parameters" in schema else []


def next_recovery_payload(
    *,
    phase: str,
    resolution_context: Any | None,
    baseline_undeferred: frozenset[str],
    tool_contract: Any,
    outcomes: list[Any],
) -> tuple[str, list[dict[str, Any]]]:
    """Advance discovery -> one execution -> ordinary no-tool wind-down."""
    if phase == "discover":
        discovered = frozenset(
            getattr(resolution_context, "un_deferred_names", set())
        ) - baseline_undeferred
        search_succeeded = any(
            getattr(outcome, "success", False)
            and getattr(outcome, "tool_name", "") == "tool_search"
            for outcome in outcomes
        )
        if search_succeeded and discovered:
            return "execute", [
                entry.prompt_schema
                for entry in tool_contract.entries
                if entry.descriptor.name in discovered
                and isinstance(entry.prompt_schema, dict)
                and "parameters" in entry.prompt_schema
            ]
        return "done", []
    return "done", []


def discovery_gate(loop: Any, result: Any, *, last_error_output: str | None) -> tuple[Any, bool]:
    """Pre-dispatch: with a cached full payload, settle every non-``tool_search`` call unrun.

    Only while a cached loop is in the discover phase. Returns ``(result, ended)``: ``ended``
    when no call is left, in which case discovery found nothing and the phase moves to wind-down.
    """
    if not (
        loop.cycle_hint_attempted
        and loop.cycle_recovery_phase == "discover"
        and loop.prompt_cache_enabled
    ):
        return result, False
    # Deferred: keeps this leaf off the recovery module's import graph.
    from sidecar.ai.routing import tool_loop_recovery

    allowed = tuple(call for call in result.tool_calls if call.tool_id == "tool_search")
    rejected = tuple(call for call in result.tool_calls if call.tool_id != "tool_search")
    if not rejected:
        return result, False
    tool_loop_recovery.record_failed_tool_calls(
        loop,
        result,
        rejected,
        error_code=CMP_TOOL_DISABLED,
        output_for_call=lambda call: (
            f"Tool '{call.tool_id}' was not executed: the last tool calls repeated without "
            "new information, so only tool_search is allowed for this step. Search for the "
            "tool you need, or answer from the results you already have."
        ),
        metadata={"failure_class": "denied", "cycle_recovery": True},
    )
    if allowed:
        return replace(result, tool_calls=allowed), False
    loop.cycle_recovery_phase, loop.tool_payload = next_recovery_payload(
        phase=loop.cycle_recovery_phase,
        resolution_context=loop.tool_resolution_context,
        baseline_undeferred=loop.cycle_recovery_baseline_undeferred,
        tool_contract=loop.tool_contract,
        outcomes=[],
    )
    tool_loop_recovery.finish_all_blocked_iteration(loop, rejected, last_error_output)
    return replace(result, tool_calls=()), True


class MissingStatusCounter:
    """Running per-tool count of missing-identifier status failures.

    ``retired`` folds in only the outcomes appended since its last call, so the
    per-iteration check stays O(new outcomes) instead of rescanning the turn.
    """

    __slots__ = ("_counts", "_scanned")

    def __init__(self) -> None:
        self._counts: dict[str, int] = {}
        self._scanned = 0

    def retired(self, outcomes: list[Any]) -> frozenset[str]:
        """Return status tools whose missing identifier failed three times."""
        if len(outcomes) < self._scanned:  # the list was rebuilt: recount it
            self._counts.clear()
            self._scanned = 0
        for outcome in outcomes[self._scanned:]:
            tool_name = getattr(outcome, "tool_name", "")
            if (
                tool_name in _STATUS_TOOLS_WITH_MISSING_IDENTIFIERS
                and getattr(outcome, "error_code", "") == CMP_TOOL_BACKGROUND_NOT_FOUND
            ):
                self._counts[tool_name] = self._counts.get(tool_name, 0) + 1
        self._scanned = len(outcomes)
        return frozenset(
            tool_name
            for tool_name, count in self._counts.items()
            if count >= _MISSING_STATUS_RETIRE_THRESHOLD
        )


def repeated_missing_status_tools(outcomes: list[Any]) -> frozenset[str]:
    """Return status tools whose missing identifier failed three times."""
    return MissingStatusCounter().retired(outcomes)
