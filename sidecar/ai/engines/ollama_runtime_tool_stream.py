"""Named phases of one streamed Ollama tool-call generation.

Split from ``ollama_runtime.stream_with_tools`` (row 208, item 5): the per-turn
state, the handling of one decoded chunk (native thinking, bare "thought "
prefix buffering, visible content, native tool calls, the done chunk) and the
final result. The request, the ``urlopen`` block, the line loop and the
``except``/``finally`` error mapping stay in ``ollama_runtime``.

Names ``ollama_runtime`` defines, aliases or still imports (``sanitize_output``, the
thinking-guard and telemetry helpers, ``StreamingEvent`` and friends) are read
through a function-local import of that module at call time, so a test that
patches one of them there still reaches this code and this module's import
fan-out stays bounded. Only names the original module no longer needs (``_thinking_suppressed``, the
tool-call announcement and the executable-call filter) are imported here
directly.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Generator
from dataclasses import dataclass, field
from enum import Enum
from typing import Any

from sidecar.ai.engines.ollama_stream_thinking import _thinking_suppressed
from sidecar.ai.engines.ollama_tool_call_announce import build_tool_call_announcement
from sidecar.ai.engines.tool_markup_holdback import ToolMarkupHoldback, tool_names
from sidecar.ai.routing.provider_stream_normalizer import native_tool_call_is_truncated

# Returned by ``_decode_stream_line`` for a line that is not JSON (the decoded
# value itself may legitimately be any JSON value).
_MALFORMED = object()


# The bare prefixes of a model that skipped its reasoning markers. ``bare_buf`` always starts
# with one of them (after leading space), and both are this long. Lower case, as the marker is
# written: a reply that starts "Thought experiment ..." is the answer (JB-615).
_BARE_THOUGHT_PREFIXES = ("thought ", "thought\n")
_BARE_THOUGHT_CHARS = len("thought ")


class _Flow(Enum):
    """What the line loop does after one chunk was handled."""

    PROCEED = "proceed"
    CONTINUE = "continue"
    BREAK = "break"


@dataclass
class _ToolStreamState:
    """Fixed inputs and the mutable counters of one streamed turn."""

    engine: Any
    metrics: Any
    normalizer: Any
    reasoning_parser: Any
    thinking_guard: Any
    budget_tripped: Callable[[], bool]
    suppression_state: list[bool] = field(default_factory=lambda: [False])
    native_thinking_seen: bool = False
    content_parts: list[str] = field(default_factory=list)
    thinking_parts: list[str] = field(default_factory=list)
    raw_tool_calls: list[dict[str, Any]] = field(default_factory=list)
    malformed_line_count: int = 0
    first_chunk_logged: bool = False
    done_usage: Any = None
    # Whether the provider emitted explicit terminal evidence.
    thinking_budget_aborted: bool = False
    saw_terminal: bool = False
    terminal_done_reason: str = ""
    inband_error: str = ""
    bare_mode: bool = False  # True while collecting a bare thought prefix
    bare_done: bool = False  # True after the \n\n separator was found
    bare_buf: str = ""  # accumulated content in bare thought mode
    holdback: ToolMarkupHoldback = field(default_factory=ToolMarkupHoldback)


def _new_stream_state(
    engine: Any, data: dict[str, Any], max_tokens: int, metrics: Any, normalizer: Any
) -> _ToolStreamState:
    """Build the reasoning parser, the thinking guard and the turn state."""
    import sidecar.ai.engines.ollama_runtime as _or_hub
    from sidecar.runtime.local_engine.request_context import thinking_action_loop_check

    reasoning_parser = engine._create_request_reasoning_parser()
    thinking_guard = (
        _or_hub.ThinkingRepetitionGuard(
            max_chars=_or_hub.resolve_thinking_budget_chars(engine, max_tokens),
            action_loop_check=thinking_action_loop_check(engine),
        )
        if _or_hub._ollama_thinking_enabled(data.get("think")) or reasoning_parser is not None
        else None
    )
    return _ToolStreamState(
        engine=engine,
        metrics=metrics,
        normalizer=normalizer,
        reasoning_parser=reasoning_parser,
        thinking_guard=thinking_guard,
        budget_tripped=_or_hub.budget_trip_check(thinking_guard),
    )


def _decode_stream_line(state: _ToolStreamState, line: Any) -> Any:
    """Record the first chunk and decode one line; ``_MALFORMED`` when not JSON."""
    import sidecar.ai.engines.ollama_runtime as _or_hub

    if not state.first_chunk_logged:
        state.engine._record_first_chunk()
        state.first_chunk_logged = True
    try:
        parsed = json.loads(line)
    except (json.JSONDecodeError, RecursionError):
        state.malformed_line_count = _or_hub._note_malformed_stream_line(
            state.engine, state.malformed_line_count, line
        )
        return _MALFORMED
    if not isinstance(parsed, dict):
        state.malformed_line_count = _or_hub._note_malformed_stream_line(
            state.engine, state.malformed_line_count, line
        )
        return _MALFORMED
    return parsed


def _handle_chunk(state: _ToolStreamState, chunk: Any) -> Generator[Any, None, _Flow]:
    """Handle one decoded chunk; ``CONTINUE`` or ``BREAK`` for the line loop."""
    import sidecar.ai.engines.ollama_runtime as _or_hub

    # The normalizer is layered alongside the existing parser pipeline: the
    # parser produces the engine's actual yields; the normalizer tracks
    # classification counters and detects reasoning-only completions for the
    # chat-streaming fail-closed path.
    state.normalizer.feed(chunk)  # diagnostic-only; logs and never raises
    yield from state.metrics.feed_ollama(chunk)
    state.inband_error = _or_hub.ollama_stream_inband_error(chunk)
    if state.inband_error:
        state.saw_terminal = True
        state.terminal_done_reason = _or_hub.FINISH_REASON_PROVIDER_ERROR
        return _Flow.BREAK
    message = _or_hub._as_dict(chunk.get("message"))
    chunk_done = bool(chunk.get("done", False))
    yield from _emit_native_thinking(state, message)
    content = str(message.get("content") or "")
    flow = _Flow.PROCEED
    if content:
        flow = yield from _handle_content(state, content, chunk_done)
    # Also when the bare-thought buffer took the text: the calls beside it are complete (JB-469).
    yield from _collect_tool_calls(state, message)
    if flow is not _Flow.PROCEED:
        return flow
    if not chunk_done and state.budget_tripped() and _or_hub.thinking_budget_abort_enabled():
        state.thinking_budget_aborted = True
        return _Flow.BREAK
    if chunk_done:
        yield from _finish_done_chunk(state, chunk)
        return _Flow.BREAK
    return _Flow.CONTINUE


def _emit_native_thinking(
    state: _ToolStreamState, message: dict[str, Any]
) -> Generator[Any, None, None]:
    import sidecar.ai.engines.ollama_runtime as _or_hub

    thinking = state.engine._sanitize_thinking(str(message.get("thinking") or ""))
    if thinking:
        state.native_thinking_seen = True
        yield from _or_hub._emit_thinking(
            state.engine,
            state.thinking_guard,
            thinking,
            suppression_state=state.suppression_state,
            thinking_parts=state.thinking_parts,
        )


def _handle_content(
    state: _ToolStreamState, content: str, chunk_done: bool
) -> Generator[Any, None, _Flow]:
    """Route non-empty content through the bare-thought buffer, then the parser."""
    # Detect bare "thought " prefix (model skipped <|channel>thought markers)
    if (
        not state.native_thinking_seen
        and state.reasoning_parser is not None
        and not state.bare_done
        and (not state.content_parts or state.bare_mode)
    ):
        flow, content = yield from _buffer_bare_thought(state, content, chunk_done)
        if flow is not _Flow.PROCEED:
            return flow
    yield from _emit_parsed_content(state, content)
    return _Flow.PROCEED


def _emit_bare_thinking(state: _ToolStreamState, thinking_raw: str) -> Generator[Any, None, None]:
    import sidecar.ai.engines.ollama_runtime as _or_hub

    if not _thinking_suppressed(state.thinking_guard, thinking_raw):
        state.thinking_parts.append(thinking_raw)
        yield _or_hub.StreamingEvent(kind="thinking", text=thinking_raw)


def _buffer_bare_thought(
    state: _ToolStreamState, content: str, chunk_done: bool
) -> Generator[Any, None, tuple[_Flow, str]]:
    """Collect a bare ``thought `` prefix; returns the flow and the content left over."""
    import sidecar.ai.engines.ollama_runtime as _or_hub

    combined = state.bare_buf + content
    combined_stripped = combined.lstrip()
    starts_as_thought = combined_stripped.startswith(_BARE_THOUGHT_PREFIXES)
    if not (starts_as_thought or state.bare_mode):
        return _Flow.PROCEED, content
    state.bare_mode = True
    state.bare_buf = combined
    para_break = combined_stripped.find("\n\n")
    if para_break != -1:
        thinking_raw = combined_stripped[:para_break][_BARE_THOUGHT_CHARS:].strip()
        remaining = combined_stripped[para_break + 2 :].strip()
        if thinking_raw:
            yield from _emit_bare_thinking(state, thinking_raw)
        if remaining:
            vis = _or_hub.sanitize_output(remaining)
            if vis:
                yield from _emit_visible(state, vis)
        state.bare_mode = False
        state.bare_done = True
        state.bare_buf = ""
    if not chunk_done and state.budget_tripped() and _or_hub.thinking_budget_abort_enabled():
        state.thinking_budget_aborted = True
        return _Flow.BREAK, content
    if not chunk_done:
        return _Flow.CONTINUE, content  # bypass normal path - still buffering or just processed
    # Terminal chunk: this content was consumed by the bare-thought buffer
    # above, but the done block must still run (saw_terminal + buffer flush) - a
    # bare `continue` here turned complete turns into finish_reason="incomplete"
    # and dropped the buffer.
    return _Flow.PROCEED, ""


def _emit_visible(state: _ToolStreamState, text: str) -> Generator[Any, None, None]:
    """Record visible text; show what the tool-markup hold-back lets through."""
    import sidecar.ai.engines.ollama_runtime as _or_hub

    state.engine._record_visible_output(text)
    state.content_parts.append(text)
    shown = state.holdback.feed(text)
    if shown:
        yield _or_hub.StreamingEvent(kind="content", text=shown)


def _flush_held_content(
    state: _ToolStreamState, tools: list[dict[str, Any]]
) -> Generator[Any, None, None]:
    """At the stream's end, emit held tool-call markup that is not a known call."""
    import sidecar.ai.engines.ollama_runtime as _or_hub

    shown = state.holdback.flush(tool_names(tools))
    if shown:
        yield _or_hub.StreamingEvent(kind="content", text=shown)


