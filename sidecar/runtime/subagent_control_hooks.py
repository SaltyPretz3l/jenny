"""Runtime-layer helpers for per-attempt subagent control and settlement (row 257 Wave 0)."""

from __future__ import annotations

import uuid
from dataclasses import replace
from typing import Any, Callable

OWNER_STOP_REASON = "owner_stopped"
OWNER_STOP_MESSAGE = "Stopped by user."
_CLOUD_PROVIDERS = frozenset({"chatgpt", "codex-cli", "api-provider"})
_MAX_LABEL_CHARS = 80


def is_parent_cancelled(runtime: Any) -> bool:
    """Return True when the enclosing parent turn's cancel handle is cancelled."""
    handle = getattr(runtime, "cancel_handle", None)
    return bool(handle is not None and getattr(handle, "cancelled", False))


def is_owner_stop_error(error: Any, record: Any, runtime: Any) -> bool:
    """Distinguish a local child owner-stop from parent-turn cancellation."""
    if is_parent_cancelled(runtime):
        return False
    subcode = str(getattr(error, "terminal_subcode", "") or "").strip().lower()
    if subcode == OWNER_STOP_REASON:
        return True
    return bool(record is not None and record.is_owner_stopped())


def owner_stopped_result(identity: Any, *, prior: Any | None = None) -> Any:
    """Build the authoritative cancelled/owner_stopped result without late output."""
    from sidecar.ai.routing.sub_agent_invocation import subagent_failure_result

    result = subagent_failure_result(
        identity, message=OWNER_STOP_MESSAGE, completion_reason=OWNER_STOP_REASON,
    )
    if prior is None:
        return result
    return replace(
        result,
        cancel_handle=getattr(prior, "cancel_handle", None),
        iterations_used=max(0, int(getattr(prior, "iterations_used", 0) or 0)),
        tool_results_used=max(0, int(getattr(prior, "tool_results_used", 0) or 0)),
        observed_tool_names=tuple(getattr(prior, "observed_tool_names", ()) or ()),
        response_text="",
        decision=None,
    )


def settle_controlled_result(
    record: Any, result: Any, identity: Any, *, parent_cancelled: bool
) -> Any:
    """Atomically commit *result* against *record*; stop suppresses late output if it won."""
    if record is None:
        return result
    raw_status = str(getattr(result, "status", "") or "failed").strip().lower()
    raw_reason = getattr(result, "completion_reason", None)
    if parent_cancelled and raw_status == "cancelled":
        raw_reason = "cancelled"
    _final_status, final_reason, _dropped = record.settle(
        status=raw_status, terminal_reason=raw_reason, cleanup_confirmed=True,
    )
    if final_reason == OWNER_STOP_REASON and not parent_cancelled:
        return owner_stopped_result(identity, prior=result)
    return result


def settle_unstarted_control(record: Any, result: Any) -> Any:
    """Settle *record* when a task exits without running ``invoke_sub_agent``."""
    if record is not None:
        record.settle(
            status=str(getattr(result, "status", "") or "failed").strip().lower(),
            terminal_reason=getattr(result, "completion_reason", None),
            cleanup_confirmed=True,
        )
    return result


def owner_stopped_invocation(  # noqa: PLR0913 - mirrors build_unstarted inputs.
    build_unstarted: Callable[..., Any],
    task: Any,
    identity: Any,
    *,
    max_steps: int,
    max_runtime_ms: int,
    record: Any = None,
) -> Any:
    """Build and atomically settle an unstarted owner-stopped ScheduledInvocation."""
    from sidecar.ai.error_codes import CMP_TOOL_EXECUTION_FAILED

    inv = build_unstarted(
        task, identity, max_steps=max_steps, max_runtime_ms=max_runtime_ms,
        error_code=CMP_TOOL_EXECUTION_FAILED, error_message=OWNER_STOP_MESSAGE,
        completion_reason=OWNER_STOP_REASON,
    )
    if record is not None:
        record.settle(status="cancelled", terminal_reason=OWNER_STOP_REASON, cleanup_confirmed=True)
    return inv


def cancelled_child_result(error: Any, record: Any, runtime: Any, identity: Any) -> Any:
    """Map a child ``TURN_STATE_CANCELLED`` error to owner-stopped or parent-cancelled."""
    from sidecar.ai.routing.sub_agent_invocation import subagent_failure_result

    if is_owner_stop_error(error, record, runtime):
        return owner_stopped_result(identity)
    return subagent_failure_result(
        identity, message="Sub-agent cancelled by parent.", completion_reason="cancelled",
    )


