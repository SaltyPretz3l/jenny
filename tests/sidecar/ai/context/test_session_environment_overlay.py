"""Red-first contract for the W2a `## Session Environment` overlay.

Every fact in the block must come from the same expression the behavior uses,
so the block can never drift from what tools actually do. The overlay is
flag-gated, fail-closed, self-replacing (registered heading), and restates the
capability snapshot with a change note when the offered tool surface moved
between turns of the same session.
"""

from __future__ import annotations

import logging
import os
import re
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from sidecar.ai.config_models import ToolPolicySnapshot
from sidecar.ai.context.builder import ContextBuilder
from sidecar.ai.context.runtime_message_markers import (
    RUNTIME_SYSTEM_MESSAGE_HEADINGS,
    SESSION_ENVIRONMENT_HEADING,
)
from sidecar.ai.context.runtime_overlays import (
    RuntimeOverlayLogContext,
    append_session_environment_runtime_system_message,
)
from sidecar.ai.tools.builtins.shell_command_result import _shell_name
from sidecar.runtime.execution_context import ExecutionContext

_SCHEMAS = [{"name": "read_file", "parameters": {"type": "object"}}]
_OTHER_SCHEMAS = [{"name": "write_file", "parameters": {"type": "object"}}]
_ROOT_ALIAS_SENTENCE = (
    "Use workspace_root as the project root; do not assume /workspace, /repo, "
    "or /app is an alias for it."
)


def _log_context() -> RuntimeOverlayLogContext:
    return RuntimeOverlayLogContext(
        logger=logging.getLogger("test.session-environment"),
        component="ai.router",
        event="ai.router.session_environment_overlay_failed",
        request_id="req-1",
        session_id="sess-1",
    )


def _config(**overrides: Any) -> SimpleNamespace:
    defaults: dict[str, Any] = {
        "session_environment_overlay_enabled": True,
        "tools_python_runtime_enabled": False,
    }
    defaults.update(overrides)
    return SimpleNamespace(**defaults)


def _render(
    *,
    workspace_root: Path | None,
    config: Any = None,
    schemas: list[dict[str, Any]] | None = None,
    session_id: str = "sess-1",
) -> list[str]:
    messages: list[str] = []
    append_session_environment_runtime_system_message(
        messages,
        config=config if config is not None else _config(),
        context_builder=ContextBuilder(workspace_root),
        tool_schemas=schemas if schemas is not None else _SCHEMAS,
        session_id=session_id,
        log_context=_log_context(),
    )
    return messages


def test_heading_is_registered_append_only() -> None:
    assert SESSION_ENVIRONMENT_HEADING == "## Session Environment"
    # Later headings (row 69's ``## Primary Chat``) append after it.
    assert RUNTIME_SYSTEM_MESSAGE_HEADINGS.index(SESSION_ENVIRONMENT_HEADING) == 12
    # Existing headings keep their positions (append-only tuple).
    assert RUNTIME_SYSTEM_MESSAGE_HEADINGS[0] == "## Recalled Memories"


def test_block_states_the_root_and_the_sourced_facts(tmp_path: Path) -> None:
    messages = _render(workspace_root=tmp_path)
    assert len(messages) == 1
    block = messages[0]
    assert block.startswith(SESSION_ENVIRONMENT_HEADING)
    # pytest tmp_path sits under the user's home, so the root may render with
    # the ~ alias; accept either spelling but require the distinctive tail.
    root_line = next(line for line in block.splitlines() if line.startswith("workspace_root:"))
    assert tmp_path.name in root_line
    assert f"platform: {sys.platform}" in block
    assert f"shell: {_shell_name()}" in block
    assert "Do not guess or infer" in block
    assert _ROOT_ALIAS_SENTENCE in block
    assert "There is no /workspace" not in block
    assert "Every relative path in tool arguments and output is relative to workspace_root." in block


def test_windows_path_facts() -> None:
    # This suite runs on Windows in this repo; pin the platform-derived trio.
    messages = _render(workspace_root=Path.cwd())
    block = messages[0]
    if os.name == "nt":
        assert "path_style: windows_backslash" in block
        assert "case_sensitive_paths: no" in block
    else:
        assert "path_style: posix_slash" in block
        assert "case_sensitive_paths: yes" in block


