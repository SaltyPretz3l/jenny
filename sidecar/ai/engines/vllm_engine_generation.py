# ruff: noqa: PLR0913
"""Generation and streaming methods for the vLLM engine (split from vllm_engine.py)."""

from __future__ import annotations

import json
import logging
import time
from collections.abc import Generator
from typing import Any

import httpx

from sidecar.ai.engines.base import EngineMessage, clamp_timeout_to_deadline
from sidecar.ai.engines.engine_events import EngineEvent
from sidecar.ai.engines.provider_call_finalize import ProviderCallFinalizer
from sidecar.ai.engines.provider_http import ProviderHttpError
from sidecar.ai.engines.provider_metrics import ProviderMetrics
from sidecar.ai.engines.request_route import route_token_headers
from sidecar.ai.engines.vllm_engine_completion import _VLLMCompletionMixin
from sidecar.ai.engines.vllm_engine_generation_stream import (
    _SSE_DONE,
    _SSE_SKIP,
    _consume_frame,
    _decode_sse_line,
    _flush_reasoning_tail,
    _new_stream_state,
    _prepare_stream_request,
    _resolve_finish_reason,
)
from sidecar.ai.engines.vllm_json_mode import _JsonModeMixin, _retry_json_mode_once
from sidecar.ai.engines.vllm_sse_stream import (
    LlamaPrefillStream,
    _iter_bounded_sse_lines,  # noqa: F401 - compatibility re-export
    _iter_cancel_aware_sse_lines,
    _resolve_vllm_stream_finish_reason,
    _terminal_gap_diagnostics,
)
from sidecar.ai.engines.vllm_tool_stream import (
    THINKING_BUDGET_ABORT_EVENT,
    _collect_normalized_tool_calls,
    _raise_if_cancelled,
    _stream_tool_response,
    log_guard_verdict,
    log_rejected_tool_input,
    log_truncated_tool_calls,
)
from sidecar.ai.routing.provider_stream_normalizer import (
    FINISH_REASON_INCOMPLETE,
    FINISH_REASON_PROVIDER_ERROR,
    FINISH_REASON_THINKING_BUDGET,
    NormalizedStreamEvent,
    ProviderStreamNormalizer,
)
from sidecar.ai.thinking_guard import (
    guarded_output_tokens,
    resolve_thinking_budget_chars,
)
from sidecar.ai.tools.models import ToolCallRequest
from sidecar.runtime.vllm_engine_support import (
    EngineConnectionError,
    GenerationError,
    GenerationResult,
    GenerationUsage,
    ModelNotLoadedError,
    StreamChunk,
    StreamingEvent,
    ThinkingRepetitionGuard,
    _build_tools_payload,
    log_vllm_stream_terminal_gap,
)

logger = logging.getLogger(__name__)
# Compatibility alias: the abort event now lives beside its logger in
# ``vllm_tool_stream``.
_EVENT = THINKING_BUDGET_ABORT_EVENT

_STREAM_TIMEOUT_SECONDS = 120.0


