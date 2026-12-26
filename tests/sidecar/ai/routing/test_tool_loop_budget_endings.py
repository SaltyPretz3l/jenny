"""Turn-ending contracts for the tool-cap, diminishing-returns and context-budget stops.

Split from test_tool_loop_recovery.py (600-line test ceiling); shares its harness.
"""

from __future__ import annotations

import logging
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))

import pytest
from test_tool_loop import (  # shared loop harness.
    _build_router,
    _mermaid_descriptor,
    _StubMCPClient,
    _ToolLoopEngine,
    _ToolPlan,
)

from sidecar.ai.context.token_budget import BudgetTracker
from sidecar.ai.mcp.models import MCPToolDescriptor
from sidecar.ai.routing.loop_events import (
    StreamResetEvent,
    ThinkingEvent,
    TokenDeltaEvent,
)
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.tool_loop_recovery import (
    budget_exhausted_wind_down,
    max_iterations_summary,
)
from sidecar.ai.routing.tool_loop_wind_down import _is_tool_call_markup
from sidecar.ai.tools.models import (
    GenerationResult,
    GenerationUsage,
    ToolCallRequest,
)
from sidecar.protocol import CHAT_THINKING_KIND_STATUS


def _tool_plan(*calls: ToolCallRequest) -> _ToolPlan:
    return _ToolPlan(
        result=GenerationResult(content="", finish_reason="tool_calls", tool_calls=calls)
    )


_TOOL_CAP_FOOTER = "Reached this turn's tool limit (1). Reply 'resume' to continue."
# F25: a clean prose answer after the cap says it was written without more tools.
_TOOL_CAP_CLEAN_FOOTER = (
    "Reached this turn's tool limit (1); the reply above was written without further tool "
    "calls. Reply 'resume' if you want it to keep going."
)
_DIMINISHING_RETURNS_FOOTER = (
    "Stopped after 3 tool calls in a row made no progress. Reply 'resume' to continue."
)
# Every call in the window failed with the stub's one code: the footer names it.
_SHARED_FAILURE_FOOTER = (
    "Stopped after 3 tool calls in a row failed with CMP-TOOL-0008 (no_progress_three "
    "failed). Reply 'resume' to continue."
)


def _budget_stop_loop() -> SimpleNamespace:
    runtime = LoopRuntime(
        emit=lambda _event: None,
        request_id="req_budget_stop_detail",
        tool_call_limit=3,
        tool_calls_consumed=2,
    )
    return SimpleNamespace(
        runtime=runtime,
        request_id=runtime.request_id,
        session_id="",
        budget_tracker=SimpleNamespace(current_context_tokens=42),
        outcomes=[],
        usage_totals=None,
        streamed_event_types=set(),
        max_iterations=3,
        _finish=lambda result, *, reason: result,
        _settle_unfinished_tool_results=lambda _reason: None,
    )


@pytest.mark.parametrize("reason", ["tool_cap", "diminishing_returns", "context_budget"])
def test_budget_exhausted_wind_down_sets_resumable_stop(
    monkeypatch: pytest.MonkeyPatch,
    reason: str,
) -> None:
    monkeypatch.setattr(
        "sidecar.ai.routing.tool_loop_wind_down.wind_down_response",
        lambda _loop, _spec: ("Budget summary.", "model_winddown"),
    )

    result = budget_exhausted_wind_down(
        _budget_stop_loop(),
        GenerationResult(content="", finish_reason="stop"),
        reason=reason,
    )

    assert result.resumable_stop == reason


def _captured_wind_down_note(monkeypatch: pytest.MonkeyPatch, reason: str) -> str | None:
    notes: list[str] = []

    def _capture(_loop, spec):
        notes.append(spec.system_message)
        return "Summary.", "model_winddown"

    monkeypatch.setattr("sidecar.ai.routing.tool_loop_wind_down.wind_down_response", _capture)
    budget_exhausted_wind_down(
        _budget_stop_loop(), GenerationResult(content="", finish_reason="stop"), reason=reason
    )
    return notes[0] if notes else None


def test_no_progress_wind_down_names_the_rule_not_a_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # TR-011: the model told the user "the tool budget is exhausted" after three
    # failed reads. The note it gets must name the no-progress rule instead.
    note = _captured_wind_down_note(monkeypatch, "diminishing_returns")

    assert note is not None
    assert "not a message from the user" in note
    assert "last 3 rounds of tool calls made no progress" in note
    assert "not a tool budget" in note
    assert "'resume'" in note
    assert "budget is spent" not in note


