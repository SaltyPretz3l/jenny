"""Cross-layer parity: every Electron-owned manifest tool must reach the model.

`services/tools/tool-manifest.json` marks Electron-owned tools with
``owner: "electron"``. Electron registers and executes them, but they only
become model-visible if the sidecar's tool resolver hands them to the provider.
`ask_user` shipped with the Electron half complete and the sidecar half missing,
so the plan-mode prompt instructed the model to call a tool that was never in
its schema. This test asserts at the PROVIDER PAYLOAD level -- the layer that
actually failed -- so it exercises runtime registration, the read-only gate, the
plan-mode gate, workspace gating, and budget filtering, not just the resolver's
name derivation.
"""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.config import RuntimeConfig
from sidecar.ai.routing import tool_resolution
from sidecar.ai.tools.tool_search import RUNTIME_CHILD_TOOLS_FLAG
from sidecar.runtime.chat_models import ChatRequestContext

_MANIFEST_PATH = (
    Path(__file__).resolve().parents[4] / "services" / "tools" / "tool-manifest.json"
)

# Written out rather than recomputed from `owner == "electron"`. The resolver now
# derives its bridge set from that same predicate, so a test that recomputed it
# would agree with any derivation, including a broken one. Spelling the roster out
# means a thirteenth Electron-owned tool reds this file until someone extends the
# literal on purpose -- the review beat `ask_user` skipped.
REQUEST_OWNED_CHILD_TOOLS = frozenset({"session_spawn", "session_wait", "session_result"})


@pytest.fixture(autouse=True)
def _offer_runtime_child_tools(monkeypatch: pytest.MonkeyPatch) -> None:
    # The child tools are off unless this switch is set (tool review, row 129).
    monkeypatch.setenv(RUNTIME_CHILD_TOOLS_FLAG, "1")

# Offered only in a trusted handoff preparation turn (never in an ordinary payload).
PREPARATION_ONLY_TOOLS = frozenset({"complete_session_handoff"})

