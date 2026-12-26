"""Blocking sidecar-to-Electron execution bridge for Electron-owned tools."""

from __future__ import annotations

import itertools
import json
import logging
import math
import re
import time
from contextlib import contextmanager
from dataclasses import dataclass, replace
from typing import Any, Callable

from sidecar.ai.error_codes import CMP_TOOL_COMMAND_ABORTED, CMP_TOOL_EXECUTION_FAILED
from sidecar.ai.mcp.exceptions import MCPError
from sidecar.ai.mcp.models import MCPToolResult
from sidecar.protocol import API_VERSION, JSONRPC_VERSION, TOOL_EXECUTE_ELECTRON_METHOD
from sidecar.runtime.approval import close_response_reader
from sidecar.runtime.diagnostics import log_event
from sidecar.runtime.multiplexer import (
    ApprovalResponseCancelledError,
    TurnCancellationHandle,
)

_ELECTRON_TOOL_REQUEST_IDS = itertools.count(10_000_000)
_LOGGER = logging.getLogger(__name__)
_MAX_METADATA_DEPTH = 6
_MAX_METADATA_ITEMS = 100
_MAX_METADATA_STRING_CHARS = 20_000
# Electron results are untrusted input: bound what one result may carry into the
# loop. Generated artifacts reuse the metadata item cap.
_MAX_BRIDGE_OUTPUT_CHARS = 512 * 1024
_MAX_BRIDGE_UI_PAYLOAD_BYTES = 256 * 1024
_MAX_BRIDGE_ERROR_MESSAGE_CHARS = 2_000
_ERROR_CODE_RE = re.compile(r"CMP-[A-Z]+-\d{4}")
_WINDOWS_DRIVE_PREFIX_LENGTH = 2
_OMIT_METADATA_VALUE = object()
_SENSITIVE_METADATA_VALUE_RE = re.compile(
    r"\b(?:bearer\s+[a-z0-9._~+/=-]{12,}|sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{20,})\b",
    re.IGNORECASE,
)


@contextmanager
def _closing_response_reader(
    response_reader: Callable[[float], dict[str, Any]],
):
    try:
        yield response_reader
    finally:
        close_response_reader(response_reader)


_PATH_METADATA_KEYS = {
    "absolute_path", "absolutePath", "local_path", "localPath", "path", "full_path", "fullPath",
    "generatedArtifacts", "generated_artifacts", "preview_image", "previewImage", "data_base64",
    "trusted_attachments", "worktree_root_transition", "worktreeRootTransition",
}
_WORKTREE_TRANSITION_TOOLS = frozenset({"worktree_select", "worktree_delete"})
_PREVIEW_IMAGE_TOOLS = frozenset({  # a bounded PNG may reach a vision model; see preview_vision
    "preview_test", "image_generate", "browser", "run_view_look", "view_picture", "computer"})
# Electron owns message consent inside its producer and command consent in prepare.
# Match chat-stream-tool-approval.js: 10 minutes normally, extendible to 4 hours
# by the existing unattended guard. Reserve that bounded window up front since
# the guard can pause after dispatch; the actual decision still owns its timer.
_ELECTRON_CONSENT_WAIT_SECONDS = 4 * 60 * 60.0


def _is_safe_display_path(value: str) -> bool:
    normalized = str(value or "").strip().replace("\\", "/")
    if not normalized or "\x00" in normalized or ".." in normalized:
        return False
    if normalized.startswith("/") or normalized.startswith("//"):
        return False
    if len(normalized) >= _WINDOWS_DRIVE_PREFIX_LENGTH and normalized[1] == ":":
        return False
    head = normalized.split("/", 1)[0]
    return not head.endswith(":")


def _is_path_metadata_key(key: Any) -> bool:
    token = str(key)
    return token in _PATH_METADATA_KEYS or "path" in token.lower()


