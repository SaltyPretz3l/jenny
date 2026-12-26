"""The all-blocked tail of ``canonicalize_tool_call_batch`` sees every rejection family."""

from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.engines.openai_compatible import OpenAICompatibleEngine
from sidecar.ai.error_codes import CMP_AI_GENERATION, CMP_LOOP_INVALID_TOOL_CALL
from sidecar.ai.mcp.models import MCPToolDescriptor
from sidecar.ai.routing import tool_loop_recovery
from sidecar.ai.routing.loop_events import ToolResultEvent
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.tool_call_retry import RETRY_BUDGETS, TRIGGER_MALFORMED_ARGUMENTS
from sidecar.ai.tools.contracts import ToolExecutionFailure
from sidecar.ai.tools.models import GenerationResult, ToolCallRequest
from tests.sidecar.ai.engines import test_vllm_engine as vllm_test
from tests.sidecar.ai.routing.test_tool_loop import _build_router, _StubMCPClient


def _loop() -> SimpleNamespace:
    return SimpleNamespace(
        runtime=SimpleNamespace(turn_call_ids=set()),
        latest_user_content="Write the files.",
        request_id="req_all_blocked",
        session_id="session_all_blocked",
        reflexive_retries_used={},
    )


@pytest.fixture()
def blocked_tail(monkeypatch: pytest.MonkeyPatch) -> list[tuple[Any, ...]]:
    finished: list[tuple[Any, ...]] = []
    monkeypatch.setattr(tool_loop_recovery, "record_failed_tool_calls", lambda *_a, **_k: None)
    monkeypatch.setattr(
        tool_loop_recovery,
        "finish_all_blocked_iteration",
        lambda _loop, blocked, _last: finished.append(tuple(blocked)),
    )
    return finished


def test_alias_conflict_tail_keeps_the_malformed_call_blocked(
    blocked_tail: list[tuple[Any, ...]],
) -> None:
    malformed = ToolCallRequest(
        tool_id="write_file", arguments={}, call_id="call_malformed", malformed_arguments=True
    )
    conflicting = ToolCallRequest(
        tool_id="write_file",
        arguments={"path": "a.txt", "file_path": "b.txt", "content": "x"},
        call_id="call_conflict",
    )
    result = GenerationResult(content="", tool_calls=(malformed, conflicting))

    result, all_blocked = tool_loop_recovery.canonicalize_tool_call_batch(
        _loop(), result, last_error_output=None
    )

    assert all_blocked is True
    assert result.tool_calls == ()
    (blocked,) = blocked_tail
    assert {call.call_id for call in blocked} == {"call_malformed", "call_conflict"}


def test_no_conflict_tail_is_unchanged(blocked_tail: list[tuple[Any, ...]]) -> None:
    malformed = ToolCallRequest(
        tool_id="write_file", arguments={}, call_id="call_malformed", malformed_arguments=True
    )
    result = GenerationResult(content="", tool_calls=(malformed,))

    _result, all_blocked = tool_loop_recovery.canonicalize_tool_call_batch(
        _loop(), result, last_error_output=None
    )

    assert all_blocked is True
    assert [[call.call_id for call in blocked] for blocked in blocked_tail] == [
        ["call_malformed"]
    ]


# ---------------------------------------------------------------------------
# A clean terminal over unparseable arguments on an OpenAI-style engine
# (2026-12-21, sess_1797874812840_be5fff6e54b8): one bad call ended a 28-step
# helper run. Real engine, real router; only the HTTP stream is scripted.
# ---------------------------------------------------------------------------


def _call_stream(arguments: str) -> list[str]:
    function = {"name": "read_file", "arguments": arguments}
    call = {"index": 0, "id": "call-1", "type": "function", "function": function}
    terminal = {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]}
    return [
        vllm_test._sse_chunk({"tool_calls": [call]}),
        "data: " + json.dumps(terminal),
        "data: [DONE]",
    ]


_BAD_CALL = _call_stream('{"path": "a.txt" oops}')
_GOOD_CALL = _call_stream('{"path": "a.txt"}')
_ANSWER = [vllm_test._sse_chunk({"content": "Here is the file."}), "data: [DONE]"]


class _Turn:
    """One streamed turn on a llama-server style engine over scripted responses."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch, streams: list[list[str]]) -> None:
        self.payloads: list[dict[str, Any]] = []
        self.events: list[object] = []
        remaining = iter(streams)

        def respond(_path: str, *, json: Any = None, timeout: Any = None) -> Any:
            self.payloads.append(json)
            return vllm_test._FakeSSEStream(next(remaining))

        vllm_test._patch_models_probe(
            monkeypatch, lambda *_a, **_kw: vllm_test._make_models_response("muse-glimmer")
        )
        vllm_test._patch_stream_response(monkeypatch, respond)
        self.engine = OpenAICompatibleEngine(host="http://localhost:8080")
        self.engine.load_model("muse-glimmer")
        self.mcp = _StubMCPClient(
            (
                MCPToolDescriptor(
                    name="read_file",
                    description="Read a file",
                    input_schema={"type": "object"},
                    side_effecting=False,
                    server_name="tools",
                ),
            )
        )

    def run(self) -> Any:
        router = _build_router(
            engine=self.engine, mcp_client=self.mcp, engine_type="openai-compatible"
        )
        try:
            return router.build_chat_decision(
                request_id="req_bad_json",
                messages=[{"role": "user", "content": "Read a.txt."}],
                latest_user_content="Read a.txt.",
                mode="assist",
                approvals_pre_granted=True,
                runtime=LoopRuntime(
                    emit=self.events.append,
                    request_id="req_bad_json",
                    max_iterations=10,
                    streaming=True,
                ),
            )
        finally:
            self.engine.close()

    def rejected(self) -> list[ToolResultEvent]:
        return [
            event
            for event in self.events
            if isinstance(event, ToolResultEvent)
            and event.error_code == CMP_LOOP_INVALID_TOOL_CALL
        ]


def test_unparseable_streamed_call_is_reported_to_the_model_which_tries_again(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    turn = _Turn(monkeypatch, [_BAD_CALL, _GOOD_CALL, _ANSWER])

    decision = turn.run()

    assert decision.response_text == "Here is the file."
    assert turn.mcp.executions == [("read_file", {"path": "a.txt"})]
    assert len(turn.rejected()) == 1
    second_request = json.dumps(turn.payloads[1]["messages"])
    assert "its arguments were not valid JSON" in second_request
    assert "oops" not in second_request, "the unreadable text is not replayed"


def test_unparseable_streamed_calls_end_the_turn_once_the_budget_is_spent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    budget = RETRY_BUDGETS[TRIGGER_MALFORMED_ARGUMENTS]
    # A good call in between does not refill the per-turn budget.
    turn = _Turn(monkeypatch, [_BAD_CALL, _GOOD_CALL, *[_BAD_CALL] * budget, _ANSWER])

    with pytest.raises(ToolExecutionFailure) as failure:
        turn.run()

    assert CMP_AI_GENERATION in str(failure.value)
    assert "OpenAI-compatible server returned malformed tool-call arguments" in str(failure.value)
    assert len(turn.payloads) == budget + 2
    assert len(turn.rejected()) == budget
    assert turn.mcp.executions == [("read_file", {"path": "a.txt"})]
