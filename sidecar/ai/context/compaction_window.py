"""Shared compaction primitives, the mid-turn window, and the one cut every path uses."""

import json
from dataclasses import dataclass
from typing import Any

from sidecar.ai.context.token_budget import (
    TokenBudget,
    TokenizerBackend,
    estimate_messages_tokens,
)
from sidecar.ai.context.turn_context import is_turn_context_row

_TOOL_PLACEHOLDER = "[tool output omitted for context space]"
_SUMMARY_INPUT_SAFETY_TOKENS = 512
# Non-exact token counts undershoot digit-heavy CSV/code on local tokenizers
# (up to 1.37x on llama-server, HB-028).
_HEURISTIC_ESTIMATE_MARGIN = 1.5
MID_TURN_PRESERVE_MESSAGES = 6
MID_TURN_TASK_PIN_MAX_TOKENS = 2000
MID_TURN_TAIL_MAX_RATIO = 0.25
MID_TURN_NUDGE_PREFIX = "[Context compacted mid-task]"
MID_TURN_NUDGE = (
    f"{MID_TURN_NUDGE_PREFIX} Continue from the Next Step in the summary above; "
    "do not redo completed steps or ask the user to repeat the request."
)
MID_TURN_APPROVED_PLAN_NUDGE = (
    f"{MID_TURN_NUDGE_PREFIX} The user approved your plan in this turn (Build it). The earlier "
    "user message above that asks you to plan or to present a plan for approval was answered by "
    "that approval; it is not a new request. Do not present the plan again or ask for approval. "
    "Build the approved plan (## Approved Plan) from the Next Step in the summary, writing files "
    "with write_file/edit_file."
)
_MID_TURN_NUDGES = frozenset({MID_TURN_NUDGE, MID_TURN_APPROVED_PLAN_NUDGE})
# Pinned in place of an oversized task prompt; Electron persists the same anchor.
MID_TURN_TASK_STUB = "[Original request summarized above]"
# Prefixes the pinned prompt once the plan it asked for was approved in-turn.
MID_TURN_ANSWERED_TASK_PREFIX = (
    "[Earlier request in this turn, already answered: "
    "you presented the plan and the user approved it]\n"
)


def _row_role(row: dict[str, Any]) -> str:
    return str(row.get("role") or "").strip().lower()


def is_mid_turn_nudge_content(content: Any) -> bool:
    return str(content or "").strip() in _MID_TURN_NUDGES


def mid_turn_task_pin(
    task_message: dict[str, Any], *, plan_approved_in_turn: bool
) -> dict[str, Any]:
    """Copy of the task row to pin after the summary.

    Once the plan was approved inside this request (the approval is a tool
    result, never a user row), the pre-approval prompt must not read as a live
    request, so it is prefixed as already answered. A pin from an earlier pass
    keeps exactly one prefix; the verbatim prompt text stays after it.
    """
    pinned = dict(task_message)
    text = pinned.get("content")
    if (
        plan_approved_in_turn
        and isinstance(text, str)
        # The stub stands in for an oversized prompt and must stay verbatim
        # so every later pass still finds the anchor; the nudge covers it.
        and text.strip() != MID_TURN_TASK_STUB
    ):
        pinned["content"] = MID_TURN_ANSWERED_TASK_PREFIX + text.removeprefix(
            MID_TURN_ANSWERED_TASK_PREFIX
        )
    return pinned


def _bare_task_text(content: str) -> str:
    """The row text with the answered-task prefix (if any) removed."""
    return content.strip().removeprefix(MID_TURN_ANSWERED_TASK_PREFIX).strip()


def mid_turn_nudge_row(*, plan_approved_in_turn: bool) -> dict[str, Any]:
    """The system row that closes a mid-turn window; the newest instruction the model reads."""
    return {
        "role": "system",
        "content": MID_TURN_APPROVED_PLAN_NUDGE if plan_approved_in_turn else MID_TURN_NUDGE,
    }


def is_mid_turn_nudge_row(row: dict[str, Any]) -> bool:
    """Only the system row compaction itself appended counts as a nudge.

    A tool/user/assistant row that merely quotes the nudge text is history;
    dropping it would orphan its tool call.
    """
    return _row_role(row) == "system" and is_mid_turn_nudge_content(row.get("content"))


