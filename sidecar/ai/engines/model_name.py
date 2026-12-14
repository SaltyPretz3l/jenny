"""Shared model-id canonicalization for engine capability detectors.

Registry-pulled tags carry a namespace prefix — ``hf.co/unsloth/Qwen3.6-...``
from an Ollama HuggingFace pull, or ``Qwen/Qwen3.5-9B`` from a vLLM/OpenAI model
id. The family-name detectors (vision / thinking / tool-calling / FIM) match the
bare model family, which is always the final path segment. Centralizing the
strip here gives every detector one canonicalizer.
"""

from __future__ import annotations

import re
from typing import Any

VISION_MODEL_PREFIXES = (
    "llava",
    "bakllava",
    "moondream",
    "minicpm-v",
    "llama3.2-vision",
    "gemma3",
    "gemma4",
    "qwen2-vl",
    "qwen2.5-vl",
    "qwen2.5vl",
    "qwen-vl",
    "phi-3-vision",
    "phi3-vision",
)
VLLM_VISION_MODEL_PREFIXES = (
    "qwen2-vl",
    "qwen2.5-vl",
    "llava",
    "pixtral",
    "internvl",
    "phi-3-vision",
    "minicpm-v",
)
QWEN38_MODEL_PREFIXES = ("qwen3.8", "qwen38", "qwen-3.8")
QWEN4_MODEL_PREFIXES = ("qwen4", "qwen-4")
# Bonsai 2 = PrismML's ternary Qwen3.8-27B. Only whole 27B forms match, with or
# without the hyphen after "bonsai": "ternary-bonsai-2" / "bonsai-2" are string
# prefixes of the previous generation's "ternary-bonsai-27b" / "bonsai-27b", and
# a bare "bonsai2" would claim unrelated names such as "bonsai27b" or "bonsai2:8b".
BONSAI2_MODEL_PREFIXES = (
    "ternary-bonsai-2-27b",
    "bonsai-2-27b",
    "ternary-bonsai2-27b",
    "bonsai2-27b",
)
# Ornith 1.5 reasons natively (reasoning_content on llama-server). Kept out of
# THINKING_MODEL_PREFIXES: that list also feeds the Ollama metadata fallback and
# the catalog, and Ollama already advertises thinking for these tags. Ornith 1.0
# ("ornith:9b-48k") is deliberately not matched, as in the app profile.
ORNITH15_MODEL_PREFIXES = ("ornith-1.5", "ornith-1-5", "ornith15")
# Inkling 2 Mini reasons natively with graded effort levels. Kept out of
# THINKING_MODEL_PREFIXES for the same reason as Ornith 1.5. Only the Mini size
# matches: the cloud ids "inkling", "inkling-small" and "thinkingmachines/inkling"
# name a different model and must stay unclaimed.
INKLING2_MODEL_PREFIXES = ("inkling-2-mini", "inkling2-mini")
THINKING_MODEL_PREFIXES = (
    "qwen3.5",
    "qwen3.6",
    "qwen36",
    *QWEN38_MODEL_PREFIXES,
    *BONSAI2_MODEL_PREFIXES,
)


def canonical_model_token(name: str | None) -> str:
    """Return ``name`` lowercased, whitespace-stripped, and namespace-free.

    The registry namespace is everything up to and including the final ``/``;
    a name without a ``/`` is returned unchanged (``rsplit`` yields the whole
    token). The model *tag* (the post-``:`` quant/size suffix) is preserved, so
    ``hf.co/unsloth/Qwen3.6-35B-A3B-GGUF:UD-IQ4_XS`` canonicalizes to
    ``qwen3.6-35b-a3b-gguf:ud-iq4_xs`` — a form the family-prefix allowlists
    (``qwen3.6``) can match.
    """
    normalized = str(name or "").strip().lower()
    return normalized.rsplit("/", 1)[-1]


_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")


def canonicalize_model_name(model_name: str) -> str:
    """Normalize a model ID for family-alias matching.

    Handles HF repo IDs (``google/gemma-4-26B-A4B-it``), Ollama tags
    (``gemma4:26b-a4b-it-q4_K_M``), vLLM-style strings and custom local names:
    the namespace and tag are dropped and every non-alphanumeric run becomes
    ``-``. The app-profile registry and the Node acceleration catalog match on
    this form.
    """
    key = str(model_name).strip().lower()
    base = key.rsplit("/", 1)[-1]
    base = base.split(":", 1)[0]
    return _NON_ALNUM_RE.sub("-", base).strip("-")


_FAMILY_NAME_SEPARATORS = "-_. "


