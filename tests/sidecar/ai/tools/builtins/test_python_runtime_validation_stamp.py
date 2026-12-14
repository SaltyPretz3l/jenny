# new-test-file: test_python_runtime_interpreter.py is past 600 lines
"""A restart stops paying the managed-Python import check when nothing changed."""

from __future__ import annotations

import json
import logging
import os
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from sidecar.ai.tools.builtins.python_runtime import (
    base_interpreter,
    interpreter,
    runtime_venv_create,
    runtime_wheelhouse,
    tool,
    validation_stamp,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace import WorkspaceGuard

_STAMP = validation_stamp.STAMP_FILENAME


def _ready_venv(tmp_path: Path) -> tuple[dict[str, str], Path, Path]:
    """A venv tree the readiness gate accepts, minus the import check itself."""
    venv_root = tmp_path / "runtime"
    venv_dir = venv_root / "venv"
    python_path = interpreter._venv_python(venv_dir)
    python_path.parent.mkdir(parents=True)
    python_path.write_text("", encoding="utf-8")
    (venv_dir / "Lib" / "site-packages").mkdir(parents=True)
    (venv_dir / "pyvenv.cfg").write_text("home = elsewhere\n", encoding="utf-8")
    config = {"tools_python_runtime_root": str(venv_root)}
    interpreter._write_runtime_marker(
        interpreter._ready_marker(venv_dir),
        interpreter_identity="3.13.14",
        requirements_fingerprint=runtime_wheelhouse._runtime_requirements_fingerprint(config),
    )
    return config, venv_dir, python_path


def _count_validations(monkeypatch: pytest.MonkeyPatch, *, passes: bool = True) -> list[Path]:
    validated: list[Path] = []

    def fake_validate(candidate: Path, *_args: object, **_kwargs: object) -> bool:
        validated.append(candidate)
        return passes

    monkeypatch.setattr(interpreter, "_validate_runtime_imports", fake_validate)
    return validated


def _new_process_ensure(config: dict[str, str]) -> Path:
    interpreter._READY_VENV_CACHE.clear()  # a new sidecar process starts cold
    return interpreter.ensure_runtime_venv(config)


def test_a_second_process_skips_the_import_check_when_nothing_changed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    config, _venv_dir, python_path = _ready_venv(tmp_path)
    validated = _count_validations(monkeypatch)

    with caplog.at_level(logging.DEBUG, logger=interpreter.logger.name):
        assert _new_process_ensure(config) == python_path
        assert _new_process_ensure(config) == python_path

    assert validated == [python_path]
    skipped = [
        record
        for record in caplog.records
        if getattr(record, "event", "") == "ai.tools.python_runtime.import_validation.skipped"
    ]
    assert len(skipped) == 1
    assert str(tmp_path) not in skipped[0].getMessage() + str(getattr(skipped[0], "data", ""))


def _tamper_stamp_key(venv_dir: Path, field: str, value: object) -> None:
    path = venv_dir / _STAMP
    payload = json.loads(path.read_text(encoding="utf-8"))
    payload["key"][field] = value
    path.write_text(json.dumps(payload), encoding="utf-8")


def _bump_mtime(path: Path) -> None:
    stat = path.stat()
    os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 5_000_000_000))


@pytest.mark.parametrize(
    "change",
    ["fingerprint", "interpreter_mtime", "config_mtime", "site_packages_mtime", "interpreter_path"],
)
def test_each_part_of_the_stamp_key_forces_the_import_check(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    config, venv_dir, python_path = _ready_venv(tmp_path)
    validated = _count_validations(monkeypatch)
    _new_process_ensure(config)
    assert validated == [python_path]
    assert (venv_dir / _STAMP).is_file()

    if change == "fingerprint":
        _tamper_stamp_key(venv_dir, "requirements_fingerprint", "0" * 64)
    elif change == "interpreter_path":
        _tamper_stamp_key(venv_dir, "interpreter", str(tmp_path / "elsewhere" / "python.exe"))
    elif change == "interpreter_mtime":
        _bump_mtime(python_path)
    elif change == "config_mtime":
        _bump_mtime(venv_dir / "pyvenv.cfg")
    else:
        _bump_mtime(venv_dir / "Lib" / "site-packages")

    _new_process_ensure(config)

    assert validated == [python_path, python_path]
    # The pass that ran rewrote the stamp for the tree as it is now.
    _new_process_ensure(config)
    assert validated == [python_path, python_path]


@pytest.mark.parametrize(
    "content",
    [
        "",
        "not json",
        "[]",
        '{"schema_version": 1}',
        '{"schema_version": 1, "key": "text"}',
        '{"schema_version": 99, "key": {}}',
        "x" * 10_000,
    ],
)
def test_a_corrupt_stamp_means_the_import_check_runs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, content: str
) -> None:
    config, venv_dir, python_path = _ready_venv(tmp_path)
    (venv_dir / _STAMP).write_text(content, encoding="utf-8")
    validated = _count_validations(monkeypatch)

    _new_process_ensure(config)

    assert validated == [python_path]
    assert json.loads((venv_dir / _STAMP).read_text(encoding="utf-8"))["schema_version"] == 1


