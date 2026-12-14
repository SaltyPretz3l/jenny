"""Microcompaction and the row 60 compaction policy.

Microcompaction stubs old tool output in place, without an LLM call. It is only
the fallback after a failed or unavailable full summary (row 230 retired the
micro-first policy: at the trigger a full summary always runs and is saved).

``compaction_policy(feature_flags)`` returns the active row 60 compaction
policy (both flags graduated default-on in Row 235 W3.1).
The touched-files list is derived from the messages being compacted
(successful mutating tool calls plus the list a prior summary row carried), never
from the model's summary.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from sidecar.ai.context.compaction_window import (
    _TOOL_PLACEHOLDER,
    _copy_message_for_compaction,
    _estimate_message_tokens,
    _index_tool_calls,
    _strip_matching_tool_call_arguments,
    _tool_call_name,
)
from sidecar.ai.context.token_budget import CharEstimationBackend, TokenBudget, TokenizerBackend
from sidecar.ai.feature_flags import context_cold_trim_enabled

MICRO_TARGET = 2 / 3  # fallback lands under the tool-loop trigger, not at it (HB-028)
# Preserve the most recent N messages from stripping so the model has
# immediate context to work with.
_MICRO_PRESERVE_TAIL = 6
_LONG_ASSISTANT_CONTENT_CHARS = 100
_PLACEHOLDER_PREFIX = _TOOL_PLACEHOLDER[:-1]


@dataclass(frozen=True)
class MicrocompactionResult:
    messages: list[dict[str, Any]]
    messages_stripped: int
    tokens_freed: int


def tool_placeholder(tool_call_id: str, *, recall_hint: bool) -> str:
    """The stub for one tool result; with the hint it names the recall call."""
    if not recall_hint or not tool_call_id:
        return _TOOL_PLACEHOLDER
    return f'{_PLACEHOLDER_PREFIX}; recall_tool_output("{tool_call_id}")]'


def is_tool_placeholder(content: str) -> bool:
    return content == _TOOL_PLACEHOLDER or (
        content.startswith(_PLACEHOLDER_PREFIX) and content.endswith('")]')
    )


# The cold trim keeps the last completed exchange: it looks back past the newest two user rows.
_COLD_TRIM_USER_ROWS = 2


def _latest_user_indices(messages: list[dict[str, Any]], count: int) -> list[int]:
    found: list[int] = []
    for index in range(len(messages) - 1, -1, -1):
        row = messages[index]
        if isinstance(row, dict) and row.get("role") == "user":
            found.append(index)
            if len(found) == count:
                break
    return found


def _tool_call_index(messages: list[dict[str, Any]], call_id: str | None) -> int:
    """Index of the FIRST tool result with ``call_id``, else -1.

    Call ids are unique only within one generation (an engine without ids gets ``call_1``,
    ``call_2``... each turn), so a mark resolves to its earliest row: a reused id can then only
    stub less, never a newer exchange.
    """
    if not call_id:
        return -1
    for index in range(len(messages)):
        row = messages[index]
        if (
            isinstance(row, dict)
            and row.get("role") == "tool"
            and str(row.get("tool_call_id") or "") == call_id
        ):
            return index
    return -1


def _last_unique_tool_call_before(messages: list[dict[str, Any]], stop: int) -> tuple[str, int]:
    """The last tool result before ``stop`` whose id no earlier row shares, else ``("", -1)``.

    A stored mark resolves to the first row with its id, so only such a row can be marked; an
    engine that reused ``call_1`` on every turn would otherwise leave the mark stuck on its
    first turn for good (row 230 audit M4).
    """
    first_index: dict[str, int] = {}
    for index, row in enumerate(messages):
        if isinstance(row, dict) and row.get("role") == "tool":
            first_index.setdefault(str(row.get("tool_call_id") or "").strip(), index)
    for index in range(stop - 1, -1, -1):
        row = messages[index]
        if isinstance(row, dict) and row.get("role") == "tool":
            call_id = str(row.get("tool_call_id") or "").strip()
            if call_id and first_index.get(call_id) == index:
                return call_id, index
    return "", -1


def _stubbable(row: Any) -> bool:
    """A tool result that still holds its output: the one rule every trim stubs by."""
    content = row.get("content") if isinstance(row, dict) else None
    return (
        isinstance(content, str)
        and bool(content)
        and row.get("role") == "tool"
        and not is_tool_placeholder(content)
    )


def _stub(row: dict[str, Any], recall_hint: bool) -> str:
    return tool_placeholder(str(row.get("tool_call_id") or ""), recall_hint=recall_hint)


def apply_cold_tool_trim(
    messages: list[dict[str, Any]],
    *,
    mark: str | None,
    idle_seconds: int | None,
    cache_lifetime_seconds: int,
    recall_hint: bool,
) -> tuple[list[dict[str, Any]], str | None]:
    """Stub old tool output through one persisted mark (row 230 O4).

    Every tool result up to and including the one whose call id is ``mark`` becomes a
    placeholder (with the recall hint, so ``recall_tool_output`` still reaches the original).
    When the chat has been idle at least ``cache_lifetime_seconds`` its provider cache is
    cold, so the mark moves forward for free: to the last tool result before the previous
    user message, which keeps the last completed exchange whole. Compaction still fires only
    at its own point; this never summarises.

    Rows are copied, never edited in place: the request's original rows feed the recall
    index. Returns the messages to send and the mark in effect (``None`` when no mark
    names a row here, for example after a compaction replaced those rows).
    """
    users = _latest_user_indices(messages, _COLD_TRIM_USER_ROWS)
    mark_index = _tool_call_index(messages, mark)
    cold = idle_seconds is not None and idle_seconds >= max(1, int(cache_lifetime_seconds))
    if cold and len(users) == _COLD_TRIM_USER_ROWS:
        candidate, candidate_index = _last_unique_tool_call_before(messages, users[1])
        if candidate_index > mark_index:
            mark, mark_index = candidate, candidate_index
    if mark_index < 0:
        return messages, None
    trimmed = [
        {**row, "content": _stub(row, recall_hint)}
        if index <= mark_index and _stubbable(row)
        else row
        for index, row in enumerate(messages)
    ]
    return trimmed, mark


def apply_request_tool_trim(
    messages: list[dict[str, Any]],
    *,
    request: Any,
    engine: Any,
    feature_flags: Mapping[str, Any] | None,
    move: bool = True,
) -> tuple[list[dict[str, Any]], str | None]:
    """``apply_cold_tool_trim`` with the request's mark and idle time and the engine's cache
    lifetime. ``move=False`` (``context.preview``) applies the stored mark only.

    The mark returned is ``None`` when there is nothing to report (no mark, the switch off) and
    ``""`` when the request's mark names no row any more (a compaction replaced those rows):
    Electron then clears it rather than keep it for a later turn's reused id to match.
    """
    flags = {"feature_flags": dict(feature_flags or {})}
    if not isinstance(messages, list) or not context_cold_trim_enabled(flags):
        return messages, None
    lifetime = getattr(engine, "prompt_cache_lifetime_seconds", None)
    stored = getattr(request, "tool_trim_mark", None)
    trimmed, mark = apply_cold_tool_trim(
        messages,
        mark=stored,
        idle_seconds=getattr(request, "idle_seconds", None) if move else None,
        cache_lifetime_seconds=lifetime if isinstance(lifetime, int) and lifetime > 0 else 3_600,
        recall_hint=True,
    )
    if mark is None and isinstance(stored, str) and stored.strip():
        return trimmed, ""
    return trimmed, mark


# Live browser outlines may hold this share of the compaction threshold (in characters,
# ~3.5 per token) before older ones are stubbed; 40k characters with no budget.
BROWSER_OUTLINE_SHARE = 0.30
_BROWSER_OUTLINE_FLOOR_CHARS = 12_000
_BROWSER_OUTLINE_DEFAULT_CHARS = 40_000


def browser_outline_budget_chars(budget: Any, num_tools: int) -> int:
    """The character room live ``browser`` outlines get before the oldest are stubbed."""
    threshold = getattr(budget, "auto_compact_threshold", None)
    if not callable(threshold):
        return _BROWSER_OUTLINE_DEFAULT_CHARS
    return max(
        _BROWSER_OUTLINE_FLOOR_CHARS, int(threshold(num_tools) * BROWSER_OUTLINE_SHARE * 3.5)
    )


def trim_browser_outlines(
    messages: list[dict[str, Any]],
    *,
    budget_chars: int,
    keep: int = 2,
    recall_hint: bool = False,
) -> int:
    """Stub old ``browser`` page outlines in place once they outgrow ``budget_chars``.

    Rewriting older rows costs the local prefix cache, so this is a batch: nothing
    changes while the live outlines fit the budget; past it, every outline except
    the newest ``keep`` becomes a placeholder. Tool-call argument rows are never
    touched. Returns the number of rows stubbed.
    """
    rows = [row for row in messages if _stubbable(row) and row.get("name") == "browser"]
    if sum(len(row["content"]) for row in rows) <= budget_chars:
        return 0
    stale = rows[: max(0, len(rows) - max(0, keep))]
    for row in stale:
        row["content"] = _stub(row, recall_hint)
    return len(stale)


def microcompact(  # noqa: PLR0913  # keyword-only policy knobs
    messages: list[dict[str, Any]],
    budget: TokenBudget,
    backend: TokenizerBackend | None = None,
    *,
    num_tools: int = 0,
    target_fraction: float = 1.0,
    recall_hint: bool = False,
    keep_argument_keys: frozenset[str] = frozenset(),
) -> MicrocompactionResult:
    """Strip old tool-result content without an LLM call.

    Walks messages oldest-first, replacing tool-result content with a
    placeholder until the estimated token count drops below
    ``target_fraction`` of the auto-compact threshold.  The most recent
    ``_MICRO_PRESERVE_TAIL`` messages are never touched.
    """
    if backend is None:
        backend = CharEstimationBackend()

    threshold = int(budget.auto_compact_threshold(num_tools) * target_fraction)
    message_token_counts = [
        _estimate_message_tokens(message, backend) for message in messages
    ]
    tokens_before = sum(message_token_counts)
    tokens_remaining = tokens_before
    if tokens_before <= threshold:
        return MicrocompactionResult(
            messages=list(messages),
            messages_stripped=0,
            tokens_freed=0,
        )

    result: list[dict[str, Any]] = [_copy_message_for_compaction(m) for m in messages]
    stripped = 0
    safe_end = max(0, len(result) - _MICRO_PRESERVE_TAIL)
    call_index = _index_tool_calls(result, stop_index=safe_end)

    for i in range(safe_end):
        msg = result[i]
        role = str(msg.get("role", "")).lower()
        changed_indices: set[int] = set()

        if role == "tool":
            old_content = str(msg.get("content", ""))
            stubbed = old_content == _TOOL_PLACEHOLDER or (
                recall_hint and is_tool_placeholder(old_content)
            )
            if old_content and not stubbed:
                tool_call_id = str(msg.get("tool_call_id") or "")
                msg["content"] = tool_placeholder(tool_call_id, recall_hint=recall_hint)
                changed_indices.add(i)
                changed_indices.update(
                    _strip_matching_tool_call_arguments(
                        result,
                        tool_call_id,
                        call_index=call_index,
                        stop_index=safe_end,
                        keep_keys=keep_argument_keys,
                    )
                )
                stripped += 1
        elif role == "assistant" and isinstance(msg.get("tool_calls"), list):
            old_content = str(msg.get("content", ""))
            if old_content and len(old_content) > _LONG_ASSISTANT_CONTENT_CHARS:
                call_names = [
                    _tool_call_name(c)
                    for c in msg.get("tool_calls", [])
                    if isinstance(c, dict)
                ]
                # Bracketed metadata, not first-person prose: a plain
                # "Calling tool(s): ..." sentence here reads as
                # assistant-authored narration and local models learn to
                # imitate it verbatim in real replies.
                msg["content"] = (
                    f"[compacted: invoked tools {', '.join(call_names) or 'tool'}]"
                )
                changed_indices.add(i)
                stripped += 1

        for changed_index in sorted(changed_indices):
            previous_count = message_token_counts[changed_index]
            updated_count = _estimate_message_tokens(
                result[changed_index],
                backend,
            )
            message_token_counts[changed_index] = updated_count
            tokens_remaining += updated_count - previous_count
        if tokens_remaining <= threshold:
            break

    tokens_after = tokens_remaining
    return MicrocompactionResult(
        messages=result,
        messages_stripped=stripped,
        tokens_freed=max(0, tokens_before - tokens_after),
    )


TOUCHED_FILES_HEADING = "## Files touched this session"
READ_FILES_HEADING = "## Files already read (read-only)"
MAX_TOUCHED_FILES = 40
MAX_READ_FILES = 60
# Scalar path arguments a stubbed call keeps, so a micro pass does not erase which files it touched.
PATH_ARGUMENT_KEYS = frozenset({"path", "file_path", "source", "destination", "moves"})
_MUTATING_TOOLS = frozenset({"write_file", "edit_file", "delete_file", "move_file"})
_READ_TOOLS = frozenset({"read_file"})


@dataclass(frozen=True)
class CompactionPolicy:
    recall_hint: bool = False
    touched_files: bool = False

    @property
    def keep_argument_keys(self) -> frozenset[str]:
        return PATH_ARGUMENT_KEYS if self.touched_files else frozenset()


def compaction_policy(_feature_flags: Mapping[str, Any] | None = None) -> CompactionPolicy:
    return CompactionPolicy(recall_hint=True, touched_files=True)


def _call_arguments(call: dict[str, Any]) -> dict[str, Any]:
    function = call.get("function")
    raw = function.get("arguments") if isinstance(function, dict) else call.get("arguments")
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            return {}
    return raw if isinstance(raw, dict) else {}


def _call_paths(call: dict[str, Any]) -> list[str]:
    if _tool_call_name(call) not in _MUTATING_TOOLS:
        return []
    arguments = _call_arguments(call)
    paths = [arguments.get(key) for key in ("path", "file_path", "source", "destination")]
    for move in arguments.get("moves") or ():
        if isinstance(move, dict):
            paths.extend((move.get("source"), move.get("destination")))
    return [path.strip() for path in paths if isinstance(path, str) and path.strip()]


def _call_read_paths(call: dict[str, Any]) -> list[str]:
    if _tool_call_name(call) not in _READ_TOOLS:
        return []
    arguments = _call_arguments(call)
    paths = [arguments.get(key) for key in ("path", "file_path")]
    return [path.strip() for path in paths if isinstance(path, str) and path.strip()]


def _carried_section_paths(content: str, heading: str) -> list[str]:
    _, found, block = content.rpartition(f"\n{heading}\n")
    if not found:
        return []
    paths: list[str] = []
    for line in block.splitlines():
        if line.startswith("## "):
            break
        if line.startswith("- "):
            path = line[2:].strip()
            if path:
                paths.append(path)
    return paths


def _collect_tool_paths(
    messages: list[dict[str, Any]],
    *,
    heading: str,
    extractor: Any,
    limit: int,
    exclude_paths: frozenset[str] = frozenset(),
) -> list[str]:
    results = [row for row in messages if str(row.get("role", "")).lower() == "tool"]
    failed = {str(row.get("tool_call_id") or "") for row in results if row.get("is_error") is True}
    answered = {str(row.get("tool_call_id") or "") for row in results}
    ordered: list[str] = []
    for row in messages:
        role = str(row.get("role", "")).lower()
        if role == "system":
            ordered.extend(_carried_section_paths(str(row.get("content") or ""), heading))
            continue
        if role != "assistant" or not isinstance(row.get("tool_calls"), list):
            continue
        for call in row["tool_calls"]:
            if not isinstance(call, dict):
                continue
            call_id = str(call.get("id") or call.get("call_id") or call.get("tool_call_id") or "")
            if call_id in answered and call_id not in failed:
                ordered.extend(extractor(call))
    filtered = [path for path in ordered if path not in exclude_paths] if exclude_paths else ordered
    latest = list(dict.fromkeys(reversed(filtered)))[:limit]
    return list(reversed(latest))


def collect_touched_files(messages: list[dict[str, Any]]) -> list[str]:
    """Paths of successful write/edit/move/delete calls, oldest first, latest MAX_TOUCHED_FILES."""
    return _collect_tool_paths(
        messages,
        heading=TOUCHED_FILES_HEADING,
        extractor=_call_paths,
        limit=MAX_TOUCHED_FILES,
    )


def collect_read_files(
    messages: list[dict[str, Any]],
    *,
    exclude_paths: frozenset[str] = frozenset(),
) -> list[str]:
    """Paths of successful read_file calls, oldest first, latest MAX_READ_FILES."""
    return _collect_tool_paths(
        messages,
        heading=READ_FILES_HEADING,
        extractor=_call_read_paths,
        limit=MAX_READ_FILES,
        exclude_paths=exclude_paths,
    )


def read_files_block(paths: list[str]) -> str:
    """The derived read-only ledger appended to a summary row; empty when nothing was read."""
    if not paths:
        return ""
    note = (
        "Already inspected earlier in this session; do not re-read unless checking "
        "an uninspected range or verifying after edits."
    )
    lines = "\n".join(f"- {path}" for path in paths)
    return f"\n\n{READ_FILES_HEADING}\n{note}\n{lines}"


def touched_files_block(paths: list[str]) -> str:
    """The derived block appended to a summary row; empty when nothing was touched."""
    if not paths:
        return ""
    lines = "\n".join(f"- {path}" for path in paths)
    return f"\n\n{TOUCHED_FILES_HEADING}\n{lines}"


def session_files_block(messages: list[dict[str, Any]]) -> str:
    """Append read-only and mutated file ledgers (read-only first so touched stays trailing)."""
    touched = collect_touched_files(messages)
    read_only = collect_read_files(messages, exclude_paths=frozenset(touched))
    return read_files_block(read_only) + touched_files_block(touched)
