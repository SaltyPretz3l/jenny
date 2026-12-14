"""Core ChatGPTSubscriptionEngine runtime behavior (authority, model catalog, Astra).

The V5 ResponsesDescriptor layer was retired in Row 235 W3.2 and its live
authority-check and model-catalog overlay behavior was folded directly into
ChatGPTSubscriptionEngine.
"""

from __future__ import annotations

import json

import httpx
import pytest

from sidecar.ai.config import RuntimeConfig
from sidecar.ai.context.token_budget import resolve_effective_context_window
from sidecar.ai.engines.base import ModelModality
from sidecar.ai.engines.chatgpt_subscription import ChatGPTSubscriptionEngine
from sidecar.ai.engines.factory import create_engine
from sidecar.ai.exceptions import GenerationError
from sidecar.runtime.chat_helpers import attach_context_window
from sidecar.runtime.local_engine.snapshot import build_local_runtime_payload

_TOKEN = "subscription-access-token-secret"


def _config() -> RuntimeConfig:
    return RuntimeConfig(engine_type="chatgpt", model="", chatgpt_access_token=_TOKEN)


def test_a_signed_in_start_builds_the_real_engine_without_any_plugin() -> None:
    selected = create_engine(_config())
    try:
        assert selected.engine_type == "chatgpt"
        assert selected.fallback_from is None
        assert isinstance(selected.engine, ChatGPTSubscriptionEngine)
    finally:
        selected.engine.close()


def test_a_missing_token_still_falls_back_to_mock() -> None:
    selected = create_engine(RuntimeConfig(engine_type="chatgpt", model=""))
    assert selected.engine_type == "mock"
    assert selected.fallback_reason == "chatgpt engine unavailable: not signed in"


def test_missing_catalog_entry_for_astra_keeps_budget_and_meter_at_272k() -> None:
    engine = ChatGPTSubscriptionEngine(
        model="gpt-6-astra",
        access_token="fixture-token",
        account_id=None,
        max_reasoning_items=32,
    )
    try:
        usage: dict[str, object] = {}
        attach_context_window(usage, engine)
        assert usage["context_window"] == 272_000
        assert resolve_effective_context_window(engine) == 272_000
    finally:
        engine.close()


@pytest.mark.parametrize(("model", "context_length"), [
    ("gpt-5.3-codex-spark", 128_000),
    ("gpt-6-astra", 272_000),
])
def test_engine_drives_model_context_and_capabilities(
    model: str, context_length: int,
) -> None:
    engine = ChatGPTSubscriptionEngine(
        model=model,
        access_token="test-token",
        account_id=None,
        max_reasoning_items=32,
    )
    try:
        assert engine.get_model_context_length() == context_length
        assert ModelModality.VISION in engine.supported_modalities
        assert engine.capabilities["vision"] is True
        snapshot = build_local_runtime_payload(
            runtime_config=RuntimeConfig(engine_type="chatgpt", model=model), engine=engine,
        )
        assert snapshot["reasoning"] == {
            "support": "supported", "mode": "native", "source": "provider_contract",
        }
        assert engine._service._client.headers["Authorization"] == "Bearer test-token"
        assert "ChatGPT-Account-ID" not in engine._service._client.headers
    finally:
        engine.close()


def test_headers_include_account_id_when_present() -> None:
    engine = ChatGPTSubscriptionEngine(
        model="gpt-5.5",
        access_token="fixture-access-token",
        account_id="fixture-account",
        max_reasoning_items=32,
    )
    try:
        headers = engine._service._client.headers
        assert headers["Authorization"] == "Bearer fixture-access-token"
        assert headers["ChatGPT-Account-ID"] == "fixture-account"
    finally:
        engine.close()


def test_stale_provider_authority_fails_before_transport_use() -> None:
    engine = ChatGPTSubscriptionEngine(
        model="gpt-5.5",
        access_token="test-token",
        account_id=None,
        max_reasoning_items=32,
        authority_check=lambda: False,
    )
    try:
        generator = engine.stream_with_tools(prompt="must-not-send", tools=[])
        with pytest.raises(GenerationError, match="authority is no longer active"):
            next(generator)
    finally:
        engine.close()


@pytest.mark.parametrize("effort", ["low", "medium", "high", "xhigh", "max"])
def test_astra_request_and_sse_tool_result_use_direct_transport(
    monkeypatch: pytest.MonkeyPatch, effort: str,
) -> None:
    requests: list[httpx.Request] = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        events = [
            {"type": "response.output_text.delta", "delta": "Checking"},
            {"type": "response.output_item.done", "item": {
                "type": "function_call", "call_id": "call_astra", "name": "read_file",
                "arguments": '{"path":"README.md"}',
            }},
            {"type": "response.completed", "response": {
                "usage": {"input_tokens": 12, "output_tokens": 7},
            }},
        ]
        body = "".join(f"data: {json.dumps(event)}\r\n\r\n" for event in events)
        return httpx.Response(
            200, headers={"content-type": "text/event-stream"},
            stream=httpx.ByteStream(body.encode("utf-8")),
        )

    engine = ChatGPTSubscriptionEngine(
        model="gpt-6-astra", access_token="test-token",
        account_id=None, max_reasoning_items=32,
    )
    engine._service.close()
    client = httpx.Client(
        base_url="https://chatgpt.com/backend-api/codex", transport=httpx.MockTransport(respond),
    )
    monkeypatch.setattr(engine._service, "_client", client)
    try:
        result = engine.generate_with_tools(prompt="check the readme", tools=[{
            "name": "read_file", "description": "Read a file",
            "parameters": {"type": "object", "properties": {"path": {"type": "string"}}},
        }], reasoning_effort=effort)
        assert len(requests) == 1
        assert str(requests[0].url) == "https://chatgpt.com/backend-api/codex/responses"
        payload = json.loads(requests[0].content)
        assert payload["model"] == "gpt-6-astra"
        assert payload["reasoning"]["effort"] == effort
        assert result.content == "Checking"
        assert result.tool_calls[0].call_id == "call_astra"
        assert result.tool_calls[0].tool_id == "read_file"
        assert result.tool_calls[0].arguments == {"path": "README.md"}
        assert result.usage is not None and result.usage.total_tokens == 19
    finally:
        engine.close()
    assert client.is_closed


def test_host_overlay_drives_context_and_reasoning() -> None:
    row = {
        "id": "gpt-6.1-sol",
        "label": "GPT-6.1 Sol",
        "context_length": 128_000,
        "reasoning_efforts": ["low", "medium"],
        "default_reasoning_effort": "medium",
        "vision": True,
    }
    engine = ChatGPTSubscriptionEngine(
        model="gpt-6.1-sol",
        access_token="fixture-token",
        account_id=None,
        max_reasoning_items=32,
        model_catalog=[row],
    )
    try:
        assert engine.get_model_context_length() == 128_000
        assert engine._resolve_reasoning_effort("high") == "medium"
        assert engine._resolve_reasoning_effort("low") == "low"
        assert engine._resolve_reasoning_effort(None) == "medium"
        engine.set_model_catalog([{**row, "vision": False}])
        assert engine.supported_modalities == {ModelModality.TEXT}
        engine.set_model_catalog([])
        assert engine.get_model_context_length() == 272_000
    finally:
        engine.close()
