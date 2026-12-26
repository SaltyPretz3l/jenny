"""Exercise real prompt assembly through the read-only RPC, without inference."""

from dataclasses import replace
from types import SimpleNamespace

import pytest

from sidecar.ai.config_models import RuntimeConfig
from sidecar.ai.context.builder import ContextBuilder
from sidecar.ai.context.history_reframe import reframe_tool_history_messages
from sidecar.ai.context.messages import compact_semantic_messages_with_report
from sidecar.ai.context.token_budget import (
    apply_budget_check,
    estimate_messages_tokens,
)
from sidecar.ai.engines.mock import MockEngine
from sidecar.ai.mcp.client import MCPClient
from sidecar.ai.routing.loop_events import ContextUsageEvent
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.router import AgentKernel
from sidecar.ai.routing.turn_prompt import count_full_tool_schemas
from sidecar.ai.tools.models import GenerationResult, GenerationUsage, ToolCallRequest
from sidecar.protocol import API_VERSION, CONTEXT_PREVIEW_METHOD
from sidecar.runtime import request_dispatch_context as dispatch_module
from sidecar.runtime.chat_models import ChatRequestContext
from sidecar.runtime.execution_context import execution_context_from_params
from sidecar.runtime.request_dispatch_context import process_context_preview
from sidecar.runtime.server_auxiliary_workers import AUXILIARY_FAMILY_BY_METHOD
from tests.sidecar.runtime.test_execution_context import _payload


@pytest.fixture
def preview(tmp_path, monkeypatch):
    engine = MockEngine()

    def forbidden(*_args, **_kwargs):
        pytest.fail("preview must not generate or execute tools")

    monkeypatch.setattr(engine, "generate", forbidden)
    kernel = AgentKernel(
        config=RuntimeConfig(context_length=32768, tools_enabled=False),
        engine=engine,
        mcp_client=MCPClient(),
        context_builder=ContextBuilder(workspace_root=tmp_path),
    )
    params = {
        "accept_version": API_VERSION,
        "request_id": "preview_1",
        "session_id": "session_1",
        "execution_context": _payload(None),
        "messages": [],
        "context_blocks": [],
        "run_mode": "ask",
    }
    container = SimpleNamespace(stack=SimpleNamespace(router=kernel))

    def run(**changes):
        outcome = process_context_preview(1, {**params, **changes}, True, container)
        assert not outcome.notifications
        return outcome.response

    return kernel, run, tmp_path


def test_fresh_prompt_and_changed_system_prompt(preview):
    kernel, run, root = preview
    before = list(root.rglob("*"))
    result = run()["result"]
    assert result["status"] == "estimated"
    assert result["breakdown"]["messages"] == 0
    assert result["breakdown"]["system_prompt"] > 0
    assert result["used_tokens"] == sum(result["breakdown"].values())
    assert result["available_tokens"] == 32768 - result["used_tokens"]
    kernel._config = replace(kernel._config, system_prompt="A different system instruction. " * 900)
    changed = run()["result"]
    assert changed["breakdown"]["system_prompt"] != result["breakdown"]["system_prompt"]
    assert list(root.rglob("*")) == before
    assert "system_prompt" not in changed  # counts only


def test_history_and_modes_use_canonical_counters(preview):
    kernel, run, _root = preview
    messages = [{"role": "user", "content": "Hello world"}]
    result = run(messages=messages)["result"]
    assert result["breakdown"]["messages"] == estimate_messages_tokens(
        messages, kernel._tokenizer_backend()
    )
    padded = run(messages=[{"role": " USER ", "content": "Hello world"}])["result"]
    assert padded["breakdown"]["messages"] == result["breakdown"]["messages"]
    plan = run(run_mode="plan", messages=messages)["result"]
    assert plan["used_tokens"] > result["used_tokens"]
    assert plan["used_tokens"] == sum(plan["breakdown"].values())


def test_invalid_authority_model_and_request_are_closed(preview):
    _kernel, run, _root = preview
    assert "error" in run(execution_context=None)
    assert "error" in run(extra="untrusted")
    assert "error" in run(run_mode="bogus")
    assert "error" in run(session_start_date="16 October")
    assert run(preferred_model="other-model")["result"]["reason"] == "model_not_active"
    assert AUXILIARY_FAMILY_BY_METHOD[CONTEXT_PREVIEW_METHOD] == "context_preview"


