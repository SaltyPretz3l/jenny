"""Row 242: fewer tool schemas on a small window, so the conversation keeps room.

Below 64K the compaction point is three quarters of the window (the reply floor is a
quarter), and the fixed overhead (system prompt, turn context, tool schemas) must leave the
conversation at least half of it. When the tools sent in full do not fit, whole groups of
situational built-ins are deferred behind ``tool_search``, in a fixed ranked order, until
they do. A deferred tool stays one ``tool_search`` call away and, once loaded, is sent in
full for the rest of the chat. Plan: row 242's small-window tool room plan.
``JENNY_ENABLE_SMALL_WINDOW_TOOL_TRIM=0`` restores the full list.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping, Sequence
from typing import Any

from sidecar.ai.config_models import AUTO_COMPACT_RATIO_DEFAULT

SMALL_WINDOW_TOOL_TRIM_FLAG = "JENNY_ENABLE_SMALL_WINDOW_TOOL_TRIM"
# At and above this served window nothing is trimmed (owner fence: no change at large windows).
LARGE_WINDOW_TOKENS = 65_536
# The system prompt and turn context the tool list must leave room for. It is chosen before the
# prompt is built; the 2026-12-12 Qwen4 gate chat measured 1,590 real tokens.
SYSTEM_PROMPT_ALLOWANCE_TOKENS = 2_048

# Most situational and heaviest first (plan section 3.5). Tools that only make sense together
# are deferred together. Never listed: the core file, search, shell and git-status tools,
# ask_user, todo_write, tool_search, recall_tool_output (a compaction stub names it) and
# browser (offered only when the user turns it on for the chat).
SMALL_WINDOW_DEFER_GROUPS: tuple[tuple[str, ...], ...] = (
    ("preview_test",),
    ("image_generate",),
    ("dataset_inspect", "dataset_query"),
    ("home",),
    ("session_message", "conversation_open", "conversations_search", "conversations_recent"),
    ("create_artifact",),
    ("run_temp_script",),
    ("delegate", "propose_helper_merge"),
    ("report_findings",),
    ("jenny_status",),
    ("propose_session", "propose_command", "propose_git_action", "suggest_next_step"),
    ("task_board", "project_notes"),
    ("git_show", "git_log"),
    ("move_file", "delete_file"),
    ("memory",),
    ("load_skill",),
)


def small_window_tool_trim_enabled() -> bool:
    """Whether a small window may defer built-ins (default on)."""
    from sidecar.ai.config import read_environment_value

    return read_environment_value(SMALL_WINDOW_TOOL_TRIM_FLAG, "1") != "0"


def room_target_tokens(window: int, compact_ratio: float = AUTO_COMPACT_RATIO_DEFAULT) -> int:
    """Half the compaction point: below 64K the point is three quarters of the window (the
    reply floor is a quarter), or the ratio's share when the owner set a lower ratio."""
    return min(window * 3 // 8, int(window * compact_ratio) // 2)


def small_window_deferrals(
    *,
    window: int | None,
    sent_schemas: Mapping[str, Mapping[str, Any]],
    loaded_names: Iterable[str],
    count_tokens: Callable[[Sequence[Mapping[str, Any]]], int],
    compact_ratio: float = AUTO_COMPACT_RATIO_DEFAULT,
) -> frozenset[str]:
    """Names to defer so the tools sent in full leave the room target, or nothing.

    ``sent_schemas`` are the full schemas the request would send, by name. Groups go whole,
    in ``SMALL_WINDOW_DEFER_GROUPS`` order, and the loop stops as soon as the rest fits; at
    64K and above, or with no known window, nothing is deferred. A name in ``loaded_names``
    (loaded by an earlier ``tool_search``) is neither deferred again nor counted, so a load
    never moves another group out of the list. ``count_tokens`` must add up per schema, as
    ``estimate_tool_schema_tokens`` does: each schema is counted once.
    """
    served = int(window or 0)
    if served <= 0 or served >= LARGE_WINDOW_TOKENS:
        return frozenset()
    loaded = frozenset(loaded_names)
    tokens = {
        name: count_tokens([schema]) for name, schema in sent_schemas.items() if name not in loaded
    }
    total = sum(tokens.values())
    budget = room_target_tokens(served, compact_ratio) - SYSTEM_PROMPT_ALLOWANCE_TOKENS
    deferred: set[str] = set()
    for group in SMALL_WINDOW_DEFER_GROUPS:
        if total <= budget:
            break
        members = [name for name in group if name in tokens]
        total -= sum(tokens.pop(name) for name in members)
        deferred.update(members)
    return frozenset(deferred)
