"""Client-side prefix-stability meter for local prompt caches.

llama-server and Ollama reuse only the longest byte-identical prefix of the
previous request. This module records, per cache source key, the ordered
layout of the last model request (tool schemas, system-prompt sections,
message rows) as hashes and character counts, and reports where the next
request first diverges from it. It never stores content and never changes a
request; the router pairs its verdict with the server's reused-token count.
"""

from __future__ import annotations

import hashlib
import json
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any, Mapping, Sequence

from sidecar.ai.config import read_environment_value
from sidecar.ai.context.prompt_cache import StructuredSystemPrompt
from sidecar.ai.context.turn_context import TURN_CONTEXT_BASE_KEY, TURN_CONTEXT_HEADER

_MAX_SOURCES = 16
# A request longer than this folds its remaining rows into one tail segment,
# so the retained layout stays bounded however long a chat grows.
_MAX_SEGMENTS = 2048
_MAX_CHANGED_LABELS = 8

DIVERGENCE_FIRST = "first"
DIVERGENCE_IDENTICAL = "identical"
DIVERGENCE_APPEND = "append"
DIVERGENCE_BREAK = "break"

CACHE_TTL_5MIN_SECONDS = 5 * 60
CACHE_TTL_1HOUR_SECONDS = 60 * 60
CACHE_BREAK_MIN_TOKEN_DROP = 2000
CACHE_BREAK_DROP_RATIO = 0.95
CACHE_BREAK_KIND_CLIENT = "client_break"
CACHE_BREAK_KIND_EXPECTED_TOOLS = "expected_tools"
CACHE_BREAK_KIND_SERVER_EVICTION = "server_eviction"
_LOCAL_ENGINE_TYPES = frozenset({"ollama", "vllm", "openai-compatible"})
_EXPECTED_TOOL_LOAD_LABELS = frozenset({"tools", "system:executable_tools"})


def prefix_meter_enabled() -> bool:
    """Default-on kill switch for the diagnostic-only prefix meter."""
    return read_environment_value("JENNY_ENABLE_PREFIX_METER", "1") != "0"


@dataclass(frozen=True)
class Segment:
    label: str
    digest: str
    chars: int
    ephemeral_turn_context: bool = False


@dataclass(frozen=True)
class PrefixObservation:
    """Where this request's layout first differs from the previous one."""

    divergence: str
    segment_count: int
    common_segments: int
    reusable_chars: int
    total_chars: int
    first_changed: str
    changed_system_sections: tuple[str, ...]
    tools_changed: bool
    only_tools_and_executable_changed: bool = False
    turn_context_only_shift: bool = False

    @property
    def predicted_reuse_ratio(self) -> float:
        if self.total_chars <= 0:
            return 0.0
        return round(self.reusable_chars / self.total_chars, 4)

    def to_dict(self) -> dict[str, Any]:
        return {
            "divergence": self.divergence,
            "segment_count": self.segment_count,
            "common_segments": self.common_segments,
            "reusable_chars": self.reusable_chars,
            "total_chars": self.total_chars,
            "predicted_reuse_ratio": self.predicted_reuse_ratio,
            "first_changed": self.first_changed,
            "changed_system_sections": list(self.changed_system_sections),
            "tools_changed": self.tools_changed,
        }


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", errors="replace")).hexdigest()[:24]


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=str)


def _message_segment(index: int, message: Mapping[str, Any]) -> Segment:
    role = str(message.get("role") or "").strip().lower() or "unknown"
    # Images are opaque objects; their count is the only stable projection.
    projected = {key: value for key, value in message.items() if key != "images"}
    images = message.get("images")
    if isinstance(images, list) and images:
        projected["images"] = len(images)
    tool_calls = message.get("tool_calls")
    if isinstance(tool_calls, list) and tool_calls:
        # A saved call repeats its id as call_id; no engine sends it.
        projected["tool_calls"] = [
            {key: value for key, value in call.items() if key != "call_id"}
            if isinstance(call, Mapping) else call
            for call in tool_calls
        ]
    text = _canonical(projected)
    content = message.get("content")
    chars = len(content) if isinstance(content, str) else len(text)
    if isinstance(tool_calls, list) and tool_calls:
        chars += len(_canonical(tool_calls))
    ephemeral_turn_context = TURN_CONTEXT_BASE_KEY in message or (
        isinstance(content, str) and content.startswith(TURN_CONTEXT_HEADER)
    )
    return Segment(
        label=f"msg[{index}]:{role}",
        digest=_digest(text),
        chars=chars,
        ephemeral_turn_context=ephemeral_turn_context,
    )


