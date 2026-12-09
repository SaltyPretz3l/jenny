"""After an approval decision in a chat.send turn, split out of ``request_dispatch_chat``.

The approval loop (``request_dispatch_chat._run_approval_rounds``) ends the turn on an
unapproved decision (``_approval_terminal_outcome``) or resumes it with the parked plan
(``_resume_after_approval``). Asking and waiting live in ``request_dispatch_chat_approval``.

Patch targets stay where tests set them. Names on the ``sidecar.runtime.request_dispatch``
hub are read late through ``_rd_hub``; names on ``sidecar.runtime.request_dispatch_chat``
(``_credit_approval_wait``, ``_fresh_build_budget`` and their siblings) are read late
through ``_rdc``. Both imports are function-local: ``request_dispatch_chat`` imports this
module at load time.
"""

from __future__ import annotations

import logging
from dataclasses import replace
from time import perf_counter
from typing import TYPE_CHECKING, Any, Callable

from sidecar.ai.routing.iteration_limits import (
    effective_max_loop_wall_seconds,
    max_iterations_for_agent_surface,
)
from sidecar.ai.routing.tool_resource_deferral import ToolLoopSuspended
from sidecar.runtime.approval import ApprovalResolution
from sidecar.runtime.chat import ChatRequestError, chat_error_notification
from sidecar.runtime.chat_helpers import emit_approval_rejection
from sidecar.runtime.chat_tool_observations import chat_result_with_tool_observations
from sidecar.runtime.outcomes import ProcessOutcome, chat_error_outcome
from sidecar.runtime.request_dispatch_chat_support import (
    _approval_terminal_log_fields,
    _post_approval_retryable_terminal_outcome,
)
from sidecar.runtime.rpc import error_response, result_response
from sidecar.runtime.turn_retry import InnerRetryableTurnError
from sidecar.runtime.turn_state import (
    TERMINAL_SUBCODE_DENIED_USER_EXPLICIT,
    TERMINAL_SUBCODE_TIMEOUT_APPROVAL,
    TURN_STATE_CANCELLED,
    TURN_STATE_DENIED,
    TURN_STATE_PREEMPTED,
    TURN_STATE_RUNTIME_ERROR,
    TURN_STATE_TIMEOUT,
    build_turn_result,
)

if TYPE_CHECKING:
    from sidecar.ai.container import BrainContainer
    from sidecar.runtime.multiplexer import TurnCancellationHandle
    from sidecar.runtime.request_dispatch_chat_approval import (
        ApprovalAsk,
        ResponseWaiterFactory,
    )


def _unapproved_terminal_state(status: str) -> tuple[str, str | None]:
    """Decide the turn's terminal status and subcode for an unapproved resolution."""
    if status == TURN_STATE_TIMEOUT:
        return TURN_STATE_TIMEOUT, TERMINAL_SUBCODE_TIMEOUT_APPROVAL
    if status in (TURN_STATE_CANCELLED, TURN_STATE_PREEMPTED, TURN_STATE_RUNTIME_ERROR):
        return status, None
    return TURN_STATE_DENIED, TERMINAL_SUBCODE_DENIED_USER_EXPLICIT


def _approval_terminal_outcome(  # noqa: PLR0913 - the turn's fixed inputs, passed by name
    ask: ApprovalAsk,
    approval_resolution: ApprovalResolution,
    *,
    chat_response: Any,
    initialized: bool,
    message_id: Any,
    brain_container: BrainContainer,
    logger: logging.Logger,
    started_at: float,
    request_id: str,
    trace_id: str,
    session_id: str | None,
) -> ProcessOutcome:
    """End the turn on a denial, timeout, cancel, preemption or runtime error."""
    import sidecar.runtime.request_dispatch as _rd_hub
    from sidecar.ai.routing.mutation_run_settlement import discard_approval_mutations

    call_id = ask.call_id
    terminal_status, terminal_subcode = _unapproved_terminal_state(approval_resolution.status)
    discarded = (_rd_hub._APPROVAL_PLAN_CACHE.evict(request_id, call_id)
                 if call_id else None)
    if discarded is None:
        discard_approval_mutations(ask.plan, config=brain_container.stack.config)
    log_event_name, log_message = _approval_terminal_log_fields(terminal_status)
    _rd_hub.log_event(
        logger,
        logging.WARNING,
        component="runtime.request_dispatch",
        event=log_event_name,
        message=log_message,
        status=terminal_status,
        duration_ms=(perf_counter() - started_at) * 1000.0,
        data={
            **({"terminal_subcode": terminal_subcode} if terminal_subcode else {}),
        },
    )
    rejection_notifications: list[dict[str, Any]] = []
    if terminal_status == TURN_STATE_DENIED:
        rejection_notifications.append(
            emit_approval_rejection(
                runtime=None,
                request_id=chat_response.request_id,
                trace_id=trace_id,
                session_id=session_id,
                tool_name=ask.tool_name or call_id or "tool",
                tool_call_id=call_id or None,
                observation_store=getattr(
                    brain_container.stack, "tool_observations", None
                ),
            )
        )
    turn_result = build_turn_result(
        request_id=chat_response.request_id,
        status=terminal_status,
        terminal_subcode=terminal_subcode,
    )
    # Phase 6 Q19: ship the just-recorded
    # ``KIND_USER_APPROVAL_REJECTED`` row alongside the denied
    # turn result so the Electron promotion bridge can emit
    # ``approval.gap_resolved`` on the canonical
    # ``approval_resolved`` event.
    turn_result = chat_result_with_tool_observations(
        turn_result,
        brain_container.stack,
        request_id=chat_response.request_id,
    )
    return ProcessOutcome(
        initialized=initialized,
        shutdown_requested=False,
        response=result_response(message_id, turn_result),
        notifications=rejection_notifications,
    )


