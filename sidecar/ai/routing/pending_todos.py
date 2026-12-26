"""The loop's handling of the model's ``todo_write`` checklist.

The model tracks multi-step work with ``todo_write`` and the user watches the
list in the Session rail as live progress. Three behaviours keep it working:

- Open items keep the turn going. An empty completion after a tool batch
  normally winds the turn down with a tools-stripped summary; with items still
  open on the turn's latest list that ends the work early (owner session
  2026-10-31: the user had to type "go"). A post-tool continuation retry is
  used instead, tools kept, naming the open items; see
  ``continuation_available`` for its budget.
- A stale list gets a reminder. Owner transcripts (2026-12-15) showed one list
  update per ~27 tool calls, one list left at "0/7" for 270 calls: after
  ``STALE_CALLS_LIMIT`` calls with no update while items are open, one short
  row asks for the update.
- A final reply with items still open gets one closeout per turn: the reply is
  set aside and the next generation asks for the update (offered only
  ``todo_write`` when prompt caching is off), then the model gives its reply
  again. Steps it did not do stay open.

``JENNY_ENABLE_CHECKLIST_NUDGES=0`` disables the reminder and the closeout.
"""

from __future__ import annotations

import json
import logging
import time
from typing import Any

from sidecar.ai.config import read_environment_value
from sidecar.ai.routing.heuristic_fires import emit_heuristic_fire
from sidecar.ai.routing.loop_event_emit import emit_stream_reset_for_retry
from sidecar.ai.routing.write_progress import _schema_name
from sidecar.ai.tools.sanitization import sanitize_assistant_output
from sidecar.runtime.diagnostics import log_event

logger = logging.getLogger("sidecar.ai.routing.tool_loop")

TODO_WRITE_TOOL = "todo_write"
EMPTY_WITH_PENDING_TODOS_TRIGGER = "empty_with_pending_todos"
_COMPLETED = "completed"
_NUDGE_ITEMS = 3
_NUDGE_ITEM_CHARS = 160
MAX_POST_TOOL_CONTINUATIONS = 3
CHECKLIST_NUDGES_FLAG = "JENNY_ENABLE_CHECKLIST_NUDGES"
# Owner pick 2026-12-15: 12 calls (fewer reminders over 8 or 5).
STALE_CALLS_LIMIT = 12
MAX_STALE_REMINDERS = 6
READ_GRACE_SECONDS = 60
CLOSEOUT_PREFIX = "Before you finish: your checklist still shows"
_MAX_REPLY_CHARS = 16_000


def _pending_in(output: object) -> list[str]:
    try:
        document = json.loads(str(output or ""))
    except (TypeError, ValueError):
        return []
    if not isinstance(document, dict) or document.get("cleared") is True:
        return []
    todos = document.get("todos")
    if not isinstance(todos, list):
        return []
    return [
        " ".join(str(item.get("content") or "").split())
        for item in todos
        if isinstance(item, dict) and str(item.get("status") or "pending").strip() != _COMPLETED
    ]


def _latest_index(outcomes: Any) -> int | None:
    """Index of the latest successful ``todo_write`` outcome, else None."""
    for index in range(len(outcomes) - 1, -1, -1):
        outcome = outcomes[index]
        if (
            str(getattr(outcome, "tool_name", "") or "").strip() == TODO_WRITE_TOOL
            and getattr(outcome, "success", False) is True
        ):
            return index
    return None


def _latest_list(outcomes: Any) -> tuple[int, list[str]] | None:
    """(index, open items) of the latest successful ``todo_write``, else None."""
    rows = list(outcomes or ())
    index = _latest_index(rows)
    if index is None:
        return None
    return index, _pending_in(getattr(rows[index], "output", ""))


def pending_todo_items(outcomes: list[Any]) -> list[str]:
    """Open items on the turn's latest successful ``todo_write`` list, in order.

    The tool returns ``{"count", "todos": [{content, status}]}``, or
    ``{"cleared": true}`` once every item is completed. Anything else is read
    as nothing pending.
    """
    latest = _latest_list(outcomes)
    return latest[1] if latest is not None else []


def _listed(items: list[str]) -> str:
    listed = "\n".join(f"- {item[:_NUDGE_ITEM_CHARS]}" for item in items[:_NUDGE_ITEMS] if item)
    extra = len(items) - min(len(items), _NUDGE_ITEMS)
    more = f"\n- ...and {extra} more" if extra > 0 else ""
    return f"{listed}{more}"


