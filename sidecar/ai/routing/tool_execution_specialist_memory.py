"""The ``memory`` tool of a specialist's helper (row 257 Wave 5).

Same tool name and actions as Jenny's own, different store: every call reads and writes the
one namespace Electron put in the request. Nothing the model sends chooses a namespace, so
``scope`` and ``always_on`` have no meaning here and are ignored. Text of a note never
reaches a log.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from sidecar.ai.memory.store_specialist import SpecialistAuthor, SpecialistNamespace

MAX_LISTED = 40
DEFAULT_RECALL_LIMIT = 5
MAX_RECALL_LIMIT = 8
_SENTENCES = {
    "paused": "Saving is off for this chat, so nothing was changed.",
    "approval_required": (
        "The user approves changes to this specialist's notes, so nothing was changed. "
        "Say in your answer what should be corrected."
    ),
    "full": "This specialist's notes are full. Forget one first.",
    "project_archived": "This project's memories are archived, so nothing was saved.",
    "not_found": "None of your own notes has that id.",
    "no_update": "Notes are not edited: forget this one, then remember the corrected text.",
    "unavailable": "Your notes are unavailable right now.",
}


def _own_memory(context: Any) -> Any:
    specialist = getattr(getattr(context, "runtime_helper", None), "specialist", None)
    return getattr(specialist, "memory", None)


def run_specialist_memory(kernel: Any, action: str, arguments: dict[str, Any], context: Any) -> Any:
    """One call's ``_Result``; ``None`` when this request is not a specialist with notes."""
    own = _own_memory(context)
    if own is None:
        return None
    from sidecar.ai.routing.tool_execution_memory import _refused

    service = getattr(getattr(kernel, "_memory_store", None), "specialists", None)
    if service is None or getattr(context, "session_offline_lockdown", False) is True:
        return _refused("unavailable", success=False, sentence=_SENTENCES["unavailable"])
    namespace = SpecialistNamespace(
        origin=own.origin, specialist_id=own.specialist_id, project_id=own.project_id,
        scope=own.scope,
    )
    return _ACTIONS[action](service, namespace, own, arguments, context)


def _refuse(reason: str) -> Any:
    from sidecar.ai.routing.tool_execution_memory import _refused

    return _refused(reason, sentence=_SENTENCES[reason])


def _remember(service: Any, namespace: Any, own: Any, arguments: Any, context: Any) -> Any:
    from sidecar.ai.routing.tool_execution_memory import _Result, _text_argument

    text = _text_argument(arguments, "remember")
    if own.capture == "off":
        return _refuse("paused")
    session = str(context.session_id or "")
    status, row = service.remember(
        namespace, text, needs_approval=own.capture == "ask",
        author=SpecialistAuthor(
            definition_sha256=own.definition_sha256, resource_class=own.resource_class,
            attempt_id=session, session_id=context.runtime_helper.parent_session_id,
        ),
    )
    if row is None:
        return _refuse(status)
    output = {
        "saved": f"Saved to your own notes [id {row.id}]: {row.lesson_text}",
        "pending": f"Waiting for the user's approval: {row.lesson_text}",
        "duplicate": f"Already in your notes [id {row.id}]: {row.lesson_text}",
    }[status]
    return _Result(
        output=output, status="pending_approval" if status == "pending" else "saved",
        duplicate=status == "duplicate", committed=status == "saved", preview=row.lesson_text,
        scope="specialist",
    )


def _forget(service: Any, namespace: Any, own: Any, arguments: Any, _context: Any) -> Any:
    from sidecar.ai.routing.tool_execution_memory import _id_argument, _Result

    memory_id = _id_argument(arguments, "forget")
    if own.capture == "off":
        return _refuse("paused")
    if own.capture == "ask":
        return _refuse("approval_required")
    if not service.delete(memory_id, namespace=namespace):
        return _refuse("not_found")
    return _Result(
        output=f"Forgot your note [id {memory_id}].", status="saved", committed=True,
        scope="specialist",
    )


def _rows(rows: list[Any], total: int) -> Any:
    from sidecar.ai.routing.tool_execution_memory import _Result

    lines = [f"[id {row.id}] {row.lesson_text}" for row in rows]
    if total > len(rows):
        lines.append(f"({total - len(rows)} older notes not shown; use recall to find one)")
    return _Result(output="\n".join(lines) if lines else "You have no notes that match.",
                   status="ok", scope="specialist")


def _recall(service: Any, namespace: Any, own: Any, arguments: Any, _context: Any) -> Any:
    from sidecar.ai.routing.tool_execution_memory import _invalid

    query = arguments.get("query")
    if not isinstance(query, str) or not query.strip():
        raise _invalid("memory recall needs a non-empty 'query'")
    limit = arguments.get("limit", DEFAULT_RECALL_LIMIT)
    if isinstance(limit, bool) or not isinstance(limit, int):
        limit = DEFAULT_RECALL_LIMIT
    rows = service.recall(
        namespace, query.strip(), limit=max(1, min(limit, MAX_RECALL_LIMIT)),
        resource_class=own.resource_class,
    )
    return _rows(rows, len(rows))


def _list(service: Any, namespace: Any, own: Any, _arguments: Any, _context: Any) -> Any:
    rows = service.active(namespace, resource_class=own.resource_class)
    return _rows(rows[:MAX_LISTED], len(rows))


_ACTIONS: dict[str, Callable[..., Any]] = {
    "remember": _remember,
    "update": lambda *_args: _refuse("no_update"),
    "forget": _forget,
    "recall": _recall,
    "list": _list,
}


__all__ = ["run_specialist_memory"]
