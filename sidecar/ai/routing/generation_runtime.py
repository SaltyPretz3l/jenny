"""Generation/runtime helpers extracted from the router facade."""

from __future__ import annotations

import importlib
import logging
from contextlib import nullcontext
from dataclasses import replace as _dataclass_replace
from functools import partial
from types import SimpleNamespace
from typing import Any

from sidecar.ai import config as _ai_config
from sidecar.ai import error_codes as _error_codes
from sidecar.ai.engines import admitted as _admitted
from sidecar.ai.engines import inference_budget as _inference_budget
from sidecar.ai.engines import provider_http as _provider_http
from sidecar.ai.routing import generation_runtime_step as _step
from sidecar.ai.routing import generation_runtime_stream as _grs
from sidecar.ai.routing import generation_support as _generation_support
from sidecar.ai.routing import loop_events as _loop_events
from sidecar.ai.routing import retry as _retry
from sidecar.ai.routing import vision_turn as _vision_turn
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.tools import contracts as _tool_contracts
from sidecar.ai.tools import models as _tool_models
from sidecar.exceptions import CompanionError
from sidecar.runtime.chat_models import TerminalChatStateError
from sidecar.runtime.diagnostics import log_event
from sidecar.runtime.local_engine.request_context import (
    consume_provider_call_purpose,
    current_diagnostics_store,
    scoped_chat_request_context,
    set_next_provider_call_purpose,
)

logger = logging.getLogger(__name__)

LOCAL_FIRST_FALLBACK_ENGINES = _ai_config.LOCAL_FIRST_FALLBACK_ENGINES
ProviderHttpError = _provider_http.ProviderHttpError
CMP_CACHE_BREAK_DETECTED = _error_codes.CMP_CACHE_BREAK_DETECTED
CMP_LOOP_GENERATION_FAILED = _error_codes.CMP_LOOP_GENERATION_FAILED
FallbackTriggeredEvent = _loop_events.FallbackTriggeredEvent
QUERY_SOURCE_CHAT_SEND = _retry.QUERY_SOURCE_CHAT_SEND
execute_with_provider_retry = _retry.execute_with_provider_retry
ToolExecutionFailure = _tool_contracts.ToolExecutionFailure
GenerationResult = _tool_models.GenerationResult
resolve_effective_max_tokens = _generation_support.resolve_effective_max_tokens
strip_thinking_from_all_messages = _generation_support.strip_thinking_from_all_messages
# Re-export the moved streamed-generation entrypoint so
# ``generation_runtime.stream_generate_with_tools`` stays a hub global that
# router.py imports, this module and ``generation_runtime_step`` call through it,
# and the test suite monkeypatches.
stream_generate_with_tools = _grs.stream_generate_with_tools

_FALLBACK_ELIGIBLE_CLASSIFICATIONS = frozenset(
    {"api_timeout", "connection_error", "rate_limit", "server_error", "server_overload"}
)
_VISIBLE_STREAM_EVENT_TYPES = frozenset({"chat.token", "chat.thinking"})


def _vision_context(runtime: Any) -> tuple[Any, str]:
    """Current-turn images and their anchor text from the request context."""

    request_context = getattr(runtime, "request_context", None)
    return (
        getattr(request_context, "vision_images", ()),
        getattr(request_context, "vision_anchor_text", ""),
    )


def _skip_fallback_without_media(
    runtime: Any, images: Any, fallback_engine: Any, fallback_label: str
) -> bool:
    """True (and logged) when the turn carries images or audio the fallback cannot take."""

    audio = getattr(getattr(runtime, "request_context", None), "audio_clips", ())
    previews = images or getattr(runtime, "preview_images", {})
    for needed, supported, kind, event in (
        (previews, _vision_turn.engine_supports_vision, "vision",
         "ai.router.vision_fallback_skipped"),
        (audio, _vision_turn.engine_supports_audio, "audio",
         "ai.router.audio_fallback_skipped"),
    ):
        if needed and not supported(fallback_engine):
            log_event(
                logger,
                logging.WARNING,
                component="ai.router",
                event=event,
                message=f"Skipped fallback engine without {kind} support.",
                status="skipped",
                data={"fallback_model": fallback_label},
            )
            return True
    return False


def _log_vision_anchor_lost(iteration: int, image_count: int) -> None:
    log_event(
        logger, logging.WARNING, component="ai.router", event="ai.router.vision_anchor_lost",
        message="Vision anchor was lost after generation; continuing without images.",
        status="degraded", data={"iteration": iteration, "image_count": image_count},
    )


