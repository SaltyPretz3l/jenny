"""Keep what a turn added to the prompt, so the next turn's prompt only grows.

A local engine reuses only the byte-identical start of the previous request, and
a hybrid or sliding-window model (Ornith 1.5, Glimmer 1.5) reuses nothing once
the prompt changes before its end. The saved chat lacks rows the engine saw (the
``## Turn Context`` row, the loop's notes, a tool result's ``note:`` line), cuts
long tool inputs and reorders calls made together, so a request rebuilt from it
made every follow-up re-read the whole chat.

This module remembers, per chat and in memory only, how the last request looked,
and gives the next one the same rows while the saved history still matches row by
row. The saved history always wins. Its rows are kept here as hashes and are
never put back, and at the first difference (an edited or deleted message, a
compaction, a trimmed result) everything after it comes from the history alone.
A long input returns in full only when the saved copy is that input cut short and
nothing in it looks like a secret.

Local template engines only; sub-agents, chats without an id and turns a host
describes to the model (who asks, in which role: true for that turn) keep nothing.
``JENNY_ENABLE_RETAINED_TURN_ROWS=0`` turns it off.
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
from collections import OrderedDict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Any

from sidecar.ai.config import read_environment_value
from sidecar.ai.context.compaction import (
    _split_leading_system_run,
    is_compaction_summary_content,
)
from sidecar.ai.context.token_budget import resolve_context_window_hint
from sidecar.ai.context.turn_context import (
    local_template_engine,
    trailing_turn_context_enabled,
)
from sidecar.ai.tools.secret_redaction import has_secret_pattern

RETAINED_TURN_ROWS_FLAG = "JENNY_ENABLE_RETAINED_TURN_ROWS"
_MAX_CHATS = 4
_MAX_TURNS = 16  # running, or waiting for an approval
_MAX_ROWS = 4096
# What one chat may keep: 100k characters (about 25k tokens), or 10% of a smaller
# context window at about four characters a token.
_MAX_KEPT_CHARS = 100_000
_WINDOW_SHARE = 0.10
_CHARS_PER_TOKEN = 4
_OUTPUT_TAG = "\n<untrusted_tool_output>\n"
_NOTE_PREFIX = "note: "
# Context blocks this PC's owner writes or sees; any other kind keeps nothing.
_OWN_CONTEXT_KINDS = frozenset({
    "active_file", "git", "personality", "codebase", "linked_session", "workspace_presentation",
    "profile_overview", "board", "chat_tool_notes", "session_evidence", "project_hooks",
})
# A user row carrying one of these came from a person or another agent.
_AUTHORED_KEYS = ("steer", "_subagent_message_id")
# How services/backend/tool-loop-input-sanitization.js shortens a saved tool input.
# A drift there only costs a re-read: the copy stops matching.
SAVED_INPUT_JSON_CHARS = 2048
SAVED_INPUT_STRING_CHARS = 512
SAVED_INPUT_DEPTH = 6
SAVED_INPUT_ITEMS = 64
_SAVED_PREVIEW_KEYS = {"truncated", "preview"}


_ChatKey = tuple[str, str, str]  # session, project, project folder


@dataclass(frozen=True, slots=True)
class RetainedTurn:
    """A turn whose rows may be kept, from its first request to its last leg."""

    chat: _ChatKey
    request_id: str
    said: frozenset[str] | None = None  # the user rows it started with, once its loop starts


@dataclass(frozen=True, slots=True)
class _Row:
    """One row of the last request: a hash, and only the text the saved chat lacks."""

    digest: str
    added: tuple[str, str] | None = None  # (role, content) of a row Jenny added
    note: str = ""
    call_id: str = ""
    arguments: dict[str, Any] | None = None


class _Store:
    """Process memory: the last request of the newest chats, and the turns that began."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.chats: OrderedDict[_ChatKey, tuple[_Row, ...]] = OrderedDict()
        self.turns: OrderedDict[str, RetainedTurn] = OrderedDict()


_STORE = _Store()


def _role(row: Mapping[str, Any]) -> str:
    return str(row.get("role") or "").strip().lower()


def _split_note(row: Mapping[str, Any]) -> tuple[str, str]:
    """A row's text without its tool-result header's ``note:`` line, and that line."""
    content = row.get("content")
    text = content.strip() if isinstance(content, str) else ""
    if _role(row) != "tool":
        return text, ""
    header, tag, body = text.partition(_OUTPUT_TAG)
    start, _, last = header.rpartition("\n")
    if not tag or not start or not last.startswith(_NOTE_PREFIX):
        return text, ""
    return f"{start}{tag}{body}", last


def _shortened(value: Any, depth: int = 0) -> Any:
    if depth >= SAVED_INPUT_DEPTH:
        return "[truncated]"
    if isinstance(value, str):
        cut = value[:SAVED_INPUT_STRING_CHARS]
        return value if len(value) <= SAVED_INPUT_STRING_CHARS else f"{cut}..."
    if isinstance(value, list):
        return [_shortened(item, depth + 1) for item in value[:SAVED_INPUT_ITEMS]]
    if isinstance(value, Mapping):
        items = list(value.items())[:SAVED_INPUT_ITEMS]
        return {str(key): _shortened(item, depth + 1) for key, item in items}
    return value


