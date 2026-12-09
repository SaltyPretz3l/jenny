"""Row 224 C8b: the language servers' errors in the agent's ``edit_file`` / ``write_file`` result.

After a builtin write that changed a file, the router asks Electron for that file's errors through
the internal bridge op ``__jenny_lsp_file_errors`` (the shared LSP host design): the editor's own
language servers answer (``services/workspace-lsp-agent.js``), for the project root the session is
bound to. Errors are listed (at most ``MAX_LISTED_ERRORS``), warnings only counted.

Only a ``ready`` answer adds text. Every other answer (``not_checked``, ``starting``,
``editor_unsaved``, ``needs_trust``, ...) and every failure leaves the edit result as it was and
records a status under ``metadata["lsp_diagnostics"]``: the write already happened and must read
as it did. Without a bridge (headless ``python -m sidecar``, tests) nothing is asked. Server text is
untrusted: messages are clipped and kept on one line here as well as in Electron.

Kill switch: ``JENNY_ENABLE_LSP_EDIT_DIAGNOSTICS=0`` (flag ``lsp_edit_diagnostics``).
"""

from __future__ import annotations

import json
import logging
from dataclasses import replace
from typing import Any

from sidecar.ai.feature_flags import lsp_edit_diagnostics_enabled
from sidecar.ai.tools.catalog import BUILTIN_MCP_SERVER_NAME
from sidecar.runtime.diagnostics import log_event
from sidecar.runtime.electron_tool_bridge import ElectronToolBridgeRequest, execute_electron_tool

logger = logging.getLogger(__name__)

WRITE_TOOLS = frozenset({"edit_file", "write_file"})
FILE_ERRORS_OP = "__jenny_lsp_file_errors"
MAX_LISTED_ERRORS = 10
MAX_MESSAGE_CHARS = 200
MAX_LABEL_CHARS = 60
# Electron answers within its own 3 s budget; this bounds the round trip around it.
BRIDGE_TIMEOUT_SECONDS = 10.0
_METADATA_KEY = "lsp_diagnostics"
_STATUS_CHARS = 40


def add_edit_errors(  # noqa: PLR0913 - the dispatch context travels with the result.
    result: Any,
    *,
    call: Any,
    descriptor: Any,
    runtime: Any,
    request_id: str,
    session_id: str | None,
    config: Any,
) -> Any:
    """``result`` with the written file's errors appended; ``result`` itself when none apply."""
    path = _written_path(result, call=call, descriptor=descriptor)
    if path is None or not lsp_edit_diagnostics_enabled(config):
        return result
    if str(getattr(config, "host_mode", "") or "") == "server":
        return result
    write_message = getattr(runtime, "electron_tool_writer", None)
    cancel_handle = getattr(runtime, "cancel_handle", None)
    if write_message is None or getattr(cancel_handle, "cancelled", False):
        return result
    text = ""
    try:
        answer = _ask(
            path,
            call=call,
            runtime=runtime,
            request_id=request_id,
            session_id=session_id,
            write_message=write_message,
        )
        report: dict[str, object] = {
            "status": _clip(answer.get("status"), _STATUS_CHARS) or "failed"
        }
        label = _clip(answer.get("server"), MAX_LABEL_CHARS)
        if label:
            report["server"] = label
        if report["status"] == "ready":
            errors = [item for item in answer.get("errors") or [] if isinstance(item, dict)]
            count = _count(answer.get("errorCount"), len(errors))
            warnings = _count(answer.get("warningCount"), 0)
            report.update({"errors": count, "warnings": warnings})
            text = _format(
                label or "language server", path, errors[:MAX_LISTED_ERRORS], count, warnings
            )
    except Exception as error:  # noqa: BLE001 - the write happened; its result must stand.
        _log_failure(type(error).__name__)
        report, text = {"status": "failed"}, ""
    return replace(
        result,
        output=str(result.output) + text,
        metadata={
            **(result.metadata if isinstance(result.metadata, dict) else {}),
            _METADATA_KEY: report,
        },
    )


