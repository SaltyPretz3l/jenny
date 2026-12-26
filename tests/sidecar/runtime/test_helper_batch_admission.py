# new-test-file: the helper_batch wire client is a new surface with no existing test file.
from __future__ import annotations

import copy
from typing import Any

import pytest

from sidecar.ai.error_codes import CMP_TOOL_EXECUTION_FAILED
from sidecar.ai.mcp.exceptions import MCPError
from sidecar.runtime import helper_batch_admission
from sidecar.runtime.chat_models import RuntimeHelperWrite
from sidecar.runtime.helper_batch_admission import (
    HelperFailure,
    HelperReceipt,
    HelperState,
    request_helper_batch,
)


class _Reader:
    def __init__(self, response: dict[str, Any]) -> None:
        self.response = response

    def __call__(self, _timeout: float) -> dict[str, Any]:
        return self.response

    def close(self) -> None:
        return None


def _call(
    action: str, payload: Any = None, *, envelope: dict[str, Any] | None = None, **fields: Any,
) -> tuple[Any, list[dict[str, Any]]]:
    """Run one action against a canned reply; ``envelope`` overrides the reply's own keys."""
    sent: list[dict[str, Any]] = []

    def factory(rpc_id: int, **_kwargs: Any) -> _Reader:
        result: dict[str, Any] = {"schema_version": 1, "status": "ok", "operation_id": "op_1"}
        if payload is not None:
            result["helper_batch"] = payload
        result.update(envelope or {})
        return _Reader({"id": rpc_id, "result": result})

    out = request_helper_batch(
        request_id="req_1", session_id="sess_1", authority_revision="rev_1",
        operation_id="op_1", action=action, write_message=sent.append,
        response_reader_factory=factory, **fields,
    )
    return out, sent


_SPAWN = {"call_id": "call_9", "ordinal": 1, "count": 2, "task": "look at a.txt"}
_SPAWNED = {"child_work_id": "w1", "session_id": "s1", "turn_id": "t1"}


def _state(child_id: str, **changes: Any) -> dict[str, Any]:
    child = {
        "child_work_id": child_id, "state": "settled", "status": "completed",
        "result": "done", "truncated": False, "terminal_reason": None, "guidance_received": 0,
        "partial": False, "failure": None,
    }
    child.update(changes)
    return child


def test_spawn_sends_its_params_and_returns_the_receipt() -> None:
    receipt, sent = _call("spawn", _SPAWNED, **_SPAWN)

    assert receipt == HelperReceipt(child_work_id="w1", session_id="s1", turn_id="t1")
    params = sent[0]["params"]
    assert params["kind"] == "helper_batch"
    assert params["action"] == "spawn"
    assert params["schema_version"] == 1
    assert params["request_id"] == "req_1"
    assert params["session_id"] == "sess_1"
    assert params["authority_revision"] == "rev_1"
    assert params["operation_id"] == "op_1"
    assert (params["call_id"], params["ordinal"], params["count"], params["task"]) == (
        "call_9", 1, 2, "look at a.txt",
    )
    assert "title" not in params


def test_a_resumed_spawn_receipt_may_name_the_helpers_model_and_effort() -> None:
    receipt, _ = _call("spawn", {**_SPAWNED, "model": "gpt-6-sol", "reasoning_effort": "low"}, **_SPAWN)

    assert (receipt.model, receipt.reasoning_effort) == ("gpt-6-sol", "low")
    assert _call("spawn", _SPAWNED, **_SPAWN)[0].model is None


def test_a_writing_spawn_says_so_and_its_receipt_says_where_it_writes() -> None:
    where = {"kind": "worktree", "branch": "jenny/helper-1", "parent_dirty": True}
    receipt, sent = _call("spawn", {**_SPAWNED, "write": where}, write=True, **_SPAWN)

    assert sent[0]["params"]["write"] is True
    assert receipt.write == RuntimeHelperWrite(**where)
    plain, plain_sent = _call("spawn", _SPAWNED, **_SPAWN)
    assert plain.write is None and "write" not in plain_sent[0]["params"]


