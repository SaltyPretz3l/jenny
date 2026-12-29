# new-test-file: row 257 1B scheduler for runtime helpers (delegate_runtime.py) is a new surface.
"""``delegate`` run as Electron-owned helper sessions through ``helper_batch``."""

from __future__ import annotations

import json
import re
import threading
import time
from dataclasses import replace
from types import SimpleNamespace
from typing import Any, Callable

import pytest

from sidecar.ai.config import parse_runtime_config
from sidecar.ai.local_subagent_endpoint import LocalSubagentEngine
from sidecar.ai.mcp.exceptions import MCPError
from sidecar.ai.routing import loop_events as events
from sidecar.ai.routing import subagent_scheduler as scheduler_module
from sidecar.ai.routing.delegate import execute_delegate_tool
from sidecar.ai.routing.delegate_contracts import (
    DelegateTask,
    validate_delegate_arguments,
)
from sidecar.ai.routing.delegate_runtime import runtime_helpers_available
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.router import ToolExecutionOutcome
from sidecar.ai.routing.sub_agent_invocation import SubAgentInvocationResult
from sidecar.runtime.chat_models import (
    ChatRequestContext,
    RuntimeHelperWrite,
    TerminalChatStateError,
)
from sidecar.runtime.helper_activity import feed_helper_sink, registered_sink_count
from sidecar.runtime.multiplexer import SubAgentSlotAllocator, TurnCancellationHandle

LOCAL = {"engine_type": "mock"}
CLOUD = {"engine_type": "chatgpt", "model": "gpt-6.1-sol"}


def _state(helper_id: str, phase: str, status: str | None = None, result: str = "",
           reason: str | None = None) -> SimpleNamespace:
    return SimpleNamespace(
        child_work_id=helper_id, state=phase, status=status, result=result,
        truncated=False, terminal_reason=reason, guidance_received=0, partial=False,
    )


class FakeElectron:
    """Scripted ``helper_batch``: every call is recorded; helpers settle after N waits."""

    def __init__(
        self,
        outcomes: dict[int, tuple[str, str, str | None]] | None = None,
        *,
        running_polls: int = 1,
        refuse_spawn: dict[int, MCPError] | None = None,
        on_wait: Callable[[FakeElectron, list[str]], None] | None = None,
        never_settle: bool = False,
    ) -> None:
        self.outcomes = outcomes or {}
        self.running_polls = running_polls
        self.refuse_spawn = refuse_spawn or {}
        self.on_wait = on_wait
        self.never_settle = never_settle
        # ordinal -> the poll from which the app reports that helper as detached
        self.detach: dict[int, int] = {}
        # ordinal -> owner messages the app reports that helper's own turn read
        self.guidance: dict[int, int] = {}
        # ordinals the app reports as stopped at their step limit (row 257 1F)
        self.partial: set[int] = set()
        # extra receipt fields per ordinal (row 257 Wave 3: a resumed helper's own model and effort)
        self.receipt_route: dict[int, dict[str, str]] = {}
        self.calls: list[dict[str, Any]] = []
        self.trace: list[tuple[str, Any]] = []
        self._ordinal_by_id: dict[str, int] = {}
        self._polls: dict[str, int] = {}

    def helper_batch(self, *, action: str, operation_id: str, **fields: Any) -> Any:
        self.calls.append({"action": action, "operation_id": operation_id, **fields})
        if action == "spawn":
            return self._spawn(fields)
        if action == "wait":
            return self._wait(fields["child_work_ids"])
        self.trace.append(("cancel", (tuple(fields["child_work_ids"]), fields["reason"])))
        return tuple(True for _ in fields["child_work_ids"])

    def _spawn(self, fields: dict[str, Any]) -> Any:
        ordinal = int(fields["ordinal"])
        if ordinal in self.refuse_spawn:
            raise self.refuse_spawn[ordinal]
        helper_id = f"child-{ordinal}"
        self._ordinal_by_id[helper_id] = ordinal
        self.trace.append(("spawn", ordinal))
        return SimpleNamespace(
            child_work_id=helper_id, session_id=f"s-{ordinal}", turn_id="t",
            **self.receipt_route.get(ordinal, {}),
        )

    def _wait(self, ids: list[str]) -> tuple[Any, ...]:
        self.trace.append(("wait", tuple(ids)))
        if self.on_wait is not None:
            self.on_wait(self, ids)
        return tuple(self._one(helper_id) for helper_id in ids)

    def _one(self, helper_id: str) -> Any:
        self._polls[helper_id] = self._polls.get(helper_id, 0) + 1
        ordinal = self._ordinal_by_id[helper_id]
        if ordinal in self.detach and self._polls[helper_id] >= self.detach[ordinal]:
            return _state(helper_id, "detached")
        if self.never_settle or self._polls[helper_id] <= self.running_polls:
            return _state(helper_id, "running")
        status, text, reason = self.outcomes.get(ordinal, ("completed", f"answer {ordinal}", None))
        if self.trace[-1] != ("settled", ordinal):
            self.trace.append(("settled", ordinal))
        settled = _state(helper_id, "settled", status, text, reason)
        settled.guidance_received = self.guidance.get(ordinal, 0)
        settled.partial = ordinal in self.partial
        return settled

    def spawned(self) -> list[int]:
        return [value for kind, value in self.trace if kind == "spawn"]


def _context(**overrides: Any) -> ChatRequestContext:
    base: dict[str, Any] = {
        "request_id": "parent-request", "trace_id": "trace", "session_id": "session",
        "mode": "assist", "approvals_pre_granted": True, "agent_id": "main@parent-request",
        "workspace_root_present": True, "runtime_helpers_enabled": True,
        "runtime_helpers_background": True, "reasoning_effort": "medium",
    }
    return ChatRequestContext(**{**base, **overrides})


def _runtime(electron: Any = None, **context: Any) -> LoopRuntime:
    runtime = LoopRuntime(
        request_id="parent-request", trace_id="trace", session_id="session",
        request_context=_context(**context),
        sub_agent_slot_allocator=SubAgentSlotAllocator(max_active_sub_agents=3,
                                                       max_sub_agents_per_parent=3),
    )
    if electron is not None:
        runtime.operation_admission = electron
    runtime.notification_writer = _Frames()
    return runtime


