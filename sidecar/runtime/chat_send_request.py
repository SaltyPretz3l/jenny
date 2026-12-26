"""Parsing phases of ``chat.send``: what the request asks for, before any context is built.

``build_chat_send_response`` (in ``sidecar.runtime.chat``) calls these in order.
Nothing here is patched by tests through the chat hub; the phases that read hub
names (``sanitize_semantic_message``, ``resolve_current_date``, ``ChatRequestContext``)
stay in ``chat.py``.
"""

from __future__ import annotations

import dataclasses
from typing import TYPE_CHECKING, Any, NamedTuple

from sidecar.ai.memory.contracts import MemoryPolicy
from sidecar.ai.tools.handoff_preparation import (
    HandoffPreparation,
    handoff_preparation_from_params,
)
from sidecar.runtime.chat_continuation_input import continuation_request_state_from_params
from sidecar.runtime.chat_helpers import extract_latest_user_content
from sidecar.runtime.chat_normalization import (
    approved_plan_from_params,
    memory_policy_from_params,
    normalize_context_blocks,
    normalize_messages,
    plan_mode_from_params,
    propose_request_from_params,
    runtime_helpers_background_from_params,
    runtime_helpers_fork_from_params,
    runtime_helpers_resume_from_params,
    runtime_helpers_write_from_params,
    runtime_policy_flags_from_params,
    session_role_from_params,
    session_start_date_from_params,
)
from sidecar.runtime.vision_attachments import normalize_media_attachments

if TYPE_CHECKING:
    from sidecar.ai.engines.media_input import AudioClip, VideoStills
    from sidecar.runtime.chat_continuation_resume import HydratedBeforeToolDispatchResume
    from sidecar.runtime.chat_models import RuntimeHelper
    from sidecar.runtime.continuation_context import ContinuationContext
    from sidecar.runtime.execution_context import ExecutionContext
    from sidecar.runtime.helper_specialist import OfferedSpecialist


class _ChatSendInputs(NamedTuple):
    """Values read from ``chat.send`` params before any request context exists.

    ``_read_chat_send_inputs`` builds it once; ``_build_request_context`` turns it
    (with the rest of the params) into the ``ChatRequestContext`` and the router
    hand-off reads ``messages``, ``latest_user_content`` and ``memory_policy``.
    """

    messages: list[dict[str, object]]
    context_blocks: list[dict[str, str]]
    latest_user_content: str
    image_attachments: list[dict[str, object]]
    audio_clips: tuple[AudioClip, ...]
    videos: tuple[VideoStills, ...]
    plan_mode: bool
    approved_plan: dict[str, Any] | None
    propose_mode: bool
    live_suggestions: tuple[dict[str, str], ...]
    reasoning_effort: str | None
    session_start_date: str | None
    memory_policy: MemoryPolicy | None
    execution_context: ExecutionContext | None
    logical_turn_id: str
    continuation_context: ContinuationContext | None
    runtime_continuation_resume: HydratedBeforeToolDispatchResume | None
    inference_budget_required: bool
    runtime_child_read_only: bool
    runtime_helpers_enabled: bool
    runtime_helpers_background: bool
    runtime_helpers_resume: bool
    runtime_helpers_write: bool
    runtime_helpers_fork: bool
    runtime_helpers_specialists: tuple[OfferedSpecialist, ...]
    tool_hooks: tuple[str, ...]
    runtime_helper: RuntimeHelper | None
    session_offline_lockdown: bool
    downloads_blocked: bool
    handoff_preparation: HandoffPreparation | None
    session_role: str | None


class _AgentIdentity(NamedTuple):
    """Who is running this turn: the agent, its parent, depth and surface."""

    agent_id: str
    parent_agent_id: str | None
    agent_depth: int
    agent_surface: str
    parent_approval_plan_hash: str


def _offered_specialists(params: dict[str, Any], enabled: bool) -> tuple[OfferedSpecialist, ...]:
    if params.get("runtime_helpers_specialists") is None:
        return ()
    from sidecar.runtime.helper_specialist import offered_specialists_from_params  # on use

    return offered_specialists_from_params(params, enabled)


def _tool_hooks(params: dict[str, Any]) -> tuple[str, ...]:
    if "tool_hooks" not in params:
        return ()
    from sidecar.runtime.tool_hook_admission import tool_hooks_from_params

    return tool_hooks_from_params(params)


