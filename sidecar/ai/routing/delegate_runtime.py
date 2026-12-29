"""Row 257 1B: run ``delegate`` tasks as Electron-owned helper sessions.

``schedule_runtime_tasks`` has the signature and result of ``schedule_delegate_tasks`` but
asks Electron to spawn one durable helper session per task and then waits for it through
``runtime.operation_admission.helper_batch``. Everything around the call (validation,
control records, progress frames, the compact settlement) stays in ``delegate.py``.
A helper's text is untrusted model output: it reaches only the answer field.
"""

from __future__ import annotations

import re
import threading
import time
from dataclasses import dataclass, field, replace
from typing import Any, Callable

from sidecar.ai.error_codes import CMP_TOOL_EXECUTION_FAILED, CMP_TOOL_SUBAGENT_BUDGET_EXCEEDED
from sidecar.ai.mcp.exceptions import MCPError
from sidecar.ai.routing.delegate_contracts import (
    BACKGROUND_STATUS,
    DelegateRequest,
    DelegateTask,
    delegate_task_label,
    fail_helper_only_tasks,
    is_resumable_helper_id,
)
from sidecar.ai.routing.iteration_limits import (
    AGENT_SURFACE_SUB_AGENT,
    effective_max_loop_wall_seconds,
    max_iterations_for_agent_surface,
)
from sidecar.ai.routing.sub_agent_invocation import (
    DELEGATE_OPERATION,
    PARTIAL_ANSWER_PREFIX,
    SUBAGENT_DEADLINE_EXCEEDED_MESSAGE,
    SubAgentIdentity,
    SubAgentInvocationResult,
    build_sub_agent_identity,
    subagent_failure_result,
)
from sidecar.ai.routing.subagent_model_routing import (
    _CLOUD_PROVIDERS,
    SubagentModelRoute,
    _current_model,
    _inherited_effort,
    _model_id,
    resolve_subagent_model_route,
)
from sidecar.ai.routing.subagent_scheduler import (
    DelegateSchedule,
    ScheduledInvocation,
    TaskEventCallback,
    TaskSettledCallback,
    TaskStartedCallback,
    _cancelled_invocation,
    _effective_runtime_budget,
    _elapsed_ms,
    _owner_stopped_invocation,
    _remaining_runtime_ms,
    _unstarted_invocation,
    execution_for_request,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.runtime import subagent_control_hooks as _ctrl
from sidecar.runtime.helper_activity import register_helper_sink
from sidecar.runtime.helper_batch_admission import is_helper_effort, is_helper_model_id

HELPER_FAILED_MESSAGE = "The helper failed before it produced an answer."
HELPER_SPAWN_FAILED_MESSAGE = "The helper could not be started."
HELPER_WAIT_FAILED_MESSAGE = "The helper could not be reached."
_BLANK_ANSWER_MESSAGE = "Sub-agent returned a blank answer."
# A helper's own "PARTIAL:" first line, also inside Markdown emphasis (PARTIAL_RE in
# services/backend/session-report-records.js).
_PARTIAL_LINE_RE = re.compile(
    rf"[\s>#*_`]*{re.escape(PARTIAL_ANSWER_PREFIX.rstrip(':'))}[*_`]*\s*:", re.IGNORECASE,
)
# What the model reads for a helper that keeps running after this call returns.
_PENDING_TEXT = (
    "Running in the background as helper {helper_id}. Its result will arrive in this chat as a "
    "report when it finishes. Do not wait for it or repeat the task. While it runs, "
    "session_message can send it a note at destination_session_id {session_id}, and delegate "
    "can resume it later with resume: {session_id}."
)
# What the model reads about a writing helper's edits (row 257 Wave 4): only the user merges them.
_WORKTREE_NOTE = (
    "Any edits are only in this helper's own worktree, not in the project folder. The user reviews "
    "and merges them in the Helpers panel; do not say they are in the project."
)
# The same where Electron offers this turn the merge card (row 286).
_MERGE_CARD_TOOL = "propose_helper_merge"
_MERGE_CARD_NOTE = (
    "Any edits are only in this helper's own worktree, not in the project folder; do not say they "
    "are in the project. When the helper has finished and you have checked its report, call "
    "propose_helper_merge once with helper_session_id {session_id}: the user then gets a card to "
    "merge them."
)
# One wait call is the delay between polls; the final wait after a cancel only reads state.
_POLL_TIMEOUT_MS = 15_000
_FINAL_WAIT_MS = 1_000


def runtime_helpers_available(router: Any, runtime: Any, parent_context: Any, request: Any) -> bool:
    """True when every task can run as a helper on the parent's provider (else: in-process)."""

    admission = getattr(runtime, "operation_admission", None)
    if getattr(parent_context, "runtime_helpers_enabled", False) is not True:
        return False
    if not callable(getattr(admission, "helper_batch", None)):
        return False
    surface = str(getattr(parent_context, "agent_surface", "main") or "main")
    if surface != "main" or int(getattr(parent_context, "agent_depth", 0) or 0) != 0:
        return False
    tasks = request.valid_tasks
    return bool(tasks) and all(_runs_on_parent_route(router, parent_context, t) for t in tasks)


def without_unavailable_helpers(
    router: Any, runtime: Any, parent_context: Any, request: DelegateRequest,
) -> DelegateRequest:
    """A resume, specialist or fork task (row 257 Waves 3, 5 and 6) runs only as a helper, else it
    fails."""

    offered = _offered_specialists(parent_context)
    # Only a misnamed task fails; the batch may still run as helpers.
    request = fail_helper_only_tasks(
        request, lambda task: task.specialist is not None and task.specialist not in offered)
    if not any(task.resume is not None or task.specialist is not None or task.fork
               for task in request.tasks):
        return request
    if runtime_helpers_available(router, runtime, parent_context, request):
        return request
    return fail_helper_only_tasks(request)


def _offered_specialists(parent_context: Any) -> frozenset[str]:
    return frozenset(
        row.name for row in getattr(parent_context, "runtime_helpers_specialists", ()) or ()
    )


def _runs_on_parent_route(router: Any, parent_context: Any, task: DelegateTask) -> bool:
    if task.mode != "read" and getattr(parent_context, "runtime_helpers_write", False) is not True:
        return False
    if task.fork and getattr(parent_context, "runtime_helpers_fork", False) is not True:
        return False
    if task.resume is not None:
        # Row 257 Wave 3: Electron checks the helper's own route; it runs only when offered.
        return getattr(parent_context, "runtime_helpers_resume", False) is True
    try:
        route = _task_route(router, parent_context, task)
        return _is_parent_provider_route(router, parent_context, route)
    except Exception:  # noqa: BLE001 - an unresolvable route keeps the in-process path.
        return False


def _task_route(router: Any, parent_context: Any, task: DelegateTask) -> SubagentModelRoute:
    """The task's route under the owner's helper settings.

    A specialist adds what its definition asks for where the task names nothing: its model and
    effort, or its effort alone when that model is not offered or allowed here.
    """
    offered = getattr(parent_context, "runtime_helpers_specialists", ()) or ()
    row = next((row for row in offered if row.name == task.specialist), None)
    if row is not None:
        effort = task.reasoning_effort or row.effort or None
        for model in (task.model or row.model or None, task.model):
            own = replace(task, model=model, reasoning_effort=effort)
            try:
                route = resolve_subagent_model_route(router, parent_context, own)
            except ToolExecutionFailure:
                continue
            if _is_parent_provider_route(router, parent_context, route):
                return route
    return resolve_subagent_model_route(router, parent_context, task)


def _is_parent_provider_route(router: Any, parent_context: Any, route: SubagentModelRoute) -> bool:
    """The route stays on the parent's provider and engine; its model and effort may differ.

    A local engine keeps its loaded model (a local route never names a model on the wire).
    """
    config = getattr(router, "_config", None)
    provider = str(getattr(config, "engine_type", "") or "").lower()
    if route.local or route.provider != provider:
        return False
    if provider not in _CLOUD_PROVIDERS:
        if route.model != _current_model(router, provider):
            return False
    elif getattr(config, "fallback_models", ()):
        return False  # subagent_router_for_route builds a separate router then.
    wire = _route_overrides(router, parent_context, route)
    return ("model" not in wire or is_helper_model_id(wire["model"])) and (
        "effort" not in wire or is_helper_effort(wire["effort"])
    )


def _route_overrides(router: Any, parent_context: Any, route: SubagentModelRoute) -> dict[str, str]:
    """The ``model`` and ``effort`` a spawn names: only what differs from the parent's own."""
    config = getattr(router, "_config", None)
    provider = str(getattr(config, "engine_type", "") or "").lower()
    out: dict[str, str] = {}
    if provider in _CLOUD_PROVIDERS and route.model != _model_id(
        provider, _current_model(router, provider)
    ):
        out["model"] = route.model
    # "default" (the provider's own effort) is named too: a helper never inherits the parent's
    # explicit effort where the in-process path used the provider default. None means "default".
    effort = route.reasoning_effort
    if isinstance(effort, str) and effort and effort != (
        _inherited_effort(parent_context, config) or "default"
    ):
        out["effort"] = effort
    return out


@dataclass
class _Batch:
    router: Any
    parent_context: Any
    runtime: Any
    admission: Any
    parent_request_id: str
    call_id: str
    task_count: int
    identities: dict[int, SubAgentIdentity]
    records: dict[int, Any]
    max_steps: int
    deadline: float
    parallel_runtime_ms: int | None
    on_task_started: TaskStartedCallback | None
    on_task_settled: TaskSettledCallback | None
    on_task_event: TaskEventCallback | None
    closers: list[Callable[[], None]] = field(default_factory=list)
    lives: list[_Live] = field(default_factory=list)


@dataclass
class _Live:
    task: DelegateTask
    identity: SubAgentIdentity
    record: Any
    route: SubagentModelRoute
    helper_id: str
    spawned_at: float
    max_runtime_ms: int
    close: Callable[[], None] = field(default=lambda: None)
    started: bool = False
    start_lock: threading.Lock = field(default_factory=threading.Lock)
    invocation: ScheduledInvocation | None = None
    # Left to run on its own: nothing waits for it and nothing cancels it from here on.
    detached: bool = False
    # The helper's own chat session (row 257 1D: the parent can message it there).
    session_id: str = ""
    # Row 257 Wave 4: where a writing helper writes (a ``RuntimeHelperWrite``), None for a reader.
    write: Any = None


@dataclass(frozen=True)
class _HelperStop:
    """The cancel handle of one helper: forwards a stop to Electron, which owns the session.

    An owner's stop arrives on the thread that reads Electron's replies, so the request is sent
    from its own thread: waited for there, it would hold every chat until it timed out."""

    batch: _Batch
    identity: SubAgentIdentity
    helper_id: str

    def cancel(self, reason: str | None = None) -> None:
        threading.Thread(target=self._send, name="jenny-helper-stop", daemon=True).start()

    def _send(self) -> None:
        try:
            self.batch.admission.helper_batch(
                action="cancel", operation_id=f"{self.identity.task_id}:cancel:stop",
                child_work_ids=[self.helper_id], reason=_ctrl.OWNER_STOP_REASON,
            )
        except Exception:  # noqa: BLE001 - the latched stop still settles the task.
            pass


def schedule_runtime_tasks(  # noqa: PLR0913 - same boundary as schedule_delegate_tasks.
    *,
    router: Any,
    parent_context: Any,
    runtime: Any,
    request: DelegateRequest,
    parent_request_id: str,
    call_id: str,
    parent_agent_id: str,
    on_task_started: TaskStartedCallback | None = None,
    on_task_settled: TaskSettledCallback | None = None,
    on_task_event: TaskEventCallback | None = None,
    control_records: dict[int, Any] | None = None,
) -> DelegateSchedule:
    valid_tasks = request.valid_tasks
    execution = execution_for_request(router, request)
    config = getattr(router, "_config", None)
    task_iteration_limit = max_iterations_for_agent_surface(
        config, mode=str(getattr(parent_context, "mode", "assist") or "assist"),
        agent_surface=AGENT_SURFACE_SUB_AGENT,
    )
    wall_s = effective_max_loop_wall_seconds(config) or 7_200.0
    effective_ms, reserve_ms, deadline = _effective_runtime_budget(
        runtime=runtime, fallback_ms=max(1, int(wall_s * 1_000)),
    )
    batch = _Batch(
        router=router, parent_context=parent_context, runtime=runtime,
        admission=runtime.operation_admission, parent_request_id=parent_request_id,
        call_id=call_id, task_count=len(request.tasks),
        identities={
            task.ordinal: build_sub_agent_identity(
                parent_request_id=parent_request_id, canonical_call_id=call_id,
                parent_agent_id=parent_agent_id, ordinal=task.ordinal,
                operation=DELEGATE_OPERATION,
            )
            for task in valid_tasks
        },
        records=control_records or {}, max_steps=task_iteration_limit, deadline=deadline,
        parallel_runtime_ms=effective_ms if execution == "parallel" else None,
        on_task_started=on_task_started, on_task_settled=on_task_settled,
        on_task_event=on_task_event,
    )
    try:
        invocations = _run(batch, valid_tasks, parallel=execution == "parallel")
    except BaseException:
        # Nothing waits for a helper once this call fails: stop the ones still running.
        orphans = [
            live for live in batch.lives if live.invocation is None and not live.detached
        ]
        if orphans:
            _cancel(batch, orphans, "parent_cancelled")
        raise
    finally:
        for close in batch.closers:
            close()
    return DelegateSchedule(
        execution, invocations, effective_ms, reserve_ms, task_iteration_limit=task_iteration_limit,
    )


def _run(
    batch: _Batch, tasks: tuple[DelegateTask, ...], *, parallel: bool
) -> tuple[ScheduledInvocation, ...]:
    if not parallel:
        return _run_sequential(batch, tasks)
    settled: dict[int, ScheduledInvocation] = {}
    lives: list[_Live] = []
    for task in tasks:
        began = _begin(batch, task)
        if isinstance(began, _Live):
            lives.append(began)
        else:
            settled[task.ordinal] = began
    for invocation in _drive(batch, lives):
        settled[invocation.task.ordinal] = invocation
    return tuple(settled[task.ordinal] for task in tasks)


def _run_sequential(
    batch: _Batch, tasks: tuple[DelegateTask, ...]
) -> tuple[ScheduledInvocation, ...]:
    settled: list[ScheduledInvocation] = []
    for index, task in enumerate(tasks):
        began = _begin(batch, task)
        invocation = _drive(batch, [began])[0] if isinstance(began, _Live) else began
        settled.append(invocation)
        if _ctrl.should_stop_remaining_sequential(invocation, batch.runtime):
            settled.extend(_cancel_unstarted(batch, tasks[index + 1 :]))
            break
    return tuple(settled)


def _cancel_unstarted(
    batch: _Batch, tasks: tuple[DelegateTask, ...]
) -> list[ScheduledInvocation]:
    cancelled: list[ScheduledInvocation] = []
    for task in tasks:
        invocation = _cancelled_invocation(
            task, batch.identities[task.ordinal], max_steps=batch.max_steps,
            max_runtime_ms=_remaining_runtime_ms(batch.deadline),
        )
        _ctrl.settle_unstarted_control(batch.records.get(task.ordinal), invocation.result)
        _announce(batch, invocation)
        cancelled.append(invocation)
    return cancelled


def _announce(batch: _Batch, invocation: ScheduledInvocation) -> ScheduledInvocation:
    if batch.on_task_settled is not None:
        batch.on_task_settled(invocation)
    return invocation


def _interrupted(runtime: Any) -> bool:
    check = getattr(runtime, "raise_if_interrupted", None)
    if callable(check):
        try:
            check(message="delegate deadline exceeded")
        except Exception:  # noqa: BLE001 - any cancel or deadline terminal state.
            return True
    return _ctrl.is_parent_cancelled(runtime)


def _precheck(
    batch: _Batch, task: DelegateTask, identity: SubAgentIdentity, record: Any
) -> ScheduledInvocation | None:
    """A task that must not spawn: stopped by the owner, past its deadline, or parent cancelled."""

    remaining_ms = _remaining_runtime_ms(batch.deadline)
    if _ctrl.record_stop_requested(record):
        return _owner_stopped_invocation(
            task, identity, max_steps=batch.max_steps, max_runtime_ms=remaining_ms, record=record,
        )
    if remaining_ms <= 0:
        invocation = _unstarted_invocation(
            task, identity, max_steps=batch.max_steps, max_runtime_ms=0,
            error_code=CMP_TOOL_SUBAGENT_BUDGET_EXCEEDED,
            error_message=SUBAGENT_DEADLINE_EXCEEDED_MESSAGE,
            completion_reason="deadline_exceeded",
        )
    elif _interrupted(batch.runtime):
        invocation = _cancelled_invocation(
            task, identity, max_steps=batch.max_steps, max_runtime_ms=remaining_ms,
        )
    else:
        return None
    _ctrl.settle_unstarted_control(record, invocation.result)
    return invocation


def _error_fields(error: Exception, fallback_message: str) -> tuple[str, str]:
    if isinstance(error, MCPError):
        return str(error.code or CMP_TOOL_EXECUTION_FAILED), str(error.message or fallback_message)
    return CMP_TOOL_EXECUTION_FAILED, fallback_message


def _spawn_extra(
    batch: _Batch, task: DelegateTask, route: SubagentModelRoute, *, background: bool,
) -> dict[str, Any]:
    """A spawn's optional fields. Each is sent only when it says something; a helper's model
    and effort ride along only when they differ from the parent's."""

    extra: dict[str, Any] = {"background": True} if background else {}
    if not background and batch.task_count > 1 and batch.parallel_runtime_ms is None:
        extra["in_turn"] = True  # the next one starts when this one ends: nobody to message
    if task.resume is not None:
        # A resumed helper keeps its own model and effort: neither is ever named.
        return {**extra, "continue_from": task.resume}
    extra.update(_route_overrides(batch.router, batch.parent_context, route))
    if task.specialist is not None:
        extra["specialist"] = task.specialist
    if task.mode == "write":
        extra["write"] = True
    if task.fork:
        extra["fork"] = True
    return extra


def _begin(batch: _Batch, task: DelegateTask) -> _Live | ScheduledInvocation:
    """Spawn one helper, or settle the task at once when it cannot start."""

    identity = batch.identities[task.ordinal]
    record = batch.records.get(task.ordinal)
    early = _precheck(batch, task, identity, record)
    if early is not None:
        return _announce(batch, early)
    remaining_ms = _remaining_runtime_ms(batch.deadline)
    try:
        route = _task_route(batch.router, batch.parent_context, task)
    except ToolExecutionFailure as error:
        rejected = _unstarted_invocation(
            task, identity, max_steps=batch.max_steps, max_runtime_ms=remaining_ms,
            error_code=error.code, error_message=error.message, completion_reason="rejected",
        )
        _ctrl.settle_unstarted_control(record, rejected.result)
        return _announce(batch, rejected)
    _ctrl.bind_record_route(record, route)
    live = _Live(
        task=task, identity=identity, record=record, route=route, helper_id="",
        spawned_at=time.monotonic(), max_runtime_ms=batch.parallel_runtime_ms or remaining_ms,
    )
    # A background helper needs Electron to have offered it for this turn (row 257 1F).
    background = task.background and getattr(
        batch.parent_context, "runtime_helpers_background", False,
    ) is True
    if not background:
        # Registered before the spawn: the helper may emit before the receipt returns.
        _open_sink(batch, live)
    extra = _spawn_extra(batch, task, route, background=background)
    try:
        receipt = batch.admission.helper_batch(
            action="spawn", operation_id=f"{identity.task_id}:spawn", call_id=batch.call_id,
            ordinal=task.ordinal, count=batch.task_count, task=str(task.prompt or ""),
            title=delegate_task_label(task), **extra,
        )
        helper_id = str(receipt.child_work_id)
        live.session_id = str(receipt.session_id)
        live.write = getattr(receipt, "write", None)
        if task.resume is not None:
            live.route = _resumed_route(route, receipt)
            _ctrl.bind_record_route(record, live.route)
    except Exception as error:  # noqa: BLE001 - a refused spawn fails this task only.
        code, message = _error_fields(error, HELPER_SPAWN_FAILED_MESSAGE)
        refused = _unstarted_invocation(
            task, identity, max_steps=batch.max_steps, max_runtime_ms=remaining_ms,
            error_code=code, error_message=message,
        )
        live.close()
        _ctrl.settle_unstarted_control(record, refused.result)
        return _announce(batch, refused)
    live.helper_id = helper_id
    if record is not None:
        record.helper_id = helper_id
    if background:
        return _pend(batch, live)
    batch.lives.append(live)
    if record is not None:
        # An owner Stop on this task cancels its helper session; the wait then reports it.
        record.attach_handle(_HelperStop(batch, identity, helper_id))
    return live


def _open_sink(batch: _Batch, live: _Live) -> None:
    """Feed the helper's loop events to the task's activity; the first one proves it runs."""

    on_event = batch.on_task_event
    if on_event is None:
        return

    def sink(event: Any) -> None:
        if live.invocation is None:
            _mark_started(batch, live)
            on_event(live.task, live.identity, event)

    live.close = register_helper_sink(
        batch.parent_request_id, batch.call_id, live.task.ordinal, sink,
    )
    batch.closers.append(live.close)


def _drive(batch: _Batch, lives: list[_Live]) -> list[ScheduledInvocation]:
    """Poll until every helper in ``lives`` is settled; returns their invocations in order."""

    pending = list(lives)
    polls = 0
    while pending:
        polls += 1
        pending = _step(batch, pending, polls)
    return [live.invocation for live in lives if live.invocation is not None]


def _step(batch: _Batch, pending: list[_Live], poll: int) -> list[_Live]:
    """One poll: returns the helpers still unsettled (none after an interrupt or deadline)."""

    if _interrupted(batch.runtime):
        return _abort(batch, pending, None)
    remaining_ms = _remaining_runtime_ms(batch.deadline)
    if remaining_ms <= 0:
        _cancel(batch, pending, "deadline_exceeded")
        try:
            final = _wait(batch, pending, poll, _FINAL_WAIT_MS)
        except Exception:  # noqa: BLE001 - the deadline row is settled either way.
            final = {}
        _settle_at_deadline(batch, pending, final)
        return []
    try:
        states = _wait(batch, pending, poll, min(_POLL_TIMEOUT_MS, remaining_ms))
    except Exception as error:  # noqa: BLE001 - a refused wait fails closed.
        return _abort(batch, pending, error)
    return _apply_states(batch, pending, states)


def _settle_at_deadline(batch: _Batch, pending: list[_Live], final: dict[str, Any]) -> None:
    for live in pending:
        state = final.get(live.helper_id)
        if getattr(state, "state", None) == "detached":
            _pend(batch, live)
            continue
        # A helper that finished in the same moment keeps its answer.
        done = getattr(state, "status", None) == "completed"
        result = _result_from_state(batch, live, state) if done else _deadline_result(live)
        _settle(batch, live, result)


def _wait(batch: _Batch, pending: list[_Live], poll: int, timeout_ms: int) -> dict[str, Any]:
    states = batch.admission.helper_batch(
        action="wait", operation_id=f"{pending[0].identity.task_id}:wait:{poll}",
        child_work_ids=[live.helper_id for live in pending], timeout_ms=timeout_ms,
    )
    return {str(state.child_work_id): state for state in states}


def _cancel(batch: _Batch, pending: list[_Live], reason: str) -> None:
    try:
        batch.admission.helper_batch(
            action="cancel", operation_id=f"{pending[0].identity.task_id}:cancel:{reason}",
            child_work_ids=[live.helper_id for live in pending], reason=reason,
        )
    except Exception:  # noqa: BLE001 - a failed cancel cannot replace the settlement.
        pass


def _abort(batch: _Batch, pending: list[_Live], error: Exception | None) -> list[_Live]:
    """Stop waiting: a parent interrupt cancels the helpers; any other wait failure fails them."""

    _cancel(batch, pending, "parent_cancelled")
    interrupted = _interrupted(batch.runtime)
    for live in pending:
        if interrupted or error is None:
            result = _ctrl.cancelled_child_result(None, None, batch.runtime, live.identity)
        else:
            code, message = _error_fields(error, HELPER_WAIT_FAILED_MESSAGE)
            result = subagent_failure_result(live.identity, code=code, message=message)
        _settle(batch, live, result)
    return []


def _apply_states(batch: _Batch, pending: list[_Live], states: dict[str, Any]) -> list[_Live]:
    still: list[_Live] = []
    for live in pending:
        state = states.get(live.helper_id)
        phase = getattr(state, "state", None)
        if phase in {"running", "settled", "detached"}:
            _mark_started(batch, live)
        if phase == "settled":
            _settle(batch, live, _result_from_state(batch, live, state))
        elif phase == "detached":
            _pend(batch, live)
        else:
            still.append(live)
    return still


def _resumed_route(route: SubagentModelRoute, receipt: Any) -> SubagentModelRoute:
    """A resumed helper keeps its source's route: see the receipt."""

    model = getattr(receipt, "model", None) or route.model
    effort = getattr(receipt, "reasoning_effort", None) or route.reasoning_effort
    return replace(route, model=model, reasoning_effort=effort)


def _mark_started(batch: _Batch, live: _Live) -> None:
    with live.start_lock:
        if live.started:
            return
        live.started = True
        if batch.on_task_started is not None:
            batch.on_task_started(live.task, live.identity, live.route.to_payload())


def _deadline_result(live: _Live) -> SubAgentInvocationResult:
    return subagent_failure_result(
        live.identity, code=CMP_TOOL_SUBAGENT_BUDGET_EXCEEDED,
        message=SUBAGENT_DEADLINE_EXCEEDED_MESSAGE, completion_reason="deadline_exceeded",
    )


def _result_from_state(batch: _Batch, live: _Live, state: Any) -> SubAgentInvocationResult:
    status = str(getattr(state, "status", "") or "")
    guidance = getattr(state, "guidance_received", 0)
    if live.record is not None and isinstance(guidance, int) and guidance > 0:
        live.record.note_mail_guidance(guidance)
    if status == "completed":
        return _answer_result(
            live.identity, str(getattr(state, "result", "") or ""),
            partial=getattr(state, "partial", False) is True,
        )
    if status == "cancelled":
        if str(getattr(state, "terminal_reason", "") or "") == _ctrl.OWNER_STOP_REASON:
            if live.record is not None:
                live.record.request_stop(
                    action_id=f"{live.identity.task_id}:helper_stop", digest="",
                )
            return _ctrl.owner_stopped_result(live.identity)
        return _ctrl.cancelled_child_result(None, None, batch.runtime, live.identity)
    return _failed_result(live.identity, getattr(state, "failure", None))


def _failed_result(identity: SubAgentIdentity, failure: Any) -> SubAgentInvocationResult:
    """The app's plain reason for the failure when it has one; the answer stays empty."""

    if failure is None:
        return subagent_failure_result(identity, message=HELPER_FAILED_MESSAGE)
    return subagent_failure_result(
        identity, code=failure.code or CMP_TOOL_EXECUTION_FAILED, message=failure.message,
    )


def _answer_result(
    identity: SubAgentIdentity, text: str, *, partial: bool = False,
) -> SubAgentInvocationResult:
    if not text.strip():
        return subagent_failure_result(identity, message=_BLANK_ANSWER_MESSAGE)
    partial = partial or _PARTIAL_LINE_RE.match(text) is not None
    return SubAgentInvocationResult(
        status="partial" if partial else "completed",
        agent_id=identity.agent_id, parent_agent_id=identity.parent_agent_id,
        response_text=text,
    )


def _pend(batch: _Batch, live: _Live) -> ScheduledInvocation:
    """Settle a helper that keeps running on its own with the fixed handle the model reads."""

    live.detached = True
    _mark_started(batch, live)
    return _settle(batch, live, SubAgentInvocationResult(
        status=BACKGROUND_STATUS, agent_id=live.identity.agent_id,
        parent_agent_id=live.identity.parent_agent_id,
        response_text=_PENDING_TEXT.format(helper_id=live.helper_id, session_id=live.session_id),
    ))


def _resume_id(batch: _Batch, live: _Live, result: SubAgentInvocationResult) -> str | None:
    """The admitted session of a helper that answered, when this chat may resume helpers."""

    if result.status not in {"completed", "partial"} or live.detached:
        return None
    if getattr(batch.parent_context, "runtime_helpers_resume", False) is not True:
        return None
    return live.session_id if is_resumable_helper_id(live.session_id) else None


def _worktree_note(batch: _Batch, live: _Live) -> str:
    """How the user gets at a writing helper's edits: the card when this turn may offer one."""

    preferences = getattr(batch.parent_context, "tool_preferences", None)
    if not preferences or not live.session_id:
        return _WORKTREE_NOTE
    enabled = preferences.get("enabled_tools") or ()
    if _MERGE_CARD_TOOL in (preferences.get("disabled_tools") or ()) or (
        enabled and _MERGE_CARD_TOOL not in enabled
    ):
        return _WORKTREE_NOTE
    return _MERGE_CARD_NOTE.format(session_id=live.session_id)


def _settle(batch: _Batch, live: _Live, result: SubAgentInvocationResult) -> ScheduledInvocation:
    live.close()
    if live.write is not None and live.write.kind == "worktree":
        note = _worktree_note(batch, live)
        result = replace(result, worktree={"branch": live.write.branch, "note": note})
    result = _ctrl.settle_controlled_result(
        live.record, result, live.identity,
        parent_cancelled=_ctrl.is_parent_cancelled(batch.runtime),
    )
    live.invocation = ScheduledInvocation(
        task=live.task, identity=live.identity, result=result,
        elapsed_ms=_elapsed_ms(live.spawned_at), max_steps=batch.max_steps,
        max_runtime_ms=live.max_runtime_ms, started=True, provider=live.route.provider,
        model=live.route.model, reasoning_effort=live.route.reasoning_effort,
        resume_session_id=_resume_id(batch, live, result),
    )
    return _announce(batch, live.invocation)


__all__ = [
    "HELPER_FAILED_MESSAGE",
    "runtime_helpers_available",
    "schedule_runtime_tasks",
]
