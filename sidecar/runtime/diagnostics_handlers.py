"""Structured log formatter, context queue handler, and NDJSON rolling file handler."""

from __future__ import annotations

import json
import logging
import os
import re
import sys
import threading
from copy import copy
from datetime import UTC, datetime, timedelta
from logging.handlers import QueueHandler
from pathlib import Path
from time import monotonic
from typing import Any, Callable, TextIO

from sidecar.runtime import diagnostics as _diag
from sidecar.runtime.diagnostics_queue import DIRECT_WRITE, BoundedDiagnosticsQueue

_PRUNE_BYTE_INTERVAL = 1_048_576


class StructuredLogFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        context = {**_diag._CONTEXT.get(), **getattr(record, "diagnostics_context", {})}
        payload = {
            "ts": datetime.fromtimestamp(record.created, UTC).isoformat(),
            "level": record.levelname.upper(),
            "layer": getattr(record, "layer", "sidecar"),
            "component": getattr(record, "component", record.name),
            "event": getattr(record, "event", "sidecar.log"),
            "message": _diag._sanitize_text(record.getMessage(), limit=256),
            "trace_id": _diag._coerce_str(getattr(record, "trace_id", context.get("trace_id"))),
            "request_id": _diag._coerce_str(
                getattr(record, "request_id", context.get("request_id"))
            ),
            "session_id": _diag._coerce_str(
                getattr(record, "session_id", context.get("session_id"))
            ),
            "agent_id": _diag._coerce_str(getattr(record, "agent_id", context.get("agent_id"))),
            "tool_call_id": _diag._coerce_str(
                getattr(record, "tool_call_id", context.get("tool_call_id"))
            ),
            "approval_id": _diag._coerce_int(
                getattr(record, "approval_id", context.get("approval_id"))
            ),
            "rpc_id": _diag._coerce_int(getattr(record, "rpc_id", context.get("rpc_id"))),
            "status": _diag._coerce_status(getattr(record, "status", None)),
            "duration_ms": _diag._coerce_float(getattr(record, "duration_ms", None)),
            "data": _diag._safe_data(record),
            "redaction_mode": _diag._CAPTURE_MODE,
            "schema_version": _diag.SCHEMA_VERSION,
        }
        return json.dumps(payload, ensure_ascii=True, allow_nan=False)


class ContextQueueHandler(QueueHandler):
    def __init__(
        self,
        queue: BoundedDiagnosticsQueue,
        direct_sink: logging.Handler,
    ) -> None:
        super().__init__(queue)  # type: ignore[arg-type]
        self._diagnostics_queue = queue
        self._direct_sink = direct_sink

    def prepare(self, record: logging.LogRecord) -> logging.LogRecord:
        prepared = copy(record)
        prepared.diagnostics_context = dict(_diag._CONTEXT.get())
        if record.exc_info:
            exc_type = record.exc_info[0]
            exc_value = record.exc_info[1]
            prepared.diagnostics_exception = {
                "type": exc_type.__name__ if exc_type else "Exception",
                "message": str(exc_value) if exc_value else "unknown",
            }
        prepared.message = prepared.getMessage()
        prepared.msg = prepared.message
        prepared.args = None
        prepared.exc_info = None
        prepared.exc_text = None
        prepared.stack_info = None
        return prepared

    def enqueue(self, record: logging.LogRecord) -> None:
        admission = self._diagnostics_queue.enqueue(record)
        if admission != DIRECT_WRITE:
            return
        self._diagnostics_queue.record_external_drop(record)

    def handleError(self, record: logging.LogRecord) -> None:
        # QueueHandler.emit calls this for preparation/admission failures.
        # Never give stdlib the original diagnostic record for stderr output.
        self._diagnostics_queue.record_external_drop(record)


