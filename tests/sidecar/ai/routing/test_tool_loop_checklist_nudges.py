"""The checklist stays current: a stale-list reminder and one end-of-turn closeout.

Owner transcripts (2026-12-15): across 35 checklist turns the model sent one
``todo_write`` per ~27 tool calls, 18 turns ended with steps still open, and one
list read "0/7" for 270 calls. The rail repaints on every update, so the fix
is on the model side: remind it when the open list goes stale, and bring the
list up to date once before a final reply that leaves steps open.
"""

from __future__ import annotations

import json
from dataclasses import replace
from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.mcp.models import MCPToolDescriptor
from sidecar.ai.routing.loop_events import StreamResetEvent
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.pending_todos import (
    CHECKLIST_NUDGES_FLAG,
    CLOSEOUT_PREFIX,
    MAX_STALE_REMINDERS,
    STALE_CALLS_LIMIT,
    _closeout_this_turn,
    gated_generation_payload,
    stale_checklist_reminder,
)
from sidecar.ai.routing.router import ToolExecutionOutcome
from sidecar.ai.tools.models import GenerationResult, ToolCallRequest
from sidecar.runtime.chat_models import ChatRequestContext
from tests.sidecar.ai.routing.test_tool_loop import (
    _build_router,
    _StubMCPClient,
    _ToolLoopEngine,
    _ToolPlan,
)

_OPEN = [
    {"content": "Write the parser", "status": "completed"},
    {"content": "Wire the parser into the CLI", "status": "in_progress"},
    {"content": "Add tests", "status": "pending"},
]
_DONE = [{**item, "status": "completed"} for item in _OPEN]


def _list_output(items: list[dict[str, str]]) -> str:
    if items and all(item["status"] == "completed" for item in items):
        return json.dumps({"cleared": True, "reason": "all items completed", "count": 0})
    return json.dumps({"count": len(items), "todos": items})


def _todo(items: list[dict[str, str]], *, success: bool = True) -> ToolExecutionOutcome:
    return ToolExecutionOutcome(tool_name="todo_write", output=_list_output(items), success=success)


def _read(index: int) -> ToolExecutionOutcome:
    return ToolExecutionOutcome(tool_name="read_file", output="x", success=True, call_id=f"r{index}")


def _loop(outcomes: list[Any], *, offered: tuple[str, ...] = ("todo_write", "read_file")) -> Any:
    return SimpleNamespace(
        outcomes=outcomes,
        tool_contract=SimpleNamespace(available_names=offered),
        runtime=None,
        request_id="req_unit",
        working_messages=[],
    )


# -- the stale-list reminder ----------------------------------------------------


def test_the_reminder_waits_for_a_full_run_of_calls_after_the_update() -> None:
    loop = _loop([_todo(_OPEN), *(_read(i) for i in range(STALE_CALLS_LIMIT - 1))])
    assert stale_checklist_reminder(loop) is None

    loop.outcomes.append(_read(99))
    row = stale_checklist_reminder(loop)

    assert row is not None and row["role"] == "system"
    assert f"not been updated in {STALE_CALLS_LIMIT} tool calls" in row["content"]
    assert "2 open step(s)" in row["content"]
    assert "Wire the parser into the CLI" in row["content"]


def test_productive_reads_get_time_but_an_unchanged_write_cannot_reset_it(monkeypatch):
    now = [100.0]
    monkeypatch.setattr("sidecar.ai.routing.pending_todos.time", SimpleNamespace(monotonic=lambda: now[0]))
    loop = _loop([_todo(_OPEN)])
    assert stale_checklist_reminder(loop) is None
    loop.outcomes.extend(ToolExecutionOutcome(tool_name="git_show", output=str(i), success=True)
                         for i in range(STALE_CALLS_LIMIT))
    assert stale_checklist_reminder(loop) is None
    loop.outcomes.append(ToolExecutionOutcome(
        tool_name="todo_write", success=True, output=json.dumps({"todos": _OPEN, "unchanged": True}),
    ))
    now[0] += 61
    assert stale_checklist_reminder(loop) is not None


