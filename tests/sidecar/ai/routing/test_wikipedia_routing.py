"""Integration tests for Wikipedia config, MCP forwarding, citations, limits, and gates."""

from __future__ import annotations

import json
from types import SimpleNamespace

from sidecar.ai.config import parse_runtime_config
from sidecar.ai.container_mcp_servers import _default_mcp_servers
from sidecar.ai.context.builder import ContextBuilder
from sidecar.ai.context.builder_shared import RuntimeToolStatus
from sidecar.ai.mcp.builtin_server import _default_tools
from sidecar.ai.mcp.builtin_server_cli import build_argument_parser, builtin_tool_config
from sidecar.ai.routing import exploration_checkpoint, wikipedia_search_limit
from sidecar.ai.routing.helper_request_context import helper_request_context
from sidecar.ai.routing.router import ToolExecutionOutcome
from sidecar.ai.tools.assembly import ToolAssemblyContext, assemble_tool_contract
from sidecar.ai.tools.builtins.web_citation_numbering import number_turn_web_citations
from sidecar.ai.tools.catalog import (
    BUILTIN_MCP_SERVER_NAME,
    MANAGED_SIDECAR_SURFACE,
    build_tool_catalog,
)
from sidecar.ai.tools.registry import build_tool_bindings
from sidecar.runtime.chat_models import ChatRequestContext, RuntimeHelper

VALID_WIKI = {
    "base_url": "http://127.0.0.1:8036",
    "book": "wikipedia_en_all_nopic_2026-06",
    "edition": "June 2026",
    "wiki_host": "en.wikipedia.org",
}


def test_parse_runtime_config_validates_wikipedia_block_and_hosted_blocks_it() -> None:
    cfg = parse_runtime_config({"tools_wikipedia_enabled": True, "wikipedia": VALID_WIKI})
    assert cfg.tools_wikipedia_enabled is True
    assert cfg.wikipedia is not None
    assert cfg.wikipedia.base_url == "http://127.0.0.1:8036"
    assert cfg.wikipedia.wiki_host == "en.wikipedia.org"

    # Non-loopback URL, bad wiki_host, or bad book -> rejected to None and flag forced False.
    for bad in (
        {**VALID_WIKI, "base_url": "http://192.168.1.5:8036"},
        {**VALID_WIKI, "wiki_host": "example.com"},
        {**VALID_WIKI, "book": "../escape"},
        {**VALID_WIKI, "edition": 123},
    ):
        parsed = parse_runtime_config({"tools_wikipedia_enabled": True, "wikipedia": bad})
        assert parsed.wikipedia is None
        assert parsed.tools_wikipedia_enabled is False

    # Empty edition string is allowed (matches S1 when a ZIM omits <dc:issued>).
    no_date = parse_runtime_config(
        {"tools_wikipedia_enabled": True, "wikipedia": {**VALID_WIKI, "edition": ""}}
    )
    assert no_date.tools_wikipedia_enabled is True
    assert no_date.wikipedia is not None
    assert no_date.wikipedia.edition == ""

    # Hosted server mode forces Wikipedia off even if enabled in raw config.
    hosted = parse_runtime_config(
        {
            "host_mode": "server",
            "host_execution_policy_version": 1,
            "tools_wikipedia_enabled": True,
            "wikipedia": VALID_WIKI,
        }
    )
    assert hosted.tools_wikipedia_enabled is False
    assert hosted.wikipedia is None


def test_flag_off_hides_tools_and_flag_on_exposes_in_strict_mode() -> None:
    off_cfg = parse_runtime_config({"tools_wikipedia_enabled": False})
    off_bindings = build_tool_bindings(config=off_cfg, configure=False)
    assert "wiki_search" not in off_bindings
    assert "wiki_read" not in off_bindings

    on_cfg = parse_runtime_config(
        {"tools_wikipedia_enabled": True, "wikipedia": VALID_WIKI, "safety_mode": "strict"}
    )
    on_bindings = build_tool_bindings(config=on_cfg, configure=False)
    assert "wiki_search" in on_bindings
    assert "wiki_read" in on_bindings

    descriptors = build_tool_catalog(
        config=on_cfg,
        bound_names=on_bindings.keys(),
        bound_server_name=BUILTIN_MCP_SERVER_NAME,
    )
    contract = assemble_tool_contract(
        descriptors,
        ToolAssemblyContext(
            surface=MANAGED_SIDECAR_SURFACE,
            config=on_cfg,
            mode="assist",
            safety_mode="strict",
            workspace_root_present=False,
        ),
    )
    assert contract.executable_descriptor("wiki_search") is not None
    assert contract.executable_descriptor("wiki_read") is not None
    # Never deferred behind tool_search.
    assert contract.entry("wiki_search").deferred is False
    assert contract.entry("wiki_read").deferred is False


