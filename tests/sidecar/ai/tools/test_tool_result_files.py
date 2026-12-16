"""The shared tool-result spill writer: bounded per file and in how many files it keeps."""

from __future__ import annotations

import os
import re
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


def test_the_session_tag_is_the_first_twelve_hex_of_the_ids_sha256() -> None:
    # The desktop's chat-delete purge pins the same value.
    assert tool_result_files.session_spill_tag("sess-fixed-1") == "b15212029f75"
    assert tool_result_files.session_spill_tag("") == ""
    assert tool_result_files.session_spill_tag(None) == ""


def test_a_spill_for_a_chat_is_named_with_its_tag_and_still_pruned(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(tool_result_files, "MAX_SPILL_FILES", 2)
    store = GuardedWorkspaceStore(tmp_path)
    written = []
    for index in range(3):
        path = tool_result_files.spill_text(
            store, f"r{index}", prefix="web-fetch", what="result", session_id="sess-fixed-1"
        )
        assert path is not None
        assert re.fullmatch(
            r"\.jenny/tool-results/web-fetch-sb15212029f75-[0-9a-f]{16}\.txt", path
        )
        written.append(tmp_path / path)
        stamp = (index + 10) * 1_000_000_000
        os.utime(written[-1], ns=(stamp, stamp))

    assert {entry.name for entry in _spill_dir(tmp_path).iterdir()} == {
        path.name for path in written[-2:]
    }


def test_a_long_prefix_is_shortened_so_a_tagged_name_stays_prunable(tmp_path: Path) -> None:
    path = tool_result_files.spill_text(
        GuardedWorkspaceStore(tmp_path), "x", prefix="a" * 40, what="result",
        session_id="sess-fixed-1",
    )
    assert path is not None
    assert tool_result_files._SPILL_NAME_RE.fullmatch(Path(path).name)
    assert "-sb15212029f75-" in path


def test_a_bound_tag_names_a_spill_made_without_a_session_id(tmp_path: Path) -> None:
    store = GuardedWorkspaceStore(tmp_path)
    with tool_result_files.bind_spill_tag("0123456789ab"):
        path = tool_result_files.spill_text(store, "out", prefix="python", what="stdout")
    with tool_result_files.bind_spill_tag("not-a-tag"):
        bare = tool_result_files.spill_text(store, "out", prefix="python", what="stdout")

    # JB-038: python stdout spills carry the chat's tag the call was bound to.
    assert path is not None and re.search(r"python-s0123456789ab-[0-9a-f]{16}\.txt$", path)
    assert bare is not None and re.search(r"python-[0-9a-f]{16}\.txt$", bare)
