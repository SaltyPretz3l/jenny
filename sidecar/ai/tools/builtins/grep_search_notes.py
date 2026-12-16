"""Model-facing notes for a grep_search result, split out of ``grep_search.py``.

``state`` is grep_search's ``_SearchState``; these functions only read it.
"""

from __future__ import annotations

from typing import Any

from sidecar.ai.tools.builtins.grep_search_file import MAX_RENDERED_LINE_CHARS
from sidecar.ai.tools.builtins.grep_search_query import most_matches
from sidecar.ai.tools.builtins.search_ignore import ignored_directories_note


def partial_coverage_line(
    state: Any, narrowing_hint: str | None, *, budget_seconds: float
) -> str:
    """The first line of a stopped scan's result, ahead of its matches.

    Session review 2026-12-15: a search that ran out of its 30 s budget listed
    14 matches and said so only in its last note line, so it read as complete
    and a match it never reached went unnoticed. One bounded line, no file list.
    """
    if not (state.aborted_by_runtime_budget or state.aborted_by_timeout_cap):
        return (
            f"PARTIAL SEARCH: {state.skipped_pdf_pages} PDF page(s) were not searched, so a "
            "missing match in those pages proves nothing."
        )
    reason = (
        f"stopped at the {budget_seconds:g} s runtime budget"
        if state.aborted_by_runtime_budget
        else "stopped after too many files timed out"
    )
    return (
        f"PARTIAL SEARCH: {reason} after {state.candidate_files} file(s) were searched; "
        "files not reached are unknown, so these matches are incomplete and a missing "
        f"match proves nothing. {narrowing_hint or ''}"
    ).rstrip()


def scan_notes(state: Any, *, max_output_bytes: int, max_file_bytes: int) -> str:
    notes: list[str] = []
    if state.total_match_count > state.returned_match_count:
        notes.append(
            f"Displayed {state.returned_match_count} of {state.total_match_count} matches."
        )
        notes.extend(unshown_files_note(state))
    if state.truncated_by_bytes:
        notes.append(f"Output truncated at {max_output_bytes} bytes.")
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
            f"{max_file_bytes} bytes."
        )
    if state.skipped_unreadable_files:
        notes.append(f"Skipped {state.skipped_unreadable_files} file(s) that could not be read.")
    if state.ignored_directories_skipped and (not state.total_match_count or state.truncated):
        notes.append(ignored_directories_note(state.ignored_directories_skipped))
    notes.extend(_skipped_pdf_pages_note(state))
    return "\n".join(notes)


def _skipped_pdf_pages_note(state: Any) -> list[str]:
    if not state.skipped_pdf_pages:
        return []
    if not state.pdf_ocr_allowed:
        return [
            f"Skipped {state.skipped_pdf_pages} PDF page(s): scanned pages not yet read by "
            "OCR (a directory-wide search does not run it), or the tail of a long PDF. To "
            "search them, set path to the PDF or include_glob to *.pdf, or read them with "
            "read_file; pages read once are cached for later searches."
        ]
    return [
        f"Skipped {state.skipped_pdf_pages} PDF page(s) (uncached scanned pages, or the "
        "tail of a long PDF) to stay within the per-PDF time budget, so they were not "
        "searched. Retry grep_search to cover more of them, or read them with read_file; "
        "extracted pages are cached for later searches."
    ]

def unshown_files_note(state: Any) -> list[str]:
    """Files whose matches were all cut, so the model can narrow to one of them."""
    if not state.unshown_files:
        return []
    listed = most_matches(state.unshown_files)
    more = state.unshown_file_count - len(listed)
    names = ", ".join(f"{path} ({count})" for path, count in listed)
    tail = f", and {more} more file(s)" if more else ""
    return [f"Files with matches not shown: {names}{tail}. Narrow path to see them."]
