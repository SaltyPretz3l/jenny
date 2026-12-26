"""Request-bound application admission for one provider inference attempt."""

from __future__ import annotations

import json
import logging
import secrets
import threading
import time
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Callable, Iterator

from sidecar.ai.engines.admitted import (
    InferenceAdmissionDeferred,
    InferenceAdmissionRefused,
    InferenceAttemptContext,
    InferenceAttemptOutcome,
)
from sidecar.protocol import API_VERSION
from sidecar.runtime.execution_context import ExecutionContext

_MAX_TOKEN_CEILING = 1_000_000_000_000
_MAX_REQUEST_BYTES = 1024 * 1024
_MAX_REQUEST_TOKEN_CHARS = 128
_MAX_OPERATION_TOKEN_CHARS = 256
_MAX_ENGINE_TYPE_CHARS = 128
_MAX_CONTEXT_BYTES = 16 * 1024
_CONTROL_CODE_BOUNDARY = 32
_RESULT_FIELDS = frozenset({"schema_version", "operation_id", "status", "reason"})
_REQUIRED_RESULT_FIELDS = _RESULT_FIELDS - {"reason"}
_ADMIT_TIMEOUT_SECONDS = 30.0
# A chat turn re-admits every model generation; the lane may be busy with
# another chat between two iterations, so it waits (bounded) instead of failing.
# Behind a chat that was put first (row 136) the wait lasts as long as that
# chat's task. Electron parks the turn's watchdogs while the admit answers
# `waiting` and the wait is credited back to the working-time deadline, so the
# cap is only a backstop for a lane that never frees.
_MAX_CAPACITY_WAIT_SECONDS = 4 * 60 * 60.0
_CAPACITY_WAIT_REASONS = frozenset({"lane_capacity", "downstream_capacity"})
_CAPACITY_BACKOFF_START_SECONDS = 0.1
_CAPACITY_BACKOFF_MAX_SECONDS = 1.0
_sleep = time.sleep
_monotonic = time.monotonic
_LOGGER = logging.getLogger(__name__)
_SETTLE_TIMEOUT_SECONDS = 5.0
_INFERENCE_CONTEXT_FIELDS = frozenset(
    {"schema_version", "request_id", "session_id", "authority_revision", "engine_type"}
)
# The auxiliary worker's chat.cancel target. The request-dispatch hooks between
# the worker and the generators keep their uniform signature, so the handle
# rides the worker thread's context instead of every intermediate signature.
_AUXILIARY_CANCEL_HANDLE: ContextVar[Any] = ContextVar("auxiliary_cancel_handle", default=None)


@contextmanager
def bind_auxiliary_cancel_handle(cancel_handle: Any) -> Iterator[None]:
    """Expose one auxiliary request's cancel handle to the generator it runs."""
    token = _AUXILIARY_CANCEL_HANDLE.set(cancel_handle)
    try:
        yield
    finally:
        _AUXILIARY_CANCEL_HANDLE.reset(token)


def bound_auxiliary_cancel_handle() -> Any:
    """Return the cancel handle bound by the auxiliary worker, if any."""
    return _AUXILIARY_CANCEL_HANDLE.get()


@dataclass(frozen=True, slots=True)
class AuxiliaryInferenceContext:
    """Closed application-authored authority for one inference-only request."""

    schema_version: int
    request_id: str
    session_id: str | None
    authority_revision: str
    engine_type: str


def _token(value: Any, field: str, limit: int) -> str:
    token = value if isinstance(value, str) else ""
    if not token or token != token.strip() or len(token) > limit or any(
        ord(char) < _CONTROL_CODE_BOUNDARY for char in token
    ):
        raise InferenceAdmissionRefused(f"inference_{field}_invalid")
    return token


def _reason(value: Any, fallback: str) -> str:
    reason = value if isinstance(value, str) else ""
    return str(reason or fallback)[:200]


class _UnansweredInferenceExchange(InferenceAdmissionRefused):
    """Admit exchange ended ambiguously after bytes may have reached the host (JB-205)."""


_UNANSWERED_STAGES = frozenset(
    {"write_failed", "cancelled", "timeout", "incomplete", "read_failed"}
)