def _emit_parsed_content(state: _ToolStreamState, content: str) -> Generator[Any, None, None]:
    """Sanitize content, split reasoning out through the parser, emit both."""
    import sidecar.ai.engines.ollama_runtime as _or_hub

    engine = state.engine
    visible_text = _or_hub.sanitize_output(content)
    reasoning_text = ""
    if state.reasoning_parser is not None and not state.native_thinking_seen:
        parsed_reasoning, parsed_visible = state.reasoning_parser.feed(content)
        reasoning_text = engine._sanitize_thinking(parsed_reasoning)
        visible_text = _or_hub.sanitize_output(parsed_visible)
        if reasoning_text and state.reasoning_parser.used_markers:
            engine._log_reasoning_parser_fallback(
                parser_mode="stream_fallback",
                reasoning_chars=len(reasoning_text),
                visible_chars=len(visible_text),
            )
    if reasoning_text:
        yield from _or_hub._emit_thinking(
            engine,
            state.thinking_guard,
            reasoning_text,
            suppression_state=state.suppression_state,
            thinking_parts=state.thinking_parts,
        )
    if visible_text:
        yield from _emit_visible(state, visible_text)


def _collect_tool_calls(
    state: _ToolStreamState, message: dict[str, Any]
) -> Generator[Any, None, None]:
    # Collect native tool calls from streaming chunks; each is also announced
    # mid-stream (see ollama_tool_call_announce). This runs BEFORE the
    # budget-abort check so a complete tool call arriving on the same chunk
    # that trips the guard is never dropped.
    import sidecar.ai.engines.ollama_runtime as _or_hub

    for tc in _or_hub._as_list(message.get("tool_calls")):
        if isinstance(tc, dict):
            # Arguments that do not parse would be dropped as truncated if the
            # stream ends on `length`, leaving a "requested" row no
            # tool.executing ever settles; such a call is shown only once it
            # dispatches.
            announcement = (
                None
                if native_tool_call_is_truncated(tc, "length")
                else build_tool_call_announcement(
                    tc,
                    position=len(state.raw_tool_calls),
                    request_id=_or_hub._engine_request_id(state.engine),
                )
            )
            state.raw_tool_calls.append(tc)
            if announcement is not None:
                yield announcement


