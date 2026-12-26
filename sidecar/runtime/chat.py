"""Chat request orchestration and backward-compatible re-exports.

This module is the wiring layer for the chat subsystem.  Heavy logic has
been extracted into sibling modules; this file re-exports the public
surface that downstream code imports from ``sidecar.runtime.chat``.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from sidecar.ai.container import BrainContainer
from sidecar.ai.context.builder import normalize_learned_lessons
from sidecar.ai.context.messages import sanitize_semantic_message
from sidecar.ai.context.prompt_cache import resolve_current_date
from sidecar.ai.context.runtime_overlays import build_dynamic_system_messages  # noqa: F401
from sidecar.ai.context.session_messages import bind_helper_guidance, reset_helper_guidance
from sidecar.ai.engines.vision_input import MAX_VISION_AGGREGATE_BYTES, VisionImage
from sidecar.ai.routing import vision_turn as _vision_turn
from sidecar.ai.routing.iteration_limits import (
    effective_sub_agent_concurrency_budget,
    effective_sub_agent_iteration_budget,
)
from sidecar.ai.tools.tool_call_healing import (
    bind_tool_call_healing,
    reset_tool_call_healing,
)
from sidecar.runtime.approval_plan import describe_approval_plan_changes  # noqa: F401
from sidecar.runtime.chat_helpers import (  # noqa: F401
    CHAT_INVALID_PARAMS,
    _decision_usage_payload,
    _fallback_usage_payload,
    attach_context_window,
    chat_error_notification,
    context_calibration_from_params,
    engine_supports_vision,
    estimate_text_tokens,
    idle_seconds_from_params,
    mode_from_params,
    notification_context,
    request_id_from_params,
    session_id_from_params,
    thinking_notification,
    tokenize_with_whitespace,
    tool_trim_mark_from_params,
    trace_id_from_params,
)

# ── Re-exports (preserve backward-compatible import paths) ──────────
from sidecar.runtime.chat_models import (  # noqa: F401
    ChatRequestContext,
    ChatRequestError,
    ChatResponse,
    RuntimeHelper,
    TerminalChatStateError,
    continuation_identity_from_params,
    inference_performance_enabled_for_config,
    inference_performance_from_params,
)
from sidecar.runtime.chat_normalization import (
    normalize_debug_options,
    normalize_interactive_response,
    normalize_tool_preferences,
    tool_preferences_require_sub_agent_fail_closed,
)
from sidecar.runtime.chat_send_request import (
    _agent_identity_from_params,
    _canonical_session_messages,
    _ChatSendInputs,
    _effective_memory_policy,
    _read_chat_send_inputs,
    _workspace_root_present,
)
from sidecar.runtime.chat_serialization import _serialize_loop_event  # noqa: F401
from sidecar.runtime.chat_tool_observations import (
    chat_response_with_tool_observations,
)
from sidecar.runtime.diagnostics import log_event
from sidecar.runtime.local_engine.request_context import (
    bind_chat_request_context,
    clear_chat_request_context,
)
from sidecar.runtime.multiplexer import TurnCancellationHandle
from sidecar.runtime.plan_usage_snapshot import attach_plan_usage, bind_live_plan_usage

if TYPE_CHECKING:
    from sidecar.ai.engines.base import VideoNote
    from sidecar.ai.engines.media_input import AudioClip, VideoStills

logger = logging.getLogger(__name__)
SKILL_INVOCATION_ID_PATTERN = re.compile(
    r"^(bundled|user|project)/[A-Za-z0-9_][A-Za-z0-9._-]*"
    r"(/[A-Za-z0-9_][A-Za-z0-9._-]*){0,7}$"
)


def _normalize_skill_invocation(
    value: Any,
    *,
    request_id: str,
    session_id: str | None,
) -> dict[str, str] | None:
    if value is None:
        return None
    skill_id = value.get("id") if isinstance(value, dict) else None
    if isinstance(skill_id, str) and SKILL_INVOCATION_ID_PATTERN.fullmatch(skill_id):
        return {"id": skill_id}
    log_event(
        logger,
        logging.INFO,
        component="runtime.chat",
        event="ai.skills.invocation_rejected",
        message="Ignored malformed skill invocation metadata.",
        status="rejected",
        request_id=request_id,
        session_id=session_id,
    )
    return None

# ── Moved-symbol re-exports (preserve backward-compatible import paths
# AND keep monkeypatch targets resolvable on this module's namespace) ──
from sidecar.runtime.chat_decision_render import (  # noqa: E402,F401
    _chat_response_from_decision,
)
from sidecar.runtime.chat_response_builders import (  # noqa: E402,F401
    _terminal_chat_response,
    _tool_failure_error_data,
)
from sidecar.runtime.chat_resume import (  # noqa: E402,F401
    _approval_audit_metadata_map,
    _approval_resume_call_window,
    _approval_resume_descriptor,
    _approval_resume_exhausted_factory,
    _build_live_approval_system_prompt,
    _build_live_approval_working_messages,
    _build_live_dynamic_system_messages,
    _is_live_dynamic_system_message,
    _validate_approval_plan_live_context,
    resume_chat_send_response_from_approval_plan,
)
from sidecar.runtime.chat_router import (  # noqa: E402
    _build_router_response,
)

# ── Orchestrator ────────────────────────────────────────────────────


def _maybe_refresh_repo_anchor(
    *,
    session_id: str | None,
    brain_container: BrainContainer,
    execution_context: Any | None = None,
) -> None:
    """Run-end: refresh this session's repo anchor (the next turn's delta base).

    Flag-gated (``repo_delta_resume_enabled``) and fail-closed. The service is
    imported lazily and never raises; this wrapper additionally guards the
    import and the workspace-root lookup so a failed refresh can never break a
    completed turn. Fires on every completion path, including approval-resume.
    """
    stack = brain_container.stack
    config = stack.config
    if not getattr(config, "repo_delta_resume_enabled", False):
        return
    if not str(session_id or "").strip():
        return
    try:
        from sidecar.ai.context.runtime_overlays import repo_delta_workspace_root
        from sidecar.ai.repo_delta.service import refresh_repo_anchor

        root = repo_delta_workspace_root(config, stack.router._context_builder, execution_context)
        if root is None:
            return

        refresh_repo_anchor(
            config=config,
            session_id=session_id,
            workspace_root=root,
        )
    except Exception as error:  # noqa: BLE001
        log_event(
            logger,
            logging.WARNING,
            component="runtime.chat",
            event="runtime.chat.repo_delta.refresh_failed",
            message="Repository anchor refresh failed closed.",
            status="error",
            session_id=session_id,
            data={"error_type": error.__class__.__name__},
        )


def _maybe_run_post_response_tasks(
    *,
    session_id: str | None,
    brain_container: BrainContainer,
    execution_context: Any | None = None,
) -> None:
    _maybe_refresh_repo_anchor(
        session_id=session_id,
        brain_container=brain_container,
        execution_context=execution_context,
    )


def _vision_inputs(
    image_attachments: list[dict[str, object]],
    audio_clips: tuple[AudioClip, ...],
    videos: tuple[VideoStills, ...],
    latest_user_content: str,
    refuse: Callable[[str], ChatRequestError],
) -> tuple[tuple[VisionImage, ...], str, VideoNote | None]:
    """Pick the turn's images (hand-attached, then a video's stills), their anchor text and
    the video's note; media with no anchor is refused."""
    hand_images: tuple[VisionImage, ...] = tuple(
        image for attachment in image_attachments
        if isinstance(image := attachment.get("_vision_image"), VisionImage)
    )
    video_stills = tuple(still for video in videos for still in video.stills)
    video_note = videos[0].note() if videos else None
    vision_images = hand_images + video_stills
    # Each set is capped on its own; together they must still fit one request's image budget.
    total_bytes = sum(image.decoded_bytes for image in vision_images)
    if video_stills and total_bytes > MAX_VISION_AGGREGATE_BYTES:
        raise refuse(_vision_turn.VIDEO_TOTAL_MESSAGE)
    vision_anchor_text = str(
        (sanitize_semantic_message({"role": "user", "content": latest_user_content}) or {}).get(
            "content", ""
        )
    ) if vision_images or audio_clips else ""
    if (vision_images or audio_clips) and not vision_anchor_text:
        anchor_message = (
            _vision_turn.VISION_ANCHOR_MESSAGE if hand_images
            else _vision_turn.VIDEO_ANCHOR_MESSAGE if video_stills
            else _vision_turn.AUDIO_ANCHOR_MESSAGE
        )
        raise refuse(anchor_message)
    return vision_images, vision_anchor_text, video_note