def _sanitize_metadata_string(value: Any) -> str:
    text = str(value)
    if _SENSITIVE_METADATA_VALUE_RE.search(text):
        return "[redacted]"
    if len(text) > _MAX_METADATA_STRING_CHARS:
        return text[:_MAX_METADATA_STRING_CHARS]
    return text


def _sanitize_artifact_text(value: Any) -> str:
    return _sanitize_metadata_string(value).strip()


def _sanitize_artifact_display_path(value: Any) -> str:
    text = str(value or "").strip()
    if _SENSITIVE_METADATA_VALUE_RE.search(text):
        return ""
    if len(text) > _MAX_METADATA_STRING_CHARS:
        return text[:_MAX_METADATA_STRING_CHARS]
    return text


def _normalize_artifact_dimension(value: Any) -> int:
    try:
        numeric = float(value)
    except (TypeError, ValueError):
        return 0
    return math.floor(numeric) if math.isfinite(numeric) and numeric > 0 else 0


def _sanitize_metadata_scalar(value: Any) -> Any:
    if value is None:
        return value
    if isinstance(value, str):
        return _sanitize_metadata_string(value)
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else _OMIT_METADATA_VALUE
    return _OMIT_METADATA_VALUE


def _sanitize_metadata_sequence(value: list[Any] | tuple[Any, ...], depth: int) -> list[Any]:
    output: list[Any] = []
    for item in value[:_MAX_METADATA_ITEMS]:
        cleaned = _sanitize_metadata_value(item, depth + 1)
        if cleaned is not _OMIT_METADATA_VALUE:
            output.append(cleaned)
    return output


def _sanitize_metadata_mapping(value: dict[Any, Any], depth: int) -> dict[str, Any]:
    sanitized: dict[str, Any] = {}
    for key, nested_value in itertools.islice(value.items(), _MAX_METADATA_ITEMS):
        if _is_path_metadata_key(key):
            continue
        cleaned = _sanitize_metadata_value(nested_value, depth + 1)
        if cleaned is not _OMIT_METADATA_VALUE:
            sanitized[str(key)] = cleaned
    return sanitized


@dataclass(frozen=True)
class ElectronToolBridgeRequest:
    tool_name: str
    arguments: dict[str, Any]
    request_id: str
    trace_id: str | None
    session_id: str | None
    tool_call_id: str
    write_message: Callable[[dict[str, Any]], None] | None
    read_message: Callable[[float], dict[str, Any]] | None
    response_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None = None
    timeout_seconds: float | None = None
    logger: Any = None
    cancel_handle: TurnCancellationHandle | None = None
    plan_mode: bool = False
    read_only: bool = False
    plan_decision: str = ""
    plan_feedback: str = ""
    edited_plan: dict[str, Any] | None = None
    decision_snapshot: Any = None
    before_resource_start: Callable[[], None] | None = None
    resource_start_token: str | None = None


def electron_tool_request_message(params: dict[str, Any]) -> dict[str, Any]:
    return {
        "jsonrpc": JSONRPC_VERSION,
        "api_version": API_VERSION,
        "id": next(_ELECTRON_TOOL_REQUEST_IDS),
        "method": TOOL_EXECUTE_ELECTRON_METHOD,
        "params": {**params, "api_version": API_VERSION},
    }


def _failure_result(*, fallback_tool_name: str, output: str) -> MCPToolResult:
    return MCPToolResult(
        tool_name=fallback_tool_name,
        output=output,
        success=False,
        error_code=CMP_TOOL_EXECUTION_FAILED,
        metadata={"result_kind": "electron_tool_bridge"},
    )


