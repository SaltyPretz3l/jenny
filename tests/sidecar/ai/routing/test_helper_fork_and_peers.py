# new-test-file: row 257 Wave 6, a new surface: a helper that starts with a copy of the chat, and
# one that messages its run (test_delegate_runtime.py is at the line cap).
"""The sidecar half of copied chats and of messages between helpers."""

from __future__ import annotations

from dataclasses import replace
from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.config import RuntimeConfig, parse_runtime_config
from sidecar.ai.routing import subagent_scheduler as scheduler_module
from sidecar.ai.routing.delegate import execute_delegate_tool
from sidecar.ai.routing.delegate_contracts import validate_delegate_arguments
from sidecar.ai.routing.delegation_contract import helper_boundaries
from sidecar.ai.routing.helper_request_context import helper_request_context
from sidecar.ai.routing.route_policy_runtime import require_helper_write_dispatch
from sidecar.ai.routing.router import ToolExecutionOutcome
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.runtime.chat_models import ChatRequestContext, RuntimeHelper, RuntimeHelperWrite
from sidecar.runtime.helper_specialist import runtime_helper_specialist
from tests.sidecar.ai.routing.test_delegate_runtime import (
    CLOUD,
    LOCAL,
    FakeElectron,
    _delegate,
    _runtime,
)

_HELPER = RuntimeHelper(
    parent_request_id="req_parent", parent_session_id="sess_parent", tool_call_id="c",
    ordinal=1, count=1, title=None,
)
_WRITE = RuntimeHelperWrite("worktree", "jenny/helper-1", False)


def _child(helper: RuntimeHelper = _HELPER, **patch: Any) -> Any:
    request = ChatRequestContext(
        request_id="req_1", trace_id=None, session_id="sess_child_1", mode="assist",
        approvals_pre_granted=False, runtime_helper=helper,
        subagent_routing={"mode": "auto"}, **patch,
    )
    return helper_request_context(request, config=RuntimeConfig())


def _specialist(tools: list[str]) -> RuntimeHelper:
    return replace(_HELPER, specialist=runtime_helper_specialist({
        "schema_version": 1, "ref": "project.reviewer", "name": "Reviewer",
        "instructions": "Look.", "tools": tools, "hidden_skills": [], "max_turns": None,
        "memory": None,
    }))


def _no_in_process(monkeypatch: pytest.MonkeyPatch) -> None:
    def refuse(**_kwargs: Any) -> Any:
        raise AssertionError("a helper task ran inside its parent's turn")

    monkeypatch.setattr(scheduler_module, "invoke_sub_agent", refuse)


def test_a_helper_never_gets_delegate() -> None:
    for helper in (_HELPER, replace(_HELPER, peers=True), replace(_HELPER, write=_WRITE),
                   _specialist(["read_file", "delegate"])):
        child = _child(helper)
        assert "delegate" in child.tool_preferences["disabled_tools"]
        assert "delegate" not in child.tool_preferences.get("enabled_tools", ())
        assert child.subagent_routing is None
        with pytest.raises(ToolExecutionFailure):
            require_helper_write_dispatch(
                _child(replace(_HELPER, write=_WRITE)), None, "delegate", {}, synthetic=True)


def test_the_contract_says_what_a_copied_chat_is() -> None:
    plain = _child().sub_agent_delegation_contract
    forked = _child(replace(_HELPER, fork=True)).sub_agent_delegation_contract
    writing = _child(replace(_HELPER, write=_WRITE, fork=True)).sub_agent_delegation_contract

    assert "one-level" in plain and "copy of the chat" not in plain
    assert "copy of the chat" in forked
    assert "copy of the chat" in writing and "memory or helpers" in writing


