"""Structured diagnostics logging for the sidecar runtime."""

from __future__ import annotations

import hashlib
import logging
import math
import re
import sys
from contextlib import contextmanager
from contextvars import ContextVar, Token
from dataclasses import dataclass
from itertools import islice
from pathlib import Path
from time import perf_counter
from typing import TYPE_CHECKING, Any, Iterator

from sidecar.ai.config import read_environment_value
from sidecar.runtime.diagnostics_queue import (
    BoundedDiagnosticsListener,
    BoundedDiagnosticsQueue,
)
from sidecar.runtime.diagnostics_stream import (
    DiagnosticsFanoutHandler,
    DiagnosticsStreamHandler,
)
from sidecar.runtime.exact_secret_redaction import redact_exact_secrets

if TYPE_CHECKING:
    from sidecar.runtime.diagnostics_handlers import (
        ContextQueueHandler,
        NdjsonRollingFileHandler,
    )

SCHEMA_VERSION = 1
SEGMENT_MAX_BYTES = 5 * 1024 * 1024
ROTATION_RETRY_BYTES = 256 * 1024
ROTATION_RETRY_SECONDS = 5.0
# While rotation is blocked the active segment may overrun up to this many
# segment sizes; past that, records are dropped until rotation succeeds.
BLOCKED_ROTATION_SEGMENT_MULTIPLE = 4
PER_LAYER_CAP_BYTES = 50 * 1024 * 1024
GLOBAL_CAP_BYTES = 200 * 1024 * 1024
GLOBAL_PRUNE_TARGET_BYTES = 150 * 1024 * 1024
RETENTION_DAYS = 14

_CAPTURE_MODE: str = "redacted"
_CONTEXT: ContextVar[dict[str, Any]] = ContextVar("sidecar_diagnostics_context", default={})
_STATE: "DiagnosticsState | None" = None
_STARTUP_AUDIT_TRUE_VALUES = {"1", "true", "yes", "on"}
_SENSITIVE_KEY_PARTS = {
    "authorization",
    "bearer",
    "cookie",
    "credential",
    "credentials",
    "dsn",
    "password",
    "passwd",
    "setcookie",
    "secret",
    "token",
}
_SENSITIVE_KEY_PAIRS = {
    ("access", "key"),
    ("api", "key"),
    # Dictation audio (speech.transcribe params): recorded speech, never logged.
    ("audio", "b64"),
    ("auth", "token"),
    ("private", "key"),
    ("session", "key"),
}
_SENSITIVE_COMPACT_KEYS = {
    "audiob64",
    "apikey",
    "api-key",
    "accesstoken",
    "refreshtoken",
    "clientsecret",
    "authtoken",
    "setcookie",
}
_SENSITIVE_ASSIGNMENT_KEY_PATTERN = (
    r"authorization|(?:[a-z0-9]+[_-])?api[_-]?key|access[_-]?token|refresh[_-]?token|"
    r"client[_-]?secret|auth[_-]?token|id[_-]?token|password|passwd|secret|token|cookie|set-cookie|dsn"
)
_SENSITIVE_ASSIGNMENT_RE = re.compile(
    rf"(?i)\b(?P<key>{_SENSITIVE_ASSIGNMENT_KEY_PATTERN})"
    r"(?P<sep>\s*[:=]\s*)"
    r"(?:\"[^\"]*\"|'[^']*'|[^,\s;&]+)"
)
_COOKIE_HEADER_RE = re.compile(
    r"(?im)\b(?P<key>set-cookie|cookie)(?P<sep>\s*:\s*)[^\r\n]*"
)
_AUTHORIZATION_HEADER_RE = re.compile(
    rf"(?im)\b(?P<key>authorization)(?P<sep>\s*:\s*)[^\r\n]+?"
    rf"(?=(?:\s+\b(?:{_SENSITIVE_ASSIGNMENT_KEY_PATTERN})\s*[:=])|\s+data:|\r?\n|$)"
)
_BEARER_RE = re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]+")
_DATA_URL_RE = re.compile(r"(?i)data:[^\s,;]+(?:;[^\s,;]+)*;base64,[A-Za-z0-9+/=]{16,}")
_SECRET_SHAPE_RE = re.compile(
    r"\b(?:sk-[A-Za-z0-9_-]{8,}|(?:sk|pk|tok|gh[pousr])_[A-Za-z0-9_-]{8,}|"
    r"github_pat_[A-Za-z0-9_]{20,}|xox[baprs][-_][A-Za-z0-9-]{10,}|"
    r"AKIA[0-9A-Z]{16}|hf_[A-Za-z0-9]{8,}|"
    r"eyJ[A-Za-z0-9_=-]+\.eyJ[A-Za-z0-9_=-]+\.[A-Za-z0-9_.+/=-]{8,})\b"
)
_CREDENTIAL_URL_RE = re.compile(
    r"(?i)\b(?:(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp)://[^\s'\"<>]+|"
    r"https?://[^:\s'\"<>/]+:[^@\s'\"<>/]+@[^\s'\"<>]+)"
)
# Hide space-bearing path tails conservatively; stop before diagnostic fields.
_PATH_BODY = (
    r"[^\r\n\t'\"`<>|]+?(?=  |\s+[\w-]+[:=]|"
    r"\s+(?:is|was|does|failed|exited)\b|$|['\"`<>|\r\n\t])"
)
_PRIVATE_PATH_RE = re.compile(
    r"(?:\b[A-Za-z]:[\\/]|\\\\[A-Za-z0-9._$-]+\\|"
    r"(?<![^\s(\"':=,])/+(?:Users|home|var|tmp|etc|opt|srv|root|private|workspace|mnt|Volumes)/)"
    + _PATH_BODY
)
# Numbered segments plus a segment staged mid-rotation (``.rotating-<pid>``),
# which a crash or a failed shift can strand; retention must still see it.
_NUMERIC_LOG_ROTATION_RE = re.compile(r"\.log\.(?:rotating-)?[0-9]+\Z")
_STAGED_SEGMENT_INDEX = 1_000_000


