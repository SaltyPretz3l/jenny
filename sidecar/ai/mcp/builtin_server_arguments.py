"""tools/call argument preparation for the builtin MCP server: transport keys are
held out of schema validation and restored, the operation id is fixed, and the
per-session snapshot leases decorate reads and are invalidated by writes."""

from __future__ import annotations

import uuid
from typing import TYPE_CHECKING

from sidecar.ai.mcp.builtin_request_scope import TRUSTED_EXECUTION_CONTEXT_KEY
from sidecar.ai.mcp.builtin_server_protocol import SERVER_GENERATION_ID
from sidecar.ai.mcp.builtin_snapshot_leases import SnapshotLeaseStore, session_scope
from sidecar.ai.tools.contracts import ToolHandlerResult, validate_tool_arguments
from sidecar.ai.tools.plan_artifact_policy import strip_plan_artifact_write_arg

if TYPE_CHECKING:
    from sidecar.ai.mcp.builtin_server import BuiltinTool
    from sidecar.ai.tools.workspace import WorkspaceGuard

# Every ``_jenny_*`` key routing may inject into tool arguments
# (tool_execution.inject_dispatch_trace_id + tool_execution_snapshots). They are
# stripped before schema validation and restored after, so tools declaring
# ``additionalProperties: false`` keep accepting dispatches (74ddbc9c regression).
TRANSPORT_ARGUMENT_KEYS: tuple[str, ...] = (
    "_jenny_trace_id",
    "_jenny_idempotency_key",
    "_jenny_operation_id",
    "_jenny_session_id",
    "_jenny_turn_id",
    "_jenny_tool_call_id",
    "_jenny_change_set_id",
    "_jenny_restore_point",
    "_jenny_session_offline_lockdown",
    "_jenny_connections_engine",
    "_jenny_read_only",
    "_jenny_approved_plan",
    "_jenny_live_suggestions",
    "_jenny_read_output_char_budget",
    "_jenny_downloads_blocked",
    TRUSTED_EXECUTION_CONTEXT_KEY,
)


_SNAPSHOT_LEASES = SnapshotLeaseStore()


def _prepare_call_arguments(
    tool: BuiltinTool,
    arguments: object,
    workspace: WorkspaceGuard,
) -> tuple[dict[str, object], str, str]:
    stripped_arguments = strip_plan_artifact_write_arg(arguments)
    schema_arguments = stripped_arguments
    transport_arguments: dict[str, object] = {}
    if isinstance(stripped_arguments, dict):
        schema_arguments = dict(stripped_arguments)
        for key in TRANSPORT_ARGUMENT_KEYS:
            if key in schema_arguments:
                transport_arguments[key] = schema_arguments.pop(key)
    validated = validate_tool_arguments(
        tool_name=tool.name,
        arguments=schema_arguments,
        input_schema=tool.input_schema,
        prune_empty_optional_arrays=True,
    )
    validated.update(transport_arguments)
    raw_operation_id = validated.get("_jenny_operation_id")
    operation_id = (
        raw_operation_id.strip()
        if isinstance(raw_operation_id, str) and raw_operation_id.strip()
        else f"op_{uuid.uuid4().hex}"
    )
    validated["_jenny_operation_id"] = operation_id
    validated["_jenny_server_generation_id"] = SERVER_GENERATION_ID
    session_id = session_scope(validated)
    workspace_key = (
        str(workspace.require_root().resolve()).casefold()
        if workspace.root is not None or workspace.root_error else ""
    )
    scope = f"{session_id}\0{workspace_key}"
    return (
        _SNAPSHOT_LEASES.inject(
            tool_name=tool.name,
            session_id=scope,
            arguments=validated,
        ),
        operation_id,
        scope,
    )


def _postprocess_call_output(
    *, tool_name: str, scope: str, arguments: dict[str, object], output: object
) -> object:
    if not isinstance(output, ToolHandlerResult):
        return output
    processed = (
        _SNAPSHOT_LEASES.decorate_read_result(session_id=scope, result=output)
        if tool_name == "read_file"
        else output
    )
    _SNAPSHOT_LEASES.invalidate_after(
        tool_name=tool_name,
        session_id=scope,
        result=processed,
    )
    return processed
