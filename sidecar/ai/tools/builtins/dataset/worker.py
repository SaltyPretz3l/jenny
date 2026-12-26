"""Dataset worker (row 238): one locked-down DuckDB session per call.

Runs as a script in the managed Python runtime, never inside the sidecar, so
it imports only the standard library and ``duckdb``. Usage::

    python worker.py <request.json> <result.json>

The sidecar validated every path before this starts; the settings here are the
inner boundary. Order matters, because the allow-list cannot change once
external access is off:

1. open an in-memory database with extension install and autoload off;
2. allow-list exactly the source files (and the fresh save targets);
3. create one view per source;
4. turn external access off, set the statement timeout, lock the configuration;
5. accept the model's SQL only if it is a single ``SELECT`` statement.
"""

from __future__ import annotations

import json
import math
import os
import re
import sys
import threading
import time
from pathlib import Path
from typing import Any

if __package__:
    from sidecar.ai.tools.builtins.dataset import worker_excel as _excel
    from sidecar.ai.tools.builtins.dataset import worker_sqlite as _sqlite
    from sidecar.ai.tools.builtins.dataset import worker_stage as _stage
else:
    # Embeddable Windows Python (python313._pth) runs in isolated mode and omits
    # the script directory from sys.path; add it so sibling worker modules load.
    _WORKER_DIR = str(Path(__file__).resolve().parent)
    if _WORKER_DIR not in sys.path:
        sys.path.insert(0, _WORKER_DIR)
    import worker_excel as _excel  # type: ignore[import-not-found, no-redef]
    import worker_sqlite as _sqlite  # type: ignore[import-not-found, no-redef]
    import worker_stage as _stage  # type: ignore[import-not-found, no-redef]

RESULT_SCHEMA_VERSION = 1
_SAVE_WATCH_INTERVAL_SECONDS = 0.1
_STAGED_READERS = frozenset({"excel", "sqlite"})
# DuckDB sums whole numbers as HUGEINT and silently writes that type to Parquet as DOUBLE. The
# lookahead keeps a struct field that is named like the type.
_WIDE_INTEGER = re.compile(r"\bU?HUGEINT\b(?=[\[\],)]|$)")
# Tried in order: the type every reader knows, then the widest exact one.
_SAVED_INTEGERS = ("BIGINT", "DECIMAL(38,0)")


class Refused(Exception):
    """The request was refused before anything ran."""


class SavedResultTooLarge(Exception):
    """The saved result passed its byte cap while it was being written."""


def _quote_literal(text: str) -> str:
    return "'" + text.replace("'", "''") + "'"


def _quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _reader_call(source: dict[str, Any]) -> str:
    paths = ", ".join(_quote_literal(str(path)) for path in source["paths"])
    return f"{source['reader']}([{paths}])"


def _require_unchanged_sources(request: dict[str, Any]) -> None:
    """Refuse a source that stopped being a plain file under the project root.

    The sidecar checked each path, but the runtime may bootstrap for minutes
    between that check and this open; DuckDB would follow a link swapped in
    meanwhile.
    """
    root = os.path.normcase(os.path.realpath(str(request["root"])))
    for source in request["sources"]:
        for path in source["paths"]:
            real = os.path.normcase(os.path.realpath(str(path)))
            try:
                inside = os.path.commonpath([real, root]) == root
            except ValueError:
                inside = False
            if not inside or real != os.path.normcase(os.path.abspath(str(path))):
                raise Refused("a source file changed after it was checked; run the call again")


def _save_paths(request: dict[str, Any]) -> tuple[str, str]:
    """(typed intermediate, final file) for a saved result; equal for parquet."""
    work_dir = Path(str(request["work_dir"]))
    typed = str(work_dir / "result.parquet")
    return typed, str(work_dir / f"result.{request['save']['format']}")