def _build_request_context(
    params: dict[str, Any],
    inputs: _ChatSendInputs,
    *,
    request_id: str,
    trace_id: str | None,
    session_id: str | None,
    brain_container: BrainContainer,
    approvals_pre_granted: bool,
    refuse: Callable[[str], ChatRequestError],
) -> ChatRequestContext:
    """Parse the remaining request options and build the turn's ``ChatRequestContext``.

    Refuses an image turn with no anchor text, and opens the turn's diagnostics
    record once the agent identity is known.
    """
    stack = brain_container.stack
    from sidecar.ai.routing.tool_quotas import count_session_tool_results

    session_tool_call_count = count_session_tool_results(_canonical_session_messages(params))
    mode = mode_from_params(params, stack.config.mode)
    raw_tool_preferences = params.get("tool_preferences")
    tool_preferences = normalize_tool_preferences(raw_tool_preferences)
    debug_options = normalize_debug_options(params.get("debug_options"))
    turn_diagnostics = getattr(stack, "turn_diagnostics", None)
    vision_images, vision_anchor_text, video_note = _vision_inputs(
        inputs.image_attachments, inputs.audio_clips, inputs.videos,
        inputs.latest_user_content, refuse,
    )
    agent = _agent_identity_from_params(params, request_id)
    raw_interrupted_receipts = params.get("interrupted_turn_receipts")
    if turn_diagnostics is not None:
        turn_diagnostics.begin_turn(
            request_id=request_id,
            session_id=session_id,
            mode=mode,
            agent_id=agent.agent_id,
            debug_options=debug_options,
        )
    workspace_status = stack.context_builder.workspace_status()
    workspace_root_present = _workspace_root_present(stack)
    effective_memory_policy = _effective_memory_policy(
        inputs.memory_policy, params, inputs.messages
    )
    skill_invocation = _normalize_skill_invocation(
        params.get("skill_invocation"), request_id=request_id, session_id=session_id
    )
    from sidecar.ai.config_models import normalize_subagent_routing

    execution_context = inputs.execution_context
    request_context = ChatRequestContext(
        request_id=request_id,
        trace_id=trace_id,
        session_id=session_id,
        session_messages_enabled=(
            getattr(brain_container, "chat_workspace_session_messages", False) is True
        ),
        session_role=inputs.session_role,
        mode=mode,
        approvals_pre_granted=approvals_pre_granted,
        logical_turn_id=inputs.logical_turn_id,
        continuation_context=inputs.continuation_context,
        runtime_continuation_resume=inputs.runtime_continuation_resume,
        execution_context=execution_context,
        inference_budget_required=inputs.inference_budget_required,
        inference_performance=inference_performance_from_params(params),
        inference_performance_enabled=inference_performance_enabled_for_config(stack.config),
        runtime_helpers_enabled=inputs.runtime_helpers_enabled,
        runtime_helpers_background=inputs.runtime_helpers_background,
        runtime_helpers_resume=inputs.runtime_helpers_resume,
        runtime_helpers_write=inputs.runtime_helpers_write,
        runtime_helpers_fork=inputs.runtime_helpers_fork,
        runtime_helpers_specialists=inputs.runtime_helpers_specialists,
        tool_hooks=inputs.tool_hooks,
        runtime_helper=inputs.runtime_helper,
        memory_policy=effective_memory_policy,
        reasoning_effort=inputs.reasoning_effort,
        subagent_routing=(normalize_subagent_routing(params['subagent_routing'])
                          if 'subagent_routing' in params else None),
        session_start_date=inputs.session_start_date,
        current_date=resolve_current_date(),
        plan_mode=inputs.plan_mode,
        propose_mode=inputs.propose_mode,
        suggested_changes_context=inputs.live_suggestions,
        read_only=(
            inputs.plan_mode
            or inputs.propose_mode
            or inputs.runtime_child_read_only
            or agent.agent_surface != "main"
        ),
        approved_plan=inputs.approved_plan,
        tool_preferences=tool_preferences,
        approval_mode=(
            "auto_run"
            if str(params.get("approval_mode") or "").strip() == "auto_run"
            else "prompt"
        ),
        session_offline_lockdown=inputs.session_offline_lockdown,
        downloads_blocked=inputs.downloads_blocked,
        handoff_preparation=inputs.handoff_preparation,
        sub_agent_tool_preferences_fail_closed=(
            tool_preferences_require_sub_agent_fail_closed(raw_tool_preferences)
        ),
        workspace_root_present=(
            execution_context.workspace_root_present
            if execution_context is not None
            else workspace_root_present
        ),
        workspace_instruction_present=workspace_status.instruction_file_present,
        debug_options=debug_options,
        interrupted_turn_receipts=(
            raw_interrupted_receipts if isinstance(raw_interrupted_receipts, dict) else None
        ),
        context_blocks=tuple(inputs.context_blocks),
        context_calibration=context_calibration_from_params(params),
        tool_trim_mark=tool_trim_mark_from_params(params),
        idle_seconds=idle_seconds_from_params(params),
        skill_invocation=skill_invocation,
        vision_images=vision_images,
        audio_clips=inputs.audio_clips,
        video_note=video_note,
        vision_anchor_text=vision_anchor_text,
        vision_token_surcharge=(
            _vision_turn.vision_token_surcharge(
                vision_images, _vision_turn.image_token_limit(stack.engine)
            )
            + _vision_turn.audio_token_surcharge(inputs.audio_clips)
        ),
        session_tool_call_count=session_tool_call_count,
        agent_id=agent.agent_id,
        parent_agent_id=agent.parent_agent_id,
        agent_depth=agent.agent_depth,
        agent_surface=agent.agent_surface,
        parent_approval_plan_hash=agent.parent_approval_plan_hash,
        sub_agent_iteration_budget=effective_sub_agent_iteration_budget(stack.config),
        sub_agent_concurrency_budget=effective_sub_agent_concurrency_budget(stack.config),
    )
    if inputs.runtime_helper is None:
        return request_context
    # Row 257 1B: a helper session's own request runs as a sub-agent (read-only unless it writes).
    from sidecar.ai.routing.helper_request_context import helper_request_context

    return helper_request_context(
        request_context, config=stack.config, task=inputs.latest_user_content,
        memory=getattr(stack, "memory_service", None),
    )