def _system_segments(system_prompt: Any) -> list[Segment]:
    if isinstance(system_prompt, StructuredSystemPrompt):
        return [
            Segment(
                label=f"system:{section.name}",
                digest=_digest(section.content),
                chars=len(section.content),
            )
            for section in system_prompt.sections
            if section.content
        ]
    text = str(system_prompt or "")
    return [Segment(label="system", digest=_digest(text), chars=len(text))] if text else []


def request_layout(
    *,
    system_prompt: Any,
    tool_schemas: Sequence[Mapping[str, Any]] | None,
    messages: Sequence[Mapping[str, Any]],
) -> tuple[Segment, ...]:
    """Return the ordered segment layout of one model request.

    The tools segment is always present and leads because the common local
    chat templates (Qwen, Hermes) render the tool block inside the first system
    turn, so a tool-list change breaks the cache from the top whichever way a
    template orders the two.
    """
    segments: list[Segment] = []
    schemas = [dict(schema) for schema in (tool_schemas or []) if isinstance(schema, Mapping)]
    text = _canonical(schemas)
    segments.append(Segment(label="tools", digest=_digest(text), chars=len(text) if schemas else 0))
    segments.extend(_system_segments(system_prompt))
    for index, message in enumerate(messages):
        if isinstance(message, Mapping):
            segments.append(_message_segment(index, message))
    if len(segments) > _MAX_SEGMENTS:
        head = segments[: _MAX_SEGMENTS - 1]
        tail = segments[_MAX_SEGMENTS - 1 :]
        segments = [
            *head,
            Segment(
                label="msg[tail]",
                digest=_digest("".join(segment.digest for segment in tail)),
                chars=sum(segment.chars for segment in tail),
            ),
        ]
    return tuple(segments)


def _segments_match(
    before: Segment,
    after: Segment,
    *,
    shifted: bool,
    allow_expected_tool_labels: bool,
) -> bool:
    """Return True when a prior segment aligns with a current segment."""
    if (
        allow_expected_tool_labels
        and not shifted
        and before.label in _EXPECTED_TOOL_LOAD_LABELS
        and after.label == before.label
    ):
        return True
    if shifted:
        return (
            before.digest == after.digest
            and before.label.rsplit(":", 1)[-1] == after.label.rsplit(":", 1)[-1]
        )
    return before.label == after.label and before.digest == after.digest


def _previous_aligns_with_current(
    previous: Sequence[Segment],
    current: Sequence[Segment],
    *,
    allow_expected_tool_labels: bool,
) -> bool:
    """Return True when every prior segment aligns with ``current``, allowing
    at most one dropped ephemeral ``## Turn Context`` row in ``previous``.
    """
    prev_idx = 0
    curr_idx = 0
    skipped_turn_context = False
    while prev_idx < len(previous):
        before = previous[prev_idx]
        if curr_idx >= len(current):
            if not skipped_turn_context and before.ephemeral_turn_context:
                skipped_turn_context = True
                prev_idx += 1
                continue
            return False
        after = current[curr_idx]
        if _segments_match(
            before,
            after,
            shifted=skipped_turn_context,
            allow_expected_tool_labels=allow_expected_tool_labels,
        ):
            prev_idx += 1
            curr_idx += 1
            continue
        if not skipped_turn_context and before.ephemeral_turn_context:
            skipped_turn_context = True
            prev_idx += 1
            continue
        return False
    return True