def test_the_next_reminder_needs_another_full_run_of_calls() -> None:
    loop = _loop([_todo(_OPEN), *(_read(i) for i in range(STALE_CALLS_LIMIT))])
    assert stale_checklist_reminder(loop) is not None

    loop.outcomes.extend(_read(100 + i) for i in range(STALE_CALLS_LIMIT - 1))
    assert stale_checklist_reminder(loop) is None
    loop.outcomes.append(_read(200))
    row = stale_checklist_reminder(loop)
    assert row is not None
    assert f"not been updated in {2 * STALE_CALLS_LIMIT} tool calls" in row["content"]


def test_a_list_update_restarts_the_count() -> None:
    loop = _loop([
        _todo(_OPEN),
        *(_read(i) for i in range(STALE_CALLS_LIMIT - 2)),
        _todo(_OPEN),
        *(_read(50 + i) for i in range(STALE_CALLS_LIMIT - 1)),
    ])

    assert stale_checklist_reminder(loop) is None


def test_no_reminder_without_open_steps_or_the_tool() -> None:
    reads = [_read(i) for i in range(STALE_CALLS_LIMIT + 5)]
    assert stale_checklist_reminder(_loop([_todo(_DONE), *reads])) is None
    assert stale_checklist_reminder(_loop(list(reads))) is None
    assert stale_checklist_reminder(_loop([_todo(_OPEN), *reads], offered=("read_file",))) is None
    # A failed update leaves the earlier open list as the one that counts.
    failed = [_todo(_OPEN), *reads, _todo(_OPEN, success=False)]
    assert stale_checklist_reminder(_loop(failed)) is not None


def test_reminders_stop_at_the_per_run_cap() -> None:
    loop = _loop([_todo(_OPEN)])
    sent = 0
    for batch in range(MAX_STALE_REMINDERS + 3):
        loop.outcomes.extend(_read(batch * 100 + i) for i in range(STALE_CALLS_LIMIT))
        sent += stale_checklist_reminder(loop) is not None

    assert sent == MAX_STALE_REMINDERS


