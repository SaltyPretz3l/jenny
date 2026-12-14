"""Execute one auto-cleaned platform shell script outside the workspace."""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import tempfile
import time
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path

from sidecar.ai.error_codes import (
    CMP_TOOL_COERCED_ARGS_REJECTED,
    CMP_TOOL_INVALID_PATH,
    CMP_TOOL_IO_FAILED,
)
from sidecar.ai.tools.builtins import new_image_note, output_chunk_slot
from sidecar.ai.tools.builtins.shell import (
    _parse_command,
    run_command_tool,
    script_body_for_guard,
)
from sidecar.ai.tools.builtins.temp_script_interpreter import (
    SCRIPT_INTERPRETERS,
    add_probe_cleanup,
    interpreter_version_metadata,
    resolve_script_interpreter,
    script_command,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure, ToolHandlerResult
from sidecar.ai.tools.workspace import WorkspaceGuard
from sidecar.runtime.diagnostics import log_event

logger = logging.getLogger(__name__)
MAX_TEMP_SCRIPT_CHARS = 100_000
SCRIPT_SNIFF_LINE_LIMIT = 20
# Languages whose body is shell grammar (None = the platform's cmd/sh default).
_SHELL_SCRIPT_LANGUAGES = frozenset({None, "cmd", "sh", "powershell"})
_RAW_HEREDOC_PATTERN = re.compile(
    r"(?m)^[ \t]*(?:\S.*?[ \t])?<<-?[ \t]*['\"]?[A-Za-z_][A-Za-z0-9_]*['\"]?[ \t]*$"
)
_OMITTED_LANGUAGE_SCRIPT_PATTERNS = (
    (
        "python",
        re.compile(r"^(?:(?:import|from)\s+\w|def\s+\w+\(|print\()"),
    ),
    (
        "javascript",
        re.compile(r"^(?:(?:const|let|var)\s+\w+\s*=|console\.log\(|require\()"),
    ),
    (
        "powershell",
        re.compile(r"^(?:\$\w+\s*=|Write-(?:Host|Output)\b)"),
    ),
)


def run_temp_script_tool(
    arguments: dict[str, object], workspace: WorkspaceGuard
) -> ToolHandlerResult:
    script, cwd, language = _validated_inputs(arguments)
    call_started_at = time.time()
    language = language or ("cmd" if os.name == "nt" else "sh")
    temp_root = _create_temp_root()
    extension = SCRIPT_INTERPRETERS[language][1]
    interpreter: str | None = None
    script_path = temp_root / f"script{extension}"
    result: ToolHandlerResult | None = None
    cleanup_error_type: str | None = None
    execution_entered = False
    try:
        encoding = "utf-8-sig" if language == "powershell" else "utf-8"
        script_path.write_text(script, encoding=encoding, newline="")
        if os.name != "nt":
            script_path.chmod(0o700)
        interpreter = resolve_script_interpreter(language)
        command = script_command(script_path, language=language, interpreter=interpreter)
        delegated = _delegated_arguments(arguments, command=command, cwd=cwd)
        execution_entered = True
        with script_body_for_guard(script):
            result = _run_with_redacted_live_output(
                delegated, workspace=workspace, temp_root=temp_root,
            )
    except ToolExecutionFailure as error:
        if execution_entered:
            raise
        # A handler exception loses cleanup evidence at the MCP error boundary.
        # Return a failed result only where this owner knows no process started.
        result = ToolHandlerResult(
            output=error.message,
            success=False,
            error_code=error.code,
            metadata={
                **error.to_error_data(),
                "effects": "none",
                "resource_cleanup": {
                    "cleanup": "confirmed",
                    "process_tree_terminated": True,
                    "output_readers_terminated": True,
                    "reason": "no_native_process_started",
                },
            },
        )
    except OSError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message=f"temporary script setup failed: {type(error).__name__}",
            retryable=True,
        ) from error
    finally:
        cleanup_error_type = _cleanup_temp_root(temp_root)
    if result is None:
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message="temporary script did not produce a process result",
            retryable=True,
        )
    if cleanup_error_type is not None:
        result = replace(
            result,
            metadata={
                **result.metadata, "temp_cleanup_failed": True, "effects": "unknown",
                "resource_cleanup": {
                    "cleanup": "uncertain",
                    "process_tree_terminated": not execution_entered,
                    "output_readers_terminated": not execution_entered,
                    "reason": "temp_cleanup_failed",
                },
            },
        )
    return _redact_temp_details(
        result, temp_root=temp_root, language=language, interpreter=interpreter,
        image_note=lambda payload: _script_image_note(
            payload, script=script, cwd=cwd, workspace=workspace, started_at=call_started_at,
        ),
    )


