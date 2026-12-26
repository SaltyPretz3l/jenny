from __future__ import annotations

import importlib.util
import json
import subprocess
from pathlib import Path
from types import ModuleType

from scripts.checks import check_test_coverage_map


def _load_script_module(script_name: str) -> ModuleType:
    script_path = Path(__file__).resolve().parents[2] / "scripts" / "checks" / script_name
    spec = importlib.util.spec_from_file_location(f"test_loader_{script_name}", script_path)
    if spec is None or spec.loader is None:  # pragma: no cover - defensive guard
        raise RuntimeError(f"unable to load script module: {script_name}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _write_lines(path: Path, line_count: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(("line\n" * line_count).rstrip("\n"), encoding="utf-8")


def _write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def test_check_protocol_contract_passes_for_current_protocol(capsys) -> None:
    module = _load_script_module("check_protocol_contract.py")

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 0
    assert "PASS: protocol contract check" in output


def test_check_protocol_contract_fails_when_required_constant_mismatches(
    monkeypatch, capsys
) -> None:
    module = _load_script_module("check_protocol_contract.py")
    monkeypatch.setattr(
        module,
        "parse_string_constants",
        lambda path: {"INITIALIZE_METHOD": "initialize", "CHAT_SEND_METHOD": "wrong"},
    )

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 1
    assert "FAIL: protocol contract drift detected" in output
    assert "CHAT_SEND_METHOD" in output


def test_protocol_contract_fails_closed_on_unsupported_allowlist_shape(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_protocol_contract.py")
    protocol_path = tmp_path / "protocol.py"
    constants = {
        **module.REQUIRED_CONSTANTS,
        "ALLOWED_NOTIFICATION_METHODS": None,
    }
    source = "\n".join(
        f"{name} = {value!r}"
        for name, value in constants.items()
        if value is not None
    )
    protocol_path.write_text(
        f"{source}\nALLOWED_NOTIFICATION_METHODS = frozenset([CHAT_TOKEN_METHOD])\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(module, "PROTOCOL_PATH", protocol_path)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 1
    assert "ALLOWED_NOTIFICATION_METHODS has an unsupported declaration shape" in output


def test_release_metadata_rejects_lookalike_repository_url(monkeypatch) -> None:
    module = _load_script_module("check_release_metadata.py")
    hostile = "https://attacker.example/SaltyPretz3l/jenny.git"
    monkeypatch.setattr(
        module,
        "_package_metadata",
        lambda root: (
            "0.9.1",
            hostile,
            {"dependencies": {"electron-updater": "1"}, "devDependencies": {}},
        ),
    )
    monkeypatch.setattr(module, "_pyproject_version", lambda root: "0.9.1")
    monkeypatch.setattr(module, "_python_api_version", lambda root: "1")
    monkeypatch.setattr(module, "_electron_api_version", lambda root: "1")
    monkeypatch.setattr(module, "_managed_client_versions", lambda root: [])
    monkeypatch.setattr(module, "_managed_uses_app_version", lambda root: True)
    monkeypatch.setattr(
        module,
        "_electron_builder_publish",
        lambda root: (module.EXPECTED_GITHUB_OWNER, module.EXPECTED_GITHUB_REPO, True),
    )
    monkeypatch.setattr(module, "_validate_updater_release_notes", lambda *args, **kwargs: [])

    violations = module.validate_release_metadata(Path("unused-test-root"))

    assert violations == [
        f"package repository {hostile!r} does not point at SaltyPretz3l/jenny"
    ]


def test_release_workflow_same_step_preload_must_precede_builder(
    tmp_path, monkeypatch
) -> None:
    module = _load_script_module("check_release_version_policy.py")
    workflow = tmp_path / "preload.yml"
    workflow.write_text(
        "jobs:\n"
        "  build:\n"
        "    steps:\n"
        "      - run: python scripts/packaging/build_team_bridge.py\n"
        "      - run: python scripts/packaging/build_toolchain.py\n"
        "      - run: python scripts/packaging/build_media_site.py\n"
        "      - run: python scripts/checks/check_media_site.py\n"
        "      - run: npm run build:sketch && npm run build:live-3d\n"
        "      - run: npm run build:remote-pwa\n"
        "      - run: npm exec -- electron-builder && npm run build:preload\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(module, "RELEASE_WORKFLOWS", (Path("preload.yml"),))

    violations = module._validate_release_workflows(tmp_path)

    assert violations == [
        "preload.yml job 'build' runs electron-builder without a preceding "
        "'npm run build:preload' command"
    ]


def test_release_workflow_needs_the_drawing_bundles_before_the_builder(
    tmp_path, monkeypatch
) -> None:
    module = _load_script_module("check_release_version_policy.py")
    workflow = tmp_path / "sketch.yml"
    workflow.write_text(
        "jobs:\n"
        "  build:\n"
        "    steps:\n"
        "      - run: python scripts/packaging/build_team_bridge.py\n"
        "      - run: python scripts/packaging/build_toolchain.py\n"
        "      - run: python scripts/packaging/build_media_site.py\n"
        "      - run: python scripts/checks/check_media_site.py\n"
        "      - run: npm run build:preload\n"
        "      - run: npm run build:remote-pwa\n"
        "      - run: npm exec -- electron-builder\n"
        "  packed:\n"
        "    steps:\n"
        "      - run: npm run pack:release\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(module, "RELEASE_WORKFLOWS", (Path("sketch.yml"),))

    violations = module._validate_release_workflows(tmp_path)

    assert violations == [
        "sketch.yml job 'build' runs electron-builder without a preceding "
        f"'npm run build:{name}' command" for name in ("sketch", "live-3d")
    ]


def test_release_workflow_needs_the_phone_page_before_the_builder(
    tmp_path, monkeypatch
) -> None:
    module = _load_script_module("check_release_version_policy.py")
    workflow = tmp_path / "remote.yml"
    workflow.write_text(
        "jobs:\n"
        "  build:\n"
        "    steps:\n"
        "      - run: python scripts/packaging/build_team_bridge.py\n"
        "      - run: python scripts/packaging/build_toolchain.py\n"
        "      - run: python scripts/packaging/build_media_site.py\n"
        "      - run: python scripts/checks/check_media_site.py\n"
        "      - run: npm run build:preload\n"
        "      - run: npm run build:sketch && npm run build:live-3d\n"
        "      - run: npm exec -- electron-builder\n"
        "  packed:\n"
        "    steps:\n"
        "      - run: npm run pack:release\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(module, "RELEASE_WORKFLOWS", (Path("remote.yml"),))

    violations = module._validate_release_workflows(tmp_path)

    assert violations == [
        "remote.yml job 'build' runs electron-builder without a preceding "
        "'npm run build:remote-pwa' command"
    ]


def test_release_version_policy_semver_matches_release_tool() -> None:
    module = _load_script_module("check_release_version_policy.py")
    valid_versions = (
        "0.9.1",
        "0.9.0",
        "1.0.0-alpha.1",
        "1.0.0-rc.1+build.5",
        "1.0.0+20130313144700",
    )
    invalid_versions = ("01.0.0", "1.0.0-01")

    accepted_invalid = [
        version for version in invalid_versions if module.SEMVER_RE.fullmatch(version)
    ]
    rejected_valid = [
        version for version in valid_versions if not module.SEMVER_RE.fullmatch(version)
    ]

    assert accepted_invalid == []
    assert rejected_valid == []


def test_check_hotspot_size_passes_for_small_hotspot_files(tmp_path, monkeypatch, capsys) -> None:
    module = _load_script_module("check_hotspot_size.py")
    repo_root = tmp_path / "repo"
    for relative_path, cap in module.HOTSPOT_CAPS.items():
        _write_lines(repo_root / relative_path, cap)
    monkeypatch.setattr(module, "ROOT", repo_root)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 0
    assert "PASS: hotspot size check" in output


def test_check_hotspot_size_fails_for_oversized_hotspot_file(tmp_path, monkeypatch, capsys) -> None:
    module = _load_script_module("check_hotspot_size.py")
    repo_root = tmp_path / "repo"
    for relative_path, cap in module.HOTSPOT_CAPS.items():
        _write_lines(repo_root / relative_path, cap)
    relative_path, cap = next(iter(module.HOTSPOT_CAPS.items()))
    _write_lines(repo_root / relative_path, cap + 1)
    monkeypatch.setattr(module, "ROOT", repo_root)

    exit_code = module.main()
    output = capsys.readouterr().out.replace("\\", "/")

    assert exit_code == 1
    assert "FAIL: hotspot size check" in output
    assert f"{relative_path} ({cap + 1} lines, cap {cap})" in output


def test_check_hotspot_size_fails_for_missing_configured_path(tmp_path, monkeypatch, capsys) -> None:
    module = _load_script_module("check_hotspot_size.py")
    relative_path = next(iter(module.HOTSPOT_CAPS))
    monkeypatch.setattr(module, "ROOT", tmp_path)
    monkeypatch.setattr(module, "HOTSPOT_CAPS", {relative_path: 1})

    exit_code = module.main()
    output = capsys.readouterr().out.replace("\\", "/")

    assert exit_code == 1
    assert relative_path in output
    assert "update HOTSPOT_CAPS" in output


def test_dead_code_relative_import_from_nested_entrypoint_is_reachable(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_dead_code_candidates.py")
    entrypoint = tmp_path / "app" / "entry.js"
    used = tmp_path / "app" / "lib" / "used.js"
    _write_lines(used, 1)
    entrypoint.write_text("import './lib/used.js';\n", encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", tmp_path)
    monkeypatch.setattr(module, "ENTRYPOINTS", [entrypoint])

    exit_code = module.main([])
    output = capsys.readouterr().out.replace("\\", "/")

    assert exit_code == 0
    assert "PASS: no obvious dead files found" in output
    assert "app/lib/used.js" not in output


def test_dead_code_traverses_package_script_targets_including_mjs(
    tmp_path, monkeypatch, capsys
) -> None:
    # An npm-script target used to be marked referenced but never walked, so its
    # own imports all read as dead; .mjs targets were not even marked.
    module = _load_script_module("check_dead_code_candidates.py")
    _write_text(
        tmp_path / "package.json",
        json.dumps({"scripts": {"build": "node tools/build.mjs --flag", "host": "node server/main.js"}}),
    )
    _write_text(tmp_path / "tools" / "build.mjs", "import { run } from './lib/run.mjs';\nrun();\n")
    _write_text(tmp_path / "tools" / "lib" / "run.mjs", "export function run() {}\n")
    _write_text(tmp_path / "server" / "main.js", "require('./routes');\n")
    _write_text(tmp_path / "server" / "routes.js", "module.exports = {};\n")
    _write_text(tmp_path / "server" / "orphan.js", "module.exports = {};\n")
    monkeypatch.setattr(module, "ROOT", tmp_path)
    monkeypatch.setattr(module, "ENTRYPOINTS", [tmp_path / "package.json"])
    monkeypatch.setattr(module, "DYNAMIC_ENTRY_GLOBS", ())

    exit_code = module.main([])
    output = capsys.readouterr().out.replace("\\", "/")

    assert exit_code == 0
    assert "WARN: candidate dead files (active source, non-test): 1" in output
    assert "server/orphan.js" in output
    for reached in ("tools/build.mjs", "tools/lib/run.mjs", "server/main.js", "server/routes.js"):
        assert reached not in output


def test_dead_code_models_lazy_scripts_dynamic_globs_and_dirname_joins(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_dead_code_candidates.py")
    entrypoint = tmp_path / "index.html"
    _write_text(entrypoint, '<script src="renderer/shell/boot.js"></script>\n')
    _write_text(
        tmp_path / "renderer" / "shell" / "boot.js",
        "loader.ensureScript({ src: 'renderer/features/lazy-pane.js' });\n"
        "const worker = path.join(__dirname, 'boot-worker.js');\n"
        "import('./dynamic-chunk.js');\n",
    )
    _write_text(tmp_path / "renderer" / "features" / "lazy-pane.js", "window.pane = 1;\n")
    _write_text(tmp_path / "renderer" / "shell" / "boot-worker.js", "postMessage(1);\n")
    _write_text(tmp_path / "renderer" / "shell" / "dynamic-chunk.js", "export default 1;\n")
    _write_text(tmp_path / "locales" / "fr.catalog.js", "window.catalog = {};\n")
    monkeypatch.setattr(module, "ROOT", tmp_path)
    monkeypatch.setattr(module, "ENTRYPOINTS", [entrypoint])
    monkeypatch.setattr(module, "DYNAMIC_ENTRY_GLOBS", ("locales/*.catalog.js",))

    assert module.main(["--strict"]) == 0
    assert "PASS: no obvious dead files found" in capsys.readouterr().out

    # Mutation: without the dynamic glob the catalog is a candidate again.
    monkeypatch.setattr(module, "DYNAMIC_ENTRY_GLOBS", ())
    assert module.main(["--strict"]) == 1
    assert "locales/fr.catalog.js" in capsys.readouterr().out.replace("\\", "/")


def test_dead_code_entrypoints_all_exist() -> None:
    module = _load_script_module("check_dead_code_candidates.py")

    assert [path for path in module.ENTRYPOINTS if not path.is_file()] == []


def test_dead_code_python_policy_entrypoint_reaches_javascript_probe() -> None:
    module = _load_script_module("check_dead_code_candidates.py")
    probe_path = module.ROOT / "scripts" / "checks" / "chat_lifecycle_contract_probe.js"

    assert probe_path in module.collect_references()


def test_dead_code_reports_genuinely_unreferenced_file(tmp_path, monkeypatch, capsys) -> None:
    module = _load_script_module("check_dead_code_candidates.py")
    entrypoint = tmp_path / "index.html"
    orphan = tmp_path / "orphan.js"
    _write_lines(entrypoint, 1)
    _write_lines(orphan, 1)
    monkeypatch.setattr(module, "ROOT", tmp_path)
    monkeypatch.setattr(module, "ENTRYPOINTS", [entrypoint])

    exit_code = module.main([])
    output = capsys.readouterr().out.replace("\\", "/")

    assert exit_code == 0
    assert "WARN: candidate dead files" in output
    assert "orphan.js" in output


def test_dead_code_strict_fails_with_candidate_and_passes_without_one(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_dead_code_candidates.py")
    entrypoint = tmp_path / "index.html"
    orphan = tmp_path / "orphan.js"
    _write_lines(entrypoint, 1)
    _write_lines(orphan, 1)
    monkeypatch.setattr(module, "ROOT", tmp_path)
    monkeypatch.setattr(module, "ENTRYPOINTS", [entrypoint])

    assert module.main(["--strict"]) == 1
    output = capsys.readouterr().out.replace("\\", "/")
    assert "WARN: candidate dead files" in output
    assert "orphan.js" in output

    entrypoint.write_text('<script src="orphan.js"></script>\n', encoding="utf-8")
    assert module.main(["--strict"]) == 0
    assert "PASS: no obvious dead files found" in capsys.readouterr().out


def test_dead_code_ignored_dirs_are_not_candidates(tmp_path, monkeypatch, capsys) -> None:
    module = _load_script_module("check_dead_code_candidates.py")
    entrypoint = tmp_path / "index.html"
    _write_lines(entrypoint, 1)
    ignored_dirs = {
        ".jenny", "artifacts", "coverage", "repomix", "prototypes", "study",
        "llama_server_extract", ".claude",
    }
    for directory in ignored_dirs:
        _write_lines(tmp_path / directory / "orphan.js", 1)
    monkeypatch.setattr(module, "ROOT", tmp_path)
    monkeypatch.setattr(module, "ENTRYPOINTS", [entrypoint])

    exit_code = module.main(["--strict"])
    output = capsys.readouterr().out

    assert exit_code == 0
    assert "PASS: no obvious dead files found" in output
    assert "orphan.js" not in output


def test_check_no_utf8_bom_passes_when_files_are_utf8_without_bom(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_no_utf8_bom.py")
    repo_root = tmp_path / "repo"
    sample_file = repo_root / "sidecar" / "sample.py"
    sample_file.parent.mkdir(parents=True, exist_ok=True)
    sample_file.write_text("print('ok')\n", encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 0
    assert "PASS: no UTF-8 BOM detected" in output


def test_check_no_utf8_bom_fails_when_file_contains_bom(tmp_path, monkeypatch, capsys) -> None:
    module = _load_script_module("check_no_utf8_bom.py")
    repo_root = tmp_path / "repo"
    sample_file = repo_root / "renderer" / "App.tsx"
    sample_file.parent.mkdir(parents=True, exist_ok=True)
    sample_file.write_bytes(module.UTF8_BOM + b"const value = 1;\n")
    monkeypatch.setattr(module, "ROOT", repo_root)

    exit_code = module.main()
    output = capsys.readouterr().out.replace("\\", "/")

    assert exit_code == 1
    assert "FAIL: UTF-8 BOM detected" in output
    assert "renderer/App.tsx" in output


def test_check_no_mojibake_passes_when_canonical_docs_are_clean(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_no_mojibake.py")
    repo_root = tmp_path / "repo"
    (repo_root / "docs" / "manifests").mkdir(parents=True, exist_ok=True)
    for relative_path in module.CANONICAL_DOCS:
        path = repo_root / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("# Clean doc\n", encoding="utf-8")
    (repo_root / "docs" / "manifests" / "ui-ux.md").write_text(
        "# Clean manifest\n", encoding="utf-8"
    )
    monkeypatch.setattr(module, "ROOT", repo_root)

    exit_code = module.main([])
    output = capsys.readouterr().out

    assert exit_code == 0
    assert "PASS: no UTF-8 decoding errors or mojibake markers detected" in output


def test_check_no_mojibake_fails_when_canonical_doc_contains_marker(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_no_mojibake.py")
    repo_root = tmp_path / "repo"
    (repo_root / "docs" / "manifests").mkdir(parents=True, exist_ok=True)
    for relative_path in module.CANONICAL_DOCS:
        path = repo_root / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("# Clean doc\n", encoding="utf-8")
    manifest_path = repo_root / "docs" / "manifests" / "ui-ux.md"
    manifest_path.write_text("broken \u00c3\u00a2\u201a\u00ac marker\n", encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)

    exit_code = module.main([])
    output = capsys.readouterr().out.replace("\\", "/")

    assert exit_code == 1
    assert "FAIL: invalid UTF-8 or mojibake markers detected" in output
    assert "docs/manifests/ui-ux.md:1 contains" in output


def test_check_no_mojibake_fails_when_canonical_doc_contains_common_utf8_latin1_corruption(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_no_mojibake.py")
    repo_root = tmp_path / "repo"
    (repo_root / "docs" / "manifests").mkdir(parents=True, exist_ok=True)
    for relative_path in module.CANONICAL_DOCS:
        path = repo_root / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("# Clean doc\n", encoding="utf-8")
    target = repo_root / "README.md"
    target.write_text("caf\u00c3\u00a9\n", encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)

    exit_code = module.main([])
    output = capsys.readouterr().out

    assert exit_code == 1
    assert r"README.md:1 contains \xc3" in output


def test_check_no_port_bundle_runtime_imports_passes_when_runtime_is_clean(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_no_port_bundle_runtime_imports.py")
    repo_root = tmp_path / "repo"
    sample = repo_root / "renderer" / "App.tsx"
    sample.parent.mkdir(parents=True, exist_ok=True)
    sample.write_text("import { ChatPanel } from './features/chat/ChatPanel';\n", encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 0
    assert "PASS: no runtime imports from PORT_BUNDLES" in output


def test_check_no_port_bundle_runtime_imports_fails_on_runtime_import(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_no_port_bundle_runtime_imports.py")
    repo_root = tmp_path / "repo"
    sample = repo_root / "renderer" / "App.tsx"
    sample.parent.mkdir(parents=True, exist_ok=True)
    sample.write_text(
        "import { Ref } from '../PORT_BUNDLES/ui_salvage_20260304_1550/files/reference/mock';\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(module, "ROOT", repo_root)

    exit_code = module.main()
    output = capsys.readouterr().out.replace("\\", "/")

    assert exit_code == 1
    assert "FAIL: runtime code imports from PORT_BUNDLES" in output
    assert "renderer/App.tsx:1" in output


def test_check_no_raw_html_primitives_scans_active_root_by_default(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_no_raw_html_primitives.py")
    repo_root = tmp_path / "repo"
    (repo_root / "renderer" / "inventory").mkdir(parents=True, exist_ok=True)
    (repo_root / "index.html").write_text('<button type="button">Raw</button>\n', encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)
    monkeypatch.setattr(module, "RENDERER", repo_root / "renderer")
    monkeypatch.setattr(module, "INVENTORY", repo_root / "renderer" / "inventory")
    monkeypatch.setattr(module, "LEGACY_RAW_PRIMITIVE_ALLOWLIST", {}, raising=False)

    exit_code = module.main()
    output = capsys.readouterr().out.replace("\\", "/")

    assert exit_code == 1
    assert "FAIL: raw HTML primitives found outside renderer/inventory" in output
    assert "index.html:1" in output


def test_check_no_raw_html_primitives_scans_root_renderer_create_element(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_no_raw_html_primitives.py")
    repo_root = tmp_path / "repo"
    (repo_root / "renderer" / "inventory").mkdir(parents=True, exist_ok=True)
    sample = repo_root / "renderer" / "shell" / "renderer-workspace-chrome-utils.js"
    sample.parent.mkdir(parents=True, exist_ok=True)
    sample.write_text(
        "export function build(doc) { return doc.createElement('button'); }\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(module, "ROOT", repo_root)
    monkeypatch.setattr(module, "RENDERER", repo_root / "renderer")
    monkeypatch.setattr(module, "INVENTORY", repo_root / "renderer" / "inventory")
    monkeypatch.setattr(module, "LEGACY_RAW_PRIMITIVE_ALLOWLIST", {}, raising=False)

    exit_code = module.main()
    output = capsys.readouterr().out.replace("\\", "/")

    assert exit_code == 1
    assert "renderer/shell/renderer-workspace-chrome-utils.js:1" in output


def test_check_changed_target_test_map_passes_with_valid_mapping(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_changed_target_test_map.py")
    repo_root = tmp_path / "repo"
    checks_dir = repo_root / "scripts" / "checks"
    checks_dir.mkdir(parents=True, exist_ok=True)

    (repo_root / "sidecar" / "ai" / "engines").mkdir(parents=True, exist_ok=True)
    (repo_root / "tests" / "sidecar" / "ai" / "engines").mkdir(parents=True, exist_ok=True)
    (repo_root / "tests" / "sidecar" / "ai" / "engines" / "test_factory.py").write_text(
        "def test_stub() -> None:\n    assert True\n",
        encoding="utf-8",
    )

    mapping = {
        "required_target_prefixes": ["sidecar/ai/engines/"],
        "rules": [
            {
                "target_prefixes": ["sidecar/ai/engines/"],
                "required_tests": ["tests/sidecar/ai/engines/test_factory.py"],
            }
        ],
    }
    map_path = checks_dir / "changed_target_test_map.json"
    map_path.write_text(json.dumps(mapping), encoding="utf-8")

    monkeypatch.setattr(module, "ROOT", repo_root)
    monkeypatch.setattr(module, "MAP_PATH", map_path)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 0
    assert "PASS: changed-target test mapping contract" in output


def test_check_changed_target_test_map_fails_when_required_prefix_is_uncovered(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_changed_target_test_map.py")
    repo_root = tmp_path / "repo"
    checks_dir = repo_root / "scripts" / "checks"
    checks_dir.mkdir(parents=True, exist_ok=True)
    map_path = checks_dir / "changed_target_test_map.json"
    map_path.write_text(
        json.dumps(
            {
                "required_target_prefixes": ["sidecar/ai/engines/"],
                "rules": [
                    {
                        "target_prefixes": ["sidecar/ai/tools/"],
                        "required_tests": ["tests/sidecar/ai/tools/test_executor.py"],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    monkeypatch.setattr(module, "ROOT", repo_root)
    monkeypatch.setattr(module, "MAP_PATH", map_path)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 1
    assert "FAIL: changed-target test mapping contract" in output
    assert "no rule covers required target prefix: sidecar/ai/engines/" in output


def test_check_changed_target_test_map_rejects_partial_prefix_matches(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_changed_target_test_map.py")
    repo_root = tmp_path / "repo"
    checks_dir = repo_root / "scripts" / "checks"
    checks_dir.mkdir(parents=True, exist_ok=True)
    map_path = checks_dir / "changed_target_test_map.json"
    map_path.write_text(
        json.dumps(
            {
                "required_target_prefixes": ["sidecar/ai/engines/"],
                "rules": [
                    {
                        "target_prefixes": ["sidecar/ai/eng"],
                        "required_tests": ["tests/sidecar/ai/tools/test_executor.py"],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    monkeypatch.setattr(module, "ROOT", repo_root)
    monkeypatch.setattr(module, "MAP_PATH", map_path)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 1
    assert "no rule covers required target prefix: sidecar/ai/engines/" in output


def test_check_changed_target_test_map_requires_python_tests_under_sidecar_tests_root(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_changed_target_test_map.py")
    repo_root = tmp_path / "repo"
    checks_dir = repo_root / "scripts" / "checks"
    checks_dir.mkdir(parents=True, exist_ok=True)
    map_path = checks_dir / "changed_target_test_map.json"
    map_path.write_text(
        json.dumps(
            {
                "required_target_prefixes": ["sidecar/ai/tools/"],
                "rules": [
                    {
                        "target_prefixes": ["sidecar/ai/tools/"],
                        "required_tests": ["tests/other/test_misc.txt"],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    monkeypatch.setattr(module, "ROOT", repo_root)
    monkeypatch.setattr(module, "MAP_PATH", map_path)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 1
    assert "test path must be a pytest under tests/sidecar/ or node test under tests/" in output


def test_check_changed_target_test_map_accepts_root_node_tests_for_electron_paths(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_changed_target_test_map.py")
    repo_root = tmp_path / "repo"
    checks_dir = repo_root / "scripts" / "checks"
    checks_dir.mkdir(parents=True, exist_ok=True)
    node_test = repo_root / "tests" / "backend-service-utils.test.js"
    node_test.parent.mkdir(parents=True, exist_ok=True)
    (repo_root / "services").mkdir(parents=True, exist_ok=True)
    node_test.write_text("'use strict';\n", encoding="utf-8")
    map_path = checks_dir / "changed_target_test_map.json"
    map_path.write_text(
        json.dumps(
            {
                "required_target_prefixes": ["services/"],
                "rules": [
                    {
                        "target_prefixes": ["services/"],
                        "required_tests": ["tests/backend-service-utils.test.js"],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    monkeypatch.setattr(module, "ROOT", repo_root)
    monkeypatch.setattr(module, "MAP_PATH", map_path)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 0
    assert "PASS: changed-target test mapping contract" in output


def test_check_changed_target_test_map_fails_on_a_deleted_target(
    tmp_path, monkeypatch, capsys
) -> None:
    # Only test paths used to be validated, so a rule naming a deleted source
    # file (renderer-away-digest.js, 2026-09-21) lingered and could never match.
    module = _load_script_module("check_changed_target_test_map.py")
    repo_root = tmp_path / "repo"
    checks_dir = repo_root / "scripts" / "checks"
    checks_dir.mkdir(parents=True, exist_ok=True)
    _write_text(repo_root / "services" / "live.js", "module.exports = {};\n")
    _write_text(repo_root / "tests" / "live.test.js", "'use strict';\n")
    map_path = checks_dir / "changed_target_test_map.json"
    mapping = {
        "required_target_prefixes": ["services/"],
        "rules": [
            {
                "target_prefixes": ["services/", "services/live.js", "services/gone.js", "services/gone-dir/", "renderer-"],
                "required_tests": ["tests/live.test.js"],
            }
        ],
    }
    map_path.write_text(json.dumps(mapping), encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)
    monkeypatch.setattr(module, "MAP_PATH", map_path)

    assert module.main() == 1
    output = capsys.readouterr().out
    assert "rule 1 references missing target: services/gone.js" in output
    assert "rule 1 references missing target: services/gone-dir/" in output
    assert "services/live.js" not in output
    assert "renderer-" not in output

    mapping["rules"][0]["target_prefixes"] = ["services/", "services/live.js", "renderer-"]
    map_path.write_text(json.dumps(mapping), encoding="utf-8")
    assert module.main() == 0


def test_check_changed_target_test_map_preserves_exact_file_selectors() -> None:
    module = _load_script_module("check_changed_target_test_map.py")
    selector = "services/backend/backend-auth.js"

    assert module._as_non_empty_selector_list([selector]) == [selector]
    assert module._selector_matches_path(selector=selector, path=selector)
    assert not module._selector_matches_path(
        selector=selector,
        path="services/backend/backend-auth-extra.js",
    )


def test_run_all_includes_every_active_policy_check() -> None:
    module = _load_script_module("run_all.py")
    checks_dir = Path(__file__).resolve().parents[2] / "scripts" / "checks"
    # Lane-scoped checks run outside the fast per-commit policy step in
    # run_all.py because they need artifacts that step does not produce:
    # - check_coverage_ratchet.py: coverage lanes (ci.yml after coverage:js:stable
    #   / test:sidecar:cov, and run_ci.py's --scope=sidecar stage after pytest);
    #   needs fresh coverage artifacts. See its module docstring and
    #   docs/plans/TEST_COVERAGE_RATCHET.md.
    # - check_python_runtime_bundle.py: packaging lane (package.json wires
    #   check:python-runtime-bundle before SBOM emission and Electron Builder);
    #   it fails closed unless the gitignored vendor/python-embed bundle has
    #   been built, so a normal dev checkout can never pass it per-commit.
    # - check_media_site.py: packaging lane too (check:media-site); it fails
    #   closed unless the gitignored vendor/sidecar-media-site has been built.
    lane_scoped_checks = {
        "check_coverage_ratchet.py",
        "check_python_runtime_bundle.py",
        "check_media_site.py",
    }
    active_checks = sorted([
        path.name
        for path in checks_dir.glob("check_*.py")
        if path.name not in lane_scoped_checks
    ])

    assert sorted(module.CHECKS) == active_checks
    assert module.CHECKS.index("check_no_port_bundle_runtime_imports.py") < module.CHECKS.index(
        "check_file_size.py"
    )
    assert "check_changed_target_test_map.py" in module.CHECKS
    assert module.CHECKS.index("check_changed_target_test_map.py") < module.CHECKS.index(
        "check_workspace_manifest.py"
    )
    assert "check_no_mojibake.py" in module.CHECKS
    assert module.CHECKS.index("check_no_utf8_bom.py") < module.CHECKS.index("check_no_mojibake.py")
    assert module.CHECKS.index("check_no_mojibake.py") < module.CHECKS.index(
        "check_workspace_manifest.py"
    )
    assert "check_workspace_manifest.py" in module.CHECKS
    assert module.CHECKS.index("check_workspace_manifest.py") < module.CHECKS.index(
        "check_no_stdout_print.py"
    )
    assert "check_dead_code_candidates.py" in module.CHECKS
    assert "check_sidecar_packaging.py" in module.CHECKS
    assert "check_no_secrets.py" in module.CHECKS


def test_run_all_forwards_successful_check_output(monkeypatch, capsys) -> None:
    module = _load_script_module("run_all.py")
    monkeypatch.setattr(module, "CHECKS", ["fake_check.py"])
    monkeypatch.setattr(
        module,
        "run_bounded",
        lambda *_args, **_kwargs: type(
            "Completed",
            (),
            {
                "returncode": 0,
                "stdout": "WARN: actionable warning\n",
                "stderr": "INFO: diagnostic detail\n",
            },
        )(),
    )

    exit_code = module.main()
    captured = capsys.readouterr()

    assert exit_code == 0
    assert "WARN: actionable warning" in captured.out
    assert "INFO: diagnostic detail" in captured.out
    assert "PASS: fake_check.py" in captured.out


def test_run_all_caps_forwarded_output_and_drops_the_checks_own_pass_line(
    monkeypatch, capsys
) -> None:
    """Forwarding must surface diagnostics without burying them.

    Forwarding a passing check's output verbatim took the pre-commit hook from ~95
    lines to 225: every check's own PASS line printed immediately before this
    driver's, and check_dead_code_candidates dumped its full ~74-entry advisory
    inventory on every commit. A hook that prints a wall of text on every commit
    gets skipped, which loses the WARNs the forwarding exists to surface.
    """
    module = _load_script_module("run_all.py")
    monkeypatch.setattr(module, "CHECKS", ["fake_check.py"])
    noisy = "\n".join(
        ["PASS: fake check succeeded", "WARN: actionable warning"]
        + [f"  - candidate-{index}.js" for index in range(40)]
    )
    monkeypatch.setattr(
        module,
        "run_bounded",
        lambda *_args, **_kwargs: type(
            "Completed", (), {"returncode": 0, "stdout": noisy + "\n", "stderr": ""}
        )(),
    )

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 0
    # The driver prints its own PASS line; the check's must not be echoed beside it.
    assert "PASS: fake check succeeded" not in output
    assert "PASS: fake_check.py" in output
    # The actionable line survives the cap because it comes first ...
    assert "WARN: actionable warning" in output
    # ... while the advisory tail is bounded rather than dumped, and stays reachable.
    assert "candidate-0.js" in output
    assert "candidate-39.js" not in output
    assert "more line(s); run scripts/checks/fake_check.py" in output


def test_test_coverage_allowlist_rejects_malformed_entry_shapes(
    tmp_path, monkeypatch
) -> None:
    module = check_test_coverage_map

    repo_root = tmp_path / "repo"
    allowlist_path = repo_root / "scripts" / "checks" / "test_coverage_allowlist.json"
    allowlist_path.parent.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(module, "ROOT", repo_root)
    monkeypatch.setattr(module, "ALLOWLIST_PATH", allowlist_path)

    malformed_documents = (
        ({"entries": "not-a-list"}, "'entries' must be a list"),
        (["not-an-object"], "entry 1 must be an object"),
    )
    for document, expected in malformed_documents:
        allowlist_path.write_text(json.dumps(document), encoding="utf-8")
        try:
            module._load_allowlist()
        except SystemExit as error:
            assert expected in str(error)
        else:
            raise AssertionError(f"malformed allowlist was accepted: {document!r}")


def test_provider_descriptor_fixture_rejects_non_string_binding() -> None:
    module = _load_script_module("provider_descriptor_fixtures.py")
    case = {
        "case_id": "x",
        "executable": True,
        "rule": "r",
        "binding": [],
        "input": {},
        "expect": {"value": 1},
    }

    errors = module._validate_case("fixture", case, set())

    assert errors == ["fixture#x: binding [] is outside the closed vocabulary"]


def test_check_no_os_getenv_catches_aliases_and_environ_access(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_no_os_getenv.py")
    repo_root = tmp_path / "repo"
    target = repo_root / "sidecar" / "runtime" / "env_uses.py"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(
        "\n".join(
            [
                "import os",
                "import os as system",
                "from os import getenv, environ",
                "a = os.getenv('A')",
                "b = os.environ.get('B')",
                "c = os.environ['C']",
                "d = system.getenv('D')",
                "e = getenv('E')",
                "f = environ.get('F')",
                "g = environ['G']",
            ]
        ),
        encoding="utf-8",
    )
    allowed = repo_root / "sidecar" / "ai" / "config.py"
    allowed.parent.mkdir(parents=True, exist_ok=True)
    allowed.write_text("import os\nVALUE = os.getenv('ALLOWED')\n", encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)
    monkeypatch.setattr(module, "SIDECAR", repo_root / "sidecar")
    monkeypatch.setattr(module, "ALLOWED", allowed.resolve())

    exit_code = module.main()
    output = capsys.readouterr().out.replace("\\", "/")

    assert exit_code == 1
    assert "sidecar/runtime/env_uses.py:4" in output
    assert "sidecar/runtime/env_uses.py:5" in output
    assert "sidecar/runtime/env_uses.py:6" in output
    assert "sidecar/runtime/env_uses.py:7" in output
    assert "sidecar/runtime/env_uses.py:8" in output
    assert "sidecar/runtime/env_uses.py:9" in output
    assert "sidecar/runtime/env_uses.py:10" in output
    assert "  - sidecar/ai/config.py" not in output


def test_check_no_stdout_print_ignores_method_named_print(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_no_stdout_print.py")
    repo_root = tmp_path / "repo"
    sidecar = repo_root / "sidecar"
    sample = sidecar / "runtime" / "writer.py"
    sample.parent.mkdir(parents=True, exist_ok=True)
    sample.write_text("writer.print('ok')\n", encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)
    monkeypatch.setattr(module, "TARGET", sidecar)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 0
    assert "PASS: no print() in sidecar runtime code" in output


def test_check_no_stdout_print_rejects_direct_print_call(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_no_stdout_print.py")
    repo_root = tmp_path / "repo"
    sidecar = repo_root / "sidecar"
    sample = sidecar / "runtime" / "writer.py"
    sample.parent.mkdir(parents=True, exist_ok=True)
    sample.write_text("print('leak')\n", encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)
    monkeypatch.setattr(module, "TARGET", sidecar)

    exit_code = module.main()
    output = capsys.readouterr().out.replace("\\", "/")

    assert exit_code == 1
    assert "sidecar/runtime/writer.py:1" in output


def test_check_no_secrets_flags_high_confidence_tokens(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_no_secrets.py")
    repo_root = tmp_path / "repo"
    sample = repo_root / "sidecar" / "runtime" / "bad_secret.py"
    sample.parent.mkdir(parents=True, exist_ok=True)
    sample.write_text(
        "API_KEY = 'sk-" + ("a" * 48) + "'\n"
        "PLACEHOLDER = 'sk-your-placeholder-value'\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(module, "ROOT", repo_root)

    exit_code = module.main()
    output = capsys.readouterr().out.replace("\\", "/")

    assert exit_code == 1
    assert "FAIL: potential secrets detected" in output
    assert "sidecar/runtime/bad_secret.py:1" in output
    assert "sidecar/runtime/bad_secret.py:2" not in output


def test_check_no_secrets_skips_generated_and_placeholder_values(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_no_secrets.py")
    repo_root = tmp_path / "repo"
    generated = repo_root / "dist" / "bundle.js"
    generated.parent.mkdir(parents=True, exist_ok=True)
    generated.write_text("const token = 'ghp_" + ("a" * 36) + "';\n", encoding="utf-8")
    example = repo_root / "config.example.json"
    example.write_text('{"api_key": "your-api-key-here"}\n', encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 0
    assert "PASS: no high-confidence secrets detected" in output


def test_check_no_secrets_skips_ignored_local_logs_and_context_dumps(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_no_secrets.py")
    repo_root = tmp_path / "repo"
    for relative_path in [
        ".jenny/session.json",
        ".claude/settings.local.json",
        "tmp-node-safe-current.log",
        "repomix_codebase.md",
        "config.json",
        ".env",
    ]:
        target = repo_root / relative_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("api_key = 'sk-" + ("b" * 48) + "'\n", encoding="utf-8")
    active = repo_root / "sidecar" / "runtime" / "safe.py"
    active.parent.mkdir(parents=True, exist_ok=True)
    active.write_text("API_KEY = 'sk-your-placeholder-value'\n", encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 0
    assert "PASS: no high-confidence secrets detected" in output


def test_check_no_secrets_scope_is_git_visible_content_only(
    tmp_path, monkeypatch, capsys
) -> None:
    # Intended scope (documented in the script docstring): tracked plus
    # non-ignored untracked files. Gitignored local runtime state holds real
    # user secrets by design, cannot be committed or exported, and is
    # deliberately not scanned.
    module = _load_script_module("check_no_secrets.py")
    repo_root = tmp_path / "repo"
    repo_root.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=repo_root, check=True)
    (repo_root / ".gitignore").write_text("local-config.json\n", encoding="utf-8")
    ignored = repo_root / "local-config.json"
    ignored.write_text("api_key = 'sk-" + ("c" * 48) + "'\n", encoding="utf-8")
    tracked = repo_root / "clean.py"
    tracked.write_text("API_KEY = 'sk-your-placeholder-value'\n", encoding="utf-8")
    subprocess.run(["git", "add", ".gitignore", "clean.py"], cwd=repo_root, check=True)
    monkeypatch.setattr(module, "ROOT", repo_root)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 0
    assert "PASS: no high-confidence secrets detected" in output

    # The same secret in a non-ignored untracked file IS in scope.
    leaking = repo_root / "leaking.py"
    leaking.write_text("api_key = 'sk-" + ("d" * 48) + "'\n", encoding="utf-8")

    exit_code = module.main()
    output = capsys.readouterr().out.replace("\\", "/")

    assert exit_code == 1
    assert "leaking.py:1" in output


def test_check_no_secrets_scans_packaged_vendor_file_but_skips_vendor_snapshots(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_no_secrets.py")
    repo_root = tmp_path / "repo"
    packaged_vendor = repo_root / "vendor" / "pretext-layout.umd.js"
    skipped_vendor = repo_root / "vendor" / "unsloth" / "snapshot.js"
    packaged_vendor.parent.mkdir(parents=True, exist_ok=True)
    skipped_vendor.parent.mkdir(parents=True, exist_ok=True)
    packaged_vendor.write_text("const token = 'ghp_" + ("c" * 36) + "';\n", encoding="utf-8")
    skipped_vendor.write_text("const token = 'ghp_" + ("d" * 36) + "';\n", encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)

    exit_code = module.main()
    output = capsys.readouterr().out.replace("\\", "/")

    assert exit_code == 1
    assert "vendor/pretext-layout.umd.js:1" in output
    assert "vendor/unsloth/snapshot.js" not in output


def test_check_no_secrets_scans_only_git_visible_candidates(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_no_secrets.py")
    repo_root = tmp_path / "repo"
    active = repo_root / "sidecar" / "runtime" / "bad_secret.py"
    ignored = repo_root / "coverage" / "raw.json"
    active.parent.mkdir(parents=True, exist_ok=True)
    ignored.parent.mkdir(parents=True, exist_ok=True)
    active.write_text("API_KEY = 'sk-" + ("e" * 48) + "'\n", encoding="utf-8")
    ignored.write_text("API_KEY = 'sk-" + ("f" * 48) + "'\n", encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)
    monkeypatch.setattr(module, "_git_visible_paths", lambda: [active])

    exit_code = module.main()
    output = capsys.readouterr().out.replace("\\", "/")

    assert exit_code == 1
    assert "sidecar/runtime/bad_secret.py:1" in output
    assert "coverage/raw.json" not in output


def test_clean_workspace_skips_deferred_hygiene_roots(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("clean_workspace.py")
    repo_root = tmp_path / "repo"
    removed_paths = [
        repo_root / "build" / "sidecar" / "artifact.txt",
        repo_root / "dist" / "app" / "bundle.js",
        repo_root / "sidecar" / "runtime" / "__pycache__" / "chat.pyc",
    ]
    preserved_paths = [
        repo_root / "archive" / "legacy" / "build" / "keep.txt",
        repo_root / "vendor" / "unsloth" / "dist" / "keep.js",
        repo_root / "node_modules" / "pkg" / "build" / "keep.js",
        repo_root / ".jenny" / "artifacts" / "session" / "keep.md",
        repo_root / "repomix" / "outputs" / "keep.xml",
        repo_root / "llama_server_extract" / "dist" / "keep.exe",
    ]
    for path in [*removed_paths, *preserved_paths]:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("x\n", encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 0
    assert "PASS: clean complete" in output
    for path in removed_paths:
        assert not path.exists(), f"expected cleanup to remove {path}"
    for path in preserved_paths:
        assert path.exists(), f"expected cleanup to preserve {path}"


def test_clean_workspace_dry_run_reports_without_removing_targets(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("clean_workspace.py")
    repo_root = tmp_path / "repo"
    target = repo_root / "build" / "artifact.txt"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("x\n", encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)

    exit_code = module.main(["--dry-run"])
    output = capsys.readouterr().out.replace("\\", "/")

    assert exit_code == 0
    assert "PASS: clean dry-run" in output
    assert "build" in output
    assert target.exists()


def test_clean_workspace_reports_directory_deletion_failure(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("clean_workspace.py")
    repo_root = tmp_path / "repo"
    target = repo_root / "build"
    target.mkdir(parents=True)
    monkeypatch.setattr(module, "ROOT", repo_root)
    monkeypatch.setattr(module, "_cleanup_targets", lambda **_kwargs: [target])

    # Windows does not reliably expose an undeletable temp directory. Model the
    # ignore_errors contract: the old call silently returns, while a strict call raises.
    def _blocked_rmtree(_path, **kwargs) -> None:
        if kwargs.get("ignore_errors"):
            return
        raise OSError("access denied")

    monkeypatch.setattr(module.shutil, "rmtree", _blocked_rmtree)

    exit_code = module.main([])
    output = capsys.readouterr().out

    assert exit_code == 1
    assert "FAIL: could not remove build: access denied" in output
    assert target.exists()


def test_clean_workspace_root_clutter_and_models_are_opt_in(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("clean_workspace.py")
    repo_root = tmp_path / "repo"
    clutter_dir_file = repo_root / "%SystemDrive%" / "Users" / "dump.txt"
    clutter_file = repo_root / "tmp-node-safe-current.log"
    repomix_log = repo_root / "repomix_nontest.log"
    model_file = repo_root / "gemma-4.gguf"
    preserved_paths = [
        repo_root / ".jenny" / "session.json",
        repo_root / ".venv" / "pyvenv.cfg",
        repo_root / "node_modules" / "pkg" / "index.js",
        repo_root / "vendor" / "pretext-layout.umd.js",
        repo_root / "prototypes" / "idea.md",
    ]
    for path in [clutter_dir_file, clutter_file, repomix_log, model_file, *preserved_paths]:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("x\n", encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)

    assert module.main([]) == 0
    capsys.readouterr()
    for path in [clutter_dir_file, clutter_file, repomix_log, model_file, *preserved_paths]:
        assert path.exists(), f"default cleanup should preserve {path}"

    exit_code = module.main(["--include-root-clutter", "--include-local-models"])
    output = capsys.readouterr().out

    assert exit_code == 0
    assert "PASS: clean complete" in output
    assert not (repo_root / "%SystemDrive%").exists()
    assert not clutter_file.exists()
    assert not repomix_log.exists()
    assert not model_file.exists()
    for path in preserved_paths:
        assert path.exists(), f"opt-in cleanup should preserve {path}"


def test_clean_workspace_prune_caches_is_opt_in_and_respects_hard_deny_guards(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("clean_workspace.py")
    repo_root = tmp_path / "repo"
    clutter = [
        repo_root / "Projectsjenny" / "stray.txt",
        repo_root / "remote" / "relay" / "node_modules" / "pkg" / "index.js",
        repo_root / ".pytest-tmp-123" / "case.txt",
        repo_root / ".audit-runtime-home" / "state.json",
        repo_root / "coverage" / "lcov.info",
        repo_root / "coverage.json",
        repo_root / "llama_server_extract" / "llama-server.exe",
        repo_root / "debug.log",
    ]
    protected = [
        repo_root / ".jenny" / "sessions.db",
        repo_root / "CLAUDE.local.md",
        repo_root / "notes.md",
    ]
    for path in [*clutter, *protected]:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("x\n", encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)
    monkeypatch.setattr(module, "_tracked_rel_paths", lambda: {"coverage.json"})

    # Default run deletes none of the --prune-caches targets.
    assert module.main([]) == 0
    capsys.readouterr()
    for path in [*clutter, *protected]:
        assert path.exists(), f"default run must preserve {path}"

    # --prune-caches removes untracked clutter and empty remote/, never touching
    # .jenny/, CLAUDE.local.md, or any tracked file (coverage.json).
    assert module.main(["--prune-caches"]) == 0
    assert "PASS: clean complete" in capsys.readouterr().out
    assert not (repo_root / "Projectsjenny").exists()
    assert not (repo_root / "remote").exists()
    assert not (repo_root / ".pytest-tmp-123").exists()
    assert not (repo_root / ".audit-runtime-home").exists()
    assert not (repo_root / "coverage").exists()
    assert not (repo_root / "llama_server_extract").exists()
    assert not (repo_root / "debug.log").exists()
    assert (repo_root / "coverage.json").exists(), "tracked file must not be pruned"
    for path in protected:
        assert path.exists(), f"protected path must not be pruned: {path}"


def test_clean_workspace_prune_caches_skips_remote_when_source_file_exists(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("clean_workspace.py")
    repo_root = tmp_path / "repo"
    nm_file = repo_root / "remote" / "relay" / "node_modules" / "pkg" / "index.js"
    src_file = repo_root / "remote" / "relay" / "server.js"
    for path in (nm_file, src_file):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("x\n", encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo_root)
    monkeypatch.setattr(module, "_tracked_rel_paths", set)

    assert module.main(["--prune-caches"]) == 0
    capsys.readouterr()
    assert src_file.exists(), "source file under remote/ must stay"
    assert nm_file.exists(), "remote/relay/node_modules must be skipped when remote/ holds source"


def test_check_sidecar_packaging_passes_when_probes_succeed(monkeypatch, capsys) -> None:
    module = _load_script_module("check_sidecar_packaging.py")

    observed: list[list[str]] = []

    def _fake_run(command: list[str], **_kwargs):
        observed.append(command)
        if command[-1] == "--version":
            return type(
                "Completed",
                (),
                {"returncode": 0, "stdout": "", "stderr": f"{module.API_VERSION}\n"},
            )()
        return type("Completed", (), {"returncode": 0, "stdout": "", "stderr": ""})()

    monkeypatch.setattr(module.subprocess, "run", _fake_run)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 0
    assert observed == [
        [module.sys.executable, "-m", "sidecar", "--self-check"],
        [module.sys.executable, "-m", "sidecar", "--version"],
    ]
    assert "PASS: sidecar packaging proof" in output


def test_check_sidecar_packaging_fails_when_probe_fails(monkeypatch, capsys) -> None:
    module = _load_script_module("check_sidecar_packaging.py")

    def _fake_run(command: list[str], **_kwargs):
        if command[-1] == "--self-check":
            return type(
                "Completed",
                (),
                {"returncode": 12, "stdout": "bad", "stderr": "failed import"},
            )()
        return type("Completed", (), {"returncode": 0, "stdout": "", "stderr": ""})()

    monkeypatch.setattr(module.subprocess, "run", _fake_run)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 12
    assert "FAIL: sidecar packaging proof" in output
    assert "--self-check" in output


def test_check_sidecar_packaging_fails_when_version_output_is_missing(monkeypatch, capsys) -> None:
    module = _load_script_module("check_sidecar_packaging.py")

    def _fake_run(command: list[str], **_kwargs):
        if command[-1] == "--version":
            return type("Completed", (), {"returncode": 0, "stdout": "", "stderr": "unknown\n"})()
        return type("Completed", (), {"returncode": 0, "stdout": "", "stderr": ""})()

    monkeypatch.setattr(module.subprocess, "run", _fake_run)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 1
    assert "missing expected api version" in output


def test_run_all_fails_the_gate_when_a_check_wedges(monkeypatch, capsys) -> None:
    """A wedged check must fail the gate, not block the commit forever.

    This driver runs from .git/hooks/pre-commit and had no wall clock of its own,
    so a check that never exited hung every commit with nothing printed.
    """
    module = _load_script_module("run_all.py")
    monkeypatch.setattr(module, "CHECKS", ["fake_check.py"])

    def _wedged(*_args, **_kwargs):
        raise RuntimeError("fake_check.py exceeded 600s and was killed: python fake_check.py")

    monkeypatch.setattr(module, "run_bounded", _wedged)

    exit_code = module.main()
    captured = capsys.readouterr()

    assert exit_code == 1
    assert "exceeded 600s and was killed" in captured.out
    assert "FAIL: fake_check.py" in captured.out


def test_run_all_gives_every_check_a_ceiling(monkeypatch) -> None:
    module = _load_script_module("run_all.py")
    recorded: dict[str, object] = {}

    def _record(command, **kwargs):
        recorded.update(kwargs)
        recorded["command"] = command
        return type("Completed", (), {"returncode": 0, "stdout": "", "stderr": ""})()

    monkeypatch.setattr(module, "CHECKS", ["fake_check.py"])
    monkeypatch.setattr(module, "run_bounded", _record)

    assert module.main() == 0
    assert recorded["timeout_seconds"] == module.CHECK_TIMEOUT_SECONDS
    assert module.CHECK_TIMEOUT_SECONDS > 0
    # Locale-native decoding, as this driver has always read its checks: reading
    # a cp1252 byte as UTF-8 would corrupt the FAIL text an operator relies on.
    assert recorded["encoding"] is None


def test_dead_code_launcher_targets_cover_bin_shebang_launchers_and_recipes(
    tmp_path, monkeypatch
) -> None:
    module = _load_script_module("check_dead_code_candidates.py")
    _write_text(tmp_path / "package.json", json.dumps({"bin": {"tool": "cli/tool.js"}}))
    _write_text(tmp_path / "cli" / "tool.js", "module.exports = {};\n")
    _write_text(tmp_path / "scripts" / "shebang.js", "#!/usr/bin/env node\nconsole.log(1);\n")
    _write_text(tmp_path / "scripts" / "guarded.js", "if (require.main === module) main();\n")
    _write_text(tmp_path / "scripts" / "plain.js", "module.exports = {};\n")
    _write_text(tmp_path / "scripts" / "eval" / "seed.js", "module.exports = {};\n")
    _write_text(tmp_path / "scripts" / "launch.ps1", "node scripts\\eval\\seed.js\n")
    _write_text(tmp_path / "scripts" / "doc-run.js", "module.exports = {};\n")
    _write_text(tmp_path / "docs" / "plans" / "plan.md", "Run `node --trace scripts/doc-run.js`.\n")
    _write_text(tmp_path / "scripts" / "archived-run.js", "module.exports = {};\n")
    _write_text(tmp_path / "docs" / "archive" / "old.md", "node scripts/archived-run.js\n")
    _write_text(tmp_path / "scripts" / "tested.js", "module.exports = {};\n")
    _write_text(
        tmp_path / "tests" / "scripts" / "tested.test.js",
        "path.resolve(__dirname, '../../scripts/tested.js');\n",
    )
    monkeypatch.setattr(module, "ROOT", tmp_path)
    files = [p for p in tmp_path.rglob("*") if p.is_file()]

    got = {p.relative_to(tmp_path).as_posix() for p in module.launcher_targets(files)}

    assert got == {
        "cli/tool.js",
        "scripts/shebang.js",
        "scripts/guarded.js",
        "scripts/eval/seed.js",
        "scripts/doc-run.js",
        "scripts/tested.js",
    }


def test_dead_code_launcher_targets_cover_doc_links_and_mounted_siblings(
    tmp_path, monkeypatch
) -> None:
    module = _load_script_module("check_dead_code_candidates.py")
    for rel in (
        "scripts/eval/linked.js",
        "scripts/archived-link.js",
        "scripts/history-recipe.js",
        "scripts/packaging/probe.js",
        "scripts/packaging/lonely.js",
        "renderer/sibling.js",
    ):
        _write_text(tmp_path / rel, "module.exports = {};\n")
    _write_text(
        tmp_path / "docs" / "plans" / "plan.md",
        "Reproduce with the [probe](../../scripts/eval/linked.js#L3).\n",
    )
    _write_text(tmp_path / "docs" / "archive" / "old.md", "[old](../../scripts/archived-link.js)\n")
    _write_text(tmp_path / "docs" / "history" / "log.md", "node scripts/history-recipe.js\n")
    # A tool that mounts its own directory names siblings by basename.
    _write_text(
        tmp_path / "scripts" / "packaging" / "setup.js",
        "exec(['node', '/proof/probe.js']);\n// usage: node lonely-not.js\n",
    )
    _write_text(tmp_path / "scripts" / "packaging" / "lonely.js", "// usage: node lonely.js\n")
    _write_text(tmp_path / "renderer" / "host.js", "load('/x/sibling.js');\n")
    monkeypatch.setattr(module, "ROOT", tmp_path)
    files = [p for p in tmp_path.rglob("*") if p.is_file()]

    got = {p.relative_to(tmp_path).as_posix() for p in module.launcher_targets(files)}

    assert got == {"scripts/eval/linked.js", "scripts/packaging/probe.js"}


def test_dead_code_limits_candidates_to_tracked_files_and_record_dirs(
    tmp_path, monkeypatch, capsys
) -> None:
    module = _load_script_module("check_dead_code_candidates.py")
    for rel in ("src/tracked.js", "src/ignored.bundle.js", "docs/plans/probe.js"):
        _write_text(tmp_path / rel, "module.exports = {};\n")
    monkeypatch.setattr(module, "ROOT", tmp_path)
    monkeypatch.setattr(module, "ENTRYPOINTS", [])
    monkeypatch.setattr(module, "DYNAMIC_ENTRY_GLOBS", ())

    # Outside git every file is considered and docs/ stays excluded.
    monkeypatch.setattr(module, "tracked_files", lambda: None)
    assert module.main([]) == 0
    out = capsys.readouterr().out.replace("\\", "/")
    assert "src/tracked.js" in out and "src/ignored.bundle.js" in out
    assert "docs/plans/probe.js" not in out

    # With a tracked list, untracked build outputs are not candidates.
    monkeypatch.setattr(module, "tracked_files", lambda: [tmp_path / "src" / "tracked.js"])
    assert module.main([]) == 0
    out = capsys.readouterr().out.replace("\\", "/")
    assert "src/tracked.js" in out
    assert "src/ignored.bundle.js" not in out
