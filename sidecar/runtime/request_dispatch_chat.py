"""The chat.send request path for the request-dispatch runtime hub.

Owns ``process_chat_send_request`` -- the full chat.send orchestration: accept-version
+ semantic validation, workspace-root preflight, the
pre-approval build, the interactive approval round-trip, and the approved resume.
``process_chat_send_request`` reads as those phases in order; the steps of one approval
round live in ``request_dispatch_chat_approval`` (ask and wait) and
``request_dispatch_chat_decision`` (end the turn or resume it), which read this
module's patchable names (``monotonic``, ``current_live_run_mode_state``,
``_effective_approval_wait_timeout``, ``_credit_approval_wait``) late as ``_rdc``.

Import direction is strictly one-way: this module imports the non-patched helpers it
needs from ``request_dispatch_chat_support`` and is imported/re-exported by the
``request_dispatch`` hub. It never imports the hub at module level (only
function-local, late-bound as ``_rd_hub``) to avoid a circular import. Patch targets
that tests set on the ``sidecar.runtime.request_dispatch`` module object
(``build_chat_send_response``, ``request_tool_approval``, ``_build_chat_response``,
``_chat_unexpected_failure_outcome``, ``is_feature_flag_enabled``, ``policy_for_mode``,
``log_event``, ``_APPROVAL_PLAN_CACHE``) are resolved late
through ``_rd_hub`` so the monkeypatch surface stays intact.
"""

from __future__ import annotations

import logging
from copy import copy
from dataclasses import replace
from functools import wraps
from time import monotonic, perf_counter
from typing import Any, Callable

from sidecar.ai.container import BrainContainer
from sidecar.ai.error_codes import (
    CMP_CFG_WORKSPACE_MISSING,
    CMP_CHAT_STREAM_FAILED,
    CMP_PROTO_VERSION_MISMATCH,
)
from sidecar.ai.routing.iteration_limits import (
    UNLIMITED_LOCAL_SEGMENT_ITERATIONS,
    effective_max_tools_per_turn,
)
from sidecar.ai.routing.plan_mode_transition import context_with_plan_decision
from sidecar.ai.routing.route_policy_runtime import with_request_safety
from sidecar.ai.routing.tool_resource_deferral import ToolLoopSuspended
from sidecar.protocol import CHAT_SEND_METHOD
from sidecar.runtime.approval import ApprovalResolution
from sidecar.runtime.chat import (
    ChatRequestError,
    chat_error_notification,
    request_id_from_params,
    session_id_from_params,
    trace_id_from_params,
)
from sidecar.runtime.chat_tool_observations import (
    chat_result_with_tool_observations,
)
from sidecar.runtime.diagnostics import diagnostics_context
from sidecar.runtime.multiplexer import TurnCancellationHandle
from sidecar.runtime.outcomes import (
    ProcessOutcome,
    chat_error_outcome,
    continuation_paused_outcome,
)
from sidecar.runtime.request_dispatch_chat_approval import (
    ResponseWaiterFactory,
    _approval_ask,
    _cache_approval_plan,
    _emit_approval_resolved,
    _emit_approval_wait_started,
    _resolve_approval,
    _wait_for_approval_decision,
)
from sidecar.runtime.request_dispatch_chat_decision import (
    _approval_terminal_outcome,
    _resume_after_approval,
)
from sidecar.runtime.request_dispatch_chat_support import (
    _request_tool_preference_set,
    _validate_chat_send_semantics,
    _workspace_required_tool_names,
    _workspace_root_configured,
)
from sidecar.runtime.rpc import error_response, result_response, validate_accept_version
from sidecar.runtime.turn_state import (
    TERMINAL_SUBCODE_DENIED_POLICY_DANGEROUS_TOOL,
    TURN_STATE_CANCELLED,
    TURN_STATE_DENIED,
    build_turn_result,
    current_live_run_mode_state,
)


