from __future__ import annotations

import hashlib
import importlib.util
import json
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path
from types import ModuleType

import pytest

from sidecar.ai.tools.builtins.python_runtime import interpreter, pip_bootstrap, runtime_wheelhouse

ROOT = Path(__file__).resolve().parents[2]
WHEEL_FILENAMES = (
    "contourpy-1.4.0-cp313-cp313-win_amd64.whl",
    "cycler-0.12.1-py3-none-any.whl",
    "duckdb-2.0.1-cp312-abi3-win_amd64.whl",
    "fonttools-4.67.0-cp313-cp313-win_amd64.whl",
    "kiwisolver-1.5.1-cp313-cp313-win_amd64.whl",
    "matplotlib-3.10.8-cp313-cp313-win_amd64.whl",
    "numpy-2.4.3-cp313-cp313-win_amd64.whl",
    "packaging-26.3-py3-none-any.whl",
    "pandas-3.0.1-cp313-cp313-win_amd64.whl",
    "pillow-13.0.0-cp313-cp313-win_amd64.whl",
    "pip-26.2-py3-none-any.whl",
    "pyparsing-3.3.3-py3-none-any.whl",
    "python_dateutil-2.9.0.post0-py2.py3-none-any.whl",
    "scipy-1.17.1-cp313-cp313-win_amd64.whl",
    "seaborn-0.13.2-py3-none-any.whl",
    "six-1.17.0-py2.py3-none-any.whl",
    "tabulate-0.10.0-py3-none-any.whl",
    "tzdata-2026.5-py2.py3-none-any.whl",
)


def _load_script(relative_path: str, module_suffix: str) -> ModuleType:
    script_path = ROOT / relative_path
    module_name = f"test_python_runtime_bundle_{module_suffix}"
    spec = importlib.util.spec_from_file_location(module_name, script_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"unable to load script: {script_path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


def _parse_lock_fixture(
    tmp_path: Path,
    contents: str,
    module_suffix: str,
) -> tuple[dict[str, str], list[str]]:
    checker = _load_script("scripts/checks/check_python_runtime_bundle.py", module_suffix)
    lock_path = tmp_path / "requirements-lock.txt"
    lock_path.write_text(contents, encoding="utf-8")
    return checker._parse_hashed_lock(lock_path)


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _copy_contract_files(target: Path) -> dict[str, object]:
    (target / "config").mkdir(parents=True)
    for relative in (
        "config/python-runtime-bundle-lock.json",
        "requirements-build-lock.txt",
        "requirements-python-runtime-lock.txt",
        "requirements-lock.txt",
        "pyproject.toml",
    ):
        destination = target / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / relative, destination)
    return json.loads(
        (target / "config" / "python-runtime-bundle-lock.json").read_text(encoding="utf-8")
    )


def _file_manifest(directory: Path, manifest_name: str) -> dict[str, str]:
    return {
        path.relative_to(directory).as_posix(): _sha256(path)
        for path in sorted(directory.rglob("*"))
        if path.is_file() and path.name not in {".gitignore", manifest_name}
    }


