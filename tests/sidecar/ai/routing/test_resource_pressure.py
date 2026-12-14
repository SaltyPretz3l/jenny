from __future__ import annotations

import logging
from types import SimpleNamespace

import pytest

from sidecar.ai.routing import resource_pressure
from sidecar.ai.routing.resource_pressure import (
    PressureBackoffDecision,
    apply_tool_pressure_backoff,
    build_resource_pressure_decision,
    build_tool_pressure_backoff_decision,
)
from sidecar.runtime import system_pressure

GIB = 1024**3


def _set_pressure_probes(monkeypatch, *, total_bytes: int, free_bytes: int) -> None:
    monkeypatch.setattr(
        system_pressure.shutil,
        "disk_usage",
        lambda _target: SimpleNamespace(
            total=total_bytes,
            used=total_bytes - free_bytes,
            free=free_bytes,
        ),
    )
    monkeypatch.setattr(
        system_pressure,
        "psutil",
        SimpleNamespace(
            cpu_percent=lambda interval=None: 10.0,
            virtual_memory=lambda: SimpleNamespace(
                total=100 * GIB,
                available=50 * GIB,
                used=50 * GIB,
                percent=50.0,
            ),
        ),
    )


def test_apply_tool_pressure_backoff_sleeps_and_audits_when_pressured() -> None:
    sleeps: list[float] = []
    audits: list[tuple[str, dict[str, object]]] = []
    runtime = SimpleNamespace(
        raise_if_cancelled=lambda: None,
        audit=lambda kind, **payload: audits.append((kind, payload)),
    )
    decision = PressureBackoffDecision(
        should_backoff=True,
        delay_seconds=0.1,
        severity="warning",
        warnings=("cpu_saturation_high",),
        snapshot={"status": "pressured"},
    )

    apply_tool_pressure_backoff(
        tool_name="read_file",
        request_id="req-pressure",
        session_id="session-pressure",
        runtime=runtime,
        decision=decision,
        sleep=sleeps.append,
    )

    assert sleeps == [0.1]
    assert audits
    assert audits[0][0] == "tool_pressure_backoff"
    assert audits[0][1]["tool_name"] == "read_file"


def test_resource_pressure_decision_disables_only_on_explicit_flag_false(tmp_path) -> None:
    enabled = SimpleNamespace(feature_flags={})
    disabled = SimpleNamespace(feature_flags={"resource_discipline": False})

    assert build_resource_pressure_decision(config=enabled, root=tmp_path).status != "disabled"
    assert build_resource_pressure_decision(config=disabled, root=tmp_path).status == "disabled"


def test_ratio_only_disk_pressure_is_mild_without_backoff_or_warning(
    monkeypatch,
    tmp_path,
    caplog,
) -> None:
    _set_pressure_probes(monkeypatch, total_bytes=999 * GIB, free_bytes=48 * GIB)
    runtime = SimpleNamespace(
        raise_if_cancelled=lambda: None,
        audit=lambda *_args, **_kwargs: None,
    )
    sleeps: list[float] = []
    decision = build_tool_pressure_backoff_decision(
        config=SimpleNamespace(feature_flags={}),
        root=tmp_path,
    )
    caplog.set_level(logging.INFO, logger=resource_pressure.__name__)

    for tool_name in ("read_file", "search_files"):
        apply_tool_pressure_backoff(
            tool_name=tool_name,
            request_id="req-ratio-only",
            session_id="session-pressure",
            runtime=runtime,
            decision=decision,
            sleep=sleeps.append,
        )

    records = [record for record in caplog.records if record.name == resource_pressure.__name__]
    assert decision.severity == "mild"
    assert decision.should_backoff is False
    assert decision.delay_seconds == 0.0
    assert sleeps == []
    assert [record.levelno for record in records] == [logging.INFO]


@pytest.mark.parametrize(
    ("total_bytes", "free_bytes"),
    [
        (999 * GIB, int(1.5 * GIB)),
        (20 * GIB, int(1.5 * GIB)),
    ],
)
def test_low_disk_bytes_keep_severe_backoff_and_warning(
    monkeypatch,
    tmp_path,
    caplog,
    total_bytes: int,
    free_bytes: int,
) -> None:
    _set_pressure_probes(
        monkeypatch,
        total_bytes=total_bytes,
        free_bytes=free_bytes,
    )
    sleeps: list[float] = []
    decision = build_tool_pressure_backoff_decision(
        config=SimpleNamespace(feature_flags={}),
        root=tmp_path,
    )
    caplog.set_level(logging.WARNING, logger=resource_pressure.__name__)

    apply_tool_pressure_backoff(
        tool_name="read_file",
        request_id="req-low-bytes",
        session_id="session-pressure",
        runtime=None,
        decision=decision,
        sleep=sleeps.append,
    )

    records = [record for record in caplog.records if record.name == resource_pressure.__name__]
    assert decision.severity == "severe"
    assert decision.should_backoff is True
    assert decision.delay_seconds == 0.25
    assert sleeps == [0.25]
    assert [record.levelno for record in records] == [logging.WARNING]


