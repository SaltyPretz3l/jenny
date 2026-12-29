"""Row 252: reads outside the project folder that a file access rule allows.

Electron decided, for this call, that the owner's rule covers the path the model named
(``sidecar/ai/tools/external_read_grant.py``). This module re-checks it on disk as it is
opened: the path must still resolve to itself (no link, junction or reparse point on the
way), and pass the credentials-file guard over its whole path.

* A file rule (checkpoint 1): ``read_file`` reads that one regular file through the same
  capped, handle-verified readers as a workspace read, with the file's own folder as the
  containment root, so a swapped-in link fails at open.
* A folder rule (checkpoint 2): ``read_file``, ``list_dir``, ``glob_files`` and
  ``grep_search`` run with an ``ExternalFolderGuard`` rooted at that folder instead of the
  workspace guard. Its containment is the workspace guard's (a link out of the folder is
  refused), it writes nothing, a listing leaves credentials files out, and a search leaves out
  credentials files and PDFs, as it does in a project. What the owner left out of the folder
  is refused by name like any other outside path; listings and searches drop it and say only
  that something may be left out, never what or how many (owner, 2026-12-23).

Only text is read: images, PDFs and office documents outside the project are not. Without a
grant, an absolute path outside the folder gets one plain refusal that does not say whether
anything exists there.
"""

from __future__ import annotations

import os
from pathlib import Path

from sidecar.ai.error_codes import (
    CMP_TOOL_INVALID_PATH,
    CMP_TOOL_OUTSIDE_PROJECT_FILE,
    CMP_TOOL_OUTSIDE_WORKSPACE,
)
from sidecar.ai.tools.builtins.filesystem_common import refuse_sensitive_read
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.external_read_grant import (
    OUTSIDE_PROJECT_MESSAGE,
    ExternalReadGrant,
    expand_home,
    folded_path,
    granted_external_folder,
    is_left_out,
    is_same_or_within,
)
from sidecar.ai.tools.hosted_file_io import hosted_file_io_enabled
from sidecar.ai.tools.workspace import WorkspaceGuard
from sidecar.ai.tools.workspace_path_identity import is_network_path

# Windows file attributes of a cloud placeholder whose content is not on this PC: opening one
# downloads it. FILE_ATTRIBUTE_OFFLINE, _RECALL_ON_OPEN and _RECALL_ON_DATA_ACCESS.
_NOT_LOCAL_ATTRIBUTES = 0x1000 | 0x40000 | 0x400000
LEFT_OUT_NOTE = "...[the user may have left some items out of this folder in Settings]"


def outside_project_failure() -> ToolExecutionFailure:
    return ToolExecutionFailure(
        code=CMP_TOOL_OUTSIDE_PROJECT_FILE, message=OUTSIDE_PROJECT_MESSAGE, retryable=False,
    )


def lexically_outside(path: str, root: Path | None) -> bool:
    """An absolute path that, as written, is not the root or under it."""
    if root is None or not os.path.isabs(path):
        return False
    return not is_same_or_within(path, str(root))


def is_not_local(path: Path) -> bool:
    """A cloud placeholder (OneDrive and the like) whose content is not stored on this PC."""
    try:
        attributes = getattr(os.stat(path, follow_symlinks=False), "st_file_attributes", 0)
    except OSError:
        return False
    return bool(attributes & _NOT_LOCAL_ATTRIBUTES)


def not_local_failure(requested: str) -> ToolExecutionFailure:
    return ToolExecutionFailure(
        code=CMP_TOOL_INVALID_PATH,
        message=(
            f"{requested} is not stored on this PC (a cloud file that is only online). "
            "Jenny does not download it: ask the user to make it available offline."
        ),
        retryable=False,
    )


class ExternalFolderGuard(WorkspaceGuard):
    """A read-only guard rooted at a folder a file access rule allows (row 252 checkpoint 2)."""

    external_folder = True

    def __init__(self, root: str, excluded: tuple[str, ...] = ()) -> None:
        super().__init__(root)
        self.excluded = excluded

    def ensure_safe_mutation_path(self, resolved_path: Path) -> Path:
        raise outside_project_failure()

    # A search's walk and a glob's literal start pass through here: what was left out answers as
    # outside the folder does, before it is entered or counted (JB-460).
    def ensure_within_root(self, resolved_path: Path) -> Path:
        # As named first: the answer never shows whether a left-out item exists.
        if is_left_out(str(resolved_path), self.excluded):
            raise outside_project_failure()
        try:
            resolved = super().ensure_within_root(resolved_path)
        except ToolExecutionFailure as error:
            if error.code == CMP_TOOL_OUTSIDE_WORKSPACE:
                raise outside_project_failure() from None
            raise
        if is_left_out(str(resolved), self.excluded):  # a link or a short name for one
            raise outside_project_failure()
        return resolved

    # Every resolve_*_path funnels through here: a write never resolves, and a link inside the
    # folder that leads out of it is outside the project too.
    def _resolve_path(self, requested_path: str, *, strict: bool) -> Path:
        # As named, before the disk is read: the answer never shows whether a left-out item exists.
        named = os.path.join(str(self.root), requested_path)
        # A short name (`PAYSLI~1`) is spelled out as far as the disk knows it.
        if not strict or is_network_path(requested_path) or is_left_out(named, self.excluded) or (
            self.excluded and is_left_out(os.path.realpath(named), self.excluded)
        ):
            raise outside_project_failure()
        try:
            resolved = super()._resolve_path(requested_path, strict=True)
        except ToolExecutionFailure as error:
            if error.code == CMP_TOOL_OUTSIDE_WORKSPACE:
                raise outside_project_failure() from None
            raise
        if is_left_out(str(resolved), self.excluded):  # a link or a short name for one
            raise outside_project_failure()
        # Only a file's content downloads; an online-only folder can still be listed.
        if resolved.is_file() and is_not_local(resolved):
            raise not_local_failure(str(requested_path))
        return resolved