def _approved_plan_for_resume(  # noqa: PLR0913 - the turn's fixed inputs, passed by name
    ask: ApprovalAsk,
    approval_resolution: ApprovalResolution,
    *,
    app_refused: bool,
    wait_seconds: float,
    brain_container: BrainContainer,
    request_id: str,
    trace_id: str,
    session_id: str | None,
) -> Any:
    """Take the parked plan back and apply the decision to it; a cache miss is an error."""
    import sidecar.runtime.request_dispatch as _rd_hub
    import sidecar.runtime.request_dispatch_chat as _rdc

    call_id = ask.call_id
    cached_plan = _rd_hub._APPROVAL_PLAN_CACHE.consume(request_id, call_id) if call_id else None
    if cached_plan is None:
        raise ChatRequestError(
            request_id=request_id,
            trace_id=trace_id,
            session_id=session_id,
            code=_rdc.CHAT_STREAM_FAILED,
            message="Approval plan cache miss after approval (sidecar_crash_pre_approval).",
            rpc_code=_rdc.INTERNAL_ERROR_CODE,
            retryable=False,
        )
    cached_plan = _rdc._credit_approval_wait(cached_plan, wait_seconds)
    if app_refused:
        cached_plan = replace(cached_plan, app_refusal=approval_resolution.feedback)
    if ask.tool_name == "exit_plan_mode":
        cached_plan = replace(
            cached_plan,
            request_context=_rdc._context_with_plan_approval(
                cached_plan.request_context, approval_resolution
            ),
        )
        if approval_resolution.decision in _rdc._PLAN_BUILD_DECISIONS:
            stack_config = brain_container.stack.config
            cached_plan = _rdc._fresh_build_budget(
                cached_plan,
                effective_max_loop_wall_seconds(stack_config),
                max_iterations_for_agent_surface(
                    stack_config,
                    mode=cached_plan.request_context.mode,
                    agent_surface=cached_plan.request_context.agent_surface,
                ),
            )
    return cached_plan


def _resume_after_approval(  # noqa: PLR0913 - the turn's fixed inputs, passed by name
    ask: ApprovalAsk,
    approval_resolution: ApprovalResolution,
    chat_response: Any,
    *,
    app_refused: bool,
    wait_seconds: float,
    initialized: bool,
    message_id: Any,
    params: Any,
    brain_container: BrainContainer,
    logger: logging.Logger,
    write_message: Callable[[dict[str, Any]], None],
    read_message: Callable[[], dict[str, Any]],
    approval_response_reader: Callable[[float], dict[str, Any]] | None,
    approval_response_waiter_factory: ResponseWaiterFactory | None,
    approval_timeout_seconds: float,
    stream_notifications: bool,
    cancel_handle: TurnCancellationHandle | None,
    canonical_seq_state: dict[str, int],
    request_id: str,
    trace_id: str,
    session_id: str | None,
) -> tuple[Any, ProcessOutcome | None]:
    """Resume the turn with the approved plan; return the next response or an ending outcome."""
    import sidecar.runtime.request_dispatch as _rd_hub
    import sidecar.runtime.request_dispatch_chat as _rdc
    from sidecar.ai.routing.mutation_run_settlement import discard_approval_mutations

    approval_plan = ask.plan
    try:
        cached_plan = _approved_plan_for_resume(
            ask, approval_resolution, app_refused=app_refused, wait_seconds=wait_seconds,
            brain_container=brain_container, request_id=request_id, trace_id=trace_id,
            session_id=session_id,
        )
        chat_response = _rd_hub._build_chat_response(
            message_id=message_id,
            params=params,
            approvals_pre_granted=True,
            brain_container=brain_container,
            stream_notifications=stream_notifications,
            write_message=write_message,
            read_message=read_message,
            canonical_seq_state=canonical_seq_state,
            approval_response_reader=approval_response_reader,
            approval_response_waiter_factory=approval_response_waiter_factory,
            approval_timeout_seconds=approval_timeout_seconds,
            cancel_handle=cancel_handle,
            approval_plan=cached_plan,
            canonical_session_messages=(
                params.get("canonical_session_messages")
                if isinstance(params, dict)
                else None
            ),
            session_title=(
                str(params.get("session_title") or "").strip()
                if isinstance(params, dict)
                else ""
            ),
        )
    except ToolLoopSuspended as error:
        return chat_response, _rdc._pause_outcome_or_failure(
            initialized=initialized, message_id=message_id, params=params,
            error=error, logger=logger,
        )
    except ChatRequestError as error:
        discard_approval_mutations(approval_plan, config=brain_container.stack.config)
        return chat_response, chat_error_outcome(
            initialized=initialized,
            message_id=message_id,
            error=error,
            error_response=error_response,
            chat_error_notification=chat_error_notification,
        )
    except InnerRetryableTurnError as error:
        discard_approval_mutations(approval_plan, config=brain_container.stack.config)
        terminal_outcome = _post_approval_retryable_terminal_outcome(
            initialized=initialized,
            message_id=message_id,
            request_id=request_id,
            error=error,
        )
        if terminal_outcome is not None:
            return chat_response, terminal_outcome
        return chat_response, _rd_hub._chat_unexpected_failure_outcome(
            initialized=initialized,
            message_id=message_id,
            params=params,
            message="chat.send failed after tool approval",
            logger=logger,
        )
    except Exception:  # noqa: BLE001
        discard_approval_mutations(approval_plan, config=brain_container.stack.config)
        return chat_response, _rd_hub._chat_unexpected_failure_outcome(
            initialized=initialized,
            message_id=message_id,
            params=params,
            message="chat.send failed after tool approval",
            logger=logger,
        )
    return chat_response, None
