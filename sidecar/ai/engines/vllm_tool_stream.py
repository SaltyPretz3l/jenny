"""Tool-stream helpers for the vLLM / OpenAI-compatible engine.

Split from ``vllm_engine_generation.py`` (at the 1015-line ratchet, 2026-09-20)
when truncated-tool-call handling and guard verdict logging landed. Same
extraction-not-hub shape as ``vllm_sse_stream.py``.
"""

from __future__ import annotations

import logging
from collections.abc import Generator, Iterable
from typing import Any

from sidecar.ai.engines.engine_events import ENGINE_EVENT_TOOL_CALL_DELTA, EngineEvent
from sidecar.ai.engines.tool_markup_holdback import ToolMarkupHoldback, tool_names
from sidecar.ai.engines.vllm_sse_stream import (
    LlamaPrefillStream,
    _decode_sse_chunk,
    _iter_cancel_aware_sse_lines,
    _parse_usage,
    _raise_if_cancelled,  # noqa: F401 -- re-exported for vllm siblings.
    has_generated_delta,
)
from sidecar.ai.reasoning_parser import MarkdownCodeSanitizer
from sidecar.ai.routing.provider_stream_normalizer import (
    FINISH_REASON_PROVIDER_ERROR,
    NORMALIZED_KIND_MALFORMED_TOOL_ARGUMENTS,
    NORMALIZED_KIND_TOOL_CALL_COMPLETED,
    NORMALIZED_KIND_TOOL_CALL_DELTA,
    NORMALIZED_KIND_TOOL_CALL_INCOMPLETE,
    NormalizedStreamEvent,
    ProviderStreamNormalizer,
)
from sidecar.ai.thinking_guard import (
    THINKING_STATUS_EVENT_KIND,
    budget_trip_check,
    guard_log_data,
    take_hidden_reasoning_notice,
    thinking_budget_abort_enabled,
)
from sidecar.runtime.vllm_engine_support import (
    GenerationUsage,
    StreamChunk,
    StreamingEvent,
    ThinkingRepetitionGuard,
    ToolCallRequest,
    _normalize_content,
    extract_reasoning_delta,
)

logger = logging.getLogger(__name__)

THINKING_BUDGET_ABORT_EVENT = "ai.engines.vllm.thinking_budget_abort"
THINKING_GUARD_SUPPRESSED_EVENT = "ai.engines.vllm.thinking_guard_suppressed"
THINKING_GUARD_TRIPPED_EVENT = "ai.engines.vllm.thinking_guard_tripped"
TOOL_CALL_TRUNCATED_EVENT = "ai.engines.vllm.tool_call_truncated"
TOOL_CALL_REJECTED_EVENT = "ai.engines.vllm.tool_call_rejected"

# The space after "data:" is optional in SSE; json.loads and the [DONE] check strip it.
_SSE_DATA_PREFIX = "data:"
_SSE_DONE_SENTINEL = "[DONE]"


def _collect_normalized_tool_calls(
    events: list[NormalizedStreamEvent],
    calls: list[ToolCallRequest],
    *,
    truncated: list[NormalizedStreamEvent] | None = None,
) -> bool:
    """Collect completed calls; return whether any tool-call arguments streamed.

    A ``tool_call_incomplete`` event (arguments cut off by the provider's
    ``length`` terminal or by EOF) is never executed and never fatal: it is
    recorded in ``truncated`` and the caller's finish reason (``length`` /
    ``incomplete``) carries the verdict to the thinking-budget checkpoint
    continuation. Owner turn 2026-09-20: this used to raise CMP-AI-0005
    before the finish reason was ever resolved. Unparseable JSON under a
    clean terminal is the model's own error: the call is carried with
    ``malformed_arguments`` set, as the non-streaming parser does, so the tool
    loop rejects it, tells the model and bounds the retries.
    """
    saw_argument_delta = False
    for event in events:
        if event.kind == NORMALIZED_KIND_TOOL_CALL_DELTA:
            saw_argument_delta = True
        elif event.kind == NORMALIZED_KIND_TOOL_CALL_INCOMPLETE:
            if truncated is not None:
                truncated.append(event)
        elif event.kind == NORMALIZED_KIND_MALFORMED_TOOL_ARGUMENTS:
            calls.append(
                ToolCallRequest(
                    tool_id=str(event.tool_name or ""),
                    arguments={},
                    call_id=str(event.tool_call_id or ""),
                    malformed_arguments=True,
                )
            )
        if (
            event.kind != NORMALIZED_KIND_TOOL_CALL_COMPLETED
            or not isinstance(event.arguments_delta, dict)
        ):
            continue
        calls.append(
            ToolCallRequest(
                tool_id=str(event.tool_name or ""),
                arguments=dict(event.arguments_delta),
                call_id=str(event.tool_call_id or ""),
            )
        )
    return saw_argument_delta


