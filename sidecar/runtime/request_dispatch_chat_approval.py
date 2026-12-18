"""Asking for one tool approval in a chat.send turn, split out of ``request_dispatch_chat``.

The approval loop (``request_dispatch_chat._run_approval_rounds``) runs these steps of
one round in order: read the ask (``_approval_ask``), park its plan
(``_cache_approval_plan``), announce the wait, wait for the decision (with the runtime
pause hand-off), resolve it, and announce the resolution. What happens after the
decision -- ending the turn or resuming it -- lives in ``request_dispatch_chat_decision``.

Patch targets stay where tests set them. Names on the ``sidecar.runtime.request_dispatch``
hub are read late through ``_rd_hub``; names on ``sidecar.runtime.request_dispatch_chat``
(``monotonic``, ``current_live_run_mode_state``, ``_effective_approval_wait_timeout``
and their siblings) are read late through ``_rdc``. Both imports are function-local:
``request_dispatch_chat`` imports this module at load time.
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any, Callable, NamedTuple

from sidecar.ai.error_codes import CMP_RESOURCE_EXCEEDED
from sidecar.ai.routing.loop_events import (
    ApprovalRequestedEvent,
    ApprovalResolvedEvent,
    PhaseCompletedEvent,
    PhaseStartedEvent,
)
from sidecar.ai.routing.tool_resource_deferral import ToolLoopSuspended
from sidecar.runtime.approval import APP_REFUSED_DECISION, ApprovalResolution
from sidecar.runtime.approval_plan import ApprovalPlanCacheCapacityError
from sidecar.runtime.approval_plan_cache import APPROVAL_PLAN_TTL_GRACE_SECONDS
from sidecar.runtime.chat import ChatRequestError, chat_error_notification
from sidecar.runtime.multiplexer import TurnCancellationHandle
from sidecar.runtime.outcomes import ProcessOutcome, chat_error_outcome
from sidecar.runtime.request_dispatch_chat_support import (
    _emit_canonical_notification,
    _emit_phase_notification,
    _normalize_approval_resolution,
)
from sidecar.runtime.rpc import error_response

if TYPE_CHECKING:
    from sidecar.ai.container import BrainContainer

ResponseWaiterFactory = Callable[
    [int, TurnCancellationHandle | None],
    Callable[[float], dict[str, Any]],
]


class ApprovalAsk(NamedTuple):
    """What one approval round asks about: the pending call and its wait window."""

    plan: Any
    wait_timeout: float
    call_id: str
    tool_name: str | None
    summary: str
    phase_id: str


class ApprovalWait(NamedTuple):
    """How the wait for a decision ended: the raw answer, or an outcome ending the turn."""

    raw_resolution: Any
    wait_seconds: float
    outcome: ProcessOutcome | None


def _approval_ask(
    chat_response: Any, *, request_id: str, approval_timeout_seconds: float,
) -> ApprovalAsk:
    """Read the pending approval request and decide how long to wait for its answer."""
    import sidecar.runtime.request_dispatch_chat as _rdc

    approval_plan = chat_response.approval_plan
    approval_wait_timeout = _rdc._effective_approval_wait_timeout(
        approval_plan,
        configured_timeout_seconds=approval_timeout_seconds,
    )
    call_id = str(chat_response.approval_request.get("tool_call_id") or "").strip()
    approval_tool_name = (
        str(chat_response.approval_request.get("tool_name") or "").strip() or None
    )
    approval_summary = str(chat_response.approval_request.get("reason") or "").strip()
    approval_phase_id = f"phase_approval_wait_{request_id}_{call_id or 'pending'}"
    return ApprovalAsk(
        plan=approval_plan,
        wait_timeout=approval_wait_timeout,
        call_id=call_id,
        tool_name=approval_tool_name,
        summary=approval_summary,
        phase_id=approval_phase_id,
    )


_CACHE_TTL_GRACE_SECONDS = APPROVAL_PLAN_TTL_GRACE_SECONDS


def _cache_approval_plan(  # noqa: PLR0913 - the turn's fixed inputs, passed by name
    ask: ApprovalAsk,
    *,
    initialized: bool,
    message_id: Any,
    brain_container: BrainContainer,
    logger: logging.Logger,
    request_id: str,
    trace_id: str,
    session_id: str | None,
) -> ProcessOutcome | None:
    """Park the approval plan for the wait; refuse the turn if it exceeds the cache."""
    import sidecar.runtime.request_dispatch as _rd_hub
    import sidecar.runtime.request_dispatch_chat as _rdc
    from sidecar.ai.routing.mutation_run_settlement import discard_approval_mutations

    approval_plan = ask.plan
    if approval_plan is None or not ask.call_id or ask.wait_timeout <= 0:
        return None
    try:
        _rd_hub._APPROVAL_PLAN_CACHE.put(
            approval_plan,
            ttl_seconds=ask.wait_timeout + _CACHE_TTL_GRACE_SECONDS,
            on_discard=lambda plan=approval_plan: discard_approval_mutations(
                plan, config=brain_container.stack.config),
        )
    except ApprovalPlanCacheCapacityError as cache_error:
        discard_approval_mutations(approval_plan, config=brain_container.stack.config)
        _rd_hub.log_event(
            logger,
            logging.ERROR,
            component="runtime.request_dispatch",
            event="runtime.approval_plan_cache.capacity_rejected",
            message="Approval plan exceeded the bounded in-memory cache.",
            status="rejected",
            data={
                "size_bytes": cache_error.size_bytes,
                "limit_bytes": cache_error.limit_bytes,
            },
            request_id=request_id,
            session_id=session_id,
        )
        chat_error = ChatRequestError(
            request_id=request_id,
            trace_id=trace_id,
            session_id=session_id,
            code=CMP_RESOURCE_EXCEEDED,
            message="Approval context exceeded the sidecar memory limit.",
            rpc_code=_rdc.INTERNAL_ERROR_CODE,
            retryable=False,
        )
        return chat_error_outcome(
            initialized=initialized,
            message_id=message_id,
            error=chat_error,
            error_response=error_response,
            chat_error_notification=chat_error_notification,
        )
    return None


def _approval_plan_hash(approval_plan: Any) -> str | None:
    """The plan hash the canonical approval events carry, or None without a plan."""
    return (
        str(getattr(approval_plan, "approval_plan_hash", "") or "").strip()
        if approval_plan is not None
        else None
    )


def _emit_approval_wait_started(  # noqa: PLR0913 - the turn's fixed inputs, passed by name
    ask: ApprovalAsk,
    *,
    approval_round: int,
    write_message: Callable[[dict[str, Any]], None],
    phase_events_enabled: bool,
    canonical_seq_state: dict[str, int],
    request_id: str,
    trace_id: str,
    session_id: str | None,
) -> None:
    """Announce the approval wait: the phase start, then the canonical approval request."""
    _emit_phase_notification(
        enabled=phase_events_enabled,
        writer=write_message,
        event=PhaseStartedEvent(
            phase_id=ask.phase_id,
            phase_kind="approval_wait",
            iteration=approval_round - 1,
            tool_call_id=ask.call_id or None,
            tool_name=ask.tool_name,
            summary=ask.summary or "Waiting for approval",
        ),
        request_id=request_id,
        trace_id=trace_id,
        session_id=session_id,
        canonical_seq_state=canonical_seq_state,
    )
    _emit_canonical_notification(
        writer=write_message,
        event=ApprovalRequestedEvent(
            call_id=ask.call_id,
            tool_name=ask.tool_name,
            summary=ask.summary or "Waiting for approval",
            approval_plan_hash=_approval_plan_hash(ask.plan),
        ),
        request_id=request_id,
        trace_id=trace_id,
        session_id=session_id,
        canonical_seq_state=canonical_seq_state,
    )


def _wait_for_approval_decision(  # noqa: PLR0913 - the turn's fixed inputs, passed by name
    ask: ApprovalAsk,
    chat_response: Any,
    *,
    initialized: bool,
    message_id: Any,
    params: Any,
    brain_container: BrainContainer,
    logger: logging.Logger,
    write_message: Callable[[dict[str, Any]], None],
    read_message: Callable[[], dict[str, Any]],
    approval_response_reader: Callable[[float], dict[str, Any]] | None,
    approval_response_waiter_factory: ResponseWaiterFactory | None,
    cancel_handle: TurnCancellationHandle | None,
    request_id: str,
) -> ApprovalWait:
    """Send the approval request and block until a decision, a runtime pause or an error."""
    import sidecar.runtime.request_dispatch as _rd_hub
    import sidecar.runtime.request_dispatch_chat as _rdc
    from sidecar.ai.routing.mutation_run_settlement import discard_approval_mutations

    approval_plan = ask.plan
    call_id = ask.call_id
    read_approval_response = approval_response_reader or (lambda _timeout: read_message())
    from sidecar.runtime.decision_checkpoint import (
        prepare_approval_decision,
    )

    decision_snapshot = (
        prepare_approval_decision(approval_plan, config=brain_container.stack.config)
        if callable(approval_response_waiter_factory) else None
    )
    decision_request = dict(chat_response.approval_request)
    if decision_snapshot is not None:
        decision_request["runtime_decision"] = decision_snapshot.decision()

    def _extra_approval_wait_seconds(
        initial_timeout: float = ask.wait_timeout,
        cached_plan: Any = approval_plan,
        cached_call_id: str = call_id,
    ) -> float:
        live_run_mode = _rdc.current_live_run_mode_state()
        if (
            initial_timeout >= _rdc.UNATTENDED_PAUSE_APPROVAL_TIMEOUT_SECONDS
            or live_run_mode is None
            or not live_run_mode.is_paused_unattended()
        ):
            return 0.0
        if cached_plan is not None and cached_call_id:
            cache = _rd_hub._APPROVAL_PLAN_CACHE
            renew = getattr(cache, "renew", None)
            if callable(renew):
                if not renew(
                    request_id,
                    cached_call_id,
                    ttl_seconds=_rdc.UNATTENDED_PAUSE_APPROVAL_TIMEOUT_SECONDS,
                ):
                    return 0.0
            else:
                cache.put(
                    cached_plan,
                    ttl_seconds=_rdc.UNATTENDED_PAUSE_APPROVAL_TIMEOUT_SECONDS,
                    on_discard=lambda plan=cached_plan: discard_approval_mutations(
                        plan, config=brain_container.stack.config),
                )
        return _rdc.UNATTENDED_PAUSE_APPROVAL_TIMEOUT_SECONDS - initial_timeout

    approval_wait_started_at = _rdc.monotonic()
    try:
        raw_approval_resolution = _rd_hub.request_tool_approval(
            decision_request,
            write_message=write_message,
            read_message=read_approval_response,
            response_reader_factory=approval_response_waiter_factory,
            timeout_seconds=ask.wait_timeout,
            logger=logger,
            extra_wait_seconds=_extra_approval_wait_seconds,
            cancel_handle=cancel_handle,
        )
    except Exception:
        discarded = (_rd_hub._APPROVAL_PLAN_CACHE.evict(request_id, call_id)
                     if call_id else None)
        if discarded is None:
            discard_approval_mutations(approval_plan, config=brain_container.stack.config)
        raise
    finally:
        approval_wait_seconds = max(0.0, _rdc.monotonic() - approval_wait_started_at)
    outcome = None
    if (isinstance(raw_approval_resolution, ApprovalResolution)
            and raw_approval_resolution.status.startswith("runtime_pause")):
        outcome = _suspend_at_decision_checkpoint(
            ask, raw_approval_resolution, decision_snapshot,
            initialized=initialized, message_id=message_id, params=params,
            brain_container=brain_container, logger=logger, write_message=write_message,
            approval_response_waiter_factory=approval_response_waiter_factory,
            cancel_handle=cancel_handle, request_id=request_id,
        )
    return ApprovalWait(raw_approval_resolution, approval_wait_seconds, outcome)


def _suspend_at_decision_checkpoint(  # noqa: PLR0913 - the turn's fixed inputs, passed by name
    ask: ApprovalAsk,
    raw_approval_resolution: ApprovalResolution,
    decision_snapshot: Any,
    *,
    initialized: bool,
    message_id: Any,
    params: Any,
    brain_container: BrainContainer,
    logger: logging.Logger,
    write_message: Callable[[dict[str, Any]], None],
    approval_response_waiter_factory: ResponseWaiterFactory | None,
    cancel_handle: TurnCancellationHandle | None,
    request_id: str,
) -> ProcessOutcome | None:
    """Hand a runtime-paused approval to its decision checkpoint; the pause ends the turn."""
    import sidecar.runtime.request_dispatch as _rd_hub
    import sidecar.runtime.request_dispatch_chat as _rdc
    from sidecar.ai.routing.mutation_run_settlement import discard_approval_mutations

    _rd_hub._APPROVAL_PLAN_CACHE.take_for_handoff(request_id, ask.call_id)
    try:
        if decision_snapshot is None:
            raise ValueError("decision_snapshot_unavailable")
        decision_snapshot.suspend(
            raw_approval_resolution.runtime_decision_pause,
            write_message=write_message,
            response_reader_factory=approval_response_waiter_factory,
            cancel_handle=cancel_handle,
        )
    except ToolLoopSuspended as error:
        return _rdc._pause_outcome_or_failure(
            initialized=initialized, message_id=message_id, params=params,
            error=error, logger=logger,
        )
    except Exception:  # noqa: BLE001 - invalidated consent cannot become denial.
        discard_approval_mutations(ask.plan, config=brain_container.stack.config)
        return _rd_hub._chat_unexpected_failure_outcome(
            initialized=initialized, message_id=message_id, params=params,
            message="Decision checkpoint publication failed", logger=logger,
        )
    return None


def _resolve_approval(
    raw_approval_resolution: Any, *, tool_name: str | None,
) -> tuple[ApprovalResolution, bool]:
    """Normalize the decision, settle the live run mode, and say whether the app refused."""
    import sidecar.runtime.request_dispatch_chat as _rdc

    approval_resolution = _normalize_approval_resolution(raw_approval_resolution)
    app_refused = approval_resolution.decision == APP_REFUSED_DECISION  # nobody answered
    if not app_refused and approval_resolution.status in {
        "approved",
        "approved_auto",
        "accepted",
        "denied",
        "rejected",
    }:
        live_run_mode = _rdc.current_live_run_mode_state()
        if live_run_mode is not None:
            approval_mode, read_only = live_run_mode.snapshot()
            live_run_mode.update(
                approval_mode=approval_mode,
                read_only=read_only,
                paused_unattended=False,
            )
            if approval_resolution.approved:
                live_run_mode.reset_auto_approvals()
    if (
        tool_name != "exit_plan_mode"
        and approval_resolution.decision in {"approved_auto", "accepted", "rejected"}
    ):
        approval_resolution = ApprovalResolution(
            approved=False,
            status="malformed",
        )
    return approval_resolution, app_refused


def _emit_approval_resolved(  # noqa: PLR0913 - the turn's fixed inputs, passed by name
    ask: ApprovalAsk,
    approval_resolution: ApprovalResolution,
    *,
    approval_round: int,
    write_message: Callable[[dict[str, Any]], None],
    phase_events_enabled: bool,
    canonical_seq_state: dict[str, int],
    request_id: str,
    trace_id: str,
    session_id: str | None,
) -> None:
    """Announce the decision: the phase completion, then the canonical approval resolution."""
    _emit_phase_notification(
        enabled=phase_events_enabled,
        writer=write_message,
        event=PhaseCompletedEvent(
            phase_id=ask.phase_id,
            phase_kind="approval_wait",
            iteration=approval_round - 1,
            tool_call_id=ask.call_id or None,
            tool_name=ask.tool_name,
            summary="Approval resolved",
        ),
        request_id=request_id,
        trace_id=trace_id,
        session_id=session_id,
        canonical_seq_state=canonical_seq_state,
    )
    _emit_canonical_notification(
        writer=write_message,
        event=ApprovalResolvedEvent(
            call_id=ask.call_id,
            approved=approval_resolution.approved,
            status=approval_resolution.status,
            tool_name=ask.tool_name,
            approval_plan_hash=_approval_plan_hash(ask.plan),
        ),
        request_id=request_id,
        trace_id=trace_id,
        session_id=session_id,
        canonical_seq_state=canonical_seq_state,
    )