def _approval_unavailable_outcome(
    *, initialized: bool, message_id: Any, chat_response: Any, brain_container: Any,
    logger: logging.Logger, started_at: float,
) -> ProcessOutcome:
    """No approval channel means nobody can say yes: deny, never pre-grant."""
    import sidecar.runtime.request_dispatch as _rd_hub
    from sidecar.ai.routing.mutation_run_settlement import discard_approval_mutations

    discard_approval_mutations(chat_response.approval_plan, config=brain_container.stack.config)
    _rd_hub.log_event(
        logger,
        logging.WARNING,
        component="runtime.request_dispatch",
        event="sidecar.runtime.chat_send.approval_unavailable",
        message="A tool call needs approval but this chat.send has no approval channel.",
        status=TURN_STATE_DENIED,
        duration_ms=(perf_counter() - started_at) * 1000.0,
        data={
            "tool_name": str(chat_response.approval_request.get("tool_name") or "") or None,
            "terminal_subcode": TERMINAL_SUBCODE_DENIED_POLICY_DANGEROUS_TOOL,
        },
    )
    turn_result = chat_result_with_tool_observations(
        build_turn_result(
            request_id=chat_response.request_id,
            status=TURN_STATE_DENIED,
            terminal_subcode=TERMINAL_SUBCODE_DENIED_POLICY_DANGEROUS_TOOL,
        ),
        brain_container.stack,
        request_id=chat_response.request_id,
    )
    return ProcessOutcome(
        initialized=initialized,
        shutdown_requested=False,
        response=result_response(message_id, turn_result),
        notifications=list(chat_response.notifications),
    )


def _context_with_plan_approval(context: Any, resolution: ApprovalResolution) -> Any:
    return replace(
        context_with_plan_decision(context, resolution.decision, resolution.feedback),
        edited_plan=resolution.edited_plan,
    )


INVALID_PARAMS_CODE = -32602
INTERNAL_ERROR_CODE = -32000
CHAT_STREAM_FAILED = CMP_CHAT_STREAM_FAILED
PROTOCOL_VERSION_MISMATCH = CMP_PROTO_VERSION_MISMATCH
# Default-arg value for ``approval_timeout_seconds`` below. Defined here (not routed
# through ``_rd_hub``) because a parameter default is evaluated at import time and
# cannot use the function-local hub import; it mirrors the hub's own literal (and
# server.py's independent copy) and is never a monkeypatch target, so binding it at
# module load is byte-identical.
TOOL_APPROVAL_TIMEOUT_SECONDS = 600.0
UNATTENDED_PAUSE_APPROVAL_TIMEOUT_SECONDS = 4 * 60 * 60.0


def _pause_outcome_or_failure(
    *, initialized: bool, message_id: Any, params: Any,
    error: ToolLoopSuspended, logger: logging.Logger,
) -> ProcessOutcome:
    import sidecar.runtime.request_dispatch as hub

    try:
        return continuation_paused_outcome(
            initialized=initialized, message_id=message_id, params=params,
            error=error,
        )
    except ValueError:
        return hub._chat_unexpected_failure_outcome(
            initialized=initialized, message_id=message_id, params=params,
            message="chat.send rejected an invalid continuation suspension", logger=logger,
        )


def _effective_approval_wait_timeout(
    approval_plan: Any,
    *,
    configured_timeout_seconds: float,
) -> float:
    """Return the human-interaction window, independent of model work time."""

    del approval_plan
    live_run_mode = current_live_run_mode_state()
    if live_run_mode is not None and live_run_mode.is_paused_unattended():
        return UNATTENDED_PAUSE_APPROVAL_TIMEOUT_SECONDS
    return max(0.0, float(configured_timeout_seconds))


def _credit_approval_wait(plan: Any, wait_seconds: float) -> Any:
    """Return *plan* with one approval round credited back to its deadline."""

    deadline = getattr(plan, "wall_clock_deadline", None)
    if deadline is None:
        return plan
    try:
        credited_deadline = float(deadline) + max(0.0, float(wait_seconds))
    except (TypeError, ValueError, OverflowError):
        return plan
    try:
        return replace(plan, wall_clock_deadline=credited_deadline)
    except TypeError:
        try:
            copied_plan = copy(plan)
            copied_plan.wall_clock_deadline = credited_deadline
        except (AttributeError, TypeError):
            return plan
        return copied_plan


