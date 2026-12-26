"""Runtime-only system message helpers for prompt assembly."""

from __future__ import annotations

import logging
import os
import sys
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from sidecar.ai import config_models, personality
from sidecar.ai.context import (
    ContextBuilder,
    runtime_message_markers,
)
from sidecar.ai.context.builder_skills import request_skill_authority
from sidecar.ai.context.skill_mentions import requests_engineering_review
from sidecar.ai.context.turn_context import trailing_turn_context_enabled
from sidecar.ai.host_policy import host_policy_is_enforced
from sidecar.ai.memory.service import MemoryService
from sidecar.runtime.diagnostics import log_event

if TYPE_CHECKING:
    from sidecar.runtime.execution_context import ExecutionContext

PROMPT_MEMORY_RECALL_LIMIT = 5


@dataclass(frozen=True)
class RuntimeOverlayLogContext:
    logger: logging.Logger
    component: str
    event: str
    request_id: str
    session_id: str | None


# Engine types that run local inference; the skill index is opt-in there.
_LOCAL_INFERENCE_ENGINE_TYPES = frozenset({"ollama", "vllm", "openai-compatible"})

def build_dynamic_system_messages(  # noqa: PLR0913
    *,
    context_builder: ContextBuilder,
    config: Any,
    tool_statuses: Iterable[Any] | None = None,
    personality_rendered: bool = False,
    is_sub_agent: bool = False,
    skill_invocation: dict[str, str] | None = None,
    execution_context: Any | None = None,
    latest_user_content: str = "",
) -> list[dict[str, object]]:
    """Build cache-unstable personality and skill overlays for a request.

    Exactly one ``## Personality`` system message rides a non-minimal turn.
    When Electron sent a personality context block the caller renders it there
    (with the compiled Voice/About/Notes sections) and passes
    ``personality_rendered=True``; this builder then stays silent. With no
    block — no workspace, or a turn that omitted it — the bare heading plus
    name/precedence line is emitted here so the model always knows its name.
    The ChatGPT minimal profile emits neither.

    With an *execution_context* the skill index, the invoked skill and the
    auto-index policy come from that request's skill authority; without one
    they come from the builder's startup scopes and *config*.
    """
    messages: list[dict[str, object]] = []
    if (
        not personality_rendered
        and not is_sub_agent
        and not config_models.uses_minimal_system_prompt(config)
    ):
        messages.append(
            {
                "role": "system",
                "content": personality.build_personality_system_message(
                    getattr(config, "assistant_name", None),
                    "",
                    ui_language=getattr(config, "ui_language", "en"),
                ),
            }
        )

    statuses = list(tool_statuses) if tool_statuses is not None else None
    authority = request_skill_authority(config, execution_context)
    # Duck-typed builders in tests do not accept the keyword; pass it only when set.
    skill_kwargs: dict[str, Any] = {} if authority is None else {"skill_authority": authority}
    # Missing attribute = legacy caller without a policy: keep rendering.
    raw_policy = (
        getattr(config, "skills_auto_index", None) if authority is None else authority.auto_index
    )
    policy = "on" if raw_policy is None else raw_policy
    if policy not in {"auto", "on", "off"}:
        policy = "auto"
    engine_type = str(getattr(config, "engine_type", "") or "").strip().lower()
    auto_index_enabled = policy == "on" or (
        policy == "auto" and engine_type not in _LOCAL_INFERENCE_ENGINE_TYPES
    )
    skills_message = (
        context_builder.build_skills_system_message(tool_statuses=statuses, **skill_kwargs)
        if auto_index_enabled
        else ""
    )
    if skills_message:
        messages.append({"role": "system", "content": skills_message})
    invoked_skill_message = build_invoked_skill_message(
        context_builder=context_builder,
        config=config,
        skill_invocation=skill_invocation,
        execution_context=execution_context,
        latest_user_content=latest_user_content,
    )
    if invoked_skill_message:
        messages.append({"role": "system", "content": invoked_skill_message})
    return messages


