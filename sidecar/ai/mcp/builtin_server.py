"""First-party stdio MCP server exposing local filesystem/shell/git tooling."""

from __future__ import annotations

import json
import logging
import sys  # noqa: F401 - tests patch builtin_server.sys.argv.
import time
from contextlib import nullcontext
from dataclasses import dataclass
from typing import Any, Callable, Sequence

from sidecar.ai.config import resolve_operation_ledger_root
from sidecar.ai.error_codes import CMP_TOOL_COMMAND_ABORTED, CMP_TOOL_DISABLED
from sidecar.ai.execution_policy import (
    DesktopExecutionPolicyError,
    desktop_policy_from_cli,
    desktop_tool_decision,
)
from sidecar.ai.host_policy import (
    HOST_EXECUTION_POLICY_VERSION,
    HostPolicyError,
    host_policy_from_cli,
    host_tool_decision,
)
from sidecar.ai.mcp import builtin_server_arguments as _call_arguments
from sidecar.ai.mcp.builtin_request_scope import (
    TRUSTED_EXECUTION_CONTEXT_KEY,
    builtin_request_scope,
    split_call_overlay,
)
from sidecar.ai.mcp.builtin_server_cli import (
    build_argument_parser,
    builtin_feature_flags,
    builtin_tool_config,
    default_builtin_tool_config,
)
from sidecar.ai.mcp.builtin_server_hosted import (
    RootBoundaryArgumentError,
    report_hosted_file_reason,
    start_worker_file_access,
)
from sidecar.ai.mcp.builtin_server_io import (
    CANCEL_NOTIFICATION_METHOD,  # noqa: F401 - stable public re-export.
    MutationQueue,
    _is_readonly_run_command,
    configure_stdio,
    install_termination_handler,
    start_stdin_pump,
    workspace_mutation_scope,
)
from sidecar.ai.mcp.builtin_server_ledger import (
    LedgerBracket,
    configure_operation_ledger,
    ledger_call_arguments,
    ledger_request_fingerprint,  # noqa: F401 - stable public re-export.
    operation_status_tool,
    start_background_compaction,
)
from sidecar.ai.mcp.builtin_server_outcome import _workspace_changed_evidence
from sidecar.ai.mcp.builtin_server_protocol import (
    OUTPUT_CHUNK_NOTIFICATION_METHOD,  # noqa: F401 - stable public re-export.
    SERVER_GENERATION_ID,
    TOOL_STARTED_NOTIFICATION_METHOD,
    _error_response,
    _make_output_chunk_writer,
    _redact_error_message,  # noqa: F401 - stable public re-export.
    _report_wait,
    _result_response,
    _safe_json_dumps,  # noqa: F401 - stable public re-export.
    _write_response,
    _write_tool_started,
)
from sidecar.ai.mcp.builtin_server_responses import (
    ToolCallState,
    failure_response,
    queued_cancelled_response,
    success_response,
    unexpected_failure_response,
)
from sidecar.ai.mcp.builtin_server_startup import _build_workspace_guard, _configure_logging
from sidecar.ai.mcp.circuit_breaker import raise_if_breaker_open
from sidecar.ai.mcp.exceptions import CMP_MCP_PROTOCOL_FAILED, CMP_MCP_TOOL_NOT_FOUND
from sidecar.ai.semantic.reader import configure_catalog_reader_from_cli
from sidecar.ai.semantic.vectors import configure_vector_matrix_cache
from sidecar.ai.tools.assembly import (
    GENERAL_SCRATCH_ALLOWED_TOOLS,
    ToolAssemblyContext,
    assemble_tool_contract,
)
from sidecar.ai.tools.builtins import cancellation, output_chunk_slot
from sidecar.ai.tools.builtins.owned_process_observation import observe_owned_process_invocation
from sidecar.ai.tools.builtins.shell_background_changes import run_with_change_observation
from sidecar.ai.tools.catalog import (
    BUILTIN_MCP_SERVER_NAME,
    BUILTIN_MCP_SURFACE,
    build_tool_catalog,
)
from sidecar.ai.tools.command_overlay import scoped_command_overlay, split_command_overlay
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.external_read_grant import scoped_external_read, split_external_read
from sidecar.ai.tools.phase_trace import PhaseTrace
from sidecar.ai.tools.plan_artifact_policy import strip_plan_artifact_write_arg
from sidecar.ai.tools.registry import build_tool_bindings
from sidecar.ai.tools.tool_actions import effective_side_effecting
from sidecar.ai.tools.tool_result_files import bind_spill_tag
from sidecar.ai.tools.workspace import WorkspaceGuard
from sidecar.runtime.diagnostics import shutdown_sidecar_logging
from sidecar.runtime.media_site import activate_optional_sites