def test_default_mcp_servers_forward_wikipedia_args_and_cli_parses_them() -> None:
    on_cfg = parse_runtime_config({"tools_wikipedia_enabled": True, "wikipedia": VALID_WIKI})
    server = _default_mcp_servers(on_cfg, workspace_root=None)[0]
    argv = list(server.args[2:])
    assert "--wikipedia-enabled" in argv
    assert argv[argv.index("--wikipedia-enabled") + 1] == "1"
    assert argv[argv.index("--wikipedia-base-url") + 1] == "http://127.0.0.1:8036"
    assert argv[argv.index("--wikipedia-book") + 1] == VALID_WIKI["book"]
    assert argv[argv.index("--wikipedia-edition") + 1] == VALID_WIKI["edition"]
    assert argv[argv.index("--wikipedia-wiki-host") + 1] == VALID_WIKI["wiki_host"]

    parsed, _extra = build_argument_parser().parse_known_args(argv)
    tool_cfg = builtin_tool_config(
        parsed,
        host_mode="desktop",
        host_execution_policy_version=None,
        desktop_execution_policy_version=None,
    )
    tools = _default_tools(tool_cfg, workspace_root_present=False)
    assert "wiki_search" in tools
    assert "wiki_read" in tools

    off_cfg = parse_runtime_config({"tools_wikipedia_enabled": False})
    off_server = _default_mcp_servers(off_cfg, workspace_root=None)[0]
    off_argv = list(off_server.args[2:])
    assert off_argv[off_argv.index("--wikipedia-enabled") + 1] == "0"
    assert "--wikipedia-base-url" not in off_argv


def test_helpers_do_not_receive_wikipedia_tools() -> None:
    cfg = parse_runtime_config({"tools_wikipedia_enabled": True, "wikipedia": VALID_WIKI})
    parent = ChatRequestContext(
        request_id="req-child",
        trace_id=None,
        session_id="sess-child",
        mode="assist",
        approvals_pre_granted=False,
        runtime_helper=RuntimeHelper(
            parent_request_id="req-parent",
            parent_session_id="sess-parent",
            tool_call_id="tc-1",
            ordinal=1,
            count=1,
            title="Check facts",
        ),
    )
    child = helper_request_context(parent, config=cfg)
    assert "wikipedia" in child.tool_preferences["disabled_tool_families"]

    bindings = build_tool_bindings(config=cfg, configure=False)
    descriptors = build_tool_catalog(
        config=cfg, bound_names=bindings.keys(), bound_server_name=BUILTIN_MCP_SERVER_NAME
    )
    contract = assemble_tool_contract(
        descriptors,
        ToolAssemblyContext(
            surface=MANAGED_SIDECAR_SURFACE,
            config=cfg,
            mode="assist",
            tool_preferences=child.tool_preferences,
            workspace_root_present=True,
        ),
    )
    assert contract.executable_descriptor("wiki_search") is None
    assert contract.executable_descriptor("wiki_read") is None