def _ask(  # noqa: PLR0913
    path: str,
    *,
    call: Any,
    runtime: Any,
    request_id: str,
    session_id: str | None,
    write_message: Any,
) -> dict[str, Any]:
    timeout = BRIDGE_TIMEOUT_SECONDS
    budget = getattr(runtime, "tool_timeout_seconds", None)
    if callable(budget):
        timeout = budget(BRIDGE_TIMEOUT_SECONDS)
    bridged = execute_electron_tool(
        ElectronToolBridgeRequest(
            tool_name=FILE_ERRORS_OP,
            arguments={"path": path},
            request_id=str(request_id or ""),
            trace_id=getattr(runtime, "trace_id", None),
            session_id=session_id,
            # One id per write: the bridge never confuses two writes' answers.
            tool_call_id=f"{FILE_ERRORS_OP}:{str(call.call_id or '').strip()}",
            write_message=write_message,
            read_message=getattr(runtime, "electron_tool_reader", None),
            response_reader_factory=getattr(runtime, "electron_tool_reader_factory", None),
            timeout_seconds=timeout,
            logger=logger,
            cancel_handle=getattr(runtime, "cancel_handle", None),
        )
    )
    if getattr(bridged, "success", False) is not True:
        return {"status": "unavailable"}
    answer = json.loads(str(getattr(bridged, "output", "") or ""))
    return answer if isinstance(answer, dict) else {"status": "failed"}


def _written_path(result: Any, *, call: Any, descriptor: Any) -> str | None:
    """The workspace-relative path a successful, changing builtin write reports; None otherwise."""
    if (
        call.tool_id not in WRITE_TOOLS
        or getattr(descriptor, "server_name", "") != BUILTIN_MCP_SERVER_NAME
    ):
        return None
    metadata = getattr(result, "metadata", None)
    metadata = metadata if isinstance(metadata, dict) else {}
    path = metadata.get("path")
    written = metadata.get("bytes_written")
    if getattr(result, "success", False) is not True or metadata.get("changed") is False:
        return None
    if not isinstance(path, str) or not path:
        return None
    if isinstance(written, bool) or not isinstance(written, int) or written <= 0:
        return None
    return path


def _count(value: object, fallback: int) -> int:
    return (
        value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else fallback
    )


def _clip(value: object, limit: int) -> str:
    text = " ".join(str(value or "").split())
    return text if len(text) <= limit else text[: limit - 3].rstrip() + "..."


def _format(label: str, path: str, errors: list[dict[str, Any]], count: int, warnings: int) -> str:
    warning_note = ""
    if warnings:
        warning_note = f"({warnings} warning{'' if warnings == 1 else 's'} not listed.)"
    if not count:
        tail = f" {warning_note}" if warning_note else ""
        return f"\n\n{label}: no errors in {path}.{tail}"
    lines = [f"{label} found {count} error{'' if count == 1 else 's'} in {path} after this change:"]
    lines.extend(_error_line(item) for item in errors)
    if count > len(errors):
        rest = count - len(errors)
        lines.append(f"- and {rest} more error{'' if rest == 1 else 's'}")
    elif warning_note:
        lines.append(warning_note)
    return "\n\n" + "\n".join(lines)


def _error_line(item: dict[str, Any]) -> str:
    message = _clip(item.get("message"), MAX_MESSAGE_CHARS)
    code = _clip(item.get("code"), 40)
    code_note = f" [{code}]" if code else ""
    line, column = item.get("line"), item.get("character")
    if isinstance(line, int) and not isinstance(line, bool) and line > 0:
        col = (
            column if isinstance(column, int) and not isinstance(column, bool) and column > 0 else 1
        )
        return f"- line {line}, column {col}: {message}{code_note}"
    return f"- {message}{code_note}"


def _log_failure(error_type: str) -> None:
    log_event(
        logger,
        logging.WARNING,
        component="ai.routing.edit_errors",
        event="ai.routing.edit_errors_failed",
        message=f"edit errors failed: {error_type}",
        status="failure",
        data={"error_type": error_type},
    )


__all__ = ["FILE_ERRORS_OP", "MAX_LISTED_ERRORS", "add_edit_errors"]
