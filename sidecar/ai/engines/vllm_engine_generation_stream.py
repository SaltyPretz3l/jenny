"""Named phases of one plain (tool-less) streamed vLLM generation.

Split from ``_VLLMGenerationMixin.stream`` (row 208, item 5): building the
request, the per-turn mutable state, decoding one SSE line, handling one decoded
frame (usage, native reasoning, content), flushing the reasoning parser's tail,
and resolving the finish reason. The transport ``try``/``except``/``finally``,
the ``with`` over the pooled response and the line loop (with its ``break``s)
stay in ``vllm_engine_generation``.

Names that module defines or aliases and that the test suite patches there
(``ThinkingRepetitionGuard``, ``resolve_thinking_budget_chars``) are read
through a function-local import of it at call time; this keeps those patch
targets live and this module's import fan-out bounded. The SSE framing constants
come from ``vllm_sse_stream``, which owns them.
"""

from __future__ import annotations

import contextlib
import json
import time
from collections.abc import Generator
from dataclasses import dataclass, field
from typing import Any, NamedTuple

from sidecar.ai.engines.vllm_sse_stream import (
    _SSE_DATA_PREFIX,
    _SSE_DONE_SENTINEL,
    LlamaPrefillStream,
    _parse_usage,
    _resolve_vllm_stream_finish_reason,
    _terminal_gap_diagnostics,
    has_generated_delta,
)
from sidecar.ai.engines.vllm_tool_stream import (
    _log_native_reasoning_suppressed,
    log_guard_trip,
    log_guard_verdict,
)
from sidecar.ai.reasoning_parser import MarkdownCodeSanitizer
from sidecar.ai.routing.provider_stream_normalizer import (
    FINISH_REASON_INCOMPLETE,
    FINISH_REASON_PROVIDER_ERROR,
    FINISH_REASON_THINKING_BUDGET,
    ProviderStreamNormalizer,
)
from sidecar.ai.thinking_guard import budget_trip_check, thinking_budget_abort_enabled
from sidecar.runtime.vllm_engine_support import (
    GenerationUsage,
    StreamingEvent,
    _normalize_content,
    extract_reasoning_delta,
    log_vllm_stream_terminal_gap,
)

# What ``_decode_sse_line`` returns for a line that carries no frame, and for
# the terminal ``[DONE]`` sentinel (a decoded frame can itself be any JSON value).
_SSE_SKIP = object()
_SSE_DONE = object()


class _PreparedRequest(NamedTuple):
    payload: dict[str, Any]
    prefill: LlamaPrefillStream
    reasoning_output_enabled: bool


@dataclass(slots=True)
class _StreamState:
    """What one streamed turn's frame handlers and finish resolution share."""

    reasoning_output_enabled: bool
    reasoning_parser: Any
    thinking_guard: Any
    budget_tripped: Any
    normalizer: ProviderStreamNormalizer
    started_at: float
    thinking_suppression_logged: bool = False
    native_thinking_seen: bool = False
    # Terminal-evidence tracking (F10): the sentinel is not the only clean
    # ending -- a chunk carrying ``finish_reason`` is provider truth too, and
    # the normalizer already records it.
    saw_sentinel: bool = False
    inband_error: str = ""
    stream_usage: GenerationUsage | None = None
    thinking_budget_aborted: bool = False
    content_sanitizer: MarkdownCodeSanitizer = field(default_factory=MarkdownCodeSanitizer)


def _hub() -> Any:
    from sidecar.ai.engines import vllm_engine_generation

    return vllm_engine_generation


def _prepare_stream_request(  # noqa: PLR0913 - the turn's fixed inputs, forwarded once.
    engine: Any,
    *,
    prompt: str,
    max_tokens: int,
    temperature: float,
    reasoning_effort: str | None,
    prompt_cache_enabled: bool,
    system: str,
    messages: Any,
    response_format: Any,
) -> _PreparedRequest:
    """Build the streaming payload, record the provider request and size the output."""
    payload = engine._build_payload(
        prompt=prompt,
        max_tokens=max_tokens,
        temperature=temperature,
        reasoning_effort=reasoning_effort,
        prompt_cache_enabled=prompt_cache_enabled,
        system=system,
        messages=messages,
        response_format=response_format,
    )
    payload["stream"] = True
    prefill = LlamaPrefillStream(engine)
    prefill.configure_request(payload)
    num_predict = engine._fit_output_to_window(payload)
    # Opt into the OpenAI-style final usage chunk so streaming turns can
    # surface provider-reported prompt/completion token counts (and, when
    # the server has prefix caching enabled, cached_tokens for cache hit-
    # rate). Servers that do not recognize this option simply ignore it.
    existing_stream_options = payload.get("stream_options")
    if isinstance(existing_stream_options, dict):
        existing_stream_options.setdefault("include_usage", True)
    else:
        payload["stream_options"] = {"include_usage": True}
    payload_messages = payload.get("messages")
    message_count = len(payload_messages) if isinstance(payload_messages, list) else 0
    reasoning_output_enabled = engine._reasoning_output_enabled()
    engine._record_provider_request(
        think_enabled=reasoning_output_enabled,
        num_predict=num_predict,
        temperature=float(payload.get("temperature") or temperature),
        message_count=message_count,
        tool_count=0,
        tool_capable=False,
        provider_sampler=payload,
        final_output_tokens=max_tokens,
        thinking_headroom_tokens=max(num_predict - max_tokens, 0),
    )
    return _PreparedRequest(payload, prefill, reasoning_output_enabled)


