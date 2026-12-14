"""Keep a project's ``.jenny`` state folder self-ignoring for Git.

Like ``.venv`` or ``.pytest_cache``, Jenny drops ``.jenny/.gitignore`` = ``*``
whenever it creates or writes into a project's ``.jenny`` folder, so the folder
never shows as untracked in Source Control and cannot be committed by accident.

Contract (kept in sync with ``services/jenny-project-dir.js``):

* only a directory literally named ``.jenny`` is touched;
* an existing ``.jenny/.gitignore`` is never overwritten (exclusive create,
  which also refuses a link planted at that name);
* a ``.jenny`` that is a link/reparse point or not a directory is left alone;
* best-effort: every failure is swallowed so the caller's operation proceeds.

Callers pass the ``.jenny`` path they already built behind their own
workspace-root containment checks; this module adds no other path inputs.
"""

from __future__ import annotations

import os
import stat as stat_module
from pathlib import Path

from sidecar.ai.error_codes import CMP_TOOL_INVALID_PATH
from sidecar.ai.tools.contracts import ToolExecutionFailure

JENNY_STATE_DIR_NAME = ".jenny"
JENNY_SCRATCH_DIR_NAME = "scratch"
JENNY_GITIGNORE_NAME = ".gitignore"
JENNY_GITIGNORE_CONTENT = "# Created by Jenny: this folder holds Jenny's local state.\n*\n"
_WINDOWS_REPARSE_POINT_ATTRIBUTE = 0x400
# `.jenny/scratch` is two path parts; a scratch entry needs a third.
_SCRATCH_DIR_PARTS = 2
_SCRATCH_ENTRY_MIN_PARTS = 3


def is_plain_directory(path: Path) -> bool:
    info = os.lstat(path)
    if not stat_module.S_ISDIR(info.st_mode):
        return False
    attributes = int(getattr(info, "st_file_attributes", 0) or 0)
    return not attributes & _WINDOWS_REPARSE_POINT_ATTRIBUTE


_is_plain_directory = is_plain_directory


def is_scratch_relative_path(path: str) -> bool:
    """True iff workspace-relative ``path`` lies strictly inside ``.jenny/scratch/``."""
    normalized = path.strip().replace("\\", "/")
    while normalized.startswith("./"):
        normalized = normalized[2:]
    parts = normalized.casefold().split("/")
    return (
        len(parts) >= _SCRATCH_ENTRY_MIN_PARTS
        and parts[0] == JENNY_STATE_DIR_NAME
        and parts[1] == JENNY_SCRATCH_DIR_NAME
        and bool(parts[2])
        and not any(part in {".", ".."} for part in parts)
    )


def _is_within_root(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def require_plain_scratch_dir_if_present(directory: Path) -> None:
    """Refuse a symlink, Windows junction, or non-directory at ``.jenny`` / ``.jenny/scratch``."""
    try:
        if not is_plain_directory(directory):
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message=(
                    "Refusing to access .jenny/scratch: directory is a symlink, "
                    "junction, or not a plain directory."
                ),
                retryable=False,
            )
    except FileNotFoundError:
        return
    except OSError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=f"Refusing to access .jenny/scratch: failed to inspect directory ({error}).",
            retryable=False,
        ) from error


def reject_link_jenny_prefix(target: Path, root: Path) -> None:
    """Refuse a symlink/junction at ``.jenny`` or ``.jenny/scratch`` before ``resolve()``."""
    normalized = Path(os.path.abspath(os.path.normpath(str(target))))
    if not _is_within_root(normalized, root):
        return
    parts = normalized.relative_to(root).parts
    if not parts:
        return
    first_part = parts[0]
    first_is_jenny = (
        first_part.casefold() == JENNY_STATE_DIR_NAME
        or (os.name == "nt" and "~" in first_part)
    )
    if not first_is_jenny:
        return
    first_path = root / first_part
    if first_part.casefold() == JENNY_STATE_DIR_NAME:
        require_plain_scratch_dir_if_present(first_path)
        if len(parts) >= _SCRATCH_DIR_PARTS and (
            parts[1].casefold() == JENNY_SCRATCH_DIR_NAME
            or (os.name == "nt" and "~" in parts[1])
        ):
            require_plain_scratch_dir_if_present(first_path / parts[1])
        return
    # On Windows, an 8.3 short alias (e.g. JENNY~1) can name `.jenny`.
    jenny_dir = root / JENNY_STATE_DIR_NAME
    try:
        first_stat = os.lstat(first_path)
        jenny_stat = os.lstat(jenny_dir)
    except OSError:
        return
    if (first_stat.st_dev, first_stat.st_ino) == (jenny_stat.st_dev, jenny_stat.st_ino):
        require_plain_scratch_dir_if_present(jenny_dir)
        if len(parts) >= _SCRATCH_DIR_PARTS and (
            parts[1].casefold() == JENNY_SCRATCH_DIR_NAME or "~" in parts[1]
        ):
            require_plain_scratch_dir_if_present(jenny_dir / parts[1])


def ensure_scratch_dir_safe_for_root(root: Path, path: str) -> None:
    """Refuse access under ``.jenny/scratch/`` if ``.jenny`` or ``scratch`` is a link."""
    is_target = is_scratch_relative_path(path)
    if not is_target:
        candidate_text = str(path or "").strip()
        if candidate_text and "\x00" not in candidate_text:
            requested = Path(candidate_text)
            candidate = requested if requested.is_absolute() else root / requested
            normalized = Path(os.path.abspath(os.path.normpath(str(candidate))))
            try:
                lexical = normalized.relative_to(root).as_posix()
            except ValueError:
                lexical = None
            is_target = lexical is not None and is_scratch_relative_path(lexical)
    if not is_target:
        return
    require_plain_scratch_dir_if_present(root / JENNY_STATE_DIR_NAME)
    require_plain_scratch_dir_if_present(root / JENNY_STATE_DIR_NAME / JENNY_SCRATCH_DIR_NAME)


def ensure_jenny_dir_gitignore(jenny_dir: Path | str) -> bool:
    """Create ``<jenny_dir>/.gitignore`` = ``*`` if absent; return whether it wrote."""

    try:
        directory = Path(jenny_dir)
        if directory.name != JENNY_STATE_DIR_NAME or not is_plain_directory(directory):
            return False
        flags = (
            os.O_WRONLY
            | os.O_CREAT
            | os.O_EXCL
            | getattr(os, "O_BINARY", 0)
            | getattr(os, "O_NOFOLLOW", 0)
        )
        fd = os.open(directory / JENNY_GITIGNORE_NAME, flags, 0o644)
        try:
            os.write(fd, JENNY_GITIGNORE_CONTENT.encode("utf-8"))
        finally:
            os.close(fd)
        return True
    except (OSError, ValueError, TypeError):
        return False


__all__ = [
    "JENNY_GITIGNORE_CONTENT",
    "JENNY_GITIGNORE_NAME",
    "JENNY_SCRATCH_DIR_NAME",
    "JENNY_STATE_DIR_NAME",
    "ensure_jenny_dir_gitignore",
    "ensure_scratch_dir_safe_for_root",
    "is_plain_directory",
    "is_scratch_relative_path",
    "reject_link_jenny_prefix",
    "require_plain_scratch_dir_if_present",
]