def _find_task_index(rows: list[dict[str, Any]], task_content: str | None) -> int | None:
    """Locate the turn's own prompt.

    The loop appends ``user`` rows mid-turn (tool-call retry correctives,
    tool-use and recovery nudges), so "last user row" is not the task. Prefer
    the newest user row whose content equals the turn's prompt (or the task
    stub pinned by an earlier pass); fall back to the last user row when no
    prompt is known.
    """
    user_indexes = [
        index
        for index in range(len(rows) - 1, -1, -1)
        # A message the person sent mid-turn (row 180) is never the turn's task.
        if _row_role(rows[index]) == "user" and not rows[index].get("steer")
    ]
    if not user_indexes:
        return None
    wanted = str(task_content).strip() if task_content is not None else ""
    for index in user_indexes:
        content = rows[index].get("content")
        if not isinstance(content, str):
            continue
        text = _bare_task_text(content)
        if text == MID_TURN_TASK_STUB or (wanted and text == wanted):
            return index
    return user_indexes[0]


@dataclass(frozen=True)
class SummaryInputAdmission:
    messages: list[dict[str, Any]]
    truncated: bool
    stripped_messages: int
    dropped_messages: int


@dataclass(frozen=True)
class MidTurnWindow:
    applicable: bool
    task_message: dict[str, Any] | None
    summary_source: list[dict[str, Any]]
    tail: list[dict[str, Any]]
    covered_through_tool_call_id: str | None


def _empty_mid_turn_window() -> MidTurnWindow:
    return MidTurnWindow(
        applicable=False,
        task_message=None,
        summary_source=[],
        tail=[],
        covered_through_tool_call_id=None,
    )


def split_mid_turn_window(  # noqa: PLR0913  # keyword-only cut inputs
    conversation: list[dict[str, Any]],
    budget: TokenBudget,
    backend: TokenizerBackend,
    *,
    num_tools: int,
    task_content: str | None = None,
    tail_cap: int | None = None,
) -> MidTurnWindow:
    """Cut after the turn's task at a pair start; the tail holds at most ``tail_cap``
    (default: a quarter of the effective context)."""
    rows = [row for row in conversation if not is_mid_turn_nudge_row(row)]
    task_index = _find_task_index(rows, task_content)
    if task_index is None:
        return _empty_mid_turn_window()

    pair_starts = [
        index
        for index in range(task_index + 1, len(rows))
        if _row_role(rows[index]) != "tool"
    ]
    if not pair_starts:
        return _empty_mid_turn_window()

    preserve_boundary = max(
        task_index + 1,
        len(rows) - MID_TURN_PRESERVE_MESSAGES,
    )
    eligible_starts = [index for index in pair_starts if index <= preserve_boundary]
    tail_start = eligible_starts[-1] if eligible_starts else pair_starts[0]
    pair_start_position = pair_starts.index(tail_start)
    cap = (
        int(tail_cap)
        if tail_cap is not None
        else int(budget.effective_context(num_tools) * MID_TURN_TAIL_MAX_RATIO)
    )
    while (
        estimate_messages_tokens(rows[tail_start:], backend) > cap
        and pair_start_position < len(pair_starts) - 1
    ):
        pair_start_position += 1
        tail_start = pair_starts[pair_start_position]

    summary_source = rows[:tail_start]
    if len(summary_source) < 2:  # noqa: PLR2004  # pair
        return _empty_mid_turn_window()
    tail = rows[tail_start:]
    covered_through_tool_call_id: str | None = None
    for index, row in enumerate(summary_source):
        if index <= task_index or _row_role(row) != "tool":
            continue
        tool_call_id = str(row.get("tool_call_id") or "").strip()
        if tool_call_id:
            covered_through_tool_call_id = tool_call_id

    return MidTurnWindow(
        applicable=True,
        task_message=rows[task_index],
        summary_source=summary_source,
        tail=tail,
        covered_through_tool_call_id=covered_through_tool_call_id,
    )


def _copy_tool_call_for_compaction(call: Any) -> Any:
    if not isinstance(call, dict):
        return call
    copied_call = dict(call)
    function = copied_call.get("function")
    if isinstance(function, dict):
        copied_call["function"] = dict(function)
    return copied_call


