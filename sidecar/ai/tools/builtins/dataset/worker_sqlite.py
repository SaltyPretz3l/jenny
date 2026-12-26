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
import tempfile
import time
from pathlib import Path
from typing import Any, Sequence

if __package__:
    from sidecar.ai.tools.builtins.dataset import worker_stage as _stage
else:
    import worker_stage as _stage  # type: ignore[import-not-found, no-redef]

SQLITE_HEADER = b"SQLite format 3\x00"
MAX_SUB_ITEMS_INSPECTED = 50
_WAL_HEADER_BYTES = 32
MAX_WAL_SNAPSHOT_BYTES = 128 * 1024 * 1024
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


def _check_sqlite_file(path: str) -> tuple[bool, bool, bool, bool]:
    """Return ``(is_wal_header, has_wal, has_shm, has_journal)``."""
    target = Path(path)
    with target.open("rb") as handle:
        head = handle.read(20)
    if head and head[:16] != SQLITE_HEADER:
        raise SqliteRefused("file is not a valid SQLite 3 database (or is encrypted)")
    for suffix in ("-wal", "-shm", "-journal"):
        if _is_linked_sidecar(Path(f"{path}{suffix}")):
            raise SqliteRefused("refusing linked SQLite sidecar file (-wal, -shm, or -journal)")
    is_wal_header = head[18:20] == b"\x02\x02"
    return (
        is_wal_header,
        Path(f"{path}-wal").is_file(),
        Path(f"{path}-shm").is_file(),
        Path(f"{path}-journal").is_file(),
    )


def _install_deadline(scon: sqlite3.Connection, deadline_monotonic: float | None) -> None:
    if deadline_monotonic is None:
        scon.set_progress_handler(None, 0)
        return
    scon.set_progress_handler(
        lambda: 1 if time.monotonic() > deadline_monotonic else 0,
        _PROGRESS_HANDLER_VM_STEPS,
    )


class _SnapshotConnection(sqlite3.Connection):
    snapshot: tempfile.TemporaryDirectory[str] | None = None

    def close(self) -> None:
        super().close()
        if self.snapshot is not None:
            self.snapshot.cleanup()
            self.snapshot = None


def _snapshot_stamp(path: str) -> list[tuple[int, int, int, int] | None]:
    result: list[tuple[int, int, int, int] | None] = []
    for suffix in ("", "-wal", "-journal"):
        source = Path(path + suffix)
        try:
            info = source.lstat()
        except FileNotFoundError:
            result.append(None)
            continue
        if _is_linked_sidecar(source) or not source.is_file() or suffix == "-journal":
            raise SqliteRefused("unsafe or changing SQLite snapshot")
        result.append((info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns))
    return result


def _wal_snapshot(
    path: str,
    deadline: float | None,
    *,
    snapshot_dir: str | None = None,
    snapshot_budget: list[int] | None = None,
) -> sqlite3.Connection:
    """Copy stable DB and WAL bytes; SQLite rebuilds its own shared index in private storage."""
    before = _snapshot_stamp(path)
    total_bytes = sum(stamp[2] for stamp in before[:2] if stamp is not None)
    limit = snapshot_budget[0] if snapshot_budget is not None else MAX_WAL_SNAPSHOT_BYTES
    if total_bytes > limit:
        raise SqliteRefused(
            "SQLite WAL snapshot exceeds the temporary size limit; checkpoint the database first"
        )
    if snapshot_dir:
        Path(snapshot_dir).mkdir(parents=True, exist_ok=True)
    directory = tempfile.TemporaryDirectory(prefix="jenny-sqlite-", dir=snapshot_dir or None)
    try:
        target = Path(directory.name) / "snapshot.db"
        for suffix, stamp in zip(("", "-wal"), before[:2], strict=True):
            if stamp is None:
                continue
            with open(path + suffix, "rb") as src, open(str(target) + suffix, "xb") as dst:
                if not os.path.samestat(os.fstat(src.fileno()), os.lstat(path + suffix)):
                    raise SqliteRefused("SQLite source replaced during snapshot")
                remaining = stamp[2]
                while remaining:
                    if deadline is not None and time.monotonic() > deadline:
                        raise _stage.StagingTimeout("SQLite snapshot timed out")
                    block = src.read(min(remaining, 1024 * 1024))
                    if not block:
                        raise SqliteRefused("SQLite source truncated during snapshot")
                    dst.write(block)
                    remaining -= len(block)
        if before != _snapshot_stamp(path):
            raise SqliteRefused("SQLite changed during snapshot; retry when idle")
        if snapshot_budget is not None:
            snapshot_budget[0] = max(0, snapshot_budget[0] - total_bytes)
        conn = sqlite3.connect(target.as_uri() + "?mode=ro", uri=True, check_same_thread=False,
                               factory=_SnapshotConnection)
        conn.snapshot = directory
        return conn
    except BaseException:
        directory.cleanup()
        raise


