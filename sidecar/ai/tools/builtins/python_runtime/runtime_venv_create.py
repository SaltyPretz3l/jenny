"""Creation of the managed Python runtime's staging venv, and the decision whether a
retained staging tree from an interrupted bootstrap can be revalidated instead of
rebuilt."""

from __future__ import annotations

import json
import logging
import subprocess
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

from sidecar.ai.tools.builtins.python_runtime import base_interpreter as _base
from sidecar.ai.tools.builtins.python_runtime import bootstrap_subprocess
from sidecar.ai.tools.builtins.python_runtime import interpreter as _interp
from sidecar.ai.tools.builtins.python_runtime import runtime_wheelhouse as _wheelhouse
from sidecar.ai.tools.builtins.python_runtime.bootstrap_lock import BOOTSTRAP_LOCK_STALE_SECONDS
from sidecar.ai.tools.builtins.python_runtime.bundled_runtime import (
    bundled_runtime_root,
    copy_bundled_runtime,
)

if TYPE_CHECKING:
    from sidecar.ai.tools.builtins.python_runtime.bootstrap_telemetry import (
        BootstrapTelemetry,
    )

# Logs under the interpreter module's logger, as before the split.
logger = logging.getLogger("sidecar.ai.tools.builtins.python_runtime.interpreter")


def _create_runtime_venv(
    config: Any,
    staging_dir: Path,
    *,
    telemetry: BootstrapTelemetry,
    deadline_monotonic: float | None,
    requirements_fingerprint: str,
) -> Path:
    try:
        selection_data: dict[str, object] = {}
        with telemetry.phase("interpreter_selected", data=selection_data):
            base_interpreter = _base.discover_base_interpreter(config)
            selection_data.update(
                version=_base._VALIDATED_INTERPRETER_VERSIONS.get(str(base_interpreter), "unknown"),
                source=_base._VALIDATED_INTERPRETER_SOURCES.get(
                    str(base_interpreter), "sys_executable"
                ),
            )
        _interp._raise_if_bootstrap_deadline_elapsed(deadline_monotonic)
        runtime_bundle = bundled_runtime_root(base_interpreter)
        venv_data = {"creation_path": runtime_bundle[1] if runtime_bundle else "venv"}
        staging_dir.parent.mkdir(parents=True, exist_ok=True)
        with telemetry.phase("venv_created", data=venv_data):
            if runtime_bundle:
                # Windows embeddable omits venv/ensurepip; PBS must survive changing
                # AppImage mount paths. Copy either bundle into the user-owned root.
                staging_python = copy_bundled_runtime(
                    base_interpreter, runtime_bundle[0], staging_dir
                )
            else:
                bootstrap_subprocess.run(
                    [str(base_interpreter), "-m", "venv", str(staging_dir)],
                    timeout=120,
                    check=True,
                )
                staging_python = _interp._venv_python(staging_dir)
            if not staging_python.exists():
                raise RuntimeError(
                    "Python runtime staging venv did not create a python executable at "
                    f"{staging_python}"
                )
        _interp._raise_if_bootstrap_deadline_elapsed(deadline_monotonic)
        install_data: dict[str, object] = {"strategy": "unknown"}
        with telemetry.phase("install_finished", data=install_data):
            install_data["strategy"] = _wheelhouse._install_runtime_packages(staging_python, config)
            (staging_dir / _interp.RUNTIME_INSTALL_SENTINEL).write_text(
                json.dumps(
                    {
                        "requirements_fingerprint": requirements_fingerprint,
                        "base_interpreter": str(base_interpreter),
                        "created_at": time.time(),
                    },
                    sort_keys=True,
                ),
                encoding="utf-8",
            )
        return staging_python
    except Exception:
        _interp._remove_tree(staging_dir)
        raise


def _retained_staging_is_resumable(
    config: Any, staging_dir: Path, *, requirements_fingerprint: str
) -> bool:
    """Whether a retained staging tree is worth revalidating instead of rebuilding.

    A tree that is not (expired, a different requirement set, an unfinished
    install, or built by another interpreter) is removed here with the
    reason logged, so the caller only ever resumes a tree that can pass.
    """
    installed_marker = (
        _interp._read_runtime_marker(staging_dir / _interp.RUNTIME_INSTALL_SENTINEL) or {}
    )
    installed_at = installed_marker.get("created_at")
    staging_expired = isinstance(installed_at, (int, float)) and (
        time.time() - float(installed_at)
    ) >= BOOTSTRAP_LOCK_STALE_SECONDS
    resumable = bool(
        installed_marker.get("requirements_fingerprint") == requirements_fingerprint
        and isinstance(installed_at, (int, float))
        and not staging_expired
        and _interp._venv_python(staging_dir).is_file()
    )
    reclaim_reason = "expired" if staging_expired else ""
    if resumable:
        # A retained tree is only worth revalidating behind the interpreter
        # that built it; a changed config or bundle must rebuild, or the
        # change appears to have had no effect until the tree expires.
        try:
            current_interpreter: str | None = str(_base.discover_base_interpreter(config))
        except (OSError, RuntimeError, subprocess.SubprocessError):
            current_interpreter = None
        if installed_marker.get("base_interpreter") != current_interpreter:
            resumable = False
            reclaim_reason = "interpreter_changed"
    if not resumable:
        _interp._remove_tree(staging_dir)
        if reclaim_reason:
            logger.info(
                "Reclaimed retained Python runtime staging tree.",
                extra={
                    "component": "ai.tools.python_runtime",
                    "event": "ai.tools.python_runtime.bootstrap.staging_reclaimed",
                    "status": "ok",
                    "data": {"reason": reclaim_reason},
                },
            )
    return resumable
