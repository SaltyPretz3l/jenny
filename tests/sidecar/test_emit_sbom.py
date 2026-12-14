from __future__ import annotations

import base64
import importlib.util
import json
import sys
import uuid
from pathlib import Path
from types import ModuleType

import pytest


def _load_module() -> ModuleType:
    script = Path(__file__).resolve().parents[2] / "scripts" / "packaging" / "emit_sbom.py"
    name = "test_loader_emit_sbom_hygiene"
    spec = importlib.util.spec_from_file_location(name, script)
    if spec is None or spec.loader is None:
        raise RuntimeError("unable to load emit_sbom.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def test_independent_sboms_have_unique_rfc4122_serial_numbers(tmp_path: Path) -> None:
    module = _load_module()
    missing_lock = tmp_path / "missing-lock.txt"

    first = module.build_sbom(lock_path=missing_lock, package_version="1.0.0")
    second = module.build_sbom(lock_path=missing_lock, package_version="1.0.0")

    first_serial = str(first["serialNumber"])
    second_serial = str(second["serialNumber"])
    assert first_serial != second_serial
    assert first_serial.startswith("urn:uuid:")
    assert second_serial.startswith("urn:uuid:")
    assert uuid.UUID(first_serial.removeprefix("urn:uuid:")).version == 4
    assert uuid.UUID(second_serial.removeprefix("urn:uuid:")).version == 4


def _managed_python_components(sbom: dict[str, object]) -> list[dict[str, object]]:
    return [
        component
        for component in sbom["components"]
        if component["name"] == "CPython embeddable runtime"
    ]


def _metadata_properties(sbom: dict[str, object]) -> dict[str, str]:
    return {
        property_["name"]: property_["value"]
        for property_ in sbom["metadata"]["properties"]
    }


def test_explicit_managed_runtime_inclusion_is_host_independent() -> None:
    module = _load_module()

    sbom = module.build_sbom(include_managed_runtime=True, sys_platform="darwin")

    assert [component["version"] for component in _managed_python_components(sbom)] == ["3.13.14"]
    assert any(
        property_["value"] == "managed-python-runtime"
        for component in sbom["components"]
        for property_ in component.get("properties", [])
    )


@pytest.mark.parametrize(
    ("sys_platform", "expected_versions"),
    [("linux", ["3.13.15"]), ("darwin", [])],
)
def test_managed_runtime_default_is_platform_selected(
    sys_platform: str,
    expected_versions: list[str],
) -> None:
    module = _load_module()

    sbom = module.build_sbom(sys_platform=sys_platform)

    assert [component["version"] for component in _managed_python_components(sbom)] == expected_versions
    properties = _metadata_properties(sbom)
    property_name = "jenny:sha256:runtime-bundle-contract"
    if expected_versions:
        contract_path = module.python_runtime_bundle_contract(sys_platform)
        assert properties[property_name] == module._sha256_file(contract_path)
    else:
        assert property_name not in properties


def _write_hosted_inputs(tmp_path: Path) -> tuple[Path, Path]:
    python_lock = tmp_path / "requirements-lock.txt"
    python_lock.write_text(
        "# comment\nhttpx==0.28.1 \\\n    --hash=sha256:" + "a" * 64 + "\n",
        encoding="utf-8",
    )
    node_lock = tmp_path / "package-lock.json"
    digest = "sha512-" + base64.b64encode(bytes(range(64))).decode("ascii")
    node_lock.write_text(
        json.dumps(
            {
                "lockfileVersion": 3,
                "packages": {
                    "": {"name": "jenny", "version": "1.0.0"},
                    "node_modules/ajv": {"version": "8.20.0", "integrity": digest},
                    "node_modules/@xterm/xterm": {"version": "6.0.0"},
                    "node_modules/a/node_modules/ajv": {"version": "6.0.0"},
                    "node_modules/eslint": {"version": "9.0.0", "dev": True},
                    "node_modules/self": {"resolved": "packages/self", "link": True},
                },
            }
        ),
        encoding="utf-8",
    )
    return python_lock, node_lock


def test_hosted_sbom_covers_both_lock_files_and_skips_dev_and_links(tmp_path: Path) -> None:
    module = _load_module()
    python_lock, node_lock = _write_hosted_inputs(tmp_path)

    sbom = module.build_hosted_sbom(
        python_lock=python_lock, node_lock=node_lock, package_version="2.3.4"
    )

    assert sbom["bomFormat"] == "CycloneDX"
    assert sbom["specVersion"] == "1.5"
    assert sbom["metadata"]["component"] == {
        "type": "application",
        "name": "jenny-hosted-image-inputs",
        "version": "2.3.4",
    }
    purls = sorted(component["purl"] for component in sbom["components"])
    assert purls == [
        "pkg:npm/%40xterm/xterm@6.0.0",
        "pkg:npm/ajv@6.0.0",
        "pkg:npm/ajv@8.20.0",
        "pkg:pypi/httpx@0.28.1",
    ]
    ajv = next(c for c in sbom["components"] if c["purl"] == "pkg:npm/ajv@8.20.0")
    assert ajv["hashes"] == [{"alg": "SHA-512", "content": bytes(range(64)).hex()}]
    properties = _metadata_properties(sbom)
    assert properties["jenny:lock-sha256:hosted-python-runtime"] == module._sha256_file(python_lock)
    assert properties["jenny:lock-sha256:hosted-node-runtime"] == module._sha256_file(node_lock)


def test_hosted_sbom_command_writes_the_requested_path_only(tmp_path: Path) -> None:
    module = _load_module()
    output = tmp_path / "evidence" / "hosted-sbom.json"

    assert module.main(["--hosted-inputs", "--output", str(output)]) == 0

    document = json.loads(output.read_text(encoding="utf-8"))
    assert document["metadata"]["component"]["name"] == "jenny-hosted-image-inputs"
    ecosystems = {component["purl"].split("/")[0] for component in document["components"]}
    assert ecosystems == {"pkg:npm", "pkg:pypi"}


def test_default_command_still_emits_the_sidecar_document(tmp_path: Path) -> None:
    module = _load_module()
    output = tmp_path / "sidecar-sbom.json"

    assert module.main(["--output", str(output)]) == 0

    assert json.loads(output.read_text(encoding="utf-8"))["metadata"]["component"]["name"] == "jenny-sidecar"
