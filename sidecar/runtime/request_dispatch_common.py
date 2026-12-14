"""Shared JSON-RPC validation, outcome, logging, and auxiliary-inference helpers.

Used by the auxiliary and index ``request_dispatch_*`` modules so they share
one version-gate, ``inference_context`` parser, route-token binding, and
bounded-parameter validation surface without repeating boilerplate.
"""

from __future__ import annotations

import logging
import math
import sys
from collections.abc import Callable
from dataclasses import dataclass
from functools import wraps
from typing import Any

from sidecar.ai.error_codes import CMP_PROTO_VERSION_MISMATCH
from sidecar.runtime.diagnostics import log_event
from sidecar.runtime.inference_admission import (
    build_auxiliary_inference_admission_callback,
    inference_context_from_params,
)
from sidecar.runtime.outcomes import ProcessOutcome
from sidecar.runtime.rpc import error_response, validate_accept_version

INVALID_PARAMS_CODE = -32602
INTERNAL_ERROR_CODE = -32000
NOT_INITIALIZED_CODE = -32002
PROTOCOL_VERSION_MISMATCH = CMP_PROTO_VERSION_MISMATCH
NOT_INITIALIZED_MESSAGE = "Sidecar not initialized — engine unavailable."

_Dispatch = Callable[..., ProcessOutcome | None]


@dataclass(frozen=True)
class PreparedAuxiliaryRpc:
    """Validated parameters and admission callback for an auxiliary inference RPC."""

    params: dict[str, Any]
    inference_context: Any | None
    inference_admission: Any | None
    session_id: str | None
    request_id: str | None


def outcome(
    initialized: bool,
    response: dict[str, Any] | None,
    notifications: list[dict[str, Any]] | None = None,
) -> ProcessOutcome:
    """Wrap one JSON-RPC response (or None for a notification) in a ProcessOutcome."""
    return ProcessOutcome(
        initialized=initialized,
        shutdown_requested=False,
        response=response,
        notifications=notifications if notifications is not None else [],
    )


def emit_dispatch_log_event(logger: logging.Logger, level: int, **kwargs: Any) -> None:
    """Emit a structured log event through ``request_dispatch.log_event`` when loaded.

    Tests that monkeypatch ``sidecar.runtime.request_dispatch.log_event`` also
    capture events emitted by extracted ``request_dispatch_*`` modules.
    """
    request_dispatch_module = sys.modules.get("sidecar.runtime.request_dispatch")
    log_event_fn = getattr(request_dispatch_module, "log_event", log_event)
    log_event_fn(logger, level, **kwargs)


def with_route_token_binding(func: _Dispatch) -> _Dispatch:
    """Bind the request's optional ``route_token`` (a team host's lease) for the call.

    Loaded lazily on first call so ``request_route`` stays off the startup graph.
    A request without a token (desktop) binds nothing, so no route header is sent.
    """

    @wraps(func)
    def wrapped(
        method: str, message_id: Any, params: Any, *args: Any, **kwargs: Any
    ) -> ProcessOutcome | None:
        from sidecar.ai.engines.request_route import bind_route_token

        value = params.get("route_token") if isinstance(params, dict) else None
        with bind_route_token(value):
            return func(method, message_id, params, *args, **kwargs)

    return wrapped


def accept_version_gate(
    method: str,
    message_id: Any,
    params: Any,
    initialized: bool,
    *,
    version_before_notification: bool = True,
) -> ProcessOutcome | None:
    """Return an early ProcessOutcome for bad ``accept_version`` or notification calls."""
    if not version_before_notification and message_id is None:
        return outcome(initialized, None)
    version_error = validate_accept_version(
        method=method,
        message_id=message_id,
        params=params,
        invalid_params_code=INVALID_PARAMS_CODE,
        version_mismatch_code=PROTOCOL_VERSION_MISMATCH,
    )
    if version_error is not None:
        return outcome(initialized, version_error)
    if message_id is None:
        return outcome(initialized, None)
    return None


