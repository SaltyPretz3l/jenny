"""Named phases of one generation step, streamed or not.

Split from ``generation_runtime.generate_step`` (row 208, item 5): preparing the
prompt, recording the request diagnostics, running the provider call under the
retry policy, recovering from a failed call (fallback model or a typed failure),
the cache-break check and the prefix-reuse record. The ordering and the
``try``/``except`` structure stay in ``generation_runtime.generate_step``.

Names that ``generation_runtime`` defines or aliases, including the ones the
test suite patches there (``execute_with_provider_retry``,
``stream_generate_with_tools``, ``log_event``), are read through a
function-local import of that module (the hub) at call time, so a patch on the
hub still reaches this code and this module's import fan-out stays bounded.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any

from sidecar.ai.engines import provider_http as _provider_http
from sidecar.ai.routing import generation_diagnostics as _generation_diagnostics
from sidecar.ai.routing import vision_turn as _vision_turn
from sidecar.ai.tools import models as _tool_models

# Same logger name as the hub so the records keep their pre-split logger
# identity.
logger = logging.getLogger("sidecar.ai.routing.generation_runtime")


@dataclass(frozen=True)
class _StepCall:
    """The fixed inputs of one ``generate_step`` call."""

    kernel: Any
    latest_user_content: str
    working_messages: list[dict[str, object]]
    reasoning_effort: str | None
    prompt_cache_enabled: bool
    source_key: str
    system_prompt: Any
    tool_schemas: list[dict[str, Any]]
    cache_break_detector: Any | None
    runtime: Any | None
    response_format: Any | None


def _prepare_prompt(call: _StepCall) -> tuple[Any, int]:
    """Apply vision degradation and the preview budget; resolve the output cap."""
    import sidecar.ai.routing.generation_runtime as _gr_hub

    kernel = call.kernel
    images, anchor = _gr_hub._vision_context(call.runtime)
    prompt_messages = _vision_turn.engine_messages_with_vision_degradation(
        kernel._engine_messages,
        call.working_messages,
        primary_system_text=str(call.system_prompt),
        vision_images=images, vision_anchor_text=anchor, runtime=call.runtime,
        on_anchor_lost=_gr_hub._log_vision_anchor_lost,
    )
    max_tokens = _gr_hub.resolve_effective_max_tokens(
        kernel._config.max_tokens,
        kernel._engine.get_model_max_output_tokens(),
        user_override=getattr(kernel._config, "resolved_user_max_output_tokens", None),
    )
    # Preview helpers load on use to preserve the server startup budget.
    from sidecar.ai.routing import preview_vision as _preview_vision

    return _preview_vision.prepare_preview_messages(
        kernel, call.runtime, prompt_messages,
        system=str(call.system_prompt), tools=call.tool_schemas, max_tokens=max_tokens,
        anchor_text=call.latest_user_content,
    )


def _record_request_diagnostics(call: _StepCall, prompt_messages: Any) -> Any:
    """Record the prompt state and request fingerprint; return the prefix observation."""
    if call.cache_break_detector is not None:
        call.cache_break_detector.record_prompt_state(
            call.source_key,
            call.system_prompt,
            call.tool_schemas,
        )
    runtime = call.runtime
    request_id = getattr(runtime, "request_id", "") if runtime is not None else ""
    _generation_diagnostics.record_request_fingerprint_if_available(
        call.kernel,
        request_id=request_id,
        system_prompt=call.system_prompt,
        tool_schemas=call.tool_schemas,
    )
    return _generation_diagnostics.observe_prefix(
        source_key=call.source_key,
        system_prompt=call.system_prompt,
        tool_schemas=call.tool_schemas,
        prompt_messages=prompt_messages,
    )


def _generate_with_provider_retry(
    call: _StepCall,
    prompt_messages: Any,
    max_tokens: int,
    attempt_stream_event_types: set[str],
    retry_stream_event_types: set[str],
) -> tuple[Any, set[str]]:
    """Run the provider call under the retry policy; streamed when the turn streams."""
    import sidecar.ai.routing.generation_runtime as _gr_hub

    kernel = call.kernel
    runtime = call.runtime
    def _before_retry(_context: Any, _error: _provider_http.ProviderHttpError) -> None:
        if runtime is None or not runtime.streaming:
            return
        _gr_hub._reset_stream_before_provider_retry(
            runtime,
            attempt_stream_event_types,
            retry_stream_event_types,
        )

    def _operation(context: Any) -> tuple[Any, set[str]]:
        if runtime is not None and runtime.streaming:
            return _gr_hub.stream_generate_with_tools(
                kernel,
                runtime=runtime,
                latest_user_content=call.latest_user_content,
                prompt_messages=prompt_messages,
                max_tokens=context.max_tokens,
                reasoning_effort=call.reasoning_effort,
                prompt_cache_enabled=call.prompt_cache_enabled,
                system_prompt=call.system_prompt,
                tool_schemas=call.tool_schemas,
                response_format=call.response_format,
                event_types_sink=attempt_stream_event_types,
            )
        return (
            kernel._engine.generate_with_tools(
                prompt=call.latest_user_content,
                tools=call.tool_schemas,
                max_tokens=context.max_tokens,
                temperature=kernel._config.temperature,
                reasoning_effort=(
                    call.reasoning_effort or kernel._config.reasoning_effort or None
                ),
                prompt_cache_enabled=call.prompt_cache_enabled,
                system=kernel._system_prompt_for_engine(call.system_prompt),
                messages=prompt_messages,
                response_format=call.response_format,
            ),
            set(),
        )

    return _gr_hub.execute_with_provider_retry(
        operation=_operation,
        logger=logger,
        component="ai.router",
        event_prefix="ai.router.retry",
        request_source=_gr_hub.QUERY_SOURCE_CHAT_SEND,
        provider=kernel._config.engine_type,
        model=kernel._config.model,
        initial_max_tokens=max_tokens,
        feature_flags=kernel._config.feature_flags,
        cancel_handle=runtime.cancel_handle if runtime is not None else None,
        runtime=runtime,
        inference_token_ceilings=_gr_hub._inference_budget.inference_budget_ceilings(
            kernel._engine, max_tokens, getattr(runtime, "inference_admission", None)),
        before_retry=_before_retry if runtime is not None and runtime.streaming else None,
    )


def _try_fallback_model(
    call: _StepCall,
    error: Exception,
    attempt_stream_event_types: set[str],
) -> tuple[_tool_models.GenerationResult, set[str]] | None:
    """Ask the hub for a fallback-model generation after a failed provider call."""
    import sidecar.ai.routing.generation_runtime as _gr_hub

    return _gr_hub._try_fallback(
        call.kernel,
        error,
        latest_user_content=call.latest_user_content,
        working_messages=call.working_messages,
        reasoning_effort=call.reasoning_effort,
        prompt_cache_enabled=call.prompt_cache_enabled,
        system_prompt=call.system_prompt,
        tool_schemas=call.tool_schemas,
        runtime=call.runtime,
        attempt_event_types=attempt_stream_event_types,
    )


def _log_provider_error(error: _provider_http.ProviderHttpError) -> None:
    """Log a failed provider call."""
    import sidecar.ai.routing.generation_runtime as _gr_hub

    _gr_hub.log_event(
        logger,
        logging.ERROR,
        component="ai.router",
        event="ai.router.generation_failed",
        message=f"model generation failed: {error}",
        status="failure",
        data={
            "error_type": type(error).__name__,
            "classification": error.classification,
            "status_code": error.status_code,
            "code": _gr_hub.CMP_LOOP_GENERATION_FAILED,
            "provider_code": error.code,
            "retryable": error.retryable,
        },
    )


def _provider_failure(error: _provider_http.ProviderHttpError) -> Exception:
    """The typed failure a provider error becomes when no fallback answered."""
    import sidecar.ai.routing.generation_runtime as _gr_hub

    return _gr_hub.ToolExecutionFailure(
        code=_gr_hub.CMP_LOOP_GENERATION_FAILED,
        message=f"model generation failed: {error}",
        retryable=error.retryable,
        error_details={
            "category": "provider",
            # provider_code alone cannot identify a 401: CMP-CLOUD-1003 also covers
            # 5xx and context_overflow. Electron's one-shot auth retry keys on this.
            "classification": error.classification,
            "error_type": type(error).__name__,
            "provider_code": error.code,
            "error_message": str(error),
        },
    )


def _log_generation_error(error: Exception) -> tuple[bool, dict[str, str]]:
    """Log any other generation failure; return its retryability and failure metadata."""
    import sidecar.ai.routing.generation_runtime as _gr_hub

    retryable = _gr_hub._is_retryable_generation_error(error)
    failure_metadata = _gr_hub._generation_failure_metadata(error)
    _gr_hub.log_event(
        logger,
        logging.ERROR,
        component="ai.router",
        event="ai.router.generation_failed",
        message=f"model generation failed: {error}",
        status="failure",
        data={
            "error_type": type(error).__name__,
            "code": _gr_hub.CMP_LOOP_GENERATION_FAILED,
            "provider_code": failure_metadata["provider_code"],
            "category": failure_metadata["category"],
            "retryable": retryable,
        },
    )
    return retryable, failure_metadata


def _generation_failure(
    error: Exception, retryable: bool, failure_metadata: dict[str, str],
) -> Exception:
    """The typed failure any other generation error becomes when no fallback answered."""
    import sidecar.ai.routing.generation_runtime as _gr_hub

    return _gr_hub.ToolExecutionFailure(
        code=_gr_hub.CMP_LOOP_GENERATION_FAILED,
        message=f"model generation failed: {error}",
        retryable=retryable,
        error_details=failure_metadata,
    )


def _check_cache_break(call: _StepCall, result: _tool_models.GenerationResult) -> None:
    """Log a prompt-cache break when the response's cache usage shows one."""
    import sidecar.ai.routing.generation_runtime as _gr_hub

    raw_usage = result.usage.raw_usage if result.usage is not None else {}
    cache_break_detector = call.cache_break_detector
    if cache_break_detector is None or not isinstance(raw_usage, dict) or not raw_usage:
        return
    kernel = call.kernel
    cache_read_tokens = kernel._cache_usage_tokens(
        raw_usage,
        "cache_read_input_tokens",
        "cache_read_tokens",
    )
    cache_creation_tokens = kernel._cache_usage_tokens(
        raw_usage,
        "cache_creation_input_tokens",
        "cache_write_tokens",
    )
    cache_break = cache_break_detector.check_response_for_cache_break(
        call.source_key,
        cache_read_tokens,
    )
    if cache_break.detected:
        _gr_hub.log_event(
            logger,
            logging.WARNING,
            component="ai.router",
            event="ai.router.prompt_cache_break_detected",
            message="Prompt cache break detected",
            status="degraded",
            data={
                "code": _gr_hub.CMP_CACHE_BREAK_DETECTED,
                "cache_read_tokens": cache_read_tokens,
                "cache_creation_tokens": cache_creation_tokens,
                "reason": cache_break.reason,
                "changed_categories": list(cache_break.changed_categories),
            },
            request_id=call.source_key,
        )


def _record_prefix_reuse(call: _StepCall, prefix_observation: Any) -> None:
    """Record how much of the prompt prefix the engine reused."""
    import sidecar.ai.routing.generation_runtime as _gr_hub

    kernel = call.kernel
    runtime = call.runtime
    _generation_diagnostics.record_prefix_reuse(
        _gr_hub.current_diagnostics_store(kernel._engine),
        _generation_diagnostics.PrefixReuseRecord(
            request_id=getattr(runtime, "request_id", "") if runtime is not None else "",
            observation=prefix_observation,
            engine_type=kernel._config.engine_type,
            model=kernel._config.model,
            iteration=getattr(runtime, "current_iteration", None),
            source_key=call.source_key,
        ),
    )