def build_compaction_generate_fn(
    kernel: Any,
    *,
    request_id: str,
    max_tokens: int,
    prompt_cache_enabled: bool,
    runtime: Any | None = None,
    purpose: str = "compaction_summary",
    shared_prompt: tuple[Any, list[dict[str, Any]]] | None = None,
) -> Any:
    """Build a deadline-aware compaction generator on the canonical stream path.

    ``purpose`` tags each provider call this generator makes in the turn
    diagnostics (``provider_calls``), so an internal summary is never read as
    the user-visible answer.

    ``shared_prompt`` is the live request's ``(system prompt, tool schemas)``. When the
    engine opted in (``shared_prefix_summary``), the generator carries a second one as
    ``.shared_prefix`` that sends them unchanged and converts its rows as the live step
    does, so the summary request starts with the cached prefix (row 230 O2).
    """

    compaction_runtime = LoopRuntime(
        request_id=request_id,
        trace_id=getattr(runtime, "trace_id", "") if runtime is not None else "",
        session_id=getattr(runtime, "session_id", "") if runtime is not None else "",
        wall_clock_deadline=(
            getattr(runtime, "wall_clock_deadline", None) if runtime is not None else None
        ),
        chunk_inactivity_seconds=(
            getattr(runtime, "chunk_inactivity_seconds", 120.0)
            if runtime is not None
            else 120.0
        ),
        model_load_grace_seconds=(
            getattr(runtime, "model_load_grace_seconds", 300.0)
            if runtime is not None
            else 300.0
        ),
        cancel_handle=getattr(runtime, "cancel_handle", None) if runtime is not None else None,
        request_context=(
            getattr(runtime, "request_context", None) if runtime is not None else None
        ),
        inference_admission=(
            getattr(runtime, "inference_admission", None) if runtime is not None else None
        ),
    )

    def generate_fn(messages: list[Any], *, shared: bool = False) -> str:
        system_prompt: Any = ""
        tool_schemas: list[dict[str, Any]] = []
        prompt_messages: Any = messages
        if shared and shared_prompt is not None:
            system_prompt, tool_schemas = shared_prompt[0], list(shared_prompt[1] or [])
            prompt_messages = kernel._engine_messages(
                messages, primary_system_text=str(system_prompt)
            )

        def _operation(context: Any) -> Any:
            # Re-tagged per attempt: the engine consumes the purpose once.
            # An attempt that dies before the engine records the request
            # must not leave the tag for the turn's real answer to inherit.
            engine = getattr(kernel, "_engine", None)
            set_next_provider_call_purpose(engine, f"{purpose}_shared" if shared else purpose)
            try:
                return stream_generate_with_tools(
                    kernel,
                    runtime=compaction_runtime,
                    latest_user_content="",
                    prompt_messages=prompt_messages,
                    max_tokens=context.max_tokens,
                    # Thinking off: a thinking summarizer fixes on side details.
                    # Codex CLI forwards the effort verbatim, and its OpenAI
                    # models reject "none"; low is their floor.
                    reasoning_effort=(
                        "low" if kernel._config.engine_type == "codex-cli" else "none"
                    ),
                    prompt_cache_enabled=prompt_cache_enabled,
                    system_prompt=system_prompt,
                    tool_schemas=tool_schemas,
                )[0]
            finally:
                consume_provider_call_purpose(engine)

        result = execute_with_provider_retry(
            operation=_operation,
            logger=logger,
            component="ai.router",
            event_prefix="ai.router.compaction.retry",
            request_source=_retry.QUERY_SOURCE_BACKGROUND_SUMMARY,
            provider=kernel._config.engine_type,
            model=kernel._config.model,
            initial_max_tokens=max_tokens,
            feature_flags=kernel._config.feature_flags,
            cancel_handle=compaction_runtime.cancel_handle,
            runtime=compaction_runtime,
            inference_token_ceilings=_inference_budget.inference_budget_ceilings(
                getattr(kernel, "_engine", None), max_tokens,
                compaction_runtime.inference_admission,
            ),
        )
        if runtime is not None:  # row 166: paid for, whether or not the reply is usable
            runtime.auxiliary_usage().note(
                "helper" if runtime.is_in_process_child else "summary",
                getattr(result, "usage", None), kernel._config,
            )
        return _generation_support.compaction_reply_text(result, kernel._config.feature_flags)

    if shared_prompt is not None and getattr(
        getattr(kernel, "_engine", None), "shared_prefix_summary", False
    ) is True:
        generate_fn.shared_prefix = partial(generate_fn, shared=True)  # type: ignore[attr-defined]
    return generate_fn


