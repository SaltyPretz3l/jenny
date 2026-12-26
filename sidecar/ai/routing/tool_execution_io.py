"""Lazy-loaded dispatch I/O collaborators for ``tool_execution``.

Holds live output-chunk streaming, post-write edit-error attachment, vision
preview admission, contract-entry lookup, and read-only command grant helpers
so ``tool_execution.py`` stays within its narrowed fan-out cap and avoids
eagerly importing these leaves at sidecar startup.
"""

from __future__ import annotations

from dataclasses import replace
from typing import Any

from sidecar.ai.routing import edit_errors as _edit_errors
from sidecar.ai.routing import loop_events as _loop_events
from sidecar.ai.routing import preview_vision as _preview_vision
from sidecar.ai.routing.tool_resolution import contract_entry_for_call
from sidecar.ai.tools import read_only_command_grant as _read_only
from sidecar.ai.utils.coercion import coerce_non_negative_int

# W2-1 live tool-output tail: host-side re-bounding of transport chunk
# payloads. The builtin server already sanitizes and bounds what it emits, but
# the notification arrives over an MCP transport any stdio server can write
# to -- treat it as untrusted and re-validate shape + sizes here.
_MAX_CHUNK_LINES = 50
_MAX_CHUNK_LINE_CHARS = 4_000

# Mutating builtins can also emit an ephemeral workspace queue notice.
_STREAMING_OUTPUT_TOOLS = frozenset({
    "run_command", "write_file", "edit_file", "delete_file", "move_file",
    "create_artifact", "run_temp_script",
})


def build_output_chunk_emitter(runtime: Any, call: Any) -> Any:
    if runtime is None or not callable(getattr(runtime, "emit", None)):
        return None
    tool_name = str(call.tool_id or "")
    if tool_name not in _STREAMING_OUTPUT_TOOLS:
        return None
    call_id = str(call.call_id or "").strip()
    if not call_id:
        return None

    def _emit(params: Any) -> None:
        if not isinstance(params, dict):
            return
        raw_lines = params.get("lines")
        lines: list[dict[str, str]] = []
        if isinstance(raw_lines, list):
            for item in raw_lines[:_MAX_CHUNK_LINES]:
                if not isinstance(item, dict):
                    continue
                stream = "stderr" if item.get("stream") == "stderr" else "stdout"
                text = str(item.get("text") or "")[:_MAX_CHUNK_LINE_CHARS]
                if text:
                    lines.append({"stream": stream, "text": text})
        partial = str(params.get("partial") or "")[:_MAX_CHUNK_LINE_CHARS]
        raw_progress = params.get("test_progress")
        test_progress = raw_progress if isinstance(raw_progress, dict) else None
        if not lines and not partial and test_progress is None:
            return
        runtime.emit(
            _loop_events.ToolOutputChunkEvent(
                call_id=call_id,
                tool_name=tool_name,
                sequence=coerce_non_negative_int(params.get("sequence")),
                lines=tuple(lines),
                partial=partial,
                emitted_lines=coerce_non_negative_int(params.get("emitted_lines")),
                dropped_lines=coerce_non_negative_int(params.get("dropped_lines")),
                elapsed_ms=coerce_non_negative_int(params.get("elapsed_ms")),
                test_progress=test_progress,
            )
        )

    return _emit


def apply_edit_errors(  # noqa: PLR0913 - mirrors edit_errors.add_edit_errors
    result: Any,
    *,
    call: Any,
    descriptor: Any,
    runtime: Any,
    request_id: str,
    session_id: str | None,
    config: Any,
) -> Any:
    return _edit_errors.add_edit_errors(
        result,
        call=call,
        descriptor=descriptor,
        runtime=runtime,
        request_id=request_id,
        session_id=session_id,
        config=config,
    )


def admit_preview_notice(  # noqa: PLR0913 - mirrors preview_vision.admit_preview
    runtime: Any,
    engine: Any,
    call: Any,
    result: Any,
    descriptor: Any,
    metadata: dict[str, Any],
    sanitized_output: str,
) -> str:
    delivery, notice = _preview_vision.admit_preview(runtime, engine, call, result, descriptor)
    if delivery:
        metadata["model_delivery_status"] = delivery
        return sanitized_output + "\n" + notice
    return sanitized_output


def admit_tool_images_outcome(
    runtime: Any,
    engine: Any,
    call: Any,
    outcome: Any,
    descriptor: Any,
) -> Any:
    delivery, notice = _preview_vision.admit_tool_images(runtime, engine, call, outcome, descriptor)
    if not delivery:
        return outcome
    return replace(
        outcome,
        output=f"{outcome.output}\n{notice}",
        metadata={**outcome.metadata, "model_delivery_status": delivery},
    )


_WORKTREE_TRANSITION_TOOLS = frozenset({"worktree_select", "worktree_delete"})


def record_worktree_transition(runtime: Any, call: Any, result: Any) -> None:
    """Stash a validated top-level worktree transition on ``runtime`` transiently."""
    if runtime is None or getattr(result, "success", False) is not True:
        return
    if str(getattr(call, "tool_id", "") or "") not in _WORKTREE_TRANSITION_TOOLS:
        return
    payload = getattr(result, "worktree_root_transition", None)
    if not isinstance(payload, dict):
        return
    expected_call_id = str(getattr(call, "call_id", "") or "").strip()
    if not expected_call_id or payload.get("call_id") != expected_call_id:
        return
    if not isinstance(payload.get("execution_context"), dict):
        return
    runtime.pending_worktree_transition = dict(payload)


__all__ = [
    "_edit_errors",
    "_read_only",
    "admit_preview_notice",
    "admit_tool_images_outcome",
    "apply_edit_errors",
    "build_output_chunk_emitter",
    "contract_entry_for_call",
    "record_worktree_transition",
]
