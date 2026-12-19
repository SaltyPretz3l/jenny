"""tools/call responses of the builtin MCP server: the per-call state the steps
share, and the failure, unexpected-failure and success responses that settle the
ledger bracket, log the execution and shape the JSON-RPC reply."""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from sidecar.ai.mcp.builtin_server_outcome import (
    _add_success_trace_metadata,
    _traced_failure_data,
    _unpack_tool_output,
)
from sidecar.ai.mcp.builtin_server_protocol import (
    SERVER_GENERATION_ID,
    _error_response,
    _result_response,
)
from sidecar.ai.mcp.circuit_breaker import record_failure
from sidecar.ai.mcp.exceptions import CMP_MCP_SERVER_FAILED, OBSERVED_CHANGES_KEY
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.sanitization import error_path_keeper, redact_error_paths
from sidecar.runtime.diagnostics import log_tool_execution

if TYPE_CHECKING:
    from sidecar.ai.mcp.builtin_server import BuiltinTool
    from sidecar.ai.mcp.builtin_server_ledger import LedgerBracket
    from sidecar.ai.tools.phase_trace import PhaseTrace
    from sidecar.ai.tools.workspace import WorkspaceGuard

# Tool executions log under the builtin server's logger, as before the split.
logger = logging.getLogger("sidecar.ai.mcp.builtin_server")


@dataclass
class ToolCallState:
    """What one tools/call has established so far, read by whichever response ends it.

    ``workspace`` becomes the request-scoped workspace once the scope binds;
    ``execution_may_have_started`` turns true at the ledger boundary and from then
    on a failure reports an unknown completion status."""

    workspace: WorkspaceGuard
    bracket: LedgerBracket
    trace: PhaseTrace
    trace_id: str
    arguments: Any
    started_at: float
    process_observation: Any = None
    execution_may_have_started: bool = False
    operation_id: str | None = None
    validated_arguments: dict[str, object] = field(default_factory=dict)


def failure_response(
    message_id: Any,
    tool: BuiltinTool,
    error: ToolExecutionFailure,
    state: ToolCallState,
) -> dict[str, Any]:
    """The reply to a call whose handler (or its preparation) raised a tool failure."""
    workspace = state.workspace
    bracket = state.bracket
    trace = state.trace
    trace_id = state.trace_id
    arguments = state.arguments
    started_at = state.started_at
    process_observation = state.process_observation
    execution_may_have_started = state.execution_may_have_started
    operation_id = state.operation_id
    validated_arguments = state.validated_arguments
    if execution_may_have_started:
        workspace.observe_mutation_tool_result(tool.name, validated_arguments, None)
    error_data = _traced_failure_data(
        tool_name=tool.name,
        error=error,
        trace=trace,
        trace_id=trace_id,
    )
    bracket.settle_failure(tool.name, error_data, error)
    log_tool_execution(
        logger,
        tool_name=tool.name,
        arguments=arguments,
        duration_ms=(time.perf_counter() - started_at) * 1000,
        result_size=len(error.message),
        tool_output=redact_error_paths(error.message),
        success=False,
        error_code=error.code,
    )
    cleanup = process_observation.resource_cleanup() if process_observation else None
    # Row 34: a scripted call that raised still reports what it changed;
    # kept out of ``error_data`` (ledger) and the log above.
    observed = getattr(error, "result_metadata", None)
    return _error_response(
        message_id,
        error.code,
        error.message,
        retryable=error.retryable,
        keep_path=error_path_keeper(arguments=arguments, workspace_root=workspace.root),
        metadata={
            **error_data,
            **({"resource_cleanup": cleanup} if cleanup else {}),
            **({OBSERVED_CHANGES_KEY: dict(observed)} if observed else {}),
            "completion_status": (
                "unknown" if execution_may_have_started else "not_started"
            ),
            "operation_id": operation_id,
            "generation_id": SERVER_GENERATION_ID,
        },
    )


def unexpected_failure_response(
    message_id: Any,
    tool: BuiltinTool,
    error: Exception,
    state: ToolCallState,
) -> dict[str, Any]:
    """The reply to a call that raised anything other than a tool failure."""
    workspace = state.workspace
    bracket = state.bracket
    arguments = state.arguments
    started_at = state.started_at
    execution_may_have_started = state.execution_may_have_started
    validated_arguments = state.validated_arguments
    if execution_may_have_started:
        workspace.observe_mutation_tool_result(tool.name, validated_arguments, None)
    bracket.settle_unexpected()
    record_failure(tool.name, "execute")
    error_message = f"tool execution failed: {error}"
    log_tool_execution(
        logger,
        tool_name=tool.name,
        arguments=arguments,
        duration_ms=(time.perf_counter() - started_at) * 1000,
        result_size=len(error_message),
        tool_output=redact_error_paths(error_message),
        success=False,
        error_code=CMP_MCP_SERVER_FAILED,
    )
    return _error_response(
        message_id,
        CMP_MCP_SERVER_FAILED,
        error_message,
        keep_path=error_path_keeper(arguments=arguments, workspace_root=workspace.root),
    )


def success_response(
    message_id: Any,
    tool: BuiltinTool,
    output: object,
    state: ToolCallState,
) -> dict[str, Any]:
    """The reply to a call whose handler returned: its result, settled in the ledger."""
    bracket = state.bracket
    trace = state.trace
    trace_id = state.trace_id
    arguments = state.arguments
    started_at = state.started_at
    process_observation = state.process_observation
    operation_id = state.operation_id
    (
        output_text,
        success,
        generated_artifacts,
        error_code,
        metadata,
        trusted_attachments,
    ) = _unpack_tool_output(output)
    if process_observation is not None:
        process_observation.add_metadata(metadata)
    bracket.settle_result(
        tool_name=tool.name,
        success=bool(success),
        output_text=output_text,
        metadata=metadata,
        generated_artifacts=generated_artifacts,
    )
    _add_success_trace_metadata(
        tool_name=tool.name,
        metadata=metadata,
        trace=trace,
        trace_id=trace_id,
    )
    metadata.setdefault("mcp_operation_id", operation_id)
    metadata.setdefault("mcp_generation_id", SERVER_GENERATION_ID)
    log_tool_execution(
        logger,
        tool_name=tool.name,
        arguments=arguments,
        duration_ms=(time.perf_counter() - started_at) * 1000,
        result_size=len(output_text),
        tool_output=output_text,
        success=bool(success),
        error_code=error_code,
    )
    result_payload: dict[str, Any] = {
        "content": [{"type": "text", "text": output_text}],
        "isError": not bool(success),
        "content_type": "text",
        "success": bool(success),
        "generated_artifacts": [dict(item) for item in generated_artifacts],
    }
    if error_code is not None:
        result_payload["error_code"] = error_code
    if metadata:
        result_payload["metadata"] = metadata
    if trusted_attachments:
        result_payload["trusted_attachments"] = [dict(item) for item in trusted_attachments]
    return _result_response(message_id, result_payload)


def queued_cancelled_response(item: dict[str, Any], *, code: str) -> dict[str, Any]:
    """Reply immediately when a queued workspace mutation is cancelled before dispatch (JB-185)."""
    return _error_response(
        item.get("id"),
        code,
        "Tool call was cancelled while waiting for another workspace edit to finish.",
        metadata={"completion_status": "not_started"},
    )