_PLAN_BUILD_DECISIONS = frozenset({"approved", "approved_auto"})


def _fresh_build_budget(plan: Any, max_loop_wall_seconds: float, task_cap: int) -> Any:
    """Give an approved plan's build a full working-time and step budget.

    "Build it" is a fresh user decision: the build continues inside the same
    request, so without this the planning time (TR-004) and planning steps
    (TR-013) were charged against the build. The build leg's remaining steps
    become at least the task cap; the loop's speed scaler then works from that
    budget. Iteration numbering (``completed_iterations``) is untouched. Never
    shortens an existing deadline or step budget.
    """
    updates: dict[str, Any] = {}
    deadline = getattr(plan, "wall_clock_deadline", None)
    if deadline is not None:
        try:
            wall_seconds = float(max_loop_wall_seconds)
            if wall_seconds <= 0.0:
                updates["wall_clock_deadline"] = None
            else:
                fresh = monotonic() + wall_seconds
                updates["wall_clock_deadline"] = max(float(deadline), fresh)
        except (TypeError, ValueError, OverflowError):
            pass
    remaining = int(getattr(plan, "remaining_iterations", 0) or 0)
    # Completed plus remaining steps stay inside one execution segment, which the
    # continuation checkpoint enforces; an unlimited (row 261) cap would overshoot it.
    completed = max(int(getattr(plan, "completed_iterations", 0) or 0), 0)
    target = min(task_cap, max(UNLIMITED_LOCAL_SEGMENT_ITERATIONS - completed, 0))
    if remaining < target:
        updates["remaining_iterations"] = target
    return replace(plan, **updates) if updates else plan


def _with_stack_generation_lease(func: Callable[..., ProcessOutcome]) -> Callable[..., ProcessOutcome]:
    @wraps(func)
    def wrapped(*args: Any, **kwargs: Any) -> ProcessOutcome:
        brain_container = kwargs.get("brain_container")
        lease = getattr(brain_container, "stack_lease", None)
        if not callable(lease):
            return func(*args, **kwargs)
        with lease():
            return func(*args, **kwargs)

    return wrapped


def _with_request_bindings(func: Callable[..., ProcessOutcome]) -> Callable[..., ProcessOutcome]:
    """Route token and model profile binders, loaded on the first request: off the startup graph."""

    @wraps(func)
    def wrapped(*args: Any, **kwargs: Any) -> ProcessOutcome:
        from sidecar.ai.engines.request_model_profile import with_model_profile as bind_profile
        from sidecar.ai.engines.request_route import with_route_token
        return with_route_token(bind_profile(func))(*args, **kwargs)

    return wrapped


def _version_refusal(
    *, message_id: Any, params: Any, initialized: bool,
    request_id: str, trace_id: str, session_id: str | None,
) -> ProcessOutcome | None:
    """Refuse a request whose accept_version this sidecar's api_version cannot serve."""
    version_error = validate_accept_version(
        method=CHAT_SEND_METHOD,
        message_id=message_id,
        params=params,
        invalid_params_code=INVALID_PARAMS_CODE,
        version_mismatch_code=PROTOCOL_VERSION_MISMATCH,
    )
    if version_error is None:
        return None
    mismatch_error = ChatRequestError(
        request_id=request_id,
        trace_id=trace_id,
        session_id=session_id,
        code=PROTOCOL_VERSION_MISMATCH,
        message="chat.send accept_version is incompatible with sidecar api_version",
        rpc_code=INVALID_PARAMS_CODE,
        retryable=False,
    )
    return ProcessOutcome(
        initialized=initialized,
        shutdown_requested=False,
        response=version_error,
        notifications=[chat_error_notification(mismatch_error)],
    )


