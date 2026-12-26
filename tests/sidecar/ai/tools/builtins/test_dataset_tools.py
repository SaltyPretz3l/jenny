"""Row 238: dataset_inspect and dataset_query.

These run the real worker in a real child process (the test interpreter, which
has duckdb from the dev extra), under the real process limits: the boundary
under test is the worker's DuckDB lockdown plus the sidecar's path checks, and
a stubbed worker would prove neither.
"""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any

import pytest

from sidecar.ai.error_codes import (
    CMP_TOOL_COMMAND_ABORTED,
    CMP_TOOL_DATASET_QUERY_FAILED,
    CMP_TOOL_DATASET_REFUSED,
    CMP_TOOL_DATASET_UNAVAILABLE,
    CMP_TOOL_DISABLED,
)
from sidecar.ai.tools.builtins.dataset import launch as launch_module
from sidecar.ai.tools.builtins.dataset import limits
from sidecar.ai.tools.builtins.dataset import tool as tool_module
from sidecar.ai.tools.builtins.dataset import worker as worker_module
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace import WorkspaceGuard


def _resolve_duckdb_python() -> Path | None:
    configured = os.environ.get("JENNY_TEST_DATASET_PYTHON", "").strip()
    if configured and Path(configured).is_file():
        return Path(configured)
    if importlib.util.find_spec("duckdb") is not None:
        return Path(sys.executable)
    return None


_DUCKDB_PYTHON = _resolve_duckdb_python()
if _DUCKDB_PYTHON is None:
    pytest.skip(
        "duckdb not installed and JENNY_TEST_DATASET_PYTHON not set", allow_module_level=True
    )

pytestmark = pytest.mark.skipif(
    sys.platform not in ("win32", "linux"), reason="the managed runtime is Windows and Linux only"
)


@pytest.fixture
def work_dirs(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> list[Path]:
    """Run against this interpreter and record every worker directory created."""
    created: list[Path] = []
    temp_parent = tmp_path / "temp"
    temp_parent.mkdir()
    real_mkdtemp = launch_module.tempfile.mkdtemp

    def recording_mkdtemp(*args: Any, **kwargs: Any) -> str:
        path = real_mkdtemp(*args, **{**kwargs, "dir": str(temp_parent)})
        created.append(Path(path))
        return path

    monkeypatch.setattr(launch_module.tempfile, "mkdtemp", recording_mkdtemp)
    assert _DUCKDB_PYTHON is not None
    worker_py = _DUCKDB_PYTHON
    monkeypatch.setattr(launch_module, "ensure_runtime_venv", lambda *_a, **_k: worker_py)
    monkeypatch.setattr(launch_module, "_DATASET_CONFIG", {})
    return created


@pytest.fixture
def project(tmp_path: Path) -> Path:
    root = tmp_path / "project"
    (root / "data").mkdir(parents=True)
    (root / "data" / "sales.csv").write_text(
        "id,region,amount\n1,north,10\n2,south,20\n3,north,30\n", encoding="utf-8"
    )
    (root / "data" / "notes.jsonl").write_text(
        '{"id":1,"note":"a"}\n{"id":2,"note":"b"}\n', encoding="utf-8"
    )
    (root / "secret.txt").write_text("hunter2\n", encoding="utf-8")
    (root / ".env").write_text("KEY=hunter2\n", encoding="utf-8")
    return root


def _query(
    project: Path, sql: str, sources: list[dict[str, str]] | None = None, **extra: Any
) -> dict[str, Any]:
    arguments: dict[str, object] = {
        "sources": sources
        if sources is not None
        else [{"name": "sales", "path": "data/sales.csv"}],
        "sql": sql,
        **extra,
    }
    result = tool_module.dataset_query_tool(arguments, WorkspaceGuard(str(project)))
    assert result.success is True
    return json.loads(result.output)


def _refusal(project: Path, sql: str, **extra: Any) -> ToolExecutionFailure:
    with pytest.raises(ToolExecutionFailure) as raised:
        _query(project, sql, **extra)
    return raised.value


def test_query_returns_a_small_aggregated_result(project: Path, work_dirs: list[Path]) -> None:
    out = _query(
        project, "SELECT region, sum(amount) AS total FROM sales GROUP BY region ORDER BY region"
    )
    assert [column["name"] for column in out["columns"]] == ["region", "total"]
    assert out["rows"] == [["north", 40], ["south", 20]]
    assert out["truncated"] is False
    assert work_dirs and not any(path.exists() for path in work_dirs), (
        "the worker directory is removed"
    )


def test_results_carry_counts_for_the_chat_row_and_no_data(
    project: Path, work_dirs: list[Path]
) -> None:
    query = tool_module.dataset_query_tool(
        {
            "sources": [{"name": "sales", "path": "data/sales.csv"}],
            "sql": "SELECT range AS n FROM range(30)",
            "max_rows": 10,
        },
        WorkspaceGuard(str(project)),
    )
    assert query.metadata == {"result_kind": "dataset", "row_count": 10, "truncated": True}


def test_inspect_reports_schema_count_and_sample(project: Path, work_dirs: list[Path]) -> None:
    result = tool_module.dataset_inspect_tool(
        {"paths": ["data/sales.csv", "data/notes.jsonl"], "sample_rows": 2, "summarize": True},
        WorkspaceGuard(str(project)),
    )
    files = json.loads(result.output)["files"]
    assert [entry["path"] for entry in files] == ["data/sales.csv", "data/notes.jsonl"]
    assert [column["name"] for column in files[0]["columns"]] == ["id", "region", "amount"]
    assert files[0]["row_count"] == 3 and files[1]["row_count"] == 2
    assert len(files[0]["sample"]) == 2
    assert {entry["name"] for entry in files[0]["summary"]} == {"id", "region", "amount"}
    assert not any(path.exists() for path in work_dirs)


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT 1; SELECT 2",
        "SELECT 1 /* ; */ ; DROP VIEW sales",
        "COPY (SELECT 1) TO 'out.csv'",
        "ATTACH 'x.db' AS x",
        "INSTALL httpfs",
        "LOAD httpfs",
        "SET memory_limit = '64GB'",
        "PRAGMA database_list",
        "EXPORT DATABASE 'dump'",
        "CREATE TABLE t AS SELECT 1",
        "INSERT INTO sales VALUES (4, 'east', 1)",
        "CALL pragma_version()",
        "EXPLAIN SELECT 1",
        "SELECT (",
    ],
)
def test_anything_but_one_select_is_refused_before_it_runs(
    project: Path, work_dirs: list[Path], sql: str
) -> None:
    error = _refusal(project, sql)
    assert error.code == CMP_TOOL_DATASET_REFUSED
    assert not any(path.exists() for path in work_dirs)
    assert sorted(path.name for path in project.iterdir()) == [".env", "data", "secret.txt"], (
        "nothing was written"
    )


