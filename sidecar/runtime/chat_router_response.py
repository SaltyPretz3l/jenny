"""Phases of ``_build_router_response`` (row 208, item 5, batch 2).

``chat_router._build_router_response`` is a short sequence of the named phases below:
build the turn's ``LoopRuntime``, ask the router for the decision, and turn an
approval-awaiting decision into its response. The function itself keeps the signature,
the diagnostics context and the exception handlers, so the order of the collaborator calls
and of the ``except`` clauses is unchanged.

No test patches a name on ``sidecar.runtime.chat_router``, so these phases import the
names they read straight from their owners and read nothing through a hub; the
``LoopRuntime`` machinery stays imported inside the functions that build it, as it was in
the original, so importing this module costs nothing at server start. ``chat_router``
imports this module on the first router turn, not at server import.
"""

from __future__ import annotations

import time
from typing import TYPE_CHECKING, Any, Callable, NamedTuple

from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.runtime.chat_helpers import notification_context
from sidecar.runtime.chat_models import (
    ChatRequestContext,
    ChatRequestError,
    ChatResponse,
    RuntimeHelper,
    TerminalChatStateError,
)
from sidecar.runtime.chat_response_builders import (
    _terminal_chat_response,
    _tool_failure_error_data,
)
from sidecar.runtime.chat_serialization import _serialize_loop_event, _serialize_turn_event
from sidecar.runtime.chat_tool_observations import chat_response_with_tool_observations
from sidecar.runtime.ipc_payloads import IpcPayloadExternalizer

if TYPE_CHECKING:
    from sidecar.ai.routing.loop_events import LoopEvent
    from sidecar.ai.routing.loop_runtime import LoopRuntime
    from sidecar.ai.routing.router import ApprovalRequest, ChatDecision
    from sidecar.runtime.multiplexer import TurnCancellationHandle


class _RuntimeInputs(NamedTuple):
    """The turn's fixed inputs that every ``LoopRuntime`` build reads."""

    request_context: ChatRequestContext
    stack: Any
    electron_tool_writer: Any
    electron_tool_reader: Any
    electron_tool_reader_factory: Any
    cancel_handle: TurnCancellationHandle | None


def _continuation_resume(request_context: ChatRequestContext) -> Any:
    """Return the pre-dispatch resume hook for a hydrated continuation, else ``None``."""
    hydrated_resume = request_context.runtime_continuation_resume
    if hydrated_resume is None:
        return None
    from sidecar.runtime.chat_continuation_resume import resume_before_tool_dispatch

    return lambda **kwargs: resume_before_tool_dispatch(hydrated=hydrated_resume, **kwargs)


def _admission_callbacks(inputs: _RuntimeInputs) -> tuple[Any, Any]:
    """Build the operation-admission and inference-admission callbacks for the turn."""
    from sidecar.runtime.inference_admission import build_inference_admission_callback
    from sidecar.runtime.operation_admission import build_operation_admission_callback

    request_context = inputs.request_context
    operation_admission = build_operation_admission_callback(
        request_id=request_context.request_id,
        session_id=request_context.session_id,
        execution_context=request_context.execution_context,
        write_message=inputs.electron_tool_writer,
        response_reader_factory=inputs.electron_tool_reader_factory,
        cancel_handle=inputs.cancel_handle,
        continuation_enabled=request_context.continuation_context is not None,
        tool_hooks=request_context.tool_hooks,
    )
    inference_admission = build_inference_admission_callback(
        request_id=request_context.request_id,
        session_id=request_context.session_id,
        execution_context=request_context.execution_context,
        require_budget=request_context.inference_budget_required,
        engine_type=inputs.stack.config.engine_type,
        write_message=inputs.electron_tool_writer,
        response_reader_factory=inputs.electron_tool_reader_factory,
        cancel_handle=inputs.cancel_handle,
    )
    return operation_admission, inference_admission