def should_stop_remaining_sequential(invocation: Any, runtime: Any) -> bool:
    """Only halt remaining sequential siblings when the parent turn was cancelled."""
    result = getattr(invocation, "result", None)
    if str(getattr(result, "status", "") or "") != "cancelled":
        return False
    reason = str(getattr(result, "completion_reason", "") or "").strip().lower()
    if reason == OWNER_STOP_REASON and not is_parent_cancelled(runtime):
        return False
    return True


def record_is_fenced(record: Any) -> bool:
    return bool(record is not None and record.is_fenced())


def record_stop_requested(record: Any) -> bool:
    return bool(record is not None and record.is_stop_requested())


def bind_record_route(record: Any, route: Any) -> None:
    if record is None or route is None:
        return
    record.bind_route(
        provider=str(getattr(route, "provider", "") or ""),
        model=str(getattr(route, "model", "") or ""),
        reasoning_effort=getattr(route, "reasoning_effort", None),
    )


def record_progress_fields(record: Any) -> dict[str, Any]:
    if record is None:
        return {}
    return {
        "child_attempt_id": record.attempt_id,
        "child_mode": record.mode,
        "route_bound": bool(record.route_bound),
        "child_helper_id": record.helper_id or None,
    }


def message_status_emitter(runtime: Any) -> Callable[[dict[str, Any]], None] | None:
    writer = getattr(runtime, "notification_writer", None)
    if not callable(writer):
        return None
    from sidecar.protocol import SUBAGENT_MESSAGE_STATUS_METHOD
    from sidecar.runtime.rpc import notification

    def _emit(payload: dict[str, Any]) -> None:
        writer(notification(SUBAGENT_MESSAGE_STATUS_METHOD, payload))

    return _emit


def _try_prebind_deterministic_route(
    record: Any, router: Any, parent_context: Any, task: Any
) -> None:
    """Bind a queued read-only helper's route upfront only when single-model local."""
    if getattr(task, "mode", "read") != "read":
        return
    config = getattr(router, "_config", None)
    provider = str(getattr(config, "engine_type", "") or "").strip().lower()
    if not provider or provider in _CLOUD_PROVIDERS:
        return
    from sidecar.ai.routing.subagent_model_routing import resolve_subagent_model_route

    try:
        route = resolve_subagent_model_route(router, parent_context, task)
    except Exception:  # noqa: BLE001 - leave route_bound=False so UI drafts until running.
        return
    if route.provider and route.model:
        record.bind_route(
            provider=route.provider,
            model=route.model,
            reasoning_effort=route.reasoning_effort,
        )


def register_delegate_controls(  # noqa: PLR0913 - explicit delegate boundary.
    *,
    runtime: Any,
    router: Any,
    parent_context: Any,
    parent_request_id: str,
    call_id: str,
    parent_agent_id: str,
    tasks: tuple[Any, ...],
) -> tuple[Any | None, dict[int, Any]]:
    """Register one ``ChildControlRecord`` per valid task before publishing Queued."""
    from sidecar.ai.routing.sub_agent_invocation import DELEGATE_OPERATION, build_sub_agent_identity
    from sidecar.runtime.subagent_control import ChildControlRecord
    from sidecar.runtime.subagent_control_dispatch import ensure_turn_subagent_registry

    registry = ensure_turn_subagent_registry(getattr(runtime, "cancel_handle", None))
    session_id = str(
        getattr(parent_context, "session_id", "") or getattr(runtime, "session_id", "") or ""
    ).strip()
    emitter = message_status_emitter(runtime)
    records: dict[int, Any] = {}
    for task in tasks:
        if getattr(task, "error", None) is not None or getattr(task, "prompt", None) is None:
            continue
        ident = build_sub_agent_identity(
            parent_request_id=parent_request_id,
            canonical_call_id=call_id,
            parent_agent_id=parent_agent_id,
            ordinal=task.ordinal,
            operation=DELEGATE_OPERATION,
        )
        record = ChildControlRecord(
            parent_request_id=parent_request_id,
            session_id=session_id,
            tool_call_id=call_id,
            task_id=ident.task_id,
            agent_id=ident.agent_id,
            ordinal=task.ordinal,
            mode=str(getattr(task, "mode", "read") or "read"),
            helper_id=f"hlp_{uuid.uuid4().hex[:16]}",
            _on_message_status=emitter,
        )
        _try_prebind_deterministic_route(record, router, parent_context, task)
        if registry is not None:
            try:
                registry.register(record)
            except RuntimeError:
                pass
        records[task.ordinal] = record
    return registry, records


