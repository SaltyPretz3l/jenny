"""Launch seam for the dataset worker (row 238).

Starts ``worker.py`` in the managed Python runtime under the ``python_execute``
process limits (Job Object or rlimits, deadline, cancellation) and turns its
result or its death into a typed failure.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

from sidecar.ai.error_codes import (
    CMP_TOOL_COMMAND_ABORTED,
    CMP_TOOL_DATASET_QUERY_FAILED,
    CMP_TOOL_DATASET_REFUSED,
    CMP_TOOL_DATASET_UNAVAILABLE,
)
from sidecar.ai.tools.builtins import cancellation
from sidecar.ai.tools.builtins.dataset import limits
from sidecar.ai.tools.builtins.python_runtime.interpreter import (
    _clamped_int_config_value,
    configured_bootstrap_budget_seconds,
    ensure_runtime_venv,
)
from sidecar.ai.tools.builtins.python_runtime.sandbox import (
    SandboxExecutionCancelled,
    _child_environment,
    run_managed_child,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure

_WORKER_RESULT_SCHEMA_VERSION = 1
_DATASET_CONFIG: Any = {}


def configure_dataset_tools(config: Any) -> None:
    global _DATASET_CONFIG  # noqa: PLW0603 - one config per process, as python_execute
    _DATASET_CONFIG = config or {}


def refused(message: str) -> ToolExecutionFailure:
    return ToolExecutionFailure(code=CMP_TOOL_DATASET_REFUSED, message=message, retryable=False)


def _timeout_seconds(config: Any) -> int:
    return _clamped_int_config_value(
        config,
        "tools_dataset_timeout_seconds",
        limits.DEFAULT_TIMEOUT_SECONDS,
        minimum=5,
        maximum=600,
    )


def _memory_limit_mb(config: Any) -> int:
    return _clamped_int_config_value(
        config,
        "tools_dataset_max_memory_mb",
        limits.DEFAULT_MEMORY_LIMIT_MB,
        minimum=512,
        maximum=16384,
    )


def _spill_gb(config: Any) -> int:
    return _clamped_int_config_value(
        config, "tools_dataset_max_spill_gb", limits.DEFAULT_SPILL_GB, minimum=1, maximum=64
    )


def _validate_worker_result(payload: object) -> dict[str, object]:
    if (
        not isinstance(payload, dict)
        or payload.get("schema_version") != _WORKER_RESULT_SCHEMA_VERSION
    ):
        raise RuntimeError("dataset worker returned an invalid result")
    if not isinstance(payload.get("ok"), bool):
        raise RuntimeError("dataset worker returned an invalid result")
    if payload["ok"] is False and not isinstance(payload.get("error"), dict):
        raise RuntimeError("dataset worker returned an invalid error")
    return {str(key): value for key, value in payload.items()}


def _unavailable(message: str, error: BaseException | None = None) -> ToolExecutionFailure:
    return ToolExecutionFailure(
        code=CMP_TOOL_DATASET_UNAVAILABLE,
        message=message,
        retryable=False,
        error_details={
            "failure_class": "unavailable",
            "error_type": type(error).__name__ if error is not None else "",
            "remediation": (
                "The dataset tools need Jenny's Python runtime, which the first data query sets "
                "up (about 94 MB of packages, up to ten minutes). Tell the user it is not ready "
                "and do not fall back to reading the whole file."
            ),
        },
    )


def _worker_failure(
    error: dict[str, Any], timeout_seconds: int, memory_limit_mb: int
) -> ToolExecutionFailure:
    kind = str(error.get("kind") or "sql")
    message = str(error.get("message") or "the query failed")
    if kind == "refused":
        return refused(message)
    if kind == "unavailable":
        return _unavailable("the dataset engine is not installed in Jenny's Python runtime")
    hints = {
        "timeout": f"the query passed the {timeout_seconds}s limit; filter or aggregate less data",
        "too_large": (
            f"the saved result passed the {limits.MAX_SAVED_BYTES // (1024 * 1024)} MB limit; "
            "select fewer rows or columns"
        ),
        "memory": (
            f"the query passed the dataset worker's {memory_limit_mb} MB memory cap; this cap is "
            "Jenny's setting, not the computer running out of memory. Aggregate in smaller steps."
        ),
    }
    return ToolExecutionFailure(
        code=CMP_TOOL_DATASET_QUERY_FAILED,
        message=hints.get(kind) or message,
        retryable=False,
        error_details={
            # A SQL mistake is the model's to fix; it is not a runtime fault.
            "failure_class": "limit_exceeded" if kind in hints else "bad_arguments",
            "error_type": kind,
            "error_message": message,
        },
    )


def run_worker(request: dict[str, Any]) -> tuple[dict[str, object], Path]:
    """Launch the worker; returns its ok result and the work dir the caller must remove."""
    if sys.platform not in ("win32", "linux"):
        raise _unavailable(
            "the dataset tools are only available on Windows and Linux in this build"
        )
    config = _DATASET_CONFIG
    timeout_seconds = _timeout_seconds(config)
    memory_limit_mb = _memory_limit_mb(config)
    try:
        venv_python = ensure_runtime_venv(
            config,
            deadline_monotonic=time.monotonic() + configured_bootstrap_budget_seconds(config),
        )
    except ToolExecutionFailure:
        raise
    except Exception as error:  # noqa: BLE001 - any bootstrap failure is "not ready" to the model.
        raise _unavailable("Jenny's Python runtime is not ready", error) from error

    abort_event = cancellation.current_abort_event()
    threads = min(limits.MAX_THREADS, os.cpu_count() or 1)
    work_dir = Path(tempfile.mkdtemp(prefix="jenny-dataset-"))
    request_path = work_dir / "request.json"
    result_path = work_dir / "result.json"
    try:
        spill_dir = work_dir / "spill"
        spill_dir.mkdir()
        worker_request = {
            **request,
            "work_dir": str(work_dir),
            "threads": threads,
            "memory_limit_mb": int(memory_limit_mb * limits.MEMORY_LIMIT_RATIO),
            "spill_dir": str(spill_dir),
            "max_spill_gb": _spill_gb(config),
            "max_execution_ms": timeout_seconds * 1000,
            "cell_chars": limits.MAX_CELL_CHARS,
            "inline_chars": limits.MAX_INLINE_CHARS,
            "max_columns": limits.MAX_COLUMNS_REPORTED,
        }
        request_path.write_text(json.dumps(worker_request), encoding="utf-8")
    except BaseException:
        # Not yet owned by the launch below, so a failure here must not leak it.
        remove_work_dir(work_dir)
        raise
    process_seconds = timeout_seconds + limits.PROCESS_GRACE_SECONDS
    try:
        result = run_managed_child(
            script_args=[
                str(Path(__file__).with_name("worker.py")),
                str(request_path),
                str(result_path),
            ],
            venv_python=venv_python,
            env=_child_environment(venv_python, work_dir, None, posix=(os.name != "nt")),
            launch_directory=work_dir,
            work_dir=work_dir,
            result_path=result_path,
            timeout_seconds=process_seconds,
            # POSIX counts CPU time across threads; the wall deadline still applies.
            cpu_seconds=process_seconds * threads,
            memory_limit_mb=memory_limit_mb,
            abort_event=abort_event,
            validate_result=_validate_worker_result,
            ledger_label="dataset_worker",
        )
    except SandboxExecutionCancelled as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_COMMAND_ABORTED,
            message=(
                "dataset query aborted by user cancellation"
                if error.cleanup_confirmed
                else "dataset query aborted by user cancellation; cleanup could not be confirmed"
            ),
            retryable=False,
        ) from error
    except subprocess.TimeoutExpired as error:
        raise _worker_failure({"kind": "timeout"}, timeout_seconds, memory_limit_mb) from error
    except OSError as error:
        # The runtime's interpreter could not be started; the work dir is already removed.
        raise _unavailable("Jenny's Python runtime could not be started", error) from error
    except Exception as error:  # noqa: BLE001 - run_managed_child already removed the work dir.
        died = "did not produce a result file" in str(error)
        raise ToolExecutionFailure(
            code=CMP_TOOL_DATASET_QUERY_FAILED,
            message=(
                "the dataset worker ended without a result; it most likely passed its "
                f"{memory_limit_mb} MB memory cap. Aggregate in smaller steps."
                if died
                else "the dataset worker returned a result Jenny could not read; "
                "select fewer or narrower columns"
            ),
            retryable=False,
            error_details={
                "failure_class": "limit_exceeded" if died else "internal_error",
                "error_type": type(error).__name__,
            },
        ) from error
    payload = result.payload
    if payload.get("ok") is not True:
        remove_work_dir(work_dir)
        worker_error = payload.get("error")
        raise _worker_failure(
            worker_error if isinstance(worker_error, dict) else {},
            timeout_seconds,
            memory_limit_mb,
        )
    return payload, work_dir


def remove_work_dir(work_dir: Path) -> None:
    shutil.rmtree(work_dir, ignore_errors=True)