@pytest.mark.parametrize("changes", [
    {"kind": "folder"}, {"branch": ""}, {"branch": 1}, {"branch": "b" * 300},
    {"parent_dirty": 1}, {"path": "C:/x"}, {"kind": "shared"},
])
def test_a_malformed_write_receipt_is_refused(changes: dict[str, Any]) -> None:
    where = {"kind": "worktree", "branch": "jenny/helper-1", "parent_dirty": False, **changes}
    with pytest.raises(MCPError):
        _call("spawn", {**_SPAWNED, "write": where}, write=True, **_SPAWN)


def test_spawn_carries_a_title_only_when_given() -> None:
    _, sent = _call("spawn", _SPAWNED, title="Find the cause", **_SPAWN)

    assert sent[0]["params"]["title"] == "Find the cause"


def test_wait_returns_each_state_in_request_order() -> None:
    payload = {"children": [
        _state("w1"),
        _state("w2", state="running", status=None, result="", terminal_reason=None),
        _state("w3", status="cancelled", terminal_reason="owner_stopped", truncated=True),
    ]}

    states, sent = _call("wait", payload, child_work_ids=["w1", "w2", "w3"], timeout_ms=1500)

    assert states == (
        HelperState("w1", "settled", "completed", "done", False, None),
        HelperState("w2", "running", None, "", False, None),
        HelperState("w3", "settled", "cancelled", "done", True, "owner_stopped"),
    )
    assert sent[0]["params"]["child_work_ids"] == ["w1", "w2", "w3"]
    assert sent[0]["params"]["timeout_ms"] == 1500


def test_cancel_returns_flags_in_request_order() -> None:
    payload = {"children": [
        {"child_work_id": "w1", "cancelled": True}, {"child_work_id": "w2", "cancelled": False},
    ]}

    flags, sent = _call(
        "cancel", payload, child_work_ids=["w1", "w2"], reason="parent_cancelled",
    )

    assert flags == (True, False)
    assert sent[0]["params"]["reason"] == "parent_cancelled"


@pytest.mark.parametrize("mutate", [
    lambda p: p.update(extra="x"),
    lambda p: p.pop("turn_id"),
    lambda p: p.update(child_work_id=""),
    lambda p: p.update(session_id="s" * 257),
    lambda p: p.update(turn_id=7),
    lambda p: p.update(model="bad model"),
    lambda p: p.update(reasoning_effort="extreme"),
])
def test_spawn_rejects_a_malformed_payload(mutate: Any) -> None:
    payload = copy.deepcopy(_SPAWNED)
    mutate(payload)

    with pytest.raises(MCPError, match="helper batch response is malformed"):
        _call("spawn", payload, **_SPAWN)


def _children_with(**changes: Any) -> dict[str, Any]:
    return {"children": [_state("w1", **changes), _state("w2")]}


@pytest.mark.parametrize("payload", [
    {"children": [_state("w1")]},
    {"children": [_state("w2"), _state("w1")]},
    {"children": [_state("w1"), _state("w2"), _state("w3")]},
    {"children": [_state("w1"), _state("w9")]},
    {"children": [_state("w1"), _state("w2")], "extra": 1},
    {"kids": []},
    _children_with(extra=1),
    _children_with(state="running"),
    _children_with(state="sleeping", status=None),
    _children_with(state="running", status="completed"),
    _children_with(status=None),
    _children_with(status="done"),
    _children_with(result="x" * 32769),
    _children_with(result="\u00e9" * 16385),
    _children_with(result=None),
    _children_with(truncated="no"),
    _children_with(terminal_reason="r" * 65),
    _children_with(terminal_reason=3),
    _children_with(guidance_received=-1),
    _children_with(guidance_received=257),
    _children_with(guidance_received=True),
    _children_with(guidance_received="2"),
])
def test_wait_rejects_every_malformed_shape(payload: dict[str, Any]) -> None:
    with pytest.raises(MCPError, match="helper batch response is malformed"):
        _call("wait", payload, child_work_ids=["w1", "w2"], timeout_ms=0)