def _runtime_common_kwargs(
    inputs: _RuntimeInputs,
    *,
    operation_admission: Any,
    inference_admission: Any,
    continuation_checkpoint: Any,
    continuation_resume: Any,
) -> dict[str, Any]:
    """The ``LoopRuntime`` arguments the streaming and non-streaming runtimes share."""
    from sidecar.ai.routing.iteration_limits import (
        effective_chunk_inactivity_seconds,
        effective_max_loop_wall_seconds,
        max_iterations_for_agent_surface,
    )

    request_context = inputs.request_context
    stack = inputs.stack
    return {
        "request_id": request_context.request_id,
        "logical_turn_id": request_context.logical_turn_id or request_context.request_id,
        "trace_id": request_context.trace_id or "",
        "session_id": request_context.session_id or "",
        "electron_tool_writer": inputs.electron_tool_writer,
        "electron_tool_reader": inputs.electron_tool_reader,
        "electron_tool_reader_factory": inputs.electron_tool_reader_factory,
        "operation_admission": operation_admission,
        "inference_admission": inference_admission,
        "continuation_checkpoint": continuation_checkpoint,
        "continuation_resume": continuation_resume,
        "max_iterations": max_iterations_for_agent_surface(
            stack.config,
            mode=request_context.mode,
            agent_surface=request_context.agent_surface,
        ),
        "wall_clock_deadline": (
            None
            if effective_max_loop_wall_seconds(stack.config) <= 0.0
            else time.monotonic() + effective_max_loop_wall_seconds(stack.config)
        ),
        "chunk_inactivity_seconds": effective_chunk_inactivity_seconds(stack.config),
        "model_load_grace_seconds": stack.config.model_load_grace_seconds,
        "cancel_handle": inputs.cancel_handle,
        "observation_store": getattr(stack, "tool_observations", None),
        "request_context": request_context,
        "sub_agent_slot_allocator": getattr(stack, "sub_agent_slot_allocator", None),
    }


def _helper_feeding_emit(
    helper: RuntimeHelper, write: Callable[[LoopEvent], None],
) -> Callable[[LoopEvent], None]:
    """Row 257 1B: pass each loop event of a helper's request to its parent's live sink first."""
    from sidecar.runtime.helper_activity import feed_helper_sink

    def _emit(event: LoopEvent) -> None:
        feed_helper_sink(helper.parent_request_id, helper.tool_call_id, helper.ordinal, event)
        write(event)

    return _emit


def _streaming_runtime(  # noqa: PLR0913 - the turn's fixed inputs plus its stream state
    inputs: _RuntimeInputs,
    *,
    payload_externalizer: IpcPayloadExternalizer,
    seq_state: dict[str, int],
    notification_writer: Any,
    continuation_checkpoint: Any,
    continuation_resume: Any,
) -> LoopRuntime:
    """Build the ``LoopRuntime`` that writes each loop event (and its canonical turn event)."""
    from sidecar.ai.routing.loop_runtime import LoopRuntime

    request_context = inputs.request_context
    request_id = request_context.request_id
    trace_id = request_context.trace_id
    session_id = request_context.session_id
    runtime: LoopRuntime | None = None

    def _serialize_and_write(event: LoopEvent) -> None:
        msg = _serialize_loop_event(
            event,
            request_id,
            trace_id=trace_id,
            session_id=session_id,
            payload_externalizer=payload_externalizer,
        )
        if msg is not None:
            notification_writer(msg)
        next_seq = int(seq_state.get("seq", 0)) + 1
        canonical_msg = _serialize_turn_event(
            event,
            request_id,
            trace_id=trace_id,
            session_id=session_id,
            seq=next_seq,
            turn_id=getattr(runtime, "logical_turn_id", None) or request_id,
        )
        if canonical_msg is not None:
            seq_state["seq"] = next_seq
            notification_writer(canonical_msg)

    operation_admission, inference_admission = _admission_callbacks(inputs)
    emit = (
        _serialize_and_write if request_context.runtime_helper is None
        else _helper_feeding_emit(request_context.runtime_helper, _serialize_and_write)
    )
    runtime = LoopRuntime(
        emit=emit,
        notification_writer=notification_writer,
        streaming=True,
        **_runtime_common_kwargs(
            inputs,
            operation_admission=operation_admission,
            inference_admission=inference_admission,
            continuation_checkpoint=continuation_checkpoint,
            continuation_resume=continuation_resume,
        ),
    )
    return runtime


def _plain_runtime(
    inputs: _RuntimeInputs, *, continuation_checkpoint: Any, continuation_resume: Any
) -> LoopRuntime:
    """Build the ``LoopRuntime`` for a turn that returns its notifications in the response."""
    from sidecar.ai.routing.loop_runtime import LoopRuntime

    operation_admission, inference_admission = _admission_callbacks(inputs)
    return LoopRuntime(
        **_runtime_common_kwargs(
            inputs,
            operation_admission=operation_admission,
            inference_admission=inference_admission,
            continuation_checkpoint=continuation_checkpoint,
            continuation_resume=continuation_resume,
        ),
    )


