"""Shell tool builtin with workspace jail, timeout controls, security
classification, semantic exit codes, background execution, large-output
persistence, and post-execution git operation tracking.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess  # noqa: F401 - compatibility seam for injected unit fakes.
import time
from pathlib import Path
from typing import TYPE_CHECKING

from sidecar.ai.error_codes import (
    CMP_TOOL_BACKGROUND_NOT_FOUND,
    CMP_TOOL_CAP_EXCEEDED,
    CMP_TOOL_COMMAND_ABORTED,
    CMP_TOOL_COMMAND_BLOCKED,
    CMP_TOOL_EXECUTION_FAILED,
    CMP_TOOL_INVALID_PATH,
    CMP_TOOL_IO_FAILED,
)
from sidecar.ai.tools.builtins import cancellation, new_image_note, output_chunk_slot, shell_harness
from sidecar.ai.tools.builtins import shell_git_guard as _git_guard
from sidecar.ai.tools.builtins import shell_live_output as _live_output
from sidecar.ai.tools.builtins import shell_test_progress as _test_progress
from sidecar.ai.tools.builtins.executable_lookup import (
    which_on_explicit_path as _which_on_explicit_path,
)
from sidecar.ai.tools.builtins.owned_process import (
    OwnedProcessCapacityError,
    OwnedProcessResult,
    OwnedProcessShutdownError,
    get_owned_process_service,
)
from sidecar.ai.tools.builtins.settings import (
    _FEATURE_FLAGS,
)
from sidecar.ai.tools.builtins.settings import (
    configure_shell_security as _configure_shell_security,
)
from sidecar.ai.tools.builtins.shell_background import (
    read_background_job,
    start_background_job,
    stop_background_job,
)
from sidecar.ai.tools.builtins.shell_background_wait import (
    sleep_payload_if_waiting,
    wait_on_background_job,
)
from sidecar.ai.tools.builtins.shell_command_args import (
    CommandRequest,
    _display_cwd,
    _exit_code_covers_final_segment,
    _parse_expected_exit_codes,
    _parse_timeout,
    _parse_wait_ms,
    _resolve_cwd,
    _validated_background_job_id,
)
from sidecar.ai.tools.builtins.shell_command_evidence import (
    _attach_git_operations,
    _capture_counters,
    _resource_cleanup_metadata,
)
from sidecar.ai.tools.builtins.shell_command_hint import (
    unresolved_command_hint as _unresolved_command_hint,
)
from sidecar.ai.tools.builtins.shell_command_output import (
    _output_fields,
    _prepare_command_output,
    _timed_out_command_result,
)
from sidecar.ai.tools.builtins.shell_command_result import (
    CommandOutcome,
    _shell_name,
    completed_metadata,
    completed_payload,
)
from sidecar.ai.tools.builtins.shell_command_split import cmd_exe_multiline_refusal
from sidecar.ai.tools.builtins.shell_harness import powershell_directory as _powershell_directory
from sidecar.ai.tools.builtins.shell_security import (
    classify_command,
    find_blocked_pattern,
)
from sidecar.ai.tools.builtins.shell_semantic_exit import (
    is_semantic_ok as _is_semantic_ok,
)
from sidecar.ai.tools.builtins.tool_output_stream import ToolOutputStreamer
from sidecar.ai.tools.contracts import ToolExecutionFailure, ToolHandlerResult
from sidecar.ai.tools.workspace import WorkspaceGuard

if TYPE_CHECKING:
    from sidecar.ai.tools.builtins.test_progress_stages import StagedTestProgress

logger = logging.getLogger(__name__)
script_body_for_guard = _git_guard.script_body_for_guard  # for temp_script's fan-out budget

configure_shell_security = _configure_shell_security

# Background-job states a check_background_job poll reports as a successful read.
_READABLE_JOB_STATES = frozenset({"running", "completed", "failed"})
_TERMINAL_JOB_STATES = frozenset({"completed", "failed"})


# ── Module-level config ───────────────────────────────────────────────

def _shell_security_enabled() -> bool:
    return _FEATURE_FLAGS.get("shell_security", False)


# ── Helpers ───────────────────────────────────────────────────────────


def _parse_command(arguments: dict[str, object]) -> str:
    raw_command = arguments.get("command")
    if not isinstance(raw_command, str) or not raw_command.strip():
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="tool argument 'command' must be a non-empty string",
            retryable=False,
        )

    command = raw_command.strip()

    # Always-active blocked-pattern check, shared with shell_security.
    blocked_pattern = find_blocked_pattern(command)
    if blocked_pattern is not None:
        raise ToolExecutionFailure(
            code=CMP_TOOL_COMMAND_BLOCKED,
            message=f"command blocked by policy: {blocked_pattern}",
            retryable=False,
        )

    return command


def _shell_environment(*, guard_external_diff: bool = True) -> dict[str, str] | None:
    r"""Inherit the parent env, but guarantee PowerShell is resolvable.

    ``powershell.exe`` lives in ``System32\WindowsPowerShell\v1.0``, which is a
    PATH entry separate from ``System32`` itself. A launcher that trims PATH can
    leave cmd.exe resolvable while ``powershell`` is not, so a perfectly good
    command dies with "'powershell' is not recognized" on a Windows-first app
    where both the user and the model reach for PowerShell by reflex.
    """
    return shell_harness.shell_environment(
        _powershell_directory() if os.name == "nt" else None,
        guard_external_diff=guard_external_diff,
    )


def _shell_argv(command: str) -> list[str]:
    """Resolve the advertised platform shell before starting the owned process."""
    if os.name == "nt":
        interpreter_name = _shell_name()
        interpreter = _which_on_explicit_path(
            interpreter_name, path=(_shell_environment() or os.environ).get("PATH", ""))
        if interpreter is None:
            raise ToolExecutionFailure(
                code=CMP_TOOL_IO_FAILED,
                message=f"shell interpreter is unavailable: {interpreter_name}",
                retryable=False,
            )
        return [interpreter, "/d", "/s", "/c", command]
    interpreter_name = _shell_name()
    interpreter = shutil.which(interpreter_name)
    if interpreter is None:
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message=f"shell interpreter is unavailable: {interpreter_name}",
            retryable=False,
        )
    return [interpreter, "-c", command]


def _run_owned_process(
    argv: list[str],
    *,
    cwd: Path,
    timeout_seconds: float,
) -> OwnedProcessResult:
    # An active per-call notification writer receives batched, sanitized
    # stdout/stderr lines while the command runs. The final captured result
    # stays authoritative. A test-progress tracker gets a no-op sink when nobody listens.
    progress = _test_progress.take_active()
    writer = output_chunk_slot.current_writer() or (
        _test_progress.discard_batch if progress is not None else None
    )
    streamer = ToolOutputStreamer(emit=writer, progress=progress) if writer is not None else None
    try:
        return get_owned_process_service().run(
            argv,
            cwd=cwd,
            timeout_seconds=timeout_seconds,
            env=_shell_environment(guard_external_diff=_git_guard.guards_external_diff(argv)),
            # Set by the builtin server's reader thread when the turn is
            # cancelled mid-call; wait() then terminates the owned tree.
            abort_event=cancellation.current_abort_event(),
            on_output_chunk=streamer.on_chunk if streamer is not None else None,
        )
    finally:
        if streamer is not None:
            streamer.close()


# ── Main tool handler ─────────────────────────────────────────────────


def _validated_command(arguments: dict[str, object]) -> str:
    """Refuse shell mode, blocked patterns and multi-line cmd.exe input before any process."""
    if arguments.get("shell") is True:
        raise ToolExecutionFailure(
            code=CMP_TOOL_COMMAND_BLOCKED,
            message="shell execution mode is disabled",
            retryable=False,
        )

    command = _parse_command(arguments)
    # run_temp_script shares _parse_command for its multi-line script body, so
    # the single-line cmd.exe rule (HB-013) lives here, before any process.
    multiline_refusal = cmd_exe_multiline_refusal(command)
    if multiline_refusal is not None:
        raise ToolExecutionFailure(
            code=CMP_TOOL_COMMAND_BLOCKED,
            message=multiline_refusal,
            retryable=False,
            error_details={"failure_class": "bad_arguments", "effects": "none"},
        )
    return command


def _command_request(
    command: str,
    arguments: dict[str, object],
    workspace: WorkspaceGuard,
) -> CommandRequest:
    cwd = _resolve_cwd(arguments, workspace)
    display_cwd = _display_cwd(cwd, workspace)
    timeout_seconds = _parse_timeout(arguments)
    expected_exit_codes = _parse_expected_exit_codes(arguments)
    if expected_exit_codes is not None and arguments.get("run_in_background") is True:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="expected_exit_codes cannot be used with run_in_background",
            retryable=False,
        )

    # ── Security classification metadata (when feature is enabled) ─
    # The classifier blocks only blocked patterns and empty input, which
    # _parse_command already refused; here the verdict is reported metadata.
    classification_meta: dict[str, str] | None = None
    if _shell_security_enabled():
        verdict = classify_command(command)
        classification_meta = {
            "verdict": verdict.verdict.value,
            "reason": verdict.reason,
            "executable": verdict.executable,
        }
    return CommandRequest(
        command=command,
        cwd=cwd,
        display_cwd=display_cwd,
        timeout_seconds=timeout_seconds,
        expected_exit_codes=expected_exit_codes,
        classification_meta=classification_meta,
    )


def _sleep_wait_result(
    request: CommandRequest,
    arguments: dict[str, object],
    workspace: WorkspaceGuard,
) -> ToolHandlerResult | None:
    """Sleep while a background job runs: wait on the job instead."""
    waited = sleep_payload_if_waiting(
        request.command, arguments, request.timeout_seconds, workspace.require_root,
        abort_event=cancellation.current_abort_event(),
    )
    if waited is None:
        return None
    sleep_payload = {
        "command": request.command, "cwd": request.display_cwd, "exit_code": 0, "stdout": "",
        "stderr": "", "ok": True, "shell": _shell_name(),
        **waited,
    }
    return ToolHandlerResult(
        output=json.dumps(sleep_payload, ensure_ascii=False, indent=2),
        success=True,
        metadata={"shell": _shell_name(), "exit_code": 0, "effects": "none"},
    )


def _start_background_result(
    argv: list[str],
    request: CommandRequest,
    workspace: WorkspaceGuard,
) -> ToolHandlerResult:
    root = workspace.require_root()
    job_started_at = time.time()
    started = start_background_job(
        argv,
        cwd=request.cwd,
        workspace_root=root,
        timeout_seconds=request.timeout_seconds,
        progress_tap=_live_output.background_tap_for(request.command, request.cwd, root),
    )
    job_id = started.job_id
    new_image_note.remember_job_start(root, job_id, job_started_at, request.command, request.cwd)
    bg_payload = {
        "job_id": job_id,
        "timeout_seconds": request.timeout_seconds,
        "status": "started",
        "message": (
            f"Background job {job_id} started. Keep working; you are told when it finishes. "
            "To block until then, call check_background_job with wait_ms."
        ),
        "shell": _shell_name(),
    }
    return ToolHandlerResult(
        output=json.dumps(bg_payload, ensure_ascii=False, indent=2),
        success=True,
        # background_job_pid is the KILL authority Electron binds at
        # registration; the workspace status.json pid is display-only.
        metadata={
            "background_job_id": job_id,
            "background_job_pid": started.pid,
            "shell": _shell_name(),
        },
    )


def _run_foreground(argv: list[str], request: CommandRequest) -> OwnedProcessResult:
    try:
        return _run_owned_process(
            argv,
            cwd=request.cwd,
            timeout_seconds=request.timeout_seconds,
        )
    except (OwnedProcessCapacityError, OwnedProcessShutdownError) as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_CAP_EXCEEDED,
            message=f"command process capacity unavailable: {error}",
            retryable=True,
        ) from error
    except FileNotFoundError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message=f"command not found: {argv[0]}",
            retryable=False,
        ) from error
    except OSError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message=f"failed to execute command: {error}",
            retryable=True,
        ) from error


def _completed_result(
    completed: OwnedProcessResult,
    request: CommandRequest,
    workspace: WorkspaceGuard,
    *,
    progress: StagedTestProgress | None,
    call_started_at: float,
) -> ToolHandlerResult:
    command = request.command
    raw_stdout = completed.stdout or ""
    raw_stderr = completed.stderr or ""
    output_counters, output_truncated = _capture_counters(completed)
    resource_cleanup = _resource_cleanup_metadata(completed)

    if getattr(completed, "aborted", False):
        # Distinct from timeout: the user cancelled the turn and the owned
        # subprocess tree was terminated on request.
        raise ToolExecutionFailure(
            code=CMP_TOOL_COMMAND_ABORTED,
            message="command aborted by user cancellation",
            retryable=False,
        )
    if getattr(completed, "timed_out", False):
        return _timed_out_command_result(
            request,
            workspace,
            raw_stdout=raw_stdout,
            raw_stderr=raw_stderr,
            output_counters=output_counters,
            output_truncated=output_truncated,
            resource_cleanup=resource_cleanup,
        )
    outcome = _command_outcome(
        request,
        workspace,
        int(completed.returncode),
        raw_stdout=raw_stdout,
        raw_stderr=raw_stderr,
        output_counters=output_counters,
        output_truncated=output_truncated,
    )

    # ── Build response payload and metadata ───────────────────────
    payload = completed_payload(
        request,
        outcome,
        workspace_root=workspace.root,
        call_started_at=call_started_at,
    )
    metadata = completed_metadata(
        request,
        outcome,
        resource_cleanup=resource_cleanup,
        test_summary=_test_progress.summary_for(progress),
    )

    # ── Git operation tracking ────────────────────────────────────
    _attach_git_operations(payload, metadata, command, raw_stdout, raw_stderr)

    return ToolHandlerResult(
        output=json.dumps(payload, ensure_ascii=False, indent=2),
        success=outcome.is_ok,
        # A failing command must carry a code like every other tool failure.
        # Without one the failure summaries the model and the UI are shown
        # degrade to a bare tool name (``_summarize_failed_tool_outcomes``
        # formats ``"tool [code]"`` and drops the bracket when the code is
        # empty), which is exactly the tool that most often fails.
        error_code=None if outcome.is_ok else CMP_TOOL_EXECUTION_FAILED,
        metadata=metadata,
    )


def _command_outcome(  # noqa: PLR0913 - keyword-only result assembly.
    request: CommandRequest,
    workspace: WorkspaceGuard,
    exit_code: int,
    *,
    raw_stdout: str,
    raw_stderr: str,
    output_counters: dict[str, int] | None,
    output_truncated: bool,
) -> CommandOutcome:
    command = request.command

    # ── Semantic exit-code interpretation ─────────────────────────
    expected_exit_codes = request.expected_exit_codes
    expectation_met = (
        exit_code in expected_exit_codes if expected_exit_codes is not None else None
    )
    semantic = (
        None if expected_exit_codes is not None
        else _is_semantic_ok(command, exit_code, raw_stderr)
    )
    is_ok = bool(expectation_met) if expected_exit_codes is not None else (
        exit_code == 0 or semantic is not None
    )

    # ── Distillation + large-output persistence ──────────────────
    payload_stdout, payload_stderr, full_path = _prepare_command_output(
        workspace, command, raw_stdout, raw_stderr,
        output_truncated=output_truncated, output_counters=output_counters, distill=True,
    )
    covers_final_segment = _exit_code_covers_final_segment(command)
    return CommandOutcome(
        exit_code=exit_code,
        is_ok=is_ok,
        expectation_met=expectation_met,
        semantic=semantic,
        covers_final_segment=covers_final_segment,
        completed_with_warnings=covers_final_segment and bool(raw_stderr),
        raw_stdout=raw_stdout,
        raw_stderr=raw_stderr,
        payload_stdout=payload_stdout,
        payload_stderr=payload_stderr,
        full_path=full_path,
        output_fields=_output_fields(full_path, output_counters, output_truncated),
    )


def run_command_tool(
    arguments: dict[str, object],
    workspace: WorkspaceGuard,
) -> ToolHandlerResult:
    """Execute a shell command with safety checks and enriched output."""
    command = _validated_command(arguments)
    request = _command_request(command, arguments, workspace)

    # ── Sleep while a background job runs: wait on the job instead ──
    waited = _sleep_wait_result(request, arguments, workspace)
    if waited is not None:
        return waited

    argv = shell_harness.container_argv(
        command, request.cwd, request.classification_meta
    ) or _shell_argv(command)

    # ── Background execution ──────────────────────────────────────
    if arguments.get("run_in_background") is True:
        return _start_background_result(argv, request, workspace)

    # ── Synchronous execution ─────────────────────────────────────
    call_started_at = time.time()
    progress = _test_progress.tracker_for(command, request.cwd, workspace.root)
    _test_progress.activate(progress)  # picked up by _run_owned_process on this thread
    completed = _run_foreground(argv, request)
    return _completed_result(
        completed,
        request,
        workspace,
        progress=progress,
        call_started_at=call_started_at,
    )


# ── Background-job check tool ────────────────────────────────────────


def check_background_job_tool(
    arguments: dict[str, object],
    workspace: WorkspaceGuard,
) -> ToolHandlerResult:
    """Check status and output of a background shell job."""
    job_id = _validated_background_job_id(arguments)
    root = workspace.require_root()
    status = read_background_job(root, job_id)
    wait_ms = _parse_wait_ms(arguments)
    if wait_ms and status.get("state") == "running":
        status = wait_on_background_job(root, job_id, wait_ms / 1000)
    if status.get("state") == "not_found":
        raise ToolExecutionFailure(
            code=CMP_TOOL_BACKGROUND_NOT_FOUND,
            message=f"no background job found with id: {job_id}",
            retryable=False,
        )
    status.pop("schema_version", None)  # persistence detail, never model-facing
    _test_progress.attach_job_progress(status, job_id)
    if status.get("state") == "failed":
        # The job's own cwd is not recorded; the workspace root is the usual one.
        hint = _unresolved_command_hint(
            f"{status.get('stderr') or ''}\n{status.get('stdout') or ''}", cwd=root,
        )
        if hint is not None:
            status["hint"] = hint
    if status.get("state") in _TERMINAL_JOB_STATES:
        image_note = new_image_note.note_for_job(
            root, job_id, texts=(str(status.get("stdout") or ""), str(status.get("stderr") or "")),
        )
        if image_note:
            status[new_image_note.NOTE_KEY] = image_note
    # A running or terminal job (completed, failed, cancelled, timed out) is a
    # state the poll read successfully: ``state``/``exit_code``/``error`` carry
    # the job's outcome. Only an unreadable or rejected status fails the poll.
    if status.get("state") in _READABLE_JOB_STATES:
        return ToolHandlerResult(
            output=json.dumps(status, ensure_ascii=False, indent=2),
            success=True,
        )
    return ToolHandlerResult(
        output=json.dumps(status, ensure_ascii=False, indent=2),
        success=False,
        error_code=CMP_TOOL_EXECUTION_FAILED,
        metadata={
            "failure_class": "unavailable",
            "remediation": (
                f"The status of background job {job_id} could not be read or was rejected; "
                "polling again will not change that. Re-run the command if its result "
                "is still needed."
            ),
        },
    )


def stop_background_job_tool(
    arguments: dict[str, object],
    workspace: WorkspaceGuard,
) -> ToolHandlerResult:
    """Stop an active background shell job owned by this workspace."""
    job_id = _validated_background_job_id(arguments)
    status = stop_background_job(workspace.require_root(), job_id)
    if status.get("state") == "not_found":
        raise ToolExecutionFailure(
            code=CMP_TOOL_BACKGROUND_NOT_FOUND,
            message=f"no background job found with id: {job_id}",
            retryable=False,
        )
    status.pop("schema_version", None)  # persistence detail, never model-facing
    return ToolHandlerResult(
        output=json.dumps(status, ensure_ascii=False, indent=2),
        success=status.get("state") in ("completed", "failed"),
        metadata={
            "background_job_id": job_id,
            "stop_requested": bool(status.get("stop_requested")),
        },
    )