def open_locked(duckdb: Any, request: dict[str, Any]) -> Any:
    _require_unchanged_sources(request)
    config = {
        "autoinstall_known_extensions": "false",
        "autoload_known_extensions": "false",
        "allow_community_extensions": "false",
        "threads": str(int(request["threads"])),
        "memory_limit": f"{int(request['memory_limit_mb'])}MB",
        "temp_directory": str(request["spill_dir"]),
        "max_temp_directory_size": f"{int(request['max_spill_gb'])}GB",
    }
    con = duckdb.connect(":memory:", config=config)
    allowed = [
        str(path)
        for source in request["sources"]
        if source["reader"] not in _STAGED_READERS
        for path in source["paths"]
    ]
    if request.get("save"):
        allowed.extend(sorted(set(_save_paths(request))))
    con.execute("SET allowed_paths = ?", [allowed])
    deadline = time.monotonic() + int(request["max_execution_ms"]) / 1000.0
    is_query = request.get("op") != "inspect"
    sqlite_snapshot_dir = str(request["spill_dir"])
    sqlite_snapshot_budget = [
        min(
            _sqlite.MAX_WAL_SNAPSHOT_BYTES,
            max(1, int(request["max_spill_gb"])) * 1024 * 1024 * 1024,
        )
    ]
    for source in request["sources"]:
        reader = source["reader"]
        if reader == "excel":
            if is_query:
                _excel.stage_excel_source(con, source, deadline)
        elif reader == "sqlite":
            if is_query:
                _sqlite.stage_sqlite_source(
                    con,
                    source,
                    deadline,
                    snapshot_dir=sqlite_snapshot_dir,
                    snapshot_budget=sqlite_snapshot_budget,
                )
        else:
            view_name = _quote_ident(source["name"])
            con.execute(f"CREATE VIEW {view_name} AS SELECT * FROM {_reader_call(source)}")
    con.execute("SET enable_external_access = false")
    con.execute(f"SET max_execution_time = {int(request['max_execution_ms'])}")
    con.execute("SET lock_configuration = true")
    return con


def require_single_select(duckdb: Any, con: Any, sql: str) -> None:
    try:
        statements = con.extract_statements(sql)
    except duckdb.Error as error:
        raise Refused(f"the SQL does not parse: {_first_line(error)}") from error
    if len(statements) != 1:
        raise Refused(f"exactly one statement is allowed; this has {len(statements)}")
    if statements[0].type != duckdb.StatementType.SELECT:
        kind = str(statements[0].type).rsplit(".", 1)[-1]
        raise Refused(
            f"only a SELECT statement is allowed; this is {kind}. "
            "For a pivot use SELECT ... FROM t PIVOT (...)."
        )


def _first_line(error: BaseException) -> str:
    text = str(error).strip()
    return text.splitlines()[0][:400] if text else type(error).__name__


def _cell(value: Any, cell_chars: int) -> Any:
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, int):
        # JSON consumers lose precision past 2**53; a string keeps the digits.
        return value if abs(value) < 2**53 else str(value)
    if isinstance(value, float):
        return value if math.isfinite(value) else str(value)
    text = value if isinstance(value, str) else str(value)
    return text if len(text) <= cell_chars else text[:cell_chars] + "..."


def _rows(
    cursor: Any, limit: int, request: dict[str, Any], char_budget: int
) -> tuple[list[list[Any]], bool]:
    """Up to ``limit`` rows within ``char_budget`` JSON characters, and whether more existed.

    Rows carry the same leading columns the ``columns`` list reports. The first
    row is always kept, so a result is never empty only because it is wide.
    """
    max_columns, cell_chars = int(request["max_columns"]), int(request["cell_chars"])
    fetched = cursor.fetchmany(limit + 1)
    rows: list[list[Any]] = []
    used = 0
    for row in fetched[:limit]:
        cells = [_cell(value, cell_chars) for value in row[:max_columns]]
        used += len(json.dumps(cells, ensure_ascii=False, default=str))
        if rows and used > char_budget:
            return rows, True
        rows.append(cells)
    return rows, len(fetched) > limit


def _columns(cursor: Any, max_columns: int) -> list[dict[str, str]]:
    description = cursor.description or []
    return [{"name": str(col[0]), "type": str(col[1])} for col in description[:max_columns]]


def _copy_statement(duckdb: Any, con: Any, select: str, target: str, fmt: str) -> str:
    options = "FORMAT csv, HEADER true" if fmt == "csv" else "FORMAT parquet"
    copy_sql = f"COPY ({select}) TO {_quote_literal(target)} ({options})"
    try:
        composed = con.extract_statements(copy_sql)
    except duckdb.Error as error:
        raise Refused(
            "with save_as the SQL must end at the query itself: no semicolon followed by a comment"
        ) from error
    if len(composed) != 1 or composed[0].type != duckdb.StatementType.COPY:
        raise Refused("the SQL cannot be saved: it does not stay one statement when wrapped")
    return copy_sql


def _wide_integer_columns(con: Any, select: str) -> dict[str, str]:
    """Name and type of each column Parquet would turn into rounded decimals."""
    described = con.execute(f"DESCRIBE {select}").fetchall()
    return {
        str(row[0]): str(row[1]) for row in described if _WIDE_INTEGER.search(str(row[1]))
    }


