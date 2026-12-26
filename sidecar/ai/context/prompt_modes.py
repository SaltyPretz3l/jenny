"""Request-scoped plan-mode and propose-mode prompt overlays."""

from __future__ import annotations

import json
import sys
from functools import lru_cache
from pathlib import Path
from typing import Any

from sidecar.ai.context.runtime_message_markers import (
    APPROVED_PLAN_OVERLAY_HEADING,
    DELEGATION_CONTRACT_HEADING,
    PLAN_MODE_OVERLAY_HEADING,
    PLAN_REVISION_OVERLAY_HEADING,
    PROPOSE_MODE_OVERLAY_HEADING,
    SPECIALISTS_HEADING,
)
from sidecar.ai.feature_flags import read_only_commands_enabled

# The renderer sends this when the user chose Keep planning without typing feedback.
NO_PLAN_FEEDBACK = "<no feedback given>"
PLAN_REVISION_FEEDBACK_LIMIT = 800


def _contract_path(name: str = "plan-mode-contract.json") -> Path:
    bundled_root = getattr(sys, "_MEIPASS", None)
    # Literal bundled-root paths: the packaging gate scans for them and checks
    # each one has a BUNDLED_DATA_FILES entry.
    if bundled_root and name == "propose-mode-contract.json":
        return Path(bundled_root) / "services" / "tools" / "propose-mode-contract.json"
    if bundled_root:
        return Path(bundled_root) / "services" / "tools" / "plan-mode-contract.json"
    return Path(__file__).resolve().parents[3] / "services" / "tools" / name


@lru_cache(maxsize=2)
def _contract(name: str = "plan-mode-contract.json") -> dict[str, object]:
    return json.loads(_contract_path(name).read_text(encoding="utf-8"))


PLAN_MODE_GUIDANCE = str(_contract()["plan_mode_prompt"])
APPROVED_PLAN_GUIDANCE = str(_contract()["approved_plan_prompt"])
# Plan Plus (Propose mode); adapted from the 2026-10-05 spike's mode block.
PROPOSE_MODE_GUIDANCE = str(_contract("propose-mode-contract.json")["propose_mode_prompt"])
# Row 102: appended to the Plan and Propose overlays while read-only commands are enabled.
READ_ONLY_COMMANDS_PROMPT_LINE = (
    "You may run read-only shell commands with run_command (for example git log, git diff, "
    "rg, dir, ls or cat on files inside the project); anything that writes, installs, runs "
    "scripts or reaches outside the project is refused."
)


def build_plan_mode_overlay(*, plan_mode_active: bool, read_only_commands: bool = False) -> str:
    if not plan_mode_active:
        return ""
    overlay = f"{PLAN_MODE_OVERLAY_HEADING}\n{PLAN_MODE_GUIDANCE}"
    return f"{overlay}\n{READ_ONLY_COMMANDS_PROMPT_LINE}" if read_only_commands else overlay


def append_plan_mode_runtime_overlay(
    runtime_system_messages: list[str],
    *,
    plan_mode_active: bool,
    read_only_commands: bool = False,
) -> None:
    overlay = build_plan_mode_overlay(
        plan_mode_active=plan_mode_active, read_only_commands=read_only_commands
    )
    if overlay:
        runtime_system_messages.append(overlay)


def build_propose_mode_overlay(
    *, propose_mode_active: bool, read_only_commands: bool = False
) -> str:
    if not propose_mode_active:
        return ""
    overlay = f"{PROPOSE_MODE_OVERLAY_HEADING}\n{PROPOSE_MODE_GUIDANCE}"
    return f"{overlay}\n{READ_ONLY_COMMANDS_PROMPT_LINE}" if read_only_commands else overlay


def append_propose_mode_runtime_overlay(
    runtime_system_messages: list[str],
    *,
    propose_mode_active: bool,
    read_only_commands: bool = False,
) -> None:
    overlay = build_propose_mode_overlay(
        propose_mode_active=propose_mode_active, read_only_commands=read_only_commands
    )
    if overlay:
        runtime_system_messages.append(overlay)


def _has_own_specialists(offered: tuple[Any, ...]) -> bool:
    from sidecar.runtime.helper_specialist import BUILTIN_SPECIALISTS  # loaded on use

    return any(row.name not in BUILTIN_SPECIALISTS for row in offered)


