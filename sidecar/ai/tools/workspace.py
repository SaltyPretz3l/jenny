"""Workspace path guardrails for filesystem tools."""

from __future__ import annotations

import contextlib
import logging
import os
import threading
from pathlib import Path
from typing import TYPE_CHECKING, Any

from sidecar.ai.error_codes import (
    CMP_TOOL_DISABLED,
    CMP_TOOL_INVALID_PATH,
    CMP_TOOL_IO_FAILED,
    CMP_TOOL_OUTSIDE_WORKSPACE,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.hosted_file_io import (
    hosted_file_io_enabled,
    hosted_file_io_root,
    write_hosted_bytes_atomic,
)
from sidecar.ai.tools.jenny_state_dir import (
    JENNY_GITIGNORE_CONTENT,
    JENNY_GITIGNORE_NAME,
    JENNY_STATE_DIR_NAME,
    ensure_jenny_dir_gitignore,
    ensure_scratch_dir_safe_for_root,
    is_scratch_relative_path,
    reject_link_jenny_prefix,
)
from sidecar.ai.tools.workspace_path_identity import (
    NodeIdentity,
    canonical_workspace_path_identity,
    is_outside_network_path,
    lexically_outside,
    link_leads_to_other_pc,
)

if TYPE_CHECKING:
    from sidecar.ai.tools.workspace_store import GuardedWorkspaceStore

logger = logging.getLogger(__name__)


def _win32_rewrites_segment(path: Path) -> bool:
    """A segment Win32 silently rewrites: trailing dot/space or an NTFS ``:`` stream.

    ``Path.resolve(strict=False)`` keeps ``.jenny./trash`` as spelled while the
    kernel creates ``.jenny/trash``, so the reserved-path guard judged a
    different name from the one written; ``.jenny:x`` opened a stream on the
    state directory (tool review C7 #2). The drive anchor's colon is not a
    segment.
    """
    segments = path.parts[1:] if path.drive or path.root else path.parts
    for segment in segments:
        if segment in (".", ".."):
            continue
        if segment.rstrip(" .") != segment or ":" in segment:
            return True
    return False

_WINDOWS_REPARSE_POINT_ATTRIBUTE = 0x400
_NO_EXPECTATION = object()
_PATH_REDACTION_PLACEHOLDERS = ("[redacted:path]", "[redacted]", "<path>")


def _describe_redaction_placeholder(path_argument: str) -> str | None:
    for placeholder in _PATH_REDACTION_PLACEHOLDERS:
        if placeholder in path_argument:
            return f'"{placeholder}" is a log redaction placeholder, not a real path'
    return None


def _describe_invalid_path_argument(path_argument: str) -> str | None:
    """Say why a path argument is invalid; no platform branch, so it is testable anywhere."""
    placeholder_reason = _describe_redaction_placeholder(path_argument)
    if placeholder_reason:
        return placeholder_reason
    for index, character in enumerate(path_argument):
        drive = path_argument[0]
        if character == ":" and index == 1 and drive.isascii() and drive.isalpha():
            continue
        if character in ':<>"|?*' or "\x00" < character < " ":
            return f"{character!r} at index {index} is not allowed in a Windows path"
    return None


def _healed_leading_slash(requested: Path, root: Path, *, strict: bool) -> Path:
    """Read "/src/app.py" as "src/app.py" when only the second one exists (row 129, B6).

    A local model often writes a workspace path with a leading slash. The result is
    an ordinary relative path: it goes through every containment check that follows.
    """
    text = str(requested)
    if text[:1] not in ("/", "\\") or text[1:2] in ("/", "\\", ""):
        return requested
    relative = Path(text.lstrip("/\\"))
    try:
        if requested.exists():
            return requested
        inside = root / relative
        # A new file: only when the path as written has no folder of its own to land in.
        if inside.exists() or (
            not strict and inside.parent.is_dir() and not requested.parent.is_dir()
        ):
            return relative
    except OSError:
        pass
    return requested


def _is_relative_to(path: Path, parent: Path) -> bool:
    try:
        path.relative_to(parent)
        return True
    except ValueError:
        return False


def _outside_workspace_failure(*, home_expanded: bool) -> ToolExecutionFailure:
    return ToolExecutionFailure(
        code=CMP_TOOL_OUTSIDE_WORKSPACE,
        message=(
            "path is outside the workspace. Use a path relative to "
            'the workspace root, such as src/app.py, or "." for the root.'
            + (
                ' "~" is your home folder, which is outside this project folder.'
                if home_expanded
                else ""
            )
        ),
        retryable=False,
    )


def _refuse_outside_network_path(path: str, root: Path) -> None:
    """JB-603: refuse another PC's path before a lookup; a project on a share keeps its own."""
    if is_outside_network_path(path, root):
        raise _outside_workspace_failure(home_expanded=False)


def _refuse_unsafe_links(target: Path, root: Path) -> None:
    """Refuse a link that must not even be followed to be judged."""
    if link_leads_to_other_pc(target, root):
        raise _outside_workspace_failure(home_expanded=False)
    reject_link_jenny_prefix(target, root)


_JOURNAL_LOCKS_GUARD = threading.Lock()
_JOURNAL_LOCKS: dict[str, threading.RLock] = {}


def _shared_journal_lock(root: Path | None) -> threading.RLock:
    """Share one journal lock across all WorkspaceGuard instances for the same root (JB-146)."""
    if root is None:
        return threading.RLock()
    key = os.path.normcase(os.path.normpath(str(root)))
    with _JOURNAL_LOCKS_GUARD:
        lock = _JOURNAL_LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            _JOURNAL_LOCKS[key] = lock
        return lock


class WorkspaceGuard:
    def __init__(
        self,
        workspace_root: str | None,
        *,
        pre_change_snapshot_root: str | None = None,
        mutation_journal: Any | None = None,
    ) -> None:
        self._root, self._root_error = self._resolve_root(workspace_root)
        self.pre_change_snapshot_root = pre_change_snapshot_root
        self.mutation_journal = mutation_journal
        self._journal_lock = _shared_journal_lock(self._root)

    @property
    def root(self) -> Path | None:
        return self._root

    @property
    def root_error(self) -> str | None:
        return self._root_error

    def require_root(self) -> Path:
        if self._root is not None:
            return self._root

        if self._root_error:
            message = f"tools workspace root is invalid: {self._root_error}"
        else:
            message = "tools workspace root is not configured"

        raise ToolExecutionFailure(code=CMP_TOOL_DISABLED, message=message, retryable=False)

    def internal_store(self) -> GuardedWorkspaceStore:
        """Build the operation owner for workspace-local ``.jenny`` state."""

        from sidecar.ai.tools.workspace_store import (
            GuardedWorkspaceStore,
        )

        return GuardedWorkspaceStore(self.require_root())

    def is_recovery_object_pinned(self, object_id: str) -> bool:
        with self._journal_lock:
            checker = getattr(self.mutation_journal, "is_recovery_object_pinned", None)
            return bool(checker(object_id)) if callable(checker) else False

    def observe_mutation_tool_result(
        self, tool_name: str, arguments: dict[str, object], changed: bool | None
    ) -> None:
        """Tell the mutation journal what a finished call did to the workspace.

        ``changed`` is ``True``/``False`` from the call's change evidence and
        ``None`` when that evidence is unavailable. The journal decides which
        tools count; reporting is best-effort because the call already ran.
        """
        with self._journal_lock:
            observer = getattr(self.mutation_journal, "observe_tool_call", None)
            if not callable(observer):
                return
            try:
                observer(tool_name, arguments, changed)
            except Exception as error:  # noqa: BLE001 - must not alter the finished call's outcome.
                logger.warning(
                    "mutation journal result observation failed",
                    extra={"tool_name": tool_name, "error_type": type(error).__name__},
                )

    def is_trash_entry_pinned(self, entry_name: str) -> bool:
        with self._journal_lock:
            checker = getattr(self.mutation_journal, "is_trash_entry_pinned", None)
            return bool(checker(entry_name)) if callable(checker) else False

    def resolve_read_path(self, requested_path: str) -> Path:
        return self._resolve_path(requested_path, strict=True)

    def resolve_list_path(self, requested_path: str | None) -> Path:
        candidate = requested_path if requested_path is not None else "."
        return self._resolve_path(candidate, strict=True)

    def resolve_write_path(self, requested_path: str) -> Path:
        return self._resolve_path(requested_path, strict=False)

    def ensure_within_root(self, resolved_path: Path) -> Path:
        root = self.require_root()
        _refuse_outside_network_path(str(resolved_path), root)
        try:
            candidate = resolved_path.resolve(strict=False)
        except (OSError, RuntimeError) as error:
            unresolved = Path(resolved_path)
            try:
                display_path = str(unresolved.relative_to(root)) or "."
            except ValueError:
                display_path = "an absolute path outside the workspace"
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message=(
                    f'failed to resolve path "{display_path}": '
                    f'{getattr(error, "strerror", None) or "unresolvable path"}'
                ),
                retryable=False,
            ) from error

        if not _is_relative_to(candidate, root):
            raise ToolExecutionFailure(
                code=CMP_TOOL_OUTSIDE_WORKSPACE,
                message="resolved path escapes tools workspace root",
                retryable=False,
            )
        return candidate

    def ensure_safe_mutation_path(self, resolved_path: Path) -> Path:
        root = self.require_root()
        candidate = Path(resolved_path)
        try:
            root_resolved = root.resolve(strict=True)
            parent_anchor = self._nearest_existing_parent(candidate.parent)
            self._reject_reparse_path(parent_anchor)
            parent_resolved = parent_anchor.resolve(strict=True)
        except ToolExecutionFailure:
            raise
        except (OSError, RuntimeError) as error:
            raise _mutation_path_failure(f"failed to revalidate mutation path: {error}") from error

        if not _is_relative_to(parent_resolved, root_resolved):
            raise _mutation_path_failure(
                "mutation path parent changed outside tools workspace root"
            )

        self._reject_reparse_ancestors(candidate.parent, root_resolved)
        if candidate.exists() or candidate.is_symlink():
            self._reject_reparse_path(candidate)
            try:
                candidate_resolved = candidate.resolve(strict=True)
            except (OSError, RuntimeError) as error:
                raise _mutation_path_failure(
                    f"failed to revalidate mutation target: {error}"
                ) from error
            if not _is_relative_to(candidate_resolved, root_resolved):
                raise _mutation_path_failure(
                    "mutation target changed outside tools workspace root"
                )
        return candidate

    def ensure_scratch_dir_safe(self, path: str) -> None:
        """Refuse access under ``.jenny/scratch/`` if ``.jenny`` or ``scratch`` is a link."""
        ensure_scratch_dir_safe_for_root(self.require_root(), path)

    def ensure_scratch_gitignore(self, relative_path: str) -> None:
        """Keep ``.jenny/.gitignore`` present when a file tool writes under ``.jenny/scratch/``."""
        if not is_scratch_relative_path(relative_path):
            return
        if hosted_file_io_enabled():
            base = hosted_file_io_root()
            if base is None:
                return
            with contextlib.suppress(ToolExecutionFailure, OSError):
                write_hosted_bytes_atomic(
                    Path(base) / JENNY_STATE_DIR_NAME / JENNY_GITIGNORE_NAME,
                    JENNY_GITIGNORE_CONTENT.encode("utf-8"),
                    expected=None,
                    no_expectation=_NO_EXPECTATION,
                    mode=0o644,
                )
            return
        ensure_jenny_dir_gitignore(self.require_root() / JENNY_STATE_DIR_NAME)

    def check_file_size(self, path: Path, max_bytes: int, *, hint: str | None = None) -> int:
        try:
            size = path.stat().st_size
        except OSError as error:
            raise ToolExecutionFailure(
                code=CMP_TOOL_IO_FAILED,
                message=f"failed to stat file: {error}",
                retryable=True,
            ) from error
        if size > max_bytes:
            message = f"file exceeds {max_bytes} byte limit: {path.name}"
            if hint:
                message = f"{message}. {hint}"
            raise ToolExecutionFailure(
                code=CMP_TOOL_IO_FAILED,
                message=message,
                retryable=False,
            )
        return size

    def _resolve_root(self, workspace_root: str | None) -> tuple[Path | None, str | None]:
        if workspace_root is None or not workspace_root.strip():
            return None, None

        try:
            resolved = Path(workspace_root).expanduser().resolve(strict=True)
        except FileNotFoundError:
            return None, "path does not exist"
        except OSError as error:
            return None, str(error)

        if not resolved.is_dir():
            return None, "path is not a directory"

        return resolved, None

    def _nearest_existing_parent(self, path: Path) -> Path:
        candidate = path
        while not candidate.exists():
            parent = candidate.parent
            if parent == candidate:
                raise _mutation_path_failure("mutation path has no existing parent directory")
            candidate = parent
        if not candidate.is_dir():
            raise _mutation_path_failure("mutation path parent is not a directory")
        return candidate

    def _reject_reparse_ancestors(self, parent: Path, root: Path) -> None:
        try:
            relative = parent.relative_to(root)
        except ValueError:
            return
        current = root
        for part in relative.parts:
            current = current / part
            if current.exists() or current.is_symlink():
                self._reject_reparse_path(current)

    def _reject_reparse_path(self, path: Path) -> None:
        if path.is_symlink() or _has_windows_reparse_point(path):
            raise _mutation_path_failure("mutation path contains a symlink or reparse point")

    def _resolve_path(self, requested_path: str, *, strict: bool) -> Path:
        root = self.require_root()

        candidate = requested_path.strip()
        if not candidate:
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message="path must be a non-empty string",
                retryable=False,
            )
        if "\x00" in candidate:
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message="path contains null bytes",
                retryable=False,
            )

        expanded_candidate = candidate
        home_expanded = candidate == "~" or candidate.startswith(("~/", "~" + os.sep))
        if home_expanded:
            # The prompt shows a root under home as "~". A literal "~"
            # directory remains reachable with ./~/...
            try:
                home = str(Path.home())
            except RuntimeError as error:
                raise ToolExecutionFailure(
                    code=CMP_TOOL_INVALID_PATH,
                    message=(
                        "path starts with ~ but the home directory is unavailable: "
                        f'{candidate}. Use "." or a workspace-relative path.'
                    ),
                    retryable=False,
                ) from error
            expanded_candidate = home + candidate[1:]

        _refuse_outside_network_path(expanded_candidate, root)
        requested = _healed_leading_slash(Path(expanded_candidate), root, strict=strict)
        if (
            os.name == "nt"
            and _win32_rewrites_segment(requested)
            and not _describe_redaction_placeholder(candidate)
        ):
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message=(
                    "path contains a segment Windows would rename (a trailing dot or "
                    f"space, or a ':' stream): {candidate}"
                ),
                retryable=False,
            )
        target = requested if requested.is_absolute() else root / requested
        _refuse_unsafe_links(target, root)

        try:
            resolved = target.resolve(strict=strict)
        except FileNotFoundError as error:
            # Containment before existence: a missing path outside the root gets
            # the same answer as an existing one, so the reply never says whether
            # an outside path exists, and it does not send the model to list_dir
            # or glob_files, which cannot reach it either (session review
            # 2026-12-14, F4). An existing path still resolves first, so a root
            # reached through a link or junction keeps working.
            if requested.is_absolute() and lexically_outside(target, root):
                raise _outside_workspace_failure(home_expanded=home_expanded) from error
            # Name the path and a recovery route: models that get the bare
            # "path does not exist" treat it as a capability failure instead
            # of correcting the path.
            placeholder_reason = _describe_redaction_placeholder(candidate)
            reason_suffix = f" {placeholder_reason}." if placeholder_reason else ""
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message=(
                    f"path does not exist: {candidate}. "
                    f"Check the exact path with list_dir or glob_files.{reason_suffix}"
                ),
                retryable=False,
            ) from error
        except (OSError, RuntimeError) as error:  # RuntimeError: a link to itself (JB-604)
            if requested.is_absolute():
                try:
                    display_path = str(requested.relative_to(root)) or "."
                except ValueError:
                    display_path = "an absolute path outside the workspace"
            else:
                display_path = candidate
            reason = (
                _describe_invalid_path_argument(candidate)
                or getattr(error, "strerror", None)
                or "unresolvable path"
            )
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message=(
                    f'invalid path "{display_path}": {reason}. '
                    'Use "." for the workspace root or a workspace-relative path.'
                ),
                retryable=False,
            ) from error

        if not _is_relative_to(resolved, root):
            raise _outside_workspace_failure(home_expanded=home_expanded)

        return resolved


