"""Desktop-only, content-free context.preview RPC (does not admit inference),
and context.set_auto_compact_ratio (row 206 C26), which updates one model's
ratio in the running sidecar's one live map."""

from __future__ import annotations

import dataclasses
import json
from typing import Any

from sidecar.ai.config_models import AUTO_COMPACT_RATIO_MAX, AUTO_COMPACT_RATIO_MIN
from sidecar.ai.config_parsing import _as_optional_bounded_float
from sidecar.ai.context.preview import preview_context
from sidecar.ai.context.prompt_cache import resolve_current_date
from sidecar.ai.context.token_budget import resolve_auto_compact_ratio
from sidecar.ai.error_codes import CMP_PROTO_VERSION_MISMATCH
from sidecar.protocol import CONTEXT_PREVIEW_METHOD, CONTEXT_SET_AUTO_COMPACT_RATIO_METHOD
from sidecar.runtime.chat_helpers import (
    context_calibration_from_params,
    tool_trim_mark_from_params,
)
from sidecar.runtime.chat_models import ChatRequestContext
from sidecar.runtime.chat_normalization import (
    memory_policy_from_params,
    normalize_context_blocks,
    normalize_tool_preferences,
    session_role_from_params,
    session_start_date_from_params,
)
from sidecar.runtime.execution_context import execution_context_from_params
from sidecar.runtime.outcomes import ProcessOutcome
from sidecar.runtime.rpc import error_response, result_response, validate_accept_version

# Mirrors PREVIEW_PARAMS_MAX_BYTES in services/backend/context-preview.js and is measured
# the same way there: the compact JSON, as UTF-8 bytes.
PREVIEW_PARAMS_MAX_BYTES = 8 * 1024 * 1024
MAX_ID_CHARS = 128
MAX_MODEL_ID_CHARS = 256
_RATIO_FIELDS = {"accept_version", "model", "ratio"}

_FIELDS = {
    "accept_version",
    "request_id",
    "session_id",
    "execution_context",
    "messages",
    "canonical_session_messages",
    "tool_preferences",
    "context_blocks",
    "run_mode",
    "session_start_date",
    "preferred_model",
    "context_calibration",
    "session_role",
    "memory_policy",
    "tool_trim_mark",
}


def process_context_preview(
    message_id: Any, params: Any, initialized: bool, container: Any
) -> ProcessOutcome:
    version_error = validate_accept_version(
        method=CONTEXT_PREVIEW_METHOD,
        message_id=message_id,
        params=params,
        invalid_params_code=-32602,
        version_mismatch_code=CMP_PROTO_VERSION_MISMATCH,
    )
    if version_error is not None:
        return ProcessOutcome(initialized, False, version_error, [])
    try:
        if (
            not isinstance(params, dict)
            or set(params) - _FIELDS
            or len(
                # surrogatepass: Node passes a lone surrogate (a cut emoji) through as an escape.
                json.dumps(params, ensure_ascii=False, separators=(",", ":")).encode(
                    "utf-8", "surrogatepass"
                )
            )
            > PREVIEW_PARAMS_MAX_BYTES
        ):
            raise ValueError("invalid preview request")
        for key in ("request_id", "session_id"):
            if not isinstance(params.get(key), str) or not 0 < len(params[key]) <= MAX_ID_CHARS:
                raise ValueError("invalid preview identity")
        execution = execution_context_from_params(params)
        if execution is None:
            raise ValueError("preview requires session authority")
        history = params.get("messages")
        if not isinstance(history, list) or any(not isinstance(row, dict) for row in history):
            raise ValueError("invalid preview history")
        history = [
            {**row, "role": row["role"].strip().lower()}
            if isinstance(row.get("role"), str) else row
            for row in history
        ]
        # The rows chat.send un-defers tool_search loads from (row 242); absent reads as none.
        canonical = params.get("canonical_session_messages")
        if canonical is not None and (
            not isinstance(canonical, list) or any(not isinstance(row, dict) for row in canonical)
        ):
            raise ValueError("invalid preview canonical history")
        mode = params.get("run_mode")
        if mode not in {"ask", "auto", "plan", "propose"}:
            raise ValueError("invalid preview mode")
        calibration = context_calibration_from_params(params)
        # chat.send's own validator: absent stays absent (no always-on row counted).
        memory_policy = memory_policy_from_params(params)
        kernel = container.stack.router
        requested_model = params.get("preferred_model")
        request = None
        if not requested_model or requested_model == kernel._config.model:
            request = ChatRequestContext(
                request_id=params["request_id"],
                trace_id=None,
                session_id=params["session_id"],
                mode="plan" if mode == "plan" else "assist",
                approvals_pre_granted=False,
                execution_context=execution,
                plan_mode=mode == "plan",
                propose_mode=mode == "propose",
                read_only=mode in {"plan", "propose"},
                approval_mode="auto_run" if mode == "auto" else "prompt",
                session_start_date=session_start_date_from_params(params),
                session_role=session_role_from_params(params),
                current_date=resolve_current_date(),
                tool_preferences=normalize_tool_preferences(params.get("tool_preferences")),
                context_blocks=tuple(normalize_context_blocks(params.get("context_blocks"))),
                workspace_root_present=execution.workspace_root_present,
                # The preview's count source reads it here, like a send's.
                context_calibration=calibration,
                memory_policy=memory_policy,
                # Row 230: the preview applies the stored mark and never moves it.
                tool_trim_mark=tool_trim_mark_from_params(params),
            )
    except (ValueError, TypeError):
        response = error_response(
            message_id, code=-32602, message="Invalid context preview request"
        )
        return ProcessOutcome(initialized, False, response, [])
    # Assembly errors are internal, not invalid params: they take the worker's
    # standard internal-error path.
    result = (
        preview_context(
            kernel,
            request,
            history,
            canonical_session_messages=canonical,
            context_calibration=(
                None if calibration is None else dataclasses.asdict(calibration)
            ),
        )
        if request is not None
        else {"status": "unavailable", "reason": "model_not_active"}
    )
    return ProcessOutcome(initialized, False, result_response(message_id, result), [])


