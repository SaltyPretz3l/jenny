"""Worktree observation at the tool-dispatch seam.

``run_with_worktree_observation`` wraps one handler: it records the call against a
live baseline (``worktree_change_tracking``) and, for foreground shell tools, takes a
status snapshot and bounded preimages before the call and reports
``workspace_changed`` evidence, path-only diffs and a ``scripted_change_review``
after it. Every step is fail-soft: evidence never alters the tool outcome."""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Callable, TypeVar

from sidecar.ai.tools.builtins import scripted_change_capture as scripted
from sidecar.ai.tools.builtins import worktree_change_tracking as _tracking
from sidecar.ai.tools.builtins.git_ops import _run_git_raw
from sidecar.ai.tools.builtins.worktree_change_tracking import (
    MutationObservation,
    _fingerprint_status_paths,
    _repo_root_for,
    _status_snapshot,
    _StatusOverLimit,
)
from sidecar.ai.tools.builtins.worktree_delta import _changed_paths
from sidecar.ai.tools.builtins.worktree_shell_evidence import (
    MAX_STRAY_NOTE_ENTRIES,
    call_outcome,
    created_untracked_entries,
    diff_id_prefix_for,
    failure_outcome,
    model_notes,
    shell_change_evidence_enabled,
    with_model_notes,
)
from sidecar.ai.tools.builtins.worktree_shell_evidence import (
    is_cache_path as _is_cache_path,
)
from sidecar.ai.tools.contracts import (
    TOOL_FAILURE_RESULT_METADATA_KEYS,
    ToolExecutionFailure,
    ToolHandlerResult,
)

if TYPE_CHECKING:
    from pathlib import Path

    from sidecar.ai.tools.builtins.worktree_change_tracking import WorktreeSnapshot
    from sidecar.ai.tools.workspace import WorkspaceGuard

# TR-015 / row 34: these foreground tools get the shell change-evidence probe,
# which also captures user-only diffs and a ``scripted_change_review`` record.
_SHELL_EVIDENCE_TOOLS = frozenset({"run_command", "run_temp_script", "python_execute"})
_T = TypeVar("_T")
# `git`, `git.exe`, `"git"`; not "digit", ".gitignore" or "github".
_GIT_WORD_RE = re.compile(r"(?<![\w.])git(?![\w-])")


@dataclass(frozen=True)
class _ShellProbe:
    """Pre-call state for one foreground shell call, or why it is not observed."""

    before: WorktreeSnapshot | None
    preimages: dict[str, scripted.FileContent] = field(default_factory=dict)
    state: str = scripted.STATE_OBSERVED
    reason: str | None = None
    diff_id_prefix: str = "scripted:call"
    # The turn's restore point routing handed this call (row 34 S5), if any.
    restore_point: dict[str, str] | None = None
    # A call whose text names git resolves HEAD on both sides; None before is an
    # unborn branch (or a failed read), so a first commit still reports its HEAD.
    watch_head: bool = False
    head_before: str | None = None


def run_with_worktree_observation(  # noqa: PLR0913 - dispatch context is explicit.
    *,
    side_effecting: bool,
    tool_name: str,
    arguments: dict[str, object],
    workspace: WorkspaceGuard,
    handler: Callable[[], _T],
    logger: logging.Logger,
) -> _T:
    """Run one handler with fail-soft worktree observation at the dispatch seam."""
    observation = None
    if side_effecting:
        try:
            observation = _tracking.begin_mutation_observation(
                tool_name=tool_name, arguments=arguments, workspace=workspace
            )
        except Exception as error:  # noqa: BLE001 - attribution must not alter the tool outcome.
            _tracking._safe_mark_observation_failure(arguments, reason="pre-observation failed")
            logger.warning(
                "worktree attribution pre-observation failed",
                extra={"tool_name": tool_name, "error_type": type(error).__name__},
            )
    # A live baseline's pre-call snapshot doubles as the probe's before state.
    shell_probe = _begin_shell_change_probe(
        tool_name, arguments, workspace,
        before=observation.before if isinstance(observation, MutationObservation) else None,
    )
    try:
        result = handler()
    except BaseException as error:
        _finish_observation_fail_soft(
            observation=observation,
            arguments=arguments,
            workspace=workspace,
            success=False,
            tool_name=tool_name,
            logger=logger,
        )
        if shell_probe is not None and isinstance(error, ToolExecutionFailure):
            _attach_failure_evidence(error, shell_probe, workspace)
        raise
    attribution = _finish_observation_fail_soft(
        observation=observation,
        arguments=arguments,
        workspace=workspace,
        success=bool(getattr(result, "success", True)),
        tool_name=tool_name,
        logger=logger,
    )
    evidence: dict[str, object] = {}
    if attribution is not None:
        evidence["worktree_observation"] = attribution
    if not isinstance(result, ToolHandlerResult):
        return result
    output = result.output
    if shell_probe is not None:
        shell_evidence, notes = _finish_shell_change_probe(
            shell_probe, workspace, call_outcome(result)
        )
        evidence.update(shell_evidence)
        output = with_model_notes(output, notes)
    if not evidence:
        return result
    return replace(result, output=output, metadata={**result.metadata, **evidence})