EXPECTED_ELECTRON_BRIDGE_TOOLS = frozenset(
    {
        "ask_user",
        "automation_list",
        # Added deliberately (row 114): the model-driven browser. Every action is side-effecting
        # (policy auto; consent is asked inside the tool), so plan mode withholds it.
        "browser",
        # Added deliberately (row 197): the Live tab's look and restart, offered per turn by
        # services/backend/run-view-tool-gate.js; Windows only.
        "run_view_look",
        "run_view_restart",
        # Added deliberately (row 196): the real mouse and keyboard in granted programs; consent
        # (grants) is asked inside the tool, offered only to a local engine that can see; Windows only.
        "computer",
        # Added deliberately (row 59 cp5a): a model-facing session proposal tool and
        # the preparation-only handoff completion. Both are record producers like
        # `propose_command`; the second is offered only with `handoff_preparation`.
        "complete_session_handoff",
        "exit_plan_mode",
        "home",
        "jenny_status",
        # Added deliberately (row 224 B6): flag-less read-only list of the project's build, run and
        # test targets. Plan mode keeps it; hosted hosts and the Docker sandbox bridge refuse it.
        "list_build_targets",
        # Added deliberately (row 224 C8c): the read-only language-server tool, answered by the
        # editor's own servers. Plan mode keeps it; `tools_lsp_enabled` (default on) switches it off.
        "lsp",
        "preview_test",
        # Added deliberately (row 59 cp3): record-only proposal producers. Flag-less,
        # read-only and non-side-effecting like `ask_user`, so Plan and Propose
        # turns keep them; they never run a command or touch Git themselves.
        "propose_command",
        "propose_git_action",
        "propose_session",
        "session_message",
        # Added deliberately (row 88 S2): the Jenny chat's settings tools. `settings_get` is
        # read-only and reaches the plan-mode schema; `settings_change` is side-effecting
        # (policy ask), so plan mode withholds it.
        "settings_get",
        "settings_change",
        # Added deliberately (row 94 P1): the Jenny chat's chat-management tools. Both are
        # side-effecting (policy ask), so plan mode withholds them; `chat_configure` is carded
        # even in Auto.
        "chat_organize",
        "chat_configure",
        # Added deliberately (row 94 P2): the Jenny chat's project tools. `projects_list` is
        # read-only and reaches the plan-mode schema; `project_create` is side-effecting (policy
        # ask) and carded even in Auto, so plan mode withholds it.
        "project_create",
        "projects_list",
        # Added deliberately (row 94 P3): the Jenny chat moves the user's view. Read-only (it writes
        # nothing), so it reaches the plan-mode schema; the renderer asks with a chip while the user is busy.
        "app_view",
        # Added deliberately (row 94 P4): the Jenny chat's export (side-effecting, carded even in Auto,
        # withheld from plan mode), the terminal read (read-only; it also reaches project chats on the IDE's
        # project, so plan mode keeps it) and terminal_run (side-effecting, carded even in Auto).
        "session_export",
        "terminal_read",
        "terminal_run",
        # Added deliberately (row 85 S4): the Jenny chat's scheduled checks. `schedule_list` is
        # read-only and reaches the plan-mode schema (Electron refuses it there); `schedule_change`
        # is side-effecting (policy ask) and carded even in Auto, so plan mode withholds it.
        "schedule_list",
        "schedule_change",
        # Added deliberately (row 86 S3): the Jenny chat's "While you were away" facts. Read-only
        # (policy auto, no card), so it reaches the plan-mode schema; default off.
        "away_digest",
        # Added deliberately (row 69 W2): the session directory. `sessions_list` and
        # `session_status` are read-only and reach the plan-mode schema;
        # `session_stop` is side-effecting (policy ask), so plan mode withholds it.
        "sessions_list",
        "session_status",
        "session_transcript",
        "session_stop",
        # Added deliberately (row 136): the Jenny chat puts a chat's task first on the model.
        # Side-effecting (policy auto, no card), so plan mode withholds it.
        "session_prioritize",
        # Added deliberately (row 69 W4b): flag-less read-only app guide search/read.
        "jenny_help",
        # Added deliberately (row 97): flag-gated, read-only, non-blocking next-step card
        # producer; it claims no resource and Plan mode keeps it.
        "suggest_next_step",
        # Added deliberately (WO-10): `task_board` writes durable agent_task
        # follow-ups into the Open Loops store through Electron; side-effecting,
        # so it is withheld from the plan-mode schema like `verify`.
        "task_board",
        # Added deliberately (FG-002 C2): `project_notes` reads and edits the
        # per-project note through Electron. The plan-mode schema keeps it
        # (read is allowed there); the Electron read-only gate refuses its
        # append/replace, as it does task_board's writes.
        "project_notes",
        "conversations_recent",
        "conversation_open",
        "conversations_search",
        # Added deliberately: `verify` runs one of the user's own saved Test
        # Runner configurations through WorkspaceTestRunnerService. It is the
        # first Electron-owned tool that is NOT read-only, so it is correctly
        # withheld from the plan-mode schema by the read-only gate below.
        "verify",
        # image_generate writes a session artifact and parks the chat engine.
        # Side-effecting, so withheld from plan mode like verify.
        "image_generate",
        "workspace_present",
        "worktree_create",
        "worktree_delete",
        "worktree_list",
        "worktree_select",
    }
)


class _MCPClient:
    available_tools: list[object] = []

    def execute_tool(self, *_args: object, **_kwargs: object) -> object:
        raise AssertionError("Electron-owned tools must execute through the bridge")

    def tool_descriptor(self, _tool_name: str) -> None:
        return None


def _electron_owned_entries() -> list[dict[str, Any]]:
    payload = json.loads(_MANIFEST_PATH.read_text(encoding="utf-8"))
    return [
        entry
        for entry in payload["tools"]
        if str(entry.get("owner") or "") == "electron"
    ]


def _kernel(workspace_root: str, **overrides: bool) -> SimpleNamespace:
    # RuntimeConfig is frozen, so flag variations are constructed, not mutated.
    flags: dict[str, object] = {
        "electron_tool_bridge_enabled": True,
        "tools_worktree_enabled": True,
        "tools_automations_enabled": True,
        "tools_workspace_present_enabled": True,
        "tools_preview_test_enabled": True,
        "tools_browser_use_enabled": True,
        "tools_run_view_enabled": True,
        "tools_computer_use_enabled": True,
        "tools_verify_enabled": True,
        "tools_image_generate_enabled": True,
        "tools_home_enabled": True,
        "tools_task_board_enabled": True,
        "tools_project_notes_enabled": True,
        "tools_conversations_enabled": True,
        "tools_session_directory_enabled": True,
        "tools_primary_settings_enabled": True,
        "tools_primary_chat_manage_enabled": True,
        "tools_primary_chat_placement_enabled": True,
        "tools_primary_app_view_enabled": True,
        "tools_primary_chat_export_enabled": True,
        "tools_terminal_enabled": True,
        "tools_primary_schedules_enabled": True,
        "tools_primary_digests_enabled": True,
        "tools_next_step_enabled": True,
        "tools_workspace_root": workspace_root,
        "mode": "assist",
    }
    flags.update(overrides)
    return SimpleNamespace(
        _config=RuntimeConfig(**flags),
        _mcp_client=_MCPClient(),
        # A model that can see: `computer` (row 196) is offered only to one.
        _engine=SimpleNamespace(supports_tool_calling=True, capabilities={"vision": True}),
        _active_cancel_handle=None,
    )