ToolHandler = Callable[[dict[str, object], WorkspaceGuard], object]
logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class BuiltinTool:
    name: str
    description: str
    side_effecting: bool
    input_schema: dict[str, Any]
    handler: ToolHandler
    actions: dict[str, Any] | None = None


def _default_tools(
    config: dict[str, Any] | None = None,
    *,
    workspace_root_present: bool = True,
    request_scoped_authority: bool = False,
) -> dict[str, BuiltinTool]:
    config = {**default_builtin_tool_config(), **(config or {})}
    host_policy = host_policy_from_cli(config["host_mode"], config["host_execution_policy_version"])
    desktop_policy = desktop_policy_from_cli(config["desktop_execution_policy_version"])
    config.update(
        host_mode=host_policy.mode,
        host_execution_policy_version=host_policy.version,
        desktop_execution_policy_version=desktop_policy.version,
    )
    # The owned builtin process is reused across project requests. Register the
    # knowledge handlers once even when the legacy startup config is disabled;
    # the AI request contract still hides them unless the captured request has
    # knowledge roots, and the handler itself requires a per-call registry.
    registry_config = {
        **config,
        "tools_knowledge_enabled": config["tools_knowledge_enabled"] or request_scoped_authority,
        "knowledge_roots": config["knowledge_roots"] if config["tools_knowledge_enabled"] else (),
    }
    bindings = build_tool_bindings(
        config=registry_config,
        include_shell=config["tools_shell_enabled"] and not desktop_policy.enforced,
    )
    bindings["operation_status"] = lambda arguments, workspace: operation_status_tool(
        arguments,
        workspace,
        generation_id=SERVER_GENERATION_ID,
    )
    descriptors = build_tool_catalog(
        config=registry_config,
        bound_names=bindings.keys(),
        bound_server_name=BUILTIN_MCP_SERVER_NAME,
    )
    contract = assemble_tool_contract(
        descriptors,
        ToolAssemblyContext(
            surface=BUILTIN_MCP_SURFACE,
            config=registry_config,
            engine_supports_tool_calling=True,
            mode="assist",
            plan_mode=False,
            # The managed sidecar's request contract owns the Propose-mode gate;
            # this transport must still list propose_change so it can dispatch it.
            propose_mode=True,
            tool_preferences=None,
            resolution_context=None,
            workspace_root_present=workspace_root_present,
            enforce_mode_policy=False,
            enforce_request_preferences=False,
            include_deferred_tools=False,
        ),
    )
    return {
        entry.descriptor.name: BuiltinTool(
            name=entry.descriptor.name,
            description=entry.descriptor.description,
            side_effecting=entry.descriptor.side_effecting,
            input_schema=dict(entry.descriptor.input_schema),
            handler=bindings[entry.descriptor.name],
            actions=dict(entry.descriptor.actions) if entry.descriptor.actions else None,
        )
        for entry in contract.entries
        if (
            entry.available
            and entry.descriptor.name in bindings
            and entry.descriptor.runtime_registered
        )
    }