def _semantic_refusal(
    *, message_id: Any, params: Any, initialized: bool, brain_container: BrainContainer,
) -> ProcessOutcome | None:
    """Refuse a request whose fields fail chat.send's semantic validation."""
    semantic_error = _validate_chat_send_semantics(
        params=params,
        message_id=message_id,
        session_messages_enabled=(
            getattr(brain_container, "chat_workspace_session_messages", False) is True
        ),
        session_handoff_enabled=(
            getattr(brain_container, "chat_workspace_session_handoff", False) is True
        ),
    )
    if semantic_error is None:
        return None
    return chat_error_outcome(
        initialized=initialized,
        message_id=message_id,
        error=semantic_error,
        error_response=error_response,
        chat_error_notification=chat_error_notification,
    )


def _workspace_root_refusal(
    *, message_id: Any, params: Any, initialized: bool, brain_container: BrainContainer,
    logger: logging.Logger, request_id: str, trace_id: str, session_id: str | None,
) -> ProcessOutcome | None:
    """Refuse a request that narrowed tools to workspace-only ones with no root; log a degrade."""
    import sidecar.runtime.request_dispatch as _rd_hub

    # Preflight for tools_workspace_root.
    #
    # Tools that require a workspace root are ALREADY dropped from the model's tool
    # list when no root is configured (sidecar/ai/tools/assembly.py), so a turn with
    # tools enabled but no root degrades gracefully on its own -- the model answers
    # without those tools. We therefore do NOT hard-fail the common case (default
    # config, no root yet); a fresh "Skip setup" first message must still get an
    # answer, not a config error. The only case worth failing fast is when the
    # request EXPLICITLY narrowed tooling (tool_preferences.enabled_tools) to a set
    # that is entirely workspace-requiring: degrading would then leave the model none
    # of the tools the user asked for, so a clear "set a workspace root" card (the
    # CMP-CFG setup recovery class) beats a silently tool-less answer.
    config = brain_container.stack.config
    from sidecar.ai.mode_policy import normalize_mode

    raw_mode = params.get("mode") if isinstance(params, dict) else None
    default_mode = getattr(config, "default_mode", None) or "assist"
    mode = normalize_mode(raw_mode if isinstance(raw_mode, str) else None, default=default_mode)
    policy = _rd_hub.policy_for_mode(mode)
    tools_enabled = getattr(config, "tools_enabled", True)
    if isinstance(tools_enabled, str):
        tools_enabled = tools_enabled.strip().lower() in {"true", "1", "yes"}
    else:
        tools_enabled = bool(tools_enabled)

    if policy.allow_tools and tools_enabled and not _workspace_root_configured(config):
        tool_preferences = params.get("tool_preferences")
        requested_tools = _request_tool_preference_set(tool_preferences, "enabled_tools")
        # Only the explicit-allowlist case can hard-fail, so the hard-fail check itself
        # short-circuits (and skips the catalog build) on the common degrade path where
        # no tools were named.
        if requested_tools and requested_tools <= _workspace_required_tool_names(
            config=config, mode=mode
        ):
            workspace_error = ChatRequestError(
                request_id=request_id,
                trace_id=trace_id,
                session_id=session_id,
                code=CMP_CFG_WORKSPACE_MISSING,
                message=(
                    "Every enabled tool requires a workspace root, but none is "
                    "configured. Set a workspace root in Settings, then try again."
                ),
                rpc_code=INVALID_PARAMS_CODE,
                retryable=False,
            )
            return chat_error_outcome(
                initialized=initialized,
                message_id=message_id,
                error=workspace_error,
                error_response=error_response,
                chat_error_notification=chat_error_notification,
            )

        # Legibility signal for the graceful degrade (NOT an error). The contract
        # assembly silently drops every workspace-requiring tool from the model's list
        # (sidecar/ai/tools/assembly.py -> WORKSPACE_REQUIRED_REASON), so file/terminal
        # tools just do nothing this turn with no trace of why. Name the dropped tools
        # -- mode policy, config flags, and the request's enabled/disabled prefs applied,
        # i.e. exactly what the assembly drops -- and emit a structured, informational
        # telemetry event so an automation driver or a user reading the Activity Log can
        # tell WHY. Building the catalog here is cheap (the tool manifest is cached) and
        # only runs while no root is configured. The paired user-facing remediation is
        # the composer workspace-degrade signal (set a workspace root in Settings); this
        # is the diagnostic record, so there is deliberately no extra inline notice and
        # no CMP code.
        dropped_workspace_tools = _workspace_required_tool_names(
            config=config, mode=mode, tool_preferences=tool_preferences
        )
        if dropped_workspace_tools:
            _rd_hub.log_event(
                logger,
                logging.WARNING,
                component="runtime.request_dispatch",
                event="sidecar.runtime.tools.workspace_degraded",
                message=(
                    "Workspace-requiring tools dropped this turn because no workspace "
                    "root is configured; answering without them."
                ),
                status="degraded",
                trace_id=trace_id,
                request_id=request_id,
                session_id=session_id,
                data={
                    "dropped_count": len(dropped_workspace_tools),
                    "dropped_tools": sorted(dropped_workspace_tools),
                    "reason": "no workspace root configured",
                },
            )
    return None