class _Frames(list):  # type: ignore[type-arg]
    def __call__(self, item: dict[str, Any]) -> None:
        self.append(item)


def _delegate(
    arguments: dict[str, Any], runtime: LoopRuntime, config: Any = LOCAL,
) -> Any:
    parsed = parse_runtime_config(config) if isinstance(config, dict) else config
    return execute_delegate_tool(
        router=SimpleNamespace(_config=parsed),
        arguments=arguments, runtime=runtime, outcome_type=ToolExecutionOutcome, call_id="call",
    )


def _progress(runtime: LoopRuntime) -> list[dict[str, Any]]:
    return [
        item["params"] for item in runtime.notification_writer
        if item["method"] == "agent.progress" and item["params"].get("child_task_id")
    ]


def _in_process(monkeypatch: pytest.MonkeyPatch, answers: dict[str, str]) -> list[str]:
    ran: list[str] = []

    def fake_invoke(**kwargs: Any) -> SubAgentInvocationResult:
        prompt = str(kwargs["latest_user_content"])
        ran.append(prompt)
        return SubAgentInvocationResult(
            status="completed", response_text=answers.get(prompt, prompt), iterations_used=1,
        )

    monkeypatch.setattr(scheduler_module, "invoke_sub_agent", fake_invoke)
    return ran


# --- 2 (red run first): a single task is spawned, waited for, and reported like in-process ---


