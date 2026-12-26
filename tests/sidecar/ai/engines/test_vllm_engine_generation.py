from __future__ import annotations

import contextlib
import json
import logging
import subprocess
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock

import pytest

from sidecar.ai.engines.engine_events import (
    ENGINE_EVENT_TOOL_CALL_DELTA,
    EngineEvent,
    stream_item_to_engine_event,
)
from sidecar.ai.engines.openai_compatible import OpenAICompatibleEngine
from sidecar.ai.engines.vllm_engine import VLLMEngine
from sidecar.ai.routing.engine_messages import engine_messages
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.preview_vision import prepare_preview_messages
from sidecar.ai.routing.provider_stream_normalizer import (
    FINISH_REASON_INCOMPLETE,
    FINISH_REASON_PROVIDER_ERROR,
)
from sidecar.ai.routing.router import ToolExecutionOutcome
from sidecar.ai.routing.tool_execution_results import tool_result_message
from sidecar.ai.tools.models import (
    STREAMING_EVENT_KIND_TOOL_ARGUMENTS_PROGRESS,
    StreamingEvent,
    ToolCallRequest,
)
from tests.sidecar.ai.engines import test_vllm_engine as vllm_test


@pytest.fixture(autouse=True)
def _release_engines(monkeypatch: pytest.MonkeyPatch):
    """Close every engine this module builds and drop its request binding.

    Each engine owns an httpx.Client with keep-alive sockets that only
    VLLMEngine.close() releases, and begin_request_context stores its binding in
    a module-level ContextVar that otherwise outlives the test that set it.
    Engines are built inline and through _make_streaming_engine, so track them at
    __init__ -- OpenAICompatibleEngine subclasses VLLMEngine, so the base
    constructor catches both.
    """
    built: list[VLLMEngine] = []
    original_init = VLLMEngine.__init__

    def _tracking_init(self, *args: Any, **kwargs: Any) -> None:
        original_init(self, *args, **kwargs)
        built.append(self)

    monkeypatch.setattr(VLLMEngine, "__init__", _tracking_init)
    yield
    for engine in built:
        with contextlib.suppress(Exception):
            engine.clear_request_context()
        with contextlib.suppress(Exception):
            engine.close()


