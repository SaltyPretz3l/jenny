"""The shared tool-result spill writer: bounded per file and in how many files it keeps."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from sidecar.ai.tools import tool_result_files
from sidecar.ai.tools.workspace_store import GuardedWorkspaceStore


def _spill_dir(root: Path) -> Path:
    return root / ".jenny" / "tool-results"


def test_a_spill_is_written_and_named_for_its_prefix(tmp_path: Path) -> None:
    path = tool_result_files.spill_text(
        GuardedWorkspaceStore(tmp_path), "hello", prefix="web-fetch", what="result"
    )
    assert path is not None and path.startswith(".jenny/tool-results/web-fetch-")
    assert (tmp_path / path).read_text(encoding="utf-8") == "hello"


def test_a_spill_over_the_cap_is_cut_with_a_marker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(tool_result_files, "MAX_SPILL_BYTES", 10)
    path = tool_result_files.spill_text(
        GuardedWorkspaceStore(tmp_path), "x" * 50, prefix="tool", what="result"
    )
    assert path is not None
    text = (tmp_path / path).read_text(encoding="utf-8")
    assert text.startswith("x" * 10) and "full result cut at 2 MB" in text


def test_only_the_newest_spills_are_kept(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(tool_result_files, "MAX_SPILL_FILES", 3)
    store = GuardedWorkspaceStore(tmp_path)
    spill_dir = _spill_dir(tmp_path)
    spill_dir.mkdir(parents=True)
    other = spill_dir / "job-output.txt"  # a command-output file: not ours to prune
    other.write_text("keep", encoding="utf-8")
    os.utime(other, ns=(1, 1))

    written = []
    for index in range(5):
        path = tool_result_files.spill_text(store, f"r{index}", prefix="tool", what="result")
        assert path is not None
        written.append(tmp_path / path)
        stamp = (index + 10) * 1_000_000_000
        os.utime(written[-1], ns=(stamp, stamp))

    remaining = {entry.name for entry in spill_dir.iterdir()}
    assert remaining == {other.name, *(path.name for path in written[-3:])}
