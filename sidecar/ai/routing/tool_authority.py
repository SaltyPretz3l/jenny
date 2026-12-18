"""AI-side invocation of the runtime-injected per-operation authority callback."""

from __future__ import annotations

from typing import Any

from sidecar.ai.error_codes import CMP_TOOL_EXECUTION_FAILED
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.handoff_preparation import HANDOFF_TOOL_NAME, is_handoff_preparation


def bind_active_tool_call_id(tool_call_id: str | None) -> Any:
    """Defer transport_stdio_wake until a tool call actually executes."""
    from sidecar.ai.mcp.transport_stdio_wake import bind_active_tool_call_id as _bind

    return _bind(tool_call_id)


def is_electron_handoff_completion(
    runtime: Any, call: Any, descriptor: Any, electron_server_name: str,
) -> bool:
    """Only a trusted preparation completes through Electron's attempt authority."""
    return (
        call.tool_id == HANDOFF_TOOL_NAME
        and getattr(descriptor, "server_name", "") == electron_server_name
        and is_handoff_preparation(getattr(runtime, "request_context", None))
    )


def admit_scoped_tool_call(  # noqa: PLR0913
    *, runtime: Any, call: Any, descriptor: Any, tool_arguments: dict[str, Any],
    visible_arguments: dict[str, Any], builtin_server_name: str,
    timeout_seconds: float | None,
    inject_trusted_envelope: bool = True,
    grant: str | None = None,
) -> None:
    request_context = getattr(runtime, "request_context", None)
    if getattr(request_context, "execution_context", None) is None:
        return
    admission = getattr(runtime, "operation_admission", None)
    if not callable(admission):
        raise ToolExecutionFailure(
            code=CMP_TOOL_EXECUTION_FAILED,
            message="runtime operation authority bridge is unavailable",
            retryable=False,
        )
    operation_id = str(call.call_id or "").strip()
    # Only a read-only command carries a grant; other admissions keep their exact call shape.
    trusted_envelope = admission(
        operation_id=operation_id,
        tool_name=call.tool_id,
        arguments=dict(visible_arguments),
        timeout_seconds=timeout_seconds,
        **({"grant": grant} if grant is not None else {}),
    )
    if not isinstance(trusted_envelope, dict) or trusted_envelope.get("schema_version") != 1:
        raise ToolExecutionFailure(
            code=CMP_TOOL_EXECUTION_FAILED,
            message="runtime operation authority response is malformed",
            retryable=False,
        )
    if inject_trusted_envelope and getattr(descriptor, "server_name", "") == builtin_server_name:
        # The chat's tag, so the tool process names its cut-output files for this chat and deleting
        # the chat removes them (JB-038). Only the tag crosses, never the chat id.
        # Loaded on first use: not on the sidecar's start-up path (import-cost test).
        from sidecar.ai.tools.tool_result_files import session_spill_tag

        tag = session_spill_tag(getattr(request_context, "session_id", None))
        if tag:
            trusted_envelope = {**trusted_envelope, "spill_tag": tag}
        tool_arguments["_jenny_execution_context"] = trusted_envelope
        tool_arguments["_jenny_operation_id"] = operation_id


__all__ = [
    "admit_scoped_tool_call",
    "bind_active_tool_call_id",
    "is_electron_handoff_completion",
]
