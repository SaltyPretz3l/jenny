"""In-process tests for the Python-runtime isolated exec wrapper.

`_exec_wrapper.main` is normally invoked as a subprocess entrypoint inside the
python_runtime sandbox venv, so the existing tests (which spawn it) never
attribute coverage to it -- and matplotlib (which it imports at module load) is
only present in that runtime venv, not the sidecar test env. These tests install
a faithful fake matplotlib (the same pattern the existing surrogate-stripping
test uses), re-import the wrapper fresh, and drive `main()` plus every helper
in-process so the stdout/expr/error/figure/table paths are actually exercised.
"""

from __future__ import annotations

import importlib
import json
import sys
import types
from pathlib import Path

import pytest

_WRAPPER_MODULE = "sidecar.ai.tools.builtins.python_runtime._exec_wrapper"


class _FakeFigure:
    def __init__(self, num: int) -> None:
        self.num = num

    def savefig(self, path, **_kwargs) -> None:
        # Write a placeholder so the wrapper's "did a file land?" logic is real.
        Path(path).write_bytes(b"\x89PNG\r\n\x1a\n")

    def get_size_inches(self) -> tuple[float, float]:
        return 1.0, 1.0

    def get_axes(self) -> list[object]:
        return [object()]


@pytest.fixture
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Install a fake matplotlib, re-import the wrapper fresh, yield both."""
    state: dict[str, list[int]] = {"fignums": []}

    fake_mpl = types.ModuleType("matplotlib")
    fake_mpl.use = lambda *_a, **_k: None  # type: ignore[attr-defined]
    fake_plt = types.ModuleType("matplotlib.pyplot")
    fake_plt.get_fignums = lambda: list(state["fignums"])  # type: ignore[attr-defined]
    fake_plt.figure = lambda num=None, *_a, **_k: _FakeFigure(num)  # type: ignore[attr-defined]
    fake_plt.close = lambda *_a, **_k: state["fignums"].clear()  # type: ignore[attr-defined]
    fake_plt.plot = lambda *_a, **_k: state["fignums"].append(len(state["fignums"]))  # type: ignore[attr-defined]
    fake_plt.show = lambda *_a, **_k: None  # type: ignore[attr-defined]  # wrapper overrides this on import
    fake_plt.gcf = lambda: _FakeFigure(state["fignums"][-1])  # type: ignore[attr-defined]
    fake_mpl.pyplot = fake_plt  # type: ignore[attr-defined]

    monkeypatch.setitem(sys.modules, "matplotlib", fake_mpl)
    monkeypatch.setitem(sys.modules, "matplotlib.pyplot", fake_plt)
    monkeypatch.delitem(sys.modules, _WRAPPER_MODULE, raising=False)
    wrapper = importlib.import_module(_WRAPPER_MODULE)

    yield types.SimpleNamespace(wrapper=wrapper, state=state, tmp_path=tmp_path)

    # Pop the fake-bound module so a later importer re-imports against its own
    # matplotlib substitute rather than this fixture's now-removed fake.
    sys.modules.pop(_WRAPPER_MODULE, None)


def _run_main(env, source: str) -> tuple[int, dict]:
    script = env.tmp_path / "script.py"
    script.write_text(source, encoding="utf-8")
    result = env.tmp_path / "result.json"
    out_dir = env.tmp_path / "out"
    exit_code = env.wrapper.main(["_prog", str(script), str(result), str(out_dir)])
    payload = json.loads(result.read_text(encoding="utf-8"))
    return exit_code, payload


# --- main(): stdout + trailing-expression repr --------------------------------

def test_main_captures_stdout_and_last_expression(env) -> None:
    exit_code, payload = _run_main(env, "print('hello world')\n1 + 2\n")

    assert exit_code == 0
    assert payload["stdout"] == "hello world\n"
    assert payload["stderr"] == ""
    assert payload["error"] is None
    assert payload["last_expr_repr"] == repr(3)
    assert payload["images"] == []
    assert payload["tables"] == []


def test_main_statement_only_has_no_last_expression(env) -> None:
    exit_code, payload = _run_main(env, "x = 41\ny = x + 1\n")

    assert exit_code == 0
    assert payload["last_expr_repr"] is None
    assert payload["error"] is None


def test_child_stdout_capture_is_bounded_before_result_serialization(env) -> None:
    capture = env.wrapper._BoundedTextCapture(max_chars=8)

    assert capture.write("secret-output") == len("secret-output")
    assert capture.total_chars == len("secret-output")
    assert capture.truncated is True
    assert capture.getvalue().startswith("secret-o")
    assert "truncated by python runtime child budget" in capture.getvalue()


def test_main_trailing_expression_evaluating_to_none_is_omitted(env) -> None:
    # Final line is an Expr whose value is None -> exercises `if expr_value is not None`.
    exit_code, payload = _run_main(env, "print('only stdout')\n")

    assert exit_code == 0
    assert payload["stdout"] == "only stdout\n"
    assert payload["last_expr_repr"] is None


# --- main(): error path -------------------------------------------------------

def test_main_error_path_returns_structured_payload(env) -> None:
    exit_code, payload = _run_main(env, "raise ValueError('boom')\n")

    assert exit_code == 1
    error = payload["error"]
    assert error["type"] == "ValueError"
    assert error["message"] == "boom"
    assert "Traceback (most recent call last):" in error["traceback"]
    assert "ValueError: boom" in error["traceback"]
    assert payload["last_expr_repr"] is None


# --- main(): matplotlib figure capture ---------------------------------------

def test_main_captures_figure_on_show(env) -> None:
    source = "import matplotlib.pyplot as plt\nplt.plot([1, 2, 3])\nplt.show()\n"
    exit_code, payload = _run_main(env, source)

    assert exit_code == 0
    assert payload["images"] == ["figure_0.png"]
    assert (env.tmp_path / "out" / "figure_0.png").is_file()


def test_main_captures_dangling_figure_in_finally(env) -> None:
    # No plt.show(): the open figure is swept up by main()'s finally block.
    source = "import matplotlib.pyplot as plt\nplt.plot([3, 1, 2])\n"
    exit_code, payload = _run_main(env, source)

    assert exit_code == 0
    assert payload["images"] == ["figure_0.png"]
    assert (env.tmp_path / "out" / "figure_0.png").is_file()


def test_main_preserves_shown_then_dangling_figure_order(env) -> None:
    source = (
        "import matplotlib.pyplot as plt\n"
        "plt.plot([1, 2, 3])\n"
        "plt.show()\n"
        "plt.plot([3, 2, 1])\n"
    )

    exit_code, payload = _run_main(env, source)

    assert exit_code == 0
    assert payload["images"] == ["figure_0.png", "figure_1.png"]


def test_main_captures_a_figure_saved_and_closed(env) -> None:
    # Gate 2026-10-14 F8: a figure saved to disk and then closed never reached
    # the end-of-run sweep, so the chart never showed in chat.
    source = "import matplotlib.pyplot as plt\nplt.plot([1, 2])\nplt.close()\n"

    exit_code, payload = _run_main(env, source)

    assert exit_code == 0
    assert payload["images"] == ["figure_0.png"]


def test_main_close_all_with_nothing_open_captures_nothing(env) -> None:
    exit_code, payload = _run_main(env, "import matplotlib.pyplot as plt\nplt.close('all')\n")

    assert exit_code == 0
    assert payload["images"] == []


def test_main_close_capture_respects_the_image_cap(env) -> None:
    source = (
        "import matplotlib.pyplot as plt\n"
        "for _ in range(9):\n"
        "    plt.plot([1, 2])\n"
        "    plt.close()\n"
    )

    exit_code, payload = _run_main(env, source)

    assert exit_code == 0
    assert len(payload["images"]) == env.wrapper._MAX_IMAGES


def test_main_show_then_close_does_not_duplicate(env) -> None:
    source = "import matplotlib.pyplot as plt\nplt.plot([1, 2])\nplt.show()\nplt.close()\n"

    exit_code, payload = _run_main(env, source)

    assert exit_code == 0
    assert payload["images"] == ["figure_0.png"]


# --- main(): pandas table collection -----------------------------------------

def test_main_collects_dataframe_tables(env) -> None:
    source = "import pandas as pd\nframe = pd.DataFrame({'a': [1, 2], 'b': [3, 4]})\n"
    exit_code, payload = _run_main(env, source)

    assert exit_code == 0
    tables = payload["tables"]
    assert len(tables) == 1
    assert tables[0]["name"] == "frame"
    assert tables[0]["shape"] == [2, 2]
    assert "<table" in tables[0]["html"]


def test_child_table_collection_caps_count_columns_cells_and_aggregate(env) -> None:
    import pandas as pd

    frame = pd.DataFrame(
        [["x" * 10_000] * (env.wrapper._MAX_TABLE_COLUMNS + 4)],
    )
    namespace = {f"table_{index}": frame for index in range(20)}

    tables = env.wrapper._collect_tables(namespace)

    assert len(tables) == env.wrapper._MAX_TABLES
    assert sum(len(str(table["html"])) for table in tables) <= (
        env.wrapper._MAX_TOTAL_TABLE_HTML_CHARS
    )
    assert "x" * (env.wrapper._MAX_TABLE_CELL_CHARS + 1) not in str(tables)


# --- helper-level coverage of edge branches ----------------------------------

def test_collect_tables_skips_private_and_non_dataframe(env) -> None:
    import pandas as pd  # type: ignore

    frame = pd.DataFrame({"a": [1]})
    namespace = {"_hidden": frame, "scalar": 5, "visible": frame}

    tables = env.wrapper._collect_tables(namespace)

    assert [t["name"] for t in tables] == ["visible"]


def test_collect_tables_without_pandas_returns_empty(env, monkeypatch: pytest.MonkeyPatch) -> None:
    # Make `import pandas` fail inside the helper to exercise the except branch.
    monkeypatch.setitem(sys.modules, "pandas", None)

    assert env.wrapper._collect_tables({"frame": object()}) == []


def test_compile_user_code_separates_trailing_expression(env) -> None:
    exec_code, expr_code = env.wrapper._compile_user_code("x = 10\nx * 2\n")

    namespace: dict[str, object] = {}
    exec(exec_code, namespace, namespace)
    assert expr_code is not None
    assert eval(expr_code, namespace, namespace) == 20


def test_compile_user_code_no_trailing_expression(env) -> None:
    exec_code, expr_code = env.wrapper._compile_user_code("x = 10\n")

    assert expr_code is None
    namespace: dict[str, object] = {}
    exec(exec_code, namespace, namespace)
    assert namespace["x"] == 10


def test_compile_user_code_empty_source(env) -> None:
    exec_code, expr_code = env.wrapper._compile_user_code("")

    assert expr_code is None
    exec(exec_code, {}, {})  # must not raise


def test_format_traceback_without_user_frames_omits_wrapper_paths(env) -> None:
    try:
        raise RuntimeError("native boom")
    except RuntimeError as error:
        formatted = env.wrapper._format_traceback(error)

    # No frame has filename "<analysis>": only the exception line is kept, so
    # no absolute wrapper or stdlib path reaches the model.
    assert formatted == "RuntimeError: native boom\n"
    assert __file__ not in formatted


def test_main_syntax_error_reports_only_the_user_line(env) -> None:
    exit_code, payload = _run_main(env, "x = 1\ndef broken(:\n")

    assert exit_code == 1
    error = payload["error"]
    assert error["type"] == "SyntaxError"
    assert 'File "<analysis>", line 2' in error["traceback"]
    assert "Traceback (most recent call last)" not in error["traceback"]
    assert "_exec_wrapper" not in error["traceback"]
    assert str(Path(env.wrapper.__file__).parent) not in error["traceback"]


# --- main(): SystemExit / KeyboardInterrupt still write the result ------------

def test_main_sys_exit_zero_keeps_output_and_succeeds(env) -> None:
    exit_code, payload = _run_main(env, "import sys\nprint('hi')\nsys.exit(0)\n")

    assert exit_code == 0
    assert payload["stdout"] == "hi\n"
    assert payload["error"] is None


def test_main_bare_sys_exit_succeeds(env) -> None:
    exit_code, payload = _run_main(env, "import sys\nsys.exit()\n")

    assert exit_code == 0
    assert payload["error"] is None


def test_main_nonzero_sys_exit_reports_a_system_exit_error(env) -> None:
    exit_code, payload = _run_main(env, "import sys\nprint('partial')\nsys.exit('bad input')\n")

    assert exit_code == 1
    assert payload["stdout"] == "partial\n"
    assert payload["error"]["type"] == "SystemExit"
    assert payload["error"]["message"] == "bad input"


def test_main_keyboard_interrupt_writes_the_result(env) -> None:
    exit_code, payload = _run_main(env, "raise KeyboardInterrupt\n")

    assert exit_code == 130
    assert payload["error"]["type"] == "KeyboardInterrupt"


# --- tables: pandas is never imported on the user's behalf -------------------

def test_main_does_not_import_pandas_when_user_code_never_did(
    env, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delitem(sys.modules, "pandas", raising=False)

    exit_code, payload = _run_main(env, "x = 1\n")

    assert exit_code == 0
    assert payload["tables"] == []
    assert "pandas" not in sys.modules


def test_wrapper_table_budgets_match_the_parent(env) -> None:
    from sidecar.ai.tools.builtins.python_runtime import output

    assert env.wrapper._MAX_TABLES == output.MAX_TABLES
    assert env.wrapper._MAX_TABLE_ROWS == output.MAX_TABLE_ROWS
    assert env.wrapper._MAX_TABLE_HTML_CHARS == output.MAX_TABLE_HTML_CHARS
    assert env.wrapper._MAX_TOTAL_TABLE_HTML_CHARS == output.MAX_TOTAL_TABLE_HTML_CHARS
    assert env.wrapper._MAX_TABLE_NAME_CHARS == output.MAX_TABLE_NAME_CHARS


def test_safe_json_dumps_replaces_lone_surrogate(env) -> None:
    serialized = env.wrapper._safe_json_dumps({"k": "bad\udc8fvalue"})

    assert "\udc8f" not in serialized
    assert json.loads(serialized) == {"k": "bad�value"}


def test_main_marks_the_work_folder_before_user_code_runs(env) -> None:
    from sidecar.ai.tools.builtins.python_runtime.sandbox import CODE_STARTED_MARKER

    seen = env.tmp_path / "seen.txt"
    marker = env.tmp_path / "out" / CODE_STARTED_MARKER
    _run_main(env, f"import pathlib\npathlib.Path({str(seen)!r}).write_text(str(pathlib.Path({str(marker)!r}).exists()))\n")

    # JB-035: the marker exists while the code runs, so a missing result after it is never retried.
    assert seen.read_text(encoding="utf-8") == "True"
