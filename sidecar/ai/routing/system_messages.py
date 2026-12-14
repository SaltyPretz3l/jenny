"""Shared request system-message assembly helpers."""

from __future__ import annotations

import logging
from collections.abc import Mapping, Sequence
from typing import Any

from sidecar.ai.context.always_on_memories import with_always_on_message
from sidecar.ai.context.messages import build_context_block_system_messages
from sidecar.ai.context.prompt_modes import (
    append_approved_plan_runtime_overlay,
    append_mode_runtime_overlays,
)
from sidecar.ai.context.runtime_overlays import (
    RuntimeOverlayLogContext,
    append_model_identity_runtime_system_message,
    append_session_environment_runtime_system_message,
    build_dynamic_system_messages,
    build_invoked_skill_message,
    runtime_clock_line,
)
from sidecar.ai.context.skill_mentions import latest_user_text
from sidecar.ai.context.turn_context import (
    build_turn_context_row,
    fold_runtime_messages,
    is_trailing_runtime_message,
    place_turn_context_row,
    split_context_blocks,
    trailing_turn_context_enabled,
)

logger = logging.getLogger(__name__)


def build_leading_runtime_overlays(  # noqa: PLR0913
    kernel: Any,
    request_context: Any,
    *,
    tool_payload: Sequence[Mapping[str, Any]],
    request_id: str = "",
    session_id: str | None = None,
    log_logger: logging.Logger | None = None,
    component: str = "ai.router",
) -> list[str]:
    """Build the session-stable leading runtime overlays shared by send and preview."""
    active_logger = log_logger or logger
    overlays: list[str] = []
    append_mode_runtime_overlays(
        overlays, request_context=request_context, config=kernel._config
    )
    if not bool(getattr(request_context, "plan_mode", False)):
        append_approved_plan_runtime_overlay(
            overlays,
            approved_plan=getattr(request_context, "approved_plan", None),
        )
    append_model_identity_runtime_system_message(
        overlays,
        config=kernel._config,
        log_context=RuntimeOverlayLogContext(
            logger=active_logger,
            component=component,
            event="ai.router.model_identity_overlay_failed",
            request_id=request_id,
            session_id=session_id,
        ),
    )
    append_session_environment_runtime_system_message(
        overlays,
        config=kernel._config,
        context_builder=kernel._context_builder,
        execution_context=getattr(request_context, "execution_context", None),
        tool_schemas=list(tool_payload),
        session_id=session_id,
        log_context=RuntimeOverlayLogContext(
            logger=active_logger,
            component=component,
            event="ai.router.session_environment_overlay_failed",
            request_id=request_id,
            session_id=session_id,
        ),
    )
    return overlays


def grep_search_callable_this_turn(tool_statuses: Any) -> bool:
    """True when ``grep_search`` is available and not deferred on this turn."""
    return any(
        getattr(status, "name", None) == "grep_search"
        and getattr(status, "available", False) is True
        and getattr(status, "deferred", False) is not True
        for status in (tool_statuses or ())
    )


def filter_redundant_codebase_blocks(
    context_blocks: Any,
    tool_statuses: Any,
) -> tuple[Any, ...]:
    """Drop heuristic ``codebase`` grounding blocks when ``grep_search`` is callable."""
    blocks = tuple(context_blocks or ())
    if not blocks or not grep_search_callable_this_turn(tool_statuses):
        return blocks
    return tuple(
        block
        for block in blocks
        if not (isinstance(block, Mapping) and str(block.get("kind") or "").strip() == "codebase")
    )


