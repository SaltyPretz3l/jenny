"""Content-free shape of a rebuilt compaction window for the turn diagnostics dump (FG-008).

Each row is ``{role, kind, chars}`` plus ``tool_name`` where known; message
text never leaves this module. The preflight caller passes the compacted
messages before the runtime system rows are inserted.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from typing import Any

from sidecar.ai.context.compaction import is_compaction_summary_content
from sidecar.ai.context.compaction_window import _tool_call_name, is_mid_turn_nudge_row
from sidecar.ai.context.token_budget import estimate_messages_tokens
from sidecar.runtime.diagnostics import log_event

WINDOW_SHAPE_MAX_ROWS = 128
_TOOL_NAME_MAX_CHARS = 128


def _text_chars(content: Any) -> int:
    if isinstance(content, str):
        return len(content)
    if isinstance(content, list):
        return sum(
            len(part["text"])
            for part in content
            if isinstance(part, dict) and isinstance(part.get("text"), str)
        )
    return 0


def _argument_chars(arguments: Any) -> int:
    if arguments is None:
        return 0
    if isinstance(arguments, str):
        return len(arguments)
    return len(json.dumps(arguments, ensure_ascii=False, default=str))


def _tool_calls(row: dict[str, Any]) -> list[dict[str, Any]]:
    calls = row.get("tool_calls")
    return [call for call in calls if isinstance(call, dict)] if isinstance(calls, list) else []


def _call_id(call: dict[str, Any]) -> str:
    return str(call.get("id") or call.get("call_id") or call.get("tool_call_id") or "")


def _call_arguments(call: dict[str, Any]) -> Any:
    function = call.get("function")
    if isinstance(function, dict) and "arguments" in function:
        return function.get("arguments")
    return call.get("arguments")


def compaction_window_shape(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Describe *messages* row by row without any of their content.

    A mid-turn window is ``[summary, task pin, tail..., nudge]``, so the user
    row directly after the summary is the task pin only when the window holds
    the mid-turn nudge; a preflight window keeps its real user rows as text.
    """
    rows = [row for row in messages if isinstance(row, dict)]
    mid_turn = any(is_mid_turn_nudge_row(row) for row in rows)
    tool_names: dict[str, str] = {}
    shape: list[dict[str, Any]] = []
    previous_kind = ""
    for row in rows[:WINDOW_SHAPE_MAX_ROWS]:
        role = str(row.get("role") or "").strip().lower()
        content = row.get("content")
        chars = _text_chars(content)
        tool_name = ""
        calls = _tool_calls(row) if role == "assistant" else []
        if is_compaction_summary_content(content):
            kind = "summary"
        elif is_mid_turn_nudge_row(row):
            kind = "nudge"
        elif role == "user" and mid_turn and previous_kind == "summary":
            kind = "task_pin"
        elif calls:
            kind = "tool_use"
            names = [_tool_call_name(call) for call in calls]
            for call, name in zip(calls, names, strict=True):
                tool_names[_call_id(call)] = name
            tool_name = ",".join(names)
            chars += sum(_argument_chars(_call_arguments(call)) for call in calls)
        elif role == "tool":
            kind = "tool_result"
            row_name = row.get("name")
            tool_name = (
                row_name.strip()
                if isinstance(row_name, str) and row_name.strip()
                else tool_names.get(str(row.get("tool_call_id") or ""), "")
            )
        elif role == "system":
            kind = "system"
        else:
            kind = "text"
        entry: dict[str, Any] = {"role": role, "kind": kind, "chars": chars}
        if tool_name:
            entry["tool_name"] = tool_name[:_TOOL_NAME_MAX_CHARS]
        shape.append(entry)
        previous_kind = kind
    return shape


def compacted_event_extras(result: Any) -> dict[str, Any]:
    """Extra ``ContextCompactedEvent`` fields a preflight compaction result carries."""
    return {
        "window_shape": compaction_window_shape(result.messages),
        "summary_source_dropped_messages": max(0, int(result.summary_input_dropped_messages or 0)),
        "target_met": bool(getattr(result, "target_met", True)),
    }


