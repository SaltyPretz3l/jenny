"""Internal tool/observation audit layer (Phase 6).

Provides a typed audit-event DTO (``ToolObservationEvent``) and a bounded
per-turn store (``ToolObservationStore``) that records routing-layer
transitions without modifying the public protocol or the persisted
``turn_events[]`` log.

Audit events are internal-only:
- They are not in ``sidecar/protocol.py``.
- They are not in ``ALLOWED_NOTIFICATION_METHODS``.
- They are not a ``turn_events[]`` kind.
- They are surfaced solely through ``harness.inspect`` →
  ``runtime.recent_tool_observations[]`` for diagnostics + reconstruction.

The store mirrors ``sidecar/runtime/turn_diagnostics.TurnDiagnosticsStore``
exactly: an ``OrderedDict`` of per-turn buffers, a single ``Lock``, and a
FIFO eviction policy. See the Phase 6 plan for the locked design.
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
from collections import OrderedDict, deque
from dataclasses import dataclass, field, replace
from typing import Any, Deque

KIND_MODEL_TOOL_REQUESTED = "model_tool_requested"
KIND_TOOL_EXECUTION_STARTED = "tool_execution_started"
KIND_TOOL_EXECUTION_OBSERVED = "tool_execution_observed"
KIND_TOOL_EXECUTION_FAILED = "tool_execution_failed"
KIND_USER_APPROVAL_REQUESTED = "user_approval_requested"
KIND_USER_APPROVAL_REJECTED = "user_approval_rejected"
KIND_MODEL_VISIBLE_TEXT_DELTA = "model_visible_text_delta"
KIND_MODEL_REASONING_DELTA = "model_reasoning_delta"
KIND_TURN_COMPLETED = "turn_completed"
KIND_TURN_FAILED = "turn_failed"

ALL_KINDS: frozenset[str] = frozenset(
    {
        KIND_MODEL_TOOL_REQUESTED,
        KIND_TOOL_EXECUTION_STARTED,
        KIND_TOOL_EXECUTION_OBSERVED,
        KIND_TOOL_EXECUTION_FAILED,
        KIND_USER_APPROVAL_REQUESTED,
        KIND_USER_APPROVAL_REJECTED,
        KIND_MODEL_VISIBLE_TEXT_DELTA,
        KIND_MODEL_REASONING_DELTA,
        KIND_TURN_COMPLETED,
        KIND_TURN_FAILED,
    }
)

_TOOL_EVENT_KINDS = frozenset(
    {
        KIND_MODEL_TOOL_REQUESTED,
        KIND_TOOL_EXECUTION_STARTED,
        KIND_TOOL_EXECUTION_OBSERVED,
        KIND_TOOL_EXECUTION_FAILED,
    }
)
_STREAMING_DELTA_KINDS = frozenset(
    {
        KIND_MODEL_REASONING_DELTA,
        KIND_MODEL_VISIBLE_TEXT_DELTA,
    }
)
_MICRO_READ_MAX_LINES = 20
_VOLATILE_TOOL_ARGUMENT_KEYS = frozenset(
    {
        "session_id",
        "request_id",
        "trace_id",
        "tool_call_id",
        "api_version",
        "_jenny_session_id",
        "_jenny_idempotency_key",
        # Model-authored explanation shown on the approval card; it never
        # changes what the tool does, so two calls differing only in their
        # purpose text are the same call for the repeat-call guardrail.
        "purpose",
    }
)


@dataclass(frozen=True)
class ToolObservationEvent:
    """Typed audit event recorded at routing-layer transitions.

    Public fields are surfaced via ``to_payload()`` and through
    ``runtime.recent_tool_observations[]``. Underscore-prefixed fields are
    implementation details and never leave the store.
    """

    kind: str
    request_id: str
    turn_id: str | None = None
    tool_call_id: str | None = None
    tool_name: str | None = None
    summary: str = ""
    error_code: str | None = None
    sequence: int = 0
    _argument_fingerprint: str = ""
    _micro_read_target: str = ""
    _result_digest: str = ""
    _pending_result: bool = False

    def to_payload(self) -> dict[str, Any]:
        """Return the public-payload dict (underscore-prefixed fields stripped)."""
        return {
            "kind": self.kind,
            "request_id": self.request_id,
            "turn_id": self.turn_id,
            "tool_call_id": self.tool_call_id,
            "tool_name": self.tool_name,
            "summary": self.summary,
            "error_code": self.error_code,
            "sequence": self.sequence,
        }


@dataclass
class _TurnBuffer:
    request_id: str
    turn_id: str | None
    events: Deque[ToolObservationEvent] = field(default_factory=deque)
    non_delta_events: Deque[ToolObservationEvent] = field(default_factory=deque)
    next_sequence: int = 1


class ToolObservationStore:
    """Thread-safe bounded per-turn audit store.

    Mirrors ``TurnDiagnosticsStore``: ``OrderedDict`` keyed by ``request_id``,
    FIFO eviction when ``max_retained_turns`` is exceeded, and per-turn
    ``deque(maxlen=max_events_per_turn)`` for fast bounded inserts.

    A failure inside any method is allowed to raise — callers must wrap in
    ``try/except``. ``LoopRuntime.observe()`` is the canonical guard.
    """

    def __init__(
        self,
        *,
        max_events_per_turn: int = 200,
        max_retained_turns: int = 64,
    ) -> None:
        self._lock = threading.Lock()
        self._turns: "OrderedDict[str, _TurnBuffer]" = OrderedDict()
        self._max_events_per_turn = max(int(max_events_per_turn or 200), 1)
        self._max_retained_turns = max(int(max_retained_turns or 64), 1)
        self._latest_request_id: str | None = None
        self._event_eviction_count = 0
        self._turn_eviction_count = 0

    def ensure_turn(
        self,
        *,
        request_id: str,
        turn_id: str | None = None,
    ) -> None:
        """Create a turn buffer once while preserving approval-resume history."""

        normalized = str(request_id or "").strip()
        if not normalized:
            return
        normalized_turn_id = str(turn_id).strip() if turn_id is not None else None
        with self._lock:
            existing = self._turns.get(normalized)
            if existing is not None:
                if existing.turn_id is None and normalized_turn_id:
                    existing.turn_id = normalized_turn_id
                self._turns.move_to_end(normalized)
                self._latest_request_id = normalized
                return
            self._turns[normalized] = _TurnBuffer(
                request_id=normalized,
                turn_id=normalized_turn_id,
                events=deque(maxlen=self._max_events_per_turn),
                non_delta_events=deque(maxlen=self._max_events_per_turn),
                next_sequence=1,
            )
            self._latest_request_id = normalized
            self._prune_locked()

    def record(self, event: ToolObservationEvent) -> None:
        """Append ``event`` to its turn's buffer.

        Assigns a monotonic per-turn ``sequence`` (overwriting whatever the
        caller passed). Lazily creates the buffer when ``ensure_turn`` was
        skipped — defensive for early-emit scenarios.
        """
        normalized = str(event.request_id or "").strip()
        if not normalized:
            return
        with self._lock:
            buffer = self._turns.get(normalized)
            newly_created = buffer is None
            if buffer is None:
                buffer = _TurnBuffer(
                    request_id=normalized,
                    turn_id=event.turn_id,
                    events=deque(maxlen=self._max_events_per_turn),
                    non_delta_events=deque(maxlen=self._max_events_per_turn),
                    next_sequence=1,
                )
                self._turns[normalized] = buffer
                self._prune_locked()
            sequence = buffer.next_sequence
            buffer.next_sequence = sequence + 1
            turn_id = event.turn_id if event.turn_id is not None else buffer.turn_id
            stamped = replace(
                event,
                request_id=normalized,
                turn_id=turn_id,
                sequence=sequence,
            )
            if len(buffer.events) >= self._max_events_per_turn:
                self._event_eviction_count += 1
            buffer.events.append(stamped)
            if stamped.kind not in _STREAMING_DELTA_KINDS:
                buffer.non_delta_events.append(stamped)
            if not newly_created:
                self._turns.move_to_end(normalized)
            self._latest_request_id = normalized

    def recent_events(
        self,
        *,
        request_id: str,
        limit: int = 50,
        exclude_deltas: bool = False,
    ) -> tuple[ToolObservationEvent, ...]:
        normalized = str(request_id or "").strip()
        if not normalized:
            return ()
        bounded = max(int(limit or 0), 0)
        if bounded == 0:
            return ()
        with self._lock:
            buffer = self._turns.get(normalized)
            if buffer is None:
                return ()
            source = buffer.non_delta_events if exclude_deltas else buffer.events
            events = tuple(source)
        if len(events) <= bounded:
            return events
        return events[-bounded:]

    def recent_events_for_latest_turn(
        self,
        *,
        limit: int = 50,
    ) -> tuple[str | None, tuple[ToolObservationEvent, ...]]:
        """Return ``(latest_request_id, events)`` under a single lock.

        Keeps the ``harness.inspect`` payload path to a single lock acquisition.
        """
        bounded = max(int(limit or 0), 0)
        with self._lock:
            request_id = self._latest_request_id
            if not request_id or bounded == 0:
                return request_id, ()
            buffer = self._turns.get(request_id)
            if buffer is None:
                return request_id, ()
            events = tuple(buffer.events)
        if len(events) <= bounded:
            return request_id, events
        return request_id, events[-bounded:]

    def retention_snapshot(self) -> dict[str, Any]:
        with self._lock:
            event_count = sum(len(buffer.events) for buffer in self._turns.values())
            return {
                "max_events_per_turn": self._max_events_per_turn,
                "max_retained_turns": self._max_retained_turns,
                "retained_turn_count": len(self._turns),
                "retained_event_count": event_count,
                "event_eviction_count": self._event_eviction_count,
                "turn_eviction_count": self._turn_eviction_count,
            }

    def _prune_locked(self) -> None:
        while len(self._turns) > self._max_retained_turns:
            oldest_request_id, _ = next(iter(self._turns.items()))
            self._turns.pop(oldest_request_id, None)
            self._turn_eviction_count += 1
            if self._latest_request_id == oldest_request_id:
                self._latest_request_id = next(reversed(self._turns), None)


def micro_read_target(tool_name: str | None, arguments: Any) -> str:
    """Return normalized file path when *arguments* is a tiny ``read_file`` slice.

    Returns ``""`` for non-``read_file`` calls, full reads without an explicit
    ``limit``, or normal paginated reads (``limit > _MICRO_READ_MAX_LINES``).
    """
    if str(tool_name or "").strip() != "read_file" or not isinstance(arguments, dict):
        return ""
    path = str(arguments.get("path") or "").strip().replace("\\", "/")
    if not path:
        return ""
    raw_limit = arguments.get("limit")
    if isinstance(raw_limit, bool) or raw_limit is None:
        return ""
    parsed_limit: int | None = None
    if isinstance(raw_limit, int):
        parsed_limit = raw_limit
    elif isinstance(raw_limit, float) and raw_limit.is_integer():
        parsed_limit = int(raw_limit)
    elif isinstance(raw_limit, str) and raw_limit.strip().isdigit():
        parsed_limit = int(raw_limit.strip())
    if parsed_limit is None or not (1 <= parsed_limit <= _MICRO_READ_MAX_LINES):
        return ""
    return path


def tool_argument_fingerprint(arguments: Any) -> str:
    """Return a stable hash of semantic tool arguments without retaining them."""

    if isinstance(arguments, dict):
        filtered = {
            str(key): value
            for key, value in arguments.items()
            if not str(key).startswith("_")
            and str(key) not in _VOLATILE_TOOL_ARGUMENT_KEYS
        }
    else:
        filtered = arguments
    payload = json.dumps(filtered, sort_keys=True, default=str, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


_VOLATILE_RESULT_KEYS = frozenset({
    "pid", "timestamp", "started_at", "finished_at", "completed_at", "updated_at",
    "created_at", "elapsed", "elapsed_ms", "elapsed_seconds", "duration_ms",
    "duration_seconds", "runtime_seconds",
})
_RESULT_TIMESTAMP = re.compile(
    r"\b\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?"
    r"(?:[Zz]|[+-]\d{2}:?\d{2})?\b"
)
_RESULT_DURATION = re.compile(r"\b(?:\d+:\d{2}:\d{2}(?:\.\d+)?|\d+(?:\.\d+)?(?:ms|s))\b")


def _stable_result_value(value: Any) -> Any:
    if isinstance(value, dict):
        return {
            key: _stable_result_value(item)
            for key, item in value.items() if key not in _VOLATILE_RESULT_KEYS
        }
    if isinstance(value, list):
        return [_stable_result_value(item) for item in value]
    return value


def is_pending_tool_output(output: str) -> bool:
    """True when *output* is a JSON wait-state payload (running/queued/pending)."""
    if not output or not output.lstrip().startswith("{"):
        return False
    try:
        value = json.loads(output)
    except (ValueError, RecursionError):
        return False
    return isinstance(value, dict) and value.get("state") in ("running", "queued", "pending")


def is_pending_tool_outcome(outcome: Any) -> bool:
    """True when *outcome* represents an in-flight wait poll (job or monitor)."""
    if outcome is None:
        return False
    output = str(getattr(outcome, "output", "") or "")
    if is_pending_tool_output(output):
        return True
    metadata = getattr(outcome, "metadata", None)
    if isinstance(metadata, dict):
        monitor = metadata.get("monitor")
        if isinstance(monitor, dict) and monitor.get("terminal") is False:
            return True
    return False


def result_digest(output: str) -> str:
    """Hash semantic output, ignoring volatile result fields and text timings."""
    if not output:
        return ""
    try:
        stable = _stable_result_value(json.loads(output))
        normalized = json.dumps(stable, sort_keys=True, separators=(",", ":"))
    except (ValueError, RecursionError):  # deep JSON can parse yet overflow the normaliser
        normalized = _RESULT_TIMESTAMP.sub("<timestamp>", output)
        normalized = _RESULT_DURATION.sub("<duration>", normalized)
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()[:16]


def observation_signature(event: ToolObservationEvent) -> str:
    """Return an argument-aware semantic signature for ``event``.

    Tool observations use a redacted argument fingerprint. Older or synthetic
    producers fall back to ``tool_call_id`` so unrelated calls fail open.
    ``summary`` remains excluded because its wording is diagnostic-only.
    """

    tool_identity = ""
    if event.kind in _TOOL_EVENT_KINDS:
        tool_identity = str(event._argument_fingerprint or "").strip()
        if not tool_identity:
            call_id = str(event.tool_call_id or "").strip()
            tool_identity = (
                f"call:{call_id}" if call_id else f"event:{event.sequence}"
            )
    parts = [
        str(event.kind or ""),
        str(event.tool_name or ""),
        str(event.error_code or ""),
        tool_identity,
    ]
    if event._result_digest:
        parts.append(str(event._result_digest))
    payload = "|".join(parts)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def recent_observations_payload(
    store: ToolObservationStore | None,
    *,
    request_id: str | None,
    limit: int = 50,
) -> list[dict[str, Any]]:
    """Return the recent observations for ``request_id`` as public payloads.

    Returns ``[]`` when the store is None, the request_id is missing, or
    no events have been recorded for it. The returned list is sorted by
    insertion order (i.e., monotonic ``sequence``).
    """
    if store is None:
        return []
    normalized = str(request_id or "").strip()
    if not normalized:
        return []
    try:
        events = store.recent_events(request_id=normalized, limit=limit)
    except Exception:  # noqa: BLE001  # telemetry
        return []
    return [event.to_payload() for event in events]


__all__ = [
    "ALL_KINDS",
    "KIND_MODEL_REASONING_DELTA",
    "KIND_MODEL_TOOL_REQUESTED",
    "KIND_MODEL_VISIBLE_TEXT_DELTA",
    "KIND_TOOL_EXECUTION_FAILED",
    "KIND_TOOL_EXECUTION_OBSERVED",
    "KIND_TOOL_EXECUTION_STARTED",
    "KIND_TURN_COMPLETED",
    "KIND_TURN_FAILED",
    "KIND_USER_APPROVAL_REJECTED",
    "KIND_USER_APPROVAL_REQUESTED",
    "ToolObservationEvent",
    "ToolObservationStore",
    "is_pending_tool_outcome",
    "is_pending_tool_output",
    "micro_read_target",
    "observation_signature",
    "recent_observations_payload",
    "result_digest",
    "tool_argument_fingerprint",
]