def _tool_argument_delta_events(
    events: list[NormalizedStreamEvent],
) -> Generator[EngineEvent, None, None]:
    for event in events:
        if event.kind != NORMALIZED_KIND_TOOL_CALL_DELTA:
            continue
        yield EngineEvent(
            kind=ENGINE_EVENT_TOOL_CALL_DELTA,
            tool_call_id=str(event.tool_call_id or ""),
            tool_name=event.tool_name,
            arguments_delta=str(event.arguments_delta or ""),
            sequence=int(event.sequence),
        )


def log_truncated_tool_calls(
    engine: Any,
    truncated: list[NormalizedStreamEvent],
    *,
    terminal_finish_reason: str,
) -> None:
    """Name the tool calls dropped because their arguments never finished."""
    if not truncated:
        return
    logger.warning(
        "Dropped %d tool call(s) cut off before their arguments finished.",
        len(truncated),
        extra={
            "event": TOOL_CALL_TRUNCATED_EVENT,
            "model": engine.model_name,
            "tool_names": [str(event.tool_name or "") for event in truncated],
            "terminal_finish_reason": str(terminal_finish_reason or ""),
            "argument_chars": sum(len(str(event.arguments_delta or "")) for event in truncated),
        },
    )


def log_rejected_tool_input(
    engine: Any,
    *,
    reason: str,
    finish_reason: str,
    terminal_finish_reason: str,
) -> None:
    """Say once that tool input was dropped at a provider cap, and under which finish."""
    logger.warning(
        "Dropped tool-call input rejected at the %s cap.",
        reason,
        extra={
            "event": TOOL_CALL_REJECTED_EVENT,
            "data": {
                "model": engine.model_name,
                "reason": reason,
                "finish_reason": str(finish_reason or ""),
                "terminal_finish_reason": str(terminal_finish_reason or ""),
            },
        },
    )


def log_guard_verdict(
    engine: Any,
    guard: ThinkingRepetitionGuard | None,
    *,
    aborted: bool,
) -> None:
    """Say at stream end why reasoning was suppressed and how much was counted.

    The engine can suppress deltas before the router ever sees them, so the
    router's own guard log cannot be relied on to explain a silent stream.
    The fields ride ``data`` (the only extra the JSON log sink keeps) and are
    mirrored as record attributes for in-process callers.
    """
    if aborted:
        _log_guard_event(
            THINKING_BUDGET_ABORT_EVENT,
            "Thinking budget aborted.",
            guard_log_data(guard, model=engine.model_name),
        )
        return
    if guard is None or not guard.should_stop:
        return
    _log_guard_event(
        THINKING_GUARD_SUPPRESSED_EVENT,
        "Thinking stream suppressed by the guard.",
        guard_log_data(guard, model=engine.model_name),
    )


def _log_guard_event(event: str, message: str, data: dict[str, Any]) -> None:
    logger.info(
        message,
        extra={
            **data,
            "reason": data.get("stop_reason"),
            "event": event,
            "data": data,
        },
    )


def log_guard_trip(engine: Any, guard: ThinkingRepetitionGuard) -> None:
    """Say when the guard first trips: the moment the live reasoning goes quiet."""
    data = guard_log_data(guard, model=engine.model_name)
    data["abort_enabled"] = thinking_budget_abort_enabled()
    _log_guard_event(THINKING_GUARD_TRIPPED_EVENT, "Thinking guard tripped.", data)


