"""Shared durable filesystem I/O primitives for workspace journals and recovery."""

from __future__ import annotations

import errno
import logging
import os
import re
import stat
import tempfile
import time
from datetime import UTC, datetime
from os import path as os_path
from pathlib import Path
from typing import Any, Mapping, cast

from sidecar.ai.tools.jenny_state_dir import ensure_jenny_dir_gitignore


def is_junction(path: Path) -> bool:
    """Return True when *path* is a Windows NTFS directory junction."""
    checker = getattr(os_path, "isjunction", None)
    if checker is not None and checker(path):
        return True
    try:
        path_stat = path.lstat()
    except OSError:
        return False
    mount_point_tag = getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", 0xA0000003)
    return getattr(path_stat, "st_reparse_tag", None) == mount_point_tag


def utc_now_iso() -> str:
    """Return a millisecond-precision UTC ISO-8601 timestamp ending in ``Z``."""
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def fsync_directory(
    path: Path,
    *,
    logger: logging.Logger | None = None,
    degraded_event: str | None = None,
    best_effort: bool = False,
) -> None:
    """Fsync a directory, degrading cleanly on Windows or when ``best_effort`` is set."""
    if best_effort and os.name == "nt":
        return
    try:
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
    except OSError as error:
        if best_effort:
            if logger is not None and degraded_event:
                logger.debug(degraded_event, extra={"reason": type(error).__name__})
            return
        windows_best_effort = os.name == "nt" and error.errno in {
            errno.EACCES,
            errno.EINVAL,
            errno.EPERM,
        }
        if not windows_best_effort:
            raise
        if logger is not None and degraded_event:
            logger.debug(degraded_event, extra={"reason": type(error).__name__})


def ensure_directory_durable(
    path: Path,
    *,
    through_directory: Path,
    logger: logging.Logger | None = None,
    degraded_event: str | None = None,
) -> None:
    """Create *path* inside *through_directory* and fsync each newly created directory."""
    if not path.absolute().is_relative_to(through_directory.absolute()):
        raise ValueError("durable directory escaped its boundary")
    created: list[Path] = []
    current = path
    while not current.exists():
        created.append(current)
        current = current.parent
    path.mkdir(parents=True, exist_ok=True)
    for directory in reversed(created):
        fsync_directory(directory.parent, logger=logger, degraded_event=degraded_event)
        fsync_directory(directory, logger=logger, degraded_event=degraded_event)


def write_bytes_durable(
    path: Path,
    data: bytes,
    *,
    through_directory: Path,
    logger: logging.Logger | None = None,
    degraded_event: str | None = None,
) -> None:
    """Write *data* atomically to *path* and fsync file + ancestor dirs up to boundary."""
    ensure_directory_durable(
        path.parent,
        through_directory=through_directory,
        logger=logger,
        degraded_event=degraded_event,
    )
    descriptor, temp_name = tempfile.mkstemp(prefix=f"{path.name}.", suffix=".tmp", dir=path.parent)
    temp_path = Path(temp_name)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_path, path)
        with path.open("r+b") as installed:
            os.fsync(installed.fileno())
        directory = path.parent
        stop = through_directory.absolute()
        while True:
            fsync_directory(directory, logger=logger, degraded_event=degraded_event)
            if directory.absolute() == stop or directory.parent == directory:
                break
            directory = directory.parent
    finally:
        temp_path.unlink(missing_ok=True)


def read_bytes_bounded(
    path: Path,
    byte_cap: int,
    *,
    error_message: str = "journal byte cap exceeded",
) -> bytes:
    """Read *path* up to *byte_cap* bytes, raising ``ValueError`` if exceeded."""
    with path.open("rb") as handle:
        data = handle.read(byte_cap + 1)
    if len(data) > byte_cap:
        raise ValueError(error_message)
    return data