class NdjsonRollingFileHandler(logging.Handler):
    def __init__(self, path: Path, *, clock: Callable[[], float] = monotonic) -> None:
        super().__init__()
        self._path = path
        self._lock = threading.Lock()
        self._stream: TextIO | None = None
        self._formatter = StructuredLogFormatter()
        self._bytes_since_prune = 0
        self._rotation_retry_bytes = 0
        self._clock = clock
        self._last_rotation_failure: float | None = None
        self._failure_count = 0
        self._rotation_blocked_over_ceiling = False
        self._prune_failure_count = 0
        self._prune_failure_streak = 0
        self._closed = False

    @property
    def failure_count(self) -> int:
        """Accepted records that could not be persisted, including ceiling drops."""
        with self._lock:
            return self._failure_count

    @property
    def prune_failure_count(self) -> int:
        return self._prune_failure_count

    def emit(self, record: logging.LogRecord) -> None:
        try:
            line = f"{self._formatter.format(record)}\n"
            encoded = line.encode("utf-8")
            with self._lock:
                if self._closed:
                    # Reject, never lazily reopen: a straggler emit after close
                    # used to reopen the stream and leak the fd for good.
                    return
                self._path.parent.mkdir(parents=True, exist_ok=True)
                rotated = self._rotate_if_needed(len(encoded))
                if self._rotation_blocked_over_ceiling:
                    # Retention never trims the active segment, so a rotation
                    # blocked for good must not let it grow without bound.
                    self._failure_count += 1
                    return
                stream = self._ensure_stream()
                stream.write(line)
                stream.flush()
                self._bytes_since_prune += len(encoded)
                if rotated or self._bytes_since_prune >= _PRUNE_BYTE_INTERVAL:
                    self._attempt_prune_locked(context="rotation" if rotated else "size")
                    self._bytes_since_prune = 0
        except Exception:  # noqa: BLE001 - never expose a failed record via stderr.
            with self._lock:
                self._failure_count += 1

    def close(self) -> None:
        with self._lock:
            self._closed = True
            self._attempt_prune_locked(context="shutdown")
            if self._stream is not None:
                self._stream.close()
                self._stream = None
        super().close()

    def _ensure_stream(self) -> TextIO:
        if self._stream is None or self._stream.closed:
            self._stream = self._path.open("a", encoding="utf-8")
        return self._stream

    def _rotate_if_needed(self, incoming_bytes: int) -> bool:
        try:
            active = self._path.stat()
        except FileNotFoundError:
            active = None
        self._drop_stream_if_replaced(active)
        current_size = active.st_size if active is not None else 0
        self._rotation_blocked_over_ceiling = False
        if current_size + incoming_bytes <= _diag.SEGMENT_MAX_BYTES:
            return False
        retry_due = (
            self._last_rotation_failure is not None
            and self._clock() - self._last_rotation_failure >= _diag.ROTATION_RETRY_SECONDS
        )
        if self._rotation_retry_bytes > incoming_bytes and not retry_due:
            self._note_blocked_rotation(current_size + incoming_bytes)
            self._rotation_retry_bytes -= incoming_bytes
            return False
        if self._stream is not None:
            self._stream.close()
            self._stream = None
        # Claim the active segment before shifting anything. The main sidecar
        # and background workers share this file; on Windows another holder's
        # open handle makes the rename fail, and shifting first used to delete
        # one old segment and drop the record on every blocked attempt.
        # Retry after bounded growth or time, even if ceiling drops stop growth.
        staged = self._path.with_name(f"{self._path.name}.rotating-{os.getpid()}")
        try:
            self._path.rename(staged)
        except OSError:
            self._last_rotation_failure = self._clock()
            self._rotation_retry_bytes = _diag.ROTATION_RETRY_BYTES
            self._note_blocked_rotation(current_size + incoming_bytes)
            return False
        self._rotation_retry_bytes = 0
        self._last_rotation_failure = None
        for index in range(32, 1, -1):
            source = self._path.with_name(f"{self._path.name}.{index - 1}")
            target = self._path.with_name(f"{self._path.name}.{index}")
            if target.exists():
                target.unlink(missing_ok=True)
            if source.exists():
                source.rename(target)
        staged.rename(self._path.with_name(f"{self._path.name}.1"))
        return True

    def _note_blocked_rotation(self, projected_size: int) -> None:
        self._rotation_blocked_over_ceiling = (
            projected_size > _diag.SEGMENT_MAX_BYTES * _diag.BLOCKED_ROTATION_SEGMENT_MULTIPLE
        )

    def _drop_stream_if_replaced(self, active: os.stat_result | None) -> None:
        # Another process rotated the segment out from under this handle
        # (possible where renaming an open file succeeds): reopen, or every
        # later record lands in a rotated segment that is eventually deleted.
        if self._stream is None or self._stream.closed:
            return
        held = os.fstat(self._stream.fileno())
        if active is None or (active.st_dev, active.st_ino) != (held.st_dev, held.st_ino):
            self._stream.close()
            self._stream = None

    def _list_layer_files(self) -> list[Path]:
        if not self._path.parent.exists():
            return []
        indexed: list[tuple[int, Path]] = []
        prefix = f"{self._path.name}."
        for entry in self._path.parent.iterdir():
            if not entry.is_file():
                continue
            if entry.name == self._path.name:
                indexed.append((0, entry))
                continue
            if not entry.name.startswith(prefix):
                continue
            suffix = entry.name[len(prefix) :]
            if re.fullmatch(r"rotating-[0-9]+", suffix):
                # Stranded mid-rotation: sort as the oldest so caps trim it first.
                indexed.append((_diag._STAGED_SEGMENT_INDEX, entry))
                continue
            if not re.fullmatch(r"[0-9]+", suffix):
                continue
            indexed.append((int(suffix), entry))
        return [entry for _index, entry in sorted(indexed, key=lambda item: item[0])]

    def prune(self) -> None:
        with self._lock:
            self._attempt_prune_locked(context="explicit")
            self._bytes_since_prune = 0

    def _prune(self) -> None:
        self.prune()

    def _prune_locked(self) -> None:
        if not self._path.parent.exists():
            return
        cutoff = datetime.now(UTC) - timedelta(days=_diag.RETENTION_DAYS)
        files = self._list_layer_files()
        total_layer_bytes = 0
        for path in files:
            stat = path.stat()
            if path.name != self._path.name and datetime.fromtimestamp(stat.st_mtime, UTC) < cutoff:
                path.unlink(missing_ok=True)
                continue
            total_layer_bytes += stat.st_size
        if total_layer_bytes > _diag.PER_LAYER_CAP_BYTES:
            for path in reversed(self._list_layer_files()):
                if total_layer_bytes <= _diag.PER_LAYER_CAP_BYTES or path.name == self._path.name:
                    break
                size = path.stat().st_size
                path.unlink(missing_ok=True)
                total_layer_bytes -= size

        all_logs = sorted(
            [
                entry
                for entry in self._path.parent.iterdir()
                if entry.is_file()
                and (
                    entry.name.endswith(".log")
                    or _diag._NUMERIC_LOG_ROTATION_RE.search(entry.name) is not None
                )
            ],
            key=lambda candidate: candidate.stat().st_mtime,
        )
        total_global_bytes = sum(path.stat().st_size for path in all_logs)
        for path in all_logs:
            if total_global_bytes <= _diag.GLOBAL_CAP_BYTES:
                break
            if path.name.endswith(".log"):
                continue
            size = path.stat().st_size
            path.unlink(missing_ok=True)
            total_global_bytes -= size
            if total_global_bytes <= _diag.GLOBAL_PRUNE_TARGET_BYTES:
                break

    def _attempt_prune_locked(self, *, context: str) -> bool:
        try:
            self._prune_locked()
        except Exception as error:  # noqa: BLE001 - retention failure is degraded, not fatal.
            self._record_prune_failure_locked(error, context=context)
            return False
        if self._prune_failure_streak:
            self._write_prune_record_locked(
                event="sidecar.runtime.diagnostics_prune_recovered",
                level=logging.INFO,
                status="ok",
                data={
                    "failure_count": self._prune_failure_streak,
                    "failure_total": self._prune_failure_count,
                    "context": context,
                },
            )
            self._prune_failure_streak = 0
        return True

    def _record_prune_failure_locked(self, error: Exception, *, context: str) -> None:
        self._prune_failure_count += 1
        self._prune_failure_streak += 1
        if self._prune_failure_streak != 1:
            return
        self._write_prune_record_locked(
            event="sidecar.runtime.diagnostics_prune_failed",
            level=logging.WARNING,
            status="degraded",
            data={
                "failure_count": self._prune_failure_streak,
                "failure_total": self._prune_failure_count,
                "error_type": type(error).__name__,
                "context": context,
            },
        )

    def _write_prune_record_locked(
        self,
        *,
        event: str,
        level: int,
        status: str,
        data: dict[str, Any],
    ) -> None:
        record = logging.LogRecord(
            name="sidecar.runtime.diagnostics",
            level=level,
            pathname="",
            lineno=0,
            msg=(
                "Diagnostics log retention degraded"
                if level >= logging.WARNING
                else "Diagnostics log retention recovered"
            ),
            args=(),
            exc_info=None,
        )
        record.component = "runtime.diagnostics"
        record.event = event
        record.status = status
        record.data = data
        line = f"{self._formatter.format(record)}\n"
        try:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            stream = self._ensure_stream()
            stream.write(line)
            stream.flush()
        except Exception:  # noqa: BLE001 - count remains observable in memory.
            self._failure_count += 1
            try:
                sys.stderr.write(line)
                sys.stderr.flush()
            except Exception:  # noqa: BLE001 - no remaining safe sink exists.
                pass
