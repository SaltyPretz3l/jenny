"""Ephemeral, observational worktree baselines for Jenny-owned mutations."""

from __future__ import annotations

import json
import os
import threading
import time
import uuid
from collections import OrderedDict
from dataclasses import dataclass, field, replace
from pathlib import Path

from sidecar.ai.error_codes import (
    CMP_TOOL_INVALID_PATH,
    CMP_TOOL_PRECONDITION_UNMET,
    CMP_TOOL_WORKTREE_BASELINE_NOT_FOUND,
)
from sidecar.ai.tools.builtins.git_ops import (
    _find_git_root,
    _resolve_cwd,
    _run_git,
    _run_git_raw,
)
from sidecar.ai.tools.builtins.worktree_delta import (
    _build_delta,
    _changed_paths,
    _preexisting_at_head,
    _status_rows,
)
from sidecar.ai.tools.builtins.worktree_shell_evidence import (
    SHELL_CHANGE_EVIDENCE_FLAG,  # noqa: F401 - re-export
)
from sidecar.ai.tools.contracts import ToolExecutionFailure, ToolHandlerResult
from sidecar.ai.tools.workspace import WorkspaceGuard

BASELINE_TTL_SECONDS = 8 * 60 * 60
MAX_BASELINES = 32
MAX_STATUS_PATHS = 5_000
# Lock-free HEAD lookups per delta before the last pass finishes under the lock.
_DELTA_LOOKUP_ATTEMPTS = 3
MAX_OPERATION_LEDGER_ENTRIES = 128
MAX_OPERATION_LEDGER_PATHS = 256
MIN_PORCELAIN_RECORD_CHARS = 4
_DIRECT_SESSION_ID = "builtin-mcp"
_INTERNAL_STATUS_PREFIXES = (
    ".jenny/artifacts/",
    ".jenny/backups/",
    ".jenny/tool-results/",
    ".jenny/trash/",
)


@dataclass(frozen=True)
class WorktreeSnapshot:
    repo_root: Path
    head: str | None
    branch: str | None
    status: dict[str, str]
    fingerprints: dict[str, tuple[int, int] | None] = field(default_factory=dict)


@dataclass
class WorktreeBaseline:
    baseline_id: str
    session_id: str
    created_at: float
    initial: WorktreeSnapshot
    last_observed: WorktreeSnapshot
    session_paths: set[str] = field(default_factory=set)
    external_paths: set[str] = field(default_factory=set)
    ambiguous_paths: set[str] = field(default_factory=set)
    ambiguity_reasons: list[str] = field(default_factory=list)
    background_active: bool = False
    observation_degraded: bool = False
    operation_ledger: list[dict[str, object]] = field(default_factory=list)


class _StatusOverLimit(ToolExecutionFailure):
    """Status exceeded ``MAX_STATUS_PATHS``; review evidence is unavailable."""


@dataclass(frozen=True)
class MutationObservation:
    baseline_id: str
    before: WorktreeSnapshot
    background: bool
    tool_name: str
    operation_id: str


_LOCK = threading.RLock()
_BASELINES: OrderedDict[str, WorktreeBaseline] = OrderedDict()
_ACTIVE_BY_SESSION_REPO: dict[tuple[str, str], str] = {}


def workspace_change_baseline_tool(
    arguments: dict[str, object], workspace: WorkspaceGuard
) -> ToolHandlerResult:
    snapshot = _capture(arguments, workspace)
    session_id = _session_id(arguments)
    now = time.monotonic()
    baseline = WorktreeBaseline(
        baseline_id=uuid.uuid4().hex[:16],
        session_id=session_id,
        created_at=now,
        initial=snapshot,
        last_observed=snapshot,
    )
    key = (session_id, _repo_key(snapshot.repo_root))
    with _LOCK:
        _expire_locked(now)
        previous = _ACTIVE_BY_SESSION_REPO.get(key)
        if previous is not None:
            _BASELINES.pop(previous, None)
        _BASELINES[baseline.baseline_id] = baseline
        _ACTIVE_BY_SESSION_REPO[key] = baseline.baseline_id
        _evict_locked()
    status_rows, status_truncated = _status_rows(snapshot.status)
    payload: dict[str, object] = {
        "baseline_id": baseline.baseline_id,
        "head": snapshot.head,
        "branch": snapshot.branch,
        "status": status_rows,
        "status_total": len(snapshot.status),
        "status_truncated": status_truncated,
        "expires_in_seconds": BASELINE_TTL_SECONDS,
        "persisted": False,
    }
    return ToolHandlerResult(output=json.dumps(payload, indent=2), success=True, metadata=payload)