def _names_family(token: str, prefixes: tuple[str, ...]) -> bool:
    """Whether a family prefix starts ``token`` or follows a name separator in it."""

    for prefix in prefixes:
        at = token.find(prefix)
        while at >= 0:
            if at == 0 or token[at - 1] in _FAMILY_NAME_SEPARATORS:
                return True
            at = token.find(prefix, at + 1)
    return False


def is_qwen38_model(name: str | None) -> bool:
    """Return whether ``name`` identifies a Qwen3.8 model variant.

    A finetune puts its own name first (``Swift-1.5-Qwen3.8-27B-Q6_K_S``), so
    the family may also follow a separator; ``MyQwen3.8-27B`` does not match.
    Mirrored by ``supportsOllamaGradedThinking`` in reasoning-effort-profiles.js.
    """

    return _names_family(canonical_model_token(name), QWEN38_MODEL_PREFIXES)


def is_qwen4_model(name: str | None) -> bool:
    """Return whether ``name`` identifies a Qwen4 model variant."""

    return _names_family(canonical_model_token(name), QWEN4_MODEL_PREFIXES)


def is_bonsai2_model(name: str | None) -> bool:
    """Return whether ``name`` identifies a Bonsai 2 (ternary Qwen3.8-27B) model.

    Both canonical forms are checked, so the engine agrees with the app-profile
    registry on separator variants such as ``Ternary_Bonsai_2_27B_PQ2_0``.
    """

    tokens = (canonical_model_token(name), canonicalize_model_name(name or ""))
    return any(token.startswith(BONSAI2_MODEL_PREFIXES) for token in tokens)


def is_ornith15_model(name: str | None) -> bool:
    """Return whether ``name`` identifies an Ornith 1.5 model variant."""

    tokens = (canonical_model_token(name), canonicalize_model_name(name or ""))
    return any(token.startswith(ORNITH15_MODEL_PREFIXES) for token in tokens)


def is_inkling_model(name: str | None) -> bool:
    """Return whether ``name`` identifies an Inkling 2 Mini model variant."""

    tokens = (canonical_model_token(name), canonicalize_model_name(name or ""))
    return any(token.startswith(INKLING2_MODEL_PREFIXES) for token in tokens)


def uses_qwen38_chat_contract(name: str | None) -> bool:
    """Return whether ``name`` takes the Qwen3.8 llama-server chat contract.

    Qwen3.8 and its ternary derivative Bonsai 2 share the GGUF template's
    ``enable_thinking`` / ``reasoning_effort`` kwargs and sampler recipe; only
    the effort levels each accepts differ.
    """

    return is_qwen38_model(name) or is_bonsai2_model(name)


def supports_ollama_reasoning_levels(name: str | None) -> bool:
    """Return whether Jenny knows this Ollama family accepts effort strings."""

    return is_qwen38_model(name)


def advertised_capability_source(
    entry: dict[str, Any],
    capability: str,
    *,
    normalize_lists: bool = True,
) -> str | None:
    """Return the first metadata path that advertises ``capability``."""
    details = entry.get("details")
    candidates = (
        ("capabilities", entry.get("capabilities")),
        (
            "details.capabilities",
            details.get("capabilities") if isinstance(details, dict) else None,
        ),
    )
    for source, advertised in candidates:
        if isinstance(advertised, list):
            values = (
                {str(value).strip().lower() for value in advertised if str(value).strip()}
                if normalize_lists
                else advertised
            )
            if capability in values:
                return source
        if isinstance(advertised, dict) and advertised.get(capability) is True:
            return source
    return None


def extract_family_tokens(
    entry: dict[str, Any],
    *,
    include_family: bool = True,
    stringify_family: bool = False,
) -> tuple[tuple[str, str], ...]:
    """Return normalized ``(token, source)`` pairs from entry details."""
    details = entry.get("details")
    if not isinstance(details, dict):
        return ()

    tokens: list[tuple[str, str]] = []
    family = details.get("family")
    if include_family:
        if stringify_family:
            family_token = str(family or "").strip().lower()
        elif isinstance(family, str):
            family_token = family.strip().lower()
        else:
            family_token = ""
        if family_token:
            tokens.append((family_token, "details.family"))

    families = details.get("families")
    if isinstance(families, list):
        tokens.extend(
            (token, "details.families")
            for value in families
            if (token := str(value).strip().lower())
        )
    return tuple(tokens)


def model_token_matches(
    token: str | None,
    *,
    marker: str,
    prefixes: tuple[str, ...],
) -> bool:
    """Return whether a normalized token contains ``marker`` or a known prefix."""
    normalized = str(token or "").strip().lower()
    if not normalized:
        return False
    return marker in normalized or any(normalized.startswith(prefix) for prefix in prefixes)
