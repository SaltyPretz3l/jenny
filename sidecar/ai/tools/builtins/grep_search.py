"""Read-only workspace content search tool."""

from __future__ import annotations

import logging
import re
import time
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Callable, Iterator, Sequence

from sidecar.ai.error_codes import (
    CMP_TOOL_EXECUTION_FAILED,
    CMP_TOOL_INVALID_PATH,
    CMP_TOOL_IO_FAILED,
)
from sidecar.ai.tools.argument_coercion import bounded_int as _bounded_int
from sidecar.ai.tools.builtins.file_state import is_binary_extension
from sidecar.ai.tools.builtins.filesystem_common import SensitiveWalkFilter, workspace_relative_path
from sidecar.ai.tools.builtins.grep_search_client import (
    REGEX_SEARCH_TIMEOUT_SECONDS,
    _RegexSearchWorker,
    _WorkerUnavailable,
)
from sidecar.ai.tools.builtins.grep_search_file import (
    CONTEXT_SEPARATOR,
    MATCH_SUMMARY_OP,  # noqa: F401 - re-export for knowledge search
    MAX_BRACE_EXPANSIONS,
    MAX_RENDERED_LINE_CHARS,
    BraceExpansionLimitError,
    FileSearchResult,
    expand_brace_patterns,
    iter_candidate_files,
    matches_relative_glob,
)
from sidecar.ai.tools.builtins.grep_search_query import (
    MAX_UNSHOWN_FILES_LISTED,  # noqa: F401 - re-export
    candidate_tier,
    compile_query,
    grouped_file_lines,
    most_matches,
    unshown_files_kept,
)
from sidecar.ai.tools.builtins.grep_search_worker import (
    MAX_BATCH_FILES,
    GroupedScan,
    ScanOutcome,
)
from sidecar.ai.tools.builtins.grep_search_worker import (
    run_worker_request as _run_worker_request,  # noqa: F401 - re-export for tests
)
from sidecar.ai.tools.builtins.grep_search_worker import (
    scan_text_batches as _scan_text_batches,
)
from sidecar.ai.tools.builtins.search_ignore import (
    SearchIgnoreFilter,
    ignored_directories_note,
    load_search_ignore_filter,
)
from sidecar.ai.tools.builtins.settings import (
    _SEARCH_SETTINGS,
    DEFAULT_MAX_SEARCH_FILE_BYTES,  # noqa: F401 - re-export
    MAX_CONFIGURED_SEARCH_FILE_BYTES,  # noqa: F401 - re-export
    MIN_CONFIGURED_SEARCH_FILE_BYTES,  # noqa: F401 - re-export
    configure_grep_search,  # noqa: F401 - re-export
)
from sidecar.ai.tools.contracts import ToolExecutionFailure, ToolHandlerResult
from sidecar.ai.tools.workspace import WorkspaceGuard
from sidecar.runtime.diagnostics import log_event

logger = logging.getLogger(__name__)

DEFAULT_MAX_RESULTS = 100
MAX_CONTEXT_LINES = 10
MAX_RESULTS = 500
MAX_TOTAL_RUNTIME_SECONDS = 30.0
MAX_TIMED_OUT_FILES = 3
# Per-file read failures are skipped; this many in a row is a systemic failure.
MAX_CONSECUTIVE_UNREADABLE_FILES = 25
MAX_OUTPUT_BYTES = 20_000
LARGE_FILE_HINT = "Use paginated read_file with offset/limit to inspect large files."
# Grouped output: files whose matches were all cut are named, most matches first.
# Test and generated files held back per tier until the walk ends; past this a
# file is scanned in walk order, so a huge tree does not hold every path.
MAX_DEFERRED_FILES = 20_000
# Grouped output, directory search: one file shows at most a fifth of max_results
# (never fewer than this), so a dense file cannot take the whole result.
MIN_FILE_MATCHES = 5
NO_DEFINITION_NOTE = (
    "No line defines a name matching the pattern. Search again without definitions "
    "to find where it is used."
)
DEFINITIONS_IGNORED_NOTE = (
    "definitions was ignored: it needs a plain name as pattern (for example run_turn). "
    "These are all lines matching the pattern."
)
FILE_SHARE_OF_RESULTS = 5

