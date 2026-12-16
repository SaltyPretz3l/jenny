"""Interpreter discovery and venv setup for the Python runtime tool."""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import stat
import subprocess
import time
from contextlib import ExitStack, contextmanager
from pathlib import Path
from typing import Any, Iterator

from sidecar.ai.error_codes import CMP_TOOL_IO_FAILED
from sidecar.ai.tools.builtins.python_runtime.bootstrap_telemetry import (
    BootstrapTelemetry,
    bootstrap_phase_label,  # noqa: F401 -- retained re-export
    redact_paths,  # noqa: F401 -- re-exported so tool.py stays under the import fan-out cap
)
from sidecar.ai.tools.config_utils import config_value
from sidecar.ai.tools.contracts import ToolExecutionFailure

RUNTIME_READY_MARKER = ".jenny-ready"
RUNTIME_INSTALL_SENTINEL = ".jenny-installed"
_SIDECAR_PACKAGE_DIR = next(
    parent for parent in Path(__file__).resolve().parents if parent.name == "sidecar"
)
# Development-tree default; packaged builds supply the wheelhouse through config.
DEFAULT_RUNTIME_WHEELHOUSE = _SIDECAR_PACKAGE_DIR.parent / "vendor" / "python-runtime-wheels"
RUNTIME_PACKAGES = (
    "pandas==3.0.1",
    "numpy==2.4.3",
    "matplotlib==3.10.8",
    "seaborn==0.13.2",
    "scipy==1.17.1",
    "tabulate==0.10.0",
    "duckdb==2.0.1",
)
# Readiness marker schema. Bump this whenever the fields below change shape so
# environments built by an older sidecar are treated as stale rather than
# silently misread.
RUNTIME_MARKER_SCHEMA_VERSION = 2
# Every RUNTIME_PACKAGES entry here happens to import under its own lowercase
# package name (pandas, numpy, matplotlib, seaborn, scipy, tabulate, duckdb) — no
# distribution-name-to-import-name remapping (e.g. Pillow -> PIL) is needed
# for this fixed set. If a future package breaks that assumption, add an
# explicit mapping table rather than deriving the import name from the pin.
_REQUIRED_IMPORT_NAMES: tuple[str, ...] = tuple(
    sorted({package.split("==", 1)[0] for package in RUNTIME_PACKAGES})
)
# A first bootstrap copies CPython, verifies and installs about 94 MB of wheels,
# then validates cold imports; ten minutes gives both stages headroom but is bounded.
MIN_BOOTSTRAP_BUDGET_SECONDS = 60
BOOTSTRAP_BUDGET_SECONDS = 600
MAX_BOOTSTRAP_BUDGET_SECONDS = 1800
# Thirty seconds is too short when cold --no-compile imports byte-compile this tree.
RUNTIME_IMPORT_VALIDATION_TIMEOUT_SECONDS = 180
MIN_TIMEOUT_SECONDS = 1
MAX_TIMEOUT_SECONDS = 600
MIN_MEMORY_LIMIT_MB = 1
MAX_MEMORY_LIMIT_MB = 8192
SHA256_HEX_LENGTH = 64
# Bootstrap locking, pip bootstrap, wheelhouse manifest checks, and the typed
# runtime errors live in sibling modules so this file stays under the repository
# file-size ceiling. Re-exported here because their ``interpreter`` names are
# established entry points for callers and tests.
from sidecar.ai.tools.builtins.python_runtime import bootstrap_subprocess  # noqa: E402
from sidecar.ai.tools.builtins.python_runtime import validation_stamp as _stamp  # noqa: E402
from sidecar.ai.tools.builtins.python_runtime.bootstrap_lock import (  # noqa: E402, F401
    _BOOTSTRAP_THREAD_LOCKS,
    _BOOTSTRAP_THREAD_LOCKS_GUARD,
    _LOCK_UNLINK_RETRY_ATTEMPTS,
    _LOCK_UNLINK_RETRY_SLEEP_SECONDS,
    BOOTSTRAP_LOCK_POLL_SECONDS,
    BOOTSTRAP_LOCK_TIMEOUT_SECONDS,
    _bootstrap_file_lock,
    _bootstrap_lock,
    _bootstrap_lock_payload,
    _bootstrap_thread_lock,
    _process_exists,
    _read_bootstrap_lock,
    _should_recover_bootstrap_lock,
    _unlink_lock_best_effort,
    _write_bootstrap_lock,
)
from sidecar.ai.tools.builtins.python_runtime.bundled_runtime import (  # noqa: E402, F401
    EMBED_MANIFEST_FILENAME,
    _copy_embeddable_runtime,
    _is_bundled_embeddable_interpreter,
)
from sidecar.ai.tools.builtins.python_runtime.errors import (  # noqa: E402
    PythonRuntimeError,
    PythonRuntimeOfflineInstallError,
    PythonRuntimeWheelhouseIntegrityError,
)
from sidecar.ai.tools.builtins.python_runtime.pip_bootstrap import (  # noqa: E402
    MAX_BOOTSTRAP_PIP_UNPACKED_BYTES,
    PIP_PROBE_TIMEOUT_SECONDS,
    _extract_verified_pip_wheel,  # noqa: F401 -- retained test seam
)
from sidecar.ai.tools.builtins.python_runtime.sandbox import NOT_STARTED_SUFFIX  # noqa: E402

