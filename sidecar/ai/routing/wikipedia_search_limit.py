"""Per-turn ``wiki_search`` nudge and cap (roadmap row 288).

In S0 testing, both local models searched indefinitely when Wikipedia did not
contain the answer, whereas 123 of 124 right answers needed at most 4 searches
and one needed 11. Hold the count on the turn loop: nudge once after 5 searches,
and refuse further ``wiki_search`` calls after 12.
"""

from __future__ import annotations

from typing import Any, Iterable

from sidecar.ai.routing.heuristic_fires import emit_heuristic_fire

WIKI_SEARCH_TOOL = "wiki_search"
NUDGE_AFTER = 5
REFUSE_AFTER = 12

NUDGE_TEXT = (
    "[Harness note, not a message from the user] You have run "
    f"{NUDGE_AFTER} Wikipedia searches in this turn. If you have enough to answer, "
    "answer now. If Wikipedia does not seem to have the answer, say plainly that "
    "you could not find it in Wikipedia rather than guessing or searching indefinitely."
)
REFUSAL_TEXT = (
    f"Wikipedia search limit reached for this turn ({REFUSE_AFTER} searches). "
    "Answer with what you have already found, or say plainly that you could not "
    "find it in Wikipedia."
)


def seed_used_count(outcomes: Iterable[Any]) -> int:
    """Count ``wiki_search`` outcomes already executed in this turn (for approval resumes)."""
    return sum(
        1
        for outcome in outcomes
        if str(getattr(outcome, "tool_name", "") or "").strip() == WIKI_SEARCH_TOOL
        and getattr(outcome, "success", False) is True
    )


def filter_wiki_search_calls(
    calls: tuple[Any, ...],
    *,
    used: int,
) -> tuple[tuple[Any, ...], tuple[Any, ...]]:
    """Split *calls* into ``(allowed, refused)`` against the per-turn cap."""
    remaining = max(0, REFUSE_AFTER - max(0, int(used)))
    allowed: list[Any] = []
    refused: list[Any] = []
    for call in calls:
        if str(getattr(call, "tool_id", "") or "").strip() == WIKI_SEARCH_TOOL:
            if remaining > 0:
                remaining -= 1
                allowed.append(call)
            else:
                refused.append(call)
        else:
            allowed.append(call)
    return tuple(allowed), tuple(refused)


def observe_round(loop: Any, outcomes: Iterable[Any]) -> None:
    """Count successful ``wiki_search`` outcomes and inject one nudge at ``NUDGE_AFTER``."""
    added = seed_used_count(outcomes)
    if added <= 0:
        return
    loop.wiki_search_calls += added
    if loop.wiki_search_calls >= NUDGE_AFTER and not loop.wiki_search_nudged:
        loop.wiki_search_nudged = True
        loop.working_messages.append({"role": "user", "content": NUDGE_TEXT})
        emit_heuristic_fire(
            loop.runtime,
            "wikipedia_search_limit",
            action="nudge",
            searches=loop.wiki_search_calls,
        )
