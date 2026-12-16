"""Tool handler for python_execute."""

from __future__ import annotations

import json
import logging
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from sidecar.ai.error_codes import (
    CMP_TOOL_COMMAND_ABORTED,
    CMP_TOOL_PYTHON_EXECUTION_FAILED,
    CMP_TOOL_PYTHON_NOT_AVAILABLE,
)
from sidecar.ai.tools.builtins import cancellation
from sidecar.ai.tools.builtins.python_runtime.interpreter import (
    bootstrap_phase_label,
    configured_bootstrap_budget_seconds,
    configured_memory_limit_mb,
    configured_timeout_seconds,
    ensure_runtime_venv,
    invalidate_runtime_validation_stamp,
    is_runtime_import_fault,
    is_runtime_wrapper_fault,
    redact_paths,
)
from sidecar.ai.tools.builtins.python_runtime.output import (
    attach_new_image_note,
    format_python_output,
)
from sidecar.ai.tools.builtins.python_runtime.sandbox import (
    SandboxExecutionCancelled,
    create_scratch_dir,
    execute_sandboxed,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure, ToolHandlerResult
from sidecar.ai.tools.workspace import WorkspaceGuard
from sidecar.runtime.diagnostics import log_event

_PYTHON_RUNTIME_CONFIG: Any = {}
logger = logging.getLogger(__name__)


SANDBOX_NOTE_KEY = "sandbox_note"
# One allocation larger than what is left fails at once with the peak far below
# the cap, so the output's own words count too.
_ALLOCATION_FAILED = re.compile(r"\bMemoryError\b|memory allocation of \d+ bytes failed")


def attach_sandbox_note(
    payload: dict[str, Any], sandbox_result: Any, *, memory_limit_mb: int
) -> None:
    """Tell the model what the sandbox did to the programs this code started.

    Every call runs in a Windows Job Object capped at ``memory_limit_mb`` for the
    code and everything it starts, and closing the job when the call returns ends
    what is still running. Without this note a model reads "launched" and blames
    the program, or reads an allocation failure as the computer running out of
    memory (2026-12-06: a game started from python_execute). Told only "the cap",
    the model then ran ``taskkill /F /IM python.exe`` and ended Jenny's own
    sidecar, so the cap line names the way out and says ending processes frees
    nothing.
    """
    launch_elsewhere = (
        "use the computer tool's open for a desktop program, or terminal_run where "
        "this chat has it, or ask the owner to start it."
    )
    lines: list[str] = []
    ended = int(getattr(sandbox_result, "ended_processes", 0) or 0)
    if ended > 0:
        lines.append(
            f"{ended} program(s) this code started were still running when the call "
            "ended, and Jenny's Python sandbox ended them. python_execute cannot leave "
            f"a program running (an app, game or server): {launch_elsewhere}"
        )
    output_text = " ".join(str(payload.get(key) or "") for key in ("stdout", "stderr", "error"))
    if getattr(sandbox_result, "memory_limit_reached", False) is True or (
        _ALLOCATION_FAILED.search(output_text) is not None
    ):
        way_out = "start it as said above." if ended > 0 else launch_elsewhere
        lines.append(
            f"This call reached the Python sandbox's memory cap ({memory_limit_mb} MB, "
            "shared by this code and every program it starts). A MemoryError or a "
            "'memory allocation ... failed' crash here comes from that cap, not from "
            "the computer running out of memory. Ending other processes frees none of "
            "it, and ending python.exe stops Jenny itself. For a program that needs "
            f"more memory than the cap: {way_out}"
        )
    if lines:
        payload[SANDBOX_NOTE_KEY] = " ".join(lines)


def configure_python_runtime(config: Any) -> None:
    global _PYTHON_RUNTIME_CONFIG
    _PYTHON_RUNTIME_CONFIG = config or {}


def _bound_roots(workspace: WorkspaceGuard) -> tuple[Path, Path | None]:
    """``(authority_root, scratch_root)`` for one run.

    The authority root is the bound workspace; with no usable workspace it is the
    run's own scratch directory, bound explicitly (security review item 11) and
    returned as ``scratch_root`` too, so the runner is never handed a null root.
    """
    workspace_root = workspace.root
    if workspace_root is not None and workspace_root.is_dir():
        return workspace_root, None
    scratch_root = create_scratch_dir()
    return scratch_root, scratch_root


def _spill_store(workspace: WorkspaceGuard) -> Any:
    """The guarded ``.jenny`` store for a cut stdout, or None when it cannot be opened."""
    try:
        return workspace.internal_store()
    except ToolExecutionFailure:
        return None


def _run_once(
    code: str, workspace: WorkspaceGuard, config: Any
) -> tuple[Any, Path, Path | None]:
    """Ensure the runtime, then run ``code``: ``(result, authority_root, scratch_root)``."""
    try:
        deadline_monotonic = time.monotonic() + configured_bootstrap_budget_seconds(config)
        venv_python = ensure_runtime_venv(
            config,
            deadline_monotonic=deadline_monotonic,
        )
    except subprocess.TimeoutExpired as error:
        # The phase context already stamped which step ran out of time
        # and a redacted detail; a pip timeout is the likeliest bootstrap
        # failure, so this branch must not report the coarsest phase.
        failed_phase = str(getattr(error, "failed_phase", "") or "").strip() or "bootstrap"
        raise ToolExecutionFailure(
            code=CMP_TOOL_PYTHON_EXECUTION_FAILED,
            message=(
                "python runtime bootstrap timed out during "
                f"{bootstrap_phase_label(failed_phase)}"
            ),
            retryable=True,
            error_details={
                "failed_phase": failed_phase,
                "failure_class": "limit_exceeded",
                "error_type": type(error).__name__,
                "error_message": redact_paths(
                    str(getattr(error, "bootstrap_error_message", None) or error)
                ),
                "phase_timings_json": getattr(error, "phase_timings_json", "") or "{}",
            },
        ) from error
    bound_workspace = workspace.root is not None and workspace.root.is_dir()
    working_directory_kind = "workspace_root" if bound_workspace else "scratch_fallback"
    log_event(
        logger,
        logging.INFO,
        component="ai.tools.python_runtime",
        event="ai.tools.python_runtime.execution.started",
        message="Python runtime execution started.",
        status="ok",
        data={"working_directory_kind": working_directory_kind},
    )
    abort_event = cancellation.current_abort_event()
    # Created last, so nothing can raise between the scratch directory's creation
    # and execute_sandboxed taking ownership of it.
    authority_root, scratch_root = _bound_roots(workspace)
    result = execute_sandboxed(
        code=code,
        venv_python=venv_python,
        timeout_seconds=configured_timeout_seconds(config),
        memory_limit_mb=configured_memory_limit_mb(config),
        working_directory=authority_root,
        work_dir=scratch_root,
        abort_event=abort_event,
    )
    return result, authority_root, scratch_root


def _run_with_runtime_recovery(
    code: str, workspace: WorkspaceGuard, config: Any
) -> tuple[tuple[Any, Path, Path | None], bool]:
    """Run once; when the runtime itself failed, forget its import stamp.

    A restart trusts a stamp that says the runtime's packages import, so a package
    that vanished since is only noticed here. When the exec wrapper died importing
    the runtime, no code ran, so it runs once more. When the code itself reported one
    of the runtime's modules missing, it may already have done work: it is never run
    again (JB-021); the second value says the next call repairs the runtime.
    """
    try:
        outcome = _run_once(code, workspace, config)
    except RuntimeError as error:
        if not is_runtime_wrapper_fault(error):
            raise
    else:
        raw_payload = getattr(outcome[0], "payload", None)
        missing = isinstance(raw_payload, dict) and is_runtime_import_fault(raw_payload.get("error"))
        if missing:
            invalidate_runtime_validation_stamp(config)
        return outcome, missing
    invalidate_runtime_validation_stamp(config)
    return _run_once(code, workspace, config), False


def python_execute_tool(
    arguments: dict[str, object], workspace: WorkspaceGuard
) -> ToolHandlerResult:
    code = arguments.get("code")
    if not isinstance(code, str) or not code.strip():
        raise ToolExecutionFailure(
            code=CMP_TOOL_PYTHON_EXECUTION_FAILED,
            message="tool argument 'code' must be a non-empty string",
            retryable=False,
        )
    try:
        code.encode("utf-8")
    except UnicodeEncodeError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_PYTHON_EXECUTION_FAILED,
            message="tool argument 'code' contains invalid Unicode text that cannot be encoded as UTF-8",
            retryable=False,
        ) from error
    if sys.platform not in ("win32", "linux"):
        raise ToolExecutionFailure(
            code=CMP_TOOL_PYTHON_NOT_AVAILABLE,
            message="python runtime is only available on Windows and Linux in this build",
            retryable=False,
        )

    config = _PYTHON_RUNTIME_CONFIG
    sandbox_result = None
    call_started_at = time.time()
    try:
        (sandbox_result, authority_root, scratch_root), runtime_repair = (
            _run_with_runtime_recovery(code, workspace, config)
        )
        payload, trusted_attachments = format_python_output(
            sandbox_result.payload,
            sandbox_result.work_dir,
            workspace_root=None if scratch_root is not None else authority_root,
            arguments=arguments,
            spill_store=None if scratch_root is not None else _spill_store(workspace),
        )
        if scratch_root is None:
            attach_new_image_note(
                payload, code=code, workspace_root=authority_root, started_at=call_started_at
            )
        attach_sandbox_note(
            payload, sandbox_result, memory_limit_mb=configured_memory_limit_mb(config)
        )
        success = payload.get("error") is None and sandbox_result.returncode == 0
        return ToolHandlerResult(
            output=json.dumps(payload, ensure_ascii=False, indent=2),
            success=bool(success),
            trusted_attachments=trusted_attachments,
            # The code's own exception is not a runtime fault (row 129, B8).
            metadata={} if success or payload.get("error") is None else {
                "failure_class": "precondition_unmet",
                "remediation": (
                    "A package of Jenny's Python runtime was missing; it is repaired before "
                    "the next run. The code ran up to that import, so check what it already "
                    "did, then run it again."
                    if runtime_repair
                    else "The code raised an error; the traceback is in the result. Fix the "
                    "code and run it again."
                ),
            },
        )
    except ToolExecutionFailure:
        raise
    except SandboxExecutionCancelled as error:
        # Distinct from timeout: the user cancelled the turn. Say so plainly
        # when the child's exit or its scratch cleanup could not be confirmed.
        raise ToolExecutionFailure(
            code=CMP_TOOL_COMMAND_ABORTED,
            message=(
                "python execution aborted by user cancellation"
                if error.cleanup_confirmed
                else "python execution aborted by user cancellation; "
                "cleanup could not be confirmed"
            ),
            retryable=False,
        ) from error
    except subprocess.TimeoutExpired as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_PYTHON_EXECUTION_FAILED,
            message=f"python execution timed out after {configured_timeout_seconds(config)}s",
            retryable=True,
        ) from error
    except Exception as error:
        failed_phase = str(getattr(error, "failed_phase", "") or "").strip()
        phase_label = bootstrap_phase_label(failed_phase)
        # Redact here, not only in the phase context: a lock timeout, a
        # locked-tree OSError or a mkdir failure raises between phases and
        # carries the raw path in str(error).
        error_message = redact_paths(
            str(getattr(error, "bootstrap_error_message", None) or error)
        )
        remediation = str(getattr(error, "remediation", "") or "").strip()
        raise ToolExecutionFailure(
            code=CMP_TOOL_PYTHON_EXECUTION_FAILED,
            message=(
                f"python runtime bootstrap failed during {phase_label}"
                if phase_label
                else "python runtime setup or execution failed before producing a result"
            ),
            retryable=isinstance(error, OSError),
            error_details={
                "failed_phase": failed_phase,
                "error_type": type(error).__name__,
                "error_message": error_message,
                "phase_timings_json": getattr(error, "phase_timings_json", "") or "{}",
                "failure_class": "unavailable" if failed_phase else "",
                **({"remediation": remediation} if remediation else {}),
            },
        ) from error
    finally:
        if sandbox_result is not None:
            try:
                sandbox_result.cleanup()
            except Exception as cleanup_error:  # noqa: BLE001 - preserve primary outcome.
                log_event(
                    logger,
                    logging.WARNING,
                    component="ai.tools.python_runtime",
                    event="ai.tools.python_runtime.cleanup_degraded",
                    message="Python runtime scratch cleanup failed after execution.",
                    status="degraded",
                    data={"error_type": type(cleanup_error).__name__},
                )
