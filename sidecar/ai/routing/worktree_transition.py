"""Request-local mid-turn per-chat worktree root transition (row 237)."""

from __future__ import annotations

import logging
from dataclasses import replace
from typing import Any

from sidecar.runtime.diagnostics import log_event
from sidecar.runtime.execution_context import (
    ExecutionContext,
    execution_context_from_params,
)

logger = logging.getLogger(__name__)


def consume_and_apply_transition(
    runtime: Any | None,
    request_context: Any | None,
    read_snapshot_cache: dict[str, Any] | None,
) -> tuple[Any | None, bool]:
    """Validate and apply a pending per-chat worktree root transition.

    Returns ``(updated_request_context, root_changed)``. Fails closed (leaves
    state untouched) if the payload is malformed or attempts to cross projects
    or reuse an old authority revision.
    """
    if runtime is None:
        return request_context, False
    payload = getattr(runtime, "pending_worktree_transition", None)
    runtime.pending_worktree_transition = None
    if not isinstance(payload, dict):
        return request_context, False

    current_ec = getattr(request_context, "execution_context", None)
    if request_context is None or not isinstance(current_ec, ExecutionContext):
        return request_context, False

    try:
        next_ec = execution_context_from_params(
            {"execution_context": payload.get("execution_context")}
        )
    except ValueError as error:
        log_event(
            logger,
            logging.WARNING,
            component="ai.router.worktree",
            event="ai.router.worktree_transition_rejected",
            message="Rejected malformed worktree root transition payload.",
            status="rejected",
            data={"reason": str(error)[:120]},
            request_id=str(getattr(runtime, "request_id", "") or ""),
            session_id=str(getattr(runtime, "session_id", "") or ""),
        )
        return request_context, False

    if (
        not isinstance(next_ec, ExecutionContext)
        or next_ec.project_id != current_ec.project_id
        or next_ec.root_revision != current_ec.root_revision
        or next_ec.authority_revision == current_ec.authority_revision
    ):
        log_event(
            logger,
            logging.WARNING,
            component="ai.router.worktree",
            event="ai.router.worktree_transition_rejected",
            message="Rejected worktree transition outside captured project revision.",
            status="rejected",
            data={"reason": "authority_invariant_mismatch"},
            request_id=str(getattr(runtime, "request_id", "") or ""),
            session_id=str(getattr(runtime, "session_id", "") or ""),
        )
        return request_context, False

    root_changed = (
        next_ec.root_id != current_ec.root_id or next_ec.root_path != current_ec.root_path
    )
    if root_changed and getattr(runtime, "prompt_execution_context", None) is None:
        runtime.prompt_execution_context = current_ec
    # Clear continuation_context and continuation_checkpoint for the remainder of
    # this turn so any later human or resource wait stays on the live waiter
    # instead of freezing against the pre-switch submission authority; the next
    # turn starts natively on the new worktree with full pause/resume support.
    next_request_context = replace(
        request_context,
        execution_context=next_ec,
        continuation_context=None,
        workspace_root_present=bool(next_ec.root_path),
    )
    runtime.request_context = next_request_context
    runtime.continuation_checkpoint = None
    setter = getattr(getattr(runtime, "operation_admission", None), "set_execution_context", None)
    if callable(setter):
        setter(next_ec)
    inference_setter = getattr(
        getattr(runtime, "inference_admission", None), "set_authority_revision", None
    )
    if callable(inference_setter):
        inference_setter(next_ec.authority_revision)
    if root_changed and isinstance(read_snapshot_cache, dict):
        read_snapshot_cache.clear()
    log_event(
        logger,
        logging.INFO,
        component="ai.router.worktree",
        event="ai.router.worktree_root_transitioned",
        message="Rebound active chat turn to updated Git worktree authority.",
        status="success",
        data={
            "project_id": next_ec.project_id,
            "root_id": next_ec.root_id or "",
            "root_changed": root_changed,
        },
        request_id=str(getattr(runtime, "request_id", "") or ""),
        session_id=str(getattr(runtime, "session_id", "") or ""),
    )
    return next_request_context, root_changed