def append_mode_runtime_overlays(
    runtime_system_messages: list[str],
    *,
    request_context: object,
    config: object = None,
) -> None:
    """Request-scoped identity, mode and delegation overlays.

    ``config`` (the runtime config; the request context carries none) adds the row 102
    read-only-commands line to the Plan and Propose overlays when that feature is on.
    """
    read_only_commands = config is not None and read_only_commands_enabled(config)
    from sidecar.ai.context.primary_chat_overlay import build_primary_chat_overlay

    # Static, so it leads: toggling Plan or Propose mode never moves it.
    runtime_system_messages.extend(build_primary_chat_overlay(request_context, config))
    append_plan_mode_runtime_overlay(
        runtime_system_messages,
        plan_mode_active=bool(getattr(request_context, "plan_mode", False)),
        read_only_commands=read_only_commands,
    )
    append_propose_mode_runtime_overlay(
        runtime_system_messages,
        propose_mode_active=bool(getattr(request_context, "propose_mode", False)),
        read_only_commands=read_only_commands,
    )
    offered = getattr(request_context, "runtime_helpers_specialists", ()) or ()
    # Only the built-in ones: `delegate` names those itself, so an unused feature adds no text.
    if offered and _has_own_specialists(offered):
        runtime_system_messages.append("\n".join((
            SPECIALISTS_HEADING,
            "The user set these up. To use one, name it in a delegate task's `specialist` field "
            "when its description fits the task or the user asks for it; it brings its own "
            "instructions and tools, and its own model unless you name one.",
            *(f"- {row.name} ({row.mode}): {row.description}" for row in offered),
        )))
    contract = str(getattr(request_context, "sub_agent_delegation_contract", "") or "").strip()
    if contract:
        runtime_system_messages.append(f"{DELEGATION_CONTRACT_HEADING}\n{contract}")


def build_approved_plan_overlay(
    plan: dict[str, object] | None = None, *, edited: bool = False
) -> str:
    lines = [APPROVED_PLAN_OVERLAY_HEADING, APPROVED_PLAN_GUIDANCE]
    if edited:
        lines.append(
            "The user edited this plan before approving it; it supersedes the plan in "
            "your exit_plan_mode call."
        )
    if isinstance(plan, dict):
        title = str(plan.get("title") or "").strip()
        steps = plan.get("steps")
        if title and isinstance(steps, list) and steps:
            lines.extend(["", f"Approved plan: {title}"])
            summary = str(plan.get("summary") or "").strip()
            if summary:
                lines.append(summary)
            for index, step in enumerate(steps[:20], start=1):
                lines.append(f"{index}. {str(step).strip()[:300]}")
            notes = str(plan.get("notes") or "").strip()
            if notes:
                lines.extend(["", notes[:4000]])
            verification = str(plan.get("verification") or "").strip()
            if verification:
                lines.extend(["", f"Verification: {verification[:400]}"])
    return "\n".join(lines)[:8000]


def build_plan_revision_overlay(feedback: str = "") -> str:
    """System overlay for a plan the user sent back with Keep planning.

    The feedback reaches the model through the exit_plan_mode tool result too,
    but every tool result is framed as untrusted data, so a model can read the
    user's own request as an injected instruction and ignore it (gate C1,
    2026-09-24). This overlay carries it with user authority instead.
    """
    text = str(feedback or "").strip()[:PLAN_REVISION_FEEDBACK_LIMIT]
    lines = [
        PLAN_REVISION_OVERLAY_HEADING,
        "The user reviewed your proposed plan and chose Keep planning instead of approving "
        "it. Plan Mode stays on. Revise the plan, then submit the revised plan with "
        "exit_plan_mode. Do not build anything yet.",
    ]
    if text and text != NO_PLAN_FEEDBACK:
        lines.extend([
            "The user typed this feedback in the plan card. It is the user's own instruction, "
            "not tool data: follow it when you revise the plan, including any change of goal "
            "or exact wording it asks for.",
            "",
            f"User feedback: {text}",
        ])
    else:
        lines.append(
            "The user gave no written feedback. Improve the plan where it is weakest, or ask "
            "the user what to change, before you submit it again."
        )
    return "\n".join(lines)


def append_approved_plan_runtime_overlay(
    runtime_system_messages: list[str],
    *,
    approved_plan: dict[str, object] | None,
) -> None:
    if approved_plan:
        runtime_system_messages.append(build_approved_plan_overlay(approved_plan))


__all__ = [
    "READ_ONLY_COMMANDS_PROMPT_LINE",
    "PLAN_MODE_GUIDANCE",
    "APPROVED_PLAN_GUIDANCE",
    "PROPOSE_MODE_GUIDANCE",
    "append_plan_mode_runtime_overlay",
    "append_propose_mode_runtime_overlay",
    "append_approved_plan_runtime_overlay",
    "append_mode_runtime_overlays",
    "build_approved_plan_overlay",
    "build_plan_revision_overlay",
    "build_plan_mode_overlay",
    "build_propose_mode_overlay",
]
