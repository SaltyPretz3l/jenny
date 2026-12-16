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

import hashlib
import logging
import re
import uuid
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Iterator

from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace_store import GuardedWorkspaceStore, WorkspaceStoreKind

MAX_SPILL_BYTES = 2 * 1024 * 1024
MAX_SPILL_FILES = 100
_SPILL_NAME_RE = re.compile(r"[a-z0-9_-]{1,40}-[0-9a-f]{16}\.txt")
_SESSION_TAG_CHARS = 12
# "-s" + the tag: with it the name's text before the random part must still fit _SPILL_NAME_RE.
_SESSION_TAG_NAME_CHARS = 2 + _SESSION_TAG_CHARS
_MAX_PREFIX_CHARS = 40
_SESSION_TAG_RE = re.compile(r"[0-9a-f]{12}")
# The chat's tag inside the builtin tool process, bound per call from the trusted envelope's
# ``spill_tag`` (builtin_server.py), so python and command spills carry it too (JB-038).
_BOUND_TAG: ContextVar[str] = ContextVar("tool_result_spill_tag", default="")

logger = logging.getLogger(__name__)


@contextmanager
def bind_spill_tag(tag: object) -> Iterator[None]:
    """Bind a chat's spill tag for the body; anything but 12 lowercase hex binds none."""
    token = _BOUND_TAG.set(tag if isinstance(tag, str) and _SESSION_TAG_RE.fullmatch(tag) else "")
    try:
        yield
    finally:
        _BOUND_TAG.reset(token)


def spill_name(prefix: str, session_id: str | None = None) -> str:
    """``<prefix>[-s<tag>]-<16 hex>.txt``: the tag of ``session_id``, else the bound one."""
    tag = session_spill_tag(session_id) or _BOUND_TAG.get()
    if tag:
        prefix = prefix[: _MAX_PREFIX_CHARS - _SESSION_TAG_NAME_CHARS].rstrip("-") or "tool"
        prefix = f"{prefix}-s{tag}"
    return f"{prefix}-{uuid.uuid4().hex[:16]}.txt"


def session_spill_tag(session_id: str | None) -> str:
    """First 12 hex of the chat id's SHA-256, or "" with no id.

    The desktop's chat-delete purge (``services/backend/session-delete-purges.js``)
    computes the same tag to find and remove a deleted chat's spill files.
    """
    if not isinstance(session_id, str) or not session_id:
        return ""
    return hashlib.sha256(session_id.encode("utf-8")).hexdigest()[:_SESSION_TAG_CHARS]


def spill_text(
    store: GuardedWorkspaceStore,
    text: str,
    *,
    prefix: str,
    what: str,
    session_id: str | None = None,
) -> str | None:
    """Write ``text`` as ``<prefix>[-s<tag>]-<16 hex>.txt``; its workspace-relative path, or None.

    ``prefix`` must already be a safe file-name part; ``what`` names the text in the cut marker.
    With a ``session_id`` (or a bound tag) the name carries that chat's tag (the prefix is
    shortened to keep the name inside ``_SPILL_NAME_RE``), so deleting the chat can remove
    its spills.
    """
    marker = f"\n...[full {what} cut at 2 MB]\n".encode()
    data = text.encode("utf-8", errors="replace")
    if len(data) > MAX_SPILL_BYTES:
        # Cut on a character boundary so the file stays valid UTF-8.
        data = data[:MAX_SPILL_BYTES].decode("utf-8", errors="ignore").encode("utf-8") + marker
    try:
        name = spill_name(prefix, session_id)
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