def build_invoked_skill_message(
    *,
    context_builder: Any,
    config: Any,
    skill_invocation: dict[str, str] | None,
    execution_context: Any | None = None,
    latest_user_content: str = "",
) -> str:
    """The ``## Invoked Skill`` section for this request, or ``""``.

    It changes with every invocation, so with a trailing turn-context row it
    rides that row (``render_turn_context_row``) instead of the leading run.
    Without an explicit invocation, a skill the user named mid-message with
    ``/<command>`` in *latest_user_content* is applied the same way.
    """
    builder_name = (
        "build_invoked_skill_system_message" if skill_invocation
        else "build_mentioned_skill_system_message" if latest_user_content else ""
    )
    invoked_builder = getattr(context_builder, builder_name, None) if builder_name else None
    if not callable(invoked_builder):
        return ""
    authority = request_skill_authority(config, execution_context)
    # Duck-typed builders in tests do not accept the keyword; pass it only when set.
    skill_kwargs: dict[str, Any] = {} if authority is None else {"skill_authority": authority}
    subject = skill_invocation or latest_user_content
    explicit = str(invoked_builder(subject, **skill_kwargs) or "")
    if explicit or skill_invocation or not requests_engineering_review(latest_user_content):
        return explicit
    policy = (
        getattr(config, "skills_auto_index", None) if authority is None else authority.auto_index
    )
    review = getattr(context_builder, "build_review_skill_system_message", None)
    if policy not in {"auto", "on"} or not callable(review) or host_policy_is_enforced(config):
        return ""
    return str(review(**skill_kwargs) or "")


def build_prompt_memory_recall_system_message(  # noqa: PLR0913 - one overlay, six inputs.
    *,
    context_builder: ContextBuilder,
    memory_store: Any,
    latest_user_content: str,
    memory_policy: Any = None,
    log_context: RuntimeOverlayLogContext,
    session_id: str | None = None,
) -> str:
    """Recall and render approved memories as a runtime-only system overlay.

    ``session_id`` admits the chat's own chat-scope rows beside project and
    General rows; without it only shared rows are candidates.
    """
    if memory_policy is not None and not bool(getattr(memory_policy, "enabled", True)):
        return ""
    normalized_query = str(
        getattr(memory_policy, "recall_query", "") or latest_user_content or ""
    ).strip()
    if not normalized_query:
        return ""

    if memory_store is None:
        return ""
    try:
        service = (
            memory_store
            if isinstance(memory_store, MemoryService)
            else MemoryService(memory_store)
        )
        memories, recaps = service.recall_for_prompt_with_recaps(
            normalized_query,
            policy=memory_policy,
            limit=PROMPT_MEMORY_RECALL_LIMIT,
            scope_session_id=str(session_id or "") or None,
        )
    except Exception as error:  # noqa: BLE001
        log_event(
            log_context.logger,
            logging.WARNING,
            component=log_context.component,
            event=log_context.event,
            message="Memory prompt recall failed closed.",
            status="error",
            request_id=log_context.request_id,
            session_id=log_context.session_id,
            data={"error_type": type(error).__name__},
        )
        return ""

    if recaps:
        return context_builder.build_memory_recall_system_message(memories, recaps=recaps)
    return context_builder.build_memory_recall_system_message(memories)


def repo_delta_workspace_root(
    config: Any, context_builder: Any, execution_context: Any | None
) -> Path | str | None:
    """The root repository-delta reads and anchor writes use for one request.

    Same precedence as the session-environment block: hosted policy hides the
    root (``None``); a captured request authority wins, including an explicitly
    unbound root (``None``); otherwise the builder's startup root.
    """
    if host_policy_is_enforced(config):
        return None
    if execution_context is not None:
        return execution_context.root_path
    return context_builder.workspace_root