# The wheelhouse manifest module loads on first use: it is only needed when a
# runtime is provisioned, and the sidecar startup import budget counts modules.


def _wheelhouse_manifest_path(wheelhouse: Path) -> Path:
    from sidecar.ai.tools.builtins.python_runtime import wheelhouse_manifest as _manifest

    return _manifest._wheelhouse_manifest_path(wheelhouse)


def _verify_wheelhouse_integrity(wheelhouse: Path) -> None:
    from sidecar.ai.tools.builtins.python_runtime import wheelhouse_manifest as _manifest

    _manifest._verify_wheelhouse_integrity(wheelhouse)


def __getattr__(name: str) -> object:
    if name == "WHEELHOUSE_MANIFEST_FILENAME":
        from sidecar.ai.tools.builtins.python_runtime import wheelhouse_manifest as _manifest

        return _manifest.WHEELHOUSE_MANIFEST_FILENAME
    raise AttributeError(name)


__all__ = [
    "MAX_BOOTSTRAP_PIP_UNPACKED_BYTES",
    "PIP_PROBE_TIMEOUT_SECONDS",
    "PythonRuntimeError",
    "PythonRuntimeOfflineInstallError",
    "PythonRuntimeWheelhouseIntegrityError",
]

_READY_VENV_CACHE: dict[str, Path] = {}
logger = logging.getLogger(__name__)


def _string_config_value(config: Any, key: str) -> str | None:
    value = config_value(config, key)
    if not isinstance(value, str):
        return None
    normalized = value.strip()
    return normalized or None


def _int_config_value(config: Any, key: str, default: int) -> int:
    value = config_value(config, key)
    if isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        return int(value)
    return default


def _clamped_int_config_value(
    config: Any,
    key: str,
    default: int,
    *,
    minimum: int,
    maximum: int,
) -> int:
    value = _int_config_value(config, key, default)
    return min(max(int(value), minimum), maximum)


def _venv_root(config: Any) -> Path:
    configured = _string_config_value(config, "tools_python_runtime_root")
    if configured:
        return Path(configured).expanduser()
    return Path.home() / ".companion" / "python-runtime"


def _venv_dir(config: Any) -> Path:
    return _venv_root(config) / "venv"


def _venv_python(venv_dir: Path) -> Path:
    if os.name == "nt":
        embedded_python = venv_dir / "python.exe"
        if embedded_python.is_file():
            return embedded_python
        return venv_dir / "Scripts" / "python.exe"
    return venv_dir / "bin" / "python"


def _ready_marker(venv_dir: Path) -> Path:
    return venv_dir / RUNTIME_READY_MARKER


def _staging_dir(venv_dir: Path) -> Path:
    return venv_dir.with_name(f"{venv_dir.name}.build")


def _lock_path(venv_dir: Path) -> Path:
    return venv_dir.parent / ".bootstrap.lock"


def _force_remove_readonly(func, path, _excinfo) -> None:
    os.chmod(path, stat.S_IWRITE)
    func(path)


def _remove_tree(path: Path) -> None:
    if path.exists():
        shutil.rmtree(path, onerror=_force_remove_readonly)


def _requirements_fingerprint(packages: tuple[str, ...] = RUNTIME_PACKAGES) -> str:
    """Hash of the exact pinned requirement set the managed venv installs.

    Changing any pin (version bump, added/removed package) changes this
    fingerprint, which makes a previously-ready environment stale until it is
    rebuilt against the new lock.
    """
    payload = "\n".join(sorted(packages)).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def _interpreter_identity(venv_python: Path) -> str:
    completed = bootstrap_subprocess.run(
        [*bootstrap_subprocess.managed_python_argv(venv_python), "-c", "import sys; print(sys.version.split()[0])"],
        timeout=10,
        check=True,
    )
    return completed.stdout.strip()


