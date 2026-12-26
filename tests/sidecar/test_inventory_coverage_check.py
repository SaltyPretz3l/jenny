from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from types import ModuleType


def _load() -> ModuleType:
    path = Path(__file__).resolve().parents[2] / "scripts" / "checks" / "check_inventory_coverage.py"
    spec = importlib.util.spec_from_file_location("test_loader_check_inventory_coverage", path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


MOD = _load()


def _inventory(root: Path, rel: str, coverage: str) -> None:
    path = root / "docs" / "inventory" / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"# {rel}\n\n## Scope\n\nx\n\n## File coverage\n\n{coverage}\n", encoding="utf-8")


def test_every_file_owned_once_passes(tmp_path: Path) -> None:
    _inventory(tmp_path, "a.md", "- Core (2): `src/a.js`, `src/b.js`")
    _inventory(tmp_path, "b.md", "- `lib/` (everything)")
    tracked = ["src/a.js", "src/b.js", "lib/x.py", "lib/sub/y.py", "docs/notes.md", "README.md", "LICENSE"]
    assert MOD.check(tmp_path, tracked) == []


def test_unowned_and_double_owned_files_are_reported(tmp_path: Path) -> None:
    _inventory(tmp_path, "a.md", "- `src/a.js`, `src/b.js`")
    _inventory(tmp_path, "b.md", "- `src/b.js`")
    problems = MOD.check(tmp_path, ["src/a.js", "src/b.js", "src/c.js"])
    assert "src/b.js: owned by a.md, b.md" in problems
    assert "src/c.js: no inventory owns it" in problems
    assert len(problems) == 2


def test_pointer_lines_do_not_claim(tmp_path: Path) -> None:
    _inventory(tmp_path, "a.md", "- `src/a.js`\n- Owned elsewhere ([B](b.md)): `src/b.js`")
    _inventory(tmp_path, "b.md", "- `src/b.js`")
    assert MOD.check(tmp_path, ["src/a.js", "src/b.js"]) == []


def test_explicit_beats_folder_and_specific_folder_beats_broad(tmp_path: Path) -> None:
    _inventory(tmp_path, "a.md", "- `src/` (the rest)")
    _inventory(tmp_path, "b.md", "- `src/special.js`\n- `src/deep/`")
    assert MOD.check(tmp_path, ["src/a.js", "src/special.js", "src/deep/z.js"]) == []


def test_equal_folder_claims_conflict(tmp_path: Path) -> None:
    _inventory(tmp_path, "a.md", "- `src/`")
    _inventory(tmp_path, "b.md", "- `src/`")
    assert MOD.check(tmp_path, ["src/a.js"]) == ["src/a.js: owned by a.md, b.md"]


def test_globs_claim_matching_files(tmp_path: Path) -> None:
    _inventory(tmp_path, "a.md", "- `services/host/team-*.js`\n- `config/{x,y}.json`\n- `assets/**`")
    tracked = ["services/host/team-chat.js", "config/x.json", "config/y.json", "assets/f/a.woff2"]
    assert MOD.check(tmp_path, tracked) == []
    assert MOD.check(tmp_path, tracked + ["config/z.json"]) == ["config/z.json: no inventory owns it"]


def test_a_folder_or_glob_claims_only_as_the_lead_of_a_list_item(tmp_path: Path) -> None:
    _inventory(tmp_path, "a.md", "- `src/a.js`, taken from `src/` and `lib/*.py`")
    assert MOD.check(tmp_path, ["src/a.js", "src/b.js", "lib/x.py"]) == [
        "src/b.js: no inventory owns it",
        "lib/x.py: no inventory owns it",
    ]


def test_a_folder_or_glob_claim_that_matches_nothing_is_stale(tmp_path: Path) -> None:
    _inventory(tmp_path, "a.md", "- `src/a.js`\n- `gone/`\n- `old/*.js`")
    assert MOD.check(tmp_path, ["src/a.js"]) == [
        "a.md: claims `gone/`, which matches no tracked file",
        "a.md: claims `old/*.js`, which matches no tracked file",
    ]


def test_design_system_may_co_list(tmp_path: Path) -> None:
    _inventory(tmp_path, "ui-ux/design-system.md", "- `styles/chat.css`, `styles/foundation.css`")
    _inventory(tmp_path, "ui-ux/chat.md", "- `styles/chat.css`")
    assert MOD.check(tmp_path, ["styles/chat.css", "styles/foundation.css"]) == []


def test_stale_explicit_path_and_missing_section_are_reported(tmp_path: Path) -> None:
    _inventory(tmp_path, "a.md", "- `src/a.js`, `src/gone.js`, `#someId`, `npm run x`")
    nosection = tmp_path / "docs" / "inventory" / "c.md"
    nosection.write_text("# c\n\n## Scope\n", encoding="utf-8")
    problems = MOD.check(tmp_path, ["src/a.js"])
    assert problems == ["c.md: no '## File coverage' section", "a.md: names `src/gone.js`, which is not a tracked file"]


class _Result:
    def __init__(self, returncode: int, stdout: str = "", stderr: str = "") -> None:
        self.returncode, self.stdout, self.stderr = returncode, stdout, stderr


def test_catalog_check_passes_and_reports_stale_files(tmp_path: Path) -> None:
    calls = []

    def ok(command, **kwargs):
        calls.append((command, kwargs["cwd"]))
        return _Result(0, "ok: 7 catalog files are current\n")

    assert MOD.catalog_problems(tmp_path, runner=ok) == []
    assert calls == [(["node", "scripts/docs/generate-inventory-catalogs.js", "--check"], tmp_path)]

    def stale(command, **kwargs):
        return _Result(1, "", "stale or missing: docs/inventory/catalogs/tool-ids.md\n")

    assert MOD.catalog_problems(tmp_path, runner=stale) == [
        "catalogs: stale or missing: docs/inventory/catalogs/tool-ids.md"
    ]
    assert MOD.catalog_problems(tmp_path, runner=lambda c, **k: _Result(2)) == ["catalogs: --check exited 2"]
