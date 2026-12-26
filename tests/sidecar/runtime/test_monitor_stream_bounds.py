from __future__ import annotations

import io
import os
import threading

import pytest

from sidecar.runtime import monitor_manager_streaming


def test_monitor_reader_stops_with_inherited_writer_still_open() -> None:
    from sidecar.runtime.pipe_stdin import GatedPipeReader, pipe_handle

    read_fd, write_fd = os.pipe()
    stop = threading.Event()
    with os.fdopen(read_fd, "rb", buffering=0) as stream, os.fdopen(write_fd, "wb") as writer:
        handle = pipe_handle(stream) if os.name == "nt" else stream.fileno()
        assert handle is not None
        reader = GatedPipeReader(stream, handle, stop=stop)
        writer.write(b"hello\npartial")
        writer.flush()
        assert reader.readline() == b"hello\n"
        thread = threading.Thread(target=reader.readline, daemon=True)
        thread.start()
        thread.join(timeout=0.1)
        assert thread.is_alive()
        stop.set()
        thread.join(timeout=1)
        assert not thread.is_alive()


def test_monitor_stream_reader_rejects_never_newline_output_at_limit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(monitor_manager_streaming, "_MAX_MONITOR_STREAM_LINE_UNITS", 32)

    with pytest.raises(RuntimeError, match="configured limit"):
        monitor_manager_streaming._read_monitor_line(io.BytesIO(b"x" * 33))