def _create_engine(runtime_config: Any) -> Any:
    factory_module = importlib.import_module("sidecar.ai.engines.factory")
    return factory_module.create_engine(runtime_config)


def _reset_stream_before_provider_retry(
    runtime: Any,
    attempt_event_types: set[str],
    retry_event_types: set[str],
) -> None:
    """Discard output from a failed streamed attempt before provider replay."""

    runtime.last_iteration_unflushed = []
    if not _VISIBLE_STREAM_EVENT_TYPES.intersection(attempt_event_types):
        return
    runtime.emit(_loop_events.StreamResetEvent(reason="provider_retry"))
    retry_event_types.add("chat.stream_reset")


def _system_prompt_for_generation(
    kernel: Any,
    system_prompt: Any,
    *,
    prompt_cache_enabled: bool,
) -> str:
    _ = prompt_cache_enabled
    return kernel._system_prompt_for_engine(system_prompt)


def _to_generation_result(candidate: Any) -> GenerationResult:
    if isinstance(candidate, GenerationResult):
        return candidate
    return GenerationResult(content=str(candidate or "").strip(), finish_reason="stop")


def _is_fallback_eligible(error: ProviderHttpError | Exception) -> bool:
    if isinstance(error, ProviderHttpError):
        return (
            error.retryable
            and error.classification in _FALLBACK_ELIGIBLE_CLASSIFICATIONS
        )
    return isinstance(error, (TimeoutError, ConnectionError, OSError))


def _is_retryable_generation_error(error: Exception) -> bool:
    if isinstance(error, CompanionError):
        return error.retryable is True
    return isinstance(error, (TimeoutError, ConnectionError, OSError))


def _generation_failure_metadata(error: Exception) -> dict[str, str]:
    error_code = str(getattr(error, "code", "") or "").strip()
    is_ai_error = error_code.startswith("CMP-AI-")
    category = "provider" if is_ai_error else "runtime"
    if isinstance(error, (TimeoutError, ConnectionError, OSError)) and not is_ai_error:
        category = "transport"
    return {
        "category": category,
        "error_type": type(error).__name__,
        "provider_code": error_code if is_ai_error else "",
        "error_message": str(getattr(error, "message", "") or error),
    }


def _fallback_reason(error: ProviderHttpError | Exception) -> str:
    if isinstance(error, ProviderHttpError):
        return f"{error.classification}: {error}"
    return f"{type(error).__name__}: {error}"


def _close_fallback_engine(
    engine: Any,
    *,
    fallback_label: str,
    runtime: Any | None,
) -> None:
    request_id = str(getattr(runtime, "request_id", "") or "")
    for action_name in ("unload_model", "close"):
        action = getattr(engine, action_name, None)
        if not callable(action):
            continue
        try:
            action()
        except Exception as error:  # noqa: BLE001 - cleanup steps remain isolated.
            log_event(
                logger,
                logging.WARNING,
                component="ai.router",
                event=f"ai.router.fallback_engine_{action_name}_failed",
                message=f"Fallback engine {action_name} failed during cleanup.",
                status="failure",
                data={
                    "fallback_model": fallback_label,
                    "error_type": type(error).__name__,
                },
                request_id=request_id,
            )


def _try_fallback(
    kernel: Any,
    error: ProviderHttpError | Exception,
    *,
    latest_user_content: str,
    working_messages: list[dict[str, object]],
    reasoning_effort: str | None,
    prompt_cache_enabled: bool,
    system_prompt: Any,
    tool_schemas: list[dict[str, Any]],
    runtime: Any | None,
    attempt_event_types: set[str],
) -> tuple[GenerationResult, set[str]] | None:
    # A delegate's admitted model must not change after a provider failure.
    if getattr(getattr(runtime, "request_context", None), "agent_depth", 0) > 0:
        return None
    if not kernel._config.fallback_models or not _is_fallback_eligible(error):
        return None
    fallback_result = attempt_fallback_generation(
        kernel,
        original_error=error,
        latest_user_content=latest_user_content,
        working_messages=working_messages,
        reasoning_effort=reasoning_effort,
        prompt_cache_enabled=prompt_cache_enabled,
        system_prompt=system_prompt,
        tool_schemas=tool_schemas,
        runtime=runtime,
    )
    if fallback_result is not None and runtime is not None and runtime.streaming:
        _reset_stream_before_provider_retry(
            runtime, attempt_event_types, fallback_result[1],
        )
    return fallback_result