def test_git_repo_fact_uses_the_shared_probe(tmp_path: Path) -> None:
    no_repo = _render(workspace_root=tmp_path)[0]
    assert "git_repo: no" in no_repo
    assert "repo_root: none" in no_repo

    (tmp_path / ".git").mkdir()
    with_repo = _render(workspace_root=tmp_path)[0]
    assert "git_repo: yes" in with_repo
    assert "repo_root: same as workspace_root" in with_repo


def test_python_runtime_disabled_and_not_built(tmp_path: Path) -> None:
    disabled = _render(workspace_root=tmp_path, config=_config())[0]
    assert "python_runtime: disabled" in disabled

    enabled = _render(
        workspace_root=tmp_path,
        config=_config(tools_python_runtime_enabled=True),
    )[0]
    assert "python_runtime:" in enabled
    assert "python_runtime: disabled" not in enabled


def test_session_environment_omits_volatile_capability_snapshot(tmp_path: Path) -> None:
    session = "sess-no-cap-snapshot"
    first = _render(workspace_root=tmp_path, schemas=_SCHEMAS, session_id=session)[0]
    changed = _render(workspace_root=tmp_path, schemas=_OTHER_SCHEMAS, session_id=session)[0]
    after = _render(workspace_root=tmp_path, schemas=_OTHER_SCHEMAS, session_id=session)[0]

    assert "capability_snapshot" not in first
    assert "changed since the previous turn" not in changed
    # Leading overlay stays byte-identical across tool changes (no second KV-cache bust).
    assert first == changed == after


def test_missing_workspace_root_is_an_explicit_refusal() -> None:
    block = _render(workspace_root=None)[0]
    assert "workspace_root: <not set" in block
    assert "git_repo:" not in block
    assert _ROOT_ALIAS_SENTENCE in block


def test_flag_off_appends_nothing(tmp_path: Path) -> None:
    messages = _render(
        workspace_root=tmp_path,
        config=_config(session_environment_overlay_enabled=False),
    )
    assert messages == []


def test_fail_closed_on_broken_context_builder() -> None:
    class _Broken:
        def workspace_status(self) -> Any:
            raise RuntimeError("boom")

    messages: list[str] = []
    append_session_environment_runtime_system_message(
        messages,
        config=_config(),
        context_builder=_Broken(),
        tool_schemas=_SCHEMAS,
        session_id="sess-1",
        log_context=_log_context(),
    )
    assert messages == []


def test_home_rooted_workspace_renders_tilde_alias(tmp_path: Path, monkeypatch: Any) -> None:
    home = tmp_path / "home"
    root = home / "Projects" / "demo"
    root.mkdir(parents=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    block = _render(workspace_root=root)[0]
    root_line = next(line for line in block.splitlines() if line.startswith("workspace_root:"))
    assert root_line.startswith("workspace_root: ~")
    # Desktop also names the path a tool can open (session review 2026-12-14, D1).
    assert root_line.endswith(f"   workspace_root_absolute: {root}")


def test_workspace_outside_home_has_no_absolute_duplicate(tmp_path: Path, monkeypatch: Any) -> None:
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path / "home"))
    root = tmp_path / "Incremental Base2"
    root.mkdir()
    block = _render(workspace_root=root)[0]
    root_line = next(line for line in block.splitlines() if line.startswith("workspace_root:"))
    assert root_line == f"workspace_root: {root}"


def test_24_hour_preference_survives_disabled_environment_overlay() -> None:
    for environment_enabled in (True, False):
        messages = _render(
            workspace_root=None,
            config=_config(
                use_24_hour_time=True,
                session_environment_overlay_enabled=environment_enabled,
            ),
        )
        assert len(messages) == 1
        assert messages[0].startswith(SESSION_ENVIRONMENT_HEADING)
        assert "use 24-hour time (00:00\u201323:59) in replies" in messages[0]
        assert re.search(r"Current runtime local time: \d{4}-\d{2}-\d{2} [0-2]\d:[0-5]\d", messages[0])
        assert "UTC offset" in messages[0]


def test_disabled_time_preference_does_not_add_clock_context() -> None:
    messages = _render(workspace_root=None, config=_config(use_24_hour_time=False))
    assert "Time display preference" not in messages[0]


def _authority(root: Path | None, scratch: str | None = None) -> ExecutionContext:
    return ExecutionContext(
        schema_version=1, authority_revision="revision", project_id="project_audit",
        root_path=str(root) if root else None, root_id="root" if root else None,
        root_revision=1 if root else 0, device_id=None, inode=None,
        tool_policy_snapshot=ToolPolicySnapshot(), knowledge_roots=(),
        general_scratch_root=scratch,
    )


