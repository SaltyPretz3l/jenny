"""Shared argument, path and result helpers for the filesystem tool family.

Kept free of the read/write handler graph so path-scoped callers (search, the
workspace manifest, edit and propose tools) can use them without importing
``filesystem``.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Iterator
from dataclasses import replace
from pathlib import Path
from typing import Any

from sidecar.ai.error_codes import (
    CMP_TOOL_EXECUTION_FAILED,
    CMP_TOOL_INVALID_PATH,
    CMP_TOOL_POLICY_DENIED,
)
from sidecar.ai.feature_flags import FEATURE_SENSITIVE_PATH_GUARD
from sidecar.ai.tools.builtins.settings import _FILESYSTEM_SETTINGS, default_on_feature_enabled
from sidecar.ai.tools.contracts import ToolExecutionFailure, ToolHandlerResult


# Row 220: the write handlers reach the syntax check through this shared module so their
# own sibling-import counts stay under the import fan-out caps. It and the sensitive-path
# list load on first use: neither is needed to start the sidecar (startup import budget).
def syntax_check_note(*args: Any, **kwargs: Any) -> Any:
    from sidecar.ai.tools.builtins.syntax_check import syntax_check_note as note

    return note(*args, **kwargs)


def is_sensitive_file_parts(parts: Any) -> bool:
    from sidecar.ai.tools.sensitive_paths import is_sensitive_file_parts as is_sensitive

    return is_sensitive(parts)


SEARCH_IGNORE_DIRS = frozenset(
    {
        ".bzr",
        ".git",
        ".hg",
        ".jj",
        ".jenny",
        ".sl",
        ".svn",
        "__pycache__",
        "node_modules",
        "venv",
        ".venv",
    }
)


def _as_path_argument(arguments: dict[str, object], *, allow_empty: bool = False) -> str:
    value = arguments.get("path", ".")
    if not isinstance(value, str):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="tool argument 'path' must be a string",
            retryable=False,
        )
    if allow_empty:
        return value
    if value.strip():
        return value
    raise ToolExecutionFailure(
        code=CMP_TOOL_INVALID_PATH,
        message="tool argument 'path' cannot be empty",
        retryable=False,
    )


def current_max_edit_file_bytes() -> int:
    return int(_FILESYSTEM_SETTINGS["max_edit_file_bytes"])


def encode_utf8_text(value: str) -> bytes:
    try:
        return value.encode("utf-8")
    except UnicodeEncodeError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_EXECUTION_FAILED,
            message="content contains invalid Unicode text that cannot be encoded as UTF-8",
            retryable=False,
        ) from error


def _checkpoint_failure_result(
    journal: Any,
    prepared: Any,
    relative_path: str,
    error: ToolExecutionFailure,
) -> ToolHandlerResult:
    summary = journal.mark_failed_sequence(prepared, prepared.sequences[0])
    return failure_result(
        message=f"Failed to create recovery checkpoint: {error.message}",
        error_code=error.code,
        metadata={"path": relative_path, "workspace_change_set": summary},
    )


def workspace_relative_path(path: Path, root: Path | None) -> str:
    if root is None:
        return path.as_posix()
    try:
        return path.relative_to(root).as_posix()
    except ValueError:
        return path.as_posix()


def failure_result(
    *,
    message: str,
    error_code: str = CMP_TOOL_EXECUTION_FAILED,
    metadata: dict[str, object] | None = None,
) -> ToolHandlerResult:
    return ToolHandlerResult(
        output=message,
        success=False,
        error_code=error_code,
        metadata=dict(metadata or {}),
    )


# --- Sensitive files (row 214 S3) -------------------------------------------
# A project's credential files stay out of what a read tool returns: read_file, the
# rich-file and dataset readers and the skill reader refuse such a path; grep_search
# and glob_files leave it out of their walk and say how many they left out. The name
# rule is ``sensitive_paths.is_sensitive_file_parts`` and the switch is
# ``JENNY_ENABLE_SENSITIVE_PATH_GUARD=0``; this section only decides what to do with
# the answer.

SENSITIVE_PATH_REASON = "sensitive_path"
# A last part no list matches: it makes ``is_sensitive_file_parts`` test only the folders before it.
_FOLDER_PROBE = "x"


def guard_enabled() -> bool:
    return default_on_feature_enabled(FEATURE_SENSITIVE_PATH_GUARD)


def _parts_under(path: Path, root: Path | None) -> tuple[str, ...]:
    if root is not None:
        try:
            return path.relative_to(root).parts
        except ValueError:
            pass
    return path.parts


def _requested_parts(requested: str, root: Path | None) -> tuple[str, ...]:
    """The parts of the path as asked for, below the root when it is an absolute path inside it."""
    if root is not None and Path(requested).is_absolute():
        try:
            return Path(requested).relative_to(root).parts
        except ValueError:
            pass
    return tuple(re.split(r"[\\/]+", requested))


def is_sensitive_read(resolved: Path, root: Path | None, requested: str = "") -> bool:
    """Whether reading ``resolved`` (the real path) or ``requested`` (as spelled) is refused."""
    if not guard_enabled():
        return False
    return is_sensitive_file_parts(_parts_under(resolved, root)) or (
        bool(requested) and is_sensitive_file_parts(_requested_parts(requested, root))
    )


def refuse_sensitive_read(resolved: Path, root: Path | None, requested: str = "") -> None:
    if not is_sensitive_read(resolved, root, requested):
        return
    shown = (
        requested.replace("\\", "/")
        if requested and not Path(requested).is_absolute()
        else workspace_relative_path(resolved, root)
    )
    raise ToolExecutionFailure(
        code=CMP_TOOL_POLICY_DENIED,
        message=(
            f"{shown} is a credentials or key file, so its contents are not read "
            f"({SENSITIVE_PATH_REASON}). If you need a value from it, ask the user for that value."
        ),
        retryable=False,
    )


class SensitiveWalkFilter:
    """Drops sensitive files from a walk and counts them. Built once per search."""

    def __init__(self, root: Path | None) -> None:
        self._root = root
        self._enabled = guard_enabled()
        self._folders: dict[Path, bool] = {}
        self.omitted = 0

    def allows(self, candidate: Path) -> bool:
        if not self._enabled:
            return True
        if is_sensitive_file_parts([candidate.name]) or self._in_sensitive_folder(candidate.parent):
            self.omitted += 1
            return False
        return True

    def only_allowed(self, candidates: Iterable[Path]) -> Iterator[Path]:
        return (candidate for candidate in candidates if self.allows(candidate))

    def annotate(self, result: ToolHandlerResult) -> ToolHandlerResult:
        """A grep result with ``skipped_sensitive_files`` and, when any were left out, the note."""
        result.metadata["skipped_sensitive_files"] = self.omitted
        if not self.omitted:
            return result
        return replace(result, output=f"{result.output}\n{sensitive_files_note(self.omitted)}")

    def _in_sensitive_folder(self, folder: Path) -> bool:
        known = self._folders.get(folder)
        if known is None:
            known = is_sensitive_file_parts([*_parts_under(folder, self._root), _FOLDER_PROBE])
            self._folders[folder] = known
        return known


def sensitive_files_note(count: int) -> str:
    return (
        f"Left out {count} credentials or key file(s) ({SENSITIVE_PATH_REASON}): "
        "their contents are not read."
    )