def generate_step(
    kernel: Any,
    *,
    latest_user_content: str,
    working_messages: list[dict[str, object]],
    reasoning_effort: str | None,
    prompt_cache_enabled: bool,
    source_key: str,
    system_prompt: Any,
    tool_schemas: list[dict[str, Any]],
    cache_break_detector: Any | None,
    runtime: Any | None = None,
    response_format: Any | None = None,
) -> tuple[GenerationResult, set[str]]:
    call = _step._StepCall(
        kernel=kernel,
        latest_user_content=latest_user_content,
        working_messages=working_messages,
        reasoning_effort=reasoning_effort,
        prompt_cache_enabled=prompt_cache_enabled,
        source_key=source_key,
        system_prompt=system_prompt,
        tool_schemas=tool_schemas,
        cache_break_detector=cache_break_detector,
        runtime=runtime,
        response_format=response_format,
    )
    prompt_messages, max_tokens = _step._prepare_prompt(call)
    prefix_observation = _step._record_request_diagnostics(call, prompt_messages)
    attempt_stream_event_types: set[str] = set()
    retry_stream_event_types: set[str] = set()
    try:
        generated, streamed_event_types = _step._generate_with_provider_retry(
            call, prompt_messages, max_tokens,
            attempt_stream_event_types, retry_stream_event_types,
        )
    except ProviderHttpError as error:
        _step._log_provider_error(error)
        fallback_result = _step._try_fallback_model(call, error, attempt_stream_event_types)
        if fallback_result is not None:
            return fallback_result
        raise _step._provider_failure(error) from error
    except (TerminalChatStateError, ToolExecutionFailure):
        raise
    except Exception as error:
        retryable, failure_metadata = _step._log_generation_error(error)
        fallback_result = _step._try_fallback_model(call, error, attempt_stream_event_types)
        if fallback_result is not None:
            return fallback_result
        raise _step._generation_failure(error, retryable, failure_metadata) from error
    streamed_event_types.update(retry_stream_event_types)
    result = _to_generation_result(generated)
    _step._check_cache_break(call, result)
    _step._record_prefix_reuse(call, prefix_observation)
    return result, streamed_event_types


