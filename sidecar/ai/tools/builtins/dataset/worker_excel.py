"""Excel (.xlsx/.xlsm) staging and inspection for the dataset worker (row 238).

Delegates hardened stdlib OOXML parsing and O(1) row streaming to
``worker_excel_xml`` and chunked DuckDB staging to ``worker_stage``.
"""

from __future__ import annotations

import itertools
import time
import zipfile
from typing import Any, Iterator

if __package__:
    from sidecar.ai.tools.builtins.dataset import worker_excel_xml as _xml
    from sidecar.ai.tools.builtins.dataset import worker_stage as _stage
else:
    import worker_excel_xml as _xml  # type: ignore[import-not-found, no-redef]
    import worker_stage as _stage  # type: ignore[import-not-found, no-redef]

ExcelRefused = _xml.ExcelRefused
OLE2_MAGIC = _xml.OLE2_MAGIC
MAX_SUB_ITEMS_INSPECTED = 50
_INFER_SAMPLE_LIMIT = 200


def _trim_row(row: list[Any]) -> list[Any]:
    end = len(row)
    while end > 0 and row[end - 1] is None:
        end -= 1
    return row[:end]


def _read_header_and_rows(
    row_iter: Iterator[list[Any]],
    use_header: bool,
) -> tuple[list[str], list[list[Any]]]:
    """Consume until the first non-empty row to establish headers and optional first data row."""
    for raw in row_iter:
        trimmed = _trim_row(raw)
        if not trimmed:
            continue
        if use_header:
            return _stage.normalize_headers(trimmed), []
        return _stage.normalize_headers([], width=len(trimmed)), [trimmed]
    return [], []


def _align_rows(
    stage: _stage.StageTable,
    file_headers: list[str],
    rows: list[list[Any]],
) -> list[list[Any]]:
    existing = stage.columns
    index_by_key = {name.lower(): idx for idx, name in enumerate(existing)}
    extra = [name for name in file_headers if name.lower() not in index_by_key]
    if extra:
        stage.add_columns(extra)
        existing = stage.columns
        index_by_key = {name.lower(): idx for idx, name in enumerate(existing)}
    mapping = [index_by_key[name.lower()] for name in file_headers]
    width = len(existing)
    aligned: list[list[Any]] = []
    for row in rows:
        out = [None] * width
        for src_i, dst_i in enumerate(mapping):
            if src_i < len(row):
                out[dst_i] = row[src_i]
        aligned.append(out)
    return aligned


def _stage_one_workbook(
    con: Any,
    source: dict[str, Any],
    path: str,
    stage: _stage.StageTable | None,
    deadline_monotonic: float,
) -> _stage.StageTable | None:
    requested_sheet = str(source["sheet"]) if source.get("sheet") else None
    use_header = source.get("header", True) is not False
    archive, member_map = _xml.open_archive(path)
    try:
        budget = _xml.ByteBudget(_xml.MAX_UNCOMPRESSED_BYTES)
        meta = _xml.load_workbook_meta(archive, member_map, budget)
        sheet = _xml.select_sheet(meta.sheets, requested_sheet)
        row_iter = _xml.iter_sheet_rows(archive, sheet, meta, budget, deadline_monotonic)
        file_headers, buffered = _read_header_and_rows(row_iter, use_header)
        if not file_headers:
            return stage
        if stage is None:
            stage = _stage.StageTable(con, str(source["name"]), file_headers)
        for raw in row_iter:
            trimmed = _trim_row(raw)
            if not trimmed:
                continue
            if len(trimmed) > len(file_headers):
                extra_headers = [
                    f"col_{i + 1}" for i in range(len(file_headers), len(trimmed))
                ]
                file_headers = _stage.normalize_headers(file_headers + extra_headers)
            buffered.append(trimmed)
            if len(buffered) >= _stage.DEFAULT_STAGE_CHUNK_ROWS:
                _stage.check_deadline(deadline_monotonic)
                stage.add_chunk(_align_rows(stage, file_headers, buffered))
                buffered.clear()
        if buffered:
            _stage.check_deadline(deadline_monotonic)
            stage.add_chunk(_align_rows(stage, file_headers, buffered))
        return stage
    finally:
        archive.close()


def stage_excel_source(
    con: Any,
    source: dict[str, Any],
    deadline_monotonic: float,
) -> None:
    stage: _stage.StageTable | None = None
    for path in source["paths"]:
        _stage.check_deadline(deadline_monotonic)
        stage = _stage_one_workbook(con, source, str(path), stage, deadline_monotonic)
    if stage is None:
        stage = _stage.StageTable(con, str(source["name"]), ["col_1"])
    stage.ensure_created()