def grep_search_tool(arguments: dict[str, object], workspace: WorkspaceGuard) -> ToolHandlerResult:
    query = compile_query(arguments)
    compiled = query.compiled
    search_root = _resolve_search_root(arguments, workspace)
    include_glob = _optional_string(arguments.get("include_glob"))
    include_patterns = _bounded_include_patterns(include_glob)
    context_lines = _bounded_int(
        arguments.get("context_lines"),
        default=0,
        maximum=MAX_CONTEXT_LINES,
    )
    max_results = _bounded_int(
        arguments.get("max_results"),
        default=DEFAULT_MAX_RESULTS,
        maximum=MAX_RESULTS,
    )

    search_state = _SearchState(
        max_results=max_results,
        searched_root=search_root.relative_to(workspace.require_root()).as_posix(),
        grouped=bool(_SEARCH_SETTINGS["grouped_output"]),
    )
    search_state.definitions = query.definitions
    search_state.definitions_ignored = query.definitions_ignored
    grouped = search_state.grouped
    if grouped or query.definitions:
        search_state.grouped_scan = GroupedScan(
            max_file_matches=(
                _file_match_cap(max_results) if grouped and search_root.is_dir() else 0
            ),
            prefilter_pattern=query.prefilter_pattern,
            context_separator=CONTEXT_SEPARATOR if grouped else "",
        )
    search_state.context_lines_clamped = _context_lines_over_limit(arguments)
    started_at = _monotonic_seconds()
    worker = _RegexSearchWorker()
    worker.prestart()  # its start overlaps the git ignore inventory and the walk
    try:
        ignore_filter = load_search_ignore_filter(search_root)
    except BaseException:
        worker.close()
        raise

    def walk_budget_exhausted() -> bool:
        if _runtime_budget_exhausted(started_at):
            search_state.aborted_by_runtime_budget = True
        return search_state.aborted_by_runtime_budget

    scan = _CandidateScan(compiled, workspace, context_lines, search_state, worker, started_at)
    sensitive = SensitiveWalkFilter(workspace.root)
    candidates = sensitive.only_allowed(
        _iter_candidate_files(
            search_root,
            workspace,
            include_patterns,
            budget_exhausted=walk_budget_exhausted,
            ignore_filter=ignore_filter,
        )
    )
    try:
        skipped_directories = _scan_walk(candidates, scan, search_root, ignore_filter)
        scan.top_up()
    finally:
        worker.close()
    if ignore_filter is not None:
        search_state.ignored_directories_skipped = skipped_directories

    return sensitive.annotate(_build_result(pattern=query.shown_pattern, state=search_state))


