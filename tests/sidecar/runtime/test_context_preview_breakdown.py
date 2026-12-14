"""The context preview's nested breakdown: tools by source, deferred tools, memory, bounds.

# new-test-file: test_context_preview.py would pass 600 lines with these cases.
"""

from dataclasses import replace
from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.config_models import RuntimeConfig
from sidecar.ai.context.always_on_memories import build_always_on_section
from sidecar.ai.context.builder import ContextBuilder, SkillScope
from sidecar.ai.context.preview_breakdown import (
    MAX_ITEMS,
    MAX_LABEL_CHARS,
    _instruction_section_key,
    build_breakdown_detail,
    skill_items,
)
from sidecar.ai.context.token_budget import (
    CharEstimationBackend,
    estimate_tool_schema_tokens,
    resolve_auto_compact_ratio,
)
from sidecar.ai.engines.mock import MockEngine
from sidecar.ai.mcp.models import MCPToolDescriptor
from sidecar.ai.memory.contracts import GENERAL_PROJECT_ID, MemoryPolicy
from sidecar.ai.memory.service import MemoryService
from sidecar.ai.memory.store import MemoryStore
from sidecar.ai.routing.router import AgentKernel
from sidecar.protocol import API_VERSION
from sidecar.runtime.request_dispatch_context import process_context_preview
from tests.sidecar.runtime.test_execution_context import _payload

_MCP_TOOL = "mcp__ops__board"
_BIDI = chr(0x202E)  # a right-to-left override: a format control character
_OPS = iter(range(1, 10_000))


class _MCPClient:
    """One MCP-server tool, as a connected server would list it."""

    def __init__(self) -> None:
        self._descriptor = MCPToolDescriptor(
            name=_MCP_TOOL,
            description="Read the team's task board.",
            input_schema={"type": "object", "properties": {"column": {"type": "string"}}},
            side_effecting=False,
            server_name="ops",
        )

    @property
    def available_tools(self) -> list[MCPToolDescriptor]:
        return [self._descriptor]

    def tool_descriptor(self, tool_name: str) -> MCPToolDescriptor | None:
        return self._descriptor if tool_name == _MCP_TOOL else None


@pytest.fixture
def preview(tmp_path, monkeypatch):
    engine = MockEngine()

    def forbidden(*_args, **_kwargs):
        pytest.fail("preview must not generate or execute tools")

    monkeypatch.setattr(engine, "generate", forbidden)
    kernel = AgentKernel(
        config=RuntimeConfig(context_length=32768, tools_enabled=True),
        engine=engine,
        mcp_client=_MCPClient(),
        context_builder=ContextBuilder(workspace_root=tmp_path),
    )
    params = {
        "accept_version": API_VERSION,
        "request_id": "preview_1",
        "session_id": "session_1",
        "execution_context": _payload(tmp_path.resolve()),
        "messages": [{"role": "user", "content": "Hello world"}],
        "context_blocks": [],
        "run_mode": "ask",
    }
    container = SimpleNamespace(stack=SimpleNamespace(router=kernel))

    def run(**changes):
        outcome = process_context_preview(1, {**params, **changes}, True, container)
        assert not outcome.notifications
        return outcome.response

    return kernel, run


