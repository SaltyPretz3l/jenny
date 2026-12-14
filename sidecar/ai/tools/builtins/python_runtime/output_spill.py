"""Spill a python run's cut stdout to a workspace file the model can read (T1).

Follows the long-command-output convention (``.jenny/tool-results/``, written
through the guarded store, swept by the workspace tool-result cleanup). The
spill is bounded; a cut says so at the end of the file.
"""

from __future__ import annotations

from sidecar.ai.tools.tool_result_files import spill_text
from sidecar.ai.tools.workspace_store import GuardedWorkspaceStore


def spill_stdout(store: GuardedWorkspaceStore, text: str) -> str | None:
    """Write a python run's stdout; its workspace-relative path, or None if it was refused."""
    return spill_text(store, text, prefix="python", what="stdout")


def spill_note(path: str) -> str:
    return f"full stdout saved to {path} (read it with read_file)"