def _file_match_cap(max_results: int) -> int:
    return min(max_results, max(MIN_FILE_MATCHES, max_results // FILE_SHARE_OF_RESULTS))


def _scan_walk(
    candidates: Iterator[Path],
    scan: _CandidateScan,
    search_root: Path,
    ignore_filter: SearchIgnoreFilter | None,
) -> int:
    """Scan the walk's candidates in batches; the ignored-directory count where it ended.

    Grouped output scans tests and generated files after the walk (``candidate_tier``),
    so source files get the output budget first. The walk runs ahead of the scan, so
    a scan that stops mid-walk reports the count as of the candidate it reached.
    """

    def skipped_now() -> int:
        return ignore_filter.skipped_directories if ignore_filter is not None else 0

    tiered = scan.state.grouped and search_root.is_dir()
    later: tuple[list[Path], list[Path]] = ([], [])
    pending: list[Path] = []
    walked_skips: dict[Path, int] = {}
    for candidate in candidates:
        tier = candidate_tier(candidate.relative_to(search_root).as_posix()) if tiered else 0
        if tier and len(later[tier - 1]) < MAX_DEFERRED_FILES:
            later[tier - 1].append(candidate)
            continue
        pending.append(candidate)
        walked_skips[candidate] = skipped_now()
        if len(pending) >= MAX_BATCH_FILES:
            if not scan.run(pending):
                return walked_skips[scan.current] if scan.current else skipped_now()
            pending, walked_skips = [], {}
    for files in (pending, *later):
        for start in range(0, len(files), MAX_BATCH_FILES):
            if not scan.run(files[start : start + MAX_BATCH_FILES]):
                # Past the walk's last batch, the walk has ended: its final count holds.
                return walked_skips.get(scan.current, skipped_now()) if scan.current else 0
    return skipped_now()


class _CandidateScan:
    """Searches walk-ordered candidates; text files go to the worker in batches.

    Each candidate gets, in walk order, what the old one-file-at-a-time loop gave
    it: the runtime-budget check, ``selected_files``, then its outcome. A PDF needs
    the worker idle, so it splits the text files around it into separate batches.
    """

    def __init__(
        self,
        compiled: re.Pattern[str],
        workspace: WorkspaceGuard,
        context_lines: int,
        state: _SearchState,
        worker: _RegexSearchWorker,
        started_at: float,
    ) -> None:
        self.compiled, self.workspace, self.context_lines = compiled, workspace, context_lines
        self.state, self.worker, self.started_at = state, worker, started_at
        self.current: Path | None = None  # the candidate the scan reached last

    def run(self, candidates: list[Path]) -> bool:
        """Search ``candidates``; False when the whole scan must stop."""
        start = 0
        while start < len(candidates):
            end = next(
                (index for index in range(start, len(candidates)) if _is_pdf(candidates[index])),
                len(candidates),
            )
            if not self._run_segment(candidates[start:end]):
                return False
            if end < len(candidates) and not self._run_one(candidates[end], self._search_pdf):
                return False
            start = end + 1
        return True

    def _run_segment(self, segment: list[Path]) -> bool:
        binary = [is_binary_extension(path) for path in segment]
        text_files = [path for path, skip in zip(segment, binary, strict=True) if not skip]
        outcomes = _scan_text_batches(
            self.worker,
            text_files,
            self.compiled,
            workspace_root=self.workspace.root,
            context_lines=self.context_lines,
            max_output_matches=self.state.remaining_output_matches,
            max_output_bytes=self.state.remaining_output_bytes,
            max_file_bytes=_max_search_file_bytes(),
            timeout_seconds=REGEX_SEARCH_TIMEOUT_SECONDS,
            grouped=self.state.grouped_scan,
        )

        def scan_next(path: Path) -> bool:
            # next() runs inside _run_one, after the runtime-budget check.
            return self._apply(path, next(outcomes))

        def count_binary(path: Path) -> bool:
            return self._apply(path, _BINARY_BY_EXTENSION)

        try:
            for candidate, skip in zip(segment, binary, strict=True):
                keep_going = self._run_one(candidate, count_binary if skip else scan_next)
                if not keep_going:
                    return False
        finally:
            outcomes.close()
        return True

    def _run_one(self, candidate: Path, search: Callable[[Path], bool]) -> bool:
        state = self.state
        self.current = candidate
        if _runtime_budget_exhausted(self.started_at):
            state.aborted_by_runtime_budget = True
            return False
        state.selected_files += 1
        try:
            keep_going = search(candidate)
        except ToolExecutionFailure as error:
            _skip_unreadable(state, error)
            return True
        state.consecutive_unreadable_files = 0
        return keep_going

    def _search_pdf(self, candidate: Path) -> bool:
        return _search_pdf_candidate(
            candidate,
            self.compiled,
            workspace=self.workspace,
            context_lines=self.context_lines,
            state=self.state,
            worker=self.worker,
            started_at=self.started_at,
        )

    def top_up(self) -> None:
        """Give the budget the scan left over to the files the per-file cap cut.

        The cap keeps one dense file from taking the whole result while other
        files are still to come. Once they have all been scanned, whatever is
        left goes back, in output order, by scanning a cut file again uncapped.
        """
        state = self.state
        capped = state.grouped_scan
        if capped is None or not capped.max_file_matches:
            return
        if state.aborted_by_timeout_cap or state.aborted_by_runtime_budget:
            return  # the scan was stopped: do not run the pattern again
        uncapped = replace(capped, max_file_matches=0)
        for shown in state.shown_files:
            if state.remaining_output_matches <= 0 or state.remaining_output_bytes <= 0:
                return
            if _runtime_budget_exhausted(self.started_at):
                return
            old = shown.result
            if (
                shown.candidate is None
                or old.returned_match_count < capped.max_file_matches
                or old.returned_match_count >= old.total_match_count
            ):
                continue
            outcomes = _scan_text_batches(
                self.worker,
                [shown.candidate],
                self.compiled,
                workspace_root=self.workspace.root,
                context_lines=self.context_lines,
                max_output_matches=state.remaining_output_matches + old.returned_match_count,
                max_output_bytes=state.remaining_output_bytes + old.output_bytes_used,
                max_file_bytes=_max_search_file_bytes(),
                timeout_seconds=REGEX_SEARCH_TIMEOUT_SECONDS,
                grouped=uncapped,
            )
            try:
                fuller = next(outcomes, None)
            finally:
                outcomes.close()
            # A timeout, an error or a file that changed meanwhile keeps the first answer.
            if fuller is not None and fuller.result is not None:
                state.replace_shown(shown, fuller.result)

    def _apply(self, candidate: Path, outcome: ScanOutcome) -> bool:
        state = self.state
        if _count_skipped(state, candidate, outcome):
            return True
        state.candidate_files += 1
        if outcome.result is None:
            return _record_timeout(state, candidate)
        result = outcome.result
        # Most candidates have no match: name only the ones that do.
        display_path = (
            workspace_relative_path(candidate, self.workspace.root)
            if state.grouped and result.total_match_count
            else None
        )
        state.consume(result, display_path, candidate)
        return True


def _count_skipped(state: _SearchState, candidate: Path, outcome: ScanOutcome) -> bool:
    """Count a binary or over-cap outcome and return True; raise a read error."""
    if outcome.error is not None:
        raise outcome.error
    if outcome.kind == "binary":
        state.skipped_binary_files += 1
        return True
    if outcome.kind == "large":
        state.skipped_large_files += 1
        # workspace.check_file_size's wording, which the per-file path showed.
        state.record_large_file_message(
            f"file exceeds {_max_search_file_bytes()} byte limit: {candidate.name}. "
            f"{LARGE_FILE_HINT}"
        )
        return True
    return False


_BINARY_BY_EXTENSION = ScanOutcome("binary")


def _is_pdf(path: Path) -> bool:
    return path.suffix.lower() == ".pdf"


def _skip_unreadable(state: _SearchState, error: ToolExecutionFailure) -> None:
    """Count one per-file read failure; re-raise anything systemic.

    Worker failures and other error codes propagate, and so does a long run of
    failures. The error message is never kept: it can carry an absolute path.
    """

    if error.code != CMP_TOOL_IO_FAILED or isinstance(error, _WorkerUnavailable):
        raise error
    state.skipped_unreadable_files += 1
    state.consecutive_unreadable_files += 1
    if state.consecutive_unreadable_files >= MAX_CONSECUTIVE_UNREADABLE_FILES:
        raise ToolExecutionFailure(
            code=CMP_TOOL_IO_FAILED,
            message=(
                f"grep_search stopped after {MAX_CONSECUTIVE_UNREADABLE_FILES} files in a row "
                f"could not be read below '{state.searched_root}'."
            ),
            retryable=True,
        ) from error


class _SearchState:
    def __init__(
        self, *, max_results: int, searched_root: str = ".", grouped: bool = False
    ) -> None:
        self.max_results = max_results
        # Row 108: one line per file, then its matches.
        self.grouped = grouped
        # Files whose matches were all cut: the count, and the few worth naming.
        self.unshown_file_count = 0
        self.unshown_files: list[tuple[str, int]] = []
        self.shown_files: list[_ShownFile] = []
        self.grouped_scan: GroupedScan | None = None
        # The search asked for definitions only (the ``definitions`` argument).
        self.definitions = False
        self.definitions_ignored = False
        self.lines: list[str] = []
        self.returned_match_count = 0
        self.total_match_count = 0
        self.file_count = 0
        self.truncated = False
        self.truncated_by_bytes = False
        self.truncated_by_line_length = False
        self.timed_out_files = 0
        self.skipped_binary_files = 0
        self.skipped_large_files = 0
        self.skipped_pdf_pages = 0
        self.skipped_unreadable_files = 0
        self.consecutive_unreadable_files = 0
        self.candidate_files = 0
        self.selected_files = 0
        self.aborted_by_runtime_budget = False
        self.aborted_by_timeout_cap = False
        self.output_bytes_used = 0
        self.large_file_message: str | None = None
        self.searched_root = searched_root
        self.ignored_directories_skipped = 0
        self.context_lines_clamped = False

    @property
    def remaining_output_matches(self) -> int:
        return max(0, self.max_results - self.returned_match_count)

    @property
    def remaining_output_bytes(self) -> int:
        return max(0, MAX_OUTPUT_BYTES - self.output_bytes_used)

    def record_large_file_message(self, message: str) -> None:
        if self.large_file_message is None:
            self.large_file_message = message

    def consume(
        self,
        result: FileSearchResult,
        display_path: str | None = None,
        candidate: Path | None = None,
    ) -> None:
        """Add one file's result.

        ``display_path`` is needed only for grouped output, and ``candidate`` only
        for a file that may be scanned again (``_CandidateScan.top_up``).
        """
        if result.total_match_count:
            self.total_match_count += result.total_match_count
            self.returned_match_count += result.returned_match_count
            self.file_count += 1
            self.output_bytes_used += result.output_bytes_used
            if self.grouped and display_path is not None:
                grouped_lines = grouped_file_lines(display_path, result)
                self.lines.extend(grouped_lines)
                if grouped_lines:
                    self.shown_files.append(_ShownFile(display_path, result, candidate))
                else:
                    self._note_unshown(display_path, result.total_match_count)
            else:
                self.lines.extend(result.lines)
        self.truncated = self.truncated or result.truncated
        self.truncated_by_bytes = self.truncated_by_bytes or result.truncated_by_bytes
        self.truncated_by_line_length = (
            self.truncated_by_line_length or result.truncated_by_line_length
        )


    def _note_unshown(self, display_path: str, match_count: int) -> None:
        self.unshown_file_count += 1
        self.unshown_files.append((display_path, match_count))
        if len(self.unshown_files) > unshown_files_kept():
            self.unshown_files = most_matches(self.unshown_files)

    def replace_shown(self, shown: _ShownFile, fuller: FileSearchResult) -> None:
        """Swap a shown file's result for a fuller one from a second scan."""
        old = shown.result
        if fuller.returned_match_count <= old.returned_match_count:
            return
        shown.result = fuller
        self.returned_match_count += fuller.returned_match_count - old.returned_match_count
        self.total_match_count += fuller.total_match_count - old.total_match_count
        self.output_bytes_used += fuller.output_bytes_used - old.output_bytes_used
        self.lines = [
            line
            for entry in self.shown_files
            for line in grouped_file_lines(entry.display_path, entry.result)
        ]
        # Every consumed file with a match is shown or unshown, and an unshown one is cut.
        self.truncated = bool(self.unshown_files) or any(
            entry.result.truncated for entry in self.shown_files
        )
        self.truncated_by_bytes = self.truncated_by_bytes or fuller.truncated_by_bytes
        self.truncated_by_line_length = (
            self.truncated_by_line_length or fuller.truncated_by_line_length
        )


@dataclass
class _ShownFile:
    """A file whose matches are in a grouped result."""

    display_path: str
    result: FileSearchResult
    candidate: Path | None  # None: a PDF or a knowledge file, never scanned again


def _search_pdf_candidate(
    candidate: Path,
    compiled: re.Pattern[str],
    *,
    workspace: WorkspaceGuard,
    context_lines: int,
    state: _SearchState,
    worker: _RegexSearchWorker,
    started_at: float,
) -> bool:
    """Search one PDF by page text; False when the whole scan must stop."""

    # Lazy: the PDF stack stays out of the sidecar.server import graph.
    from sidecar.ai.tools.builtins import grep_search_pdf

    if _skip_if_oversized(
        state,
        candidate,
        workspace,
        grep_search_pdf.MAX_PDF_SEARCH_BYTES,
        grep_search_pdf.LARGE_PDF_HINT,
    ):
        return True
    # A page request carries the separator. A PDF is not capped per file: it cannot
    # be scanned again cheaply to hand back unused budget.
    grouped_fields = (
        {"context_separator": CONTEXT_SEPARATOR} if state.grouped else {}
    )
    outcome = grep_search_pdf.search_pdf(
        candidate,
        compiled,
        workspace_root=workspace.root,
        context_lines=context_lines,
        max_output_matches=state.remaining_output_matches,
        max_output_bytes=state.remaining_output_bytes,
        deadline=started_at + MAX_TOTAL_RUNTIME_SECONDS,
        send=lambda request: worker.request(
            {**request, **grouped_fields}, REGEX_SEARCH_TIMEOUT_SECONDS
        ),
    )
    if outcome is None:
        # No PDF reading add-on, or a PDF PyMuPDF cannot read: the old binary skip.
        state.skipped_binary_files += 1
        return True
    state.candidate_files += 1
    state.skipped_pdf_pages += outcome.skipped_pages
    state.consume(outcome.result, workspace_relative_path(candidate, workspace.root))
    if outcome.timed_out and not _record_timeout(state, candidate):
        return False
    if outcome.runtime_exhausted:
        state.aborted_by_runtime_budget = True
        return False
    return True


def _skip_if_oversized(
    state: _SearchState, path: Path, workspace: WorkspaceGuard, limit: int, hint: str
) -> bool:
    """Count ``path`` as a skipped large file when it exceeds ``limit``."""

    try:
        workspace.check_file_size(path, limit, hint=hint)
    except ToolExecutionFailure as error:
        if error.retryable:
            raise
        state.skipped_large_files += 1
        state.record_large_file_message(error.message)
        return True
    return False


def _record_timeout(state: _SearchState, path: Path) -> bool:
    """Count one regex timeout; False once the cap stops the whole scan."""

    state.timed_out_files += 1
    _log_timeout(path)
    if state.timed_out_files >= MAX_TIMED_OUT_FILES:
        state.aborted_by_timeout_cap = True
        return False
    return True


def _resolve_search_root(arguments: dict[str, object], workspace: WorkspaceGuard) -> Path:
    raw_path = arguments.get("path", ".")
    if not isinstance(raw_path, str):
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="tool argument 'path' must be a string",
            retryable=False,
        )
    resolved = workspace.resolve_list_path(raw_path.strip() or ".")
    if not resolved.exists():
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="path does not exist",
            retryable=False,
        )
    if not resolved.is_file() and not resolved.is_dir():
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="path must point to a file or directory",
            retryable=False,
        )
    return resolved


