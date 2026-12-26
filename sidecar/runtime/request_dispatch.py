"""JSON-RPC method dispatch helpers for sidecar server runtime."""

from __future__ import annotations

import logging
from time import perf_counter
from typing import Any, Callable

from sidecar.ai.container import BrainContainer
from sidecar.ai.container_slots import SECOND_SLOT, StackSlotError, bound_slot, release_second
from sidecar.ai.engines.catalog import models_for_engine
from sidecar.ai.engines.ollama_model_info import resolve_ollama_model_blob  # noqa: F401
from sidecar.ai.error_codes import CMP_SRV_INITIALIZE_FAILED
from sidecar.ai.feature_flags import is_feature_flag_enabled  # noqa: F401
from sidecar.ai.host_policy import (
    HOST_ALLOWED_RPC_METHODS,
    container_host_policy_is_enforced,
)
from sidecar.ai.mode_policy import policy_for_mode  # noqa: F401
from sidecar.ai.tools.catalog import build_tool_catalog  # noqa: F401
from sidecar.protocol import (
    API_VERSION,
    CHAT_COMPACT_METHOD,
    CHAT_SEND_METHOD,
    COMMIT_GENERATE_MESSAGE_METHOD,
    CONTEXT_PREVIEW_METHOD,
    CONTEXT_SET_AUTO_COMPACT_RATIO_METHOD,
    HANDOFF_GENERATE_NOTE_METHOD,
    HARDWARE_PROFILE_METHOD,
    HARDWARE_VRAM_USAGE_METHOD,
    INITIALIZE_METHOD,
    MEMORY_REFLECT_METHOD,
    MODELS_LIST_METHOD,
    MODELS_OLLAMA_BLOB_METHOD,
    MODELS_RESIDENT_METHOD,
    MODELS_UNLOAD_METHOD,
    PROMPT_ENHANCE_METHOD,
    RUNTIME_PROGRESS_METHOD,
    SESSION_GENERATE_TITLE_METHOD,
    SHUTDOWN_METHOD,
    SUGGESTIONS_GENERATE_METHOD,
)
from sidecar.runtime.approval import request_tool_approval  # noqa: F401
from sidecar.runtime.approval_plan import ApprovalPlanCache
from sidecar.runtime.capabilities import initialize_response, models_list_result
from sidecar.runtime.chat import (
    build_chat_send_response,  # noqa: F401
    resume_chat_send_response_from_approval_plan,  # noqa: F401
)
from sidecar.runtime.chatgpt_model_catalog import model_list_config
from sidecar.runtime.diagnostics import (
    apply_logging_preferences,
    correlation_from_params,
    diagnostics_context,
    emit_startup_audit_mark,
    log_event,
)
from sidecar.runtime.initialize_mode import resolve_initialize_mode
from sidecar.runtime.outcomes import ProcessOutcome
from sidecar.runtime.request_dispatch_background import process_background_method
from sidecar.runtime.request_dispatch_handlers import (
    INTERNAL_ERROR_CODE,
    INVALID_PARAMS_CODE,
    PROTOCOL_VERSION_MISMATCH,
    _accept_version_gate,
    _handle_hardware_profile,
    _handle_hardware_vram_usage,
    _handle_models_ollama_blob,
    _handle_models_resident,
    _reply,
)
from sidecar.runtime.request_dispatch_harness import process_harness_method
from sidecar.runtime.request_dispatch_mcp import process_mcp_method
from sidecar.runtime.request_dispatch_memory import process_memory_method
from sidecar.runtime.rpc import (
    error_response,
    notification,
    result_response,
    validate_accept_version,
    validate_method_version,
)
from sidecar.runtime.stack_slot_requests import slot_error_response
from sidecar.runtime.telemetry import configure_telemetry, telemetry_status
from sidecar.runtime.turn_retry import (
    InnerRetryableTurnError,  # noqa: F401
)
from sidecar.runtime.turn_state import (  # noqa: F401
    TERMINAL_SUBCODE_DENIED_USER_EXPLICIT,
    TERMINAL_SUBCODE_PREEMPTED_PLAN_DRIFT,
    TURN_STATE_CANCELLED,
    TURN_STATE_PREEMPTED,
    TURN_STATE_RUNTIME_ERROR,
    TURN_STATE_TIMEOUT,
)

