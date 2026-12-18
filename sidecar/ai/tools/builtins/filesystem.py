"""Filesystem tool builtins scoped to tools workspace root."""

from __future__ import annotations

import io
import os
from pathlib import Path

from sidecar.ai.error_codes import (
    CMP_TOOL_INVALID_PATH,
    CMP_TOOL_IO_FAILED,
    CMP_TOOL_OUTSIDE_WORKSPACE,
)
from sidecar.ai.tools.builtins.file_atomic_write import (
    write_bytes_atomic,  # noqa: F401 - compatibility re-export for existing callers.
)
from sidecar.ai.tools.builtins.file_history import (
    checkpoint_lock_for,
    checkpoint_store_lock_for,
)
from sidecar.ai.tools.builtins.file_state import (
    READ_SNAPSHOT_SCOPE_FULL,
    READ_SNAPSHOT_SCOPE_PARTIAL,
    build_read_snapshot,
    encode_text_for_existing_file,
    is_binary_file,
    refuse_reserved_internal_path,
)
from sidecar.ai.tools.builtins.filesystem_common import (
    _as_path_argument,
    current_max_edit_file_bytes,
    failure_result,
    refuse_sensitive_read,
    workspace_relative_path,
)
from sidecar.ai.tools.builtins.filesystem_content import is_supported_media_path, read_media_file
from sidecar.ai.tools.builtins.filesystem_external import (
    external_read_target,
    external_scope,
    is_external_folder,
    lexically_outside,
    non_text_failure,
    outside_project_failure,
)
from sidecar.ai.tools.builtins.filesystem_read_text import (
    _oversize_read_hint,
    _read_decoded_file,
    _read_file_window,
)
from sidecar.ai.tools.builtins.filesystem_read_window import (
    MAX_READ_BYTES,
    build_read_window_result,
    read_output_char_budget_from_arguments,
)
from sidecar.ai.tools.builtins.filesystem_rich import (
    RICH_FILE_SUFFIXES,
    read_rich_file,
    rich_paging_hint,
)
from sidecar.ai.tools.builtins.filesystem_write import (
    _write_file_locked,
    _write_store_artifact_locked,
)
from sidecar.ai.tools.builtins.markdown_sections import (
    extract_markdown_sections,
    parse_requested_headings,
)
from sidecar.ai.tools.builtins.settings import (
    _FILESYSTEM_SETTINGS,
    DEFAULT_MAX_EDIT_FILE_BYTES,  # noqa: F401 - re-export
    configure_filesystem_tools,  # noqa: F401 - re-export
)
from sidecar.ai.tools.contracts import (
    ToolExecutionFailure,
    ToolHandlerResult,
    canonicalize_tool_arguments,
)
from sidecar.ai.tools.external_read_grant import granted_external_path
from sidecar.ai.tools.hosted_file_io import hosted_file_io_enabled
from sidecar.ai.tools.workspace import WorkspaceGuard


def _extract_paginated_int(
    arguments: dict[str, object],
    key: str,
    *,
    minimum: int,
) -> int | None:
    value = arguments.get(key)
    if value is None:
        return None
    if isinstance(value, bool):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"tool argument '{key}' must be an integer",
            retryable=False,
        )
    if isinstance(value, int):
        candidate = value
    elif isinstance(value, str):
        token = value.strip()
        if not token or not token.isdigit():
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message=f"tool argument '{key}' must be an integer",
                retryable=False,
            )
        candidate = int(token)
    else:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"tool argument '{key}' must be an integer",
            retryable=False,
        )
    if candidate < minimum:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"tool argument '{key}' must be >= {minimum}",
            retryable=False,
        )
    return candidate


def _read_target(path: str, workspace: WorkspaceGuard) -> tuple[Path, str, Path | None]:
    """(file, name in results, containment root; None means the workspace root)."""
    granted = granted_external_path(path)
    if granted is not None:
        # Row 252: the one outside file this call's file access grant allows.
        return external_read_target(path, granted)
    # Desktop only (a hosted or Team host has no file access rules to point at): an absolute path
    # outside the folder gets one answer, whatever the disk says, so it never shows what exists.
    outside = not hosted_file_io_enabled() and lexically_outside(path, workspace.root)
    if outside and os.name == "nt" and path[:2] in {"\\\\", "//"}:
        raise outside_project_failure()  # a network path is never touched
    try:
        resolved = workspace.resolve_read_path(path)
    except ToolExecutionFailure as error:
        if outside and error.code in {CMP_TOOL_OUTSIDE_WORKSPACE, CMP_TOOL_INVALID_PATH}:
            raise outside_project_failure() from None
        raise
    refuse_sensitive_read(resolved, workspace.root, path, external=is_external_folder(workspace))
    if is_external_folder(workspace):
        # Row 252 checkpoint 2: inside a folder a rule allows; named by its full path.
        return resolved, str(resolved), workspace.root
    return resolved, workspace_relative_path(resolved, workspace.root), None