def test_tool_stream_parses_reasoning_split_across_sse_chunks(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = vllm_test._make_streaming_engine(
        monkeypatch,
        model="google/gemma-4-e4b-it",
    )
    engine.begin_request_context(
        request_id="req-tool-reasoning-parser",
        app_profile_behavior={
            "reasoning_parser_start": "<|channel>thought",
            "reasoning_parser_end": "<channel|>",
        },
    )
    vllm_test._patch_stream_response(
        monkeypatch,
        vllm_test._FakeSSEStream(
            [
                vllm_test._sse_chunk(
                    {"content": "<|channel>thoughtsecret "}
                ),
                vllm_test._sse_chunk(
                    {"content": "continuation<channel|>visible"}
                ),
                "data: [DONE]",
            ]
        ),
    )

    chunks, result = vllm_test._drain_stream(
        engine.stream_with_tools(prompt="think", tools=[])
    )

    assert [event.text for event in chunks if event.kind == "thinking"] == [
        "secret ",
        "continuation",
    ]
    assert [event.text for event in chunks if event.kind == "content"] == ["visible"]
    assert result.content == "visible"
    assert result.thinking_text == "secret continuation"


def test_tool_stream_accepts_data_lines_without_a_space(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # JB-269: llama-server and other OpenAI-compatible servers may send data:{...}.
    engine = vllm_test._make_streaming_engine(monkeypatch)
    vllm_test._patch_stream_response(
        monkeypatch,
        vllm_test._FakeSSEStream(
            [
                vllm_test._sse_chunk({"content": "visible"}).replace("data: ", "data:", 1),
                "data:[DONE]",
            ]
        ),
    )

    chunks, result = vllm_test._drain_stream(engine.stream_with_tools(prompt="hi", tools=[]))

    assert [event.text for event in chunks if event.kind == "content"] == ["visible"]
    assert result.content == "visible"


def test_stream_logs_suppressed_provider_reasoning_once(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    model = "meta-llama/Llama-3.1-8B"
    engine = vllm_test._make_streaming_engine(monkeypatch, model=model)
    engine.begin_request_context(
        request_id="req-suppressed-provider-reasoning",
        app_profile_behavior={},
    )
    reasoning_deltas = ["first thought", "second thought", "third thought"]
    vllm_test._patch_stream_response(
        monkeypatch,
        vllm_test._FakeSSEStream(
            [
                *[
                    vllm_test._sse_chunk({"reasoning_content": text})
                    for text in reasoning_deltas
                ],
                "data: [DONE]",
            ]
        ),
    )

    with caplog.at_level(logging.WARNING):
        chunks = list(engine.stream(prompt="think"))

    warnings = [
        record
        for record in caplog.records
        if record.getMessage()
        == "Dropping vLLM provider reasoning: reasoning output is disabled for this model."
    ]
    assert not [event for event in chunks if event.kind == "thinking"]
    assert len(warnings) == 1
    assert warnings[0].model == model
    assert warnings[0].engine == "vLLM"
    assert warnings[0].chars == len(reasoning_deltas[0])


def test_stream_does_not_log_enabled_provider_reasoning(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    engine = vllm_test._make_streaming_engine(
        monkeypatch,
        model="meta-llama/Llama-3.1-8B",
    )
    engine.begin_request_context(
        request_id="req-enabled-provider-reasoning",
        app_profile_behavior={
            "reasoning_parser_start": "<think>",
            "reasoning_parser_end": "</think>",
        },
    )
    reasoning_deltas = ["first thought", "second thought", "third thought"]
    vllm_test._patch_stream_response(
        monkeypatch,
        vllm_test._FakeSSEStream(
            [
                *[
                    vllm_test._sse_chunk({"reasoning_content": text})
                    for text in reasoning_deltas
                ],
                "data: [DONE]",
            ]
        ),
    )

    with caplog.at_level(logging.WARNING):
        chunks = list(engine.stream(prompt="think"))

    assert [event.text for event in chunks if event.kind == "thinking"] == reasoning_deltas
    assert not [
        record
        for record in caplog.records
        if "provider reasoning: reasoning output is disabled" in record.getMessage()
    ]


def test_tool_stream_yields_liveness_while_tool_arguments_stream(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Owner session 2026-09-19: a local model streamed a 7k-token create_artifact
    # call at ~58 tok/s and the router's inactivity watchdog killed the turn as
    # "engine stalled" because argument deltas never reached it.
    engine = vllm_test._make_streaming_engine(monkeypatch)
    fragments = ['{"title": "Badge', ' spec", "content": "# Ba', 'dge"}']

    def _tool_delta(index: int, fragment: str) -> str:
        call: dict[str, Any] = {"index": 0, "function": {"arguments": fragment}}
        if index == 0:
            call.update(id="call-1", type="function")
            call["function"]["name"] = "create_artifact"
        return vllm_test._sse_chunk({"tool_calls": [call]})

    vllm_test._patch_stream_response(
        monkeypatch,
        vllm_test._FakeSSEStream(
            [
                *(_tool_delta(index, fragment) for index, fragment in enumerate(fragments)),
                "data: "
                + json.dumps({"choices": [{"delta": {}, "finish_reason": "tool_calls"}]}),
                "data: [DONE]",
            ]
        ),
    )

    chunks, result = vllm_test._drain_stream(
        engine.stream_with_tools(prompt="write it", tools=[])
    )

    # Gate B1 F19: each fragment is a typed tool_call_delta (call id, tool
    # name, fragment), which both keeps the watchdog fed and lets the router
    # emit tool_input_delta so the timeline can say which call is being
    # written, instead of a payload-less liveness marker.
    deltas = [
        chunk
        for chunk in chunks
        if isinstance(chunk, EngineEvent) and chunk.kind == ENGINE_EVENT_TOOL_CALL_DELTA
    ]
    assert [chunk.arguments_delta for chunk in deltas] == fragments
    assert {chunk.tool_name for chunk in deltas} == {"create_artifact"}
    assert not [
        chunk
        for chunk in chunks
        if isinstance(chunk, StreamingEvent)
        and chunk.kind in ("content", STREAMING_EVENT_KIND_TOOL_ARGUMENTS_PROGRESS)
    ]
    assert [(call.tool_id, call.arguments) for call in result.tool_calls] == [
        ("create_artifact", {"title": "Badge spec", "content": "# Badge"})
    ]
    assert {chunk.tool_call_id for chunk in deltas} == {result.tool_calls[0].call_id}
    assert stream_item_to_engine_event(deltas[0]) is deltas[0]


@pytest.mark.parametrize(
    ("lines", "expected_finish_reason"),
    [
        (
            [vllm_test._sse_chunk({"content": "partial"})],
            FINISH_REASON_INCOMPLETE,
        ),
        (
            [
                vllm_test._sse_chunk({"content": "start"}),
                'data: {"object":"error","message":"engine died"}',
                vllm_test._sse_chunk({"content": "never read"}),
                "data: [DONE]",
            ],
            FINISH_REASON_PROVIDER_ERROR,
        ),
        (
            [
                "data: "
                + json.dumps(
                    {
                        "choices": [
                            {"delta": {"content": "clipped"}, "finish_reason": "length"}
                        ]
                    }
                )
            ],
            "length",
        ),
    ],
)
def test_tool_stream_propagates_terminal_classification(
    monkeypatch: pytest.MonkeyPatch,
    lines: list[str],
    expected_finish_reason: str,
) -> None:
    engine = vllm_test._make_streaming_engine(monkeypatch)
    vllm_test._patch_stream_response(
        monkeypatch,
        vllm_test._FakeSSEStream(lines),
    )

    chunks, result = vllm_test._drain_stream(
        engine.stream_with_tools(prompt="hi", tools=[])
    )

    assert chunks[-1] == StreamingEvent(kind="done", finish_reason=expected_finish_reason)
    assert result.finish_reason == expected_finish_reason
    if expected_finish_reason == FINISH_REASON_PROVIDER_ERROR:
        assert result.content == "start"


@pytest.mark.parametrize("provider_finish_reason", ["length", "max_tokens"])
def test_generate_with_tools_propagates_length_finish_reason(
    monkeypatch: pytest.MonkeyPatch,
    provider_finish_reason: str,
) -> None:
    engine = vllm_test._make_streaming_engine(monkeypatch)
    monkeypatch.setattr(
        engine._service,
        "post_json",
        lambda *_args, **_kwargs: {
            "choices": [
                {
                    "finish_reason": provider_finish_reason,
                    "message": {"content": "partial"},
                }
            ]
        },
    )

    result = engine.generate_with_tools(prompt="hi", tools=[])

    assert result.content == "partial"
    assert result.finish_reason == "length"


def test_repetition_penalty_uses_provider_specific_payload_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    model = "meta-llama/Llama-3.1-8B"
    vllm_test._patch_models_probe(
        monkeypatch,
        lambda *_args, **_kwargs: vllm_test._make_models_response(model),
    )
    engines = [
        (VLLMEngine(host="http://localhost:8000"), "repetition_penalty"),
        (OpenAICompatibleEngine(host="http://localhost:8033"), "repeat_penalty"),
    ]
    captured_payloads: list[dict[str, Any]] = []
    for index, (engine, _expected_key) in enumerate(engines):
        engine.load_model(model)
        engine.begin_request_context(
            request_id=f"req-repeat-penalty-{index}",
            app_profile_behavior={"repeat_penalty": 1.15},
        )
        post_json = Mock(
            return_value={
                "choices": [{"finish_reason": "stop", "message": {"content": "ok"}}]
            }
        )
        monkeypatch.setattr(engine._service, "post_json", post_json)
        engine.generate_with_tools(prompt="hi", tools=[])
        captured_payloads.append(post_json.call_args.args[1])

    vllm_payload, openai_compatible_payload = captured_payloads
    assert vllm_payload["repetition_penalty"] == 1.15
    assert "repeat_penalty" not in vllm_payload
    assert openai_compatible_payload["repeat_penalty"] == 1.15
    assert "repetition_penalty" not in openai_compatible_payload


@pytest.fixture(scope="module")
def invalid_image_dimensions_result() -> dict[str, Any]:
    script = """
const {fixture} = require('./tests/helpers/image-generate-fixture');
const cleanup = [];
(async () => {
  try {
    const f = fixture({after: fn => cleanup.push(fn)});
    const result = await f.tool.execute({prompt:'a fox',width:1024,height:1472},f.context);
    if (f.calls.some(([name]) => name === 'suspend')) throw new Error('Unexpected GPU admission');
    process.stdout.write(JSON.stringify(result));
  } finally { for (const fn of cleanup.reverse()) await fn(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
"""
    result = subprocess.run(
        ["node", "-e", script], cwd=Path(__file__).resolve().parents[4],
        check=True, capture_output=True, text=True, encoding="utf-8", timeout=15,
    )
    return json.loads(result.stdout)


@pytest.mark.parametrize("streaming", [False, True])
def test_native_llama_server_payload_keeps_invalid_image_dimensions_as_matching_tool_result(
    monkeypatch: pytest.MonkeyPatch, streaming: bool, invalid_image_dimensions_result: dict[str, Any],
) -> None:
    model = "local-chat-model"
    vllm_test._patch_models_probe(
        monkeypatch, lambda *_args, **_kwargs: vllm_test._make_models_response(model),
    )
    engine = OpenAICompatibleEngine(host="http://127.0.0.1:8033")
    engine.load_model(model)
    call = ToolCallRequest(
        tool_id="image_generate", call_id="image_bad_size",
        arguments={"prompt": "a fox", "width": 1024, "height": 1472},
    )
    actual = invalid_image_dimensions_result
    repair = actual["metadata"]["remediation"]
    result = tool_result_message(
        call,
        ToolExecutionOutcome(
            tool_name="image_generate", call_id=call.call_id, success=False,
            output=actual["content"],
            error_code=actual["errorCode"],
            metadata=actual["metadata"],
        ),
        config=SimpleNamespace(tool_result_envelope_enabled=True),
    )
    history = [
        {"role": "user", "content": "Draw a fox."},
        {"role": "assistant", "content": "", "tool_calls": [{"id": call.call_id, "name": call.tool_id, "arguments": call.arguments}]},
        result,
    ]
    messages, _ = prepare_preview_messages(
        SimpleNamespace(_engine=engine), LoopRuntime(),
        engine_messages(history, primary_system_text="sys"),
        system="sys", tools=[], max_tokens=128, anchor_text="Draw a fox.",
    )
    if streaming:
        captured = Mock(return_value=vllm_test._FakeSSEStream([
            vllm_test._sse_chunk({"content": "I will use the supported portrait size."}),
            "data: [DONE]",
        ]))
        vllm_test._patch_stream_response(monkeypatch, captured)
        vllm_test._drain_stream(engine.stream_with_tools(prompt="Draw a fox.", system="sys", messages=messages, tools=[]))
        payload = captured.call_args.kwargs["json"]
    else:
        captured = Mock(return_value={"choices": [{"finish_reason": "stop", "message": {"content": "I will use the supported portrait size."}}]})
        monkeypatch.setattr(engine._service, "post_json", captured)
        engine.generate_with_tools(prompt="Draw a fox.", system="sys", messages=messages, tools=[])
        payload = captured.call_args.args[1]
    assert [row["role"] for row in payload["messages"]] == ["system", "user", "assistant", "tool"]
    assert payload["messages"][-2]["tool_calls"][0]["id"] == call.call_id
    tool_row = payload["messages"][-1]
    assert tool_row["tool_call_id"] == call.call_id
    assert tool_row["content"] == result["content"]
    assert "outcome: error" in tool_row["content"]
    assert "error_class: bad_arguments" in tool_row["content"]
    assert "fix: " + repair in tool_row["content"]
    assert "primary image is already shown" not in tool_row["content"]


def _terminal_gap_records(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    return [
        record
        for record in caplog.records
        if getattr(record, "event", "") == "ai.engines.vllm.stream_incomplete"
    ]


def test_tool_stream_logs_the_terminal_gap_with_the_provider_error_text(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    engine = vllm_test._make_streaming_engine(monkeypatch)
    vllm_test._patch_stream_response(
        monkeypatch,
        vllm_test._FakeSSEStream(
            [
                vllm_test._sse_chunk({"content": "start"}),
                'data: {"object":"error","message":"engine died"}',
                "data: [DONE]",
            ]
        ),
    )

    with caplog.at_level(logging.WARNING):
        _chunks, result = vllm_test._drain_stream(
            engine.stream_with_tools(prompt="hi", tools=[])
        )

    assert result.finish_reason == FINISH_REASON_PROVIDER_ERROR
    # Same actionable event as stream(): the provider's own words ride record.data.
    gaps = _terminal_gap_records(caplog)
    assert len(gaps) == 1
    assert gaps[0].data["finish_reason"] == FINISH_REASON_PROVIDER_ERROR
    assert gaps[0].data["inband_error"] == "engine died"


def test_tool_stream_logs_the_terminal_gap_when_the_stream_ends_early(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    engine = vllm_test._make_streaming_engine(monkeypatch)
    vllm_test._patch_stream_response(
        monkeypatch,
        vllm_test._FakeSSEStream([vllm_test._sse_chunk({"content": "partial"})]),
    )

    with caplog.at_level(logging.WARNING):
        _chunks, result = vllm_test._drain_stream(
            engine.stream_with_tools(prompt="hi", tools=[])
        )

    assert result.finish_reason == FINISH_REASON_INCOMPLETE
    assert [record.data["inband_error"] for record in _terminal_gap_records(caplog)] == [""]


def test_stream_terminal_gap_log_carries_last_chunk_age_and_truncated_call(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    # TR-016: a socket EOF mid edit_file must say how far the stream got and which
    # call was cut. Counts and names only, never message text. ms_since_last_chunk and
    # bytes_read need reader state the engine does not surface, so they are not asserted.
    engine = vllm_test._make_streaming_engine(monkeypatch)
    cut_call = {
        "tool_calls": [
            {
                "index": 0,
                "id": "call_cut",
                "type": "function",
                "function": {"name": "edit_file", "arguments": '{"path": "a.txt", "new_st'},
            }
        ]
    }
    vllm_test._patch_stream_response(
        monkeypatch,
        vllm_test._FakeSSEStream(
            [f"data: {json.dumps({'choices': [{'delta': cut_call}]})}"]
        ),
    )

    with caplog.at_level(logging.WARNING):
        _chunks, result = vllm_test._drain_stream(
            engine.stream_with_tools(prompt="hi", tools=[])
        )

    assert result.finish_reason == FINISH_REASON_INCOMPLETE
    (gap,) = _terminal_gap_records(caplog)
    assert gap.data["chunk_count"] == 1
    assert gap.data["tool_args_streaming"] is True
    assert gap.data["truncated_call_names"] == ["edit_file"]
    assert isinstance(gap.data["elapsed_ms"], int)
    assert gap.data["elapsed_ms"] >= 0
    assert "new_st" not in json.dumps(gap.data)
    assert gap.data["finish_reason"] == FINISH_REASON_INCOMPLETE


def test_jb075_stream_sanitizes_parsed_content_once_preserving_inline_code(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = vllm_test._make_streaming_engine(monkeypatch)
    vllm_test._patch_stream_response(
        monkeypatch,
        vllm_test._FakeSSEStream(
            [
                vllm_test._sse_chunk({"content": "Use `"}),
                vllm_test._sse_chunk({"content": "<think>"}),
                vllm_test._sse_chunk({"content": "` tag."}),
                "data: [DONE]",
            ]
        ),
    )
    events = list(engine.stream(prompt="explain", reasoning_effort=None))
    visible = "".join(e.text for e in events if getattr(e, "kind", None) == "content")
    assert visible == "Use `<think>` tag."


def test_jb076_non_object_sse_frame_and_null_delta_are_skipped(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = vllm_test._make_streaming_engine(monkeypatch)
    vllm_test._patch_stream_response(
        monkeypatch,
        vllm_test._FakeSSEStream(
            [
                "data: [1, 2, 3]",
                "data: null",
                'data: {"choices": [{"delta": null}]}',
                vllm_test._sse_chunk({"content": "still works"}),
                "data: [DONE]",
            ]
        ),
    )
    events = list(engine.stream(prompt="hi", reasoning_effort=None))
    visible = "".join(e.text for e in events if getattr(e, "kind", None) == "content")
    assert visible == "still works"
