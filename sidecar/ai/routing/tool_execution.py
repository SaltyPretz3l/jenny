"""Extracted tool-execution helpers for AgentKernel.

Every public function in this module corresponds to a former private method on
AgentKernel.  Instance methods receive a ``kernel`` parameter (the
AgentKernel instance); former ``@staticmethod`` / ``@classmethod`` methods
are plain module-level functions.
"""

from __future__ import annotations

import logging
from functools import partial
from typing import TYPE_CHECKING, Any, Callable

from sidecar.ai.routing import delegate as _delegate
from sidecar.ai.routing import resource_pressure as _resource_pressure
from sidecar.ai.routing import tool_dispatch as _tool_dispatch
from sidecar.ai.routing import tool_execution_admission as _admission
from sidecar.ai.routing import tool_execution_ask_user_wait as _ask_user_wait
from sidecar.ai.routing import tool_execution_outcomes as _outcomes
from sidecar.ai.routing import tool_execution_results as _results
from sidecar.ai.routing import tool_execution_snapshots as _snap
from sidecar.ai.routing import tool_execution_tool_handlers as _handlers
from sidecar.ai.routing import tool_resource_deferral as _tool_resource_deferral
from sidecar.runtime import operation_ledger as _operation_ledger
from sidecar.runtime.chat_models import TerminalChatStateError
from sidecar.runtime.electron_tool_bridge import (
    ElectronToolBridgeRequest,
    execute_electron_tool,
)
from sidecar.runtime.tool_execution_support import (
    MCPError,
    ToolCallRequest,
    ToolExecutionFailure,
    classify_command,  # noqa: F401 - hub seam for tool_execution_approval & tests
    is_feature_flag_enabled,  # noqa: F401 - hub seam for tool_execution_approval
    scan_tool_arguments,
)
from sidecar.runtime.turn_state import current_live_run_mode_state

if TYPE_CHECKING:
    from sidecar.ai.routing import edit_errors as _edit_errors  # noqa: F401 - lazy __getattr__
    from sidecar.ai.routing import tool_restored_inputs as _tool_restored_inputs
    from sidecar.ai.routing.tool_resolution import (
        contract_entry_for_call,  # noqa: F401 - lazy __getattr__
    )
    from sidecar.ai.tools import (
        read_only_command_grant as _read_only,  # noqa: F401 - lazy __getattr__
    )
    from sidecar.ai.tools.policy import ToolPolicyDecision
    from sidecar.runtime.tool_execution_support import ApprovalRequest, ToolExecutionOutcome

# Hub attributes below have consumers outside this module (router.py, tool_recall.py,
# tool_execution_approval.py, tool_execution_tool_handlers.py) or are monkeypatch seams in tests.
MAX_RESPONSE_CHARS = _results.MAX_RESPONSE_CHARS
BUILTIN_MCP_SERVER_NAME = _outcomes.BUILTIN_MCP_SERVER_NAME
assistant_tool_call_message = _results.assistant_tool_call_message
bounded_tool_output = _results.bounded_tool_output
tool_result_message = _results.tool_result_message
_merge_result_metadata = _results.merge_result_metadata
derive_idempotency_key = _operation_ledger.derive_idempotency_key
inject_idempotency_key = _operation_ledger.inject_idempotency_key
_route_policy_runtime = _admission._route_policy_runtime
_tools_assembly = _admission._tools_assembly
_plan_artifact_policy = _snap._plan_artifact_policy
increment_counter_for_kernel = _admission.increment_counter_for_kernel
KIND_TOOL_EXECUTION_FAILED = _outcomes.KIND_TOOL_EXECUTION_FAILED
KIND_TOOL_EXECUTION_OBSERVED = _outcomes.KIND_TOOL_EXECUTION_OBSERVED
KIND_TOOL_EXECUTION_STARTED = _outcomes.KIND_TOOL_EXECUTION_STARTED
execute_delegate_tool = _delegate.execute_delegate_tool
apply_tool_pressure_backoff = _resource_pressure.apply_tool_pressure_backoff
build_tool_pressure_backoff_decision = _resource_pressure.build_tool_pressure_backoff_decision
update_read_snapshot_cache = _snap.update_read_snapshot_cache
rebuild_read_snapshot_cache = _snap.rebuild_read_snapshot_cache
freeze_effective_execution_inputs = _snap.freeze_effective_execution_inputs
tool_outcome_from_handler_result = _handlers.tool_outcome_from_handler_result
execute_tool_search = _handlers.execute_tool_search
assert_valid_tool_call = _admission.assert_valid_tool_call
filter_tool_calls_by_policy = _admission.filter_tool_calls_by_policy
_descriptor_validation_outcome = _admission.descriptor_validation_outcome
_blocked_outcome = _admission.blocked_outcome
_audit_tool_event = _outcomes.audit_tool_event

