"""Row 242: a small served window sends fewer tool schemas, so the conversation keeps room.

The room target is half the compaction point (plan section 4); below 64K the point is three
quarters of the window, so the tools sent in full plus the system allowance must fit in
three eighths of it.
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.config_models import RuntimeConfig
from sidecar.ai.context.token_budget import TokenBudget, estimate_tool_schema_tokens
from sidecar.ai.feature_flags import FEATURE_TOOL_SEARCH
from sidecar.ai.mcp.models import MCPToolDescriptor
from sidecar.ai.tools.catalog import BUILTIN_MCP_SERVER_NAME, manifest_descriptors
from sidecar.ai.tools.small_window_tools import (
    SMALL_WINDOW_DEFER_GROUPS,
    SYSTEM_PROMPT_ALLOWANCE_TOKENS,
    room_target_tokens,
    small_window_deferrals,
)
from sidecar.ai.tools.tool_search import TOOL_SEARCH_RESULT_KIND, build_search_index
from sidecar.ai.tools.tool_search_handler import handle_tool_search
from tests.sidecar.ai.routing.test_router import _build_router, _StubEngine, _StubMCPClient

_GROUPED = {name for group in SMALL_WINDOW_DEFER_GROUPS for name in group}
# The Settings switches the 2026-12-12 Qwen4 gate chat ran with (browser off).
_GATE_TOOL_SWITCHES = {
    "tools_shell_enabled": True,
    "tools_home_enabled": True,
    "tools_image_generate_enabled": True,
    "tools_preview_test_enabled": True,
    "tools_project_notes_enabled": True,
    "tools_next_step_enabled": True,
    "tools_task_board_enabled": True,
    "tools_todo_enabled": True,
}
# Offered only with JENNY_ENABLE_RUNTIME_CHILD_TOOLS=1, so the app does not register them.
_RUNTIME_CHILD_TOOLS = frozenset({"session_spawn", "session_wait", "session_result"})
_CORE = (
    "read_file",
    "edit_file",
    "write_file",
    "list_dir",
    "glob_files",
    "grep_search",
    "run_command",
    "git_status",
    "git_diff",
    "todo_write",
    "ask_user",
    "recall_tool_output",
)


class _ServedWindowEngine(_StubEngine):
    """A llama-server-like engine: a large native window served at a smaller one."""

    def __init__(self, served: int, native: int = 262_144) -> None:
        super().__init__(plans=[])
        self._served = served
        self._native = native

    def get_model_context_length(self) -> int | None:
        return self._native

    def get_configured_context_length(self) -> int | None:
        return self._served


def _registered_builtins() -> _StubMCPClient:
    """Every manifest tool registered on the built-in server, as the running app does."""
    return _StubMCPClient(
        {
            descriptor.name: MCPToolDescriptor(
                name=descriptor.name,
                description=descriptor.description,
                input_schema=descriptor.input_schema,
                side_effecting=descriptor.side_effecting,
                server_name=BUILTIN_MCP_SERVER_NAME,
            )
            for descriptor in manifest_descriptors(config=None)
            if descriptor.name not in _RUNTIME_CHILD_TOOLS
        }
    )


def _router(served: int, **config: Any) -> tuple[Any, _ServedWindowEngine]:
    engine = _ServedWindowEngine(served)
    fields: dict[str, Any] = {
        "engine_type": "mock",
        "model": "mock-v1",
        "feature_flags": {FEATURE_TOOL_SEARCH: True},
        "tool_search_mode": "tst-auto",
        "context_length": None,
        "electron_tool_bridge_enabled": True,
        **_GATE_TOOL_SWITCHES,
    }
    fields.update(config)
    router = _build_router(
        config=RuntimeConfig(**fields), engine=engine, mcp_client=_registered_builtins()
    )
    return router, engine


def _first_call(
    served: int,
    *,
    messages: list[dict[str, Any]] | None = None,
    tool_preferences: dict[str, Any] | None = None,
    **config: Any,
) -> tuple[dict[str, dict[str, Any]], str]:
    router, engine = _router(served, **config)
    history = messages or [{"role": "user", "content": "Read the logs and list the errors."}]
    kwargs: dict[str, Any] = {}
    if tool_preferences is not None:
        kwargs["tool_preferences"] = tool_preferences
    router.build_chat_decision(
        request_id=f"req_small_window_{served}",
        messages=history,
        latest_user_content=str(history[-1]["content"]),
        mode="assist",
        approvals_pre_granted=True,
        **kwargs,
    )
    call = engine.calls[0]
    visible = "\n".join(
        [str(call.get("system") or "")]
        + [str(row.get("content") or "") for row in call["messages"]]
    )
    return {schema["name"]: schema for schema in call["tools"]}, visible


def _full(tools: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    return [schema for schema in tools.values() if "parameters" in schema]


def test_room_target_is_half_the_compaction_point_below_64k() -> None:
    for window in (16_384, 24_576, 32_768, 40_960, 49_152):
        point = TokenBudget(context_window=window, max_output_tokens=16_384).trigger()
        assert abs(room_target_tokens(window) - point // 2) <= 1, window


def test_32k_served_window_leaves_the_room_target() -> None:
    """The red run: at a served 32K window the full tool list left too little room."""
    tools, visible = _first_call(32_768)

    sent = estimate_tool_schema_tokens(_full(tools))
    assert sent + SYSTEM_PROMPT_ALLOWANCE_TOKENS <= room_target_tokens(32_768), sent
    for name in _CORE:
        assert "parameters" in tools[name], f"core tool {name} was trimmed"
    assert "parameters" in tools["tool_search"]
    deferred = {name for name, schema in tools.items() if schema.get("defer_loading") is True}
    assert deferred & _GROUPED, "nothing was deferred at 32K"
    for name in deferred & _GROUPED:
        assert name in visible, f"{name} is not named in the not-loaded line"


def test_64k_and_larger_windows_send_the_same_list_as_without_the_trim(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    trimmed, _ = _first_call(65_536)
    monkeypatch.setenv("JENNY_ENABLE_SMALL_WINDOW_TOOL_TRIM", "0")
    untouched, _ = _first_call(65_536)

    assert trimmed == untouched


def test_kill_switch_restores_the_full_list_at_32k(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("JENNY_ENABLE_SMALL_WINDOW_TOOL_TRIM", "0")
    tools, _ = _first_call(32_768)

    for name in _GROUPED & set(tools):
        assert "parameters" in tools[name], f"{name} was deferred with the switch off"


def test_claude_api_route_keeps_its_fixed_full_list_at_32k() -> None:
    tools, visible = _first_call(
        32_768,
        engine_type="api-provider",
        model="claude-sonnet-5-5",
        api_provider_descriptor={"transport": "anthropic_messages_v1"},
    )

    assert "tool_search" not in tools
    assert all("defer_loading" not in schema for schema in tools.values())
    assert "Not loaded this turn" not in visible


def test_a_tool_switched_off_stays_off_rather_than_deferred() -> None:
    tools, visible = _first_call(32_768, tool_preferences={"disabled_tools": ["image_generate"]})

    assert "image_generate" not in tools
    assert "image_generate" not in visible


def test_a_trimmed_tool_loaded_earlier_in_the_chat_is_sent_in_full() -> None:
    plain, _ = _first_call(32_768)
    before = {name for name, schema in plain.items() if schema.get("defer_loading") is True}
    loaded = "image_generate"
    assert loaded in before
    history = [
        {"role": "user", "content": "Find the tool."},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call_ts",
                    "type": "function",
                    "function": {
                        "name": "tool_search",
                        "arguments": f'{{"query": "select:{loaded}"}}',
                    },
                }
            ],
        },
        {
            "role": "tool",
            "tool_call_id": "call_ts",
            "name": "tool_search",
            "content": f"Found 1 tool(s):\n- {loaded}: loaded",
            "tool_result": {
                "tool_name": "tool_search",
                "output": f"Found 1 tool(s):\n- {loaded}: loaded",
                "metadata": {"kind": TOOL_SEARCH_RESULT_KIND, "discovered_tools": [loaded]},
            },
        },
        {"role": "user", "content": "Now use it."},
    ]
    tools, _ = _first_call(32_768, messages=history)

    assert "parameters" in tools[loaded]
    after = {name for name, schema in tools.items() if schema.get("defer_loading") is True}
    assert after == before - {loaded}, "a load moved another group in or out of the list"


def _sized(**tokens: int) -> dict[str, dict[str, Any]]:
    return {name: {"name": name, "parameters": {}, "t": size} for name, size in tokens.items()}


def _count(schemas: Any) -> int:
    return sum(int(schema["t"]) for schema in schemas)


def test_the_64k_fence_holds_even_when_the_tools_would_not_fit() -> None:
    huge = _sized(read_file=40_000, preview_test=5_000, image_generate=5_000)

    at_fence = small_window_deferrals(
        window=65_536, sent_schemas=huge, loaded_names=(), count_tokens=_count
    )
    below = small_window_deferrals(
        window=65_535, sent_schemas=huge, loaded_names=(), count_tokens=_count
    )

    assert at_fence == frozenset()
    assert below == {"preview_test", "image_generate"}


def test_a_load_is_not_counted_so_it_never_moves_another_group() -> None:
    # 16K: target 6,144, less the 2,048 allowance, leaves 4,096 for the tools.
    sent = _sized(read_file=3_500, preview_test=500, image_generate=500, home=500)

    before = small_window_deferrals(
        window=16_384, sent_schemas=sent, loaded_names=(), count_tokens=_count
    )
    after = small_window_deferrals(
        window=16_384, sent_schemas=sent, loaded_names=("preview_test",), count_tokens=_count
    )

    assert before == {"preview_test", "image_generate"}
    assert after == {"image_generate"}


def test_a_lower_compaction_ratio_lowers_the_room_target() -> None:
    assert room_target_tokens(32_768) == 12_288
    assert room_target_tokens(32_768, compact_ratio=0.5) == 8_192


def test_no_trim_when_tool_search_is_switched_off() -> None:
    tools, visible = _first_call(32_768, tool_preferences={"disabled_tools": ["tool_search"]})

    assert "tool_search" not in tools
    for name in _GROUPED & set(tools):
        assert "parameters" in tools[name], f"{name} was trimmed with no way to load it"


def test_group_mates_load_together() -> None:
    descriptors = [
        SimpleNamespace(name=name, description=f"{name} tool", search_hint="", aliases=())
        for name in ("dataset_inspect", "dataset_query")
    ]
    index = build_search_index(frozenset({"dataset_inspect", "dataset_query"}), descriptors)
    loaded: set[str] = set()

    handle_tool_search(
        {"query": "select:dataset_inspect"},
        search_index=index,
        un_deferred_set=loaded,
        schema_for=lambda name: {"name": name, "description": name},
    )

    assert loaded == {"dataset_inspect", "dataset_query"}