def _nudge(items: list[str]) -> str:
    return (
        "[Harness note, not a message from the user] Your todo list still has "
        f"{len(items)} pending item(s):\n{_listed(items)}\n"
        "Continue the pending todo items now, using tools. Do not stop to report "
        "progress until they are done or you are blocked; update the list with "
        "todo_write as items complete."
    )


def continue_pending_todos(loop: Any, iteration: int) -> bool:
    """Spend a post-tool continuation on open todo items.

    The caller has already established the completion is empty after tools,
    a continuation is available and an iteration remains. Returns ``True``
    when the retry was queued (the caller returns ``None`` to re-generate).
    """
    items = pending_todo_items(loop.outcomes)
    if not items:
        return False
    trigger = EMPTY_WITH_PENDING_TODOS_TRIGGER
    queue_post_tool_retry(
        loop,
        trigger=trigger,
        nudge=_nudge(items),
        log_data={
            "iteration": iteration,
            "trigger": trigger,
            "pending_todo_count": len(items),
            "outcome_count": len(loop.outcomes),
        },
    )
    return True


def continuation_available(loop: Any) -> bool:
    """Whether a post-tool continuation retry may be spent now.

    One retry per stall: the first is always available; a spent retry re-arms
    once the model has made progress since it (a successful tool call), up to
    ``MAX_POST_TOOL_CONTINUATIONS`` per turn. Without progress a second stall
    falls back, so the loop cannot re-ask the same empty history forever (owner
    session 2026-12-13: a stall at iteration 66, 27 productive iterations after
    the turn's only retry, ended a long build with the deterministic dump).
    """
    spent = loop.post_tool_continuations
    if spent == 0:
        return True
    if spent >= MAX_POST_TOOL_CONTINUATIONS:
        return False
    return any(outcome.success for outcome in loop.outcomes[loop.post_tool_continuation_mark:])


def queue_post_tool_retry(loop: Any, *, trigger: str, nudge: str, log_data: dict[str, Any]) -> None:
    """Spend a post-tool continuation: regenerate with *nudge*, tools kept.

    Shared by every post-tool recovery trigger (``tool_loop_finalize``) so the
    retry's heuristic fire, stream reset and log line cannot drift apart.
    """
    import sidecar.ai.routing.tool_loop as _tl_hub

    loop.post_tool_continuations += 1
    loop.post_tool_continuation_mark = len(loop.outcomes)
    _tl_hub.heuristic_fires.emit_heuristic_fire(
        loop.runtime, "post_tool_recovery", trigger=trigger, action="retry"
    )
    _tl_hub.loop_event_emit.emit_stream_reset_for_retry(
        loop.runtime, loop.streamed_event_types, reason="post_tool_restart"
    )
    _tl_hub.log_event(
        logger,
        logging.WARNING,
        component="ai.router",
        event="ai.router.post_tool_recovery_retry",
        message=(
            f"Post-tool response needs recovery ({trigger}); retrying with "
            "continuation guidance."
        ),
        status="retry",
        data={**log_data, "continuation": loop.post_tool_continuations},
        request_id=loop.request_id,
    )
    loop.working_messages.append({"role": "user", "content": nudge})


# -- Stale-list reminder and end-of-turn closeout -------------------------------


def _checklist_nudges_enabled() -> bool:
    return read_environment_value(CHECKLIST_NUDGES_FLAG, "1") != "0"


def _todo_write_offered(loop: Any) -> bool:
    contract = getattr(loop, "tool_contract", None)
    return TODO_WRITE_TOOL in set(getattr(contract, "available_names", ()) or ())


def _stale_reminder(count: int, items: list[str]) -> str:
    return (
        f"[Harness note, not a message from the user] Your checklist has not been "
        f"updated in {count} tool calls and still shows {len(items)} open step(s):\n"
        f"{_listed(items)}\n"
        "If a step changed, update the whole list with todo_write. "
        "If still on the same step, continue without rewriting an unchanged list."
    )