def _validate_runtime_imports(
    venv_python: Path,
    modules: tuple[str, ...] = _REQUIRED_IMPORT_NAMES,
    *,
    detail_sink: list[str] | None = None,
    error_sink: list[BaseException] | None = None,
) -> bool:
    """Actually import every required top-level module in the managed
    interpreter. Returns False (never raises) so callers can treat a failed
    import as "not ready" rather than an unhandled crash."""
    if not modules:
        return True
    import_statement = "; ".join(f"import {module}" for module in modules)
    try:
        bootstrap_subprocess.run(
            [*bootstrap_subprocess.managed_python_argv(venv_python), "-c", import_statement],
            timeout=RUNTIME_IMPORT_VALIDATION_TIMEOUT_SECONDS,
            check=True,
        )
    except (OSError, subprocess.SubprocessError) as error:
        if detail_sink is not None:
            detail_sink.append(BootstrapTelemetry.error_detail(error))
        if error_sink is not None:
            error_sink.append(error)
        return False
    return True


def _read_runtime_marker(marker_path: Path) -> dict[str, Any] | None:
    try:
        raw = marker_path.read_text(encoding="utf-8")
    except OSError:
        return None
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        return None
    return payload if isinstance(payload, dict) else None


def _marker_matches_expected(
    marker: dict[str, Any] | None,
    requirements_fingerprint: str | None = None,
) -> bool:
    """Validate every field a fresh marker must carry: schema version,
    dependency-lock fingerprint, a non-empty interpreter identity, and a
    recorded import-validation pass covering every required package. Missing
    or mismatched fields all mean "not ready"."""
    if marker is None:
        return False
    expected_fingerprint = requirements_fingerprint or _requirements_fingerprint()
    interpreter_identity = marker.get("interpreter_identity")
    validated_imports = marker.get("validated_imports")
    if not isinstance(validated_imports, list):
        return False
    return all(
        (
            marker.get("schema_version") == RUNTIME_MARKER_SCHEMA_VERSION,
            marker.get("requirements_fingerprint") == expected_fingerprint,
            isinstance(interpreter_identity, str) and bool(interpreter_identity),
            not (set(_REQUIRED_IMPORT_NAMES) - {str(item) for item in validated_imports}),
        )
    )


def _write_runtime_marker(
    marker_path: Path,
    *,
    interpreter_identity: str | None = None,
    venv_python: Path | None = None,
    requirements_fingerprint: str | None = None,
) -> None:
    if interpreter_identity is None:
        if venv_python is None:
            raise ValueError("venv_python is required when interpreter identity is omitted")
        interpreter_identity = _interpreter_identity(venv_python)
    payload = {
        "schema_version": RUNTIME_MARKER_SCHEMA_VERSION,
        "interpreter_identity": interpreter_identity,
        "requirements_fingerprint": requirements_fingerprint or _requirements_fingerprint(),
        "validated_imports": list(_REQUIRED_IMPORT_NAMES),
        "created_at": time.time(),
    }
    marker_path.write_text(json.dumps(payload, sort_keys=True), encoding="utf-8")


def _venv_is_ready(
    venv_dir: Path,
    *,
    requirements_fingerprint: str | None = None,
) -> Path | None:
    """Full readiness gate: interpreter must exist, the marker must be a
    fresh fingerprint match, and the required packages must actually import
    right now. Returns the venv's python path when ready, else None so the
    caller rebuilds/repairs deterministically."""
    venv_python = _venv_python(venv_dir)
    if not venv_python.exists():
        return None
    marker = _read_runtime_marker(_ready_marker(venv_dir))
    if not _marker_matches_expected(marker, requirements_fingerprint):
        return None
    fingerprint = requirements_fingerprint or _requirements_fingerprint()
    if _stamp.stamp_vouches_for_imports(venv_dir, venv_python, fingerprint):
        logger.debug(
            "Python runtime import check skipped: validation stamp matches.",
            extra={
                "component": "ai.tools.python_runtime",
                "event": "ai.tools.python_runtime.import_validation.skipped",
                "status": "ok",
                "data": {"reason": "stamp_match"},
            },
        )
        return venv_python
    if not _validate_runtime_imports(venv_python):
        _stamp.clear_stamp(venv_dir)
        return None
    _stamp.write_stamp(venv_dir, venv_python, fingerprint)
    return venv_python


def invalidate_runtime_validation_stamp(config: Any) -> None:
    """Forget that this venv's imports were checked: the next readiness check runs them."""
    venv_dir = _venv_dir(config)
    _stamp.clear_stamp(venv_dir)
    for key in [k for k in _READY_VENV_CACHE if k.startswith((f"{venv_dir}|", f"fast|{venv_dir}|"))]:
        _READY_VENV_CACHE.pop(key, None)


