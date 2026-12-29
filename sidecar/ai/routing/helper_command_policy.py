"""What a writing helper may start (row 286 slice B), asked before approval and at dispatch."""

from __future__ import annotations

from typing import Any

from sidecar.ai.error_codes import CMP_TOOL_POLICY_DENIED
from sidecar.ai.tools.builtins.helper_command_guard import helper_command_refusal
from sidecar.ai.tools.contracts import ToolExecutionFailure


def require_helper_command(
    request_context: Any, tool_id: str, arguments: dict[str, Any],
) -> None:
    """Row 286: the only program a writing helper starts is a foreground ``run_command`` in its own
    worktree, and none that changes Git. Asked before approval, so no card or rule allows it, and
    again at dispatch."""
    if not getattr(request_context, "sub_agent_write_mode", False):
        return
    write = getattr(getattr(request_context, "runtime_helper", None), "write", None)
    refusal = helper_command_refusal(
        tool_id, arguments, allowed=getattr(write, "commands", False) is True,
    )
    if refusal:
        raise ToolExecutionFailure(code=CMP_TOOL_POLICY_DENIED, message=refusal, retryable=False)


__all__ = ["require_helper_command"]
