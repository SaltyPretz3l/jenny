"""Isolated per-attempt guidance queue drain and prompt-assembly ack (row 257 Section B).

Parent mid-turn steering (``user_steers.py``) explicitly skips sub-agents. This module
handles the inverse: only sub-agent tool loops drain the active ``ChildControlRecord``'s
private queue at each safe iteration boundary (including iteration 1 for a queued child),
tag appended rows internally, and acknowledge ``included`` vs ``not_delivered`` strictly
against the messages that actually survived prompt assembly / compaction before calling
the provider. Never logs raw message text, never grants new permissions, and never
extends the iteration budget.
"""

from __future__ import annotations

import logging
from typing import Any

from sidecar.runtime.diagnostics import log_event
from sidecar.runtime.subagent_control_dispatch import current_active_child_control

logger = logging.getLogger(__name__)
MESSAGE_ID_FIELD = "_subagent_message_id"


def drain_child_messages(loop: Any, iteration: int) -> int:
    """Append queued owner guidance to a child loop's ``working_messages``."""
    if not getattr(loop, "is_sub_agent_request", False):
        return 0
    record = current_active_child_control()
    if record is None:
        return 0
    items = record.drain_pending_messages()
    if not items:
        return 0
    for item in items:
        content = f"[Parent message] {item.text}" if item.sender == "parent" else item.text
        loop.working_messages.append(
            {"role": "user", "content": content, MESSAGE_ID_FIELD: item.action_id}
        )
    log_event(
        logger,
        logging.INFO,
        component="ai.router",
        event="ai.router.subagent_messages_drained",
        message="Queued guidance appended to sub-agent working messages.",
        status="active",
        data={"count": len(items), "iteration": int(iteration)},
        request_id=getattr(loop, "request_id", None),
        session_id=getattr(loop, "session_id", None),
    )
    return len(items)


def prepare_child_generation_messages(
    loop: Any,
    raw_messages: Any,
    *,
    retry: bool = False,
) -> Any:
    """Strip internal message tags and ack surviving IDs against the active child record."""
    if not getattr(loop, "is_sub_agent_request", False) or not isinstance(raw_messages, list):
        return raw_messages
    surviving: set[str] = set()
    cleaned: list[Any] = []
    for entry in raw_messages:
        if isinstance(entry, dict) and MESSAGE_ID_FIELD in entry:
            copy = dict(entry)
            msg_id = str(copy.pop(MESSAGE_ID_FIELD, "") or "").strip()
            if msg_id:
                surviving.add(msg_id)
            cleaned.append(copy)
        else:
            cleaned.append(entry)
    record = current_active_child_control()
    if record is not None:
        iteration = int(getattr(getattr(loop, "runtime", None), "current_iteration", 0) or 0)
        if retry:
            record.reconcile_prompt_assembly(surviving_action_ids=surviving, iteration=iteration)
        else:
            record.acknowledge_prompt_assembly(surviving_action_ids=surviving, iteration=iteration)
    return cleaned


__all__ = [
    "MESSAGE_ID_FIELD",
    "drain_child_messages",
    "prepare_child_generation_messages",
]
