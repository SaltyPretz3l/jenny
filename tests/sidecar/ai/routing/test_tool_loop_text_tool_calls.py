"""HB-031: a tool call written as text on a tools-less leg never runs and never persists.

Shares the test_tool_loop harness, like test_tool_loop_budget_endings.py.
"""

from __future__ import annotations

import logging
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_tool_loop import (  # shared loop harness.
    _build_router,
    _mermaid_descriptor,
    _StubMCPClient,
    _ToolLoopEngine,
    _ToolPlan,
)

from sidecar.ai.mcp.models import MCPToolDescriptor
from sidecar.ai.routing.loop_events import StreamResetEvent, TokenDeltaEvent
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.tools.models import GenerationResult, ToolCallRequest

_TOOL_CAP_FOOTER = "Reached this turn's tool limit (1). Reply 'resume' to continue."
_PROSE = "Now writing the code."
# Trimmed from the persisted HB-031 leak (Qwen3-Coder template, opener included).
_LEAK = (
    f"{_PROSE}\n\n<tool_call>\n<function=edit_file>\n"
    "<parameter=path>\nbank_recon/matching.py\n</parameter>\n"
    "<parameter=old_string>\n# --- G5 fix: noise-tolerant text gate\n</parameter>\n"
    "<parameter=new_string>\n# --- G5 fix: strict token-subset rescue\n</parameter>\n"
    "</function>\n</tool_call>"
)


def _edit_file_descriptor() -> MCPToolDescriptor:
    return MCPToolDescriptor(
        name="edit_file",
        description="Edit a file.",
        input_schema={"type": "object", "additionalProperties": True},
        side_effecting=False,
        server_name="stub",
    )


def _mermaid_call() -> _ToolPlan:
    call = ToolCallRequest(
        tool_id="mermaid_generate",
        arguments={"prompt": "flowchart TD\n  a --> b"},
        call_id="call_text_tool_cap",
    )
    return _ToolPlan(
        result=GenerationResult(content="", finish_reason="tool_calls", tool_calls=(call,))
    )


def _decide(engine: _ToolLoopEngine, runtime: LoopRuntime):
    return _build_router(
        engine=engine,
        mcp_client=_StubMCPClient((_mermaid_descriptor(), _edit_file_descriptor())),
        max_tools_per_turn=1,
        extra_snapshot_tools=("edit_file",),
    ).build_chat_decision(
        request_id=runtime.request_id,
        messages=[{"role": "user", "content": "Fix the matcher."}],
        latest_user_content="Fix the matcher.",
        mode="assist",
        approvals_pre_granted=True,
        runtime=runtime,
    )


def _assert_no_markup(text: str) -> None:
    assert "<tool_call" not in text
    assert "<function=" not in text
    assert "<parameter=" not in text


def _streamed_after_last_reset(events: list[object]) -> str:
    resets = [index for index, event in enumerate(events) if isinstance(event, StreamResetEvent)]
    assert resets, "the already-streamed markup must be reset"
    assert events[resets[-1]].reason == "deterministic_replacement"
    return "".join(
        event.delta for event in events[resets[-1] + 1 :] if isinstance(event, TokenDeltaEvent)
    )


def _dropped_records(caplog) -> list[logging.LogRecord]:
    return [
        record
        for record in caplog.records
        if record.__dict__.get("event") == "ai.router.text_tool_call_dropped"
    ]


_RESUME_PROSE = "Let me first check how the offline note renders, then run the previews."
# Trimmed from the 2026-10-15 resume leak: grep_search was budget-filtered out of
# the request, so vLLM returned the call as content and the turn ended on it.
_GREP_LEAK = (
    f"{_RESUME_PROSE}\n\n<tool_call>\n<function=grep_search>\n"
    "<parameter=pattern>\noffline|lastSeen\n</parameter>\n"
    "<parameter=path>\ngames/green-perch/index.html\n</parameter>\n"
    "<parameter=context_lines>\n2\n</parameter>\n"
    "</function>\n</tool_call>"
)