def test_primary_role_and_profile_overview_are_counted(preview):
    # Row 69: the preview mirrors chat.send's session_role and profile_overview block.
    _kernel, run, _root = preview
    plain = run()["result"]
    primary = run(session_role="primary")["result"]
    assert primary["used_tokens"] > plain["used_tokens"]
    overview = [{"kind": "profile_overview", "content": "## Profile Overview\nProjects: 3"}]
    with_block = run(session_role="primary", context_blocks=overview)["result"]
    assert with_block["used_tokens"] > primary["used_tokens"]
    for bad in (None, "child"):
        assert "error" in run(session_role=bad)


def test_local_trailing_context_does_not_double_count_copied_history(preview):
    kernel, run, _root = preview
    kernel._config = replace(kernel._config, engine_type="ollama", tools_enabled=False)
    fresh = run()["result"]
    history = [{"role": "user", "content": "A long conversation. " * 3000}]
    populated = run(messages=history)["result"]
    history_tokens = estimate_messages_tokens(
        compact_semantic_messages_with_report(history).messages, kernel._tokenizer_backend()
    )
    assert populated["used_tokens"] == fresh["used_tokens"] + history_tokens
    assert populated["breakdown"]["messages"] == history_tokens
    assert populated["breakdown"]["system_prompt"] == fresh["breakdown"]["system_prompt"]
    assert populated["breakdown"]["other"] == fresh["breakdown"]["other"]
    assert all(value >= 0 for value in populated["breakdown"].values())
    assert populated["used_tokens"] == sum(populated["breakdown"].values())


def test_tool_history_uses_canonical_envelopes_and_admission(preview):
    kernel, run, _root = preview
    history = [
        {"role": "user", "content": "Read the file"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": "call_1", "name": "read_file", "arguments": '{"path":"a.txt"}'}],
        },
        {"role": "tool", "tool_call_id": "call_1", "name": "read_file", "content": "hello"},
    ]
    prepared = compact_semantic_messages_with_report(
        reframe_tool_history_messages(history, config=kernel._config)
    ).messages
    expected = estimate_messages_tokens(prepared, kernel._tokenizer_backend())
    assert expected != estimate_messages_tokens(history, kernel._tokenizer_backend())
    assert run(messages=history)["result"]["breakdown"]["messages"] == expected


def test_workspace_instructions_follow_request_root(preview):
    _kernel, run, root = preview
    (root / "agentj.md").write_text("Project instructions: keep changes small. " * 30)
    rooted = run(execution_context=_payload(root.resolve()))["result"]
    unbound = run()["result"]
    assert rooted["breakdown"]["instructions"] > 0
    assert unbound["breakdown"]["instructions"] == 0


def test_tools_preferences_and_unknown_capacity(preview, monkeypatch):
    kernel, run, root = preview
    kernel._config = replace(kernel._config, tools_enabled=True)
    rooted = _payload(root.resolve())
    unbound = run()["result"]
    normal = run(execution_context=rooted)["result"]
    # A bound root admits the workspace tools, exactly as the real send does.
    assert normal["breakdown"]["tools"] > unbound["breakdown"]["tools"] > 0
    disabled = run(execution_context=rooted, tool_preferences={"disabled_tools": ["memory"]})[
        "result"
    ]
    assert disabled["breakdown"]["tools"] < normal["breakdown"]["tools"]
    assert all(count >= 0 for count in normal["breakdown"].values())
    kernel._config = replace(kernel._config, context_length=0)
    monkeypatch.setattr(kernel._engine, "get_model_context_length", lambda: None)
    unknown = run()["result"]
    assert unknown["capacity_tokens"] is None
    assert unknown["reserve_tokens"] is None
    assert unknown["available_tokens"] is None


_COMPACTION_ON = {"token_budget": True, "context_compaction": True}