def test_tool_cap_and_context_budget_keep_their_stop_wording(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert "this turn's tool budget is spent" in str(
        _captured_wind_down_note(monkeypatch, "tool_cap")
    )
    # The context-budget stop answers deterministically: no model note at all.
    assert _captured_wind_down_note(monkeypatch, "context_budget") is None
    result = budget_exhausted_wind_down(
        _budget_stop_loop(), GenerationResult(content="", finish_reason="stop"),
        reason="context_budget",
    )
    assert result.response_text.endswith(
        "Stopped: this turn's context budget is used up. Reply 'resume' to continue."
    )


def test_max_iterations_summary_sets_resumable_stop(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "sidecar.ai.routing.tool_loop_wind_down.wind_down_response",
        lambda _loop, _spec: ("Iteration summary.", "model_winddown"),
    )

    result = max_iterations_summary(_budget_stop_loop())

    assert result.resumable_stop == "max_iterations"


def test_tool_cap_markup_final_runs_clean_visible_wind_down(caplog) -> None:
    caplog.set_level(logging.INFO, logger="sidecar.ai.routing.tool_loop")
    engine = _ToolLoopEngine(
        plans=[
            _tool_plan(
                ToolCallRequest(
                    tool_id="mermaid_generate",
                    arguments={"prompt": "flowchart TD\n  a --> b"},
                    call_id="call_cap_markup",
                ),
            ),
            _ToolPlan(
                result=GenerationResult(
                    content=(
                        "<tool_call><function=run_command><parameter=command>"
                        "dir</parameter></function></tool_call>"
                    ),
                    finish_reason="stop",
                )
            ),
            _ToolPlan(
                result=GenerationResult(
                    content="I created the diagram and cannot run another tool this turn.",
                    finish_reason="stop",
                )
            ),
        ]
    )
    events: list[object] = []
    decision = _build_router(
        engine=engine,
        mcp_client=_StubMCPClient((_mermaid_descriptor(),)),
        max_tools_per_turn=1,
    ).build_chat_decision(
        request_id="req_tool_cap_markup",
        messages=[{"role": "user", "content": "Create a diagram, then run dir."}],
        latest_user_content="Create a diagram, then run dir.",
        mode="assist",
        approvals_pre_granted=True,
        runtime=LoopRuntime(
            emit=events.append,
            request_id="req_tool_cap_markup",
            max_iterations=4,
            streaming=True,
        ),
    )

    assert "<tool_call" not in decision.response_text
    assert "<function=" not in decision.response_text
    assert decision.response_text.endswith(_TOOL_CAP_FOOTER)
    assert engine.requests[-1]["tools"] == []
    assert any(
        isinstance(event, ThinkingEvent)
        and event.kind == CHAT_THINKING_KIND_STATUS
        and event.delta == _TOOL_CAP_FOOTER
        for event in events
    )
    cap_records = [
        record
        for record in caplog.records
        if record.__dict__.get("event") == "ai.router.tool_cap_reached"
    ]
    assert len(cap_records) == 1
    assert cap_records[0].levelno == logging.INFO
    assert cap_records[0].__dict__["data"] == {"limit": 1, "tool_calls_used": 1}


def test_tool_cap_prose_final_is_kept_without_regeneration() -> None:
    engine = _ToolLoopEngine(
        plans=[
            _tool_plan(
                ToolCallRequest(
                    tool_id="mermaid_generate",
                    arguments={"prompt": "flowchart TD\n  a --> b"},
                    call_id="call_cap_prose",
                ),
            ),
            _ToolPlan(
                result=GenerationResult(
                    content="The diagram is complete.",
                    finish_reason="stop",
                )
            ),
        ]
    )
    decision = _build_router(
        engine=engine,
        mcp_client=_StubMCPClient((_mermaid_descriptor(),)),
        max_tools_per_turn=1,
    ).build_chat_decision(
        request_id="req_tool_cap_prose",
        messages=[{"role": "user", "content": "Create a diagram."}],
        latest_user_content="Create a diagram.",
        mode="assist",
        approvals_pre_granted=True,
        runtime=LoopRuntime(
            emit=lambda _event: None,
            request_id="req_tool_cap_prose",
            max_iterations=3,
        ),
    )

    assert decision.response_text.startswith("The diagram is complete.")
    assert decision.response_text.endswith(_TOOL_CAP_CLEAN_FOOTER)
    assert decision.response_text.count("Reached this turn's tool limit") == 1
    assert decision.resumable_stop == "tool_cap"
    assert engine.call_count == 2


def test_diminishing_returns_regenerates_without_reusing_pre_tool_text(
    monkeypatch: pytest.MonkeyPatch,
    caplog,
) -> None:
    caplog.set_level(logging.INFO, logger="sidecar.ai.routing.tool_loop")
    tracker = BudgetTracker()
    for flag_target in ("chat_decision", "chat_decision_preflight"):
        monkeypatch.setattr(
            f"sidecar.ai.routing.{flag_target}.is_feature_flag_enabled", lambda _flags, _name: True
        )
    monkeypatch.setattr(
        "sidecar.ai.routing.chat_decision_preflight.apply_budget_check",
        lambda messages, _config, _engine, **_kwargs: (
            messages,
            None,
            tracker,
        ),
    )
    usage = GenerationUsage(output_tokens=100)
    # Three failed rounds bring the one recovery note (row 261); three more end the turn.
    tool_names = tuple(f"early_{n}" for n in range(3)) + (
        "no_progress_one", "no_progress_two", "no_progress_three")
    engine = _ToolLoopEngine(
        plans=[
            _ToolPlan(
                result=GenerationResult(
                    content="Let me check the file.",
                    finish_reason="tool_calls",
                    tool_calls=(
                        ToolCallRequest(
                            tool_id=tool_name,
                            arguments={"path": f"file-{index}.txt"},
                            call_id=f"call_no_progress_{index}",
                        ),
                    ),
                    usage=usage,
                )
            )
            for index, tool_name in enumerate(tool_names)
        ]
        + [
            _ToolPlan(
                result=GenerationResult(
                    content="The file checks kept failing, so I could not make progress.",
                    finish_reason="stop",
                )
            )
        ]
    )
    events: list[object] = []
    decision = _build_router(
        engine=engine,
        mcp_client=_StubMCPClient(
            tuple(
                MCPToolDescriptor(
                    name=tool_name,
                    description="Fail without progress",
                    input_schema={"type": "object"},
                    side_effecting=False,
                    server_name="tools",
                )
                for tool_name in tool_names
            ),
            success=False,
        ),
        max_tools_per_turn=10,
        extra_snapshot_tools=tool_names,
    ).build_chat_decision(
        request_id="req_diminishing_returns",
        messages=[{"role": "user", "content": "Check three files."}],
        latest_user_content="Check three files.",
        mode="assist",
        approvals_pre_granted=True,
        runtime=LoopRuntime(
            emit=events.append,
            request_id="req_diminishing_returns",
            max_iterations=10,
        ),
    )

    assert not decision.response_text.startswith("Let me check the file.")
    assert decision.response_text.count("Let me check the file.") == 0
    assert decision.response_text.endswith(_SHARED_FAILURE_FOOTER)
    assert engine.call_count == 7
    recovery_rounds = ["System recovery note" in str(call["messages"][-1]) for call in engine.requests]
    assert recovery_rounds.index(True) == 3 and recovery_rounds.count(True) == 1
    assert engine.requests[-1]["tools"] == []
    wind_down_notes = [
        str(message.get("content", ""))
        for message in engine.requests[-1]["messages"]
        if "not a message from the user" in str(message.get("content", ""))
    ]
    assert any("made no progress" in note for note in wind_down_notes)
    assert not any("budget is spent" in note for note in wind_down_notes)
    assert any(
        isinstance(event, ThinkingEvent)
        and event.kind == CHAT_THINKING_KIND_STATUS
        and event.delta == _SHARED_FAILURE_FOOTER
        for event in events
    )
    stop_records = [
        record
        for record in caplog.records
        if record.__dict__.get("event") == "ai.router.diminishing_returns_stop"
    ]
    assert len(stop_records) == 1
    assert stop_records[0].levelno == logging.INFO
    assert stop_records[0].__dict__["data"] == {
        "consecutive_no_progress_window_size": 3,
        "tool_calls_used": 6,
        "error_code": "CMP-TOOL-0008",
    }


_CONTEXT_BUDGET_FOOTER = (
    "Stopped: this turn's context budget is used up. Reply 'resume' to continue."
)


def test_tool_cap_overflow_then_prose_still_gets_footer() -> None:
    # One slot left, two calls requested: one runs, one is rejected (overflow),
    # then the model answers in prose. The resume hint must still be appended.
    engine = _ToolLoopEngine(
        plans=[
            _tool_plan(
                ToolCallRequest(
                    tool_id="mermaid_generate",
                    arguments={"prompt": "flowchart TD\n  a --> b"},
                    call_id="call_overflow_1",
                ),
                ToolCallRequest(
                    tool_id="mermaid_generate",
                    arguments={"prompt": "flowchart TD\n  b --> c"},
                    call_id="call_overflow_2",
                ),
            ),
            _ToolPlan(result=GenerationResult(content="Done.", finish_reason="stop")),
        ]
    )
    decision = _build_router(
        engine=engine,
        mcp_client=_StubMCPClient((_mermaid_descriptor(),)),
        max_tools_per_turn=1,
    ).build_chat_decision(
        request_id="req_tool_cap_overflow",
        messages=[{"role": "user", "content": "Create two diagrams."}],
        latest_user_content="Create two diagrams.",
        mode="assist",
        approvals_pre_granted=True,
        runtime=LoopRuntime(
            emit=lambda _event: None,
            request_id="req_tool_cap_overflow",
            max_iterations=3,
        ),
    )

    assert decision.response_text.startswith("Done.")
    assert decision.response_text.endswith(_TOOL_CAP_CLEAN_FOOTER)
    assert decision.response_text.count("Reached this turn's tool limit") == 1
    assert engine.call_count == 2


def test_tool_cap_truncated_final_keeps_stream_terminal_contract() -> None:
    # A post-cap generation cut off by the provider must still surface the
    # retryable stream-incomplete error, not a clean "reply resume" footer.
    engine = _ToolLoopEngine(
        plans=[
            _tool_plan(
                ToolCallRequest(
                    tool_id="mermaid_generate",
                    arguments={"prompt": "flowchart TD\n  a --> b"},
                    call_id="call_cap_truncated",
                ),
            ),
            _ToolPlan(result=GenerationResult(content="Partial", finish_reason="incomplete")),
        ]
    )
    decision = _build_router(
        engine=engine,
        mcp_client=_StubMCPClient((_mermaid_descriptor(),)),
        max_tools_per_turn=1,
    ).build_chat_decision(
        request_id="req_tool_cap_truncated",
        messages=[{"role": "user", "content": "Create a diagram."}],
        latest_user_content="Create a diagram.",
        mode="assist",
        approvals_pre_granted=True,
        runtime=LoopRuntime(
            emit=lambda _event: None,
            request_id="req_tool_cap_truncated",
            max_iterations=3,
        ),
    )

    assert _TOOL_CAP_FOOTER not in decision.response_text
    assert "connection to the model server closed" in decision.response_text


def test_context_budget_stop_uses_deterministic_summary_without_regeneration(
    monkeypatch: pytest.MonkeyPatch,
    caplog,
) -> None:
    caplog.set_level(logging.INFO, logger="sidecar.ai.routing.tool_loop")
    tracker = BudgetTracker()
    monkeypatch.setattr(tracker, "stop_reason", lambda: "context_budget")
    for flag_target in ("chat_decision", "chat_decision_preflight"):
        monkeypatch.setattr(
            f"sidecar.ai.routing.{flag_target}.is_feature_flag_enabled", lambda _flags, _name: True
        )
    monkeypatch.setattr(
        "sidecar.ai.routing.chat_decision_preflight.apply_budget_check",
        lambda messages, _config, _engine, **_kwargs: (
            messages,
            None,
            tracker,
        ),
    )
    engine = _ToolLoopEngine(
        plans=[
            _ToolPlan(
                result=GenerationResult(
                    content="Let me check the file.",
                    finish_reason="tool_calls",
                    tool_calls=(
                        ToolCallRequest(
                            tool_id="mermaid_generate",
                            arguments={"prompt": "flowchart TD\n  a --> b"},
                            call_id="call_context_budget",
                        ),
                    ),
                    usage=GenerationUsage(output_tokens=100),
                )
            ),
        ]
    )
    events: list[object] = []
    decision = _build_router(
        engine=engine,
        mcp_client=_StubMCPClient((_mermaid_descriptor(),)),
        max_tools_per_turn=10,
    ).build_chat_decision(
        request_id="req_context_budget",
        messages=[{"role": "user", "content": "Create a diagram."}],
        latest_user_content="Create a diagram.",
        mode="assist",
        approvals_pre_granted=True,
        runtime=LoopRuntime(
            emit=events.append,
            request_id="req_context_budget",
            max_iterations=5,
            streaming=True,
        ),
    )

    assert engine.call_count == 1, "no regeneration once the context is over threshold"
    assert "Let me check the file." not in decision.response_text
    assert decision.response_text.endswith(_CONTEXT_BUDGET_FOOTER)
    # The reply leads with why it stopped, not with a model-failure sentence
    # (a parent chat reads the head of a child's report, 2026-10-27).
    assert decision.response_text.startswith(
        "I stopped because this turn's context budget is used up. Here is what I gathered so far."
    )
    assert "did not produce a visible final response" not in decision.response_text
    # The already-streamed pre-tool text must be reset and the replacement
    # streamed, or the live row and the persisted answer diverge.
    assert any(
        isinstance(event, StreamResetEvent) and event.reason == "deterministic_replacement"
        for event in events
    )
    last_reset = max(
        index for index, event in enumerate(events) if isinstance(event, StreamResetEvent)
    )
    streamed_replacement = "".join(
        event.delta
        for event in events[last_reset + 1 :]
        if isinstance(event, TokenDeltaEvent)
    )
    assert streamed_replacement and streamed_replacement in decision.response_text
    assert "Let me check the file." not in streamed_replacement
    assert _DIMINISHING_RETURNS_FOOTER not in decision.response_text
    assert any(
        isinstance(event, ThinkingEvent)
        and event.kind == CHAT_THINKING_KIND_STATUS
        and event.delta == _CONTEXT_BUDGET_FOOTER
        for event in events
    )
    events_logged = [record.__dict__.get("event") for record in caplog.records]
    assert "ai.router.context_budget_stop" in events_logged
    assert "ai.router.diminishing_returns_stop" not in events_logged


def _loop_with_tools(*names: str) -> SimpleNamespace:
    entries = tuple(
        SimpleNamespace(
            descriptor=MCPToolDescriptor(
                name=name,
                description="",
                input_schema={"type": "object"},
                side_effecting=False,
                server_name="tools",
            ),
            available=True,
        )
        for name in names
    )
    return SimpleNamespace(tool_contract=SimpleNamespace(entries=entries))


@pytest.mark.parametrize(
    "text",
    [
        'Here is the manifest:\n```json\n{"name": "world", "version": "1.0.0"}\n```',
        'Then call render({"mode": "dark"}) to repaint.',
        "The model emitted a raw `<tool_call>` block, which is the bug.",
        "Plain prose answer.",
    ],
)
def test_tool_call_markup_detector_ignores_prose(text: str) -> None:
    assert _is_tool_call_markup(text, _loop_with_tools("read_file")) is False


@pytest.mark.parametrize(
    "text",
    [
        "<tool_call><function=run_command><parameter=command>dir</parameter></function></tool_call>",
        "<function=run_command><parameter=command>dir</parameter></function>",
        '<tool_call>{"name": "read_file", "arguments": {"path": "a.txt"}}</tool_call>',
        '```json\n{"name": "read_file", "arguments": {"path": "a.txt"}}\n```',
        'read_file({"path": "a.txt"})',
    ],
)
def test_tool_call_markup_detector_flags_real_markup(text: str) -> None:
    assert _is_tool_call_markup(text, _loop_with_tools("read_file")) is True


@pytest.mark.parametrize("reason", ["tool_cap", "diminishing_returns"])
def test_budget_exhausted_wind_down_runs_with_thinking_off(monkeypatch, reason) -> None:
    seen: list[object] = []
    target = "sidecar.ai.routing.tool_loop_wind_down.wind_down_response"
    monkeypatch.setattr(target, lambda _l, s: (seen.append(s.reasoning_effort), ("S.", "m"))[1])
    stop = GenerationResult(content="", finish_reason="stop")
    budget_exhausted_wind_down(_budget_stop_loop(), stop, reason=reason)
    assert seen == ["none"]