def append_repository_delta_runtime_system_message(  # noqa: PLR0913
    runtime_system_messages: list[str],
    *,
    config: Any,
    context_builder: ContextBuilder,
    session_id: str | None,
    log_context: RuntimeOverlayLogContext,
    execution_context: Any | None = None,
) -> None:
    """Append the one-shot ``<repository-delta>`` overlay when the repo moved.

    Flag-gated (``config.repo_delta_resume_enabled``) and fail-closed: the
    underlying service already swallows every error, but any import or
    attribute failure here also degrades to a no-op so a resume-orientation
    signal can never break a turn. The service is imported lazily so this
    module's static import fan-out (and the flag-off hot path) stays unchanged.
    The root is the request's (:func:`repo_delta_workspace_root`); no root, no delta.
    """
    if not getattr(config, "repo_delta_resume_enabled", False):
        return
    try:
        workspace_root = repo_delta_workspace_root(config, context_builder, execution_context)
        if workspace_root is None:
            return
        from sidecar.ai.repo_delta.service import build_repository_delta_block

        block = build_repository_delta_block(
            config=config,
            session_id=session_id,
            workspace_root=workspace_root,
        )
    except Exception as error:  # noqa: BLE001
        log_event(
            log_context.logger,
            logging.WARNING,
            component=log_context.component,
            event=log_context.event,
            message="Repository delta overlay failed closed.",
            status="error",
            request_id=log_context.request_id,
            session_id=log_context.session_id,
            data={"error_type": error.__class__.__name__},
        )
        return
    if block:
        runtime_system_messages.append(block)


_MODEL_IDENTITY_FIELD_MAX_CHARS = 120


def _render_model_identity_block(*, provider: str, model: str) -> str:
    """Render the ``## Runtime Model Identity`` block, or ``""`` when nothing is known.

    Reuses the same config fields ``build_model_identity_fingerprint``
    (``sidecar/runtime/approval_plan.py``) hashes -- ``provider``, ``model`` --
    so the prompt-visible identity always matches the fingerprinted one.
    Renders nothing when both ``provider`` and ``model`` are blank, since an
    identity with neither is not worth asserting. Each field is
    whitespace-collapsed and length-capped (``_MODEL_IDENTITY_FIELD_MAX_CHARS``)
    before rendering, since these are config-sourced strings and AGENTS.md 4/9
    still require this render to survive an oversized or newline-bearing value
    without bloating or corrupting the prompt.
    """
    provider = " ".join(str(provider or "").split())[:_MODEL_IDENTITY_FIELD_MAX_CHARS]
    model = " ".join(str(model or "").split())[:_MODEL_IDENTITY_FIELD_MAX_CHARS]
    if not provider and not model:
        return ""
    facts = [f"provider: {provider or 'unknown'}", f"model: {model or 'unknown'}"]
    return (
        f"{runtime_message_markers.MODEL_IDENTITY_HEADING}\n"
        f"{' | '.join(facts)}\n"
        "This is the authoritative identity of the model and engine currently serving "
        "this request; rely on it instead of guessing your own version or provider details."
    )


def append_model_identity_runtime_system_message(
    runtime_system_messages: list[str],
    *,
    config: Any,
    log_context: RuntimeOverlayLogContext,
) -> None:
    """Append the authoritative ``## Runtime Model Identity`` overlay for this request.

    Flag-gated (``config.model_identity_overlay_enabled``, default on) and
    fail-closed: any attribute-access failure degrades to a no-op so a
    self-identity signal can never break a turn. Built per-request (not cached
    at boot) so the block always reflects the engine/model actually serving the
    CURRENT request, which can change between turns.
    """
    if not getattr(config, "model_identity_overlay_enabled", True):
        return
    try:
        block = _render_model_identity_block(
            provider=str(getattr(config, "engine_type", "") or ""),
            model=str(getattr(config, "model", "") or ""),
        )
    except Exception as error:  # noqa: BLE001
        log_event(
            log_context.logger,
            logging.WARNING,
            component=log_context.component,
            event=log_context.event,
            message="Model identity overlay failed closed.",
            status="error",
            request_id=log_context.request_id,
            session_id=log_context.session_id,
            data={"error_type": error.__class__.__name__},
        )
        return
    if block:
        runtime_system_messages.append(block)


def _display_workspace_path(path: Path) -> str:
    """Render a workspace path with a ``~`` prefix when it is under home."""
    try:
        relative = path.relative_to(Path.home())
    except ValueError:
        return str(path)
    return "~" if not relative.parts else str(Path("~") / relative)


def _python_runtime_environment_status(config: Any) -> str:
    """Describe the managed Python runtime without triggering its build."""
    if not getattr(config, "tools_python_runtime_enabled", False):
        return "disabled"

    from sidecar.ai.tools.builtins.python_runtime.interpreter import (
        _ready_marker,
        _venv_dir,
    )

    if _ready_marker(_venv_dir(config)).exists():
        return "available"
    return "not built (first use may take minutes)"


