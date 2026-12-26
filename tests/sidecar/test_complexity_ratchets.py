from __future__ import annotations

import importlib.util
import json
import subprocess
from pathlib import Path
from types import ModuleType


def _load_script_module() -> ModuleType:
    script_path = (
        Path(__file__).resolve().parents[2]
        / "scripts"
        / "checks"
        / "check_complexity_ratchets.py"
    )
    spec = importlib.util.spec_from_file_location("test_complexity_ratchets", script_path)
    if spec is None or spec.loader is None:  # pragma: no cover - defensive guard
        raise RuntimeError("unable to load complexity ratchet checker")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _make_repo(tmp_path: Path) -> Path:
    repo = tmp_path / "repo"
    (repo / "scripts" / "checks").mkdir(parents=True)
    (repo / "renderer").mkdir()
    (repo / "tests").mkdir()
    (repo / "index.html").write_text(
        '<script src="renderer/local.js"></script>\n', encoding="utf-8"
    )
    (repo / "renderer" / "local.js").write_text("'use strict';\n", encoding="utf-8")
    return repo


def _write_baselines(module: ModuleType, repo: Path, metrics: dict[str, int]) -> None:
    payload = {
        metric: {"baseline": value, "note": f"Fixture baseline for {metric}."}
        for metric, value in metrics.items()
        if metric not in module.REPORTED_METRIC_NAMES
    }
    path = repo / module.BASELINES_RELATIVE_PATH
    path.write_text(json.dumps(payload), encoding="utf-8")


def test_over_baseline_fails_and_names_metric(tmp_path, monkeypatch, capsys) -> None:
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    monkeypatch.setattr(module, "ROOT", repo)
    metrics = module.measure_metrics()
    metrics["index_html_lines"] -= 1
    _write_baselines(module, repo, metrics)

    exit_code = module.main()
    output = capsys.readouterr().out

    assert exit_code == 1
    assert "index_html_lines" in output
    assert "current 1, baseline 0" in output


def test_at_baseline_passes(tmp_path, monkeypatch, capsys) -> None:
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    monkeypatch.setattr(module, "ROOT", repo)
    _write_baselines(module, repo, module.measure_metrics())

    assert module.main() == 0
    assert "PASS: complexity ratchets" in capsys.readouterr().out


def test_under_baseline_passes_with_info(tmp_path, monkeypatch, capsys) -> None:
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    monkeypatch.setattr(module, "ROOT", repo)
    metrics = module.measure_metrics()
    metrics["index_html_lines"] += 1
    _write_baselines(module, repo, metrics)

    assert module.main() == 0
    output = capsys.readouterr().out
    assert "INFO: index_html_lines" in output
    assert "lower the baseline" in output


def test_missing_baselines_file_fails(tmp_path, monkeypatch, capsys) -> None:
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    monkeypatch.setattr(module, "ROOT", repo)

    assert module.main() == 1
    assert "missing baselines file" in capsys.readouterr().out


def test_missing_metric_key_fails(tmp_path, monkeypatch, capsys) -> None:
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    monkeypatch.setattr(module, "ROOT", repo)
    metrics = module.measure_metrics()
    del metrics["test_files_over_600"]
    _write_baselines(module, repo, metrics)

    assert module.main() == 1
    assert "missing metric key: test_files_over_600" in capsys.readouterr().out


def test_over_900_counts_production_files_only(tmp_path, monkeypatch) -> None:
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    (repo / "renderer" / "big.js").write_text("x;\n" * 901, encoding="utf-8")
    (repo / "renderer" / "mid.js").write_text("x;\n" * 700, encoding="utf-8")
    (repo / "tests" / "big.test.js").write_text("x;\n" * 901, encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo)

    metrics = module.measure_metrics()

    assert metrics["production_files_over_600"] == 2
    assert metrics["production_files_over_900"] == 1
    assert metrics["test_files_over_600"] == 1


def test_overlong_note_fails(tmp_path, monkeypatch, capsys) -> None:
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    monkeypatch.setattr(module, "ROOT", repo)
    _write_baselines(module, repo, module.measure_metrics())
    path = repo / module.BASELINES_RELATIVE_PATH
    payload = json.loads(path.read_text(encoding="utf-8"))
    payload["index_html_lines"]["note"] = "x" * (module.NOTE_MAX_CHARS + 1)
    path.write_text(json.dumps(payload), encoding="utf-8")

    assert module.main() == 1
    output = capsys.readouterr().out
    assert "index_html_lines: note is" in output
    assert "complexity-ratchet-history.md" in output