@pytest.mark.parametrize(
    "sql_template",
    [
        "SELECT * FROM read_csv('{secret}')",
        "SELECT * FROM '{secret}'",
        "SELECT * FROM read_text('{secret}')",
        "SELECT * FROM read_blob('{env}')",
        "SELECT * FROM glob('{root}/*')",
        "SELECT * FROM read_csv('{root}/data/../secret.txt')",
        "SELECT * FROM read_csv(['{sales}', '{secret}'])",
    ],
)
def test_sql_cannot_read_a_file_that_is_not_a_named_source(
    project: Path, work_dirs: list[Path], sql_template: str
) -> None:
    sql = sql_template.format(
        secret=(project / "secret.txt").as_posix(),
        env=(project / ".env").as_posix(),
        root=project.as_posix(),
        sales=(project / "data" / "sales.csv").as_posix(),
    )
    error = _refusal(project, sql)
    # DuckDB refuses the file access, or (a bare path with no data suffix) never
    # treats the text as a file at all; either way nothing was read.
    assert error.code in {CMP_TOOL_DATASET_REFUSED, CMP_TOOL_DATASET_QUERY_FAILED}
    assert "hunter2" not in error.message


@pytest.mark.parametrize(
    ("sources", "fragment"),
    [
        ([{"name": "s", "path": "secret.txt"}], "unsupported file type"),
        ([{"name": "s", "path": ".env"}], "credentials or key file"),
        ([{"name": "s", "path": "data/missing.csv"}], "missing.csv"),
        ([{"name": "s", "path": "data"}], "data"),
        ([{"name": "s", "path": "**/*.csv"}], "'**' is not supported"),
        ([{"name": "s", "path": "data/[*.csv"}], "matches no file"),
        ([{"name": "1bad", "path": "data/sales.csv"}], "name"),
        ([{"name": "a b", "path": "data/sales.csv"}], "name"),
        (
            [{"name": "s", "path": "data/sales.csv"}, {"name": "S", "path": "data/sales.csv"}],
            "twice",
        ),
        ([{"name": "s", "path": "data/*.nothing"}], "matches no file"),
        ([{"name": "s", "path": "../*.csv"}], "relative"),
        ([{"name": "s", "path": "data/*"}], "mixes file types"),
        ([], "at least one"),
        ([{"name": f"s{i}", "path": "data/sales.csv"} for i in range(17)], "at most 16"),
    ],
)
def test_bad_sources_are_refused_without_launching(
    project: Path, work_dirs: list[Path], sources: list[dict[str, str]], fragment: str
) -> None:
    with pytest.raises(ToolExecutionFailure) as raised:
        _query(project, "SELECT 1", sources=sources)
    assert fragment in raised.value.message
    assert work_dirs == [], "no worker directory was created"


