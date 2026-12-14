from __future__ import annotations

import sys
from collections.abc import Iterator
from pathlib import Path

import pytest

from sidecar.ai.tools.builtins import edit_file as edit_module
from sidecar.ai.tools.builtins import filesystem as filesystem_module
from sidecar.ai.tools.builtins import syntax_check
from sidecar.ai.tools.builtins.settings import configure_shell_security
from sidecar.ai.tools.workspace import WorkspaceGuard

_SAVED = " The file was saved as written."


def _guard(tmp_path: Path) -> WorkspaceGuard:
    return WorkspaceGuard(str(tmp_path))


@pytest.fixture(autouse=True)
def _reset_settings() -> Iterator[None]:
    filesystem_module.configure_filesystem_tools(None)
    configure_shell_security({})
    yield
    filesystem_module.configure_filesystem_tools(None)
    configure_shell_security({})


def _snapshot(tmp_path: Path, relative_path: str) -> dict[str, object]:
    result = filesystem_module.read_file_tool({"path": relative_path}, _guard(tmp_path))
    snapshot = result.metadata.get("read_snapshot")
    assert isinstance(snapshot, dict)
    return snapshot


def _edit(tmp_path: Path, name: str, old: str, new: str):
    return edit_module.edit_file_tool(
        {
            "file_path": name,
            "old_string": old,
            "new_string": new,
            "expected_read_snapshot": _snapshot(tmp_path, name),
        },
        _guard(tmp_path),
    )


def _write(tmp_path: Path, name: str, content: str, *, overwrite: bool = False):
    arguments: dict[str, object] = {"path": name, "content": content}
    if overwrite:
        arguments["expected_read_snapshot"] = _snapshot(tmp_path, name)
    return filesystem_module.write_file_tool(arguments, _guard(tmp_path))


def test_edit_file_reports_python_syntax_error(tmp_path: Path) -> None:
    (tmp_path / "app.py").write_text("def f():\n    return 1\n", encoding="utf-8")
    result = _edit(tmp_path, "app.py", "return 1", "return (1")
    assert result.success is True
    assert (tmp_path / "app.py").read_text(encoding="utf-8") == "def f():\n    return (1\n"
    version = f"{sys.version_info.major}.{sys.version_info.minor}"
    assert result.output.endswith(
        f"\n\nSyntax check (Python {version}): app.py line 2, column 12: "
        f"'(' was never closed.{_SAVED}"
    )
    assert result.metadata["syntax_check"] == {
        "status": "error", "language": "python", "line": 2, "column": 12,
    }


def test_write_file_reports_json_syntax_error(tmp_path: Path) -> None:
    result = _write(tmp_path, "rates.json", '{\n  "EUR": 1.1,\n}\n')
    assert result.success is True
    assert (tmp_path / "rates.json").read_text(encoding="utf-8") == '{\n  "EUR": 1.1,\n}\n'
    assert result.output.endswith(
        "\n\nSyntax check (JSON): rates.json line 3, column 1: "
        f"Expecting property name enclosed in double quotes.{_SAVED}"
    )
    assert result.metadata["syntax_check"] == {
        "status": "error", "language": "json", "line": 3, "column": 1,
    }


def test_edit_file_clean_python_adds_no_text(tmp_path: Path) -> None:
    (tmp_path / "app.py").write_text("def f():\n    return 1\n", encoding="utf-8")
    result = _edit(tmp_path, "app.py", "return 1", "return 2")
    assert result.output == "The file app.py has been updated."
    assert result.metadata["syntax_check"] == {"status": "ok", "language": "python"}


def test_write_file_clean_json_adds_no_text(tmp_path: Path) -> None:
    result = _write(tmp_path, "rates.json", '{"EUR": 1.1}\n')
    assert result.output.startswith("Wrote ")
    assert "Syntax check" not in result.output
    assert result.metadata["syntax_check"] == {"status": "ok", "language": "json"}


def test_unsupported_extension_is_not_checked(tmp_path: Path) -> None:
    result = _write(tmp_path, "notes.txt", "def f(:\n")
    assert result.success is True
    assert "Syntax check" not in result.output
    assert "syntax_check" not in result.metadata


