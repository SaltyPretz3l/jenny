"""Argument parsing for the shell tools: run_command's timeout, cwd and
expected exit codes (with the parsed request record), the compound-command
exit-code rule and the background-job id and wait arguments."""

from __future__ import annotations

import math
import os
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

from sidecar.ai.error_codes import CMP_TOOL_INVALID_PATH
from sidecar.ai.tools.builtins.shell_background_status import is_valid_job_id
from sidecar.ai.tools.builtins.shell_background_wait import MAX_WAIT_MS
from sidecar.ai.tools.builtins.shell_command_split import split_compound_command
from sidecar.ai.tools.builtins.shell_git_guard import GIT_HOOK_TIMEOUT_SECONDS, runs_git_hooks
from sidecar.ai.tools.contracts import ToolExecutionFailure

if TYPE_CHECKING:
    from sidecar.ai.tools.workspace import WorkspaceGuard

DEFAULT_TIMEOUT_SECONDS = 10.0
MIN_TIMEOUT_SECONDS = 0.1
MAX_TIMEOUT_SECONDS = 600.0
MAX_BACKGROUND_TIMEOUT_SECONDS = 86_400.0
# A background job is a server, build or test run: the foreground default would kill it at once.
DEFAULT_BACKGROUND_TIMEOUT_SECONDS = MAX_BACKGROUND_TIMEOUT_SECONDS
MAX_EXPECTED_EXIT_CODES = 16
_MIN_COMPOUND_SEGMENTS = 2


@dataclass(frozen=True)
class CommandRequest:
    """One run_command call's validated arguments."""

    command: str
    cwd: Path
    display_cwd: str
    timeout_seconds: float
    expected_exit_codes: tuple[int, ...] | None
    classification_meta: dict[str, str] | None


def _parse_timeout(arguments: dict[str, object]) -> float:
    background = arguments.get("run_in_background") is True
    if background:
        default = DEFAULT_BACKGROUND_TIMEOUT_SECONDS
    else:
        command = arguments.get("command")
        default = (GIT_HOOK_TIMEOUT_SECONDS
                   if isinstance(command, str) and runs_git_hooks(command)
                   else DEFAULT_TIMEOUT_SECONDS)
    raw = arguments.get("timeout_seconds", default)
    ceiling = MAX_BACKGROUND_TIMEOUT_SECONDS if background else MAX_TIMEOUT_SECONDS
    if (isinstance(raw, bool) or not isinstance(raw, (int, float))
            or not MIN_TIMEOUT_SECONDS <= raw <= ceiling or not math.isfinite(raw)):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"timeout_seconds must be a finite number from 0.1 to {ceiling:g}; "
                    "use run_in_background=true for commands longer than 600 seconds",
            retryable=False,
        )
    return float(raw)


def _resolve_cwd(arguments: dict[str, object], workspace: WorkspaceGuard) -> Path:
    cwd_value = arguments.get("cwd")
    if cwd_value is None:
        return workspace.require_root()
    if not isinstance(cwd_value, str):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="tool argument 'cwd' must be a string",
            retryable=False,
        )
    return workspace.resolve_list_path(cwd_value)


def _display_cwd(cwd: Path, workspace: WorkspaceGuard) -> str:
    try:
        return cwd.relative_to(workspace.require_root()).as_posix()
    except ValueError:
        return str(cwd)


def _separator_masks_prior_exit_code(separator: str) -> bool:
    index = 0
    while index < len(separator):
        pair = separator[index : index + 2]
        if pair in {"&&", "||"}:
            index += 2
            continue
        if separator[index] == ";" and os.name == "nt":
            index += 1
            continue
        if separator[index] in {"&", "|", ";", "\r", "\n"}:
            return True
        index += 1
    return False


def _exit_code_covers_final_segment(command: str) -> bool:
    """Return whether the active shell grammar found a masking separator."""
    segments = split_compound_command(command)
    if len(segments) < _MIN_COMPOUND_SEGMENTS:
        return False
    cursor = 0
    for index, segment in enumerate(segments[:-1]):
        segment_start = command.find(segment, cursor)
        if segment_start < 0:
            return False
        separator_start = segment_start + len(segment)
        next_start = command.find(segments[index + 1], separator_start)
        if next_start < 0:
            return False
        if _separator_masks_prior_exit_code(command[separator_start:next_start]):
            return True
        cursor = next_start
    return False


def _parse_expected_exit_codes(arguments: dict[str, object]) -> tuple[int, ...] | None:
    if "expected_exit_codes" not in arguments:
        return None
    value = arguments.get("expected_exit_codes")
    if not isinstance(value, list) or not value or len(value) > MAX_EXPECTED_EXIT_CODES:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="tool argument 'expected_exit_codes' must contain 1-16 unique integers",
            retryable=False,
        )
    parsed: list[int] = []
    for item in value:
        if isinstance(item, bool) or not isinstance(item, int) or item in parsed:
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message="tool argument 'expected_exit_codes' must contain 1-16 unique integers",
                retryable=False,
            )
        parsed.append(item)
    return tuple(parsed)


def _validated_background_job_id(arguments: dict[str, object]) -> str:
    job_id = arguments.get("job_id")
    if not isinstance(job_id, str) or not job_id.strip():
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="tool argument 'job_id' must be a non-empty string",
            retryable=False,
        )
    if not is_valid_job_id(job_id):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="tool argument 'job_id' must be exactly 12 lowercase hex characters",
            retryable=False,
        )
    return job_id


def _parse_wait_ms(arguments: dict[str, object]) -> int:
    value = arguments.get("wait_ms", 0)
    if value is None:
        return 0
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 <= value <= MAX_WAIT_MS:  # noqa: E501
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"tool argument 'wait_ms' must be a number from 0 to {MAX_WAIT_MS}",
            retryable=False,
        )
    return int(value)