def _grep_search_descriptor() -> MCPToolDescriptor:
    return MCPToolDescriptor(
        name="grep_search",
        description="Search files.",
        input_schema={
            "type": "object",
            "properties": {
                "pattern": {"type": "string"},
                "path": {"type": "string"},
                "context_lines": {"type": "integer"},
            },
        },
        side_effecting=False,
        server_name="stub",
    )


def _decide_text_call(plans: list[_ToolPlan], runtime: LoopRuntime, mcp_client: _StubMCPClient):
    engine = _ToolLoopEngine(plans=plans)
    decision = _build_router(
        engine=engine,
        mcp_client=mcp_client,
        extra_snapshot_tools=("grep_search",),
        engine_type="openai-compatible",
    ).build_chat_decision(
        request_id=runtime.request_id,
        messages=[{"role": "user", "content": "resume"}],
        latest_user_content="resume",
        mode="assist",
        approvals_pre_granted=True,
        runtime=runtime,
    )
    return decision, engine


def test_text_call_on_a_tools_leg_is_recovered_and_dispatched(caplog) -> None:
    caplog.set_level(logging.INFO, logger="sidecar.ai.routing.tool_loop")
    mcp_client = _StubMCPClient((_grep_search_descriptor(),))
    events: list[object] = []
    runtime = LoopRuntime(
        emit=events.append, request_id="req_text_call_recovered", max_iterations=4, streaming=True
    )

    decision, engine = _decide_text_call(
        [
            _ToolPlan(result=GenerationResult(content=_GREP_LEAK, finish_reason="stop")),
            _ToolPlan(result=GenerationResult(content="The note renders.", finish_reason="stop")),
        ],
        runtime,
        mcp_client,
    )

    assert mcp_client.executions == [
        (
            "grep_search",
            {"pattern": "offline|lastSeen", "path": "games/green-perch/index.html", "context_lines": 2},
        )
    ]
    assert engine.call_count == 2, "the turn continues after the recovered call"
    assert decision.response_text.endswith("The note renders.")
    _assert_no_markup(decision.response_text)
    resets = [index for index, event in enumerate(events) if isinstance(event, StreamResetEvent)]
    replaced = next(i for i in resets if events[i].reason == "deterministic_replacement")
    following = [i for i in resets if i > replaced]
    window = events[replaced + 1 : following[0] if following else len(events)]
    streamed = "".join(event.delta for event in window if isinstance(event, TokenDeltaEvent))
    assert streamed == _RESUME_PROSE, "the live row keeps the prose, not the markup"
    (record,) = [
        record for record in caplog.records
        if record.__dict__.get("event") == "ai.router.text_tool_call_recovered"
    ]
    assert record.__dict__["data"] == {"tools": ["grep_search"], "shape": "qwen_xml"}


# Trimmed from the 2026-11-03 primary-chat leak: the command sandbox's allowlist had not
# registered sessions_list, so it was in neither the request nor the turn contract.
_UNOFFERED_LEAK = (
    "Let me find the most recent jenny session.\n\n<tool_call>\n<function=sessions_list>\n"
    "<parameter=scope>\nrecent\n</parameter>\n</function>\n</tool_call>"
)


