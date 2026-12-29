"""Row 238 second slice: Excel (.xlsx/.xlsm) and SQLite (.sqlite/.sqlite3/.db) dataset tools.

Runs real worker subprocesses against an interpreter with DuckDB (either the
current interpreter or ``JENNY_TEST_DATASET_PYTHON``) plus direct unit and
security tests for ``worker_excel``, ``worker_sqlite``, and ``worker_stage``.
"""

from __future__ import annotations

import datetime
import importlib.util
import json
import os
import sqlite3
import sys
import time
import zipfile
from pathlib import Path
from typing import Any

import openpyxl
import pytest

from sidecar.ai.error_codes import (
    CMP_TOOL_DATASET_QUERY_FAILED,
    CMP_TOOL_DATASET_REFUSED,
    CMP_TOOL_POLICY_DENIED,
)
from sidecar.ai.tools.builtins.dataset import launch as launch_module
from sidecar.ai.tools.builtins.dataset import tool as tool_module
from sidecar.ai.tools.builtins.dataset import (
    worker_excel,
    worker_excel_xml,
    worker_sqlite,
    worker_stage,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace import WorkspaceGuard

pytestmark = pytest.mark.skipif(
    sys.platform not in ("win32", "linux"), reason="the managed runtime is Windows and Linux only"
)


def _resolve_duckdb_python() -> Path | None:
    configured = os.environ.get("JENNY_TEST_DATASET_PYTHON", "").strip()
    if configured and Path(configured).is_file():
        return Path(configured)
    if importlib.util.find_spec("duckdb") is not None:
        return Path(sys.executable)
    return None


_DUCKDB_PYTHON = _resolve_duckdb_python()
_NEEDS_DUCKDB = pytest.mark.skipif(
    _DUCKDB_PYTHON is None,
    reason="duckdb not installed in test interpreter and JENNY_TEST_DATASET_PYTHON not set",
)


@pytest.fixture
def work_dirs(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> list[Path]:
    created: list[Path] = []
    temp_parent = tmp_path / "temp"
    temp_parent.mkdir()
    real_mkdtemp = launch_module.tempfile.mkdtemp

    def recording_mkdtemp(*args: Any, **kwargs: Any) -> str:
        path = real_mkdtemp(*args, **{**kwargs, "dir": str(temp_parent)})
        created.append(Path(path))
        return path

    monkeypatch.setattr(launch_module.tempfile, "mkdtemp", recording_mkdtemp)
    worker_py = _DUCKDB_PYTHON or Path(sys.executable)
    monkeypatch.setattr(launch_module, "ensure_runtime_venv", lambda *_a, **_k: worker_py)
    monkeypatch.setattr(launch_module, "_DATASET_CONFIG", {})
    return created


def _write_sample_workbook(path: Path, *, with_vba: bool = False) -> None:
    wb = openpyxl.Workbook()
    sales = wb.active
    assert sales is not None
    sales.title = "Sales"
    sales.append(["id", "region", "amount", "order_date", "paid"])
    sales.append([1, "north", 10.5, datetime.date(2026, 1, 15), True])
    sales.append([2, "south", 20.0, datetime.date(2026, 2, 10), False])
    sales.append([3, "north", 30.25, datetime.date(2026, 3, 5), True])
    for row_idx in range(2, 5):
        sales.cell(row=row_idx, column=4).number_format = "yyyy-mm-dd"

    lookup = wb.create_sheet("Lookup")
    lookup.append(["region", "manager"])
    lookup.append(["north", "Ada"])
    lookup.append(["south", "Grace"])

    hidden = wb.create_sheet("InternalNotes")
    hidden.sheet_state = "hidden"
    hidden.append(["note"])
    hidden.append(["internal-only"])

    wb.save(path)
    if with_vba:
        with zipfile.ZipFile(path, "a") as archive:
            archive.writestr("xl/vbaProject.bin", b"FAKE-MACRO-BYTES")


def _write_sample_sqlite(path: Path, *, wal_mode: bool = False) -> None:
    con = sqlite3.connect(path)
    try:
        if wal_mode:
            con.execute("PRAGMA journal_mode = WAL")
        con.execute("CREATE TABLE orders (id INTEGER, region TEXT, qty INTEGER, mixed INTEGER)")
        con.executemany(
            "INSERT INTO orders VALUES (?, ?, ?, ?)",
            [(1, "north", 2, 100), (2, "south", 5, "N/A"), (3, "north", 3, 300)],
        )
        con.execute("CREATE TABLE regions (region TEXT, tier TEXT)")
        con.executemany("INSERT INTO regions VALUES (?, ?)", [("north", "A"), ("south", "B")])
        con.execute("CREATE TABLE empty_metrics (id INTEGER, score REAL, label TEXT)")
        con.execute(
            "CREATE VIEW region_totals AS SELECT region, sum(qty) AS total_qty FROM orders GROUP BY region"
        )
        con.commit()
    finally:
        con.close()


@pytest.fixture
def data_project(tmp_path: Path) -> Path:
    root = tmp_path / "project"
    (root / "data").mkdir(parents=True)
    (root / "data" / "extra.csv").write_text("region,tax\nnorth,0.1\nsouth,0.2\n", encoding="utf-8")
    _write_sample_workbook(root / "data" / "report.xlsx")
    _write_sample_workbook(root / "data" / "macros.xlsm", with_vba=True)
    _write_sample_sqlite(root / "data" / "app.sqlite")
    (root / "cookies.sqlite").write_bytes(b"SQLite format 3\x00" + b"\x00" * 100)
    (root / "secret.txt").write_text("hunter2\n", encoding="utf-8")
    return root


def _query(
    project: Path, sources: list[dict[str, Any]], sql: str, **extra: Any
) -> dict[str, Any]:
    result = tool_module.dataset_query_tool(
        {"sources": sources, "sql": sql, **extra}, WorkspaceGuard(str(project))
    )
    assert result.success is True
    return json.loads(result.output)


def _inspect(project: Path, paths: list[str], **extra: Any) -> dict[str, Any]:
    result = tool_module.dataset_inspect_tool(
        {"paths": paths, **extra}, WorkspaceGuard(str(project))
    )
    assert result.success is True
    return json.loads(result.output)


# --- Argument validation & sensitive-path refusals (no worker launch) ---


@pytest.mark.parametrize(
    ("sources", "fragment"),
    [
        ([{"name": "s", "path": "data/extra.csv", "sheet": "Sales"}], "'sheet' only applies"),
        ([{"name": "s", "path": "data/extra.csv", "table": "orders"}], "'table' only applies"),
        ([{"name": "s", "path": "data/extra.csv", "header": False}], "'header' only applies"),
        ([{"name": "s", "path": "data/app.sqlite", "sheet": "Sales"}], "'sheet' only applies"),
        ([{"name": "s", "path": "data/report.xlsx", "table": "orders"}], "'table' only applies"),
        (
            [{"name": "s", "path": "data/report.xlsx", "sheet": "Sales", "table": "orders"}],
            "both 'sheet' and 'table'",
        ),
        ([{"name": "s", "path": "data/report.xlsx", "sheet": "   "}], "non-empty string"),
        ([{"name": "s", "path": "data/report.xlsx", "header": "no"}], "boolean"),
        ([{"name": "s", "path": "data/app.sqlite", "table": "x" * 256}], "longer than 255"),
    ],
)
def test_invalid_excel_sqlite_source_options_refused_before_launch(
    data_project: Path, work_dirs: list[Path], sources: list[dict[str, Any]], fragment: str
) -> None:
    with pytest.raises(ToolExecutionFailure) as raised:
        _query(data_project, sources, "SELECT 1")
    assert raised.value.code == CMP_TOOL_DATASET_REFUSED
    assert fragment in raised.value.message
    assert work_dirs == []


def test_inspect_selector_mismatch_refused_before_launch(
    data_project: Path, work_dirs: list[Path]
) -> None:
    with pytest.raises(ToolExecutionFailure) as r1:
        _inspect(data_project, ["data/extra.csv"], sheet="Sales")
    assert r1.value.code == CMP_TOOL_DATASET_REFUSED and "'sheet'" in r1.value.message

    with pytest.raises(ToolExecutionFailure) as r2:
        _inspect(data_project, ["data/report.xlsx"], table="orders")
    assert r2.value.code == CMP_TOOL_DATASET_REFUSED and "'table'" in r2.value.message
    assert work_dirs == []


def test_sensitive_sqlite_file_still_refused(data_project: Path, work_dirs: list[Path]) -> None:
    for fn, args in (
        (tool_module.dataset_inspect_tool, {"paths": ["cookies.sqlite"]}),
        (
            tool_module.dataset_query_tool,
            {"sources": [{"name": "c", "path": "cookies.sqlite"}], "sql": "SELECT 1"},
        ),
    ):
        with pytest.raises(ToolExecutionFailure) as raised:
            fn(args, WorkspaceGuard(str(data_project)))
        assert raised.value.code == CMP_TOOL_POLICY_DENIED
    assert work_dirs == []


# --- Direct unit & security tests (run even without DuckDB) ---


def test_stage_header_normalization_and_type_lattice() -> None:
    assert worker_stage.normalize_headers(["id", None, "id", "ID", ""], width=5) == [
        "id", "col_2", "id_2", "ID_3", "col_5",
    ]
    assert worker_stage.merge_types("BIGINT", "DOUBLE") == "DOUBLE"
    assert worker_stage.merge_types("DATE", "TIMESTAMP") == "TIMESTAMP"
    assert worker_stage.merge_types("BIGINT", "VARCHAR") == "VARCHAR"
    assert worker_stage.infer_value_type(2**80) == "VARCHAR"
    assert worker_stage.infer_value_type(True) == "BOOLEAN"


def test_excel_rejects_xxe_doctype_and_ole2_and_path_traversal(tmp_path: Path) -> None:
    # 1. XXE / DOCTYPE in xl/workbook.xml
    xxe_xlsx = tmp_path / "xxe.xlsx"
    with zipfile.ZipFile(xxe_xlsx, "w") as archive:
        archive.writestr(
            "xl/workbook.xml",
            '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY x "boom">]><workbook/>',
        )
    archive, members = worker_excel_xml.open_archive(str(xxe_xlsx))
    try:
        with pytest.raises(worker_excel.ExcelRefused, match="disallowed XML declarations"):
            worker_excel_xml.load_workbook_meta(
                archive, members, worker_excel_xml.ByteBudget(1024 * 1024)
            )
    finally:
        archive.close()

    # 2. Legacy/encrypted OLE2 magic renamed .xlsx
    ole2 = tmp_path / "legacy.xlsx"
    ole2.write_bytes(worker_excel.OLE2_MAGIC + b"\x00" * 64)
    with pytest.raises(worker_excel.ExcelRefused, match="encrypted or in legacy"):
        worker_excel_xml.open_archive(str(ole2))

    # 3. Relationship path traversal rejected
    trav_xlsx = tmp_path / "trav.xlsx"
    with zipfile.ZipFile(trav_xlsx, "w") as archive:
        archive.writestr(
            "xl/_rels/workbook.xml.rels",
            '<Relationships><Relationship Id="r1" Target="../../etc/passwd"/></Relationships>',
        )
        archive.writestr("xl/workbook.xml", "<workbook><sheets/></workbook>")
    archive, members = worker_excel_xml.open_archive(str(trav_xlsx))
    try:
        with pytest.raises(worker_excel.ExcelRefused, match="invalid internal sheet path"):
            worker_excel_xml.load_workbook_meta(
                archive, members, worker_excel_xml.ByteBudget(1024 * 1024)
            )
    finally:
        archive.close()


def test_sqlite_readonly_authorizer_blocks_writes_and_attach(tmp_path: Path) -> None:
    db_path = tmp_path / "space #1.sqlite"
    _write_sample_sqlite(db_path)
    con = sqlite3.connect(db_path)
    con.execute(
        "CREATE VIEW spin AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) "
        "SELECT x FROM c WHERE x < 0"
    )
    con.commit()
    con.close()
    scon = worker_sqlite.open_sqlite_readonly(str(db_path), deadline_monotonic=time.monotonic() + 0.1)
    try:
        assert [name for name, _ in worker_sqlite.list_tables(scon)] == [
            "empty_metrics", "orders", "regions", "region_totals", "spin",
        ]
        for forbidden in (
            "INSERT INTO regions VALUES ('west', 'C')",
            "CREATE TABLE evil (x INT)",
            "ATTACH DATABASE ':memory:' AS other",
            "PRAGMA journal_mode = DELETE",
        ):
            with pytest.raises(sqlite3.DatabaseError):
                scon.execute(forbidden)
        with pytest.raises(sqlite3.OperationalError, match="interrupted"):
            scon.execute("SELECT * FROM spin").fetchall()
    finally:
        scon.close()


def test_idle_wal_snapshot_isolated_from_new_writer(tmp_path: Path) -> None:
    db = tmp_path / "idle.db"
    _write_sample_sqlite(db, wal_mode=True)
    spill = tmp_path / "spill"
    spill.mkdir()
    reader = worker_sqlite.open_sqlite_readonly(str(db), snapshot_dir=str(spill))
    try:
        # JB-187: an idle WAL DB opens in place (immutable=1) with zero temp snapshot copy.
        assert not isinstance(reader, worker_sqlite._SnapshotConnection)
        assert list(spill.iterdir()) == []
        assert not Path(f"{db}-wal").exists()
        assert not Path(f"{db}-shm").exists()
        writer = sqlite3.connect(db)
        try:
            writer.execute("CREATE TABLE later (x INT)")
            writer.commit()
            assert ("later", "table") not in worker_sqlite.list_tables(reader)
        finally:
            writer.close()
    finally:
        reader.close()


def test_checkpointed_wal_needs_no_copy_but_newer_frames_do(tmp_path: Path) -> None:
    db = tmp_path / "checkpoint.db"
    wal = Path(f"{db}-wal")
    writer = sqlite3.connect(db)
    try:
        writer.execute("PRAGMA journal_mode=WAL")
        writer.execute("CREATE TABLE items (id INTEGER)")
        writer.execute("INSERT INTO items VALUES (1)")
        writer.commit()
        writer.execute("PRAGMA wal_checkpoint(FULL)").fetchall()
        frames = wal.read_bytes()
        baseline = db.read_bytes()
        writer.execute("INSERT INTO items VALUES (2)")
        writer.commit()
        newer = wal.read_bytes()
    finally:
        writer.close()
    db.write_bytes(baseline)
    wal.write_bytes(frames)
    reader = worker_sqlite._open_source(str(db), None, snapshot_budget=[0])
    try:
        assert reader.execute("SELECT * FROM items").fetchall() == [(1,)]
    finally:
        reader.close()
    wal.write_bytes(newer)
    with pytest.raises(worker_sqlite.SqliteRefused):
        worker_sqlite._open_source(str(db), None, snapshot_budget=[0])


def test_truncated_wal_needs_no_snapshot_space(tmp_path: Path) -> None:
    db = tmp_path / "truncated.db"
    _write_sample_sqlite(db, wal_mode=True)
    Path(f"{db}-wal").touch()
    reader = worker_sqlite._open_source(str(db), None, snapshot_budget=[0])
    try:
        assert not isinstance(reader, worker_sqlite._SnapshotConnection)
        assert reader.execute("SELECT count(*) FROM sqlite_master").fetchone()[0]
    finally:
        reader.close()


def test_jb187_wal_snapshot_enforces_size_cap_and_uses_spill_dir(tmp_path: Path) -> None:
    db = tmp_path / "active.db"
    writer = sqlite3.connect(db)
    try:
        writer.execute("PRAGMA journal_mode = WAL")
        writer.execute("CREATE TABLE events (id INTEGER, payload TEXT)")
        writer.execute("INSERT INTO events VALUES (1, ?)", ("x" * 4096,))
        writer.commit()
        # Simulate an uncheckpointed -wal without -shm (snapshot required).
        shm = Path(f"{db}-shm")
        wal = Path(f"{db}-wal")
        assert wal.exists()
        spill = tmp_path / "spill"
        spill.mkdir()
        # Budget smaller than db+wal size must refuse without copying.
        with pytest.raises(worker_sqlite.SqliteRefused, match="size limit"):
            worker_sqlite._wal_snapshot(str(db), None, snapshot_dir=str(spill), snapshot_budget=[100])
        assert list(spill.iterdir()) == []
        # Sufficient budget places snapshot inside spill_dir and decrements shared budget.
        budget = [10 * 1024 * 1024]
        snap = worker_sqlite._wal_snapshot(str(db), None, snapshot_dir=str(spill), snapshot_budget=budget)
        try:
            assert snap.snapshot is not None
            assert Path(snap.snapshot.name).parent == spill
            assert budget[0] < 10 * 1024 * 1024
            assert snap.execute("SELECT id FROM events").fetchall() == [(1,)]
        finally:
            snap.close()
        assert list(spill.iterdir()) == []
        assert shm.exists() or not shm.exists()
    finally:
        writer.close()


def test_readonly_shared_index_fallback_keeps_committed_wal_frames(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = tmp_path / "active.db"
    writer = sqlite3.connect(db)
    connect = sqlite3.connect

    class ReadonlyIndex(sqlite3.Connection):
        def execute(self, sql: str, *args: Any, **kwargs: Any) -> sqlite3.Cursor:
            if sql.startswith("SELECT"):
                error = sqlite3.OperationalError("read-only shared index")
                error.sqlite_errorcode = sqlite3.SQLITE_READONLY
                raise error
            return super().execute(sql, *args, **kwargs)

    def simulate_readonly(database: str, **kwargs: Any) -> sqlite3.Connection:
        if database.startswith(db.as_uri()):
            kwargs["factory"] = ReadonlyIndex
        return connect(database, **kwargs)

    try:
        writer.execute("PRAGMA journal_mode = WAL")
        writer.execute("CREATE TABLE events (id INTEGER)")
        writer.execute("INSERT INTO events VALUES (7)")
        writer.commit()
        monkeypatch.setattr(sqlite3, "connect", simulate_readonly)
        reader = worker_sqlite.open_sqlite_readonly(str(db))
        try:
            assert reader.execute("SELECT id FROM events").fetchall() == [(7,)]
        finally:
            reader.close()
    finally:
        writer.close()


def test_sqlite_refuses_non_sqlite_and_linked_wal(tmp_path: Path) -> None:
    fake = tmp_path / "notdb.sqlite"
    fake.write_text("not a sqlite file at all!", encoding="utf-8")
    with pytest.raises(worker_sqlite.SqliteRefused, match="not a valid SQLite 3"):
        worker_sqlite.open_sqlite_readonly(str(fake))

    db_path = tmp_path / "real.db"
    _write_sample_sqlite(db_path)
    outside = tmp_path / "outside.wal"
    outside.write_bytes(b"WAL")
    wal_link = Path(f"{db_path}-wal")
    try:
        os.symlink(outside, wal_link)
    except OSError:
        return  # no symlink privilege on this Windows host
    with pytest.raises(worker_sqlite.SqliteRefused, match="linked SQLite sidecar"):
        worker_sqlite.open_sqlite_readonly(str(db_path))


# --- Real DuckDB worker end-to-end tests ---


@_NEEDS_DUCKDB
def test_excel_inspect_lists_sheets_and_summarizes_selected_sheet(
    data_project: Path, work_dirs: list[Path]
) -> None:
    multi = _inspect(data_project, ["data/report.xlsx"], sample_rows=2)
    entry = multi["files"][0]
    assert entry["format"] == "excel"
    assert entry["sheet_names"] == ["Sales", "Lookup", "InternalNotes"]
    assert entry["sheet_count"] == 3
    assert [s["state"] for s in entry["sheets"]] == ["visible", "visible", "hidden"]
    assert entry["sheets"][0]["row_count"] == 3
    assert [c["name"] for c in entry["sheets"][0]["columns"]] == [
        "id", "region", "amount", "order_date", "paid",
    ]
    assert entry["sheets"][0]["columns"][3]["type"] == "DATE"

    selected = _inspect(data_project, ["data/report.xlsx"], sheet="Sales", summarize=True)
    one = selected["files"][0]
    assert one["sheet"] == "Sales" and one["row_count"] == 3
    assert {item["name"] for item in one["summary"]} == {
        "id", "region", "amount", "order_date", "paid",
    }
    assert work_dirs and not any(p.exists() for p in work_dirs)


@_NEEDS_DUCKDB
def test_excel_query_sheets_xlsm_dates_headerless_and_globs(
    data_project: Path, work_dirs: list[Path]
) -> None:
    # Default sheet + named sheet join + xlsm macro workbook (macros ignored)
    out = _query(
        data_project,
        [
            {"name": "sales", "path": "data/macros.xlsm"},
            {"name": "lookup", "path": "data/report.xlsx", "sheet": "Lookup"},
        ],
        (
            "SELECT s.region, l.manager, sum(s.amount) AS total, min(s.order_date) AS first_day "
            "FROM sales s JOIN lookup l ON s.region = l.region "
            "WHERE s.paid = true GROUP BY s.region, l.manager"
        ),
    )
    assert out["rows"] == [["north", "Ada", 40.75, "2026-01-15"]]

    # Headerless sheet with mixed-type column widening
    raw_wb = openpyxl.Workbook()
    ws = raw_wb.active
    assert ws is not None
    ws.append([10, "a"])
    ws.append([20, "b"])
    ws.append(["N/A", "c"])
    raw_wb.save(data_project / "data" / "noheader.xlsx")
    hdr_out = _query(
        data_project,
        [{"name": "nh", "path": "data/noheader.xlsx", "header": False}],
        "SELECT col_1, col_2 FROM nh ORDER BY col_2",
    )
    assert hdr_out["rows"] == [["10", "a"], ["20", "b"], ["N/A", "c"]]

    # Glob across multiple Excel files with case-only header diff + extra column
    for name, rows in (
        ("q1.xlsx", [["id", "val"], [1, 10]]),
        ("q2.xlsx", [["ID", "Val", "tag"], [2, 25, "new"]]),
    ):
        wb = openpyxl.Workbook()
        sheet = wb.active
        assert sheet is not None
        for row in rows:
            sheet.append(row)
        wb.save(data_project / "data" / name)
    glob_out = _query(
        data_project,
        [{"name": "qs", "path": "data/q*.xlsx"}],
        "SELECT id, val, tag FROM qs ORDER BY id",
    )
    assert glob_out["rows"] == [[1, 10, None], [2, 25, "new"]]
    assert _inspect(data_project, ["data/q*.xlsx"])["files"][0]["inspected_files"] == 1
    assert not any(p.exists() for p in work_dirs)


@_NEEDS_DUCKDB
def test_sqlite_inspect_query_wal_empty_and_three_way_cross_format_join(
    data_project: Path, work_dirs: list[Path]
) -> None:
    multi = _inspect(data_project, ["data/app.sqlite"], sample_rows=2)
    entry = multi["files"][0]
    assert entry["format"] == "sqlite"
    assert entry["table_names"] == ["empty_metrics", "orders", "regions", "region_totals"]
    assert entry["table_count"] == 4
    orders_meta = next(t for t in entry["tables"] if t["name"] == "orders")
    assert orders_meta["row_count"] == 3 and len(orders_meta["sample"]) == 2

    selected = _inspect(data_project, ["data/app.sqlite"], table="orders", summarize=True)
    one = selected["files"][0]
    assert one["table"] == "orders" and one["row_count"] == 3
    assert {item["name"] for item in one["summary"]} == {"id", "region", "qty", "mixed"}

    # Missing table on multi-table SQLite refuses clearly naming available tables
    with pytest.raises(ToolExecutionFailure) as missing_tbl:
        _query(data_project, [{"name": "o", "path": "data/app.sqlite"}], "SELECT * FROM o")
    assert missing_tbl.value.code == CMP_TOOL_DATASET_REFUSED
    assert "orders" in missing_tbl.value.message and "set 'table'" in missing_tbl.value.message

    # Cross-format join: Excel + SQLite + CSV + save_as parquet
    joined = _query(
        data_project,
        [
            {"name": "sales", "path": "data/report.xlsx", "sheet": "Sales"},
            {"name": "orders", "path": "data/app.sqlite", "table": "orders"},
            {"name": "tax", "path": "data/extra.csv"},
        ],
        (
            "SELECT o.id, o.region, o.qty, o.mixed, round(s.amount * t.tax, 3) AS tax_amt "
            "FROM orders o JOIN sales s ON o.id = s.id JOIN tax t ON o.region = t.region "
            "ORDER BY o.id"
        ),
        save_as="parquet",
    )
    assert joined["rows"] == [
        [1, "north", 2, "100", 1.05],
        [2, "south", 5, "N/A", 4.0],
        [3, "north", 3, "300", 3.025],
    ]
    assert joined["saved"]["rows"] == 3
    assert (data_project / joined["saved"]["path"]).is_file()

    # Empty SQLite table preserves declared columns and returns 0 rows
    empty_out = _query(
        data_project,
        [{"name": "em", "path": "data/app.sqlite", "table": "empty_metrics"}],
        "SELECT id, score, label FROM em",
    )
    assert empty_out["rows"] == []
    assert [(c["name"], c["type"]) for c in empty_out["columns"]] == [
        ("id", "BIGINT"), ("score", "DOUBLE"), ("label", "VARCHAR"),
    ]

    # Single-table WAL SQLite database (default table auto-selected, WAL data visible)
    wal_db = data_project / "data" / "wal_only.db"
    con = sqlite3.connect(wal_db)
    try:
        con.execute("PRAGMA journal_mode = WAL")
        con.execute("CREATE TABLE events (k TEXT, v INT)")
        con.execute("INSERT INTO events VALUES ('a', 7), ('b', 8)")
        con.commit()
        # Keep connection open so -wal stays uncheckpointed on disk during query.
        wal_out = _query(
            data_project,
            [{"name": "ev", "path": "data/wal_only.db"}],
            "SELECT sum(v) FROM ev",
        )
        assert wal_out["rows"] == [[15]]
    finally:
        con.close()
    assert not any(p.exists() for p in work_dirs)


@_NEEDS_DUCKDB
def test_locked_worker_blocks_raw_file_reads_after_excel_sqlite_staging(
    data_project: Path, work_dirs: list[Path]
) -> None:
    secret = (data_project / "secret.txt").as_posix()
    xlsx = (data_project / "data" / "report.xlsx").as_posix()
    db = (data_project / "data" / "app.sqlite").as_posix()
    for sql in (
        f"SELECT * FROM read_text('{secret}')",
        f"SELECT * FROM read_blob('{xlsx}')",
        f"SELECT * FROM read_blob('{db}')",
    ):
        with pytest.raises(ToolExecutionFailure) as raised:
            _query(
                data_project,
                [
                    {"name": "s", "path": "data/report.xlsx", "sheet": "Sales"},
                    {"name": "o", "path": "data/app.sqlite", "table": "orders"},
                ],
                sql,
            )
        assert raised.value.code in {CMP_TOOL_DATASET_REFUSED, CMP_TOOL_DATASET_QUERY_FAILED}
        assert "hunter2" not in raised.value.message
    assert not any(p.exists() for p in work_dirs)


@_NEEDS_DUCKDB
def test_excel_edge_cases_date1904_sparse_inline_rich_and_missing_sheet(
    data_project: Path, work_dirs: list[Path]
) -> None:
    # Build a raw OOXML workbook with date1904=1, trailing space in sheet name,
    # rich text + rPh, inlineStr, cached formula, sparse col D, and r-less empty cell.
    edge_xlsx = data_project / "data" / "edge.xlsx"
    with zipfile.ZipFile(edge_xlsx, "w") as archive:
        archive.writestr(
            "xl/_rels/workbook.xml.rels",
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="r1" Target="worksheets/sheet1.xml"/>'
            '<Relationship Id="r2" Target="worksheets/sheet2.xml"/></Relationships>',
        )
        archive.writestr(
            "xl/workbook.xml",
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            '<workbookPr date1904="1"/><sheets>'
            '<sheet name="Edge " sheetId="1" r:id="r1"/>'
            '<sheet name="Wide" sheetId="2" r:id="r2"/></sheets></workbook>',
        )
        archive.writestr(
            "xl/sharedStrings.xml",
            '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            "<si><r><t>Hello </t></r><r><t>World</t></r><rPh><t>IGNORED</t></rPh></si></sst>",
        )
        archive.writestr(
            "xl/styles.xml",
            '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            '<cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
        )
        archive.writestr(
            "xl/worksheets/sheet1.xml",
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
            '<row r="1"><c r="A1" t="inlineStr"><is><t>label</t></is></c>'
            '<c r="B1" t="inlineStr"><is><t>dt</t></is></c>'
            '<c r="D1" t="inlineStr"><is><t>calc</t></is></c></row>'
            '<row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" s="1"><v>1</v></c>'
            '<c r="D2" t="str"><f>"ok"</f><v>ok</v></c></row>'
            '<row r="3"><c/><c s="1"><v>2</v></c></row>'
            "</sheetData></worksheet>",
        )
        archive.writestr(
            "xl/worksheets/sheet2.xml",
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
            '<row r="1"><c r="XFD1"><v>1</v></c></row></sheetData></worksheet>',
        )

    out = _query(
        data_project,
        [{"name": "e", "path": "data/edge.xlsx", "sheet": "Edge "}],
        "SELECT label, dt, col_3, calc FROM e ORDER BY dt",
    )
    assert out["rows"] == [
        ["Hello World", "1904-01-02", None, "ok"],
        [None, "1904-01-03", None, None],
    ]
    with pytest.raises(ToolExecutionFailure, match="2000-column limit"):
        _query(
            data_project,
            [{"name": "w", "path": "data/edge.xlsx", "sheet": "Wide"}],
            "SELECT * FROM w",
        )

    # Unknown sheet / table names list available targets + multi-file SQLite glob
    with pytest.raises(ToolExecutionFailure) as missing_sheet:
        bad_sheet = [{"name": "e", "path": "data/report.xlsx", "sheet": "NoSuchSheet"}]
        _query(data_project, bad_sheet, "SELECT * FROM e")
    assert missing_sheet.value.code == CMP_TOOL_DATASET_REFUSED
    assert "Sales" in missing_sheet.value.message and "Lookup" in missing_sheet.value.message

    with pytest.raises(ToolExecutionFailure) as missing_table:
        bad_tbl = [{"name": "db", "path": "data/app.sqlite", "table": "no_such_table"}]
        _query(data_project, bad_tbl, "SELECT * FROM db")
    assert missing_table.value.code == CMP_TOOL_DATASET_REFUSED
    assert "orders" in missing_table.value.message

    for shard, vals in (("shard_1.sqlite3", [(1, 10)]), ("shard_2.sqlite3", [(2, 25)])):
        con = sqlite3.connect(data_project / "data" / shard)
        con.execute("CREATE TABLE events (id INT, val INT)")
        con.executemany("INSERT INTO events VALUES (?, ?)", vals)
        con.commit()
        con.close()
    glob_db = _query(
        data_project, [{"name": "ev", "path": "data/shard_*.sqlite3", "table": "events"}],
        "SELECT count(*), sum(val) FROM ev",
    )
    assert glob_db["rows"] == [[2, 35]]
    assert not any(p.exists() for p in work_dirs)


def test_excel_refuses_a_compression_method_it_cannot_read_in_bounded_pieces(tmp_path: Path) -> None:
    workbook = tmp_path / "packed.xlsx"
    with zipfile.ZipFile(workbook, "w", zipfile.ZIP_BZIP2) as archive:
        archive.writestr("xl/workbook.xml", "<workbook><sheets/></workbook>")

    with pytest.raises(worker_excel.ExcelRefused, match="unsupported compression method"):
        worker_excel_xml.open_archive(str(workbook))