def _redact_key_value(match: re.Match[str]) -> str:
    return f"{match.group('key')}{match.group('sep')}[redacted]"


def _sanitize_text(value: str, *, limit: int = 512) -> str:
    sanitized = _PRIVATE_PATH_RE.sub("[redacted:path]", redact_exact_secrets(value))
    sanitized = _CREDENTIAL_URL_RE.sub("[redacted:dsn]", sanitized)
    sanitized = _DATA_URL_RE.sub("data:[redacted]", sanitized)
    sanitized = _COOKIE_HEADER_RE.sub(_redact_key_value, sanitized)
    sanitized = _AUTHORIZATION_HEADER_RE.sub(_redact_key_value, sanitized)
    sanitized = _BEARER_RE.sub("bearer [redacted]", sanitized)
    sanitized = _SENSITIVE_ASSIGNMENT_RE.sub(_redact_key_value, sanitized)
    sanitized = _SECRET_SHAPE_RE.sub("[redacted]", sanitized)
    normalized = " ".join(sanitized.split())
    if len(normalized) <= limit:
        return normalized
    return f"{normalized[: max(0, limit - 3)]}..."


def _hash_text(value: str) -> str:
    # surrogatepass: JSON can carry lone surrogates; hashing must never raise into a tool reply.
    return hashlib.sha256(value.encode("utf-8", "surrogatepass")).hexdigest()[:16]


def _is_sensitive_key(key: Any) -> bool:
    raw = str(key or "").strip().lower()
    if not raw:
        return False
    compact = re.sub(r"[^a-z0-9]+", "", raw)
    if (
        compact in _SENSITIVE_COMPACT_KEYS
        or compact in {"contentpreview", "email"}
        or compact.endswith(("token", "secret", "password", "dsn", "email", "credential"))
    ):
        return True
    parts = [part for part in re.split(r"[^a-z0-9]+", raw) if part]
    if any(part in _SENSITIVE_KEY_PARTS for part in parts):
        return True
    return any(pair in _SENSITIVE_KEY_PAIRS for pair in zip(parts, parts[1:], strict=False))


