from __future__ import annotations

import sys
from pathlib import Path

import pytest

from sidecar.ai.error_codes import (
    CMP_TOOL_INVALID_PATH,
    CMP_TOOL_IO_FAILED,
    CMP_TOOL_OUTSIDE_WORKSPACE,
)
from sidecar.ai.tools.builtins import grep_search as grep_module
from sidecar.ai.tools.builtins import grep_search_client, grep_search_file
from sidecar.ai.tools.builtins.grep_search_worker import ScanOutcome
from sidecar.ai.tools.builtins.regex_safety import looks_like_catastrophic_regex
from sidecar.ai.tools.catalog import manifest_descriptors
from sidecar.ai.tools.contracts import ToolExecutionFailure, validate_tool_arguments
from sidecar.ai.tools.workspace import WorkspaceGuard
from tests.sidecar._platform_skips import make_dir_link


def _guard(tmp_path: Path) -> WorkspaceGuard:
    return WorkspaceGuard(str(tmp_path))


@pytest.fixture(autouse=True)
def _reset_grep_config() -> None:
    grep_module.configure_grep_search(None)
    yield
    grep_module.configure_grep_search(None)


def test_grep_search_finds_basic_matches(tmp_path: Path) -> None:
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "app.py").write_text("needle = 1\nother = 2\n", encoding="utf-8")

    result = grep_module.grep_search_tool({"pattern": "needle"}, _guard(tmp_path))

    assert result.success is True
    assert result.metadata["match_count"] == 1
    assert result.metadata["returned_match_count"] == 1
    assert result.metadata["total_match_count"] == 1
    assert result.metadata["file_count"] == 1
    assert "src/app.py\n1:needle = 1" in result.output


@pytest.mark.parametrize("context_lines", [0, 1])
def test_grep_worker_rejects_parent_swap_before_open(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, context_lines: int,
) -> None:
    root = tmp_path / "workspace"
    sub = root / "sub"
    sub.mkdir(parents=True)
    target = sub / "file.txt"
    target.write_text("inside\n", encoding="utf-8")
    resolved = _guard(root).resolve_read_path("sub/file.txt")
    outside = tmp_path / "outside"
    outside.mkdir()
    marker = "outside-grep-marker"
    (outside / "file.txt").write_text(marker + "\n", encoding="utf-8")
    original_open = grep_search_file.open_regular_file
    opened_paths: list[Path] = []

    def swap_before_open(path: Path, *args, **kwargs):
        assert path == resolved
        assert path.resolve() == target
        opened_paths.append(path)
        target.unlink()
        sub.rmdir()
        make_dir_link(sub, outside)
        return original_open(path, *args, **kwargs)

    monkeypatch.setattr(grep_search_file, "open_regular_file", swap_before_open)
    response = grep_module._run_worker_request({
        "path": str(resolved), "pattern": marker, "workspace_root": str(root),
        "context_lines": context_lines, "max_output_matches": 10, "max_output_bytes": 1000,
    })
    assert opened_paths == [resolved]
    assert marker not in str(response)
    assert response["status"] == "error"
    assert response["error_code"] == CMP_TOOL_OUTSIDE_WORKSPACE
    assert response["message"] == "resolved path escapes tools workspace root"
    assert response["retryable"] is False
    with pytest.raises(ToolExecutionFailure) as excinfo:
        grep_search_client._response_to_search_result(response)
    assert excinfo.value.code == CMP_TOOL_OUTSIDE_WORKSPACE


def test_grep_search_exposes_audited_bound_contract() -> None:
    assert grep_module.MAX_RESULTS == 500
    assert grep_module.MAX_OUTPUT_BYTES == 20_000
    assert grep_module.REGEX_SEARCH_TIMEOUT_SECONDS == 5.0
    assert grep_search_client.REGEX_WORKER_STARTUP_TIMEOUT_SECONDS == 15.0
    assert grep_module.MAX_TOTAL_RUNTIME_SECONDS == 30.0
    assert grep_module.LARGE_FILE_HINT == (
        "Use paginated read_file with offset/limit to inspect large files."
    )


