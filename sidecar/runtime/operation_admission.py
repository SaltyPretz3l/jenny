"""Live application authority check immediately before one model tool dispatch."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable

from sidecar.ai.error_codes import CMP_TOOL_EXECUTION_FAILED, CMP_TOOL_POLICY_DENIED
from sidecar.ai.mcp.exceptions import MCPError
from sidecar.ai.tools.command_overlay import (
    COMMAND_OVERLAY_KEY,
    CommandOverlay,
    validate_command_overlay,
)
from sidecar.ai.tools.external_read_grant import (
    EXTERNAL_READ_KEY,
    EXTERNAL_READ_TOOL_KINDS,
    ExternalReadGrant,
    validate_external_read,
)
from sidecar.protocol import (
    API_VERSION,
    RUNTIME_OPERATION_READ_ONLY_COMMAND_GRANT,
)
from sidecar.runtime.execution_context import ExecutionContext
from sidecar.runtime.reverse_rpc import (
    ReverseRpcError,
    is_exact_schema_version,
    response_error_payload,
    runtime_operation_exchange,
)
from sidecar.runtime.tool_resource_admission import (
    RuntimeToolResourceRequest,
    acquire_tool_resource,
)

_MAX_REQUEST_BYTES = 1024 * 1024
_MAX_REQUEST_TOKEN_CHARS = 128
_MAX_OPERATION_TOKEN_CHARS = 256
_CONTROL_CODE_BOUNDARY = 32
# Row 224: a granted command may carry the project environment for that one call.
# Row 252: a granted read_file may carry the one outside file a file access rule allows.
_RESULT_FIELDS = frozenset(
    {"schema_version", "status", "operation_id", "error", COMMAND_OVERLAY_KEY, EXTERNAL_READ_KEY}
)
_REQUIRED_RESULT_FIELDS = _RESULT_FIELDS - {"error", COMMAND_OVERLAY_KEY, EXTERNAL_READ_KEY}
_ERROR_FIELDS = frozenset({"code", "reason", "message"})


@dataclass(frozen=True, slots=True)
class RuntimeOperationRequest:
    request_id: str
    session_id: str
    execution_context: ExecutionContext
    operation_id: str
    tool_name: str
    arguments: dict[str, Any]
    write_message: Callable[[dict[str, Any]], None] | None
    response_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None
    cancel_handle: Any = None
    timeout_seconds: float = 30.0
    # Row 102: the only value Electron accepts is "read_only_command"; None omits the key.
    grant: str | None = None


def _token(value: Any, field: str, limit: int) -> str:
    token = value if isinstance(value, str) else ""
    if not token or len(token) > limit or any(
        ord(char) < _CONTROL_CODE_BOUNDARY for char in token
    ):
        raise MCPError(
            code=CMP_TOOL_EXECUTION_FAILED,
            message=f"runtime operation {field} is invalid",
            retryable=False,
        )
    return token


def _grant_params(grant: str | None) -> dict[str, str]:
    """The optional ``grant`` key: absent unless it is exactly the read-only-command grant."""
    if grant is None:
        return {}
    if grant != RUNTIME_OPERATION_READ_ONLY_COMMAND_GRANT:
        raise MCPError(
            code=CMP_TOOL_EXECUTION_FAILED,
            message="runtime operation grant is invalid",
            retryable=False,
        )
    return {"grant": grant}


_EXCHANGE_ERRORS = {
    "bridge_unavailable": ("runtime operation authority bridge is unavailable", False),
    "not_serializable": ("runtime operation request is not JSON serializable", False),
    "too_large": ("runtime operation request exceeds the size limit", False),
    "cancelled": ("runtime operation authority check was cancelled", True),
    "timeout": ("runtime operation authority check timed out", True),
    "incomplete": ("runtime operation authority check did not complete", True),
}


def _rejection_error(error: Any) -> MCPError:
    payload = error if isinstance(error, dict) else {}
    code = str(payload.get("code") or CMP_TOOL_POLICY_DENIED)
    if not code.startswith("CMP-"):
        code = CMP_TOOL_POLICY_DENIED
    code = code[:128]
    message = str(payload.get("message") or "Application authority rejected the tool operation.")
    return MCPError(code=code, message=message[:500], retryable=False)


def admit_runtime_operation(
    request: RuntimeOperationRequest,
) -> CommandOverlay | None:
    """Require a closed granted response correlated to this request and tool call.

    Returns the project environment the grant carries for a command, if any.
    """
    return admit_runtime_operation_grants(request)[0]


def admit_runtime_operation_grants(
    request: RuntimeOperationRequest,
) -> tuple[CommandOverlay | None, ExternalReadGrant | None]:
    """Like ``admit_runtime_operation``, plus what outside the folder a granted read may open."""

    if not callable(request.write_message) or not callable(request.response_reader_factory):
        raise MCPError(
            code=CMP_TOOL_EXECUTION_FAILED,
            message="runtime operation authority bridge is unavailable",
            retryable=False,
        )
    request_id = _token(request.request_id, "request_id", _MAX_REQUEST_TOKEN_CHARS)
    session_id = _token(request.session_id, "session_id", _MAX_REQUEST_TOKEN_CHARS)
    operation_id = _token(request.operation_id, "operation_id", _MAX_OPERATION_TOKEN_CHARS)
    tool_name = _token(request.tool_name, "tool_name", _MAX_OPERATION_TOKEN_CHARS)
    if not isinstance(request.arguments, dict):
        raise MCPError(
            code=CMP_TOOL_EXECUTION_FAILED,
            message="runtime operation arguments are invalid",
            retryable=False,
        )
    params = {
        "schema_version": 1,
        "request_id": request_id,
        "session_id": session_id,
        "authority_revision": request.execution_context.authority_revision,
        "operation_id": operation_id,
        "phase": "check",
        "tool_name": tool_name,
        "arguments": dict(request.arguments),
        "api_version": API_VERSION,
        **_grant_params(request.grant),
    }
    try:
        response = runtime_operation_exchange(
            params=params,
            write_message=request.write_message,
            response_reader_factory=request.response_reader_factory,
            cancel_handle=request.cancel_handle,
            timeout_seconds=min(max(float(request.timeout_seconds), 0.1), 30.0),
            max_request_bytes=_MAX_REQUEST_BYTES,
        )
    except ReverseRpcError as error:
        if error.stage in ("reader_unavailable", "write_failed", "read_failed") and error.__cause__:
            raise error.__cause__ from None
        message, retryable = _EXCHANGE_ERRORS.get(
            error.stage, ("runtime operation authority check did not complete", True)
        )
        raise MCPError(
            code=CMP_TOOL_EXECUTION_FAILED,
            message=message,
            retryable=retryable,
        ) from error
    error_payload = response_error_payload(response)
    if error_payload is not None:
        raise _rejection_error(error_payload)
    result = response.get("result")
    if (
        not isinstance(result, dict)
        or not _REQUIRED_RESULT_FIELDS.issubset(result)
        or set(result) - _RESULT_FIELDS
        or not is_exact_schema_version(result.get("schema_version"))
        or result.get("operation_id") != operation_id
        or result.get("status") not in {"granted", "rejected"}
        or (
            "error" in result
            and (
                not isinstance(result["error"], dict)
                or set(result["error"]) - _ERROR_FIELDS
                or any(
                    not isinstance(item, str)
                    for item in result["error"].values()
                )
            )
        )
    ):
        raise MCPError(
            code=CMP_TOOL_EXECUTION_FAILED,
            message="runtime operation authority response is malformed",
            retryable=False,
        )
    if result["status"] == "rejected":
        raise _rejection_error(result.get("error"))
    return _granted_overlay(result), _granted_external_read(result, tool_name)


def _granted_external_read(result: dict[str, Any], tool_name: str) -> ExternalReadGrant | None:
    """The validated outside grant of a granted read; a malformed one, or one for a tool or kind
    that takes none, refuses the call."""
    if EXTERNAL_READ_KEY not in result:
        return None
    try:
        grant = validate_external_read(result[EXTERNAL_READ_KEY])
        if grant.kind not in EXTERNAL_READ_TOOL_KINDS.get(tool_name, frozenset()):
            raise ValueError("external read grant does not apply to this tool")
        return grant
    except ValueError as error:
        raise MCPError(
            code=CMP_TOOL_EXECUTION_FAILED,
            message="runtime operation authority response is malformed",
            retryable=False,
        ) from error


def _granted_overlay(result: dict[str, Any]) -> CommandOverlay | None:
    """The validated overlay of a granted answer; a malformed one refuses the call."""
    if COMMAND_OVERLAY_KEY not in result:
        return None
    try:
        return validate_command_overlay(result[COMMAND_OVERLAY_KEY]) or None
    except ValueError as error:
        raise MCPError(
            code=CMP_TOOL_EXECUTION_FAILED,
            message="runtime operation authority response is malformed",
            retryable=False,
        ) from error


def build_operation_admission_callback(  # noqa: PLR0913
    *,
    request_id: str,
    session_id: str | None,
    execution_context: ExecutionContext | None,
    write_message: Callable[[dict[str, Any]], None] | None,
    response_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None,
    cancel_handle: Any,
    continuation_enabled: bool = False,
    tool_hooks: tuple[str, ...] = (),
) -> Callable[..., dict[str, Any]] | None:
    """Build the runtime-edge callback injected into the AI tool loop."""

    if not isinstance(continuation_enabled, bool):
        raise TypeError("continuation_enabled must be a bool")
    if execution_context is None:
        return None
    # Mutable cell so mid-turn per-chat worktree switches (row 237) update
    # admission, resource leases, and helper-worktree requests without rebuilding.
    current_context = [execution_context]
    continuation_state = [continuation_enabled]

    def _set_execution_context(next_context: ExecutionContext) -> None:
        if not isinstance(next_context, ExecutionContext):
            raise TypeError("next_context must be an ExecutionContext")
        current_context[0] = next_context
        # Disable before-tool-dispatch continuation suspension for the remainder
        # of this turn so a resource wait cannot freeze against the pre-switch
        # submission authority.
        continuation_state[0] = False

    def _admit(
        *, operation_id: str, tool_name: str, arguments: dict[str, Any],
        timeout_seconds: float | None = None, grant: str | None = None,
    ) -> dict[str, Any]:
        active = current_context[0]
        overlay, external_read = admit_runtime_operation_grants(RuntimeOperationRequest(
            request_id=request_id,
            session_id=str(session_id or ""),
            execution_context=active,
            operation_id=operation_id,
            tool_name=tool_name,
            arguments=arguments,
            write_message=write_message,
            response_reader_factory=response_reader_factory,
            cancel_handle=cancel_handle,
            timeout_seconds=timeout_seconds or 30.0,
            grant=grant,
        ))
        wire = active.to_wire()
        if overlay:
            # Held for this call only: never part of the stored execution context.
            wire[COMMAND_OVERLAY_KEY] = overlay.to_wire()
        if external_read:
            # Row 252: also held for this call only.
            wire[EXTERNAL_READ_KEY] = external_read.to_wire()
        return wire

    def _acquire_resource(
        *, operation_id: str, tool_name: str, arguments: dict[str, Any],
        timeout_seconds: float | None = None,
    ):
        return acquire_tool_resource(RuntimeToolResourceRequest(
            request_id=request_id,
            session_id=str(session_id or ""),
            authority_revision=current_context[0].authority_revision,
            operation_id=operation_id,
            tool_name=tool_name,
            arguments=arguments,
            write_message=write_message,
            response_reader_factory=response_reader_factory,
            continuation_enabled=continuation_state[0],
            cancel_handle=cancel_handle,
            timeout_seconds=timeout_seconds or 30.0,
        ))

    def _helper_worktree(*, action: str, operation_id: str, **fields: Any) -> Any:
        from sidecar.runtime.helper_worktree_admission import request_helper_worktree

        return request_helper_worktree(
            request_id=request_id,
            session_id=str(session_id or ""),
            authority_revision=current_context[0].authority_revision,
            operation_id=operation_id,
            action=action,
            write_message=write_message,
            response_reader_factory=response_reader_factory,
            cancel_handle=cancel_handle,
            **fields,
        )

    def _helper_batch(*, action: str, operation_id: str, **fields: Any) -> Any:
        from sidecar.runtime.helper_batch_admission import request_helper_batch

        return request_helper_batch(
            request_id=request_id,
            session_id=str(session_id or ""),
            authority_revision=current_context[0].authority_revision,
            operation_id=operation_id,
            action=action,
            write_message=write_message,
            response_reader_factory=response_reader_factory,
            cancel_handle=cancel_handle,
            **fields,
        )

    if tool_hooks:  # row 244: loaded only for a project with a hook for tool calls
        from sidecar.runtime.tool_hook_admission import tool_hook_callback

        _admit.tool_hook = tool_hook_callback(  # type: ignore[attr-defined]
            tool_hooks, request_id=request_id, session_id=str(session_id or ""),
            write_message=write_message, response_reader_factory=response_reader_factory,
            cancel_handle=cancel_handle,
        )
    _admit.acquire_resource = _acquire_resource  # type: ignore[attr-defined]
    # Row 184 W3: a writing helper's worktree is issued on this same request.
    _admit.helper_worktree = _helper_worktree  # type: ignore[attr-defined]
    # Row 257 1B: a delegate call spawns and awaits its helper sessions on this request.
    _admit.helper_batch = _helper_batch  # type: ignore[attr-defined]
    _admit.set_execution_context = _set_execution_context  # type: ignore[attr-defined]
    return _admit


__all__ = [
    "RuntimeOperationRequest", "admit_runtime_operation", "admit_runtime_operation_grants",
    "build_operation_admission_callback",
]