def _optional_string(value: object) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _bounded_include_patterns(pattern: str | None) -> tuple[str, ...] | None:
    if pattern is None:
        return None
    try:
        return expand_brace_patterns(pattern)
    except BraceExpansionLimitError as error:
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message=(
                "tool argument 'include_glob' exceeds the bounded brace expansion limit "
                f"of {MAX_BRACE_EXPANSIONS}"
            ),
            retryable=False,
        ) from error


def _monotonic_seconds() -> float:
    return time.monotonic()


def _runtime_budget_exhausted(started_at: float) -> bool:
    return (_monotonic_seconds() - started_at) >= MAX_TOTAL_RUNTIME_SECONDS


def _iter_candidate_files(
    search_root: Path,
    workspace: WorkspaceGuard,
    include_patterns: Sequence[str] | None,
    *,
    budget_exhausted: Callable[[], bool] | None = None,
    ignore_filter: SearchIgnoreFilter | None = None,
) -> Iterator[Path]:
    """The candidate walk (``grep_search_file``); knowledge search shares it."""
    return iter_candidate_files(
        search_root,
        workspace,
        include_patterns,
        budget_exhausted=budget_exhausted,
        ignore_filter=ignore_filter,
    )


def _matches_glob(path: Path, *, search_root: Path, pattern: str) -> bool:
    """``include_glob`` matching, shared with ``glob_files`` (``**`` spans directories)."""
    return matches_relative_glob(path.relative_to(search_root).as_posix(), pattern)


