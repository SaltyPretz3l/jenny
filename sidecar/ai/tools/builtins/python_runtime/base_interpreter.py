"""Discovery of the trusted base interpreter the managed Python runtime is built from.

Candidates come from config, a trusted ``JENNY_PYTHON_RUNTIME`` override, the bundled
runtime, the sidecar's own interpreter and PATH, in that order; each is validated by
evaluating Python, and the validated version and source are cached per process."""

from __future__ import annotations

import logging
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from sidecar.ai.config import read_environment_value
from sidecar.ai.tools.builtins.python_runtime import bootstrap_subprocess
from sidecar.ai.tools.builtins.python_runtime import interpreter as _interp

# Logs under the interpreter module's logger, as before the split.
logger = logging.getLogger("sidecar.ai.tools.builtins.python_runtime.interpreter")

_VALIDATED_INTERPRETER_CACHE: dict[str, Path] = {}
_VALIDATED_INTERPRETER_SOURCES: dict[str, str] = {}
_VALIDATED_INTERPRETER_VERSIONS: dict[str, str] = {}

_VERSION_PROBE_SOURCE = "import sys; print(sys.version.split()[0])"


def _validated_interpreter(candidate: Path) -> Path:
    cache_key = str(candidate)
    cached = _VALIDATED_INTERPRETER_CACHE.get(cache_key)
    if cached is not None:
        return cached
    # ``--version`` proves nothing: the frozen sidecar binary answers it too
    # and exits 0. Only a process that evaluates Python is a base interpreter.
    completed = bootstrap_subprocess.run(
        [str(candidate), "-c", _VERSION_PROBE_SOURCE],
        timeout=5,
        check=True,
    )
    _VALIDATED_INTERPRETER_CACHE[cache_key] = candidate
    _VALIDATED_INTERPRETER_VERSIONS[cache_key] = completed.stdout.strip() or "unknown"
    return candidate


def _resolved_path(path: Path) -> Path:
    try:
        return path.expanduser().resolve(strict=False)
    except OSError:
        return path.expanduser().absolute()


def _trusted_env_interpreter_roots(config: Any) -> tuple[Path, ...]:
    roots: list[Path] = []
    bundled = _interp._string_config_value(config, "tools_python_runtime_bundled_python")
    if bundled:
        roots.append(_resolved_path(Path(bundled)).parent)
    for root in (sys.prefix, sys.base_prefix, Path(sys.executable).parent):
        if root:
            roots.append(_resolved_path(Path(root)))
    return tuple(dict.fromkeys(roots))


def _trusted_env_interpreter_candidate(config: Any, raw_candidate: str | None) -> str | None:
    if not raw_candidate:
        return None
    candidate = _resolved_path(Path(raw_candidate))
    if not candidate.is_absolute() or not candidate.exists():
        logger.warning("Ignoring untrusted JENNY_PYTHON_RUNTIME candidate: path is not executable")
        return None
    trusted_roots = _trusted_env_interpreter_roots(config)
    if any(candidate == root or candidate.is_relative_to(root) for root in trusted_roots):
        return str(candidate)
    logger.warning("Ignoring untrusted JENNY_PYTHON_RUNTIME candidate outside trusted roots")
    return None


def discover_base_interpreter(config: Any) -> Path:
    candidates: list[tuple[str, str]] = []
    explicit = _interp._string_config_value(config, "tools_python_runtime_interpreter")
    if explicit:
        candidates.append(("config", explicit))
    env_override = _trusted_env_interpreter_candidate(
        config,
        read_environment_value("JENNY_PYTHON_RUNTIME"),
    )
    if env_override:
        candidates.append(("env", env_override))
    bundled = _interp._string_config_value(config, "tools_python_runtime_bundled_python")
    if bundled:
        candidates.append(("bundled", bundled))
    # The sidecar's interpreter is controlled; environment-controlled PATH is
    # the least predictable source, so keep it only as the final fallback.
    # A frozen sidecar (PyInstaller onefile) reports itself as sys.executable,
    # and that binary is not an interpreter -- offer it only when it is one.
    if not getattr(sys, "frozen", False):
        candidates.append(("sys_executable", sys.executable))
    for command_name in ("python3", "python"):
        resolved = shutil.which(command_name)
        if resolved:
            candidates.append(("path", resolved))

    errors: list[str] = []
    seen: set[str] = set()
    for source, raw_candidate in candidates:
        candidate = str(raw_candidate or "").strip()
        if not candidate or candidate in seen:
            continue
        seen.add(candidate)
        try:
            selected = _validated_interpreter(Path(candidate).expanduser())
            _VALIDATED_INTERPRETER_SOURCES[str(selected)] = source
            return selected
        except (OSError, subprocess.SubprocessError) as error:
            errors.append(f"{candidate}: {error}")
    raise RuntimeError(
        "No usable Python interpreter found for python runtime. "
        + ("; ".join(errors) if errors else "No candidates were available.")
    )
