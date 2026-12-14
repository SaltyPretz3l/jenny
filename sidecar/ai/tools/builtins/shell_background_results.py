"""Background-job result files under ``.jenny/tool-results``: the terminal
status payload, the capped full-output file and the stale-job retention sweep."""

from __future__ import annotations

import logging

from sidecar.ai.tools.builtins import shell_harness
from sidecar.ai.tools.builtins.shell_background_status import (
    MAX_INLINE_OUTPUT_CHARS,
    MAX_STATUS_ERROR_CHARS,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.sanitization import sanitize_tool_output_no_truncate
from sidecar.ai.tools.workspace_store import (
    GuardedWorkspaceStore,
    StoreRef,
)

# Defense in depth for output.txt: the owned-process capture is already
# bounded far below this, so only a raised capture cap could reach it.
MAX_BACKGROUND_OUTPUT_BYTES = 50 * 1024 * 1024
JOB_RETENTION_SECONDS = 7 * 24 * 60 * 60
FULL_OUTPUT_FILE = "output.txt"
_OUTPUT_SIZE_MARKER = "\n...[truncated due to background output size cap]"
# Result files log under the shell_background logger, as before the split.
logger = logging.getLogger("sidecar.ai.tools.builtins.shell_background")


def _sanitize_status_for_persistence(status: dict[str, object]) -> dict[str, object]:
    safe_status = dict(status)
    for key in ("stdout", "stderr", "error"):
        value = safe_status.get(key)
        if isinstance(value, str):
            safe_status[key] = sanitize_tool_output_no_truncate(
                value, tool_name="run_command_background"
            )
    return safe_status


def sweep_stale_job_dirs(store: GuardedWorkspaceStore) -> None:
    """Drop job directories older than the retention (read at call time)."""
    shell_harness.sweep_stale_job_dirs(store, retention_seconds=JOB_RETENTION_SECONDS)


def _truncate_output(
    value: str, failure: bool = False, path: str | None = None,
) -> tuple[str, bool]:
    return shell_harness.background_output(
        value, cap=MAX_INLINE_OUTPUT_CHARS, failure=failure, display_path=path
    )


def _limit_output_bytes(value: str) -> tuple[str, bool]:
    encoded = value.encode("utf-8", errors="replace")
    if len(encoded) <= MAX_BACKGROUND_OUTPUT_BYTES:
        return value, False
    trimmed = encoded[:MAX_BACKGROUND_OUTPUT_BYTES].decode("utf-8", errors="ignore")
    return f"{trimmed}{_OUTPUT_SIZE_MARKER}", True


def _persist_full_output(
    store: GuardedWorkspaceStore,
    job_ref: StoreRef,
    stdout: str,
    stderr: str,
    force: bool = False,
) -> tuple[str | None, bool]:
    combined_parts: list[str] = []
    if stdout:
        combined_parts.append(f"STDOUT:\n{stdout}")
    if stderr:
        combined_parts.append(f"STDERR:\n{stderr}")
    combined = "\n\n".join(combined_parts)
    combined_size = len(combined.encode("utf-8", errors="replace"))
    inline = combined_size <= min(MAX_INLINE_OUTPUT_CHARS, MAX_BACKGROUND_OUTPUT_BYTES)
    if inline and not force:
        return None, False
    limited, output_file_truncated = _limit_output_bytes(combined)
    try:
        output = store.write_text_atomic(
            store.child(job_ref, FULL_OUTPUT_FILE),
            limited,
            max_bytes=MAX_BACKGROUND_OUTPUT_BYTES + len(_OUTPUT_SIZE_MARKER.encode("utf-8")),
        )
    except ToolExecutionFailure:
        return None, output_file_truncated
    return output.absolute_path, output_file_truncated


def _build_terminal_status(  # noqa: PLR0913
    *,
    job_id: str,
    state: str,
    exit_code: int,
    stdout: str,
    stderr: str,
    error: str | None = None,
    command: str = "",
    store: GuardedWorkspaceStore,
    job_ref: StoreRef,
    source_output_truncated: bool = False,
    output_counters: dict[str, int] | None = None,
) -> dict[str, object]:
    safe_stdout = sanitize_tool_output_no_truncate(
        stdout or "", tool_name="run_command_background"
    )
    safe_stderr = sanitize_tool_output_no_truncate(
        stderr or "", tool_name="run_command_background"
    )
    model_stdout, model_stderr, distilled = shell_harness.distill_background_output(
        command=command, stdout=safe_stdout, stderr=safe_stderr, job_id=job_id, store=store
    )
    # The verbatim capture is written from the raw streams; distilled markers point at it.
    full_output_path, output_file_truncated = _persist_full_output(
        store, job_ref, safe_stdout, safe_stderr, force=distilled
    )
    if distilled:
        model_stdout, model_stderr = shell_harness.point_markers_at_capture(
            (model_stdout, model_stderr), (safe_stdout, safe_stderr), full_output_path
        )
    truncated_stdout, stdout_truncated = _truncate_output(
        model_stdout, state == "failed", full_output_path
    )
    truncated_stderr, stderr_truncated = _truncate_output(
        model_stderr, state == "failed", full_output_path
    )
    payload: dict[str, object] = {
        "job_id": job_id,
        "state": state,
        "exit_code": exit_code,
        "stdout": truncated_stdout,
        "stderr": truncated_stderr,
    }
    if error:
        payload["error"] = sanitize_tool_output_no_truncate(
            error, tool_name="run_command_background"
        )[:MAX_STATUS_ERROR_CHARS]
    if full_output_path is not None:
        payload["full_output_path"] = full_output_path
        payload["full_output_complete"] = not (
            output_file_truncated or source_output_truncated
        )
    if output_file_truncated:
        payload["output_file_truncated"] = True
    if output_file_truncated or source_output_truncated:
        payload["output_size_exceeded"] = True
    if stdout_truncated or stderr_truncated or source_output_truncated:
        payload["output_truncated"] = True
    if output_counters is not None:
        payload["output_counters"] = output_counters
    return payload