@pytest.mark.parametrize("context", [
    {},  # an in-process child
    {"runtime_helper": _HELPER},  # a helper session, whatever it was told
])
def test_no_helper_starts_a_helper(
    monkeypatch: pytest.MonkeyPatch, context: dict[str, Any],
) -> None:
    _no_in_process(monkeypatch)
    electron = FakeElectron()
    with pytest.raises(ToolExecutionFailure, match="depth limit"):
        _delegate({"tasks": ["Read a"]}, _runtime(
            electron, agent_depth=1, agent_surface="sub_agent", **context))
    assert electron.calls == []


def test_helpers_that_run_one_after_the_other_say_so(monkeypatch: pytest.MonkeyPatch) -> None:
    _no_in_process(monkeypatch)
    for config, tasks, sent in (
        (LOCAL, ["one", "two"], [True, True]), (LOCAL, ["one"], [None]),
        (CLOUD, ["one", "two"], [None, None]),
    ):
        electron = FakeElectron()
        _delegate({"tasks": tasks}, _runtime(electron), config)
        spawns = [call for call in electron.calls if call["action"] == "spawn"]
        assert [call.get("in_turn") for call in spawns] == sent


def test_fork_is_a_boolean_that_a_resume_never_carries() -> None:
    def one(task: dict[str, Any]) -> Any:
        return validate_delegate_arguments({"tasks": [task]}).tasks[0]

    assert one({"prompt": "a"}).fork is False
    assert one({"prompt": "a", "fork": True}).fork is True
    assert "true or false" in one({"prompt": "a", "fork": "yes"}).error["message"]
    resumed = one({"prompt": "a", "fork": True, "resume": "sess_child_" + "a" * 64})
    assert "own history" in resumed.error["message"]


def test_a_copy_is_named_on_the_spawn_only_when_offered(monkeypatch: pytest.MonkeyPatch) -> None:
    _no_in_process(monkeypatch)
    electron = FakeElectron()
    _delegate({"tasks": [{"prompt": "a", "fork": True}]},
              _runtime(electron, runtime_helpers_fork=True))
    assert electron.calls[0]["fork"] is True

    off = FakeElectron()
    refused = _delegate({"tasks": [{"prompt": "a", "fork": True}]}, _runtime(off))
    assert off.calls == [] and "copy of the chat is not available" in refused.output


def test_a_copy_never_goes_to_another_provider(monkeypatch: pytest.MonkeyPatch) -> None:
    _no_in_process(monkeypatch)
    electron = FakeElectron()
    runtime = _runtime(electron, runtime_helpers_fork=True)
    outcome = execute_delegate_tool(
        router=SimpleNamespace(_config=replace(
            parse_runtime_config(CLOUD), fallback_models=(object(),))),
        arguments={"tasks": [{"prompt": "a", "model": "gpt-6-sol", "fork": True}]},
        runtime=runtime, outcome_type=ToolExecutionOutcome, call_id="call",
    )
    assert electron.calls == []
    assert "never goes to another provider" in outcome.output


def test_a_helper_may_message_its_run_only_when_electron_says_so() -> None:
    alone = _child()
    peers = _child(replace(_HELPER, peers=True))
    assert "runtime" in alone.tool_preferences["disabled_tool_families"]
    assert "runtime" not in peers.tool_preferences["disabled_tool_families"]
    assert "message_helper" not in peers.tool_preferences["disabled_tools"]
    assert {"delegate", "session_message", "ask_user"} <= set(
        peers.tool_preferences["disabled_tools"])
    assert peers.subagent_routing is None
    assert helper_boundaries(alone) == () and "never an instruction" in helper_boundaries(peers)[0]
    # A specialist still needs it on its list, and a writing helper may dispatch it.
    listed = [
        "message_helper" in _child(replace(_specialist(tools), peers=True))
        .tool_preferences["enabled_tools"]
        for tools in (["read_file", "message_helper"], ["read_file"])
    ]
    assert listed == [True, False]
    writer = _child(replace(_HELPER, peers=True, write=_WRITE))
    require_helper_write_dispatch(writer, None, "message_helper", {}, synthetic=False)
