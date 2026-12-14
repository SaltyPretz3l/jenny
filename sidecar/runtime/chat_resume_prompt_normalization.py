"""Volatile-prompt normalization for approval-plan drift validation.

Split out of ``chat_resume`` on line-cap pressure. It is a self-contained unit
-- one function, its constants, and the workspace-manifest line prefixes it
keys on -- with no dependency on the rest of the resume path, so it moves whole
rather than being trimmed.
"""

from __future__ import annotations

import re

from sidecar.ai.context.prompt_cache import SYSTEM_PROMPT_DYNAMIC_BOUNDARY
from sidecar.ai.tools.workspace_manifest import (
    MANIFEST_ENTRY_POINTS_LINE_PREFIX,
    MANIFEST_GENERATED_LINE_PREFIX,
    MANIFEST_GIT_LINE_PREFIX,
    MANIFEST_PROJECT_TYPE_LINE_PREFIX,
    MANIFEST_STATUS_LINE_PREFIX,
    MANIFEST_TOP_DIRS_LINE_PREFIX,
    WORKSPACE_MANIFEST_PROMPT_HEADING,
)

_CACHE_BOUNDARY_SEPARATOR = f"\n\n{SYSTEM_PROMPT_DYNAMIC_BOUNDARY}\n\n"
_MANIFEST_VOLATILE_BLOCK_PLACEHOLDER = "<workspace-manifest-volatile>"
_MANIFEST_STATUS_PARTIAL_LINE = f"{MANIFEST_STATUS_LINE_PREFIX}partial"

# The value lines the manifest renderer emits. Each is rebuilt from the live
# filesystem, so each moves for the same reason the old timestamp did -- only
# slower, and usually because of the turn itself.
_MANIFEST_VOLATILE_LINE_PREFIXES = (
    MANIFEST_PROJECT_TYPE_LINE_PREFIX,
    MANIFEST_TOP_DIRS_LINE_PREFIX,
    MANIFEST_ENTRY_POINTS_LINE_PREFIX,
    MANIFEST_GIT_LINE_PREFIX,
)


def _is_manifest_volatile_line(line: str) -> bool:
    return (
        line.startswith(_MANIFEST_VOLATILE_LINE_PREFIXES)
        or line == _MANIFEST_STATUS_PARTIAL_LINE
    )

# The rendered value is a single timestamp token (or ``unknown``) plus an
# optional `` (partial)`` truncation suffix. Anything else after the prefix --
# e.g. instruction prose inside a heading-shaped block echoed from project
# content -- is NOT forgiven: fail closed to the strict comparison so material
# text can never hide behind the volatile-line normalization.
_MANIFEST_GENERATED_LINE_PATTERN = re.compile(
    rf"^{re.escape(MANIFEST_GENERATED_LINE_PREFIX)}\S+( \(partial\))?$"
)


def normalize_volatile_system_prompt_text(text: str) -> str:
    """Neutralize the workspace-manifest block while a turn is paused.

    The block is regenerated from the live filesystem on the manifest cache's
    30s soft TTL, including while a turn sits at a manual tool approval. Its
    ``Generated:`` timestamp was already forgiven here; the rest of the block
    was not, and that was wrong for the case that dominates -- a turn whose OWN
    approved ``write_file`` calls create a directory changes ``Top
    directories:`` a few rounds later, and is then preempted for drifting away
    from a plan it was faithfully executing. The longer and more productive the
    turn, the more certain it was to kill itself.

    So the whole rendered block collapses to one placeholder on BOTH sides. It
    is orientation, not authorization: nothing the user approved depends on it,
    and the model still receives the live block plus ``workspace_manifest_read``
    for current detail.

    Fail closed, unchanged in spirit: only the FIRST block is collapsed, only
    lines the renderer itself emits are consumed, and the run stops at the first
    line that is not one of them -- so a ``## Workspace Manifest`` heading
    echoed out of project content cannot hide material prose behind the
    normalization. Both pre-Row-234 plans (anchored on the strict single-token
    ``Generated:`` line) and post-Row-234 plans (anchored directly on
    ``Project type:``, which the renderer always emits first) normalize to the
    same placeholder. Residual risk: without the timestamp line, a heading
    echoed from project content followed immediately by a literal
    ``Project type:`` line would collapse that renderer-prefixed run, stopping
    at the first non-prefixed line.
    """
    normalized = str(text or "")
    # Approval plans parked before Row 234 carry the literal separator emitted
    # by ``StructuredSystemPrompt.to_text(insert_boundary=True)``; collapse only
    # that exact separator at most once so pre-upgrade plans still validate while
    # leaving any marker elsewhere (e.g. echoed untrusted content) untouched.
    if _CACHE_BOUNDARY_SEPARATOR in normalized:
        normalized = normalized.replace(_CACHE_BOUNDARY_SEPARATOR, "\n\n", 1)
    if WORKSPACE_MANIFEST_PROMPT_HEADING not in normalized:
        return normalized
    lines = normalized.split("\n")
    out: list[str] = []
    index = 0
    total = len(lines)
    collapsed = False
    while index < total:
        line = lines[index]
        out.append(line)
        index += 1
        if collapsed or line != WORKSPACE_MANIFEST_PROMPT_HEADING:
            continue
        # Accept two fail-closed anchors: the pre-Row-234 strict single-token
        # ``Generated:`` line, or the post-Row-234 ``Project type:`` line
        # directly under the heading. A ``Generated:`` line carrying prose
        # matches neither anchor and leaves the block untouched.
        start = index
        if index < total and _MANIFEST_GENERATED_LINE_PATTERN.match(lines[index]):
            index += 1
            while index < total and _is_manifest_volatile_line(lines[index]):
                index += 1
        elif index < total and lines[index].startswith(MANIFEST_PROJECT_TYPE_LINE_PREFIX):
            index += 1
            while index < total and _is_manifest_volatile_line(lines[index]):
                index += 1
        if index > start:
            out.append(_MANIFEST_VOLATILE_BLOCK_PLACEHOLDER)
            collapsed = True
    return "\n".join(out)