def _checklist_still_progressing(loop: Any, outcomes: list[Any], index: int, mark: int) -> bool:
    # Keep the 12-call floor. Give productive bursts up to a minute, at most one
    # extra interval. A repeat of the same read is not evidence of progress.
    if getattr(loop, "_checklist_last_change", None) != index:
        loop._checklist_last_change = index
        loop._checklist_changed_at = time.monotonic()
    recent = outcomes[mark:]
    elapsed = time.monotonic() - loop._checklist_changed_at
    within_grace = STALE_CALLS_LIMIT <= len(recent) < 2 * STALE_CALLS_LIMIT
    if elapsed >= READ_GRACE_SECONDS or not within_grace:
        return False
    reads = {"read_file", "grep_search", "glob_files", "git_diff", "git_log", "git_show",
             "list_dir"}
    distinct = {
        str(item.output)[:512] for item in recent
        if getattr(item, "success", False) and getattr(item, "tool_name", "") in reads
    }
    return len(distinct) >= STALE_CALLS_LIMIT // 2


def _last_changed_index(outcomes: list[Any]) -> int | None:
    index = _latest_index(outcomes)
    while index is not None:
        try:
            result = json.loads(str(outcomes[index].output))
        except (ValueError, AttributeError):
            return index
        if not isinstance(result, dict) or result.get("unchanged") is not True:
            return index
        previous = _latest_index(outcomes[:index])
        if previous is None:
            return index
        index = previous
    return None


def stale_checklist_reminder(loop: Any) -> dict[str, object] | None:
    """The reminder row once the open list is ``STALE_CALLS_LIMIT`` calls old.

    Counted from the loop's outcomes. The next reminder needs another full run
    of calls after the newer of the latest list update and the previous
    reminder; a resumed loop seeds its mark at the outcomes it carries, so a
    resume never reminds before ``STALE_CALLS_LIMIT`` new calls. Not in Plan
    Mode (its list is a planning aid) or for sub-agents, like the closeout.
    """
    if (
        getattr(loop, "plan_mode", False)
        or getattr(loop, "is_sub_agent_request", False)
        or not _checklist_nudges_enabled()
        or not _todo_write_offered(loop)
    ):
        return None
    sent = int(getattr(loop, "_checklist_reminders_sent", 0) or 0)
    if sent >= MAX_STALE_REMINDERS:
        return None
    outcomes = getattr(loop, "outcomes", None) or []
    index = _last_changed_index(outcomes)
    if index is None:
        return None
    mark = max(int(getattr(loop, "_checklist_reminder_mark", 0) or 0), index + 1)
    progressing = _checklist_still_progressing(loop, outcomes, index, mark)
    if progressing or len(outcomes) - mark < STALE_CALLS_LIMIT:
        return None
    items = _pending_in(getattr(outcomes[index], "output", ""))
    if not items:
        return None
    calls_since_update = len(outcomes) - index - 1
    loop._checklist_changed_at = time.monotonic()
    loop._checklist_reminder_mark = len(outcomes)
    loop._checklist_reminders_sent = sent + 1
    emit_heuristic_fire(
        getattr(loop, "runtime", None), "checklist_stale_reminder",
        calls=calls_since_update, open_items=len(items),
    )
    log_event(
        logger,
        logging.INFO,
        component="ai.router",
        event="ai.router.checklist_stale_reminder",
        message="Reminded the model to update a checklist left stale with open steps.",
        status="nudged",
        data={"calls_since_update": calls_since_update, "open_items": len(items)},
        request_id=getattr(loop, "request_id", None),
    )
    return {"role": "system", "content": _stale_reminder(calls_since_update, items)}


def append_stale_checklist_reminder(loop: Any) -> None:
    """One-line seam for the tool phase: append the reminder row when due."""
    row = stale_checklist_reminder(loop)
    if row is not None:
        loop.working_messages.append(row)


def _closeout_text(items: list[str]) -> str:
    return (
        f"{CLOSEOUT_PREFIX} {len(items)} open step(s):\n{_listed(items)}\n"
        "Call todo_write now with the whole list so it matches what you actually did: "
        "mark the steps you finished as completed and leave the steps you did not do "
        "open. Then give your final reply again in full; the user sees only that one."
    )


def _closeout_this_turn(loop: Any) -> bool:
    """Seen on this loop, or in this turn's rows (an approval resume is a new loop)."""
    if getattr(loop, "_checklist_closeout_done", False):
        return True
    latest = str(getattr(loop, "latest_user_content", "") or "")
    for message in reversed(getattr(loop, "working_messages", None) or ()):
        if not isinstance(message, dict) or message.get("role") != "user":
            continue
        content = message.get("content")
        if isinstance(content, str) and content.startswith(CLOSEOUT_PREFIX):
            return True
        if latest and content == latest:
            return False
    return False