def test_script_count_ignores_https_sources(tmp_path, monkeypatch) -> None:
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    (repo / "index.html").write_text(
        '<script src="https://cdn.example.test/vendor.js"></script>\n'
        '<script src="renderer/local.js"></script>\n',
        encoding="utf-8",
    )
    monkeypatch.setattr(module, "ROOT", repo)

    assert module.measure_metrics()["index_html_scripts"] == 1


def test_slow_lane_and_stylesheet_text_reads_are_counted(tmp_path, monkeypatch) -> None:
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    monkeypatch.setattr(module, "ROOT", repo)
    assert module.measure_metrics()["slow_lane_files"] == 0

    (repo / "tests" / ".slow-lane.json").write_text(
        json.dumps({"version": 1, "files": ["tests/a.test.js", "tests/b.test.js"]}), encoding="utf-8"
    )
    tests = repo / "tests"
    (tests / "named.test.js").write_text(
        "const css = fs.readFileSync(path.join(__dirname, '..', 'styles', 'chat.css'), 'utf8');\n", encoding="utf-8"
    )
    (tests / "wrapped.test.js").write_text(
        "const css = fs.readFileSync(\n  path.join(root, 'styles', 'chat.css'),\n  'utf8',\n);\n", encoding="utf-8"
    )
    (tests / "parsed.test.js").write_text(
        "const { loadCascade } = require('./helpers/css-cascade');\n"
        "const css = loadCascade({ sheets: ['styles/chat.css'] });\nfs.readFileSync(file, 'utf8');\n",
        encoding="utf-8",
    )
    (tests / "indirect.test.js").write_text(
        "const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');\nread('chat.css');\n", encoding="utf-8"
    )
    (tests / "helper.js").write_text("fs.readFileSync('styles/chat.css', 'utf8');\n", encoding="utf-8")

    metrics = module.measure_metrics()

    assert metrics["slow_lane_files"] == 2
    assert metrics["test_files_reading_stylesheet_text"] == 3


