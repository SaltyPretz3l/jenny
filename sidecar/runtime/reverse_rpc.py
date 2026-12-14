"""Shared reverse-RPC transport for sidecar -> Electron runtime.operation calls.

Centralizes monotonic RPC ID generation, reader cleanup, strict integer
``schema_version`` validation (rejecting ``bool``), uniform JSON-RPC error
envelope extraction, and bounded request/response exchanges across all
admission and checkpoint callers (Row 235 W2.4).
"""

from __future__ import annotations

import itertools
import json
import time
from contextlib import contextmanager
from typing import Any, Callable, Iterator, Mapping

from sidecar.protocol import API_VERSION, JSONRPC_VERSION, RUNTIME_OPERATION_METHOD
from sidecar.runtime.multiplexer import ApprovalResponseCancelledError

_RPC_IDS = itertools.count(30_000_000)
MAX_REVERSE_RPC_REQUEST_BYTES = 1024 * 1024
_MAX_REASON_CHARS = 200


class ReverseRpcError(Exception):
    """Typed failure stage from ``runtime_operation_exchange``."""

    def __init__(self, stage: str) -> None:
        super().__init__(stage)
        self.stage = stage


def next_reverse_rpc_id() -> int:
    """Return a process-unique monotonic integer id for a reverse-RPC request."""
    return next(_RPC_IDS)


@contextmanager
def closing_reader(reader: Callable[[float], dict[str, Any]]) -> Iterator[None]:
    """Always invoke ``reader.close()`` when leaving a reverse-RPC exchange."""
    try:
        yield
    finally:
        close = getattr(reader, "close", None)
        if callable(close):
            close()


def is_exact_schema_version(value: Any, expected: int = 1) -> bool:
    """Return True only when ``value`` is a non-bool int equal to ``expected``."""
    return type(value) is int and value == expected


def normalize_reason(value: Any, fallback: str, *, max_chars: int = _MAX_REASON_CHARS) -> str:
    """Coerce an untrusted reason string to a bounded fallback-safe token."""
    reason = value if isinstance(value, str) else ""
    return str(reason or fallback)[:max_chars]


def response_error_reason(
    response: Mapping[str, Any],
    fallback: str,
    *,
    max_chars: int = _MAX_REASON_CHARS,
) -> str | None:
    """Extract a bounded reason string from a JSON-RPC ``error`` envelope, if present."""
    error = response.get("error")
    if not isinstance(error, Mapping):
        return None
    data = error.get("data")
    if isinstance(data, Mapping):
        return normalize_reason(
            data.get("reason") or data.get("message") or error.get("message"),
            fallback,
            max_chars=max_chars,
        )
    return normalize_reason(error.get("message"), fallback, max_chars=max_chars)


def response_error_payload(response: Mapping[str, Any]) -> dict[str, Any] | None:
    """Extract a structured error payload from a JSON-RPC ``error`` envelope, if present."""
    error = response.get("error")
    if not isinstance(error, Mapping):
        return None
    data = error.get("data")
    if isinstance(data, Mapping):
        payload = dict(data)
        if "message" not in payload and isinstance(error.get("message"), str):
            payload["message"] = error["message"]
        return payload
    message = error.get("message")
    return {"message": message} if isinstance(message, str) and message else {}


def _await_rpc_response(
    reader: Callable[[float], dict[str, Any]],
    rpc_id: int,
    cancel_handle: Any,
    timeout_seconds: float,
) -> Mapping[str, Any]:
    deadline = time.monotonic() + timeout_seconds
    while True:
        if cancel_handle is not None and bool(getattr(cancel_handle, "cancelled", False)):
            raise ReverseRpcError("cancelled")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ReverseRpcError("timeout")
        try:
            response = reader(remaining)
        except (TimeoutError, ApprovalResponseCancelledError) as error:
            raise ReverseRpcError("incomplete") from error
        except Exception as error:
            raise ReverseRpcError("read_failed") from error
        if isinstance(response, Mapping) and response.get("id") == rpc_id:
            return response


def runtime_operation_exchange(  # noqa: PLR0913
    *,
    params: dict[str, Any],
    write_message: Callable[[dict[str, Any]], None] | None,
    response_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None,
    cancel_handle: Any = None,
    timeout_seconds: float = 30.0,
    max_request_bytes: int = MAX_REVERSE_RPC_REQUEST_BYTES,
    allow_nan: bool = True,
    check_cancel_before_send: bool = False,
) -> Mapping[str, Any]:
    """Send one ``runtime.operation`` JSON-RPC request and return the matching response."""
    if check_cancel_before_send and cancel_handle is not None and bool(
        getattr(cancel_handle, "cancelled", False)
    ):
        raise ReverseRpcError("cancelled")
    if not callable(write_message) or not callable(response_reader_factory):
        raise ReverseRpcError("bridge_unavailable")

    rpc_id = next_reverse_rpc_id()
    message = {
        "jsonrpc": JSONRPC_VERSION,
        "api_version": API_VERSION,
        "id": rpc_id,
        "method": RUNTIME_OPERATION_METHOD,
        "params": params,
    }
    try:
        encoded_size = len(
            json.dumps(
                message,
                ensure_ascii=False,
                allow_nan=allow_nan,
                separators=(",", ":"),
            ).encode("utf-8")
        )
    except (TypeError, ValueError, UnicodeEncodeError, OverflowError) as error:
        raise ReverseRpcError("not_serializable") from error
    if encoded_size > max_request_bytes:
        raise ReverseRpcError("too_large")

    try:
        reader = response_reader_factory(rpc_id, cancel_handle=cancel_handle)
    except Exception as error:
        raise ReverseRpcError("reader_unavailable") from error

    with closing_reader(reader):
        try:
            write_message(message)
        except Exception as error:
            raise ReverseRpcError("write_failed") from error
        return _await_rpc_response(reader, rpc_id, cancel_handle, timeout_seconds)


__all__ = [
    "MAX_REVERSE_RPC_REQUEST_BYTES",
    "ReverseRpcError",
    "closing_reader",
    "is_exact_schema_version",
    "next_reverse_rpc_id",
    "normalize_reason",
    "response_error_payload",
    "response_error_reason",
    "runtime_operation_exchange",
]