def read_file_tool(arguments: dict[str, object], workspace: WorkspaceGuard) -> ToolHandlerResult:
    arguments, workspace = external_scope(arguments, workspace, refuse_outside=False)
    path = _as_path_argument(arguments)
    resolved, relative_path, external_root = _read_target(path, workspace)
    if not resolved.is_file():
        # Split the failure modes: the generic "must point to a file" left
        # models unable to tell a missing file from a directory and they gave
        # up instead of correcting course.
        if resolved.is_dir():
            message = (
                f"path is a directory, not a file: {path}. "
                "Use list_dir to list its contents."
            )
        else:
            # Missing paths fail earlier in resolve_read_path (strict); this
            # branch is the residue of exotic non-regular-file paths.
            message = f"path is not a regular file: {path}"
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=message,
            retryable=False,
        )
    headings_requested = "headings" in arguments
    if headings_requested and {"offset", "limit", "pages", "cursor"} & arguments.keys():
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="'headings' is mutually exclusive with offset, limit, pages, and cursor",
            retryable=False,
        )
    if headings_requested and resolved.suffix.lower() not in {".md", ".markdown", ".mdown"}:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="tool argument 'headings' is only supported for Markdown files; "
            + rich_paging_hint(resolved.suffix),
            retryable=False,
        )
    non_text = is_supported_media_path(resolved) or resolved.suffix.lower() in RICH_FILE_SUFFIXES
    if non_text and external_root is not None:
        raise non_text_failure(resolved)
    if non_text and hosted_file_io_enabled():
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="Hosted workspace reading supports text files.", retryable=False,
        )
    if _FILESYSTEM_SETTINGS["image_read_enabled"] and is_supported_media_path(resolved):
        return read_media_file(
            resolved,
            relative_path=relative_path,
            pages_argument=arguments.get("pages"),
            cursor_argument=arguments.get("cursor"),
            authorized_root=workspace.require_root(),
        )
    rich_file_kind = RICH_FILE_SUFFIXES.get(resolved.suffix.lower())
    if _FILESYSTEM_SETTINGS["rich_files_enabled"] and rich_file_kind is not None:
        return read_rich_file(
            kind=rich_file_kind,
            arguments=arguments,
            workspace=workspace,
        )
    if is_binary_file(resolved):
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message=f"binary files are not supported: {path}",
            retryable=False,
        )
    output_char_budget = read_output_char_budget_from_arguments(arguments)
    pagination_requested = "offset" in arguments or "limit" in arguments
    if pagination_requested:
        offset = _extract_paginated_int(arguments, "offset", minimum=0) or 0
        limit = _extract_paginated_int(arguments, "limit", minimum=1)
        return _read_file_window(
            resolved=resolved,
            relative_path=relative_path,
            offset=offset,
            limit=limit,
            root=external_root or workspace.require_root(),
            output_char_budget=output_char_budget,
        )
    workspace.check_file_size(resolved, MAX_READ_BYTES, hint=_oversize_read_hint(resolved))
    stat_result, raw_bytes, content, encoding = _read_decoded_file(
        resolved, relative_path=relative_path, max_bytes=MAX_READ_BYTES,
        root=external_root or workspace.require_root(),
    )
    if headings_requested:
        section_read = extract_markdown_sections(
            content,
            parse_requested_headings(arguments["headings"]),
        )
        snapshot = build_read_snapshot(
            relative_path=relative_path,
            scope=READ_SNAPSHOT_SCOPE_PARTIAL,
            stat_result=stat_result,
            encoding=encoding,
        )
        return ToolHandlerResult(
            output=section_read.text,
            success=True,
            metadata={
                "path": relative_path,
                "encoding": encoding,
                "headings": list(section_read.matched_headings),
                "missing_headings": list(section_read.missing_headings),
                "truncated": section_read.truncated,
                "read_snapshot": snapshot.to_metadata(),
            },
        )
    if len(content) > output_char_budget:
        # Too long for one result: show the head as a window that names the
        # next offset. Every byte was read and hashed, so the snapshot stays
        # full and the read-before-write gate is satisfied as before.
        all_lines = io.StringIO(content, newline="").readlines()
        return build_read_window_result(
            relative_path=relative_path,
            stat_result=stat_result,
            offset=0,
            limit=None,
            total_lines=len(all_lines),
            selected_lines=all_lines,
            truncated_by_bytes=False,
            full_file_bytes=raw_bytes,
            encoding=encoding,
            whole_file_read=True,
            output_char_budget=output_char_budget,
        )
    snapshot = build_read_snapshot(
        relative_path=relative_path,
        scope=READ_SNAPSHOT_SCOPE_FULL,
        stat_result=stat_result,
        raw_bytes=raw_bytes,
        encoding=encoding,
    )
    return ToolHandlerResult(
        output=content,
        success=True,
        metadata={
            "path": relative_path,
            "encoding": encoding,
            "read_snapshot": snapshot.to_metadata(),
        },
    )