def _build_result(*, pattern: str, state: _SearchState) -> ToolHandlerResult:
    scan_complete = not (
        state.aborted_by_runtime_budget
        or state.aborted_by_timeout_cap
        or state.skipped_pdf_pages
    )
    narrowing_hint = (
        f"Narrow path below '{state.searched_root}' or add include_glob, then retry."
        if not scan_complete
        else None
    )
    metadata: dict[str, object] = {
        "match_count": state.total_match_count,
        "returned_match_count": state.returned_match_count,
        "total_match_count": state.total_match_count,
        "file_count": state.file_count,
        "truncated": state.truncated,
        "truncated_by_bytes": state.truncated_by_bytes,
        "truncated_by_line_length": state.truncated_by_line_length,
        "timed_out_files": state.timed_out_files,
        "skipped_binary_files": state.skipped_binary_files,
        "skipped_large_files": state.skipped_large_files,
        "skipped_pdf_pages": state.skipped_pdf_pages,
        "skipped_unreadable_files": state.skipped_unreadable_files,
        "selected_files": state.selected_files,
        "candidate_files": state.candidate_files,
        "aborted_by_runtime_budget": state.aborted_by_runtime_budget,
        "aborted_by_timeout_cap": state.aborted_by_timeout_cap,
        "scan_complete": scan_complete,
        "files_scanned": state.selected_files,
        "files_candidates": state.candidate_files,
        "files_remaining": None if not scan_complete else 0,
        "remaining_count_known": scan_complete,
        "searched_root": state.searched_root,
        "narrowing_hint": narrowing_hint,
        "ignored_directories_skipped": state.ignored_directories_skipped,
    }
    if state.definitions:
        metadata["definitions"] = True
    if state.grouped:
        metadata["output_format"] = "grouped"  # read by delegate_grep_evidence.grep_matches
    if state.candidate_files == 0 and state.skipped_large_files > 0:
        output = state.large_file_message or (
            f"All candidate files exceeded the {_max_search_file_bytes()} byte search limit. "
            f"{LARGE_FILE_HINT}"
        )
        return ToolHandlerResult(
            output=output,
            success=False,
            error_code=CMP_TOOL_IO_FAILED,
            metadata=metadata,
        )

    if state.aborted_by_runtime_budget and state.total_match_count == 0:
        return ToolHandlerResult(
            output=(
                "Regex search stopped because the total runtime budget was exhausted. "
                f"No complete zero-match conclusion is available. {narrowing_hint}"
            ),
            success=False,
            error_code=CMP_TOOL_EXECUTION_FAILED,
            metadata=metadata,
        )

    if state.aborted_by_timeout_cap and state.total_match_count == 0:
        return ToolHandlerResult(
            output=(
                "Regex search stopped because too many files timed out. Simplify the pattern "
                "or use a literal string."
            ),
            success=False,
            error_code=CMP_TOOL_EXECUTION_FAILED,
            metadata=metadata,
        )

    if state.total_match_count:
        heading = (
            f"Found {state.total_match_count} matches in {state.file_count} files "
            f"for pattern '{pattern}':"
        )
        body = "\n".join(state.lines).rstrip()
        notes = _result_notes(state)
        output = "\n".join(part for part in [heading, body, notes] if part)
        return ToolHandlerResult(
            output=f"path: {state.searched_root} (workspace-relative)\n\n{output}",
            metadata=metadata,
        )

    if state.timed_out_files and state.timed_out_files == state.candidate_files:
        return ToolHandlerResult(
            output=(
                "Regex pattern timed out while searching files. Simplify the pattern or use a "
                "literal string."
            ),
            success=False,
            error_code=CMP_TOOL_EXECUTION_FAILED,
            metadata=metadata,
        )

    output = "\n".join(
        part
        for part in [
            f"No matches found for pattern '{pattern}'.",
            NO_DEFINITION_NOTE if state.definitions else "",
            _result_notes(state),
        ]
        if part
    )
    return ToolHandlerResult(
        output=f"path: {state.searched_root} (workspace-relative)\n\n{output}",
        metadata=metadata,
    )