def _inspect_one_sheet(
    archive: zipfile.ZipFile,
    sheet: _xml.SheetInfo,
    meta: _xml.WorkbookMeta,
    ctx: _stage.InspectContext,
    sample_chars: int,
) -> dict[str, Any]:
    total_budget = ctx.total_budget_seconds
    count_rows = ctx.elapsed() <= total_budget / 2
    deadline = time.monotonic() + max(0.5, total_budget - ctx.elapsed())
    row_iter = _xml.iter_sheet_rows(archive, sheet, meta, meta.budget, deadline)
    headers, buffered = _read_header_and_rows(row_iter, use_header=True)
    entry: dict[str, Any] = {"name": sheet.name, "state": sheet.state}
    if not headers:
        entry.update(column_count=0, columns=[], row_count=0)
        if ctx.sample_rows:
            entry["sample"] = []
        return entry
    sample_raw: list[list[Any]] = []
    infer_rows: list[list[Any]] = []
    row_count = 0
    count_skipped = False
    for raw in itertools.chain(buffered, row_iter):
        trimmed = _trim_row(raw)
        if not trimmed:
            continue
        if len(trimmed) > len(headers):
            extra = [f"col_{i + 1}" for i in range(len(headers), len(trimmed))]
            headers = _stage.normalize_headers(headers + extra)
        row_count += 1
        if len(infer_rows) < _INFER_SAMPLE_LIMIT:
            infer_rows.append(trimmed)
        if len(sample_raw) < ctx.sample_rows:
            sample_raw.append(trimmed)
        if not count_rows and len(infer_rows) >= max(_INFER_SAMPLE_LIMIT, ctx.sample_rows):
            count_skipped = True
            break
        if row_count % _xml.DEADLINE_ROW_STRIDE == 0 and ctx.elapsed() > total_budget / 2:
            count_skipped = True
            break
    inferred = _stage.infer_column_types(infer_rows, len(headers))
    entry["column_count"] = len(headers)
    entry["columns"] = [
        {"name": name, "type": inferred[i] or "VARCHAR"}
        for i, name in enumerate(headers[: ctx.max_columns])
    ]
    if ctx.sample_rows:
        padded = [row + [None] * max(0, len(headers) - len(row)) for row in sample_raw]
        entry["sample"] = _stage.clip_sample_rows(padded, ctx, sample_chars)
    if count_skipped:
        entry["row_count_skipped"] = "time budget spent"
    else:
        entry["row_count"] = row_count
    return entry


def inspect_excel_source(ctx: _stage.InspectContext, source: dict[str, Any]) -> dict[str, Any]:
    path = str(source["paths"][0])
    total_budget = ctx.total_budget_seconds
    requested_sheet = str(source["sheet"]) if source.get("sheet") else None

    archive, member_map = _xml.open_archive(path)
    single_target = False
    sheet_entries: list[dict[str, Any]] = []
    try:
        budget = _xml.ByteBudget(_xml.MAX_UNCOMPRESSED_BYTES)
        meta = _xml.load_workbook_meta(archive, member_map, budget)
        sheet_names = [sheet.name for sheet in meta.sheets]
        entry: dict[str, Any] = {
            "name": source["name"],
            "format": "excel",
            "sheet_names": sheet_names,
            "sheet_count": len(meta.sheets),
        }
        if len(source["paths"]) > 1:
            entry["inspected_files"] = 1
        if not meta.sheets:
            entry["sheets"] = []
            return entry

        single_target = requested_sheet is not None or len(meta.sheets) == 1
        targets = (
            [_xml.select_sheet(meta.sheets, requested_sheet)]
            if single_target
            else meta.sheets[:MAX_SUB_ITEMS_INSPECTED]
        )
        if not single_target and len(meta.sheets) > MAX_SUB_ITEMS_INSPECTED:
            entry["sheets_omitted"] = len(meta.sheets) - MAX_SUB_ITEMS_INSPECTED

        per_sheet_chars = max(400, ctx.source_char_budget() // max(1, len(targets)))
        for sheet in targets:
            if ctx.elapsed() > total_budget:
                sheet_entries.append(
                    {"name": sheet.name, "state": sheet.state, "skipped": "time budget spent"}
                )
                continue
            try:
                sheet_entries.append(
                    _inspect_one_sheet(archive, sheet, meta, ctx, per_sheet_chars)
                )
            except _stage.StagingTimeout:
                sheet_entries.append(
                    {"name": sheet.name, "state": sheet.state, "skipped": "time budget spent"}
                )
        entry["sheets"] = sheet_entries
    finally:
        archive.close()

    if single_target and sheet_entries:
        primary = sheet_entries[0]
        entry["sheet"] = primary["name"]
        for key in ("columns", "column_count", "row_count", "row_count_skipped", "sample"):
            if key in primary:
                entry[key] = primary[key]
        if ctx.request.get("summarize") and ctx.elapsed() <= total_budget / 2:
            single_source = {**source, "paths": [path]}
            _attach_excel_summary(ctx, single_source, primary["name"], entry)
    return entry


def _attach_excel_summary(
    ctx: _stage.InspectContext,
    source: dict[str, Any],
    sheet_name: str,
    entry: dict[str, Any],
) -> None:
    temp_name = f"_inspect_excel_{source['name']}"
    deadline = time.monotonic() + max(0.5, ctx.total_budget_seconds / 2 - ctx.elapsed())
    try:
        stage_excel_source(ctx.con, {**source, "name": temp_name, "sheet": sheet_name}, deadline)
        result = ctx.con.execute(f"SUMMARIZE {_stage.quote_ident(temp_name)}").fetchall()
        entry["summary"] = ctx.summary_fn(result, ctx.request)
    except (_stage.StagingTimeout, ExcelRefused, ctx.duckdb.Error) as error:
        entry["summary_skipped"] = str(error).splitlines()[0][:400]