def _handle_tools_list(
    message_id: Any,
    tools: dict[str, BuiltinTool],
    host_config: Any | None = None,
) -> dict[str, Any]:
    payload = []
    for tool in sorted(tools.values(), key=lambda item: item.name):
        allowed, _reason = host_tool_decision(tool.name, host_config)
        if allowed:
            allowed, _reason = desktop_tool_decision(tool.name, host_config)
        if not allowed:
            continue
        descriptor = {
            "name": tool.name,
            "description": tool.description,
            "inputSchema": tool.input_schema,
            "side_effecting": tool.side_effecting,
        }
        if tool.actions:
            descriptor["actions"] = {
                name: {"side_effecting": getattr(spec, "side_effecting", True)}
                for name, spec in tool.actions.items()
            }
        payload.append(descriptor)
    return _result_response(message_id, {"tools": payload})


def _resolve_call_tool(
    message_id: Any,
    tools: dict[str, BuiltinTool],
    params: dict[str, Any],
    host_config: Any | None,
) -> BuiltinTool | dict[str, Any]:
    """The named tool, or the refusal: no name, unknown, or outside the execution policy."""
    name = params.get("name")
    if not isinstance(name, str) or not name.strip():
        return _error_response(
            message_id,
            CMP_MCP_PROTOCOL_FAILED,
            "tools/call requires a non-empty name",
        )
    tool = tools.get(name.strip())
    if tool is None:
        return _error_response(message_id, CMP_MCP_TOOL_NOT_FOUND, f"unknown tool: {name}")
    allowed = all((host_tool_decision(tool.name, host_config)[0],
                   desktop_tool_decision(tool.name, host_config)[0]))
    if not allowed:
        return _error_response(
            message_id,
            CMP_MCP_TOOL_NOT_FOUND,
            "tool is unavailable in the hosted execution policy",
        )
    if (
        tool.name == "run_command"
        and (
            (host_config.get("host_mode") if isinstance(host_config, dict)
             else getattr(host_config, "host_mode", None)) == "server"
        )
        and (
            (host_config.get("host_execution_policy_version") if isinstance(host_config, dict)
             else getattr(host_config, "host_execution_policy_version", None))
            == HOST_EXECUTION_POLICY_VERSION
        )
    ):
        return _error_response(
            message_id,
            CMP_TOOL_DISABLED,
            "hosted run_command requires the Electron execution worker bridge",
        )
    return tool


def _split_trusted_context(raw_arguments: object) -> tuple[object, dict[str, object]]:
    """Strip the plan-artifact write argument and hold the trusted execution context apart."""
    arguments = strip_plan_artifact_write_arg(raw_arguments)
    scope_carrier: dict[str, object] = {}
    if isinstance(arguments, dict) and TRUSTED_EXECUTION_CONTEXT_KEY in arguments:
        scope_carrier[TRUSTED_EXECUTION_CONTEXT_KEY] = arguments.get(
            TRUSTED_EXECUTION_CONTEXT_KEY
        )
        arguments = dict(arguments)
        arguments.pop(TRUSTED_EXECUTION_CONTEXT_KEY, None)
    return arguments, scope_carrier


