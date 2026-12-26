"""Low-level regular-file primitives for the guarded workspace store."""

from __future__ import annotations

import contextlib
import os
import re
import stat as stat_module
import time
import uuid
from dataclasses import dataclass
from itertools import islice
from pathlib import Path

from sidecar.ai.error_codes import CMP_TOOL_CAP_EXCEEDED, CMP_TOOL_IO_FAILED
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace_path_identity import NodeIdentity, is_link_object


def fsync_directory(path: Path) -> None:
    """Best-effort directory fsync for workspace store file operations."""
    from sidecar.ai.tools.workspace_durable_io import (
        fsync_directory as _durable_fsync_directory,
    )

    _durable_fsync_directory(path, best_effort=True)

@dataclass(frozen=True)
class StoreWriteMode:
    """How the store lands a file: create-only or replace, fsynced or not.

    ``durable=False`` keeps the atomic temp-file replace and every containment check but skips
    the file and directory fsyncs. Only display mirrors rewritten on a timer use it (the
    background job ``live-output.json`` / ``progress.json`` tails): a crash can lose the last
    rewrite, never leave a torn file, and the next tick replaces it anyway.
    """

    exclusive: bool = False
    durable: bool = True


def sync_written(
    write: StoreWriteMode, *, descriptor: int | None = None, parent: Path | None = None
) -> None:
    """Fsync a written temp file (``descriptor``) or its directory unless ``write`` opts out."""
    if write.durable and descriptor is not None:
        os.fsync(descriptor)
    if write.durable and parent is not None:
        fsync_directory(parent)


_MAX_QUARANTINE_SOURCE_CHARS = 160
_SAFE_QUARANTINE_NAME = re.compile(r"[^A-Za-z0-9._-]+")


def create_empty_regular_leaf(path: Path) -> NodeIdentity:
    """Create one empty leaf without following an existing link object."""

    parent_identity = _identity(path.parent)
    flags = (
        os.O_WRONLY
        | os.O_CREAT
        | os.O_EXCL
        | getattr(os, "O_BINARY", 0)
        | getattr(os, "O_NOFOLLOW", 0)
    )
    fd: int | None = None
    created_identity: NodeIdentity | None = None
    try:
        fd = os.open(str(path), flags, 0o600)
        created_identity = NodeIdentity.from_stat(os.fstat(fd))
        if not stat_module.S_ISREG(created_identity.mode):
            raise _failure("workspace store database target is not a file")
        os.fsync(fd)
    except FileExistsError as error:
        raise _failure("workspace store database leaf appeared during creation") from error
    except ToolExecutionFailure:
        if fd is not None:
            os.close(fd)
            fd = None
        _cleanup_created(path, created_identity, parent_identity)
        raise
    except OSError as error:
        if fd is not None:
            os.close(fd)
            fd = None
        _cleanup_created(path, created_identity, parent_identity)
        raise _failure("workspace store database creation failed") from error
    finally:
        if fd is not None:
            os.close(fd)
    fsync_directory(path.parent)
    if created_identity is None:
        raise _failure("workspace store database identity is unavailable")
    return created_identity


def link_exclusive(source: Path, destination: Path) -> None:
    """Publish *source* without overwrite or an ambiguous unsupported error."""

    try:
        os.link(source, destination)
    except FileExistsError:
        raise
    except OSError as error:
        raise _failure(
            "workspace store exclusive write requires hard-link support"
        ) from error


def read_fd_bounded(fd: int, limit: int) -> bytes:
    """Read an open descriptor to EOF, failing once it passes ``limit`` bytes."""

    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = os.read(fd, min(64 * 1024, limit + 1 - total))
        if not chunk:
            return b"".join(chunks)
        chunks.append(chunk)
        total += len(chunk)
        if total > limit:
            raise ToolExecutionFailure(
                code=CMP_TOOL_CAP_EXCEEDED,
                message="workspace store read exceeds byte limit",
                retryable=False,
            )


def unlink_link_object(path: Path, identity: NodeIdentity) -> None:
    """Remove a link object itself (a directory junction needs rmdir on Windows)."""

    try:
        path.unlink()
    except IsADirectoryError:
        path.rmdir()
    except PermissionError:
        if stat_module.S_ISDIR(identity.mode):
            path.rmdir()
        else:
            raise


def _cleanup_created(
    path: Path,
    expected: NodeIdentity | None,
    expected_parent: NodeIdentity,
) -> None:
    if expected is None:
        return
    try:
        parent_now = _identity(path.parent)
        current = NodeIdentity.from_stat(path.lstat())
        if parent_now.same_object(expected_parent) and current.same_object(expected):
            path.unlink()
    except OSError:
        return


def _identity(path: Path) -> NodeIdentity:
    return node_identity(path)


def _failure(message: str) -> ToolExecutionFailure:
    return store_failure(message)