NOT_INITIALIZED_CODE = -32002
METHOD_NOT_FOUND_CODE = -32601
INITIALIZE_FAILED = CMP_SRV_INITIALIZE_FAILED
_APPROVAL_PLAN_CACHE = ApprovalPlanCache()


def _hosted_method_rejection(message_id: Any) -> ProcessOutcome:
    response = None if message_id is None else error_response(
            message_id, code=METHOD_NOT_FOUND_CODE,
            message="method unavailable in hosted runtime",
            data={"reason": "host_method_not_allowed", "host_mode": "server"},
    )
    return ProcessOutcome(True, False, response, [])

# Re-export the chat-send cluster moved out to the sibling modules so that
# ``from sidecar.runtime.request_dispatch import X`` and the
# ``sidecar.runtime.request_dispatch.X`` monkeypatch targets tests rely on keep
# resolving on this hub. The moved code late-binds these (and the patch anchors
# above) through ``import sidecar.runtime.request_dispatch as _rd_hub`` so a patch
# set here is honored at call time. Import direction: support <- chat <- hub.
from sidecar.runtime.request_dispatch_chat import process_chat_send_request  # noqa: E402
from sidecar.runtime.request_dispatch_chat_support import (  # noqa: E402,F401
    _approval_terminal_log_fields,
    _build_chat_response,
    _chat_unexpected_failure_outcome,
    _emit_canonical_notification,
    _emit_phase_notification,
    _normalize_approval_resolution,
    _post_approval_retryable_terminal_outcome,
    _request_tool_preference_set,
    _validate_chat_send_semantics,
    _workspace_required_tool_names,
    _workspace_root_configured,
)


def _resolve_resident_models_engine(brain_container: Any) -> Any:
    """Pick the OllamaEngine to query for `/api/ps` residency data.

    Prefers the active stack engine when it is already an OllamaEngine (no
    extra daemon round-trip / duplicate instance); otherwise builds a transient
    engine against the app-managed daemon. Construction does no network I/O, so
    the per-request instance needs no caching or lifecycle management (which the
    BrainContainer request-boundary tripwire would otherwise flag). Returns None
    if neither is available.
    """
    try:
        from sidecar.ai.engines.ollama import OllamaEngine
    except Exception:  # noqa: BLE001
        return None
    stack = getattr(brain_container, "stack", None)
    engine = getattr(stack, "engine", None)
    if isinstance(engine, OllamaEngine):
        return engine
    try:
        return OllamaEngine()
    except Exception:  # noqa: BLE001
        return None


def _build_models_resident_payload(brain_container: Any) -> dict[str, Any]:
    """Build the `models.resident` RPC result.

    ``{"available": bool, "reason": str, "models": [...]}``. Never raises --
    any failure to reach Ollama degrades to ``available: false`` with a reason
    string so the caller (electron-side model-fit observer) can skip cleanly.
    """
    engine = _resolve_resident_models_engine(brain_container)
    lister = getattr(engine, "list_resident_models", None)
    if not callable(lister):
        return {"available": False, "reason": "ollama_engine_unavailable", "models": []}
    try:
        models = lister()
    except Exception as error:  # noqa: BLE001
        return {"available": False, "reason": str(error) or "list_resident_models_failed", "models": []}
    return {"available": True, "reason": "", "models": models}


def _unload_engine_model(stack: Any) -> str:
    """Evict the stack's bound chat model and return the tag that was unloaded.

    The tag is passed EXPLICITLY to ``unload_model``. An operator-initiated
    ``models.unload`` is an intentional eviction, and the engine's shared-daemon
    residency refcount deliberately suppresses a redundant ``keep_alive: 0``
    when another generation still holds the model -- passing the tag bypasses
    that suppression so a user-visible unload is never silently skipped.
    An empty tag keeps the no-arg form, whose blank-target branch still resets
    the engine's loaded-state bookkeeping.
    """
    engine = stack.engine
    unloaded_model = str(getattr(engine, "model_name", "") or "")
    if unloaded_model:
        engine.unload_model(unloaded_model)
    else:
        engine.unload_model()
    return unloaded_model