def _sanitize_generated_artifact(item: dict[str, Any]) -> dict[str, Any] | None:
    artifact_id = _sanitize_artifact_text(item.get("artifact_id"))
    artifact_kind = _sanitize_artifact_text(item.get("artifact_kind"))
    title = _sanitize_artifact_text(item.get("title"))
    file_name = _sanitize_artifact_text(item.get("file_name"))
    display_path = _sanitize_artifact_display_path(item.get("display_path"))
    if not artifact_id or not title or not file_name or not display_path:
        return None
    if not _is_safe_display_path(display_path):
        return None
    sanitized = {
        "artifact_id": artifact_id,
        "title": title,
        "file_name": file_name,
        "display_path": display_path,
        "artifact_kind": artifact_kind,
        "language": _sanitize_artifact_text(item.get("language")),
        "mime_type": _sanitize_artifact_text(item.get("mime_type")),
        "width": _normalize_artifact_dimension(item.get("width")),
        "height": _normalize_artifact_dimension(item.get("height")),
        "editable": False if artifact_kind == "image" else item.get("editable") is True,
        "status": _sanitize_artifact_text(item.get("status") or "available") or "available",
    }
    return sanitized


def _sanitize_metadata_value(value: Any, depth: int = 0) -> Any:
    scalar = _sanitize_metadata_scalar(value)
    if scalar is not _OMIT_METADATA_VALUE:
        return scalar
    if depth >= _MAX_METADATA_DEPTH:
        return "[truncated]"
    if isinstance(value, list | tuple):
        return _sanitize_metadata_sequence(value, depth)
    if isinstance(value, dict):
        return _sanitize_metadata_mapping(value, depth)
    return _OMIT_METADATA_VALUE


def _sanitize_top_level_value(key: Any, raw_value: Any) -> Any:
    # Function-local: only tool results need it, and the sidecar's startup import graph is budgeted.
    from sidecar.runtime.electron_tool_change_review import (
        CHANGE_REVIEW_METADATA_KEYS,
        sanitize_change_review,
    )

    if str(key) not in CHANGE_REVIEW_METADATA_KEYS:
        return _sanitize_metadata_value(raw_value)
    return sanitize_change_review(
        raw_value, _sanitize_metadata_scalar, _is_path_metadata_key, _OMIT_METADATA_VALUE,
    )