def test_a_path_outside_the_project_is_refused(
    project: Path, tmp_path: Path, work_dirs: list[Path]
) -> None:
    outside = tmp_path / "outside.csv"
    outside.write_text("a\n1\n", encoding="utf-8")
    with pytest.raises(ToolExecutionFailure):
        _query(project, "SELECT * FROM s", sources=[{"name": "s", "path": str(outside)}])
    assert work_dirs == []


def test_a_link_that_leaves_the_project_is_refused(
    project: Path, tmp_path: Path, work_dirs: list[Path]
) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "leak.csv").write_text("a\nhunter2\n", encoding="utf-8")
    link = project / "data" / "linked"
    if os.name == "nt":
        made = (
            subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(link), str(outside)],
                capture_output=True,
                check=False,
            ).returncode
            == 0
        )
    else:
        os.symlink(outside, link)
        made = True
    if not made:
        pytest.skip("cannot create a directory link here")
    for path in ("data/linked/leak.csv", "data/linked/*.csv", "data/*/leak.csv"):
        with pytest.raises(ToolExecutionFailure):
            _query(project, "SELECT * FROM s", sources=[{"name": "s", "path": path}])
    file_link = project / "data" / "alias.csv"
    try:
        os.symlink(outside / "leak.csv", file_link)
    except OSError:
        return  # no symlink privilege on this machine; the junction cases above ran
    with pytest.raises(ToolExecutionFailure):
        _query(project, "SELECT * FROM s", sources=[{"name": "s", "path": "data/alias.csv"}])
    assert work_dirs == []


def test_no_bound_workspace_means_no_dataset_tools(work_dirs: list[Path]) -> None:
    with pytest.raises(ToolExecutionFailure) as raised:
        tool_module.dataset_query_tool(
            {"sources": [{"name": "s", "path": "a.csv"}], "sql": "SELECT 1"}, WorkspaceGuard(None)
        )
    assert raised.value.code == CMP_TOOL_DISABLED
    assert work_dirs == []


def test_rows_and_cells_are_clipped(project: Path, work_dirs: list[Path]) -> None:
    out = _query(
        project, "SELECT range AS n, repeat('x', 500) AS wide FROM range(1000)", max_rows=20
    )
    assert out["truncated"] is True
    assert 1 <= len(out["rows"]) <= 20
    assert len(out["rows"][0][1]) == limits.MAX_CELL_CHARS + 3
    assert len(json.dumps(out["rows"])) <= limits.MAX_INLINE_CHARS + 1000


def test_a_glob_reads_every_matching_file_as_one_table(
    project: Path, work_dirs: list[Path]
) -> None:
    (project / "data" / "sales2.csv").write_text("id,region,amount\n4,east,5\n", encoding="utf-8")
    out = _query(
        project, "SELECT count(*) FROM s", sources=[{"name": "s", "path": "data/sales*.csv"}]
    )
    assert out["rows"] == [[4]]


def test_save_as_lands_in_scratch_and_can_be_a_later_source(
    project: Path, work_dirs: list[Path]
) -> None:
    out = _query(
        project,
        "SELECT region, amount FROM sales ORDER BY id -- trailing comment",
        save_as="parquet",
    )
    saved = out["saved"]
    assert saved["rows"] == 3 and saved["capped_at_row_limit"] is False
    assert saved["path"].startswith(".jenny/scratch/dataset-result") and saved["path"].endswith(
        ".parquet"
    )
    assert (project / saved["path"]).is_file()
    assert out["rows"] == [["north", 10], ["south", 20], ["north", 30]]
    again = _query(
        project, "SELECT sum(amount) FROM r", sources=[{"name": "r", "path": saved["path"]}]
    )
    assert again["rows"] == [[60]]
    assert not any(path.exists() for path in work_dirs)


