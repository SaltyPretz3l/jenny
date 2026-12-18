from __future__ import annotations

from scripts.checks import check_error_codes


def test_error_code_registry_sources_match_documentation() -> None:
    assert check_error_codes.registry_drift() == []


def test_error_code_check_rejects_inline_source_literals() -> None:
    violations = check_error_codes.inline_code_violations()
    assert violations == []


def test_error_code_check_rejects_js_template_literals(tmp_path) -> None:
    source = tmp_path / "inline.js"
    source.write_text("throw new Error(`CMP-TOOL-0007 blocked`);\n", encoding="utf-8")

    assert check_error_codes.find_inline_codes(source) == [(1, "CMP-TOOL-0007")]


def test_error_code_check_ignores_js_block_comment_literals(tmp_path) -> None:
    source = tmp_path / "commented.js"
    source.write_text(
        "/*\n"
        "throw new Error(`CMP-TOOL-0007 blocked`);\n"
        "*/\n"
        "throw new Error(`CMP-TOOL-0008 blocked`);\n",
        encoding="utf-8",
    )

    assert check_error_codes.find_inline_codes(source) == [(4, "CMP-TOOL-0008")]


def test_renderer_error_codes_collects_quoted_literals_and_ignores_comments(
    tmp_path,
    monkeypatch,
) -> None:
    renderer_dir = tmp_path / "renderer"
    sub_dir = renderer_dir / "shell"
    sub_dir.mkdir(parents=True)
    (sub_dir / "lifecycle.js").write_text(
        "// CMP-RENDER-9991 in line comment\n"
        "/* CMP-RENDER-9992 in block comment */\n"
        "const a = 'CMP-RENDER-0001';\n"
        "const b = `prefix CMP-RENDER-0002 suffix`;\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(check_error_codes, "RENDERER", renderer_dir)

    assert check_error_codes.renderer_error_codes() == {
        "CMP-RENDER-0001",
        "CMP-RENDER-0002",
    }


def test_registry_drift_flags_undocumented_renderer_code(
    tmp_path,
    monkeypatch,
) -> None:
    renderer_dir = tmp_path / "renderer"
    renderer_dir.mkdir()
    (renderer_dir / "new-boundary.js").write_text(
        "const payload = { error_code: 'CMP-RENDER-0099' };\n",
        encoding="utf-8",
    )
    docs_file = tmp_path / "error-codes.md"
    docs_file.write_text("| `CMP-RENDER-0001` |\n", encoding="utf-8")

    monkeypatch.setattr(check_error_codes, "CANONICAL_FILES", set())
    monkeypatch.setattr(check_error_codes, "RENDERER", renderer_dir)
    monkeypatch.setattr(check_error_codes, "DOCS_REGISTRY", docs_file)

    assert check_error_codes.registry_drift() == [
        "missing from docs: CMP-RENDER-0099",
        "documented but not defined: CMP-RENDER-0001",
    ]
