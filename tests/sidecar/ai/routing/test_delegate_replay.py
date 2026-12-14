"""Delegate replay: a helper's whole run through the real delegate path (row 184 W5).

The gate for the cloud helper waves (docs/plans/CLOUD_HARNESS_PARITY_2026-11-20.md, W1). Each case
runs `execute_delegate_tool` with the real scheduler, `invoke_sub_agent` and the child's tool loop on
a real `AgentKernel`; only the model (a scripted engine) and the read tool are stubbed. The parent's
side is read from the payload the parent model would see.

- The recorded case is the 2026-11-20 session's helper (finding 2): seven reads, then an answer of
  about 9,000 characters. It was cut to 2,500 characters for the parent and settled `completed`.
- The other cases are a helper whose answer is larger than its budget, one that never stops asking
  for tools, and three such helpers at once (the context cost the plan's deferred list names).
"""

from __future__ import annotations

import json
import threading
from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.config import parse_runtime_config
from sidecar.ai.context.builder import ContextBuilder
from sidecar.ai.mcp.models import MCPToolDescriptor
from sidecar.ai.routing.delegate import execute_delegate_tool
from sidecar.ai.routing.delegation_contract import (
    CLOUD_DELEGATE_ANSWER_CHARS,
    output_char_limit,
)
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.router import AgentKernel, ToolExecutionOutcome
from sidecar.ai.tools.models import GenerationResult, ToolCallRequest
from sidecar.runtime.chat_models import ChatRequestContext
from sidecar.runtime.multiplexer import SubAgentSlotAllocator

# The helper-rounds default (max_sub_agent_loop_iterations), shared by local and cloud helpers.
HELPER_LOOP_ITERATIONS = 60

# The recorded helper: seven reads, then an answer the old 4,000-character store and 2,500-character
# parent read both cut (finding 2 of the plan's evidence table).
RECORDED_READS = 7
RECORDED_ANSWER_CHARS = 9_000
OLD_PARENT_READ_CHARS = 2_500