def _missing_id_refusal(
    *, message_id: Any, initialized: bool, interactive_approval: bool, logger: logging.Logger,
    request_id: str, trace_id: str, session_id: str | None,
) -> ProcessOutcome | None:
    """Ignore a chat.send that has no id: log it and send no response."""
    import sidecar.runtime.request_dispatch as _rd_hub

    if message_id is not None:
        return None
    _rd_hub.log_event(
        logger,
        logging.WARNING,
        component="runtime.request_dispatch",
        event="sidecar.runtime.chat_send.ignored",
        message="chat.send ignored because id is missing",
        status="invalid",
        data={"interactive_approval": interactive_approval},
        trace_id=trace_id,
        request_id=request_id,
        session_id=session_id,
    )
    return ProcessOutcome(
        initialized=initialized,
        shutdown_requested=False,
        response=None,
        notifications=[],
    )


def _cancelled_before_start_refusal(
    *, message_id: Any, initialized: bool, request_id: str,
    cancel_handle: TurnCancellationHandle | None,
) -> ProcessOutcome | None:
    """End a turn that was cancelled before it started, without building anything."""
    if cancel_handle is None or not cancel_handle.cancelled:
        return None
    return ProcessOutcome(
        initialized=initialized,
        shutdown_requested=False,
        response=result_response(
            message_id,
            build_turn_result(
                request_id=request_id,
                status=TURN_STATE_CANCELLED,
                terminal_subcode=getattr(cancel_handle, "reason", None),
            ),
        ),
        notifications=[],
    )


def _build_first_response(
    *,
    message_id: Any,
    params: Any,
    initialized: bool,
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
) -> tuple[Any, ProcessOutcome | None]:
    """Build the turn's first leg with no approval pre-granted; a failure becomes the outcome."""
    import sidecar.runtime.request_dispatch as _rd_hub

    try:
        chat_response = _rd_hub._build_chat_response(
            message_id=message_id,
            params=params,
            # INVARIANT (W4.2, 2026-06-10): the FIRST pass always runs with
            # approvals_pre_granted=False -- side-effecting tools detour
            # through ApprovalPlanCache and the approval/resume round-trip
            # (approvals_pre_granted=True only on the approved resume);
            # read-only tools run inline as approvalState 'auto'. A
            # non-interactive send has no channel to ask, so a gated call
            # ends the turn denied; it is never pre-granted.
            approvals_pre_granted=False,
            brain_container=brain_container,
            stream_notifications=stream_notifications,
            write_message=write_message,
            read_message=read_message,
            canonical_seq_state=canonical_seq_state,
            approval_response_reader=approval_response_reader,
            approval_response_waiter_factory=approval_response_waiter_factory,
            approval_timeout_seconds=approval_timeout_seconds,
            cancel_handle=cancel_handle,
            approval_plan=None,
            canonical_session_messages=(
                params.get("canonical_session_messages") if isinstance(params, dict) else None
            ),
            session_title=(
                str(params.get("session_title") or "").strip()
                if isinstance(params, dict)
                else ""
            ),
        )
    except ToolLoopSuspended as error:
        return None, _pause_outcome_or_failure(
            initialized=initialized, message_id=message_id, params=params,
            error=error, logger=logger,
        )
    except ChatRequestError as error:
        return None, chat_error_outcome(
            initialized=initialized,
            message_id=message_id,
            error=error,
            error_response=error_response,
            chat_error_notification=chat_error_notification,
        )
    except Exception:  # noqa: BLE001
        return None, _rd_hub._chat_unexpected_failure_outcome(
            initialized=initialized,
            message_id=message_id,
            params=params,
            message="chat.send failed while preparing response",
            logger=logger,
        )
    return chat_response, None