@pytest.mark.parametrize(
    "name",
    [
        "tsconfig.json",
        "tsconfig.build.json",
        "jsconfig.json",
        "settings.jsonc",
        ".vscode/launch.json",
        "devcontainer.json",
        ".devcontainer.json",
        ".eslintrc.json",
    ],
)
def test_json_types_that_allow_comments_are_skipped(tmp_path: Path, name: str) -> None:
    (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
    result = _write(tmp_path, name, '{\n  // comment\n  "a": 1,\n}\n')
    assert result.success is True
    assert "Syntax check" not in result.output
    assert result.metadata["syntax_check"] == {
        "status": "skipped", "language": "json", "reason": "comments_allowed",
    }


def test_file_over_one_mib_is_skipped(tmp_path: Path) -> None:
    content = "x = (1\n" + "#" * (1_048_576 - len("x = (1\n") + 1)
    assert len(content.encode("utf-8")) == 1_048_577
    result = _write(tmp_path, "big.py", content)
    assert result.success is True
    assert "Syntax check" not in result.output
    assert result.metadata["syntax_check"] == {
        "status": "skipped", "language": "python", "reason": "too_large",
    }


def test_file_of_exactly_one_mib_is_checked(tmp_path: Path) -> None:
    content = "x = (1\n" + "#" * (1_048_576 - len("x = (1\n"))
    result = _write(tmp_path, "edge.py", content)
    assert "Syntax check (Python" in result.output


def test_unchanged_write_runs_no_check(tmp_path: Path) -> None:
    (tmp_path / "app.py").write_bytes(b"def f(:\n")
    result = _write(tmp_path, "app.py", "def f(:\n", overwrite=True)
    assert result.success is True
    assert result.output == "No changes written to app.py."
    assert "syntax_check" not in result.metadata


def test_failed_write_runs_no_check(tmp_path: Path) -> None:
    (tmp_path / "app.py").write_text("x = 1\n", encoding="utf-8")
    result = _write(tmp_path, "app.py", "def f(:\n")  # overwrite without a read snapshot
    assert result.success is False
    assert "Syntax check" not in result.output
    assert "syntax_check" not in result.metadata
    assert (tmp_path / "app.py").read_text(encoding="utf-8") == "x = 1\n"


def test_flag_off_adds_nothing(tmp_path: Path) -> None:
    configure_shell_security({"edit_syntax_check": False})
    result = _write(tmp_path, "rates.json", '{"a": 1,}\n')
    assert result.output == "Wrote 10 bytes to rates.json"
    assert "syntax_check" not in result.metadata


def test_code_is_never_run(tmp_path: Path) -> None:
    victim = tmp_path / "x"
    victim.write_text("keep", encoding="utf-8")
    result = _write(tmp_path, "evil.py", 'import os; os.remove("x")\nbroken = (\n')
    assert "Syntax check (Python" in result.output
    assert victim.read_text(encoding="utf-8") == "keep"


def test_parser_crash_leaves_write_result_intact(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def explode(*_args: object, **_kwargs: object) -> object:
        raise RuntimeError("parser exploded")

    monkeypatch.setattr(syntax_check, "_parse_python", explode)
    result = _write(tmp_path, "app.py", "x = 1\n")
    assert result.success is True
    assert result.output == "Wrote 6 bytes to app.py"
    assert (tmp_path / "app.py").read_text(encoding="utf-8") == "x = 1\n"
    assert result.metadata["syntax_check"] == {
        "status": "skipped", "language": "python", "reason": "parser_failed",
    }


def test_null_byte_and_deep_nesting_do_not_raise(tmp_path: Path) -> None:
    nul = _write(tmp_path, "nul.py", "x = 1\x00\n")
    assert nul.success is True
    deep = _write(tmp_path, "deep.json", "[" * 100_000 + "]" * 100_000)
    assert deep.success is True
    assert deep.metadata["syntax_check"]["status"] in {"ok", "skipped"}


def test_long_message_is_clipped_to_one_line() -> None:
    assert "\n" not in syntax_check._clip("a\n  b " * 100)
    assert len(syntax_check._clip("word " * 200)) <= 200