def _valid_ratio_request(params: Any) -> bool:
    if not isinstance(params, dict) or set(params) != _RATIO_FIELDS:
        return False
    model, ratio = params["model"], params["ratio"]
    if not isinstance(model, str) or model != model.strip():
        return False
    if not 0 < len(model) <= MAX_MODEL_ID_CHARS:
        return False
    if ratio is None:
        return True
    # The initialize parser's own check: a finite, non-bool number in the valid range.
    bounded = _as_optional_bounded_float(
        ratio, min_value=AUTO_COMPACT_RATIO_MIN, max_value=AUTO_COMPACT_RATIO_MAX
    )
    return bounded is not None


def process_set_auto_compact_ratio(
    message_id: Any, params: Any, initialized: bool, container: Any
) -> ProcessOutcome:
    """Sets (ratio null: clears) one model's entry in the live map, in place.

    The map is the parsed config's (RuntimeConfig.token_budget_auto_compact_ratio_by_model),
    shared by every replace() copy the router and the budget checks hold, so the next
    check reads the new value; nothing is re-initialized. The result carries the stored
    entry and the ratio a budget check now resolves for that model (capped as it caps it).
    """
    version_error = validate_accept_version(
        method=CONTEXT_SET_AUTO_COMPACT_RATIO_METHOD,
        message_id=message_id,
        params=params,
        invalid_params_code=-32602,
        version_mismatch_code=CMP_PROTO_VERSION_MISMATCH,
    )
    if version_error is not None:
        return ProcessOutcome(initialized, False, version_error, [])
    if not _valid_ratio_request(params):
        response = error_response(
            message_id, code=-32602, message="Invalid auto-compact ratio request"
        )
        return ProcessOutcome(initialized, False, response, [])
    config = getattr(getattr(container, "stack", None), "config", None)
    ratios = getattr(config, "token_budget_auto_compact_ratio_by_model", None)
    if not isinstance(ratios, dict):
        response = error_response(message_id, code=-32603, message="No live auto-compact ratio map")
        return ProcessOutcome(initialized, False, response, [])
    model = params["model"]
    if params["ratio"] is None:
        ratios.pop(model, None)
    else:
        ratios[model] = float(params["ratio"])
    result = {
        "model": model,
        "ratio": ratios.get(model),
        "effective_ratio": resolve_auto_compact_ratio(config, model_id=model),
    }
    return ProcessOutcome(initialized, False, result_response(message_id, result), [])
