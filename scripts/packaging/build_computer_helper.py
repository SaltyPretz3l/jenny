"""Build the window helper (jenny-computer) into build/sidecar/.

Runs on Windows, macOS and Linux; every platform Jenny ships on builds it. Off
Windows the helper builds with no Windows dependency and answers "not available"
to every request. build/sidecar/ is shipped as resources/sidecar by electron-builder.
"""
from __future__ import annotations

import shutil
import sys
from pathlib import Path
from typing import Callable, Mapping, Sequence

from build_rust_artifact import (
    BUILD_TIMEOUT_SECONDS,
    OUTPUT_RELATIVE,
    ROOT,
    TOOL_TIMEOUT_SECONDS,
    VERSION_TIMEOUT_SECONDS,
    Runner,
    RustArtifactSpec,
    build_artifact,
    copy_artifact,
    is_windows,
    run_cli,
    run_command,
)
from build_rust_artifact import check_static_link as _check_static_link
from build_rust_artifact import check_version as _check_version

CRATE_RELATIVE = Path("native") / "jenny-computer"
BINARY_STEM = "jenny-computer"
MANIFEST_NAME = "jenny-computer.manifest.json"
PROTOCOL = 1
EXPECTED_VERSION_LINE = f"{BINARY_STEM} protocol {PROTOCOL}"
MINIMUM_RUST = "1.91"


class ComputerHelperBuildError(RuntimeError):
    """A build step failed; the message is safe to print."""


SPEC = RustArtifactSpec(
    label="computer helper",
    crate_relative=CRATE_RELATIVE,
    workspace_relative=Path("native"),
    artifact_stem=BINARY_STEM,
    manifest_name=MANIFEST_NAME,
    error_class=ComputerHelperBuildError,
    allow_output_dir_flag=True,
    minimum_rust=MINIMUM_RUST,
    pass_manifest_path=True,
    include_platform_in_manifest=True,
    protocol=PROTOCOL,
    expected_version_line=EXPECTED_VERSION_LINE,
)


def binary_name(platform: str) -> str:
    return SPEC.artifact_name(platform)


def check_static_link(data: bytes) -> None:
    _check_static_link(SPEC, data)


def check_version(binary: Path, runner: Runner) -> None:
    _check_version(SPEC, binary, runner)


def copy_binary(source: Path, output_dir: Path, platform: str) -> Path:
    return copy_artifact(SPEC, source, output_dir, platform)


def build(  # noqa: PLR0913 - injected seams keep the build testable without cargo
    root: Path,
    cargo: str,
    runner: Runner,
    env: Mapping[str, str],
    *,
    platform: str,
    machine: str,
    output_dir: Path | None = None,
) -> tuple[Path, str]:
    return build_artifact(
        SPEC, root, cargo, runner, env, platform=platform, machine=machine, output_dir=output_dir
    )


def main(  # noqa: PLR0913 - injected seams keep the build testable without cargo
    argv: Sequence[str] | None = None,
    *,
    root: Path = ROOT,
    platform: str = sys.platform,
    machine: str | None = None,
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
        machine=machine,
        runner=runner,
        which=which,
        env=env,
    )


__all__ = [
    "BINARY_STEM",
    "BUILD_TIMEOUT_SECONDS",
    "CRATE_RELATIVE",
    "ComputerHelperBuildError",
    "EXPECTED_VERSION_LINE",
    "MANIFEST_NAME",
    "MINIMUM_RUST",
    "OUTPUT_RELATIVE",
    "PROTOCOL",
    "ROOT",
    "SPEC",
    "TOOL_TIMEOUT_SECONDS",
    "VERSION_TIMEOUT_SECONDS",
    "binary_name",
    "build",
    "check_static_link",
    "check_version",
    "copy_binary",
    "is_windows",
    "main",
]

if __name__ == "__main__":
    raise SystemExit(main())