def _bind_helper_request(session_id: Any, helper: RuntimeHelper | None) -> Callable[[], None]:
    """Bind what only a helper's own request has; the result undoes it.

    Row 257 1D: its parent's messages are guidance. Wave 5: a specialist keeps its own notes.
    """
    from sidecar.ai.tools.own_notes import bind_own_notes, reset_own_notes

    parent = "" if helper is None else helper.parent_session_id
    guidance = bind_helper_guidance(str(session_id or "") if parent else "", parent)
    memory = getattr(getattr(helper, "specialist", None), "memory", None)
    notes = bind_own_notes(memory is not None)

    def reset() -> None:
        reset_own_notes(notes)
        reset_helper_guidance(guidance)

    return reset


def _refuse_unservable_request(
    params: dict[str, Any],
    request_context: ChatRequestContext,
    stack: Any,
    refuse: Callable[[str], ChatRequestError],
) -> None:
    """Refuse a malformed interactive response, or media sent to an engine that cannot take it."""
    # Unified mode: any turn may answer a clarifying question.
    # interactive_response present-but-None-after-normalize means a
    # malformed payload.
    if (
        "interactive_response" in params
        and params.get("interactive_response") is not None
        and normalize_interactive_response(params) is None
    ):
        raise refuse("interactive_response payload is invalid.")
    if request_context.video_note is not None and not engine_supports_vision(stack.engine):
        raise refuse(_vision_turn.VIDEO_REFUSAL_MESSAGE)
    if request_context.vision_images and not engine_supports_vision(stack.engine):
        raise refuse(_vision_turn.VISION_REFUSAL_MESSAGE)
    if request_context.audio_clips and not _vision_turn.engine_supports_audio(stack.engine):
        raise refuse(_vision_turn.AUDIO_REFUSAL_MESSAGE)