def _unload_failure_category(error: BaseException) -> str | None:
    """Return "timeout" when the eviction timed out, so callers can tell it apart.

    An eviction that timed out leaves GPU residency UNKNOWN, while a refused
    connection means nothing is resident. Electron's engine switch aborts on the
    first and proceeds on the second, so the distinction has to survive the wire:
    without it every unload failure arrives as a generic CMP-SIDECAR-0005 and the
    switch double-loads the GPU. The engine wraps the socket timeout in
    GenerationError, so walk the cause chain rather than the outermost type.
    """
    seen: set[int] = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, TimeoutError):
            return "timeout"
        current = current.__cause__ or current.__context__
    return None


def _unload_stack_engine_under_lease(brain_container: Any) -> str:
    """Read the model tag and unload it against ONE stack generation.

    Without the lease, the tag read and the unload call could straddle a
    ``configure()`` publish: the reported ``unloaded_model`` would name the old
    generation's model while the eviction hit the new one's engine.
    """
    lease = getattr(brain_container, "stack_lease", None)
    if not callable(lease):
        return _unload_engine_model(brain_container.stack)
    with lease() as leased_stack:
        return _unload_engine_model(leased_stack)


def _apply_telemetry_config(params: Any) -> dict[str, Any]:
    if not isinstance(params, dict):
        return telemetry_status()
    config = params.get("config")
    if not isinstance(config, dict):
        return telemetry_status()
    secrets = params.get("secrets")
    dsn = ""
    if isinstance(secrets, dict) and secrets.get("telemetry_dsn") is not None:
        dsn = str(secrets.get("telemetry_dsn", ""))
    else:
        dsn = str(config.get("telemetry_dsn", ""))
    configure_telemetry(
        dsn=dsn,
        consent="opt_in" if config.get("crash_reporting_opt_in") else "opt_out",
        app_version=str(params.get("client_version", "")),
    )
    return telemetry_status()


def _build_initialize_payload(
    message_id: Any,
    params: Any,
    brain_container: BrainContainer,
    write_message: Callable[[dict[str, Any]], None],
) -> dict[str, Any]:
    """Latch the runtime policies and build the initialize response, streaming progress."""
    request_id = str(params.get("request_id") or "").strip() if isinstance(params, dict) else ""
    from sidecar.ai.execution_policy import latch_runtime_policies

    second = bound_slot() == SECOND_SLOT
    if not second:
        latch_runtime_policies(brain_container, params)

    def emit_runtime_progress(progress: dict[str, Any]) -> None:
        if request_id:
            write_message(
                notification(
                    RUNTIME_PROGRESS_METHOD,
                    {**progress, "request_id": request_id},
                )
            )

    progress_callback = emit_runtime_progress if request_id else None
    if second:
        from sidecar.runtime.capabilities_engine import initialize_second_result

        return result_response(message_id, initialize_second_result(
            params, brain_container=brain_container,
            progress_callback=progress_callback, notification_writer=write_message,
        ))
    return initialize_response(
        message_id,
        params,
        api_version=API_VERSION,
        brain_container=brain_container,
        progress_callback=progress_callback,
        notification_writer=write_message,
    )