# Lazy import helpers -- resolved once and cached at module level so that
# heavy/runtime-only modules are *never* imported at sidecar startup.
_router_module: Any = None
_io_module: Any = None


def _router() -> Any:
    global _router_module
    if _router_module is None:
        from sidecar.ai.routing import router as _mod

        _router_module = _mod
    return _router_module


def _io() -> Any:
    global _io_module
    if _io_module is None:
        from sidecar.ai.routing import tool_execution_io as _mod

        _io_module = _mod
    return _io_module


_LAZY_IO_EXPORTS = frozenset({"_edit_errors", "_read_only", "contract_entry_for_call"})


def __getattr__(name: str) -> Any:
    if name in _LAZY_IO_EXPORTS:
        return getattr(_io(), name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


logger = logging.getLogger(__name__)


def _build_output_chunk_emitter(runtime: Any, call: ToolCallRequest) -> Any:
    return _io().build_output_chunk_emitter(runtime, call)


def _after_result(kernel: Any, runtime: Any, call: Any, result: Any) -> Any:
    """The owner's post_tool hooks (row 244), loaded with the first tool call."""
    from sidecar.ai.routing import tool_hooks

    return tool_hooks.after_result(kernel, runtime, call, result)


def _dispatch_tool_call(
    *,
    kernel: Any,
    call: ToolCallRequest,
    tool_arguments: dict[str, Any],
    descriptor: Any,
    request_id: str,
    session_id: str | None,
    runtime: Any,
    timeout_seconds: float | None,
    cancel_handle: Any,
    on_output_chunk: Any = None,
    admission_arguments: dict[str, Any] | None = None,
    on_dispatch_ready: Callable[[], None] | None = None,
    decision_snapshot: Any = None,
):
    io_mod = _io()
    from sidecar.ai.routing.helper_git_guard import run_with_git_kept

    dispatch = partial(
        _tool_dispatch.dispatch_tool_call,
        kernel=kernel, call=call, tool_arguments=tool_arguments, descriptor=descriptor,
        request_id=request_id, session_id=session_id, runtime=runtime,
        timeout_seconds=timeout_seconds, cancel_handle=cancel_handle,
        on_output_chunk=on_output_chunk, admission_arguments=admission_arguments or {},
        builtin_server_name=BUILTIN_MCP_SERVER_NAME,
        electron_server_name="electron_tool_bridge",
        electron_request_type=ElectronToolBridgeRequest,
        electron_executor=execute_electron_tool, logger=logger,
        on_dispatch_ready=on_dispatch_ready, decision_snapshot=decision_snapshot,
        after_result=lambda result: _after_result(kernel, runtime, call, result),
        read_only_grant=lambda: io_mod._read_only.read_only_grant(
            kernel, call, descriptor, runtime
        ),
    )
    return run_with_git_kept(getattr(runtime, "request_context", None), call.tool_id, dispatch)


def approval_if_needed(
    kernel: Any,
    calls: tuple[ToolCallRequest, ...],
    *,
    mode: str,
    mode_allows_side_effecting: bool,
    require_approval: bool,
    approvals_pre_granted: bool,
    resolution_context: Any | None,
    tool_contract: Any | None = None,
    plan_mode: bool = False,
    read_only: bool = False,
    request_disabled_tools: frozenset[str] = frozenset(),
    policy_decisions_by_call: dict[str, ToolPolicyDecision] | None = None,
    approval_mode: str = "prompt",
    execution_context: Any | None = None,
) -> ApprovalRequest | None:
    # Keep every check per-call for tool_loop_calls_phases.approval_with_recovery.
    # The phases live in tool_execution_approval, imported on the first call.
    from sidecar.ai.routing import tool_execution_approval as _approval

    mod = _router()
    ApprovalRequest_ = mod.ApprovalRequest

    for call in calls:
        live_run_mode = current_live_run_mode_state()
        # The snapshot carries into later calls of this batch that see no live run mode.
        if live_run_mode is not None:
            approval_mode, read_only = live_run_mode.snapshot()
        request = _approval._approval_for_call(
            kernel,
            call,
            approval_request_type=ApprovalRequest_,
            live_run_mode=live_run_mode,
            mode=mode,
            mode_allows_side_effecting=mode_allows_side_effecting,
            require_approval=require_approval,
            approvals_pre_granted=approvals_pre_granted,
            resolution_context=resolution_context,
            tool_contract=tool_contract,
            plan_mode=plan_mode,
            read_only=read_only,
            request_disabled_tools=request_disabled_tools,
            policy_decisions_by_call=policy_decisions_by_call,
            approval_mode=approval_mode,
            execution_context=execution_context,
        )
        if request is not None:
            return request
    return None


def classify_run_command_for_approval(
    kernel: Any,
    call: ToolCallRequest,
    *,
    descriptor_name: str,
    execution_context: Any | None = None,
) -> Any | None:
    from sidecar.ai.routing import tool_execution_approval as _approval

    return _approval.classify_run_command_for_approval(
        kernel,
        call,
        descriptor_name=descriptor_name,
        execution_context=execution_context,
    )


def inject_dispatch_trace_id(
    tool_arguments: dict[str, object],
    *,
    descriptor: Any | None,
    runtime: Any | None,
    call: ToolCallRequest,
) -> dict[str, object]:
    try:
        if descriptor is None or getattr(descriptor, "source_kind", "mcp") == "mcp":
            return tool_arguments
        trace_id = str(getattr(runtime, "trace_id", "") or "").strip()
        call_id = str(call.call_id or "").strip()
        if trace_id and call_id:
            tool_arguments["_jenny_trace_id"] = f"{trace_id}.{call_id}"
    except Exception:  # noqa: BLE001 - diagnostic
        logger.debug("dispatch trace id not injected", exc_info=True)
    return tool_arguments


def execute_tool(
    kernel: Any,
    call: ToolCallRequest,
    *,
    request_id: str,
    session_id: str | None = None,
    read_snapshot_cache: dict[str, dict[str, object]],
    tool_contract: Any | None = None,
    trusted_plan_artifact_write: bool | None = None,
    audit_metadata: dict[str, object] | None = None,
    runtime: Any | None = None,
    on_dispatch_ready: Callable[[], None] | None = None,
    restored_inputs: _tool_restored_inputs.RestoredToolInputs | None = None,
    on_frozen_input: Callable[[Any], Any] | None = None,
    request_outcomes: tuple[Any, ...] | None = None,
) -> ToolExecutionOutcome:
    cancel_handle = getattr(runtime, "cancel_handle", None)
    if runtime is not None:
        runtime.raise_if_interrupted()
    dispatch_started = failure_audited = False

    def _audit_started_failure(error: BaseException) -> None:
        # A STARTED event must always be paired: cancellation, a deadline or a
        # dispatch-side ToolExecutionFailure after dispatch-ready audits FAILED once.
        nonlocal failure_audited
        if dispatch_started and not failure_audited:
            failure_audited = True
            code = str(getattr(error, "code", "") or "") or _outcomes.CMP_LOOP_TOOL_INTERRUPTED
            _audit_tool_event(runtime, KIND_TOOL_EXECUTION_FAILED, call, error_code=code)

    def _mark_dispatch_ready() -> None:
        nonlocal dispatch_started
        if dispatch_started:
            return
        if callable(on_dispatch_ready):
            on_dispatch_ready()
        # Set before the interrupt check so a second call can never re-audit STARTED.
        dispatch_started = True
        if runtime is not None:
            _audit_tool_event(runtime, KIND_TOOL_EXECUTION_STARTED, call)
            try:
                runtime.raise_if_interrupted()
            except TerminalChatStateError as error:
                _audit_started_failure(error)
                raise

    mod = _router()
    ToolExecutionOutcome_ = mod.ToolExecutionOutcome
    io_mod = _io()
    request_context = getattr(runtime, "request_context", None)
    refusal = getattr(request_context, "preparation_refusal", None)
    preparation_reason = refusal(call.tool_id) if callable(refusal) else None
    if preparation_reason is not None:
        # Before any descriptor lookup: a preparation turn resolves no other tool, MCP included.
        _mark_dispatch_ready()
        return _blocked_outcome(
            ToolExecutionOutcome_, call, preparation_reason, dict(call.arguments or {})
        )
    execution_context = getattr(request_context, "execution_context", None)
    logical_turn_id = str(getattr(runtime, "logical_turn_id", "") or request_id)
    frozen_inputs = _snap.resolve_execution_inputs(
        kernel,
        call,
        session_id=session_id,
        logical_turn_id=logical_turn_id,
        read_snapshot_cache=read_snapshot_cache,
        tool_contract=tool_contract,
        trusted_plan_artifact_write=trusted_plan_artifact_write,
        request_context=request_context,
        execution_context=execution_context,
        restored_inputs=restored_inputs,
        request_outcomes=request_outcomes,
    )
    scan_tool_arguments(call.arguments, tool_name=call.tool_id)
    visible_tool_arguments = dict(frozen_inputs.visible_tool_arguments)
    bound_root = (
        getattr(execution_context, "root_path", None)
        if execution_context is not None
        else getattr(getattr(kernel, "_config", None), "tools_workspace_root", None)
    )
    apply_tool_pressure_backoff(
        tool_name=call.tool_id,
        request_id=request_id,
        session_id=session_id,
        runtime=runtime,
        decision=build_tool_pressure_backoff_decision(
            config=getattr(kernel, "_config", None),
            root=bound_root,
            tool_name=call.tool_id,
        ),
    )
    entry, descriptor = io_mod.contract_entry_for_call(kernel, tool_contract, call.tool_id)
    if entry is not None and not entry.available:
        _mark_dispatch_ready()
        return _blocked_outcome(ToolExecutionOutcome_, call, entry.reason, visible_tool_arguments)
    _admission.enforce_host_and_desktop_dispatch(
        kernel,
        request_context,
        descriptor,
        call,
        frozen_inputs.effective_tool_arguments,
        synthetic=call.tool_id in _handlers.SYNTHETIC_TOOL_HANDLERS,
    )
    # Delegate validation normalizes aliases and isolates malformed array items.
    is_delegate = call.tool_id == "delegate"
    validate = (
        _delegate.delegate_validation_outcome if is_delegate else _descriptor_validation_outcome
    )
    validation_outcome = validate(
        kernel=kernel, call=call, descriptor=descriptor,
        visible_tool_arguments=visible_tool_arguments, request_id=request_id,
        outcome_type=ToolExecutionOutcome_,
        **({"increment_counter": increment_counter_for_kernel} if is_delegate else {}),
    )
    if validation_outcome is not None:
        _mark_dispatch_ready()
        return validation_outcome
    tool_arguments = _snap.strip_internal_execution_args(frozen_inputs.effective_tool_arguments)
    timeout_seconds = _ask_user_wait.resolve_tool_timeout_for_runtime(kernel, runtime, call)
    # Sidecar-owned synthetic tools run in-process through one name -> handler table.
    synthetic_handler = _handlers.SYNTHETIC_TOOL_HANDLERS.get(call.tool_id)
    if synthetic_handler is not None:
        _tool_dispatch.admit_synthetic_tool_call(
            runtime=runtime, call=call, descriptor=descriptor, tool_arguments=tool_arguments,
            visible_arguments=visible_tool_arguments,
            builtin_server_name=BUILTIN_MCP_SERVER_NAME, timeout_seconds=timeout_seconds,
        )
        _mark_dispatch_ready()
        outcome = synthetic_handler(
            kernel=kernel, call=call, tool_arguments=tool_arguments,
            visible_tool_arguments=visible_tool_arguments, request_id=request_id,
            session_id=session_id, audit_metadata=audit_metadata, runtime=runtime,
            outcome_type=ToolExecutionOutcome_,
            **({"request_outcomes": request_outcomes}
               if call.tool_id == "recall_tool_output" else {}),
        )
        return _after_result(kernel, runtime, call, outcome)
    try:
        # Electron-bridge tools already carry trace_id as a first-class request
        # field; a stray _jenny_* argument key would cross the IPC wire contract.
        if getattr(descriptor, "server_name", "") != "electron_tool_bridge":
            for inject in (inject_dispatch_trace_id, inject_idempotency_key):
                tool_arguments = inject(
                    tool_arguments, descriptor=descriptor, runtime=runtime, call=call
                )
        # See tool_execution_ask_user_wait for the approval-parity rationale:
        # a human answer or exact-content consent must not burn working time.
        decision_snapshot = on_frozen_input(frozen_inputs) if callable(on_frozen_input) else None
        wait_started_at = _ask_user_wait.ask_user_wait_started_at(runtime, call, descriptor)
        try:
            if call.tool_id == "connections_list":
                tool_arguments["_jenny_session_offline_lockdown"] = (
                    getattr(request_context, "session_offline_lockdown", False) is True
                )
                from sidecar.ai.tools.builtins.connections import connections_engine

                tool_arguments["_jenny_connections_engine"] = connections_engine(kernel._config)
            _results.block_downloads(call, request_context, tool_arguments)
            response_max_chars = _results.prepare_read_file_budget(
                kernel,
                call,
                descriptor,
                tool_arguments,
                builtin_server_name=BUILTIN_MCP_SERVER_NAME,
            )
            result = _dispatch_tool_call(
                kernel=kernel, call=call, descriptor=descriptor,
                tool_arguments=tool_arguments, admission_arguments=visible_tool_arguments,
                request_id=request_id, session_id=session_id, runtime=runtime,
                timeout_seconds=timeout_seconds, cancel_handle=cancel_handle,
                on_output_chunk=_build_output_chunk_emitter(runtime, call),
                on_dispatch_ready=_mark_dispatch_ready, decision_snapshot=decision_snapshot,
            )
        finally:
            _ask_user_wait.credit_ask_user_wait(runtime, wait_started_at)
        # Never check interruption after dispatch: its effect is already committed.
        # The sequential caller first appends/emits the completed result, then
        # observes cancellation. Otherwise committed work becomes a retryable
        # interruption (CMP-LOOP-0013).
    except (
        _tool_resource_deferral.ToolLoopSuspended, _tool_resource_deferral.DecisionSuspensionError
    ):
        raise
    except _tool_resource_deferral.ToolResourceDeferred as error:
        try:
            raise error.prepare(
                call_id=str(call.call_id or ""),
                tool_id=str(call.tool_id or ""),
                frozen_inputs=frozen_inputs,
            ) from error
        except ValueError:
            raise _tool_resource_deferral.resource_wait_failure(error.wait) from error
    except MCPError as error:
        raise _outcomes.mcp_tool_failure(
            error, call=call, descriptor=descriptor, runtime=runtime, request_id=request_id
        ) from error
    except (TerminalChatStateError, ToolExecutionFailure) as error:
        _audit_started_failure(error)
        raise
    except Exception as error:
        raise _outcomes.unexpected_tool_failure(
            error, call=call, runtime=runtime, request_id=request_id
        ) from error
    _ask_user_wait.credit_browser_consent_wait(runtime, call, descriptor, result)
    # Row 224 C8b: a builtin write's result gains the file's language-server errors (never raises).
    result = io_mod.apply_edit_errors(
        result, call=call, descriptor=descriptor, runtime=runtime, request_id=request_id,
        session_id=session_id, config=kernel._config,
    )
    result_tool_name = str(result.tool_name or call.tool_id or "")
    sanitized_output, router_output_truncated, sanitized_full = bounded_tool_output(
        result.output,
        tool_name=result_tool_name,
        max_chars=response_max_chars,
        keep_edges=True,
        keep_full=True,
    )
    metadata = _results.merge_result_metadata(result.metadata, audit_metadata)
    _route_policy_runtime.note_shared_conflict(request_context, result.error_code, metadata)
    live_run_mode = current_live_run_mode_state()
    # A read-only or Plan turn changes nothing in the project: no spill file either.
    read_only = (
        getattr(request_context, "plan_mode", False)
        or getattr(request_context, "read_only", False)
        or (live_run_mode is not None and live_run_mode.snapshot()[1])
    )
    _results.attach_spill_note(
        metadata, root=None if read_only else bound_root, result=result,
        tool_name=result_tool_name, sanitized_output=sanitized_full,
        truncated=router_output_truncated, session_id=session_id,
    )
    sanitized_output = io_mod.admit_preview_notice(
        runtime, getattr(kernel, "_engine", None), call, result, descriptor,
        metadata, sanitized_output,
    )
    io_mod.record_worktree_transition(runtime, call, result)
    outcome = _outcomes.finalize_tool_outcome(
        call=call, result=result, descriptor=descriptor, runtime=runtime,
        metadata=metadata, sanitized_output=sanitized_output,
        router_output_truncated=router_output_truncated,
        max_response_chars=response_max_chars,
        visible_tool_arguments=visible_tool_arguments,
        outcome_type=ToolExecutionOutcome_,
    )
    # Row 184 W2: an image read_file or python_execute made is shown to a vision model.
    return io_mod.admit_tool_images_outcome(
        runtime, getattr(kernel, "_engine", None), call, outcome, descriptor,
    )