def test_grep_search_honors_include_glob(tmp_path: Path) -> None:
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "app.py").write_text("needle\n", encoding="utf-8")
    (tmp_path / "src" / "notes.txt").write_text("needle\n", encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": "needle", "include_glob": "*.py"},
        _guard(tmp_path),
    )

    assert "src/app.py\n1:needle" in result.output
    assert "notes.txt" not in result.output


def test_grep_search_include_glob_expands_brace_alternatives(tmp_path: Path) -> None:
    for name in ("app.js", "theme.css", "page.html", "notes.txt"):
        (tmp_path / name).write_text("needle\n", encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": "needle", "include_glob": "*.{js,css,html}"},
        _guard(tmp_path),
    )

    assert result.metadata["file_count"] == 3
    assert "app.js\n1:needle" in result.output
    assert "theme.css\n1:needle" in result.output
    assert "page.html\n1:needle" in result.output
    assert "notes.txt" not in result.output


def test_grep_search_leading_double_star_matches_root_and_nested_files(tmp_path: Path) -> None:
    (tmp_path / "nested").mkdir()
    (tmp_path / "root.json").write_text("needle\n", encoding="utf-8")
    (tmp_path / "nested" / "child.json").write_text("needle\n", encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": "needle", "include_glob": "**/*.json"},
        _guard(tmp_path),
    )

    assert "root.json\n1:needle" in result.output
    assert "nested/child.json\n1:needle" in result.output


def test_grep_search_supports_case_insensitive_matching(tmp_path: Path) -> None:
    (tmp_path / "app.txt").write_text("Needle\n", encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": "needle", "ignore_case": True},
        _guard(tmp_path),
    )

    assert "app.txt\n1:Needle" in result.output


def test_grep_search_includes_context_lines(tmp_path: Path) -> None:
    (tmp_path / "app.txt").write_text("zero\none\nneedle\ntwo\nthree\n", encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": "needle", "context_lines": 1},
        _guard(tmp_path),
    )

    assert "app.txt\n2-one" in result.output
    assert "\n3:needle" in result.output
    assert "\n4-two" in result.output


def _grep_schema() -> dict[str, object]:
    return next(d for d in manifest_descriptors() if d.name == "grep_search").input_schema


def test_grep_search_clamps_over_limit_context_lines_and_says_so(tmp_path: Path) -> None:
    lines = [f"filler{i}" for i in range(1, 26)] + ["needle"] + [f"after{i}" for i in range(1, 26)]
    (tmp_path / "app.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")

    # The model-facing schema check runs first, exactly as in a live tool call.
    arguments = validate_tool_arguments(
        tool_name="grep_search",
        arguments={"pattern": "needle", "context_lines": 30},
        input_schema=_grep_schema(),
    )
    result = grep_module.grep_search_tool(arguments, _guard(tmp_path))

    assert result.success is True
    assert "\n26:needle" in result.output
    assert "\n16-filler16" in result.output
    assert "\n15-filler15" not in result.output
    assert "\n36-after10" in result.output
    assert "\n37-after11" not in result.output
    assert "context_lines clamped to 10 (maximum)." in result.output
    assert result.output.count("clamped") == 1


def test_grep_search_context_lines_within_limit_adds_no_clamp_note(tmp_path: Path) -> None:
    (tmp_path / "app.txt").write_text("one\nneedle\ntwo\n", encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": "needle", "context_lines": 10}, _guard(tmp_path)
    )

    assert "clamped" not in result.output


@pytest.mark.parametrize("bad", [-1, 1.5, "many"])
def test_grep_search_schema_still_rejects_negative_and_non_integer_context_lines(
    bad: object,
) -> None:
    with pytest.raises(ToolExecutionFailure):
        validate_tool_arguments(
            tool_name="grep_search",
            arguments={"pattern": "needle", "context_lines": bad},
            input_schema=_grep_schema(),
        )


def test_grep_search_skips_binary_files(tmp_path: Path) -> None:
    (tmp_path / "binary.dat").write_bytes(b"\x00\x01\x02needle")

    result = grep_module.grep_search_tool({"pattern": "needle"}, _guard(tmp_path))

    assert result.success is True
    assert result.metadata["skipped_binary_files"] == 1
    assert "No matches found" in result.output


def test_grep_search_skips_large_files(tmp_path: Path) -> None:
    grep_module.configure_grep_search({"tools_max_search_file_bytes": 1024})
    (tmp_path / "large.txt").write_text("needle\n" * 300, encoding="utf-8")

    result = grep_module.grep_search_tool({"pattern": "needle"}, _guard(tmp_path))

    assert result.success is False
    assert result.error_code == CMP_TOOL_IO_FAILED
    assert result.metadata["skipped_large_files"] == 1
    assert "offset/limit" in result.output


def test_grep_search_mixed_binary_and_large_files_reports_no_searchable_candidates(
    tmp_path: Path,
) -> None:
    grep_module.configure_grep_search({"tools_max_search_file_bytes": 1024})
    (tmp_path / "binary.dat").write_bytes(b"\x00needle")
    (tmp_path / "large.txt").write_text("needle\n" * 300, encoding="utf-8")

    result = grep_module.grep_search_tool({"pattern": "needle"}, _guard(tmp_path))

    assert result.success is False
    assert result.error_code == CMP_TOOL_IO_FAILED
    assert result.metadata["candidate_files"] == 0
    assert result.metadata["skipped_binary_files"] == 1
    assert result.metadata["skipped_large_files"] == 1


def test_grep_search_truncates_long_lines(tmp_path: Path) -> None:
    long_line = "needle " + ("x" * 800) + "\n"
    (tmp_path / "app.txt").write_text(long_line, encoding="utf-8")

    result = grep_module.grep_search_tool({"pattern": "needle"}, _guard(tmp_path))

    assert result.success is True
    assert result.metadata["truncated_by_line_length"] is True
    assert "[truncated]" in result.output


def _window_text(output_line: str, prefix: str) -> str:
    assert output_line.startswith(prefix)
    body = output_line[len(prefix) :]
    assert body.endswith(" [truncated]")
    return body[: -len(" [truncated]")]


def test_grep_search_long_line_shows_window_around_deep_match(tmp_path: Path) -> None:
    line = ("x" * 3000) + "needle" + ("y" * 3000)
    (tmp_path / "app.txt").write_text(line + "\n", encoding="utf-8")

    result = grep_module.grep_search_tool({"pattern": "needle"}, _guard(tmp_path))

    assert result.success is True
    assert result.metadata["truncated_by_line_length"] is True
    output_line = next(row for row in result.output.splitlines() if row.startswith("1:"))
    start = 3000 - grep_search_file.MAX_RENDERED_LINE_CHARS // 3
    window = _window_text(output_line, f"1:[col {start + 1}] ...")
    assert "needle" in window
    assert len(window) <= grep_search_file.MAX_RENDERED_LINE_CHARS
    assert window in line
    assert line[start : start + len(window)] == window
    assert "were trimmed to a window around the first match" in result.output


def test_grep_search_context_line_keeps_head_clip_and_match_gets_window(tmp_path: Path) -> None:
    context_line = "head-marker " + ("c" * 900)
    match_line = ("m" * 2000) + "needle" + ("n" * 2000)
    (tmp_path / "app.txt").write_text(f"{context_line}\n{match_line}\n", encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": "needle", "context_lines": 1}, _guard(tmp_path)
    )

    assert result.success is True
    rows = result.output.splitlines()
    context_row = next(row for row in rows if row.startswith("1-"))
    match_row = next(row for row in rows if row.startswith("2:"))
    assert context_row == "1-" + context_line[:500] + " [truncated]"
    assert "[col " not in context_row
    start = 2000 - 500 // 3
    window = _window_text(match_row, f"2:[col {start + 1}] ...")
    assert "needle" in window
    assert match_line[start : start + 500] == window


def test_line_window_helper_positions() -> None:
    limit = grep_search_file.MAX_RENDERED_LINE_CHARS
    content = "a" * 3000

    assert grep_search_file._line_window(content, 0) == (0, limit)
    assert grep_search_file._line_window(content, 100) == (0, limit)
    assert grep_search_file._line_window(content, 1500) == (
        1500 - limit // 3,
        1500 - limit // 3 + limit,
    )
    end_start, end_end = grep_search_file._line_window(content, 2990)
    assert end_end == 3000
    assert end_end - end_start == limit
    assert grep_search_file._line_window("short line", 3) == (0, len("short line"))


def test_render_search_line_short_line_has_no_markers() -> None:
    rendered, truncated = grep_search_file._render_search_line("a.txt", 4, "hello needle\r\n", 6)

    assert rendered == "a.txt:4:hello needle"
    assert truncated is False


def test_grep_search_reports_output_byte_truncation_and_total_matches(tmp_path: Path) -> None:
    lines = "".join(f"needle {index} " + ("x" * 450) + "\n" for index in range(80))
    (tmp_path / "app.txt").write_text(lines, encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": "needle", "max_results": 80}, _guard(tmp_path)
    )

    assert result.success is True
    assert result.metadata["truncated_by_bytes"] is True
    assert result.metadata["returned_match_count"] < result.metadata["total_match_count"]
    assert result.metadata["match_count"] == result.metadata["total_match_count"]
    assert "Output truncated" in result.output


def test_grep_search_reports_truncation(tmp_path: Path) -> None:
    lines = "\n".join(f"needle {index}" for index in range(5)) + "\n"
    (tmp_path / "app.txt").write_text(lines, encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": "needle", "max_results": 2},
        _guard(tmp_path),
    )

    assert result.metadata["match_count"] == 5
    assert result.metadata["returned_match_count"] == 2
    assert result.metadata["total_match_count"] == 5
    assert result.metadata["truncated"] is True
    assert "Displayed 2 of 5 matches." in result.output


def test_bounded_int_preserves_explicit_zero_for_positive_default() -> None:
    assert grep_module._bounded_int(0, default=grep_module.DEFAULT_MAX_RESULTS, maximum=500) == 0


def test_grep_search_does_not_treat_string_false_as_ignore_case(tmp_path: Path) -> None:
    (tmp_path / "app.txt").write_text("Needle\n", encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": "needle", "ignore_case": "false"},
        _guard(tmp_path),
    )

    assert result.success is True
    assert result.metadata["match_count"] == 0
    assert "No matches found" in result.output


def test_grep_search_rejects_unsafe_path(tmp_path: Path) -> None:
    outside = tmp_path.parent / "grep_outside"
    outside.mkdir(exist_ok=True)

    with pytest.raises(ToolExecutionFailure) as exc_info:
        grep_module.grep_search_tool({"pattern": "needle", "path": str(outside)}, _guard(tmp_path))
    # Row 252: an absolute path outside the project gets the plain outside-the-project refusal.
    assert exc_info.value.code == "CMP-TOOL-0054"

    # A relative path that climbs out keeps the workspace refusal.
    with pytest.raises(ToolExecutionFailure) as exc_info:
        grep_module.grep_search_tool({"pattern": "needle", "path": "../grep_outside"}, _guard(tmp_path))
    assert exc_info.value.code == CMP_TOOL_OUTSIDE_WORKSPACE


def _every_file_times_out(_worker, paths, _compiled, **_kwargs):
    for _ in paths:
        yield ScanOutcome("timeout")


def test_grep_search_returns_timeout_message_when_all_candidates_time_out(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    target = tmp_path / "app.txt"
    target.write_text("needle\n", encoding="utf-8")

    monkeypatch.setattr(grep_module, "_scan_text_batches", _every_file_times_out)

    result = grep_module.grep_search_tool({"pattern": "needle"}, _guard(tmp_path))

    assert result.success is False
    assert result.error_code == "CMP-TOOL-0008"
    assert result.metadata["timed_out_files"] == 1
    assert "timed out" in result.output.lower()


def test_grep_search_rejects_obvious_catastrophic_regex(tmp_path: Path) -> None:
    (tmp_path / "app.txt").write_text("aaaaaaaaaaaaaaaa!\n", encoding="utf-8")

    with pytest.raises(ToolExecutionFailure) as exc_info:
        grep_module.grep_search_tool({"pattern": "(a+)+$"}, _guard(tmp_path))

    assert exc_info.value.code == CMP_TOOL_INVALID_PATH
    assert "catastrophic" in exc_info.value.message.lower()


def test_grep_search_aborts_after_timeout_cap(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for index in range(5):
        (tmp_path / f"file_{index}.txt").write_text("needle\n", encoding="utf-8")

    monkeypatch.setattr(grep_module, "_scan_text_batches", _every_file_times_out)

    result = grep_module.grep_search_tool({"pattern": "needle"}, _guard(tmp_path))

    assert result.success is False
    assert result.error_code == "CMP-TOOL-0008"
    assert result.metadata["timed_out_files"] == 3
    assert result.metadata["aborted_by_timeout_cap"] is True
    assert "too many files timed out" in result.output.lower()


def test_grep_search_aborts_when_total_runtime_budget_is_exhausted(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    (tmp_path / "app.txt").write_text("needle\n", encoding="utf-8")
    monkeypatch.setattr(grep_module, "MAX_TOTAL_RUNTIME_SECONDS", 0, raising=False)

    result = grep_module.grep_search_tool({"pattern": "needle"}, _guard(tmp_path))

    assert result.success is False
    assert result.error_code == "CMP-TOOL-0008"
    assert result.metadata["aborted_by_runtime_budget"] is True
    assert result.metadata["selected_files"] == 0
    assert "runtime budget" in result.output.lower()


def test_grep_search_timeout_resets_worker_state_without_leaving_process_alive(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = grep_module._RegexSearchWorker()
    worker._ensure_started()
    process = worker._process
    assert process is not None
    assert process.poll() is None
    monkeypatch.setattr(worker, "_wait_for_response", lambda _timeout: None)

    with pytest.raises(grep_search_client.FutureTimeoutError):
        worker.search(
            path=Path("example.txt"),
            compiled=grep_module.re.compile("needle"),
            workspace_root=None,
            context_lines=0,
            max_output_matches=1,
            max_output_bytes=grep_module.MAX_OUTPUT_BYTES,
            timeout_seconds=0.01,
        )

    assert worker._process is None
    assert worker._responses is None
    assert process.poll() is not None


def test_grep_search_startup_timeout_is_distinct_from_search_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(grep_search_client, "REGEX_WORKER_STARTUP_TIMEOUT_SECONDS", 0.05)
    worker = grep_module._RegexSearchWorker(
        command_factory=lambda: [
            sys.executable,
            "-c",
            "import time; time.sleep(30)",
        ]
    )

    with pytest.raises(ToolExecutionFailure, match="startup timed out"):
        worker.search(
            path=Path("example.txt"),
            compiled=grep_module.re.compile("."),
            workspace_root=None,
            context_lines=0,
            max_output_matches=1,
            max_output_bytes=grep_module.MAX_OUTPUT_BYTES,
            timeout_seconds=0.01,
        )

    assert worker._process is None
    assert worker._responses is None


def test_grep_worker_command_uses_source_entrypoint(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(grep_search_client.sys, "frozen", False, raising=False)

    assert grep_search_client._grep_worker_command() == [
        sys.executable,
        "-m",
        "sidecar",
        "--grep-search-worker",
    ]


def test_grep_worker_command_uses_packaged_entrypoint(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(grep_search_client.sys, "frozen", True, raising=False)

    assert grep_search_client._grep_worker_command() == [
        sys.executable,
        "--grep-search-worker",
    ]


def test_grep_search_dot_pattern_succeeds_after_worker_readiness(tmp_path: Path) -> None:
    (tmp_path / "diagnostic.txt").write_text("ready\n", encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": ".", "path": ".", "max_results": 5},
        _guard(tmp_path),
    )

    assert result.success is True
    assert result.metadata["match_count"] >= 1
    assert "diagnostic.txt" in result.output


# --------------------------------------------------------------------------
# looks_like_catastrophic_regex: the static PRE-FILTER shared with the monitor
# salience gate. It is deliberately over-broad and is not the real bound -- the
# subprocess timeout is (see sidecar/runtime/monitor_salience.py).
# --------------------------------------------------------------------------
@pytest.mark.parametrize(
    "pattern",
    [
        "(?:a|ab)+",     # non-capturing group: ?: must not hide the ambiguity
        "(a{2,}){3,}",   # bounded inner quantifier under an outer quantifier
        "(a+)+$",        # the classic nested-quantifier shape (already rejected)
        "(a|ab)*",       # ambiguous alternation under a star
    ],
)
def test_looks_like_catastrophic_regex_rejects(pattern: str) -> None:
    assert looks_like_catastrophic_regex(pattern) is True


@pytest.mark.parametrize(
    "pattern",
    [
        "(?:alpha|beta)+",   # disjoint alternatives: no prefix ambiguity
        "ERROR|WARN",        # top-level alternation, no group quantifier
        "(a|b)c",            # quantifier-free group
        r"(\d|\w)+x",        # single-char branches; SRE folds them into one charset
        r"(\w\d?)+x",        # genuinely exponential, and the heuristic cannot see it
    ],
)
def test_looks_like_catastrophic_regex_accepts(pattern: str) -> None:
    assert looks_like_catastrophic_regex(pattern) is False
def test_budget_exhaustion_never_claims_complete_zero_match(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "a.txt").write_text("haystack\n", encoding="utf-8")
    monkeypatch.setattr(grep_module, "_runtime_budget_exhausted", lambda _started: True)

    result = grep_module.grep_search_tool({"pattern": "needle"}, _guard(tmp_path))

    assert result.success is False
    assert result.metadata["scan_complete"] is False
    assert result.metadata["files_remaining"] is None
    assert result.metadata["narrowing_hint"]
    assert "No complete zero-match conclusion" in result.output


def test_a_stopped_scan_with_matches_says_partial_before_its_matches(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Session review 2026-12-15: 14 matches from a budget-stopped scan read as
    # complete because the only notice was the last note line.
    for index in range(3):
        (tmp_path / f"f{index}.txt").write_text("needle\n", encoding="utf-8")
    checks = iter(range(1000))
    # The walk and the scan both check the budget; it runs out partway through.
    monkeypatch.setattr(
        grep_module, "_runtime_budget_exhausted", lambda _started: next(checks) >= 2
    )

    result = grep_module.grep_search_tool({"pattern": "needle"}, _guard(tmp_path))

    assert result.success is True
    assert result.metadata["scan_complete"] is False
    assert 1 <= result.metadata["candidate_files"] < 3
    body = result.output.split("\n\n", 1)[1]
    first, second = body.splitlines()[:2]
    assert first.startswith("PARTIAL SEARCH: stopped at the 30 s runtime budget")
    assert "a missing match proves nothing" in first
    assert "include_glob" in first
    assert second.startswith("Found ")


def test_a_complete_scan_has_no_partial_line(tmp_path: Path) -> None:
    (tmp_path / "a.txt").write_text("needle\n", encoding="utf-8")

    result = grep_module.grep_search_tool({"pattern": "needle"}, _guard(tmp_path))

    assert result.metadata["scan_complete"] is True
    assert "PARTIAL SEARCH" not in result.output


# --- Row 108: matches grouped under one line per file ---------------------------


def _write_grouping_corpus(tmp_path: Path) -> None:
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "a.py").write_text("needle one\nplain\nneedle two\n", encoding="utf-8")
    (tmp_path / "src" / "b.py").write_text("x\nneedle three\n", encoding="utf-8")


def test_grep_search_groups_matches_under_one_line_per_file(tmp_path: Path) -> None:
    _write_grouping_corpus(tmp_path)

    result = grep_module.grep_search_tool({"pattern": "needle"}, _guard(tmp_path))

    assert result.output == (
        "path: . (workspace-relative)\n\n"
        "Found 3 matches in 2 files for pattern 'needle':\n"
        "src/a.py\n1:needle one\n3:needle two\n\n"
        "src/b.py\n2:needle three"
    )
    assert result.metadata["output_format"] == "grouped"


def test_grep_search_grouped_context_blocks_are_split_by_a_dash_line(tmp_path: Path) -> None:
    lines = ["needle a", "after a", "gap", "gap", "before b", "needle b", "after b"]
    (tmp_path / "a.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    (tmp_path / "b.txt").write_text("needle c\n", encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": "needle", "context_lines": 1}, _guard(tmp_path)
    )

    body = result.output.split("for pattern 'needle':\n", 1)[1]
    assert body == (
        "a.txt\n1:needle a\n2-after a\n--\n5-before b\n6:needle b\n7-after b\n\n"
        "b.txt\n1:needle c"
    )


def test_grep_search_grouped_output_names_the_files_it_cut(tmp_path: Path) -> None:
    (tmp_path / "a.txt").write_text("needle\n" * 5, encoding="utf-8")
    (tmp_path / "b.txt").write_text("needle\n", encoding="utf-8")
    (tmp_path / "c.txt").write_text("needle\n" * 4, encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": "needle", "max_results": 3}, _guard(tmp_path)
    )

    assert "a.txt (3 of 5 matches)\n1:needle\n2:needle\n3:needle\n" in result.output
    assert "Displayed 3 of 10 matches." in result.output
    # Most matches first, so the file worth narrowing to leads.
    assert (
        "Files with matches not shown: c.txt (4), b.txt (1). Narrow path to see them."
        in result.output
    )
    assert "\nb.txt\n" not in result.output


def test_grep_search_grouped_output_bounds_the_list_of_cut_files(tmp_path: Path) -> None:
    for index in range(grep_module.MAX_UNSHOWN_FILES_LISTED + 4):
        (tmp_path / f"f{index:02}.txt").write_text("needle\n", encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": "needle", "max_results": 1}, _guard(tmp_path)
    )

    note = next(row for row in result.output.splitlines() if row.startswith("Files with"))
    assert note.count(" (1)") == grep_module.MAX_UNSHOWN_FILES_LISTED
    assert ", and 3 more file(s). Narrow path to see them." in note


def test_grep_search_caps_each_file_so_one_file_cannot_take_the_result(tmp_path: Path) -> None:
    (tmp_path / "dense.txt").write_text("needle\n" * 30, encoding="utf-8")
    for name in ("a", "b", "c"):
        (tmp_path / f"{name}.py").write_text("needle\n" * 12, encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": "needle", "max_results": 20}, _guard(tmp_path)
    )

    cap = grep_module.MIN_FILE_MATCHES
    for name, total in (("a.py", 12), ("b.py", 12), ("c.py", 12), ("dense.txt", 30)):
        assert f"{name} ({cap} of {total} matches)\n" in result.output
    assert result.metadata["total_match_count"] == 66
    assert result.metadata["returned_match_count"] == 20


def test_grep_search_gives_unused_budget_back_to_a_capped_file(tmp_path: Path) -> None:
    (tmp_path / "dense.txt").write_text("needle\n" * 30, encoding="utf-8")
    (tmp_path / "small.txt").write_text("needle\n", encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": "needle", "max_results": 20}, _guard(tmp_path)
    )

    assert "dense.txt (19 of 30 matches)\n" in result.output
    assert "small.txt\n1:needle" in result.output
    assert result.metadata["returned_match_count"] == 20
    assert result.metadata["total_match_count"] == 31
    assert result.metadata["file_count"] == 2


def test_grep_search_does_not_cap_a_search_of_one_file(tmp_path: Path) -> None:
    (tmp_path / "dense.txt").write_text("needle\n" * 30, encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": "needle", "path": "dense.txt", "max_results": 20}, _guard(tmp_path)
    )

    assert "dense.txt (20 of 30 matches)\n" in result.output


def test_grep_search_lists_source_before_tests_before_generated_files(tmp_path: Path) -> None:
    for folder in ("aaa", "dist", "src", "tests"):
        (tmp_path / folder).mkdir()
    (tmp_path / "aaa" / "run.min.js").write_text("needle generated\n", encoding="utf-8")
    (tmp_path / "dist" / "bundle.js").write_text("needle built\n", encoding="utf-8")
    (tmp_path / "tests" / "test_run.py").write_text("needle test\n", encoding="utf-8")
    (tmp_path / "src" / "run.py").write_text("needle source\n", encoding="utf-8")
    (tmp_path / "src" / "run_test.go").write_text("needle unit\n", encoding="utf-8")

    result = grep_module.grep_search_tool({"pattern": "needle"}, _guard(tmp_path))
    cut = grep_module.grep_search_tool({"pattern": "needle", "max_results": 1}, _guard(tmp_path))

    files = [row for row in result.output.splitlines() if "/" in row and ":" not in row]
    assert files == [
        "src/run.py", "src/run_test.go", "tests/test_run.py", "aaa/run.min.js", "dist/bundle.js",
    ]
    assert result.metadata["file_count"] == 5
    assert "src/run.py\n1:needle source" in cut.output
    assert "\ntests/test_run.py\n" not in cut.output


def test_grep_search_inside_a_test_folder_is_not_all_one_late_tier(tmp_path: Path) -> None:
    (tmp_path / "tests" / "dist").mkdir(parents=True)
    (tmp_path / "tests" / "dist" / "out.js").write_text("needle built\n", encoding="utf-8")
    (tmp_path / "tests" / "zz_helper.py").write_text("needle helper\n", encoding="utf-8")

    result = grep_module.grep_search_tool({"pattern": "needle", "path": "tests"}, _guard(tmp_path))

    assert result.output.index("tests/zz_helper.py") < result.output.index("tests/dist/out.js")


def test_grep_search_counts_every_cut_file_but_keeps_only_a_few_names(tmp_path: Path) -> None:
    for index in range(60):
        (tmp_path / f"f{index:02}.txt").write_text("needle\n" * (1 + index % 3), encoding="utf-8")

    result = grep_module.grep_search_tool(
        {"pattern": "needle", "max_results": 1}, _guard(tmp_path)
    )

    note = next(row for row in result.output.splitlines() if row.startswith("Files with"))
    # 59 files were cut; the ten named are the ones with most matches, in scan order.
    assert note.startswith("Files with matches not shown: f02.txt (3), f05.txt (3), ")
    assert ", and 49 more file(s). Narrow path to see them." in note
    assert result.metadata["file_count"] == 60


def test_grep_search_scans_in_walk_order_past_the_deferred_file_cap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "tests").mkdir()
    for name in ("test_a.py", "test_b.py", "test_c.py"):
        (tmp_path / "tests" / name).write_text("needle\n", encoding="utf-8")
    (tmp_path / "zz.py").write_text("needle\n", encoding="utf-8")
    monkeypatch.setattr(grep_module, "MAX_DEFERRED_FILES", 1)

    result = grep_module.grep_search_tool({"pattern": "needle"}, _guard(tmp_path))

    assert result.metadata["total_match_count"] == 4
    assert result.metadata["file_count"] == 4