def _run_tool_call(  # noqa: PLR0913 - keyword-only call context.
    message_id: Any,
    tool: BuiltinTool,
    state: ToolCallState,
    *,
    scope_carrier: dict[str, object],
    call_arguments: object,
    ledger_key: str,
    host_config: Any | None,
) -> tuple[dict[str, Any] | None, object]:
    """Validate, open the ledger bracket and run the handler inside the request scope.

    Returns the bracket's early response (a replay or refusal) or the handler output.
    """
    trace = state.trace
    # Row 224: the project environment for this one command leaves the envelope here.
    overlay = split_call_overlay(scope_carrier, host_config, split_command_overlay)
    # Row 252: the one outside file a granted read may open, for this call only.
    external_read = split_call_overlay(scope_carrier, host_config, split_external_read)
    request_scope = builtin_request_scope(
        scope_carrier, scratch_file_tool=tool.name in GENERAL_SCRATCH_ALLOWED_TOOLS,
        legacy_workspace=state.workspace,
        host_config=host_config,
    )
    if request_scope is not None:
        state.workspace = request_scope.workspace
    workspace = state.workspace
    scope_binding = request_scope if request_scope is not None else nullcontext()
    # JB-038: spills written during the call carry the chat's tag the envelope brought.
    spill_tag = bind_spill_tag(request_scope.spill_tag if request_scope is not None else "")
    with (
        scope_binding, spill_tag, scoped_command_overlay(overlay),
        scoped_external_read(external_read), trace,
    ):
        raise_if_breaker_open(tool.name)
        with trace.phase("validate"):
            validated_arguments, operation_id, scope = _call_arguments._prepare_call_arguments(
                tool,
                call_arguments,
                workspace,
            )
        state.validated_arguments = validated_arguments
        state.operation_id = operation_id
        call_side_effecting = effective_side_effecting(tool, validated_arguments)
        if call_side_effecting is None:
            call_side_effecting = tool.side_effecting
        # Ledger recovery can refer to an earlier invocation. From this
        # boundary onward, retain uncertainty unless the owner proves cleanup.
        state.execution_may_have_started = True
        bracket = state.bracket = LedgerBracket.start(
            tool_name=tool.name,
            side_effecting=call_side_effecting,
            key=ledger_key,
            arguments=validated_arguments,
            operation_id=operation_id,
            workspace=workspace,
            message_id=message_id,
            generation_id=SERVER_GENERATION_ID,
            error_response=_error_response,
            result_response=_result_response,
        )
        state.operation_id = bracket.operation_id
        if bracket.response is not None:
            return bracket.response, None
        output = _execute_handler(
            message_id, tool, state, scope=scope, side_effecting=bool(call_side_effecting),
        )
    return None, output


def _execute_handler(
    message_id: Any, tool: BuiltinTool, state: ToolCallState, *,
    scope: str, side_effecting: bool | None = None,
) -> object:
    """Run the handler with its abort event and output-chunk writer bound to this call."""
    trace, workspace, validated_arguments = state.trace, state.workspace, state.validated_arguments
    # Long-running handlers poll the abort event set by notifications/cancelled.
    cancellation.begin_tool_call(message_id)
    # Bind live tool/output_chunk notifications to this call.
    output_chunk_slot.begin_tool_call(_make_output_chunk_writer(message_id))
    try:
        abort, args = cancellation.current_abort_event(), validated_arguments
        with workspace_mutation_scope(tool, workspace, side_effecting, abort, arguments=args):
            _write_tool_started(message_id, state.operation_id or "")
            with trace.phase("execute"), observe_owned_process_invocation(
                tool.name
            ) as process_observation:
                state.process_observation = process_observation
                readonly = tool.name == "run_command" and _is_readonly_run_command(args)
                if readonly:
                    output = tool.handler(validated_arguments, workspace)
                else:
                    output = run_with_change_observation(
                        side_effecting=tool.side_effecting, tool_name=tool.name,
                        arguments=args, workspace=workspace,
                        handler=lambda: tool.handler(args, workspace), logger=logger,
                    )
                workspace.observe_mutation_tool_result(
                    tool.name, args, False if readonly else _workspace_changed_evidence(output)
                )
                output = _call_arguments._postprocess_call_output(
                    tool_name=tool.name, scope=scope, arguments=validated_arguments, output=output,
                )
    finally:
        output_chunk_slot.end_tool_call()
        cancellation.end_tool_call(message_id)
    return output


