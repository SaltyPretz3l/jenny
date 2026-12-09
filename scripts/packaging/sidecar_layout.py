"""The packaged sidecar's two layouts (row 203, S2).

onefile: one self-unpacking binary, build/sidecar/sidecar(.exe).
onedir:  the same launcher plus PyInstaller's unpacked contents beside it in
         build/sidecar/sidecar-runtime/, so starting the sidecar no longer
         unpacks an archive to a temp dir on every process start.

build_sidecar_artifact.py builds either; services/backend/packaged-sidecar-runtime-tree.js
and build/afterPack.js read the manifest fields written here.
"""
from __future__ import annotations

import hashlib
import shutil
import sys
from pathlib import Path

RUNTIME_DIR_NAME = "sidecar-runtime"
LAYOUT_ONEFILE = "onefile"
LAYOUT_ONEDIR = "onedir"


def default_layout(platform_name: str = sys.platform) -> str:
    """One-dir on Windows, where the unpack costs most; other platforms keep one
    file until a signed, notarized one-dir build has been checked there."""
    return LAYOUT_ONEDIR if platform_name.startswith("win") else LAYOUT_ONEFILE


def pyinstaller_layout_args(layout: str) -> list[str]:
    if layout == LAYOUT_ONEDIR:
        return ["--onedir", "--contents-directory", RUNTIME_DIR_NAME]
    return ["--onefile"]


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def runtime_tree_digest(runtime_dir: Path) -> tuple[int, str]:
    """(file count, sha256) of a runtime folder: one tab-separated line per file
    (posix relative path, size, sha256), newline-ended, sorted by path."""
    entries = sorted(
        (path.relative_to(runtime_dir).as_posix(), path)
        for path in runtime_dir.rglob("*")
        if path.is_file()
    )
    digest = hashlib.sha256()
    for relative, path in entries:
        line = "\t".join((relative, str(path.stat().st_size), sha256_file(path))) + "\n"
        digest.update(line.encode("utf-8"))
    return len(entries), digest.hexdigest()


def manifest_fields(artifact_dir: Path, layout: str) -> dict[str, object]:
    """The manifest entries that describe the layout."""
    if layout != LAYOUT_ONEDIR:
        return {"layout": layout}
    runtime_files, runtime_sha256 = runtime_tree_digest(artifact_dir / RUNTIME_DIR_NAME)
    return {
        "layout": layout,
        "runtime_dir": RUNTIME_DIR_NAME,
        "runtime_files": runtime_files,
        "runtime_sha256": runtime_sha256,
    }


def remove_runtime_dir(artifact_dir: Path) -> None:
    """Remove the runtime folder; raises when one is there and will not go."""
    target = artifact_dir / RUNTIME_DIR_NAME
    if target.exists():
        shutil.rmtree(target)


def publish_onedir(built_dir: Path, artifact_dir: Path, launcher_name: str) -> bool:
    """Move the launcher and its runtime folder from PyInstaller's output folder
    into the artifact dir, beside the other helpers. An incomplete output moves
    nothing."""
    launcher = built_dir / launcher_name
    runtime_dir = built_dir / RUNTIME_DIR_NAME
    if not launcher.is_file() or not runtime_dir.is_dir():
        return False
    # A previous folder that cannot be removed fails the build: moving into it
    # would nest the new runtime inside the old one and ship a mix of both.
    remove_runtime_dir(artifact_dir)
    shutil.move(str(runtime_dir), str(artifact_dir / RUNTIME_DIR_NAME))
    shutil.move(str(launcher), str(artifact_dir / launcher.name))
    return True
