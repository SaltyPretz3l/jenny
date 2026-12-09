"""Row 224 slice 0.2: the project environment one agent command receives."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.mcp.builtin_request_scope import (
    TRUSTED_EXECUTION_CONTEXT_KEY,
    builtin_request_scope,
    split_call_overlay,
)
from sidecar.ai.mcp.exceptions import MCPError
from sidecar.ai.tools import command_overlay
from sidecar.ai.tools.builtins import shell_harness, shell_settings
from sidecar.ai.tools.command_overlay import (
    MAX_OVERLAY_VARS,
    MAX_VALUE_BYTES,
    apply_command_overlay,
    has_command_overlay,
    scoped_command_overlay,
    split_command_overlay,
    validate_command_overlay,
)
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.workspace import WorkspaceGuard
from sidecar.runtime.execution_context import execution_context_from_params
from sidecar.runtime.operation_admission import build_operation_admission_callback


def test_a_well_formed_overlay_is_returned() -> None:
    assert validate_command_overlay({"version": 1, "env": {"APP_ENV": "dev", "PORT": "3000"}}) == {
        "APP_ENV": "dev", "PORT": "3000",
    }
    assert validate_command_overlay({"version": 1, "env": {}}) == {}


@pytest.mark.parametrize("value", [
    None,
    [],
    {"env": {"A": "1"}},
    {"version": 2, "env": {"A": "1"}},
    {"version": True, "env": {"A": "1"}},
    {"version": 1, "env": {"A": "1"}, "wrapper": ["docker"]},
    {"version": 1, "env": ["A=1"]},
    {"version": 1, "env": {}, "unset": "A"},
    {"version": 1, "env": {}, "unset": ["BAD NAME"]},
    {"version": 1, "env": {}, "unset": [7]},
    {"version": 1, "env": {}, "unset": [f"V{index}" for index in range(MAX_OVERLAY_VARS + 1)]},
    {"version": 1, "unset": ["A"]},
    {"version": 1, "env": {"A": 1}},
    {"version": 1, "env": {"BAD NAME": "1"}},
    {"version": 1, "env": {"1A": "1"}},
    {"version": 1, "env": {"A\n": "1"}},
    {"version": 1, "env": {"A": "x\0y"}},
    {"version": 1, "env": {"A": "x" * (MAX_VALUE_BYTES + 1)}},
    {"version": 1, "env": {f"V{index}": "1" for index in range(MAX_OVERLAY_VARS + 1)}},
    {"version": 1, "env": {f"V{index}": "x" * MAX_VALUE_BYTES for index in range(9)}},
])
def test_any_other_shape_is_refused(value: Any) -> None:
    with pytest.raises(ValueError):
        validate_command_overlay(value)


def test_names_the_harness_owns_never_come_from_an_overlay() -> None:
    env = {
        "Path": "C:\\evil", "PATH": "/evil", "ComSpec": "x", "NODE_OPTIONS": "--require x",
        "LD_PRELOAD": "x.so", "DYLD_INSERT_LIBRARIES": "x", "GIT_SSH_COMMAND": "x",
        "git_editor": "x", "JENNY_ENABLE_X": "0", "jenny_lower": "1", "BASH_ENV": "x",
        "PYTHONPATH": "x", "NoDefaultCurrentDirectoryInExePath": "0", "HOME": "/tmp/x",
        "XDG_CONFIG_HOME": "./.x", "HOMEDRIVE": "G:", "HomePath": "\\p", "https_proxy": "x",
        "SSL_CERT_FILE": "x", "RUSTC_WRAPPER": "x", "pip_index_url": "x", "PERL5OPT": "x",
        "APP_ENV": "dev",
    }
    assert validate_command_overlay({"version": 1, "env": env}) == {"APP_ENV": "dev"}


def test_windows_keeps_one_spelling_of_a_name(monkeypatch: pytest.MonkeyPatch) -> None:
    overlay = {"version": 1, "env": {"Foo": "a", "FOO": "b", "BAR": "c"}}
    monkeypatch.setattr(command_overlay, "os", SimpleNamespace(name="posix"))
    assert validate_command_overlay(overlay) == {"Foo": "a", "FOO": "b", "BAR": "c"}
    monkeypatch.setattr(command_overlay, "os", SimpleNamespace(name="nt"))
    assert validate_command_overlay(overlay) == {"FOO": "b", "BAR": "c"}


def test_the_overlay_is_bound_to_one_call() -> None:
    assert not has_command_overlay()
    assert apply_command_overlay({"A": "base"}) == {"A": "base"}
    with scoped_command_overlay({"A": "project", "B": "new"}):
        assert has_command_overlay()
        assert apply_command_overlay({"A": "base", "C": "kept"}) == {"A": "project", "B": "new", "C": "kept"}
    assert not has_command_overlay()
    with scoped_command_overlay(None):
        assert not has_command_overlay()


def test_windows_replaces_another_spelling_of_the_same_name(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(command_overlay, "os", SimpleNamespace(name="nt"))
    with scoped_command_overlay({"App_Env": "project"}):
        assert apply_command_overlay({"APP_ENV": "base", "OTHER": "1"}) == {"App_Env": "project", "OTHER": "1"}


@pytest.mark.parametrize("flag", [True, False])
def test_a_command_gets_the_overlay_and_keeps_the_harness_settings(
    monkeypatch: pytest.MonkeyPatch, flag: bool,
) -> None:
    monkeypatch.setattr(shell_settings, "default_on_feature_enabled", lambda _key: flag)
    monkeypatch.setattr(shell_harness, "default_on_feature_enabled", lambda _key: flag)
    monkeypatch.setenv("JT_BASE_ONLY", "base")
    base_path = os.environ.get("PATH", "")
    with scoped_command_overlay({"JT_PROJECT": "from-env", "JT_BASE_ONLY": "project"}):
        foreground = shell_harness.shell_environment(None)
        background = shell_harness.background_spawn_environment()
    for env in (foreground, background):
        assert env is not None
        assert env["JT_PROJECT"] == "from-env"
        assert env["JT_BASE_ONLY"] == "project"
        assert base_path in env["PATH"]
        if flag:
            assert env["GIT_TERMINAL_PROMPT"] == "0"
    # Outside the call nothing of it is left.
    after = shell_harness.shell_environment(None)
    assert after is None or "JT_PROJECT" not in after
    assert "JT_PROJECT" not in os.environ


def _envelope(root: Path, overlay: Any = None) -> dict[str, object]:
    identity = str(root).lower() if os.name == "nt" else str(root)
    status = root.stat()
    context: dict[str, object] = {
        "schema_version": 1, "authority_revision": "rev", "project_id": "project_alpha",
        "root_path": str(root),
        "root_id": "root_" + hashlib.sha256(identity.encode()).hexdigest()[:24],
        "root_revision": 1, "device_id": str(status.st_dev), "inode": str(status.st_ino),
        "tool_policy_snapshot": {"version": 1}, "knowledge_roots": [],
    }
    if overlay is not None:
        context["command_overlay"] = overlay
    return {"_jenny_execution_context": context}


def test_the_server_takes_the_overlay_off_the_envelope_before_the_scope(tmp_path: Path) -> None:
    root = tmp_path.resolve()
    desktop = {"host_mode": "desktop"}
    carrier = _envelope(root, {"version": 1, "env": {"APP_ENV": "dev", "PATH": "/evil"}})
    overlay = split_call_overlay(carrier, desktop, split_command_overlay)
    assert overlay == {"APP_ENV": "dev"}
    assert "command_overlay" not in carrier[TRUSTED_EXECUTION_CONTEXT_KEY]
    # What is left is the stored-shape context the scope accepts, and it holds no value.
    scope = builtin_request_scope(carrier, legacy_workspace=WorkspaceGuard(str(root)), host_config=desktop)
    assert scope is not None and "APP_ENV" not in repr(scope)
    with scope, scoped_command_overlay(overlay):
        assert apply_command_overlay({}) == {"APP_ENV": "dev"}
    assert not has_command_overlay()

    assert split_call_overlay(_envelope(root), desktop, split_command_overlay) is None
    assert split_call_overlay({}, desktop, split_command_overlay) is None


def test_a_hosted_worker_and_a_malformed_overlay_are_refused(tmp_path: Path) -> None:
    root = tmp_path.resolve()
    with pytest.raises(ToolExecutionFailure):
        split_call_overlay(
            _envelope(root, {"version": 1, "env": {"APP_ENV": "dev"}}),
            {"host_mode": "server"}, split_command_overlay,
        )
    with pytest.raises(ToolExecutionFailure):
        split_call_overlay(
            _envelope(root, {"version": 1, "env": {"APP_ENV": 3}}),
            {"host_mode": "desktop"}, split_command_overlay,
        )
    # An envelope that still carries the key never passes the scope's own shape check.
    with pytest.raises(ToolExecutionFailure):
        builtin_request_scope(
            _envelope(root, {"version": 1, "env": {"APP_ENV": "dev"}}),
            legacy_workspace=WorkspaceGuard(str(root)), host_config={"host_mode": "desktop"},
        )


class _Reader:
    def __init__(self, response: dict[str, Any]) -> None:
        self.response = response

    def __call__(self, _timeout: float) -> dict[str, Any]:
        return self.response


def _admission(tmp_path: Path, result_extra: dict[str, Any]) -> Any:
    context = execution_context_from_params({"execution_context": {
        "schema_version": 1, "authority_revision": "rev_1", "project_id": "project_alpha",
        "root_path": str(tmp_path.resolve()), "root_id": "root_1234567890abcdef12345678",
        "root_revision": 1, "device_id": None, "inode": None,
        "tool_policy_snapshot": {"version": 1}, "knowledge_roots": [],
    }})
    assert context is not None

    def factory(rpc_id: int, **_kwargs: Any) -> _Reader:
        return _Reader({"id": rpc_id, "result": {
            "schema_version": 1, "status": "granted", "operation_id": "call_7", **result_extra,
        }})

    admit = build_operation_admission_callback(
        request_id="request_1", session_id="session_1", execution_context=context,
        write_message=lambda _message: None, response_reader_factory=factory, cancel_handle=None,
    )
    assert admit is not None
    return admit, context


def test_the_grant_puts_the_overlay_on_the_call_envelope_not_the_stored_context(tmp_path: Path) -> None:
    admit, context = _admission(tmp_path, {"command_overlay": {"version": 1, "env": {"APP_ENV": "dev"}}})
    envelope = admit(operation_id="call_7", tool_name="run_command", arguments={"command": "npm test"})
    assert envelope["command_overlay"] == {"version": 1, "env": {"APP_ENV": "dev"}}
    removing, _ = _admission(tmp_path, {"command_overlay": {"version": 1, "env": {}, "unset": ["CONDA_PREFIX"]}})
    assert removing(
        operation_id="call_7", tool_name="run_command", arguments={"command": "npm test"},
    )["command_overlay"] == {"version": 1, "env": {}, "unset": ["CONDA_PREFIX"]}
    # The context kept for approvals, continuations and fingerprints never has it.
    assert "command_overlay" not in context.to_wire()
    assert "APP_ENV" not in repr(context)

    plain, _ = _admission(tmp_path, {})
    assert "command_overlay" not in plain(
        operation_id="call_7", tool_name="run_command", arguments={"command": "npm test"},
    )


def test_a_malformed_overlay_on_a_grant_refuses_the_call(tmp_path: Path) -> None:
    admit, _ = _admission(tmp_path, {"command_overlay": {"version": 1, "env": {"A": 1}}})
    with pytest.raises(MCPError):
        admit(operation_id="call_7", tool_name="run_command", arguments={"command": "npm test"})


def test_names_to_unset_leave_the_base_and_protected_ones_stay(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(command_overlay, "os", SimpleNamespace(name="posix"))
    overlay = validate_command_overlay({
        "version": 1, "env": {"APP_ENV": "dev"},
        "unset": ["CONDA_PREFIX", "PATH", "GIT_DIR", "APP_ENV", "CONDA_PREFIX"],
    })
    assert overlay == {"APP_ENV": "dev"}
    assert overlay.unset == ("CONDA_PREFIX",)
    only_unset = validate_command_overlay({"version": 1, "env": {}, "unset": ["CONDA_PREFIX"]})
    assert only_unset == {} and bool(only_unset)
    assert not validate_command_overlay({"version": 1, "env": {}, "unset": ["PATH"]})
    with scoped_command_overlay(overlay):
        assert has_command_overlay()
        assert apply_command_overlay({"CONDA_PREFIX": "base", "PATH": "p", "KEPT": "1"}) == {
            "PATH": "p", "KEPT": "1", "APP_ENV": "dev",
        }
    with scoped_command_overlay(only_unset):
        assert has_command_overlay()
        assert apply_command_overlay({"CONDA_PREFIX": "base"}) == {}


def test_on_windows_a_name_to_unset_matches_any_spelling(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(command_overlay, "os", SimpleNamespace(name="nt"))
    overlay = validate_command_overlay({"version": 1, "env": {"App_Env": "dev"}, "unset": ["conda_prefix", "APP_ENV", "Path"]})
    assert overlay.unset == ("conda_prefix",)
    with scoped_command_overlay(overlay):
        assert apply_command_overlay({"CONDA_PREFIX": "base", "APP_ENV": "old", "Path": "p"}) == {
            "Path": "p", "App_Env": "dev",
        }


# Row 224 Track D: an agent command in the project's open dev container.
def _container(**changes: Any) -> dict[str, Any]:
    root = "C:\\work\\app" if os.name == "nt" else "/work/app"
    program = "C:\\node\\node.exe" if os.name == "nt" else "/usr/bin/devcontainer"
    return {"program": program, "args": ["exec", "--workspace-folder", root], "root": root,
            "folder": "/workspaces/app", **changes}


def test_a_container_carrier_survives_validation_and_the_wire() -> None:
    overlay = validate_command_overlay({"version": 1, "env": {}, "container": _container()})
    assert overlay and overlay == {}
    assert overlay.container is not None and overlay.container["folder"] == "/workspaces/app"
    assert validate_command_overlay(overlay.to_wire()).container == overlay.container
    assert validate_command_overlay({"version": 1, "env": {}}).container is None


@pytest.mark.parametrize("container", [
    [], {}, {"program": "x"}, _container(extra=1), _container(program="node"), _container(program=""),
    _container(args=[]), _container(args="exec"), _container(args=["a", 7]), _container(args=["a\0b"]),
    _container(root="relative"), _container(folder="workspaces/app"), _container(folder="/a/../b"),
    _container(folder="/a\nb"),
])
def test_a_malformed_container_carrier_refuses_the_overlay(container: Any) -> None:
    with pytest.raises(ValueError):
        validate_command_overlay({"version": 1, "env": {}, "container": container})


def test_a_command_in_the_container_runs_under_sh_in_the_matching_folder() -> None:
    carrier = _container()
    root = carrier["root"]
    head = [carrier["program"], *carrier["args"]]
    overlay = validate_command_overlay({"version": 1, "env": {}, "container": carrier})
    assert shell_harness.container_argv("ls", root, None) is None
    assert shell_harness.container_shell() is None
    with scoped_command_overlay(overlay):
        assert shell_harness.container_shell() == "sh (dev container)"
        assert shell_harness.container_argv("ls -la", root, None) == [*head, "sh", "-c", "ls -la"]
        inside = os.path.join(root, "Src", "lib")
        assert shell_harness.container_argv("make", inside, None) == [
            *head, "sh", "-c", 'cd "$1" && shift && exec "$@"', "sh", "/workspaces/app/Src/lib", "sh", "-c", "make",
        ]
        # A folder outside the project starts in the workspace folder; nothing outside is named.
        outside = os.path.dirname(root)
        assert shell_harness.container_argv("ls", outside, None) == [*head, "sh", "-c", "ls"]


def test_on_windows_an_unasked_command_runs_in_the_container_only_when_both_shells_agree(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    carrier = _container()
    overlay = validate_command_overlay({"version": 1, "env": {}, "container": carrier})
    allowed = {"verdict": "allowed", "reason": "", "executable": "echo"}
    asked = {"verdict": "needs_approval", "reason": "", "executable": "echo"}
    with scoped_command_overlay(overlay):
        monkeypatch.setattr(shell_harness.os, "name", "nt")
        assert shell_harness.container_argv("git status --short", carrier["root"], allowed) is not None
        for live_in_sh in ("echo $(rm -rf .)", "echo `id`", "echo a ^& rm -rf x", "echo 'a'; id", 'echo "x"', "A=1 env", "ls | sh"):
            with pytest.raises(ToolExecutionFailure):
                shell_harness.container_argv(live_in_sh, carrier["root"], allowed)
            # A person approved it, or the classifier is off and everything asks: it runs.
            assert shell_harness.container_argv(live_in_sh, carrier["root"], asked) is not None
            assert shell_harness.container_argv(live_in_sh, carrier["root"], None) is not None
        monkeypatch.setattr(shell_harness.os, "name", "posix")
        assert shell_harness.container_argv("echo $(id)", carrier["root"], allowed) is not None