_MEASUREMENT_UNITS = {"ms", "count", "chars", "bytes"}


def _is_numeric_measurement(key: str | None, value: Any) -> bool:
    # time_to_first_token_ms or token_count name a measurement, not a credential; only a
    # number under a unit-suffixed key passes, so a secret string there is still redacted.
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    parts = [part for part in re.split(r"[^a-z0-9]+", str(key or "").lower()) if part]
    return bool(parts) and parts[-1] in _MEASUREMENT_UNITS


def _sanitize_value(value: Any, *, key: str | None = None, depth: int = 0) -> Any:
    if _is_sensitive_key(key) and not _is_numeric_measurement(key, value):
        return "[redacted]"
    if value is None or isinstance(value, (int, bool)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, str):
        return _sanitize_text(value, limit=256)
    if isinstance(value, dict):
        if depth >= 3:
            return {
                "keys": [str(entry_key) for entry_key in islice(value.keys(), 12)],
                "key_count": len(value),
            }
        return {
            str(entry_key): _sanitize_value(
                entry,
                key=str(entry_key),
                depth=depth + 1,
            )
            for entry_key, entry in islice(value.items(), 20)
            if str(entry_key).strip()
        }
    if isinstance(value, (list, tuple, set)):
        if depth >= 3:
            return {"item_count": len(value)}
        return [_sanitize_value(entry, depth=depth + 1) for entry in islice(value, 8)]
    if isinstance(value, BaseException):
        return {"type": value.__class__.__name__, "message": _sanitize_text(str(value), limit=256)}
    return _sanitize_text(str(value), limit=128)


def sanitize_diagnostic_text(value: str, *, limit: int = 512) -> str:
    """Return terminal-safe text for logs and JSON-RPC error surfaces."""
    return _sanitize_text(value, limit=limit)


def sanitize_diagnostic_value(value: Any) -> Any:
    """Return a recursively redacted JSON-ish value for terminal error payloads."""
    return _sanitize_value(value)


def _safe_data(record: logging.LogRecord) -> dict[str, Any]:
    raw_data = getattr(record, "data", {})
    data = _sanitize_value(raw_data)
    if not isinstance(data, dict):
        data = {"value": data}
    exception_snapshot = getattr(record, "diagnostics_exception", None)
    if isinstance(exception_snapshot, dict):
        exc_type = exception_snapshot.get("type")
        exc_value = exception_snapshot.get("message")
        data["error_type"] = exc_type if isinstance(exc_type, str) else "Exception"
        data["error_message"] = (
            _sanitize_text(exc_value, limit=256) if isinstance(exc_value, str) else "unknown"
        )
    elif record.exc_info:
        exc_type = record.exc_info[0]
        exc_value = record.exc_info[1]
        data["error_type"] = exc_type.__name__ if exc_type else "Exception"
        data["error_message"] = (
            _sanitize_text(str(exc_value), limit=256) if exc_value else "unknown"
        )
    return data


# Mirrors Electron ingress (renderer/shared/log-contract-utils.js): an identifier or status
# that is not a plain token, or that the secret redactor would change, never reaches a sink.
_IDENTIFIER_RE = re.compile(r"[A-Za-z0-9._:/@-]{1,160}")
_STATUS_RE = re.compile(r"[a-z][a-z0-9_]{0,39}")


def _plain_token(value: str, pattern: re.Pattern[str]) -> bool:
    return pattern.fullmatch(value) is not None and _sanitize_text(value, limit=256) == value


def _coerce_status(value: Any) -> str | None:
    if not isinstance(value, str) or not value.strip():
        return None
    status = value.strip()
    return status if _plain_token(status, _STATUS_RE) else "unknown"


def _coerce_str(value: Any) -> str | None:
    if isinstance(value, str) and value.strip():
        identifier = value.strip()
        return identifier if _plain_token(identifier, _IDENTIFIER_RE) else None
    return None


def _coerce_int(value: Any) -> int | None:
    if isinstance(value, int):
        return value
    return None


def _coerce_float(value: Any) -> float | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        candidate = float(value)
        return candidate if math.isfinite(candidate) else None
    return None