def _answer(task: str, chars: int, *, head: str = "") -> str:
    """A helper answer of exactly ``chars`` characters, numbered so a cut shows where it fell."""
    lead = head or f"{task}: findings follow.\n"
    body = "".join(f"{task} finding {n:05d}.\n" for n in range(chars // 10 + 1))
    return (lead + body)[:chars]


class _ScriptedModel:
    """The helper's model: reads ``reads`` files, then answers; thread-safe across parallel tasks.

    Each task is told apart by its marker (``task-1`` ...) in the request. With ``never_done`` the
    model asks for another read whenever tools are offered, so only the loop's budget stops it.
    """

    def __init__(self, answers: dict[str, str], *, reads: int, never_done: bool = False) -> None:
        self._answers = answers
        self._reads = reads
        self._never_done = never_done
        self._lock = threading.Lock()
        self.reads_done: dict[str, int] = {task: 0 for task in answers}
        self.requests: dict[str, list[dict[str, Any]]] = {task: [] for task in answers}

    def _task(self, messages: list[dict[str, Any]]) -> str:
        text = "\n".join(str(message.get("content") or "") for message in messages)
        found = [task for task in self._answers if task in text]
        assert len(found) == 1, f"one task marker per helper request, got {found}"
        return found[0]

    def generate_with_tools(self, **kwargs: Any) -> GenerationResult:
        task = self._task(list(kwargs.get("messages") or []))
        with self._lock:
            self.requests[task].append(kwargs)
            offered = bool(kwargs.get("tools"))
            if offered and (self._never_done or self.reads_done[task] < self._reads):
                self.reads_done[task] += 1
                path = f"src/{task}/part_{self.reads_done[task]:02d}.py"
                return GenerationResult(
                    content="",
                    tool_calls=(ToolCallRequest(tool_id="read_file", arguments={"path": path}),),
                    finish_reason="tool_calls",
                )
        return GenerationResult(content=self._answers[task], finish_reason="stop")

    def stream_with_tools(self, **kwargs: Any):
        result = self.generate_with_tools(**kwargs)
        if False:  # pragma: no cover - a generator that yields nothing and returns the result
            yield None
        return result

    supports_tool_calling = True

    def get_model_max_output_tokens(self) -> int | None:
        return None

    def get_model_context_length(self) -> int | None:
        return 200_000


class _ReadTool:
    """One read-only tool; every read returns a short file body."""

    def __init__(self) -> None:
        self._descriptor = MCPToolDescriptor(
            name="read_file",
            description="Read one workspace file.",
            input_schema={
                "type": "object",
                "properties": {"path": {"type": "string"}},
                "required": ["path"],
            },
            side_effecting=False,
            server_name="stub",
        )
        self.executions: list[dict[str, object]] = []

    @property
    def available_tools(self) -> list[MCPToolDescriptor]:
        return [self._descriptor]

    def tool_descriptor(self, tool_name: str) -> MCPToolDescriptor | None:
        return self._descriptor if str(tool_name or "").strip() == "read_file" else None

    def execute_tool(self, tool_name: str, arguments: dict[str, object], **_kwargs: Any) -> object:
        self.executions.append(dict(arguments))
        return SimpleNamespace(
            tool_name=tool_name,
            output=f"# {arguments.get('path')}\ndef handler():\n    return 1\n",
            success=True,
            content_type="text/plain",
            ui_payload=None,
            generated_artifacts=(),
            error_code=None,
            metadata={},
        )


def _router(model: _ScriptedModel, tool: _ReadTool) -> AgentKernel:
    config = parse_runtime_config(
        {
            "engine_type": "api-provider",
            "model": "api-provider/anthropic-api/claude-sonnet-5-5",
            "api_provider_key": "sk-replay-test",
            "tools_workspace_root": "C:/workspace",
            "mode": "assist",
        }
    )
    router = AgentKernel(
        config=config, engine=model, mcp_client=tool, context_builder=ContextBuilder(None)
    )
    router.set_harness_snapshot_provider(
        lambda **_kwargs: {
            "tools": {"items": [{"name": "read_file", "display_name": "Read File", "enabled": True}]}
        }
    )
    return router


def _parent_runtime() -> LoopRuntime:
    context = ChatRequestContext(
        request_id="parent-request",
        trace_id="trace",
        session_id="session",
        mode="assist",
        approvals_pre_granted=True,
        agent_id="main@parent-request",
        workspace_root_present=True,
    )
    return LoopRuntime(
        request_id=context.request_id,
        trace_id=context.trace_id,
        session_id=context.session_id,
        request_context=context,
        sub_agent_slot_allocator=SubAgentSlotAllocator(
            max_active_sub_agents=3, max_sub_agents_per_parent=3
        ),
    )


def _replay(
    answers: dict[str, str], *, reads: int, never_done: bool = False
) -> tuple[dict[str, Any], dict[str, Any], _ScriptedModel, ToolExecutionOutcome]:
    model = _ScriptedModel(answers, reads=reads, never_done=never_done)
    tool = _ReadTool()
    outcome = execute_delegate_tool(
        router=_router(model, tool),
        arguments={"tasks": [f"Investigate {task} and report." for task in answers]},
        runtime=_parent_runtime(),
        outcome_type=ToolExecutionOutcome,
        call_id="call-replay",
    )
    payload = json.loads(outcome.output)
    rich = outcome.metadata["subagent_batch_report"]
    return payload, rich, model, outcome


def test_recorded_helper_reaches_the_parent_whole_and_completed() -> None:
    answer = _answer("task-1", RECORDED_ANSWER_CHARS)

    payload, rich, model, _ = _replay({"task-1": answer}, reads=RECORDED_READS)

    result = payload["results"][0]
    assert model.reads_done["task-1"] == RECORDED_READS
    assert payload["status"] == "completed"
    assert result["status"] == "completed"
    # The parent reads the whole answer: before W1 it read the first 2,500 characters, unflagged.
    assert result["answer"] == answer.strip()
    assert len(result["answer"]) > OLD_PARENT_READ_CHARS
    assert "answer_truncated" not in result
    task = rich["tasks"][0]
    assert task["budget"]["max_steps"] == HELPER_LOOP_ITERATIONS
    # The monitor's copy keeps its 4,000-character bound and says it was cut; the parent's copy
    # never enters the report.
    assert len(task["answer"]) <= 4_000
    assert task["answer_truncated"] is True
    assert "parent_answer" not in task


def test_an_answer_larger_than_its_budget_says_partial_cut_and_what_is_left() -> None:
    head = (
        "PARTIAL: covered the router and the scheduler. Not read: sidecar/ai/engines/, "
        "services/backend/.\n"
    )
    answer = _answer("task-1", CLOUD_DELEGATE_ANSWER_CHARS + 6_000, head=head)

    payload, rich, _, outcome = _replay({"task-1": answer}, reads=3)

    result = payload["results"][0]
    assert result["status"] == "partial"
    assert payload["status"] == "partial"
    assert outcome.success is True
    # The cut is said, not silent, and the parent still reads a full budget of the answer.
    assert result["answer_truncated"] is True
    assert len(result["answer"]) <= CLOUD_DELEGATE_ANSWER_CHARS
    assert len(result["answer"]) >= CLOUD_DELEGATE_ANSWER_CHARS - 100
    # What is left is named at the head, where the contract asks for it, so the cut keeps it.
    assert result["answer"].startswith(head.strip().split("\n")[0])
    assert "Not read: sidecar/ai/engines/, services/backend/." in result["answer"]
    assert rich["budget"]["tasks_partial"] == 1


def test_a_helper_that_never_stops_ends_partial_on_its_step_budget() -> None:
    answer = "PARTIAL: read 59 parts of the client. Not read: part_60 onward.\n" + "detail\n" * 50

    payload, rich, model, _ = _replay({"task-1": answer}, reads=0, never_done=True)

    result = payload["results"][0]
    task = rich["tasks"][0]
    assert result["status"] == "partial"
    assert task["budget"]["max_steps"] == HELPER_LOOP_ITERATIONS
    assert task["budget"]["iterations_used"] <= HELPER_LOOP_ITERATIONS
    # The last request offers no tools, so the helper must answer; its answer reaches the parent.
    assert model.requests["task-1"][-1].get("tools") in (None, [])
    assert model.reads_done["task-1"] < HELPER_LOOP_ITERATIONS
    assert result["answer"] == answer.strip()
    assert "Not read: part_60 onward." in result["answer"]


def test_three_over_budget_helpers_stay_inside_the_parent_bound() -> None:
    answers = {
        f"task-{n}": _answer(
            f"task-{n}",
            CLOUD_DELEGATE_ANSWER_CHARS * 3,
            head=f"PARTIAL: task-{n} half done. Not read: module_{n}/.\n",
        )
        for n in (1, 2, 3)
    }

    payload, _, _, outcome = _replay(answers, reads=2)

    assert payload["execution"] == "parallel"
    assert [item["ordinal"] for item in payload["results"]] == [1, 2, 3]
    assert all(item["status"] == "partial" for item in payload["results"])
    assert all(item["answer_truncated"] is True for item in payload["results"])
    for n, item in enumerate(payload["results"], start=1):
        assert f"Not read: module_{n}/." in item["answer"]
    # The context cost the plan's deferred list asked W5 to measure: at most 52,000 characters,
    # about 13,000 tokens at four characters a token, 6.5% of a 200k window.
    assert len(outcome.output) <= output_char_limit(CLOUD_DELEGATE_ANSWER_CHARS) == 52_000
    assert len(outcome.output) // 4 <= 13_000


@pytest.mark.parametrize("chars", [CLOUD_DELEGATE_ANSWER_CHARS - 10, CLOUD_DELEGATE_ANSWER_CHARS])
def test_an_answer_at_its_budget_is_whole_and_unflagged(chars: int) -> None:
    answer = _answer("task-1", chars)

    payload, _, _, _ = _replay({"task-1": answer}, reads=1)

    result = payload["results"][0]
    assert result["status"] == "completed"
    assert result["answer"] == answer.strip()
    assert "answer_truncated" not in result