def compare_layouts(
    previous: Sequence[Segment] | None,
    current: Sequence[Segment],
) -> PrefixObservation:
    total_chars = sum(segment.chars for segment in current)
    if previous is None:
        return PrefixObservation(
            divergence=DIVERGENCE_FIRST,
            segment_count=len(current),
            common_segments=0,
            reusable_chars=0,
            total_chars=total_chars,
            first_changed="",
            changed_system_sections=(),
            tools_changed=False,
        )
    common = 0
    for before, after in zip(previous, current, strict=False):
        if before.label != after.label or before.digest != after.digest:
            break
        common += 1
    if common == len(previous) == len(current):
        divergence = DIVERGENCE_IDENTICAL
    elif common == len(previous):
        divergence = DIVERGENCE_APPEND
    else:
        divergence = DIVERGENCE_BREAK
    first_changed = current[common].label if common < len(current) else ""
    if divergence == DIVERGENCE_BREAK and common >= len(current):
        first_changed = "truncated"
    previous_by_occurrence = _digests_by_occurrence(previous)
    changed_sections = tuple(
        dict.fromkeys(
            label.removeprefix("system:")
            for (label, nth), digest in _digests_by_occurrence(current).items()
            if label.startswith("system") and previous_by_occurrence.get((label, nth)) != digest
        )
    )[:_MAX_CHANGED_LABELS]
    tools_changed = _label_digest(previous, "tools") != _label_digest(current, "tools")
    only_tools_and_executable_changed = False
    if (
        divergence == DIVERGENCE_BREAK
        and (tools_changed or changed_sections == ("executable_tools",))
        and set(changed_sections).issubset({"executable_tools"})
    ):
        # True when every prior segment outside ``tools`` and
        # ``system:executable_tools`` aligns with ``current`` (allowing at most
        # one dropped ephemeral ``## Turn Context`` row across user turns):
        # covers both mid-turn ``tool_search`` un-deferral and the next-turn
        # ``## Executable Tools`` catch-up.
        only_tools_and_executable_changed = _previous_aligns_with_current(
            previous, current, allow_expected_tool_labels=True
        )
    turn_context_only_shift = False
    if (
        divergence == DIVERGENCE_BREAK
        and not tools_changed
        and not changed_sections
        and common < len(previous)
        and previous[common].ephemeral_turn_context
    ):
        # Across user turns, Electron does not replay the prior turn's
        # ephemeral trailing ``## Turn Context`` row in canonical history.
        # If skipping that single row aligns every remaining prior segment
        # byte-for-byte with ``current[common:]``, the client did NOT break
        # the cached prefix.
        turn_context_only_shift = _previous_aligns_with_current(
            previous, current, allow_expected_tool_labels=False
        )
    return PrefixObservation(
        divergence=divergence,
        segment_count=len(current),
        common_segments=common,
        reusable_chars=sum(segment.chars for segment in current[:common]),
        total_chars=total_chars,
        first_changed=first_changed if divergence == DIVERGENCE_BREAK else "",
        changed_system_sections=changed_sections,
        tools_changed=tools_changed,
        only_tools_and_executable_changed=only_tools_and_executable_changed,
        turn_context_only_shift=turn_context_only_shift,
    )


def _digests_by_occurrence(segments: Sequence[Segment]) -> dict[tuple[str, int], str]:
    """Key each segment by label and occurrence; the builder repeats section names."""
    seen: dict[str, int] = {}
    keyed: dict[tuple[str, int], str] = {}
    for segment in segments:
        nth = seen.get(segment.label, 0)
        seen[segment.label] = nth + 1
        keyed[(segment.label, nth)] = segment.digest
    return keyed


def _label_digest(segments: Sequence[Segment], label: str) -> str | None:
    for segment in segments:
        if segment.label == label:
            return segment.digest
    return None


@dataclass(frozen=True)
class CacheBreakVerdict:
    """Unified provider-truth + client-prefix cache-break classification."""

    detected: bool
    kind: str
    reason: str
    previous_reused_tokens: int | None
    reused_tokens: int | None
    first_changed: str
    changed_categories: tuple[str, ...]


@dataclass
class _BreakState:
    previous_reused_tokens: int | None = None
    last_timestamp: float | None = None
    baseline_reset_reason: str | None = None


def _changed_categories_from_observation(observation: PrefixObservation) -> tuple[str, ...]:
    categories: list[str] = []
    if observation.tools_changed:
        categories.append("tools")
    for section in observation.changed_system_sections:
        label = f"system:{section}" if not section.startswith("system") else section
        if label not in categories:
            categories.append(label)
    if observation.first_changed and observation.first_changed not in categories:
        categories.append(observation.first_changed)
    return tuple(categories)


def _cloud_ttl_suppression_reason(
    engine_type: str,
    *,
    client_prefix_clean: bool,
    previous_timestamp: float | None,
    timestamp: float,
) -> str | None:
    is_local = str(engine_type or "").strip().lower() in _LOCAL_ENGINE_TYPES
    if is_local or not client_prefix_clean or previous_timestamp is None:
        return None
    elapsed = max(timestamp - previous_timestamp, 0.0)
    if elapsed >= CACHE_TTL_1HOUR_SECONDS:
        return "ttl_window_1h"
    if elapsed >= CACHE_TTL_5MIN_SECONDS:
        return "ttl_window_5m"
    return None


def _no_break_verdict(
    reason: str,
    *,
    previous_reused: int | None,
    reused: int | None,
    observation: PrefixObservation,
) -> CacheBreakVerdict:
    return CacheBreakVerdict(
        detected=False,
        kind="",
        reason=reason,
        previous_reused_tokens=previous_reused,
        reused_tokens=reused,
        first_changed=observation.first_changed,
        changed_categories=(),
    )


