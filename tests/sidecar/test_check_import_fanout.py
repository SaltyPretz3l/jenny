import pytest

from scripts.checks import check_import_fanout as checker


def _package(root, name, modules="abcdefg"):
    package = root / "sidecar/ai" / name
    package.mkdir(parents=True, exist_ok=True)
    (package / "__init__.py").write_text("", encoding="utf-8")
    for module in modules:
        (package / (module + ".py")).write_text("", encoding="utf-8")
    return package


def _leaf(root, statement):
    """A leaf module in sidecar/ai/other, outside the sidecar/ai/pkg it imports from."""
    leaf = _package(root, "other", modules="") / "leaf.py"
    leaf.write_text(statement, encoding="utf-8")
    return leaf


@pytest.mark.parametrize("statement", ["from ..pkg import a, b, c, d, e, f, g", "from sidecar.ai.pkg import a, b, c, d, e, f, g"])
def test_package_imports_count_concrete_module_edges(tmp_path, monkeypatch, statement):
    monkeypatch.setattr(checker, "ROOT", tmp_path)
    _package(tmp_path, "pkg")
    assert checker.count_internal_imports(_leaf(tmp_path, statement)) == 7


def test_own_package_imports_do_not_count(tmp_path, monkeypatch):
    monkeypatch.setattr(checker, "ROOT", tmp_path)
    package = _package(tmp_path, "pkg", modules="abcdefgh")
    (package / "__init__.py").write_text("SHARED = 1\n", encoding="utf-8")
    leaf = package / "leaf.py"
    leaf.write_text(
        "from . import a, b, c, d, e, f, g\n"
        "from .h import thing\n"
        "from sidecar.ai.pkg import SHARED\n"
        "import sidecar.ai.pkg.a\n",
        encoding="utf-8",
    )
    assert checker.count_internal_imports(leaf) == 0


def test_subpackage_and_parent_package_imports_still_count(tmp_path, monkeypatch):
    monkeypatch.setattr(checker, "ROOT", tmp_path)
    package = _package(tmp_path, "pkg", modules="a")
    sub = package / "sub"
    sub.mkdir()
    (sub / "__init__.py").write_text("", encoding="utf-8")
    (sub / "x.py").write_text("", encoding="utf-8")
    (tmp_path / "sidecar/ai/top.py").write_text("", encoding="utf-8")
    leaf = package / "leaf.py"
    leaf.write_text(
        "from . import a, sub\nfrom .sub import x\nfrom sidecar.ai import top\n", encoding="utf-8"
    )
    # a is own-package; the subpackage, its module and the parent's module count.
    assert checker.count_internal_imports(leaf) == 3


def test_symbols_and_repeated_module_edges_are_not_extra_dependencies(tmp_path, monkeypatch):
    monkeypatch.setattr(checker, "ROOT", tmp_path)
    package = _package(tmp_path, "pkg", modules="")
    (package / "module.py").write_text("class A: pass\nclass B: pass", encoding="utf-8")
    leaf = _leaf(tmp_path, "from ..pkg.module import A, B\nfrom sidecar.ai.pkg.module import A\n")
    assert checker.count_internal_imports(leaf) == 1


