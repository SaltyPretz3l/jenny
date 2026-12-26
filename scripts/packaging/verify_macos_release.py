"""Verify the built Apple Silicon app and its release archives before upload."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import platform
import plistlib
import subprocess
import sys
import zipfile
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import smoke_packaged_flow as smoke  # noqa: E402

FUSE_VERIFIER = ROOT / "scripts" / "packaging" / "verify-package-fuses.js"

VERIFIED_APP_FILES = (
    "Contents/MacOS/Jenny",
    "Contents/Resources/app.asar",
    "Contents/Resources/sidecar/sidecar",
    "Contents/Resources/sidecar/manifest.json",
    "Contents/Resources/bin/jenny",
)


def require_file(path: Path) -> None:
    if not path.is_file() or path.stat().st_size == 0:
        raise RuntimeError(f"Missing or empty release file: {path.name}")


def verify_zip(archive: Path, app: Path) -> None:
    """Check CRCs and bind the distributed ZIP to the app that was probed."""
    with zipfile.ZipFile(archive) as bundle:
        if bundle.testzip() is not None:
            raise RuntimeError("Mac ZIP contains a corrupt entry")
        for relative in VERIFIED_APP_FILES:
            name = f"Jenny.app/{relative}"
            with bundle.open(name) as source, (app / relative).open("rb") as built:
                if (hashlib.file_digest(source, "sha256").digest()
                        != hashlib.file_digest(built, "sha256").digest()):
                    raise RuntimeError(f"Mac ZIP differs from verified app: {relative}")


def verify_update_metadata(dist: Path) -> None:
    metadata = yaml.safe_load((dist / "latest-mac.yml").read_text(encoding="utf-8"))
    rows = metadata.get("files", []) if isinstance(metadata, dict) else []
    if not isinstance(rows, list) or not rows:
        raise RuntimeError("Mac update metadata has no files")
    names = set()
    for row in rows:
        name = row.get("url") if isinstance(row, dict) else None
        if name not in {"Jenny-arm64.zip", "Jenny-arm64.dmg"}:
            raise RuntimeError("Mac update metadata references an unexpected file")
        names.add(name)
        with (dist / name).open("rb") as source:
            digest = base64.b64encode(hashlib.file_digest(source, "sha512").digest()).decode()
        if row.get("sha512") != digest:
            raise RuntimeError("Mac update metadata SHA512 mismatch")
        # electron-builder guarantees SHA512; size is target-dependent metadata.
        if "size" in row and row["size"] != (dist / name).stat().st_size:
            raise RuntimeError("Mac update metadata size mismatch")
    if "Jenny-arm64.zip" not in names:
        raise RuntimeError("Mac update metadata is missing the ZIP")


def verify_signing_posture(target: Path, *, label: str = "Mac binary") -> None:
    """Fail if *target* was Developer-ID signed while signing is gated off (JB-117/153)."""
    if os.environ.get("JENNY_ENABLE_MACOS_SIGNING", "").strip().lower() == "true":
        return
    proc = subprocess.run(
        ["codesign", "-dvv", str(target)],
        capture_output=True, text=True, check=False, timeout=30,
    )
    info = f"{getattr(proc, 'stdout', '') or ''}\n{getattr(proc, 'stderr', '') or ''}"
    if "Authority=Developer ID" in info:
        raise RuntimeError(
            f"{label} is Developer-ID signed while JENNY_ENABLE_MACOS_SIGNING is not enabled (JB-069/JB-117)"
        )


def verify_sidecar_signing_posture(sidecar_binary: Path) -> None:
    """Fail if the PyInstaller sidecar was Developer-ID signed while signing is gated off (JB-117)."""
    verify_signing_posture(sidecar_binary, label="Mac sidecar")


def verify_asar_integrity_plist(app: Path, expected_hash: str) -> None:
    """Fail unless Info.plist records the SHA-256 of the packaged app.asar header (JB-293)."""
    with (app / "Contents" / "Info.plist").open("rb") as handle:
        info = plistlib.load(handle)
    record = info.get("ElectronAsarIntegrity")
    if not isinstance(record, dict):
        raise RuntimeError("Mac Info.plist has no ElectronAsarIntegrity record")
    entry = record.get("Resources/app.asar")
    if not isinstance(entry, dict):
        raise RuntimeError("Mac ElectronAsarIntegrity has no Resources/app.asar entry")
    if str(entry.get("algorithm", "")).upper() != "SHA256":
        raise RuntimeError(f"Unexpected Mac ASAR integrity algorithm {entry.get('algorithm')}")
    if str(entry.get("hash", "")).lower() != expected_hash.lower():
        raise RuntimeError(
            f"Mac ASAR integrity hash mismatch: embedded={entry.get('hash')} actual={expected_hash}"
        )


def verify_electron_integrity(app: Path, resources: Path) -> None:
    """Check the Electron fuses of the app bundle and its ASAR integrity record (JB-293)."""
    subprocess.run(
        ["node", str(FUSE_VERIFIER), "--platform", "mac", "--target", str(app)],
        check=True, timeout=60,
    )
    hashed = subprocess.run(
        ["node", str(FUSE_VERIFIER), "--asar-hash", str(resources / "app.asar")],
        capture_output=True, text=True, check=True, timeout=60,
    )
    verify_asar_integrity_plist(app, hashed.stdout.strip())


def verify_release(root: Path = ROOT) -> None:
    if sys.platform != "darwin" or platform.machine() != "arm64":
        raise RuntimeError("Mac release verification requires a native arm64 macOS host")
    dist = root / "dist"
    app = dist / "mac-arm64" / "Jenny.app"
    resources = app / "Contents" / "Resources"
    log_path = dist / "macos-verification.log"
    archives = [dist / "Jenny-arm64.dmg", dist / "Jenny-arm64.zip", dist / "latest-mac.yml"]
    for path in [*archives, resources / "app.asar", app / "Contents/MacOS/Jenny"]:
        require_file(path)
    artifact, _ = smoke._validate_packaged_artifact(resources, log_path=log_path)
    verify_sidecar_signing_posture(artifact)
    verify_signing_posture(app, label="Mac app bundle")
    verify_electron_integrity(app, resources)
    for binary in [app / "Contents/MacOS/Jenny", artifact]:
        subprocess.run(["lipo", str(binary), "-verify_arch", "arm64"], check=True, timeout=30)
    subprocess.run([
        "node", "-e",
        "const a=require('@electron/asar'); for(const p of ['preload.bundle.js','index.html']) "
        "{if(!a.extractFile(process.argv[1],p).length) throw Error('Empty '+p);}",
        str(resources / "app.asar"),
    ], check=True, timeout=60)
    smoke._run_packaged_launch_probe(resources, artifact, log_path=log_path, timeout_seconds=60)
    smoke._run_packaged_sidecar_initialize_probe(artifact, log_path=log_path, timeout_seconds=90)
    verify_zip(archives[1], app)
    verify_update_metadata(dist)
    subprocess.run(["hdiutil", "verify", str(archives[0])], check=True, timeout=120)


def main() -> int:
    try:
        verify_release()
    except (OSError, RuntimeError, KeyError, json.JSONDecodeError, zipfile.BadZipFile,
            yaml.YAMLError, plistlib.InvalidFileException, subprocess.SubprocessError) as error:
        print(f"FAIL: macOS release verification: {error}")
        return 1
    print("PASS: Apple Silicon release archives, fuses, ASAR integrity, preload, provenance, "
          "and sidecar initialize")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