def test_mixed_web_and_wikipedia_turn_keeps_unique_citation_numbers() -> None:
    runtime = SimpleNamespace(web_citation_high=None)
    messages: list[dict[str, object]] = [{"role": "user", "content": "Compare facts"}]

    web_res = ToolExecutionOutcome(
        tool_name="web_search",
        output=json.dumps(
            {
                "citations": [
                    {"id": "web:1", "url": "https://example.com/a", "title": "A"},
                    {"id": "web:2", "url": "https://example.com/b", "title": "B"},
                ]
            }
        ),
        success=True,
    )
    out1 = number_turn_web_citations(runtime, web_res, messages)
    assert runtime.web_citation_high == 2
    assert json.loads(out1.output)["citations"][0]["id"] == "web:1"

    wiki_res = ToolExecutionOutcome(
        tool_name="wiki_search",
        output=json.dumps(
            {
                "citations": [
                    {"id": "web:1", "url": "https://en.wikipedia.org/wiki/Moon", "title": "Moon"},
                ]
            }
        ),
        success=True,
    )
    out2 = number_turn_web_citations(runtime, wiki_res, messages)
    parsed2 = json.loads(out2.output)
    assert parsed2["citations"][0]["id"] == "web:3"
    assert parsed2["citation_offset"] == 2
    assert runtime.web_citation_high == 3

    read_res = ToolExecutionOutcome(
        tool_name="wiki_read",
        output=json.dumps(
            {
                "citations": [
                    {"id": "web:1", "url": "https://en.wikipedia.org/wiki/Moon", "title": "Moon"},
                ]
            }
        ),
        success=True,
    )
    out3 = number_turn_web_citations(runtime, read_res, messages)
    parsed3 = json.loads(out3.output)
    assert parsed3["citations"][0]["id"] == "web:4"
    assert parsed3["citation_offset"] == 3


def test_wikipedia_search_limit_nudges_at_5_and_refuses_after_12() -> None:
    assert "wiki_search" in exploration_checkpoint.EXPLORATION_TOOLS
    assert "wiki_read" in exploration_checkpoint.EXPLORATION_TOOLS

    loop = SimpleNamespace(
        wiki_search_calls=0,
        wiki_search_nudged=False,
        working_messages=[],
        runtime=SimpleNamespace(audit=lambda *_a, **_k: None),
    )
    ok_search = ToolExecutionOutcome(tool_name="wiki_search", output="{}", success=True)
    failed_search = ToolExecutionOutcome(tool_name="wiki_search", output="err", success=False)
    search_call = SimpleNamespace(tool_id="wiki_search")
    read_call = SimpleNamespace(tool_id="wiki_read")

    # Failed searches do not burn the turn search limit (aligned with seed_used_count).
    wikipedia_search_limit.observe_round(loop, (failed_search, failed_search))
    assert loop.wiki_search_calls == 0

    for _ in range(4):
        wikipedia_search_limit.observe_round(loop, (ok_search,))
    assert loop.wiki_search_calls == 4
    assert loop.wiki_search_nudged is False
    assert loop.working_messages == []

    # 5th successful search injects one nudge.
    wikipedia_search_limit.observe_round(loop, (ok_search,))
    assert loop.wiki_search_calls == 5
    assert loop.wiki_search_nudged is True
    assert len(loop.working_messages) == 1
    assert "could not find it in Wikipedia" in loop.working_messages[0]["content"]
    assert wikipedia_search_limit.seed_used_count((ok_search, failed_search, ok_search)) == 2

    # Further searches do not duplicate the nudge.
    wikipedia_search_limit.observe_round(loop, (ok_search,))
    assert len(loop.working_messages) == 1

    # Cap at 12: 11 used allows 1 more search plus any wiki_read; 2nd search is refused.
    allowed, refused = wikipedia_search_limit.filter_wiki_search_calls(
        (search_call, read_call, search_call),
        used=11,
    )
    assert len(allowed) == 2
    assert len(refused) == 1
    assert refused[0].tool_id == "wiki_search"


def test_current_info_guidance_mentions_wikipedia_scope() -> None:
    web_off = RuntimeToolStatus(name="web_search", display_name="Web Search", available=False, reason="config disabled")
    wiki_on = RuntimeToolStatus(name="wiki_search", display_name="Wikipedia Search", available=True)
    web_on = RuntimeToolStatus(name="web_search", display_name="Web Search", available=True)

    text_off = ContextBuilder._render_current_info_guidance(
        tool_statuses=(web_off, wiki_on),
        latest_user_content="What is the latest news today?",
    )
    assert "Offline Wikipedia" in text_off
    assert "settled" in text_off

    text_both = ContextBuilder._render_current_info_guidance(
        tool_statuses=(web_on, wiki_on),
        latest_user_content="What is the latest news today?",
    )
    assert "web_search" in text_both
    assert "offline Wikipedia" in text_both