def test_text_call_to_a_jenny_tool_this_turn_lacks_is_answered_not_left_as_markup(monkeypatch) -> None:
    from sidecar.ai.tools import text_tool_calls

    # The sandbox allowlist drops the tool before the contract is built: simulate that contract.
    monkeypatch.setattr(text_tool_calls, "contract_tool_names", lambda _contract: ("grep_search",))
    mcp_client = _StubMCPClient((_grep_search_descriptor(),))
    runtime = LoopRuntime(
        emit=lambda _event: None, request_id="req_text_call_unoffered", max_iterations=4
    )

    decision, engine = _decide_text_call(
        [
            _ToolPlan(result=GenerationResult(content=_UNOFFERED_LEAK, finish_reason="stop")),
            _ToolPlan(
                result=GenerationResult(content="I can't list chats right now.", finish_reason="stop")
            ),
        ],
        runtime,
        mcp_client,
    )

    assert mcp_client.executions == [], "an unoffered tool never executes"
    assert engine.call_count == 2, "the model reads why instead of the turn ending on the markup"
    assert decision.response_text.endswith("I can't list chats right now.")
    _assert_no_markup(decision.response_text)
    tool_rows = [m for m in engine.requests[1]["messages"] if m.get("role") == "tool"]
    assert len(tool_rows) == 1
    assert "sessions_list" in tool_rows[0]["content"]
    assert "error_class: unavailable" in tool_rows[0]["content"]


def test_text_call_to_a_name_jenny_never_ships_is_still_left_alone() -> None:
    mcp_client = _StubMCPClient((_grep_search_descriptor(),))
    runtime = LoopRuntime(
        emit=lambda _event: None, request_id="req_text_call_foreign", max_iterations=4
    )
    foreign = _UNOFFERED_LEAK.replace("sessions_list", "web_browse_everything")

    _decision, engine = _decide_text_call(
        [_ToolPlan(result=GenerationResult(content=foreign, finish_reason="stop"))],
        runtime,
        mcp_client,
    )

    assert engine.call_count == 1
    assert mcp_client.executions == []


def test_truncated_text_call_is_not_recovered() -> None:
    mcp_client = _StubMCPClient((_grep_search_descriptor(),))
    runtime = LoopRuntime(emit=lambda _event: None, request_id="req_text_call_truncated", max_iterations=4)

    _decision, engine = _decide_text_call(
        [_ToolPlan(result=GenerationResult(content=_GREP_LEAK[:-40], finish_reason="stop"))],
        runtime,
        mcp_client,
    )

    assert mcp_client.executions == []
    assert engine.call_count == 1


def test_text_call_after_the_cap_is_still_dropped_not_recovered() -> None:
    mcp_client = _StubMCPClient((_grep_search_descriptor(),))
    runtime = LoopRuntime(
        emit=lambda _event: None,
        request_id="req_text_call_capped",
        max_iterations=3,
        tool_call_limit=1,
        tool_calls_consumed=1,
    )

    decision, _engine = _decide_text_call(
        [_ToolPlan(result=GenerationResult(content=_GREP_LEAK, finish_reason="stop"))],
        runtime,
        mcp_client,
    )

    assert mcp_client.executions == []
    assert decision.resumable_stop == "tool_cap"
    _assert_no_markup(decision.response_text)


def test_resumed_leg_with_a_spent_tool_budget_ends_as_tool_cap() -> None:
    # The approval / continuation resume builds a new run without the
    # tools-stripped flag; the spent runtime budget alone must arm the ending.
    engine = _ToolLoopEngine(plans=[_ToolPlan(result=GenerationResult(content=_LEAK, finish_reason="stop"))])
    runtime = LoopRuntime(
        emit=lambda _event: None,
        request_id="req_text_call_resumed",
        max_iterations=3,
        tool_call_limit=1,
        tool_calls_consumed=1,
    )

    decision = _decide(engine, runtime)

    assert decision.response_text.endswith(_TOOL_CAP_FOOTER)
    assert decision.resumable_stop == "tool_cap"
    _assert_no_markup(decision.response_text)
    assert engine.call_count == 1


