"""Tool handlers for dataset_inspect and dataset_query (row 238).

The sidecar side: validate arguments and real paths, launch the DuckDB worker
in the managed Python runtime under the ``python_execute`` process limits,
shape the result. The model's SQL never runs in this process.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from sidecar.ai.tools.builtins.dataset import limits
from sidecar.ai.tools.builtins.dataset.launch import (
    configure_dataset_tools,
    refused,
    remove_work_dir,
    run_worker,
)
from sidecar.ai.tools.builtins.filesystem_common import is_sensitive_read, refuse_sensitive_read
from sidecar.ai.tools.contracts import ToolHandlerResult
from sidecar.ai.tools.workspace import WorkspaceGuard

__all__ = ["configure_dataset_tools", "dataset_inspect_tool", "dataset_query_tool"]

_SOURCE_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,62}$")
_GLOB_CHARS = frozenset("*?[")


def _bounded_int(
    arguments: dict[str, object], key: str, default: int, minimum: int, maximum: int
) -> int:
    value = arguments.get(key, default)
    if isinstance(value, bool) or not isinstance(value, int):
        raise refused(f"tool argument '{key}' must be an integer")
    return min(max(value, minimum), maximum)


def _expand(requested: str, workspace: WorkspaceGuard) -> list[Path]:
    """The real, in-workspace files one requested path or glob names."""
    if not any(char in _GLOB_CHARS for char in requested):
        direct = workspace.resolve_read_path(requested)
        refuse_sensitive_read(direct, workspace.root, requested)
        return [direct]
    pattern = requested.replace("\\", "/")
    if pattern.startswith(("/", "~")) or ":" in pattern or ".." in pattern.split("/"):
        raise refused(f"a glob must be relative to the project folder: {requested}")
    if "**" in pattern:
        # A recursive walk has no bound (node_modules, .git); the folder is known.
        raise refused(f"'**' is not supported here; name the folder: {requested}")
    root = workspace.require_root()
    matches: list[Path] = []
    try:
        for scanned, match in enumerate(root.glob(pattern)):
            if scanned >= limits.MAX_GLOB_ENTRIES:
                raise refused(f"'{requested}' is too broad; narrow the glob")
            if not match.is_file():
                continue
            # Each match goes back through the guard: a link that leaves the
            # project is refused there, not trusted because the glob found it.
            real = workspace.resolve_read_path(str(match))
            if is_sensitive_read(real, root, str(match)):
                continue  # a glob leaves a credentials file out; a named one is refused above
            matches.append(real)
            if len(matches) > limits.MAX_FILES_PER_CALL:
                raise refused(
                    f"'{requested}' matches over {limits.MAX_FILES_PER_CALL} files; narrow the glob"
                )
    except (ValueError, NotImplementedError, OSError) as error:
        raise refused(f"not a valid glob: {requested}") from error
    if not matches:
        raise refused(f"'{requested}' matches no file")
    return sorted(matches)


def _resolve_source(name: str, requested: object, workspace: WorkspaceGuard) -> dict[str, Any]:
    if not isinstance(requested, str) or not requested.strip():
        raise refused("each source needs a non-empty 'path'")
    paths = _expand(requested.strip(), workspace)
    readers = set()
    for path in paths:
        if not path.is_file():
            raise refused(f"not a file: {requested}")
        reader = limits.READER_BY_SUFFIX.get(path.suffix.lower())
        if reader is None:
            supported = ", ".join(sorted(limits.READER_BY_SUFFIX))
            raise refused(
                f"unsupported file type '{path.suffix}' for {requested}; supported: {supported}"
            )
        readers.add(reader)
    if len(readers) != 1:
        raise refused(f"'{requested}' mixes file types; use one source per type")
    return {
        "name": name,
        "requested": requested.strip(),
        "paths": [str(path) for path in paths],
        "reader": readers.pop(),
        "bytes": sum(path.stat().st_size for path in paths),
    }


def _check_totals(sources: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if not sources:
        raise refused("at least one source is required")
    if sum(len(source["paths"]) for source in sources) > limits.MAX_FILES_PER_CALL:
        raise refused(f"at most {limits.MAX_FILES_PER_CALL} files per call")
    return sources


def _optional_selector(arguments: dict[str, object], key: str) -> str | None:
    value = arguments.get(key)
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip():
        raise refused(f"tool argument '{key}' must be a non-empty string")
    if len(value) > limits.MAX_SELECTOR_CHARS:
        raise refused(
            f"tool argument '{key}' is longer than {limits.MAX_SELECTOR_CHARS} characters"
        )
    # Preserve leading/trailing spaces because Excel sheet names can contain them.
    return value


def _optional_header(arguments: dict[str, object]) -> bool | None:
    if "header" not in arguments or arguments["header"] is None:
        return None
    value = arguments["header"]
    if not isinstance(value, bool):
        raise refused("source argument 'header' must be a boolean")
    return value


def _attach_source_options(
    source: dict[str, Any],
    *,
    sheet: str | None,
    table: str | None,
    header: bool | None,
) -> dict[str, Any]:
    reader = source["reader"]
    if sheet is not None and table is not None:
        raise refused("a source cannot set both 'sheet' and 'table'")
    if sheet is not None:
        if reader != limits.EXCEL_READER:
            raise refused("'sheet' only applies to Excel (.xlsx, .xlsm) sources")
        source["sheet"] = sheet
    if header is not None:
        if reader != limits.EXCEL_READER:
            raise refused("'header' only applies to Excel (.xlsx, .xlsm) sources")
        source["header"] = header
    if table is not None:
        if reader != limits.SQLITE_READER:
            raise refused("'table' only applies to SQLite (.sqlite, .sqlite3, .db) sources")
        source["table"] = table
    return source


def _query_sources(arguments: dict[str, object], workspace: WorkspaceGuard) -> list[dict[str, Any]]:
    raw = arguments.get("sources")
    if not isinstance(raw, list):
        raise refused("tool argument 'sources' must be a list of {name, path}")
    if len(raw) > limits.MAX_SOURCES:
        raise refused(f"at most {limits.MAX_SOURCES} sources per call")
    seen: set[str] = set()
    sources = []
    for item in raw:
        if not isinstance(item, dict):
            raise refused("each source must be an object with 'name' and 'path'")
        name = item.get("name")
        if not isinstance(name, str) or not _SOURCE_NAME.match(name):
            raise refused(
                "a source 'name' is letters, digits and underscores, starting with a letter"
            )
        if name.lower() in seen:
            raise refused(f"source name '{name}' is used twice")
        seen.add(name.lower())
        sheet = _optional_selector(item, "sheet")
        table = _optional_selector(item, "table")
        header = _optional_header(item)
        resolved = _resolve_source(name, item.get("path"), workspace)
        sources.append(_attach_source_options(resolved, sheet=sheet, table=table, header=header))
    return _check_totals(sources)


def _inspect_sources(
    arguments: dict[str, object], workspace: WorkspaceGuard
) -> list[dict[str, Any]]:
    raw = arguments.get("paths")
    if isinstance(raw, str):
        raw = [raw]
    if not isinstance(raw, list):
        raise refused("tool argument 'paths' must be a list of file paths")
    if len(raw) > limits.MAX_SOURCES:
        raise refused(f"at most {limits.MAX_SOURCES} paths per call")
    sheet = _optional_selector(arguments, "sheet")
    table = _optional_selector(arguments, "table")
    sources = _check_totals(
        [_resolve_source(f"s{index + 1}", item, workspace) for index, item in enumerate(raw)]
    )
    if sheet is not None:
        excel_sources = [source for source in sources if source["reader"] == limits.EXCEL_READER]
        if not excel_sources:
            raise refused("'sheet' only applies to Excel (.xlsx, .xlsm) files")
        for source in excel_sources:
            source["sheet"] = sheet
    if table is not None:
        sqlite_sources = [source for source in sources if source["reader"] == limits.SQLITE_READER]
        if not sqlite_sources:
            raise refused("'table' only applies to SQLite (.sqlite, .sqlite3, .db) files")
        for source in sqlite_sources:
            source["table"] = table
    return sources


def _worker_source_payload(source: dict[str, Any]) -> dict[str, Any]:
    payload: dict[str, Any] = {key: source[key] for key in ("name", "paths", "reader")}
    for option in ("sheet", "table", "header"):
        if option in source:
            payload[option] = source[option]
    return payload


def _source_summary(source: dict[str, Any]) -> dict[str, Any]:
    return {"path": source["requested"], "files": len(source["paths"]), "bytes": source["bytes"]}


def dataset_inspect_tool(
    arguments: dict[str, object], workspace: WorkspaceGuard
) -> ToolHandlerResult:
    sources = _inspect_sources(arguments, workspace)
    request: dict[str, Any] = {
        "op": "inspect",
        "root": str(workspace.require_root()),
        "sources": [_worker_source_payload(source) for source in sources],
        "sample_rows": _bounded_int(
            arguments, "sample_rows", limits.DEFAULT_SAMPLE_ROWS, 0, limits.MAX_SAMPLE_ROWS
        ),
        "summarize": arguments.get("summarize") is True,
    }
    payload, work_dir = run_worker(request)
    try:
        described = payload.get("sources")
        entries = described if isinstance(described, list) else []
        files = []
        for source, entry in zip(sources, entries, strict=False):
            body = {key: value for key, value in dict(entry).items() if key != "name"}
            files.append({**_source_summary(source), **body})
        output = {"files": files, "elapsed_ms": payload.get("elapsed_ms")}
        return ToolHandlerResult(output=json.dumps(output, ensure_ascii=False, indent=1))
    finally:
        remove_work_dir(work_dir)


def _store_saved(work_dir: Path, save_format: str, workspace: WorkspaceGuard) -> str:
    """Move the worker's result file (already under the byte cap) into ``.jenny/scratch``."""
    store = workspace.internal_store()
    stored = store.write_unique_bytes(
        store.resolve("scratch"),
        file_stem="dataset-result",
        file_extension=f".{save_format}",
        content=(work_dir / f"result.{save_format}").read_bytes(),
        max_bytes=limits.MAX_SAVED_BYTES,
    )
    return stored.display_path


