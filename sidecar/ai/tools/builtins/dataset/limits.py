"""Fixed bounds for the dataset tools (row 238); settings bounds live in ``config.py``."""

from __future__ import annotations

# Suffix -> reader mode. Native readers are statically linked into the DuckDB
# wheel (probe P1); ``excel`` and ``sqlite`` stream through the worker's
# stdlib OOXML and sqlite3 readers into DuckDB before lockdown, so nothing is
# ever downloaded. The suffix list is also what keeps these readers off
# ``.env``, keys and source files.
EXCEL_READER = "excel"
SQLITE_READER = "sqlite"

READER_BY_SUFFIX: dict[str, str] = {
    ".csv": "read_csv",
    ".tsv": "read_csv",
    ".parquet": "read_parquet",
    ".json": "read_json",
    ".jsonl": "read_json",
    ".ndjson": "read_json",
    ".xlsx": EXCEL_READER,
    ".xlsm": EXCEL_READER,
    ".sqlite": SQLITE_READER,
    ".sqlite3": SQLITE_READER,
    ".db": SQLITE_READER,
}

MAX_SOURCES = 16
MAX_FILES_PER_CALL = 256
# Entries one glob may look at (files and folders it matches) before it is "too broad".
MAX_GLOB_ENTRIES = 5_000
MAX_SQL_CHARS = 20_000
MAX_SELECTOR_CHARS = 255

DEFAULT_INLINE_ROWS = 50
MAX_INLINE_ROWS = 200
MAX_CELL_CHARS = 200
# The rows block stops here and reports ``truncated``; it keeps one result well
# inside a small local model's context.
MAX_INLINE_CHARS = 12_000
MAX_COLUMNS_REPORTED = 100

DEFAULT_SAMPLE_ROWS = 5
MAX_SAMPLE_ROWS = 20

# A saved result is bounded twice, both inside the worker: by rows, and by
# bytes while it is being written (a watcher interrupts the copy), so a wide
# result cannot fill the temp drive. ``.jenny/scratch`` holds 256 MB in all.
MAX_SAVED_ROWS = 1_000_000
MAX_SAVED_BYTES = 64 * 1024 * 1024
SAVE_FORMATS = ("csv", "parquet")

# DuckDB's ``memory_limit`` covers only its buffer manager; the Job Object cap
# is the real ceiling. Probe P7: 60% left 60-115 MB of headroom at a 512 MB cap.
MEMORY_LIMIT_RATIO = 0.6
MAX_THREADS = 4
# The process deadline sits this far past DuckDB's own ``max_execution_time``,
# so a slow query ends as a clean error from the worker, not a kill.
PROCESS_GRACE_SECONDS = 10

DEFAULT_TIMEOUT_SECONDS = 120
DEFAULT_MEMORY_LIMIT_MB = 2048
DEFAULT_SPILL_GB = 8