def _emit_tool_thinking(
    engine: Any, guard: ThinkingRepetitionGuard | None, text: str, parts: list[str]
) -> Generator[StreamChunk, None, None]:
    if not text:
        return
    if guard is not None and guard.feed(text):
        if guard.dropped_deltas == 1:
            log_guard_trip(engine, guard)
        # Abort off: the rest of the reasoning is hidden but the generation
        # runs on, so name that on the live row instead of going silent.
        notice = take_hidden_reasoning_notice(guard)
        if notice:
            yield StreamingEvent(kind=THINKING_STATUS_EVENT_KIND, text=notice)
        return
    parts.append(text)
    yield StreamingEvent(kind="thinking", text=text)


def _log_native_reasoning_suppressed(engine: Any, text: str) -> None:
    context = engine._current_request_context()
    sentinel = context if isinstance(context, dict) else vars(engine)
    if sentinel.get("native_reasoning_suppressed_logged") is True:
        return
    sentinel["native_reasoning_suppressed_logged"] = True
    logger.warning(
        "Dropping %s provider reasoning: reasoning output is disabled for this model.",
        engine._DISPLAY_NAME,
        extra={
            "model": engine.model_name,
            "engine": engine._DISPLAY_NAME,
            "chars": len(text),
        },
    )


def _emit_visible_content(
    engine: Any, content_parts: list[str], holdback: ToolMarkupHoldback, text: str
) -> Generator[StreamChunk, None, None]:
    """Record visible text and show what the hold-back filter lets through."""
    engine._record_visible_output(text)
    content_parts.append(text)
    shown = holdback.feed(text)
    if shown:
        yield StreamingEvent(kind="content", text=shown)


def _flush_held_content(
    holdback: ToolMarkupHoldback, names: frozenset[str]
) -> Generator[StreamChunk, None, None]:
    shown = holdback.flush(names)
    if shown:
        yield StreamingEvent(kind="content", text=shown)


def _stream_tool_response(
    engine: Any, response: Any, *, tools: Iterable[Any] | None = None, **kwargs: Any
) -> Generator[
    StreamChunk | EngineEvent, None, tuple[GenerationUsage | None, bool, bool, str]
]:
    """Stream a tool response; held tool-call markup is released if the stream fails."""
    request_id = getattr(kwargs.get("cancel_handle"), "request_id", None)
    holdback = ToolMarkupHoldback(request_id=request_id)
    try:
        return (
            yield from _stream_tool_response_body(
                engine, response, holdback=holdback, tools=tools, **kwargs
            )
        )
    except Exception:
        # A failed or cancelled stream never runs a held call: show what the model wrote.
        yield from _flush_held_content(holdback, frozenset())
        raise