def _begin_shell_change_probe(
    tool_name: str,
    arguments: dict[str, object],
    workspace: WorkspaceGuard,
    *,
    before: WorktreeSnapshot | None = None,
) -> _ShellProbe | None:
    """Status snapshot and bounded preimages before a foreground shell tool.

    Consumers (the write-progress streak, the verification gate) treat a command
    as a save only on ``workspace_changed`` evidence. No git repository, a
    background job, or any probe failure yields no evidence rather than a
    guess; the review record says which case applies.
    """
    if tool_name not in _SHELL_EVIDENCE_TOOLS:
        return None
    probe = _shell_probe_state(arguments, workspace, before)
    return replace(probe, restore_point=scripted.restore_point_argument(arguments))


def _shell_probe_state(
    arguments: dict[str, object], workspace: WorkspaceGuard, before: WorktreeSnapshot | None
) -> _ShellProbe:
    if arguments.get("run_in_background") is True:
        return _ShellProbe(None, state=scripted.STATE_UNAVAILABLE, reason="background")
    if not shell_change_evidence_enabled():
        return _ShellProbe(None, state=scripted.STATE_UNAVAILABLE, reason="disabled")
    if workspace.root is None:
        return _ShellProbe(None, state=scripted.STATE_UNSUPPORTED, reason="no_workspace")
    try:
        if before is None:
            before = _status_snapshot(_repo_root_for(arguments, workspace), workspace=workspace)
    except Exception as error:  # noqa: BLE001 - evidence is optional; the tool result is primary.
        state, reason = _probe_failure(error)
        return _ShellProbe(None, state=state, reason=reason)
    return _ShellProbe(
        before,
        preimages=_capture_preimages_fail_soft(before, workspace),
        diff_id_prefix=diff_id_prefix_for(arguments),
        watch_head=(watch := _names_git(arguments)),
        head_before=_head_fail_soft(before.repo_root, workspace) if watch else None,
    )


def _names_git(arguments: dict[str, object]) -> bool:
    """Only a call that names git pays for resolving HEAD (one rev-parse each side)."""
    return any(
        isinstance(value := arguments.get(key), str) and _GIT_WORD_RE.search(value) is not None
        for key in ("command", "script", "code")
    )


def _head_fail_soft(repo_root: Path, workspace: WorkspaceGuard) -> str | None:
    try:
        head = _run_git_raw(["rev-parse", "--verify", "-q", "HEAD"], cwd=repo_root,
                            workspace=workspace).strip()
    except Exception:  # noqa: BLE001 - an unborn branch or a git failure: no HEAD fact.
        return None
    return head or None


def _probe_failure(error: Exception) -> tuple[str, str]:
    if isinstance(error, _StatusOverLimit):
        return scripted.STATE_UNAVAILABLE, "status_over_limit"
    if getattr(error, "precondition_id", "") == "git_repo":
        return scripted.STATE_UNSUPPORTED, "not_git"
    return scripted.STATE_UNAVAILABLE, "probe_failed"


def _capture_preimages_fail_soft(
    before: WorktreeSnapshot, workspace: WorkspaceGuard
) -> dict[str, scripted.FileContent]:
    """In-memory preimages of paths dirty or untracked before the call."""
    try:
        return scripted.capture_preimages(
            before.repo_root,
            workspace.require_root().resolve(),
            [path for path in before.status if not _is_cache_path(path)],
        )
    except Exception:  # noqa: BLE001 - missing preimages degrade to summary-only diffs.
        return {}


def _attach_failure_evidence(
    error: ToolExecutionFailure, probe: _ShellProbe, workspace: WorkspaceGuard
) -> None:
    """Review evidence of a call that raised, on ``error.result_metadata``.

    The model-facing message gains only the path-only scripted-edit line.
    """
    try:
        evidence, notes = _finish_shell_change_probe(probe, workspace, failure_outcome(error))
    except Exception:  # noqa: BLE001 - the raised error stays the primary outcome.
        return
    carried = {key: evidence[key] for key in TOOL_FAILURE_RESULT_METADATA_KEYS if key in evidence}
    error.result_metadata = {**getattr(error, "result_metadata", {}), **carried}
    note = dict(notes).get("scripted_edit_note")
    if note:
        error.message = f"{error.message}\n{note}" if error.message else note


