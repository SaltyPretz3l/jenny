"""What file_history records about ``.jenny/backups`` so the hot path need not read it.

Snapshot names: ``<file_hash>@v<N>.bak``, or ``.bak.gz`` for a gzip object (row 236
W4.3, ``backup_snapshot_codec``); both are listed, versioned and evicted alike.

Per-file metadata ``<file_hash>.json`` (moved from file_history): format 2 stores only
the relative, versioned name of a file's newest snapshot, so a relocated workspace root
keeps resolving its own history, with the identity of the content it holds:
``content_token``, ``byte_size`` and ``sha256`` of the file's bytes.
A gzip object (row 236 W4.3) also records the size and sha256 of the object on disk as
``stored_byte_size`` and ``stored_sha256``; both are additive and absent for a plain
``.bak``, whose stored bytes are the content.

Per-workspace sweep tally (row 236 W4.3): snapshot count and bytes on disk as of
this process's last full retention sweep, plus what it has added since, so a
checkpoint far below both quotas can skip listing the directory.
"""

from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import threading
import zlib
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from sidecar.ai.tools.contracts import CMP_TOOL_CAP_EXCEEDED, ToolExecutionFailure
from sidecar.ai.tools.workspace_store import GuardedWorkspaceStore, StoreRef, WorkspaceStoreKind
from sidecar.runtime.diagnostics import log_event

logger = logging.getLogger("sidecar.ai.tools.builtins.file_history")

BACKUP_ROOT = Path(".jenny") / "backups"
MAX_METADATA_BYTES = 1024 * 1024
PLAIN_SUFFIX = ".bak"
GZIP_SUFFIX = ".bak.gz"
# A checkpoint skips the sweep for at most this many checkpoints in a row.
MAX_SWEEP_SKIPS = 32
MAX_SWEEP_TALLIES = 64
MAX_KNOWN_OBJECTS = 1024

_SWEEP_TALLIES: dict[str, tuple[int, int, int]] = {}
_SWEEP_TALLIES_LOCK = threading.Lock()
# (workspace, object name) -> its content's and its own (size, sha256).
_KNOWN_OBJECTS: dict[tuple[str, str], tuple[tuple[int, str], tuple[int, str]]] = {}
_KNOWN_OBJECTS_LOCK = threading.Lock()


@dataclass(frozen=True)
class RecordedSnapshot:
    """The newest snapshot a file's metadata names, with its stored-object signature."""

    snapshot_name: str
    version: int
    stored_byte_size: int
    stored_sha256: str


def snapshot_name(file_hash: str, version: int, *, gzipped: bool) -> str:
    return f"{file_hash}@v{version}{GZIP_SUFFIX if gzipped else PLAIN_SUFFIX}"


def is_snapshot_name(name: str) -> bool:
    return "@v" in name and name.endswith((PLAIN_SUFFIX, GZIP_SUFFIX))


def snapshot_version(name: str) -> int:
    """The ``N`` of ``<hash>@v<N>.bak[.gz]``, or 0 for any other name."""
    stem = name[: -len(GZIP_SUFFIX)] if name.endswith(GZIP_SUFFIX) else Path(name).stem
    version_text = stem.rsplit("@v", 1)[-1] if "@v" in stem else ""
    return int(version_text) if version_text.isdigit() else 0


def checkpoint_payload(  # noqa: PLR0913 - one field per recorded identity.
    *,
    relative_path: str,
    file_hash: str,
    version: int,
    snapshot_name: str,
    source_stat: os.stat_result,
    content_token: str,
    byte_size: int,
    sha256: str,
    stored: tuple[int, str] | None = None,
) -> dict[str, object]:
    last_snapshot: dict[str, object] = {
        "version": version,
        "snapshot_name": snapshot_name,
        "content_token": content_token,
        "source_mtime_ns": source_stat.st_mtime_ns,
        "source_size": source_stat.st_size,
        "byte_size": byte_size,
        "sha256": sha256,
        "created_at": datetime.now(UTC).isoformat(),
    }
    if stored is not None:
        last_snapshot["stored_byte_size"], last_snapshot["stored_sha256"] = stored
    return {
        "format": 2,
        "path": relative_path,
        "file_hash": file_hash,
        "latest_version": version,
        "last_snapshot": last_snapshot,
    }


def load_metadata(store: GuardedWorkspaceStore, ref: StoreRef) -> dict[str, Any]:
    try:
        raw = store.read_bytes(ref, max_bytes=MAX_METADATA_BYTES, missing_ok=True)
    except ToolExecutionFailure as error:
        if error.code != CMP_TOOL_CAP_EXCEEDED:
            raise
        log_event(
            logger,
            logging.WARNING,
            component="ai.tools.file_history",
            event="ai.tools.file_history.metadata_ignored",
            message="Ignored oversized checkpoint metadata",
            status="degraded",
            data={"reason": "oversized"},
        )
        return {}
    if raw is None:
        return {}
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return {}
    return payload if isinstance(payload, dict) else {}


def snapshot_ref_from_metadata(
    store: GuardedWorkspaceStore,
    last_snapshot: dict[str, Any],
) -> StoreRef | None:
    snapshot_name = last_snapshot.get("snapshot_name")
    if isinstance(snapshot_name, str) and snapshot_name:
        try:
            return store.resolve(WorkspaceStoreKind.BACKUPS, snapshot_name)
        except ToolExecutionFailure:
            return None
    # Format-1 compatibility: derive from the persisted display path.
    display_path = last_snapshot.get("display_path")
    if isinstance(display_path, str):
        return backup_ref_from_display_path(store, display_path)
    return None