@dataclass
class DiagnosticsState:
    queue_handler: ContextQueueHandler
    listener: BoundedDiagnosticsListener
    file_handler: NdjsonRollingFileHandler
    sink_handler: logging.Handler


_LAZY_HANDLER_EXPORTS = frozenset(
    {"ContextQueueHandler", "NdjsonRollingFileHandler", "StructuredLogFormatter"}
)


def __getattr__(name: str) -> Any:
    if name in _LAZY_HANDLER_EXPORTS:
        from sidecar.runtime import diagnostics_handlers

        return getattr(diagnostics_handlers, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def _coerce_log_level(value: Any) -> int:
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        normalized = value.strip().lower()
        if normalized == "debug":
            return logging.DEBUG
        if normalized == "info":
            return logging.INFO
        if normalized in {"warn", "warning"}:
            return logging.WARNING
        if normalized == "error":
            return logging.ERROR
    return logging.INFO


def _runtime_preference(raw_config: Any, key: str, default: str) -> str:
    if isinstance(raw_config, dict):
        value = raw_config.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip().lower()
    return default


def resolve_sidecar_log_dir() -> Path:
    """Folder for the sidecar's own log files.

    Electron points this at the profile with JENNY_SIDECAR_LOG_DIR. Only an
    absolute path of an existing folder counts; anything else (and a sidecar
    started with no Electron) keeps the home-folder location. Never creates it.
    """
    override = read_environment_value("JENNY_SIDECAR_LOG_DIR")
    if override:
        candidate = Path(override)
        if candidate.is_absolute() and candidate.is_dir():
            return candidate
    return Path.home() / ".companion" / "logs"


def configure_sidecar_logging(
    path: Path,
    *,
    log_level: str = "info",
    capture_mode: str = "redacted",
    mirror_to_stderr: bool = False,
) -> None:
    global _STATE, _CAPTURE_MODE
    from sidecar.runtime.diagnostics_handlers import (
        ContextQueueHandler,
        NdjsonRollingFileHandler,
        StructuredLogFormatter,
    )

    if _STATE is not None:
        shutdown_sidecar_logging()
    _CAPTURE_MODE = "sanitized_snippets" if capture_mode == "sanitized_snippets" else "redacted"
    file_handler = NdjsonRollingFileHandler(path)
    file_handler.prune()
    sink_handler: logging.Handler = file_handler
    if mirror_to_stderr:
        sink_handler = DiagnosticsFanoutHandler(
            file_handler,
            DiagnosticsStreamHandler(StructuredLogFormatter()),
        )
    queue = BoundedDiagnosticsQueue()
    queue_handler = ContextQueueHandler(queue, sink_handler)
    listener = BoundedDiagnosticsListener(queue, sink_handler)
    root = logging.getLogger()
    root.handlers.clear()
    root.addHandler(queue_handler)
    root.setLevel(_coerce_log_level(log_level))
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)
    listener.start()
    _STATE = DiagnosticsState(
        queue_handler=queue_handler,
        listener=listener,
        file_handler=file_handler,
        sink_handler=sink_handler,
    )