def _with_types(select: str, types: dict[str, str]) -> str:
    """``select`` with the named columns cast; unchanged when there are none."""
    if not types:
        return select
    casts = ", ".join(
        f"CAST({_quote_ident(name)} AS {kind}) AS {_quote_ident(name)}"
        for name, kind in types.items()
    )
    return f"SELECT * REPLACE ({casts}) FROM (\n{select}\n)"


def _copy_typed(duckdb: Any, con: Any, select: str, target: str, wide: dict[str, str]) -> int:
    """Write the typed Parquet copy with every whole number exact; returns the row count.

    The query runs again only when a whole number does not fit the first type.
    """
    for kind in _SAVED_INTEGERS:
        types = {name: _WIDE_INTEGER.sub(kind, column) for name, column in wide.items()}
        copy_sql = _copy_statement(duckdb, con, _with_types(select, types), target, "parquet")
        try:
            return int(con.execute(copy_sql).fetchone()[0])
        except duckdb.ConversionException as error:
            if not wide:
                raise
            failure = error
    if _SAVED_INTEGERS[-1] in str(failure):
        raise Refused(
            "a whole number in the result has more than 38 digits, which save_as cannot store "
            "exactly; cast that column to VARCHAR to keep every digit"
        ) from failure
    raise failure


def _save(duckdb: Any, con: Any, request: dict[str, Any], sql: str) -> tuple[dict[str, Any], str]:
    """Write the result; returns the ``saved`` summary and a SELECT over the typed copy.

    The query is written to Parquet, which keeps its column types (whole-number
    totals need ``_copy_typed``); a CSV is then written from that copy. Inline
    rows are read from the Parquet copy, so they match what the same SQL returns
    without ``save_as``. A watcher stops the write when a file passes the byte
    cap, so a wide result cannot fill the temp drive.
    """
    save = request["save"]
    typed_path, final_path = _save_paths(request)
    body = sql.strip().rstrip(";").strip()
    # The newlines end a trailing ``--`` comment; the row cap bounds the file.
    wrapped = f"SELECT * FROM (\n{body}\n) LIMIT {int(save['max_rows'])}"
    # Checked as it stands before anything runs it, DESCRIBE included.
    _copy_statement(duckdb, con, wrapped, typed_path, "parquet")
    wide = _wide_integer_columns(con, wrapped)
    typed_select = _with_types(f"SELECT * FROM read_parquet({_quote_literal(typed_path)})", wide)

    work_dir, cap = Path(str(request["work_dir"])), int(save["max_bytes"])
    done, tripped = threading.Event(), threading.Event()

    def watch() -> None:
        while not done.wait(_SAVE_WATCH_INTERVAL_SECONDS):
            size = 0
            for entry in os.scandir(work_dir):
                # DuckDB writes ``tmp_<name>`` and renames it when the copy ends.
                if "result." in entry.name and not entry.name.endswith(".json"):
                    try:
                        size = max(size, entry.stat().st_size)
                    except OSError:
                        continue
            if size > cap:
                tripped.set()
                con.interrupt()
                return

    watcher = threading.Thread(target=watch, daemon=True)
    watcher.start()
    try:
        rows = _copy_typed(duckdb, con, wrapped, typed_path, wide)
        if final_path != typed_path:
            con.execute(_copy_statement(duckdb, con, typed_select, final_path, save["format"]))
    except duckdb.Error as error:
        if tripped.is_set():
            raise SavedResultTooLarge from error
        raise
    finally:
        done.set()
        watcher.join()
    if tripped.is_set() or Path(final_path).stat().st_size > cap:
        raise SavedResultTooLarge
    return {"rows": rows, "capped": rows >= int(save["max_rows"])}, typed_select


def run_query(duckdb: Any, con: Any, request: dict[str, Any]) -> dict[str, Any]:
    sql = str(request["sql"])
    require_single_select(duckdb, con, sql)
    started = time.perf_counter()
    out: dict[str, Any] = {}
    select_sql = sql
    if request.get("save"):
        out["saved"], select_sql = _save(duckdb, con, request, sql)
    cursor = con.execute(select_sql)
    out["columns"] = _columns(cursor, int(request["max_columns"]))
    out["column_count"] = len(cursor.description or [])
    out["rows"], out["truncated"] = _rows(
        cursor, int(request["max_rows"]), request, int(request["inline_chars"])
    )
    out["elapsed_ms"] = int((time.perf_counter() - started) * 1000)
    return out


