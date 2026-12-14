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


def test_real_repo_matches_committed_baselines(capsys) -> None:
    module = _load_script_module()

    assert module.main() == 0
    assert "PASS: complexity ratchets" in capsys.readouterr().out