def _handle_initialize(
    *,
    method: str,
    message_id: Any,
    params: Any,
    initialized: bool,
    brain_container: BrainContainer,
    logger: logging.Logger,
    write_message: Callable[[dict[str, Any]], None],
) -> ProcessOutcome:
    """Handle `initialize`: mode check, logging prefs, version check, build the response."""
    initialize_started_at = perf_counter()

    # Fail-closed guard: resolve/validate `mode` before any
    # state mutation. A rejected mode must not apply logging
    # preferences or validate accept_version -- so this runs first,
    # ahead of both. `initialized=initialized` (the incoming
    # parameter, not a hardcoded False) is intentional: a rejected
    # initialize must preserve whatever state the sidecar was already
    # in, not force it back to uninitialized.
    mode_resolution = resolve_initialize_mode(params)
    if not mode_resolution.ok:
        return _reply(
            initialized,
            error_response(
                message_id,
                code=INVALID_PARAMS_CODE,
                message="initialize mode rejected",
                data={
                    "reason": mode_resolution.reason,
                    "mode": mode_resolution.rejected_mode,
                },
            ),
        )

    # No secret merge here: initialize_response lifts brokered secrets
    # off params["secrets"] itself and never writes them into the config.
    second = bound_slot() == SECOND_SLOT
    if not second:
        apply_logging_preferences(params.get("config") if isinstance(params, dict) else {})
    emit_startup_audit_mark(logger, "rpc-initialize-start")
    log_event(
        logger,
        logging.INFO,
        component="runtime.request_dispatch",
        event="sidecar.runtime.initialize.start",
        message="Processing initialize request",
        status="start",
    )
    version_error = validate_accept_version(
        method=method,
        message_id=message_id,
        params=params,
        invalid_params_code=INVALID_PARAMS_CODE,
        version_mismatch_code=PROTOCOL_VERSION_MISMATCH,
    )
    if version_error is not None:
        return _reply(initialized, version_error)

    try:
        initialize_payload = _build_initialize_payload(
            message_id, params, brain_container, write_message
        )
    except StackSlotError as error:
        return _reply(initialized, slot_error_response(message_id, error))
    except Exception as error:
        logger.exception("initialize failed")
        return _reply(
            initialized,
            error_response(
                message_id,
                code=INTERNAL_ERROR_CODE,
                message="initialize failed",
                data={"code": INITIALIZE_FAILED, "detail": str(error)},
            ),
        )

    if not second:
        telemetry_payload = _apply_telemetry_config(params)
        if isinstance(initialize_payload.get("result"), dict):
            initialize_payload["result"]["telemetry"] = telemetry_payload
    log_event(
        logger,
        logging.INFO,
        component="runtime.request_dispatch",
        event="sidecar.runtime.initialize.complete",
        message="initialize request completed",
        status="ok",
    )
    emit_startup_audit_mark(
        logger,
        "rpc-initialize-end",
        duration_ms=(perf_counter() - initialize_started_at) * 1000,
    )
    return _reply(True, initialize_payload)


def _handle_shutdown(
    *, method: str, message_id: Any, params: Any, initialized: bool, logger: logging.Logger
) -> ProcessOutcome:
    """Handle `shutdown`: validate the method version, then ask the server loop to stop."""
    log_event(
        logger,
        logging.INFO,
        component="runtime.request_dispatch",
        event="sidecar.runtime.shutdown",
        message="shutdown requested",
        status="start",
    )
    version_error = validate_method_version(
        method=method,
        message_id=message_id,
        params=params,
        invalid_params_code=INVALID_PARAMS_CODE,
        version_mismatch_code=PROTOCOL_VERSION_MISMATCH,
    )
    if version_error is not None:
        return _reply(initialized, version_error)
    return ProcessOutcome(
        initialized=initialized,
        shutdown_requested=True,
        response=result_response(
            message_id,
            {
                "status": "shutting_down",
            },
        ),
        notifications=[],
    )


def _refuse_before_initialize(
    *, method: str, message_id: Any, initialized: bool, logger: logging.Logger
) -> ProcessOutcome:
    """Refuse any other method before `initialize` (a notification gets no reply)."""
    logger.warning("request before initialize: %s", method)
    if message_id is None:
        return _reply(initialized, None)
    return _reply(
        initialized,
        error_response(
            message_id,
            code=NOT_INITIALIZED_CODE,
            message="sidecar not initialized",
        ),
    )


