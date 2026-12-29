"""Refuse a write outside the bound folder, or a command that would run on another PC, before its
approval card, in every run mode.

No answer on the card could let such a write through, so asking would only waste it.
"""

from __future__ import annotations

from typing import Any, Mapping

from sidecar.ai.error_codes import CMP_TOOL_OUTSIDE_WORKSPACE
from sidecar.ai.execution_policy import BUILTIN_MCP_SERVER_NAME
from sidecar.ai.routing.auto_approval_scope import bound_root
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace import WorkspaceGuard, _outside_workspace_failure
from sidecar.ai.tools.workspace_path_identity import leads_to_other_pc

_WRITE_PATH_KEYS = {"write_file": "path", "edit_file": "file_path"}


def refuse_write_outside_root(
    descriptor: Any, arguments: Mapping[str, Any], execution_context: Any,
) -> None:
    """Raise the tool's own refusal for a write outside the bound folder, or for a ``cwd`` on
    another PC (JB-617); anything else passes."""
    if getattr(descriptor, "server_name", "") != BUILTIN_MCP_SERVER_NAME:
        return  # another server's tool of that name works in its own folders
    raw_path = arguments.get(_WRITE_PATH_KEYS.get(descriptor.name, ""))
    root = bound_root(execution_context)
    cwd = arguments.get("cwd")
    if root is not None and isinstance(cwd, str) and leads_to_other_pc(root, cwd):
        raise _outside_workspace_failure(home_expanded=False)
    if root is None or not isinstance(raw_path, str) or not raw_path.strip():
        return
    try:
        WorkspaceGuard(str(root)).resolve_write_path(raw_path)
    except ToolExecutionFailure as error:
        if error.code == CMP_TOOL_OUTSIDE_WORKSPACE:
            raise


__all__ = ["refuse_write_outside_root"]