def _summary(result: list[Any], request: dict[str, Any]) -> list[dict[str, Any]]:
    # SUMMARIZE: column_name, column_type, min, max, approx_unique, ..., null_percentage
    cell_chars = int(request["cell_chars"])
    return [
        {
            "name": str(row[0]),
            "min": _cell(row[2], cell_chars),
            "max": _cell(row[3], cell_chars),
            "approx_distinct": _cell(row[4], cell_chars),
            "null_percent": _cell(row[-1], cell_chars),
        }
        for row in result[: int(request["max_columns"])]
    ]


def _inspect_source(
    duckdb: Any, con: Any, request: dict[str, Any], source: dict[str, Any], started: float
) -> dict[str, Any]:
    name = _quote_ident(source["name"])
    entry: dict[str, Any] = {"name": source["name"]}
    budget = int(request["max_execution_ms"]) / 1000.0
    sample_rows = int(request.get("sample_rows") or 0)
    # The inline budget is shared, so 16 files cannot return 16 full samples.
    sample_chars = int(request["inline_chars"]) // len(request["sources"])
    # The schema comes first and every step can be skipped: the scans stop once
    # half the budget is spent, everything once it is all spent, so many or slow
    # sources end as skips in the result, not as a killed worker.
    steps = [
        ("columns", f"DESCRIBE SELECT * FROM {name}", budget),
        ("sample", f"SELECT * FROM {name} LIMIT {sample_rows}" if sample_rows else "", budget),
        ("row_count", f"SELECT count(*) FROM {name}", budget / 2),
        ("summary", f"SUMMARIZE {name}" if request.get("summarize") else "", budget / 2),
    ]
    for key, statement, step_budget in steps:
        if not statement:
            continue
        if time.perf_counter() - started > step_budget:
            entry[f"{key}_skipped"] = "time budget spent"
            continue
        try:
            cursor = con.execute(statement)
            if key == "sample":
                entry["sample"], _ = _rows(cursor, sample_rows, request, sample_chars)
                continue
            result = cursor.fetchall()
        except duckdb.Error as error:
            entry[f"{key}_skipped"] = _first_line(error)
            continue
        if key == "columns":
            entry["column_count"] = len(result)
            entry["columns"] = [
                {"name": str(row[0]), "type": str(row[1])}
                for row in result[: int(request["max_columns"])]
            ]
        elif key == "row_count":
            entry["row_count"] = int(result[0][0])
        else:
            entry["summary"] = _summary(result, request)
    return entry


def _inspect_any_source(
    ctx: _stage.InspectContext, source: dict[str, Any]
) -> dict[str, Any]:
    reader = source["reader"]
    if reader == "excel":
        return _excel.inspect_excel_source(ctx, source)
    if reader == "sqlite":
        return _sqlite.inspect_sqlite_source(ctx, source)
    return _inspect_source(ctx.duckdb, ctx.con, ctx.request, source, ctx.started)


def run_inspect(duckdb: Any, con: Any, request: dict[str, Any]) -> dict[str, Any]:
    started = time.perf_counter()
    ctx = _stage.InspectContext(
        duckdb=duckdb,
        con=con,
        request=request,
        started=started,
        cell_fn=_cell,
        summary_fn=_summary,
    )
    sources = [_inspect_any_source(ctx, source) for source in request["sources"]]
    return {"sources": sources, "elapsed_ms": int((time.perf_counter() - started) * 1000)}


def _error_kind(error: BaseException) -> str:
    name = type(error).__name__
    if isinstance(error, SavedResultTooLarge):
        return "too_large"
    if isinstance(error, _stage.StagingTimeout) or name == "InterruptException":
        return "timeout"
    if name == "OutOfMemoryException" or isinstance(error, MemoryError):
        return "memory"
    if name == "PermissionException":
        return "refused"
    return "sql"


def main(argv: list[str]) -> int:
    request_path, result_path = Path(argv[1]), Path(argv[2])
    result: dict[str, Any] = {"schema_version": RESULT_SCHEMA_VERSION, "ok": False}
    try:
        request = json.loads(request_path.read_text(encoding="utf-8"))
        import duckdb

        con = open_locked(duckdb, request)
        try:
            run = run_inspect if request["op"] == "inspect" else run_query
            body = run(duckdb, con, request)
        finally:
            con.close()
        result.update(body)
        result["ok"] = True
    except (Refused, _excel.ExcelRefused, _sqlite.SqliteRefused) as error:
        result["error"] = {"kind": "refused", "message": str(error)}
    except ImportError as error:
        result["error"] = {"kind": "unavailable", "message": _first_line(error)}
    except BaseException as error:  # noqa: BLE001 - every failure becomes a result, MemoryError included.
        result["error"] = {"kind": _error_kind(error), "message": _first_line(error)}
    result_path.write_text(json.dumps(result, ensure_ascii=False, default=str), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