@pytest.mark.parametrize(
    "tool_name",
    [
        "read_file",
        "grep_search",
        "glob_files",
        "list_dir",
        "git_log",
        "tool_search",
        "check_background_job",
        "edit_file",
        "write_file",
        "todo_write",
    ],
)
def test_lightweight_read_tools_skip_pressure_backoff_and_probes(
    monkeypatch,
    tmp_path,
    tool_name: str,
) -> None:
    def _should_not_probe(*_args, **_kwargs):
        raise AssertionError("lightweight tool should skip pressure probes")

    monkeypatch.setattr(system_pressure.shutil, "disk_usage", _should_not_probe)
    sleeps: list[float] = []
    decision = build_tool_pressure_backoff_decision(
        config=SimpleNamespace(feature_flags={}),
        root=tmp_path,
        tool_name=tool_name,
    )
    apply_tool_pressure_backoff(
        tool_name=tool_name,
        request_id="req-lightweight",
        session_id="session-pressure",
        runtime=None,
        decision=decision,
        sleep=sleeps.append,
    )

    assert decision.should_backoff is False
    assert decision.delay_seconds == 0.0
    assert decision.snapshot == {"status": "skipped_lightweight_tool"}
    assert sleeps == []


@pytest.mark.parametrize("tool_name", ["run_command", "delegate"])
def test_heavy_and_mutating_tools_keep_pressure_backoff(
    monkeypatch,
    tmp_path,
    tool_name: str,
) -> None:
    _set_pressure_probes(monkeypatch, total_bytes=20 * GIB, free_bytes=int(1.5 * GIB))
    decision = build_tool_pressure_backoff_decision(
        config=SimpleNamespace(feature_flags={}),
        root=tmp_path,
        tool_name=tool_name,
    )

    assert decision.severity == "severe"
    assert decision.should_backoff is True
    assert decision.delay_seconds == 0.25



def _backoff_runtime() -> SimpleNamespace:
    return SimpleNamespace(
        raise_if_cancelled=lambda: None,
        audit=lambda *_args, **_kwargs: None,
    )


def _backoff_decision(*warnings: str) -> PressureBackoffDecision:
    return PressureBackoffDecision(
        should_backoff=True,
        delay_seconds=0.1,
        severity="warning",
        warnings=warnings,
        snapshot={"status": "pressured"},
    )


def test_repeated_backoff_for_the_same_warning_set_warns_once_per_turn(caplog) -> None:
    runtime = _backoff_runtime()
    caplog.set_level(logging.DEBUG, logger=resource_pressure.__name__)

    for tool_name in ("run_command", "delegate", "run_command"):
        apply_tool_pressure_backoff(
            tool_name=tool_name,
            request_id="req-once",
            session_id="session-pressure",
            runtime=runtime,
            decision=_backoff_decision("cpu_saturation_high"),
            sleep=lambda _seconds: None,
        )

    records = [r for r in caplog.records if r.name == resource_pressure.__name__]
    assert [r.levelno for r in records] == [logging.WARNING, logging.DEBUG, logging.DEBUG]


def test_a_new_warning_set_warns_again_and_a_new_turn_resets_the_memo(caplog) -> None:
    caplog.set_level(logging.DEBUG, logger=resource_pressure.__name__)
    first_turn = _backoff_runtime()
    for warnings in (("cpu_saturation_high",), ("memory_available_low",), ("cpu_saturation_high",)):
        apply_tool_pressure_backoff(
            tool_name="run_command",
            request_id="req-sets",
            session_id="session-pressure",
            runtime=first_turn,
            decision=_backoff_decision(*warnings),
            sleep=lambda _seconds: None,
        )
    apply_tool_pressure_backoff(
        tool_name="run_command",
        request_id="req-next",
        session_id="session-pressure",
        runtime=_backoff_runtime(),
        decision=_backoff_decision("cpu_saturation_high"),
        sleep=lambda _seconds: None,
    )

    records = [r for r in caplog.records if r.name == resource_pressure.__name__]
    assert [r.levelno for r in records] == [
        logging.WARNING,
        logging.WARNING,
        logging.DEBUG,
        logging.WARNING,
    ]
