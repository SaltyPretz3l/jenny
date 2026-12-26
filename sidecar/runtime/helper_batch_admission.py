"""Row 257 1B: spawn, await and cancel the durable helper sessions behind one ``delegate`` call.

Electron owns the helper sessions. The sidecar sends ``runtime.operation`` with
``kind: "helper_batch"`` on the parent's request: ``spawn`` publishes one helper session
and returns its receipt, ``wait`` long-polls up to three of the caller's own helpers,
``cancel`` stops them. Every field of the reply is untrusted and validated here.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Callable

from sidecar.ai.error_codes import CMP_TOOL_EXECUTION_FAILED
from sidecar.ai.mcp.exceptions import MCPError
from sidecar.protocol import API_VERSION, RUNTIME_OPERATION_HELPER_BATCH_KIND
from sidecar.runtime.chat_models import RuntimeHelperWrite
from sidecar.runtime.operation_admission import _rejection_error
from sidecar.runtime.reverse_rpc import (
    ReverseRpcError,
    is_exact_schema_version,
    response_error_payload,
    runtime_operation_exchange,
)

_SPAWN_WAIT_SECONDS = 60.0
# A wait returns when a helper settles or its own timeout passes; the margin covers the hop.
_WAIT_MARGIN_SECONDS = 10.0
# A cancel runs after the parent stopped, so it ignores the turn's cancel and waits less.
_CANCEL_WAIT_SECONDS = 30.0
_MAX_CHILDREN = 3
_MAX_WAIT_MS = 20000
_MAX_ID_CHARS = 256
_MAX_RESULT_BYTES = 32768
_MAX_REASON_CHARS = 64
_CANCEL_REASONS = frozenset({"parent_cancelled", "deadline_exceeded", "owner_stopped"})
_RESULT_FIELDS = frozenset({"schema_version", "status", "operation_id", "error", "helper_batch"})
_SPAWN_FIELDS = frozenset({"child_work_id", "session_id", "turn_id"})
# Row 257 Wave 3: a resumed helper's receipt names the model and effort it keeps
# when they differ from the parent's.
_SPAWN_ROUTE_FIELDS = frozenset({"model", "reasoning_effort"})
# Row 257 Wave 4: a writing helper's receipt also says where it writes.
_SPAWN_WRITE_FIELDS = frozenset({"kind", "branch", "parent_dirty"})
_STATE_FIELDS = frozenset(
    {
        "child_work_id", "state", "status", "result", "truncated", "terminal_reason",
        "guidance_received", "partial", "failure",
    }
)
_SPAWN_REQUEST_FIELDS = frozenset(
    {
        "call_id", "ordinal", "count", "task", "title", "background", "model", "effort",
        "continue_from", "write", "specialist", "fork", "in_turn",
    }
)
# Row 257 Wave 3: the durable session id of an earlier helper, which a spawn may continue.
_HELPER_SESSION_ID = re.compile(r"sess_child_[0-9a-f]{64}")
# Row 257 1F: a helper's own model id (the parent's provider only) and reasoning effort.
_MODEL_ID = re.compile(r"[A-Za-z0-9._:/@+-]{1,200}")
# "default" is the provider's own effort (the app's automatic value).
_EFFORTS = frozenset({"default", "none", "minimal", "low", "medium", "high", "xhigh", "max"})
# Owner messages a helper's turn read; Electron bounds the count by the helper's inbox.
_MAX_GUIDANCE = 256
# Why a failed helper stopped: a plain sentence the app wrote and its error code, if any.
_FAILURE_FIELDS = frozenset({"code", "message"})
_FAILURE_CODE = re.compile(r"(CMP-[A-Z]+-[0-9]{4})?")
_MAX_FAILURE_CHARS = 200
_CANCEL_FIELDS = frozenset({"child_work_id", "cancelled"})
_STATES = frozenset({"queued", "running", "settled", "detached"})
_STATUSES = frozenset({"completed", "failed", "cancelled"})
_MALFORMED = "helper batch response is malformed"


@dataclass(frozen=True, slots=True)
class HelperReceipt:
    child_work_id: str
    session_id: str
    turn_id: str
    model: str | None = None
    reasoning_effort: str | None = None
    write: RuntimeHelperWrite | None = None


@dataclass(frozen=True, slots=True)
class HelperFailure:
    code: str
    message: str


@dataclass(frozen=True, slots=True)
class HelperState:
    child_work_id: str
    state: str
    status: str | None
    result: str
    truncated: bool
    terminal_reason: str | None
    guidance_received: int = 0
    # Settled as completed, but its turn stopped at the step limit (row 257 1F).
    partial: bool = False
    failure: HelperFailure | None = None


def is_helper_model_id(value: Any) -> bool:
    """True when ``value`` is a model id a spawn may carry (also the sidecar's own pre-check)."""
    return isinstance(value, str) and _MODEL_ID.fullmatch(value) is not None


def is_helper_effort(value: Any) -> bool:
    return isinstance(value, str) and value in _EFFORTS


def is_helper_session_id(value: Any) -> bool:
    """True when ``value`` is a helper session id (``sess_child_`` plus 64 lowercase hex)."""
    return isinstance(value, str) and _HELPER_SESSION_ID.fullmatch(value) is not None


def _fail(message: str, *, retryable: bool = False) -> MCPError:
    return MCPError(code=CMP_TOOL_EXECUTION_FAILED, message=message, retryable=retryable)


def _id_text(value: Any, limit: int = _MAX_ID_CHARS) -> str:
    if not isinstance(value, str) or not value or len(value) > limit:
        raise _fail(_MALFORMED)
    return value


def _is_int(value: Any) -> bool:
    return type(value) is int


def _names_no_specialist(fields: dict[str, Any]) -> bool:
    """A ``specialist`` that is not a name, or one next to ``continue_from``."""
    from sidecar.runtime.helper_specialist import is_specialist_pick  # loaded on use

    return not is_specialist_pick(fields["specialist"]) or "continue_from" in fields


def _spawn_fields(fields: dict[str, Any]) -> dict[str, Any]:
    call_id: Any = fields.get("call_id")
    ordinal: Any = fields.get("ordinal")
    count: Any = fields.get("count")
    task: Any = fields.get("task")
    title: Any = fields.get("title")
    background: Any = fields.get("background")
    model: Any = fields.get("model")
    effort: Any = fields.get("effort")
    continue_from: Any = fields.get("continue_from")
    if (
        any(name in fields and (fields[name] is not True or "continue_from" in fields)
            for name in ("write", "fork"))
        or fields.get("in_turn", True) is not True
        or ("specialist" in fields and _names_no_specialist(fields))
        or set(fields) - _SPAWN_REQUEST_FIELDS
        or not isinstance(call_id, str) or not call_id
        or not _is_int(ordinal) or not _is_int(count) or not 1 <= ordinal <= count <= _MAX_CHILDREN
        or not isinstance(task, str) or not task
        or (title is not None and not isinstance(title, str))
        or ("background" in fields and background is not True)
        or ("model" in fields and not is_helper_model_id(model))
        or ("effort" in fields and not is_helper_effort(effort))
        or ("continue_from" in fields and (
            not is_helper_session_id(continue_from) or "model" in fields or "effort" in fields
        ))
    ):
        raise _fail("helper batch request is invalid")
    out: dict[str, Any] = {"call_id": call_id, "ordinal": ordinal, "count": count, "task": task}
    if title is not None:
        out["title"] = title
    if background is True:
        out["background"] = True
    if model is not None:
        out["model"] = model
    if effort is not None:
        out["effort"] = effort
    if continue_from is not None:
        out["continue_from"] = continue_from
    for name in ("write", "fork", "in_turn"):
        if name in fields:
            out[name] = True
    if "specialist" in fields:
        out["specialist"] = fields["specialist"]
    return out


def _child_ids(fields: dict[str, Any]) -> list[str]:
    ids = fields.get("child_work_ids")
    if (
        not isinstance(ids, (list, tuple))
        or not 1 <= len(ids) <= _MAX_CHILDREN
        or any(not isinstance(item, str) or not item for item in ids)
    ):
        raise _fail("helper batch request is invalid")
    return list(ids)


def _action_fields(action: str, fields: dict[str, Any]) -> tuple[dict[str, Any], float]:
    """The per-action request fields and the exchange timeout in seconds."""
    if action == "spawn":
        return _spawn_fields(fields), _SPAWN_WAIT_SECONDS
    ids = _child_ids({"child_work_ids": fields.get("child_work_ids")})
    if action == "wait":
        timeout_ms: Any = fields.get("timeout_ms")
        if set(fields) != {"child_work_ids", "timeout_ms"} or not _is_int(timeout_ms) or not (
            0 <= timeout_ms <= _MAX_WAIT_MS
        ):
            raise _fail("helper batch request is invalid")
        return {"child_work_ids": ids, "timeout_ms": timeout_ms}, (
            timeout_ms / 1000 + _WAIT_MARGIN_SECONDS
        )
    if action == "cancel" and set(fields) == {"child_work_ids", "reason"} and (
        fields["reason"] in _CANCEL_REASONS
    ):
        return {"child_work_ids": ids, "reason": fields["reason"]}, _CANCEL_WAIT_SECONDS
    raise _fail("helper batch request is invalid")


def _children(payload: Any, ids: list[str], fields: frozenset[str]) -> list[dict[str, Any]]:
    """The reply's per-child objects: exact key sets, in request order."""
    if not isinstance(payload, dict) or set(payload) != {"children"}:
        raise _fail(_MALFORMED)
    children = payload["children"]
    if (
        not isinstance(children, list) or len(children) != len(ids)
        or any(not isinstance(child, dict) or set(child) != fields for child in children)
        or [child["child_work_id"] for child in children] != ids
    ):
        raise _fail(_MALFORMED)
    return children


def _spawned(payload: Any) -> HelperReceipt:
    if (
        not isinstance(payload, dict)
        or not _SPAWN_FIELDS <= set(payload) <= _SPAWN_FIELDS | _SPAWN_ROUTE_FIELDS | {"write"}
        or ("model" in payload and not is_helper_model_id(payload["model"]))
        or ("reasoning_effort" in payload and not is_helper_effort(payload["reasoning_effort"]))
    ):
        raise _fail(_MALFORMED)
    return HelperReceipt(
        child_work_id=_id_text(payload["child_work_id"]),
        session_id=_id_text(payload["session_id"]),
        turn_id=_id_text(payload["turn_id"]),
        model=payload.get("model"),
        reasoning_effort=payload.get("reasoning_effort"),
        write=_spawn_write(payload["write"]) if "write" in payload else None,
    )


def _spawn_write(value: Any) -> RuntimeHelperWrite:
    if (
        not isinstance(value, dict) or set(value) != _SPAWN_WRITE_FIELDS
        or value["kind"] not in ("worktree", "shared")
        or not isinstance(value["branch"], str) or len(value["branch"]) > _MAX_ID_CHARS
        or bool(value["branch"]) != (value["kind"] == "worktree")
        or not isinstance(value["parent_dirty"], bool)
    ):
        raise _fail(_MALFORMED)
    return RuntimeHelperWrite(**value)


def _helper_state(child: dict[str, Any]) -> HelperState:
    state, status, result = child["state"], child["status"], child["result"]
    reason = child["terminal_reason"]
    if (
        state not in _STATES
        or (status is not None and status not in _STATUSES)
        or (status is not None) != (state == "settled")
        or (state == "detached" and (result != "" or child["truncated"] is not False))
        or not isinstance(result, str) or len(result.encode("utf-8")) > _MAX_RESULT_BYTES
        or not isinstance(child["truncated"], bool)
        or (reason is not None and (not isinstance(reason, str) or len(reason) > _MAX_REASON_CHARS))
        or not _guidance_count(child["guidance_received"], settled=state == "settled")
        or not isinstance(child["partial"], bool)
        or (child["partial"] and status != "completed")
    ):
        raise _fail(_MALFORMED)
    return HelperState(
        child_work_id=child["child_work_id"], state=state, status=status, result=result,
        truncated=child["truncated"], terminal_reason=reason,
        guidance_received=child["guidance_received"], partial=child["partial"],
        failure=_helper_failure(child["failure"], status),
    )


def _helper_failure(value: Any, status: str | None) -> HelperFailure | None:
    if value is None:
        return None
    if status != "failed" or not isinstance(value, dict) or set(value) != _FAILURE_FIELDS:
        raise _fail(_MALFORMED)
    code, message = value["code"], value["message"]
    if (
        not isinstance(code, str) or _FAILURE_CODE.fullmatch(code) is None
        or not isinstance(message, str) or not 0 < len(message) <= _MAX_FAILURE_CHARS
    ):
        raise _fail(_MALFORMED)
    return HelperFailure(code=code, message=message)


def _guidance_count(value: Any, *, settled: bool) -> bool:
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= _MAX_GUIDANCE:
        return False
    return settled or value == 0


def _cancelled(child: dict[str, Any]) -> bool:
    if not isinstance(child["cancelled"], bool):
        raise _fail(_MALFORMED)
    return child["cancelled"]


def _exchange_failure(error: ReverseRpcError) -> BaseException:
    if error.stage in (
        "not_serializable", "reader_unavailable", "write_failed", "read_failed",
    ) and error.__cause__:
        return error.__cause__
    if error.stage == "cancelled":
        return _fail("helper batch request was cancelled", retryable=True)
    if error.stage == "timeout":
        return _fail("helper batch request timed out", retryable=True)
    if error.stage == "too_large":
        return _fail("helper batch request is too large", retryable=False)
    return _fail("helper batch request did not complete", retryable=True)


def request_helper_batch(  # noqa: PLR0913 - one wire request, explicit fields.
    *,
    request_id: str,
    session_id: str,
    authority_revision: str,
    operation_id: str,
    action: str,
    write_message: Callable[[dict[str, Any]], None] | None,
    response_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None,
    cancel_handle: Any = None,
    **fields: Any,
) -> HelperReceipt | tuple[HelperState, ...] | tuple[bool, ...]:
    """``spawn`` returns the receipt; ``wait`` each helper's state; ``cancel`` one flag each."""

    if not callable(write_message) or not callable(response_reader_factory):
        raise _fail("runtime operation authority bridge is unavailable")
    action_fields, timeout_seconds = _action_fields(action, fields)
    params: dict[str, Any] = {
        **action_fields,
        "schema_version": 1,
        "kind": RUNTIME_OPERATION_HELPER_BATCH_KIND,
        "request_id": request_id,
        "session_id": session_id,
        "authority_revision": authority_revision,
        "operation_id": operation_id,
        "action": action,
        "api_version": API_VERSION,
    }
    try:
        response = runtime_operation_exchange(
            params=params,
            write_message=write_message,
            response_reader_factory=response_reader_factory,
            cancel_handle=None if action == "cancel" else cancel_handle,
            timeout_seconds=timeout_seconds,
        )
    except ReverseRpcError as error:
        failure = _exchange_failure(error)
        raise failure from (None if failure is error.__cause__ else error)
    error_payload = response_error_payload(response)
    if error_payload is not None:
        raise _rejection_error(error_payload)
    result = response.get("result")
    if (
        not isinstance(result, dict)
        or set(result) - _RESULT_FIELDS
        or not is_exact_schema_version(result.get("schema_version"))
        or result.get("operation_id") != operation_id
        or result.get("status") not in {"ok", "rejected"}
    ):
        raise _fail(_MALFORMED)
    if result["status"] == "rejected":
        raise _rejection_error(result.get("error"))
    payload = result.get("helper_batch")
    if action == "spawn":
        return _spawned(payload)
    ids = action_fields["child_work_ids"]
    if action == "wait":
        return tuple(_helper_state(child) for child in _children(payload, ids, _STATE_FIELDS))
    return tuple(_cancelled(child) for child in _children(payload, ids, _CANCEL_FIELDS))


__all__ = [
    "HelperFailure",
    "HelperReceipt",
    "HelperState",
    "is_helper_effort",
    "is_helper_model_id",
    "is_helper_session_id",
    "request_helper_batch",
]