def _read_chat_send_inputs(
    params: dict[str, Any],
    *,
    request_id: str,
    session_id: str | None,
    config: Any,
    stream_notifications: bool,
) -> _ChatSendInputs:
    """Read and validate the history and request options; a bad value raises ValueError."""
    messages = normalize_messages(params.get("messages"))
    # Trusted, typed context channel — see normalize_context_blocks. These
    # deliberately do NOT ride params.messages: the semantic admission gate
    # rejects every system row on untrusted request history, which is
    # exactly why the old splice-into-history overlays were inert.
    context_blocks = normalize_context_blocks(params.get("context_blocks"))
    latest_user_content = extract_latest_user_content(params.get("messages"))
    image_attachments, audio_clips, videos = normalize_media_attachments(
        params.get("attachments"), config=config
    )
    plan_mode = plan_mode_from_params(params)
    approved_plan = approved_plan_from_params(params)
    propose_mode, live_suggestions, reasoning_effort = propose_request_from_params(params)
    session_start_date = session_start_date_from_params(params)
    memory_policy = memory_policy_from_params(params)
    (
        execution_context, logical_turn_id, continuation_context,
        runtime_continuation_resume,
    ) = continuation_request_state_from_params(
        params, request_id=request_id, session_id=session_id)
    (inference_budget_required, runtime_child_read_only,
     session_offline_lockdown, runtime_helpers_enabled,
     runtime_helper) = runtime_policy_flags_from_params(
        params, execution_context, config, stream_notifications)
    runtime_helpers_background = runtime_helpers_background_from_params(
        params, runtime_helpers_enabled)
    runtime_helpers_resume = runtime_helpers_resume_from_params(params, runtime_helpers_enabled)
    runtime_helpers_write = runtime_helpers_write_from_params(params, runtime_helpers_enabled)
    handoff_preparation = handoff_preparation_from_params(params)
    session_role = session_role_from_params(params)
    return _ChatSendInputs(
        messages=messages,
        context_blocks=context_blocks,
        latest_user_content=latest_user_content,
        image_attachments=image_attachments,
        audio_clips=tuple(audio_clips),
        videos=tuple(videos),
        plan_mode=plan_mode,
        approved_plan=approved_plan,
        propose_mode=propose_mode,
        live_suggestions=live_suggestions,
        reasoning_effort=reasoning_effort,
        session_start_date=session_start_date,
        memory_policy=memory_policy,
        execution_context=execution_context,
        logical_turn_id=logical_turn_id,
        continuation_context=continuation_context,
        runtime_continuation_resume=runtime_continuation_resume,
        inference_budget_required=inference_budget_required,
        runtime_child_read_only=runtime_child_read_only,
        runtime_helpers_enabled=runtime_helpers_enabled,
        runtime_helpers_background=runtime_helpers_background,
        runtime_helpers_resume=runtime_helpers_resume,
        runtime_helpers_write=runtime_helpers_write,
        runtime_helpers_fork=runtime_helpers_fork_from_params(params, runtime_helpers_enabled),
        runtime_helpers_specialists=_offered_specialists(params, runtime_helpers_enabled),
        tool_hooks=_tool_hooks(params),
        runtime_helper=runtime_helper,
        session_offline_lockdown=session_offline_lockdown,
        downloads_blocked=session_offline_lockdown or params.get("downloads_blocked") is True,
        handoff_preparation=handoff_preparation,
        session_role=session_role,
    )


def _canonical_session_messages(params: dict[str, Any]) -> list[Any] | None:
    """The caller's canonical session history when it sent one (a list), else None."""
    messages = params.get("canonical_session_messages")
    return messages if isinstance(messages, list) else None


def _agent_identity_from_params(params: dict[str, Any], request_id: str) -> _AgentIdentity:
    """Read the agent id, parent, depth, surface and parent plan hash (all optional)."""
    agent_id = str(params.get("agent_id") or f"main@{request_id}").strip()
    parent_agent_id = str(params.get("parent_agent_id") or "").strip() or None
    try:
        agent_depth = int(params.get("agent_depth") or 0)
    except (TypeError, ValueError):
        agent_depth = 0
    agent_surface = str(params.get("agent_surface") or "main").strip() or "main"
    parent_approval_plan_hash = str(params.get("parent_approval_plan_hash") or "").strip()
    return _AgentIdentity(
        agent_id, parent_agent_id, max(agent_depth, 0), agent_surface, parent_approval_plan_hash
    )


def _workspace_root_present(stack: Any) -> bool:
    """Whether a workspace root is bound or configured (tools or agent workspace root)."""
    workspace_root = getattr(stack.context_builder, "workspace_root", None)
    workspace_root_present = workspace_root is not None
    if not workspace_root_present:
        raw_workspace_root = getattr(stack.config, "tools_workspace_root", None) or getattr(
            stack.config, "agent_workspace_root", None
        )
        workspace_root_present = bool(str(raw_workspace_root or "").strip())
    return workspace_root_present


def _effective_memory_policy(
    memory_policy: MemoryPolicy | None,
    params: dict[str, Any],
    messages: list[dict[str, object]],
) -> MemoryPolicy:
    """The memory policy this turn runs under: legacy learning context turns memory off.

    Otherwise the requested policy (or the default) with a recall query built from
    the user messages.
    """
    has_legacy_learning_context = (
        memory_policy is None and params.get("learning_context") is not None
    )
    if has_legacy_learning_context:
        return MemoryPolicy(enabled=False, capture="off", recall=False)
    return dataclasses.replace(
        memory_policy if memory_policy is not None else MemoryPolicy(),
        recall_query="\n".join(
            str(message.get("content") or "").strip()
            for message in messages
            if str(message.get("role") or "").strip().lower() == "user"
            and not str(message.get("kind") or "").strip()
            and str(message.get("content") or "").strip()
        )[-600:],
    )