def _finish_done_chunk(state: _ToolStreamState, chunk: Any) -> Generator[Any, None, None]:
    """Flush the bare-thought buffer and parser tail, then record the terminal chunk."""
    import sidecar.ai.engines.ollama_runtime as _or_hub

    engine = state.engine
    # Flush any bare thought buffer that never saw a \n\n separator
    if state.bare_mode and state.bare_buf:
        thinking_raw = state.bare_buf.lstrip()[_BARE_THOUGHT_CHARS:].strip()
        if thinking_raw:
            yield from _emit_bare_thinking(state, thinking_raw)
        state.bare_mode = False
        state.bare_buf = ""
    if state.reasoning_parser is not None and not state.native_thinking_seen:
        tail_reasoning, tail_visible = state.reasoning_parser.flush()
        sanitized_reasoning = engine._sanitize_thinking(tail_reasoning)
        sanitized_visible = _or_hub.sanitize_output(tail_visible)
        if sanitized_reasoning and state.reasoning_parser.used_markers:
            engine._log_reasoning_parser_fallback(
                parser_mode="stream_fallback",
                reasoning_chars=len(sanitized_reasoning),
                visible_chars=len(sanitized_visible),
            )
        if sanitized_reasoning:
            yield from _or_hub._emit_thinking(
                engine,
                state.thinking_guard,
                sanitized_reasoning,
                thinking_parts=state.thinking_parts,
            )
        if sanitized_visible:
            yield from _emit_visible(state, sanitized_visible)
    engine._record_provider_usage(chunk)
    chunk["_jenny_ttft_ms"] = _or_hub.current_time_to_first_token_ms(engine)
    state.done_usage = _or_hub.build_usage_from_done_chunk(chunk, model_name=engine.model_name)
    yield from state.metrics.ollama_done(chunk)
    state.saw_terminal = True
    state.terminal_done_reason = str(chunk.get("done_reason") or "stop")


