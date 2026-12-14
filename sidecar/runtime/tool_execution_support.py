"""Shared imports/helpers for ``sidecar.ai.routing.tool_execution``."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from sidecar.ai.error_codes import (
    CMP_LOOP_INVALID_TOOL_CALL,
    CMP_LOOP_TOOL_INPUT_VALIDATION,
    CMP_MODE_TOOL_BLOCKED,
    CMP_TOOL_COMMAND_BLOCKED,
    CMP_TOOL_DISABLED,
    CMP_TOOL_EXECUTION_FAILED,  # noqa: F401 -- facade for tool_execution_results
    CMP_TOOL_POLICY_DENIED,
)
from sidecar.ai.feature_flags import FEATURE_SHELL_SECURITY, is_feature_flag_enabled
from sidecar.ai.mcp.exceptions import MCPError
from sidecar.ai.routing.tool_recall import execute_recall_tool  # noqa: F401 -- dispatch facade
from sidecar.ai.tools.builtins.file_state import (
    READ_SNAPSHOT_SCOPE_FULL,
    read_snapshot_from_metadata,
)
from sidecar.ai.tools.builtins.shell_command_split import cmd_exe_multiline_refusal
from sidecar.ai.tools.builtins.shell_path_scope import escalate_out_of_root
from sidecar.ai.tools.builtins.shell_security import CommandVerdict, classify_command
from sidecar.ai.tools.contracts import (
    ToolExecutionFailure,
    ignored_argument_note,
    strip_private_arguments,
    validate_descriptor_arguments,
    validate_tool_arguments,
    validation_detail,
)
from sidecar.ai.tools.models import GenerationResult, ToolCallRequest
from sidecar.ai.tools.sanitization import (
    sanitize_tool_output,
    scan_tool_arguments,
    wrap_untrusted_tool_output,
)
from sidecar.ai.tools.tool_search_handler import (
    handle_tool_search,
)

if TYPE_CHECKING:
    from sidecar.ai.routing.router import ApprovalRequest, ToolExecutionOutcome


def number_turn_web_citations(
    runtime: Any, tool_result: Any, messages: list[dict[str, object]]
) -> Any:
    """Load the web citation numbering on the first tool result, not at sidecar start."""
    from sidecar.ai.tools.builtins.web_citation_numbering import (
        number_turn_web_citations as _number_turn_web_citations,
    )

    return _number_turn_web_citations(runtime, tool_result, messages)

__all__ = [
    "ApprovalRequest",
    "CMP_LOOP_INVALID_TOOL_CALL",
    "CMP_LOOP_TOOL_INPUT_VALIDATION",
    "CMP_MODE_TOOL_BLOCKED",
    "CMP_TOOL_COMMAND_BLOCKED",
    "CMP_TOOL_DISABLED",
    "CMP_TOOL_POLICY_DENIED",
    "CommandVerdict",
    "FEATURE_SHELL_SECURITY",
    "GenerationResult",
    "MCPError",
    "READ_SNAPSHOT_SCOPE_FULL",
    "ToolCallRequest",
    "ToolExecutionFailure",
    "ToolExecutionOutcome",
    "handle_tool_search",
    "classify_command",
    "cmd_exe_multiline_refusal",
    "escalate_out_of_root",
    "is_feature_flag_enabled",
    "number_turn_web_citations",
    "read_snapshot_from_metadata",
    "sanitize_tool_output",
    "scan_tool_arguments",
    "ignored_argument_note",
    "strip_private_arguments",
    "validate_descriptor_arguments",
    "validate_tool_arguments",
    "validation_detail",
    "wrap_untrusted_tool_output",
]