def _handle_tools_call(
    message_id: Any,
    tools: dict[str, BuiltinTool],
    workspace: WorkspaceGuard,
    params: dict[str, Any],
    host_config: Any | None = None,
) -> dict[str, Any]:
    tool = _resolve_call_tool(message_id, tools, params, host_config)
    if isinstance(tool, dict):
        return tool
    arguments, scope_carrier = _split_trusted_context(params.get("arguments"))
    call_arguments, ledger_key, trace_id = ledger_call_arguments(arguments)
    trace = PhaseTrace(tool=tool.name, call_id=str(message_id), trace_id=trace_id)
    started_at = time.perf_counter()
    state = ToolCallState(
        workspace=workspace,
        bracket=LedgerBracket(None, ledger_key, {}, ""),
        trace=trace,
        trace_id=trace_id,
        arguments=arguments,
        started_at=started_at,
    )
    try:
        early_response, output = _run_tool_call(
            message_id,
            tool,
            state,
            scope_carrier=scope_carrier,
            call_arguments=call_arguments,
            ledger_key=ledger_key,
            host_config=host_config,
        )
    except ToolExecutionFailure as error:
        return failure_response(message_id, tool, error, state)
    except Exception as error:  # noqa: BLE001
        return unexpected_failure_response(message_id, tool, error, state)
    if early_response is not None:
        return early_response
    return success_response(message_id, tool, output, state)


def _hosted_files_capability(host_config: Any) -> dict[str, Any]:
    """A worker with a root boundary says whether its file tools started, and why not."""
    state = host_config.get("hosted_files") if isinstance(host_config, dict) else None
    return {"jenny_hosted_files": dict(state)} if isinstance(state, dict) else {}


def _dispatch_message(
    payload: dict[str, Any],
    tools: dict[str, BuiltinTool],
    workspace: WorkspaceGuard,
    host_config: Any | None = None,
) -> dict[str, Any]:
    message_id = payload.get("id")
    method = payload.get("method")
    if method == "initialize":
        return _result_response(
            message_id,
            {
                "protocolVersion": "2025-03-26",
                "capabilities": {
                    "tools": {},
                    "experimental": {
                        "jenny_tool_lifecycle": {
                            "started_notification": TOOL_STARTED_NOTIFICATION_METHOD
                        },
                        **_hosted_files_capability(host_config),
                    },
                },
                "serverInfo": {"name": "jenny-builtin-tools", "version": "1"},
                "generationId": SERVER_GENERATION_ID,
            },
        )
    if method == "tools/list":
        return _handle_tools_list(message_id, tools, host_config)
    if method == "tools/call":
        params = payload.get("params")
        if not isinstance(params, dict):
            params = {}
        return _handle_tools_call(message_id, tools, workspace, params, host_config)
    return _error_response(message_id, CMP_MCP_PROTOCOL_FAILED, f"unknown method: {method}")


def _cancel_queued_request(request_id: Any) -> None:
    _write_response(queued_cancelled_response(request_id, code=CMP_TOOL_COMMAND_ABORTED))