def _build_stream_result(
    state: _ToolStreamState, tools: list[dict[str, Any]], finalizer: Any
) -> Any:
    """Build the final ``GenerationResult``, healing in-band tool calls when needed."""
    import sidecar.ai.engines.ollama_runtime as _or_hub

    engine = state.engine
    final_content = "".join(state.content_parts).strip()
    final_thinking = "".join(state.thinking_parts).strip()
    _request_id = _or_hub._engine_request_id(engine)
    # Number calls by their RAW stream position, as _collect_tool_calls
    # announced them: renumbering after a truncated call is dropped would shift
    # every later synthesized call id away from its announcement.
    tool_calls = tuple(
        _or_hub._native_tool_call_request(tc, i, _request_id)
        for i, tc in enumerate(state.raw_tool_calls)
        if isinstance(tc, dict)
        and not native_tool_call_is_truncated(tc, state.terminal_done_reason)
    )
    inband_parse_failed = False
    if not tool_calls and final_content:
        known_names = frozenset(
            str((tool.get("function") or tool).get("name", "")) for tool in (tools or [])
        )
        extraction = _or_hub.extract_inband_tool_calls_detailed(final_content, known_names)
        inband_parse_failed = extraction.failed_attempt
        if extraction.calls:
            tool_calls = extraction.calls
            final_content = extraction.remaining_text
    finish_reason = _or_hub._resolve_stream_terminal(
        engine,
        state.thinking_guard,
        thinking_budget_aborted=state.thinking_budget_aborted,
        saw_terminal=state.saw_terminal,
        terminal_done_reason=state.terminal_done_reason,
        inband_error=state.inband_error,
        has_tool_calls=bool(tool_calls),
    )
    finalizer.finish_reason = finish_reason
    guard_reason = (
        str(
            getattr(state.thinking_guard, "first_trip_reason", "")
            or getattr(state.thinking_guard, "stop_reason", "")
            or ""
        )
        if state.thinking_budget_aborted and state.thinking_guard is not None
        else ""
    )
    repetition_onset = (
        getattr(state.thinking_guard, "repetition_onset_offset_chars", None)
        if state.thinking_budget_aborted and state.thinking_guard is not None
        else None
    )
    return _or_hub.GenerationResult(
        content=final_content,
        tool_calls=tool_calls,
        finish_reason=finish_reason,
        thinking_text=final_thinking or "",
        usage=state.done_usage,
        inband_tool_call_parse_failed=inband_parse_failed,
        thinking_guard_reason=guard_reason,
        thinking_repetition_onset_chars=repetition_onset,
        tool_call_truncated=finish_reason == "length"
        and any(
            isinstance(tc, dict) and native_tool_call_is_truncated(tc, state.terminal_done_reason)
            for tc in state.raw_tool_calls
        ),
    )