class PrefixStabilityMeter:
    """Bounded per-source memory of the last request layout (hashes only)."""

    def __init__(self, max_sources: int = _MAX_SOURCES) -> None:
        self._max_sources = max(1, int(max_sources))
        self._layouts: OrderedDict[str, tuple[Segment, ...]] = OrderedDict()
        self._break_states: OrderedDict[str, _BreakState] = OrderedDict()
        self._lock = threading.Lock()

    def observe(
        self,
        source_key: str,
        *,
        system_prompt: Any,
        tool_schemas: Sequence[Mapping[str, Any]] | None,
        messages: Sequence[Mapping[str, Any]],
    ) -> PrefixObservation | None:
        key = str(source_key or "").strip()
        if not key:
            return None
        layout = request_layout(
            system_prompt=system_prompt,
            tool_schemas=tool_schemas,
            messages=messages,
        )
        with self._lock:
            previous = self._layouts.pop(key, None)
            self._layouts[key] = layout
            while len(self._layouts) > self._max_sources:
                evicted_key, _ = self._layouts.popitem(last=False)
                self._break_states.pop(evicted_key, None)
        return compare_layouts(previous, layout)

    def reset_baseline(self, source_key: str, *, reason: str) -> None:
        """Mark an intentional prefix reset (compaction, pruning, model switch)."""
        key = str(source_key or "").strip()
        if not key:
            return
        with self._lock:
            state = self._break_states.pop(key, _BreakState())
            state.previous_reused_tokens = None
            state.baseline_reset_reason = str(reason or "").strip() or "manual_reset"
            self._break_states[key] = state
            while len(self._break_states) > self._max_sources:
                self._break_states.popitem(last=False)

    def evaluate_cache_break(
        self,
        source_key: str,
        *,
        reused_tokens: int | None,
        observation: PrefixObservation,
        engine_type: str = "",
        now: float | None = None,
    ) -> CacheBreakVerdict:
        """Compare provider-truth reused tokens against prior baseline and client prefix."""
        key = str(source_key or "").strip()
        if not key or reused_tokens is None:
            return _no_break_verdict(
                "unreported" if reused_tokens is None else "missing_source_key",
                previous_reused=None,
                reused=reused_tokens,
                observation=observation,
            )
        current_reused = max(int(reused_tokens), 0)
        timestamp = time.time() if now is None else float(now)
        with self._lock:
            state = self._break_states.pop(key, _BreakState())
            previous_reused = state.previous_reused_tokens
            previous_timestamp = state.last_timestamp
            reset_reason = state.baseline_reset_reason
            state.previous_reused_tokens = current_reused
            state.last_timestamp = timestamp
            state.baseline_reset_reason = None
            self._break_states[key] = state
            while len(self._break_states) > self._max_sources:
                self._break_states.popitem(last=False)

        client_prefix_clean = (
            observation.divergence != DIVERGENCE_BREAK or observation.turn_context_only_shift
        )
        suppressed: str | None = None
        if reset_reason is not None:
            suppressed = f"baseline_reset:{reset_reason}"
        elif previous_reused is None or previous_reused <= 0:
            suppressed = "insufficient_history"
        elif (
            current_reused >= previous_reused * CACHE_BREAK_DROP_RATIO
            or (previous_reused - current_reused) < CACHE_BREAK_MIN_TOKEN_DROP
        ):
            suppressed = "within_threshold"
        else:
            suppressed = _cloud_ttl_suppression_reason(
                engine_type,
                client_prefix_clean=client_prefix_clean,
                previous_timestamp=previous_timestamp,
                timestamp=timestamp,
            )
        if suppressed is not None:
            return _no_break_verdict(
                suppressed,
                previous_reused=previous_reused,
                reused=current_reused,
                observation=observation,
            )

        changed_categories = _changed_categories_from_observation(observation)
        if client_prefix_clean:
            kind = CACHE_BREAK_KIND_SERVER_EVICTION
            reason = "server_eviction"
            changed_categories = ()
        elif observation.only_tools_and_executable_changed:
            kind = CACHE_BREAK_KIND_EXPECTED_TOOLS
            reason = "expected_tools"
        else:
            kind = CACHE_BREAK_KIND_CLIENT
            reason = "prefix_divergence"

        return CacheBreakVerdict(
            detected=True,
            kind=kind,
            reason=reason,
            previous_reused_tokens=previous_reused,
            reused_tokens=current_reused,
            first_changed=observation.first_changed,
            changed_categories=changed_categories,
        )

    def forget(self, source_key: str) -> None:
        key = str(source_key or "").strip()
        with self._lock:
            self._layouts.pop(key, None)
            self._break_states.pop(key, None)


# One meter per process: the routed tool loop and the live chat stream serve the
# same session from the same engine slot, so they compare against one layout.
_SHARED_METER = PrefixStabilityMeter()


def shared_prefix_meter() -> PrefixStabilityMeter:
    return _SHARED_METER
