"""Identity-checked, bounded reads of one app-managed attachment file.

Shared by the image and audio trust boundaries (``vision_input``, ``media_input``).
The caller names the attachment kind; every refusal raises the caller's error class
with a fixed reason and a sentence built from that kind, so the image sentences stay
exactly what they were before this module existed.
"""

from __future__ import annotations

import os
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

ErrorFactory = Callable[[str, str], Exception]


@dataclass(frozen=True)
class ManagedFileKind:
    """How one attachment kind is named and bounded at the read."""

    kind: str  # lower-case noun used in sentences: "image", "audio"
    max_bytes: int
    size_reason: str
    error: ErrorFactory

    @property
    def noun(self) -> str:
        return self.kind[:1].upper() + self.kind[1:]

    def fail(self, reason: str, message: str) -> Exception:
        return self.error(reason, message)


def _path_identity(value: os.stat_result) -> tuple[int, int, int, int]:
    return (
        int(value.st_dev),
        int(value.st_ino),
        int(value.st_size),
        int(value.st_mtime_ns),
    )


def _is_reparse_point(value: os.stat_result) -> bool:
    reparse_flag = int(getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0) or 0)
    attributes = int(getattr(value, "st_file_attributes", 0) or 0)
    return bool(reparse_flag and attributes & reparse_flag)


def _is_within_root(candidate: Path, root: Path) -> bool:
    try:
        candidate.relative_to(root)
        return True
    except ValueError:
        return False


def resolve_managed_path(
    path: str, managed_root: str | Path | None, spec: ManagedFileKind
) -> Path:
    """Resolve ``path`` strictly and require it inside ``managed_root`` when given."""

    if not isinstance(path, str) or not path.strip() or not os.path.isabs(path):
        raise spec.fail(
            "path", f"chat.send {spec.kind} attachments require an absolute assetPath"
        )
    candidate = Path(path).expanduser()
    try:
        resolved = candidate.resolve(strict=True)
    except OSError as error:
        raise spec.fail(
            "path", f"{spec.noun} attachment must reference an existing file."
        ) from error
    if managed_root is not None:
        try:
            resolved_root = Path(managed_root).expanduser().resolve(strict=True)
        except OSError as error:
            raise spec.fail(
                "managed_root",
                f"{spec.noun} attachments require a valid managed attachment root.",
            ) from error
        if not resolved_root.is_dir() or not _is_within_root(resolved, resolved_root):
            raise spec.fail(
                "path_escape",
                f"{spec.noun} attachments must come from the app-managed {spec.kind} asset store.",
            )
    return resolved


def _size_error(spec: ManagedFileKind) -> Exception:
    return spec.fail(
        spec.size_reason,
        f"{spec.noun} attachment exceeds the {spec.max_bytes}-byte limit.",
    )


def _bounded_read(fd: int, limit: int) -> bytes:
    chunks: list[bytes] = []
    remaining = limit
    while remaining > 0:
        chunk = os.read(fd, min(64 * 1024, remaining))
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def read_managed_file(path: Path, spec: ManagedFileKind) -> bytes:
    """Read a resolved regular file once, refusing links, growth and swaps."""

    try:
        before = path.stat()
    except OSError as error:
        raise spec.fail(
            "path", f"{spec.noun} attachment must reference an existing file."
        ) from error
    if not stat.S_ISREG(before.st_mode) or _is_reparse_point(before):
        raise spec.fail(
            "path_type", f"{spec.noun} attachment must reference an existing file."
        )
    if before.st_size > spec.max_bytes:
        raise _size_error(spec)
    flags = os.O_RDONLY | int(getattr(os, "O_BINARY", 0))
    flags |= int(getattr(os, "O_NOFOLLOW", 0))
    try:
        fd = os.open(path, flags)
    except OSError as error:
        raise spec.fail(
            "path_open", f"{spec.noun} attachment could not be opened safely."
        ) from error
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or _path_identity(opened) != _path_identity(before):
            raise spec.fail("path_changed", f"{spec.noun} attachment changed before it was read.")
        data = _bounded_read(fd, spec.max_bytes + 1)
        after = os.fstat(fd)
    finally:
        os.close(fd)
    if len(data) > spec.max_bytes:
        raise _size_error(spec)
    try:
        current_path = path.resolve(strict=True)
        current = path.stat()
    except OSError as error:
        raise spec.fail(
            "path_changed", f"{spec.noun} attachment changed while it was read."
        ) from error
    if current_path != path or _path_identity(after) != _path_identity(current):
        raise spec.fail("path_changed", f"{spec.noun} attachment changed while it was read.")
    return data


__all__ = ["ManagedFileKind", "read_managed_file", "resolve_managed_path"]