def _sanitize_metadata(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {}
    sanitized: dict[str, Any] = {}
    for key, raw_value in itertools.islice(value.items(), _MAX_METADATA_ITEMS):
        if _is_path_metadata_key(key):
            continue
        cleaned = _sanitize_top_level_value(key, raw_value)
        if cleaned is not _OMIT_METADATA_VALUE:
            sanitized[str(key)] = cleaned
    return sanitized


def _normalize_result_payload(
    payload: Any, *, fallback_tool_name: str, preview_call_id: str = "",
    worktree_call_id: str = "",
) -> MCPToolResult:
    if not isinstance(payload, dict):
        return _failure_result(
            fallback_tool_name=fallback_tool_name,
            output="Electron tool bridge returned a malformed result.",
        )
    result = payload
    raw_success = result.get("success")
    if not isinstance(raw_success, bool):
        return _failure_result(
            fallback_tool_name=fallback_tool_name,
            output="Electron tool bridge result omitted a valid success flag.",
        )
    raw_generated_artifacts = result.get("generated_artifacts")
    generated_artifacts = tuple(
        sanitized
        for item in (raw_generated_artifacts[:_MAX_METADATA_ITEMS]
                     if isinstance(raw_generated_artifacts, list) else ())
        if isinstance(item, dict)
        for sanitized in (_sanitize_generated_artifact(item),)
        if sanitized is not None
    )
    metadata = _sanitize_metadata(result.get("metadata"))
    raw_error_code = result.get("error_code")
    error_code = (
        raw_error_code.strip() or None
        if isinstance(raw_error_code, str) else None
    )
    content_type = str(result.get("content_type") or "text").strip() or "text"
    if content_type not in {"text", "mcp_ui"}:
        content_type = "text"
    output = str(result.get("output") or "")
    if len(output) > _MAX_BRIDGE_OUTPUT_CHARS:
        output = output[:_MAX_BRIDGE_OUTPUT_CHARS]
        metadata["output_truncated"] = True
    raw_preview = result.get("preview_image")
    preview = (
        dict(raw_preview)
        if fallback_tool_name in _PREVIEW_IMAGE_TOOLS and preview_call_id
        and result.get("tool_name") == fallback_tool_name
        and isinstance(raw_preview, dict) and raw_preview.get("call_id") == preview_call_id
        else None
    )
    raw_wt = result.get("worktree_root_transition")
    wt_transition = (
        dict(raw_wt)
        if raw_success and fallback_tool_name in _WORKTREE_TRANSITION_TOOLS and worktree_call_id
        and result.get("tool_name") == fallback_tool_name and isinstance(raw_wt, dict)
        and raw_wt.get("call_id") == worktree_call_id
        and isinstance(raw_wt.get("execution_context"), dict)
        else None
    )
    return MCPToolResult(
        tool_name=str(result.get("tool_name") or fallback_tool_name).strip() or fallback_tool_name,
        output=output, success=raw_success, content_type=content_type,
        ui_payload=_bounded_ui_payload(result.get("ui_payload")),
        generated_artifacts=generated_artifacts, error_code=error_code,
        metadata=metadata, preview_image=preview, worktree_root_transition=wt_transition,
    )


def _bounded_ui_payload(value: Any) -> dict[str, Any] | None:
    """Keep a JSON-safe UI payload within the size bound; drop anything else."""
    if not isinstance(value, dict):
        return None
    try:
        encoded = json.dumps(value, ensure_ascii=True, allow_nan=False)
    except (TypeError, ValueError, RecursionError):
        return None
    return value if len(encoded) <= _MAX_BRIDGE_UI_PAYLOAD_BYTES else None


def _response_wait_timeout(request: ElectronToolBridgeRequest) -> float:
    timeout = 30.0 if request.timeout_seconds is None else max(float(request.timeout_seconds), 0.1)
    producer_response = (
        request.before_resource_start is None or request.resource_start_token is not None
    )
    message_consent = (request.tool_name == "session_message"
                       and request.arguments.get("action") == "send" and producer_response)
    # The browser and computer tools may ask the user inside Electron (any action can need consent).
    browser_consent = request.tool_name in ("browser", "computer")
    command_consent = (request.tool_name == "run_command"
                       and request.before_resource_start is not None and not producer_response)
    if message_consent or command_consent or browser_consent:
        # Messages ask inside the producer; sandbox commands ask in preparation.
        # Command execution itself retains its ordinary working deadline.
        return timeout + _ELECTRON_CONSENT_WAIT_SECONDS
    return timeout


def execute_electron_tool(request: ElectronToolBridgeRequest) -> MCPToolResult:
    event_logger = request.logger if hasattr(request.logger, "log") else _LOGGER
    write_message = request.write_message
    read_message = request.read_message
    response_reader_factory = request.response_reader_factory
    if not callable(write_message) or not (
        callable(response_reader_factory) or callable(read_message)
    ):
        raise MCPError(
            code=CMP_TOOL_EXECUTION_FAILED,
            message="Electron tool bridge is unavailable in this runtime.",
            retryable=False,
        )
    request_message = electron_tool_request_message(
        {
            "request_id": request.request_id,
            "trace_id": request.trace_id,
            "session_id": request.session_id,
            "tool_call_id": request.tool_call_id,
            "tool_name": request.tool_name,
            "arguments": dict(request.arguments),
            "plan_mode": request.plan_mode,
            "read_only": request.read_only,
            "plan_decision": request.plan_decision,
            "plan_feedback": request.plan_feedback[:800],
            **({"edited_plan": request.edited_plan} if request.edited_plan is not None else {}),
            **_question_decision_fields(request),
            **_resource_gate_fields(request),
        }
    )
    expected_id = int(request_message["id"])
    log_event(
        event_logger,
        20,
        component="runtime.electron_tool_bridge",
        event="sidecar.runtime.electron_tool.requested",
        message="Waiting for Electron tool bridge response",
        status="start",
        request_id=request.request_id,
        trace_id=request.trace_id,
        session_id=request.session_id,
        data={"tool_name": request.tool_name, "tool_call_id": request.tool_call_id},
    )
    if callable(response_reader_factory):
        response_reader = response_reader_factory(
            expected_id,
            cancel_handle=request.cancel_handle,
        )
    elif callable(read_message):
        response_reader = read_message
    else:  # pragma: no cover - guarded above; preserves type narrowing.
        raise MCPError(
            code=CMP_TOOL_EXECUTION_FAILED,
            message="Electron tool bridge is unavailable in this runtime.",
            retryable=False,
        )

    with _closing_response_reader(response_reader):
        write_message(request_message)
        deadline = time.monotonic() + _response_wait_timeout(request)
        while True:
            if request.cancel_handle is not None and request.cancel_handle.cancelled:
                raise MCPError(
                    code=CMP_TOOL_COMMAND_ABORTED,
                    message="Electron tool bridge request was cancelled.",
                    retryable=True,
                )
            remaining_seconds = deadline - time.monotonic()
            if remaining_seconds <= 0:
                raise MCPError(
                    code=CMP_TOOL_EXECUTION_FAILED,
                    message="Electron tool bridge response timed out.",
                    retryable=True,
                )
            try:
                response = response_reader(remaining_seconds)
            except TimeoutError as error:
                raise MCPError(
                    code=CMP_TOOL_EXECUTION_FAILED,
                    message="Electron tool bridge response timed out.",
                    retryable=True,
                ) from error
            except ApprovalResponseCancelledError as error:
                raise MCPError(
                    code=CMP_TOOL_COMMAND_ABORTED,
                    message="Electron tool bridge request was cancelled.",
                    retryable=True,
                ) from error
            if not isinstance(response, dict):
                raise MCPError(
                    code=CMP_TOOL_EXECUTION_FAILED,
                    message="Electron tool bridge returned a malformed response.",
                    retryable=False,
                )
            if response.get("id") != expected_id:
                continue
            _raise_bridge_response_error(response)
            payload = response.get("result")
            if isinstance(payload, dict) and any(key in payload for key in (
                "runtime_decision_pause", "runtime_resource_ready", "runtime_resource_wait",
            )):
                break
            result = _normalize_result_payload(
                response.get("result"),
                fallback_tool_name=request.tool_name,
                preview_call_id=(
                    request.tool_call_id
                    if request.tool_name
                    in ("image_generate", "run_view_look", "view_picture", "computer")
                    or request.arguments.get("screenshot") is True
                    or (request.tool_name == "browser"
                        and request.arguments.get("action") in ("screenshot", "wait"))
                    else ""
                ),
                worktree_call_id=(
                    request.tool_call_id if request.tool_name in _WORKTREE_TRANSITION_TOOLS else ""
                ),
            )
            # The auto-checkpoint reports "not a git repository" as success=False
            # with no reason (restore_point_from_result reads it as not_git): an
            # expected skip in a plain folder, not a failed tool call.
            expected_skip = (
                request.tool_name.startswith("__jenny_")
                and not result.error_code
                and not (result.metadata or {}).get("reason")
            )
            log_event(
                event_logger,
                20 if result.success or expected_skip else 30,
                component="runtime.electron_tool_bridge",
                event="sidecar.runtime.electron_tool.resolved",
                message="Electron tool bridge response received",
                status="success" if result.success else "failure",
                request_id=request.request_id,
                trace_id=request.trace_id,
                session_id=request.session_id,
                data={
                    "tool_name": result.tool_name,
                    "tool_call_id": request.tool_call_id,
                    "error_code": result.error_code,
                },
            )
            return result

    return _resolve_control_response(request, payload)


def _resolve_control_response(request: ElectronToolBridgeRequest, payload: dict) -> MCPToolResult:
    if "runtime_decision_pause" in payload:
        _suspend_question(request, payload)
    return _continue_resource_start(request, payload)


def _resource_gate_fields(request: ElectronToolBridgeRequest) -> dict:
    if not callable(request.before_resource_start):
        return {}
    gate = {"schema_version": 1, "phase": "prepare"}
    if request.resource_start_token is not None:
        gate.update(phase="start", token=request.resource_start_token)
    return {"runtime_resource_gate": gate}


def _continue_resource_start(request: ElectronToolBridgeRequest, payload: dict) -> MCPToolResult:
    # Both responses are consumed with their reader closed before publication or
    # the next exchange. Multiplexer readers accept exactly one response each.
    from sidecar.ai.routing.tool_resource_deferral import (
        ToolResourceDeferred,
        ToolResourceWait,
    )
    try:
        if not callable(request.before_resource_start) or request.resource_start_token is not None:
            raise ValueError("unexpected_resource_gate_response")
        if set(payload) == {"runtime_resource_wait"}:
            wait = payload["runtime_resource_wait"]
            if (not isinstance(wait, dict) or set(wait) != {
                "schema_version", "operation_id", "status", "resource_class", "dependency_id",
            } or type(wait["schema_version"]) is not int or wait["schema_version"] != 1
                    or wait["operation_id"] != request.tool_call_id or wait["status"] != "waiting"
                    or wait["dependency_id"] is not None):
                raise ValueError("resource_wait_response_invalid")
            raise ToolResourceDeferred(ToolResourceWait(
                operation_id=request.tool_call_id, resource_class=wait["resource_class"],
                dependency_id=wait["dependency_id"],
            ))
        ready = payload.get("runtime_resource_ready")
        if (set(payload) != {"runtime_resource_ready"} or not isinstance(ready, dict)
                or set(ready) != {"schema_version", "operation_id", "token"}
                or type(ready["schema_version"]) is not int or ready["schema_version"] != 1
                or ready["operation_id"] != request.tool_call_id
                or not isinstance(ready["token"], str)
                or re.fullmatch(r"[a-f0-9-]{36}", ready["token"]) is None):
            raise ValueError("resource_ready_response_invalid")
    except (ValueError, TypeError) as error:
        raise MCPError(
            code=CMP_TOOL_EXECUTION_FAILED, message="Electron resource start response is invalid.",
            retryable=False,
        ) from error
    request.before_resource_start()
    return execute_electron_tool(replace(request, resource_start_token=ready["token"]))


def _question_decision_fields(request: ElectronToolBridgeRequest) -> dict:
    if request.tool_name == "ask_user" and request.decision_snapshot is not None:
        return {"runtime_decision": request.decision_snapshot.decision()}
    return {}


def _suspend_question(request: ElectronToolBridgeRequest, payload: dict) -> None:
    # Local import avoids auto_checkpoint -> electron bridge -> deferral cycle.
    from sidecar.ai.routing.tool_resource_deferral import (
        DecisionSuspensionError,
        ToolLoopSuspended,
    )
    try:
        if (set(payload) != {"runtime_decision_pause"} or request.tool_name != "ask_user"
                or request.decision_snapshot is None):
            raise ValueError("question_pause_response_invalid")
        request.decision_snapshot.suspend(
            payload["runtime_decision_pause"], write_message=request.write_message,
            response_reader_factory=request.response_reader_factory,
            cancel_handle=request.cancel_handle,
        )
        raise ValueError("question_pause_publication_missing")
    except ToolLoopSuspended:
        raise
    except Exception as error:
        raise DecisionSuspensionError("question_pause_publication_failed") from error


def _raise_bridge_response_error(response: dict) -> None:
    if isinstance(response.get("error"), dict):
        error_payload = response["error"]
        data = error_payload.get("data")
        data = data if isinstance(data, dict) else {}
        code = data.get("code")
        message = str(error_payload.get("message") or "Electron tool bridge failed.")
        raise MCPError(
            # Only a well-formed project error code crosses the boundary.
            code=(
                code
                if isinstance(code, str) and _ERROR_CODE_RE.fullmatch(code)
                else CMP_TOOL_EXECUTION_FAILED
            ),
            message=message[:_MAX_BRIDGE_ERROR_MESSAGE_CHARS],
            retryable=data.get("retryable") is not False,
        )