def _build_valid_bundle(target: Path) -> tuple[Path, Path]:
    contract = _copy_contract_files(target)
    python = contract["python"]
    embed = target / "vendor" / "python-embed"
    wheelhouse = target / "vendor" / "python-runtime-wheels"
    embed.mkdir(parents=True)
    wheelhouse.mkdir(parents=True)
    (embed / "python.exe").write_bytes(b"fake-python")
    (embed / "python313.zip").write_bytes(b"fake-stdlib")
    (embed / "python313._pth").write_text(
        "python313.zip\n.\nLib/site-packages\nimport site\n",
        encoding="utf-8",
    )
    for filename in WHEEL_FILENAMES:
        (wheelhouse / filename).write_bytes(filename.encode("utf-8"))

    contract_path = target / "config" / "python-runtime-bundle-lock.json"
    build_lock = target / str(contract["build_lock"])
    runtime_lock = target / str(contract["runtime_lock"])
    common = {
        "schema_version": 1,
        "contract_sha256": _sha256(contract_path),
        "build_lock_sha256": _sha256(build_lock),
        "runtime_lock_sha256": _sha256(runtime_lock),
        "python_version": python["version"],
        "platform": python["platform"],
        "abi": python["abi"],
    }
    embed_manifest_name = str(contract["embed_manifest"])
    wheel_manifest_name = str(contract["wheelhouse_manifest"])
    (embed / embed_manifest_name).write_text(
        json.dumps(
            {
                **common,
                "distribution": "cpython-embeddable",
                "source_url": python["embed_url"],
                "source_sha256": python["embed_sha256"],
                "files": _file_manifest(embed, embed_manifest_name),
            }
        ),
        encoding="utf-8",
    )
    (wheelhouse / wheel_manifest_name).write_text(
        json.dumps(
            {
                **common,
                "runtime_packages": contract["runtime_packages"],
                "bootstrap_packages": contract["bootstrap_packages"],
                "files": _file_manifest(wheelhouse, wheel_manifest_name),
            }
        ),
        encoding="utf-8",
    )
    return embed, wheelhouse


def test_bundle_keep_file_is_written_with_lf_endings(tmp_path: Path) -> None:
    builder = _load_script("scripts/build-python-runtime-bundle.py", "builder_keep_file")
    builder._copy_keep_file(tmp_path / "vendor")
    written = (tmp_path / "vendor" / ".gitignore").read_bytes()
    # The Docker packaged smoke snapshots on-disk bytes; a CRLF keep file made its sidecar "dirty".
    assert written == b"*\n!.gitignore\n"
    tracked = (ROOT / "vendor" / "python-embed" / ".gitignore").read_bytes()
    assert tracked == written


def test_bundle_contract_pins_cpython_and_build_backend() -> None:
    contract = json.loads(
        (ROOT / "config" / "python-runtime-bundle-lock.json").read_text(encoding="utf-8")
    )

    assert contract["python"]["version"] == "3.13.14"
    assert contract["python"]["platform"] == "win_amd64"
    assert contract["python"]["embed_sha256"] == (
        "90b4e5b9898b72d744650524bff92377c367f44bd5fbd09e3148656c080ad907"
    )
    build_lock = (ROOT / "requirements-build-lock.txt").read_text(encoding="utf-8")
    assert "pip==26.2" in build_lock
    assert "setuptools==84.2.1" in build_lock
    assert "wheel==0.47.0" in build_lock


def test_parse_hashed_lock_accepts_multi_hash_marker_record(tmp_path: Path) -> None:
    pins, errors = _parse_lock_fixture(
        tmp_path,
        "Example_Name==1.2.3 ; sys_platform == 'darwin' \\\n"
        f"    --hash=sha256:{'a' * 64} \\\n"
        f"    --hash=sha256:{'b' * 64}\n"
        "    # via example-parent\n",
        "checker_hash_multi",
    )

    assert pins == {"example-name": "1.2.3"}
    assert errors == []


def test_parse_hashed_lock_rejects_malformed_second_hash(tmp_path: Path) -> None:
    pins, errors = _parse_lock_fixture(
        tmp_path,
        "example==1.2.3 \\\n"
        f"    --hash=sha256:{'a' * 64} \\\n"
        "    --hash=sha256:not-a-valid-digest\n",
        "checker_hash_second",
    )

    assert pins == {"example": "1.2.3"}
    assert any(
        "unexpected line inside the record for example==1.2.3" in error
        and "--hash=sha256:not-a-valid-digest" in error
        for error in errors
    )
    assert any(
        "unparseable line" in error and "--hash=sha256:not-a-valid-digest" in error
        for error in errors
    )


