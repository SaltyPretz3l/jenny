"""Unit tests for row 261 CP4 uncertain-progress detection and single bounded safe recovery."""

from __future__ import annotations

from dataclasses import dataclass

from sidecar.ai.routing.progress_recovery import (
    REPEATED_FAILURE_WINDOW,
    SUPERFICIAL_CYCLE_WINDOW,
    ProgressRecoveryTracker,
)


@dataclass(frozen=True)
class _FakeOutcome:
    tool_name: str
    success: bool
    output: str
    error_code: str = ""
    tool_input: dict[str, object] | None = None
    metadata: dict[str, object] | None = None


def test_repeated_failures_trigger_one_recovery_then_pause() -> None:
    tracker = ProgressRecoveryTracker()
    fail_round = [_FakeOutcome("read_file", False, "ENOENT: missing.txt", error_code="CMP-FS-0001")]

    # First window triggers one bounded recovery.
    assert tracker.record_round(fail_round) is None
    assert tracker.record_round(fail_round) is None
    assert tracker.record_round(fail_round) == "recover"
    assert tracker.recovery_attempted is True

    # Continued failure without progress after recovery triggers pause.
    for _ in range(REPEATED_FAILURE_WINDOW - 1):
        assert tracker.record_round(fail_round) is None
    assert tracker.record_round(fail_round) == "pause"


def test_superficially_varied_zero_progress_loop_recovers_then_pauses() -> None:
    tracker = ProgressRecoveryTracker()
    # First observation on target file is novel progress.
    assert (
        tracker.record_round(
            [_FakeOutcome("grep_search", True, "0 matches", tool_input={"path": "app.py", "pattern": "q0"})]
        )
        is None
    )

    # Subsequent superficially varied queries on the same target returning the exact same empty output
    # count as no-novel rounds: after SUPERFICIAL_CYCLE_WINDOW -> recover once, then pause.
    for i in range(1, SUPERFICIAL_CYCLE_WINDOW):
        assert (
            tracker.record_round(
                [_FakeOutcome("grep_search", True, "0 matches", tool_input={"path": "app.py", "pattern": f"q{i}"})]
            )
            is None
        )
    assert (
        tracker.record_round(
            [_FakeOutcome("grep_search", True, "0 matches", tool_input={"path": "app.py", "pattern": f"q{SUPERFICIAL_CYCLE_WINDOW}"})]
        )
        == "recover"
    )

    for i in range(1, SUPERFICIAL_CYCLE_WINDOW):
        assert (
            tracker.record_round(
                [_FakeOutcome("grep_search", True, "0 matches", tool_input={"path": "app.py", "pattern": f"r{i}"})]
            )
            is None
        )
    assert (
        tracker.record_round(
            [_FakeOutcome("grep_search", True, "0 matches", tool_input={"path": "app.py", "pattern": f"r{SUPERFICIAL_CYCLE_WINDOW}"})]
        )
        == "pause"
    )


def test_genuine_progress_resets_streaks_and_never_pauses() -> None:
    tracker = ProgressRecoveryTracker()
    for i in range(20):
        # Distinct successful observations or writes are genuine progress.
        assert tracker.record_round([_FakeOutcome("read_file", True, f"file contents #{i}")]) is None
    assert tracker.record_round([_FakeOutcome("edit_file", True, "updated line 10")]) is None
    assert tracker.recovery_attempted is False
    assert tracker.consecutive_failures == 0
    assert tracker.consecutive_no_novel_rounds == 0


def test_distinct_file_arguments_are_not_false_positive_cycles() -> None:
    tracker = ProgressRecoveryTracker()
    for i in range(12):
        outcome = type(
            "O",
            (),
            {
                "tool_name": "grep_search",
                "success": True,
                "output": "0 matches",
                "arguments": {"path": f"file_{i:02d}.py", "pattern": "needle"},
            },
        )()
        assert tracker.record_round([outcome]) is None
    assert tracker.recovery_attempted is False


def test_uncertain_progress_budget_stop_footer_names_user_options() -> None:
    from types import SimpleNamespace

    from sidecar.ai.routing.budget_stop_details import budget_stop_details

    loop = SimpleNamespace(runtime=SimpleNamespace(tool_calls_consumed=8), outcomes=[])
    footer, event, data = budget_stop_details(loop, "uncertain_progress")
    assert event == "ai.router.uncertain_progress_pause"
    assert data == {"tool_calls_used": 8}
    assert "resume" in footer.lower()
    assert "different approach" in footer.lower()
    assert "stop" in footer.lower()