def _script_image_note(
    payload: dict[str, object],
    *,
    script: str,
    cwd: str | None,
    workspace: WorkspaceGuard,
    started_at: float,
) -> str:
    """Images the script wrote: named in its source or its output."""
    root = workspace.root
    bases = [] if root is None or cwd is None else [root / cwd]
    return new_image_note.new_image_note(
        root,
        texts=(script, str(payload.get("stdout") or ""), str(payload.get("stderr") or "")),
        started_at=started_at, base_dirs=bases,
    )


def _create_temp_root() -> Path:
    try:
        return Path(tempfile.mkdtemp(prefix="jenny-tool-"))
    except OSError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message=f"temporary script setup failed: {type(error).__name__}",
            retryable=True,
        ) from error


def _validated_inputs(
    arguments: dict[str, object],
) -> tuple[str, str | None, str | None]:
    script = arguments.get("script")
    if not isinstance(script, str) or not script.strip():
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="tool argument 'script' must be a non-empty string",
            retryable=False,
        )
    if len(script) > MAX_TEMP_SCRIPT_CHARS:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"tool argument 'script' exceeds {MAX_TEMP_SCRIPT_CHARS} characters",
            retryable=False,
        )
    language = _validated_language(arguments.get("language"))
    if language is None and os.name == "nt" and _RAW_HEREDOC_PATTERN.search(script):
        raise ToolExecutionFailure(
            code=CMP_TOOL_COERCED_ARGS_REJECTED,
            message=(
                "POSIX heredoc syntax cannot run under cmd.exe; pass language: python "
                "(or sh on POSIX) instead."
            ),
            retryable=False,
        )
    if language is None:
        script_family = _obvious_script_family(script)
        if script_family is not None:
            raise ToolExecutionFailure(
                code=CMP_TOOL_COERCED_ARGS_REJECTED,
                message=(
                    f"script looks like {script_family}; pass language: {script_family} "
                    "(run_temp_script runs cmd/sh when language is omitted; pass "
                    "language: cmd or sh explicitly if this really is a shell script)"
                ),
                retryable=False,
            )
    if language in _SHELL_SCRIPT_LANGUAGES:
        # The blocked-pattern literal guard reads shell grammar; a Python or
        # JavaScript body (a comment, a string) is data to it, not commands.
        # run_command_tool still parses the generated one-line launcher.
        _parse_command({"command": script})
    raw_cwd = arguments.get("cwd")
    if raw_cwd is not None and not isinstance(raw_cwd, str):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="tool argument 'cwd' must be a string",
            retryable=False,
        )

    return script, raw_cwd, language


def _obvious_script_family(script: str) -> str | None:
    non_blank_lines: list[str] = []
    for line in script.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        non_blank_lines.append(stripped)
        if len(non_blank_lines) == SCRIPT_SNIFF_LINE_LIMIT:
            break

    for family, pattern in _OMITTED_LANGUAGE_SCRIPT_PATTERNS:
        if any(pattern.search(line) for line in non_blank_lines):
            return family
    return None


def _validated_language(value: object) -> str | None:
    if value is None or value == "":
        return None
    if not isinstance(value, str) or value not in SCRIPT_INTERPRETERS:
        valid = "|".join(SCRIPT_INTERPRETERS)
        raise ToolExecutionFailure(
            code=CMP_TOOL_COERCED_ARGS_REJECTED,
            message=f"tool argument 'language' must be one of {valid}",
            retryable=False,
        )
    if value == "cmd" and os.name != "nt":
        raise ToolExecutionFailure(
            code=CMP_TOOL_COERCED_ARGS_REJECTED,
            message=(
                "language 'cmd' requires Windows; current platform is POSIX. "
                "Pass language: python instead."
            ),
            retryable=False,
        )
    if value == "sh" and os.name == "nt":
        raise ToolExecutionFailure(
            code=CMP_TOOL_COERCED_ARGS_REJECTED,
            message=(
                "language 'sh' requires POSIX; current platform is Windows. "
                "Pass language: python instead."
            ),
            retryable=False,
        )
    return value