def test_parse_hashed_lock_rejects_pin_without_hashes(tmp_path: Path) -> None:
    pins, errors = _parse_lock_fixture(
        tmp_path,
        "example==1.2.3\n    # via example-parent\n",
        "checker_hash_missing",
    )

    assert pins == {"example": "1.2.3"}
    assert errors == ["requirements lock pin has no SHA-256 hash: example==1.2.3"]


def test_parse_hashed_lock_rejects_hash_after_pin_without_continuation(
    tmp_path: Path,
) -> None:
    pins, errors = _parse_lock_fixture(
        tmp_path,
        "example==1.2.3\n" f"    --hash=sha256:{'a' * 64}\n",
        "checker_hash_without_pin_continuation",
    )

    assert pins == {"example": "1.2.3"}
    assert "requirements lock pin has no SHA-256 hash: example==1.2.3" in errors
    assert any("unparseable line" in error and "--hash=sha256:" in error for error in errors)


def test_parse_hashed_lock_rejects_option_inside_record(tmp_path: Path) -> None:
    pins, errors = _parse_lock_fixture(
        tmp_path,
        "example==1.2.3 \\\n"
        "    --index-url https://evil.example\n"
        f"    --hash=sha256:{'a' * 64}\n",
        "checker_option_inside_record",
    )

    assert pins == {"example": "1.2.3"}
    assert any(
        "unexpected line inside the record for example==1.2.3" in error
        and "--index-url https://evil.example" in error
        for error in errors
    )


def test_parse_hashed_lock_rejects_orphan_second_hash(tmp_path: Path) -> None:
    orphan_hash = f"--hash=sha256:{'b' * 64}"
    pins, errors = _parse_lock_fixture(
        tmp_path,
        "example==1.2.3 \\\n"
        f"    --hash=sha256:{'a' * 64}\n"
        f"    {orphan_hash}\n",
        "checker_orphan_second_hash",
    )

    assert pins == {"example": "1.2.3"}
    assert any("unparseable line" in error and orphan_hash in error for error in errors)


def test_parse_hashed_lock_records_unparseable_same_line_hash_pin(tmp_path: Path) -> None:
    pins, errors = _parse_lock_fixture(
        tmp_path,
        f"setuptools==83.0.0 --hash=sha256:{'a' * 64}\n",
        "checker_same_line_hash_pin",
    )

    assert pins["setuptools"] == "83.0.0"
    assert "requirements lock has an unparseable line: setuptools==83.0.0 --hash=" in (
        "\n".join(errors)
    )


def test_parse_hashed_lock_accepts_uppercase_hash(tmp_path: Path) -> None:
    pins, errors = _parse_lock_fixture(
        tmp_path,
        "example==1.2.3 \\\n" f"    --hash=sha256:{'A' * 64}\n",
        "checker_uppercase_hash",
    )

    assert pins == {"example": "1.2.3"}
    assert errors == []


@pytest.mark.parametrize(
    "lock_name",
    [
        "requirements-lock.txt",
        "requirements-build-lock.txt",
        "requirements-python-runtime-lock.txt",
    ],
)
def test_parse_hashed_lock_accepts_repository_locks(lock_name: str) -> None:
    checker = _load_script(
        "scripts/checks/check_python_runtime_bundle.py",
        f"checker_repository_{lock_name}",
    )

    pins, errors = checker._parse_hashed_lock(ROOT / lock_name)

    assert pins
    assert errors == []


def test_parse_hashed_lock_rejects_duplicate_pin(tmp_path: Path) -> None:
    pins, errors = _parse_lock_fixture(
        tmp_path,
        "Example_Name==1.2.3 \\\n"
        f"    --hash=sha256:{'a' * 64}\n"
        "example-name==2.0.0 \\\n"
        f"    --hash=sha256:{'b' * 64}\n",
        "checker_hash_duplicate",
    )

    assert pins == {"example-name": "2.0.0"}
    assert errors == ["requirements lock contains duplicate pin: example-name"]


