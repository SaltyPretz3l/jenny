"""Regression tests for single ProviderHttpService construction (Drift Bug #5b)."""

from __future__ import annotations

from typing import Any

import pytest

from sidecar.ai.engines import chatgpt_subscription, vllm_engine
from sidecar.ai.engines.api_provider_chat import ApiProviderChatEngine
from sidecar.ai.engines.api_provider_responses import ApiProviderResponsesEngine
from sidecar.ai.engines.provider_http import ProviderHttpService


def _limits() -> dict[str, Any]:
    return {
        "context_length": 128_000,
        "max_output_tokens": 8_192,
        "tools": True,
        "vision": False,
        "reasoning": True,
        "sources": {
            key: "preset"
            for key in ("context_length", "max_output_tokens", "tools", "vision", "reasoning")
        },
    }


def _track_service(
    monkeypatch: pytest.MonkeyPatch,
    module: Any,
) -> tuple[list[dict[str, Any]], list[str]]:
    created: list[dict[str, Any]] = []
    closed: list[str] = []

    class TrackingService(ProviderHttpService):
        def __init__(self, **kwargs: Any) -> None:
            created.append(dict(kwargs))
            super().__init__(**kwargs)

        def close(self) -> None:
            closed.append(self._provider)
            super().close()

    monkeypatch.setattr(module, "ProviderHttpService", TrackingService)
    return created, closed


def test_api_provider_chat_constructs_service_once_with_verbatim_endpoint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    created, closed = _track_service(monkeypatch, vllm_engine)
    endpoint = "https://generativelanguage.googleapis.com/v1beta/openai"
    engine = ApiProviderChatEngine(
        descriptor={
            "descriptor_schema_version": 6,
            "provider_id": "google-gemini",
            "label": "Gemini",
            "endpoint": endpoint,
            "transport": "openai_chat_completions_v1",
            "auth_profile": "api_key_bearer",
            "token_limit_field": "max_tokens",
        },
        api_key="sk-test-key",
        limits=_limits(),
        resolve_local=lambda _host, _port: False,
    )
    try:
        assert len(created) == 1
        assert closed == []
        assert created[0]["base_url"] == endpoint
        assert created[0]["provider"] == "api-provider"
        assert engine._base_url == endpoint
    finally:
        engine.close()
    assert closed == ["api-provider"]


def test_api_provider_responses_constructs_service_once_with_provider_label(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    created, closed = _track_service(monkeypatch, chatgpt_subscription)
    endpoint = "https://api.openai.com/v1"
    engine = ApiProviderResponsesEngine(
        descriptor={
            "descriptor_schema_version": 6,
            "provider_id": "openai-api",
            "label": "OpenAI",
            "endpoint": endpoint,
            "transport": "openai_responses_v1",
            "auth_profile": "api_key_bearer",
            "token_limit_field": "max_completion_tokens",
        },
        api_key="sk-test-key",
        limits=_limits(),
        resolve_local=lambda _host, _port: False,
    )
    try:
        assert len(created) == 1
        assert closed == []
        assert created[0]["base_url"] == endpoint
        assert created[0]["provider"] == "api-provider"
    finally:
        engine.close()
    assert closed == ["api-provider"]