def node_identity(path: Path) -> NodeIdentity:
    try:
        return NodeIdentity.from_stat(path.stat(follow_symlinks=False))
    except OSError as error:
        raise store_failure("workspace store identity probe failed") from error


def lstat_optional(path: Path) -> NodeIdentity | None:
    try:
        return NodeIdentity.from_stat(path.lstat())
    except FileNotFoundError:
        return None
    except OSError as error:
        raise store_failure("workspace store identity probe failed") from error


def recover_pending(target: Path, pattern: str) -> NodeIdentity | None:
    if (identity := lstat_optional(target)) is not None:
        return identity
    if (pending := next(target.parent.glob(pattern), None)) is None:
        return None
    try:
        os.replace(pending, target)
    except OSError as error:
        raise store_failure("workspace store pending layout recovery failed") from error
    return node_identity(target)


def quarantine_layout(
    source: Path, identity: NodeIdentity, destination_parts: tuple[str, ...],
) -> Path:
    parent_identity = node_identity(source.parent)
    pending_prefix = ".jenny-quarantine-" if destination_parts else ".quarantine-"
    source_name = "jenny" if destination_parts else "quarantine"
    pending = source.parent / f"{pending_prefix}{uuid.uuid4().hex}.pending"
    quarantine = pending.joinpath(*destination_parts)
    staged_destination = quarantine / quarantine_name("layout", source_name, "unsafe")
    try:
        if not node_identity(source.parent).same_object(parent_identity):
            raise OSError("layout parent changed")
        if node_identity(source) != identity:
            raise OSError("layout source changed")
        pending.mkdir(mode=0o700)
        quarantine.mkdir(mode=0o700, exist_ok=True)
        os.replace(source, staged_destination)
        os.replace(pending, source)
    except (OSError, ToolExecutionFailure) as error:
        if (
            node_identity(source.parent).same_object(parent_identity)
            and lstat_optional(source) is None
            and lstat_optional(staged_destination) == identity
        ):
            with contextlib.suppress(OSError):
                os.replace(staged_destination, source)
        for directory in (quarantine, pending):
            with contextlib.suppress(OSError):
                directory.rmdir()
        raise store_failure("unsafe workspace store layout quarantine failed") from error
    return source.joinpath(*destination_parts, staged_destination.name)


def unlink_if_identity(
    path: Path,
    expected: NodeIdentity | None,
    expected_parent: NodeIdentity,
) -> None:
    if expected is None:
        return
    try:
        parent_now = node_identity(path.parent)
        current = lstat_optional(path)
        if (
            not parent_now.same_object(expected_parent)
            or current is None
            or not current.same_object(expected)
        ):
            return
        path.unlink()
    except (OSError, ToolExecutionFailure):
        return


def quarantine_name(kind: str, name: str, reason: str) -> str:
    safe_name = (_SAFE_QUARANTINE_NAME.sub("-", name).strip(".-") or "entry")[
        :_MAX_QUARANTINE_SOURCE_CHARS
    ]
    stamp = time.strftime("%Y%m%dT%H%M%S", time.gmtime())
    return f"{kind}-{safe_name}-{reason}-{stamp}-{uuid.uuid4().hex}"


def store_failure(message: str, *, retryable: bool = True) -> ToolExecutionFailure:
    return ToolExecutionFailure(code=CMP_TOOL_IO_FAILED, message=message, retryable=retryable)


def remove_no_follow(path: Path, *, counter: list[int], limit: int) -> None:
    if counter[0] >= limit:
        raise cap_failure("workspace store delete exceeds entry limit")
    identity = node_identity(path)
    if is_link_object(path):
        unlink_link_object(path, identity)
        counter[0] += 1
        return
    if stat_module.S_ISDIR(identity.mode):
        with os.scandir(path) as iterator:
            remaining = limit - counter[0]
            children = list(islice(iterator, remaining + 1))
        if len(children) > remaining:
            raise cap_failure("workspace store delete exceeds entry limit")
        for child in children:
            remove_no_follow(Path(child.path), counter=counter, limit=limit)
        if counter[0] >= limit:
            raise cap_failure("workspace store delete exceeds entry limit")
        path.rmdir()
        counter[0] += 1
        return
    path.unlink()
    counter[0] += 1


def cap_failure(message: str) -> ToolExecutionFailure:
    return ToolExecutionFailure(code=CMP_TOOL_CAP_EXCEEDED, message=message, retryable=False)


__all__ = [
    "cap_failure",
    "create_empty_regular_leaf",
    "fsync_directory",
    "link_exclusive",
    "lstat_optional",
    "node_identity",
    "quarantine_layout",
    "quarantine_name",
    "read_fd_bounded",
    "recover_pending",
    "remove_no_follow",
    "store_failure",
    "StoreWriteMode",
    "sync_written",
    "unlink_if_identity",
    "unlink_link_object",
]