def remember_snapshot(
    store: GuardedWorkspaceStore,
    name: str,
    content: tuple[int, str],
    stored: tuple[int, str],
) -> None:
    """Note an object this process wrote or checked, so dedupe need not read it again."""
    key = (store.cache_key, name)
    with _KNOWN_OBJECTS_LOCK:
        _KNOWN_OBJECTS.pop(key, None)
        _KNOWN_OBJECTS[key] = (content, stored)
        while len(_KNOWN_OBJECTS) > MAX_KNOWN_OBJECTS:
            del _KNOWN_OBJECTS[next(iter(_KNOWN_OBJECTS))]


def _stored_signature(
    store: GuardedWorkspaceStore, ref: StoreRef, name: str, content: tuple[int, str]
) -> tuple[int, str] | None:
    """The size and sha256 of the object on disk when it holds ``content``, else None.

    The folder's own files are no proof: a cloned or restored project can bring a metadata file
    and an object that disagree, and Undo would then write the planted bytes (JB-379)."""
    with _KNOWN_OBJECTS_LOCK:
        known = _KNOWN_OBJECTS.get((store.cache_key, name))
    if known is not None:
        entry = store.stat(ref)
        if entry is None or entry.is_directory or known[0] != content:
            return None
        return known[1] if entry.size_bytes == known[1][0] else None
    from sidecar.ai.tools import backup_snapshot_codec as codec  # off the startup path

    raw = store.read_bytes(ref, max_bytes=codec.MAX_DECOMPRESSED_BYTES, missing_ok=True)
    if raw is None:
        return None
    try:
        data = codec.gunzip_bounded(io.BytesIO(raw)) if name.endswith(GZIP_SUFFIX) else raw
    except (OSError, EOFError, ValueError, zlib.error):
        return None
    if (len(data), hashlib.sha256(data).hexdigest()) != content:
        return None
    stored = (len(raw), hashlib.sha256(raw).hexdigest())
    remember_snapshot(store, name, content, stored)
    return stored


def unchanged_snapshot(
    store: GuardedWorkspaceStore,
    metadata: dict[str, Any],
    content: tuple[int, str],
) -> RecordedSnapshot | None:
    """The newest snapshot when it already holds ``content`` (size and sha256), else None.

    An object this process did not write is read and hashed once; after that its size on disk is
    enough (row 236 W4.3). One changed in place at the same size is still caught where it matters:
    Undo checks the object's recorded signature before it restores from it, and refuses.
    """
    last_snapshot = metadata.get("last_snapshot")
    if not isinstance(last_snapshot, dict) or content != (
        last_snapshot.get("byte_size"), last_snapshot.get("sha256")
    ):
        # Includes format-1 metadata (no hash): dedupe by CONTENT identity
        # only — mtime/size can lie (same-size timestamp-preserving edits).
        return None
    version = last_snapshot.get("version")
    snapshot_name = last_snapshot.get("snapshot_name")
    if type(version) is not int or not isinstance(snapshot_name, str):
        return None
    snapshot_ref = snapshot_ref_from_metadata(store, last_snapshot)
    if snapshot_ref is None:
        return None
    try:
        stored = _stored_signature(store, snapshot_ref, snapshot_name, content)
    except ToolExecutionFailure:
        return None
    return None if stored is None else RecordedSnapshot(snapshot_name, version, *stored)


def backup_ref_from_display_path(
    store: GuardedWorkspaceStore,
    display_path: str,
) -> StoreRef | None:
    normalized = display_path.replace("\\", "/")
    prefix = f"{BACKUP_ROOT.as_posix()}/"
    if not normalized.startswith(prefix):
        return None
    suffix = normalized[len(prefix) :]
    try:
        return store.resolve(WorkspaceStoreKind.BACKUPS, suffix)
    except ToolExecutionFailure:
        return None


def sweep_can_skip(key: str, added_bytes: int, *, max_snapshots: int, max_bytes: int) -> bool:
    """True when a checkpoint adding ``added_bytes`` may skip the full sweep.

    Each full sweep seeds the workspace's tally; each new snapshot adds to it. A
    checkpoint skips only while the tally, with its snapshot, stays under half of both
    quotas and fewer than ``MAX_SWEEP_SKIPS`` checkpoints in a row skipped. Safe because
    the sweep evicts nothing until a quota is exceeded: what another writer added unseen
    is at most its own run below half the quotas, so the real totals stay within them,
    and every journal commit's maintenance runs a full sweep regardless. A deletion
    elsewhere only makes the tally an overestimate."""
    with _SWEEP_TALLIES_LOCK:
        tally = _SWEEP_TALLIES.get(key)
        if tally is None:
            return False
        count, total, skips = tally[0] + 1, tally[1] + added_bytes, tally[2] + 1
        if skips > MAX_SWEEP_SKIPS or count >= max_snapshots // 2 or total >= max_bytes // 2:
            return False
        _SWEEP_TALLIES[key] = (count, total, skips)
        return True


def forget_sweep_tally(key: str) -> None:
    with _SWEEP_TALLIES_LOCK:
        _SWEEP_TALLIES.pop(key, None)


def seed_sweep_tally(key: str, count: int, total_bytes: int) -> None:
    with _SWEEP_TALLIES_LOCK:
        _SWEEP_TALLIES[key] = (count, total_bytes, 0)
        while len(_SWEEP_TALLIES) > MAX_SWEEP_TALLIES:
            del _SWEEP_TALLIES[next(iter(_SWEEP_TALLIES))]