def _observe_tool_payload(monkeypatch, kernel):
    """Call through the real assembler and keep the payload the request would send."""
    seen = {}
    real = kernel._assemble_tool_contract

    def observed(**kwargs):
        contract = real(**kwargs)
        if kwargs.get("include_deferred_tools") is not False:
            seen["payload"] = list(contract.prompt_schemas)
        return contract

    monkeypatch.setattr(kernel, "_assemble_tool_contract", observed)
    return seen


def _turn_boundary_budget(kernel, payload):
    """The budget exactly as the chat send's preflight builds it."""
    num_tools = count_full_tool_schemas(payload) if kernel._config.tools_enabled else 0
    _messages, budget, _tracker = apply_budget_check(
        [],
        kernel._config,
        kernel._engine,
        num_tools=num_tools,
        tool_payload=payload if num_tools else None,
    )
    return budget, num_tools


def test_compaction_point_matches_turn_boundary_budget(preview, monkeypatch):
    kernel, run, root = preview
    kernel._config = replace(kernel._config, tools_enabled=True, feature_flags=_COMPACTION_ON)
    seen = _observe_tool_payload(monkeypatch, kernel)
    result = run(execution_context=_payload(root.resolve()))["result"]
    budget, num_tools = _turn_boundary_budget(kernel, seen["payload"])
    assert num_tools > 0 and result["breakdown"]["tools"] > 0
    # The tick is where a NEW turn compacts (row 230 O1): 90% of the threshold, plus the tools.
    expected = budget.new_turn_threshold(num_tools) + result["breakdown"]["tools"]
    assert result["compact_at_tokens"] == min(expected, result["capacity_tokens"])
    assert 0 < result["compact_at_tokens"] < result["capacity_tokens"]
    assert result["reserve_tokens"] == result["capacity_tokens"] - result["compact_at_tokens"]
    assert result["compact_at_reason"] == budget.trigger_reason()


_REASONS = {"setting", "cost_cap", "reply_reserve"}


@pytest.mark.parametrize(
    ("overrides", "reason"),
    [
        ({}, "reply_reserve"),  # window 32,768 * 0.7 = 22,937: min(20,643, 22,937 - 5,734) binds
        ({"token_budget_auto_compact_ratio": 0.5}, "setting"),
        ({"token_budget_auto_compact_tokens_by_model": {"mock-v1": 5_000}}, "cost_cap"),
    ],
)
def test_the_compaction_point_names_the_term_that_set_it(preview, overrides, reason):
    kernel, run, _root = preview
    kernel._config = replace(
        kernel._config, feature_flags=_COMPACTION_ON, **overrides
    )
    result = run()["result"]
    assert result["compact_at_tokens"] is not None
    assert result["compact_at_reason"] == reason
    assert result["compact_at_reason"] in _REASONS


def test_compaction_point_needs_both_flags(preview):
    kernel, run, _root = preview
    for flags in (None, {"token_budget": True}, {"context_compaction": True}):
        kernel._config = replace(kernel._config, feature_flags=flags)
        result = run()["result"]
        assert result["capacity_tokens"] == 32768
        assert result["compact_at_tokens"] is None
        assert result["compact_at_reason"] is None
        assert result["reserve_tokens"] is None


def test_unknown_capacity_has_no_compaction_point(preview, monkeypatch):
    kernel, run, _root = preview
    kernel._config = replace(kernel._config, context_length=0, feature_flags=_COMPACTION_ON)
    monkeypatch.setattr(kernel._engine, "get_model_context_length", lambda: None)
    result = run()["result"]
    assert result["capacity_tokens"] is None
    assert result["compact_at_tokens"] is None
    assert result["compact_at_reason"] is None
    assert result["reserve_tokens"] is None


def test_budget_failure_drops_only_the_compaction_point(preview, monkeypatch):
    kernel, run, _root = preview
    kernel._config = replace(kernel._config, feature_flags=_COMPACTION_ON)

    def unreadable():
        raise ValueError("metadata unavailable")

    monkeypatch.setattr(kernel._engine, "get_model_max_output_tokens", unreadable)
    result = run()["result"]
    assert result["status"] == "estimated"
    assert result["capacity_tokens"] == 32768
    assert result["compact_at_tokens"] is None
    assert result["compact_at_reason"] is None
    assert result["reserve_tokens"] is None