def test_wait_carries_the_owner_messages_a_settled_helper_read_and_only_a_settled_one() -> None:
    payload = {"children": [_state("w1", guidance_received=2)]}

    states, _ = _call("wait", payload, child_work_ids=["w1"], timeout_ms=0)

    assert states[0].guidance_received == 2
    running = {"children": [_state(
        "w1", state="running", status=None, result="", guidance_received=1,
    )]}
    with pytest.raises(MCPError, match="helper batch response is malformed"):
        _call("wait", running, child_work_ids=["w1"], timeout_ms=0)


def test_wait_accepts_a_result_at_the_byte_limit() -> None:
    payload = {"children": [_state("w1", result="x" * 32768)]}

    states, _ = _call("wait", payload, child_work_ids=["w1"], timeout_ms=0)

    assert len(states[0].result) == 32768


@pytest.mark.parametrize("payload", [
    {"children": [{"child_work_id": "w1", "cancelled": True}]},
    {"children": [
        {"child_work_id": "w2", "cancelled": True}, {"child_work_id": "w1", "cancelled": True},
    ]},
    {"children": [
        {"child_work_id": "w1", "cancelled": "yes"}, {"child_work_id": "w2", "cancelled": True},
    ]},
    {"children": [
        {"child_work_id": "w1", "cancelled": True, "x": 1},
        {"child_work_id": "w2", "cancelled": True},
    ]},
])
def test_cancel_rejects_every_malformed_shape(payload: dict[str, Any]) -> None:
    with pytest.raises(MCPError, match="helper batch response is malformed"):
        _call("cancel", payload, child_work_ids=["w1", "w2"], reason="deadline_exceeded")


@pytest.mark.parametrize("envelope", [
    {"operation_id": "wrong"},
    {"status": "granted"},
    {"authority_revision": "forged"},
    {"schema_version": True},
    {"schema_version": 2},
])
def test_the_result_envelope_is_strict(envelope: dict[str, Any]) -> None:
    with pytest.raises(MCPError, match="helper batch response is malformed"):
        _call("spawn", _SPAWNED, envelope=envelope, **_SPAWN)


def test_a_rejected_result_raises_the_application_error() -> None:
    error = {"code": "CMP-SESSION-0042", "message": "no capacity"}

    with pytest.raises(MCPError) as caught:
        _call("spawn", None, envelope={"status": "rejected", "error": error}, **_SPAWN)

    assert caught.value.code == "CMP-SESSION-0042"
    assert "no capacity" in str(caught.value)


@pytest.mark.parametrize(("action", "fields"), [
    ("spawn", {**_SPAWN, "ordinal": 3, "count": 2}),
    ("spawn", {**_SPAWN, "count": 4}),
    ("spawn", {**_SPAWN, "task": ""}),
    ("spawn", {**_SPAWN, "extra": 1}),
    ("wait", {"child_work_ids": [], "timeout_ms": 0}),
    ("wait", {"child_work_ids": ["a", "b", "c", "d"], "timeout_ms": 0}),
    ("wait", {"child_work_ids": ["a"], "timeout_ms": 20001}),
    ("wait", {"child_work_ids": ["a"], "timeout_ms": -1}),
    ("wait", {"child_work_ids": ["a"], "timeout_ms": True}),
    ("cancel", {"child_work_ids": ["a"], "reason": "because"}),
    ("cancel", {"child_work_ids": ["a"]}),
    ("sleep", {"child_work_ids": ["a"]}),
])
def test_an_invalid_request_is_refused_before_anything_is_sent(
    action: str, fields: dict[str, Any],
) -> None:
    sent: list[dict[str, Any]] = []

    with pytest.raises(MCPError, match="helper batch request is invalid") as caught:
        request_helper_batch(
            request_id="req_1", session_id="sess_1", authority_revision="rev_1",
            operation_id="op_1", action=action, write_message=sent.append,
            response_reader_factory=lambda *_a, **_k: _Reader({}), **fields,
        )

    assert caught.value.code == CMP_TOOL_EXECUTION_FAILED
    assert sent == []


def test_a_missing_bridge_is_refused() -> None:
    with pytest.raises(MCPError, match="authority bridge is unavailable"):
        request_helper_batch(
            request_id="r", session_id="s", authority_revision="a", operation_id="o",
            action="spawn", write_message=None, response_reader_factory=None, **_SPAWN,
        )


