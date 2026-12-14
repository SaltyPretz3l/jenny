"""A stamp that remembers the managed runtime's import check passed.

The ready marker proves the venv was built; the import check proves its
packages still import, and costs a cold start of the whole scientific stack
(about 24 s) in every new sidecar process. The stamp records the import check
passing against the files that decide whether it could now fail: the
interpreter, the venv's config file and its ``site-packages`` directory. While
all three keep their modification times and the requirement set is unchanged,
a later process trusts it. Everything here fails soft: a stamp that cannot be
read, parsed or written only means the import check runs as before.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

STAMP_FILENAME = ".jenny-imports-ok"
_STAMP_SCHEMA_VERSION = 1
# The stamp is a few hundred bytes; anything larger is not ours.
_MAX_STAMP_BYTES = 4096


def _mtime_ns(path: Path) -> int | None:
    try:
        return path.stat().st_mtime_ns
    except OSError:
        return None


def _site_packages(venv_dir: Path) -> Path | None:
    """The venv's ``site-packages``: Windows ``Lib`` first, then POSIX ``lib/pythonX.Y``."""
    candidates = [venv_dir / "Lib" / "site-packages"]
    try:
        candidates.extend(sorted((venv_dir / "lib").glob("python*/site-packages")))
    except OSError:
        pass
    for candidate in candidates:
        if candidate.is_dir():
            return candidate
    return None


def _config_file(venv_dir: Path) -> Path | None:
    """``pyvenv.cfg``, or the ``python*._pth`` of a bundled embeddable runtime."""
    config = venv_dir / "pyvenv.cfg"
    if config.is_file():
        return config
    try:
        return next(iter(sorted(venv_dir.glob("python*._pth"))), None)
    except OSError:
        return None


def _current_key(
    venv_dir: Path, venv_python: Path, requirements_fingerprint: str
) -> dict[str, object] | None:
    site_packages = _site_packages(venv_dir)
    interpreter_mtime = _mtime_ns(venv_python)
    site_packages_mtime = _mtime_ns(site_packages) if site_packages is not None else None
    if interpreter_mtime is None or site_packages_mtime is None:
        return None
    config_file = _config_file(venv_dir)
    return {
        "requirements_fingerprint": requirements_fingerprint,
        "interpreter": str(venv_python),
        "interpreter_mtime_ns": interpreter_mtime,
        "config_mtime_ns": _mtime_ns(config_file) if config_file is not None else None,
        "site_packages_mtime_ns": site_packages_mtime,
    }


def _stamp_path(venv_dir: Path) -> Path:
    return venv_dir / STAMP_FILENAME


def _read_stamp_key(venv_dir: Path) -> object:
    path = _stamp_path(venv_dir)
    try:
        # A link in this slot could point anywhere; the stamp is a plain file.
        if path.is_symlink() or path.stat().st_size > _MAX_STAMP_BYTES:
            return None
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(payload, dict) or payload.get("schema_version") != _STAMP_SCHEMA_VERSION:
        return None
    return payload.get("key")


def stamp_vouches_for_imports(
    venv_dir: Path, venv_python: Path, requirements_fingerprint: str
) -> bool:
    """True when a stamp exists whose recorded key equals the current one exactly."""
    current = _current_key(venv_dir, venv_python, requirements_fingerprint)
    return current is not None and _read_stamp_key(venv_dir) == current


def write_stamp(venv_dir: Path, venv_python: Path, requirements_fingerprint: str) -> None:
    """Record a passed import check; writes nothing when the venv layout is not found."""
    key = _current_key(venv_dir, venv_python, requirements_fingerprint)
    if key is None:
        return
    path = _stamp_path(venv_dir)
    temp_path = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    try:
        temp_path.write_text(
            json.dumps({"schema_version": _STAMP_SCHEMA_VERSION, "key": key}, sort_keys=True),
            encoding="utf-8",
        )
        os.replace(temp_path, path)
    except OSError:
        clear_stamp(venv_dir, temp_path)


def clear_stamp(venv_dir: Path, *extra: Path) -> None:
    """Remove the stamp (and any named leftovers); a link is unlinked, never followed."""
    for path in (_stamp_path(venv_dir), *extra):
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass
