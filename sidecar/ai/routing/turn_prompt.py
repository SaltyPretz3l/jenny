"""The turn's system prompt and trailing turn-context row, built for a set of tool statuses."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from sidecar.ai.config_models import uses_minimal_system_prompt
from sidecar.ai.context.builder import (
    diagram_guidance_kwargs,
    request_workspace_root_kwargs,
)
from sidecar.ai.routing.system_messages import (
    render_turn_context_row,
    trailing_turn_context_enabled,
)
from sidecar.ai.tools import assembly as _tool_assembly
from sidecar.runtime.chat_models import ChatRequestContext


@dataclass(frozen=True)
class TurnPromptInput:
    kernel: Any
    request_context: ChatRequestContext
    learned_lessons: list[Any] | None
    prompt_cache_enabled: bool
    pinned_current_date: str
    latest_user_content: str
    # Electron context blocks that ride the trailing turn-context row.
    trailing_context_blocks: tuple[Any, ...] = ()


def count_full_tool_schemas(tool_payload: list[dict[str, Any]]) -> int:
    """Count schemas carrying provider-facing argument contracts."""
    return sum(1 for schema in tool_payload if "parameters" in schema)


def build_system_prompt_for_statuses(
    context: TurnPromptInput,
    tool_statuses: tuple[Any, ...],
) -> Any:
    kernel = context.kernel
    kwargs = {
        "learned_lessons": context.learned_lessons,
        "session_start_date": context.request_context.session_start_date,
        "current_date": context.pinned_current_date,
        "tool_statuses": list(tool_statuses),
        "latest_user_content": context.latest_user_content,
        "engine_type": kernel._config.engine_type,
        "subagent_routing": getattr(context.request_context, "subagent_routing", None),
        "native_tool_schemas": _tool_assembly.engine_receives_native_tool_schemas(
            getattr(kernel, "_engine", None)
        ),
        "include_skills": False,
        "include_bootstrap": not uses_minimal_system_prompt(kernel._config),
        "workspace_manifest_enabled": bool(
            getattr(kernel._config, "tools_workspace_manifest_enabled", False)
        ),
        "defer_turn_context": trailing_turn_context_enabled(kernel._config),
    }
    # The request authority's root (None = explicitly unbound) governs every
    # workspace-derived prompt block; see request_workspace_root_kwargs.
    kwargs.update(request_workspace_root_kwargs(
        kernel._config, getattr(context.request_context, "execution_context", None),
    ))
    # One diagram language, chosen the same way here and on an approval resume.
    kwargs.update(diagram_guidance_kwargs(kernel._config))
    if context.prompt_cache_enabled:
        return kernel._context_builder.build_system_prompt(
            kernel._config.system_prompt,
            cache_aware=True,
            **kwargs,
        )
    return str(
        kernel._context_builder.build_system_prompt(
            kernel._config.system_prompt,
            **kwargs,
        )
    )


def build_turn_context_row_for_statuses(
    context: TurnPromptInput,
    tool_statuses: tuple[Any, ...],
) -> dict[str, object] | None:
    """The trailing turn-context row for this request, or ``None`` when off."""
    kernel = context.kernel
    return render_turn_context_row(
        kernel._context_builder,
        kernel._config,
        tool_statuses=tool_statuses,
        latest_user_content=context.latest_user_content,
        trailing_context_blocks=context.trailing_context_blocks,
        root_kwargs=request_workspace_root_kwargs(
            kernel._config, getattr(context.request_context, "execution_context", None)
        ),
        skill_invocation=getattr(context.request_context, "skill_invocation", None),
        execution_context=getattr(context.request_context, "execution_context", None),
    )


__all__ = [
    "TurnPromptInput",
    "build_system_prompt_for_statuses",
    "build_turn_context_row_for_statuses",
    "count_full_tool_schemas",
]