class _Handle:
    cancelled = False


@pytest.mark.parametrize(("action", "fields", "seconds", "gets_handle"), [
    ("spawn", _SPAWN, 60.0, True),
    ("wait", {"child_work_ids": ["w1"], "timeout_ms": 0}, 10.0, True),
    ("wait", {"child_work_ids": ["w1"], "timeout_ms": 20000}, 30.0, True),
    ("wait", {"child_work_ids": ["w1"], "timeout_ms": 2500}, 12.5, True),
    ("cancel", {"child_work_ids": ["w1"], "reason": "parent_cancelled"}, 30.0, False),
])
def test_each_action_uses_its_own_timeout_and_only_a_cancel_ignores_the_handle(
    monkeypatch: pytest.MonkeyPatch, action: str, fields: dict[str, Any], seconds: float,
    gets_handle: bool,
) -> None:
    seen: dict[str, Any] = {}

    def exchange(**kwargs: Any) -> dict[str, Any]:
        seen.update(kwargs)
        raise helper_batch_admission.ReverseRpcError("timeout")

    monkeypatch.setattr(helper_batch_admission, "runtime_operation_exchange", exchange)
    handle = _Handle()

    with pytest.raises(MCPError, match="timed out") as caught:
        request_helper_batch(
            request_id="r", session_id="s", authority_revision="a", operation_id="o",
            action=action, write_message=lambda _m: None,
            response_reader_factory=lambda *_a, **_k: _Reader({}), cancel_handle=handle,
            **fields,
        )

    assert caught.value.retryable is True
    assert seen["timeout_seconds"] == seconds
    assert (seen["cancel_handle"] is handle) is gets_handle


@pytest.mark.parametrize(("stage", "text", "retryable"), [
    ("cancelled", "was cancelled", True),
    ("too_large", "is too large", False),
    ("bridge_unavailable", "did not complete", True),
])
def test_exchange_failures_map_to_tool_errors(
    monkeypatch: pytest.MonkeyPatch, stage: str, text: str, retryable: bool,
) -> None:
    def exchange(**_kwargs: Any) -> dict[str, Any]:
        raise helper_batch_admission.ReverseRpcError(stage)

    monkeypatch.setattr(helper_batch_admission, "runtime_operation_exchange", exchange)

    with pytest.raises(MCPError, match=text) as caught:
        request_helper_batch(
            request_id="r", session_id="s", authority_revision="a", operation_id="o",
            action="spawn", write_message=lambda _m: None,
            response_reader_factory=lambda *_a, **_k: _Reader({}), **_SPAWN,
        )

    assert caught.value.retryable is retryable


def test_a_serialization_failure_surfaces_its_cause(monkeypatch: pytest.MonkeyPatch) -> None:
    def exchange(**_kwargs: Any) -> dict[str, Any]:
        try:
            raise ValueError("bad payload")
        except ValueError as cause:
            raise helper_batch_admission.ReverseRpcError("not_serializable") from cause

    monkeypatch.setattr(helper_batch_admission, "runtime_operation_exchange", exchange)

    with pytest.raises(ValueError, match="bad payload"):
        request_helper_batch(
            request_id="r", session_id="s", authority_revision="a", operation_id="o",
            action="spawn", write_message=lambda _m: None,
            response_reader_factory=lambda *_a, **_k: _Reader({}), **_SPAWN,
        )


def test_spawn_sends_background_true_and_never_background_false() -> None:
    _, sent = _call("spawn", _SPAWNED, background=True, **_SPAWN)
    assert sent[0]["params"]["background"] is True

    _, plain = _call("spawn", _SPAWNED, **_SPAWN)
    assert "background" not in plain[0]["params"]
    with pytest.raises(MCPError, match="helper batch request is invalid"):
        _call("spawn", _SPAWNED, background=False, **_SPAWN)
    with pytest.raises(MCPError, match="helper batch request is invalid"):
        _call("spawn", _SPAWNED, background="yes", **_SPAWN)