def test_a_chat_with_its_own_folder_is_not_told_its_tools_are_blocked(tmp_path: Path) -> None:
    messages: list[str] = []
    append_session_environment_runtime_system_message(
        messages, config=_config(), context_builder=ContextBuilder(None), tool_schemas=_SCHEMAS,
        session_id="general", log_context=_log_context(),
        execution_context=_authority(None, str(tmp_path / "general")),
    )
    assert "workspace_root: <none" in messages[0]
    assert "take relative paths in a folder of its own" in messages[0]
    assert "blocked" not in messages[0].split("path_style:")[0]


def test_request_authority_replaces_history_without_mutating_shared_builder(tmp_path: Path) -> None:
    startup = tmp_path / "startup"
    bound = tmp_path / "bound"
    startup.mkdir()
    bound.mkdir()
    (bound / ".git").mkdir()
    builder = ContextBuilder(startup)

    def render(root: Path | None) -> str:
        messages: list[str] = []
        append_session_environment_runtime_system_message(
            messages, config=_config(), context_builder=builder, tool_schemas=_SCHEMAS,
            session_id=str(root), log_context=_log_context(), execution_context=_authority(root),
        )
        return messages[0]

    # Shared stack, interleaved bound/unbound requests and a changed root.
    roots = [bound, None, startup, bound] * 4
    with ThreadPoolExecutor(max_workers=4) as executor:
        blocks = list(executor.map(render, roots))
    for root, block in zip(roots, blocks, strict=True):
        if root is None:
            assert "workspace_root: <not set" in block
            assert "git_repo:" not in block
        elif root == bound:
            assert f"{os.sep}bound\n" in block
            assert "git_repo: yes" in block
            assert f"{os.sep}startup" not in block
        else:
            assert f"{os.sep}startup\n" in block
            assert "git_repo: no" in block
    assert builder.workspace_status().root == str(startup)
    history = [{"role": "system", "content": blocks[2]}, {"role": "user", "content": "Send"}]
    replaced = builder.insert_runtime_system_messages(history, [blocks[0]])
    assert len(replaced) == 2
    assert replaced[0]["content"] == blocks[0]
    assert history[0]["content"] == blocks[2]


def test_hosted_overlay_does_not_disclose_captured_root(tmp_path: Path) -> None:
    messages: list[str] = []
    append_session_environment_runtime_system_message(
        messages, config=_config(host_mode="server", host_execution_policy_version=2),
        context_builder=ContextBuilder(tmp_path), tool_schemas=_SCHEMAS,
        session_id="hosted", log_context=_log_context(), execution_context=_authority(tmp_path),
    )
    assert tmp_path.name not in messages[0]
    assert "git_repo:" not in messages[0]
    # Not "not set": on a host that reads as something the user could configure.
    assert "workspace_root: <hidden on a hosted server" in messages[0]
    assert "workspace_root: <not set" not in messages[0]



def test_desktop_context_states_concise_path_policy_only_with_shell_tool(tmp_path: Path) -> None:
    without_shell = _render(workspace_root=tmp_path, schemas=_SCHEMAS)[0]
    assert "tool_path_policy:" not in without_shell

    with_shell = _render(
        workspace_root=tmp_path,
        schemas=[*_SCHEMAS, {"name": "run_command", "parameters": {"type": "object"}}],
    )[0]
    assert "--no-ext-diff" in with_shell
    assert ("Use cmd.exe syntax" in with_shell) == (_shell_name() == "cmd.exe")
    assert (
        "tool_path_policy: shell commands get standard dev tools (git, python, node, npm, "
        "cargo, etc.) on PATH; use an absolute path for other binaries."
    ) in with_shell


def test_hosted_context_does_not_advertise_desktop_executable_discovery(tmp_path: Path) -> None:
    without_shell = _render(
        workspace_root=tmp_path,
        config=_config(host_mode="server", host_execution_policy_version=2),
        schemas=_SCHEMAS,
    )[0]
    assert "tool_path_policy:" not in without_shell

    with_shell = _render(
        workspace_root=tmp_path,
        config=_config(host_mode="server", host_execution_policy_version=2),
        schemas=[*_SCHEMAS, {"name": "run_command", "parameters": {"type": "object"}}],
    )[0]
    assert "desktop executable discovery is disabled" in with_shell
    assert "standard dev tools" not in with_shell
