"""Build the Windows file-access library (jenny_file_access.dll) into build/sidecar/.

Windows only: on other systems the script prints a skip and exits 0. The library
is always the default build; the test-seams variant is never built here, and a
library that reports or exports the test seam is refused. build/sidecar/ is
shipped as resources/sidecar by electron-builder, so run this after the sidecar
build, which clears that directory.
"""
from __future__ import annotations

import shutil
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Mapping, Sequence

from build_rust_artifact import (
    BUILD_TIMEOUT_SECONDS,
    OUTPUT_RELATIVE,
    ROOT,
    TOOL_TIMEOUT_SECONDS,
    Runner,
    RustArtifactSpec,
    build_artifact,
    parse_lock_crates,
    read_crate_version,
    run_cli,
    run_command,
    tail_text,
    write_manifest,
)
from build_rust_artifact import check_static_link as _check_static_link
from build_rust_artifact import remove_previous_output as _remove_previous_output

CRATE_RELATIVE = Path("native") / "jenny-file-access"
LIBRARY_NAME = "jenny_file_access.dll"
MANIFEST_NAME = "jenny_file_access.manifest.json"
ABI_VERSION = 1
SEAM_SYMBOL = "jfa_test_set_token_state"


class FileAccessBuildError(RuntimeError):
    """A build step failed; the message is safe to print."""


@dataclass(frozen=True)
class LibraryFacts:
    """What a loaded library says about itself, and whether the seam symbol resolves."""

    abi_version: int
    build_flags: int
    exports_test_seam: bool


Inspector = Callable[[Path], LibraryFacts]

SPEC = RustArtifactSpec(
    label="file access",
    artifact_noun="file-access library",
    crate_noun="file-access",
    crate_relative=CRATE_RELATIVE,
    artifact_stem="jenny_file_access",
    fixed_artifact_name=LIBRARY_NAME,
    manifest_name=MANIFEST_NAME,
    error_class=FileAccessBuildError,
    windows_only=True,
    allow_missing_toolchain=True,
    remove_output_before_cargo_check=True,
    print_manifest_path=True,
    executable=False,
    extra_manifest_fields=(("abi_version", ABI_VERSION), ("build_flags", 0)),
)


def inspect_library(path: Path) -> LibraryFacts:
    """Load the library by its full path, read its two version exports, and unload it."""
    import _ctypes
    import ctypes

    library = ctypes.WinDLL(str(path))  # type: ignore[attr-defined]  # Windows only
    try:
        for name in ("jfa_abi_version", "jfa_build_flags"):
            try:
                function = getattr(library, name)
            except AttributeError:
                raise FileAccessBuildError(f"file-access library does not export {name}") from None
            function.argtypes = []
            function.restype = ctypes.c_uint32
        facts = LibraryFacts(
            abi_version=int(library.jfa_abi_version()),
            build_flags=int(library.jfa_build_flags()),
            # A second, independent check: the symbol table, not what the library claims.
            exports_test_seam=hasattr(library, SEAM_SYMBOL),
        )
    finally:
        _ctypes.FreeLibrary(library._handle)  # type: ignore[attr-defined]  # Windows only
    return facts


def check_static_link(data: bytes) -> None:
    _check_static_link(SPEC, data)


def check_facts(facts: LibraryFacts) -> None:
    if facts.abi_version != ABI_VERSION:
        raise FileAccessBuildError(
            f"file-access library reports ABI version {facts.abi_version}, expected {ABI_VERSION}"
        )
    if facts.build_flags != 0:
        raise FileAccessBuildError(
            f"file-access library reports build flags {facts.build_flags}, expected 0 "
            "(a test-seams build must never ship)"
        )
    if facts.exports_test_seam:
        raise FileAccessBuildError(
            f"file-access library exports {SEAM_SYMBOL}; a test-seams build must never ship"
        )


def remove_previous_output(output_dir: Path) -> None:
    _remove_previous_output(SPEC, output_dir, "win32")


def build(  # noqa: PLR0913 - injected seams keep the build testable without cargo
    root: Path, cargo: str, runner: Runner, env: Mapping[str, str], inspector: Inspector
) -> tuple[Path, str]:
    return build_artifact(
        SPEC,
        root,
        cargo,
        runner,
        env,
        platform="win32",
        post_build_verifier=lambda path, _runner: check_facts(inspector(path)),
    )


def main(  # noqa: PLR0913 - injected seams keep the build testable without cargo
    argv: Sequence[str] | None = None,
    *,
    root: Path = ROOT,
    platform: str = sys.platform,
    runner: Runner = run_command,
    which: Callable[[str], str | None] = shutil.which,
    env: Mapping[str, str] | None = None,
    inspector: Inspector = inspect_library,
) -> int:
    return run_cli(
        SPEC,
        description=(__doc__ or "").splitlines()[0],
        argv=argv,
        root=root,
        platform=platform,
        runner=runner,
        which=which,
        env=env,
        post_build_verifier=lambda path, _runner: check_facts(inspector(path)),
    )


__all__ = [
    "ABI_VERSION",
    "BUILD_TIMEOUT_SECONDS",
    "CRATE_RELATIVE",
    "FileAccessBuildError",
    "Inspector",
    "LIBRARY_NAME",
    "LibraryFacts",
    "MANIFEST_NAME",
    "OUTPUT_RELATIVE",
    "ROOT",
    "Runner",
    "SEAM_SYMBOL",
    "SPEC",
    "TOOL_TIMEOUT_SECONDS",
    "build",
    "check_facts",
    "check_static_link",
    "inspect_library",
    "main",
    "parse_lock_crates",
    "read_crate_version",
    "remove_previous_output",
    "run_command",
    "tail_text",
    "write_manifest",
]

if __name__ == "__main__":
    raise SystemExit(main())