def _handle_models_list(
    *,
    method: str,
    message_id: Any,
    params: Any,
    initialized: bool,
    brain_container: BrainContainer,
    logger: logging.Logger,
) -> ProcessOutcome:
    """Handle `models.list`: engine catalog filtered by the runtime's model-list config."""
    log_event(
        logger,
        logging.DEBUG,
        component="runtime.request_dispatch",
        event="sidecar.runtime.models_list",
        message="Processing models.list request",
        status="start",
    )
    refusal = _accept_version_gate(method, message_id, params, initialized)
    if refusal is not None:
        return refusal
    models_params: Any = dict(params) if isinstance(params, dict) else {}
    models_params["_runtime_config"] = model_list_config(
        models_params, brain_container.stack.config, brain_container.stack.engine
    )
    return _reply(
        initialized,
        result_response(
            message_id,
            models_list_result(models_params, models_for_engine=models_for_engine),
        ),
    )


def _handle_models_unload(
    *,
    method: str,
    message_id: Any,
    params: Any,
    initialized: bool,
    brain_container: BrainContainer,
    logger: logging.Logger,
) -> ProcessOutcome:
    """Handle `models.unload`: evict the bound model, tagging a timeout failure."""
    log_event(
        logger,
        logging.INFO,
        component="runtime.request_dispatch",
        event="sidecar.runtime.models_unload",
        message="Processing models.unload request",
        status="start",
    )
    refusal = _accept_version_gate(method, message_id, params, initialized)
    if refusal is not None:
        return refusal
    try:
        unloaded_model = (
            release_second(brain_container) if bound_slot() == SECOND_SLOT
            else _unload_stack_engine_under_lease(brain_container)
        )
    except Exception as error:
        logger.exception("models.unload failed")
        return _reply(
            initialized,
            error_response(
                message_id,
                code=INTERNAL_ERROR_CODE,
                message="models.unload failed",
                data={
                    "detail": str(error),
                    **(
                        {"category": category}
                        if (category := _unload_failure_category(error))
                        else {}
                    ),
                },
            ),
        )
    return _reply(
        initialized,
        result_response(
            message_id,
            {
                "status": "ok",
                "model": "",
                "unloaded_model": unloaded_model,
            },
        ),
    )


def _dispatch_models_and_context(
    *,
    method: str,
    message_id: Any,
    params: Any,
    initialized: bool,
    brain_container: BrainContainer,
    logger: logging.Logger,
) -> ProcessOutcome | None:
    """Route `models.list`, `models.unload` and the two `context.*` methods; None if not theirs."""
    if method == MODELS_LIST_METHOD:
        return _handle_models_list(
            method=method,
            message_id=message_id,
            params=params,
            initialized=initialized,
            brain_container=brain_container,
            logger=logger,
        )

    if method == MODELS_UNLOAD_METHOD:
        return _handle_models_unload(
            method=method,
            message_id=message_id,
            params=params,
            initialized=initialized,
            brain_container=brain_container,
            logger=logger,
        )

    if method == CONTEXT_PREVIEW_METHOD:
        from sidecar.runtime.request_dispatch_context import process_context_preview

        return process_context_preview(message_id, params, initialized, brain_container)

    if method == CONTEXT_SET_AUTO_COMPACT_RATIO_METHOD:
        from sidecar.runtime.request_dispatch_context import process_set_auto_compact_ratio

        return process_set_auto_compact_ratio(message_id, params, initialized, brain_container)

    return None