def test_a_stamp_that_is_a_directory_is_not_trusted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config, venv_dir, python_path = _ready_venv(tmp_path)
    (venv_dir / _STAMP).mkdir()
    validated = _count_validations(monkeypatch)

    assert _new_process_ensure(config) == python_path

    assert validated == [python_path]


def test_a_failed_import_check_writes_no_stamp_and_drops_the_old_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _config, venv_dir, python_path = _ready_venv(tmp_path)
    fingerprint = runtime_wheelhouse._runtime_requirements_fingerprint(_config)
    validation_stamp.write_stamp(venv_dir, python_path, fingerprint)
    _tamper_stamp_key(venv_dir, "requirements_fingerprint", "0" * 64)
    _count_validations(monkeypatch, passes=False)

    assert interpreter._venv_is_ready(venv_dir, requirements_fingerprint=fingerprint) is None

    assert not (venv_dir / _STAMP).exists()


def test_no_stamp_is_written_when_the_venv_layout_is_not_found(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config, venv_dir, _python_path = _ready_venv(tmp_path)
    (venv_dir / "Lib" / "site-packages").rmdir()
    validated = _count_validations(monkeypatch)

    _new_process_ensure(config)
    _new_process_ensure(config)

    assert len(validated) == 2
    assert not (venv_dir / _STAMP).exists()


def test_a_stamp_write_failure_only_means_validating_as_before(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config, venv_dir, python_path = _ready_venv(tmp_path)
    validated = _count_validations(monkeypatch)

    def refuse(*_args: object, **_kwargs: object) -> None:
        raise PermissionError("read-only")

    monkeypatch.setattr(validation_stamp.os, "replace", refuse)

    assert _new_process_ensure(config) == python_path
    assert _new_process_ensure(config) == python_path
    assert validated == [python_path, python_path]
    assert sorted(path.name for path in venv_dir.iterdir() if path.name.startswith(_STAMP)) == []


def test_a_fresh_publish_carries_no_stamp_from_the_old_venv(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config, venv_dir, old_python = _ready_venv(tmp_path)
    fingerprint = runtime_wheelhouse._runtime_requirements_fingerprint(config)
    validation_stamp.write_stamp(venv_dir, old_python, fingerprint)
    assert (venv_dir / _STAMP).is_file()
    # The marker goes stale (a new requirement set), so the tree is rebuilt.
    interpreter._write_runtime_marker(
        interpreter._ready_marker(venv_dir),
        interpreter_identity="3.13.14",
        requirements_fingerprint="1" * 64,
    )
    base_python = tmp_path / "base-python.exe"
    base_python.write_text("", encoding="utf-8")

    def fake_create(_config: object, target: Path, **_kwargs: object) -> Path:
        python = interpreter._venv_python(target)
        python.parent.mkdir(parents=True, exist_ok=True)
        python.write_text("", encoding="utf-8")
        (target / "Lib" / "site-packages").mkdir(parents=True, exist_ok=True)
        # Even a stamp that somehow reached the staging tree must not be published.
        (target / _STAMP).write_text("{}", encoding="utf-8")
        return python

    monkeypatch.setattr(base_interpreter, "discover_base_interpreter", lambda _c: base_python)
    monkeypatch.setattr(runtime_venv_create, "_create_runtime_venv", fake_create)
    monkeypatch.setattr(interpreter, "_interpreter_identity", lambda _path: "3.13.14")
    _count_validations(monkeypatch)

    assert _new_process_ensure(config) == old_python

    assert not (venv_dir / _STAMP).exists()
    assert interpreter._read_runtime_marker(interpreter._ready_marker(venv_dir)) is not None


def test_invalidating_the_stamp_drops_it_and_this_process_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config, venv_dir, python_path = _ready_venv(tmp_path)
    validated = _count_validations(monkeypatch)
    _new_process_ensure(config)
    assert interpreter.ensure_runtime_venv(config) == python_path  # warm: no new check
    assert validated == [python_path]
    other = tmp_path / "other-venv"
    interpreter._READY_VENV_CACHE[f"{other}|abc"] = python_path

    interpreter.invalidate_runtime_validation_stamp(config)

    assert not (venv_dir / _STAMP).exists()
    assert list(interpreter._READY_VENV_CACHE) == [f"{other}|abc"]
    assert interpreter.ensure_runtime_venv(config) == python_path
    assert validated == [python_path, python_path]


# -- python_execute: a runtime fault forgets the stamp and retries once --------


def _payload_result(
    tmp_path: Path, error: dict[str, str] | None, returncode: int = 1
) -> SimpleNamespace:
    cleaned: list[bool] = []
    return SimpleNamespace(
        payload={
            "stdout": "",
            "stderr": "",
            "error": error,
            "images": [],
            "tables": [],
            "last_expr_repr": None,
        },
        work_dir=tmp_path,
        returncode=returncode,
        cleanup=lambda: cleaned.append(True),
        cleaned=cleaned,
    )


def _run_tool(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    outcomes: list[object],
    calls: dict[str, int] | None = None,
) -> tuple[object, dict[str, int]]:
    calls = calls if calls is not None else {}
    calls.update(ensure=0, execute=0, invalidate=0)

    def fake_ensure(_config: object, **_kwargs: object) -> Path:
        calls["ensure"] += 1
        return tmp_path / "python.exe"

    def fake_execute(**_kwargs: object) -> object:
        outcome = outcomes[min(calls["execute"], len(outcomes) - 1)]
        calls["execute"] += 1
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    def fake_invalidate(_config: object) -> None:
        calls["invalidate"] += 1

    monkeypatch.setattr(tool.sys, "platform", "win32")
    monkeypatch.setattr(tool, "_PYTHON_RUNTIME_CONFIG", {})
    monkeypatch.setattr(tool, "ensure_runtime_venv", fake_ensure)
    monkeypatch.setattr(tool, "execute_sandboxed", fake_execute)
    monkeypatch.setattr(tool, "invalidate_runtime_validation_stamp", fake_invalidate)
    result = tool.python_execute_tool({"code": "import pandas"}, WorkspaceGuard(str(tmp_path)))
    return result, calls


def test_a_missing_runtime_module_invalidates_the_stamp_and_retries_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fault = {"type": "ModuleNotFoundError", "message": "No module named 'pandas'"}
    first = _payload_result(tmp_path, fault)
    second = _payload_result(tmp_path, None, returncode=0)

    result, calls = _run_tool(tmp_path, monkeypatch, [first, second])

    assert calls == {"ensure": 2, "execute": 2, "invalidate": 1}
    assert first.cleaned == [True]
    assert result.success is True


def test_a_fault_that_persists_on_the_retry_is_reported_and_not_retried_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fault = {"type": "ImportError", "message": "No module named 'numpy'"}

    result, calls = _run_tool(
        tmp_path,
        monkeypatch,
        [_payload_result(tmp_path, fault), _payload_result(tmp_path, fault)],
    )

    assert calls == {"ensure": 2, "execute": 2, "invalidate": 1}
    assert result.success is False
    assert "No module named 'numpy'" in result.output


def test_a_wrapper_that_never_produced_a_result_invalidates_and_retries_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    broken = RuntimeError(
        "python runtime wrapper did not produce a result file: ModuleNotFoundError: matplotlib"
    )

    result, calls = _run_tool(
        tmp_path, monkeypatch, [broken, _payload_result(tmp_path, None, returncode=0)]
    )

    assert calls == {"ensure": 2, "execute": 2, "invalidate": 1}
    assert result.success is True


@pytest.mark.parametrize(
    "error",
    [
        {"type": "ModuleNotFoundError", "message": "No module named 'not_a_runtime_package'"},
        {"type": "ModuleNotFoundError", "message": "No module named 'pandas.not_a_submodule'"},
        {"type": "ImportError", "message": "cannot import name 'x' from 'pandas'"},
        {"type": "ZeroDivisionError", "message": "No module named 'pandas'"},
        {"type": "ValueError", "message": "boom"},
    ],
)
def test_an_error_of_the_codes_own_neither_invalidates_nor_retries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, error: dict[str, str]
) -> None:
    result, calls = _run_tool(tmp_path, monkeypatch, [_payload_result(tmp_path, error)])

    assert calls == {"ensure": 1, "execute": 1, "invalidate": 0}
    assert result.success is False


@pytest.mark.parametrize(
    "failure",
    [
        RuntimeError("python runtime result file is unavailable"),
        subprocess.TimeoutExpired(cmd="python", timeout=1),
        # The code ended its own process (os._exit): a retry would repeat its side effects.
        RuntimeError("python runtime wrapper did not produce a result file"),
        RuntimeError("python runtime wrapper did not produce a result file: exit code 3"),
    ],
)
def test_other_failures_of_the_sandbox_are_not_retried(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: BaseException
) -> None:
    calls: dict[str, int] = {}

    with pytest.raises(ToolExecutionFailure):
        _run_tool(tmp_path, monkeypatch, [failure], calls)

    assert calls == {"ensure": 1, "execute": 1, "invalidate": 0}
