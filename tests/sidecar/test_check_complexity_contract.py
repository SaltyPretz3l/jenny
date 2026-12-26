from scripts.checks import check_complexity_contract as checker


def test_unenforced_public_method_limit_does_not_claim_pass(capsys):
    assert checker.main() == 0
    output = capsys.readouterr().out
    assert "NOT ENFORCED" in output
    assert "PASS" not in output


def _write_pyproject(tmp_path, lint_block: str):
    path = tmp_path / "pyproject.toml"
    path.write_text(
        "[tool.ruff.lint]\n"
        f"{lint_block}\n"
        "[tool.ruff.lint.mccabe]\nmax-complexity = 12\n"
        "[tool.ruff.lint.pylint]\nmax-branches = 12\nmax-statements = 50\nmax-public-methods = 15\n",
        encoding="utf-8",
    )
    return path


def test_global_ignore_of_a_function_size_rule_fails(tmp_path, monkeypatch, capsys):
    path = _write_pyproject(tmp_path, 'select = ["C90", "PL"]\nignore = ["C901"]')
    monkeypatch.setattr(checker, "PYPROJECT", path)

    assert checker.main() == 1
    assert "C901 switches off C901 globally" in capsys.readouterr().out


def test_global_prefix_ignore_of_function_size_rules_fails(tmp_path, monkeypatch, capsys):
    # JB-272: a prefix code switches off every rule it starts.
    path = _write_pyproject(tmp_path, 'select = ["C90", "PL"]\nignore = ["PLR09", "C90"]')
    monkeypatch.setattr(checker, "PYPROJECT", path)

    assert checker.main() == 1
    output = capsys.readouterr().out
    assert "PLR09 switches off PLR0912, PLR0915 globally" in output
    assert "C90 switches off C901 globally" in output


def test_max_branches_is_pinned(tmp_path, monkeypatch, capsys):
    path = _write_pyproject(tmp_path, 'select = ["C90", "PL"]')
    path.write_text(path.read_text(encoding="utf-8").replace("max-branches = 12\n", ""), encoding="utf-8")
    monkeypatch.setattr(checker, "PYPROJECT", path)

    assert checker.main() == 1
    assert "max-branches: expected 12, got None" in capsys.readouterr().out


def test_dropping_the_complexity_families_fails(tmp_path, monkeypatch, capsys):
    path = _write_pyproject(tmp_path, 'select = ["E", "F"]')
    monkeypatch.setattr(checker, "PYPROJECT", path)

    assert checker.main() == 1
    output = capsys.readouterr().out
    assert "C90 must stay selected" in output
    assert "PL must stay selected" in output