def log_preflight_compaction_result(
    logger: logging.Logger, compaction_result: Any, *, request_id: str
) -> None:
    """Log a preflight compaction's outcome (and a micro fallback) on the router's logger."""
    log_event(
        logger,
        logging.INFO,
        component="ai.router",
        event="ai.router.compaction_completed",
        message="Context compaction completed.",
        status="success" if compaction_result.error is None else "degraded",
        data={
            "strategy": compaction_result.strategy,
            "tokens_before": compaction_result.tokens_before,
            "tokens_after": compaction_result.tokens_after,
            "error": compaction_result.error,
        },
        request_id=request_id,
    )
    if not compaction_result.micro_fallback:
        return
    log_event(
        logger,
        logging.WARNING,
        component="ai.router",
        event="ai.router.compaction_micro_fallback",
        message="Context compaction fell back to microcompaction after full compaction failed.",
        status="degraded",
        data={
            "tokens_before": compaction_result.tokens_before,
            "tokens_after": compaction_result.tokens_after,
        },
        request_id=request_id,
    )


def record_compaction_cost(engine: Any, request_id: Any, phase: str, result: Any) -> None:
    """Note a compaction in the turn's diagnostics; the next provider call's usage fills in
    the tokens it re-sent uncached (row 183 W3)."""
    store = getattr(engine, "_turn_diagnostics_store", None)
    recorder = getattr(store, "record_compaction", None)
    if callable(recorder) and request_id:
        recorder(
            request_id=str(request_id),
            phase=phase,
            strategy=str(result.strategy or "micro"),
            tokens_before=int(result.tokens_before or 0),
            tokens_after=int(result.tokens_after or 0),
        )


# Provider-calibrated whole-prompt counts for the compaction divider and logs.
#
# ``compact_context`` counts messages only, with the char estimator, which reads about 2x low
# against the provider's own prompt count. The Context meter shows the provider's count, so a
# divider reading ``91k -> 8k`` beside a ~201k meter looks wrong. These numbers are display only:
# the freed-token and stall checks stay in estimate units.
MIN_SCALE = 1.0
MAX_SCALE = 4.0


def fixed_prompt_tokens(loop: Any, tracker: Any) -> int:
    """Prompt tokens outside the message estimate that no compaction frees, in the tracker's
    units: the tool schemas, and the system prompt when no leading system row carries it (a
    turn's working messages start with it, so it is usually already in the estimate)."""
    meter_tools = getattr(tracker, "meter_tool_tokens", None)
    fixed = int(meter_tools()) if callable(meter_tools) else 0
    rows = loop.working_messages
    system = str(getattr(loop, "system_prompt", "") or "")
    if system and not (rows and isinstance(rows[0], dict) and rows[0].get("role") == "system"):
        row = {"role": "system", "content": system}
        fixed += estimate_messages_tokens([row], getattr(tracker, "backend", None))
    return fixed


def calibrated_compaction_tokens(
    tokens_before: int,
    tokens_after: int,
    *,
    measurement: Any | None,
    fixed: int,
) -> tuple[int, int]:
    """Whole-prompt ``(before, after)`` for a compaction, or the raw pair without a measurement.

    ``measurement`` has ``provider_tokens`` (the provider's count for the last request) and
    ``estimate`` (the message estimate of that same request). ``fixed`` is the prompt outside the
    message estimate that compaction never frees (tool schemas, a detached system prompt).
    """
    if measurement is None:
        return tokens_before, tokens_after
    before = int(measurement.provider_tokens) + max(0, tokens_before - int(measurement.estimate))
    scale = min(MAX_SCALE, max(MIN_SCALE, before / max(1, tokens_before + fixed)))
    return before, min(before, round((tokens_after + fixed) * scale))


@dataclass(frozen=True)
class CompactionDisplay:
    """One compaction's calibration inputs, taken before the pass runs."""

    measurement: Any | None
    fixed: int
    tokens_before: int

    @property
    def before(self) -> int:
        """The window's whole-prompt count before the pass (the raw estimate when unmeasured)."""
        return calibrated_compaction_tokens(
            self.tokens_before, self.tokens_before, measurement=self.measurement, fixed=self.fixed
        )[0]

    def pair(self, result_before: int, result_after: int, held_tokens: int = 0) -> tuple[int, int]:
        """``(before, after)`` to show for a finished pass.

        Unmeasured, the pass's own counts pass through. Measured, the window estimate is the base
        and ``held_tokens`` (a turn-context row that sat out the pass) rejoins the after side.
        """
        if self.measurement is None:
            return result_before, result_after
        return calibrated_compaction_tokens(
            self.tokens_before,
            result_after + held_tokens,
            measurement=self.measurement,
            fixed=self.fixed,
        )