def test_capacity_is_the_window_requests_are_budgeted_with(preview, monkeypatch):
    kernel, run, _root = preview
    kernel._config = replace(kernel._config, feature_flags=_COMPACTION_ON)
    # A native window below the configured length: the request budget uses it.
    monkeypatch.setattr(kernel._engine, "get_model_context_length", lambda: 16384)
    result = run()["result"]
    assert result["capacity_tokens"] == 16384
    assert result["available_tokens"] == 16384 - result["used_tokens"]
    assert result["reserve_tokens"] == 16384 - result["compact_at_tokens"]


def test_the_send_meter_reads_on_the_preview_scale(preview, monkeypatch):
    # The ring shows this preview between turns and the send's context.usage during
    # one: the same prompt must read the same used tokens and auto-compact point.
    kernel, run, root = preview
    kernel._config = replace(kernel._config, tools_enabled=True, feature_flags=_COMPACTION_ON)
    history = [{"role": "user", "content": "A long conversation. " * 1500}]
    # Both sides carry the same execution context, as Electron sends it to both. Without
    # it the send falls back to the builder's root while the preview is unbound, and the
    # gap grows with the temp path's length.
    rooted = _payload(root.resolve())
    execution = execution_context_from_params({"execution_context": rooted})
    result = run(execution_context=rooted, messages=history)["result"]
    monkeypatch.setattr(kernel._engine, "generate", lambda **_kwargs: "Done.")
    # One tool iteration whose provider reports a prompt far below the real one (a
    # replay engine's fixed usage): the meter still counts the assembled prompt.
    kernel._engine._tool_call_responses = [
        GenerationResult(
            content="",
            finish_reason="tool_calls",
            tool_calls=(ToolCallRequest(tool_id="read_file", arguments={"path": "a.txt"}),),
            usage=GenerationUsage(
                input_tokens=32, output_tokens=5, total_tokens=37, last_request_input_tokens=32
            ),
        )
    ]
    events = []
    kernel.build_chat_decision(
        request_context=ChatRequestContext(
            request_id="send_1",
            trace_id=None,
            session_id="session_1",
            mode="assist",
            approvals_pre_granted=False,
            execution_context=execution,
            workspace_root_present=execution.workspace_root_present,
        ),
        request_id="send_1",
        messages=history,
        latest_user_content=history[-1]["content"],
        mode="assist",
        approvals_pre_granted=False,
        runtime=LoopRuntime(emit=events.append, request_id="send_1", max_iterations=2),
    )
    readings = [event for event in events if isinstance(event, ContextUsageEvent)]
    preflight, iteration = readings[0], readings[-1]
    assert (preflight.phase, iteration.phase) == ("preflight", "iteration")
    assert result["breakdown"]["tools"] > 0
    assert preflight.compact_threshold_tokens == result["compact_at_tokens"]
    assert abs(preflight.context_used_tokens - result["used_tokens"]) <= 16
    # The tool round only adds a little: the reading moves on, it never collapses.
    assert iteration.compact_threshold_tokens == result["compact_at_tokens"]
    assert 0 < iteration.context_used_tokens - preflight.context_used_tokens < 600


def test_compaction_point_crosses_exactly_when_the_turn_would_compact(preview, monkeypatch):
    kernel, run, root = preview
    kernel._config = replace(kernel._config, tools_enabled=True, feature_flags=_COMPACTION_ON)
    seen = _observe_tool_payload(monkeypatch, kernel)
    rooted = _payload(root.resolve())
    outcomes = set()
    for repeats in (0, 2000, 4000, 5000, 6000, 8000):
        history = [{"role": "user", "content": "A long conversation. " * repeats}]
        result = run(execution_context=rooted, messages=history)["result"]
        budget, num_tools = _turn_boundary_budget(kernel, seen["payload"])
        prompt_without_tools = result["used_tokens"] - result["breakdown"]["tools"]
        would_compact = prompt_without_tools >= budget.new_turn_threshold(num_tools)
        assert (result["used_tokens"] >= result["compact_at_tokens"]) is would_compact
        outcomes.add(would_compact)
    assert outcomes == {True, False}


_CALIBRATION = {
    "provider_tokens": 1500,
    "estimate_tokens": 1000,
    "engine": "ninfer",
    "model": "qwen3.8",
    "estimator": "CharEstimationBackend",
}