def saved_tool_input(arguments: Any) -> Any:
    """*arguments* as the saved chat holds them when nothing in them was hidden."""
    if not isinstance(arguments, Mapping) or set(arguments) == _SAVED_PREVIEW_KEYS:
        return arguments
    short = _shortened(arguments)
    text = json.dumps(short, ensure_ascii=False, separators=(",", ":"), default=str)
    if len(text) <= SAVED_INPUT_JSON_CHARS:
        return short
    return {"truncated": True, "preview": f"{text[: SAVED_INPUT_JSON_CHARS - 24]}..."}


def _calls(row: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    calls = row.get("tool_calls")
    return [call for call in calls if isinstance(call, Mapping)] if isinstance(calls, list) else []


def _call_id(call: Mapping[str, Any]) -> str:
    return str(call.get("call_id") or call.get("id") or "")


def _digest(row: Mapping[str, Any]) -> str:
    identity = [
        _role(row),
        _split_note(row)[0],
        str(row.get("tool_call_id") or ""),
        [
            [_call_id(call), str(call.get("name") or ""), saved_tool_input(call.get("arguments"))]
            for call in _calls(row)
        ],
    ]
    text = json.dumps(identity, sort_keys=True, ensure_ascii=False, default=str)
    return hashlib.sha256(text.encode("utf-8", errors="replace")).hexdigest()


def _chat_key(kernel: Any, request_context: Any) -> _ChatKey | None:
    """The chat whose rows this request may keep, or ``None`` when it keeps none."""
    config = getattr(kernel, "_config", None)
    session = str(getattr(request_context, "session_id", None) or "").strip()
    if (
        not session
        or not local_template_engine(config)
        or not trailing_turn_context_enabled(config)
        or int(getattr(request_context, "agent_depth", 0) or 0) > 0
        or read_environment_value(RETAINED_TURN_ROWS_FLAG, "1") == "0"
    ):
        return None
    blocks = getattr(request_context, "context_blocks", None) or ()
    if any(block.get("kind") not in _OWN_CONTEXT_KINDS for block in blocks):
        return None
    # A chat moved to another project must not carry the old one's context along.
    where = getattr(request_context, "execution_context", None)
    project, root = getattr(where, "project_id", None), getattr(where, "root_id", None)
    return session, str(project or ""), str(root or "")


def _store_newest(entries: OrderedDict[Any, Any], key: Any, value: Any, limit: int) -> None:
    entries[key] = value
    entries.move_to_end(key)
    while len(entries) > limit:
        entries.popitem(last=False)


def replay_added_rows(
    kernel: Any, request_context: Any, history: list[dict[str, object]]
) -> list[dict[str, object]]:
    """Begin a turn: *history* with its earlier turns the way the last request showed them.

    The newest user message and what follows it are never matched: that is the turn
    being asked now, which brings its own context row.
    """
    chat = _chat_key(kernel, request_context)
    if chat is None:
        return history
    request_id = str(getattr(request_context, "request_id", None) or "")
    with _STORE.lock:
        _store_newest(_STORE.turns, request_id, RetainedTurn(chat, request_id), _MAX_TURNS)
        trail = _STORE.chats.get(chat, ())
    return _replayed(trail, history)


def preview_added_rows(
    kernel: Any, request_context: Any, history: list[dict[str, object]]
) -> list[dict[str, object]]:
    """*history* as the next message's request would carry it. Begins no turn."""
    chat = _chat_key(kernel, request_context)
    if chat is None:
        return history
    with _STORE.lock:
        trail = _STORE.chats.get(chat, ())
    # The message being written stands last: a send never matches it or what follows it.
    return _replayed(trail, [*history, {"role": "user", "content": ""}])[:-1]


def _replayed(
    trail: Sequence[_Row], history: list[dict[str, object]]
) -> list[dict[str, object]]:
    past = max((i for i, row in enumerate(history) if _role(row) == "user"), default=0)
    rows = list(history)
    merged: list[dict[str, object]] = []
    waiting: list[dict[str, object]] = []
    position = 0
    for known in trail:
        if known.call_id and position < past:
            _bring_call_forward(rows, position, past, known.call_id)
        if position < past and known.digest == _digest(rows[position]):
            merged.extend([*waiting, _as_sent(rows[position], known)])
            waiting = []
            position += 1
        elif known.added is not None:
            waiting.append({"role": known.added[0], "content": known.added[1]})
        else:
            waiting = []  # the history changed here: nothing after this point is known
            break
    return [*merged, *waiting, *rows[position:]] if position else history


def retained_turn(
    kernel: Any, request_context: Any, rows: Sequence[Mapping[str, Any]]
) -> RetainedTurn | None:
    """The turn a loop serves, as it began, or ``None`` when its rows are not kept.

    *rows* is the request as the loop starts. A user row that is not in it, and that no
    person or agent wrote, is one of the loop's notes. An approval resume is a new loop
    of the same turn: its rows are as old as the turn, notes included.
    """
    chat = _chat_key(kernel, request_context)
    if chat is None:
        return None
    said = {_digest(row) for row in rows if _role(row) == "user"}
    with _STORE.lock:
        turn = _STORE.turns.get(str(getattr(request_context, "request_id", None) or ""))
        if turn is None or turn.chat != chat:
            return None
        if turn.said is None:
            said -= {row.digest for row in _STORE.chats.get(chat, ()) if row.added is not None}
            turn = _STORE.turns[turn.request_id] = replace(turn, said=frozenset(said))
        return turn


def _bring_call_forward(
    rows: list[dict[str, object]], start: int, end: int, call_id: str
) -> None:
    """Move one call and its result to *start*, inside the run of calls that begins there.

    The words before calls made together ride on the first of them, whichever that is.
    """
    index = start
    while index + 1 < end and _calls(rows[index]) and _role(rows[index + 1]) == "tool":
        if _call_id(_calls(rows[index])[0]) != call_id:
            index += 2
            continue
        if index > start:
            call, result = rows[index], rows[index + 1]
            first = rows[start]
            if first.get("content") and not call.get("content"):
                call = {**call, "content": first["content"]}
                rows[start] = {key: value for key, value in first.items() if key != "content"}
            del rows[index : index + 2]
            rows[start:start] = [call, result]
        return


def _as_sent(row: dict[str, object], known: _Row) -> dict[str, object]:
    """A saved row with the header note and the full tool input the model saw."""
    if known.arguments is not None:
        return {**row, "tool_calls": [{**_calls(row)[0], "arguments": known.arguments}]}
    if known.note and not _split_note(row)[1]:
        header, tag, body = str(row.get("content") or "").partition(_OUTPUT_TAG)
        return {**row, "content": f"{header}\n{known.note}{tag}{body}"}
    return row


def remember_added_rows(
    kernel: Any, turn: RetainedTurn | None, rows: list[dict[str, Any]]
) -> None:
    """Remember the request a turn ended with (finished, stopped or failed)."""
    if turn is None:
        return
    conversation = _split_leading_system_run(rows)[1]
    trail = _trail(conversation, turn.said or frozenset()) if len(conversation) <= _MAX_ROWS else []
    fits = _kept_chars(trail) <= _kept_chars_limit(kernel)
    with _STORE.lock:
        if _STORE.turns.get(turn.request_id) is not turn:
            return  # a memory was withdrawn since the turn began
        _STORE.chats.pop(turn.chat, None)
        if trail and fits:
            _store_newest(_STORE.chats, turn.chat, tuple(trail), _MAX_CHATS)


def _holds_secret(arguments: Mapping[str, Any]) -> bool:
    text = json.dumps(arguments, ensure_ascii=False, default=str)
    # Unescaped, or the "n" of a line break joins the word after it.
    return has_secret_pattern(re.sub(r"\\[nrt]", "\n", text).replace('\\"', '"'))


def _trail(conversation: Sequence[Mapping[str, Any]], said: frozenset[str]) -> list[_Row]:
    trail: list[_Row] = []
    for row in conversation:
        digest, role, content = _digest(row), _role(row), row.get("content")
        looped = (
            role == "user"
            and digest not in said
            and not any(field in row for field in _AUTHORED_KEYS)
        )
        if isinstance(content, str) and (
            looped or (role == "system" and not is_compaction_summary_content(content))
        ):
            # An empty context row only held a place; the engine never saw it.
            if content:
                trail.append(_Row(digest, added=(role, content)))
            continue
        calls = _calls(row)
        single = calls[0] if len(calls) == 1 else {}
        sent = single.get("arguments")
        full = sent if isinstance(sent, dict) and saved_tool_input(sent) != sent else None
        if full and _holds_secret(full):
            full = None  # past the cut, the saved copy looks the same with it taken out
        trail.append(_Row(digest, None, _split_note(row)[1], _call_id(single), full))
    return trail


def _kept_chars(trail: Sequence[_Row]) -> int:
    return sum(
        len(row.note)
        + (len(row.added[1]) if row.added else 0)
        + (len(json.dumps(row.arguments, default=str)) if row.arguments else 0)
        for row in trail
    )


def _kept_chars_limit(kernel: Any) -> int:
    window = resolve_context_window_hint(
        getattr(kernel, "_engine", None), getattr(kernel, "_config", None)
    )
    if not window:
        return _MAX_KEPT_CHARS
    return min(_MAX_KEPT_CHARS, int(window * _CHARS_PER_TOKEN * _WINDOW_SHARE))


def forget_added_rows() -> None:
    """Drop every chat's rows, and every begun turn's: a withdrawn memory may be in them."""
    with _STORE.lock:
        _STORE.chats.clear()
        _STORE.turns.clear()


__all__ = [
    "RETAINED_TURN_ROWS_FLAG",
    "RetainedTurn",
    "forget_added_rows",
    "remember_added_rows",
    "replay_added_rows",
    "retained_turn",
    "saved_tool_input",
]
