"""Package provisioning for the managed Python runtime: which wheelhouse resolves,
the readiness fingerprint bound to it, the offline wheelhouse install (with uv and
network pip only when no wheelhouse exists), and the import validation of an
installed staging tree."""

from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
from pathlib import Path
from typing import TYPE_CHECKING, Any

from sidecar.ai.tools.builtins.python_runtime import bootstrap_subprocess
from sidecar.ai.tools.builtins.python_runtime import interpreter as _interp
from sidecar.ai.tools.builtins.python_runtime.bundled_runtime import EMBED_MANIFEST_FILENAME
from sidecar.ai.tools.builtins.python_runtime.errors import (
    PythonRuntimeError,
    PythonRuntimeOfflineInstallError,
    PythonRuntimeWheelhouseIntegrityError,
)
from sidecar.ai.tools.builtins.python_runtime.pip_bootstrap import _ensure_offline_pip

if TYPE_CHECKING:
    from sidecar.ai.tools.builtins.python_runtime.bootstrap_telemetry import (
        BootstrapTelemetry,
    )


def _runtime_wheelhouse(config: Any | None) -> Path | None:
    configured = _interp._string_config_value(config or {}, "tools_python_runtime_wheelhouse_dir")
    if configured:
        wheelhouse = Path(configured).expanduser()
        if not wheelhouse.is_dir():
            raise FileNotFoundError(
                f"Configured python runtime wheelhouse not found: {wheelhouse}. "
                "Build or restore the verified offline bundle with "
                "scripts/build-python-runtime-bundle.py; Jenny will not fall back "
                "to an unverified wheelhouse."
            )
        if not _interp._wheelhouse_manifest_path(wheelhouse).is_file() and not any(
            wheelhouse.glob("*.whl")
        ):
            # A clean checkout tracks only a .gitignore sentinel here. That is
            # a bundle nobody built, not a tampered one (dogfood TR-021); wheels
            # without their manifest still fail the integrity check below.
            raise FileNotFoundError(
                f"Configured python runtime wheelhouse is not built: {wheelhouse}. "
                "Build or restore the verified offline bundle with "
                "scripts/build-python-runtime-bundle.py."
            )
        return wheelhouse
    # The source tree tracks an otherwise-empty .gitignore sentinel so static
    # electron-builder paths exist on clean checkouts. Treat that directory as
    # absent in development until the owner-generated manifest is present.
    if (
        _interp.DEFAULT_RUNTIME_WHEELHOUSE.is_dir()
        and _interp._wheelhouse_manifest_path(_interp.DEFAULT_RUNTIME_WHEELHOUSE).is_file()
    ):
        return _interp.DEFAULT_RUNTIME_WHEELHOUSE
    return None


def _runtime_requirements_fingerprint(config: Any | None) -> str:
    """Bind readiness to both top-level pins and the generated transitive lock.

    Legacy/dev wheelhouse fixtures without ``runtime_lock_sha256`` retain the
    top-level fingerprint. Release bundles always carry the field and are
    independently checked before packaging.
    """
    return _runtime_requirements_fingerprint_for_wheelhouse(_runtime_wheelhouse(config))


def _runtime_requirements_fingerprint_for_wheelhouse(wheelhouse: Path | None) -> str:
    """Release bundles bind the contract digest so interpreter updates rebuild."""
    base_fingerprint = _interp._requirements_fingerprint()
    if wheelhouse is None:
        return base_fingerprint
    manifest_path = _interp._wheelhouse_manifest_path(wheelhouse)
    try:
        payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise PythonRuntimeWheelhouseIntegrityError(
            f"Python runtime wheelhouse checksum manifest is unreadable: {manifest_path}"
        ) from error
    lock_digest = payload.get("runtime_lock_sha256") if isinstance(payload, dict) else None
    if not isinstance(lock_digest, str):
        return base_fingerprint
    normalized = lock_digest.lower()
    if len(normalized) != _interp.SHA256_HEX_LENGTH or any(
        character not in "0123456789abcdef" for character in normalized
    ):
        raise PythonRuntimeWheelhouseIntegrityError(
            "Python runtime wheelhouse has an invalid runtime lock fingerprint"
        )
    contract_digest = payload.get("contract_sha256")
    if not isinstance(contract_digest, str):
        return hashlib.sha256(f"{base_fingerprint}\n{normalized}".encode("utf-8")).hexdigest()
    normalized_contract = contract_digest.lower()
    if len(normalized_contract) != _interp.SHA256_HEX_LENGTH or any(
        character not in "0123456789abcdef" for character in normalized_contract
    ):
        raise PythonRuntimeWheelhouseIntegrityError(
            "Python runtime wheelhouse has an invalid bundle contract fingerprint"
        )
    fingerprint = f"{base_fingerprint}\n{normalized}\n{normalized_contract}"
    return hashlib.sha256(fingerprint.encode("utf-8")).hexdigest()