def test_single_task_spawns_then_waits_and_matches_the_in_process_result(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    electron = FakeElectron({1: ("completed", "The entry point is main.js.", None)})
    outcome = _delegate({"tasks": ["Find the entry point"]}, _runtime(electron))

    assert [call["action"] for call in electron.calls] == ["spawn", "wait", "wait"]
    spawn, first_wait = electron.calls[0], electron.calls[1]
    assert spawn["call_id"] == "call" and spawn["ordinal"] == 1 and spawn["count"] == 1
    assert spawn["task"] == "Find the entry point"
    assert first_wait["child_work_ids"] == ["child-1"] and first_wait["timeout_ms"] == 15_000
    assert spawn["operation_id"].endswith(":spawn")
    assert first_wait["operation_id"].endswith(":wait:1")

    _in_process(monkeypatch, {"Find the entry point": "The entry point is main.js."})
    baseline = _delegate({"tasks": ["Find the entry point"]}, _runtime())
    helper, local = json.loads(outcome.output), json.loads(baseline.output)
    assert outcome.success is True
    assert helper["status"] == local["status"] == "completed"
    assert helper["execution"] == local["execution"] == "single"
    assert [r["answer"] for r in helper["results"]] == [r["answer"] for r in local["results"]]
    report = outcome.metadata["subagent_batch_report"]["tasks"][0]
    assert report["helper_id"] == "child-1"
    assert report["evidence"] == [] and report["tools_used"] == []


# --- 1: each availability condition alone keeps the in-process scheduler ---


@pytest.mark.parametrize(
    ("case", "config", "arguments", "context"),
    [
        ("flag off", LOCAL, {"tasks": ["a"]}, {"runtime_helpers_enabled": False}),
        ("no helper_batch", LOCAL, {"tasks": ["a"]}, {}),
        ("write task", LOCAL, {"tasks": [{"prompt": "a", "mode": "write"}]}, {}),
        ("task model", LOCAL, {"tasks": [{"prompt": "a", "model": "another-model"}]}, {}),
        ("sub-agent surface", LOCAL, {"tasks": ["a"]}, {"agent_surface": "sub_agent"}),
        ("no valid task", LOCAL, {"tasks": [{"prompt": "", "task": "ambiguous"}]}, {}),
    ],
)
def test_one_failed_condition_keeps_the_in_process_scheduler(
    monkeypatch: pytest.MonkeyPatch, case: str, config: dict[str, Any],
    arguments: dict[str, Any], context: dict[str, Any],
) -> None:
    electron: Any = FakeElectron()
    if case == "no helper_batch":
        electron = SimpleNamespace()
    ran = _in_process(monkeypatch, {})
    runtime = _runtime(electron, **context)
    try:
        _delegate(arguments, runtime, config)
    except Exception:  # noqa: BLE001 - a write or model task may fail its own checks.
        pass

    assert getattr(electron, "calls", []) == []
    if case not in {"no valid task", "write task", "task model"}:
        assert ran == ["a"]


def test_the_helper_path_is_taken_on_the_cloud_parent_route() -> None:
    electron = FakeElectron()
    outcome = _delegate({"tasks": ["a"]}, _runtime(electron), CLOUD)
    assert electron.spawned() == [1] and outcome.success is True


# --- 3: local multi-task runs one helper at a time ---


def test_local_three_tasks_are_strictly_sequential_and_ordered() -> None:
    electron = FakeElectron(running_polls=1)
    outcome = _delegate({"tasks": ["one", "two", "three"]}, _runtime(electron))

    kinds = [(kind, value) for kind, value in electron.trace if kind in {"spawn", "settled"}]
    assert kinds == [
        ("spawn", 1), ("settled", 1), ("spawn", 2), ("settled", 2), ("spawn", 3), ("settled", 3),
    ]
    payload = json.loads(outcome.output)
    assert payload["execution"] == "sequential"
    assert [r["answer"] for r in payload["results"]] == ["answer 1", "answer 2", "answer 3"]


# --- 4: cloud multi-task spawns all, then one wait per poll names all ---


def test_cloud_two_tasks_spawn_before_any_settles_and_wait_together() -> None:
    electron = FakeElectron(running_polls=1)
    outcome = _delegate({"tasks": ["one", "two"]}, _runtime(electron), CLOUD)

    assert electron.trace[:2] == [("spawn", 1), ("spawn", 2)]
    waits = [call for call in electron.calls if call["action"] == "wait"]
    assert len(waits) == 2
    assert all(call["child_work_ids"] == ["child-1", "child-2"] for call in waits)
    assert len({call["operation_id"] for call in waits}) == 2
    payload = json.loads(outcome.output)
    assert payload["execution"] == "parallel"
    assert [r["answer"] for r in payload["results"]] == ["answer 1", "answer 2"]


# --- 5: PARTIAL: and blank answers ---


def test_partial_and_blank_answers_settle_like_in_process() -> None:
    electron = FakeElectron({
        1: ("completed", "  partial: found two of three files", None),
        2: ("completed", "   ", None),
    })
    outcome = _delegate({"tasks": ["one", "two"]}, _runtime(electron))

    results = json.loads(outcome.output)["results"]
    assert [r["status"] for r in results] == ["partial", "failed"]
    assert "found two" in results[0]["answer"]
    report = outcome.metadata["subagent_batch_report"]["tasks"]
    assert report[1]["error"]["message"] == "Sub-agent returned a blank answer."


def test_a_failed_helper_gets_a_fixed_message_never_its_own_text() -> None:
    raw_text = "RAW-HELPER-TEXT-THAT-MUST-NOT-LEAK"
    electron = FakeElectron({1: ("failed", raw_text, "failed")})
    outcome = _delegate({"tasks": ["one"]}, _runtime(electron))

    report = outcome.metadata["subagent_batch_report"]["tasks"][0]
    assert report["status"] == "failed"
    assert report["error"]["message"] == "The helper failed before it produced an answer."
    assert raw_text not in outcome.output and raw_text not in json.dumps(report)


# --- 6 and 7: the owner stops helpers (section 10.3) ---


@pytest.mark.parametrize("config", [LOCAL, CLOUD], ids=["sequential", "parallel"])
def test_stopping_one_of_two_keeps_the_sibling_and_succeeds_partially(
    config: dict[str, Any],
) -> None:
    electron = FakeElectron({1: ("cancelled", "", "owner_stopped")})
    runtime = _runtime(electron)
    outcome = _delegate({"tasks": ["one", "two"]}, runtime, config)

    payload = json.loads(outcome.output)
    assert outcome.success is True and payload["status"] == "partial"
    first, second = payload["results"]
    assert first["status"] == "cancelled" and first["terminal_reason"] == "owner_stopped"
    assert second["status"] == "completed" and second["answer"] == "answer 2"
    assert electron.spawned() == [1, 2]
    assert "stopped by user" in payload["summary"] and "Do not retry" in payload["summary"]
    assert any(item["status"] == "cancelled" for item in _progress(runtime))


@pytest.mark.parametrize("config", [LOCAL, CLOUD], ids=["sequential", "parallel"])
def test_stopping_every_helper_cancels_the_batch(config: dict[str, Any]) -> None:
    stopped = ("cancelled", "", "owner_stopped")
    outcome = _delegate(
        {"tasks": ["one", "two"]}, _runtime(FakeElectron({1: stopped, 2: stopped})), config,
    )

    payload = json.loads(outcome.output)
    assert outcome.success is False and payload["status"] == "cancelled"
    assert all(r["terminal_reason"] == "owner_stopped" for r in payload["results"])


def test_a_stopped_helper_is_marked_on_its_control_record(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from sidecar.runtime import subagent_control_hooks as ctrl

    seen: dict[int, Any] = {}
    original = ctrl.retire_delegate_controls

    def spy(registry: Any, records: dict[int, Any], runtime: Any) -> None:
        seen.update({ordinal: (rec.is_owner_stopped(), rec.helper_id) for ordinal, rec in records.items()})
        original(registry, records, runtime)

    monkeypatch.setattr(ctrl, "retire_delegate_controls", spy)
    _delegate({"tasks": ["one"]}, _runtime(FakeElectron({1: ("cancelled", "", "owner_stopped")})))
    assert seen == {1: (True, "child-1")}


def test_owner_messages_the_helper_read_as_mail_reach_its_report_as_a_count() -> None:
    electron = FakeElectron()
    electron.guidance = {1: 2}
    outcome = _delegate({"tasks": ["one", "two"]}, _runtime(electron))
    tasks = outcome.metadata["subagent_batch_report"]["tasks"]
    assert [task.get("guidance_received") for task in tasks] == [2, None]


def test_an_owner_stop_on_the_control_record_cancels_the_helper_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from sidecar.runtime.subagent_control import ChildControlRecord

    records: list[Any] = []
    original = ChildControlRecord.attach_handle

    def spy(self: Any, handle: Any) -> Any:
        records.append(self)
        return original(self, handle)

    monkeypatch.setattr(ChildControlRecord, "attach_handle", spy)

    # The stop arrives on the thread that reads Electron's replies: the request may not wait there.
    reader_free, sent, answered = threading.Event(), threading.Event(), []

    class ReplyingElectron(FakeElectron):
        def helper_batch(self, *, action: str, operation_id: str, **fields: Any) -> Any:
            if action == "cancel":
                answered.append(reader_free.wait(5))
            result = super().helper_batch(action=action, operation_id=operation_id, **fields)
            if action == "cancel":
                sent.set()
            return result

    def stop_once(electron: FakeElectron, ids: list[str]) -> None:
        if not reader_free.is_set():
            records[0].request_stop(action_id="stop-1", digest="d")
            reader_free.set()
            assert sent.wait(5)

    electron = ReplyingElectron({1: ("cancelled", "", "owner_stopped")}, on_wait=stop_once)
    result = _delegate({"tasks": ["one"]}, _runtime(electron))
    assert answered == [True]
    assert ("cancel", (("child-1",), "owner_stopped")) in electron.trace
    # Electron accepts printable ASCII ids of at most 256 characters (helper-batch.js wireId).
    assert all(re.fullmatch(r"[\x21-\x7e]{1,256}", call["operation_id"]) for call in electron.calls)
    assert {call["action"] for call in electron.calls} == {"spawn", "wait", "cancel"}
    assert json.loads(result.output)["results"][0]["terminal_reason"] == "owner_stopped"


def test_a_unified_tasks_control_record_refuses_owner_messages_from_before_the_spawn(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Row 257 1F: the helper reads owner messages as mail in its session, so the record's queue never takes one.
    from sidecar.runtime.subagent_control import ChildControlRecord

    records: list[Any] = []
    original = ChildControlRecord.attach_handle

    def spy(self: Any, handle: Any) -> Any:
        records.append(self)
        return original(self, handle)

    monkeypatch.setattr(ChildControlRecord, "attach_handle", spy)
    seen: list[Any] = []

    def message_once(electron: FakeElectron, ids: list[str]) -> None:
        if not seen:
            seen.append(records[0].enqueue_message(action_id="m-1", text="note", digest="d"))

    _delegate({"tasks": ["one"]}, _runtime(FakeElectron(running_polls=1, on_wait=message_once)))
    assert records[0].runtime_helper is True
    assert seen[0]["reason"] == "helper_unavailable"


# --- 8: a spawn refusal fails that task only ---


@pytest.mark.parametrize("config", [LOCAL, CLOUD], ids=["sequential", "parallel"])
def test_a_spawn_refusal_fails_one_task_and_the_other_still_runs(config: dict[str, Any]) -> None:
    refusal = MCPError(code="CMP-TOOL-0039", message="Helpers are unavailable for this chat.")
    electron = FakeElectron(refuse_spawn={1: refusal})
    outcome = _delegate({"tasks": ["one", "two"]}, _runtime(electron), config)

    tasks = outcome.metadata["subagent_batch_report"]["tasks"]
    assert tasks[0]["status"] == "failed"
    assert tasks[0]["error"]["code"] == "CMP-TOOL-0039"
    assert tasks[0]["error"]["message"] == "Helpers are unavailable for this chat."
    assert tasks[1]["status"] == "completed" and tasks[1]["summary"] == "answer 2"
    assert electron.spawned() == [2]


# --- 9: the parent is interrupted mid-wait ---


@pytest.mark.parametrize("wait_raises", [False, True], ids=["wait-returns", "wait-refused"])
def test_parent_interrupt_cancels_unsettled_helpers_and_propagates(wait_raises: bool) -> None:
    def interrupt(_electron: FakeElectron, _ids: list[str]) -> None:
        runtime.cancel_handle.cancel(reason="user_cancel")
        if wait_raises:
            raise MCPError(code="CMP-TOOL-0008", message="helper batch request was cancelled")

    electron = FakeElectron(running_polls=5, on_wait=interrupt)
    runtime = _runtime(electron)
    runtime.cancel_handle = TurnCancellationHandle(request_id="parent-request")
    runtime.record_tool_executing(call_id="call", tool_name="delegate", arguments={})

    with pytest.raises(TerminalChatStateError):
        _delegate({"tasks": ["one"]}, runtime)

    cancels = [call for call in electron.calls if call["action"] == "cancel"]
    assert [(c["child_work_ids"], c["reason"]) for c in cancels] == [(["child-1"], "parent_cancelled")]
    report = runtime.emitted_tool_calls["call"]["result_metadata"]["subagent_batch_report"]
    assert report["tasks"][0]["status"] == "cancelled"
    assert report["tasks"][0]["error"]["message"] == "Sub-agent cancelled by parent."
    assert registered_sink_count() == 0


def test_parent_interrupt_in_a_sequential_batch_cancels_the_rest_without_spawning_them() -> None:
    def interrupt(_electron: FakeElectron, _ids: list[str]) -> None:
        runtime.cancel_handle.cancel(reason="user_cancel")

    electron = FakeElectron(running_polls=5, on_wait=interrupt)
    runtime = _runtime(electron)
    runtime.cancel_handle = TurnCancellationHandle(request_id="parent-request")
    runtime.record_tool_executing(call_id="call", tool_name="delegate", arguments={})

    with pytest.raises(TerminalChatStateError):
        _delegate({"tasks": ["one", "two"]}, runtime)

    assert electron.spawned() == [1]
    tasks = runtime.emitted_tool_calls["call"]["result_metadata"]["subagent_batch_report"]["tasks"]
    assert [task["status"] for task in tasks] == ["cancelled", "cancelled"]


# --- 10: a helper still running at the deadline ---


def test_a_helper_running_at_the_deadline_is_cancelled_and_settles_as_the_deadline_row() -> None:
    electron = FakeElectron(never_settle=True, on_wait=lambda *_: time.sleep(0.1))
    runtime = _runtime(electron)
    # 60 s reserve plus about 600 ms of delegate budget.
    runtime.wall_clock_deadline = time.monotonic() + 60.6

    outcome = _delegate({"tasks": ["one"]}, runtime)

    actions = [call["action"] for call in electron.calls]
    assert actions[0] == "spawn" and actions[-2:] == ["cancel", "wait"]
    cancel = electron.calls[-2]
    assert cancel["reason"] == "deadline_exceeded" and cancel["child_work_ids"] == ["child-1"]
    assert all(
        call["timeout_ms"] <= 15_000 for call in electron.calls if call["action"] == "wait"
    )
    task = outcome.metadata["subagent_batch_report"]["tasks"][0]
    assert task["status"] == "failed" and task["error"]["code"] == "CMP-TOOL-0034"
    assert task["terminal_reason"] == "deadline_exceeded"
    assert outcome.success is False


# --- 11: live activity and the sink lifecycle ---


def test_helper_events_become_activity_frames_and_the_sink_is_unregistered() -> None:
    def feed(electron: FakeElectron, _ids: list[str]) -> None:
        if len(electron._polls) == 0:
            assert registered_sink_count() == 1
            feed_helper_sink("parent-request", "call", 1, events.IterationStartEvent(1, 8))

    electron = FakeElectron(running_polls=1, on_wait=feed)
    runtime = _runtime(electron)
    _delegate({"tasks": ["one"]}, runtime)

    stages = [item["stage"] for item in _progress(runtime)]
    assert "task_1_activity" in stages
    assert stages.index("task_1_running") < stages.index("task_1_activity")
    assert stages[-1] == "task_1_completed"
    assert registered_sink_count() == 0


# --- 12: frames carry the spawned helper id ---


def test_progress_frames_after_the_spawn_carry_the_spawned_helper_id() -> None:
    electron = FakeElectron(running_polls=1)
    runtime = _runtime(electron)
    outcome = _delegate({"tasks": ["one", "two"]}, runtime, CLOUD)

    frames = _progress(runtime)
    for ordinal in (1, 2):
        later = [
            f for f in frames
            if f["child_ordinal"] == ordinal and f["status"] in {"running", "completed"}
        ]
        assert later and all(f["child_helper_id"] == f"child-{ordinal}" for f in later)
    assert [t["helper_id"] for t in outcome.metadata["subagent_batch_report"]["tasks"]] == [
        "child-1", "child-2",
    ]


# --- row 257 1C: background tasks and helpers the app detaches from the call ---

_HANDLE = (
    "Running in the background as helper {id}. Its result will arrive in this chat as a report "
    "when it finishes. Do not wait for it or repeat the task. While it runs, session_message "
    "can send it a note at destination_session_id {session}, and delegate can resume it later "
    "with resume: {session}."
)


def test_a_background_task_returns_the_pending_handle_without_waiting() -> None:
    electron = FakeElectron()
    runtime = _runtime(electron)
    runtime.cancel_handle = TurnCancellationHandle(request_id="parent-request")
    outcome = _delegate({"tasks": [{"prompt": "dig in", "background": True}]}, runtime)

    assert [call["action"] for call in electron.calls] == ["spawn"]
    assert electron.calls[0]["background"] is True
    payload = json.loads(outcome.output)
    assert outcome.success is True and payload["status"] == "completed"
    assert payload["results"][0]["status"] == "background"
    assert payload["results"][0]["answer"] == _HANDLE.format(id="child-1", session="s-1")
    assert payload["background"] == 1 and "summary" not in payload
    settled = [f for f in _progress(runtime) if f.get("child_terminal")]
    assert [(f["status"], f["child_success"]) for f in settled] == [("background", True)]
    assert registered_sink_count() == 0
    runtime.cancel_handle.cancel(reason="user_cancel")
    assert [call["action"] for call in electron.calls] == ["spawn"]


def test_a_foreground_spawn_never_sends_the_background_key() -> None:
    electron = FakeElectron()
    _delegate({"tasks": [{"prompt": "dig in", "background": False}]}, _runtime(electron))

    assert "background" not in electron.calls[0]


def test_a_background_spawn_refusal_fails_that_task_like_a_foreground_one() -> None:
    refusal = MCPError(code="CMP-TOOL-0039", message="Helpers are unavailable for this chat.")
    electron = FakeElectron(refuse_spawn={1: refusal})
    outcome = _delegate({"tasks": [{"prompt": "dig in", "background": True}]}, _runtime(electron))

    task = outcome.metadata["subagent_batch_report"]["tasks"][0]
    assert task["status"] == "failed" and task["error"]["code"] == "CMP-TOOL-0039"
    assert [call["action"] for call in electron.calls] == ["spawn"]


def test_a_mixed_batch_waits_only_on_the_foreground_task() -> None:
    electron = FakeElectron(running_polls=1)
    outcome = _delegate(
        {"tasks": [{"prompt": "one", "background": True}, "two"]}, _runtime(electron), CLOUD,
    )

    waits = [call for call in electron.calls if call["action"] == "wait"]
    assert waits and all(call["child_work_ids"] == ["child-2"] for call in waits)
    results = json.loads(outcome.output)["results"]
    assert [r["status"] for r in results] == ["background", "completed"]
    assert results[0]["answer"] == _HANDLE.format(id="child-1", session="s-1")
    assert results[1]["answer"] == "answer 2"


def test_an_interrupt_cancels_only_the_foreground_helper_of_a_mixed_batch() -> None:
    def interrupt(_electron: FakeElectron, _ids: list[str]) -> None:
        runtime.cancel_handle.cancel(reason="user_cancel")

    electron = FakeElectron(running_polls=5, on_wait=interrupt)
    runtime = _runtime(electron)
    runtime.cancel_handle = TurnCancellationHandle(request_id="parent-request")
    runtime.record_tool_executing(call_id="call", tool_name="delegate", arguments={})

    with pytest.raises(TerminalChatStateError):
        _delegate({"tasks": [{"prompt": "one", "background": True}, "two"]}, runtime, CLOUD)

    cancels = [call for call in electron.calls if call["action"] == "cancel"]
    assert [(c["child_work_ids"], c["reason"]) for c in cancels] == [(["child-2"], "parent_cancelled")]


def test_a_foreground_helper_that_detaches_settles_as_pending_and_is_never_cancelled() -> None:
    raw_text = "RAW-HELPER-TEXT-THAT-MUST-NOT-LEAK"
    electron = FakeElectron({1: ("completed", raw_text, None)}, running_polls=2)
    electron.detach = {1: 1}
    runtime = _runtime(electron)
    outcome = _delegate({"tasks": ["one", "two"]}, runtime, CLOUD)

    waits = [call["child_work_ids"] for call in electron.calls if call["action"] == "wait"]
    assert waits == [["child-1", "child-2"], ["child-2"], ["child-2"]]
    assert all(call["action"] != "cancel" for call in electron.calls)
    results = json.loads(outcome.output)["results"]
    assert [r["status"] for r in results] == ["background", "completed"]
    assert results[0]["answer"] == _HANDLE.format(id="child-1", session="s-1")
    assert raw_text not in outcome.output
    assert registered_sink_count() == 0
    stopped = outcome.metadata["subagent_batch_report"]["tasks"][0]
    assert stopped["status"] == "background" and stopped["helper_id"] == "child-1"


def test_a_sequential_helper_that_detaches_does_not_stall_the_batch() -> None:
    electron = FakeElectron(running_polls=1)
    electron.detach = {1: 1}
    outcome = _delegate({"tasks": ["one", "two"]}, _runtime(electron))

    results = json.loads(outcome.output)["results"]
    assert [r["status"] for r in results] == ["background", "completed"]
    assert electron.spawned() == [1, 2]
    assert all(call["action"] != "cancel" for call in electron.calls)


def test_the_deadline_cancels_only_the_helpers_still_in_the_foreground() -> None:
    electron = FakeElectron(never_settle=True, on_wait=lambda *_: time.sleep(0.1))
    electron.detach = {1: 1}
    runtime = _runtime(electron)
    runtime.wall_clock_deadline = time.monotonic() + 60.6

    outcome = _delegate(
        {"tasks": ["one", "two", {"prompt": "three", "background": True}]}, runtime, CLOUD,
    )

    cancels = [call for call in electron.calls if call["action"] == "cancel"]
    assert [(c["child_work_ids"], c["reason"]) for c in cancels] == [
        (["child-2"], "deadline_exceeded"),
    ]
    statuses = [t["status"] for t in outcome.metadata["subagent_batch_report"]["tasks"]]
    assert statuses == ["background", "failed", "background"]


def test_the_in_process_path_ignores_background(monkeypatch: pytest.MonkeyPatch) -> None:
    electron = FakeElectron()
    ran = _in_process(monkeypatch, {"a": "in-process answer"})
    outcome = _delegate(
        {"tasks": [{"prompt": "a", "background": True}]},
        _runtime(electron, runtime_helpers_enabled=False),
    )

    assert ran == ["a"] and electron.calls == []
    result = json.loads(outcome.output)["results"][0]
    assert result["status"] == "completed" and result["answer"] == "in-process answer"


# --- row 257 1F: background switch, own model and effort, partial, eligibility ---


def _spawns(electron: FakeElectron) -> list[dict[str, Any]]:
    return [call for call in electron.calls if call["action"] == "spawn"]


def test_background_is_ignored_unless_electron_offered_it() -> None:
    electron = FakeElectron(running_polls=1)
    outcome = _delegate(
        {"tasks": [{"prompt": "dig in", "background": True}]},
        _runtime(electron, runtime_helpers_background=False),
    )

    assert "background" not in _spawns(electron)[0]
    assert [call["action"] for call in electron.calls] == ["spawn", "wait", "wait"]
    result = json.loads(outcome.output)["results"][0]
    assert result["status"] == "completed" and result["answer"] == "answer 1"


def test_a_cloud_task_on_another_model_of_the_same_provider_names_it_on_the_wire() -> None:
    electron = FakeElectron()
    _delegate({"tasks": [{"prompt": "a", "model": "gpt-6-sol"}]}, _runtime(electron), CLOUD)

    spawn = _spawns(electron)[0]
    assert spawn["model"] == "gpt-6-sol" and "effort" not in spawn


def test_a_task_whose_effort_differs_from_the_parents_names_the_effort() -> None:
    electron = FakeElectron()
    _delegate({"tasks": [{"prompt": "a", "reasoning_effort": "low"}]}, _runtime(electron), CLOUD)

    spawn = _spawns(electron)[0]
    assert spawn["effort"] == "low" and "model" not in spawn


def test_a_route_on_the_provider_default_names_default_instead_of_inheriting_the_parents_effort() -> None:
    # codex-cli and api-provider profiles resolve a task to "default": the helper must not run at the parent's effort.
    from sidecar.ai.routing.delegate_runtime import _route_overrides
    from sidecar.ai.routing.subagent_model_routing import SubagentModelRoute

    router = SimpleNamespace(_config=SimpleNamespace(**CLOUD, reasoning_effort=None), _engine=None)
    route = lambda effort: SubagentModelRoute("chatgpt", CLOUD["model"], effort)  # noqa: E731
    high = SimpleNamespace(reasoning_effort="high")
    unset = SimpleNamespace(reasoning_effort=None)
    assert _route_overrides(router, high, route("default")) == {"effort": "default"}
    assert _route_overrides(router, high, route(None)) == {}
    assert _route_overrides(router, unset, route("default")) == {}
    assert _route_overrides(router, high, route("high")) == {}


def test_a_task_equal_to_the_parent_sends_neither_model_nor_effort() -> None:
    electron = FakeElectron()
    _delegate({"tasks": [{"prompt": "a", "reasoning_effort": "medium"}]}, _runtime(electron), CLOUD)

    assert all(key not in _spawns(electron)[0] for key in ("model", "effort"))


def test_a_local_route_runs_on_the_unified_path_with_an_effort_but_never_a_model() -> None:
    electron = FakeElectron()
    _delegate(
        {"tasks": [{"prompt": "a", "model": "mock-v1", "reasoning_effort": "low"}]},
        _runtime(electron),
    )

    spawn = _spawns(electron)[0]
    assert spawn["effort"] == "low" and "model" not in spawn


def test_a_cloud_task_on_the_local_helper_engine_stays_in_process() -> None:
    config = replace(parse_runtime_config(CLOUD), local_subagent_engine=LocalSubagentEngine(
        base_url="http://127.0.0.1:8081", model="qwen3.8-27b", provider_kind="llama-server",
        context_length=None, prefill_progress=False, json_schema_response_format=False,
    ))
    electron = FakeElectron()
    _delegate({"tasks": [{"prompt": "a", "model": "local"}]}, _runtime(electron), config)

    assert electron.calls == []


def _available(config: Any, task: DelegateTask, **context: Any) -> bool:
    runtime = _runtime(FakeElectron(), **context)
    return runtime_helpers_available(
        SimpleNamespace(_config=config), runtime, runtime.request_context,
        SimpleNamespace(valid_tasks=(task,)),
    )


def test_a_cloud_route_with_fallback_models_stays_in_process() -> None:
    task = DelegateTask(1, "a", model="gpt-6-sol")
    config = parse_runtime_config(CLOUD)

    assert _available(config, task) is True
    assert _available(replace(config, fallback_models=(object(),)), task) is False


def test_a_nested_call_or_a_write_task_stays_in_process() -> None:
    config = parse_runtime_config(CLOUD)

    assert _available(config, DelegateTask(1, "a", model="gpt-6-sol")) is True
    assert _available(config, DelegateTask(1, "a", model="gpt-6-sol"), agent_depth=1) is False
    assert _available(
        config, DelegateTask(1, "a", model="gpt-6-sol"), agent_surface="sub_agent",
    ) is False
    write = DelegateTask(1, "a", model="gpt-6-sol", mode="write")
    assert _available(config, write) is False
    # Row 257 Wave 4: Electron offers writing helpers, so the task gets its own session.
    assert _available(config, write, runtime_helpers_write=True) is True


def test_a_write_task_spawns_a_writing_helper_and_reports_where_its_edits_are() -> None:
    electron = FakeElectron()
    electron.receipt_route = {1: {"write": RuntimeHelperWrite(
        kind="worktree", branch="jenny/helper-1", parent_dirty=False,
    )}, 2: {"write": RuntimeHelperWrite(kind="shared", branch="", parent_dirty=False)}}
    outcome = _delegate(
        {"tasks": [{"prompt": "one", "mode": "write"}, {"prompt": "two", "mode": "write"}, "read"]},
        _runtime(electron, runtime_helpers_write=True),
    )

    spawns = _spawns(electron)
    assert [spawn.get("write") for spawn in spawns] == [True, True, None]
    results = json.loads(outcome.output)["results"]
    assert results[0]["worktree"]["branch"] == "jenny/helper-1"
    assert "not in the project folder" in results[0]["worktree"]["note"]
    assert "worktree" not in results[1] and "worktree" not in results[2]
    # No word about the card unless this turn may offer it.
    assert "propose_helper_merge" not in results[0]["worktree"]["note"]


@pytest.mark.parametrize(("preferences", "offered"), [
    ({"disabled_tools": ("lsp",)}, True),
    ({"disabled_tools": ("propose_helper_merge",)}, False),
    ({"enabled_tools": ("read_file",)}, False),
    ({"enabled_tools": ("propose_helper_merge",)}, True),
])
def test_a_writing_helpers_report_names_the_merge_card_only_where_it_may_be_offered(
    preferences: dict[str, tuple[str, ...]], offered: bool,
) -> None:
    electron = FakeElectron()
    electron.receipt_route = {1: {"write": RuntimeHelperWrite(
        kind="worktree", branch="jenny/helper-1", parent_dirty=False,
    )}}
    outcome = _delegate(
        {"tasks": [{"prompt": "one", "mode": "write"}]},
        _runtime(electron, runtime_helpers_write=True, tool_preferences=preferences),
    )
    note = json.loads(outcome.output)["results"][0]["worktree"]["note"]
    assert ("propose_helper_merge once with helper_session_id" in note) is offered
    assert ("Helpers panel" in note) is not offered


def test_a_helper_the_app_reports_as_partial_settles_as_partial() -> None:
    electron = FakeElectron({1: ("completed", "Found two of three files.", None)})
    electron.partial = {1}
    outcome = _delegate({"tasks": ["one", "two"]}, _runtime(electron))

    results = json.loads(outcome.output)["results"]
    assert [r["status"] for r in results] == ["partial", "completed"]
    assert results[0]["answer"] == "Found two of three files."


# --- row 257 Wave 3: resume a finished helper ---

_HELPER = "sess_child_" + "ab" * 32
_OTHER_HELPER = "sess_child_" + "cd" * 32
_UNAVAILABLE = "Resuming a helper is not available in this chat."


def _resume_task(**changes: Any) -> dict[str, Any]:
    return {"prompt": "now check b.txt", "resume": _HELPER, **changes}


def test_a_task_may_name_the_helper_to_resume_and_still_run_in_the_background() -> None:
    request = validate_delegate_arguments({"tasks": [
        _resume_task(), _resume_task(resume=_OTHER_HELPER, background=True, mode="read"),
    ]})

    assert [t.error for t in request.tasks] == [None, None]
    assert [t.resume for t in request.tasks] == [_HELPER, _OTHER_HELPER]
    assert request.tasks[1].background is True
    assert validate_delegate_arguments({"tasks": ["plain"]}).tasks[0].resume is None


@pytest.mark.parametrize(("task", "message"), [
    (_resume_task(resume="sess_child_" + "AB" * 32), "task 1 'resume' must be a helper session id"),
    (_resume_task(resume="sess_child_" + "ab" * 31), "task 1 'resume' must be a helper session id"),
    (_resume_task(resume=_HELPER + "\n"), "task 1 'resume' must be a helper session id"),
    (_resume_task(resume="child-1"), "task 1 'resume' must be a helper session id"),
    (_resume_task(resume=7), "task 1 'resume' must be a helper session id"),
    (_resume_task(resume=None), "task 1 'resume' must be a helper session id"),
    (_resume_task(model="gpt-6-sol"), "task 1 'resume' keeps the helper's own model and effort"),
    (_resume_task(reasoning_effort="high"),
     "task 1 'resume' keeps the helper's own model and effort"),
    (_resume_task(mode="write"), "task 1 'resume' continues a read-only helper"),
])
def test_a_bad_resume_fails_only_its_task(task: dict[str, Any], message: str) -> None:
    request = validate_delegate_arguments({"tasks": [task, "fine"]})

    assert request.tasks[0].error is not None and message in request.tasks[0].error["message"]
    assert request.tasks[0].resume is None
    assert request.tasks[1].error is None and request.tasks[1].prompt == "fine"


def test_two_tasks_may_not_resume_the_same_helper() -> None:
    request = validate_delegate_arguments({"tasks": [_resume_task(), _resume_task(), "c"]})

    assert request.tasks[0].error is None and request.tasks[0].resume == _HELPER
    assert request.tasks[1].error is not None
    assert "task 2 'resume' repeats an earlier task's helper" in request.tasks[1].error["message"]
    assert request.tasks[2].error is None


def test_a_resume_task_spawns_with_continue_from_and_never_a_model_or_effort() -> None:
    electron = FakeElectron()
    outcome = _delegate({"tasks": [_resume_task()]}, _runtime(
        electron, runtime_helpers_resume=True, reasoning_effort="high"), CLOUD)

    spawn = _spawns(electron)[0]
    assert spawn["continue_from"] == _HELPER and spawn["task"] == "now check b.txt"
    assert "model" not in spawn and "effort" not in spawn and "background" not in spawn
    result = json.loads(outcome.output)["results"][0]
    assert result["status"] == "completed" and result["answer"] == "answer 1"


def test_a_resumed_helper_is_labelled_with_the_model_and_effort_its_receipt_names() -> None:
    electron = FakeElectron()
    electron.receipt_route[1] = {"model": "gpt-6-sol", "reasoning_effort": "low"}
    runtime = _runtime(electron, runtime_helpers_resume=True, reasoning_effort="high")
    _delegate({"tasks": [_resume_task()]}, runtime, CLOUD)

    labelled = [(p.get("model"), p.get("reasoning_effort")) for p in _progress(runtime) if p.get("model")]
    assert labelled and set(labelled) == {("gpt-6-sol", "low")}


def test_a_resume_task_can_run_in_the_background() -> None:
    electron = FakeElectron()
    outcome = _delegate({"tasks": [_resume_task(background=True)]}, _runtime(
        electron, runtime_helpers_resume=True))

    spawn = _spawns(electron)[0]
    assert spawn["continue_from"] == _HELPER and spawn["background"] is True
    assert json.loads(outcome.output)["results"][0]["status"] == "background"


def test_a_plain_task_never_names_continue_from() -> None:
    electron = FakeElectron()
    _delegate({"tasks": ["plain"]}, _runtime(electron, runtime_helpers_resume=True))

    assert "continue_from" not in _spawns(electron)[0]


@pytest.mark.parametrize("context", [
    {"runtime_helpers_resume": False},
    {"runtime_helpers_enabled": False, "runtime_helpers_resume": True},
])
def test_a_resume_task_the_chat_does_not_offer_fails_and_is_never_run_in_process(
    monkeypatch: pytest.MonkeyPatch, context: dict[str, Any],
) -> None:
    electron = FakeElectron()
    ran = _in_process(monkeypatch, {})
    outcome = _delegate({"tasks": [_resume_task()]}, _runtime(electron, **context))

    assert ran == [] and electron.calls == []
    result = json.loads(outcome.output)["results"][0]
    assert result["status"] == "failed" and _UNAVAILABLE in json.dumps(result)


def test_a_refused_resume_leaves_the_other_tasks_on_the_helper_path() -> None:
    electron = FakeElectron()
    outcome = _delegate({"tasks": [_resume_task(), "plain"]}, _runtime(electron))

    results = json.loads(outcome.output)["results"]
    assert [r["status"] for r in results] == ["failed", "completed"]
    assert _UNAVAILABLE in json.dumps(results[0])
    assert [s["task"] for s in _spawns(electron)] == ["plain"]
    assert "continue_from" not in _spawns(electron)[0]


def test_a_write_task_beside_a_resume_fails_the_resume_and_keeps_the_in_process_path(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    electron = FakeElectron()
    ran = _in_process(monkeypatch, {})
    outcome = _delegate(
        {"tasks": [_resume_task(), {"prompt": "edit it", "mode": "write"}]},
        _runtime(electron, runtime_helpers_resume=True),
    )

    results = json.loads(outcome.output)["results"]
    assert results[0]["status"] == "failed" and _UNAVAILABLE in json.dumps(results[0])
    # The write task is refused by its own gate; neither task ever reaches a helper session.
    assert electron.calls == [] and ran == []
    assert results[1]["status"] == "failed" and _UNAVAILABLE not in json.dumps(results[1])


def test_electron_s_refusal_of_a_resume_reaches_the_task_result_unchanged() -> None:
    message = "That helper cannot be resumed exactly because its settings changed."
    electron = FakeElectron(refuse_spawn={1: MCPError(code="CMP-TOOL-0042", message=message)})
    outcome = _delegate({"tasks": [_resume_task()]}, _runtime(electron, runtime_helpers_resume=True))

    result = json.loads(outcome.output)["results"][0]
    assert result["status"] == "failed" and message in json.dumps(result)
    assert [call["action"] for call in electron.calls] == ["spawn"]


# --- row 257 audit: a foreground helper's result names the id that resumes it ---


class _RealIdElectron(FakeElectron):
    def _spawn(self, fields: dict[str, Any]) -> Any:
        receipt = super()._spawn(fields)
        receipt.session_id = "sess_child_" + f"{int(fields['ordinal']):x}" * 64
        return receipt


def _results(electron: FakeElectron, tasks: list[Any], **context: Any) -> tuple[Any, list[dict[str, Any]]]:
    outcome = _delegate({"tasks": tasks}, _runtime(electron, **context))
    return outcome, json.loads(outcome.output)["results"]


def test_an_answered_foreground_helper_names_its_resume_id_to_the_model_only() -> None:
    electron = _RealIdElectron(outcomes={2: ("failed", "", None)})
    electron.partial = {3}
    outcome, results = _results(electron, ["a", "b", "c"], runtime_helpers_resume=True)

    assert [r["status"] for r in results] == ["completed", "failed", "partial"]
    assert [r.get("resume") for r in results] == ["sess_child_" + "1" * 64, None, "sess_child_" + "3" * 64]
    assert validate_delegate_arguments(
        {"tasks": [_resume_task(resume=results[0]["resume"])]}).tasks[0].error is None
    # The monitor's report keeps its shape: the id is for the parent model alone.
    assert "resume_session_id" not in json.dumps(outcome.metadata["subagent_batch_report"])


def test_a_foreground_result_names_no_resume_id_when_resuming_is_off_or_the_id_is_malformed() -> None:
    _, off = _results(_RealIdElectron(), ["a"])
    _, malformed = _results(FakeElectron(), ["a"], runtime_helpers_resume=True)

    assert "resume" not in off[0] and "resume" not in malformed[0]
