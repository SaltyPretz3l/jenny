"""Launch-probe the built Windows app and its native helpers before upload (JB-292)."""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import build_computer_helper  # noqa: E402
import build_native_launcher  # noqa: E402
import build_team_bridge  # noqa: E402
import build_toolchain  # noqa: E402
import smoke_packaged_flow as smoke  # noqa: E402

HELPER_VERSION_TIMEOUT_SECONDS = 30

# Every native helper that ships in resources/sidecar on Windows, with the first
# `--version` line its build script requires.
EXPECTED_HELPER_VERSIONS: tuple[tuple[str, str], ...] = (
    (build_native_launcher.EXE_NAME, build_native_launcher.EXPECTED_VERSION_LINE),
    (build_team_bridge.binary_name("win32"), build_team_bridge.EXPECTED_VERSION_LINE),
    (build_toolchain.binary_name("win32"), build_toolchain.EXPECTED_VERSION_LINE),
    (build_computer_helper.binary_name("win32"), build_computer_helper.EXPECTED_VERSION_LINE),
)


def require_file(path: Path) -> None:
    if not path.is_file() or path.stat().st_size == 0:
        raise RuntimeError(f"Missing or empty release file: {path.name}")


def verify_helper_version(helper: Path, expected_line: str) -> None:
    """Run `<helper> --version` and require its first line to be the build script's line."""
    require_file(helper)
    completed = subprocess.run(
        [str(helper), "--version"],
        capture_output=True, text=True, check=False, cwd=helper.parent,
        timeout=HELPER_VERSION_TIMEOUT_SECONDS,
    )
    if completed.returncode != 0:
        raise RuntimeError(f"{helper.name} --version failed with exit code {completed.returncode}")
    lines = (completed.stdout or "").strip().splitlines()
    first = lines[0].strip() if lines else ""
    if first != expected_line:
        raise RuntimeError(f"{helper.name} --version printed {first!r}, expected {expected_line!r}")


def verify_release(root: Path = ROOT) -> None:
    if not sys.platform.startswith("win"):
        raise RuntimeError("Windows release verification requires a Windows host")
    dist = root / "dist"
    unpacked = dist / "win-unpacked"
    resources = unpacked / "resources"
    log_path = dist / "windows-verification.log"
    for path in (unpacked / "Jenny.exe", resources / "app.asar"):
        require_file(path)
    artifact, _ = smoke._validate_packaged_artifact(resources, log_path=log_path)
    smoke._run_packaged_launch_probe(resources, artifact, log_path=log_path, timeout_seconds=60)
    smoke._run_packaged_sidecar_initialize_probe(artifact, log_path=log_path, timeout_seconds=90)
    for name, expected_line in EXPECTED_HELPER_VERSIONS:
        verify_helper_version(resources / "sidecar" / name, expected_line)


def main() -> int:
    try:
        verify_release()
    except (OSError, RuntimeError, KeyError, ValueError, subprocess.SubprocessError) as error:
        print(f"FAIL: Windows release verification: {error}")
        return 1
    print("PASS: Windows app launch, sidecar initialize, and native helper versions")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
