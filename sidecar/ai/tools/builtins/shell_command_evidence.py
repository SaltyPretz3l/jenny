"""What a finished run_command reports about itself besides its output: the
owned process tree's cleanup verdict, the bounded-capture counters and the git
operations it performed (when git tracking is on)."""

from __future__ import annotations

from sidecar.ai.tools.builtins.git_tracking import detect_git_operations
from sidecar.ai.tools.builtins.owned_process import (
    OwnedProcessCleanupVerdict,
    OwnedProcessResult,
)
from sidecar.ai.tools.builtins.settings import _FEATURE_FLAGS


def _git_tracking_enabled() -> bool:
    return _FEATURE_FLAGS.get("git_tracking", False)


def _resource_cleanup_metadata(completed: object) -> dict[str, object]:
    verdict = getattr(completed, "cleanup_verdict", None)
    if not isinstance(verdict, OwnedProcessCleanupVerdict):
        verdict = OwnedProcessCleanupVerdict(
            cleanup="uncertain",
            process_tree_terminated=False,
            output_readers_terminated=False,
            reason="cleanup_evidence_unavailable",
        )
    return verdict.metadata()


def _capture_counters(completed: OwnedProcessResult) -> tuple[dict[str, int] | None, bool]:
    captured_output = getattr(completed, "output", None)
    output_counters = (
        captured_output.counters()
        if captured_output is not None and hasattr(captured_output, "counters")
        else None
    )
    output_truncated = bool(
        (
            captured_output is not None
            and getattr(captured_output, "truncated", False)
        )
        or getattr(completed, "drain_incomplete", False)
    )
    return output_counters, output_truncated


def _attach_git_operations(
    payload: dict[str, object],
    metadata: dict[str, object],
    command: str,
    raw_stdout: str,
    raw_stderr: str,
) -> None:
    if _git_tracking_enabled():
        git_ops = detect_git_operations(command, raw_stdout, raw_stderr)
        if git_ops:
            ops_data: object = [
                {
                    "kind": op.kind,
                    "branch": op.branch,
                    "sha": op.sha,
                    "pr_number": op.pr_number,
                    "pr_url": op.pr_url,
                    "summary": op.summary,
                }
                for op in git_ops
            ]
            payload["git_operations"] = ops_data
            metadata["git_operations"] = ops_data