def prepare_auxiliary_rpc(  # noqa: PLR0913 - shared RPC validation contract.
    *,
    method: str,
    message_id: Any,
    params: Any,
    initialized: bool,
    logger: logging.Logger,
    write_message: Callable[[dict[str, Any]], None] | None = None,
    response_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None = None,
    version_before_notification: bool = False,
    check_initialized_before_context: bool = False,
    not_initialized_log: tuple[str, str, str] | None = None,
    match_legacy_identity_label: str | None = None,
    default_request_id_prefix: str | None = None,
) -> tuple[PreparedAuxiliaryRpc | None, ProcessOutcome | None]:
    """Validate version, init state, and ``inference_context`` for auxiliary RPCs.

    Returns ``(prepared, None)`` on success or ``(None, early_outcome)`` on refusal.
    """
    refusal = accept_version_gate(
        method,
        message_id,
        params,
        initialized,
        version_before_notification=version_before_notification,
    )
    if refusal is not None:
        return None, refusal

    def _not_initialized_outcome() -> ProcessOutcome:
        if not_initialized_log is not None:
            component, event, message = not_initialized_log
            emit_dispatch_log_event(
                logger,
                logging.WARNING,
                component=component,
                event=event,
                message=message,
            )
        return outcome(
            initialized,
            error_response(
                message_id,
                code=NOT_INITIALIZED_CODE,
                message=NOT_INITIALIZED_MESSAGE,
            ),
        )

    if check_initialized_before_context and not initialized:
        return None, _not_initialized_outcome()

    safe_params = params if isinstance(params, dict) else {}
    try:
        inference_context = inference_context_from_params(safe_params)
    except ValueError as error:
        return None, outcome(
            initialized,
            error_response(
                message_id,
                code=INVALID_PARAMS_CODE,
                message="invalid inference_context",
                data={"detail": str(error)},
            ),
        )

    if not check_initialized_before_context and not initialized:
        return None, _not_initialized_outcome()

    legacy_session_id = str(safe_params.get("session_id") or "").strip() or None
    legacy_request_id = str(safe_params.get("request_id") or "").strip() or None
    if match_legacy_identity_label is not None and inference_context is not None and (
        inference_context.session_id != legacy_session_id
        or inference_context.request_id != legacy_request_id
    ):
        return None, outcome(
            initialized,
            error_response(
                message_id,
                code=INVALID_PARAMS_CODE,
                message="invalid inference_context",
                data={
                    "detail": (
                        f"inference_context must match {match_legacy_identity_label} "
                        "request identity"
                    )
                },
            ),
        )

    session_id = (
        inference_context.session_id
        if inference_context is not None
        else legacy_session_id
    )
    if inference_context is not None:
        request_id: str | None = inference_context.request_id
    elif default_request_id_prefix is not None:
        request_id = legacy_request_id or f"{default_request_id_prefix}_{session_id or 'unknown'}"
    else:
        request_id = None

    return (
        PreparedAuxiliaryRpc(
            params=safe_params,
            inference_context=inference_context,
            inference_admission=build_auxiliary_inference_admission_callback(
                context=inference_context,
                write_message=write_message,
                response_reader_factory=response_reader_factory,
            ),
            session_id=session_id,
            request_id=request_id,
        ),
        None,
    )


def require_params_dict(params: Any) -> dict[str, Any]:
    """Require JSON-RPC params to be None or a dict."""
    if params is None:
        return {}
    if not isinstance(params, dict):
        raise ValueError("params must be an object")
    return params


def parse_bounded_int(value: Any, *, field: str, default: int, maximum: int) -> int:
    """Validate an optional positive integer in ``1..maximum``."""
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= maximum:
        raise ValueError(f"{field} must be an integer between 1 and {maximum}")
    return value


def parse_bounded_seconds(
    value: Any,
    *,
    field: str,
    default: float,
    minimum: float,
    maximum: float,
) -> float:
    """Validate an optional finite float in ``minimum..maximum``."""
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{field} must be a number")
    seconds = float(value)
    if not math.isfinite(seconds) or not minimum <= seconds <= maximum:
        raise ValueError(f"{field} must be between {minimum} and {maximum}")
    return seconds
