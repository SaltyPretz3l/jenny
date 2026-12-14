"""Write a cut tool output in full to ``.jenny/tool-results/`` for the model to read.

The long-output convention shared by the python stdout spill and the router's
spill of any cut tool result: written through the guarded store, swept by the
workspace tool-result cleanup, capped at 2 MB with a marker at the cut. Only the
newest ``MAX_SPILL_FILES`` spills are kept, so a looping model holds the folder to
about 200 MB between sweeps. Kept
apart from the python runtime package so the router can use it without loading
that package at sidecar start.
"""

from __future__ import annotations

import logging
import re
import uuid

from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace_store import GuardedWorkspaceStore, WorkspaceStoreKind

MAX_SPILL_BYTES = 2 * 1024 * 1024
MAX_SPILL_FILES = 100
_SPILL_NAME_RE = re.compile(r"[a-z0-9_-]{1,40}-[0-9a-f]{16}\.txt")

logger = logging.getLogger(__name__)


def spill_text(store: GuardedWorkspaceStore, text: str, *, prefix: str, what: str) -> str | None:
    """Write ``text`` as ``<prefix>-<16 hex>.txt``; its workspace-relative path, or None if refused.

    ``prefix`` must already be a safe file-name part; ``what`` names the text in the cut marker.
    """
    marker = f"\n...[full {what} cut at 2 MB]\n".encode()
    data = text.encode("utf-8", errors="replace")
    if len(data) > MAX_SPILL_BYTES:
        # Cut on a character boundary so the file stays valid UTF-8.
        data = data[:MAX_SPILL_BYTES].decode("utf-8", errors="ignore").encode("utf-8") + marker
    try:
        name = f"{prefix}-{uuid.uuid4().hex[:16]}.txt"
        ref = store.resolve(WorkspaceStoreKind.TOOL_RESULTS, name)
        store.write_bytes_atomic(ref, data, max_bytes=MAX_SPILL_BYTES + len(marker))
    except (ToolExecutionFailure, OSError):
        # Best effort, like the command-output spill: the truncated result still stands.
        logger.warning("guarded store refused %s persistence", what, exc_info=True)
        return None
    _prune_old_spills(store, keep=name)
    return store.display_path(ref)


def _prune_old_spills(store: GuardedWorkspaceStore, *, keep: str) -> None:
    """Delete the oldest spill files past ``MAX_SPILL_FILES``; best effort, never raises."""
    try:
        entries = store.list_entries(store.resolve(WorkspaceStoreKind.TOOL_RESULTS))
        spills = sorted(
            (entry for entry in entries
             if not entry.is_directory and _SPILL_NAME_RE.fullmatch(entry.name)
             and entry.name != keep),
            key=lambda entry: entry.mtime_ns,
        )
        for entry in spills[: max(len(spills) - (MAX_SPILL_FILES - 1), 0)]:
            store.delete(entry.ref, recursive=False)
    except (ToolExecutionFailure, OSError):
        logger.warning("tool result spill pruning failed", exc_info=True)