def _dispatch_workspace_families(
    method: str,
    message_id: Any,
    params: Any,
    initialized: bool,
    brain_container: BrainContainer,
    logger: logging.Logger,
) -> ProcessOutcome | None:
    """Offer the method to each non-inference family module in turn; None if none claims it."""
    background_outcome = process_background_method(
        method, message_id, params, initialized, brain_container, logger
    )
    if background_outcome is not None:
        return background_outcome

    memory_outcome = process_memory_method(
        method, message_id, params, initialized, brain_container, logger
    )
    if memory_outcome is not None:
        return memory_outcome

    if method.startswith("catalog."):
        # The semantic catalog loads on its first request, never at startup
        # (tests/sidecar/test_sidecar_server_import_cost.py).
        from sidecar.runtime.request_dispatch_catalog import process_catalog_method

        catalog_outcome = process_catalog_method(
            method, message_id, params, initialized, brain_container, logger
        )
        if catalog_outcome is not None:
            return catalog_outcome

    if method.startswith("conversations."):
        # Loaded on first use like the catalog: the conversation index is
        # off the sidecar startup path.
        from sidecar.runtime.request_dispatch_conversations import (
            process_conversations_method,
        )

        conversations_outcome = process_conversations_method(
            method, message_id, params, initialized, brain_container, logger
        )
        if conversations_outcome is not None:
            return conversations_outcome

    if method.startswith("speech."):
        # Local dictation loads on its first request, never at startup
        # (tests/sidecar/test_sidecar_server_import_cost.py).
        from sidecar.runtime.request_dispatch_speech import process_speech_method

        speech_outcome = process_speech_method(method, message_id, params, initialized, logger)
        if speech_outcome is not None:
            return speech_outcome

    mcp_outcome = process_mcp_method(
        method, message_id, params, initialized, brain_container, logger
    )
    if mcp_outcome is not None:
        return mcp_outcome

    # Lazy: the recovery family drags restore/staging into the import graph and
    # only runs on a user click, so it stays off the sidecar startup path.
    from sidecar.runtime.workspace_recovery_rpc import (
        process_workspace_recovery_method,
    )

    recovery_outcome = process_workspace_recovery_method(
        method, message_id, params, initialized, brain_container, logger
    )
    if recovery_outcome is not None:
        return recovery_outcome

    return process_harness_method(
        method,
        message_id,
        params,
        initialized,
        brain_container,
    )


def _dispatch_inference_families(
    method: str,
    message_id: Any,
    params: Any,
    initialized: bool,
    brain_container: BrainContainer,
    logger: logging.Logger,
    write_message: Callable[[dict[str, Any]], None],
    response_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None,
) -> ProcessOutcome | None:
    """Offer the method to each family that runs model inference; None if none claims it."""
    # Lazy per-method dispatch keeps auxiliary prompt/compaction/reflection modules
    # off the sidecar startup import graph.
    handler: Callable[..., ProcessOutcome | None] | None = None
    if method == SUGGESTIONS_GENERATE_METHOD:
        from sidecar.runtime.request_dispatch_suggestions import process_suggestions_method

        handler = process_suggestions_method
    elif method == MEMORY_REFLECT_METHOD:
        from sidecar.runtime.request_dispatch_memory_reflection import (
            process_memory_reflect_method,
        )

        handler = process_memory_reflect_method
    elif method == COMMIT_GENERATE_MESSAGE_METHOD:
        from sidecar.runtime.request_dispatch_commit import process_commit_method

        handler = process_commit_method
    elif method == SESSION_GENERATE_TITLE_METHOD:
        from sidecar.runtime.request_dispatch_session_title import process_session_title_method

        handler = process_session_title_method
    elif method == PROMPT_ENHANCE_METHOD:
        from sidecar.runtime.request_dispatch_prompt_enhance import process_prompt_enhance_method

        handler = process_prompt_enhance_method
    elif method == CHAT_COMPACT_METHOD:
        from sidecar.runtime.request_dispatch_compact import process_compact_method

        handler = process_compact_method
    elif method == HANDOFF_GENERATE_NOTE_METHOD:
        from sidecar.runtime.request_dispatch_handoff import process_handoff_method

        handler = process_handoff_method

    if handler is None:
        return None
    return handler(
        method,
        message_id,
        params,
        initialized,
        brain_container,
        logger,
        write_message=write_message,
        response_reader_factory=response_reader_factory,
    )