_MIN_PAGE_SIZE = 512
_MAX_PAGE_SIZE = 65536


def _checkpointed_wal(path: str, deadline: float | None) -> bool:
    """Skip the copy only when the final committed page images already match the DB."""
    before = _snapshot_stamp(path)
    db, wal = before[:2]
    if not db or not wal or wal[2] > MAX_WAL_SNAPSHOT_BYTES:
        return False
    with open(path, "rb") as source, open(path + "-wal", "rb") as log:
        header = log.read(32)
        size = int.from_bytes(header[8:12], "big")
        if (header[:4] not in (b"\x37\x7f\x06\x82", b"\x37\x7f\x06\x83")
                or not _MIN_PAGE_SIZE <= size <= _MAX_PAGE_SIZE or size & (size - 1)
                or (wal[2] - 32) % (size + 24)):
            return False
        source.seek(16)
        if int.from_bytes(source.read(2), "big") != (1 if size == _MAX_PAGE_SIZE else size):
            return False
        # Walk backwards so repeated writes to the same page only count once.
        seen: set[int] = set()
        for offset in range(wal[2] - size - 24, 31, -(size + 24)):
            if deadline is not None and time.monotonic() >= deadline:
                raise _stage.StagingTimeout("SQLite checkpoint check timed out")
            log.seek(offset)
            frame = log.read(24)
            page = int.from_bytes(frame[:4], "big")
            wrong_length = not seen and int.from_bytes(frame[4:8], "big") * size != db[2]
            if wrong_length or frame[8:16] != header[16:24] or not 1 <= page <= db[2] // size:
                return False
            if page in seen:
                continue
            seen.add(page)
            source.seek((page - 1) * size)
            if source.read(size) != log.read(size):
                return False
    return bool(seen) and before == _snapshot_stamp(path) and not Path(path + "-shm").exists()


def _open_source(
    path: str,
    deadline: float | None,
    *,
    snapshot_dir: str | None = None,
    snapshot_budget: list[int] | None = None,
) -> sqlite3.Connection:
    wal, has_wal, has_shm, journal = _check_sqlite_file(path)
    # JB-187: an idle cleanly-closed WAL database (no -wal and no -shm) has no
    # uncheckpointed frames — open in place with immutable=1 so multi-GB DBs
    # are never copied into temp storage and no -wal/-shm sidecars are created.
    # A truncated WAL (or just its 32-byte header) cannot contain a frame.
    empty_wal = not has_wal or Path(f"{path}-wal").stat().st_size <= _WAL_HEADER_BYTES
    if wal and not journal and not has_shm and (empty_wal or _checkpointed_wal(path, deadline)):
        uri = Path(path).resolve().as_uri() + "?mode=ro&immutable=1"
        return sqlite3.connect(uri, uri=True, check_same_thread=False)
    if wal and not journal and has_wal and not has_shm:
        return _wal_snapshot(
            path, deadline, snapshot_dir=snapshot_dir, snapshot_budget=snapshot_budget,
        )
    uri = Path(path).resolve().as_uri() + "?mode=ro"
    conn = sqlite3.connect(uri, uri=True, check_same_thread=False)
    if wal and not journal:
        try:
            conn.execute("PRAGMA trusted_schema = OFF")
            conn.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
        except sqlite3.Error as error:
            conn.close()
            if (getattr(error, "sqlite_errorcode", 0) & 0xFF) != sqlite3.SQLITE_READONLY:
                raise
            return _wal_snapshot(
                path, deadline, snapshot_dir=snapshot_dir, snapshot_budget=snapshot_budget,
            )
    return conn


