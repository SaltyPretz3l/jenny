"""Terminal error delivery helper under outbound transport backpressure (JB-071)."""

from __future__ import annotations

import logging
import time
from typing import Any

from sidecar.runtime.diagnostics import log_event
from sidecar.runtime.framing import encode_framed_body


def emit_soft_backpressure_warning_locked(
    writer: Any,
    encoded_size: int,
    next_size: int,
) -> None:
    """Emit the once-per-burst soft backpressure warning under writer._buffer_lock."""
    writer._soft_warning_active = True
    log_event(
        writer._logger,
        logging.WARNING,
        component="runtime.transport",
        event="sidecar.runtime.transport_backpressure_soft_warning",
        message="sidecar transport queue is nearing the high-water mark",
        status="warn",
        data={
            "buffered_bytes": next_size,
            "next_frame_bytes": encoded_size,
            "soft_water_mark_bytes": writer._soft_water_mark_bytes,
            "high_water_mark_bytes": writer._high_water_mark_bytes,
        },
        buffered_bytes=next_size,
        next_frame_bytes=encoded_size,
        soft_water_mark_bytes=writer._soft_water_mark_bytes,
        high_water_mark_bytes=writer._high_water_mark_bytes,
    )


def enqueue_terminal_error(
    writer: Any,
    frame_cls: Any,
    batch_cls: Any,
    message: dict[str, Any],
    *,
    wait_seconds: float = 5.0,
) -> None:
    """Wait briefly for space, then deliver a small terminal error response.

    Keeps the error frame behind already-queued turn data frames on the data
    queue. If the high-water mark still has no room after *wait_seconds* and
    the writer is alive, enqueues this single resolving frame anyway so
    Electron never hangs waiting on the chat.send request id.
    """
    frame = frame_cls(
        body=encode_framed_body(message),
        message=None if writer._write_frame_body is not None else message,
        lane="terminal",
    )
    encoded_size = frame.encoded_size
    deadline = time.monotonic() + max(float(wait_seconds), 0.0)
    over_budget = False
    with writer._buffer_lock:
        while (
            not writer._closed
            and writer._write_error is None
            and writer._buffered_bytes + encoded_size > writer._high_water_mark_bytes
        ):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                over_budget = True
                break
            writer._space_available.wait(timeout=remaining)
        if writer._write_error is not None:
            raise writer._write_error
        if writer._closed:
            raise EOFError("sidecar output writer closed")
        writer._buffered_bytes += encoded_size
        writer._buffered_frames += 1
        writer._lane_buffered_bytes["terminal"] += encoded_size
        writer._data_queue.put(batch_cls(frames=(frame,), encoded_size=encoded_size))
    if over_budget:
        writer._logger.warning(
            "Enqueued terminal error response above transport high-water mark",
            extra={
                "event": "sidecar.runtime.transport.terminal_error_over_budget",
                "next_frame_bytes": encoded_size,
                "high_water_mark_bytes": writer._high_water_mark_bytes,
            },
        )