def dataset_query_tool(
    arguments: dict[str, object], workspace: WorkspaceGuard
) -> ToolHandlerResult:
    sql = arguments.get("sql")
    if not isinstance(sql, str) or not sql.strip():
        raise refused("tool argument 'sql' must be a non-empty string")
    if len(sql) > limits.MAX_SQL_CHARS:
        raise refused(f"the SQL is longer than {limits.MAX_SQL_CHARS} characters")
    save_as = arguments.get("save_as")
    if save_as is not None and save_as not in limits.SAVE_FORMATS:
        raise refused("tool argument 'save_as' must be 'csv' or 'parquet'")
    sources = _query_sources(arguments, workspace)
    request: dict[str, Any] = {
        "op": "query",
        "root": str(workspace.require_root()),
        "sources": [_worker_source_payload(source) for source in sources],
        "sql": sql,
        "max_rows": _bounded_int(
            arguments, "max_rows", limits.DEFAULT_INLINE_ROWS, 1, limits.MAX_INLINE_ROWS
        ),
        "save": (
            {
                "format": save_as,
                "max_rows": limits.MAX_SAVED_ROWS,
                "max_bytes": limits.MAX_SAVED_BYTES,
            }
            if save_as
            else None
        ),
    }
    payload, work_dir = run_worker(request)
    try:
        output: dict[str, Any] = {
            key: payload.get(key)
            for key in ("columns", "column_count", "rows", "truncated", "elapsed_ms")
        }
        saved = payload.get("saved")
        if save_as and isinstance(saved, dict):
            output["saved"] = {
                "path": _store_saved(work_dir, str(save_as), workspace),
                "rows": saved.get("rows"),
                "capped_at_row_limit": saved.get("capped") is True,
            }
        rows = output.get("rows")
        return ToolHandlerResult(
            output=json.dumps(output, ensure_ascii=False, indent=1),
            # The chat row's result meta ("42 rows"); counts only, no data.
            metadata={
                "result_kind": "dataset",
                "row_count": len(rows) if isinstance(rows, list) else 0,
                "truncated": output.get("truncated") is True,
            },
        )
    finally:
        remove_work_dir(work_dir)