def _capture_preview_calibration(monkeypatch):
    seen = {}
    real = dispatch_module.preview_context

    def observed(*args, **kwargs):
        seen["calibration"] = kwargs.get("context_calibration")
        seen["request_calibration"] = getattr(args[1], "context_calibration", None)
        return real(*args, **kwargs)

    monkeypatch.setattr(dispatch_module, "preview_context", observed)
    return seen


def test_preview_passes_a_valid_calibration_through(preview, monkeypatch):
    _kernel, run, _root = preview
    seen = _capture_preview_calibration(monkeypatch)
    assert run(context_calibration=dict(_CALIBRATION))["result"]["status"] == "estimated"
    assert seen["calibration"] == _CALIBRATION
    # The tool-budget probe inside the preview reads the request's copy.
    request_calibration = seen["request_calibration"]
    assert request_calibration is not None
    assert request_calibration.provider_tokens == _CALIBRATION["provider_tokens"]


@pytest.mark.parametrize(
    "bad",
    [
        {**_CALIBRATION, "provider_tokens": -1},
        {**_CALIBRATION, "estimate_tokens": True},
        {**_CALIBRATION, "model": ""},
        {"provider_tokens": 1500},
        "not-a-mapping",
        None,
    ],
)
def test_preview_fails_a_malformed_calibration_closed(preview, monkeypatch, bad):
    _kernel, run, _root = preview
    seen = _capture_preview_calibration(monkeypatch)
    assert run(context_calibration=bad)["result"]["status"] == "estimated"
    assert seen["calibration"] is None


def test_nested_breakdown_adds_up_to_used_tokens_and_matches_the_flat_one(preview):
    # Row 206 C24: one row per category, beside the unchanged flat six keys.
    kernel, run, root = preview
    kernel._config = replace(kernel._config, tools_enabled=True)
    (root / "agentj.md").write_text("Project instructions: keep changes small. " * 30)
    history = [{"role": "user", "content": "Hello world"}]
    result = run(execution_context=_payload(root.resolve()), messages=history)["result"]
    flat = result["breakdown"]
    detail = result["breakdown_detail"]
    assert detail["version"] == 1
    keys = [category["key"] for category in detail["categories"]]
    assert keys == [
        "messages",
        "system_tools",
        "mcp_tools",
        "system_prompt",
        "instructions",
        "skills",
    ]
    tokens = {category["key"]: category["tokens"] for category in detail["categories"]}
    assert sum(tokens.values()) == result["used_tokens"]
    assert tokens["messages"] == flat["messages"] > 0
    assert tokens["system_tools"] + tokens["mcp_tools"] == flat["tools"] > 0
    assert tokens["system_prompt"] == flat["system_prompt"] + flat["other"]
    assert tokens["instructions"] == flat["instructions"] > 0
    assert tokens["skills"] == flat["skills"]
    for category in detail["categories"]:
        if "items" in category:
            assert sum(item["tokens"] for item in category["items"]) <= category["tokens"]
    assert detail["not_loaded_tools"] == {"tokens": 0, "items": []}
    assert result["auto_compact_ratio"] is None
    assert result["auto_compact_model"] is None