def _run_approval_rounds(
    *,
    chat_response: Any,
    interactive_approval: bool,
    message_id: Any,
    params: Any,
    initialized: bool,
    brain_container: BrainContainer,
    logger: logging.Logger,
    write_message: Callable[[dict[str, Any]], None],
    read_message: Callable[[], dict[str, Any]],
    approval_response_reader: Callable[[float], dict[str, Any]] | None,
    approval_response_waiter_factory: ResponseWaiterFactory | None,
    approval_timeout_seconds: float,
    stream_notifications: bool,
    cancel_handle: TurnCancellationHandle | None,
    request_id: str,
    trace_id: str,
    session_id: str | None,
    phase_events_enabled: bool,
    canonical_seq_state: dict[str, int],
    started_at: float,
) -> tuple[Any, ProcessOutcome | None]:
    """Ask for each approval the turn needs and resume after it.

    Returns the last response, or an outcome that ends the turn early.
    """
    # A turn can need MORE than one approval: the resumed leg may reach a
    # second tool that also requires one. This was an `if`, so the second
    # request was built, attached to the response, and then dropped on the
    # floor -- chat_resume.py returns status "awaiting_approval" for exactly
    # that case, and the dispatcher had already fallen past this block. The
    # turn then ended carrying a status nobody consumes. Looping keeps the
    # approval protocol where it already works instead of teaching Electron
    # a second way to be asked.
    #
    # Bounded by the turn's own tool budget rather than an invented
    # constant: one approval can only ever precede one tool call, so a turn
    # cannot legitimately need more approval rounds than it is allowed tool
    # calls. Exhausting the bound falls out of the loop into the existing
    # terminal, which reports the pending-approval stop honestly.
    approval_round = 0
    base_approval_rounds = max(
        effective_max_tools_per_turn(brain_container.stack.config), 1
    )
    while (
        interactive_approval
        and chat_response.approval_request is not None
        and approval_round
        < max(
            base_approval_rounds,
            int(getattr(getattr(chat_response, "approval_plan", None), "tool_call_limit", 0) or 0),
        )
    ):
        approval_round += 1
        ask = _approval_ask(
            chat_response, request_id=request_id,
            approval_timeout_seconds=approval_timeout_seconds,
        )
        refusal = _cache_approval_plan(
            ask, initialized=initialized, message_id=message_id,
            brain_container=brain_container, logger=logger, request_id=request_id,
            trace_id=trace_id, session_id=session_id,
        )
        if refusal is not None:
            return chat_response, refusal
        _emit_approval_wait_started(
            ask, approval_round=approval_round, write_message=write_message,
            phase_events_enabled=phase_events_enabled,
            canonical_seq_state=canonical_seq_state, request_id=request_id,
            trace_id=trace_id, session_id=session_id,
        )
        wait = _wait_for_approval_decision(
            ask, chat_response, initialized=initialized, message_id=message_id,
            params=params, brain_container=brain_container, logger=logger,
            write_message=write_message, read_message=read_message,
            approval_response_reader=approval_response_reader,
            approval_response_waiter_factory=approval_response_waiter_factory,
            cancel_handle=cancel_handle, request_id=request_id,
        )
        if wait.outcome is not None:
            return chat_response, wait.outcome
        approval_resolution, app_refused = _resolve_approval(
            wait.raw_resolution, tool_name=ask.tool_name,
        )
        _emit_approval_resolved(
            ask, approval_resolution, approval_round=approval_round,
            write_message=write_message, phase_events_enabled=phase_events_enabled,
            canonical_seq_state=canonical_seq_state, request_id=request_id,
            trace_id=trace_id, session_id=session_id,
        )
        if not approval_resolution.approved and not app_refused:
            return chat_response, _approval_terminal_outcome(
                ask, approval_resolution, chat_response=chat_response,
                initialized=initialized, message_id=message_id,
                brain_container=brain_container, logger=logger,
                started_at=started_at, request_id=request_id, trace_id=trace_id,
                session_id=session_id,
            )
        chat_response, outcome = _resume_after_approval(
            ask, approval_resolution, chat_response, app_refused=app_refused,
            wait_seconds=wait.wait_seconds, initialized=initialized,
            message_id=message_id, params=params, brain_container=brain_container,
            logger=logger, write_message=write_message, read_message=read_message,
            approval_response_reader=approval_response_reader,
            approval_response_waiter_factory=approval_response_waiter_factory,
            approval_timeout_seconds=approval_timeout_seconds,
            stream_notifications=stream_notifications, cancel_handle=cancel_handle,
            canonical_seq_state=canonical_seq_state, request_id=request_id,
            trace_id=trace_id, session_id=session_id,
        )
        if outcome is not None:
            return chat_response, outcome
    # JB-204: if the round budget ran out while another approval is still pending,
    # discard staged mutations and return a clean denied terminal instead of
    # falling through with an unasked awaiting_approval response.
    if interactive_approval and chat_response.approval_request is not None:
        return chat_response, _approval_unavailable_outcome(
            initialized=initialized, message_id=message_id, chat_response=chat_response,
            brain_container=brain_container, logger=logger, started_at=started_at,
        )
    return chat_response, None


