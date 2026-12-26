"""Shared argument, path and result helpers for the filesystem tool family.

Kept free of the read/write handler graph so path-scoped callers (search, the
workspace manifest, edit and propose tools) can use them without importing
``filesystem``.
"""

from __future__ import annotations

import os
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


def is_sensitive_file_parts(parts: Any, *, external: bool = False) -> bool:
    from sidecar.ai.tools.sensitive_paths import is_sensitive_file_parts as is_sensitive

    return is_sensitive(parts, external=external)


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


_JENNY_PROFILE_MARKERS = ("profile-owner.json", "host-profile.json")


def _dir_has_jenny_profile_marker(folder: Path) -> bool:
    for marker in _JENNY_PROFILE_MARKERS:
        try:
            if (folder / marker).is_file():
                return True
        except OSError:
            continue
    return False


def _in_jenny_profile(resolved: Path, root: Path | None) -> bool:
    """True when ``resolved`` sits inside a directory carrying a Jenny profile marker (JB-102)."""
    cursor = resolved if resolved.is_dir() else resolved.parent
    stop = root.resolve() if root is not None else None
    for _ in range(64):
        if _dir_has_jenny_profile_marker(cursor):
            return True
        if stop is not None and cursor == stop:
            break
        parent = cursor.parent
        if parent == cursor:
            break
        cursor = parent
    return False


def is_sensitive_read(
    resolved: Path, root: Path | None, requested: str = "", *, external: bool = False
) -> bool:
    """Whether reading ``resolved`` (the real path) or ``requested`` (as spelled) is refused."""
    if not external and not guard_enabled():
        return False
    if is_sensitive_file_parts(_parts_under(resolved, root), external=external) or (
        bool(requested)
        and is_sensitive_file_parts(_requested_parts(requested, root), external=external)
    ):
        return True
    return external and _in_jenny_profile(resolved, root)


def refuse_sensitive_read(
    resolved: Path, root: Path | None, requested: str = "", *, external: bool = False
) -> None:
    if not is_sensitive_read(resolved, root, requested, external=external):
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
    """Drops sensitive files from a walk and counts them. Built once per search.

    ``left_out`` (row 252) are items the owner left out of an outside folder: dropped too, but never
    counted, so no result shows that or how many there are.
    """

    def __init__(
        self, root: Path | None, *, external: bool = False, left_out: tuple[str, ...] = (),
    ) -> None:
        self._root = root
        self._left_out = left_out
        # Folder -> the folded names left out directly in it; None: the folder itself is left out.
        self._left_out_folders: dict[Path, frozenset[str] | None] = {}
        self._external = external
        self._enabled = external or guard_enabled()
        self._folders: dict[Path, bool] = {}
        self.omitted = 0

    def allows(self, candidate: Path) -> bool:
        if self._left_out and self._is_left_out(candidate):
            return False
        if not self._enabled:
            return True
        if is_sensitive_file_parts(
            [candidate.name], external=self._external
        ) or self._in_sensitive_folder(candidate.parent):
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

    def allows_dir(self, folder: Path) -> bool:
        """Whether ``folder`` may be listed/traversed under this filter (JB-102)."""
        return not self._enabled or not self._in_sensitive_folder(folder)

    def _is_left_out(self, candidate: Path) -> bool:
        # Only a read outside the project leaves anything out, so startup need not load it.
        from sidecar.ai.tools.external_read_grant import (
            folded_name,
            is_left_out,
            left_out_names,
        )

        folder = candidate.parent
        if folder not in self._left_out_folders:
            # By its real path: a link or a short name may lead to a left-out item.
            real = os.path.realpath(folder)
            self._left_out_folders[folder] = (
                None if is_left_out(real, self._left_out) else left_out_names(real, self._left_out)
            )
        names = self._left_out_folders[folder]
        return (
            names is None or folded_name(candidate.name) in names
            or (candidate.is_symlink() and is_left_out(os.path.realpath(candidate), self._left_out))
        )

    def _in_sensitive_folder(self, folder: Path) -> bool:
        known = self._folders.get(folder)
        if known is None:
            known = is_sensitive_file_parts(
                [*_parts_under(folder, self._root), _FOLDER_PROBE], external=self._external
            )
            if not known and self._external:
                if _dir_has_jenny_profile_marker(folder):
                    known = True
                elif self._root is not None and folder not in {self._root, folder.parent}:
                    known = self._in_sensitive_folder(folder.parent)
            self._folders[folder] = known
        return known


def sensitive_files_note(count: int) -> str:
    return (
        f"Left out {count} credentials or key file(s) ({SENSITIVE_PATH_REASON}): "
        "their contents are not read."
    )
