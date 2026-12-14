"""Non-streaming completion and payload mixin split from ``vllm_engine_generation`` (row 105)."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from sidecar.ai.engines import vllm_engine_completion, vllm_engine_generation
from sidecar.ai.engines.openai_compatible import OpenAICompatibleEngine
from sidecar.ai.engines.vllm_engine import VLLMEngine
from sidecar.ai.engines.vllm_engine_telemetry import _VLLMTelemetryMixin
from sidecar.runtime.turn_diagnostics import TurnDiagnosticsStore
from tests.sidecar.ai.engines import test_vllm_engine as vllm_test


class _Rejection(Exception):
    def __init__(self, status_code: int, body: str) -> None:
        super().__init__(body)
        self.status_code = status_code
        self.body = body


def test_completion_mixin_sits_between_streaming_and_telemetry() -> None:
    mro = VLLMEngine.__mro__

    assert (
        mro.index(vllm_engine_generation._VLLMGenerationMixin)
        < mro.index(vllm_engine_completion._VLLMCompletionMixin)
        < mro.index(_VLLMTelemetryMixin)
    )
    for name in ("generate", "generate_with_tools", "_build_payload", "_json_response_format"):
        assert name in vllm_engine_completion._VLLMCompletionMixin.__dict__
    for name in ("stream", "stream_with_tools", "_build_tool_stream_payload"):
        assert name in vllm_engine_generation._VLLMGenerationMixin.__dict__


def test_response_format_rejection_needs_a_capability_400() -> None:
    reject = vllm_engine_completion._is_response_format_rejection

    assert reject(_Rejection(400, "response_format_not_supported"))
    assert reject(_Rejection(400, "response_format is not supported"))
    assert not reject(_Rejection(400, "bad schema for response_format"))
    assert not reject(_Rejection(500, "response_format_not_supported"))


def test_plain_vllm_keeps_json_object_mode_and_its_own_output_ceiling() -> None:
    engine = VLLMEngine(host="http://127.0.0.1:9")

    assert engine._json_response_format(SimpleNamespace(json_schema={"title": "T"})) == {
        "type": "json_object"
    }
    assert engine._fit_output_to_window({"max_tokens": 12}) == 12


def test_vllm_telemetry_records_provider_reasoning_effort_from_payload() -> None:
    store = TurnDiagnosticsStore()
    store.begin_turn(request_id="req-effort", session_id="sess-effort", mode="assist")
    engine = OpenAICompatibleEngine(host="http://127.0.0.1:9")
    engine.model_name = "qwen4-35b-a3b"
    engine._ready = True
    engine._thinking = True
    engine.begin_request_context(request_id="req-effort", diagnostics_store=store)
    try:
        engine._record_provider_request(
            think_enabled=True,
            num_predict=4096,
            temperature=0.6,
            message_count=2,
            tool_count=1,
            tool_capable=True,
            provider_sampler={"reasoning_effort": "medium", "temperature": 0.6},
        )
        snap = store.snapshot()
        assert snap is not None
        assert snap["provider_reasoning_effort"] == "medium"

        engine._record_provider_request(
            think_enabled=False,
            num_predict=1024,
            temperature=0.6,
            message_count=2,
            tool_count=0,
            tool_capable=False,
            provider_sampler={"chat_template_kwargs": {"enable_thinking": False}},
        )
        snap_off = store.snapshot()
        assert snap_off is not None
        assert snap_off["provider_reasoning_effort"] == "none"

        engine._record_provider_request(
            think_enabled=True,
            num_predict=4096,
            temperature=0.6,
            message_count=2,
            tool_count=0,
            tool_capable=False,
            provider_sampler={"temperature": 0.6},
        )
        snap_auto = store.snapshot()
        assert snap_auto is not None
        assert snap_auto["provider_reasoning_effort"] == "automatic"
    finally:
        engine.clear_request_context()
        engine.close()


def test_tool_stream_preserves_literal_think_tags_when_native_reasoning_seen(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = vllm_test._make_streaming_engine(monkeypatch, model="Qwen/Qwen3-30B-A3B")
    engine._thinking = True
    engine.begin_request_context(request_id="req-native-think-code")
    try:
        vllm_test._patch_stream_response(
            monkeypatch,
            vllm_test._FakeSSEStream(
                [
                    vllm_test._sse_chunk({"reasoning_content": "Inspecting line 22."}),
                    vllm_test._sse_chunk({"content": "Regex: /"}),
                    vllm_test._sse_chunk({"content": "<think>"}),
                    vllm_test._sse_chunk({"content": "[\\s\\S]*?"}),
                    vllm_test._sse_chunk({"content": "</think>"}),
                    vllm_test._sse_chunk({"content": "/gi"}),
                    "data: [DONE]",
                ]
            ),
        )
        chunks, result = vllm_test._drain_stream(
            engine.stream_with_tools(prompt="quote line 22", tools=[])
        )
        assert [c.text for c in chunks if c.kind == "thinking"] == ["Inspecting line 22."]
        assert result.content == "Regex: /<think>[\\s\\S]*?</think>/gi"
    finally:
        engine.clear_request_context()
        engine.close()


def test_stream_and_completion_preserve_literal_think_tags_with_native_reasoning(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = vllm_test._make_streaming_engine(monkeypatch, model="Qwen/Qwen3-30B-A3B")
    engine._thinking = True
    engine.begin_request_context(request_id="req-native-think-plain")
    try:
        vllm_test._patch_stream_response(
            monkeypatch,
            vllm_test._FakeSSEStream(
                [
                    vllm_test._sse_chunk({"reasoning_content": "Checking regex."}),
                    vllm_test._sse_chunk({"content": "<think>"}),
                    vllm_test._sse_chunk({"content": " and "}),
                    vllm_test._sse_chunk({"content": "</think>"}),
                    "data: [DONE]",
                ]
            ),
        )
        events = list(engine.stream(prompt="quote tags"))
        content = "".join(e.text for e in events if getattr(e, "kind", None) == "content")
        assert content == "<think> and </think>"

        monkeypatch.setattr(
            engine._service,
            "post_json",
            lambda *_args, **_kwargs: {
                "choices": [
                    {
                        "finish_reason": "stop",
                        "message": {
                            "reasoning_content": "Checked file.",
                            "content": "Pattern: `/<think>[\\s\\S]*?<\\/think>/gi`",
                        },
                    }
                ]
            },
        )
        res = engine.generate_with_tools(prompt="quote tags", tools=[])
        assert res.thinking_text == "Checked file."
        assert res.content == "Pattern: `/<think>[\\s\\S]*?<\\/think>/gi`"
    finally:
        engine.clear_request_context()
        engine.close()


def test_tool_stream_preserves_chunked_code_tags_even_without_native_reasoning(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = vllm_test._make_streaming_engine(monkeypatch, model="Qwen/Qwen3-30B-A3B")
    engine.begin_request_context(request_id="req-chunked-code-tags")
    try:
        vllm_test._patch_stream_response(
            monkeypatch,
            vllm_test._FakeSSEStream(
                [
                    vllm_test._sse_chunk({"content": "Inline `"}),
                    vllm_test._sse_chunk({"content": "<think>"}),
                    vllm_test._sse_chunk({"content": "` and:\n```js\nconst RE = /"}),
                    vllm_test._sse_chunk({"content": "<think>"}),
                    vllm_test._sse_chunk({"content": "[\\s\\S]*?"}),
                    vllm_test._sse_chunk({"content": "</think>"}),
                    vllm_test._sse_chunk({"content": "/gi;\n```\n"}),
                    "data: [DONE]",
                ]
            ),
        )
        _chunks, result = vllm_test._drain_stream(
            engine.stream_with_tools(prompt="quote line 22", tools=[])
        )
        assert result.content == (
            "Inline `<think>` and:\n```js\nconst RE = /<think>[\\s\\S]*?</think>/gi;\n```"
        )
    finally:
        engine.clear_request_context()
        engine.close()