def test_the_kill_switch_disables_the_reminder(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(CHECKLIST_NUDGES_FLAG, "0")
    loop = _loop([_todo(_OPEN), *(_read(i) for i in range(STALE_CALLS_LIMIT + 1))])

    assert stale_checklist_reminder(loop) is None


def test_no_reminder_in_plan_mode_or_for_sub_agents() -> None:
    for flag in ("plan_mode", "is_sub_agent_request"):
        loop = _loop([_todo(_OPEN), *(_read(i) for i in range(STALE_CALLS_LIMIT + 1))])
        setattr(loop, flag, True)
        assert stale_checklist_reminder(loop) is None


def test_a_resumed_leg_waits_for_new_calls_from_its_seeded_mark() -> None:
    carried = [_todo(_OPEN), *(_read(i) for i in range(STALE_CALLS_LIMIT + 3))]
    loop = _loop(carried)
    loop._checklist_reminder_mark = len(carried)  # as _ToolLoopRun seeds it
    assert stale_checklist_reminder(loop) is None

    loop.outcomes.extend(_read(500 + i) for i in range(STALE_CALLS_LIMIT))
    assert stale_checklist_reminder(loop) is not None


# -- closeout bookkeeping ---------------------------------------------------------


def test_an_approval_resume_remembers_the_closeout_from_this_turn() -> None:
    def loop(rows: list[dict[str, Any]]) -> SimpleNamespace:
        return SimpleNamespace(latest_user_content="Build it.", working_messages=rows)

    closeout = {"role": "user", "content": f"{CLOSEOUT_PREFIX} 2 open step(s):\n- Add tests"}
    assert _closeout_this_turn(loop([{"role": "user", "content": "Build it."}, closeout]))
    assert not _closeout_this_turn(loop([closeout, {"role": "user", "content": "Build it."}]))


def test_the_gate_offers_only_todo_write_once() -> None:
    payload = [
        {"type": "function", "function": {"name": "read_file"}},
        {"type": "function", "function": {"name": "todo_write"}},
    ]
    loop = SimpleNamespace(_checklist_gate_next=True)

    assert gated_generation_payload(loop, payload) == [payload[1]]
    assert gated_generation_payload(loop, payload) == payload
    no_todo = SimpleNamespace(_checklist_gate_next=True)
    assert gated_generation_payload(no_todo, payload[:1]) == payload[:1]
    # A cached prompt keeps its tools prefix; the instruction alone asks for the update.
    cached = SimpleNamespace(_checklist_gate_next=True, prompt_cache_enabled=True)
    assert gated_generation_payload(cached, payload) == payload
    assert cached._checklist_gate_next is False


# -- the loop -----------------------------------------------------------------------


class _ChecklistClient(_StubMCPClient):
    """todo_write answers like the real tool: the list back, or cleared when all done."""

    def __init__(self) -> None:
        super().__init__(tuple(
            MCPToolDescriptor(
                name=name,
                description=f"{name} stub.",
                input_schema={"type": "object", "additionalProperties": True},
                side_effecting=False,
                server_name="stub",
            )
            for name in ("todo_write", "read_file")
        ))

    def execute_tool(self, tool_name, arguments, *, timeout_seconds=None, cancel_handle=None):
        result = super().execute_tool(
            tool_name, arguments, timeout_seconds=timeout_seconds, cancel_handle=cancel_handle
        )
        if tool_name != "todo_write":
            return result
        return SimpleNamespace(**{**vars(result), "output": _list_output(list(arguments["todos"]))})


def _call(tool_id: str, call_id: str, **arguments: Any) -> _ToolPlan:
    return _ToolPlan(
        result=GenerationResult(
            content="",
            finish_reason="tool_calls",
            tool_calls=(ToolCallRequest(tool_id=tool_id, arguments=arguments, call_id=call_id),),
        )
    )


def _reply(content: str) -> _ToolPlan:
    return _ToolPlan(result=GenerationResult(content=content, finish_reason="stop"))


def _run_turn(
    plans: list[_ToolPlan], *, max_iterations: int = 10, prompt_cache: bool = False
) -> tuple[Any, Any, list[Any]]:
    engine = _ToolLoopEngine(plans)
    router = _build_router(
        engine=engine,
        mcp_client=_ChecklistClient(),
        extra_snapshot_tools=("todo_write",),
        max_tools_per_turn=64,
    )
    router._config = replace(router._config, tools_todo_enabled=True, max_tokens=4096)
    if prompt_cache:
        router._config = replace(
            router._config, feature_flags={**(router._config.feature_flags or {}), "prompt_cache": True}
        )
    context = ChatRequestContext(
        request_id="req_checklist",
        trace_id="trace_checklist",
        session_id="session_checklist",
        mode="assist",
        approvals_pre_granted=True,
        workspace_root_present=True,
    )
    events: list[Any] = []
    decision = router.build_chat_decision(
        request_id=context.request_id,
        messages=[{"role": "user", "content": "Build the parser."}],
        latest_user_content="Build the parser.",
        mode="assist",
        approvals_pre_granted=True,
        request_context=context,
        runtime=LoopRuntime(
            emit=events.append,
            request_id=context.request_id,
            request_context=context,
            max_iterations=max_iterations,
            streaming=True,
        ),
    )
    return engine, decision, events


def _tool_names(request: dict[str, Any]) -> list[str]:
    return sorted(
        str((schema.get("function") or schema).get("name") or "") for schema in request["tools"]
    )


def _closeouts(request: dict[str, Any]) -> list[str]:
    return [
        str(message.get("content"))
        for message in request["messages"]
        if str(message.get("content") or "").startswith(CLOSEOUT_PREFIX)
    ]


def test_a_final_reply_with_open_steps_updates_the_list_then_replies_again() -> None:
    engine, decision, events = _run_turn([
        _call("todo_write", "c1", todos=_OPEN),
        _reply("All done: the parser is wired and tested."),
        _call("todo_write", "c2", todos=_DONE),
        _reply("All done: the parser is wired and tested."),
    ])

    assert engine.call_count == 4
    gated = engine.requests[2]
    assert _tool_names(gated) == ["todo_write"], "the closeout step offers only the checklist"
    assert _closeouts(gated) and "Add tests" in _closeouts(gated)[-1]
    assert gated["messages"][-2] == {
        "role": "assistant", "content": "All done: the parser is wired and tested.",
    }
    assert "read_file" in _tool_names(engine.requests[3]), "tools return after the step"
    assert any(
        isinstance(event, StreamResetEvent) and event.reason == "checklist_update" for event in events
    )
    assert decision.response_text == "All done: the parser is wired and tested."


def test_the_closeout_fires_once_and_steps_left_open_stay_open() -> None:
    engine, decision, _events = _run_turn([
        _call("todo_write", "c1", todos=_OPEN),
        _reply("I stopped before the tests; the CLI step needs your input."),
        _call("todo_write", "c2", todos=_OPEN),
        _reply("I stopped before the tests; the CLI step needs your input."),
    ])

    assert engine.call_count == 4
    assert decision.response_text.startswith("I stopped before the tests")


def test_a_text_reply_in_the_gated_step_ends_the_turn() -> None:
    engine, decision, _events = _run_turn([
        _call("todo_write", "c1", todos=_OPEN),
        _reply("Done."),
        _reply("Done, list unchanged."),
    ])

    assert engine.call_count == 3
    assert decision.response_text == "Done, list unchanged."


def test_no_closeout_without_two_iterations_left() -> None:
    plans = [_call("todo_write", "c1", todos=_OPEN), _reply("Done.")]
    engine, decision, _events = _run_turn(list(plans), max_iterations=3)

    assert engine.call_count == 2
    assert decision.response_text == "Done."

    engine, decision, _events = _run_turn(
        [*plans, _call("todo_write", "c2", todos=_DONE), _reply("Done.")], max_iterations=4
    )
    assert engine.call_count == 4
    assert decision.response_text == "Done."


@pytest.mark.parametrize("update_first", [False, True])
def test_an_empty_completion_after_the_closeout_ends_on_the_set_aside_reply(
    caplog: pytest.LogCaptureFixture, update_first: bool
) -> None:
    caplog.set_level("WARNING", logger="sidecar.ai.routing.tool_loop")
    update = [_call("todo_write", "c2", todos=_OPEN)] if update_first else []
    engine, decision, _events = _run_turn([
        _call("todo_write", "c1", todos=_OPEN),
        _reply("Blocked on your answer about the CLI flags."),
        *update,
        _ToolPlan(result=GenerationResult(content="", finish_reason="stop")),
    ])

    assert engine.call_count == 3 + len(update)
    assert decision.response_text == "Blocked on your answer about the CLI flags."
    assert not any(
        record.__dict__.get("event") == "ai.router.post_tool_recovery_retry"
        for record in caplog.records
    ), "no 'continue the pending items' push after the model chose to stop"


def test_with_prompt_caching_the_closeout_step_keeps_every_tool() -> None:
    engine, decision, _events = _run_turn(
        [
            _call("todo_write", "c1", todos=_OPEN),
            _reply("All done."),
            _call("todo_write", "c2", todos=_DONE),
            _reply("All done."),
        ],
        prompt_cache=True,
    )

    assert engine.call_count == 4
    assert _tool_names(engine.requests[2]) == _tool_names(engine.requests[1])
    assert "read_file" in _tool_names(engine.requests[2])
    assert _closeouts(engine.requests[2])
    assert decision.response_text == "All done."


def test_no_closeout_when_the_list_is_finished() -> None:
    engine, decision, _events = _run_turn([
        _call("todo_write", "c1", todos=_DONE),
        _reply("All done."),
    ])

    assert engine.call_count == 2
    assert decision.response_text == "All done."


def test_the_kill_switch_disables_the_closeout(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(CHECKLIST_NUDGES_FLAG, "0")
    engine, decision, _events = _run_turn([
        _call("todo_write", "c1", todos=_OPEN),
        _reply("All done."),
    ])

    assert engine.call_count == 2
    assert decision.response_text == "All done."


def test_a_stale_list_gets_a_reminder_row_in_the_loop() -> None:
    reads = [_call("read_file", f"r{i}", path=f"src/file_{i}.py") for i in range(STALE_CALLS_LIMIT)]
    engine, _decision, _events = _run_turn(
        [_call("todo_write", "c1", todos=_OPEN), *reads, _call("todo_write", "c2", todos=_DONE),
         _reply("All done.")],
        max_iterations=STALE_CALLS_LIMIT + 6,
    )

    def reminders(request: dict[str, Any]) -> list[str]:
        return [
            str(message.get("content"))
            for message in request["messages"]
            if "Your checklist has not been updated" in str(message.get("content") or "")
        ]

    after_reads = engine.requests[STALE_CALLS_LIMIT + 1]
    assert len(reminders(after_reads)) == 1
    assert not reminders(engine.requests[STALE_CALLS_LIMIT])
