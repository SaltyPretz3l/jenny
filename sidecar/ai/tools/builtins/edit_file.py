"""Incremental text editing tool with workspace-local checkpointing."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from sidecar.ai.error_codes import (
    CMP_TOOL_CAP_EXCEEDED,
    CMP_TOOL_EXECUTION_FAILED,
    CMP_TOOL_INVALID_PATH,
    CMP_TOOL_IO_FAILED,
)
from sidecar.ai.tools.builtins import file_history
from sidecar.ai.tools.builtins.edit_matching import (
    EditSpec,
    FoldContext,
    dominant_newline,
    fold_edits,
    normalize_newlines,
    render_preserving_newlines,
)
from sidecar.ai.tools.builtins.file_atomic_write import (
    build_write_metadata,
    mutation_failure_metadata,
    write_edit_bytes_after_read,
)
from sidecar.ai.tools.builtins.file_history import checkpoint_lock_for, create_checkpoint
from sidecar.ai.tools.builtins.file_state import (
    ExistingTextState,
    attach_structured_diff_metadata,
    encode_text_for_existing_file,
    hides_file_text,
    load_existing_text_state_for_mutation,
    refuse_reserved_internal_path,
)
from sidecar.ai.tools.builtins.filesystem_common import (
    SENSITIVE_PATH_REASON,
    _checkpoint_failure_result,
    current_max_edit_file_bytes,
    failure_result,
    syntax_check_note,
    workspace_relative_path,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure, ToolHandlerResult
from sidecar.ai.tools.workspace import WorkspaceGuard
from sidecar.runtime.diagnostics import log_event

logger = logging.getLogger(__name__)

MAX_EDITS_PER_CALL = 20


def edit_file_tool(arguments: dict[str, object], workspace: WorkspaceGuard) -> ToolHandlerResult:
    file_path = arguments.get("file_path")
    expected_read_snapshot = arguments.get("expected_read_snapshot")
    normalize_bom = arguments.get("normalize_bom") is True

    if not isinstance(file_path, str) or not file_path.strip():
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="tool argument 'file_path' must be a non-empty string",
            retryable=False,
        )
    edits, is_batch = _validated_edits(arguments)
    unencodable = _unencodable_refusal(file_path, edits)
    if unencodable is not None:
        return unencodable

    root = workspace.require_root()
    try:
        workspace.ensure_scratch_dir_safe(file_path)
    except ToolExecutionFailure as error:
        return failure_result(
            message=error.message,
            error_code=error.code,
            metadata={"path": file_path.strip().replace("\\", "/")},
        )
    resolved = workspace.resolve_read_path(file_path)
    if not resolved.is_file():
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"path must point to a file: {file_path}",
            retryable=False,
        )

    relative_path = workspace_relative_path(resolved, root)
    normalized_relative = relative_path.replace("\\", "/")
    try:
        refuse_reserved_internal_path(normalized_relative, action="edit", root=root)
        workspace.ensure_scratch_dir_safe(normalized_relative)
    except ToolExecutionFailure as error:
        return failure_result(
            message=error.message,
            error_code=error.code,
            metadata={"path": normalized_relative},
        )
    try:
        with checkpoint_lock_for(resolved, root, timeout_seconds=15.0):
            return _edit_locked(
                resolved=resolved,
                edits=edits,
                is_batch=is_batch,
                workspace_root=root,
                workspace=workspace,
                expected_read_snapshot=expected_read_snapshot,
                normalize_bom=normalize_bom,
                journal_arguments=arguments,
            )
    except ToolExecutionFailure as error:
        if error.code != CMP_TOOL_IO_FAILED:
            raise
        log_event(
            logger,
            logging.ERROR,
            component="ai.tools.edit_file",
            event="ai.tools.edit_file.lock_failed",
            message=f"Edit lock/checkpoint failed for {file_path.strip()}",
            status="failure",
            data={"path": file_path.strip(), "code": error.code},
        )
        return failure_result(
            message=f"Could not safely edit {file_path.strip()}: {error.message}",
            error_code=error.code,
            metadata={
                **error.to_error_data(),
                "retryable": error.retryable,
                "path": workspace_relative_path(resolved, workspace.root),
            },
        )


def _validated_edits(arguments: dict[str, object]) -> tuple[tuple[EditSpec, ...], bool]:
    if "edits" not in arguments:
        old_string = arguments.get("old_string")
        new_string = arguments.get("new_string")
        if not isinstance(old_string, str) or not old_string:
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message="tool argument 'old_string' must be a non-empty string",
                retryable=False,
            )
        if not isinstance(new_string, str):
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message="tool argument 'new_string' must be a string",
                retryable=False,
            )
        return ((old_string, new_string, arguments.get("replace_all") is True),), False

    if "old_string" in arguments or "new_string" in arguments:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="tool argument 'edits' cannot be combined with top-level old_string/new_string",
            retryable=False,
        )
    raw_edits = arguments.get("edits")
    if not isinstance(raw_edits, list) or not raw_edits:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="tool argument 'edits' must be a non-empty list",
            retryable=False,
        )
    if len(raw_edits) > MAX_EDITS_PER_CALL:
        raise ToolExecutionFailure(
            code=CMP_TOOL_CAP_EXCEEDED,
            message=f"tool argument 'edits' supports at most {MAX_EDITS_PER_CALL} items",
            retryable=False,
        )

    validated: list[EditSpec] = []
    for index, item in enumerate(raw_edits, start=1):
        if not isinstance(item, dict):
            raise _invalid_edit_item(index, "must be an object")
        old_string = item.get("old_string")
        new_string = item.get("new_string")
        replace_all = item.get("replace_all", False)
        if not isinstance(old_string, str) or not old_string:
            raise _invalid_edit_item(index, "old_string must be a non-empty string")
        if not isinstance(new_string, str):
            raise _invalid_edit_item(index, "new_string must be a string")
        if not isinstance(replace_all, bool):
            raise _invalid_edit_item(index, "replace_all must be a boolean")
        validated.append((old_string, new_string, replace_all))
    return tuple(validated), True


def _unencodable_refusal(file_path: str, edits: tuple[EditSpec, ...]) -> ToolHandlerResult | None:
    """JB-022: refused before the file is read, so a lone surrogate cannot reveal a match."""
    try:
        "".join(part for old, new, _replace_all in edits for part in (old, new)).encode("utf-8")
    except UnicodeEncodeError:
        path = file_path.strip().replace("\\", "/")
        return failure_result(
            message=(
                f"Could not edit {path}: old_string or new_string contains invalid Unicode "
                "text that cannot be encoded as UTF-8. Nothing was written."
            ),
            error_code=CMP_TOOL_EXECUTION_FAILED,
            metadata={"path": path},
        )
    return None


def _restatement_refusal(
    relative_path: str, edits: tuple[EditSpec, ...], *, is_batch: bool, hidden: bool
) -> ToolHandlerResult | None:
    """Edits that change nothing, refused before the file is read.

    A lone one changes nothing. On a credential file any one is refused: a batch
    skips a restatement only when the text is there, which would say so.
    """
    if not is_batch and edits[0][0] == edits[0][1]:
        return failure_result(
            message="old_string and new_string are identical. No changes were applied.",
            error_code=CMP_TOOL_EXECUTION_FAILED,
            metadata={"path": relative_path},
        )
    if not hidden or not any(old == new for old, new, _replace_all in edits):
        return None
    return failure_result(
        message=(
            f"Could not edit {relative_path}: every edit of a credentials or key file must "
            f"change its text ({SENSITIVE_PATH_REASON}). Nothing was written."
        ),
        error_code=CMP_TOOL_EXECUTION_FAILED,
        metadata={"path": relative_path},
    )


def _uniform_failure(
    relative_path: str, failure: ToolHandlerResult, *, hidden: bool
) -> ToolHandlerResult:
    """JB-003: one answer for every edit of a credential file that does not apply.

    Not found, several matches, an ambiguous fallback and the size cap all read the
    same, with no count and no notice, so a failed edit says nothing about the text.
    """
    if not hidden:
        return failure
    return failure_result(
        message=(
            f"Could not edit {relative_path}: the edit did not apply and nothing was written. "
            "It is a credentials or key file, so the reason is not shown "
            f"({SENSITIVE_PATH_REASON}). "
            "Ask the user for the exact current text, or ask them to make the change."
        ),
        error_code=CMP_TOOL_EXECUTION_FAILED,
        metadata={"path": relative_path},
    )


def _invalid_edit_item(index: int, message: str) -> ToolExecutionFailure:
    return ToolExecutionFailure(
        code=CMP_TOOL_INVALID_PATH,
        message=f"edit {index} {message}",
        retryable=False,
    )


def _edit_locked(  # noqa: PLR0913
    *,
    resolved: Path,
    edits: tuple[EditSpec, ...],
    is_batch: bool,
    workspace_root: Path,
    workspace: WorkspaceGuard,
    expected_read_snapshot: object,
    normalize_bom: bool,
    journal_arguments: dict[str, object],
) -> ToolHandlerResult:
    relative_path = workspace_relative_path(resolved, workspace.root)
    hidden = hides_file_text(relative_path)
    restatement = _restatement_refusal(relative_path, edits, is_batch=is_batch, hidden=hidden)
    if restatement is not None:
        return restatement
    try:
        workspace.ensure_safe_mutation_path(resolved)
    except ToolExecutionFailure as error:
        return failure_result(
            message=f"Could not edit {relative_path}: {error.message}",
            error_code=error.code,
            metadata={"path": relative_path},
        )
    try:
        existing_state = load_existing_text_state_for_mutation(
            path=resolved,
            relative_path=relative_path,
            max_bytes=current_max_edit_file_bytes(),
            expected_snapshot_value=expected_read_snapshot,
            action="editing",
            # edit_file's unique-``old_string`` match is itself a stale-write
            # guard, so the read snapshot is optional here: when one is present
            # it still runs the strong equality check, and when it is missing
            # (never read, or invalidated after a write) the content-anchored
            # match below carries the edit instead of hard-failing. write_file
            # and apply_patch keep the snapshot mandatory (no content anchor).
            require_read_snapshot=False,
        )
    except ToolExecutionFailure as error:
        return failure_result(
            message=f"Could not edit {relative_path}: {error.message}",
            error_code=error.code,
            metadata={"path": relative_path},
        )

    newline_style = dominant_newline(existing_state.text)
    normalized_content = normalize_newlines(existing_state.text)
    max_final_bytes = current_max_edit_file_bytes()
    fallback_notices: list[str] = []
    folded = fold_edits(
        edits,
        content=normalized_content,
        context=FoldContext(
            relative_path=relative_path,
            newline_style=newline_style,
            max_final_bytes=max_final_bytes,
            name_failures=is_batch,
        ),
        fallback_notices=fallback_notices,
    )
    if isinstance(folded, ToolHandlerResult):
        return _uniform_failure(relative_path, folded, hidden=hidden)
    updated_content, total_replacements, applied_replace_all, skipped = folded

    rendered_content = render_preserving_newlines(
        existing_state.text, updated_content, newline_style
    )
    encoded = _encode_edited_content(
        rendered_content,
        resolved=resolved,
        relative_path=relative_path,
        existing_state=existing_state,
        max_bytes=max_final_bytes,
        normalize_bom=normalize_bom,
    )
    if isinstance(encoded, ToolHandlerResult):
        # JB-022: on a credential file the byte cap and an edit that changes nothing
        # answer like a miss, or they would say a guess matched.
        return _uniform_failure(relative_path, encoded, hidden=hidden)
    journal = workspace.mutation_journal
    recovery = _prepare_edit_recovery(
        journal=journal,
        journal_arguments=journal_arguments,
        workspace=workspace,
        workspace_root=workspace_root,
        target=resolved,
        relative_path=relative_path,
        encoded=encoded,
        pre_read=file_history.PreReadSource.of(existing_state.raw_bytes, existing_state.snapshot),
    )
    if isinstance(recovery, ToolHandlerResult):
        return recovery
    checkpoint, prepared = recovery
    try:
        write_edit_bytes_after_read(
            resolved, encoded, expected=existing_state.raw_bytes, workspace=workspace,
        )
    except ToolExecutionFailure as error:
        failure_metadata = mutation_failure_metadata(error, relative_path, journal, prepared)
        return failure_result(
            message=f"Failed to write edited file: {error.message}",
            error_code=error.code,
            metadata=failure_metadata,
        )

    metadata = build_write_metadata(
        path=relative_path,
        bytes_written=len(encoded),
        checkpoint=checkpoint,
        written=(resolved, encoded),
    )
    metadata.update(
        {
            "replacements": total_replacements,
            "replace_all": applied_replace_all,
            "read_snapshot_validated": existing_state.snapshot_validated,
        }
    )
    if prepared is not None and journal is not None:
        metadata["workspace_change_set"] = journal.mark_applied(prepared)
    if is_batch:
        metadata["edits_applied"] = len(edits) - len(skipped)
    if skipped:
        metadata["edits_skipped"] = list(skipped)
    fallback_note = _fallback_notice(metadata, fallback_notices)
    if not existing_state.snapshot_validated:
        # Applied without a read snapshot: the unique-target match is the only
        # stale-write guard on this path. Record it so the guarantee that
        # protected the write is auditable.
        log_event(
            logger,
            logging.INFO,
            component="ai.tools.edit_file",
            event="ai.tools.edit_file.content_anchored_apply",
            message=f"Applied content-anchored edit without read snapshot for {relative_path}",
            status="degraded",
            data={
                "path": relative_path,
                "replacements": total_replacements,
                "replace_all": applied_replace_all,
            },
        )
    attach_structured_diff_metadata(
        metadata,
        path=relative_path,
        old_text=existing_state.text,
        new_text=rendered_content,
        status="modified",
        logger=logger,
        pre_change_snapshot_root=workspace.pre_change_snapshot_root,
    )
    skipped_note = "".join(
        f" Edit {index} made no change and was skipped." for index in skipped
    )
    syntax_note = syntax_check_note(relative_path, rendered_content, len(encoded), metadata)
    return ToolHandlerResult(
        output=(
            f"The file {relative_path} has been updated."
            f"{skipped_note}{fallback_note}{syntax_note}"
        ),
        success=True,
        metadata=metadata,
    )


def _encode_edited_content(  # noqa: PLR0913 - explicit encode context.
    rendered_content: str,
    *,
    resolved: Path,
    relative_path: str,
    existing_state: ExistingTextState,
    max_bytes: int,
    normalize_bom: bool,
) -> bytes | ToolHandlerResult:
    """Encode the edited text, or the refusal / no-change result to return instead."""
    try:
        encoded = encode_text_for_existing_file(
            rendered_content,
            max_bytes=max_bytes,
            subject=f"edit_file final content for {relative_path}",
            preserve_utf8_bom=existing_state.has_utf8_bom and not normalize_bom,
            normalize_bom=normalize_bom,
        )
    except ToolExecutionFailure as error:
        return failure_result(
            message=f"Could not edit {relative_path}: {error.message}",
            error_code=error.code,
            metadata={"path": relative_path},
        )
    if encoded != existing_state.raw_bytes:
        return encoded
    # A batch whose edits cancel out: nothing to checkpoint, journal or write.
    return ToolHandlerResult(
        output=f"No changes written to {relative_path}: the edits leave its content unchanged.",
        success=True,
        metadata={
            **build_write_metadata(
                path=relative_path, bytes_written=0, written=(resolved, encoded)
            ),
            "changed": False,
        },
    )


def _fallback_notice(metadata: dict[str, object], steps: list[str]) -> str:
    if not steps:
        return ""
    metadata["match_fallback"] = steps[-1]
    return "".join(f" (matched after normalising {step})" for step in dict.fromkeys(steps))


def _prepare_edit_recovery(  # noqa: PLR0913 - explicit recovery context.
    *,
    journal: Any,
    journal_arguments: dict[str, object],
    workspace: WorkspaceGuard,
    workspace_root: Path,
    target: Path,
    relative_path: str,
    encoded: bytes,
    pre_read: file_history.PreReadSource | None,
) -> tuple[file_history.CheckpointInfo, Any] | ToolHandlerResult:
    if journal is None:
        return create_checkpoint(target, workspace_root, pre_read=pre_read), None
    # Plan and materialisation reuse the bytes just read while the file keeps that
    # identity; otherwise they re-read it and refuse a mismatch.
    planned = file_history.plan_checkpoint(target, workspace_root, pre_read=pre_read)
    prepared = journal.prepare_file_change(
        journal_arguments,
        tool_name="edit_file",
        target=target,
        relative_path=relative_path,
        new_bytes=encoded,
        checkpoint=planned,
    )
    try:
        checkpoint = file_history.materialize_checkpoint_plan(
            target,
            workspace_root,
            planned,
            is_object_pinned=workspace.is_recovery_object_pinned,
            pre_read=pre_read,
        )
    except ToolExecutionFailure as error:
        return _checkpoint_failure_result(journal, prepared, relative_path, error)
    return checkpoint, prepared