class _VLLMGenerationMixin(_JsonModeMixin, _VLLMCompletionMixin):
    # Per engine class: whether chat-completion calls carry the request's opaque
    # routing token (request_route.py) to a gateway on a loopback IP literal.
    _SENDS_ROUTE_TOKEN: bool = False

    def _prepare_prefill(self, payload: dict[str, Any]) -> LlamaPrefillStream:
        prefill = LlamaPrefillStream(self)
        prefill.configure_request(payload)
        return prefill

    def _build_thinking_guard(
        self, max_tokens: int, reasoning_parser: Any
    ) -> ThinkingRepetitionGuard | None:
        if not (self._reasoning_output_enabled() or reasoning_parser is not None):
            return None
        from sidecar.runtime.local_engine.request_context import thinking_action_loop_check

        return ThinkingRepetitionGuard(
            max_chars=resolve_thinking_budget_chars(self, max_tokens),
            action_loop_check=thinking_action_loop_check(self),
        )

    @_retry_json_mode_once
    def stream(  # BaseEngine transport contract.
        self,
        prompt: str,
        max_tokens: int = 256,
        temperature: float = 0.7,
        reasoning_effort: str | None = None,
        prompt_cache_enabled: bool = False,
        system: str = "",
        messages: list[EngineMessage] | None = None,
        response_format: Any = None,
        cancel_handle: Any = None,
        wall_clock_deadline: float | None = None,
        _probe: Any = None,  # supplied by _retry_json_mode_once
    ) -> Generator[StreamChunk | EngineEvent, None, None]:
        # ``wall_clock_deadline`` is an OPTIONAL widening of BaseEngine.stream:
        # this mode previously hardcoded a 120 s transport timeout even though
        # its caller owns a turn deadline, so a transport acquisition could
        # outlive the routing watchdog. Optional-keyword widening keeps every
        # existing caller (and every subclass/mock implementing the ABC)
        # signature-compatible.
        self._assert_ready()
        request = _prepare_stream_request(
            self,
            prompt=prompt,
            max_tokens=max_tokens,
            temperature=temperature,
            reasoning_effort=reasoning_effort,
            prompt_cache_enabled=prompt_cache_enabled,
            system=system,
            messages=messages,
            response_format=response_format,
        )
        prefill = request.prefill
        finalizer = ProviderCallFinalizer(self)
        metrics = ProviderMetrics.for_engine(self)
        try:
            guarded = guarded_output_tokens(self, max_tokens, reasoning_effort)
            state = _new_stream_state(self, guarded, request.reasoning_output_enabled)
            finalizer.normalizer = state.normalizer
            request_timeout = clamp_timeout_to_deadline(
                _STREAM_TIMEOUT_SECONDS,
                wall_clock_deadline,
            )
            # Pooled: the engine's ProviderHttpService owns a keep-alive client
            # (and the base_url), so a streaming turn no longer pays a fresh
            # connection setup per call. The per-call timeout override carries
            # the deadline-clamped transport bound the old throwaway client got
            # from its constructor.
            yield from metrics.start_events()
            with self._service.stream_response(
                "POST",
                "/chat/completions",
                json=request.payload,
                timeout=request_timeout,
                **self._completion_header_kwargs(),
            ) as response:
                self._raise_for_stream_status(response)
                yield from prefill.start_events()
                for line in _iter_cancel_aware_sse_lines(response, cancel_handle):
                    chunk = _decode_sse_line(line)
                    if chunk is _SSE_SKIP:
                        continue
                    if chunk is _SSE_DONE:
                        state.saw_sentinel = True
                        break
                    if (yield from _consume_frame(self, state, chunk, _probe, prefill, metrics)):
                        break
                yield from _flush_reasoning_tail(self, state)
                stream_finish_reason = _resolve_finish_reason(self, state)
                finalizer.finish_reason = stream_finish_reason
                finalizer.finalize(cancel_handle=cancel_handle)
                yield StreamingEvent(
                    kind="done",
                    finish_reason=stream_finish_reason,
                    usage=state.stream_usage,
                )
        except httpx.ConnectError as exc:
            raise EngineConnectionError(
                f"Could not connect to {self._DISPLAY_NAME} at {self._base_url}: {exc}"
            ) from exc
        except httpx.HTTPStatusError as exc:
            raise GenerationError(
                f"{self._DISPLAY_NAME} streaming request failed with "
                f"status {exc.response.status_code}"
            ) from exc
        except (EngineConnectionError, ModelNotLoadedError, GenerationError, ProviderHttpError):
            raise
        except Exception as exc:
            _raise_if_cancelled(cancel_handle)
            raise GenerationError(f"{self._DISPLAY_NAME} streaming failed: {exc}") from exc
        finally:
            finalizer.finalize(cancel_handle=cancel_handle)

    @_retry_json_mode_once
    def stream_with_tools(  # BaseEngine transport contract.
        self,
        prompt: str,
        tools: list[dict[str, Any]],
        max_tokens: int = 256,
        temperature: float = 0.7,
        reasoning_effort: str | None = None,
        prompt_cache_enabled: bool = False,
        system: str = "",
        messages: list[EngineMessage] | None = None,
        response_format: Any = None,
        cancel_handle: Any = None,
        wall_clock_deadline: float | None = None,
        _probe: Any = None,  # supplied by _retry_json_mode_once
    ) -> Generator[StreamChunk | EngineEvent, None, GenerationResult]:
        _raise_if_cancelled(cancel_handle)
        self._assert_ready()
        payload = self._build_tool_stream_payload(
            prompt=prompt,
            tools=tools,
            max_tokens=max_tokens,
            temperature=temperature,
            reasoning_effort=reasoning_effort,
            prompt_cache_enabled=prompt_cache_enabled,
            system=system,
            messages=messages,
            response_format=response_format,
        )
        prefill = self._prepare_prefill(payload)
        normalizer = ProviderStreamNormalizer(provider="vllm")
        content_parts: list[str] = []
        thinking_parts: list[str] = []
        tool_calls: list[ToolCallRequest] = []
        truncated_calls: list[NormalizedStreamEvent] = []
        usage: GenerationUsage | None = None
        finalizer = ProviderCallFinalizer(self)
        metrics = ProviderMetrics.for_engine(self)
        finalizer.normalizer = normalizer
        try:
            started_at = time.monotonic()
            reasoning_parser = self._create_request_reasoning_parser()
            thinking_guard = self._build_thinking_guard(
                guarded_output_tokens(self, max_tokens, reasoning_effort), reasoning_parser
            )
            request_timeout = clamp_timeout_to_deadline(
                _STREAM_TIMEOUT_SECONDS,
                wall_clock_deadline,
            )
            _raise_if_cancelled(cancel_handle)
            # Pooled, exactly like ``stream()`` above.
            #
            # There is deliberately NO client-level cancel callback here. This
            # path used to register one that called ``client.close()`` on
            # cancel; against the SHARED pooled client that permanently bricks
            # the engine, because an httpx.Client cannot be reopened and every
            # later post_json/stream would fail. Cancellation is already
            # handled at the RESPONSE level inside
            # ``_iter_cancel_aware_sse_lines`` -- the same seam
            # chatgpt_subscription relies on -- which closes only this
            # response and leaves the pool intact.
            yield from metrics.start_events()
            with self._service.stream_response(
                "POST",
                "/chat/completions",
                json=payload,
                timeout=request_timeout,
                **self._completion_header_kwargs(),
            ) as response:
                _raise_if_cancelled(cancel_handle)
                self._raise_for_stream_status(response)
                # The probe keeps the terminal in-band error text for the JSON-mode retry
                # (an attribute target, so the function gains no statement).
                (
                    usage,
                    saw_sentinel,
                    thinking_budget_aborted,
                    _probe.inband_error,
                ) = yield from _stream_tool_response(
                    self,
                    response,
                    cancel_handle=cancel_handle,
                    normalizer=normalizer,
                    content_parts=content_parts,
                    thinking_parts=thinking_parts,
                    tool_calls=tool_calls,
                    parser=reasoning_parser,
                    guard=thinking_guard,
                    truncated=truncated_calls,
                    prefill=prefill,
                    metrics=metrics,
                    tools=tools,
                )
            _collect_normalized_tool_calls(
                list(normalizer.finalize()), tool_calls, truncated=truncated_calls
            )
            log_truncated_tool_calls(
                self, truncated_calls, terminal_finish_reason=normalizer.terminal_finish_reason
            )
            log_guard_verdict(self, thinking_guard, aborted=thinking_budget_aborted)
            if thinking_budget_aborted:
                finish_reason = FINISH_REASON_THINKING_BUDGET
            else:
                finish_reason = _resolve_vllm_stream_finish_reason(
                    saw_terminal=saw_sentinel or normalizer.saw_terminal_evidence,
                    inband_error=_probe.inband_error,
                    reasoning_only=normalizer.reasoning_only_detected,
                    terminal_finish_reason=normalizer.terminal_finish_reason,
                    has_tool_calls=bool(tool_calls),
                )
                if finish_reason in (FINISH_REASON_INCOMPLETE, FINISH_REASON_PROVIDER_ERROR):
                    # Same actionable event as stream(): without it a socket EOF
                    # mid-tool-turn looked like a clean completion in the logs.
                    log_vllm_stream_terminal_gap(
                        self,
                        finish_reason=finish_reason,
                        inband_error=_probe.inband_error,
                        diagnostics=_terminal_gap_diagnostics(
                            normalizer, truncated_calls, started_at
                        ),
                    )
            # A cap rejection drops the call under ANY finish: a model that closed
            # an over-cap call cleanly (``stop``) left only its preamble, which is
            # not an answer (sweep W3-B1). A cut-off call counts only at ``length``.
            rejection_reason = normalizer.tool_input_rejection_reason
            if rejection_reason:
                log_rejected_tool_input(
                    self,
                    reason=rejection_reason,
                    finish_reason=finish_reason,
                    terminal_finish_reason=normalizer.terminal_finish_reason,
                )
            tool_call_truncated = bool(rejection_reason) or (
                finish_reason == "length" and bool(truncated_calls)
            )
            finalizer.finish_reason = finish_reason
            finalizer.finalize(cancel_handle=cancel_handle)
            yield StreamingEvent(kind="done", finish_reason=finish_reason)
            guard_reason = (
                str(
                    getattr(thinking_guard, "first_trip_reason", "")
                    or getattr(thinking_guard, "stop_reason", "")
                    or ""
                )
                if thinking_budget_aborted and thinking_guard is not None
                else ""
            )
            repetition_onset = (
                getattr(thinking_guard, "repetition_onset_offset_chars", None)
                if thinking_budget_aborted and thinking_guard is not None
                else None
            )
            return GenerationResult(
                content="".join(content_parts).strip(),
                tool_calls=tuple(tool_calls),
                finish_reason=finish_reason,
                usage=usage,
                thinking_text="".join(thinking_parts).strip(),
                tool_call_truncated=tool_call_truncated,
                tool_call_rejected_reason=rejection_reason,
                thinking_guard_reason=guard_reason,
                thinking_repetition_onset_chars=repetition_onset,
            )
        except Exception as error:
            _raise_if_cancelled(cancel_handle)
            if isinstance(error, (GenerationError, EngineConnectionError, ProviderHttpError)):
                raise
            raise GenerationError(
                f"{self._DISPLAY_NAME} tool streaming failed: {type(error).__name__}"
            ) from error
        finally:
            finalizer.finalize(cancel_handle=cancel_handle)

    def _build_tool_stream_payload(  # mirrors stream contract.
        self,
        *,
        prompt: str,
        tools: list[dict[str, Any]],
        max_tokens: int,
        temperature: float,
        reasoning_effort: str | None,
        prompt_cache_enabled: bool,
        system: str,
        messages: list[EngineMessage] | None,
        response_format: Any,
    ) -> dict[str, Any]:
        payload = self._build_payload(
            prompt=prompt,
            max_tokens=max_tokens,
            temperature=temperature,
            reasoning_effort=reasoning_effort,
            prompt_cache_enabled=prompt_cache_enabled,
            system=system,
            messages=messages,
            response_format=response_format,
        )
        tool_defs = _build_tools_payload(tools)
        if tool_defs:
            payload["tools"] = tool_defs
            if getattr(self, "_served_parallel_tool_calls", None) is True:
                payload["parallel_tool_calls"] = True
        payload["stream"] = True
        payload["stream_options"] = {"include_usage": True}
        num_predict = self._fit_output_to_window(payload)
        payload_messages = payload.get("messages")
        self._record_provider_request(
            think_enabled=self._reasoning_output_enabled(),
            num_predict=num_predict,
            temperature=float(payload.get("temperature") or temperature),
            message_count=(len(payload_messages) if isinstance(payload_messages, list) else 0),
            tool_count=len(tool_defs),
            tool_capable=bool(tool_defs),
            tool_payload_bytes=len(json.dumps(tool_defs)) if tool_defs else 0,
            provider_sampler=payload,
            final_output_tokens=max_tokens,
            thinking_headroom_tokens=max(num_predict - max_tokens, 0),
        )
        return payload

    def _completion_request_headers(self) -> dict[str, str] | None:
        """Per-call headers for a chat-completion request; none unless the class opts in."""
        return route_token_headers(self._base_url) if self._SENDS_ROUTE_TOKEN else None

    def _completion_header_kwargs(self) -> dict[str, Any]:
        # No ``headers`` keyword at all without one: the call stays exactly as before.
        headers = self._completion_request_headers()
        return {} if headers is None else {"headers": headers}

    def _raise_for_stream_status(self, response: Any) -> None:
        """Map an initial streaming status; remote providers override with typed errors."""
        response.raise_for_status()