def ensure_safe_internal_destination(workspace_root: Path, destination: Path) -> Path:
    """Validate an internally assembled destination (trash/backups/tool-results/
    artifacts under `.jenny`) against symlink/reparse redirection before any
    write, move, or delete touches it.

    Unlike WorkspaceGuard.ensure_safe_mutation_path this is a free function:
    cleanup, backup, and job-status call sites assemble destinations from a
    bare workspace root and have no guard instance. Validation only — this
    never creates directories or files. Fail-closed: an unresolvable root or
    an unprobeable component refuses the destination.
    """
    try:
        root_resolved = Path(workspace_root).resolve(strict=True)
    except OSError as error:
        raise _mutation_path_failure(
            f"failed to resolve workspace root for internal destination: {error}"
        ) from error

    candidate = Path(destination)
    if not candidate.is_absolute():
        candidate = root_resolved / candidate

    normalized = Path(os.path.normpath(str(candidate)))
    if not _is_relative_to(normalized, root_resolved) or normalized == root_resolved:
        raise ToolExecutionFailure(
            code=CMP_TOOL_OUTSIDE_WORKSPACE,
            message="internal destination escapes tools workspace root",
            retryable=False,
        )

    current = root_resolved
    for part in normalized.relative_to(root_resolved).parts:
        current = current / part
        try:
            # A broken symlink reports is_symlink() True while exists() is
            # False, so the symlink check must run before the existence
            # short-circuit.
            is_link = current.is_symlink()
            missing = not is_link and not current.exists()
        except OSError as error:
            raise _mutation_path_failure(
                f"failed to probe internal destination path: {error}"
            ) from error
        if is_link:
            raise _mutation_path_failure(
                "internal destination path contains a symlink or reparse point"
            )
        if missing:
            break
        if _has_windows_reparse_point(current):
            raise _mutation_path_failure(
                "internal destination path contains a symlink or reparse point"
            )
    return normalized


def _mutation_path_failure(message: str) -> ToolExecutionFailure:
    return ToolExecutionFailure(code=CMP_TOOL_IO_FAILED, message=message, retryable=True)


def _has_windows_reparse_point(path: Path) -> bool:
    if os.name != "nt":
        return False
    try:
        attributes = getattr(path.stat(follow_symlinks=False), "st_file_attributes", 0)
    except OSError:
        return True
    return bool(attributes & _WINDOWS_REPARSE_POINT_ATTRIBUTE)


__all__ = [
    "NodeIdentity",
    "WorkspaceGuard",
    "canonical_workspace_path_identity",
    "ensure_safe_internal_destination",
]