def attempt_fallback_generation(
    kernel: Any,
    *,
    original_error: ProviderHttpError | Exception,
    latest_user_content: str,
    working_messages: list[dict[str, object]],
    reasoning_effort: str | None,
    prompt_cache_enabled: bool,
    system_prompt: Any,
    tool_schemas: list[dict[str, Any]],
    runtime: Any | None,
) -> tuple[GenerationResult, set[str]] | None:
    for fallback_model in kernel._config.fallback_models:
        normalized_engine_type = str(fallback_model.engine_type or "").strip().lower()
        fallback_label = f"{normalized_engine_type}/{fallback_model.model}"
        if normalized_engine_type not in LOCAL_FIRST_FALLBACK_ENGINES:
            log_event(
                logger,
                logging.WARNING,
                component="ai.router",
                event="ai.router.fallback_non_local_skipped",
                message="Skipped unsupported fallback engine per local-first policy.",
                status="skipped",
                data={"fallback_model": fallback_label},
            )
            continue
        fallback_engine: Any | None = None
        try:
            primary_engine_type = str(kernel._config.engine_type or "").strip().lower()
            overrides: dict[str, Any] = {
                "engine_type": normalized_engine_type,
                "model": fallback_model.model,
                "fallback_models": (),
            }
            if normalized_engine_type != primary_engine_type:
                # A primary custom endpoint belongs to that engine protocol.
                # Clearing it lets the destination factory resolve its own
                # canonical default; same-engine fallbacks retain the endpoint.
                overrides["api_url"] = None
            if fallback_model.max_context_tokens is not None:
                overrides["context_length"] = fallback_model.max_context_tokens
            fallback_config = _dataclass_replace(kernel._config, **overrides)

            selection = _create_engine(fallback_config)
            fallback_engine = selection.engine
            if selection.fallback_from is not None:
                log_event(
                    logger,
                    logging.WARNING,
                    component="ai.router",
                    event="ai.router.fallback_engine_init_failed",
                    message=f"Fallback engine {fallback_label} could not be created, skipping",
                    status="skipped",
                    data={
                        "fallback_from": selection.fallback_from,
                        "reason": selection.fallback_reason,
                    },
                )
                continue

            images, anchor = _vision_context(runtime)
            if _skip_fallback_without_media(runtime, images, fallback_engine, fallback_label):
                continue
            fallback_messages = strip_thinking_from_all_messages(working_messages)
            prompt_messages = _vision_turn.engine_messages_with_vision_degradation(
                kernel._engine_messages,
                fallback_messages,
                primary_system_text=str(system_prompt),
                vision_images=images, vision_anchor_text=anchor, runtime=runtime,
                on_anchor_lost=_log_vision_anchor_lost,
            )
            max_tokens = resolve_effective_max_tokens(
                fallback_config.max_tokens,
                fallback_engine.get_model_max_output_tokens(),
                user_override=getattr(fallback_config, "resolved_user_max_output_tokens", None),
            )
            # Fallback generation shares the lazy preview path.
            from sidecar.ai.routing import preview_vision as _preview_vision

            prompt_messages, max_tokens = _preview_vision.prepare_preview_messages(
                SimpleNamespace(_engine=fallback_engine, _config=fallback_config),
                runtime, prompt_messages,
                system=str(system_prompt), tools=tool_schemas, max_tokens=max_tokens,
                anchor_text=latest_user_content,
            )

            fallback_runtime = LoopRuntime(
                request_id=str(getattr(runtime, "request_id", "") or ""),
                trace_id=str(getattr(runtime, "trace_id", "") or ""),
                session_id=str(getattr(runtime, "session_id", "") or ""),
                wall_clock_deadline=getattr(runtime, "wall_clock_deadline", None),
                chunk_inactivity_seconds=float(
                    getattr(runtime, "chunk_inactivity_seconds", 120.0) or 120.0
                ),
                model_load_grace_seconds=float(
                    getattr(runtime, "model_load_grace_seconds", 300.0) or 300.0
                ),
                cancel_handle=getattr(runtime, "cancel_handle", None),
                request_context=getattr(runtime, "request_context", None),
                inference_admission=_admitted.bind_fallback_inference(
                    getattr(runtime, "inference_admission", None), normalized_engine_type),
            )
            fallback_kernel = SimpleNamespace(
                _engine=fallback_engine,
                _config=fallback_config,
                _system_prompt_for_engine=kernel._system_prompt_for_engine,
            )
            request_context = getattr(runtime, "request_context", None)
            context_scope = (
                scoped_chat_request_context(
                    fallback_engine,
                    request_context=request_context,
                    runtime_config=fallback_config,
                    diagnostics_store=current_diagnostics_store(kernel._engine),
                )
                if request_context is not None
                else nullcontext()
            )
            with context_scope:
                ceilings = _inference_budget.inference_budget_ceilings(
                    fallback_engine, max_tokens, fallback_runtime.inference_admission)
                generated, _fallback_events = _admitted.execute_admitted_provider_attempt(
                    admission=fallback_runtime.inference_admission,
                    context=_admitted.InferenceAttemptContext(
                        request_id=fallback_runtime.request_id,
                        session_id=fallback_runtime.session_id,
                        provider=str(fallback_config.engine_type or ""),
                        model=str(fallback_config.model or ""),
                        request_source=QUERY_SOURCE_CHAT_SEND,
                        attempt=1,
                        streaming=True,
                        input_token_ceiling=ceilings[0] if ceilings else None,
                        output_token_ceiling=ceilings[1] if ceilings else None,
                    ),
                    operation=partial(
                        stream_generate_with_tools,
                        fallback_kernel,
                        runtime=fallback_runtime,
                        latest_user_content=latest_user_content,
                        prompt_messages=prompt_messages,
                        max_tokens=max_tokens,
                        reasoning_effort=reasoning_effort,
                        prompt_cache_enabled=prompt_cache_enabled,
                        system_prompt=system_prompt,
                        tool_schemas=tool_schemas,
                    ),
                )

            if runtime is not None:
                runtime.emit(
                    FallbackTriggeredEvent(
                        original_model=f"{kernel._config.engine_type}/{kernel._config.model}",
                        fallback_model=fallback_label,
                        reason=_fallback_reason(original_error),
                    )
                )

            log_event(
                logger,
                logging.INFO,
                component="ai.router",
                event="ai.router.fallback_succeeded",
                message=f"Fallback to {fallback_label} succeeded",
                status="success",
                data={"original_error": str(original_error), "fallback_model": fallback_label},
            )
            return _to_generation_result(generated), set()

        except TerminalChatStateError:
            raise
        except Exception as fallback_error:  # noqa: BLE001
            log_event(
                logger,
                logging.WARNING,
                component="ai.router",
                event="ai.router.fallback_failed",
                message=f"Fallback to {fallback_label} also failed: {fallback_error}",
                status="failure",
                data={"fallback_model": fallback_label, "error": str(fallback_error)},
            )
            continue
        finally:
            if fallback_engine is not None:
                _close_fallback_engine(
                    fallback_engine,
                    fallback_label=fallback_label,
                    runtime=runtime,
                )

    return None