def open_sqlite_readonly(
    path: str,
    *,
    deadline_monotonic: float | None = None,
    snapshot_dir: str | None = None,
    snapshot_budget: list[int] | None = None,
) -> sqlite3.Connection:
    scon: sqlite3.Connection | None = None
    try:
        scon = _open_source(
            path, deadline_monotonic, snapshot_dir=snapshot_dir, snapshot_budget=snapshot_budget,
        )
        scon.execute("PRAGMA query_only = ON")
        scon.execute("PRAGMA trusted_schema = OFF")
        scon.set_authorizer(_readonly_authorizer)
        _install_deadline(scon, deadline_monotonic)
    except (OSError, sqlite3.Error) as error:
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


def _stage_one_db(  # noqa: PLR0913 - staged source context
    con: Any,
    source: dict[str, Any],
    path: str,
    stage: _stage.StageTable | None,
    deadline_monotonic: float,
    *,
    snapshot_dir: str | None = None,
    snapshot_budget: list[int] | None = None,
) -> _stage.StageTable:
    requested_table = str(source["table"]) if source.get("table") else None
    scon = open_sqlite_readonly(
        path,
        deadline_monotonic=deadline_monotonic,
        snapshot_dir=snapshot_dir,
        snapshot_budget=snapshot_budget,
    )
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
    *,
    snapshot_dir: str | None = None,
    snapshot_budget: list[int] | None = None,
) -> None:
    stage: _stage.StageTable | None = None
    for path in source["paths"]:
        _stage.check_deadline(deadline_monotonic)
        stage = _stage_one_db(
            con,
            source,
            str(path),
            stage,
            deadline_monotonic,
            snapshot_dir=snapshot_dir,
            snapshot_budget=snapshot_budget,
        )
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


def _request_snapshot_options(request: dict[str, Any]) -> tuple[str | None, list[int]]:
    raw_spill = request.get("spill_dir")
    snapshot_dir = str(raw_spill) if isinstance(raw_spill, str) and raw_spill.strip() else None
    max_spill_gb = request.get("max_spill_gb")
    budget = MAX_WAL_SNAPSHOT_BYTES
    if isinstance(max_spill_gb, (int, float)) and max_spill_gb > 0:
        budget = min(budget, int(max_spill_gb * 1024 * 1024 * 1024))
    return snapshot_dir, [budget]


def inspect_sqlite_source(ctx: _stage.InspectContext, source: dict[str, Any]) -> dict[str, Any]:
    path = str(source["paths"][0])
    total_budget = ctx.total_budget_seconds
    requested_table = str(source["table"]) if source.get("table") else None
    overall_deadline = time.monotonic() + max(0.5, total_budget - ctx.elapsed())
    snapshot_dir, snapshot_budget = _request_snapshot_options(ctx.request)

    scon = open_sqlite_readonly(
        path,
        deadline_monotonic=overall_deadline,
        snapshot_dir=snapshot_dir,
        snapshot_budget=snapshot_budget,
    )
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
    snapshot_dir, snapshot_budget = _request_snapshot_options(ctx.request)
    try:
        stage_sqlite_source(
            ctx.con,
            {**source, "name": temp_name, "table": table_name},
            deadline,
            snapshot_dir=snapshot_dir,
            snapshot_budget=snapshot_budget,
        )
        result = ctx.con.execute(f"SUMMARIZE {_stage.quote_ident(temp_name)}").fetchall()
        entry["summary"] = ctx.summary_fn(result, ctx.request)
    except (_stage.StagingTimeout, SqliteRefused, ctx.duckdb.Error) as error:
        entry["summary_skipped"] = str(error).splitlines()[0][:400]