def _finish_shell_change_probe(
    probe: _ShellProbe, workspace: WorkspaceGuard, outcome: str
) -> tuple[dict[str, object], list[tuple[str, str]]]:
    """Metadata evidence plus model notes (paths only) for one finished call."""
    before, point = probe.before, probe.restore_point
    if before is None:
        review = scripted.build_review(
            state=probe.state, reason=probe.reason, call_outcome=outcome, restore_point=point
        )
        return {"scripted_change_review": review}, []
    try:
        after = _status_snapshot(before.repo_root, workspace=workspace)
        changed = sorted(
            path for path in _changed_paths(before, after) if not _is_cache_path(path)
        )
        source_paths = [path for path in changed if _is_source_change(before, after, path)]
        created_untracked = created_untracked_entries(before, after, changed)
    except Exception as error:  # noqa: BLE001 - evidence is optional; the tool result is primary.
        state, reason = _probe_failure(error)
        review = scripted.build_review(
            state=state, reason=reason, call_outcome=outcome, restore_point=point
        )
        return {"scripted_change_review": review}, []
    diffs = _scripted_diffs_fail_soft(probe, before, after, changed, workspace)
    evidence: dict[str, object] = {
        "workspace_changed": bool(changed),
        "source_changed": bool(source_paths),
    }
    if probe.watch_head:
        # HEAD moved while the call ran: the one git fact the model may read as a
        # commit (session review 2026-12-15). Another process may have moved it.
        head_after = _head_fail_soft(before.repo_root, workspace)
        if head_after and head_after != probe.head_before:
            evidence["git_head_moved_to"] = head_after[:12]
    if diffs.diffs:
        evidence["diffs"] = diffs.diffs
    evidence["scripted_change_review"] = scripted.build_review(
        state=scripted.observed_state(diffs), call_outcome=outcome,
        changed_paths=changed, diffs=diffs, restore_point=point,
    )
    notes = model_notes(before, after, source_paths, created_untracked)
    if created_untracked:
        evidence["created_untracked_paths"] = list(created_untracked[:MAX_STRAY_NOTE_ENTRIES])
    return evidence, notes


def _scripted_diffs_fail_soft(
    probe: _ShellProbe,
    before: WorktreeSnapshot,
    after: WorktreeSnapshot,
    changed: list[str],
    workspace: WorkspaceGuard,
) -> scripted.ScriptedDiffs:
    try:
        return scripted.build_scripted_diffs(
            repo_root=before.repo_root,
            workspace_root=workspace.require_root().resolve(),
            changed=changed,
            before_status=before.status,
            after_status=after.status,
            preimages=probe.preimages,
            run_git=lambda args: _run_git_raw(args, cwd=before.repo_root, workspace=workspace),
            diff_id_prefix=probe.diff_id_prefix,
        )
    except Exception:  # noqa: BLE001 - the changed paths are still reported.
        return scripted.summary_only_diffs(changed, probe.diff_id_prefix, "unknown")


def _is_source_change(before: WorktreeSnapshot, after: WorktreeSnapshot, path: str) -> bool:
    """Content changed and the path is tracked, or untracked with a source suffix.

    A status change with unchanged bytes is an index-only transition. A path
    that left status (committed or cleaned) is compared against a fresh lstat.
    A path that was clean (or absent) before and is in status now differs from
    HEAD because of this call, also when the same command staged it.
    """
    before_state, after_state = before.status.get(path), after.status.get(path)
    if before_state is not None:
        if after_state is not None:
            after_print = after.fingerprints.get(path)
        else:
            after_print = _fingerprint_status_paths(after.repo_root, {path: ""})[path]
        if before.fingerprints.get(path) == after_print:
            return False
    tracked = "??" not in (before_state, after_state)
    return tracked or scripted.is_source_like(path)


def _finish_observation_fail_soft(  # noqa: PLR0913 - dispatch evidence context.
    *,
    observation: MutationObservation | None,
    arguments: dict[str, object],
    workspace: WorkspaceGuard,
    success: bool,
    tool_name: str,
    logger: logging.Logger,
) -> dict[str, object] | None:
    if observation is None:
        return None
    try:
        return _tracking.finish_mutation_observation(
            observation,
            workspace=workspace,
            arguments=arguments,
            success=success,
        )
    except Exception as error:  # noqa: BLE001 - attribution is secondary evidence.
        _tracking._safe_mark_observation_failure(
            arguments,
            baseline_id=getattr(observation, "baseline_id", None),
            reason="post-observation failed",
        )
        logger.warning(
            "worktree attribution post-observation failed",
            extra={"tool_name": tool_name, "error_type": type(error).__name__},
        )
        return None
