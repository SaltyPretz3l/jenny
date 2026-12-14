"""Regression tests for unified reverse-RPC admission & canonical JSON codecs (Row 235 W2.4)."""

from __future__ import annotations

import hashlib

import pytest

from sidecar.ai.engines.admitted import InferenceAdmissionRefused
from sidecar.ai.mcp.exceptions import MCPError
from sidecar.ai.utils.canonical_json import (
    CanonicalJsonError,
    decode_canonical_json,
    encode_canonical_json,
)
from sidecar.runtime.execution_context import execution_context_from_params
from sidecar.runtime.helper_worktree_admission import request_helper_worktree
from sidecar.runtime.inference_admission import _exchange as inference_exchange
from sidecar.runtime.operation_admission import RuntimeOperationRequest, admit_runtime_operation
from sidecar.runtime.reverse_rpc import (
    is_exact_schema_version,
    response_error_payload,
    response_error_reason,
)


def _make_reader(payload: dict) -> tuple[list[dict], object]:
    sent: list[dict] = []

    def write(msg: dict) -> None:
        sent.append(msg)

    def reader_factory(rpc_id: int, cancel_handle=None):
        def _read(_timeout: float) -> dict:
            return {"jsonrpc": "2.0", "id": rpc_id, **payload}

        return _read

    return sent, (write, reader_factory)


def _exec_ctx():
    ctx = execution_context_from_params(
        {
            "execution_context": {
                "schema_version": 1,
                "authority_revision": "auth_1",
                "project_id": "project_1",
                "root_path": None,
                "root_id": None,
                "root_revision": 0,
                "device_id": None,
                "inode": None,
                "tool_policy_snapshot": {"version": 3, "legacy_policies": {}},
                "knowledge_roots": [],
            }
        }
    )
    assert ctx is not None
    return ctx


def test_is_exact_schema_version_rejects_bool() -> None:
    assert is_exact_schema_version(1) is True
    assert is_exact_schema_version(True) is False
    assert is_exact_schema_version(False) is False
    assert is_exact_schema_version(2) is False
    assert is_exact_schema_version("1") is False


def test_inference_admission_rejects_boolean_schema_version() -> None:
    _, (write, reader_factory) = _make_reader(
        {"result": {"schema_version": True, "operation_id": "op_1", "status": "granted"}}
    )
    with pytest.raises(InferenceAdmissionRefused, match="inference_authority_response_malformed"):
        inference_exchange(
            params={"schema_version": 1, "operation_id": "op_1"},
            operation_id="op_1",
            expected_statuses=frozenset({"granted"}),
            write_message=write,
            response_reader_factory=reader_factory,
            cancel_handle=None,
            timeout_seconds=5.0,
        )


def test_operation_admission_rejects_boolean_schema_and_surfaces_error_message() -> None:
    _, (write, reader_factory) = _make_reader(
        {"result": {"schema_version": True, "operation_id": "op_1", "status": "granted"}}
    )
    with pytest.raises(MCPError, match="malformed"):
        admit_runtime_operation(
            RuntimeOperationRequest(
                request_id="req_1",
                session_id="sess_1",
                execution_context=_exec_ctx(),
                operation_id="op_1",
                tool_name="read_file",
                arguments={},
                write_message=write,
                response_reader_factory=reader_factory,
            )
        )

    _, (write_err, reader_err) = _make_reader(
        {"error": {"code": -32000, "message": "policy denied without data envelope"}}
    )
    with pytest.raises(MCPError, match="policy denied without data envelope"):
        admit_runtime_operation(
            RuntimeOperationRequest(
                request_id="req_1",
                session_id="sess_1",
                execution_context=_exec_ctx(),
                operation_id="op_2",
                tool_name="read_file",
                arguments={},
                write_message=write_err,
                response_reader_factory=reader_err,
            )
        )


def test_helper_worktree_admission_rejects_boolean_schema_and_surfaces_error_message() -> None:
    _, (write, reader_factory) = _make_reader(
        {
            "result": {
                "schema_version": True,
                "operation_id": "op_wt",
                "status": "granted",
                "helper_worktree": {"id": "wt_1", "kept": True},
            }
        }
    )
    with pytest.raises(MCPError, match="malformed"):
        request_helper_worktree(
            request_id="req_1",
            session_id="sess_1",
            authority_revision="auth_1",
            operation_id="op_wt",
            action="settle",
            helper_worktree_id="wt_1",
            keep=True,
            write_message=write,
            response_reader_factory=reader_factory,
        )

    _, (write_err, reader_err) = _make_reader(
        {"error": {"code": -32000, "message": "worktree bridge error"}}
    )
    with pytest.raises(MCPError, match="worktree bridge error"):
        request_helper_worktree(
            request_id="req_1",
            session_id="sess_1",
            authority_revision="auth_1",
            operation_id="op_wt_2",
            action="settle",
            helper_worktree_id="wt_1",
            keep=True,
            write_message=write_err,
            response_reader_factory=reader_err,
        )


def test_response_error_helpers_extract_uniform_fields() -> None:
    assert response_error_reason({"result": {}}, "fallback") is None
    assert response_error_reason({"error": {"data": {"reason": "denied"}}}, "fallback") == "denied"
    assert response_error_reason({"error": {"message": "bad"}}, "fallback") == "bad"
    assert response_error_payload({"error": {"message": "plain"}}) == {"message": "plain"}
    assert response_error_payload({"error": {"data": {"code": "CMP-X"}, "message": "msg"}}) == {
        "code": "CMP-X",
        "message": "msg",
    }


def test_canonical_json_rejects_duplicate_keys_and_noncanonical_bytes() -> None:
    dup = b'{"a":1,"a":2}'
    digest = hashlib.sha256(dup).hexdigest()
    with pytest.raises(CanonicalJsonError) as exc_info:
        decode_canonical_json(dup, sha256=digest)
    assert exc_info.value.code == "duplicate_key"

    good = encode_canonical_json({"b": 2, "a": 1})
    assert good == b'{"a":1,"b":2}'
    assert decode_canonical_json(good, sha256=hashlib.sha256(good).hexdigest()) == {"a": 1, "b": 2}


@pytest.mark.parametrize("digest", [None, 7, "", "A" * 64])
def test_canonical_json_fails_closed_on_a_missing_or_malformed_digest(digest: object) -> None:
    good = encode_canonical_json({"a": 1})
    with pytest.raises(CanonicalJsonError) as exc_info:
        decode_canonical_json(good, sha256=digest)
    assert exc_info.value.code == "invalid_bytes"


def test_canonical_json_without_a_digest_argument_skips_the_digest_check() -> None:
    good = encode_canonical_json({"a": 1})
    assert decode_canonical_json(good) == {"a": 1}