_MISSING_MODULE = re.compile(r"No module named '([\w.]+)'")


def is_runtime_import_fault(error: object) -> bool:
    """True for a code error that says one of the runtime's own packages is gone.

    The code's own bad import (another module, or a submodule of a package that
    is fine) is not a fault of the runtime.
    """
    if not isinstance(error, dict) or error.get("type") not in ("ModuleNotFoundError", "ImportError"):
        return False
    missing = _MISSING_MODULE.search(str(error.get("message") or ""))
    return missing is not None and missing.group(1) in _REQUIRED_IMPORT_NAMES


def is_runtime_wrapper_fault(error: BaseException) -> bool:
    """True when the exec wrapper died before user code started, writing no result.

    A missing result alone is not enough: user code that ends its own process
    (``os._exit``) leaves none either, and a retry would run its side effects twice.
    Only the wrapper's own marker tells the two apart; stderr does not, since a child
    process or ``os.write(2, ...)`` can put any text there (JB-035).
    """
    return type(error) is RuntimeError and str(error).startswith(
        "python runtime wrapper did not produce a result file" + NOT_STARTED_SUFFIX
    )


def _raise_if_bootstrap_deadline_elapsed(deadline_monotonic: float | None) -> None:
    if deadline_monotonic is None or time.monotonic() < deadline_monotonic:
        return
    raise ToolExecutionFailure(
        code=CMP_TOOL_IO_FAILED,
        message="Python runtime bootstrap deadline elapsed before setup could continue",
        retryable=False,
        error_details={
            "failure_class": "limit_exceeded",
            "failed_phase": "bootstrap",
        },
    )


@contextmanager
def _acquire_bootstrap_lock(venv_dir: Path, deadline_monotonic: float | None) -> Iterator[None]:
    """Take the cross-process bootstrap lock without outliving the deadline.

    The lock has its own wait budget; the caller's deadline caps it, and a
    wait that ends because the deadline passed reports ``limit_exceeded``
    rather than a bare lock timeout.
    """
    with ExitStack() as stack:
        try:
            stack.enter_context(
                _bootstrap_lock(_lock_path(venv_dir), deadline_monotonic=deadline_monotonic)
            )
        except TimeoutError:
            _raise_if_bootstrap_deadline_elapsed(deadline_monotonic)
            raise
        yield


def ensure_runtime_venv(
    config: Any,
    *,
    deadline_monotonic: float | None = None,
) -> Path:
    warm = _warm_ready_venv(config)
    if warm is not None:
        return warm
    with bootstrap_subprocess.bootstrap_deadline(deadline_monotonic):
        return _ensure_runtime_venv(config, deadline_monotonic=deadline_monotonic)


def _ready_fast_key(config: Any, venv_dir: Path) -> str | None:
    """Warm-process cache key that skips re-reading the wheelhouse manifest.

    The readiness fingerprint is a pure function of which wheelhouse resolves
    and its manifest bytes, so the manifest's stat identity stands in for it.
    Any resolution problem returns None: the full path re-raises it inside
    the ``wheelhouse_resolved`` phase.
    """
    from sidecar.ai.tools.builtins.python_runtime import runtime_wheelhouse as _wheelhouse
    try:
        wheelhouse = _wheelhouse._runtime_wheelhouse(config)
        if wheelhouse is None:
            return f"fast|{venv_dir}|"
        manifest_stat = _wheelhouse_manifest_path(wheelhouse).stat()
    except OSError:
        return None
    return (
        f"fast|{venv_dir}|{wheelhouse}|{manifest_stat.st_mtime_ns}|{manifest_stat.st_size}"
    )


def _warm_ready_venv(config: Any) -> Path | None:
    fast_key = _ready_fast_key(config, _venv_dir(config))
    cached = _READY_VENV_CACHE.get(fast_key) if fast_key is not None else None
    return cached if cached is not None and cached.exists() else None


def _remember_ready_venv(ready_python: Path, *cache_keys: str | None) -> Path:
    for cache_key in cache_keys:
        if cache_key is not None:
            _READY_VENV_CACHE[cache_key] = ready_python
    return ready_python


