"""Hardened stdlib read-only SQLite reader for the dataset worker (row 238).

Runs inside the managed Python runtime worker child process with standard library
imports only (``sqlite3``). Opens project SQLite databases strictly read-only
with ``PRAGMA query_only = ON`` and an explicit ``set_authorizer`` allowlist,
checks that WAL/SHM sidecars are not links, streams rows in bounded chunks into
DuckDB via ``worker_stage``, and closes the SQLite handle before model SQL runs.
"""

from __future__ import annotations

import os
import sqlite3
import time
from pathlib import Path
from typing import Any, Sequence

if __package__:
    from sidecar.ai.tools.builtins.dataset import worker_stage as _stage
else:
    import worker_stage as _stage  # type: ignore[import-not-found, no-redef]

SQLITE_HEADER = b"SQLite format 3\x00"
MAX_SUB_ITEMS_INSPECTED = 50
_PROGRESS_HANDLER_VM_STEPS = 10_000
_XINFO_HIDDEN_COL = 6
_AFFINITY_MAP: tuple[tuple[tuple[str, ...], str], ...] = (
    (("BOOL",), "BOOLEAN"),
    (("INT",), "BIGINT"),
    (("REAL", "FLOA", "DOUB", "NUM", "DEC"), "DOUBLE"),
    (("BLOB",), "BLOB"),
    (("TIME",), "TIMESTAMP"),
    (("DATE",), "DATE"),
)
_ALLOWED_PRAGMAS = frozenset({"table_info", "table_xinfo", "query_only"})
_ALLOWED_AUTH_ACTIONS = frozenset(
    action
    for action in (
        getattr(sqlite3, "SQLITE_SELECT", None),
        getattr(sqlite3, "SQLITE_READ", None),
        getattr(sqlite3, "SQLITE_FUNCTION", None),
        getattr(sqlite3, "SQLITE_RECURSIVE", None),
    )
    if action is not None
)


class SqliteRefused(Exception):
    """The SQLite request or database was refused before querying."""


def _is_linked_sidecar(path: Path) -> bool:
    if not path.exists() and not path.is_symlink():
        return False
    if path.is_symlink():
        return True
    is_junction = getattr(os.path, "isjunction", None)
    if callable(is_junction) and is_junction(path):
        return True
    try:
        real = os.path.normcase(os.path.realpath(str(path)))
        expected = os.path.normcase(os.path.abspath(str(path)))
        return real != expected
    except OSError:
        return True


def _readonly_authorizer(
    action: int,
    arg1: str | None,
    _arg2: str | None,
    _dbname: str | None,
    _source: str | None,
) -> int:
    if action in _ALLOWED_AUTH_ACTIONS:
        return sqlite3.SQLITE_OK
    if action == sqlite3.SQLITE_PRAGMA and (arg1 or "").lower() in _ALLOWED_PRAGMAS:
        return sqlite3.SQLITE_OK
    return sqlite3.SQLITE_DENY


def _check_sqlite_file(path: str) -> bool:
    """Verify the SQLite magic header and check whether a plain ``-wal`` sidecar exists."""
    target = Path(path)
    with target.open("rb") as handle:
        head = handle.read(16)
    if head and head != SQLITE_HEADER:
        raise SqliteRefused("file is not a valid SQLite 3 database (or is encrypted)")
    for suffix in ("-wal", "-shm", "-journal"):
        if _is_linked_sidecar(Path(f"{path}{suffix}")):
            raise SqliteRefused("refusing linked SQLite sidecar file (-wal, -shm, or -journal)")
    return Path(f"{path}-wal").is_file()


def _install_deadline(scon: sqlite3.Connection, deadline_monotonic: float | None) -> None:
    if deadline_monotonic is None:
        scon.set_progress_handler(None, 0)
        return
    scon.set_progress_handler(
        lambda: 1 if time.monotonic() > deadline_monotonic else 0,
        _PROGRESS_HANDLER_VM_STEPS,
    )


def open_sqlite_readonly(
    path: str, *, deadline_monotonic: float | None = None
) -> sqlite3.Connection:
    _check_sqlite_file(path)
    base_uri = Path(path).resolve().as_uri()
    # Always open with plain mode=ro (never immutable=1) so SQLite respects active
    # write locks and hot -journal files instead of returning torn reads (JB-125).
    uri = f"{base_uri}?mode=ro"
    scon: sqlite3.Connection | None = None
    try:
        scon = sqlite3.connect(uri, uri=True, check_same_thread=False)
        scon.execute("PRAGMA query_only = ON")
        scon.execute("PRAGMA trusted_schema = OFF")
        scon.set_authorizer(_readonly_authorizer)
        _install_deadline(scon, deadline_monotonic)
    except sqlite3.Error as error:
        if scon is not None:
            scon.close()
        raise SqliteRefused(f"could not open SQLite database read-only: {error}") from error
    return scon


