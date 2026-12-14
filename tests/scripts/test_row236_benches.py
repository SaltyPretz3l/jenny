"""Row 236 W0: each sidecar benchmark runs headless at small scale and prints its metrics."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
BENCH_DIR = REPO_ROOT / "scripts" / "observe" / "row236"
SHAPE_KEYS = {"metric", "unit", "runs", "median", "min", "max", "spread_pct"}
UNITS = {"ms", "count", "bytes"}

EXPECTED_METRICS = {
    "bench_vector_search.py": {
        f"{prefix}_{suffix}": unit
        for prefix in (
            "knowledge_search_10k",
            "knowledge_search_20k",
            "conversations_search_10k",
        )
        for suffix, unit in (("cold_ms", "ms"), ("warm_ms", "ms"), ("peak_bytes", "bytes"))
    },
    "bench_edit_file.py": {
        "edit_file_10_calls_ms": "ms",
        "edit_file_backup_bytes_on_disk": "bytes",
        "edit_file_backup_file_count": "count",
    },
    "bench_mcp_initialize.py": {"mcp_initialize_ms": "ms", "mcp_tools_list_ms": "ms"},
    "bench_pipe_throughput.py": {
        "live_tail_on_chunk_total_ms": "ms",
        "live_tail_mb_per_s": "count",
        "test_progress_on_chunk_total_ms": "ms",
    },
}


def _run_small(script: str, out: Path) -> list[dict]:
    completed = subprocess.run(
        [
            sys.executable,
            str(BENCH_DIR / script),
            "--runs",
            "1",
            "--scale",
            "small",
            "--json",
            str(out),
        ],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr[-2000:]
    printed = [json.loads(line) for line in completed.stdout.splitlines() if line.strip()]
    assert printed == json.loads(out.read_text(encoding="utf-8"))
    return printed


@pytest.mark.parametrize("script", sorted(EXPECTED_METRICS))
def test_bench_prints_one_well_formed_json_object_per_metric(script: str, tmp_path: Path) -> None:
    results = _run_small(script, tmp_path / "out.json")

    assert EXPECTED_METRICS[script].items() <= {e["metric"]: e["unit"] for e in results}.items()
    for entry in results:
        assert SHAPE_KEYS <= set(entry)
        assert entry["unit"] in UNITS
        assert len(entry["runs"]) == 1
        assert entry["min"] <= entry["median"] <= entry["max"]
        assert entry["median"] > 0
        assert entry["spread_pct"] == 0
