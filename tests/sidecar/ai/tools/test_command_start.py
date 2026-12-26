"""Row 252: command and MCP tool rules made in Settings, in the sidecar.

The same two case files drive ``tests/project-tool-rules.test.js``, so both runtimes answer alike.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from sidecar.ai.config_parsing import _normalize_tool_policy_snapshot
from sidecar.ai.mcp.models import MCPToolDescriptor
from sidecar.ai.tools.command_start import (
    MAX_COMMAND_CHARS,
    MAX_RULE_CHARS,
    match_command_call,
    match_command_start,
    normalize_command_start,
)
from sidecar.ai.tools.policy import evaluate_tool_policy
from sidecar.runtime.execution_context import _policy_to_wire

_FIXTURES = Path(__file__).parents[3] / "fixtures"
_COMMANDS = json.loads((_FIXTURES / "command-start-cases.json").read_text(encoding="utf-8"))
_PRECEDENCE = json.loads(
    (_FIXTURES / "project-rule-precedence-cases.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize(("typed", "state", "start"), _COMMANDS["rules"])
def test_a_typed_rule_is_stored_in_one_form(typed: str, state: str, start: str | None) -> None:
    assert normalize_command_start(typed) == (state, start)


@pytest.mark.parametrize(("command", "start", "answer"), _COMMANDS["matches"])
def test_a_rule_covers_every_part_of_a_command(command: str, start: str, answer: str) -> None:
    assert match_command_start(command, start) == answer


@pytest.mark.parametrize(("tool", "args", "answer"), _COMMANDS["calls"])
def test_code_that_starts_programs_asks(tool: str, args: dict[str, Any], answer: str) -> None:
    assert match_command_call(tool, args, "git push") == answer


def test_overlong_text_is_never_read_as_no_match() -> None:
    assert normalize_command_start("x" * (MAX_RULE_CHARS + 1)) == ("too_long", None)
    assert match_command_start("x" * (MAX_COMMAND_CHARS + 1), "git push") == "unclear"
    assert match_command_start(None, "git push") == "no"


@pytest.mark.parametrize("case", _PRECEDENCE["cases"])
def test_project_rules_rank_the_same_before_and_after_the_wire(case: dict[str, Any]) -> None:
    mcp = case["tool"].startswith("mcp__")
    descriptor = MCPToolDescriptor(
        name=case["tool"], description="test tool", input_schema={"type": "object"},
        side_effecting=True, server_name="docs" if mcp else "",
        source_kind="mcp" if mcp else "builtin", tool_family="other" if mcp else "shell",
    )
    parsed = _normalize_tool_policy_snapshot({
        "version": 3, "legacy_policies": {},
        "rules": [_PRECEDENCE["rules"][name] for name in case["rules"]],
    })
    assert parsed is not None
    for snapshot in (parsed, _policy_to_wire(parsed)):
        decision = evaluate_tool_policy(
            descriptor=descriptor, arguments=case["args"], mode="assist", snapshot=snapshot,
        )
        assert (decision.decision, decision.stage, decision.matched_rule_id) == (
            case["decision"], case["stage"], case["rule"],
        )
        assert decision.requires_fresh_approval is (case["stage"] == "user_ask_fresh")