def test_stylesheet_text_ratchet_excludes_gitignored_tests(tmp_path, monkeypatch) -> None:
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    subprocess.run(["git", "init"], cwd=repo, check=True, capture_output=True)
    (repo / ".gitignore").write_text("tests/local-ignored-*.test.js\n", encoding="utf-8")
    tests = repo / "tests"
    (tests / "tracked.test.js").write_text(
        "const css = fs.readFileSync(path.join(root, 'styles', 'chat.css'), 'utf8');\n",
        encoding="utf-8",
    )
    (tests / "local-ignored-one.test.js").write_text(
        "const css = fs.readFileSync(path.join(root, 'styles', 'chat.css'), 'utf8');\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(module, "ROOT", repo)

    assert module.measure_metrics()["test_files_reading_stylesheet_text"] == 1


# Built by concatenation so this file's own source holds no escape comment.
NOQA = "# no" + "qa"


def test_complexity_escapes_count_ignores_and_comments(tmp_path, monkeypatch) -> None:
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    (repo / "pyproject.toml").write_text(
        "[tool.ruff.lint.per-file-ignores]\n"
        '"pkg/a.py" = ["C901", "PLR0912", "E501"]\n'
        '"pkg/b.py" = ["PLR0913"]\n',
        encoding="utf-8",
    )
    pkg = repo / "pkg"
    pkg.mkdir()
    (pkg / "a.py").write_text(
        f"# ruff: noqa: PLR0915, E501\n"
        f"def f():  {NOQA}: C901, PLR0912\n    pass\n"
        f"def g():  {NOQA}: BLE001\n    pass\n",
        encoding="utf-8",
    )
    (pkg / "b.py").write_text(f'TEXT = "{NOQA}: C901"\n', encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo)

    # 2 per-file entries + 1 file-level directive + 2 inline codes; the string does not count.
    assert module.measure_metrics()["python_complexity_escapes"] == 5


def test_prefix_and_bare_escapes_are_counted(tmp_path, monkeypatch) -> None:
    # JB-272: prefix codes, bare noqa on a def line and a bare file-level directive.
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    (repo / "pyproject.toml").write_text(
        "[tool.ruff.lint.per-file-ignores]\n"
        '"pkg/a.py" = ["PLR09"]\n'
        '"pkg/b.py" = ["ALL"]\n'
        '"pkg/c.py" = ["PLR2004"]\n',
        encoding="utf-8",
    )
    pkg = repo / "pkg"
    pkg.mkdir()
    (pkg / "a.py").write_text(
        f"def f():  {NOQA}\n    pass\n"
        f"x = 1  {NOQA}\n"
        f"def g():  {NOQA}: C90\n    pass\n",
        encoding="utf-8",
    )
    (pkg / "b.py").write_text("# ruff: no" + "qa\nx = 1\n", encoding="utf-8")
    monkeypatch.setattr(module, "ROOT", repo)

    # per-file PLR09 2 + ALL 3; bare def-line noqa 3 (the plain line 0); C90 1; file-level 3.
    assert module.measure_metrics()["python_complexity_escapes"] == 12


def test_noqa_codes_match_any_case_and_spacing(tmp_path, monkeypatch) -> None:
    # JB-299: an upper-case or lower-case code, with or without a space, is still an escape.
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    (repo / "a.py").write_text(
        f"def f():  {NOQA.upper()}: C901\n    pass\n"
        f"def g():  {NOQA}:c901\n    pass\n"
        f"def h():  {NOQA}:   plr0912,  E501\n    pass\n"
        f"def i():  {NOQA}: E501\n    pass\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(module, "ROOT", repo)

    assert module.measure_metrics()["python_complexity_escapes"] == 3


def test_extend_per_file_ignores_are_counted(tmp_path, monkeypatch) -> None:
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    (repo / "pyproject.toml").write_text(
        "[tool.ruff.lint]\n"
        'per-file-ignores = { "pkg/a.py" = ["C901"] }\n'
        'extend-per-file-ignores = { "pkg/a.py" = ["C901", "PLR0915"], "pkg/b.py" = ["E501"] }\n',
        encoding="utf-8",
    )
    monkeypatch.setattr(module, "ROOT", repo)

    # pkg/a.py C901 is declared twice and counts once; PLR0915 adds one.
    assert module.measure_metrics()["python_complexity_escapes"] == 2


def test_ruff_toml_files_are_counted_with_paths_relative_to_each(tmp_path, monkeypatch) -> None:
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    (repo / "pyproject.toml").write_text(
        '[tool.ruff.lint.per-file-ignores]\n"a.py" = ["C901"]\n', encoding="utf-8"
    )
    (repo / "ruff.toml").write_text(
        '[lint.extend-per-file-ignores]\n"b.py" = ["PLR0912"]\n', encoding="utf-8"
    )
    pkg = repo / "pkg"
    pkg.mkdir()
    # Nested config: `a.py` here is pkg/a.py, not the root a.py.
    (pkg / ".ruff.toml").write_text(
        '[lint.per-file-ignores]\n"a.py" = ["C901"]\n', encoding="utf-8"
    )
    inner = pkg / "inner"
    inner.mkdir()
    # Legacy top-level keys, and the same file as the nested pkg/inner/c.py declared once.
    (inner / "ruff.toml").write_text(
        'per-file-ignores = { "c.py" = ["C901"] }\n'
        'extend-per-file-ignores = { "c.py" = ["C901"] }\n',
        encoding="utf-8",
    )
    monkeypatch.setattr(module, "ROOT", repo)

    assert module.measure_metrics()["python_complexity_escapes"] == 4


def test_added_noqa_fails_the_escape_ratchet(tmp_path, monkeypatch, capsys) -> None:
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    monkeypatch.setattr(module, "ROOT", repo)
    _write_baselines(module, repo, module.measure_metrics())
    (repo / "fixture.py").write_text(f"def f():  {NOQA}: C901\n    pass\n", encoding="utf-8")

    assert module.main() == 1
    output = capsys.readouterr().out
    assert "python_complexity_escapes: current 1, baseline 0" in output


def test_files_over_600_are_reported_not_failed(tmp_path, monkeypatch, capsys) -> None:
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    monkeypatch.setattr(module, "ROOT", repo)
    _write_baselines(module, repo, module.measure_metrics())
    (repo / "renderer" / "mid.js").write_text("x;\n" * 700, encoding="utf-8")

    assert module.main() == 0
    output = capsys.readouterr().out
    assert "REPORT: production_files_over_600: 1 (reported, not a ratchet)" in output


def test_retired_600_baseline_key_is_rejected(tmp_path, monkeypatch, capsys) -> None:
    module = _load_script_module()
    repo = _make_repo(tmp_path)
    monkeypatch.setattr(module, "ROOT", repo)
    _write_baselines(module, repo, module.measure_metrics())
    path = repo / module.BASELINES_RELATIVE_PATH
    payload = json.loads(path.read_text(encoding="utf-8"))
    payload["production_files_over_600"] = {"baseline": 0, "note": "Retired."}
    path.write_text(json.dumps(payload), encoding="utf-8")

    assert module.main() == 1
    assert "unexpected metric key(s): production_files_over_600" in capsys.readouterr().out


def test_real_repo_matches_committed_baselines(capsys) -> None:
    module = _load_script_module()

    assert module.main() == 0
    assert "PASS: complexity ratchets" in capsys.readouterr().out
