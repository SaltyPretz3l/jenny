"""Delta reporting for worktree baselines: which paths changed between two status
snapshots, which of them HEAD already tracked, the categorized and size-bounded
delta payload, and the bounded status rows of a baseline."""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Iterable

from sidecar.ai.tools.builtins.git_ops import _run_git_raw

if TYPE_CHECKING:
    from sidecar.ai.tools.builtins.worktree_change_tracking import (
        WorktreeBaseline,
        WorktreeSnapshot,
    )
    from sidecar.ai.tools.workspace import WorkspaceGuard

MAX_STATUS_OUTPUT_CHARS = 12_000
MAX_DELTA_OUTPUT_CHARS = 12_000
MAX_TREE_PATHS_PER_QUERY = 128
MAX_TREE_PATHSPEC_CHARS = 16_000


def _preexisting_at_head(
    initial: WorktreeSnapshot, paths: list[str], workspace: WorkspaceGuard
) -> set[str]:
    """Which of ``paths`` the baseline's HEAD already tracked."""
    if initial.head is None or not paths:
        return set()
    return _paths_at_ref(initial.repo_root, initial.head, paths, workspace=workspace)


def _build_delta(baseline: WorktreeBaseline, current: WorktreeSnapshot,
                 *, preexisting_paths: set[str]) -> dict[str, object]:
    """Categorize under the lock; ``preexisting_paths`` covers every candidate path."""
    initial = baseline.initial.status
    final = current.status
    all_paths = sorted(set(initial) | set(final) | baseline.session_paths | baseline.external_paths)
    changed_from_initial = _changed_paths(baseline.initial, current)
    categories: dict[str, list[str]] = {
        "created_by_session": [],
        "created_then_removed_by_session": [],
        "preexisting_and_touched": [],
        "appeared_externally": [],
        "unchanged_preexisting": [],
        "resolved_preexisting": [],
        "mixed_or_ambiguous": [],
    }
    for path in all_paths:
        session = path in baseline.session_paths
        external = path in baseline.external_paths
        ambiguous = (
            path in baseline.ambiguous_paths
            or (session and external)
            or (baseline.observation_degraded and path in changed_from_initial)
        )
        existed = path in preexisting_paths
        remains = path in final
        if ambiguous:
            category = "mixed_or_ambiguous"
        elif not existed and not remains and session and not external:
            category = "created_then_removed_by_session"
        elif existed and not remains:
            category = "resolved_preexisting" if session and not external else "mixed_or_ambiguous"
        elif existed and session and not external:
            category = "preexisting_and_touched"
        elif not existed and remains and session and not external:
            category = "created_by_session"
        elif not existed and remains and external and not session:
            category = "appeared_externally"
        elif existed and initial.get(path) == final.get(path) and not session and not external:
            category = "unchanged_preexisting"
        else:
            category = "mixed_or_ambiguous"
        categories[category].append(path)
    bounded_categories, delta_truncated = _bound_categories(categories)
    return {
        "baseline_id": baseline.baseline_id,
        "head": current.head,
        "branch": current.branch,
        **bounded_categories,
        "category_totals": {key: len(paths) for key, paths in categories.items()},
        "truncated": delta_truncated,
        "ambiguity_reasons": list(baseline.ambiguity_reasons),
        "operation_ledger": list(baseline.operation_ledger),
        "attribution_caveat": (
            "Attribution is observational and limited to paths reported by Git status; "
            "ignored paths and unchanged clean files are not tracked exhaustively. Concurrent "
            "edits during a Jenny-owned tool call cannot be distinguished from that tool's effects."
        ),
    }


def _paths_at_ref(repo_root: Path, ref: str, paths: Iterable[str],
                  *, workspace: WorkspaceGuard | None = None) -> set[str]:
    candidates = list(paths)
    matched: set[str] = set()
    chunk: list[str] = []
    chunk_chars = 0

    def flush() -> None:
        nonlocal chunk, chunk_chars
        if not chunk:
            return
        output = _run_git_raw(
            [
                "ls-tree",
                "-r",
                "-z",
                "--name-only",
                ref,
                "--",
                *(f":(literal){path}" for path in chunk),
            ],
            cwd=repo_root, workspace=workspace,
        )
        matched.update(path for path in output.split("\0") if path)
        chunk = []
        chunk_chars = 0

    for path in candidates:
        path_chars = len(path) + len(":(literal)")
        if chunk and (
            len(chunk) >= MAX_TREE_PATHS_PER_QUERY
            or chunk_chars + path_chars > MAX_TREE_PATHSPEC_CHARS
        ):
            flush()
        chunk.append(path)
        chunk_chars += path_chars
    flush()
    return matched


def _changed_paths(before: WorktreeSnapshot, after: WorktreeSnapshot) -> set[str]:
    paths = set(before.status) | set(after.status)
    return {
        path
        for path in paths
        if before.status.get(path) != after.status.get(path)
        or before.fingerprints.get(path) != after.fingerprints.get(path)
    }


def _bound_categories(
    categories: dict[str, list[str]],
) -> tuple[dict[str, list[str]], bool]:
    bounded: dict[str, list[str]] = {key: [] for key in categories}
    used_chars = 0
    truncated = False
    for key, paths in categories.items():
        for path in paths:
            estimated_chars = len(path) + 4
            if used_chars + estimated_chars > MAX_DELTA_OUTPUT_CHARS:
                truncated = True
                continue
            bounded[key].append(path)
            used_chars += estimated_chars
    return bounded, truncated


def _status_rows(status: dict[str, str]) -> tuple[list[dict[str, object]], bool]:
    rows: list[dict[str, object]] = []
    used_chars = 0
    for path, state in sorted(status.items()):
        estimated_chars = len(path) + 80
        if used_chars + estimated_chars > MAX_STATUS_OUTPUT_CHARS:
            return rows, True
        rows.append(
            {
            "path": path,
            "status": state,
            "staged": state[0] not in {" ", "?"},
            "unstaged": state[1] not in {" ", "?"},
            "untracked": state == "??",
            }
        )
        used_chars += estimated_chars
    return rows, False