def workspace_change_delta_tool(
    arguments: dict[str, object], workspace: WorkspaceGuard
) -> ToolHandlerResult:
    baseline_id = arguments.get("baseline_id")
    if not isinstance(baseline_id, str) or not baseline_id.strip():
        raise ToolExecutionFailure(
            code=CMP_TOOL_INVALID_PATH,
            message="tool argument 'baseline_id' must be a non-empty string",
            retryable=False,
        )
    with _LOCK:
        observed = _require_baseline_locked(baseline_id.strip())
        if observed.session_id != _session_id(arguments):
            raise _missing_baseline()
        initial = observed.initial
    current = (_capture(arguments, workspace) if arguments.get("cwd")
               else _capture_repo(initial.repo_root, workspace=workspace))
    if _repo_key(initial.repo_root) != _repo_key(current.repo_root):
        raise _missing_baseline()
    # `git ls-tree` runs outside the global lock; the lock is re-taken only to
    # record the observation and categorize. A path a concurrent call added in
    # between is looked up on the next pass.
    preexisting_paths = set(initial.status)
    queried: set[str] = set()
    for attempt in range(1, _DELTA_LOOKUP_ATTEMPTS + 1):
        with _LOCK:
            baseline = _require_baseline_locked(baseline_id.strip())
            if baseline is not observed:
                raise _missing_baseline()
            pending = sorted(_delta_candidates(baseline, current) - preexisting_paths - queried)
            if not pending or initial.head is None or attempt == _DELTA_LOOKUP_ATTEMPTS:
                # The last attempt (a repeated race) finishes its lookup under the lock.
                preexisting_paths |= _preexisting_at_head(initial, pending, workspace)
                _record_between_calls(baseline, current)
                baseline.last_observed = current
                payload = _build_delta(baseline, current, preexisting_paths=preexisting_paths)
                return ToolHandlerResult(
                    output=json.dumps(payload, indent=2), success=True, metadata=payload
                )
        preexisting_paths |= _preexisting_at_head(initial, pending, workspace)
        queried.update(pending)
    raise AssertionError("unreachable: the last attempt always returns")  # pragma: no cover


def _delta_candidates(baseline: WorktreeBaseline, current: WorktreeSnapshot) -> set[str]:
    """Every path the delta may categorize once this observation is recorded."""
    return (
        set(baseline.initial.status)
        | set(current.status)
        | baseline.session_paths
        | baseline.external_paths
        | _changed_paths(baseline.last_observed, current)
    )


def begin_mutation_observation(
    *,
    tool_name: str,
    arguments: dict[str, object],
    workspace: WorkspaceGuard,
) -> MutationObservation | None:
    session_id = _session_id(arguments)
    with _LOCK:
        _expire_locked(time.monotonic())
        active_ids = [
            value for key, value in _ACTIVE_BY_SESSION_REPO.items() if key[0] == session_id
        ]
        if not active_ids:
            return None
        sole_baseline = _BASELINES.get(active_ids[0]) if len(active_ids) == 1 else None
    snapshot = (
        _capture_repo(sole_baseline.initial.repo_root, workspace=workspace)
        if sole_baseline is not None
        else _capture(arguments, workspace)
    )
    key = (session_id, _repo_key(snapshot.repo_root))
    with _LOCK:
        _expire_locked(time.monotonic())
        baseline_id = _ACTIVE_BY_SESSION_REPO.get(key)
        if baseline_id is None:
            return None
        baseline = _BASELINES.get(baseline_id)
        if baseline is None:
            return None
        _record_between_calls(baseline, snapshot)
        baseline.last_observed = snapshot
        return MutationObservation(
            baseline_id=baseline_id,
            before=snapshot,
            background=(
                (tool_name == "run_command" and arguments.get("run_in_background") is True)
                or tool_name == "stop_background_job"
            ),
            tool_name=tool_name,
            operation_id=str(arguments.get("_jenny_operation_id") or "").strip(),
        )


