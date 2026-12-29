"""run_command result assembly: the platform shell name, stream truncation, the
timed-out result and the payload and metadata of a command that ran to completion."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

from sidecar.ai.error_codes import CMP_TOOL_IO_FAILED
from sidecar.ai.tools.builtins import new_image_note, shell_harness
from sidecar.ai.tools.builtins.shell_command_args import MAX_TIMEOUT_SECONDS, CommandRequest
from sidecar.ai.tools.builtins.shell_command_hint import cmd_caret_note
from sidecar.ai.tools.builtins.shell_command_hint import (
    unresolved_command_hint as _unresolved_command_hint,
)
from sidecar.ai.tools.contracts import ToolHandlerResult

if TYPE_CHECKING:
    from sidecar.ai.tools.workspace_store import StoredObject


def _shell_name() -> str:
    return shell_harness.container_shell() or ("cmd.exe" if os.name == "nt" else "/bin/sh")


def _truncate(value: str, display_path: str | None = None) -> str:
    return shell_harness.truncate_stream(value, display_path=display_path)


def _truncate_failure_stream(value: str, display_path: str | None = None) -> str:
    return shell_harness.truncate_stream(value, failure=True, display_path=display_path)


def _timed_out_result(  # noqa: PLR0913 - keyword-only result assembly.
    *,
    command: str,
    display_cwd: str,
    stdout: str,
    stderr: str,
    full_path: StoredObject | None,
    timeout_seconds: float,
    output_fields: dict[str, object],
    resource_cleanup: dict[str, object],
    classification_meta: dict[str, str] | None,
) -> ToolHandlerResult:
    timeout_fix = (
        f"The command timed out after {timeout_seconds:g} seconds and was stopped. "
        f"Retry with a larger timeout_seconds (up to {MAX_TIMEOUT_SECONDS:g}) or "
        "run_in_background=true; the same arguments will time out again."
    )
    display_path = full_path.display_path if full_path is not None else None
    payload: dict[str, object] = {
        "command": command,
        "cwd": display_cwd,
        "exit_code": None,
        "stdout": _truncate_failure_stream(stdout, display_path),
        "stderr": _truncate_failure_stream(stderr, display_path),
        "ok": False,
        "shell": _shell_name(),
        "timed_out": True,
        "timeout_seconds": timeout_seconds,
        "message": timeout_fix,
        **output_fields,
    }
    # No "exit_code" key in metadata: the process was stopped, not exited, and
    # consumers read its presence as "the command ran to completion".
    metadata: dict[str, object] = {
        "shell": _shell_name(),
        "resource_cleanup": resource_cleanup,
        "timed_out": True,
        "timeout_seconds": timeout_seconds,
        "failure_class": "limit_exceeded",
        "remediation": timeout_fix,
        **output_fields,
    }
    if classification_meta is not None:
        metadata["classification"] = classification_meta
    return ToolHandlerResult(
        output=json.dumps(payload, ensure_ascii=False, indent=2),
        success=False,
        # CMP_TOOL_IO_FAILED stays the wire code; its default "transient"
        # class (retry unchanged) is wrong for a time limit, so failure_class
        # overrides it to limit_exceeded (retry with changed arguments).
        error_code=CMP_TOOL_IO_FAILED,
        metadata=metadata,
    )


# SIGKILL, as a shell reports it and as Python does: what the kernel's out-of-memory killer sends.
KILLED_EXIT_CODES = (137, -9)


@dataclass(frozen=True)
class CommandOutcome:
    """A finished foreground command: its exit interpretation and prepared output."""

    exit_code: int
    is_ok: bool
    expectation_met: bool | None
    semantic: str | None
    covers_final_segment: bool
    completed_with_warnings: bool
    raw_stdout: str
    raw_stderr: str
    payload_stdout: str
    payload_stderr: str
    full_path: StoredObject | None
    output_fields: dict[str, object]


def completed_payload(
    request: CommandRequest,
    outcome: CommandOutcome,
    *,
    workspace_root: Path | None,
    call_started_at: float,
) -> dict[str, object]:
    """The model-facing JSON payload of a command that ran to completion."""
    command = request.command
    cwd = request.cwd
    exit_code = outcome.exit_code
    is_ok = outcome.is_ok
    expected_exit_codes = request.expected_exit_codes
    expectation_met = outcome.expectation_met
    raw_stdout = outcome.raw_stdout
    raw_stderr = outcome.raw_stderr
    full_path = outcome.full_path
    output_display_path = full_path.display_path if full_path is not None else None
    truncate = _truncate_failure_stream if not is_ok else _truncate
    payload: dict[str, object] = {
        "command": command,
        "cwd": request.display_cwd,
        "exit_code": exit_code,
        "stdout": truncate(outcome.payload_stdout, output_display_path),
        "stderr": truncate(outcome.payload_stderr, output_display_path),
        "ok": is_ok,
        "shell": _shell_name(),
    }
    if outcome.covers_final_segment:
        payload["exit_code_covers"] = "final_segment_only"
        payload["semantic_note"] = (
            "The exit code reflects only the final segment of this chained command; "
            "earlier segments may have failed. Check stderr. For a pass/fail check, run "
            "the command on its own, without the pipe or filter, and search its output "
            "afterwards."
        )
        if outcome.completed_with_warnings:
            payload["completed_with_warnings"] = True
    if expected_exit_codes is not None:
        payload["expected_exit_codes"] = list(expected_exit_codes)
        payload["expectation_met"] = expectation_met
        if expectation_met and exit_code != 0:
            payload["expectation_note"] = f"Observed expected exit code: {exit_code}"
    if outcome.semantic is not None:
        payload["semantic_note"] = outcome.semantic
    payload.update(outcome.output_fields)
    image_note = new_image_note.new_image_note(
        workspace_root, texts=(command, raw_stdout, raw_stderr),
        started_at=call_started_at, base_dirs=(cwd,),
    )
    if image_note:
        payload[new_image_note.NOTE_KEY] = image_note
    if not is_ok:
        hint = _unresolved_command_hint(f"{raw_stderr}\n{raw_stdout}", cwd=cwd)
        if hint is not None:
            payload["hint"] = hint
    elif _shell_name() == "cmd.exe" and (
        caret := cmd_caret_note(command, exit_code=exit_code, stdout=raw_stdout)
    ):
        payload["hint"] = caret
    return payload


def completed_metadata(
    request: CommandRequest,
    outcome: CommandOutcome,
    *,
    resource_cleanup: dict[str, object],
    test_summary: dict[str, object] | None,
) -> dict[str, object]:
    """The result metadata of a command that ran to completion (before git tracking)."""
    exit_code = outcome.exit_code
    expected_exit_codes = request.expected_exit_codes
    metadata: dict[str, object] = {
        "shell": _shell_name(),
        "resource_cleanup": resource_cleanup,
        # The tool row's "(exit N)" label and the stored result's exit_code
        # read this; the JSON payload alone left both empty (dogfood HB-035).
        "exit_code": exit_code,
    }
    if expected_exit_codes is not None:
        metadata["expected_exit_codes"] = list(expected_exit_codes)
        metadata["expectation_met"] = outcome.expectation_met
    if not outcome.is_ok:
        # The command ran; its exit status is its own result. The code's
        # default class (internal_error, never retry) made a model report a
        # requested failing test as an internal error (dogfood HB-035).
        metadata["failure_class"] = "precondition_unmet"
        if expected_exit_codes is not None:
            metadata["remediation"] = (
                f"The command ran and exited with code {exit_code}, which is not one of the "
                f"expected exit codes {list(expected_exit_codes)}. That is the command's own "
                "result, not a tool failure: read stdout and stderr, fix the cause and run "
                "it again."
            )
        elif exit_code in KILLED_EXIT_CODES:
            metadata["remediation"] = (
                f"The process was killed (exit code {exit_code}), most likely because it ran out "
                "of memory. Running it again unchanged will probably end the same way: give it "
                "less work at once or a lower memory setting."
            )
        else:
            metadata["remediation"] = (
                f"The command ran and exited with code {exit_code}. That is the command's own "
                "result, not a tool failure: read stdout and stderr. If a non-zero exit was "
                "the outcome you wanted (for example a test meant to fail), carry on; "
                "otherwise fix the cause and run it again."
            )
    if request.classification_meta is not None:
        metadata["classification"] = request.classification_meta
    if test_summary is not None:
        metadata["test_summary"] = test_summary
    metadata.update(outcome.output_fields)
    if outcome.covers_final_segment:
        metadata["exit_code_covers"] = "final_segment_only"
        if outcome.completed_with_warnings:
            metadata["completed_with_warnings"] = True
    return metadata