def _stream_tool_response_body(  # noqa: C901, PLR0912, PLR0913, PLR0915 - bounded SSE/parser state machine.
    engine: Any,
    response: Any,
    *,
    cancel_handle: Any,
    normalizer: ProviderStreamNormalizer,
    content_parts: list[str], thinking_parts: list[str],
    tool_calls: list[ToolCallRequest],
    parser: Any, guard: ThinkingRepetitionGuard | None,
    truncated: list[NormalizedStreamEvent] | None = None,
    prefill: LlamaPrefillStream | None = None,
    metrics: Any = None,
    holdback: ToolMarkupHoldback,
    tools: Iterable[Any] | None = None,
) -> Generator[
    StreamChunk | EngineEvent, None, tuple[GenerationUsage | None, bool, bool, str]
]:
    usage: GenerationUsage | None = None
    saw_sentinel = False
    inband_error = ""
    native_thinking_seen = False
    content_sanitizer = MarkdownCodeSanitizer()
    held_names = tool_names(tools)
    budget_tripped = budget_trip_check(guard)
    prefill = prefill or LlamaPrefillStream(engine)
    yield from prefill.start_events()
    for line in _iter_cancel_aware_sse_lines(response, cancel_handle):
        data = line[len(_SSE_DATA_PREFIX) :].strip() if line.startswith(_SSE_DATA_PREFIX) else ""
        if data == _SSE_DONE_SENTINEL:
            saw_sentinel = True
            break
        chunk = _decode_sse_chunk(line)
        if chunk is None:
            continue
        if isinstance(chunk.get("usage"), dict):
            engine._record_provider_usage(chunk)
            usage = _parse_usage(
                chunk,
                model_name=engine.model_name,
                provider=engine._PROVIDER_LABEL,
                time_to_first_token_ms=engine._current_time_to_first_token_ms(),
            )
        yield from prefill.feed(chunk)
        if metrics is not None:
            yield from metrics.feed(chunk)
        normalized = list(normalizer.process_chunk(chunk))
        if _collect_normalized_tool_calls(normalized, tool_calls, truncated=truncated):
            # Arguments carry no visible text; without these a large tool call
            # (a whole file) reads as a silent, stalled engine to the watchdog,
            # and as more reasoning to the reader (gate B1 F19). The router
            # turns each into tool_input_delta, which names the call live.
            yield from _tool_argument_delta_events(normalized)
        if normalizer.terminal_finish_reason == FINISH_REASON_PROVIDER_ERROR:
            # Keep the provider's own words for the terminal-gap event, as stream() does.
            inband_error = str(chunk.get("error") or chunk.get("message") or "")[:200]
            break
        choices = chunk.get("choices")
        if not isinstance(choices, list) or not choices:
            continue
        first = choices[0] if isinstance(choices[0], dict) else {}
        delta = first.get("delta")
        if not isinstance(delta, dict):
            continue
        if has_generated_delta(chunk):
            engine._record_first_chunk()
        reasoning = engine._sanitize_thinking(extract_reasoning_delta(delta))
        if reasoning:
            native_thinking_seen = True
            if engine._reasoning_output_enabled():
                yield from _emit_tool_thinking(engine, guard, reasoning, thinking_parts)
            else:
                _log_native_reasoning_suppressed(engine, reasoning)
        content = _normalize_content(delta.get("content"))
        if content:
            parsed_reasoning = ""
            if native_thinking_seen and parser is None:
                # Server already separated reasoning into reasoning_content;
                # keep visible deltas verbatim so literal <think> tags in code survive.
                visible_content = content
            elif parser is not None and not native_thinking_seen:
                parsed_reasoning, parsed_visible = parser.feed(content)
                parsed_reasoning = engine._sanitize_thinking(parsed_reasoning)
                visible_content = content_sanitizer.sanitize(
                    parsed_visible, engine._sanitize_content
                )
            else:
                visible_content = content_sanitizer.sanitize(content, engine._sanitize_content)
            yield from _emit_tool_thinking(engine, guard, parsed_reasoning, thinking_parts)
            if visible_content:
                yield from _emit_visible_content(engine, content_parts, holdback, visible_content)
        # Abort AFTER this chunk's visible content is out: the budget abort
        # ends the generation but must never eat text the provider already
        # delivered on the tripping chunk.
        if (
            not normalizer.saw_terminal_evidence
            and budget_tripped()
            and thinking_budget_abort_enabled()
        ):
            yield from _flush_held_content(holdback, held_names)
            return usage, saw_sentinel, True, inband_error
        if normalizer.tool_input_rejected:
            # Dogfood MQ-033 (one delete_file call streamed 41.6 KB of arguments
            # for 3 minutes): the rejected call's input is already dropped, so stop
            # reading; leaving the stream closes the response and the provider
            # stops generating instead of running on to max output tokens.
            # The deliberate stop is a definite end, reported as a clean one so
            # the result takes the existing rejected-call path (``stop``, no
            # tool calls, ``tool_call_rejected_reason``) and no terminal gap.
            # A call already completed from parsed dict arguments goes too: the
            # model is told none of the response ran.
            tool_calls.clear()
            saw_sentinel = True
            break
    if parser is not None and not native_thinking_seen:
        tail_reasoning, tail_visible = parser.flush()
        yield from _emit_tool_thinking(
            engine, guard, engine._sanitize_thinking(tail_reasoning), thinking_parts
        )
        if (
            not (saw_sentinel or normalizer.saw_terminal_evidence)
            and budget_tripped()
            and thinking_budget_abort_enabled()
        ):
            yield from _flush_held_content(holdback, held_names)
            return usage, saw_sentinel, True, inband_error
        visible_tail = content_sanitizer.sanitize(tail_visible, engine._sanitize_content)
        if visible_tail:
            yield from _emit_visible_content(engine, content_parts, holdback, visible_tail)
    yield from _flush_held_content(holdback, held_names)
    return usage, saw_sentinel, False, inband_error