def _build_router_runtime(  # noqa: PLR0913 - the turn's fixed inputs, passed explicitly
    *,
    request_context: ChatRequestContext,
    stack: Any,
    payload_externalizer: IpcPayloadExternalizer,
    seq_state: dict[str, int],
    stream_notifications: bool,
    notification_writer: Any,
    electron_tool_reader: Any,
    electron_tool_reader_factory: Any,
    electron_tool_writer: Any,
    cancel_handle: TurnCancellationHandle | None,
) -> LoopRuntime:
    """Build the turn's ``LoopRuntime``: streaming when notifications are written live."""
    from sidecar.runtime.continuation_checkpoint import build_continuation_checkpoint_callback

    inputs = _RuntimeInputs(
        request_context=request_context,
        stack=stack,
        electron_tool_writer=electron_tool_writer,
        electron_tool_reader=electron_tool_reader,
        electron_tool_reader_factory=electron_tool_reader_factory,
        cancel_handle=cancel_handle,
    )
    continuation_checkpoint = build_continuation_checkpoint_callback(
        context=request_context.continuation_context,
        write_message=electron_tool_writer,
        response_reader_factory=electron_tool_reader_factory,
        cancel_handle=cancel_handle,
    )
    continuation_resume = _continuation_resume(request_context)
    if stream_notifications and callable(notification_writer):
        return _streaming_runtime(
            inputs,
            payload_externalizer=payload_externalizer,
            seq_state=seq_state,
            notification_writer=notification_writer,
            continuation_checkpoint=continuation_checkpoint,
            continuation_resume=continuation_resume,
        )
    return _plain_runtime(
        inputs,
        continuation_checkpoint=continuation_checkpoint,
        continuation_resume=continuation_resume,
    )


def _request_router_decision(  # noqa: PLR0913 - the turn's fixed inputs, passed explicitly
    *,
    request_context: ChatRequestContext,
    stack: Any,
    messages: list[dict[str, object]],
    latest_user_content: str,
    learned_lessons: list[Any] | None,
    canonical_session_messages: Any,
    runtime: LoopRuntime | None,
    cancel_handle: TurnCancellationHandle | None,
) -> ChatDecision:
    """Check for cancellation, then ask the router to build the turn's decision."""
    if cancel_handle is not None:
        cancel_handle.raise_if_cancelled()
    return stack.router.build_chat_decision(
        request_context=request_context,
        request_id=request_context.request_id,
        messages=messages,
        latest_user_content=latest_user_content,
        mode=request_context.mode,
        approvals_pre_granted=request_context.approvals_pre_granted,
        session_id=request_context.session_id,
        learned_lessons=learned_lessons,
        reasoning_effort=request_context.reasoning_effort,
        session_start_date=request_context.session_start_date,
        canonical_session_messages=(
            canonical_session_messages if isinstance(canonical_session_messages, list) else None
        ),
        runtime=runtime,
        plan_mode=request_context.plan_mode,
        tool_preferences=request_context.tool_preferences,
    )


def _terminal_state_response(
    *, error: TerminalChatStateError, runtime: LoopRuntime | None, stack: Any, request_id: str
) -> ChatResponse:
    """Flush any unflushed terminal output, then answer with the terminal-state response."""
    if runtime is not None:
        from sidecar.ai.routing.tool_loop import flush_unflushed_terminal_output

        flush_unflushed_terminal_output(runtime, stack.router)
    return _terminal_chat_response(
        request_id=request_id,
        status=error.status,
        terminal_subcode=error.terminal_subcode,
        tool_observation_stack=stack,
    )


def _tool_failure_request_error(
    error: ToolExecutionFailure,
    *,
    request_context: ChatRequestContext,
    stack: Any,
    invalid_params_code: int,
) -> ChatRequestError:
    """Wrap a tool execution failure as the request error the caller raises."""
    request_id = request_context.request_id
    return ChatRequestError(
        request_id=request_id,
        trace_id=request_context.trace_id,
        session_id=request_context.session_id,
        code=error.code,
        message=error.message,
        rpc_code=invalid_params_code,
        retryable=error.retryable,
        data=_tool_failure_error_data(
            error,
            stack,
            request_id=request_id,
        ),
    )


def _awaiting_approval_response(
    *,
    decision: ChatDecision,
    approval_request: ApprovalRequest,
    request_context: ChatRequestContext,
    stack: Any,
) -> ChatResponse:
    """Answer a decision that paused for approval with the approval request payload."""
    request_id = request_context.request_id
    return chat_response_with_tool_observations(
        ChatResponse(
            request_id=request_id,
            result={"request_id": request_id, "status": "awaiting_approval"},
            notifications=[],
            approval_request={
                **notification_context(
                    request_id,
                    trace_id=request_context.trace_id,
                    session_id=request_context.session_id,
                ),
                **approval_request.to_payload(),
            },
            approval_plan=decision.approval_plan,
        ),
        stack,
    )
