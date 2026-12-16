"""run_command output handling: one redaction pass per stream, errors-first
distillation, persistence of large captures under ``.jenny/tool-results``, the
capture fields shared by the payload and the metadata, and the timed-out result,
whose partial capture is persisted like any large output."""

from __future__ import annotations

import logging
import uuid
from typing import TYPE_CHECKING

from sidecar.ai.tools.builtins.shell_command_result import _timed_out_result
from sidecar.ai.tools.contracts import ToolExecutionFailure, ToolHandlerResult
from sidecar.ai.tools.distill import (
    FILTER_SNIFF_CHARS,
    FULL_OUTPUT_PATH_PLACEHOLDER,
    MAX_DISTILL_INPUT_CHARS,
    distill_command_output,
    is_distill_enabled,
    open_omission_store,
    select_filter,
)
from sidecar.ai.tools.sanitization import sanitize_tool_output_no_truncate
from sidecar.ai.tools.tool_result_files import spill_name
from sidecar.ai.tools.workspace_store import (
    GuardedWorkspaceStore,
    StoredObject,
    WorkspaceStoreKind,
)

if TYPE_CHECKING:
    from sidecar.ai.tools.builtins.shell_command_args import CommandRequest
    from sidecar.ai.tools.workspace import WorkspaceGuard

# Output handling logs under the shell tool's logger, as before the split.
logger = logging.getLogger("sidecar.ai.tools.builtins.shell")

MAX_OUTPUT_CHARS = 20_000


def _redacted_streams(raw_stdout: str, raw_stderr: str) -> tuple[str, str]:
    """Run the full redaction pipeline once per stream for every consumer."""
    return (
        sanitize_tool_output_no_truncate(raw_stdout, tool_name="run_command"),
        sanitize_tool_output_no_truncate(raw_stderr, tool_name="run_command"),
    )


def _persist_large_output(
    workspace: WorkspaceGuard,
    output: str,
    *,
    force: bool = False,
    redacted: bool = False,
) -> StoredObject | None:
    """Write only redacted output when it exceeds ``MAX_OUTPUT_CHARS``.

    ``redacted=True`` means *output* already passed the redaction pipeline.
    The size check stays after redaction: a replacement marker can lengthen
    the text past the threshold.
    """
    safe_output = (
        output if redacted else sanitize_tool_output_no_truncate(output, tool_name="run_command")
    )
    if not force and len(safe_output) <= MAX_OUTPUT_CHARS:
        return None
    store = GuardedWorkspaceStore(workspace.require_root())
    # Named like every other spill, so it carries the chat's tag and chat deletion
    # removes it (JB-038).
    output_ref = store.resolve(WorkspaceStoreKind.TOOL_RESULTS, spill_name("run"))
    try:
        return store.write_text_atomic(output_ref, safe_output)
    except ToolExecutionFailure:
        # Output persistence is best-effort; the refusal is only observable
        # via this log line (no full_output_path is ever returned/written).
        logger.warning(
            "guarded store refused large command output persistence",
            exc_info=True,
        )
        return None


def _maybe_distill_output(  # noqa: PLR0913 - keyword-only shared-redaction seam.
    workspace: WorkspaceGuard,
    command: str,
    raw_stdout: str,
    raw_stderr: str,
    output_id: str,
    *,
    redacted: tuple[str, str] | None = None,
) -> tuple[str, str, bool]:
    """Errors-first distillation of stdout/stderr when ``tools_distill_enabled``.

    Distillation runs on already-redacted bytes (``sanitize_tool_output_no_truncate``)
    so the omission store never holds an un-redacted secret; *redacted* passes
    the caller's ``_redacted_streams`` result so the pipeline is not rerun. The
    distilled result is used ONLY when a filter actually collapsed something;
    otherwise the raw streams fall through to today's path (byte-identical to
    flag-off). Any failure — store construction, filter, or redaction — falls
    back to the raw streams, losing nothing.
    """
    if not is_distill_enabled():
        return raw_stdout, raw_stderr, False
    try:
        # Cheap pre-checks: most run_command output (ls, git, cat, ...) matches
        # no filter. Sniff on the raw command + a bounded head of the raw
        # output; skip outsized inputs entirely (the model only sees the first
        # MAX_OUTPUT_CHARS and the complete bounded capture is already
        # available via a redacted full_output_path artifact).
        if len(raw_stdout) + len(raw_stderr) > MAX_DISTILL_INPUT_CHARS:
            return raw_stdout, raw_stderr, False
        sniff_head = (
            f"{raw_stdout}\n{raw_stderr}" if raw_stderr else raw_stdout
        )[:FILTER_SNIFF_CHARS]
        if select_filter(command=command, content=sniff_head) is None:
            return raw_stdout, raw_stderr, False

        root = workspace.require_root()
        redacted_stdout, redacted_stderr = (
            redacted if redacted is not None else _redacted_streams(raw_stdout, raw_stderr)
        )
        store = open_omission_store(GuardedWorkspaceStore(root))
        result = distill_command_output(
            stdout=redacted_stdout,
            stderr=redacted_stderr,
            command=command,
            store=store,
            source=output_id,
        )
        if result.distilled:
            return result.stdout, result.stderr, True
        return raw_stdout, raw_stderr, False
    except Exception:  # noqa: BLE001 — fallback-to-raw is the invariant
        logger.warning("tool-output distillation failed; using raw output", exc_info=True)
        return raw_stdout, raw_stderr, False