def test_parse_hashed_lock_accepts_legacy_one_hash_format(tmp_path: Path) -> None:
    pins, errors = _parse_lock_fixture(
        tmp_path,
        "legacy_package==4.5.6 \\\n"
        f"    --hash=sha256:{'c' * 64}\n",
        "checker_hash_legacy",
    )

    assert pins == {"legacy-package": "4.5.6"}
    assert errors == []


def test_bundle_checker_accepts_exact_manifest_and_lock_fixture(tmp_path: Path) -> None:
    checker = _load_script("scripts/checks/check_python_runtime_bundle.py", "checker_valid")
    embed, wheelhouse = _build_valid_bundle(tmp_path)

    assert checker.validate_python_runtime_bundle(
        tmp_path,
        embed_dir=embed,
        wheelhouse_dir=wheelhouse,
        probe_python=False,
    ) == []


def test_bundle_checker_rejects_corrupt_wheel(tmp_path: Path) -> None:
    checker = _load_script("scripts/checks/check_python_runtime_bundle.py", "checker_corrupt")
    embed, wheelhouse = _build_valid_bundle(tmp_path)
    (wheelhouse / WHEEL_FILENAMES[0]).write_bytes(b"tampered")

    violations = checker.validate_python_runtime_bundle(
        tmp_path,
        embed_dir=embed,
        wheelhouse_dir=wheelhouse,
        probe_python=False,
    )

    assert any("checksum mismatch" in violation for violation in violations)


@pytest.mark.parametrize(
    "rejected_wheel",
    [
        "duckdb-2.0.1-cp314-abi3-win_amd64.whl",
        "duckdb-2.0.1-cp312-abi3-manylinux_2_17_x86_64.whl",
        "duckdb-2.0.1-pp312-abi3-win_amd64.whl",
        "duckdb-2.0.1-cp3x-abi3-win_amd64.whl",
    ],
)
def test_bundle_checker_rejects_stable_abi_wheel_outside_the_target(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    rejected_wheel: str,
) -> None:
    checker = _load_script("scripts/checks/check_python_runtime_bundle.py", "checker_abi3")
    monkeypatch.setattr(
        sys.modules[__name__],
        "WHEEL_FILENAMES",
        tuple(
            rejected_wheel if name.startswith("duckdb-") else name for name in WHEEL_FILENAMES
        ),
    )
    embed, wheelhouse = _build_valid_bundle(tmp_path)

    violations = checker.validate_python_runtime_bundle(
        tmp_path,
        embed_dir=embed,
        wheelhouse_dir=wheelhouse,
        probe_python=False,
    )

    assert f"python runtime wheel targets the wrong platform: {rejected_wheel}" in violations


def test_bundle_checker_fails_closed_when_generated_resources_are_absent(
    tmp_path: Path,
) -> None:
    checker = _load_script("scripts/checks/check_python_runtime_bundle.py", "checker_missing")
    _copy_contract_files(tmp_path)

    violations = checker.validate_python_runtime_bundle(tmp_path, probe_python=False)

    assert any("manifest is missing or invalid" in violation for violation in violations)


def test_builder_enables_site_packages_idempotently(tmp_path: Path) -> None:
    builder = _load_script("scripts/build-python-runtime-bundle.py", "builder_path")
    path_file = tmp_path / "python313._pth"
    path_file.write_text("python313.zip\n.\n#import site\n", encoding="utf-8")

    builder._enable_embedded_site_packages(path_file)
    builder._enable_embedded_site_packages(path_file)

    assert path_file.read_text(encoding="utf-8").splitlines() == [
        "python313.zip",
        ".",
        "Lib/site-packages",
        "import site",
    ]


