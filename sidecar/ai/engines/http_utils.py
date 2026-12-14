"""Shared HTTP response, cancellation, and bounded SSE helpers for engines."""

from __future__ import annotations

import json
import socket
from collections.abc import Callable, Iterator
from typing import Any, Dict, Optional

from sidecar.runtime.bounded_io import (
    BoundedIOError,
    iter_bounded_byte_lines,
    read_bounded_bytes,
)

MAX_JSON_RESPONSE_BYTES = 16 * 1024 * 1024
MAX_PROVIDER_STREAM_LINE_BYTES = 1024 * 1024
MAX_PROVIDER_STREAM_TOTAL_BYTES = 32 * 1024 * 1024


def raise_if_cancelled(
    cancel_handle: Any,
    *,
    make_error: Callable[[], BaseException] | None = None,
    message: str | None = None,
) -> None:
    if cancel_handle is None:
        return
    raise_method = getattr(cancel_handle, "raise_if_cancelled", None)
    if callable(raise_method):
        raise_method()
        return
    if getattr(cancel_handle, "cancelled", False):
        if make_error is not None:
            raise make_error()
        if message is not None:
            from sidecar.runtime.chat_models import TerminalChatStateError
            from sidecar.runtime.turn_state import TURN_STATE_CANCELLED

            raise TerminalChatStateError(status=TURN_STATE_CANCELLED, message=message)


def register_cancel_callback(
    cancel_handle: Any,
    on_cancel: Callable[[], None],
) -> Callable[[], None]:
    register = getattr(cancel_handle, "register_cancel_callback", None)
    if not callable(register):
        return lambda: None

    def invoke_on_cancel(_reason: str) -> None:
        on_cancel()

    unregister = register(invoke_on_cancel)
    return unregister if callable(unregister) else lambda: None


def force_close_socket(sock: Any) -> None:
    """Close a socket's OS handle so a thread blocked in recv on it returns.

    shutdown wakes the blocked read on POSIX; on Windows only closing the
    handle does, and ``socket.close()`` is deferred while a makefile reader
    still references the socket, so the raw handle is detached and closed.
    """
    if sock is None:
        return
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass
    try:
        socket.close(sock.detach())
    except OSError:
        pass


def register_response_cancel_callback(
    cancel_handle: Any,
    response: Any,
) -> Callable[[], None]:
    """Close an HTTP response (and any urllib socket underneath it) on cancel."""

    def close_response() -> None:
        # response.close() alone waits for the buffer lock that a reader
        # blocked in read1() holds until its socket read times out. Closing
        # the socket first makes that read fail and release the lock.
        raw = getattr(getattr(response, "fp", None), "raw", None)
        force_close_socket(getattr(raw, "_sock", None))
        close = getattr(response, "close", None)
        if callable(close):
            close()

    return register_cancel_callback(cancel_handle, close_response)


def iter_response_byte_chunks(response: Any) -> Any:
    """Yield response body bytes in arrival-sized chunks without buffering bursts.

    Uses ``iter_bytes`` when the server compressed the response anyway (so
    ``iter_raw`` would not yield raw compressed gibberish as empty SSE),
    otherwise ``iter_raw(chunk_size=None)``, falling back to ``iter_lines()``
    for lightweight test doubles.
    """
    headers = getattr(response, "headers", None)
    get_header = getattr(headers, "get", None)
    encoding = str(get_header("content-encoding") or "") if callable(get_header) else ""
    iter_bytes = getattr(response, "iter_bytes", None)
    if encoding.strip().lower() not in ("", "identity") and callable(iter_bytes):
        return iter_bytes(chunk_size=None)
    iter_raw = getattr(response, "iter_raw", None)
    if callable(iter_raw):
        return iter_raw(chunk_size=None)
    return (
        f"{line}\n".encode("utf-8", errors="replace")
        for line in response.iter_lines()
    )


def iter_bounded_sse_lines(
    response: Any,
    *,
    max_line_bytes: int = MAX_PROVIDER_STREAM_LINE_BYTES,
    max_total_bytes: int = MAX_PROVIDER_STREAM_TOTAL_BYTES,
    rstrip_chars: str = "\r\n",
    on_bounded_error: Callable[[], None] | None = None,
) -> Iterator[str]:
    """Iterate UTF-8 SSE lines from an HTTP response under strict byte bounds."""
    chunks = iter_response_byte_chunks(response)
    try:
        for raw_line in iter_bounded_byte_lines(
            chunks,
            max_line_bytes=max_line_bytes,
            max_total_bytes=max_total_bytes,
        ):
            yield raw_line.decode("utf-8", errors="replace").rstrip(rstrip_chars)
    except BoundedIOError:
        if on_bounded_error is not None:
            on_bounded_error()
        raise
    finally:
        close = getattr(chunks, "close", None)
        if callable(close):
            close()


def iter_cancel_aware_sse_lines(  # noqa: PLR0913 - shared SSE transport contract.
    response: Any,
    cancel_handle: Any,
    *,
    check_cancel: Callable[[Any], None] | None = None,
    register_close: bool = True,
    max_line_bytes: int = MAX_PROVIDER_STREAM_LINE_BYTES,
    max_total_bytes: int = MAX_PROVIDER_STREAM_TOTAL_BYTES,
    rstrip_chars: str = "\r\n",
    on_bounded_error: Callable[[], None] | None = None,
) -> Iterator[str]:
    """Iterate bounded SSE lines with cancellation checks before, during, and after."""
    cancel_check = check_cancel or raise_if_cancelled
    unregister_cancel = (
        register_response_cancel_callback(cancel_handle, response)
        if register_close
        else (lambda: None)
    )
    try:
        cancel_check(cancel_handle)
        for line in iter_bounded_sse_lines(
            response,
            max_line_bytes=max_line_bytes,
            max_total_bytes=max_total_bytes,
            rstrip_chars=rstrip_chars,
            on_bounded_error=on_bounded_error,
        ):
            cancel_check(cancel_handle)
            yield line
        cancel_check(cancel_handle)
    finally:
        unregister_cancel()


def decode_bytes(raw: bytes, charset: Optional[str] = None) -> str:
    """Decode HTTP payload bytes with charset fallback to UTF-8."""
    encoding = charset if isinstance(charset, str) else "utf-8"
    encoding = encoding.strip() or "utf-8"
    try:
        return raw.decode(encoding)
    except (LookupError, UnicodeDecodeError, TypeError):
        return raw.decode("utf-8", errors="replace")


def read_json_response(resp: Any) -> Dict:
    """Read and parse JSON from a urllib response with charset support."""
    headers = getattr(resp, "headers", None)

    content_length = (
        str(headers.get("content-length", "") or "").strip()
        if headers is not None
        else ""
    )
    if content_length:
        try:
            declared_length = int(content_length)
        except ValueError:
            declared_length = -1
        if declared_length > MAX_JSON_RESPONSE_BYTES:
            raise BoundedIOError("JSON response exceeds declared byte limit")
    raw = read_bounded_bytes(resp, max_bytes=MAX_JSON_RESPONSE_BYTES)

    charset = None
    if headers is not None:
        get_charset = getattr(headers, "get_content_charset", None)
        if callable(get_charset):
            try:
                charset = get_charset()
            except Exception:  # noqa: BLE001  # boundary
                charset = None

    text = decode_bytes(raw, charset=charset)
    return json.loads(text)