def test_a_pinned_module_below_its_pin_fails_so_it_cannot_regrow(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(checker, "ROOT", tmp_path)
    _package(tmp_path, "pkg")
    leaf = _leaf(tmp_path, "from ..pkg import a, b, c, d, e, f, g")
    monkeypatch.setattr(checker, "TARGET", tmp_path / "sidecar/ai")
    monkeypatch.setattr(checker, "EXEMPT", set())
    monkeypatch.setattr(checker, "WIRING_CAPS", {})
    monkeypatch.setattr(checker, "CONCRETE_EDGE_BASELINE", {leaf.resolve(): 7})
    assert checker.main() == 0
    leaf.write_text("from ..pkg import a, b, c, d, e, f", encoding="utf-8")
    assert checker.main() == 1
    assert "below its CONCRETE_EDGE_BASELINE pin of 7" in capsys.readouterr().out


def test_over_the_cap_fails_and_names_the_rule(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(checker, "ROOT", tmp_path)
    _package(tmp_path, "pkg")
    _leaf(tmp_path, "from ..pkg import a, b, c, d, e, f, g")
    monkeypatch.setattr(checker, "TARGET", tmp_path / "sidecar/ai")
    monkeypatch.setattr(checker, "EXEMPT", set())
    monkeypatch.setattr(checker, "WIRING_CAPS", {})
    monkeypatch.setattr(checker, "CONCRETE_EDGE_BASELINE", {})
    assert checker.main() == 1
    assert "imports 7 modules outside its own package" in capsys.readouterr().out


def test_type_checking_imports_are_excluded_but_runtime_else_is_counted(tmp_path, monkeypatch):
    monkeypatch.setattr(checker, "ROOT", tmp_path)
    _package(tmp_path, "pkg", modules="abcdefgh")
    leaf = _leaf(
        tmp_path,
        "from typing import TYPE_CHECKING\n"
        "import typing\n"
        "from ..pkg import a\n"
        "if TYPE_CHECKING:\n"
        "    from ..pkg import b, c\n"
        "    import sidecar.ai.pkg.d\n"
        "else:\n"
        "    from ..pkg import e\n"
        "if typing.TYPE_CHECKING:\n"
        "    from ..pkg import f\n"
        "if not TYPE_CHECKING:\n"
        "    from ..pkg import g\n"
        "else:\n"
        "    from ..pkg import h\n",
    )
    # Runtime imports are only a, e, and g (b, c, d, f, h live in TYPE_CHECKING-only branches).
    assert checker.count_internal_imports(leaf) == 3


def test_redundant_concrete_edge_pin_covered_by_wiring_cap_fails(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(checker, "ROOT", tmp_path)
    _package(tmp_path, "pkg")
    leaf = _leaf(tmp_path, "from ..pkg import a, b, c, d, e, f, g")
    monkeypatch.setattr(checker, "TARGET", tmp_path / "sidecar/ai")
    monkeypatch.setattr(checker, "EXEMPT", set())
    monkeypatch.setattr(checker, "WIRING_CAPS", {leaf.resolve(): 8})
    monkeypatch.setattr(checker, "CONCRETE_EDGE_BASELINE", {leaf.resolve(): 7})
    assert checker.main() == 1
    assert "redundant CONCRETE_EDGE_BASELINE pin 7" in capsys.readouterr().out


def test_real_repo_passes(capsys):
    assert checker.main() == 0
    assert "PASS: import fan-out check" in capsys.readouterr().out


def test_jb280_an_own_package_init_cannot_re_export_around_the_cap(tmp_path, monkeypatch):
    monkeypatch.setattr(checker, "ROOT", tmp_path)
    _package(tmp_path, "pkg")
    facade = _package(tmp_path, "facade", modules="")
    (facade / "__init__.py").write_text(
        "from sidecar.ai.pkg import a, b, c, d\n", encoding="utf-8"
    )
    leaf = facade / "leaf.py"
    leaf.write_text(
        "from sidecar.ai.facade import a\nfrom sidecar.ai.pkg import e, f, g\n", encoding="utf-8"
    )
    # The init's four outside edges count against the importer: 4 + 3 = 7.
    assert checker.count_internal_imports(leaf) == 7
    # A module that does not touch the init pays nothing for it.
    (facade / "other.py").write_text("from sidecar.ai.pkg import e\n", encoding="utf-8")
    assert checker.count_internal_imports(facade / "other.py") == 1


def test_jb280_a_package_init_is_checked_against_the_cap(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(checker, "ROOT", tmp_path)
    _package(tmp_path, "pkg")
    facade = _package(tmp_path, "facade", modules="")
    (facade / "__init__.py").write_text(
        "from sidecar.ai.pkg import a, b, c, d, e, f, g\n", encoding="utf-8"
    )
    monkeypatch.setattr(checker, "TARGET", tmp_path / "sidecar/ai")
    monkeypatch.setattr(checker, "EXEMPT", set())
    monkeypatch.setattr(checker, "WIRING_CAPS", {})
    monkeypatch.setattr(checker, "CONCRETE_EDGE_BASELINE", {})
    assert checker.main() == 1
    assert "facade" in capsys.readouterr().out