def shutdown_sidecar_logging(
    *,
    timeout_seconds: float = 2.0,
    shutdown_started_at: float | None = None,
    shutdown_deadline: float | None = None,
    shutdown_confirmed: bool = True,
) -> dict[str, int | bool | float]:
    global _STATE
    if _STATE is None:
        return {"drained": True, "timed_out": False, "discarded": 0, "duration_ms": 0.0}
    state = _STATE
    _STATE = None
    flush_started_at = perf_counter()
    root = logging.getLogger()
    root.removeHandler(state.queue_handler)
    drain_result = state.listener.stop(timeout_seconds=max(float(timeout_seconds), 0.0))
    duration_ms = max((perf_counter() - flush_started_at) * 1000.0, 0.0)
    drain_timed_out = drain_result.get("drained") is not True

    def emit_final_stage(stage: str, status: str, stage_duration_ms: float) -> None:
        if drain_timed_out:
            # The live listener still owns the sink; contend with neither its
            # writes nor its disposal — report the stage on stderr, bounded.
            sys.stderr.write(
                f"sidecar shutdown stage {stage}: {status} "
                f"({stage_duration_ms:.0f}ms; diagnostics drain timed out)\n"
            )
            return
        now = perf_counter()
        remaining_budget_ms = (
            max((shutdown_deadline - now) * 1000.0, 0.0)
            if shutdown_deadline is not None
            else 0.0
        )
        record = logging.getLogger(__name__).makeRecord(
            __name__,
            logging.INFO if status == "ok" else logging.WARNING,
            __file__,
            0,
            "sidecar shutdown stage completed",
            (),
            None,
            extra={
                "layer": "sidecar",
                "component": "runtime.shutdown",
                "event": "sidecar.runtime.shutdown_stage",
                "status": status,
                "duration_ms": stage_duration_ms,
                "data": {
                    "stage": stage,
                    "remaining_budget_ms": remaining_budget_ms,
                    "forced": False,
                    "confirmed": status == "ok",
                    "discarded_count": min(
                        max(int(drain_result.get("discarded", 0)), 0), 100_000
                    ),
                },
            },
        )
        state.sink_handler.handle(record)

    if shutdown_started_at is not None:
        emit_final_stage(
            "diagnostics_flush",
            "ok" if drain_result.get("drained") is True else "timeout",
            duration_ms,
        )
        emit_final_stage(
            "total",
            (
                "ok"
                if shutdown_confirmed and drain_result.get("drained") is True
                else "bounded"
            ),
            max((perf_counter() - shutdown_started_at) * 1000.0, 0.0),
        )
    # Single-owner disposal: while the listener is still draining it owns the
    # sink, so its exit path closes the handler (post-close emits are rejected,
    # never lazily reopened — that reopen leaked the fd across reconfigures).
    # When the listener has already exited, or refuses the transfer, close here.
    if not (
        drain_timed_out and state.listener.transfer_sink_close(state.file_handler.close)
    ):
        state.file_handler.close()
    return {**drain_result, "duration_ms": duration_ms}


def apply_logging_preferences(raw_config: Any) -> None:
    global _CAPTURE_MODE
    log_level = _runtime_preference(raw_config, "diagnostics_log_level", "info")
    capture_mode = _runtime_preference(raw_config, "diagnostics_capture_mode", "redacted")
    _CAPTURE_MODE = "sanitized_snippets" if capture_mode == "sanitized_snippets" else "redacted"
    logging.getLogger().setLevel(_coerce_log_level(log_level))


def correlation_from_params(params: Any) -> dict[str, Any]:
    if not isinstance(params, dict):
        return {}
    return {
        "trace_id": _coerce_str(params.get("trace_id")),
        "request_id": _coerce_str(params.get("request_id")),
        "session_id": _coerce_str(params.get("session_id")),
        "agent_id": _coerce_str(params.get("agent_id")),
    }


@contextmanager
def diagnostics_context(**context: Any) -> Iterator[None]:
    merged = {
        **_CONTEXT.get(),
        **{key: value for key, value in context.items() if value is not None},
    }
    token: Token[dict[str, Any]] = _CONTEXT.set(merged)
    try:
        yield
    finally:
        _CONTEXT.reset(token)


def log_event(
    logger: logging.Logger,
    level: int,
    *,
    component: str,
    event: str,
    message: str,
    status: str | None = None,
    duration_ms: float | None = None,
    data: dict[str, Any] | None = None,
    **context: Any,
) -> None:
    logger.log(
        level,
        message,
        extra={
            "layer": "sidecar",
            "component": component,
            "event": event,
            "status": status,
            "duration_ms": duration_ms,
            "data": data or {},
            **context,
        },
    )