def test_a_saved_result_over_the_size_limit_is_refused(
    project: Path, work_dirs: list[Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(limits, "MAX_SAVED_BYTES", 10)
    error = _refusal(project, "SELECT * FROM sales", save_as="csv")
    assert error.code == CMP_TOOL_DATASET_QUERY_FAILED
    assert not (project / ".jenny" / "scratch").exists() or not list(
        (project / ".jenny" / "scratch").iterdir()
    )
    assert not any(path.exists() for path in work_dirs)


def test_a_sql_error_is_the_models_to_fix(project: Path, work_dirs: list[Path]) -> None:
    error = _refusal(project, "SELECT no_such_column FROM sales")
    assert error.code == CMP_TOOL_DATASET_QUERY_FAILED
    assert "no_such_column" in error.message
    assert error.failure_class == "bad_arguments"


def test_a_slow_query_ends_at_the_time_limit_and_leaves_nothing(
    project: Path, work_dirs: list[Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(launch_module, "_DATASET_CONFIG", {"tools_dataset_timeout_seconds": 5})
    error = _refusal(project, "SELECT count(*) FROM range(20000000000) t(a) WHERE hash(a) % 7 = 3")
    assert error.code == CMP_TOOL_DATASET_QUERY_FAILED
    assert "5s limit" in error.message
    assert error.failure_class == "limit_exceeded"
    assert work_dirs and not any(path.exists() for path in work_dirs)


def test_a_cancelled_query_is_stopped_and_cleaned_up(
    project: Path, work_dirs: list[Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    abort = threading.Event()
    monkeypatch.setattr(launch_module.cancellation, "current_abort_event", lambda: abort)
    timer = threading.Timer(1.5, abort.set)
    timer.start()
    try:
        error = _refusal(
            project, "SELECT count(*) FROM range(20000000000) t(a) WHERE hash(a) % 7 = 3"
        )
    finally:
        timer.cancel()
    assert error.code == CMP_TOOL_COMMAND_ABORTED
    assert work_dirs and not any(path.exists() for path in work_dirs)


def test_a_runtime_that_is_not_ready_says_so(
    project: Path, work_dirs: list[Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    def not_built(*_args: Any, **_kwargs: Any) -> Path:
        raise RuntimeError("wheelhouse not built at C:/secret/path")

    monkeypatch.setattr(launch_module, "ensure_runtime_venv", not_built)
    error = _refusal(project, "SELECT 1 FROM sales")
    assert error.code == CMP_TOOL_DATASET_UNAVAILABLE
    assert "secret" not in error.message
    assert work_dirs == []


def test_a_wide_result_reports_the_same_columns_it_returns(
    project: Path, work_dirs: list[Path]
) -> None:
    columns = ", ".join(f"{i} AS c{i}" for i in range(limits.MAX_COLUMNS_REPORTED + 50))
    out = _query(project, f"SELECT {columns}")
    assert out["column_count"] == limits.MAX_COLUMNS_REPORTED + 50
    assert len(out["columns"]) == limits.MAX_COLUMNS_REPORTED
    assert len(out["rows"][0]) == limits.MAX_COLUMNS_REPORTED


def test_saving_as_csv_does_not_change_the_inline_types(
    project: Path, work_dirs: list[Path]
) -> None:
    sql = "SELECT '007' AS id, '2020-01-02' AS day, 'true' AS flag"
    plain = _query(project, sql)
    saved = _query(project, sql, save_as="csv")
    assert saved["columns"] == plain["columns"]
    assert saved["rows"] == plain["rows"] == [["007", "2020-01-02", "true"]]
    assert (project / saved["saved"]["path"]).read_text(encoding="utf-8").splitlines()[0] == (
        "id,day,flag"
    )


_PAST_DOUBLE = 2**53 + 1
_PAST_BIGINT = 2**63


@pytest.mark.parametrize("save_as", ["csv", "parquet"])
def test_a_saved_whole_number_total_keeps_every_digit(
    project: Path, work_dirs: list[Path], save_as: str
) -> None:
    """DuckDB sums whole numbers as HUGEINT and writes that to Parquet as DOUBLE."""
    sql = (
        "SELECT region, sum(amount) AS total, sum(amount) AS total, "
        f"sum(amount) + {_PAST_DOUBLE - 40} AS \"past 2^53\", "
        f"sum(amount) + {_PAST_BIGINT} AS huge, [sum(amount)] AS listed, "
        "{'HUGEINT': sum(amount)} AS nested, avg(amount) AS mean "
        "FROM sales GROUP BY region ORDER BY region"
    )
    plain = _query(project, sql)
    out = _query(project, sql, save_as=save_as)
    assert out["rows"] == plain["rows"]
    assert out["rows"][0][:5] == ["north", 40, 40, str(_PAST_DOUBLE), str(_PAST_BIGINT + 40)]
    assert [column["type"] for column in out["columns"]] == [
        column["type"] for column in plain["columns"]
    ]
    if save_as == "csv":
        text = (project / out["saved"]["path"]).read_text(encoding="utf-8")
        assert text.splitlines()[1] == (
            f"north,40,40,{_PAST_DOUBLE},{_PAST_BIGINT + 40},[40],{{'HUGEINT': 40}},20.0"
        )


def test_a_saved_total_is_an_ordinary_integer_for_other_programs(
    project: Path, work_dirs: list[Path]
) -> None:
    out = _query(project, "SELECT sum(amount) AS total FROM sales", save_as="parquet")
    again = _query(
        project, "SELECT total FROM r", sources=[{"name": "r", "path": out["saved"]["path"]}]
    )
    assert again["columns"] == [{"name": "total", "type": "BIGINT"}]
    assert again["rows"] == [[60]]


def test_a_whole_number_no_file_type_can_hold_is_refused_not_rounded(
    project: Path, work_dirs: list[Path]
) -> None:
    sql = "SELECT 1 AS a, 170141183460469231731687303715884105727::HUGEINT AS big"
    error = _refusal(project, sql, save_as="csv")
    assert error.code == CMP_TOOL_DATASET_REFUSED
    assert "38 digits" in error.message and "VARCHAR" in error.message
    assert not (project / ".jenny").exists()
    exact = _query(project, sql.replace("::HUGEINT AS big", "::HUGEINT::VARCHAR AS big"), save_as="csv")
    assert exact["rows"][0][1] == "170141183460469231731687303715884105727"


def test_a_bad_value_in_a_saved_query_still_reports_its_own_error(
    project: Path, work_dirs: list[Path]
) -> None:
    sql = "SELECT sum(CAST(region AS INTEGER)) AS total FROM sales"
    plain = _refusal(project, sql)
    saved = _refusal(project, sql, save_as="csv")
    assert (saved.code, "north" in saved.message) == (plain.code, True)


def test_a_save_that_cannot_be_wrapped_is_refused_with_the_reason(
    project: Path, work_dirs: list[Path]
) -> None:
    error = _refusal(project, "SELECT * FROM sales; -- note", save_as="csv")
    assert error.code == CMP_TOOL_DATASET_REFUSED
    assert "save_as" in error.message
    assert not (project / ".jenny").exists()


def test_a_source_swapped_for_a_link_after_the_check_is_refused(
    project: Path, tmp_path: Path, work_dirs: list[Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    outside = tmp_path / "outside.csv"
    outside.write_text("a\nhunter2\n", encoding="utf-8")
    real_venv = launch_module.ensure_runtime_venv

    def swap_then_ready(*args: Any, **kwargs: Any) -> Path:
        target = project / "data" / "sales.csv"
        target.unlink()
        try:
            os.symlink(outside, target)
        except OSError:
            pytest.skip("cannot create a file symlink here")
        return real_venv(*args, **kwargs)

    monkeypatch.setattr(launch_module, "ensure_runtime_venv", swap_then_ready)
    error = _refusal(project, "SELECT * FROM sales")
    assert error.code == CMP_TOOL_DATASET_REFUSED
    assert "hunter2" not in error.message
    assert not any(path.exists() for path in work_dirs)


def test_worker_cells_are_json_safe_and_clipped() -> None:
    assert worker_module._cell(None, 5) is None
    assert worker_module._cell(True, 5) is True
    assert worker_module._cell(2**53 - 1, 5) == 2**53 - 1
    assert worker_module._cell(2**53, 5) == str(2**53), "past JSON's exact integers: digits kept"
    assert worker_module._cell(float("nan"), 5) == "nan"
    assert worker_module._cell(1.5, 5) == 1.5
    assert worker_module._cell("abcdefgh", 5) == "abcde..."
    assert worker_module._cell(b"ab", 20) == "b'ab'"
    assert worker_module._error_kind(MemoryError()) == "memory"
    assert worker_module._error_kind(worker_module.SavedResultTooLarge()) == "too_large"
    assert worker_module._error_kind(ValueError("x")) == "sql"