def _payload_names(kernel: SimpleNamespace, *, plan_mode: bool) -> set[str]:
    request_context = ChatRequestContext(
        request_id="req_parity",
        trace_id="trace_parity",
        session_id="session_parity",
        mode="assist",
        approvals_pre_granted=True,
        plan_mode=plan_mode,
        read_only=plan_mode,
        workspace_root_present=True,
        # A negotiated desktop: `session_message` needs the latched session_messages grant.
        session_messages_enabled=True,
    )
    payload = tool_resolution.build_tool_payload(
        kernel, None, request_context=request_context
    )
    return {str(schema["name"]) for schema in payload}


def test_the_expected_bridge_roster_matches_the_manifest(tmp_path) -> None:
    declared = {entry["name"] for entry in _electron_owned_entries()}
    assert declared == EXPECTED_ELECTRON_BRIDGE_TOOLS | REQUEST_OWNED_CHILD_TOOLS, (
        "services/tools/tool-manifest.json changed which tools Electron owns. "
        "Extend EXPECTED_ELECTRON_BRIDGE_TOOLS deliberately, then confirm the "
        "new tool actually reaches the provider schema below."
    )


def test_the_computer_tool_needs_a_model_that_can_see(tmp_path) -> None:
    kernel = _kernel(str(tmp_path))
    assert "computer" in _payload_names(kernel, plan_mode=False)
    kernel._engine = SimpleNamespace(supports_tool_calling=True)
    names = _payload_names(kernel, plan_mode=False)
    assert "computer" not in names
    assert "browser" in names  # only the computer tool depends on sight


def test_electron_owned_manifest_tools_reach_the_provider_schema(tmp_path) -> None:
    names = _payload_names(_kernel(str(tmp_path)), plan_mode=False)
    plan_mode_only = {
        entry["name"]
        for entry in _electron_owned_entries()
        if (entry.get("availability") or {}).get("plan_mode_only")
    }
    expected = EXPECTED_ELECTRON_BRIDGE_TOOLS - plan_mode_only - PREPARATION_ONLY_TOOLS

    missing = sorted(expected - names)
    assert not missing, (
        "Electron-owned tools missing from the provider schema: "
        f"{missing}. Every owner=electron tool must reach the model through the "
        "sidecar Electron-bridge descriptors."
    )
    assert plan_mode_only.isdisjoint(names)


def test_electron_owned_read_only_tools_reach_the_plan_mode_schema(tmp_path) -> None:
    names = _payload_names(_kernel(str(tmp_path)), plan_mode=True)
    expected = {
        entry["name"]
        for entry in _electron_owned_entries()
        if entry.get("read_only") is True
    } & (EXPECTED_ELECTRON_BRIDGE_TOOLS - PREPARATION_ONLY_TOOLS)

    # Plan mode is read-only, so write-capable Electron tools are correctly
    # withheld; every read-only one -- including `ask_user`, which the plan-mode
    # prompt instructs the model to call -- must be offered. This pair is the
    # point: no derivation-level assertion can show that `ask_user` survives the
    # read-only gate while `exit_plan_mode` gates on mode.
    missing = sorted(expected - names)
    assert not missing, (
        "read-only Electron-owned tools missing from the plan-mode provider "
        f"schema: {missing}"
    )
    assert {"ask_user", "exit_plan_mode"} <= names
    # Row 224 B6: the read-only target list is offered in plan mode, the command runner is not.
    assert "list_build_targets" in names
    # Row 224 C8c: the owner's per-project grant is the consent for a server to run.
    assert "lsp" in names
    assert "run_command" not in names