def finish_mutation_observation(
    observation: MutationObservation,
    *,
    workspace: WorkspaceGuard,
    arguments: dict[str, object],
    success: bool = True,
) -> dict[str, object] | None:
    after = _capture_repo(observation.before.repo_root, workspace=workspace)
    with _LOCK:
        baseline = _BASELINES.get(observation.baseline_id)
        if baseline is None:
            return None
        changed = _changed_paths(observation.before, after)
        if observation.background:
            baseline.ambiguous_paths.update(changed)
            baseline.background_active = True
            _append_reason(baseline, "background command may continue changing the worktree")
        else:
            baseline.session_paths.update(changed)
        certainty = "ambiguous_background" if observation.background else "observed_during_call"
        sorted_changed = sorted(changed)
        ledger_entry: dict[str, object] = {
            "operation_id": observation.operation_id or None,
            "tool_name": observation.tool_name,
            "timestamp": time.time(),
            "changed_paths": sorted_changed[:MAX_OPERATION_LEDGER_PATHS],
            "changed_path_count": len(sorted_changed),
            "changed_paths_truncated": len(sorted_changed) > MAX_OPERATION_LEDGER_PATHS,
            "certainty": certainty,
            "success": success,
        }
        baseline.operation_ledger.append(ledger_entry)
        if len(baseline.operation_ledger) > MAX_OPERATION_LEDGER_ENTRIES:
            del baseline.operation_ledger[:-MAX_OPERATION_LEDGER_ENTRIES]
        baseline.last_observed = after
        return ledger_entry


def _reset_worktree_tracking_for_tests() -> None:
    with _LOCK:
        _BASELINES.clear()
        _ACTIVE_BY_SESSION_REPO.clear()


def mark_observation_failure(
    arguments: dict[str, object],
    *,
    reason: str,
    baseline_id: str | None = None,
) -> None:
    session_id = _session_id(arguments)
    with _LOCK:
        targets = (
            [_BASELINES[baseline_id]]
            if baseline_id is not None and baseline_id in _BASELINES
            else [
                baseline
                for baseline in _BASELINES.values()
                if baseline.session_id == session_id
            ]
        )
        for baseline in targets:
            baseline.observation_degraded = True
            _append_reason(baseline, reason)


def _safe_mark_observation_failure(
    arguments: dict[str, object],
    *,
    reason: str,
    baseline_id: str | None = None,
) -> None:
    try:
        mark_observation_failure(arguments, reason=reason, baseline_id=baseline_id)
    except Exception:  # noqa: BLE001 - attribution must never alter the primary result.
        return


def _capture(arguments: dict[str, object], workspace: WorkspaceGuard) -> WorktreeSnapshot:
    return _capture_repo(_repo_root_for(arguments, workspace), workspace=workspace)


def _repo_root_for(arguments: dict[str, object], workspace: WorkspaceGuard) -> Path:
    cwd = _resolve_cwd(arguments, workspace)
    workspace_root = workspace.require_root().resolve()
    repo_root = _find_git_root(cwd, workspace_root)
    if repo_root is None:
        raise ToolExecutionFailure(
            code=CMP_TOOL_PRECONDITION_UNMET,
            message="worktree tracking requires a git repository within the workspace",
            retryable=False,
            error_details={
                "precondition_id": "git_repo",
                "failure_class": "precondition_unmet",
            },
        )
    return repo_root


def _status_snapshot(
    repo_root: Path, *, workspace: WorkspaceGuard | None = None
) -> WorktreeSnapshot:
    """Status and path fingerprints only; HEAD and branch stay unresolved."""
    raw_status = _run_git_raw(
        ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        cwd=repo_root, workspace=workspace,
    )
    status = _parse_porcelain(raw_status)
    if len(status) > MAX_STATUS_PATHS:
        raise _StatusOverLimit(
            code=CMP_TOOL_INVALID_PATH,
            message=f"worktree status exceeds {MAX_STATUS_PATHS} path limit",
            retryable=False,
        )
    return WorktreeSnapshot(
        repo_root=repo_root.resolve(),
        head=None,
        branch=None,
        status=status,
        fingerprints=_fingerprint_status_paths(repo_root, status),
    )