def final_checklist_closeout(loop: Any, result: Any, iteration: int) -> bool:
    """Once a turn, a final reply with open steps first brings the list up to date.

    True when the loop should generate again: the reply is kept in the model's
    history and set aside on the loop (an empty completion afterwards ends on
    it, see ``finish_with_set_aside_reply``), the user's view of it is
    discarded by the stream reset (as for the promise nudge), and the next
    generation asks for the update. It needs two iterations: the update and
    the reply again. Like the promise nudge it runs before
    ``_handle_final_response``'s own retries, so a reply those would retry can
    spend the turn's closeout.
    """
    if not _checklist_nudges_enabled() or _closeout_this_turn(loop):
        return False
    if (
        loop.plan_mode
        or loop.is_sub_agent_request
        or not _todo_write_offered(loop)
        or loop.runtime.remaining_tool_calls <= 0
    ):
        return False
    finish_reason = str(getattr(result, "finish_reason", "") or "").strip().lower()
    if (
        finish_reason not in {"", "stop"}
        or result.inband_tool_call_parse_failed
        or loop._is_continuable_checkpoint(result)
        or iteration + 1 >= loop.iteration_total + loop.loop_cap.pending_extension()
    ):
        return False
    items = pending_todo_items(loop.outcomes)
    if not items:
        return False
    reply = sanitize_assistant_output(str(result.content or ""), max_chars=_MAX_REPLY_CHARS)
    if not reply.strip():
        return False
    loop._checklist_closeout_done = True
    loop._checklist_gate_next = True
    loop._checklist_set_aside_reply = reply.strip()
    loop._checklist_set_aside_mark = len(loop.outcomes)
    emit_heuristic_fire(loop.runtime, "checklist_closeout", open_items=len(items))
    emit_stream_reset_for_retry(loop.runtime, loop.streamed_event_types, reason="checklist_update")
    loop.working_messages.append({"role": "assistant", "content": reply.strip()})
    loop.working_messages.append({"role": "user", "content": _closeout_text(items)})
    log_event(
        logger,
        logging.INFO,
        component="ai.router",
        event="ai.router.checklist_closeout",
        message="Asked the model to bring its checklist up to date before its final reply.",
        status="nudged",
        data={"iteration": iteration, "open_items": len(items)},
        request_id=loop.request_id,
        session_id=loop.session_id,
    )
    return True


def finish_with_set_aside_reply(loop: Any, result: Any) -> Any | None:
    """An empty completion after the closeout ends on the reply it set aside.

    Without this the empty-completion continuation would push a model that
    stopped on purpose back to work ("continue the pending items") and the
    reply the user already saw would never come back. Only while every call
    since the closeout was a ``todo_write``: after other work the set-aside
    reply may be stale and the ordinary handling applies.
    """
    reply = str(getattr(loop, "_checklist_set_aside_reply", "") or "")
    if not reply or str(getattr(result, "content", "") or "").strip():
        return None
    mark = int(getattr(loop, "_checklist_set_aside_mark", 0) or 0)
    if any(
        str(getattr(outcome, "tool_name", "") or "").strip() != TODO_WRITE_TOOL
        for outcome in loop.outcomes[mark:]
    ):
        return None
    loop._checklist_set_aside_reply = ""
    return loop._finish_text(
        reply, completion_source="model", reason=loop._final_reason("final_response")
    )


def gated_generation_payload(loop: Any, payload: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Consume an armed closeout gate for one generation.

    With prompt caching on (the default), the identical payload is kept:
    changing the tools prefix would discard the cached prompt, as in
    ``tool_loop_cycle_recovery.discovery_generation_payload``, and the closeout
    instruction alone asks for the update. Without it, the step is offered only
    ``todo_write``; the gate never empties the payload.
    """
    if not getattr(loop, "_checklist_gate_next", False):
        return payload
    loop._checklist_gate_next = False
    if getattr(loop, "prompt_cache_enabled", False):
        return payload
    gated = [schema for schema in payload if _schema_name(schema) == TODO_WRITE_TOOL]
    return gated or payload