def list_tables(scon: sqlite3.Connection) -> list[tuple[str, str]]:
    try:
        rows = scon.execute(
            "SELECT name, type FROM sqlite_master "
            "WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' "
            "ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name"
        ).fetchall()
    except sqlite3.Error as error:
        raise SqliteRefused(f"could not read SQLite schema: {error}") from error
    return [(str(row[0]), str(row[1])) for row in rows]


def _affinity_to_duckdb_type(declared: str) -> str:
    upper = declared.strip().upper()
    if upper:
        for tokens, sql_type in _AFFINITY_MAP:
            if any(token in upper for token in tokens):
                return sql_type
    return "VARCHAR"


def table_columns(scon: sqlite3.Connection, table_name: str) -> list[tuple[str, str]]:
    quoted = _stage.quote_ident(table_name)
    try:
        rows = scon.execute(f"PRAGMA table_xinfo({quoted})").fetchall()
    except sqlite3.Error as error:
        raise SqliteRefused(f"could not inspect columns of '{table_name}': {error}") from error
    columns: list[tuple[str, str]] = []
    for row in rows:
        # table_xinfo: (cid, name, type, notnull, dflt_value, pk, hidden)
        hidden = int(row[_XINFO_HIDDEN_COL]) if len(row) > _XINFO_HIDDEN_COL else 0
        if hidden == 1:
            continue
        columns.append((str(row[1]), str(row[2] or "")))
    return columns


def select_table(
    tables: Sequence[tuple[str, str]], requested_table: str | None
) -> tuple[str, str]:
    if not tables:
        raise SqliteRefused("SQLite database contains no user tables or views")
    if requested_table:
        for name, kind in tables:
            if name == requested_table:
                return name, kind
        preview = ", ".join(name for name, _ in tables[:20])
        raise SqliteRefused(f"table '{requested_table}' not found; available tables: {preview}")
    if len(tables) == 1:
        return tables[0]
    preview = ", ".join(name for name, _ in tables[:20])
    raise SqliteRefused(
        f"SQLite database has {len(tables)} tables ({preview}); set 'table' on this source"
    )


def _stream_sqlite_rows(
    cursor: sqlite3.Cursor,
    stage: _stage.StageTable,
    mapping: list[int],
    deadline_monotonic: float,
) -> None:
    width = len(stage.columns)
    needs_remap = mapping != list(range(width))
    while True:
        _stage.check_deadline(deadline_monotonic)
        batch = cursor.fetchmany(_stage.DEFAULT_STAGE_CHUNK_ROWS)
        if not batch:
            break
        if needs_remap:
            remapped: list[list[Any]] = []
            for row in batch:
                aligned = [None] * width
                for src_i, dst_i in enumerate(mapping):
                    aligned[dst_i] = row[src_i]
                remapped.append(aligned)
            stage.add_chunk(remapped)
        else:
            stage.add_chunk(batch)


def _stage_one_db(
    con: Any,
    source: dict[str, Any],
    path: str,
    stage: _stage.StageTable | None,
    deadline_monotonic: float,
) -> _stage.StageTable:
    requested_table = str(source["table"]) if source.get("table") else None
    scon = open_sqlite_readonly(path, deadline_monotonic=deadline_monotonic)
    try:
        tables = list_tables(scon)
        table_name, _kind = select_table(tables, requested_table)
        cols = table_columns(scon, table_name)
        if not cols:
            raise SqliteRefused(f"table '{table_name}' has no readable columns")
        col_names = _stage.normalize_headers([name for name, _ in cols])
        fallback_types = [_affinity_to_duckdb_type(decl) for _, decl in cols]
        if stage is None:
            stage = _stage.StageTable(
                con, str(source["name"]), col_names, default_types=fallback_types
            )
        else:
            existing_keys = {name.lower() for name in stage.columns}
            extra = [name for name in col_names if name.lower() not in existing_keys]
            if extra:
                stage.add_columns(extra)
        col_index = {name.lower(): idx for idx, name in enumerate(stage.columns)}
        mapping = [col_index[name.lower()] for name in col_names]
        select_cols = ", ".join(_stage.quote_ident(name) for name, _ in cols)
        try:
            cursor = scon.execute(f"SELECT {select_cols} FROM {_stage.quote_ident(table_name)}")
            _stream_sqlite_rows(cursor, stage, mapping, deadline_monotonic)
        except sqlite3.Error as error:
            if "interrupted" in str(error).lower() or time.monotonic() > deadline_monotonic:
                raise _stage.StagingTimeout("SQLite staging passed the query time limit") from error
            raise SqliteRefused(f"could not read SQLite table '{table_name}': {error}") from error
        return stage
    finally:
        scon.close()


def stage_sqlite_source(
    con: Any,
    source: dict[str, Any],
    deadline_monotonic: float,
) -> None:
    stage: _stage.StageTable | None = None
    for path in source["paths"]:
        _stage.check_deadline(deadline_monotonic)
        stage = _stage_one_db(con, source, str(path), stage, deadline_monotonic)
    if stage is None:
        stage = _stage.StageTable(con, str(source["name"]), ["col_1"])
    stage.ensure_created()