def emit_startup_audit_mark(
    logger: logging.Logger,
    mark: str,
    *,
    status: str | None = "ok",
    duration_ms: float | None = None,
    data: dict[str, Any] | None = None,
    **context: Any,
) -> None:
    if read_environment_value("JENNY_COLD_START_AUDIT").lower() not in _STARTUP_AUDIT_TRUE_VALUES:
        return
    normalized_mark = str(mark or "").strip()
    if not normalized_mark:
        return
    payload = {
        "audit_run_id": read_environment_value("JENNY_COLD_START_AUDIT_RUN_ID"),
        "mark": normalized_mark,
        "perf_counter_ms": round(perf_counter() * 1000, 3),
    }
    if data:
        payload.update(data)
    log_event(
        logger,
        logging.INFO,
        component="startup.audit",
        event="startup.audit.mark",
        message=f"Startup audit mark: {normalized_mark}",
        status=status,
        duration_ms=duration_ms,
        data=payload,
        **context,
    )


def _tool_argument_projection(arguments: dict[str, Any] | None) -> dict[str, Any]:
    projection: dict[str, Any] = {}
    # Match the formatter's mapping bound; never traverse nested arguments.
    for key, value in islice((arguments or {}).items(), 20):
        safe_key = _sanitize_text(str(key), limit=64)
        if not safe_key or _is_sensitive_key(key):
            continue
        if isinstance(value, str):
            metadata = {"type": "string", "size": len(value), "hash": _hash_text(value)}
        elif isinstance(value, (dict, list)):
            metadata = {
                "type": "object" if isinstance(value, dict) else "array", "size": len(value)
            }
        elif value is None:
            metadata = {"type": "null"}
        elif isinstance(value, bool):
            metadata = {"type": "boolean"}
        elif isinstance(value, (int, float)):
            metadata = {"type": "number"}
        else:
            # Non-JSON inputs carry no content or user-defined type names.
            metadata = {"type": "unknown"}
        projection[safe_key] = metadata
    return projection


def log_tool_execution(
    logger: logging.Logger,
    *,
    tool_name: str,
    arguments: dict[str, Any] | None = None,
    duration_ms: float | None = None,
    result_size: int | None = None,
    tool_output: str | None = None,
    success: bool = True,
    error_code: str | None = None,
    cancelled: bool = False,
    level: int | None = None,
) -> None:
    """Log a structured tool execution trace event."""
    if level is None:
        if not success and error_code:
            level = logging.ERROR
        elif not success:
            level = logging.WARNING
        else:
            level = logging.DEBUG

    if not logger.isEnabledFor(level):
        return

    data: dict[str, Any] = {
        "tool_name": tool_name,
        "arguments": _tool_argument_projection(arguments),
        "success": success,
        "cancelled": cancelled,
    }
    if duration_ms is not None:
        data["duration_ms"] = duration_ms
    if result_size is not None:
        data["result_size"] = result_size
    if error_code:
        data["error_code"] = error_code
    if tool_output:
        # Three 160-character snippet fields total at most 480, below the 512-char cap.
        for key, value in build_redacted_snippet_data(tool_output=tool_output).items():
            data.setdefault(key, value)

    status = "cancelled" if cancelled else ("success" if success else "failure")

    log_event(
        logger,
        level,
        component="ai.tools",
        event="ai.tools.execution",
        message=f"Tool execution: {tool_name}",
        status=status,
        duration_ms=duration_ms,
        data=data,
    )


def build_redacted_snippet_data(
    *, prompt: str | None = None, response: str | None = None, tool_output: str | None = None
) -> dict[str, Any]:
    data: dict[str, Any] = {}
    if prompt:
        data["prompt_chars"] = len(prompt)
        data["prompt_hash"] = _hash_text(prompt)
    if response:
        data["response_chars"] = len(response)
        data["response_hash"] = _hash_text(response)
    if tool_output:
        data["tool_output_chars"] = len(tool_output)
        data["tool_output_hash"] = _hash_text(tool_output)
    if _CAPTURE_MODE == "sanitized_snippets":
        snippets: dict[str, str] = {}
        for key, value in (
            ("prompt_snippet", prompt),
            ("response_snippet", response),
            ("tool_output_snippet", tool_output),
        ):
            if not value:
                continue
            snippets[key] = _sanitize_text(value, limit=160)
        if snippets:
            data.update(snippets)
    return data
