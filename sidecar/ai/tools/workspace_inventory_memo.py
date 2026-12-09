"""Remembers that a workspace's git inventory is too large to read.

A repository whose ``git ls-files`` listing overflows the capture or the path
budget overflows it again while git's index is unchanged: untracked files only
add paths. The manifest refreshes every 30 seconds and searches load the
inventory too, so without this memo each of them spawned git, discarded
megabytes of output and walked the filesystem anyway (2026-12-07: a media
catalogue with 84,399 tracked paths, 5.9 MB per listing).

An entry is keyed by the workspace root and the index file's identity (path,
size, modification time); a changed index, an expired entry or an unreadable
index means git is asked again. Process-global, bounded and lock-guarded: the
manifest refreshes on worker threads.
"""

from __future__ import annotations

import os
import stat as stat_module
import threading
import time
from pathlib import Path
from typing import Callable, Final

OVERSIZED_MEMO_TTL_SECONDS: Final[float] = 600.0
OVERSIZED_MEMO_MAX_ROOTS: Final[int] = 32
_GITDIR_FILE_MAX_BYTES: Final[int] = 4096

IndexFingerprint = tuple[str, int, int]


def git_index_fingerprint(root: Path) -> IndexFingerprint | None:
    """The identity of the index git reads for ``root``, or None when it cannot be found."""
    for directory in (root, *root.parents):
        marker = directory / ".git"
        try:
            mode = os.lstat(marker).st_mode
        except OSError:
            continue
        if stat_module.S_ISDIR(mode):
            return _stat_index(marker / "index")
        if stat_module.S_ISREG(mode):
            git_dir = _read_gitdir_file(marker)
            return _stat_index(git_dir / "index") if git_dir is not None else None
        return None
    return None


def _read_gitdir_file(marker: Path) -> Path | None:
    """A linked worktree's ``.git`` file: ``gitdir: <path>``, relative to its folder."""
    try:
        with open(marker, "rb") as handle:
            text = handle.read(_GITDIR_FILE_MAX_BYTES).decode("utf-8", errors="replace")
    except OSError:
        return None
    first = text.strip().splitlines()[0] if text.strip() else ""
    if not first.startswith("gitdir:"):
        return None
    target = Path(first[len("gitdir:"):].strip())
    return target if target.is_absolute() else marker.parent / target


def _stat_index(index: Path) -> IndexFingerprint | None:
    try:
        info = os.stat(index)
    except OSError:
        return None
    return (os.path.normcase(str(index)), int(info.st_size), int(info.st_mtime_ns))


class OversizedInventoryMemo:
    def __init__(
        self,
        *,
        clock: Callable[[], float] = time.monotonic,
        fingerprint: Callable[[Path], IndexFingerprint | None] = git_index_fingerprint,
        ttl_seconds: float = OVERSIZED_MEMO_TTL_SECONDS,
        max_roots: int = OVERSIZED_MEMO_MAX_ROOTS,
    ) -> None:
        self._clock = clock
        self._fingerprint = fingerprint
        self._ttl_seconds = max(0.0, float(ttl_seconds))
        self._max_roots = max(1, int(max_roots))
        self._entries: dict[str, tuple[IndexFingerprint, str, float]] = {}
        self._lock = threading.Lock()

    def recall(self, root: Path) -> str | None:
        """The remembered reason git's listing of ``root`` is too large, if still valid."""
        key = os.path.normcase(str(root))
        with self._lock:
            entry = self._entries.get(key)
        if entry is None:
            return None
        fingerprint, reason, expires_at = entry
        if self._clock() >= expires_at or self._fingerprint(root) != fingerprint:
            with self._lock:
                if self._entries.get(key) == entry:
                    del self._entries[key]
            return None
        return reason

    def remember(self, root: Path, reason: str) -> None:
        fingerprint = self._fingerprint(root)
        if fingerprint is None:
            return
        key = os.path.normcase(str(root))
        with self._lock:
            self._entries.pop(key, None)
            while len(self._entries) >= self._max_roots:
                self._entries.pop(next(iter(self._entries)))
            self._entries[key] = (fingerprint, reason, self._clock() + self._ttl_seconds)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()


_MEMO = OversizedInventoryMemo()


def get_oversized_inventory_memo() -> OversizedInventoryMemo:
    return _MEMO


__all__ = [
    "OVERSIZED_MEMO_MAX_ROOTS",
    "OVERSIZED_MEMO_TTL_SECONDS",
    "OversizedInventoryMemo",
    "get_oversized_inventory_memo",
    "git_index_fingerprint",
]