def _categories(result: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {category["key"]: category for category in result["breakdown_detail"]["categories"]}


def _item_names(category: dict[str, Any]) -> list[str]:
    return [item["name"] for item in category["items"]]


def _assert_adds_up(result: dict[str, Any]) -> None:
    categories = result["breakdown_detail"]["categories"]
    assert sum(category["tokens"] for category in categories) == result["used_tokens"]
    for category in categories:
        assert category["tokens"] >= 0
        if "items" in category:
            assert sum(item["tokens"] for item in category["items"]) <= category["tokens"]


def test_mcp_server_tools_and_built_in_tools_are_split(preview, monkeypatch):
    kernel, run = preview
    seen = {}
    real = kernel._assemble_tool_contract

    def observed(**kwargs):
        contract = real(**kwargs)
        if kwargs.get("include_deferred_tools") is not False:
            seen["payload"] = list(contract.prompt_schemas)
        return contract

    monkeypatch.setattr(kernel, "_assemble_tool_contract", observed)
    result = run()["result"]
    categories = _categories(result)
    _assert_adds_up(result)
    mcp, system = categories["mcp_tools"], categories["system_tools"]
    assert _item_names(mcp) == [_MCP_TOOL]
    assert _MCP_TOOL not in _item_names(system)
    assert "memory" in _item_names(system)
    assert mcp["tokens"] == sum(item["tokens"] for item in mcp["items"]) > 0
    assert system["tokens"] + mcp["tokens"] == result["breakdown"]["tools"]
    # Each item is its own sent schema, counted with the preview's backend.
    schema = next(schema for schema in seen["payload"] if schema.get("name") == _MCP_TOOL)
    backend = kernel._tokenizer_backend()
    assert mcp["items"][0]["tokens"] == estimate_tool_schema_tokens([schema], backend)
    assert result["breakdown_detail"]["not_loaded_tools"] == {"tokens": 0, "items": []}


def test_deferred_tools_are_reported_apart_and_not_counted(preview):
    kernel, run = preview
    loaded = run()["result"]
    kernel._config = replace(
        kernel._config, feature_flags={"tool_search": True}, tool_search_mode="tst"
    )
    deferred = run()["result"]
    _assert_adds_up(deferred)
    categories = _categories(deferred)
    not_loaded = deferred["breakdown_detail"]["not_loaded_tools"]
    assert _item_names(not_loaded) == [_MCP_TOOL]
    assert not_loaded["items"][0]["id"] == _MCP_TOOL
    assert not_loaded["tokens"] == not_loaded["items"][0]["tokens"] > 0
    assert categories["mcp_tools"] == {"key": "mcp_tools", "tokens": 0, "items": []}
    assert all(
        _MCP_TOOL not in _item_names(category)
        for category in categories.values()
        if "items" in category
    )
    # Loaded, the same tool's schema is counted at the size reported above.
    loaded_mcp = _categories(loaded)["mcp_tools"]["items"]
    assert [item["name"] for item in loaded_mcp] == [_MCP_TOOL]
    assert loaded_mcp[0]["tokens"] == not_loaded["tokens"]


def _search_load_rows():
    """The two shapes of one tool_search load: the provider row, and the canonical row Electron ships."""
    provider = [
        {"role": "user", "content": "Make an image."},
        {"role": "assistant", "content": "", "tool_calls": [
            {"id": "call_ts", "name": "tool_search", "arguments": {"query": "board"}}]},
        # What buildPreparedContextHistory makes of the stored row: no tool_result, no metadata.
        {"role": "tool", "tool_call_id": "call_ts", "name": "tool_search",
         "content": "Loaded 1 tool.", "tool_envelope": {"v": 1}},
    ]
    canonical = [{"id": "m3", "role": "tool", "tool_result": {
        "tool_name": "tool_search",
        "metadata": {"kind": "tool_search_result", "discovered_tools": [_MCP_TOOL]},
    }}]
    return provider, canonical


def test_a_tool_search_load_in_canonical_history_counts_the_tool_as_sent(preview):
    # Gate 2026-12-12: the send un-defers from canonical_session_messages; the preview read only the
    # provider rows, so a loaded tool stayed under "not loaded" in the inspector.
    kernel, run = preview
    kernel._config = replace(
        kernel._config, feature_flags={"tool_search": True}, tool_search_mode="tst"
    )
    provider, canonical = _search_load_rows()
    before = run(messages=provider)["result"]
    assert _item_names(before["breakdown_detail"]["not_loaded_tools"]) == [_MCP_TOOL]

    after = run(messages=provider, canonical_session_messages=canonical)["result"]
    _assert_adds_up(after)
    assert after["breakdown_detail"]["not_loaded_tools"] == {"tokens": 0, "items": []}
    assert _item_names(_categories(after)["mcp_tools"]) == [_MCP_TOOL]
    # The schema counted now is the one that was listed as not loaded.
    assert _categories(after)["mcp_tools"]["tokens"] == before["breakdown_detail"]["not_loaded_tools"]["tokens"]


def test_canonical_history_that_is_not_a_list_of_rows_is_refused(preview):
    _kernel, run = preview
    assert "error" in run(canonical_session_messages="no")
    assert "error" in run(canonical_session_messages=[1])


@pytest.fixture
def memory(preview, tmp_path_factory):
    kernel, run = preview
    service = MemoryService(MemoryStore(tmp_path_factory.mktemp("memory") / "memory.db"))
    kernel._memory_store = service
    yield kernel, run, service
    service.close()


def _remember(service: MemoryService, text: str) -> Any:
    result = service.store_compat.remember(
        operation_id=f"op-preview-{next(_OPS)}",
        project_id=GENERAL_PROJECT_ID,
        text=text,
        kind="fact",
        origin="user",
        session_id="s",
        always_on=True,
    )
    assert result.status == "saved", result
    return result.memory


def test_always_on_memories_are_counted_when_the_policy_is_carried(memory):
    _kernel, run, service = memory
    first = _remember(service, "Prefers metric units.")
    second = _remember(service, "Works on the billing service.")
    plain = run()["result"]
    result = run(memory_policy={"enabled": True})["result"]
    _assert_adds_up(result)
    keys = [category["key"] for category in result["breakdown_detail"]["categories"]]
    assert keys == [
        "messages",
        "system_tools",
        "mcp_tools",
        "system_prompt",
        "instructions",
        "memory",
        "skills",
    ]
    row = _categories(result)["memory"]
    assert sorted(item["id"] for item in row["items"]) == sorted([str(first.id), str(second.id)])
    assert all(set(item) == {"id", "tokens"} and item["tokens"] > 0 for item in row["items"])
    assert row["tokens"] > 0
    flat, plain_flat = result["breakdown"], plain["breakdown"]
    assert result["used_tokens"] == plain["used_tokens"] + row["tokens"]
    assert result["available_tokens"] == plain["available_tokens"] - row["tokens"]
    assert flat["other"] == plain_flat["other"] + row["tokens"]
    assert _categories(result)["system_prompt"]["tokens"] == (
        flat["system_prompt"] + flat["other"] - row["tokens"]
    )
    assert "Prefers metric units." not in repr(result)  # ids and counts only


@pytest.mark.parametrize(
    "policy",
    [None, {"enabled": False}, {"recall": False}],
    ids=["absent", "disabled", "recall_off"],
)
def test_memory_row_is_absent_without_an_enabled_policy(memory, policy):
    _kernel, run, service = memory
    _remember(service, "Prefers metric units.")
    plain = run()["result"]
    result = run(**({} if policy is None else {"memory_policy": policy}))["result"]
    assert "memory" not in _categories(result)
    assert result["used_tokens"] == plain["used_tokens"]
    assert result["breakdown"] == plain["breakdown"]


def test_memory_row_is_absent_without_a_readable_store(memory):
    kernel, run, service = memory
    _remember(service, "Prefers metric units.")
    kernel._memory_store = None
    plain = run()["result"]
    assert "memory" not in _categories(run(memory_policy={"enabled": True})["result"])

    class _Broken:
        def always_on_rows(self, _project_id: str) -> list[Any]:
            raise RuntimeError("boom")

    kernel._memory_store = _Broken()
    broken = run(memory_policy={"enabled": True})["result"]
    assert "memory" not in _categories(broken)
    assert broken["used_tokens"] == plain["used_tokens"]


def test_preview_records_no_always_on_admission(memory):
    kernel, run, service = memory
    old = _remember(service, "Old fact.")
    run(memory_policy={"enabled": True})
    # The preview never attaches the kernel's admission map, let alone a snapshot.
    assert getattr(kernel, "_always_on_admissions", None) is None
    request = SimpleNamespace(
        session_id="session_1", request_id="send_1", memory_policy=MemoryPolicy()
    )
    assert build_always_on_section(kernel, request)  # a send admits the old row
    snapshot = kernel._always_on_admissions.snapshot("session_1")
    _remember(service, "Arrived after the snapshot.")
    result = run(memory_policy={"enabled": True})["result"]
    assert kernel._always_on_admissions.snapshot("session_1") == snapshot
    assert len(kernel._always_on_admissions) == 1
    # It counts what the next send would place: the snapshot rows only.
    assert [item["id"] for item in _categories(result)["memory"]["items"]] == [str(old.id)]


@pytest.mark.parametrize(
    "bad",
    [
        None,
        "on",
        {"enabled": "yes"},
        {"unknown": True},
        {"project_id": "not-a-project"},
        {"policy_epoch": -1},
        {"recall": 1},
    ],
)
def test_malformed_memory_policy_is_refused(preview, bad):
    _kernel, run = preview
    assert run(memory_policy=bad)["error"]["code"] == -32602


def test_auto_compact_ratio_follows_the_active_model(preview):
    kernel, run = preview
    flags = {"token_budget": True, "context_compaction": True}
    kernel._config = replace(
        kernel._config,
        feature_flags=flags,
        token_budget_auto_compact_ratio_by_model={kernel._config.model: 0.8},
    )
    result = run()["result"]
    assert result["compact_at_tokens"] is not None
    assert result["auto_compact_ratio"] == 0.8
    assert result["auto_compact_model"] == kernel._config.model
    assert result["auto_compact_ratio"] == resolve_auto_compact_ratio(
        kernel._config, model_id=kernel._config.model
    )


def test_a_failing_detail_does_not_cost_the_estimate(preview, monkeypatch):
    _kernel, run = preview

    def broken(*_args, **_kwargs):
        raise RuntimeError("odd descriptor")

    monkeypatch.setattr("sidecar.ai.context.preview_breakdown._not_loaded_tools", broken)
    result = run()["result"]
    assert result["status"] == "estimated"
    assert result["used_tokens"] > 0
    assert result["breakdown_detail"] is None


def test_item_lists_are_bounded_and_labels_cleaned():
    payload = [
        {"name": f"tool_{index:03d}\x07{_BIDI}" + "x" * 300, "parameters": {"n": "y" * index * 10}}
        for index in range(MAX_ITEMS + 50)
    ]
    backend = CharEstimationBackend()
    tools = estimate_tool_schema_tokens(payload, backend)
    counts = {
        "messages": 0,
        "system_prompt": 0,
        "tools": tools,
        "instructions": 0,
        "skills": 0,
        "other": 0,
    }
    detail = build_breakdown_detail(
        counts=counts,
        tool_payload=payload,
        tool_contract=SimpleNamespace(entries=()),
        resolution=None,
        instruction_sections=(),
        memory=None,
        memory_tokens=0,
        backend=backend,
    )
    system = detail["categories"][1]
    assert system["key"] == "system_tools"
    assert system["tokens"] == tools  # the dropped items stay in the total
    assert len(system["items"]) == MAX_ITEMS
    # The largest are kept.
    assert system["items"][0]["name"].startswith(f"tool_{MAX_ITEMS + 49:03d}")
    for item in system["items"]:
        assert len(item["id"]) <= MAX_LABEL_CHARS and len(item["name"]) <= MAX_LABEL_CHARS
        assert "\x07" not in item["name"] and _BIDI not in item["name"]


def test_each_skill_the_overlay_renders_is_an_item(tmp_path):
    """Pinned against the real overlay, so a change to its wording fails here."""
    bundled = tmp_path / "bundled"
    for slug, always in (("house-style", True), ("release-notes", False), ("triage", False)):
        skill_dir = bundled / slug
        skill_dir.mkdir(parents=True)
        (skill_dir / "SKILL.md").write_text(
            f"---\nname: {slug}\ndescription: 'About {slug}: what it does.'\nmetadata:\n  jenny:\n"
            f"    always: {str(always).lower()}\n---\n## Steps\n{slug} body\n",
            encoding="utf-8",
        )
    overlay = ContextBuilder(
        tmp_path / "workspace",
        skill_scopes=(SkillScope(scope="bundled", root=bundled, enabled=True),),
        skills_system_enabled=True,
    ).build_skills_system_message()
    assert "## Skill: house-style" in overlay and "## Available Skills" in overlay
    backend = CharEstimationBackend()
    items = skill_items([overlay], backend)
    assert [(item["id"], item["name"]) for item in items] == [
        ("house-style", "house-style"),
        ("bundled/release-notes", "release-notes"),
        ("bundled/triage", "triage"),
    ]
    # The inline skill is its heading and its whole body, a heading inside the body included.
    assert items[0]["tokens"] == backend.count_tokens(
        "## Skill: house-style\n## Steps\nhouse-style body"
    )
    assert all(item["tokens"] > 0 for item in items)
    assert sum(item["tokens"] for item in items) <= backend.count_tokens(overlay)
    # No skill text crosses: an item is an id, a name and a size.
    assert all(set(item) == {"id", "name", "tokens"} for item in items)
    assert skill_items(["## Runtime Skills Overlay\nframing only"], backend) == []


def test_the_agents_md_fallback_is_named_as_the_file_read():
    agentj = SimpleNamespace(name="workspace_instructions", content="## Workspace Instructions (agentj.md)\nx")
    agents = SimpleNamespace(name="workspace_instructions", content="## Workspace Instructions (AGENTS.md)\nx")
    assert _instruction_section_key(agentj) == "workspace_instructions"
    assert _instruction_section_key(agents) == "workspace_instructions_fallback"
    counts = {"messages": 0, "system_prompt": 0, "tools": 0, "instructions": 7, "skills": 0, "other": 0}
    detail = build_breakdown_detail(
        counts=counts,
        tool_payload=[],
        tool_contract=SimpleNamespace(entries=()),
        resolution=None,
        instruction_sections=(("workspace_instructions_fallback", 7),),
        memory=None,
        memory_tokens=0,
        backend=CharEstimationBackend(),
    )
    items = [item for category in detail["categories"] for item in category.get("items", [])]
    assert {"id": "workspace_instructions_fallback", "name": "AGENTS.md", "tokens": 7} in items