def test_wait_parses_a_detached_helper_with_no_status() -> None:
    detached = _state("w2", state="detached", status=None, result="", terminal_reason=None)

    states, _ = _call(
        "wait", {"children": [_state("w1"), detached]}, child_work_ids=["w1", "w2"], timeout_ms=0,
    )

    assert states[1] == HelperState("w2", "detached", None, "", False, None)


@pytest.mark.parametrize("changes", [
    {"status": "completed"},
    {"result": "text"},
    {"truncated": True},
])
def test_wait_rejects_a_detached_helper_that_carries_an_outcome(changes: dict[str, Any]) -> None:
    child = _state("w1", state="detached", status=None, result="", terminal_reason=None)
    child.update(changes)

    with pytest.raises(MCPError, match="helper batch response is malformed"):
        _call("wait", {"children": [child]}, child_work_ids=["w1"], timeout_ms=0)


def test_spawn_carries_a_model_and_an_effort_only_when_given() -> None:
    _, sent = _call(
        "spawn", _SPAWNED, model="api-provider/acme/m-1.2:beta@x+y", effort="xhigh", **_SPAWN,
    )
    assert sent[0]["params"]["model"] == "api-provider/acme/m-1.2:beta@x+y"
    assert sent[0]["params"]["effort"] == "xhigh"

    _, plain = _call("spawn", _SPAWNED, **_SPAWN)
    assert "model" not in plain[0]["params"] and "effort" not in plain[0]["params"]
    _, provider_default = _call("spawn", _SPAWNED, effort="default", **_SPAWN)
    assert provider_default[0]["params"]["effort"] == "default"


@pytest.mark.parametrize("changes", [
    {"model": ""},
    {"model": "m" * 201},
    {"model": "has space"},
    {"model": "line\nbreak"},
    {"model": "semi;colon"},
    {"model": 5},
    {"model": None},
    {"effort": ""},
    {"effort": "DEFAULT"},
    {"effort": "MAX"},
    {"effort": "ultra"},
    {"effort": 3},
])
def test_a_bad_model_or_effort_is_refused_before_anything_is_sent(
    changes: dict[str, Any],
) -> None:
    sent: list[dict[str, Any]] = []

    with pytest.raises(MCPError, match="helper batch request is invalid"):
        request_helper_batch(
            request_id="r", session_id="s", authority_revision="a", operation_id="o",
            action="spawn", write_message=sent.append,
            response_reader_factory=lambda *_a, **_k: _Reader({}), **_SPAWN, **changes,
        )

    assert sent == []


def test_a_model_at_the_length_limit_is_accepted() -> None:
    _, sent = _call("spawn", _SPAWNED, model="m" * 200, **_SPAWN)

    assert len(sent[0]["params"]["model"]) == 200


def test_wait_reports_partial_only_for_a_completed_helper() -> None:
    payload = {"children": [_state("w1", partial=True), _state("w2")]}

    states, _ = _call("wait", payload, child_work_ids=["w1", "w2"], timeout_ms=0)

    assert [state.partial for state in states] == [True, False]


@pytest.mark.parametrize("changes", [
    {"status": "failed", "partial": True},
    {"status": "cancelled", "partial": True},
    {"state": "running", "status": None, "result": "", "partial": True},
    {"state": "detached", "status": None, "result": "", "partial": True},
    {"partial": "yes"},
    {"partial": 1},
    {"partial": None},
])
def test_wait_refuses_a_partial_that_is_not_a_boolean_or_not_completed(
    changes: dict[str, Any],
) -> None:
    with pytest.raises(MCPError, match="helper batch response is malformed"):
        _call("wait", {"children": [_state("w1", **changes)]}, child_work_ids=["w1"], timeout_ms=0)


def test_wait_refuses_a_child_without_the_partial_field() -> None:
    child = _state("w1")
    del child["partial"]

    with pytest.raises(MCPError, match="helper batch response is malformed"):
        _call("wait", {"children": [child]}, child_work_ids=["w1"], timeout_ms=0)


_FAILED = {"status": "failed", "result": ""}