def _capture_repo(repo_root: Path, *, workspace: WorkspaceGuard | None = None) -> WorktreeSnapshot:
    snapshot = _status_snapshot(repo_root, workspace=workspace)
    try:
        head = _run_git(["rev-parse", "--verify", "HEAD"], cwd=repo_root, workspace=workspace)
    except ToolExecutionFailure:
        head = None
    branch = _run_git(["branch", "--show-current"], cwd=repo_root, workspace=workspace)
    return replace(snapshot, head=head, branch=branch or None)


def _parse_porcelain(raw: str) -> dict[str, str]:
    records = raw.split("\0")
    status: dict[str, str] = {}
    index = 0
    while index < len(records):
        record = records[index]
        index += 1
        if not record:
            continue
        if len(record) < MIN_PORCELAIN_RECORD_CHARS:
            raise ToolExecutionFailure(
                code=CMP_TOOL_INVALID_PATH,
                message="git returned malformed worktree status",
                retryable=True,
            )
        state = record[:2]
        path = record[3:].replace("\\", "/")
        if not _is_internal_status_path(path):
            status[path] = state
        if "R" in state or "C" in state:
            if index >= len(records) or not records[index]:
                raise ToolExecutionFailure(
                    code=CMP_TOOL_INVALID_PATH,
                    message="git returned malformed rename status",
                    retryable=True,
                )
            source = records[index].replace("\\", "/")
            index += 1
            if not _is_internal_status_path(source):
                status[source] = state
    return status


def _record_between_calls(baseline: WorktreeBaseline, current: WorktreeSnapshot) -> None:
    changed = _changed_paths(baseline.last_observed, current)
    if baseline.background_active:
        baseline.ambiguous_paths.update(changed)
        if changed:
            _append_reason(baseline, "changes observed after a background command are ambiguous")
    else:
        baseline.external_paths.update(changed)


def _is_internal_status_path(path: str) -> bool:
    return any(path.startswith(prefix) for prefix in _INTERNAL_STATUS_PREFIXES)


def _fingerprint_status_paths(
    repo_root: Path, status: dict[str, str]
) -> dict[str, tuple[int, int] | None]:
    fingerprints: dict[str, tuple[int, int] | None] = {}
    for path in status:
        try:
            file_stat = (repo_root / path).lstat()
        except OSError:
            fingerprints[path] = None
        else:
            fingerprints[path] = (max(file_stat.st_size, 0), max(file_stat.st_mtime_ns, 0))
    return fingerprints


def _session_id(arguments: dict[str, object]) -> str:
    value = arguments.get("_jenny_session_id")
    return str(value).strip() if isinstance(value, str) and value.strip() else _DIRECT_SESSION_ID


def _repo_key(path: Path) -> str:
    return os.path.normcase(str(path))


def _append_reason(baseline: WorktreeBaseline, reason: str) -> None:
    if reason not in baseline.ambiguity_reasons:
        baseline.ambiguity_reasons.append(reason)


def _require_baseline_locked(baseline_id: str) -> WorktreeBaseline:
    _expire_locked(time.monotonic())
    baseline = _BASELINES.get(baseline_id)
    if baseline is None:
        raise _missing_baseline()
    _BASELINES.move_to_end(baseline_id)
    return baseline


def _missing_baseline() -> ToolExecutionFailure:
    return ToolExecutionFailure(
        code=CMP_TOOL_WORKTREE_BASELINE_NOT_FOUND,
        message="worktree baseline is missing or expired; capture a new workspace_change_baseline",
        retryable=False,
    )


def _expire_locked(now: float) -> None:
    expired = [
        key
        for key, item in _BASELINES.items()
        if now - item.created_at > BASELINE_TTL_SECONDS
    ]
    for baseline_id in expired:
        baseline = _BASELINES.pop(baseline_id)
        key = (baseline.session_id, _repo_key(baseline.initial.repo_root))
        _ACTIVE_BY_SESSION_REPO.pop(key, None)


def _evict_locked() -> None:
    while len(_BASELINES) > MAX_BASELINES:
        baseline_id, baseline = _BASELINES.popitem(last=False)
        key = (baseline.session_id, _repo_key(baseline.initial.repo_root))
        _ACTIVE_BY_SESSION_REPO.pop(key, None)