def _new_stream_state(engine: Any, max_tokens: int, reasoning_output_enabled: bool) -> _StreamState:
    """The per-turn reasoning parser, thinking guard and stream normalizer."""
    hub = _hub()
    reasoning_parser = engine._create_request_reasoning_parser()
    thinking_guard = (
        hub.ThinkingRepetitionGuard(max_chars=hub.resolve_thinking_budget_chars(engine, max_tokens))
        if reasoning_output_enabled
        else None
    )
    budget_tripped = budget_trip_check(thinking_guard)
    # Layered alongside the existing parser: see ollama_runtime for the
    # rationale; the normalizer tracks counters and reasoning-only state.
    normalizer = ProviderStreamNormalizer(provider="vllm")
    return _StreamState(
        reasoning_output_enabled=reasoning_output_enabled,
        reasoning_parser=reasoning_parser,
        thinking_guard=thinking_guard,
        budget_tripped=budget_tripped,
        normalizer=normalizer,
        started_at=time.monotonic(),
    )


def _decode_sse_line(line: str) -> Any:
    """The frame one SSE line carries, ``_SSE_SKIP`` for none or ``_SSE_DONE`` at the end."""
    if not line or not line.startswith(_SSE_DATA_PREFIX):
        return _SSE_SKIP
    data_str = line[len(_SSE_DATA_PREFIX) :]
    if data_str.strip() == _SSE_DONE_SENTINEL:
        return _SSE_DONE
    try:
        value = json.loads(data_str)
    except (json.JSONDecodeError, RecursionError):
        return _SSE_SKIP
    return value if isinstance(value, dict) else _SSE_SKIP


def _emit_thinking(
    engine: Any, state: _StreamState, text: str
) -> Generator[StreamingEvent, None, bool]:
    """Feed the guard, surface the thinking text; True when the budget aborts the turn."""
    thinking_guard = state.thinking_guard
    suppressed = thinking_guard is not None and thinking_guard.feed(text)
    if suppressed:
        if not state.thinking_suppression_logged and thinking_guard:
            log_guard_trip(engine, thinking_guard)
            state.thinking_suppression_logged = True
    else:
        yield StreamingEvent(kind="thinking", text=text)
    if (
        not state.normalizer.saw_terminal_evidence
        and state.budget_tripped()
        and thinking_budget_abort_enabled()
    ):
        state.thinking_budget_aborted = True
        return True
    return False


def _emit_native_reasoning(
    engine: Any, state: _StreamState, reasoning: str
) -> Generator[StreamingEvent, None, bool]:
    """Handle a native reasoning delta; True when the thinking budget aborts the turn."""
    if not reasoning:
        return False
    state.native_thinking_seen = True
    if not state.reasoning_output_enabled:
        _log_native_reasoning_suppressed(engine, reasoning)
        return False
    cleaned = engine._sanitize_thinking(reasoning)
    if cleaned:
        return (yield from _emit_thinking(engine, state, cleaned))
    return False


def _emit_content(
    engine: Any, state: _StreamState, delta: dict[str, Any]
) -> Generator[StreamingEvent, None, bool]:
    """Handle a content delta; True when the thinking budget aborts the turn."""
    content = _normalize_content(delta.get("content"))
    if not content:
        return False
    reasoning_text = ""
    reasoning_parser = state.reasoning_parser
    if state.native_thinking_seen and reasoning_parser is None:
        # Provider already separated reasoning into native reasoning_content;
        # keep visible content verbatim so literal tags in code stay intact.
        visible_text = content
    elif reasoning_parser is not None and not state.native_thinking_seen:
        parsed_reasoning, parsed_visible = reasoning_parser.feed(content)
        reasoning_text = engine._sanitize_thinking(parsed_reasoning)
        visible_text = state.content_sanitizer.sanitize(
            parsed_visible, engine._sanitize_content
        )
        if reasoning_text and reasoning_parser.used_markers:
            engine._log_reasoning_parser_fallback(
                parser_mode="stream_fallback",
                reasoning_chars=len(reasoning_text),
                visible_chars=len(visible_text),
            )
    else:
        visible_text = state.content_sanitizer.sanitize(content, engine._sanitize_content)
    if reasoning_text and (yield from _emit_thinking(engine, state, reasoning_text)):
        return True
    if visible_text:
        engine._record_visible_output(visible_text)
        yield StreamingEvent(kind="content", text=visible_text)
    return False