def _inspect_one_table(
    scon: sqlite3.Connection,
    table_name: str,
    kind: str,
    ctx: _stage.InspectContext,
    sample_chars: int,
) -> dict[str, Any]:
    cols = table_columns(scon, table_name)
    entry: dict[str, Any] = {
        "name": table_name,
        "kind": kind,
        "column_count": len(cols),
        "columns": [
            {"name": name, "type": decl or "ANY"} for name, decl in cols[: ctx.max_columns]
        ],
    }
    quoted = _stage.quote_ident(table_name)
    if ctx.sample_rows and cols:
        select_cols = ", ".join(_stage.quote_ident(name) for name, _ in cols[: ctx.max_columns])
        sql = f"SELECT {select_cols} FROM {quoted} LIMIT {ctx.sample_rows}"
        try:
            fetched = scon.execute(sql).fetchall()
            entry["sample"] = _stage.clip_sample_rows(fetched, ctx, sample_chars)
        except sqlite3.Error as error:
            entry["sample_skipped"] = str(error).splitlines()[0][:400]
    if ctx.elapsed() > ctx.total_budget_seconds / 2:
        entry["row_count_skipped"] = "time budget spent"
    else:
        count_deadline = time.monotonic() + max(0.25, ctx.total_budget_seconds / 2 - ctx.elapsed())
        _install_deadline(scon, count_deadline)
        try:
            count_row = scon.execute(f"SELECT count(*) FROM {quoted}").fetchone()
            entry["row_count"] = int(count_row[0]) if count_row else 0
        except sqlite3.Error as error:
            reason = (
                "time budget spent"
                if "interrupted" in str(error).lower()
                else str(error).splitlines()[0][:400]
            )
            entry["row_count_skipped"] = reason
    return entry


def inspect_sqlite_source(ctx: _stage.InspectContext, source: dict[str, Any]) -> dict[str, Any]:
    path = str(source["paths"][0])
    total_budget = ctx.total_budget_seconds
    requested_table = str(source["table"]) if source.get("table") else None
    overall_deadline = time.monotonic() + max(0.5, total_budget - ctx.elapsed())

    scon = open_sqlite_readonly(path, deadline_monotonic=overall_deadline)
    try:
        tables = list_tables(scon)
        entry: dict[str, Any] = {
            "name": source["name"],
            "format": "sqlite",
            "table_names": [name for name, _ in tables],
            "table_count": len(tables),
        }
        if len(source["paths"]) > 1:
            entry["inspected_files"] = 1
        if not tables:
            entry["tables"] = []
            return entry

        single_target = requested_table is not None or len(tables) == 1
        targets = (
            [select_table(tables, requested_table)]
            if single_target
            else tables[:MAX_SUB_ITEMS_INSPECTED]
        )
        if not single_target and len(tables) > MAX_SUB_ITEMS_INSPECTED:
            entry["tables_omitted"] = len(tables) - MAX_SUB_ITEMS_INSPECTED

        per_table_chars = max(400, ctx.source_char_budget() // max(1, len(targets)))
        table_entries: list[dict[str, Any]] = []
        for tbl_name, kind in targets:
            if ctx.elapsed() > total_budget:
                table_entries.append(
                    {"name": tbl_name, "kind": kind, "skipped": "time budget spent"}
                )
                continue
            _install_deadline(scon, overall_deadline)
            table_entries.append(
                _inspect_one_table(scon, tbl_name, kind, ctx, per_table_chars)
            )
        entry["tables"] = table_entries
    finally:
        scon.close()

    if single_target and table_entries:
        primary = table_entries[0]
        entry["table"] = primary["name"]
        for key in ("kind", "columns", "column_count", "row_count", "row_count_skipped", "sample"):
            if key in primary:
                entry[key] = primary[key]
        if ctx.request.get("summarize") and ctx.elapsed() <= total_budget / 2:
            single_source = {**source, "paths": [path]}
            _attach_sqlite_summary(ctx, single_source, primary["name"], entry)
    return entry


def _attach_sqlite_summary(
    ctx: _stage.InspectContext,
    source: dict[str, Any],
    table_name: str,
    entry: dict[str, Any],
) -> None:
    temp_name = f"_inspect_sqlite_{source['name']}"
    deadline = time.monotonic() + max(0.5, ctx.total_budget_seconds / 2 - ctx.elapsed())
    try:
        stage_sqlite_source(ctx.con, {**source, "name": temp_name, "table": table_name}, deadline)
        result = ctx.con.execute(f"SUMMARIZE {_stage.quote_ident(temp_name)}").fetchall()
        entry["summary"] = ctx.summary_fn(result, ctx.request)
    except (_stage.StagingTimeout, SqliteRefused, ctx.duckdb.Error) as error:
        entry["summary_skipped"] = str(error).splitlines()[0][:400]