def _delegated_arguments(
    arguments: dict[str, object], *, command: str, cwd: str | None
) -> dict[str, object]:
    delegated: dict[str, object] = {
        "command": command,
        "timeout_seconds": arguments.get("timeout_seconds", 10),
    }
    if cwd is not None:
        delegated["cwd"] = cwd
    if "expected_exit_codes" in arguments:
        delegated["expected_exit_codes"] = arguments["expected_exit_codes"]
    return delegated


def _cleanup_temp_root(temp_root: Path) -> str | None:
    try:
        shutil.rmtree(temp_root)
        return None
    except OSError as error:
        error_type = type(error).__name__
        log_event(
            logger,
            logging.WARNING,
            component="ai.tools.run_temp_script",
            event="ai.tools.run_temp_script.cleanup_failed",
            message="Temporary script cleanup failed.",
            status="degraded",
            data={"error_type": error_type},
        )
        return error_type


def _run_with_redacted_live_output(
    arguments: dict[str, object],
    *,
    workspace: WorkspaceGuard,
    temp_root: Path,
) -> ToolHandlerResult:
    writer = output_chunk_slot.current_writer()
    if writer is None:
        return run_command_tool(arguments, workspace)

    def redacted_writer(batch: dict[str, object]) -> None:
        redacted = dict(batch)
        raw_lines = batch.get("lines")
        if isinstance(raw_lines, list):
            redacted["lines"] = [
                {
                    **line,
                    "text": _redact_temp_path(str(line.get("text") or ""), temp_root),
                }
                if isinstance(line, dict)
                else line
                for line in raw_lines
            ]
        writer(redacted)

    output_chunk_slot.begin_tool_call(redacted_writer)
    try:
        return run_command_tool(arguments, workspace)
    finally:
        output_chunk_slot.begin_tool_call(writer)


def _redact_temp_path(value: str, temp_root: Path) -> str:
    redacted = value.replace(str(temp_root), "<temporary-script>")
    return redacted.replace(str(temp_root).replace("\\", "/"), "<temporary-script>")


def _redact_temp_details(
    result: ToolHandlerResult,
    *,
    temp_root: Path,
    language: str,
    interpreter: str | None,
    image_note: Callable[[dict[str, object]], str],
) -> ToolHandlerResult:
    details = {
        "language": language,
        "interpreter": interpreter,
        **interpreter_version_metadata(
            interpreter, language,
            execution_completed=result.metadata.get("exit_code") is not None,
        ),
    }
    metadata = {**result.metadata, "temporary_script": True, **details}
    add_probe_cleanup(metadata, details)
    redacted_output = _redact_temp_path(result.output, temp_root)
    try:
        payload = json.loads(redacted_output)
    except (TypeError, json.JSONDecodeError):
        payload = {"output": redacted_output}
    if isinstance(payload, dict):
        payload.update(details)
        payload["command"] = "[temporary script]"
        payload.pop("cwd", None)
        if note := image_note(payload):
            payload[new_image_note.NOTE_KEY] = note
        if language == "python" and "ModuleNotFoundError:" in str(payload.get("stderr", "")):
            payload["hint"] = (
                "Temporary Python scripts run outside the workspace. For a workspace "
                "module, add the selected working directory explicitly: "
                "import sys; from pathlib import Path; sys.path.insert(0, str(Path.cwd())). "
                "For an installed dependency, verify sys.executable and use the project's "
                "documented interpreter before installing packages."
            )
        output = json.dumps(payload, ensure_ascii=False, indent=2)
    else:
        output = redacted_output
    return replace(
        result,
        output=output,
        metadata=metadata,
    )
