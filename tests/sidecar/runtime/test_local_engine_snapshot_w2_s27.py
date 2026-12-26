from __future__ import annotations

from types import SimpleNamespace

import pytest

from sidecar.runtime.local_engine.snapshot import build_local_runtime_payload


def test_failed_ollama_load_does_not_report_named_model_as_loaded() -> None:
    payload = build_local_runtime_payload(
        runtime_config=SimpleNamespace(
            engine_type="ollama",
            model="ornith:9b",
            context_length=None,
            resolved_app_profile_family=None,
        ),
        engine=SimpleNamespace(
            model_name="ornith:9b",
            _ready=False,
            capabilities={"text": True},
            supports_tool_calling=False,
        ),
    )

    assert payload["model"] == {
        "id": "ornith:9b", "loaded": False, "configured": True, "residency": "local",
    }
    assert payload["readiness"] == {
        "status": "idle",
        "ready": False,
        "model_loaded": False,
    }


def _capabilities_payload(*, capabilities: dict[str, bool], sources: dict[str, str]) -> dict:
    return build_local_runtime_payload(
        runtime_config=SimpleNamespace(
            engine_type="vllm",
            model="m",
            context_length=None,
            resolved_app_profile_family=None,
        ),
        engine=SimpleNamespace(
            model_name="m",
            _ready=True,
            capabilities=capabilities,
            _local_runtime_capability_sources=sources,
            supports_tool_calling=False,
        ),
    )["capabilities"]


def test_snapshot_carries_audio_and_video_from_server_props() -> None:
    entries = _capabilities_payload(
        capabilities={"text": True, "vision": True, "audio": True, "video": True},
        sources={"vision": "server_props", "audio": "server_props", "video": "server_props"},
    )

    for key in ("vision", "audio", "video"):
        assert entries[key] == {"available": True, "source": "server_props"}


def test_snapshot_reports_audio_and_video_unsupported_without_props_keys() -> None:
    entries = _capabilities_payload(
        capabilities={"text": True, "vision": False, "audio": False, "video": False},
        sources={"audio": "unsupported", "video": "unsupported"},
    )

    for key in ("audio", "video"):
        assert entries[key] == {"available": False, "source": "unsupported"}


@pytest.mark.parametrize(
    ("served", "native", "configured", "effective"),
    [(131072, None, None, 131072), (131072, 65536, None, 65536), (None, None, 32768, 32768)],
)
def test_snapshot_reports_the_window_the_engine_serves(served, native, configured, effective) -> None:
    payload = build_local_runtime_payload(
        runtime_config=SimpleNamespace(
            engine_type="openai-compatible",
            model="m",
            context_length=configured,
            resolved_app_profile_family=None,
        ),
        engine=SimpleNamespace(
            model_name="m",
            _ready=True,
            capabilities={"text": True},
            supports_tool_calling=False,
            get_model_context_length=lambda: native,
            get_configured_context_length=lambda: served,
        ),
    )

    assert payload["context"]["effective_context_length"] == effective