@pytest.mark.parametrize("member", ["../escape", "/absolute", "folder/../escape"])
def test_builder_rejects_archive_path_escape(member: str) -> None:
    builder = _load_script("scripts/build-python-runtime-bundle.py", f"builder_escape_{len(member)}")

    with pytest.raises(RuntimeError, match="unsafe path"):
        builder._safe_member_path(member)


def test_builder_download_command_is_hash_locked_to_cp313_win_amd64(
    tmp_path: Path,
    monkeypatch,
) -> None:
    builder = _load_script("scripts/build-python-runtime-bundle.py", "builder_pip")
    observed: list[str] = []

    def _fake_run(command, **kwargs):
        del kwargs
        observed.extend(command)
        return subprocess.CompletedProcess(command, 0)

    monkeypatch.setattr(builder.subprocess, "run", _fake_run)
    builder._run_pip_download(
        "python",
        tmp_path / "runtime-lock.txt",
        tmp_path / "wheels",
        {"platform": "win_amd64", "version": "3.13.14", "abi": "cp313"},
    )

    assert "--require-hashes" in observed
    assert "--only-binary=:all:" in observed
    assert observed[observed.index("--platform") + 1] == "win_amd64"
    assert observed[observed.index("--abi") + 1] == "cp313"


def test_embeddable_runtime_is_copied_instead_of_invoking_venv(tmp_path: Path) -> None:
    source = tmp_path / "python-embed"
    source.mkdir()
    (source / "python.exe").write_bytes(b"python")
    (source / "python313._pth").write_text("python313.zip\n", encoding="utf-8")
    (source / interpreter.EMBED_MANIFEST_FILENAME).write_text("{}", encoding="utf-8")
    staging = tmp_path / "runtime.build"

    assert interpreter._is_bundled_embeddable_interpreter(source / "python.exe")
    copied_python = interpreter._copy_embeddable_runtime(source / "python.exe", staging)

    assert copied_python == staging / "python.exe"
    assert copied_python.read_bytes() == b"python"


def test_embeddable_runtime_bootstraps_pip_from_verified_wheel(
    tmp_path: Path,
    monkeypatch,
) -> None:
    runtime = tmp_path / "runtime"
    runtime.mkdir()
    python_executable = runtime / "python.exe"
    python_executable.write_bytes(b"python")
    wheelhouse = tmp_path / "wheels"
    wheelhouse.mkdir()
    pip_wheel = wheelhouse / "pip-26.2-py3-none-any.whl"
    with zipfile.ZipFile(pip_wheel, "w") as archive:
        archive.writestr("pip/__init__.py", "")
        archive.writestr("pip-26.2.dist-info/METADATA", "Name: pip\nVersion: 26.2\n")
    # The probe seam carries a failure detail now, not a bare bool, so the
    # bootstrap error can name its own cause. Same two-step contract: pip is
    # absent before extraction and present after it.
    availability = iter(((False, "pip probe exited 1"), (True, "")))
    monkeypatch.setattr(
        pip_bootstrap, "_probe_pip", lambda _python, **_kwargs: next(availability)
    )

    pip_bootstrap._ensure_offline_pip(python_executable, wheelhouse)

    assert (runtime / "Lib" / "site-packages" / "pip" / "__init__.py").is_file()
    assert (runtime / "Lib" / "site-packages" / "pip-26.2.dist-info" / "METADATA").is_file()


@pytest.mark.parametrize("unsafe_name", ("../escape.py", "safe.py:stream", "CON.txt"))
def test_embeddable_runtime_rejects_unsafe_pip_wheel_paths(
    tmp_path: Path,
    unsafe_name: str,
) -> None:
    pip_wheel = tmp_path / "pip.whl"
    site_packages = tmp_path / "site-packages"
    with zipfile.ZipFile(pip_wheel, "w") as archive:
        archive.writestr(unsafe_name, "unsafe")

    with pytest.raises(interpreter.PythonRuntimeWheelhouseIntegrityError, match="unsafe"):
        interpreter._extract_verified_pip_wheel(
            pip_wheel,
            site_packages,
        )

    assert not site_packages.exists()