def _install_from_wheelhouse(venv_python: Path, wheelhouse: Path) -> None:
    constraining_wheels: list[tuple[str, str]] = []
    for wheel_path in wheelhouse.glob("*.whl"):
        try:
            _, python_tag, abi_tag, platform_tag = wheel_path.stem.rsplit("-", 3)
        except ValueError:
            continue
        is_pure_python = abi_tag == "none" and platform_tag == "any"
        # abi3 supports later CPython releases; fail open rather than reject a
        # valid future interpreter with version logic this wheelhouse does not need.
        if is_pure_python or abi_tag == "abi3":
            continue
        constraining_wheels.extend(
            (wheel_path.name, tag)
            for tag in python_tag.split(".")
            if tag.startswith("cp")
        )
    if constraining_wheels:
        interpreter_version = _interp._interpreter_identity(venv_python)
        major, separator, remainder = interpreter_version.partition(".")
        minor = remainder.partition(".")[0]
        interpreter_tag = f"cp{major}{minor}" if separator and minor else ""
        tags_by_wheel: dict[str, set[str]] = {}
        for wheel_name, tag in constraining_wheels:
            tags_by_wheel.setdefault(wheel_name, set()).add(tag)
        # A wheel is installable when any of its own tags matches; the
        # wheelhouse is installable only when every wheel is. Checking for
        # one match anywhere let a mixed bundle fail late inside pip.
        offending = [
            (wheel_name, "/".join(sorted(tags)))
            for wheel_name, tags in sorted(tags_by_wheel.items())
            if interpreter_tag not in tags
        ]
        if offending:
            offending_wheel, offending_tag = offending[0]
            remediation = (
                f"Restore or select an interpreter matching {offending_tag}, or rebuild "
                f"the wheelhouse with wheels matching {interpreter_tag or interpreter_version}."
            )
            raise PythonRuntimeError(
                "Managed Python runtime interpreter "
                f"{interpreter_version} cannot install wheel {offending_wheel} "
                f"with tag {offending_tag}. "
                f"{remediation}",
                failed_phase="install_finished",
                remediation=remediation,
            )
    # Only the Windows layout has a beside-interpreter manifest; PBS already ships pip.
    if (venv_python.parent / EMBED_MANIFEST_FILENAME).is_file():
        _ensure_offline_pip(venv_python, wheelhouse)
    bootstrap_subprocess.run(
        [
            *bootstrap_subprocess.managed_python_argv(venv_python),
            "-m",
            "pip",
            "install",
            "--no-input",
            "--no-index",
            "--find-links",
            str(wheelhouse),
            "--only-binary=:all:",
            "--no-compile",
            *_interp.RUNTIME_PACKAGES,
        ],
        timeout=120,
        check=True,
    )


def _install_via_uv(venv_python: Path) -> bool:
    """Attempt a network install via `uv`. Returns False (without attempting
    anything) when `uv` isn't on PATH, so the caller can fall through to
    pip. Raises on a real `uv` failure — that is a network-install failure,
    not a "try the next thing" signal."""
    uv_binary = shutil.which("uv")
    if not uv_binary:
        return False
    bootstrap_subprocess.run(
        [uv_binary, "pip", "install", "--python", str(venv_python), *_interp.RUNTIME_PACKAGES],
        timeout=120,
        check=True,
    )
    return True


def _install_via_network_pip(venv_python: Path) -> None:
    bootstrap_subprocess.run(
        [
            *bootstrap_subprocess.managed_python_argv(venv_python),
            "-m",
            "pip",
            "install",
            "--no-input",
            *_interp.RUNTIME_PACKAGES,
        ],
        timeout=120,
        check=True,
    )


def _install_runtime_packages(venv_python: Path, config: Any | None = None) -> str:
    wheelhouse = _runtime_wheelhouse(config)
    if wheelhouse is not None:
        # Fail closed: a corrupt/tampered wheelhouse must never silently fall
        # through to a network install below. Any integrity failure here
        # propagates as PythonRuntimeWheelhouseIntegrityError and this
        # function returns/raises without touching uv or network pip.
        _interp._verify_wheelhouse_integrity(wheelhouse)
        _install_from_wheelhouse(venv_python, wheelhouse)
        return "wheelhouse"

    try:
        if _install_via_uv(venv_python):
            return "uv"
        _install_via_network_pip(venv_python)
        return "network_pip"
    except (OSError, subprocess.SubprocessError) as error:
        raise PythonRuntimeOfflineInstallError(
            "Managed Python runtime has no offline wheelhouse and installing its "
            "packages over the network failed or is unavailable. Run "
            "scripts/build-python-runtime-bundle.py (owner, with network access) to "
            f"vendor the offline runtime, or restore network access. Underlying error: {error}"
        ) from error


def _validate_installed_runtime(
    staging_python: Path,
    staging_dir: Path,
    telemetry: BootstrapTelemetry,
    *,
    resumed: bool,
) -> bool:
    data: dict[str, object] = {
        "outcome": "passed",
        "source": "retained_staging" if resumed else "fresh_install",
    }
    try:
        with telemetry.phase("imports_validated", data=data):
            details: list[str] = []
            errors: list[BaseException] = []
            if _interp._validate_runtime_imports(
                staging_python,
                detail_sink=details,
                error_sink=errors,
            ):
                return True
            detail = details[0] if details else "unknown import failure"
            data.update(outcome="failed", detail=detail)
            failure = PythonRuntimeError(
                "Managed Python runtime install completed but failed import validation for "
                f"required packages: {', '.join(_interp._REQUIRED_IMPORT_NAMES)}. {detail}",
                failed_phase="imports_validated",
            )
            failure.validation_timed_out = bool(  # type: ignore[attr-defined]
                errors and isinstance(errors[0], subprocess.TimeoutExpired)
            )
            raise failure
    except PythonRuntimeError as error:
        if resumed and not getattr(error, "validation_timed_out", False):
            _interp._remove_tree(staging_dir)
            return False
        raise
