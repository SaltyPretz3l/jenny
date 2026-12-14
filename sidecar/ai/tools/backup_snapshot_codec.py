"""Gzip checkpoint snapshot objects in ``.jenny/backups/`` (row 236 W4.3).

A snapshot larger than ``GZIP_MIN_BYTES`` is stored as ``<file_hash>@v<N>.bak.gz`` while
the ``backup_gzip`` flag is on (gzip level 1 with a zero header time, so the same bytes
always give the same object); a smaller one, or any with the flag off, as
``<file_hash>@v<N>.bak``. Both suffixes stay readable and evictable whatever the flag
says (names: ``checkpoint_records``), and a plain ``.bak`` written before gzip existed
reads forever. Restore gunzips a ``.bak.gz`` object as a stream and refuses past
``MAX_DECOMPRESSED_BYTES`` before it writes anything.
"""

from __future__ import annotations

import gzip
import os
import re
import stat
import zlib
from pathlib import Path
from typing import BinaryIO

from sidecar.ai.feature_flags import FEATURE_BACKUP_GZIP
from sidecar.ai.tools.builtins.settings import default_on_feature_enabled
from sidecar.ai.tools.contracts import CMP_TOOL_CAP_EXCEEDED, ToolExecutionFailure

GZIP_MIN_BYTES = 256 * 1024
GZIP_LEVEL = 1
# The checkpoint source cap: no snapshot ever held more, so no object may expand past it.
MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024
_GZIP_OBJECT_RE = re.compile(r"^[0-9a-f]{16}@v[0-9]{1,10}\.bak\.gz$")
_READ_CHUNK_BYTES = 1024 * 1024


class SnapshotTooLarge(ValueError):
    """A gzip object expands past ``MAX_DECOMPRESSED_BYTES``."""


def encode_snapshot(data: bytes) -> tuple[bytes, bool]:
    """The bytes to store for ``data`` and whether they are a gzip object."""
    if len(data) <= GZIP_MIN_BYTES or not default_on_feature_enabled(FEATURE_BACKUP_GZIP):
        return data, False
    return gzip.compress(data, compresslevel=GZIP_LEVEL, mtime=0), True


def gunzip_bounded(stream: BinaryIO) -> bytes:
    """Decompress a gzip stream, refusing once it passes ``MAX_DECOMPRESSED_BYTES``.

    Reads in bounded chunks, so a bomb is refused after the ceiling plus one chunk.
    Raises ``gzip.BadGzipFile``, ``EOFError`` or ``zlib.error`` on a corrupt object
    (the CRC and length trailer are checked at the end of the stream)."""
    limit = MAX_DECOMPRESSED_BYTES
    parts: list[bytes] = []
    total = 0
    with gzip.GzipFile(fileobj=stream, mode="rb") as reader:
        while chunk := reader.read(min(_READ_CHUNK_BYTES, limit + 1 - total)):
            total += len(chunk)
            if total > limit:
                raise SnapshotTooLarge(f"gzip snapshot expands past {limit} bytes")
            parts.append(chunk)
    return b"".join(parts)


def is_gzip_backup_path(path: Path) -> bool:
    """True for a ``<root>/.jenny/backups/<hash>@v<N>.bak.gz`` checkpoint object."""
    return (
        bool(_GZIP_OBJECT_RE.fullmatch(path.name))
        and path.parent.name == "backups"
        and path.parent.parent.name == ".jenny"
    )


def copy_recovery_object_new(source: Path, destination: Path) -> None:
    """Restore's recovery-object copy (moved from ``workspace_restore._copy_exclusive``):
    ``copy_new``, or ``gunzip_new`` for a gzip checkpoint, with restore's typed failures."""
    from sidecar.ai.tools import workspace_restore_io as restore_io
    from sidecar.ai.tools.workspace_restore import WorkspaceRestoreError

    try:
        if is_gzip_backup_path(source):
            gunzip_new(source, destination)
        else:
            restore_io.copy_new(source, destination)
    except ValueError as error:
        raise WorkspaceRestoreError(
            "recovery_object_unsupported", "Recovery object type is unsupported."
        ) from error
    except ToolExecutionFailure as error:  # MAX_RESTORE_FILE_BYTES, refused before reading
        if error.code != CMP_TOOL_CAP_EXCEEDED:
            raise
        raise WorkspaceRestoreError("recovery_object_too_large", error.message) from error


class SnapshotCorrupt(ValueError):
    """A ``.bak.gz`` object that is not a regular file or does not decompress."""


def read_gzip_object(source: Path) -> bytes:
    """The decompressed bytes of the ``.bak.gz`` object ``source``, opened without following a
    link; raises ``SnapshotTooLarge`` past the cap and ``SnapshotCorrupt`` for anything else."""
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    with os.fdopen(os.open(str(source), flags), "rb") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise SnapshotCorrupt("recovery object is not a regular file")
        try:
            return gunzip_bounded(handle)
        except (gzip.BadGzipFile, EOFError, zlib.error) as error:
            raise SnapshotCorrupt("recovery object could not be decompressed") from error


def gunzip_new(source: Path, destination: Path) -> None:
    """Restore primitive: materialize the gunzipped ``source`` at the new path ``destination``.

    Runs under ``workspace_restore_io.bound_workspace`` like ``copy_new``: the source opens
    without following a link, and the bytes go through the same guarded create."""
    from sidecar.ai.tools import workspace_restore_io as restore_io
    from sidecar.ai.tools.builtins.file_atomic_write import write_bytes_atomic_if_matches
    from sidecar.ai.tools.workspace_restore import WorkspaceRestoreError

    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    with os.fdopen(os.open(str(source), flags), "rb") as handle:
        opened = os.fstat(handle.fileno())
        if not stat.S_ISREG(opened.st_mode):
            raise ValueError("recovery object is not a regular file")
        try:
            data = gunzip_bounded(handle)
        except SnapshotTooLarge as error:
            raise ToolExecutionFailure(
                code=CMP_TOOL_CAP_EXCEEDED, retryable=False,
                message=(f"A gzip snapshot over the {MAX_DECOMPRESSED_BYTES}-byte cap "
                         "was not restored."),
            ) from error
        except (gzip.BadGzipFile, EOFError, zlib.error) as error:
            raise WorkspaceRestoreError(
                "recovery_object_changed", "Recovery object could not be decompressed."
            ) from error
    restore_io._validate_parent(destination)
    try:
        created = write_bytes_atomic_if_matches(
            destination, data, expected_current_bytes=None, workspace=restore_io._guard(),
            mode=stat.S_IMODE(opened.st_mode),
        )
    except ToolExecutionFailure as error:
        raise restore_io.RestorePathUnsafe("Restore path changed before the write.") from error
    if not created:
        raise FileExistsError(str(destination))


__all__ = [
    "GZIP_MIN_BYTES", "MAX_DECOMPRESSED_BYTES", "SnapshotCorrupt", "SnapshotTooLarge",
    "copy_recovery_object_new", "encode_snapshot", "gunzip_bounded", "gunzip_new",
    "is_gzip_backup_path", "read_gzip_object",
]