def test_a_long_non_ascii_history_is_measured_as_compact_utf8_like_the_node_trim(preview):
    # About 5 MiB of UTF-8 CJK text is 6 bytes a character as \uXXXX-escaped JSON (over 8 MiB),
    # but the Node side trims by compact UTF-8, so the sidecar must accept it.
    _kernel, run, _root = preview
    text = "中" * (5 * 1024 * 1024 // 3)
    response = run(canonical_session_messages=[{"role": "user", "content": text}])
    assert "error" not in response
    assert response["result"]["status"] in {"estimated", "unavailable"}
    over = run(canonical_session_messages=[{"role": "user", "content": "中" * (3 * 1024 * 1024)}])
    assert over["error"]["code"] == -32602


def test_a_lone_surrogate_from_a_cut_emoji_is_measured_not_refused(preview):
    # Review of JB-009: JSON.stringify passes a lone surrogate through as an escape, which
    # json.loads turns back into one; a strict UTF-8 encode would refuse the whole preview.
    _kernel, run, _root = preview
    response = run(canonical_session_messages=[{"role": "user", "content": "cut \ud83d here"}])
    assert "error" not in response


def _big_tool_history():
    return [
        {"role": "user", "content": "Read the file."},
        {"role": "assistant", "content": "", "tool_calls": [
            {"id": "call_big", "name": "read_file", "arguments": {"path": "big.py"}}]},
        {"role": "tool", "tool_call_id": "call_big", "name": "read_file", "content": "line of code\n" * 4000},
        {"role": "assistant", "content": "Done."},
        {"role": "user", "content": "Thanks."},
    ]


def test_preview_counts_the_stored_trim_mark_like_the_send_does(preview):
    # Row 230: tool_trim_mark is an accepted param, and the marked tool output is counted as a stub.
    _kernel, run, _root = preview
    history = _big_tool_history()
    plain = run(messages=history)["result"]
    trimmed = run(messages=history, tool_trim_mark="call_big")["result"]

    assert trimmed["status"] == plain["status"] == "estimated"
    assert trimmed["breakdown"]["messages"] < plain["breakdown"]["messages"] // 10
    assert trimmed["used_tokens"] < plain["used_tokens"]
    assert trimmed["used_tokens"] == sum(trimmed["breakdown"].values())
    assert history[2]["content"] == "line of code\n" * 4000  # the request's rows are never edited


def test_preview_never_moves_the_mark_and_ignores_an_unknown_one(preview):
    _kernel, run, _root = preview
    history = _big_tool_history()
    plain = run(messages=history)["result"]

    # An unnamed or compacted-away mark counts the full history; idle time is not a preview param.
    assert run(messages=history, tool_trim_mark="compacted-away")["result"]["used_tokens"] == plain["used_tokens"]
    assert run(messages=history, tool_trim_mark=None)["result"]["used_tokens"] == plain["used_tokens"]
    assert "error" in run(messages=history, tool_trim_mark="call_big", idle_seconds=99_999)


def test_preview_drops_redundant_codebase_block_on_leading_layout_when_grep_callable(
    preview, monkeypatch
):
    """Row 234: preview matches live send by filtering redundant codebase blocks
    even on leading-layout engines (e.g. mock / trailing kill switch OFF)."""
    kernel, run, root = preview
    monkeypatch.setenv("JENNY_ENABLE_TRAILING_TURN_CONTEXT", "0")
    big_codebase = {
        "kind": "codebase",
        "content": "[Codebase grounding]\n" + ("app.py:1 x = 1\n" * 400),
    }
    rooted = _payload(root.resolve())
    # When grep_search is disabled, keep the codebase block.
    kernel._config = replace(
        kernel._config,
        tools_enabled=True,
        tools_grep_enabled=False,
        tools_workspace_root=str(root.resolve()),
    )
    without_cb_off = run(execution_context=rooted, messages=[{"role": "user", "content": "hi"}])[
        "result"
    ]
    with_cb_off = run(
        execution_context=rooted,
        messages=[{"role": "user", "content": "hi"}],
        context_blocks=[big_codebase],
    )["result"]
    assert with_cb_off["used_tokens"] > without_cb_off["used_tokens"]

    # When grep_search is callable, drop the redundant block.
    from sidecar.ai.mcp.client import MCPToolDescriptor

    kernel._mcp_client._tools_by_name["grep_search"] = MCPToolDescriptor(
        name="grep_search",
        description="Search workspace files.",
        input_schema={"type": "object", "properties": {"query": {"type": "string"}}},
        side_effecting=False,
        server_name="jenny_local_tools",
        source_kind="builtin",
        tool_family="filesystem",
    )
    kernel._config = replace(
        kernel._config,
        tools_enabled=True,
        tools_grep_enabled=True,
        tools_workspace_root=str(root.resolve()),
    )
    without_cb_on = run(execution_context=rooted, messages=[{"role": "user", "content": "hi"}])[
        "result"
    ]
    with_cb_on = run(
        execution_context=rooted,
        messages=[{"role": "user", "content": "hi"}],
        context_blocks=[big_codebase],
    )["result"]
    assert with_cb_on["used_tokens"] == without_cb_on["used_tokens"]
