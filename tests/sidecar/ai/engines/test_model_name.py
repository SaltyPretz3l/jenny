from __future__ import annotations

import pytest

from sidecar.ai.app_profiles import resolve_profile, resolve_variant
from sidecar.ai.engines.catalog import _parse_vllm_models_payload
from sidecar.ai.engines.model_name import (
    canonical_model_token,
    is_qwen4_model,
    is_qwen38_model,
    uses_qwen38_chat_contract,
)
from sidecar.ai.engines.openai_compatible import OpenAICompatibleEngine


@pytest.mark.parametrize(
    "name",
    [
        "Swift-1.5-Qwen3.8-27B-Q6_K_S",
        "ukisai/Swift-1.5-Qwen3.8-27B-GSQ-RCO-GGUF:IQ3_XXS",
        "swift_1.5_qwen38-27b",
        "some finetune qwen-3.8-27b",
    ],
)
def test_a_qwen38_finetune_takes_the_qwen38_contract_and_sampler(name: str) -> None:
    assert is_qwen38_model(name) is True
    assert uses_qwen38_chat_contract(name) is True
    assert OpenAICompatibleEngine._detect_thinking(name) is True
    profile = resolve_profile(name)
    assert profile is not None
    assert profile.family == "qwen38"
    assert resolve_profile(name, "qwen38") is profile  # an explicit choice is not stale
    assert resolve_variant(profile, name).name == "27b"


@pytest.mark.parametrize(
    "name",
    ["MyQwen3.8-27B", "Qwen3.6-35B-A3B", "swift-1.5-qwen3-8b", "gemma4:26b", ""],
)
def test_a_name_without_the_family_at_a_separator_is_not_qwen38(name: str) -> None:
    assert is_qwen38_model(name) is False
    profile = resolve_profile(name)
    assert profile is None or profile.family != "qwen38"


def test_canonical_model_token_strips_hf_registry_namespace() -> None:
    # The hf.co/<org>/ namespace is dropped; the bare family + tag survive,
    # lowercased — the form the family-prefix allowlists match.
    assert (
        canonical_model_token("hf.co/unsloth/Qwen3.6-35B-A3B-GGUF:UD-IQ4_XS")
        == "qwen3.6-35b-a3b-gguf:ud-iq4_xs"
    )


def test_canonical_model_token_strips_vllm_style_org_prefix() -> None:
    assert canonical_model_token("Qwen/Qwen3.5-9B") == "qwen3.5-9b"


def test_canonical_model_token_passes_through_unnamespaced_tag() -> None:
    assert canonical_model_token("gpt-oss:20b") == "gpt-oss:20b"
    assert canonical_model_token("qwen3.6:35b-a3b") == "qwen3.6:35b-a3b"


def test_canonical_model_token_lowercases_and_strips_whitespace() -> None:
    assert canonical_model_token("  GPT-OSS:20B  ") == "gpt-oss:20b"


def test_canonical_model_token_handles_empty_and_none() -> None:
    assert canonical_model_token("") == ""
    assert canonical_model_token(None) == ""


def test_canonical_model_token_trailing_slash_yields_empty_segment() -> None:
    # A name that is only/ends with a separator has no final family segment.
    assert canonical_model_token("hf.co/org/") == ""
    assert canonical_model_token("/") == ""


@pytest.mark.parametrize(
    "name",
    ["Qwen4-35B-A3B-UD-Q4_K_XL", "hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_XL", "qwen-4-35b"],
)
def test_qwen4_model_detection_and_openai_compatible_fallback_ladder(name: str) -> None:
    assert is_qwen4_model(name) is True
    parsed = _parse_vllm_models_payload({"data": [{"id": name}]}, openai_compatible_controls=True)
    assert parsed is not None
    assert parsed[0]["capabilities"]["thinking"] is True
    assert parsed[0]["capabilities"]["reasoning_efforts"] == ["none", "low", "high", "xhigh"]


@pytest.mark.parametrize("name", ["MyQwen4-35B", "Qwen3.8-27B", "gemma4:26b", ""])
def test_non_qwen4_names_are_not_matched(name: str) -> None:
    assert is_qwen4_model(name) is False
