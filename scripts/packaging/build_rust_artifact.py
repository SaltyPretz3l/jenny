"""Shared release builder for Jenny's native Rust helpers and DLL artifacts."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform as platform_module
import shutil
import subprocess
import sys
import tomllib
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Mapping, Sequence

ROOT = Path(__file__).resolve().parents[2]
OUTPUT_RELATIVE = Path("build") / "sidecar"
BUILD_TIMEOUT_SECONDS = 600
VERSION_TIMEOUT_SECONDS = 10
TOOL_TIMEOUT_SECONDS = 30
DRAIN_TIMEOUT_SECONDS = 30
TAIL_LINES = 40
TAIL_CHARS = 4000

Runner = Callable[..., "subprocess.CompletedProcess[str]"]
PostBuildVerifier = Callable[[Path, Runner], None]


@dataclass(frozen=True)
class RustArtifactSpec:
    """Declarative specification for one Rust native artifact build."""

    label: str
    crate_relative: Path
    artifact_stem: str
    manifest_name: str
    error_class: type[RuntimeError]
    workspace_relative: Path | None = None
    output_relative: Path = OUTPUT_RELATIVE
    fixed_artifact_name: str | None = None
    artifact_noun: str | None = None
    crate_noun: str | None = None
    windows_only: bool = False
    allow_missing_toolchain: bool = False
    allow_output_dir_flag: bool = False
    minimum_rust: str | None = None
    pass_manifest_path: bool = False
    remove_output_before_cargo_check: bool = False
    print_manifest_path: bool = False
    include_platform_in_manifest: bool = False
    executable: bool = True
    protocol: int | None = None
    expected_version_line: str | None = None
    extra_manifest_fields: tuple[tuple[str, object], ...] = ()

    @property
    def noun(self) -> str:
        return self.artifact_noun or self.label

    @property
    def crate_label(self) -> str:
        return self.crate_noun or self.label

    def artifact_name(self, platform: str) -> str:
        if self.fixed_artifact_name is not None:
            return self.fixed_artifact_name
        return f"{self.artifact_stem}.exe" if is_windows(platform) else self.artifact_stem

    def workspace_dir(self, root: Path) -> Path:
        if self.workspace_relative is not None:
            return root / self.workspace_relative
        return root / self.crate_relative


def is_windows(platform: str) -> bool:
    return platform.startswith("win")


def _terminate_process_tree(process: subprocess.Popen[str]) -> None:
    if process.poll() is not None:
        return
    if sys.platform.startswith("win"):
        subprocess.run(
            ["taskkill", "/PID", str(process.pid), "/T", "/F"],
            check=False,
            capture_output=True,
            text=True,
        )
    else:
        process.kill()
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=5)


def run_command(
    command: list[str], *, cwd: Path, timeout_seconds: int
) -> subprocess.CompletedProcess[str]:
    """Run a command, killing its process tree on timeout."""
    process = subprocess.Popen(
        command,
        cwd=cwd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
        errors="replace",
        text=True,
    )
    try:
        stdout, stderr = process.communicate(timeout=timeout_seconds)
    except subprocess.TimeoutExpired as error:
        _terminate_process_tree(process)
        try:
            stdout, stderr = process.communicate(timeout=DRAIN_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired:
            stdout, stderr = "", ""
        raise subprocess.TimeoutExpired(
            command, timeout_seconds, output=stdout, stderr=stderr
        ) from error
    return subprocess.CompletedProcess(command, process.returncode, stdout, stderr)


def tail_text(text: str) -> str:
    """Bounded tail of untrusted tool output; it is printed, never evaluated."""
    lines = text.strip().splitlines()[-TAIL_LINES:]
    return "\n".join(lines)[-TAIL_CHARS:]


def parse_lock_crates(
    lock_text: str, *, root_package: str | None = None
) -> list[dict[str, str]]:
    packages = tomllib.loads(lock_text).get("package", [])
    if root_package is not None:
        by_name: dict[str, list[dict[str, object]]] = {}
        by_name_ver: dict[tuple[str, str], dict[str, object]] = {}
        for item in packages:
            name = str(item["name"])
            version = str(item["version"])
            by_name.setdefault(name, []).append(item)
            by_name_ver[(name, version)] = item
        roots = by_name.get(root_package)
        if roots:
            visited: dict[tuple[str, str], dict[str, object]] = {}
            stack = list(roots)
            while stack:
                pkg = stack.pop()
                key = (str(pkg["name"]), str(pkg["version"]))
                if key in visited:
                    continue
                visited[key] = pkg
                for dep in pkg.get("dependencies", []):
                    parts = str(dep).split()
                    if not parts:
                        continue
                    dep_name = parts[0]
                    if len(parts) >= 2 and not parts[1].startswith("("):
                        match = by_name_ver.get((dep_name, parts[1]))
                        if match is not None:
                            stack.append(match)
                    else:
                        stack.extend(by_name.get(dep_name, ()))
            packages = list(visited.values())
    crates = [{"name": str(item["name"]), "version": str(item["version"])} for item in packages]
    return sorted(crates, key=lambda crate: (crate["name"], crate["version"]))


def read_crate_version(cargo_toml_text: str) -> str:
    return str(tomllib.loads(cargo_toml_text)["package"]["version"])


def write_manifest(path: Path, manifest: dict[str, object]) -> None:
    text = json.dumps(manifest, indent=2, sort_keys=True) + "\n"
    path.write_text(text, encoding="utf-8", newline="\n")


def check_static_link(spec: RustArtifactSpec, data: bytes) -> None:
    """Windows only: the C runtime must be linked in, not a redistributable dependency."""
    if b"vcruntime" in data.lower():
        raise spec.error_class(f"{spec.noun} is not statically linked")


def check_version(spec: RustArtifactSpec, binary: Path, runner: Runner) -> None:
    expected = spec.expected_version_line
    if expected is None:
        return
    completed = runner(
        [str(binary), "--version"], cwd=binary.parent, timeout_seconds=VERSION_TIMEOUT_SECONDS
    )
    line = (completed.stdout or "").strip()
    if completed.returncode != 0 or line != expected:
        raise spec.error_class(
            f"{spec.noun} --version printed {tail_text(line)!r}, expected {expected!r}"
        )


def copy_artifact(spec: RustArtifactSpec, source: Path, output_dir: Path, platform: str) -> Path:
    output_dir.mkdir(parents=True, exist_ok=True)
    destination = output_dir / spec.artifact_name(platform)
    shutil.copyfile(source, destination)
    if spec.executable and not is_windows(platform):
        destination.chmod(0o755)
    return destination


def remove_previous_output(spec: RustArtifactSpec, output_dir: Path, platform: str) -> None:
    """Nothing from an earlier run may pass for this one."""
    for stale in (output_dir / spec.artifact_name(platform), output_dir / spec.manifest_name):
        stale.unlink(missing_ok=True)


def _tool_version(spec: RustArtifactSpec, runner: Runner, command: list[str], cwd: Path) -> str:
    completed = runner(command, cwd=cwd, timeout_seconds=TOOL_TIMEOUT_SECONDS)
    text = (completed.stdout or "").strip()
    if completed.returncode != 0 or not text:
        raise spec.error_class(f"{Path(command[0]).stem} --version failed")
    return text


def _git_metadata(spec: RustArtifactSpec, runner: Runner, root: Path) -> dict[str, object]:
    try:
        commit = runner(
            ["git", "rev-parse", "HEAD"], cwd=root, timeout_seconds=TOOL_TIMEOUT_SECONDS
        )
        # Only the crate's own files decide whether this artifact is dirty.
        status = runner(
            ["git", "status", "--porcelain", "--", spec.crate_relative.as_posix()],
            cwd=root,
            timeout_seconds=TOOL_TIMEOUT_SECONDS,
        )
    except OSError:
        return {"git_commit": None, "git_dirty": None}
    if commit.returncode != 0 or not (commit.stdout or "").strip():
        return {"git_commit": None, "git_dirty": None}
    return {
        "git_commit": commit.stdout.strip(),
        "git_dirty": bool(status.stdout.strip()) if status.returncode == 0 else None,
    }


def _build_timestamp(env: Mapping[str, str]) -> str:
    epoch = env.get("SOURCE_DATE_EPOCH", "")
    if epoch.isdigit():
        moment = datetime.fromtimestamp(int(epoch), tz=timezone.utc)
    else:
        moment = datetime.now(timezone.utc)
    return moment.replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _build_manifest(  # noqa: PLR0913 - mirrors build_artifact inputs for manifest assembly
    spec: RustArtifactSpec,
    *,
    root: Path,
    crate_dir: Path,
    workspace_dir: Path,
    cargo: str,
    runner: Runner,
    env: Mapping[str, str],
    name: str,
    data: bytes,
    platform: str,
    machine: str | None,
) -> dict[str, object]:
    cargo_package = tomllib.loads((crate_dir / "Cargo.toml").read_text(encoding="utf-8"))["package"]
    crate_name = str(cargo_package["name"])
    crate_version = str(cargo_package["version"])
    crates = parse_lock_crates(
        (workspace_dir / "Cargo.lock").read_text(encoding="utf-8"),
        root_package=crate_name,
    )
    manifest: dict[str, object] = {
        "name": name,
        "sha256": hashlib.sha256(data).hexdigest(),
        "size_bytes": len(data),
        "crate_version": crate_version,
        "rustc_version": _tool_version(spec, runner, ["rustc", "--version"], crate_dir),
        "cargo_version": _tool_version(spec, runner, [cargo, "--version"], crate_dir),
        **_git_metadata(spec, runner, root),
        "build_timestamp": _build_timestamp(env),
        "crates": crates,
    }
    if spec.protocol is not None:
        manifest["protocol"] = spec.protocol
    if spec.include_platform_in_manifest:
        manifest["platform"] = platform
        manifest["machine"] = machine or platform_module.machine()
    for key, value in spec.extra_manifest_fields:
        manifest[key] = value
    return manifest


def build_artifact(  # noqa: PLR0913 - injected seams keep the build testable without cargo
    spec: RustArtifactSpec,
    root: Path,
    cargo: str,
    runner: Runner,
    env: Mapping[str, str],
    *,
    platform: str = "win32",
    machine: str | None = None,
    output_dir: Path | None = None,
    post_build_verifier: PostBuildVerifier | None = None,
) -> tuple[Path, str]:
    crate_dir = root / spec.crate_relative
    workspace_dir = spec.workspace_dir(root)
    name = spec.artifact_name(platform)
    if not (crate_dir / "Cargo.toml").is_file():
        raise spec.error_class(f"{spec.crate_label} crate is missing: {crate_dir}")
    built_artifact = workspace_dir / "target" / "release" / name
    resolved_output = output_dir or (root / spec.output_relative)
    # Nothing from an earlier run may pass for this one: not a binary left in
    # target/ when cargo is configured to write elsewhere, nor a shipped copy
    # left behind by a rebuild that then fails.
    built_artifact.unlink(missing_ok=True)
    if not spec.remove_output_before_cargo_check:
        remove_previous_output(spec, resolved_output, platform)
    cargo_cmd = [cargo, "build", "--release", "--locked"]
    if spec.pass_manifest_path:
        cargo_cmd.extend(["--manifest-path", (crate_dir / "Cargo.toml").as_posix()])
    # Cargo reads .cargo/config.toml (the static C runtime on Windows) from the
    # working directory upwards, not from the manifest path.
    built = runner(cargo_cmd, cwd=crate_dir, timeout_seconds=BUILD_TIMEOUT_SECONDS)
    if built.returncode != 0:
        output = tail_text((built.stderr or "") + (built.stdout or ""))
        raise spec.error_class(f"cargo build failed with exit code {built.returncode}\n{output}")
    data = built_artifact.read_bytes() if built_artifact.is_file() else b""
    if not data:
        raise spec.error_class(f"{spec.noun} was not produced or is empty: {built_artifact}")
    if is_windows(platform):
        check_static_link(spec, data)
    if post_build_verifier is not None:
        post_build_verifier(built_artifact, runner)
    elif spec.expected_version_line is not None:
        check_version(spec, built_artifact, runner)
    manifest = _build_manifest(
        spec,
        root=root,
        crate_dir=crate_dir,
        workspace_dir=workspace_dir,
        cargo=cargo,
        runner=runner,
        env=env,
        name=name,
        data=data,
        platform=platform,
        machine=machine,
    )
    resolved_output.mkdir(parents=True, exist_ok=True)
    destination = resolved_output / name
    # The exact bytes that were hashed and checked are the bytes that ship.
    destination.write_bytes(data)
    if spec.executable and not is_windows(platform):
        destination.chmod(0o755)
    write_manifest(destination.with_name(spec.manifest_name), manifest)
    return destination, str(manifest["sha256"])


def run_cli(  # noqa: PLR0913 - injected seams keep the CLI testable without cargo
    spec: RustArtifactSpec,
    *,
    description: str,
    argv: Sequence[str] | None = None,
    root: Path = ROOT,
    platform: str = sys.platform,
    machine: str | None = None,
    runner: Runner = run_command,
    which: Callable[[str], str | None] = shutil.which,
    env: Mapping[str, str] | None = None,
    post_build_verifier: PostBuildVerifier | None = None,
) -> int:
    parser = argparse.ArgumentParser(description=description)
    if spec.allow_missing_toolchain:
        parser.add_argument(
            "--allow-missing-toolchain",
            action="store_true",
            help="skip with exit 0 when cargo is not on PATH",
        )
    if spec.allow_output_dir_flag:
        parser.add_argument(
            "--output-dir",
            type=Path,
            default=None,
            help="where to put the binary and manifest (default: build/sidecar)",
        )
    args = parser.parse_args(argv)
    if spec.windows_only and not is_windows(platform):
        print(f"{spec.label}: skipped (Windows only)")
        return 0
    if spec.remove_output_before_cargo_check:
        remove_previous_output(spec, root / spec.output_relative, platform)
    cargo = which("cargo")
    if cargo is None:
        if spec.allow_missing_toolchain and args.allow_missing_toolchain:
            print(f"{spec.label}: skipped (cargo not found)")
            return 0
        if spec.minimum_rust:
            print(
                f"{spec.label}: error: cargo was not found on PATH; install Rust "
                f"{spec.minimum_rust} or newer (https://rustup.rs)",
                file=sys.stderr,
            )
        else:
            print(
                f"{spec.label}: error: cargo was not found on PATH; install a Rust toolchain "
                "or pass --allow-missing-toolchain",
                file=sys.stderr,
            )
        return 1
    output_dir = None
    if spec.allow_output_dir_flag and args.output_dir is not None:
        output_dir = root / args.output_dir
    try:
        destination, digest = build_artifact(
            spec,
            root,
            cargo,
            runner,
            os.environ if env is None else env,
            platform=platform,
            machine=machine or platform_module.machine(),
            output_dir=output_dir,
            post_build_verifier=post_build_verifier,
        )
    except subprocess.TimeoutExpired as error:
        print(
            f"{spec.label}: error: {Path(str(error.cmd[0])).stem} timed out after "
            f"{error.timeout} seconds",
            file=sys.stderr,
        )
        return 1
    except (spec.error_class, OSError, KeyError, ValueError) as error:
        print(f"{spec.label}: error: {error}", file=sys.stderr)
        return 1
    shown = (
        destination.relative_to(root).as_posix()
        if destination.is_relative_to(root)
        else destination.as_posix()
    )
    print(f"{spec.label}: {shown}")
    if spec.print_manifest_path:
        manifest_path = destination.with_name(spec.manifest_name)
        manifest_shown = (
            manifest_path.relative_to(root).as_posix()
            if manifest_path.is_relative_to(root)
            else manifest_path.as_posix()
        )
        print(f"{spec.label}: {manifest_shown}")
    print(f"{spec.label}: sha256 {digest}")
    return 0