def build_request_system_messages(  # noqa: PLR0913
    kernel: Any,
    *,
    base_system_prompt: str,
    tool_statuses: tuple[Any, ...],
    runtime_system_messages: list[str] | None = None,
    personality_rendered: bool = False,
    is_sub_agent: bool = False,
    skill_invocation: dict[str, str] | None = None,
    context_block_messages: Sequence[dict[str, object]] = (),
    history: Sequence[dict[str, object]] = (),
    turn_context_row: Mapping[str, Any] | None = None,
    execution_context: Any | None = None,
    latest_user_content: str | None = None,
) -> list[dict[str, object]]:
    """Assemble the request: prompt block, typed context rows, history.

    Electron's typed context overlays (active file / @-mentions, git,
    personality, codebase, linked-session recall) join the TRUSTED system tier
    after the prompt and runtime overlays and BEFORE semantic history, so they
    sit ahead of any pinned compaction summary (derived, untrusted). They
    cannot arrive via history: compact_semantic_messages rejects system rows on
    untrusted request history.

    With a trailing *turn_context_row* (``turn_context.py``) the per-turn
    runtime overlays fold into that row, which goes before the latest user
    message; the caller has already moved the per-turn context kinds and the
    invoked skill (``render_turn_context_row``) into it.

    *latest_user_content* (default: the last user row of *history*) lets a
    skill named mid-message with ``/<command>`` apply when no explicit
    invocation came with the request.
    """
    if latest_user_content is None:
        latest_user_content = latest_user_text(history)
    messages: list[dict[str, object]] = [{"role": "system", "content": base_system_prompt}]
    messages.extend(
        build_dynamic_system_messages(
            context_builder=kernel._context_builder,
            config=kernel._config,
            tool_statuses=tool_statuses,
            personality_rendered=personality_rendered,
            is_sub_agent=is_sub_agent,
            skill_invocation=skill_invocation if turn_context_row is None else None,
            execution_context=execution_context,
            latest_user_content=latest_user_content if turn_context_row is None else "",
        )
    )
    runtime = list(runtime_system_messages or [])
    if turn_context_row is not None:
        turn_context_row = fold_runtime_messages(
            turn_context_row, [text for text in runtime if is_trailing_runtime_message(text)]
        )
        runtime = [text for text in runtime if not is_trailing_runtime_message(text)]
    messages = kernel._context_builder.insert_runtime_system_messages(messages, runtime)
    messages.extend(context_block_messages)
    messages.extend(history)
    if turn_context_row is None:
        return messages
    return place_turn_context_row(messages, turn_context_row)


def render_turn_context_row(  # noqa: PLR0913
    context_builder: Any,
    config: Any,
    *,
    tool_statuses: Any,
    latest_user_content: str,
    trailing_context_blocks: Any,
    root_kwargs: dict[str, Any],
    skill_invocation: dict[str, str] | None = None,
    execution_context: Any | None = None,
) -> dict[str, object] | None:
    """The row's base parts, in order: per-turn prompt sections, the per-turn
    Electron context blocks, the invoked skill, the clock line. Runtime
    overlays fold in later through ``insert_runtime_system_messages``. ``None``
    when the flag is off.

    The invoked skill changes with every invocation; in the leading run it
    would re-prefill the whole conversation on the turn that uses it and again
    on the next. Here it is read as user-role context the user asked for.
    """
    if not trailing_turn_context_enabled(config):
        return None
    filtered_trailing = filter_redundant_codebase_blocks(trailing_context_blocks, tool_statuses)
    has_electron_git_block = any(
        isinstance(block, Mapping) and str(block.get("kind") or "").strip() == "git"
        for block in filtered_trailing
    )
    # Duck-typed builders without the per-turn split contribute no sections.
    section_builder = getattr(context_builder, "build_turn_context_sections", None)
    if callable(section_builder):
        section_kwargs: dict[str, Any] = {
            "tool_statuses": None if tool_statuses is None else list(tool_statuses),
            "latest_user_content": latest_user_content,
            "workspace_manifest_enabled": bool(
                getattr(config, "tools_workspace_manifest_enabled", False)
            ),
            **root_kwargs,
        }
        if has_electron_git_block:
            section_kwargs["workspace_manifest_include_git"] = False
        sections = section_builder(**section_kwargs)
    else:
        sections = ()
    blocks = build_context_block_system_messages(
        filtered_trailing, include_personality=False
    )
    invoked_skill = build_invoked_skill_message(
        context_builder=context_builder,
        config=config,
        skill_invocation=skill_invocation,
        execution_context=execution_context,
        latest_user_content=latest_user_content,
    )
    clock = runtime_clock_line() if getattr(config, "use_24_hour_time", False) is True else ""
    return build_turn_context_row(
        [*sections, *(str(block.get("content") or "") for block in blocks), invoked_skill, clock]
    )


__all__ = [
    "build_leading_runtime_overlays",
    "build_request_system_messages",
    "filter_redundant_codebase_blocks",
    "grep_search_callable_this_turn",
    "render_turn_context_row",
    "split_context_blocks",
    "trailing_turn_context_enabled",
    "with_always_on_message",
]