_EXCHANGE_ERRORS = {
    "bridge_unavailable": "inference_authority_bridge_unavailable",
    "not_serializable": "inference_request_not_serializable",
    "too_large": "inference_request_too_large",
    "reader_unavailable": "inference_response_bridge_unavailable",
    "write_failed": "inference_request_write_failed",
    "cancelled": "inference_admission_cancelled",
    "timeout": "inference_authority_timeout",
    "incomplete": "inference_authority_incomplete",
    "read_failed": "inference_response_read_failed",
}


def _exchange(  # noqa: PLR0913
    *,
    params: dict[str, Any],
    operation_id: str,
    expected_statuses: frozenset[str],
    write_message: Callable[[dict[str, Any]], None] | None,
    response_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None,
    cancel_handle: Any,
    timeout_seconds: float,
) -> dict[str, Any]:
    from sidecar.runtime.reverse_rpc import (
        ReverseRpcError,
        is_exact_schema_version,
        response_error_reason,
        runtime_operation_exchange,
    )

    try:
        response = runtime_operation_exchange(
            params=params,
            write_message=write_message,
            response_reader_factory=response_reader_factory,
            cancel_handle=cancel_handle,
            timeout_seconds=min(max(float(timeout_seconds), 0.1), 30.0),
            max_request_bytes=_MAX_REQUEST_BYTES,
        )
    except ReverseRpcError as error:
        reason = _EXCHANGE_ERRORS.get(error.stage, "inference_rejected")
        err_cls = (
            _UnansweredInferenceExchange
            if error.stage in _UNANSWERED_STAGES
            else InferenceAdmissionRefused
        )
        raise err_cls(reason) from error
    response_error = response_error_reason(response, "inference_rejected")
    if response_error is not None:
        raise InferenceAdmissionRefused(response_error)
    result = response.get("result")
    if (
        not isinstance(result, dict)
        or not _REQUIRED_RESULT_FIELDS.issubset(result)
        or set(result) - _RESULT_FIELDS
        or not is_exact_schema_version(result.get("schema_version"))
        or result.get("operation_id") != operation_id
        or result.get("status") not in expected_statuses
        or ("reason" in result and not isinstance(result["reason"], str))
    ):
        raise InferenceAdmissionRefused("inference_authority_response_malformed")
    return result


def _cancelled(cancel_handle: Any) -> bool:
    return cancel_handle is not None and bool(getattr(cancel_handle, "cancelled", False))


def _sleep_unless_cancelled(cancel_handle: Any, seconds: float) -> None:
    # TurnCancellationHandle.wait wakes at once on chat.cancel; duck-typed
    # handles without it fall back to a plain sleep.
    wait = getattr(cancel_handle, "wait", None)
    if callable(wait):
        wait(seconds)
    else:
        _sleep(seconds)
    if _cancelled(cancel_handle):
        raise InferenceAdmissionRefused("inference_admission_cancelled")


class RuntimeInferenceLease:
    """Settle one granted inference operation over an uncancelled control read."""

    def __init__(
        self,
        *,
        base_params: dict[str, Any],
        operation_id: str,
        write_message: Callable[[dict[str, Any]], None] | None,
        response_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None,
    ) -> None:
        self._base_params = dict(base_params)
        self._operation_id = operation_id
        self._write_message = write_message
        self._response_reader_factory = response_reader_factory
        self._lock = threading.Lock()
        self._settled = False

    def settle(self, outcome: InferenceAttemptOutcome) -> None:
        status = getattr(outcome, "status", None)
        cleanup = getattr(outcome, "cleanup", None)
        consumption = getattr(outcome, "consumption", None)
        charge_consumption = getattr(outcome, "charge_consumption", None)
        if (
            status not in {"succeeded", "failed", "cancelled"}
            or cleanup not in {"confirmed", "uncertain"}
            or consumption != "unknown"
            or charge_consumption is not True
        ):
            raise InferenceAdmissionRefused("inference_settlement_invalid")
        with self._lock:
            if self._settled:
                return
            self._settled = True
        try:
            result = _exchange(
                params={
                    **self._base_params,
                    "phase": "settle",
                    "status": status,
                    "cleanup": cleanup,
                    "consumption": "unknown",
                    "charge_consumption": True,
                },
                operation_id=self._operation_id,
                expected_statuses=frozenset({"settled", "rejected"}),
                write_message=self._write_message,
                response_reader_factory=self._response_reader_factory,
                # The provider is already closed before settlement. The original
                # request cancellation must not tear down this final control read.
                cancel_handle=None,
                timeout_seconds=_SETTLE_TIMEOUT_SECONDS,
            )
        except BaseException:
            # A failed exchange proved nothing: keep the lease settleable so
            # the owner can retry instead of silently dropping the settlement.
            with self._lock:
                self._settled = False
            raise
        if result["status"] == "rejected":
            raise InferenceAdmissionRefused(
                _reason(result.get("reason"), "inference_settlement_rejected")
            )


