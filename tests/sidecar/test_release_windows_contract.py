# new-test-file: scripts/packaging/verify_windows_release.py is a new release gate (JB-292) with no existing test surface
from __future__ import annotations

import importlib
import importlib.util
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
HELPER_NAMES = ("jenny-launch.exe", "jenny-team-bridge.exe", "jenny-toolchain.exe", "jenny-computer.exe")


def load_verifier():
    path = ROOT / "scripts" / "packaging" / "verify_windows_release.py"
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def build_tree(root: Path) -> Path:
    unpacked = root / "dist" / "win-unpacked"
    sidecar = unpacked / "resources" / "sidecar"
    sidecar.mkdir(parents=True)
    (unpacked / "Jenny.exe").write_bytes(b"exe")
    (unpacked / "resources" / "app.asar").write_bytes(b"asar")
    for name in HELPER_NAMES:
        (sidecar / name).write_bytes(b"helper")
    return unpacked / "resources"


class Recorder:
    """Stands in for the smoke helpers and the helper `--version` subprocess calls."""

    def __init__(self, verifier, monkeypatch, tmp_path: Path, version_lines=None):
        self.calls: list[tuple] = []
        self.version_lines = dict(version_lines or {})
        self.resources = build_tree(tmp_path)
        self.artifact = self.resources / "sidecar" / "sidecar.exe"
        monkeypatch.setattr(verifier.sys, "platform", "win32")
        monkeypatch.setattr(verifier.smoke, "_validate_packaged_artifact", self.validate)
        monkeypatch.setattr(verifier.smoke, "_run_packaged_launch_probe", self.launch)
        monkeypatch.setattr(verifier.smoke, "_run_packaged_sidecar_initialize_probe", self.initialize)
        monkeypatch.setattr(verifier.subprocess, "run", self.run)

    def validate(self, resources, *, log_path):
        self.calls.append(("validate", resources, log_path))
        return self.artifact, None

    def launch(self, resources, artifact, *, log_path, timeout_seconds):
        self.calls.append(("launch", resources, artifact, log_path, timeout_seconds))

    def initialize(self, artifact, *, log_path, timeout_seconds):
        self.calls.append(("initialize", artifact, log_path, timeout_seconds))

    def run(self, argv, **kwargs):
        self.calls.append(("version", Path(argv[0]).name, tuple(argv[1:]), kwargs.get("timeout")))
        name = Path(argv[0]).name
        line = self.version_lines.get(name, EXPECTED[name])
        return subprocess.CompletedProcess(argv, 0, stdout=f"{line}\nextra detail\n", stderr="")


EXPECTED = {
    "jenny-launch.exe": "jenny-launch protocol 1",
    "jenny-team-bridge.exe": "jenny-team-bridge protocol 1",
    "jenny-toolchain.exe": "jenny-toolchain protocol 1",
    "jenny-computer.exe": "jenny-computer protocol 1",
}


def test_helper_expectations_come_from_the_build_scripts(monkeypatch):
    verifier = load_verifier()
    expected = dict(verifier.EXPECTED_HELPER_VERSIONS)
    for module_name, helper in [
        ("build_native_launcher", "jenny-launch.exe"),
        ("build_team_bridge", "jenny-team-bridge.exe"),
        ("build_toolchain", "jenny-toolchain.exe"),
        ("build_computer_helper", "jenny-computer.exe"),
    ]:
        module = importlib.import_module(module_name)
        assert expected[helper] == module.EXPECTED_VERSION_LINE
    assert set(expected) == set(HELPER_NAMES)


def test_verification_refuses_a_non_windows_host(monkeypatch, tmp_path):
    verifier = load_verifier()
    monkeypatch.setattr(verifier.sys, "platform", "linux")
    with pytest.raises(RuntimeError, match="requires a Windows host"):
        verifier.verify_release(tmp_path)


def test_release_is_launch_probed_then_every_helper_reports_its_version(monkeypatch, tmp_path):
    verifier = load_verifier()
    recorder = Recorder(verifier, monkeypatch, tmp_path)
    verifier.verify_release(tmp_path)
    log_path = tmp_path / "dist" / "windows-verification.log"
    kinds = [call[0] for call in recorder.calls]
    assert kinds == ["validate", "launch", "initialize", "version", "version", "version", "version"]
    assert recorder.calls[0] == ("validate", recorder.resources, log_path)
    assert recorder.calls[1] == ("launch", recorder.resources, recorder.artifact, log_path, 60)
    assert recorder.calls[2] == ("initialize", recorder.artifact, log_path, 90)
    versions = {call[1]: call[2:] for call in recorder.calls[3:]}
    assert set(versions) == set(HELPER_NAMES)
    assert all(args[0] == ("--version",) and args[1] for args in versions.values())