_SHELL_EXECUTION_TOOL_NAMES = frozenset({"run_command", "run_temp_script"})


def _has_shell_execution_tool(tool_schemas: Any) -> bool:
    for schema in tool_schemas or ():
        if isinstance(schema, dict):
            name = str(schema.get("name") or "").strip()
            if name in _SHELL_EXECUTION_TOOL_NAMES:
                return True
    return False


def _tool_path_policy(config: Any, tool_schemas: Any = ()) -> str:
    if not _has_shell_execution_tool(tool_schemas):
        return ""
    if host_policy_is_enforced(config):
        return (
            "tool_path_policy: hosted tools are policy-gated; desktop executable "
            "discovery is disabled."
        )
    from sidecar.ai.tools.builtins.shell_command_result import _shell_name

    dialect = " Use cmd.exe syntax. Avoid head and semicolon separators." if (
        _shell_name() == "cmd.exe"
    ) else ""
    return (
        "tool_path_policy: shell commands get standard dev tools (git, python, node, npm, "
        "cargo, etc.) on PATH; use an absolute path for other binaries. "
        "Prefer git_diff and git_show. For shell Git patches use --no-ext-diff." + dialect
    )


def _render_session_environment_block(
    *,
    config: Any,
    context_builder: ContextBuilder,
    tool_schemas: Any,
    session_id: str | None,
    execution_context: ExecutionContext | None,
) -> str:
    """Render authoritative machine, workspace, and tool-surface facts."""
    from sidecar.ai.tools.builtins import git_ops
    from sidecar.ai.tools.builtins.shell_command_result import _shell_name

    # Hosted context deliberately hides physical workspace paths. Otherwise the
    # captured request authority wins, including an explicitly unbound root.
    if host_policy_is_enforced(config):
        workspace_root = None
    elif execution_context is not None:
        workspace_root = execution_context.root_path
    else:
        workspace_root = context_builder.workspace_status().root
    root = Path(workspace_root) if workspace_root is not None else None
    if host_policy_is_enforced(config):
        # Not "not set": on a host that reads as something the user could configure.
        workspace_line = (
            "workspace_root: <hidden on a hosted server — file tools, when offered, "
            "take paths relative to the project; there is nothing to configure>"
        )
    elif root is None and getattr(execution_context, "general_scratch_root", None):
        # Offered file tools work here, so "blocked" made the model doubt them.
        workspace_line = (
            "workspace_root: <none — this chat has no project; file tools, when offered, "
            "take relative paths in a folder of its own>"
        )
    elif root is None:
        workspace_line = (
            "workspace_root: <not set — tools that need a workspace are blocked "
            "until one is configured>"
        )
    else:
        workspace_line = f"workspace_root: {_display_workspace_path(root)}"
        if workspace_line != f"workspace_root: {root}":
            # The ~ form is short but not a path a tool or script can open: the model
            # guessed the user folder from it (session review 2026-12-14, F3, D1).
            workspace_line += f"   workspace_root_absolute: {root}"

    is_windows = os.name == "nt"
    lines = [
        runtime_message_markers.SESSION_ENVIRONMENT_HEADING,
        "Authoritative facts about the machine and workspace serving this request.",
        "Do not guess or infer any of them.",
        "",
        workspace_line,
        (
            f"path_style: {'windows_backslash' if is_windows else 'posix_slash'}   "
            f"path_separator: {os.sep}   "
            f"case_sensitive_paths: {'no' if is_windows else 'yes'}"
        ),
        f"platform: {sys.platform}   shell: {_shell_name()}",
    ]
    path_policy = _tool_path_policy(config, tool_schemas)
    if path_policy:
        lines.append(path_policy)
    if root is not None:
        git_root = git_ops._find_git_root(root, root)
        if git_root is None:
            lines.append("git_repo: no   repo_root: none")
        else:
            rendered_repo_root = (
                "same as workspace_root"
                if git_root == root
                else _display_workspace_path(git_root)
            )
            lines.append(f"git_repo: yes   repo_root: {rendered_repo_root}")

    lines.append(f"python_runtime: {_python_runtime_environment_status(config)}")
    lines.extend(
        [
            "",
            "Every relative path in tool arguments and output is relative to "
            "workspace_root.",
            "Use workspace_root as the project root; do not assume /workspace, "
            "/repo, or /app is an alias for it.",
        ]
    )
    return "\n".join(lines)