def _consume_frame(  # noqa: PLR0913 - the turn's per-frame collaborators.
    engine: Any,
    state: _StreamState,
    chunk: Any,
    probe: Any,
    prefill: LlamaPrefillStream,
    metrics: Any,
) -> Generator[Any, None, bool]:
    """Handle one decoded frame; True when the line loop must stop."""
    if not isinstance(chunk, dict):
        return False
    probe.note_frame(chunk)
    if str(chunk.get("object") or "") == FINISH_REASON_PROVIDER_ERROR:
        # In-band error frame: terminal, but not success.
        state.inband_error = str(chunk.get("error") or chunk.get("message") or "")[:200]
        return True
    # The final include_usage chunk typically carries usage with empty/missing
    # choices — capture it before the choices-required short-circuit below.
    if isinstance(chunk.get("usage"), dict):
        engine._record_provider_usage(chunk)
        parsed_usage = _parse_usage(
            chunk,
            model_name=engine.model_name,
            provider=engine._PROVIDER_LABEL,
            time_to_first_token_ms=engine._current_time_to_first_token_ms(),
        )
        if parsed_usage is not None:
            state.stream_usage = parsed_usage
    yield from prefill.feed(chunk)
    yield from metrics.feed(chunk)
    state.normalizer.feed(chunk)  # diagnostic-only; logs and never raises
    choices = chunk.get("choices")
    if not isinstance(choices, list) or not choices:
        return False
    delta = choices[0].get("delta") if isinstance(choices[0], dict) else None
    if not isinstance(delta, dict):
        return False
    if has_generated_delta(chunk):
        engine._record_first_chunk()
    if (yield from _emit_native_reasoning(engine, state, extract_reasoning_delta(delta))):
        return True
    return (yield from _emit_content(engine, state, delta))


def _flush_reasoning_tail(
    engine: Any, state: _StreamState
) -> Generator[StreamingEvent, None, None]:
    """Emit what the reasoning parser still holds once the stream has ended."""
    reasoning_parser = state.reasoning_parser
    if state.thinking_budget_aborted or reasoning_parser is None or state.native_thinking_seen:
        return
    tail_reasoning, tail_visible = reasoning_parser.flush()
    sanitized_reasoning = engine._sanitize_thinking(tail_reasoning)
    sanitized_visible = state.content_sanitizer.sanitize(tail_visible, engine._sanitize_content)
    if sanitized_reasoning and reasoning_parser.used_markers:
        engine._log_reasoning_parser_fallback(
            parser_mode="stream_fallback",
            reasoning_chars=len(sanitized_reasoning),
            visible_chars=len(sanitized_visible),
        )
    if sanitized_reasoning:
        thinking_guard = state.thinking_guard
        suppressed = thinking_guard is not None and thinking_guard.feed(sanitized_reasoning)
        if not suppressed:
            yield StreamingEvent(kind="thinking", text=sanitized_reasoning)
    if sanitized_visible:
        engine._record_visible_output(sanitized_visible)
        yield StreamingEvent(kind="content", text=sanitized_visible)


def _resolve_finish_reason(engine: Any, state: _StreamState) -> str:
    """Finalize the normalizer, log the guard verdict and pick the finish reason."""
    normalizer = state.normalizer
    # Finalize BEFORE resolving: the reasoning-only verdict comes from the
    # normalizer's terminal pass (idempotent; the caller's ``finally`` repeats
    # it for the counters).
    with contextlib.suppress(Exception):
        normalizer.finalize_for_counters()
    # The finish reason rides the terminal chunk so the signal stays
    # request-scoped (a shared engine attribute leaked reasoning-only verdicts
    # across concurrent/later requests).
    log_guard_verdict(engine, state.thinking_guard, aborted=state.thinking_budget_aborted)
    if state.thinking_budget_aborted:
        return FINISH_REASON_THINKING_BUDGET
    finish_reason: str = _resolve_vllm_stream_finish_reason(
        saw_terminal=(state.saw_sentinel or normalizer.saw_terminal_evidence),
        inband_error=state.inband_error,
        reasoning_only=normalizer.reasoning_only_detected,
        terminal_finish_reason=normalizer.terminal_finish_reason,
    )
    if finish_reason in (FINISH_REASON_INCOMPLETE, FINISH_REASON_PROVIDER_ERROR):
        log_vllm_stream_terminal_gap(
            engine,
            finish_reason=finish_reason,
            inband_error=state.inband_error,
            diagnostics=_terminal_gap_diagnostics(normalizer, [], state.started_at),
        )
    return finish_reason