def _prepare_command_output(  # noqa: PLR0913 - one call site per result shape.
    workspace: WorkspaceGuard,
    command: str,
    raw_stdout: str,
    raw_stderr: str,
    *,
    output_truncated: bool,
    output_counters: dict[str, int] | None,
    distill: bool,
) -> tuple[str, str, StoredObject | None]:
    """Return the payload streams and the persisted full capture, if any.

    Each stream is redacted once; the persisted capture and the distiller
    share that result.
    """
    safe_stdout, safe_stderr = _redacted_streams(raw_stdout, raw_stderr)
    combined = safe_stdout + safe_stderr
    if output_truncated and output_counters is not None:
        combined = (
            f"{combined}\n...[{output_counters['discarded_bytes']} output bytes discarded "
            "after the bounded capture limit]"
        )
    output_id = uuid.uuid4().hex[:12]
    payload_stdout, payload_stderr, distilled = (
        _maybe_distill_output(
            workspace, command, raw_stdout, raw_stderr, output_id,
            redacted=(safe_stdout, safe_stderr),
        )
        if distill
        else (raw_stdout, raw_stderr, False)
    )
    full_path = _persist_large_output(
        workspace, combined, force=distilled, redacted=True,
    )
    if not distilled:
        return payload_stdout, payload_stderr, full_path
    if full_path is None:
        # Markers would point at a capture that was never written.
        return raw_stdout, raw_stderr, None
    display_path = full_path.display_path
    return (
        payload_stdout.replace(FULL_OUTPUT_PATH_PLACEHOLDER, display_path),
        payload_stderr.replace(FULL_OUTPUT_PATH_PLACEHOLDER, display_path),
        full_path,
    )


def _output_fields(
    full_path: StoredObject | None,
    output_counters: dict[str, int] | None,
    output_truncated: bool,
) -> dict[str, object]:
    """Capture fields shared by the model payload and the result metadata."""
    fields: dict[str, object] = {}
    if full_path is not None:
        fields["full_output_path"] = full_path.absolute_path
        fields["full_output_display_path"] = full_path.display_path
        fields["full_output_complete"] = not output_truncated
    if output_counters is not None:
        fields["output_counters"] = output_counters
    if output_truncated:
        fields["output_truncated"] = True
    return fields


def _timed_out_command_result(  # noqa: PLR0913 - keyword-only result assembly.
    request: CommandRequest,
    workspace: WorkspaceGuard,
    *,
    raw_stdout: str,
    raw_stderr: str,
    output_counters: dict[str, int] | None,
    output_truncated: bool,
    resource_cleanup: dict[str, object],
) -> ToolHandlerResult:
    # The partial capture is persisted like any large output so a middle
    # truncation marker always names a recoverable full_output path.
    timeout_stdout, timeout_stderr, timeout_path = _prepare_command_output(
        workspace, request.command, raw_stdout, raw_stderr,
        output_truncated=output_truncated, output_counters=output_counters, distill=False,
    )
    return _timed_out_result(
        command=request.command,
        display_cwd=request.display_cwd,
        stdout=timeout_stdout,
        stderr=timeout_stderr,
        full_path=timeout_path,
        timeout_seconds=request.timeout_seconds,
        output_fields=_output_fields(timeout_path, output_counters, output_truncated),
        resource_cleanup=resource_cleanup,
        classification_meta=request.classification_meta,
    )