def safe_workspace_target(workspace_root: Path, relative_path: str) -> Path | None:
    """Resolve *relative_path* under *workspace_root*, rejecting symlink/junction ancestors."""
    target = workspace_root.joinpath(*relative_path.split("/"))
    current = workspace_root
    for part in relative_path.split("/")[:-1]:
        current /= part
        if current.is_symlink() or is_junction(current):
            return None
        if current.exists() and not current.is_dir():
            return None
        if not current.exists():
            break
    return target


def safe_store_directory(path: Path, name_pattern: re.Pattern[str]) -> bool:
    """Return True if *path* is a real directory matching *name_pattern* (not a link)."""
    return bool(
        name_pattern.fullmatch(path.name)
        and not path.is_symlink()
        and not is_junction(path)
        and path.is_dir()
    )


def clean_matching_temps(  # noqa: PLR0913 - explicit pattern and cleanup bounds
    directory: Path,
    name_pattern: re.Pattern[str],
    *,
    min_age_seconds: float,
    remaining: int,
    logger: logging.Logger | None = None,
    warning_event: str = "workspace_mutation_journal_temp_cleanup_failed",
) -> int:
    """Delete stale temporary files in *directory* matching *name_pattern*."""
    cleaned = 0
    for candidate in directory.iterdir():
        if cleaned >= remaining:
            break
        if not name_pattern.fullmatch(candidate.name) or candidate.is_symlink():
            continue
        try:
            if time.time() - candidate.stat().st_mtime < min_age_seconds:
                continue
            candidate.unlink(missing_ok=True)
            cleaned += 1
        except OSError as error:
            if logger is not None:
                logger.warning(warning_event, extra={"reason": type(error).__name__})
    return cleaned


def build_workspace_receipt(record: Mapping[str, Any]) -> dict[str, Any]:
    """Build the workspace-local recovery receipt payload from a journal record."""
    workspace = cast(dict[str, Any], record["workspace"])
    coverage = cast(dict[str, Any], record["coverage"])
    workspace_id = cast(str, workspace["workspace_id"])
    change_set_id = cast(str, record["change_set_id"])
    return {
        "schema_version": 1,
        "workspace_id": workspace_id,
        "latest_change_set_id": change_set_id,
        "latest_state": record["state"],
        "operation_count": record["operation_count"],
        "authoritative_store": f"workspace-recovery/v1/{workspace_id}/{change_set_id}/",
        "updated_at": cast(dict[str, Any], record["wall_time"])["updated_at"],
        "coverage": {
            "level": "typed_tools_only",
            "shell_mutations": "not_journaled_approval_gated",
            "explorer_rename": "not_journaled_until_wo_27_item_2",
            "known_unjournaled_tool_call_ids": list(coverage["known_unjournaled_events"]),
            "partially_undoable": coverage["partially_undoable"],
            "warning": (
                "Undo covers typed write, edit, delete, and move operations only. "
                "Approved shell mutations and Explorer renames may be outside this recovery set."
            ),
        },
    }


def write_workspace_receipt_durable(
    workspace_root: Path,
    data: bytes,
    *,
    logger: logging.Logger | None = None,
) -> None:
    """Durably install ``.jenny/workspace-recovery.json`` and refresh ``.jenny/.gitignore``."""
    jenny_root = workspace_root / ".jenny"
    if workspace_root.is_symlink() or is_junction(workspace_root):
        raise ValueError("workspace recovery receipt root is unsafe")
    if jenny_root.is_symlink() or is_junction(jenny_root):
        raise ValueError("workspace recovery receipt directory is unsafe")
    receipt_path = jenny_root / "workspace-recovery.json"
    write_bytes_durable(
        receipt_path,
        data,
        through_directory=workspace_root,
        logger=logger,
        degraded_event="workspace_mutation_journal_directory_fsync_degraded",
    )
    ensure_jenny_dir_gitignore(jenny_root)


__all__ = [
    "build_workspace_receipt",
    "clean_matching_temps",
    "ensure_directory_durable",
    "fsync_directory",
    "is_junction",
    "read_bytes_bounded",
    "safe_store_directory",
    "safe_workspace_target",
    "utc_now_iso",
    "write_bytes_durable",
    "write_workspace_receipt_durable",
]