def is_external_folder(workspace: WorkspaceGuard) -> bool:
    return bool(getattr(workspace, "external_folder", False))


def left_out_items(workspace: WorkspaceGuard) -> tuple[str, ...]:
    """What the owner left out of the external folder ``workspace`` guards; empty for a project."""
    return tuple(getattr(workspace, "excluded", ()))


def with_left_out_note(output: str, workspace: WorkspaceGuard) -> str:
    """``output``, saying in general that items may be left out when this folder leaves any."""
    return f"{output}\n{LEFT_OUT_NOTE}" if left_out_items(workspace) else output


def _folder_guard(grant: ExternalReadGrant) -> ExternalFolderGuard:
    """The guard for a granted folder, once it is checked again on disk."""
    folder = grant.path
    try:
        real = os.path.realpath(folder, strict=True)
    except (OSError, ValueError):
        raise outside_project_failure() from None
    if folded_path(real) != folded_path(folder) or not os.path.isdir(real):
        raise outside_project_failure()
    # The folder itself must not be (or sit in) a credentials folder such as ``.ssh``: tested as
    # the folder of a file inside it.
    refuse_sensitive_read(Path(real) / "x", None, external=True)
    guard = ExternalFolderGuard(real, grant.excluded)
    if guard.root is None:
        raise outside_project_failure()
    return guard


def external_scope(
    arguments: dict[str, object], workspace: WorkspaceGuard, *, refuse_outside: bool,
) -> tuple[dict[str, object], WorkspaceGuard]:
    """The arguments and guard a read tool runs with.

    ``~`` paths are expanded (desktop only). An absolute path inside the folder this call's grant
    allows runs with that folder's guard. With ``refuse_outside``, any other absolute path outside
    the workspace gets the plain outside-the-project refusal (``read_file`` decides that itself,
    since a file grant may still cover it).
    """
    raw = arguments.get("path")
    if not isinstance(raw, str) or hosted_file_io_enabled() or is_external_folder(workspace):
        return arguments, workspace
    path = expand_home(raw.strip())
    if path != raw:
        arguments = {**arguments, "path": path}
    grant = granted_external_folder(path)
    if grant is not None:
        return arguments, _folder_guard(grant)
    if refuse_outside and lexically_outside(path, workspace.root):
        _refuse_unless_inside(path, workspace)
    return arguments, workspace


def _refuse_unless_inside(path: str, workspace: WorkspaceGuard) -> None:
    """An absolute path spelled outside the folder: inside only if it resolves there (a junction or
    short name for the folder); otherwise the plain refusal, whatever the disk says. A network path
    is never touched."""
    if is_network_path(path):
        raise outside_project_failure()
    try:
        workspace.resolve_list_path(path)
    except ToolExecutionFailure as error:
        if error.code in {CMP_TOOL_OUTSIDE_WORKSPACE, CMP_TOOL_INVALID_PATH}:
            raise outside_project_failure() from None
        raise


def external_read_target(requested: str, granted: str) -> tuple[Path, str, Path]:
    """(the file, how it is named in results, its containment root) for a granted outside read.

    ``granted`` already equals ``requested`` (``granted_external_path``); the real path
    must equal it too.
    """
    try:
        real = os.path.realpath(granted, strict=True)
    except (OSError, ValueError):
        raise outside_project_failure() from None
    if folded_path(real) != folded_path(granted):
        raise outside_project_failure()
    resolved = Path(real)
    if resolved.is_symlink() or not resolved.is_file():
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH, message=f"path is not a regular file: {requested}",
            retryable=False,
        )
    if is_not_local(resolved):
        raise not_local_failure(requested)
    # No root: every component of the outside path is checked, not only the part under a root.
    refuse_sensitive_read(resolved, None, requested, external=True)
    return resolved, str(resolved), resolved.parent


def non_text_failure(resolved: Path) -> ToolExecutionFailure:
    return ToolExecutionFailure(
        code=CMP_TOOL_INVALID_PATH,
        message=f"Only text files outside the project folder can be read: {resolved.name}",
        retryable=False,
    )


__all__ = [
    "ExternalFolderGuard", "external_read_target", "external_scope", "is_external_folder",
    "is_not_local", "left_out_items", "lexically_outside", "non_text_failure",
    "outside_project_failure",
    "with_left_out_note",
]