def test_in_loop_cap_strips_prose_prefixed_markup_and_says_it_did_not_run(caplog) -> None:
    caplog.set_level(logging.INFO, logger="sidecar.ai.routing.tool_loop")
    engine = _ToolLoopEngine(
        plans=[_mermaid_call(), _ToolPlan(result=GenerationResult(content=_LEAK, finish_reason="stop"))]
    )
    events: list[object] = []
    runtime = LoopRuntime(
        emit=events.append, request_id="req_text_call_in_loop", max_iterations=4, streaming=True
    )

    decision = _decide(engine, runtime)

    text = decision.response_text
    assert text.startswith(_PROSE)
    assert "`edit_file`" in text
    assert "did not run" in text
    _assert_no_markup(text)
    assert text.endswith(_TOOL_CAP_FOOTER)
    assert text.count(_TOOL_CAP_FOOTER) == 1
    assert decision.resumable_stop == "tool_cap"
    assert engine.call_count == 2, "the prose is kept; no regeneration"
    streamed = _streamed_after_last_reset(events)
    assert streamed and streamed in text and "did not run" in streamed
    _assert_no_markup(streamed)
    (record,) = _dropped_records(caplog)
    assert record.levelno == logging.INFO
    assert record.__dict__["data"] == {
        "tools": ["edit_file"],
        "complete": True,
        "reason": "tool_cap",
        "shape": "qwen_xml",
    }


def test_tools_stripped_wind_down_never_persists_markup(caplog) -> None:
    # Markup-only final -> the tools-stripped wind-down runs, and that leg
    # writes prose plus another text call (truncated this time).
    caplog.set_level(logging.INFO, logger="sidecar.ai.routing.tool_loop")
    markup_only = _LEAK.split("\n\n", 1)[1]
    wind_down = "I made the diagram; the matcher edit is still pending.\n\n" + markup_only[:90]
    engine = _ToolLoopEngine(
        plans=[
            _mermaid_call(),
            _ToolPlan(result=GenerationResult(content=markup_only, finish_reason="stop")),
            _ToolPlan(result=GenerationResult(content=wind_down, finish_reason="stop")),
        ]
    )
    events: list[object] = []
    runtime = LoopRuntime(
        emit=events.append, request_id="req_text_call_wind_down", max_iterations=4, streaming=True
    )

    decision = _decide(engine, runtime)

    text = decision.response_text
    assert engine.call_count == 3
    assert engine.requests[-1]["tools"] == []
    assert text.startswith("I made the diagram; the matcher edit is still pending.")
    assert "`edit_file`" in text and "did not run" in text
    _assert_no_markup(text)
    assert text.endswith(_TOOL_CAP_FOOTER)
    assert decision.resumable_stop == "tool_cap"
    streamed = _streamed_after_last_reset(events)
    assert streamed and streamed in text
    _assert_no_markup(streamed)
    (record,) = _dropped_records(caplog)
    assert record.__dict__["data"] == {
        "tools": ["edit_file"],
        "complete": False,
        "reason": "tools_stripped",
        "shape": "qwen_xml",
    }


def test_a_text_call_with_the_shortened_name_is_typed_and_recovered_under_the_full_one() -> None:
    from types import SimpleNamespace

    from sidecar.ai.routing.tool_loop_wind_down import recover_text_tool_calls
    from sidecar.ai.tools.models import provider_tool_name

    name = "mcp__a_connected_server_with_a_long_name__" + "x" * 60
    schema = {"type": "object", "properties": {"count": {"type": "integer"}}}
    entry = SimpleNamespace(descriptor=SimpleNamespace(name=name, input_schema=schema))
    loop = SimpleNamespace(
        kernel=SimpleNamespace(_config=SimpleNamespace(engine_type="vllm")),
        runtime=LoopRuntime(request_id="req"),
        streamed_event_types=set(),
        tool_payload=[{"name": name}],
        tool_contract=SimpleNamespace(
            entries=(entry,), entry={name: entry}.get
        ),
        request_id="req",
        session_id="session",
    )
    text = f"<tool_call>\n<function={provider_tool_name(name)}>\n<parameter=count>\n3\n</parameter>\n</function>\n</tool_call>"

    result = recover_text_tool_calls(loop, GenerationResult(content=text, finish_reason="stop"))

    assert [(call.tool_id, call.arguments) for call in result.tool_calls] == [(name, {"count": 3})]
