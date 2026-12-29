"""Hardware and model-residency JSON-RPC handlers split out of ``request_dispatch``.

``process_message`` in the hub routes to these. Names that tests patch on the hub
(``_build_models_resident_payload``, ``_resolve_resident_models_engine``,
``resolve_ollama_model_blob``) are read through ``_rd_hub`` at call time, so a patch
set on ``sidecar.runtime.request_dispatch`` is honored. The response-code constants
and the two small response helpers live here (the hub re-exports them) so this module
never imports the hub at import time.
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any, Callable

from sidecar.ai.engines.catalog import resolve_ollama_base_url
from sidecar.ai.error_codes import CMP_PROTO_VERSION_MISMATCH
from sidecar.protocol import (
    APPROVAL_EXPLAIN_METHOD,
    CHAT_COMPACT_METHOD,
    COMMIT_GENERATE_MESSAGE_METHOD,
    HANDOFF_GENERATE_NOTE_METHOD,
    HARDWARE_PROFILE_METHOD,
    HARDWARE_VRAM_USAGE_METHOD,
    MEMORY_REFLECT_METHOD,
    MODELS_OLLAMA_BLOB_METHOD,
    MODELS_RESIDENT_METHOD,
    PROJECT_GENERATE_RECAP_METHOD,
    PROMPT_ENHANCE_METHOD,
    SESSION_GENERATE_TITLE_METHOD,
    SKILLS_DRAFT_FROM_CHAT_METHOD,
    SUGGESTIONS_GENERATE_METHOD,
)
from sidecar.runtime.diagnostics import log_event
from sidecar.runtime.outcomes import ProcessOutcome
from sidecar.runtime.rpc import (
    error_response,
    result_response,
    validate_accept_version,
    validate_method_version,
)

if TYPE_CHECKING:
    from sidecar.ai.container import BrainContainer

INVALID_PARAMS_CODE = -32602
INTERNAL_ERROR_CODE = -32000
PROTOCOL_VERSION_MISMATCH = CMP_PROTO_VERSION_MISMATCH


def _reply(initialized: bool, response: dict[str, Any] | None) -> ProcessOutcome:
    """Wrap one response (or None for a notification) in a non-shutdown outcome."""
    return ProcessOutcome(
        initialized=initialized,
        shutdown_requested=False,
        response=response,
        notifications=[],
    )


def _accept_version_gate(
    method: str, message_id: Any, params: Any, initialized: bool
) -> ProcessOutcome | None:
    """Refuse a bad accept_version, then swallow a notification-shaped request.

    Returns the outcome to send back, or None when the method should proceed.
    """
    version_error = validate_accept_version(
        method=method,
        message_id=message_id,
        params=params,
        invalid_params_code=INVALID_PARAMS_CODE,
        version_mismatch_code=PROTOCOL_VERSION_MISMATCH,
    )
    if version_error is not None:
        return _reply(initialized, version_error)
    if message_id is None:
        return _reply(initialized, None)
    return None


def _handle_hardware_profile(
    *,
    message_id: Any,
    params: Any,
    initialized: bool,
    brain_container: BrainContainer,
    logger: logging.Logger,
) -> ProcessOutcome:
    """Handle `hardware.profile`: probe the machine (and the Ollama host) for a profile."""
    log_event(
        logger,
        logging.INFO,
        component="runtime.request_dispatch",
        event="sidecar.runtime.hardware_profile",
        message="Processing hardware.profile request",
        status="start",
    )
    if message_id is None:
        return _reply(initialized, None)
    version_error = validate_method_version(
        method=HARDWARE_PROFILE_METHOD,
        message_id=message_id,
        params=params,
        invalid_params_code=INVALID_PARAMS_CODE,
        version_mismatch_code=PROTOCOL_VERSION_MISMATCH,
    )
    if version_error is not None:
        return _reply(initialized, version_error)
    try:
        from sidecar.runtime.capabilities import _runtime_api_url_for_engine
        from sidecar.runtime.hardware_profile import get_hardware_profile

        # Only the Ollama engine's URL is an Ollama host: on the managed
        # llama-server it is that server, and the unauthenticated
        # /api/version probe drew "Invalid API Key" (gate F28). None
        # falls back to the default Ollama address.
        ollama_host = _runtime_api_url_for_engine(brain_container.stack.config, "ollama")
        model_catalog = params.get("model_catalog") if isinstance(params, dict) else None
        profile = get_hardware_profile(ollama_host=ollama_host, model_catalog=model_catalog)
        return _reply(initialized, result_response(message_id, profile.to_dict()))
    except Exception as error:
        logger.exception("hardware.profile failed")
        return _reply(
            initialized,
            error_response(
                message_id,
                code=INTERNAL_ERROR_CODE,
                message="hardware.profile failed",
                data={"detail": str(error)},
            ),
        )


def _handle_hardware_vram_usage(
    *, message_id: Any, params: Any, initialized: bool, logger: logging.Logger
) -> ProcessOutcome:
    """Handle `hardware.vram_usage`: current GPU memory, or an all-zero fallback on failure."""
    # Polled every 15 s while the app is open: at INFO it was about
    # half of all Activity records. Failures still log below.
    log_event(
        logger,
        logging.DEBUG,
        component="runtime.request_dispatch",
        event="sidecar.runtime.hardware_vram_usage",
        message="Processing hardware.vram_usage request",
        status="start",
    )
    refusal = _accept_version_gate(HARDWARE_VRAM_USAGE_METHOD, message_id, params, initialized)
    if refusal is not None:
        return refusal
    try:
        from sidecar.runtime.hardware_vram_usage import get_vram_usage

        payload = get_vram_usage()
        return _reply(initialized, result_response(message_id, payload))
    except Exception:
        logger.exception("hardware.vram_usage failed")
        return _reply(
            initialized,
            result_response(
                message_id,
                {
                    "available": False,
                    "used_mb": 0,
                    "total_mb": 0,
                    "util_available": False,
                    "util_percent": 0,
                    "gpu_type": "",
                    "source": "runtime_fallback",
                },
            ),
        )


def _handle_models_resident(
    *,
    message_id: Any,
    params: Any,
    initialized: bool,
    brain_container: BrainContainer,
    logger: logging.Logger,
) -> ProcessOutcome:
    """Handle `models.resident`: which models Ollama holds in memory right now."""
    log_event(
        logger,
        logging.INFO,
        component="runtime.request_dispatch",
        event="sidecar.runtime.models_resident",
        message="Processing models.resident request",
        status="start",
    )
    refusal = _accept_version_gate(MODELS_RESIDENT_METHOD, message_id, params, initialized)
    if refusal is not None:
        return refusal
    import sidecar.runtime.request_dispatch as _rd_hub

    try:
        payload = _rd_hub._build_models_resident_payload(brain_container)
    except Exception:
        logger.exception("models.resident failed")
        payload = {"available": False, "reason": "internal_error", "models": []}
    return _reply(initialized, result_response(message_id, payload))


def _handle_models_ollama_blob(
    *,
    message_id: Any,
    params: Any,
    initialized: bool,
    brain_container: BrainContainer,
    logger: logging.Logger,
) -> ProcessOutcome:
    """Handle `models.ollama_blob`: resolve a model id to its Ollama blob (and mmproj) path."""
    log_event(
        logger,
        logging.DEBUG,
        component="runtime.request_dispatch",
        event="sidecar.runtime.models_ollama_blob",
        message="Processing models.ollama_blob request",
        status="start",
    )
    refusal = _accept_version_gate(MODELS_OLLAMA_BLOB_METHOD, message_id, params, initialized)
    if refusal is not None:
        return refusal
    import sidecar.runtime.request_dispatch as _rd_hub

    model_id = params.get("model_id") if isinstance(params, dict) else None
    try:
        engine = _rd_hub._resolve_resident_models_engine(brain_container)
        if engine is None:
            payload = {
                "model_id": str(model_id or ""),
                "available": False,
                "blob_path": "",
                "mmproj_path": "",
                "reason": "provider_unavailable",
            }
        else:
            payload = _rd_hub.resolve_ollama_model_blob(
                host=resolve_ollama_base_url(getattr(engine, "host", None)),
                model_id=model_id,
            )
    except Exception:
        logger.exception("models.ollama_blob failed")
        payload = {
            "model_id": str(model_id or ""),
            "available": False,
            "blob_path": "",
            "mmproj_path": "",
            "reason": "internal_error",
        }
    return _reply(initialized, result_response(message_id, payload))


def _resolve_inference_family_handler(
    method: str,
) -> Callable[..., ProcessOutcome | None] | None:
    """Lazily resolve the inference-family dispatcher for ``method``; None if none claims it."""
    # Lazy per-method dispatch keeps auxiliary prompt/compaction/reflection modules
    # off the sidecar startup import graph while remaining statically visible to
    # reachability checks.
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
    elif method == PROJECT_GENERATE_RECAP_METHOD:
        from sidecar.runtime.request_dispatch_project_recap import (
            process_project_recap_method,
        )

        handler = process_project_recap_method
    elif method == APPROVAL_EXPLAIN_METHOD:
        from sidecar.runtime.request_dispatch_approval_explain import (
            process_approval_explain_method,
        )

        handler = process_approval_explain_method
    elif method == SKILLS_DRAFT_FROM_CHAT_METHOD:
        from sidecar.runtime.request_dispatch_skill_draft import (
            process_skill_draft_method,
        )

        handler = process_skill_draft_method
    return handler
