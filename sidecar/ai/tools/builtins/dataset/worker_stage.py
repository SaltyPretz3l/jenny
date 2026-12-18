"""Shared chunked DuckDB staging helpers for Excel and SQLite dataset sources (row 238).

Runs inside the dataset worker child process, importing only the standard library
and receiving the live ``duckdb`` connection from ``worker.py``.
"""

from __future__ import annotations

import datetime
import json
import math
import time
from dataclasses import dataclass
from typing import Any, Callable, Sequence

INT64_MIN = -(2**63)
INT64_MAX = 2**63 - 1
DEFAULT_STAGE_CHUNK_ROWS = 25_000


@dataclass(frozen=True)
class InspectContext:
    """Shared inspection handles and limits passed from ``worker.py`` to staged readers."""

    duckdb: Any
    con: Any
    request: dict[str, Any]
    started: float
    cell_fn: Callable[[Any, int], Any]
    summary_fn: Callable[[list[Any], dict[str, Any]], list[dict[str, Any]]]

    @property
    def total_budget_seconds(self) -> float:
        return int(self.request["max_execution_ms"]) / 1000.0

    @property
    def sample_rows(self) -> int:
        return int(self.request.get("sample_rows") or 0)

    @property
    def max_columns(self) -> int:
        return int(self.request["max_columns"])

    @property
    def cell_chars(self) -> int:
        return int(self.request["cell_chars"])

    def source_char_budget(self) -> int:
        return max(500, int(self.request["inline_chars"]) // max(1, len(self.request["sources"])))

    def elapsed(self) -> float:
        return time.perf_counter() - self.started


def clip_sample_rows(
    raw_rows: Sequence[Sequence[Any]],
    ctx: InspectContext,
    char_budget: int,
) -> list[list[Any]]:
    """Clip sample rows to ``max_columns``, ``cell_chars``, and ``char_budget``."""
    rows: list[list[Any]] = []
    used = 0
    for row in raw_rows:
        cells = [ctx.cell_fn(value, ctx.cell_chars) for value in row[: ctx.max_columns]]
        used += len(json.dumps(cells, ensure_ascii=False, default=str))
        if rows and used > char_budget:
            break
        rows.append(cells)
    return rows


class StagingTimeout(Exception):
    """Staging a staged source exceeded the worker's execution deadline."""


def quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def check_deadline(deadline_monotonic: float) -> None:
    if time.monotonic() > deadline_monotonic:
        raise StagingTimeout("staging passed the query time limit")


def normalize_headers(raw_headers: Sequence[object], width: int | None = None) -> list[str]:
    """Turn a raw header row into non-empty, unique column names."""
    count = max(len(raw_headers), width or 0)
    names: list[str] = []
    seen: dict[str, int] = {}
    for index in range(count):
        raw = raw_headers[index] if index < len(raw_headers) else None
        base = str(raw).strip() if raw is not None else ""
        if not base:
            base = f"col_{index + 1}"
        key = base.lower()
        prior = seen.get(key, 0)
        if prior == 0:
            seen[key] = 1
            names.append(base)
            continue
        suffix = prior + 1
        candidate = f"{base}_{suffix}"
        while candidate.lower() in seen:
            suffix += 1
            candidate = f"{base}_{suffix}"
        seen[key] = suffix
        seen[candidate.lower()] = 1
        names.append(candidate)
    return names


def infer_value_type(value: Any) -> str | None:
    """Map one Python value to its narrowest safe DuckDB SQL type."""
    result: str | None = "VARCHAR"
    if value is None:
        result = None
    elif isinstance(value, bool):
        result = "BOOLEAN"
    elif isinstance(value, int):
        result = "BIGINT" if INT64_MIN <= value <= INT64_MAX else "VARCHAR"
    elif isinstance(value, float):
        result = "DOUBLE" if math.isfinite(value) else "VARCHAR"
    elif isinstance(value, datetime.datetime):
        result = "TIMESTAMP"
    elif isinstance(value, datetime.date):
        result = "DATE"
    elif isinstance(value, (bytes, bytearray, memoryview)):
        result = "BLOB"
    return result


def merge_types(left: str | None, right: str | None) -> str | None:
    """Compute the narrowest DuckDB SQL type that accepts both ``left`` and ``right``."""
    if left is None:
        return right
    if right is None or left == right:
        return left
    pair = {left, right}
    if pair == {"BIGINT", "DOUBLE"}:
        return "DOUBLE"
    if pair == {"DATE", "TIMESTAMP"}:
        return "TIMESTAMP"
    return "VARCHAR"


def infer_column_types(rows: Sequence[Sequence[Any]], width: int) -> list[str | None]:
    types: list[str | None] = [None] * width
    for row in rows:
        for index in range(min(width, len(row))):
            merged = merge_types(types[index], infer_value_type(row[index]))
            types[index] = merged
    return types


def _coerce_varchar(value: Any) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value).decode("utf-8", errors="replace")
    if isinstance(value, (datetime.datetime, datetime.date)):
        return value.isoformat()
    return str(value)