@pytest.mark.parametrize(("code", "message"), [("CMP-AI-0005", "It stopped."), ("", "m" * 200)])
def test_wait_carries_why_a_failed_helper_stopped(code: str, message: str) -> None:
    payload = {"children": [
        _state("w1", failure={"code": code, "message": message}, **_FAILED),
        _state("w2", **_FAILED),
    ]}

    states, _ = _call("wait", payload, child_work_ids=["w1", "w2"], timeout_ms=0)

    assert [state.failure for state in states] == [HelperFailure(code, message), None]


@pytest.mark.parametrize("changes", [
    {"failure": "It stopped."},
    {"failure": []},
    {"failure": {}},
    {"failure": {"code": ""}},
    {"failure": {"code": "", "message": "m", "detail": "raw"}},
    {"failure": {"code": "", "message": ""}},
    {"failure": {"code": "", "message": "m" * 201}},
    {"failure": {"code": "", "message": 1}},
    {"failure": {"code": None, "message": "m"}},
    {"failure": {"code": "CMP-AI-5", "message": "m"}},
    {"failure": {"code": "cmp-ai-0005", "message": "m"}},
    {"failure": {"code": "CMP-AI-0005\n", "message": "m"}},
    {"status": "completed", "failure": {"code": "", "message": "m"}},
    {"status": "cancelled", "failure": {"code": "", "message": "m"}},
    {"state": "running", "status": None, "failure": {"code": "", "message": "m"}},
    {"state": "detached", "status": None, "failure": {"code": "", "message": "m"}},
])
def test_wait_refuses_a_malformed_failure(changes: dict[str, Any]) -> None:
    payload = {"children": [_state("w1", **{**_FAILED, **changes})]}

    with pytest.raises(MCPError, match="helper batch response is malformed"):
        _call("wait", payload, child_work_ids=["w1"], timeout_ms=0)


def test_wait_refuses_a_child_without_the_failure_field() -> None:
    child = _state("w1")
    del child["failure"]

    with pytest.raises(MCPError, match="helper batch response is malformed"):
        _call("wait", {"children": [child]}, child_work_ids=["w1"], timeout_ms=0)


_HELPER_SESSION = "sess_child_" + "ab" * 32


def test_spawn_carries_continue_from_only_when_given() -> None:
    _, sent = _call("spawn", _SPAWNED, continue_from=_HELPER_SESSION, **_SPAWN)
    assert sent[0]["params"]["continue_from"] == _HELPER_SESSION

    _, plain = _call("spawn", _SPAWNED, **_SPAWN)
    assert "continue_from" not in plain[0]["params"]


@pytest.mark.parametrize("fields", [
    {"continue_from": "sess_child_" + "AB" * 32},
    {"continue_from": "sess_child_" + "ab" * 31},
    {"continue_from": "sess_other_" + "ab" * 32},
    {"continue_from": _HELPER_SESSION + "\n"},
    {"continue_from": ""},
    {"continue_from": 5},
    {"continue_from": None},
    {"continue_from": _HELPER_SESSION, "model": "m-1"},
    {"continue_from": _HELPER_SESSION, "effort": "high"},
    {"continue_from": _HELPER_SESSION, "write": True},
    {"write": False},
    {"write": "yes"},
])
def test_a_bad_continue_from_is_refused_before_anything_is_sent(fields: dict[str, Any]) -> None:
    sent: list[dict[str, Any]] = []

    with pytest.raises(MCPError, match="helper batch request is invalid"):
        request_helper_batch(
            request_id="req_1", session_id="sess_1", authority_revision="rev_1",
            operation_id="op_1", action="spawn", write_message=sent.append,
            response_reader_factory=lambda *_a, **_k: _Reader({}), **_SPAWN, **fields,
        )

    assert sent == []


def test_a_refused_resume_reaches_the_caller_with_electron_s_own_message() -> None:
    message = "That helper cannot be resumed exactly because its settings changed."
    error = {"code": "CMP-TOOL-0042", "message": message}

    with pytest.raises(MCPError) as caught:
        _call(
            "spawn", None, envelope={"status": "rejected", "error": error},
            continue_from=_HELPER_SESSION, **_SPAWN,
        )

    assert caught.value.code == "CMP-TOOL-0042"
    assert message in str(caught.value)