def _write_store_artifact(
    workspace: WorkspaceGuard,
    artifact_parts: tuple[str, ...],
    *,
    content: str,
    encoded: bytes,
    expected_read_snapshot: object,
    normalize_bom: bool,
) -> ToolHandlerResult:
    relative_path = f".jenny/artifacts/{'/'.join(artifact_parts)}"
    store = workspace.internal_store()
    try:
        artifact_ref = store.resolve("artifacts", artifact_parts)
        with checkpoint_store_lock_for(
            relative_path,
            store,
            timeout_seconds=15.0,
        ):
            return _write_store_artifact_locked(
                store=store,
                artifact_ref=artifact_ref,
                content=content,
                encoded=encoded,
                relative_path=relative_path,
                expected_read_snapshot=expected_read_snapshot,
                normalize_bom=normalize_bom,
                pre_change_snapshot_root=workspace.pre_change_snapshot_root,
                is_object_pinned=workspace.is_recovery_object_pinned,
            )
    except ToolExecutionFailure as error:
        return failure_result(
            message=f"Could not safely write {relative_path}: {error.message}",
            error_code=error.code,
            metadata={"path": relative_path},
        )


def write_file_tool(arguments: dict[str, object], workspace: WorkspaceGuard) -> ToolHandlerResult:
    normalized_arguments, _aliases = canonicalize_tool_arguments(
        tool_name="write_file",
        arguments=dict(arguments or {}),
    )
    path = _as_path_argument(normalized_arguments)
    content = normalized_arguments.get("content")
    expected_read_snapshot = normalized_arguments.get("expected_read_snapshot")
    normalize_bom = normalized_arguments.get("normalize_bom") is True
    if not isinstance(content, str):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="tool argument 'content' must be a string",
            retryable=False,
        )
    artifact_parts = _artifact_store_parts(path, workspace.require_root())
    if artifact_parts is not None and len(artifact_parts) < 2:
        return failure_result(
            message=(
                "Writes under .jenny/artifacts must be session-scoped "
                "(for example .jenny/artifacts/<session-id>/file.ext). "
                "Use create_artifact to create session artifacts."
            ),
            error_code=CMP_TOOL_INVALID_PATH,
            metadata={"path": path.replace("\\", "/")},
        )
    try:
        encoded = encode_text_for_existing_file(
            content,
            max_bytes=current_max_edit_file_bytes(),
            subject=f"write_file content for {path}",
            preserve_utf8_bom=False,
            normalize_bom=normalize_bom,
        )
    except ToolExecutionFailure as error:
        return failure_result(
            message=f"Could not write {path}: {error.message}",
            error_code=error.code,
            metadata={"path": path},
        )
    if artifact_parts is not None:
        return _write_store_artifact(
            workspace,
            artifact_parts,
            content=content,
            encoded=encoded,
            expected_read_snapshot=expected_read_snapshot,
            normalize_bom=normalize_bom,
        )
    root = workspace.require_root()
    try:
        workspace.ensure_scratch_dir_safe(path)
    except ToolExecutionFailure as error:
        return failure_result(
            message=error.message,
            error_code=error.code,
            metadata={"path": path.strip().replace("\\", "/")},
        )
    resolved = workspace.resolve_write_path(path)
    relative_path = workspace_relative_path(resolved, workspace.root)
    try:
        refuse_reserved_internal_path(relative_path, action="write")
        workspace.ensure_scratch_dir_safe(relative_path)
        with checkpoint_lock_for(
            resolved,
            root,
            timeout_seconds=15.0,
        ):
            return _write_file_locked(
                resolved=resolved,
                content=content,
                encoded=encoded,
                relative_path=relative_path,
                workspace=workspace,
                expected_read_snapshot=expected_read_snapshot,
                normalize_bom=normalize_bom,
                journal_arguments=normalized_arguments,
            )
    except ToolExecutionFailure as error:
        if error.code not in {CMP_TOOL_INVALID_PATH, CMP_TOOL_IO_FAILED}:
            raise
        return failure_result(
            message=error.message if error.code == CMP_TOOL_INVALID_PATH else (
                f"Could not safely write {relative_path}: {error.message}"
            ),
            error_code=error.code,
            metadata={**error.to_error_data(), "retryable": error.retryable, "path": relative_path},
        )


def _artifact_store_parts(path: str, workspace_root: Path) -> tuple[str, ...] | None:
    requested = Path(path.strip())
    candidate = requested if requested.is_absolute() else workspace_root / requested
    normalized = Path(os.path.abspath(os.path.normpath(str(candidate))))
    parts = normalized.parts
    for index in range(len(parts) - 1):
        if parts[index].lower() != ".jenny" or parts[index + 1].lower() != "artifacts":
            continue
        try:
            marker_parent = Path(*parts[:index]).resolve(strict=True)
        except OSError:
            return None
        if os.path.normcase(str(marker_parent)) == os.path.normcase(str(workspace_root)):
            return parts[index + 2 :]
        return None
    return None