def _copy_message_for_compaction(message: dict[str, Any]) -> dict[str, Any]:
    copied = dict(message)
    tool_calls = copied.get("tool_calls")
    if isinstance(tool_calls, list):
        copied["tool_calls"] = [_copy_tool_call_for_compaction(call) for call in tool_calls]
    return copied


def _tool_call_name(call: dict[str, Any]) -> str:
    name = call.get("name")
    if isinstance(name, str) and name.strip():
        return name.strip()
    function = call.get("function")
    if isinstance(function, dict):
        function_name = function.get("name")
        if isinstance(function_name, str) and function_name.strip():
            return function_name.strip()
    return "tool"


def _strip_matching_tool_call_arguments(
    messages: list[dict[str, Any]],
    tool_call_id: str,
    *,
    call_index: dict[str, list[tuple[int, int]]],
    stop_index: int | None = None,
    keep_keys: frozenset[str] = frozenset(),
) -> set[int]:
    if not tool_call_id:
        return set()
    limit = len(messages) if stop_index is None else max(0, min(stop_index, len(messages)))
    changed_indices: set[int] = set()
    for message_index, call_position in call_index.get(tool_call_id, ()):
        if message_index >= limit:
            continue
        message = messages[message_index]
        if str(message.get("role", "")).lower() != "assistant":
            continue
        tool_calls = message.get("tool_calls")
        if not isinstance(tool_calls, list) or call_position >= len(tool_calls):
            continue
        call = tool_calls[call_position]
        if not isinstance(call, dict):
            continue
        call_id = str(
            call.get("id") or call.get("call_id") or call.get("tool_call_id") or ""
        )
        if call_id != tool_call_id:
            continue
        function = call.get("function")
        stub = _argument_stub(call, function, keep_keys)
        call["arguments"] = stub
        if isinstance(function, dict):
            function["arguments"] = dict(stub)
        changed_indices.add(message_index)
    return changed_indices


def _argument_stub(
    call: dict[str, Any], function: Any, keep_keys: frozenset[str]
) -> dict[str, Any]:
    """``{"compacted": True}`` plus the kept path keys of the original call.

    A kept list (``move_file``'s ``moves``) keeps only its items' kept string keys.
    """
    stub: dict[str, Any] = {"compacted": True}
    if not keep_keys:
        return stub
    raw = function.get("arguments") if isinstance(function, dict) else call.get("arguments")
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            raw = None
    if not isinstance(raw, dict):
        return stub
    for key in sorted(keep_keys):
        value = raw.get(key)
        if isinstance(value, str):
            stub[key] = value
        elif isinstance(value, list):
            items = [
                {k: v for k, v in item.items() if k in keep_keys and isinstance(v, str)}
                for item in value if isinstance(item, dict)
            ]
            if any(items):
                stub[key] = [item for item in items if item]
    return stub


def _index_tool_calls(
    messages: list[dict[str, Any]],
    *,
    stop_index: int,
) -> dict[str, list[tuple[int, int]]]:
    call_index: dict[str, list[tuple[int, int]]] = {}
    for message_index in range(max(0, min(stop_index, len(messages)))):
        message = messages[message_index]
        if str(message.get("role", "")).lower() != "assistant":
            continue
        tool_calls = message.get("tool_calls")
        if not isinstance(tool_calls, list):
            continue
        for call_position, call in enumerate(tool_calls):
            if not isinstance(call, dict):
                continue
            call_id = str(
                call.get("id") or call.get("call_id") or call.get("tool_call_id") or ""
            )
            if call_id:
                call_index.setdefault(call_id, []).append((message_index, call_position))
    return call_index


def _estimate_message_tokens(
    message: dict[str, Any],
    backend: TokenizerBackend,
) -> int:
    return estimate_messages_tokens((message,), backend)


