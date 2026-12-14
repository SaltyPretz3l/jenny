"""Unit tests for scripts/checks/check_js_layer_boundary.py."""

from __future__ import annotations

from pathlib import Path

from scripts.checks import check_js_layer_boundary as checker


def test_shared_file_allows_sibling_imports_and_pure_js(tmp_path: Path, monkeypatch) -> None:
    shared = tmp_path / "shared"
    shared.mkdir()
    target = shared / "helper.js"
    target.write_text(
        "'use strict';\n"
        "// require('../renderer/bad')\n"
        "/* import x from 'fs'; */\n"
        "const sib = require('./other');\n"
        "module.exports = { sib };\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(checker, "ROOT", tmp_path)
    monkeypatch.setattr(checker, "SHARED_DIR", shared)
    assert checker._check_shared_file(target) == []


def test_shared_file_rejects_renderer_services_electron_and_node_builtins(
    tmp_path: Path, monkeypatch
) -> None:
    shared = tmp_path / "shared"
    shared.mkdir()
    target = shared / "bad.js"
    target.write_text(
        "const a = require('../renderer/shared/foo');\n"
        "const b = require('../services/bar');\n"
        "const c = require('electron');\n"
        "const d = require('node:fs');\n"
        "const e = require('path');\n"
        "export { foo } from '../renderer/shared/foo';\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(checker, "ROOT", tmp_path)
    monkeypatch.setattr(checker, "SHARED_DIR", shared)
    violations = checker._check_shared_file(target)
    assert len(violations) == 6
