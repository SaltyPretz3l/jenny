"""Per-attempt subagent control records, stop fencing, and isolated message queues (row 257)."""

from __future__ import annotations

import threading
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable

OWNER_STOP_REASON = "owner_stopped"
MAX_CHILD_MESSAGES = 8
MAX_CHILD_MESSAGE_BYTES = 4 * 1024
MAX_ACTION_OUTCOMES = 64
MAX_ACTION_ID_CHARS = 120
MAX_ID_CHARS = 512


def _new_attempt_id() -> str:
    return f"att_{uuid.uuid4().hex[:16]}"


@dataclass(frozen=True)
class ChildMessageItem:
    """One accepted plain-text guidance message for a single helper attempt."""

    action_id: str
    text: str
    sequence: int
    sender: str = "owner"


@dataclass
class ChildControlRecord:
    """Authoritative sidecar-side lifecycle and control latch for one child attempt."""

    parent_request_id: str
    session_id: str
    tool_call_id: str
    task_id: str
    agent_id: str
    ordinal: int
    mode: str = "read"
    attempt_id: str = field(default_factory=_new_attempt_id)
    helper_id: str = ""
    # Row 257 1F: the task runs as an Electron helper session, which reads owner messages as
    # mail, never this queue.
    runtime_helper: bool = False
    state: str = "queued"  # queued | running | stopping | settled
    stop_requested: bool = False
    stop_reason: str | None = None
    settled_status: str | None = None
    settled_reason: str | None = None
    cleanup_confirmed: bool = False
    tool_fence_closed: bool = False
    output_suppressed: bool = False
    route_bound: bool = False
    provider: str = ""
    model: str = ""
    reasoning_effort: str | None = None
    _child_cancel: Any = field(default=None, repr=False)
    _pending_messages: list[ChildMessageItem] = field(default_factory=list, repr=False)
    _in_flight_messages: list[ChildMessageItem] = field(default_factory=list, repr=False)
    _included_ids: set[str] = field(default_factory=set, repr=False)
    # Row 257 1D: owner messages a unified helper read as mail in its own session.
    _mail_guidance: int = field(default=0, repr=False)
    _not_delivered_ids: set[str] = field(default_factory=set, repr=False)
    _last_assembled_iteration: int = 0
    _last_assembled_ids: set[str] = field(default_factory=set, repr=False)
    _accepted_message_count: int = 0
    _message_sequence: int = 0
    _actions: dict[str, tuple[str, dict[str, Any]]] = field(default_factory=dict, repr=False)
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)
    _on_message_status: Callable[[dict[str, Any]], None] | None = field(default=None, repr=False)

    def _record_action_locked(
        self, action_id: str, digest: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        if len(self._actions) >= MAX_ACTION_OUTCOMES and action_id not in self._actions:
            self._actions.pop(next(iter(self._actions)), None)
        frozen = dict(payload)
        self._actions[action_id] = (digest, frozen)
        return dict(frozen)

    def _lookup_action_locked(self, action_id: str, digest: str) -> dict[str, Any] | None:
        existing = self._actions.get(action_id)
        if existing is None:
            return None
        prior_digest, prior_payload = existing
        if prior_digest != digest:
            return {
                "ok": False,
                "status": "rejected",
                "reason": "action_id_conflict",
                "attempt_id": self.attempt_id,
            }
        return dict(prior_payload)

    def matches_target(
        self, *, session_id: str, tool_call_id: str, task_id: str, agent_id: str, attempt_id: str
    ) -> bool:
        return (
            self.session_id == session_id
            and self.tool_call_id == tool_call_id
            and self.task_id == task_id
            and self.agent_id == agent_id
            and self.attempt_id == attempt_id
        )

    def is_stop_requested(self) -> bool:
        with self._lock:
            return self.stop_requested

    def is_owner_stopped(self) -> bool:
        with self._lock:
            return self.stop_requested and self.stop_reason == OWNER_STOP_REASON

    def is_fenced(self) -> bool:
        with self._lock:
            return self.tool_fence_closed or self.output_suppressed or self.state == "settled"

    def bind_route(
        self, *, provider: str, model: str, reasoning_effort: str | None = None
    ) -> tuple[bool, list[str]]:
        """Bind or verify the child's resolved route before any provider call."""
        norm_provider = str(provider or "").strip()
        norm_model = str(model or "").strip()
        dropped: list[str] = []
        callback: Callable[[dict[str, Any]], None] | None = None
        changed = True
        with self._lock:
            if (
                self.route_bound
                and (self._pending_messages or self._accepted_message_count > 0)
                and (self.provider != norm_provider or self.model != norm_model)
            ):
                dropped = [item.action_id for item in self._pending_messages]
                self._pending_messages.clear()
                self._not_delivered_ids.update(dropped)
                callback = self._on_message_status
                changed = False
            self.provider = norm_provider
            self.model = norm_model
            self.reasoning_effort = reasoning_effort
            self.route_bound = bool(norm_provider and norm_model)
        if dropped and callable(callback):
            self._emit_statuses(callback, dropped, status="not_delivered", reason="route_changed")
        return changed, dropped

    def attach_handle(self, child_cancel: Any) -> tuple[bool, str | None]:
        """Atomically attach ``child_cancel`` unless a stop already won."""
        with self._lock:
            if self.stop_requested or self.state == "settled":
                reason = self.stop_reason or OWNER_STOP_REASON
                should_cancel = True
            else:
                self._child_cancel = child_cancel
                self.state = "running"
                reason = None
                should_cancel = False
        if should_cancel:
            if child_cancel is not None and callable(getattr(child_cancel, "cancel", None)):
                child_cancel.cancel(reason=reason or OWNER_STOP_REASON)
            return False, reason
        return True, None

    def request_stop(self, *, action_id: str, digest: str) -> dict[str, Any]:
        """Latch an owner stop for this attempt only; never cancels the parent."""
        child_cancel = None
        with self._lock:
            cached = self._lookup_action_locked(action_id, digest)
            if cached is not None:
                return cached
            if self.mode == "write":
                return self._record_action_locked(action_id, digest, {
                    "ok": False, "status": "rejected",
                    "reason": "write_helper_unsupported", "attempt_id": self.attempt_id,
                })
            if self.state == "settled":
                return self._record_action_locked(action_id, digest, {
                    "ok": False, "status": "already_settled", "reason": "already_settled",
                    "attempt_id": self.attempt_id, "terminal_status": self.settled_status,
                    "terminal_reason": self.settled_reason,
                })
            if self.stop_requested:
                return self._record_action_locked(action_id, digest, {
                    "ok": True, "status": "stopping",
                    "already_requested": True, "attempt_id": self.attempt_id,
                })
            self.stop_requested = True
            self.stop_reason = OWNER_STOP_REASON
            self.tool_fence_closed = True
            self.output_suppressed = True
            self.state = "stopping"
            child_cancel = self._child_cancel
            outcome = self._record_action_locked(action_id, digest, {
                "ok": True, "status": "stopping", "attempt_id": self.attempt_id,
            })
        if child_cancel is not None and callable(getattr(child_cancel, "cancel", None)):
            child_cancel.cancel(reason=OWNER_STOP_REASON)
        return outcome

    def _message_refusal_locked(self, expected_provider: str, expected_model: str) -> str | None:
        checks = (
            (self.runtime_helper, "helper_unavailable"),
            (self.mode == "write", "write_helper_unsupported"),
            (self.state == "settled", "already_settled"),
            (self.stop_requested or self.tool_fence_closed or self.state == "stopping", "stopping"),
            (self.state == "queued" and not self.route_bound, "route_unbound"),
            (
                bool(expected_provider and expected_provider != self.provider)
                or bool(expected_model and expected_model != self.model),
                "route_mismatch",
            ),
            (self._accepted_message_count >= MAX_CHILD_MESSAGES, "queue_full"),
        )
        return next((reason for condition, reason in checks if condition), None)

    def enqueue_message(  # noqa: PLR0913 - keyword-only message inputs.
        self,
        *,
        action_id: str,
        text: str,
        digest: str,
        expected_provider: str = "",
        expected_model: str = "",
        sender: str = "owner",
    ) -> dict[str, Any]:
        """Accept one bounded plain-text message into this attempt's isolated queue."""
        with self._lock:
            cached = self._lookup_action_locked(action_id, digest)
            if cached is not None:
                return cached
            refusal = self._message_refusal_locked(expected_provider, expected_model)
            if refusal is not None:
                return self._record_action_locked(action_id, digest, {
                    "ok": False, "status": "not_delivered", "reason": refusal,
                    "attempt_id": self.attempt_id, "action_id": action_id,
                })
            self._accepted_message_count += 1
            self._message_sequence += 1
            seq = self._message_sequence
            norm_sender = "parent" if sender == "parent" else "owner"
            self._pending_messages.append(
                ChildMessageItem(action_id=action_id, text=text, sequence=seq, sender=norm_sender)
            )
            return self._record_action_locked(action_id, digest, {
                "ok": True, "status": "queued", "attempt_id": self.attempt_id,
                "action_id": action_id, "sequence": seq, "provider": self.provider,
                "model": self.model, "remaining": MAX_CHILD_MESSAGES - self._accepted_message_count,
            })

    def drain_pending_messages(self) -> list[ChildMessageItem]:
        """Move queued guidance to in-flight for prompt assembly of the next generation."""
        with self._lock:
            if self.stop_requested or self.state == "settled" or not self._pending_messages:
                return []
            items = list(self._pending_messages)
            self._pending_messages.clear()
            self._in_flight_messages.extend(items)
            return items

    def acknowledge_prompt_assembly(
        self, *, surviving_action_ids: set[str], iteration: int
    ) -> tuple[list[str], list[str]]:
        """Acknowledge only messages that survived prompt assembly into the outgoing request."""
        with self._lock:
            if self.stop_requested or self.state == "settled" or not self._in_flight_messages:
                return [], []
            included: list[str] = []
            dropped: list[str] = []
            for item in self._in_flight_messages:
                if item.action_id in surviving_action_ids:
                    self._included_ids.add(item.action_id)
                    included.append(item.action_id)
                else:
                    self._not_delivered_ids.add(item.action_id)
                    dropped.append(item.action_id)
            self._in_flight_messages.clear()
            self._last_assembled_iteration = int(iteration)
            self._last_assembled_ids = set(included)
            callback = self._on_message_status
        if callable(callback):
            if included:
                self._emit_statuses(
                    callback, included, status="included", reason="", iteration=iteration
                )
            if dropped:
                self._emit_statuses(
                    callback, dropped, status="not_delivered",
                    reason="truncated_from_prompt", iteration=iteration,
                )
        return included, dropped

    def reconcile_prompt_assembly(
        self, *, surviving_action_ids: set[str], iteration: int
    ) -> list[str]:
        """Downgrade any message dropped by overflow-recovery compaction in the same iteration."""
        with self._lock:
            if (
                self.stop_requested
                or self.state == "settled"
                or not self._last_assembled_ids
                or self._last_assembled_iteration != int(iteration)
            ):
                return []
            dropped = [aid for aid in self._last_assembled_ids if aid not in surviving_action_ids]
            if not dropped:
                return []
            for aid in dropped:
                self._included_ids.discard(aid)
                self._not_delivered_ids.add(aid)
            self._last_assembled_ids -= set(dropped)
            callback = self._on_message_status
        if callable(callback):
            self._emit_statuses(
                callback, dropped, status="not_delivered",
                reason="truncated_from_prompt", iteration=iteration,
            )
        return dropped

    def settle(
        self, *, status: str, terminal_reason: str | None = None, cleanup_confirmed: bool = True
    ) -> tuple[str, str | None, list[str]]:
        """Commit one authoritative terminal state and retire the child handle."""
        with self._lock:
            if self.state == "settled":
                return str(self.settled_status or status), self.settled_reason, []
            self.state = "settled"
            self.tool_fence_closed = True
            self.cleanup_confirmed = bool(cleanup_confirmed)
            self._child_cancel = None
            parent_cancelled = (
                status == "cancelled" and terminal_reason and terminal_reason != OWNER_STOP_REASON
            )
            if (
                self.stop_requested
                and self.stop_reason == OWNER_STOP_REASON
                and not parent_cancelled
            ):
                self.settled_status = "cancelled"
                self.settled_reason = OWNER_STOP_REASON
            else:
                self.settled_status = status
                self.settled_reason = terminal_reason
            undelivered = [
                item.action_id for item in (*self._pending_messages, *self._in_flight_messages)
            ]
            self._pending_messages.clear()
            self._in_flight_messages.clear()
            self._not_delivered_ids.update(undelivered)
            callback = self._on_message_status
            final_status = str(self.settled_status)
            final_reason = self.settled_reason
            drop_reason = (
                OWNER_STOP_REASON
                if final_reason == OWNER_STOP_REASON
                else "settled_before_inclusion"
            )
        if undelivered and callable(callback):
            self._emit_statuses(callback, undelivered, status="not_delivered", reason=drop_reason)
        return final_status, final_reason, undelivered

    def included_message_count(self) -> int:
        with self._lock:
            return len(self._included_ids) + self._mail_guidance

    def note_mail_guidance(self, count: int) -> None:
        """Record the owner messages a unified helper's own turn read (row 257 1D)."""
        with self._lock:
            self._mail_guidance = max(self._mail_guidance, count)

    def _emit_statuses(
        self,
        callback: Callable[[dict[str, Any]], None],
        action_ids: list[str],
        *,
        status: str,
        reason: str,
        iteration: int | None = None,
    ) -> None:
        try:
            payload: dict[str, Any] = {
                "request_id": self.parent_request_id,
                "session_id": self.session_id,
                "tool_call_id": self.tool_call_id,
                "child_task_id": self.task_id,
                "child_agent_id": self.agent_id,
                "attempt_id": self.attempt_id,
                "action_ids": list(action_ids),
                "status": status,
            }
            if reason:
                payload["reason"] = reason
            if iteration is not None:
                payload["iteration"] = int(iteration)
            callback(payload)
        except Exception:  # noqa: BLE001 - notification failure never breaks child execution.
            pass


class SubagentControlRegistry:
    """Thread-safe registry of live ``ChildControlRecord``s owned by one parent turn."""

    def __init__(self) -> None:
        self._records: dict[str, ChildControlRecord] = {}
        self._by_attempt: dict[str, ChildControlRecord] = {}
        self._lock = threading.Lock()
        self._retired = False

    def register(self, record: ChildControlRecord) -> ChildControlRecord:
        with self._lock:
            if self._retired:
                raise RuntimeError("subagent control registry is retired")
            self._records[record.task_id] = record
            self._by_attempt[record.attempt_id] = record
        return record

    def get(self, task_id: str) -> ChildControlRecord | None:
        with self._lock:
            return self._records.get(task_id)

    def get_by_attempt(self, attempt_id: str) -> ChildControlRecord | None:
        with self._lock:
            return self._by_attempt.get(attempt_id)

    def list_records(self) -> list[ChildControlRecord]:
        with self._lock:
            return list(self._records.values())

    def retire_batch(
        self, task_ids: list[str] | tuple[str, ...], *, parent_cancelled: bool = False
    ) -> None:
        with self._lock:
            records = [self._records.pop(tid, None) for tid in task_ids]
            for rec in records:
                if rec is not None:
                    self._by_attempt.pop(rec.attempt_id, None)
        for rec in records:
            if rec is not None:
                reason = (
                    OWNER_STOP_REASON
                    if (rec.is_owner_stopped() and not parent_cancelled)
                    else "cancelled"
                )
                rec.settle(status="cancelled", terminal_reason=reason, cleanup_confirmed=True)

    def retire_all(self) -> None:
        with self._lock:
            self._retired = True
            records = list(self._records.values())
            self._records.clear()
            self._by_attempt.clear()
        for rec in records:
            rec.settle(status="cancelled", terminal_reason="cancelled", cleanup_confirmed=True)


__all__ = [
    "ChildControlRecord",
    "ChildMessageItem",
    "MAX_ACTION_ID_CHARS",
    "MAX_ACTION_OUTCOMES",
    "MAX_CHILD_MESSAGES",
    "MAX_CHILD_MESSAGE_BYTES",
    "MAX_ID_CHARS",
    "OWNER_STOP_REASON",
    "SubagentControlRegistry",
]