def _context_lines_over_limit(arguments: dict[str, object]) -> bool:
    """The schema no longer rejects a large context_lines; the handler clamps it."""
    value = arguments.get("context_lines")
    return isinstance(value, int) and not isinstance(value, bool) and value > MAX_CONTEXT_LINES


def _result_notes(state: _SearchState) -> str:
    clamp_note = f"context_lines clamped to {MAX_CONTEXT_LINES} (maximum)."
    notes = (
        _scan_notes(state),
        clamp_note if state.context_lines_clamped else "",
        DEFINITIONS_IGNORED_NOTE if state.definitions_ignored else "",
    )
    return "\n".join(part for part in notes if part)


def _scan_notes(state: _SearchState) -> str:
    notes: list[str] = []
    if state.total_match_count > state.returned_match_count:
        notes.append(
            f"Displayed {state.returned_match_count} of {state.total_match_count} matches."
        )
        notes.extend(_unshown_files_note(state))
    if state.truncated_by_bytes:
        notes.append(f"Output truncated at {MAX_OUTPUT_BYTES} bytes.")
    if state.truncated_by_line_length:
        notes.append(
            f"Lines longer than {MAX_RENDERED_LINE_CHARS} characters were trimmed to a window "
            "around the first match; [col N] gives the window's first column."
        )
    if state.timed_out_files:
        notes.append(f"Skipped {state.timed_out_files} file(s) because the regex timed out.")
    if state.aborted_by_timeout_cap:
        notes.append("Search stopped because too many files timed out.")
    if state.aborted_by_runtime_budget:
        notes.append("Search stopped because the total runtime budget was exhausted.")
    if state.skipped_binary_files:
        notes.append(f"Skipped {state.skipped_binary_files} binary file(s).")
    if state.skipped_large_files:
        notes.append(
            f"Skipped {state.skipped_large_files} file(s) larger than "
            f"{_max_search_file_bytes()} bytes."
        )
    if state.skipped_unreadable_files:
        notes.append(f"Skipped {state.skipped_unreadable_files} file(s) that could not be read.")
    if state.ignored_directories_skipped and (not state.total_match_count or state.truncated):
        notes.append(ignored_directories_note(state.ignored_directories_skipped))
    if state.skipped_pdf_pages:
        notes.append(
            f"Skipped {state.skipped_pdf_pages} PDF page(s) (uncached scanned pages, or the "
            "tail of a long PDF) to stay within the per-PDF time budget, so they were not "
            "searched. Retry grep_search to cover more of them, or read them with read_file; "
            "extracted pages are cached for later searches."
        )
    return "\n".join(notes)


def _unshown_files_note(state: _SearchState) -> list[str]:
    """Files whose matches were all cut, so the model can narrow to one of them."""
    if not state.unshown_files:
        return []
    listed = most_matches(state.unshown_files)
    more = state.unshown_file_count - len(listed)
    names = ", ".join(f"{path} ({count})" for path, count in listed)
    tail = f", and {more} more file(s)" if more else ""
    return [f"Files with matches not shown: {names}{tail}. Narrow path to see them."]


def _log_timeout(path: Path) -> None:
    log_event(
        logger,
        logging.WARNING,
        component="ai.tools.grep_search",
        event="ai.tools.grep_search.regex_timeout",
        message=f"Regex search timed out for {path.as_posix()}",
        status="timeout",
        data={"path": path.as_posix(), "timeout_seconds": REGEX_SEARCH_TIMEOUT_SECONDS},
    )


def _max_search_file_bytes() -> int:
    return int(_SEARCH_SETTINGS["max_search_file_bytes"])


def _compile_pattern(arguments: dict[str, object]) -> re.Pattern[str]:
    """The pattern the worker runs (the benchmark and parity callers build scans with it)."""
    return compile_query(arguments).compiled
