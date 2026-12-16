"""W7a-S4: edit_file gains an atomic multi-edit `edits` array; apply_patch retires.

Contract pinned red-first:
- `edits` is a list of {old_string, new_string, replace_all?} items applied
  SEQUENTIALLY to the evolving content — item N matches against the text
  produced by item N-1 — with every item validated before any byte is
  written (one atomic write, all-or-nothing),
- `edits` is mutually exclusive with top-level old_string/new_string,
- per-item validation and match failures name the failing item index and
  leave the file untouched,
- the item count is capped,
- expected_read_snapshot still guards the write,
- apply_patch is no longer a model-facing binding even when its old flag
  is set.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from sidecar.ai.error_codes import (
    CMP_TOOL_CAP_EXCEEDED,
    CMP_TOOL_EXECUTION_FAILED,
    CMP_TOOL_INVALID_PATH,
    CMP_TOOL_STALE_READ_SNAPSHOT,
)
from sidecar.ai.tools.builtins import edit_file as edit_module
from sidecar.ai.tools.builtins import filesystem as filesystem_module
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.registry import build_default_registry
from sidecar.ai.tools.workspace import WorkspaceGuard


def _guard(tmp_path: Path) -> WorkspaceGuard:
    return WorkspaceGuard(str(tmp_path))


@pytest.fixture(autouse=True)
def _reset_filesystem_config():
    filesystem_module.configure_filesystem_tools(None)
    yield
    filesystem_module.configure_filesystem_tools(None)


def _write(tmp_path: Path, name: str, content: str) -> Path:
    target = tmp_path / name
    target.write_text(content, encoding="utf-8")
    return target


def test_edits_array_applies_multiple_edits_atomically(tmp_path: Path) -> None:
    _write(tmp_path, "config.txt", "alpha = 1\nbeta = 2\ngamma = 3\n")

    result = edit_module.edit_file_tool(
        {
            "file_path": "config.txt",
            "edits": [
                {"old_string": "alpha = 1", "new_string": "alpha = 10"},
                {"old_string": "gamma = 3", "new_string": "gamma = 30"},
            ],
        },
        _guard(tmp_path),
    )

    assert result.success is True
    assert (tmp_path / "config.txt").read_text(encoding="utf-8") == (
        "alpha = 10\nbeta = 2\ngamma = 30\n"
    )
    assert result.metadata.get("edits_applied") == 2


def test_edits_apply_sequentially_to_evolving_content(tmp_path: Path) -> None:
    _write(tmp_path, "seq.txt", "start\n")

    result = edit_module.edit_file_tool(
        {
            "file_path": "seq.txt",
            "edits": [
                {"old_string": "start", "new_string": "middle"},
                # Matches only the text PRODUCED by the first edit.
                {"old_string": "middle", "new_string": "finish"},
            ],
        },
        _guard(tmp_path),
    )

    assert result.success is True
    assert (tmp_path / "seq.txt").read_text(encoding="utf-8") == "finish\n"


def test_edits_are_mutually_exclusive_with_top_level_pair(tmp_path: Path) -> None:
    _write(tmp_path, "both.txt", "content\n")

    with pytest.raises(ToolExecutionFailure) as excinfo:
        edit_module.edit_file_tool(
            {
                "file_path": "both.txt",
                "old_string": "content",
                "new_string": "other",
                "edits": [{"old_string": "content", "new_string": "other"}],
            },
            _guard(tmp_path),
        )

    assert excinfo.value.code == CMP_TOOL_INVALID_PATH


def test_failed_later_edit_leaves_file_untouched(tmp_path: Path) -> None:
    original = "alpha = 1\nbeta = 2\n"
    _write(tmp_path, "atomic.txt", original)

    result = edit_module.edit_file_tool(
        {
            "file_path": "atomic.txt",
            "edits": [
                {"old_string": "alpha = 1", "new_string": "alpha = 10"},
                {"old_string": "does-not-exist", "new_string": "nope"},
            ],
        },
        _guard(tmp_path),
    )

    assert result.success is False
    assert result.error_code == CMP_TOOL_EXECUTION_FAILED
    # The failure names the failing item so the model can repair just that one.
    assert "2" in result.output or "index 1" in result.output
    assert (tmp_path / "atomic.txt").read_text(encoding="utf-8") == original


def test_per_item_replace_all(tmp_path: Path) -> None:
    _write(tmp_path, "repeat.txt", "x xx x xx x\n")

    result = edit_module.edit_file_tool(
        {
            "file_path": "repeat.txt",
            "edits": [
                {"old_string": "xx", "new_string": "y", "replace_all": True},
            ],
        },
        _guard(tmp_path),
    )

    assert result.success is True
    assert (tmp_path / "repeat.txt").read_text(encoding="utf-8") == "x y x y x\n"


def test_item_validation_names_the_bad_index(tmp_path: Path) -> None:
    _write(tmp_path, "valid.txt", "content\n")

    with pytest.raises(ToolExecutionFailure) as excinfo:
        edit_module.edit_file_tool(
            {
                "file_path": "valid.txt",
                "edits": [
                    {"old_string": "content", "new_string": "other"},
                    {"old_string": "", "new_string": "bad"},
                ],
            },
            _guard(tmp_path),
        )

    assert excinfo.value.code == CMP_TOOL_INVALID_PATH
    assert "2" in str(excinfo.value.message) or "index 1" in str(excinfo.value.message)


def test_edits_item_count_is_capped(tmp_path: Path) -> None:
    _write(tmp_path, "cap.txt", "line\n")
    too_many = [
        {"old_string": f"missing-{index}", "new_string": "x"} for index in range(21)
    ]

    with pytest.raises(ToolExecutionFailure) as excinfo:
        edit_module.edit_file_tool(
            {"file_path": "cap.txt", "edits": too_many},
            _guard(tmp_path),
        )

    assert excinfo.value.code == CMP_TOOL_CAP_EXCEEDED


def test_edits_honor_stale_read_snapshot(tmp_path: Path) -> None:
    target = _write(tmp_path, "snap.txt", "content\n")
    read = filesystem_module.read_file_tool({"path": "snap.txt"}, _guard(tmp_path))
    snapshot = read.metadata.get("read_snapshot")
    assert isinstance(snapshot, dict)
    # Invalidate: the file changes after the read.
    target.write_text("changed underneath\n", encoding="utf-8")
    stale = dict(snapshot)
    stale["sha256"] = "0" * 64

    result = edit_module.edit_file_tool(
        {
            "file_path": "snap.txt",
            "expected_read_snapshot": stale,
            "edits": [{"old_string": "changed underneath", "new_string": "other"}],
        },
        _guard(tmp_path),
    )

    assert result.success is False
    assert result.error_code == CMP_TOOL_STALE_READ_SNAPSHOT
    assert (tmp_path / "snap.txt").read_text(encoding="utf-8") == "changed underneath\n"


def test_noop_item_in_batch_is_skipped_and_reported(tmp_path: Path) -> None:
    # A real batch once failed whole because one item restated its old text
    # unchanged; the other items are still the model's intended change.
    _write(tmp_path, "page.js", "a = 1\nb = 2\nc = 3\n")

    result = edit_module.edit_file_tool(
        {
            "file_path": "page.js",
            "edits": [
                {"old_string": "a = 1", "new_string": "a = 10"},
                {"old_string": "b = 2", "new_string": "b = 2"},
                {"old_string": "c = 3", "new_string": "c = 30"},
            ],
        },
        _guard(tmp_path),
    )

    assert result.success is True
    assert (tmp_path / "page.js").read_text(encoding="utf-8") == "a = 10\nb = 2\nc = 30\n"
    assert "Edit 2 made no change and was skipped." in result.output
    assert result.metadata.get("edits_applied") == 2
    assert result.metadata.get("edits_skipped") == [2]


def test_noop_item_in_batch_must_still_match(tmp_path: Path) -> None:
    _write(tmp_path, "page.js", "a = 1\n")

    result = edit_module.edit_file_tool(
        {
            "file_path": "page.js",
            "edits": [
                {"old_string": "a = 1", "new_string": "a = 10"},
                {"old_string": "missing", "new_string": "missing"},
            ],
        },
        _guard(tmp_path),
    )

    assert result.success is False
    assert result.error_code == CMP_TOOL_EXECUTION_FAILED
    assert result.output.startswith("Edit 2: ")
    assert (tmp_path / "page.js").read_text(encoding="utf-8") == "a = 1\n"


def test_batch_of_only_noop_items_fails(tmp_path: Path) -> None:
    _write(tmp_path, "page.js", "a = 1\nb = 2\n")

    result = edit_module.edit_file_tool(
        {
            "file_path": "page.js",
            "edits": [
                {"old_string": "a = 1", "new_string": "a = 1"},
                {"old_string": "b = 2", "new_string": "b = 2"},
            ],
        },
        _guard(tmp_path),
    )

    assert result.success is False
    assert result.error_code == CMP_TOOL_EXECUTION_FAILED
    assert "identical" in result.output.lower()
    assert (tmp_path / "page.js").read_text(encoding="utf-8") == "a = 1\nb = 2\n"


def test_net_zero_batch_writes_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = _write(tmp_path, "page.js", "alpha = 1\n")
    before = target.stat()

    def _must_not_run(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("a net-zero batch must not checkpoint, journal or write")

    monkeypatch.setattr(edit_module, "_prepare_edit_recovery", _must_not_run)
    monkeypatch.setattr(edit_module, "write_edit_bytes_after_read", _must_not_run)
    result = edit_module.edit_file_tool(
        {
            "file_path": "page.js",
            "edits": [
                {"old_string": "alpha", "new_string": "X"},
                {"old_string": "X", "new_string": "alpha"},
            ],
        },
        _guard(tmp_path),
    )

    assert result.success is True, result.output
    assert result.output.startswith("No changes written to page.js")
    assert result.metadata["changed"] is False
    assert result.metadata["bytes_written"] == 0
    assert target.read_text(encoding="utf-8") == "alpha = 1\n"
    assert target.stat().st_mtime_ns == before.st_mtime_ns
    assert not list((tmp_path / ".jenny" / "backups").glob("*@v*.bak"))


def test_batch_reports_every_failing_item_at_once(tmp_path: Path) -> None:
    original = "a = 1\nb = 2\nc = 3\n"
    _write(tmp_path, "many.txt", original)

    result = edit_module.edit_file_tool(
        {
            "file_path": "many.txt",
            "edits": [
                {"old_string": "a = 1", "new_string": "a = 10"},
                {"old_string": "missing-one", "new_string": "x"},
                {"old_string": "c = 3", "new_string": "c = 30"},
                {"old_string": "missing-two", "new_string": "y"},
            ],
        },
        _guard(tmp_path),
    )

    assert result.success is False
    assert result.error_code == CMP_TOOL_EXECUTION_FAILED
    assert result.output.startswith(
        "Nothing was written: many.txt is unchanged. 2 of 4 edits failed, so none of the 4 were applied"
    )
    assert "resend the whole batch" in result.output
    assert "Edit 2: " in result.output
    assert "Edit 4: " in result.output
    assert "Edit 1: " not in result.output
    assert "Edit 3: " not in result.output
    assert result.metadata.get("failed_edits") == [2, 4]
    assert result.metadata.get("path") == "many.txt"
    assert (tmp_path / "many.txt").read_text(encoding="utf-8") == original


def test_batch_failure_after_successful_earlier_item_is_still_reported(tmp_path: Path) -> None:
    original = "alpha\nbeta\n"
    _write(tmp_path, "later.txt", original)

    result = edit_module.edit_file_tool(
        {
            "file_path": "later.txt",
            "edits": [
                {"old_string": "alpha", "new_string": "ALPHA"},
                {"old_string": "gamma", "new_string": "x"},
                # Sequential: matches text produced by item 1, so it still succeeds.
                {"old_string": "ALPHA", "new_string": "Alpha"},
                {"old_string": "beta", "new_string": "BETA"},
                # Content is now "Alpha\nBETA\n": "A" matches twice.
                {"old_string": "A", "new_string": "q"},
            ],
        },
        _guard(tmp_path),
    )

    assert result.success is False
    assert result.output.startswith("Nothing was written: later.txt is unchanged. 2 of 5 edits failed")
    assert "Edit 2: " in result.output
    assert "Edit 5: Found" in result.output
    assert result.metadata.get("failed_edits") == [2, 5]
    assert (tmp_path / "later.txt").read_text(encoding="utf-8") == original


def test_batch_with_one_failure_keeps_single_item_wording(tmp_path: Path) -> None:
    _write(tmp_path, "one.txt", "a = 1\n")

    result = edit_module.edit_file_tool(
        {
            "file_path": "one.txt",
            "edits": [
                {"old_string": "a = 1", "new_string": "a = 2"},
                {"old_string": "nope", "new_string": "x"},
            ],
        },
        _guard(tmp_path),
    )

    assert result.success is False
    assert result.output.startswith("Edit 2: ")
    assert result.metadata.get("failed_edits") == [2]
    assert (tmp_path / "one.txt").read_text(encoding="utf-8") == "a = 1\n"


def test_batch_failures_use_cap_code_only_when_every_failure_is_a_cap_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write(tmp_path, "cap.txt", "aa\nbb\n")
    monkeypatch.setattr(edit_module, "current_max_edit_file_bytes", lambda: 8)
    big = "z" * 50

    capped = edit_module.edit_file_tool(
        {
            "file_path": "cap.txt",
            "edits": [
                {"old_string": "aa", "new_string": big},
                {"old_string": "bb", "new_string": big},
            ],
        },
        _guard(tmp_path),
    )
    mixed = edit_module.edit_file_tool(
        {
            "file_path": "cap.txt",
            "edits": [
                {"old_string": "aa", "new_string": big},
                {"old_string": "missing", "new_string": "x"},
            ],
        },
        _guard(tmp_path),
    )

    assert capped.error_code == CMP_TOOL_CAP_EXCEEDED
    assert capped.metadata.get("failed_edits") == [1, 2]
    assert mixed.error_code == CMP_TOOL_EXECUTION_FAILED
    assert mixed.metadata.get("failed_edits") == [1, 2]
    assert (tmp_path / "cap.txt").read_text(encoding="utf-8") == "aa\nbb\n"


def test_apply_patch_is_no_longer_a_model_facing_binding() -> None:
    registry = build_default_registry(config={"tools_apply_patch_enabled": True})
    assert "apply_patch" not in registry
    assert "edit_file" in registry


# --- JB-003: a failed edit of a credential file says nothing about its text ---


def _edit_env(tmp_path: Path, arguments: dict[str, object]) -> tuple[bool, str, str, dict]:
    result = edit_module.edit_file_tool({"file_path": ".env", **arguments}, _guard(tmp_path))
    return result.success, result.output, result.error_code, result.metadata


def test_a_restatement_on_a_credential_file_answers_alike_whether_or_not_the_text_is_there(
    tmp_path: Path,
) -> None:
    _write(tmp_path, ".env", "API_KEY=abc\n")
    there = _edit_env(tmp_path, {"edits": [{"old_string": "API_KEY=abc", "new_string": "API_KEY=abc"}]})
    absent = _edit_env(tmp_path, {"edits": [{"old_string": "API_KEY=zzz", "new_string": "API_KEY=zzz"}]})
    assert there == absent
    assert there[0] is False
    assert "sensitive_path" in there[1]
    assert (tmp_path / ".env").read_text(encoding="utf-8") == "API_KEY=abc\n"


@pytest.mark.parametrize("batch", [False, True])
def test_not_found_and_several_matches_read_the_same_on_a_credential_file(
    tmp_path: Path, batch: bool
) -> None:
    _write(tmp_path, ".env", "A=1\nA=1\n")

    def edit(old: str) -> dict[str, object]:
        pair = {"old_string": old, "new_string": "B=2"}
        return {"edits": [pair]} if batch else pair

    several = _edit_env(tmp_path, edit("A=1"))
    missing = _edit_env(tmp_path, edit("Q=9"))
    assert several == missing
    assert several[0] is False
    assert several[3] == {"path": ".env"}
    assert "Found" not in several[1] and "not found" not in several[1].lower()
    assert (tmp_path / ".env").read_text(encoding="utf-8") == "A=1\nA=1\n"


def test_an_ordinary_file_keeps_the_detailed_match_failure(tmp_path: Path) -> None:
    _write(tmp_path, "notes.txt", "A=1\nA=1\n")
    result = edit_module.edit_file_tool(
        {"file_path": "notes.txt", "old_string": "A=1", "new_string": "B=2"}, _guard(tmp_path)
    )
    assert result.success is False
    assert "Found 2 matches" in result.output


# --- JB-022: a matching guess on a credential file still answers like a miss ---


def test_a_batch_that_cancels_out_on_a_credential_file_reads_like_a_miss(tmp_path: Path) -> None:
    _write(tmp_path, ".env", "AKIA=1\n")
    cancel = _edit_env(tmp_path, {"edits": [
        {"old_string": "AKIA", "new_string": "\u0001Z"},
        {"old_string": "\u0001Z", "new_string": "AKIA"},
    ]})
    miss = _edit_env(tmp_path, {"edits": [
        {"old_string": "QQQQ", "new_string": "\u0001Z"},
        {"old_string": "\u0001Z", "new_string": "QQQQ"},
    ]})
    assert cancel == miss
    assert cancel[0] is False
    assert (tmp_path / ".env").read_text(encoding="utf-8") == "AKIA=1\n"


def test_the_byte_limit_on_a_credential_file_reads_like_a_miss(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write(tmp_path, ".env", "A=1\n")
    monkeypatch.setattr(edit_module, "current_max_edit_file_bytes", lambda: 10)
    # Six characters fit the character projection; eleven bytes do not fit the encoder.
    over = _edit_env(tmp_path, {"old_string": "A=1", "new_string": "é" * 5})
    miss = _edit_env(tmp_path, {"old_string": "Q=9", "new_string": "é" * 5})
    assert over == miss
    assert over[0] is False


@pytest.mark.parametrize("field", ["old_string", "new_string"])
def test_unencodable_text_is_refused_before_the_file_is_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, field: str
) -> None:
    _write(tmp_path, ".env", "A=1\n")
    def _must_not_read(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("unencodable text must be refused before the file is read")

    monkeypatch.setattr(edit_module, "_edit_locked", _must_not_read)
    for batch in (False, True):
        pair = {"old_string": "A=1", "new_string": "B=2", field: "A=1\ud800"}
        success, output, _code, metadata = _edit_env(tmp_path, {"edits": [pair]} if batch else pair)
        assert success is False
        assert "invalid Unicode text" in output
        assert metadata == {"path": ".env"}
