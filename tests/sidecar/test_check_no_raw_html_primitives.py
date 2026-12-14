from scripts.checks import check_no_raw_html_primitives as checker


def test_primitive_counts_are_independent_of_line_layout(tmp_path, monkeypatch):
    source = tmp_path / "renderer.js"
    monkeypatch.setattr(checker, "ROOT", tmp_path)
    monkeypatch.setattr(checker, "iter_scan_files", lambda: [source])
    source.write_text("<button/><input/><select/>\ncreateElement('button'); createElement('input');", encoding="utf-8")
    occurrences = checker.collect_occurrences()
    assert occurrences[("renderer.js", "html_tag")] == ["renderer.js:1"] * 3
    assert occurrences[("renderer.js", "create_element")] == ["renderer.js:2"] * 2
    source.write_text("<button/>\n<input/>\n<select/>\ncreateElement(\n'button');\ncreateElement('input');", encoding="utf-8")
    occurrences = checker.collect_occurrences()
    assert len(occurrences[("renderer.js", "html_tag")]) == 3
    assert occurrences[("renderer.js", "create_element")] == ["renderer.js:4", "renderer.js:6"]


def test_js_less_than_comparison_is_not_flagged_as_raw_html_tag(tmp_path, monkeypatch):
    source = tmp_path / "renderer.js"
    monkeypatch.setattr(checker, "ROOT", tmp_path)
    monkeypatch.setattr(checker, "iter_scan_files", lambda: [source])
    source.write_text(
        "for (let index = 0; index < input.length; index += 1) {}\n"
        "const ok = a < select && b < button;\n"
        "const real = '<button type=\"button\">Go</button>';\n",
        encoding="utf-8",
    )
    occurrences = checker.collect_occurrences()
    assert occurrences[("renderer.js", "html_tag")] == ["renderer.js:3"]


def test_allowlist_cap_exceeding_actual_count_fails_self_tightening_ratchet(tmp_path, monkeypatch):
    source = tmp_path / "renderer.js"
    monkeypatch.setattr(checker, "ROOT", tmp_path)
    monkeypatch.setattr(checker, "iter_scan_files", lambda: [source])
    source.write_text("<button>One</button>\n", encoding="utf-8")
    monkeypatch.setattr(
        checker,
        "LEGACY_RAW_PRIMITIVE_ALLOWLIST",
        {"renderer.js": {"html_tag": 2}, "gone.js": {"html_tag": 1}},
    )
    violations = checker.find_violations()
    assert any("renderer.js [html_tag]: allowlist cap 2 exceeds actual count 1" in v for v in violations)
    assert any("gone.js [html_tag]: allowlist cap 1 exceeds actual count 0" in v for v in violations)