def _completed_outcome(
    *, chat_response: Any, message_id: Any, initialized: bool, logger: logging.Logger,
    started_at: float,
) -> ProcessOutcome:
    """Log the finished chat.send and return its result with the turn's notifications."""
    import sidecar.runtime.request_dispatch as _rd_hub

    tool_notification_count = sum(
        1
        for item in chat_response.notifications
        if item.get("method") in {"tool.executing", "tool.result"}
    )
    _rd_hub.log_event(
        logger,
        logging.INFO,
        component="runtime.request_dispatch",
        event="sidecar.runtime.chat_send.complete",
        message="chat.send request completed",
        status=str(chat_response.result.get("status", "completed")),
        duration_ms=(perf_counter() - started_at) * 1000.0,
        data={
            "notification_count": len(chat_response.notifications),
            "tool_notification_count": tool_notification_count,
            "approval_requested": chat_response.approval_request is not None,
        },
    )
    return ProcessOutcome(
        initialized=initialized,
        shutdown_requested=False,
        response=result_response(message_id, chat_response.result),
        notifications=chat_response.notifications,
        post_settlement_callback=chat_response.post_settlement_callback,
    )


@_with_stack_generation_lease
@with_request_safety  # per-request safety_mode / auto_approve_streak_cap (owner D3)
@_with_request_bindings  # optional route_token (loopback gateway) and model_profile
def process_chat_send_request(
    *,
    message_id: Any,
    params: Any,
    initialized: bool,
    interactive_approval: bool,
    brain_container: BrainContainer,
    logger: logging.Logger,
    write_message: Callable[[dict[str, Any]], None],
    read_message: Callable[[], dict[str, Any]],
    approval_response_reader: Callable[[float], dict[str, Any]] | None = None,
    approval_response_waiter_factory: ResponseWaiterFactory | None = None,
    approval_timeout_seconds: float = TOOL_APPROVAL_TIMEOUT_SECONDS,
    stream_notifications: bool = False,
    cancel_handle: TurnCancellationHandle | None = None,
) -> ProcessOutcome:
    import sidecar.runtime.request_dispatch as _rd_hub

    request_id = request_id_from_params(params, message_id)
    trace_id = trace_id_from_params(params, message_id)
    session_id = session_id_from_params(params)
    started_at = perf_counter()
    phase_events_enabled = True
    canonical_seq_state = {"seq": 0}

    refusal = _version_refusal(
        message_id=message_id, params=params, initialized=initialized,
        request_id=request_id, trace_id=trace_id, session_id=session_id,
    )
    if refusal is not None:
        return refusal
    refusal = _semantic_refusal(
        message_id=message_id, params=params, initialized=initialized,
        brain_container=brain_container,
    )
    if refusal is not None:
        return refusal
    refusal = _workspace_root_refusal(
        message_id=message_id, params=params, initialized=initialized,
        brain_container=brain_container, logger=logger,
        request_id=request_id, trace_id=trace_id, session_id=session_id,
    )
    if refusal is not None:
        return refusal
    refusal = _missing_id_refusal(
        message_id=message_id, initialized=initialized,
        interactive_approval=interactive_approval, logger=logger,
        request_id=request_id, trace_id=trace_id, session_id=session_id,
    )
    if refusal is not None:
        return refusal
    refusal = _cancelled_before_start_refusal(
        message_id=message_id, initialized=initialized, request_id=request_id,
        cancel_handle=cancel_handle,
    )
    if refusal is not None:
        return refusal
    # WO-26 / JB-213: run retention accounting only after preflight checks accept the request.
    from sidecar.ai.tools.workspace_retention import touch_workspace_active_use

    touch_workspace_active_use(brain_container, params)

    with (
        diagnostics_context(trace_id=trace_id, request_id=request_id, session_id=session_id),
        brain_container.request_boundary(
            "chat.send",
            request_id=request_id,
            session_id=session_id,
        ),
    ):
        _rd_hub.log_event(
            logger,
            logging.INFO,
            component="runtime.request_dispatch",
            event="sidecar.runtime.chat_send.start",
            message="Processing chat.send request",
            status="start",
            data={"interactive_approval": interactive_approval},
        )
        chat_response, outcome = _build_first_response(
            message_id=message_id, params=params, initialized=initialized,
            brain_container=brain_container, logger=logger,
            write_message=write_message, read_message=read_message,
            approval_response_reader=approval_response_reader,
            approval_response_waiter_factory=approval_response_waiter_factory,
            approval_timeout_seconds=approval_timeout_seconds,
            stream_notifications=stream_notifications, cancel_handle=cancel_handle,
            canonical_seq_state=canonical_seq_state,
        )
        if outcome is not None:
            return outcome

        if not interactive_approval and chat_response.approval_request is not None:
            return _approval_unavailable_outcome(
                initialized=initialized, message_id=message_id, chat_response=chat_response,
                brain_container=brain_container, logger=logger, started_at=started_at,
            )

        chat_response, outcome = _run_approval_rounds(
            chat_response=chat_response, interactive_approval=interactive_approval,
            message_id=message_id, params=params, initialized=initialized,
            brain_container=brain_container, logger=logger,
            write_message=write_message, read_message=read_message,
            approval_response_reader=approval_response_reader,
            approval_response_waiter_factory=approval_response_waiter_factory,
            approval_timeout_seconds=approval_timeout_seconds,
            stream_notifications=stream_notifications, cancel_handle=cancel_handle,
            request_id=request_id, trace_id=trace_id, session_id=session_id,
            phase_events_enabled=phase_events_enabled,
            canonical_seq_state=canonical_seq_state, started_at=started_at,
        )
        if outcome is not None:
            return outcome
        return _completed_outcome(
            chat_response=chat_response, message_id=message_id, initialized=initialized,
            logger=logger, started_at=started_at,
        )