@pytest.mark.parametrize("helper", HELPER_NAMES)
def test_a_helper_with_the_wrong_version_line_fails_verification(monkeypatch, tmp_path, helper):
    verifier = load_verifier()
    Recorder(verifier, monkeypatch, tmp_path, {helper: "jenny-other protocol 9"})
    with pytest.raises(RuntimeError, match=f"{helper} --version"):
        verifier.verify_release(tmp_path)


def test_a_helper_that_exits_nonzero_or_is_missing_fails_verification(monkeypatch, tmp_path):
    verifier = load_verifier()
    recorder = Recorder(verifier, monkeypatch, tmp_path)
    monkeypatch.setattr(
        verifier.subprocess, "run",
        lambda argv, **kwargs: subprocess.CompletedProcess(argv, 3, stdout=EXPECTED[Path(argv[0]).name], stderr=""),
    )
    with pytest.raises(RuntimeError, match="exit code 3"):
        verifier.verify_release(tmp_path)
    monkeypatch.setattr(verifier.subprocess, "run", recorder.run)
    (recorder.resources / "sidecar" / "jenny-toolchain.exe").unlink()
    with pytest.raises(RuntimeError, match="jenny-toolchain.exe"):
        verifier.verify_release(tmp_path)


def test_missing_app_or_asar_fails_before_any_probe(monkeypatch, tmp_path):
    verifier = load_verifier()
    recorder = Recorder(verifier, monkeypatch, tmp_path)
    (recorder.resources / "app.asar").unlink()
    with pytest.raises(RuntimeError, match="app.asar"):
        verifier.verify_release(tmp_path)
    assert recorder.calls == []


def test_main_prints_pass_or_fail_and_returns_the_exit_code(monkeypatch, capsys):
    verifier = load_verifier()
    monkeypatch.setattr(verifier, "verify_release", lambda: None)
    assert verifier.main() == 0
    assert capsys.readouterr().out.startswith("PASS: ")

    def broken():
        raise RuntimeError("sidecar did not initialize")

    monkeypatch.setattr(verifier, "verify_release", broken)
    assert verifier.main() == 1
    assert capsys.readouterr().out == "FAIL: Windows release verification: sidecar did not initialize\n"

    def timed_out():
        raise subprocess.TimeoutExpired("jenny-launch.exe", 30)

    monkeypatch.setattr(verifier, "verify_release", timed_out)
    assert verifier.main() == 1
    assert capsys.readouterr().out.startswith("FAIL: Windows release verification: ")


def release_steps(job: str) -> list[dict]:
    data = yaml.safe_load((ROOT / ".github/workflows/release.yml").read_text(encoding="utf-8"))
    return data["jobs"][job]["steps"]


def test_release_workflow_launch_probes_the_windows_build_after_the_fuse_check():
    steps = release_steps("build")
    names = [step.get("name") for step in steps]
    probe = steps[names.index("Verify packaged Windows app launch and sidecar initialize")]
    assert probe["if"] == "runner.os == 'Windows'"
    assert probe["shell"] == "bash"
    assert probe["run"] == "python scripts/packaging/verify_windows_release.py"
    assert "continue-on-error" not in probe
    fuses = names.index("Verify Windows ASAR integrity resource and Electron fuses")
    hand_off = names.index("Hand off verified packages")
    assert fuses < names.index(probe["name"]) < hand_off


def test_release_workflow_checks_linux_fuses_between_the_smoke_and_packaging():
    steps = release_steps("build-linux")
    names = [step.get("name") for step in steps]
    check = steps[names.index("Verify packaged Linux Electron fuses")]
    assert check["run"] == "node scripts/packaging/verify-package-fuses.js --platform linux --dist dist"
    assert "continue-on-error" not in check and "if" not in check
    smoke = names.index("Smoke packaged Linux app")
    packaging = names.index("Build Linux packages without publishing")
    assert smoke < names.index(check["name"]) < packaging