def _coerce_timestamp(value: Any) -> Any:
    if isinstance(value, datetime.datetime):
        return value
    if isinstance(value, datetime.date):
        return datetime.datetime(value.year, value.month, value.day)
    return str(value)


def coerce_value(value: Any, sql_type: str) -> Any:
    """Convert one cell value to match ``sql_type`` for ``unnest($N::TYPE[])``."""
    result: Any = value
    if value is None:
        result = None
    elif sql_type == "DOUBLE":
        is_num = isinstance(value, (int, float)) and not isinstance(value, bool)
        result = float(value) if is_num else None
    elif sql_type == "TIMESTAMP":
        result = _coerce_timestamp(value)
    elif sql_type == "BLOB":
        is_bytes = isinstance(value, (bytes, bytearray, memoryview))
        result = bytes(value) if is_bytes else str(value).encode("utf-8")
    elif sql_type == "VARCHAR":
        result = _coerce_varchar(value)
    return result


class StageTable:
    """Incrementally builds a DuckDB TEMP TABLE from chunked Python rows.

    Starts with inferred narrow types on the first non-empty chunk and safely
    widens columns via ``ALTER TABLE ... ALTER COLUMN ... TYPE ...`` if a later
    chunk introduces a wider or mixed value (e.g., text in a numeric Excel
    column or dynamically typed SQLite column).
    """

    def __init__(
        self,
        con: Any,
        table_name: str,
        columns: Sequence[str],
        default_types: Sequence[str] | None = None,
    ) -> None:
        self._con = con
        self._table_name = table_name
        self._columns = list(columns)
        self._default_types = list(default_types) if default_types is not None else []
        self._types: list[str] | None = None
        self._known_types: list[str | None] = [None] * len(self._columns)
        self._created = False
        self.row_count = 0

    @property
    def columns(self) -> list[str]:
        return list(self._columns)

    def add_columns(self, extra_names: Sequence[str]) -> None:
        """Append new columns (for ragged Excel rows or multi-file schema drift)."""
        if not extra_names:
            return
        for name in extra_names:
            self._columns.append(name)
            self._known_types.append(None)
            if self._created and self._types is not None:
                self._con.execute(
                    f"ALTER TABLE {quote_ident(self._table_name)} "
                    f"ADD COLUMN {quote_ident(name)} VARCHAR"
                )
                self._types.append("VARCHAR")

    def _create_table(self, types: Sequence[str]) -> None:
        col_defs = ", ".join(
            f"{quote_ident(name)} {sql_type}"
            for name, sql_type in zip(self._columns, types, strict=True)
        )
        self._con.execute(f"CREATE TEMP TABLE {quote_ident(self._table_name)} ({col_defs})")
        self._types = list(types)
        self._created = True

    def _widen_for_chunk(self, chunk_types: Sequence[str | None]) -> None:
        assert self._types is not None
        for index, incoming in enumerate(chunk_types):
            if incoming is None:
                continue
            prior_known = self._known_types[index]
            current = self._types[index]
            # If a column had only NULLs so far, adopt the first real type unless
            # it already differs from its placeholder default cleanly.
            target = incoming if prior_known is None else merge_types(current, incoming)
            assert target is not None
            self._known_types[index] = target
            if target != current:
                self._con.execute(
                    f"ALTER TABLE {quote_ident(self._table_name)} "
                    f"ALTER COLUMN {quote_ident(self._columns[index])} TYPE {target}"
                )
                self._types[index] = target

    def add_chunk(self, rows: Sequence[Sequence[Any]]) -> None:
        if not rows or not self._columns:
            return
        width = len(self._columns)
        chunk_types = infer_column_types(rows, width)
        if not self._created:
            initial = [
                inferred or (self._default_types[i] if i < len(self._default_types) else "VARCHAR")
                for i, inferred in enumerate(chunk_types)
            ]
            self._known_types = list(chunk_types)
            self._create_table(initial)
        else:
            self._widen_for_chunk(chunk_types)
        assert self._types is not None
        columnar = [
            [
                coerce_value(row[col_i] if col_i < len(row) else None, self._types[col_i])
                for row in rows
            ]
            for col_i in range(width)
        ]
        select_expr = ", ".join(
            f"unnest(${col_i + 1}::{self._types[col_i]}[])" for col_i in range(width)
        )
        self._con.execute(
            f"INSERT INTO {quote_ident(self._table_name)} SELECT {select_expr}",
            columnar,
        )
        self.row_count += len(rows)

    def ensure_created(self) -> None:
        if self._created:
            return
        if not self._columns:
            self._columns = ["col_1"]
        fallback = [
            self._default_types[i] if i < len(self._default_types) else "VARCHAR"
            for i in range(len(self._columns))
        ]
        self._create_table(fallback)