def build_chat_send_response(
    message_id: Any,
    params: Any,
    *,
    approvals_pre_granted: bool,
    brain_container: BrainContainer,
    invalid_params_code: int,
    stream_notifications: bool = False,
    notification_writer: Any | None = None,
    approval_reader: Any | None = None,
    approval_reader_factory: Any | None = None,
    approval_timeout_seconds: float = 30.0,
    approval_writer: Any | None = None,
    cancel_handle: TurnCancellationHandle | None = None,
    canonical_seq_state: dict[str, int] | None = None,
) -> ChatResponse:
    request_id = request_id_from_params(params, message_id)
    trace_id = trace_id_from_params(params, message_id)
    session_id = session_id_from_params(params)

    def _refuse(message: str) -> ChatRequestError:
        """The invalid-params refusal for this request, carrying its ids."""
        return ChatRequestError(
            request_id=request_id,
            trace_id=trace_id,
            session_id=session_id,
            code=CHAT_INVALID_PARAMS,
            message=message,
            rpc_code=invalid_params_code,
            retryable=False,
        )

    if not isinstance(params, dict):
        raise _refuse("chat.send params must be an object")

    stack = brain_container.stack
    try:
        if cancel_handle is not None:
            cancel_handle.raise_if_cancelled()
        inputs = _read_chat_send_inputs(
            params,
            request_id=request_id,
            session_id=session_id,
            config=stack.config,
            stream_notifications=stream_notifications,
        )
    except ValueError as error:
        raise _refuse(str(error)) from error
    request_context = _build_request_context(
        params,
        inputs,
        request_id=request_id,
        trace_id=trace_id,
        session_id=session_id,
        brain_container=brain_container,
        approvals_pre_granted=approvals_pre_granted,
        refuse=_refuse,
    )
    bind_chat_request_context(
        stack.engine,
        request_context=request_context,
        runtime_config=stack.config,
        diagnostics_store=getattr(stack, "turn_diagnostics", None),
    )
    healing_token = bind_tool_call_healing(stack.config)
    reset_helper_request = _bind_helper_request(session_id, inputs.runtime_helper)
    try:
        bind_live_plan_usage(
            stack.engine, writer=notification_writer if stream_notifications else None,
            session_id=session_id,
        )
        _refuse_unservable_request(params, request_context, stack, _refuse)
        learned_lessons = (
            None
            if inputs.memory_policy is not None
            else normalize_learned_lessons(params.get("learning_context"))
        )

        return chat_response_with_tool_observations(
            _build_router_response(
                request_context=request_context,
                latest_user_content=inputs.latest_user_content,
                messages=inputs.messages,
                brain_container=brain_container,
                learned_lessons=learned_lessons,
                canonical_session_messages=_canonical_session_messages(params),
                session_title=str(params.get("session_title") or "").strip(),
                invalid_params_code=invalid_params_code,
                stream_notifications=stream_notifications,
                notification_writer=notification_writer,
                electron_tool_reader=approval_reader,
                electron_tool_reader_factory=approval_reader_factory,
                electron_tool_writer=approval_writer,
                cancel_handle=cancel_handle,
                canonical_seq_state=canonical_seq_state,
            ),
            stack,
        )
    except ChatRequestError as error:
        # Router/tool-loop terminal errors (a ChatGPT 429 among them) leave
        # this scope as ChatRequestError and only become `chat.error` in
        # chat_error_notification, after the request context is cleared
        # below. That helper merges error.data top-level, so carrying the
        # stashed plan-usage snapshot on the error is what puts
        # `chat.error.plan_usage` on the wire for the limit banner.
        if error.data is None:
            error.data = {}
        attach_plan_usage(error.data, stack.engine)
        raise
    except _vision_turn.VisionAnchorError as error:
        raise _refuse(str(error)) from error
    finally:
        reset_helper_request()
        reset_tool_call_healing(healing_token)
        clear_chat_request_context(stack.engine, request_id=request_id)
