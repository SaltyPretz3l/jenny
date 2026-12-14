"""Build the native owned-process launcher into build/sidecar/ (Windows only)."""
from __future__ import annotations

import shutil
import sys
from pathlib import Path
from typing import Callable, Mapping, Sequence

from build_rust_artifact import (
    BUILD_TIMEOUT_SECONDS,
    DRAIN_TIMEOUT_SECONDS,
    OUTPUT_RELATIVE,
    ROOT,
    TAIL_CHARS,
    TAIL_LINES,
    TOOL_TIMEOUT_SECONDS,
    VERSION_TIMEOUT_SECONDS,
    Runner,
    RustArtifactSpec,
    build_artifact,
    copy_artifact,
    parse_lock_crates,
    read_crate_version,
    run_cli,
    run_command,
    tail_text,
    write_manifest,
)
from build_rust_artifact import check_static_link as _check_static_link
from build_rust_artifact import check_version as _check_version

CRATE_RELATIVE = Path("native") / "jenny-launch"
EXE_NAME = "jenny-launch.exe"
MANIFEST_NAME = "jenny-launch.manifest.json"
PROTOCOL = 1
EXPECTED_VERSION_LINE = f"jenny-launch protocol {PROTOCOL}"


class LauncherBuildError(RuntimeError):
    """A build step failed; the message is safe to print."""


SPEC = RustArtifactSpec(
    label="native launcher",
    crate_relative=CRATE_RELATIVE,
    workspace_relative=Path("native"),
    artifact_stem="jenny-launch",
    fixed_artifact_name=EXE_NAME,
    manifest_name=MANIFEST_NAME,
    error_class=LauncherBuildError,
    windows_only=True,
    allow_missing_toolchain=True,
    print_manifest_path=True,
    protocol=PROTOCOL,
    expected_version_line=EXPECTED_VERSION_LINE,
)


def check_static_link(data: bytes) -> None:
    _check_static_link(SPEC, data)


def check_version(exe: Path, runner: Runner) -> None:
    _check_version(SPEC, exe, runner)


def copy_launcher(source: Path, output_dir: Path) -> Path:
    return copy_artifact(SPEC, source, output_dir, "win32")


def build(root: Path, cargo: str, runner: Runner, env: Mapping[str, str]) -> tuple[Path, str]:
    return build_artifact(SPEC, root, cargo, runner, env, platform="win32")


def main(  # noqa: PLR0913 - injected seams keep the build testable without cargo
    argv: Sequence[str] | None = None,
    *,
    root: Path = ROOT,
    platform: str = sys.platform,
    runner: Runner = run_command,
    which: Callable[[str], str | None] = shutil.which,
    env: Mapping[str, str] | None = None,
) -> int:
    return run_cli(
        SPEC,
        description=__doc__ or "",
        argv=argv,
        root=root,
        platform=platform,
        runner=runner,
        which=which,
        env=env,
    )


__all__ = [
    "BUILD_TIMEOUT_SECONDS",
    "CRATE_RELATIVE",
    "DRAIN_TIMEOUT_SECONDS",
    "EXE_NAME",
    "EXPECTED_VERSION_LINE",
    "LauncherBuildError",
    "MANIFEST_NAME",
    "OUTPUT_RELATIVE",
    "PROTOCOL",
    "ROOT",
    "Runner",
    "SPEC",
    "TAIL_CHARS",
    "TAIL_LINES",
    "TOOL_TIMEOUT_SECONDS",
    "VERSION_TIMEOUT_SECONDS",
    "build",
    "check_static_link",
    "check_version",
    "copy_launcher",
    "main",
    "parse_lock_crates",
    "read_crate_version",
    "run_command",
    "tail_text",
    "write_manifest",
]

if __name__ == "__main__":
    raise SystemExit(main())
