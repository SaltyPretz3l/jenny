"""Router-path orchestration for the chat runtime hub.

Owns the non-streaming/streaming router turn (``_build_router_response``). The
function is a short sequence of the named phases in ``chat_router_response``.

Import direction: this module imports the decision serializer from
``chat_decision_render``; the phases import the shared leaf helpers they need.
"""

from __future__ import annotations

from typing import Any

from sidecar.ai.container import BrainContainer
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.runtime.chat_decision_render import _chat_response_from_decision
from sidecar.runtime.chat_models import (
    ChatRequestContext,
    ChatResponse,
    TerminalChatStateError,
)
from sidecar.runtime.diagnostics import diagnostics_context
from sidecar.runtime.ipc_payloads import IpcPayloadExternalizer
from sidecar.runtime.multiplexer import TurnCancellationHandle


def _build_router_response(
    *,
    request_context: ChatRequestContext,
    latest_user_content: str,
    messages: list[dict[str, object]],
    brain_container: BrainContainer,
    learned_lessons: list[Any] | None,
    canonical_session_messages: Any,
    session_title: str,
    invalid_params_code: int,
    stream_notifications: bool = False,
    notification_writer: Any | None = None,
    electron_tool_reader: Any | None = None,
    electron_tool_reader_factory: Any | None = None,
    electron_tool_writer: Any | None = None,
    cancel_handle: TurnCancellationHandle | None = None,
    canonical_seq_state: dict[str, int] | None = None,
) -> ChatResponse:
    # The phases live in chat_router_response, imported on the first router turn.
    from sidecar.runtime import chat_router_response as _phases

    request_id = request_context.request_id
    stack = brain_container.stack
    scoped_root = getattr(getattr(request_context, "execution_context", None), "root_path", None)
    payload_externalizer = IpcPayloadExternalizer.from_config(
        stack.config, workspace_root=scoped_root
    )
    # One request-owned counter (W2-30-F07): shared with the dispatcher's
    # approval emissions and the resume runtime so seq never restarts at zero.
    seq_state = canonical_seq_state if canonical_seq_state is not None else {"seq": 0}
    runtime = _phases._build_router_runtime(
        request_context=request_context,
        stack=stack,
        payload_externalizer=payload_externalizer,
        seq_state=seq_state,
        stream_notifications=stream_notifications,
        notification_writer=notification_writer,
        electron_tool_reader=electron_tool_reader,
        electron_tool_reader_factory=electron_tool_reader_factory,
        electron_tool_writer=electron_tool_writer,
        cancel_handle=cancel_handle,
    )

    with diagnostics_context(
        request_id=request_id,
        trace_id=request_context.trace_id,
        session_id=request_context.session_id,
        agent_id=request_context.agent_id,
    ):
        try:
            decision = _phases._request_router_decision(
                request_context=request_context,
                stack=stack,
                messages=messages,
                latest_user_content=latest_user_content,
                learned_lessons=learned_lessons,
                canonical_session_messages=canonical_session_messages,
                runtime=runtime,
                cancel_handle=cancel_handle,
            )
        except TerminalChatStateError as error:
            return _phases._terminal_state_response(
                error=error, runtime=runtime, stack=stack, request_id=request_id
            )
        except ToolExecutionFailure as error:
            raise _phases._tool_failure_request_error(
                error,
                request_context=request_context,
                stack=stack,
                invalid_params_code=invalid_params_code,
            ) from error

    approval_request = decision.approval_request
    if approval_request is not None and not request_context.approvals_pre_granted:
        return _phases._awaiting_approval_response(
            decision=decision,
            approval_request=approval_request,
            request_context=request_context,
            stack=stack,
        )
    return _chat_response_from_decision(
        request_context=request_context,
        latest_user_content=latest_user_content,
        canonical_session_messages=canonical_session_messages,
        session_title=session_title,
        brain_container=brain_container,
        decision=decision,
        budget_messages=messages,
        stream_notifications=stream_notifications,
        notification_writer=notification_writer,
        canonical_seq_state=seq_state,
    )