def _connected_tool_guidance(config: Any, tool_schemas: Any) -> str:
    """Static preset guidance for each preset MCP server whose tools ride this request.

    A configured row owns the tools in its namespace (the attribution
    ``iteration_limits`` uses) and its catalog ``connection_id`` is
    ``mcp:<row name>``, so this is the contract's connection test on the final
    prompt payload. The text is code-owned (``sidecar/ai/mcp/presets.py``), never
    server output.
    """
    from sidecar.ai.mcp.presets import preset_guidance
    from sidecar.ai.mcp.tool_namespace import is_external_mcp_tool_of_server

    names = [
        str(schema.get("name") or "") for schema in tool_schemas or () if isinstance(schema, dict)
    ]
    sections: list[str] = []
    for row in getattr(config, "mcp_servers", None) or ():
        server_name = str(getattr(row, "name", "") or "")
        guidance = preset_guidance(server_name)
        if guidance and any(is_external_mcp_tool_of_server(server_name, name) for name in names):
            sections.append(f"# Connected tool guidance: {server_name}\n{guidance}")
    return "\n\n".join(sections)


def runtime_clock_line() -> str:
    """The current local time sentence for 24-hour-time users."""
    from datetime import datetime

    now = datetime.now().astimezone()
    return f"Current runtime local time: {now:%Y-%m-%d %H:%M %Z} (UTC offset {now:%z})."


def append_session_environment_runtime_system_message(  # noqa: PLR0913
    runtime_system_messages: list[str],
    *,
    config: Any,
    context_builder: ContextBuilder,
    tool_schemas: Any,
    session_id: str | None,
    log_context: RuntimeOverlayLogContext,
    execution_context: ExecutionContext | None = None,
) -> None:
    """Append the authoritative ``## Session Environment`` request overlay.

    Flag-gated (``config.session_environment_overlay_enabled``, default on)
    and fail-closed: any source or render failure degrades to a no-op so this
    orientation signal can never break a turn. Built for every request so the
    workspace and post-budget tool surface cannot go stale between turns.

    Connected-tool guidance (row 53) rides this message after its facts, even
    with the flag off, so it inherits the registered self-replacing heading.
    """
    guidance = _connected_tool_guidance(config, tool_schemas)
    time_preference = ""
    if getattr(config, "use_24_hour_time", False) is True:
        time_preference = "Time display preference: use 24-hour time (00:00–23:59) in replies."
        # The clock changes every minute; a trailing turn-context row carries it
        # so this leading overlay stays byte-stable across turns.
        if not trailing_turn_context_enabled(config):
            time_preference += f" {runtime_clock_line()}"
    if not getattr(config, "session_environment_overlay_enabled", True):
        tail = "\n\n".join(part for part in (time_preference, guidance) if part)
        if tail:
            runtime_system_messages.append(
                f"{runtime_message_markers.SESSION_ENVIRONMENT_HEADING}\n{tail}"
            )
        return
    try:
        block = _render_session_environment_block(
            config=config,
            context_builder=context_builder,
            tool_schemas=tool_schemas,
            session_id=session_id,
            execution_context=execution_context,
        )
    except Exception as error:  # noqa: BLE001
        log_event(
            log_context.logger,
            logging.WARNING,
            component=log_context.component,
            event=log_context.event,
            message="Session environment overlay failed closed.",
            status="error",
            request_id=log_context.request_id,
            session_id=log_context.session_id,
            data={"error_type": error.__class__.__name__},
        )
        return
    if time_preference:
        block += f"\n{time_preference}"
    if guidance:
        block += f"\n\n{guidance}"
    runtime_system_messages.append(block)


# Stable re-exports: the interruption overlay cluster (render, ledger merge,
# append) moved to interruption_overlay.py to keep this module under the
# 600-line ratchet (W8-S3); every consumer imports the names from here.
from sidecar.ai.context.interruption_overlay import (  # noqa: E402, F401
    INTERRUPTED_TURN_MAX_ENTRIES_PER_SECTION,
    _render_interrupted_turn_receipts_block,
    append_interrupted_turn_receipts_runtime_system_message,
    merge_ledger_interruptions,
)
