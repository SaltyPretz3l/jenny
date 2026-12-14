"""The background-job registry can be read per workspace store (B3S-4)."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from sidecar.ai.tools import distill
from sidecar.ai.tools.builtins import (
    shell,
    shell_background,
    shell_background_jobs,
    shell_background_process,
    shell_background_results,
)


def test_harness_background_spawn_environment(monkeypatch, tmp_path):
    calls = []
    def spawn(*args, **kwargs):
        calls.append(kwargs)
        return SimpleNamespace(process=object())
    monkeypatch.setattr(shell_background._owned_process, "get_owned_process_service",
                        lambda: SimpleNamespace(spawn=spawn))
    monkeypatch.setenv("GIT_EDITOR", "code --wait")
    shell_background_process._spawn_background_process(["git", "status"], cwd=tmp_path)
    assert calls[0]["env"]["GIT_EDITOR"] == "false"
    assert calls[0]["env"] == shell._shell_environment()
    # 2026-12-14 review F4: a command that needs approval and never names git
    # (a test suite) keeps the repository's own diff settings.
    monkeypatch.setenv("GIT_EXTERNAL_DIFF", "inherited")
    shell_background_process._spawn_background_process(
        ["cmd.exe", "/d", "/s", "/c", "npm run test:js:stable"], cwd=tmp_path)
    assert calls[1]["env"]["GIT_EXTERNAL_DIFF"] == "inherited"
    assert calls[1]["env"] == shell._shell_environment(guard_external_diff=False)


@pytest.mark.parametrize("failed", [True, False])
def test_harness_background_output_edges_fit_status_schema(tmp_path, failed):
    text = "FIRST\n" + "x" * 30_000 + "\nLAST"
    store = shell_background.GuardedWorkspaceStore(tmp_path)
    ref = store.resolve(shell_background.WorkspaceStoreKind.TOOL_RESULTS, "abc123abc123")
    status = shell_background_results._build_terminal_status(
        job_id="abc123abc123", state="failed" if failed else "completed",
        exit_code=1 if failed else 0, stdout=text, stderr="",
        store=store, job_ref=ref,
    )
    assert status["stdout"].startswith("FIRST\n")
    assert status["stdout"].endswith("\nLAST") is True
    marker = f"\n...[middle truncated; full output: {status['full_output_path']}]\n"
    head, tail = status["stdout"].split(marker)
    ratio = 0.3 if failed else 0.7
    assert len(head) == int((len(head) + len(tail)) * ratio)
    assert shell_background._write_status(store, ref, status)
    loaded = shell_background.read_background_job(tmp_path, "abc123abc123")
    assert loaded["stdout"] == status["stdout"]
    assert "LAST" in Path(loaded["full_output_path"]).read_text(encoding="utf-8")


def test_active_job_ids_filters_by_workspace_store_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        shell_background_jobs,
        "_active_jobs",
        {"aaaaaaaaaaaa": object(), "bbbbbbbbbbbb": object(), "cccccccccccc": object()},
    )
    monkeypatch.setattr(
        shell_background_jobs,
        "_active_job_store_keys",
        {"aaaaaaaaaaaa": "key-a", "bbbbbbbbbbbb": "key-b"},
    )

    assert shell_background.active_job_ids() == ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"]
    assert shell_background.active_job_ids(store_key="key-a") == ["aaaaaaaaaaaa"]
    # A job with no recorded owner is never attributed to a workspace.
    assert shell_background.active_job_ids(store_key="key-c") == []


def test_background_jobs_leave_one_owned_process_slot_for_foreground_commands(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from sidecar.ai.error_codes import CMP_TOOL_CAP_EXCEEDED
    from sidecar.ai.tools.builtins import owned_process
    from sidecar.ai.tools.contracts import ToolExecutionFailure

    cap = shell_background_jobs.MAX_BACKGROUND_JOBS
    assert cap == max(1, owned_process.DEFAULT_MAX_ACTIVE_PROCESSES - 1)
    assert cap < owned_process.DEFAULT_MAX_ACTIVE_PROCESSES
    monkeypatch.setattr(
        shell_background_jobs, "_active_jobs", {f"{index:012x}": object() for index in range(cap)}
    )
    monkeypatch.setattr(shell_background_jobs, "_background_capacity", shell_background_jobs._BackgroundCapacity())

    with pytest.raises(ToolExecutionFailure) as raised:
        shell_background_jobs._reserve_background_slot()

    assert raised.value.code == CMP_TOOL_CAP_EXCEEDED


_WARNING = (
    "tests/test_a.py::test_one\n  /venv/lib/pytest_asyncio.py:12: PytestDeprecationWarning: "
    "the event loop fixture is deprecated\n    warnings.warn(\n"
)
_FAILED_PYTEST_RUN = (
    "============================= test session starts =============================\n"
    + "\n".join(f"tests/test_{i}.py .....                     [ {i}%]" for i in range(120))
    + "\n" + _WARNING * 8
    + "=================================== FAILURES ===================================\n"
    ">       assert compute() == 42\n"
    "E       assert 0 == 42\n"
    "tests/test_x.py:9: AssertionError\n"
    "========================= 1 failed, 39 passed in 0.10s =========================\n"
)


@pytest.fixture
def distill_on():
    distill.configure_distill({"tools_distill_enabled": True})
    yield
    distill.configure_distill(None)


def _terminal_status(tmp_path, *, command, stdout, exit_code=1, state="failed"):
    store = shell_background.GuardedWorkspaceStore(tmp_path)
    ref = store.resolve(shell_background.WorkspaceStoreKind.TOOL_RESULTS, "abc123abc123")
    return shell_background_results._build_terminal_status(
        job_id="abc123abc123", state=state, exit_code=exit_code, stdout=stdout, stderr="",
        store=store, job_ref=ref, command=command,
    )


def test_background_status_distills_model_facing_output_and_keeps_raw_capture(
    tmp_path, distill_on,
):
    status = _terminal_status(tmp_path, command="pytest -q", stdout=_FAILED_PYTEST_RUN)

    assert status["stdout"].count("PytestDeprecationWarning") < 8
    assert "tests/test_20.py" not in status["stdout"]
    assert "E       assert 0 == 42" in status["stdout"]
    assert "1 failed, 39 passed in 0.10s" in status["stdout"]
    assert "lines omitted" in status["stdout"]
    assert "{jenny_full_output_path}" not in status["stdout"]
    assert f"full output: {status['full_output_path']}" in status["stdout"]
    raw = Path(status["full_output_path"]).read_text(encoding="utf-8")
    assert raw == f"STDOUT:\n{_FAILED_PYTEST_RUN}"


def test_background_status_is_raw_when_distillation_is_off(tmp_path):
    status = _terminal_status(tmp_path, command="pytest -q", stdout=_FAILED_PYTEST_RUN)

    assert status["stdout"].count("PytestDeprecationWarning") == 8
    assert "tests/test_20.py" in status["stdout"]


def test_background_status_without_a_matching_filter_is_untouched(tmp_path, distill_on):
    text = "plain line\n" * 600
    status = _terminal_status(tmp_path, command="ls -la", stdout=text, exit_code=0, state="completed")

    assert status["stdout"] == text


def test_background_status_is_raw_when_the_capture_cannot_be_written(
    tmp_path, distill_on, monkeypatch,
):
    from sidecar.ai.tools.contracts import ToolExecutionFailure

    def refuse(*_args, **_kwargs):
        raise ToolExecutionFailure(code="CMP-TOOL-0001", message="refused", retryable=False)

    monkeypatch.setattr(shell_background.GuardedWorkspaceStore, "write_text_atomic", refuse)
    status = _terminal_status(tmp_path, command="pytest -q", stdout=_FAILED_PYTEST_RUN)

    assert "full_output_path" not in status
    assert "{jenny_full_output_path}" not in status["stdout"]
    assert status["stdout"].count("PytestDeprecationWarning") == 8


def test_point_markers_at_capture_fills_the_placeholder_or_falls_back_to_raw():
    from sidecar.ai.tools.builtins import shell_harness

    marker = "[3 lines omitted; full output: {jenny_full_output_path}]"
    assert shell_harness.point_markers_at_capture((marker, ""), ("raw", "raw-err"), "/x/out.txt") == (
        "[3 lines omitted; full output: /x/out.txt]", "",
    )
    assert shell_harness.point_markers_at_capture((marker, ""), ("raw", "raw-err"), None) == (
        "raw", "raw-err",
    )
