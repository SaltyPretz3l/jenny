"""Locked write paths for ``write_file``: workspace files (journaled or
checkpointed) and session artifacts in the guarded workspace store."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable

from sidecar.ai.error_codes import CMP_TOOL_INVALID_PATH, CMP_TOOL_IO_FAILED
from sidecar.ai.tools.builtins.file_atomic_write import (
    build_write_metadata,
    mutation_failure_metadata,
    write_hosted_bytes_after_read,
)
from sidecar.ai.tools.builtins.file_history import (
    CheckpointInfo,
    create_checkpoint,
    create_store_checkpoint,
    materialize_checkpoint_plan,
    plan_checkpoint,
)
from sidecar.ai.tools.builtins.file_state import (
    READ_SNAPSHOT_SCOPE_FULL,
    attach_structured_diff_metadata,
    build_read_snapshot,
    decode_text_state_strict,
    encode_text_for_existing_file,
    is_binary_content,
    is_binary_extension,
    load_existing_text_state_for_mutation,
    require_full_read_snapshot,
    validate_current_snapshot,
)
from sidecar.ai.tools.builtins.filesystem_common import (
    _checkpoint_failure_result,
    current_max_edit_file_bytes,
    failure_result,
    syntax_check_note,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure, ToolHandlerResult

if TYPE_CHECKING:
    from sidecar.ai.tools.workspace import WorkspaceGuard

# The write path logs under the filesystem tool's logger, as before the split.
logger = logging.getLogger("sidecar.ai.tools.builtins.filesystem")


def _write_store_artifact_locked(  # noqa: PLR0913
    *,
    store: Any,
    artifact_ref: Any,
    content: str,
    encoded: bytes,
    relative_path: str,
    expected_read_snapshot: object,
    normalize_bom: bool,
    pre_change_snapshot_root: str | None,
    is_object_pinned: Callable[[str], bool],
) -> ToolHandlerResult:
    checkpoint = CheckpointInfo(created=False)
    old_text = ""
    diff_status = "created"
    existing = store.read(
        artifact_ref,
        max_bytes=current_max_edit_file_bytes(),
        missing_ok=True,
    )
    if existing is not None:
        if is_binary_extension(Path(relative_path)) or is_binary_content(existing.data):
            return failure_result(
                message=f"Could not write {relative_path}: binary files are not supported",
                error_code=CMP_TOOL_IO_FAILED,
                metadata={"path": relative_path},
            )
        decoded = decode_text_state_strict(existing.data, relative_path=relative_path)
        old_text = decoded.text
        encoded = encode_text_for_existing_file(
            content,
            max_bytes=current_max_edit_file_bytes(),
            subject=f"write_file content for {relative_path}",
            preserve_utf8_bom=decoded.has_utf8_bom and not normalize_bom,
            normalize_bom=normalize_bom,
        )
        current_snapshot = build_read_snapshot(
            relative_path=relative_path,
            scope=READ_SNAPSHOT_SCOPE_FULL,
            stat_result=existing.stat_result,
            raw_bytes=existing.data,
        )
        expected_snapshot = require_full_read_snapshot(
            expected_read_snapshot,
            relative_path=relative_path,
            action="writing",
        )
        validate_current_snapshot(
            expected_snapshot=expected_snapshot,
            current_snapshot=current_snapshot,
            relative_path=relative_path,
            action="writing",
        )
        if existing.data == encoded:
            return ToolHandlerResult(
                output=f"No changes written to {relative_path}.",
                success=True,
                metadata={
                    **build_write_metadata(path=relative_path, bytes_written=0),
                    "changed": False,
                },
            )
        diff_status = "modified"
        checkpoint = create_store_checkpoint(
            artifact_ref, relative_path, store, is_object_pinned=is_object_pinned
        )

    store.write_bytes_atomic(
        artifact_ref,
        encoded,
        max_bytes=current_max_edit_file_bytes(),
    )
    metadata = build_write_metadata(
        path=relative_path,
        bytes_written=len(encoded),
        checkpoint=checkpoint,
    )
    metadata["changed"] = True
    attach_structured_diff_metadata(
        metadata,
        path=relative_path,
        old_text=old_text,
        new_text=content,
        status=diff_status,
        logger=logger,
        pre_change_snapshot_root=pre_change_snapshot_root,
    )
    return ToolHandlerResult(
        output=f"Wrote {len(encoded)} bytes to {relative_path}",
        success=True,
        metadata=metadata,
    )


def _write_file_locked(  # noqa: PLR0913
    *,
    resolved: Path,
    content: str,
    encoded: bytes,
    relative_path: str,
    workspace: WorkspaceGuard,
    expected_read_snapshot: object,
    normalize_bom: bool,
    journal_arguments: dict[str, object],
) -> ToolHandlerResult:
    checkpoint = CheckpointInfo(created=False)
    checkpoint_plan = CheckpointInfo(created=False)
    old_text = ""
    diff_status = "created"
    expected_bytes = None
    journal = workspace.mutation_journal
    try:
        workspace.ensure_safe_mutation_path(resolved)
    except ToolExecutionFailure as error:
        return failure_result(
            message=f"Could not write {relative_path}: {error.message}",
            error_code=error.code,
            metadata={"path": relative_path},
        )
    if resolved.exists():
        if resolved.is_dir():
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message="path must point to a file",
                retryable=False,
            )
        try:
            existing_state = load_existing_text_state_for_mutation(
                path=resolved,
                relative_path=relative_path,
                max_bytes=current_max_edit_file_bytes(),
                expected_snapshot_value=expected_read_snapshot,
                action="writing",
            )
        except ToolExecutionFailure as error:
            return failure_result(
                message=f"Could not write {relative_path}: {error.message}",
                error_code=error.code,
                metadata={"path": relative_path},
            )
        encoded = encode_text_for_existing_file(
            content,
            max_bytes=current_max_edit_file_bytes(),
            subject=f"write_file content for {relative_path}",
            preserve_utf8_bom=existing_state.has_utf8_bom and not normalize_bom,
            normalize_bom=normalize_bom,
        )
        if existing_state.raw_bytes == encoded:
            return ToolHandlerResult(
                output=f"No changes written to {relative_path}.",
                success=True,
                metadata={**build_write_metadata(
                    path=relative_path, bytes_written=0, written=(resolved, encoded),
                ), "changed": False},
            )
        old_text = existing_state.text
        expected_bytes = existing_state.raw_bytes
        diff_status = "modified"
        if journal is not None:
            checkpoint_plan = plan_checkpoint(
                resolved, workspace.require_root(), data=existing_state.raw_bytes
            )
        else:
            checkpoint = create_checkpoint(
                resolved,
                workspace.require_root(),
                is_object_pinned=workspace.is_recovery_object_pinned,
            )

    prepared = (
        journal.prepare_file_change(
            journal_arguments,
            tool_name="write_file",
            target=resolved,
            relative_path=relative_path,
            new_bytes=encoded,
            checkpoint=checkpoint_plan,
        )
        if journal is not None
        else None
    )

    checkpoint_result = _materialize_write_checkpoint(
        workspace=workspace,
        target=resolved,
        planned=checkpoint_plan,
        journal=journal,
        prepared=prepared,
        fallback=checkpoint,
        relative_path=relative_path,
    )
    if isinstance(checkpoint_result, ToolHandlerResult):
        return checkpoint_result
    checkpoint = checkpoint_result

    try:
        write_hosted_bytes_after_read(
            resolved,
            encoded,
            expected=expected_bytes,
            workspace=workspace,
        )
        workspace.ensure_scratch_gitignore(relative_path)
    except ToolExecutionFailure as error:
        failure_metadata = mutation_failure_metadata(error, relative_path, journal, prepared)
        return failure_result(
            message=f"Failed to write file: {error.message}",
            error_code=error.code,
            metadata=failure_metadata,
        )

    metadata = build_write_metadata(
        path=relative_path,
        bytes_written=len(encoded),
        checkpoint=checkpoint, written=(resolved, encoded),
    )
    metadata["changed"] = True
    if prepared is not None and journal is not None:
        metadata["workspace_change_set"] = journal.mark_applied(prepared)
    attach_structured_diff_metadata(
        metadata,
        path=relative_path,
        old_text=old_text,
        new_text=content,
        status=diff_status,
        logger=logger,
        pre_change_snapshot_root=workspace.pre_change_snapshot_root,
    )
    syntax_note = syntax_check_note(relative_path, content, len(encoded), metadata)
    return ToolHandlerResult(
        output=f"Wrote {len(encoded)} bytes to {relative_path}{syntax_note}",
        success=True,
        metadata=metadata,
    )


def _materialize_write_checkpoint(  # noqa: PLR0913 - explicit recovery context.
    *,
    workspace: WorkspaceGuard,
    target: Path,
    planned: CheckpointInfo,
    journal: Any,
    prepared: Any,
    fallback: CheckpointInfo,
    relative_path: str,
) -> CheckpointInfo | ToolHandlerResult:
    if prepared is None or journal is None or not target.exists():
        return fallback
    try:
        return materialize_checkpoint_plan(
            target,
            workspace.require_root(),
            planned,
            is_object_pinned=workspace.is_recovery_object_pinned,
        )
    except ToolExecutionFailure as error:
        return _checkpoint_failure_result(journal, prepared, relative_path, error)