def _dispatch_hardware_and_residency(
    *,
    method: str,
    message_id: Any,
    params: Any,
    initialized: bool,
    brain_container: BrainContainer,
    logger: logging.Logger,
) -> ProcessOutcome | None:
    """Route `hardware.*`, `models.resident` and `models.ollama_blob`; None if not theirs."""
    if method == HARDWARE_PROFILE_METHOD:
        return _handle_hardware_profile(
            message_id=message_id,
            params=params,
            initialized=initialized,
            brain_container=brain_container,
            logger=logger,
        )

    if method == HARDWARE_VRAM_USAGE_METHOD:
        return _handle_hardware_vram_usage(
            message_id=message_id,
            params=params,
            initialized=initialized,
            logger=logger,
        )

    if method == MODELS_RESIDENT_METHOD:
        return _handle_models_resident(
            message_id=message_id,
            params=params,
            initialized=initialized,
            brain_container=brain_container,
            logger=logger,
        )

    if method == MODELS_OLLAMA_BLOB_METHOD:
        return _handle_models_ollama_blob(
            message_id=message_id,
            params=params,
            initialized=initialized,
            brain_container=brain_container,
            logger=logger,
        )

    return None


def _dispatch_initialized_method(
    *,
    method: str,
    message_id: Any,
    params: Any,
    initialized: bool,
    brain_container: BrainContainer,
    logger: logging.Logger,
    write_message: Callable[[dict[str, Any]], None],
    read_message: Callable[[], dict[str, Any]],
    response_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None,
) -> ProcessOutcome:
    """Route a method on an initialized, host-permitted sidecar: first claimant wins.

    The order is the dispatch order: models/context, workspace families, inference
    families, hardware probes, `chat.send`, then the notification/unknown-method tail.
    """
    outcome = _dispatch_models_and_context(
        method=method,
        message_id=message_id,
        params=params,
        initialized=initialized,
        brain_container=brain_container,
        logger=logger,
    )
    if outcome is not None:
        return outcome

    outcome = _dispatch_workspace_families(
        method, message_id, params, initialized, brain_container, logger
    )
    if outcome is not None:
        return outcome

    outcome = _dispatch_inference_families(
        method,
        message_id,
        params,
        initialized,
        brain_container,
        logger,
        write_message,
        response_reader_factory,
    )
    if outcome is not None:
        return outcome

    outcome = _dispatch_hardware_and_residency(
        method=method,
        message_id=message_id,
        params=params,
        initialized=initialized,
        brain_container=brain_container,
        logger=logger,
    )
    if outcome is not None:
        return outcome

    if method == CHAT_SEND_METHOD:
        return process_chat_send_request(
            message_id=message_id,
            params=params,
            initialized=initialized,
            interactive_approval=False,
            brain_container=brain_container,
            logger=logger,
            write_message=write_message,
            read_message=read_message,
        )

    if message_id is None:
        return _reply(initialized, None)

    return _reply(
        initialized,
        error_response(
            message_id,
            code=METHOD_NOT_FOUND_CODE,
            message=f"unknown method: {method}",
        ),
    )


def process_message(
    message: dict[str, Any],
    initialized: bool,
    *,
    brain_container: BrainContainer,
    logger: logging.Logger,
    write_message: Callable[[dict[str, Any]], None],
    read_message: Callable[[], dict[str, Any]],
    response_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None = None,
) -> ProcessOutcome:
    method = message.get("method", "")
    message_id = message.get("id")
    params = message.get("params")
    request_context = correlation_from_params(params)

    with diagnostics_context(**request_context):
        if method == INITIALIZE_METHOD:
            return _handle_initialize(
                method=method,
                message_id=message_id,
                params=params,
                initialized=initialized,
                brain_container=brain_container,
                logger=logger,
                write_message=write_message,
            )

        if method == SHUTDOWN_METHOD:
            return _handle_shutdown(
                method=method,
                message_id=message_id,
                params=params,
                initialized=initialized,
                logger=logger,
            )

        if not initialized:
            return _refuse_before_initialize(
                method=method, message_id=message_id, initialized=initialized, logger=logger
            )

        if (
            container_host_policy_is_enforced(brain_container)
            and method not in HOST_ALLOWED_RPC_METHODS
        ):
            return _hosted_method_rejection(message_id)

        return _dispatch_initialized_method(
            method=method,
            message_id=message_id,
            params=params,
            initialized=initialized,
            brain_container=brain_container,
            logger=logger,
            write_message=write_message,
            read_message=read_message,
            response_reader_factory=response_reader_factory,
        )