def _ensure_runtime_venv(
    config: Any,
    *,
    deadline_monotonic: float | None,
) -> Path:
    from sidecar.ai.tools.builtins.python_runtime import runtime_venv_create as _venv_create
    from sidecar.ai.tools.builtins.python_runtime import runtime_wheelhouse as _wheelhouse
    venv_dir = _venv_dir(config)
    fast_key = _ready_fast_key(config, venv_dir)
    telemetry = BootstrapTelemetry(logger)
    configured_wheelhouse = _string_config_value(config, "tools_python_runtime_wheelhouse_dir")
    wheelhouse_data: dict[str, object] = {
        "found": False,
        "source": "config" if configured_wheelhouse else "default",
    }
    with telemetry.phase("wheelhouse_resolved", data=wheelhouse_data):
        requirements_fingerprint = _wheelhouse._runtime_requirements_fingerprint_for_wheelhouse(
            wheelhouse := _wheelhouse._runtime_wheelhouse(config)
        )
        wheelhouse_data.update(
            found=wheelhouse is not None,
            source="config" if configured_wheelhouse else "default",
        )
    cache_key = f"{venv_dir}|{requirements_fingerprint}"

    cached = _READY_VENV_CACHE.get(cache_key)
    if cached is not None and cached.exists():
        return _remember_ready_venv(cached, cache_key, fast_key)

    ready = _venv_is_ready(
        venv_dir,
        requirements_fingerprint=requirements_fingerprint,
    )
    if ready is not None:
        return _remember_ready_venv(ready, cache_key, fast_key)

    _raise_if_bootstrap_deadline_elapsed(deadline_monotonic)
    with _acquire_bootstrap_lock(venv_dir, deadline_monotonic):
        # Re-check under the lock: a concurrent first invocation may have
        # already built (and this waiter only needed the lock to observe
        # that), or may have left the marker fresh from the in-process cache.
        cached = _READY_VENV_CACHE.get(cache_key)
        if cached is not None and cached.exists():
            return _remember_ready_venv(cached, cache_key, fast_key)
        ready = _venv_is_ready(
            venv_dir,
            requirements_fingerprint=requirements_fingerprint,
        )
        if ready is not None:
            return _remember_ready_venv(ready, cache_key, fast_key)

        _raise_if_bootstrap_deadline_elapsed(deadline_monotonic)
        staging_dir = _staging_dir(venv_dir)
        resume_installed = _venv_create._retained_staging_is_resumable(
            config, staging_dir, requirements_fingerprint=requirements_fingerprint
        )
        _remove_tree(venv_dir)

        staging_python = _venv_python(staging_dir)
        while True:
            if not resume_installed:
                _raise_if_bootstrap_deadline_elapsed(deadline_monotonic)
                staging_python = _venv_create._create_runtime_venv(
                    config,
                    staging_dir,
                    telemetry=telemetry,
                    deadline_monotonic=deadline_monotonic,
                    requirements_fingerprint=requirements_fingerprint,
                )

            _raise_if_bootstrap_deadline_elapsed(deadline_monotonic)
            if not _wheelhouse._validate_installed_runtime(
                staging_python,
                staging_dir,
                telemetry,
                resumed=resume_installed,
            ):
                resume_installed = False
                continue
            break

        with telemetry.phase("published", data={}):
            _write_runtime_marker(
                _ready_marker(staging_dir),
                venv_python=staging_python,
                requirements_fingerprint=requirements_fingerprint,
            )
            # The marker is written into staging_dir, where it is invisible at the
            # final venv_dir path. The directory rename is the single atomic step
            # that publishes it, so an interrupted install can never look ready.
            # A stamp vouches for one tree's files only; none may ride into the new venv.
            _stamp.clear_stamp(staging_dir)
            try:
                staging_dir.replace(venv_dir)
            except Exception:
                _remove_tree(staging_dir)
                raise
        return _remember_ready_venv(_venv_python(venv_dir), cache_key, fast_key)


def configured_timeout_seconds(config: Any) -> int:
    return _clamped_int_config_value(
        config,
        "tools_python_runtime_timeout_seconds",
        30,
        minimum=MIN_TIMEOUT_SECONDS,
        maximum=MAX_TIMEOUT_SECONDS,
    )


def configured_bootstrap_budget_seconds(config: Any) -> int:
    return _clamped_int_config_value(
        config,
        "tools_python_runtime_bootstrap_budget_seconds",
        BOOTSTRAP_BUDGET_SECONDS,
        minimum=MIN_BOOTSTRAP_BUDGET_SECONDS,
        maximum=MAX_BOOTSTRAP_BUDGET_SECONDS,
    )


def configured_memory_limit_mb(config: Any) -> int:
    return _clamped_int_config_value(
        config,
        "tools_python_runtime_max_memory_mb",
        512,
        minimum=MIN_MEMORY_LIMIT_MB,
        maximum=MAX_MEMORY_LIMIT_MB,
    )