@pytest.mark.parametrize(
    ("config_flag", "gated_tools"),
    [
        ("tools_worktree_enabled", {"worktree_list", "worktree_create", "worktree_select", "worktree_delete"}),
        ("tools_automations_enabled", {"automation_list"}),
        ("tools_workspace_present_enabled", {"workspace_present"}),
        ("tools_preview_test_enabled", {"preview_test"}),
        ("tools_browser_use_enabled", {"browser"}),
        ("tools_run_view_enabled", {"run_view_look", "run_view_restart"}),
        ("tools_computer_use_enabled", {"computer"}),
        ("tools_verify_enabled", {"verify"}),
        ("tools_image_generate_enabled", {"image_generate"}),
        ("tools_home_enabled", {"home"}),
        ("tools_task_board_enabled", {"task_board"}),
        ("tools_project_notes_enabled", {"project_notes"}),
        ("tools_conversations_enabled", {"conversations_recent", "conversation_open", "conversations_search"}),
        ("tools_session_directory_enabled", {"sessions_list", "session_status", "session_transcript", "session_stop", "session_prioritize"}),
        ("tools_primary_settings_enabled", {"settings_get", "settings_change"}),
        ("tools_primary_chat_manage_enabled", {"chat_organize", "chat_configure"}),
        ("tools_primary_chat_placement_enabled", {"project_create", "projects_list"}),
        ("tools_primary_app_view_enabled", {"app_view"}),
        ("tools_primary_chat_export_enabled", {"session_export"}),
        ("tools_terminal_enabled", {"terminal_read", "terminal_run"}),
        ("tools_primary_schedules_enabled", {"schedule_list", "schedule_change"}),
        ("tools_primary_digests_enabled", {"away_digest"}),
        ("tools_next_step_enabled", {"suggest_next_step"}),
        ("tools_lsp_enabled", {"lsp"}),
    ],
)
def test_manifest_config_flags_still_gate_their_bridge_groups(
    tmp_path, config_flag: str, gated_tools: set[str]
) -> None:
    # Byte-identity guard for the deleted ELECTRON_*_TOOL_NAMES tuples: the
    # manifest's availability.config_flag must gate exactly the group its tuple
    # used to, and nothing else. Asserted on the bridge descriptors themselves,
    # not on the payload -- assembly re-checks the same flag downstream, so a
    # payload-level assertion here passes even if the resolver stops gating at
    # all (verified by mutation), which would leave runtime_registered lying.
    kernel = _kernel(str(tmp_path), **{config_flag: False})
    bridged = {
        descriptor.name
        for descriptor in tool_resolution._electron_bridge_runtime_descriptors(
            kernel._config
        )
    }

    assert gated_tools.isdisjoint(bridged)
    assert EXPECTED_ELECTRON_BRIDGE_TOOLS - gated_tools == bridged
    # ...and the user-visible consequence still holds end to end.
    assert gated_tools.isdisjoint(_payload_names(kernel, plan_mode=False))


def test_every_expected_bridge_tool_is_registered_when_all_flags_are_on(
    tmp_path,
) -> None:
    bridged = {
        descriptor.name
        for descriptor in tool_resolution._electron_bridge_runtime_descriptors(
            _kernel(str(tmp_path))._config
        )
    }
    assert bridged == EXPECTED_ELECTRON_BRIDGE_TOOLS
    assert not tool_resolution._electron_bridge_runtime_descriptors(
        _kernel(str(tmp_path), electron_tool_bridge_enabled=False)._config
    )


def test_child_tools_are_request_owned_without_global_config_mutation(tmp_path):
    kernel = _kernel(str(tmp_path))
    context = ChatRequestContext(request_id="request", trace_id=None, session_id="session",
        mode="assist", approvals_pre_granted=False, workspace_root_present=True,
        runtime_children_enabled=True)
    names = {item["name"] for item in tool_resolution.build_tool_payload(kernel, None, request_context=context)}
    assert REQUEST_OWNED_CHILD_TOOLS <= names
    assert REQUEST_OWNED_CHILD_TOOLS.isdisjoint(_payload_names(kernel, plan_mode=False))
    assert not hasattr(kernel._config, "runtime_children_enabled")


def test_child_tools_are_not_offered_unless_the_switch_is_set(tmp_path, monkeypatch):
    monkeypatch.delenv(RUNTIME_CHILD_TOOLS_FLAG, raising=False)
    kernel = _kernel(str(tmp_path))
    context = ChatRequestContext(request_id="request", trace_id=None, session_id="session",
        mode="assist", approvals_pre_granted=False, workspace_root_present=True,
        runtime_children_enabled=True)
    names = {item["name"] for item in tool_resolution.build_tool_payload(kernel, None, request_context=context)}
    assert REQUEST_OWNED_CHILD_TOOLS.isdisjoint(names)
