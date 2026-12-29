"""Exploration checkpoint for local engines: a long read-only run must report.

Counts consecutive rounds whose every call is a read-only exploration tool. At
``NUDGE_AFTER`` it appends one harness note (tools stay available); at
``loop_stop.EXPLORATION_WIND_DOWN_AFTER`` ``StopController`` returns the
recoverable summarize-and-stop reason. Any other tool call resets the count;
visible text does not, because a model can narrate every read ("Let me look
at X") without converging. Local loop profile only;
``JENNY_ENABLE_EXPLORATION_CHECKPOINT=0`` turns it off. Why: field note
``bug-classes-sidecar-engines-tools.md`` (2026-12-11).
"""

from __future__ import annotations

from typing import Any, Iterable

from sidecar.ai.config import read_environment_value
from sidecar.ai.routing.heuristic_fires import emit_heuristic_fire

FLAG = "JENNY_ENABLE_EXPLORATION_CHECKPOINT"
NUDGE_AFTER = 40

# Read-only code and history exploration. Commands, writes, web research,
# delegation and waits are other work and reset the count.
EXPLORATION_TOOLS = frozenset({
    "read_file", "glob_files", "list_dir", "grep_search", "workspace_manifest_read",
    "git_status", "git_log", "git_diff", "git_show", "worktree_list",
    "knowledge_search", "knowledge_view", "wiki_search", "wiki_read",
    "lsp", "debug_read", "tool_search", "recall_tool_output",
    "conversations_recent", "conversation_open", "conversations_search",
})

NUDGE = (
    "[Harness note, not a message from the user] You have spent "
    f"{NUDGE_AFTER} tool rounds in a row only reading and searching. Stop and "
    "take stock. If you can answer now, answer. Otherwise write two or three "
    "sentences: what you have found, your current hypothesis, and the specific "
    "evidence still missing. Then make only the calls that evidence needs, and "
    "do not re-read ranges you have already read."
)


def enabled(config: Any) -> bool:
    """Local loop profile only, unless the kill switch is set to ``0``."""
    if read_environment_value(FLAG, "1") == "0":
        return False
    from sidecar.ai.routing.iteration_limits import LOOP_PROFILE_LOCAL, loop_profile_name

    return loop_profile_name(config) == LOOP_PROFILE_LOCAL


def next_streak(streak: int, tool_names: Iterable[str]) -> int:
    """The streak after one executed round."""
    names = [str(name or "") for name in tool_names]
    if not names or any(name not in EXPLORATION_TOOLS for name in names):
        return 0
    return streak + 1


def observe_round(loop: Any, calls: Iterable[Any]) -> None:
    """Advance the streak after a round's tools ran; nudge once when it reaches the threshold.

    The streak only grows by one or resets, so it equals ``NUDGE_AFTER`` once per
    read-only run; a run broken by other work and resumed is nudged again.
    """
    if not loop.exploration_checkpoint_enabled:
        return
    loop.exploration_streak = next_streak(loop.exploration_streak, (call.tool_id for call in calls))
    if loop.exploration_streak == NUDGE_AFTER:
        loop.working_messages.append({"role": "user", "content": NUDGE})
        emit_heuristic_fire(
            loop.runtime, "exploration_checkpoint", action="nudge", rounds=NUDGE_AFTER
        )