def test_runtime_readiness_fingerprint_changes_with_transitive_lock(tmp_path: Path) -> None:
    wheelhouse = tmp_path / "wheelhouse"
    wheelhouse.mkdir()
    manifest = wheelhouse / interpreter.WHEELHOUSE_MANIFEST_FILENAME
    config = {"tools_python_runtime_wheelhouse_dir": str(wheelhouse)}
    manifest.write_text(json.dumps({"runtime_lock_sha256": "a" * 64}), encoding="utf-8")
    first = runtime_wheelhouse._runtime_requirements_fingerprint(config)
    manifest.write_text(json.dumps({"runtime_lock_sha256": "b" * 64}), encoding="utf-8")

    second = runtime_wheelhouse._runtime_requirements_fingerprint(config)

    assert first != second
    assert interpreter._marker_matches_expected(
        {
            "schema_version": interpreter.RUNTIME_MARKER_SCHEMA_VERSION,
            "requirements_fingerprint": first,
            "interpreter_identity": "3.13.14",
            "validated_imports": list(interpreter._REQUIRED_IMPORT_NAMES),
        },
        second,
    ) is False


def _seed_publish_pair(tmp_path: Path) -> tuple[ModuleType, Path, Path, Path]:
    builder = _load_script("scripts/build-python-runtime-bundle.py", "builder_publish")
    embed_destination = tmp_path / "python-embed"
    wheelhouse_destination = tmp_path / "python-runtime-wheels"
    for destination, marker in (
        (embed_destination, "old-embed"),
        (wheelhouse_destination, "old-wheels"),
    ):
        destination.mkdir()
        (destination / "marker.txt").write_text(marker, encoding="utf-8")
    embed_staging = tmp_path / "embed-staging"
    embed_staging.mkdir()
    (embed_staging / "marker.txt").write_text("new-embed", encoding="utf-8")
    return builder, embed_destination, wheelhouse_destination, embed_staging


def test_publish_rolls_both_destinations_back_when_the_second_move_fails(
    tmp_path: Path,
) -> None:
    """The embed and wheelhouse trees are one artifact and must publish together.

    Publishing them with two independent moves let the first succeed and the
    second fail, leaving a new interpreter beside a stale wheelhouse -- a pairing
    no manifest describes and nothing downstream detects.
    """
    builder, embed_destination, wheelhouse_destination, embed_staging = _seed_publish_pair(tmp_path)
    missing_wheelhouse_staging = tmp_path / "wheelhouse-staging-that-was-never-created"

    with pytest.raises(OSError):
        builder._publish_directories(
            (
                (embed_staging, embed_destination),
                (missing_wheelhouse_staging, wheelhouse_destination),
            )
        )

    assert (embed_destination / "marker.txt").read_text(encoding="utf-8") == "old-embed"
    assert (wheelhouse_destination / "marker.txt").read_text(encoding="utf-8") == "old-wheels"


def test_publish_swaps_both_destinations_and_clears_the_backups(tmp_path: Path) -> None:
    builder, embed_destination, wheelhouse_destination, embed_staging = _seed_publish_pair(tmp_path)
    wheelhouse_staging = tmp_path / "wheelhouse-staging"
    wheelhouse_staging.mkdir()
    (wheelhouse_staging / "marker.txt").write_text("new-wheels", encoding="utf-8")

    builder._publish_directories(
        (
            (embed_staging, embed_destination),
            (wheelhouse_staging, wheelhouse_destination),
        )
    )

    assert (embed_destination / "marker.txt").read_text(encoding="utf-8") == "new-embed"
    assert (wheelhouse_destination / "marker.txt").read_text(encoding="utf-8") == "new-wheels"
    for destination in (embed_destination, wheelhouse_destination):
        assert not destination.with_name(f".{destination.name}.previous").exists()