def main(argv: Sequence[str] | None = None) -> None:
    configure_stdio()
    activate_optional_sites()  # Source-mode skips __main__; frozen ones already ran (no-op).
    parser = build_argument_parser()
    levels = ("debug", "info", "warn", "warning", "error")
    parser.add_argument("--diagnostics-log-level", choices=levels, default="info")
    parser.add_argument(
        "--diagnostics-capture-mode", choices=("redacted", "sanitized_snippets"), default="redacted"
    )
    args = parser.parse_args(list(argv) if argv is not None else None)
    try:
        host_policy = host_policy_from_cli(
            args.host_mode,
            args.host_execution_policy_version,
        )
        desktop_policy = desktop_policy_from_cli(args.desktop_execution_policy_version)
    except (HostPolicyError, DesktopExecutionPolicyError):
        parser.error("invalid execution policy")
    host_config = {
        "host_mode": host_policy.mode,
        "host_execution_policy_version": host_policy.version,
        "desktop_execution_policy_version": desktop_policy.version,
        "workspace_recovery_root": args.workspace_recovery_root,
        "pre_change_snapshot_root": args.pre_change_snapshot_root,
    }
    from sidecar.runtime.owned_process_tracking import configure as configure_owned_processes
    configure_owned_processes(
        args.owned_process_ledger_path, owner_pid=args.owned_process_owner_pid
    )
    ledger_root_arg = str(args.operation_ledger_root or "").strip()
    configure_operation_ledger(ledger_root_arg or resolve_operation_ledger_root())
    start_background_compaction()
    workspace = _build_workspace_guard(args)
    try:
        hosted_file_reason, boundary_config = start_worker_file_access(
            args, workspace.root, server_mode=host_policy.mode == "server")
    except RootBoundaryArgumentError:
        parser.error("invalid hosted root boundary")
    host_config.update(boundary_config)
    configure_catalog_reader_from_cli(
        db_path=str(args.semantic_catalog_db or ""),
        base_url=str(args.semantic_catalog_url or ""),
        model_key=str(args.semantic_catalog_model_key or ""),
        query_template=str(args.semantic_catalog_query_template or ""),
        dims=str(args.semantic_catalog_dims or "0"),
        allowed=host_policy.mode != "server",
    )
    configure_vector_matrix_cache(builtin_feature_flags(args))
    tools = _default_tools(
        config=builtin_tool_config(
            args,
            host_mode=host_policy.mode,
            host_execution_policy_version=host_policy.version,
            desktop_execution_policy_version=desktop_policy.version,
        ),
        workspace_root_present=(
            (workspace.root is not None or "hosted_root_boundary" in boundary_config)
            and hosted_file_reason is None
        ),
        request_scoped_authority=True,
    )

    install_termination_handler()
    logging_configured = _configure_logging(
        log_level=args.diagnostics_log_level, capture_mode=args.diagnostics_capture_mode,
    )
    report_hosted_file_reason(hosted_file_reason)
    # The finally also covers SIGTERM: the termination handler exits via
    # SystemExit, so cached language servers are closed on both exit paths.
    from concurrent.futures import ThreadPoolExecutor

    def _dispatch_and_write(item: dict[str, Any]) -> None:
        try:
            response = _dispatch_message(item, tools, workspace, host_config)
        except Exception as error:  # noqa: BLE001 - never drop a JSON-RPC reply.
            msg = f"builtin tool dispatch failed: {type(error).__name__}: {error}"
            response = _error_response(item.get("id"), CMP_MCP_PROTOCOL_FAILED, msg)
        _write_response(response)

    executor = ThreadPoolExecutor(max_workers=16, thread_name_prefix="builtin-tool-call")
    mutations = MutationQueue(executor, _dispatch_and_write, on_cancelled=_cancel_queued_request,
                              on_waiting=_report_wait)
    clean_eof = False
    try:
        inbox = start_stdin_pump(on_cancel=mutations.cancel_request)
        while True:
            stripped = inbox.get()
            if stripped is None:
                clean_eof = True
                break
            try:
                payload = json.loads(stripped)
            except (json.JSONDecodeError, RecursionError):
                err = _error_response(None, CMP_MCP_PROTOCOL_FAILED, "invalid json payload")
                _write_response(err)
                continue
            if not isinstance(payload, dict):
                err = _error_response(None, CMP_MCP_PROTOCOL_FAILED, "payload must be an object")
                _write_response(err)
                continue
            if payload.get("method") == "tools/call":
                mutations.submit(payload, tools, workspace)
            else:
                _dispatch_and_write(payload)
    finally:
        if not clean_eof:
            mutations.cancel_pending()
            cancellation.cancel_all()
        executor.shutdown(wait=clean_eof, cancel_futures=not clean_eof)
        try:
            from sidecar.ai.tools.builtins.shell_background import has_active_background_jobs
            from sidecar.runtime.owned_process_tracking import drain_handoff
            drain_handoff(has_active_background_jobs)
        finally:
            if logging_configured:
                shutdown_sidecar_logging()


if __name__ == "__main__":
    main()