def retire_delegate_controls(registry: Any, records: dict[int, Any], runtime: Any) -> None:
    if registry is None or not records:
        return
    task_ids = [rec.task_id for rec in records.values()]
    registry.retire_batch(task_ids, parent_cancelled=is_parent_cancelled(runtime))


def apply_compact_control_fields(item: dict[str, Any], report: dict[str, Any]) -> None:
    """Attach owner-stop reason/label and plain owner-guidance scope note (never raw text)."""
    reason = str(report.get("terminal_reason") or "").strip().lower()
    if reason == OWNER_STOP_REASON and item.get("status") == "cancelled":
        item["terminal_reason"] = OWNER_STOP_REASON
        label = str(report.get("label") or "").strip()
        if label:
            item["label"] = label[:_MAX_LABEL_CHARS]
        item["error"] = OWNER_STOP_MESSAGE
    guidance = report.get("guidance_received")
    if (
        item.get("status") not in {"failed", "cancelled"}
        and isinstance(guidance, int)
        and not isinstance(guidance, bool)
        and guidance > 0
    ):
        item["guidance_received"] = guidance
        noun = "message" if guidance == 1 else "messages"
        item["guidance_note"] = (
            f"The user sent {guidance} mid-run guidance {noun} directly to this helper; "
            "extra scope in its findings reflects explicit user direction."
        )


def _is_owner_stopped_item(item: dict[str, Any]) -> bool:
    return (
        item.get("status") == "cancelled"
        and str(item.get("terminal_reason") or "").strip().lower() == OWNER_STOP_REASON
    )


def aggregate_status_with_owner_stops(results: list[dict[str, Any]]) -> str:
    """Apply the row 257 settlement rule only when a batch has an owner-stopped child."""
    if not any(_is_owner_stopped_item(item) for item in results):
        return ""
    if any(
        item.get("status") == "cancelled" and not _is_owner_stopped_item(item)
        for item in results
    ):
        return "cancelled"
    if any(item.get("status") in {"completed", "partial"} for item in results):
        return "partial"
    if results and all(_is_owner_stopped_item(item) for item in results):
        return "cancelled"
    return "failed"


def failure_summary_with_owner_stops(results: list[dict[str, Any]]) -> str:
    """Return a parent-facing settlement line when any child was stopped by the owner."""
    stopped = [item for item in results if _is_owner_stopped_item(item)]
    if not stopped:
        return ""
    usable = [item for item in results if item.get("status") in {"completed", "partial"}]
    other_failed = [
        item for item in results
        if item.get("status") in {"failed", "cancelled"} and not _is_owner_stopped_item(item)
    ]
    names = ", ".join(
        str(item.get("label") or f"task {item.get('ordinal')}") for item in stopped
    )
    total = len(results)
    if usable:
        parts = [f"{len(usable)} of {total} finished", f"{len(stopped)} stopped by user ({names})"]
        if other_failed:
            parts.append(f"{len(other_failed)} failed")
        return f"{'; '.join(parts)}. Do not retry stopped work."
    if not other_failed:
        return (
            f"All {len(stopped)} helper(s) were stopped by the user ({names}). "
            "Acknowledge the stops and do not retry stopped work."
        )
    return (
        f"None of the {total} helpers produced usable results: "
        f"{len(stopped)} stopped by user ({names}); {len(other_failed)} failed. "
        "Report each reason separately; do not fabricate evidence or retry stopped work."
    )


__all__ = [
    "OWNER_STOP_MESSAGE",
    "OWNER_STOP_REASON",
    "aggregate_status_with_owner_stops",
    "apply_compact_control_fields",
    "bind_record_route",
    "cancelled_child_result",
    "failure_summary_with_owner_stops",
    "is_owner_stop_error",
    "is_parent_cancelled",
    "owner_stopped_invocation",
    "owner_stopped_result",
    "record_is_fenced",
    "record_progress_fields",
    "record_stop_requested",
    "register_delegate_controls",
    "retire_delegate_controls",
    "settle_controlled_result",
    "settle_unstarted_control",
    "should_stop_remaining_sequential",
]