def _reservation_maxima(context: InferenceAttemptContext) -> dict[str, int]:
    input_tokens, output_tokens = context.input_token_ceiling, context.output_token_ceiling
    if (not isinstance(input_tokens, int) or isinstance(input_tokens, bool)
            or not 0 < input_tokens <= _MAX_TOKEN_CEILING
            or not isinstance(output_tokens, int) or isinstance(output_tokens, bool)
            or not 0 < output_tokens <= _MAX_TOKEN_CEILING):
        raise InferenceAdmissionRefused("inference_budget_ceiling_unavailable")
    return {"inference_requests": 1, "input_tokens": input_tokens, "output_tokens": output_tokens}


def _admit_waiting_for_capacity(
    attempt: Callable[[], tuple[dict[str, Any], dict[str, Any]]],
    *,
    cancel_handle: Any,
    wait_for_capacity: bool,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Run admit attempts until one is not a capacity wait (or the wait gives up)."""
    waited_since: float | None = None
    outcome = "cancelled"
    backoff = _CAPACITY_BACKOFF_START_SECONDS
    try:
        if _cancelled(cancel_handle):
            raise InferenceAdmissionRefused("inference_admission_cancelled")
        while True:
            base_params, result = attempt()
            if result["status"] != "waiting":
                outcome = str(result["status"])
                return base_params, result
            reason = _reason(result.get("reason"), "inference_capacity_waiting")
            if not wait_for_capacity or reason not in _CAPACITY_WAIT_REASONS:
                outcome = reason
                raise InferenceAdmissionDeferred(reason)
            now = _monotonic()
            if waited_since is None:
                waited_since = now
                _LOGGER.info("inference admission waiting for capacity: reason=%s", reason)
            remaining = _MAX_CAPACITY_WAIT_SECONDS - (now - waited_since)
            if remaining <= 0:
                outcome = "timed_out"
                raise InferenceAdmissionDeferred(reason)
            _sleep_unless_cancelled(cancel_handle, min(backoff, remaining))
            backoff = min(backoff * 2, _CAPACITY_BACKOFF_MAX_SECONDS)
    finally:
        if waited_since is not None:
            _LOGGER.info(
                "inference admission wait ended: outcome=%s waited_seconds=%.1f",
                outcome, _monotonic() - waited_since,
            )


def _build_callback(  # noqa: PLR0913
    *,
    request_id: str,
    session_id: str | None,
    authority_revision: str,
    engine_type: str,
    write_message: Callable[[dict[str, Any]], None] | None,
    response_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None,
    cancel_handle: Any,
    attempt_request_id: str | None = None,
    require_budget: bool = False,
    wait_for_capacity: bool = False,
    _authority_revision_cell: list[str] | None = None,
) -> Callable[[InferenceAttemptContext], RuntimeInferenceLease]:
    trusted_request_id = _token(request_id, "request_id", _MAX_REQUEST_TOKEN_CHARS)
    trusted_session_id = (
        None
        if session_id is None
        else _token(session_id, "session_id", _MAX_REQUEST_TOKEN_CHARS)
    )
    trusted_authority_revision = _token(
        authority_revision, "authority_revision", _MAX_REQUEST_TOKEN_CHARS
    )
    authority_revision_cell = (
        _authority_revision_cell
        if _authority_revision_cell is not None
        else [trusted_authority_revision]
    )
    trusted_engine_type = _token(engine_type, "engine_type", _MAX_ENGINE_TYPE_CHARS)
    expected_attempt_request_id = (
        trusted_request_id
        if attempt_request_id is None
        else _token(attempt_request_id, "request_id", _MAX_REQUEST_TOKEN_CHARS)
    )

    def _set_authority_revision(next_revision: str) -> None:
        authority_revision_cell[0] = _token(
            next_revision, "authority_revision", _MAX_REQUEST_TOKEN_CHARS
        )

    def _admit(context: InferenceAttemptContext) -> RuntimeInferenceLease:
        if (
            context.request_id != expected_attempt_request_id
            or context.session_id != str(trusted_session_id or "")
            or context.provider != trusted_engine_type
        ):
            raise InferenceAdmissionRefused("inference_route_context_mismatch")

        def _attempt() -> tuple[dict[str, Any], dict[str, Any]]:
            # Electron discards a waiting operation, so every attempt is fresh.
            operation_id = f"inference_{secrets.token_hex(16)}"
            base_params = {
                "api_version": API_VERSION,
                "schema_version": 1,
                "kind": "inference",
                "request_id": trusted_request_id,
                "session_id": trusted_session_id,
                "authority_revision": authority_revision_cell[0],
                "operation_id": operation_id,
            }
            try:
                result = _exchange(
                    params={
                        **base_params,
                        "phase": "admit",
                        "engine_type": trusted_engine_type,
                        **({"maxima": _reservation_maxima(context)} if require_budget else {}),
                    },
                    operation_id=operation_id,
                    expected_statuses=frozenset({"granted", "waiting", "rejected"}),
                    write_message=write_message,
                    response_reader_factory=response_reader_factory,
                    # Electron answers an admit at once. Reading its answer through a
                    # cancel means a grant is never left unsettled (stranded capacity).
                    cancel_handle=None,
                    timeout_seconds=_ADMIT_TIMEOUT_SECONDS,
                )
            except _UnansweredInferenceExchange:
                # JB-205: best-effort compensating settle so a late grant does not
                # strand lane capacity until the request closes.
                try:
                    _exchange(
                        params={
                            **base_params,
                            "phase": "settle",
                            "status": "cancelled",
                            "cleanup": "confirmed",
                            "consumption": "unknown",
                            "charge_consumption": True,
                        },
                        operation_id=operation_id,
                        expected_statuses=frozenset({"settled", "rejected"}),
                        write_message=write_message,
                        response_reader_factory=response_reader_factory,
                        cancel_handle=None,
                        timeout_seconds=_SETTLE_TIMEOUT_SECONDS,
                    )
                except Exception:  # noqa: BLE001 - compensation is best-effort
                    pass
                raise
            return base_params, result

        base_params, result = _admit_waiting_for_capacity(
            _attempt, cancel_handle=cancel_handle, wait_for_capacity=wait_for_capacity
        )
        operation_id = base_params["operation_id"]
        if result["status"] == "rejected":
            raise InferenceAdmissionRefused(
                _reason(result.get("reason"), "inference_capacity_rejected")
            )
        lease = RuntimeInferenceLease(
            base_params=base_params,
            operation_id=operation_id,
            write_message=write_message,
            response_reader_factory=response_reader_factory,
        )
        if _cancelled(cancel_handle):
            # Cancelled while the grant was in flight: no provider started.
            lease.settle(InferenceAttemptOutcome(status="cancelled", cleanup="confirmed"))
            raise InferenceAdmissionRefused("inference_admission_cancelled")
        return lease

    def _bind_request(
        *, request_id: str, session_id: str | None,
    ) -> Callable[[InferenceAttemptContext], RuntimeInferenceLease]:
        child_session_id = str(session_id or "")
        if child_session_id != str(trusted_session_id or ""):
            raise InferenceAdmissionRefused("inference_child_session_mismatch")
        return _build_callback(
            request_id=trusted_request_id,
            session_id=trusted_session_id,
            authority_revision=authority_revision_cell[0],
            engine_type=trusted_engine_type,
            write_message=write_message,
            response_reader_factory=response_reader_factory,
            cancel_handle=cancel_handle,
            attempt_request_id=request_id,
            require_budget=require_budget,
            wait_for_capacity=wait_for_capacity,
            _authority_revision_cell=authority_revision_cell,
        )

    _admit.requires_budget = require_budget  # type: ignore[attr-defined]
    _admit.bind_request = _bind_request  # type: ignore[attr-defined]
    def _bind_provider(provider: str) -> Callable[[InferenceAttemptContext], RuntimeInferenceLease]:
        # Only the configured fallback executor uses this capability. The app
        # independently validates provider locality, current grants and budget.
        return _build_callback(request_id=trusted_request_id, session_id=trusted_session_id,
            authority_revision=authority_revision_cell[0], engine_type=provider,
            write_message=write_message, response_reader_factory=response_reader_factory,
            cancel_handle=cancel_handle, attempt_request_id=expected_attempt_request_id,
            require_budget=require_budget, wait_for_capacity=wait_for_capacity,
            _authority_revision_cell=authority_revision_cell)
    _admit.bind_provider = _bind_provider  # type: ignore[attr-defined]
    _admit.set_authority_revision = _set_authority_revision  # type: ignore[attr-defined]
    return _admit


def build_inference_admission_callback(  # noqa: PLR0913
    *,
    request_id: str,
    session_id: str | None,
    execution_context: ExecutionContext | None,
    engine_type: str,
    write_message: Callable[[dict[str, Any]], None] | None,
    response_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None,
    cancel_handle: Any,
    require_budget: bool = False,
) -> Callable[[InferenceAttemptContext], RuntimeInferenceLease] | None:
    """Build application admission for a chat request's execution authority."""

    if execution_context is None:
        if require_budget:
            raise InferenceAdmissionRefused("inference_budget_authority_required")
        return None
    trusted_session_id = _token(
        str(session_id or ""), "session_id", _MAX_REQUEST_TOKEN_CHARS
    )
    return _build_callback(
        request_id=request_id,
        session_id=trusted_session_id,
        authority_revision=execution_context.authority_revision,
        engine_type=engine_type,
        write_message=write_message,
        response_reader_factory=response_reader_factory,
        cancel_handle=cancel_handle,
        require_budget=require_budget,
        # Mid-turn iterations wait for the lane instead of ending the turn.
        wait_for_capacity=True,
    )


def inference_context_from_params(params: Any) -> AuxiliaryInferenceContext | None:
    """Parse the exact inference-only context; omission preserves legacy callers."""

    if not isinstance(params, dict) or "inference_context" not in params:
        return None
    value = params.get("inference_context")
    if not isinstance(value, dict) or set(value) != _INFERENCE_CONTEXT_FIELDS:
        raise ValueError("params.inference_context must be an exact version-1 object")
    try:
        encoded_size = len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode())
    except (TypeError, ValueError, OverflowError) as error:
        raise ValueError("params.inference_context must be JSON serializable") from error
    if encoded_size > _MAX_CONTEXT_BYTES:
        raise ValueError("params.inference_context exceeds the size limit")
    if isinstance(value.get("schema_version"), bool) or value.get("schema_version") != 1:
        raise ValueError("params.inference_context.schema_version is unsupported")
    try:
        request_id = _token(
            value.get("request_id"), "request_id", _MAX_REQUEST_TOKEN_CHARS
        )
        authority_revision = _token(
            value.get("authority_revision"),
            "authority_revision",
            _MAX_REQUEST_TOKEN_CHARS,
        )
        engine_type = _token(
            value.get("engine_type"), "engine_type", _MAX_ENGINE_TYPE_CHARS
        )
        session_id = (
            None
            if value.get("session_id") is None
            else _token(
                value.get("session_id"), "session_id", _MAX_REQUEST_TOKEN_CHARS
            )
        )
    except InferenceAdmissionRefused as error:
        raise ValueError(f"params.inference_context is invalid: {error.reason}") from error
    return AuxiliaryInferenceContext(
        schema_version=1,
        request_id=request_id,
        session_id=session_id,
        authority_revision=authority_revision,
        engine_type=engine_type,
    )


def build_auxiliary_inference_admission_callback(
    *,
    context: AuxiliaryInferenceContext | None,
    write_message: Callable[[dict[str, Any]], None] | None,
    response_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None,
    cancel_handle: Any = None,
) -> Callable[[InferenceAttemptContext], RuntimeInferenceLease] | None:
    """Build admission for an application-authorized off-transcript request.

    A cancel (explicit, or bound by the auxiliary worker) ends a pending admit
    exchange; settlement deliberately ignores it (see ``RuntimeInferenceLease``).
    """

    if context is None:
        return None
    return _build_callback(
        request_id=context.request_id,
        session_id=context.session_id,
        authority_revision=context.authority_revision,
        engine_type=context.engine_type,
        write_message=write_message,
        response_reader_factory=response_reader_factory,
        cancel_handle=(
            cancel_handle if cancel_handle is not None else bound_auxiliary_cancel_handle()
        ),
    )


__all__ = [
    "AuxiliaryInferenceContext",
    "RuntimeInferenceLease",
    "bind_auxiliary_cancel_handle",
    "bound_auxiliary_cancel_handle",
    "build_auxiliary_inference_admission_callback",
    "build_inference_admission_callback",
    "inference_context_from_params",
]