def summary_input_limit(
    budget: TokenBudget,
    *,
    prompt_tokens: int,
    backend: TokenizerBackend,
) -> int:
    """Return the token limit for conversation rows sent to the summariser.

    Counts from a backend that is not an exact match for the model's tokenizer
    are scaled by ``_HEURISTIC_ESTIMATE_MARGIN`` so the request fits the window.
    """
    exact = getattr(backend, "is_exact_match", False) is True
    margin = 1.0 if exact else _HEURISTIC_ESTIMATE_MARGIN
    floor = max(1, budget.context_window // 4)
    request_room = (
        budget.context_window - budget.reserved_for_summary - _SUMMARY_INPUT_SAFETY_TOKENS
    )
    return max(floor, int(request_room / margin) - prompt_tokens)


@dataclass(frozen=True)
class StrippedSummarySource:
    """Summary source after the tool-output strip (the input list when it already fit)."""

    rows: list[dict[str, Any]]
    token_counts: list[int]
    tokens: int
    stripped_messages: int


def strip_summary_source(
    messages: list[dict[str, Any]],
    limit: int,
    backend: TokenizerBackend,
) -> StrippedSummarySource:
    """Blank tool output oldest first until the rows fit ``limit`` or none is left."""
    message_token_counts = [
        _estimate_message_tokens(message, backend) for message in messages
    ]
    tokens_remaining = sum(message_token_counts)
    if tokens_remaining <= limit:
        return StrippedSummarySource(messages, message_token_counts, tokens_remaining, 0)

    rows = [_copy_message_for_compaction(message) for message in messages]
    call_index = _index_tool_calls(rows, stop_index=len(rows))
    stripped = 0
    for index, message in enumerate(rows):
        if str(message.get("role", "")).lower() != "tool":
            continue
        old_content = str(message.get("content", ""))
        if not old_content or old_content == _TOOL_PLACEHOLDER:
            continue

        message["content"] = _TOOL_PLACEHOLDER
        changed_indices = {index}
        changed_indices.update(
            _strip_matching_tool_call_arguments(
                rows,
                str(message.get("tool_call_id") or ""),
                call_index=call_index,
                stop_index=len(rows),
            )
        )
        stripped += 1
        for changed_index in sorted(changed_indices):
            previous_count = message_token_counts[changed_index]
            updated_count = _estimate_message_tokens(rows[changed_index], backend)
            message_token_counts[changed_index] = updated_count
            tokens_remaining += updated_count - previous_count
        if tokens_remaining <= limit:
            break
    return StrippedSummarySource(rows, message_token_counts, tokens_remaining, stripped)


def admit_summary_source(
    messages: list[dict[str, Any]],
    budget: TokenBudget,
    backend: TokenizerBackend,
    *,
    prompt_tokens: int,
    pin_first: bool = False,
) -> SummaryInputAdmission:
    """Admit summariser input by stripping tools, then dropping oldest rows.

    ``pin_first`` keeps a leading prior compaction summary out of the drop so
    it is re-folded, not lost, unless it alone exceeds half the limit.
    """
    limit = summary_input_limit(budget, prompt_tokens=prompt_tokens, backend=backend)
    source = strip_summary_source(messages, limit, backend)
    rows, message_token_counts = source.rows, source.token_counts
    tokens_remaining, stripped = source.tokens, source.stripped_messages
    if tokens_remaining <= limit:
        return SummaryInputAdmission(
            messages=rows,
            truncated=stripped > 0,
            stripped_messages=stripped,
            dropped_messages=0,
        )

    keep = 1 if pin_first and message_token_counts[0] <= limit // 2 else 0
    admitted_messages, dropped = drop_oldest_rows(
        rows, message_token_counts, limit, backend, keep=keep
    )
    return SummaryInputAdmission(
        messages=admitted_messages,
        truncated=True,
        stripped_messages=stripped,
        dropped_messages=dropped,
    )


def drop_oldest_rows(
    rows: list[dict[str, Any]],
    token_counts: list[int],
    limit: int,
    backend: TokenizerBackend,
    *,
    keep: int,
) -> tuple[list[dict[str, Any]], int]:
    """Drop rows oldest first, after the first ``keep``, until the rest fits ``limit``.

    Returns the admitted rows (an omission marker stands where the dropped
    rows were) and how many were dropped. The newest row is never dropped.
    """
    tokens_remaining = sum(token_counts)
    dropped = 0
    marker: dict[str, Any] | None = None
    while len(rows) - keep - dropped > 1:
        tokens_remaining -= token_counts[keep + dropped]
        dropped += 1
        marker = {
            "role": "system",
            "content": (
                f"[{dropped} earlier messages omitted from this summary input]"
            ),
        }
        if tokens_remaining + _estimate_message_tokens(marker, backend) <= limit:
            break
    return [*rows[:keep], *([marker] if marker else []), *rows[keep + dropped:]], dropped

# -- One cut for every compaction path (row 230) ------------------------------
# Each mode cuts only where Electron's session store can persist it (see
# split_for_compaction). The tail keeps about TAIL_MESSAGES recent messages,
# sized from the room the landing target leaves after the fixed overhead; the
# result should land at 50-60% of the trigger, and target_met says if it did.

TAIL_MESSAGES = MID_TURN_PRESERVE_MESSAGES
TARGET_RATIO = 0.55
TARGET_HIGH_RATIO = 0.60

COMPACTION_MODES = frozenset({"turn_boundary", "mid_turn", "manual"})


@dataclass(frozen=True)
class CompactionSplit:
    summary_source: list[dict[str, Any]]
    tail: list[dict[str, Any]]
    mid_turn: MidTurnWindow | None = None


def compaction_target(threshold: int) -> int:
    """Where a compaction aims to land: about 55% of the trigger."""
    return int(max(0, threshold) * TARGET_RATIO)


def target_met(tokens_after: int, threshold: int) -> bool:
    """True when the compacted request sits at or under 60% of the trigger."""
    return int(tokens_after) <= int(max(0, threshold) * TARGET_HIGH_RATIO)


def tail_token_cap(budget: TokenBudget, *, threshold: int, fixed_tokens: int) -> int:
    """The most the kept tail may hold so the result can land on target.

    The target less what no compaction frees (the leading system run, given as
    ``fixed_tokens``) and the room the summary will take.
    """
    return max(0, compaction_target(threshold) - int(fixed_tokens) - budget.summary_reservation())


def split_latest_user_round(
    messages: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Return (older prefix, latest round); the round keeps its turn-context row."""
    for index in range(len(messages) - 1, -1, -1):
        if _row_role(messages[index]) == "user":
            start = index - int(index > 0 and is_turn_context_row(messages[index - 1]))
            return list(messages[:start]), list(messages[start:])
    return list(messages), []


def _split_manual(
    conversation: list[dict[str, Any]],
    backend: TokenizerBackend,
    *,
    tail_cap: int,
) -> CompactionSplit:
    starts = [i for i, row in enumerate(conversation) if i > 0 and _row_role(row) == "user"]
    if not starts:
        summary_source, tail = split_latest_user_round(conversation)
        return CompactionSplit(summary_source, tail)
    boundary = len(conversation) - TAIL_MESSAGES
    eligible = [index for index in starts if index <= boundary]
    position = starts.index(eligible[-1]) if eligible else len(starts) - 1
    while (
        position < len(starts) - 1
        and estimate_messages_tokens(conversation[starts[position]:], backend) > tail_cap
    ):
        position += 1
    start = starts[position]
    return CompactionSplit(list(conversation[:start]), list(conversation[start:]))


def split_for_compaction(  # noqa: PLR0913  # keyword-only inputs of one cut
    conversation: list[dict[str, Any]],
    budget: TokenBudget,
    backend: TokenizerBackend,
    *,
    mode: str,
    num_tools: int,
    threshold: int,
    fixed_tokens: int,
    task_content: str | None = None,
) -> CompactionSplit:
    """Cut ``conversation`` (the rows after the leading system run) for ``mode``.

    ``turn_boundary`` (preflight) keeps exactly the live round: Electron saves the
    summary over the whole pre-turn prefix. ``mid_turn`` cuts after the task at a
    pair start; Electron pulls its cut back so a tool batch is never split.
    ``manual`` starts the tail on a user row, which the manual snapshot can anchor.
    """
    if mode not in COMPACTION_MODES:
        raise ValueError(f"unknown compaction mode: {mode!r}")
    cap = tail_token_cap(budget, threshold=threshold, fixed_tokens=fixed_tokens)
    if mode == "manual":
        return _split_manual(conversation, backend, tail_cap=cap)
    if mode == "mid_turn":
        window = split_mid_turn_window(
            conversation,
            budget,
            backend,
            num_tools=num_tools,
            task_content=task_content,
            tail_cap=cap,
        )
        if window.applicable:
            return CompactionSplit(window.summary_source, window.tail, window)
    summary_source, tail = split_latest_user_round(conversation)
    return CompactionSplit(summary_source, tail)
