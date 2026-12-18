"""Probe local OpenAI-compatible server capabilities through ``GET /props``.
Strip ``/v1`` because llama-server exposes that endpoint at the server root.
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from typing import Any

from sidecar.ai.engines.provider_http import ProviderHttpService
from sidecar.ai.thinking_guard import THINKING_BUDGET_NUM_PREDICT_FRACTION
from sidecar.runtime.diagnostics import log_event

logger = logging.getLogger(__name__)

# The budget stays under Jenny's own char-counted guard (65% of max_tokens at
# 3.2 chars per token), with room for denser text, so the server's clean close
# comes first and the guard stays the backstop. Below a useful think the
# request runs with thinking off (llama-server would read 0 as no budget).
_THINKING_BUDGET_GUARD_SHARE = 0.75
_MIN_THINKING_BUDGET_TOKENS = 128

_AUTH_FAILURE_STATUS_CODES = frozenset({401, 403})
# One warning per server per process: the probe runs on every catalog refresh,
# so an unauthorized server would otherwise either spam the log or (at DEBUG)
# stay invisible while the served window and vision verdict silently degrade.
_auth_failures_logged: set[str] = set()


def _log_probe_failure(
    *,
    probe_base_url: str,
    authenticated: bool,
    error: Exception,
) -> None:
    status_code = getattr(error, "status_code", None)
    auth_failure = status_code in _AUTH_FAILURE_STATUS_CODES
    data = {
        "base_url": probe_base_url,
        "error_type": type(error).__name__,
        "status_code": status_code if isinstance(status_code, int) else 0,
        "authenticated": authenticated,
    }
    if not auth_failure:
        log_event(
            logger,
            logging.DEBUG,
            component="ai.engines.local_server_props",
            event="ai.engines.local_server_props.probe_failed",
            message="Local server capability probe failed.",
            status="degraded",
            data=data,
        )
        return
    if probe_base_url in _auth_failures_logged:
        return
    _auth_failures_logged.add(probe_base_url)
    log_event(
        logger,
        logging.WARNING,
        component="ai.engines.local_server_props",
        event="ai.engines.local_server_props.probe_unauthorized",
        message=(
            "Local server rejected the capability probe as unauthorized; the served "
            "context window and vision verdict fall back to model-name detection. "
            "The probe "
            + ("sent a bearer token that the server rejected." if authenticated
               else "had no API key for this server.")
        ),
        status="degraded",
        data=data,
    )


def props_base_url(base_url: str) -> str:
    normalized = str(base_url).rstrip("/")
    return normalized[:-3] if normalized.endswith("/v1") else normalized


def probe_server_modalities(
    *,
    base_url: str,
    headers: dict[str, str] | None = None,
    timeout_seconds: float = 2.0,
) -> dict[str, Any] | None:
    probe_base_url = props_base_url(base_url)
    service: ProviderHttpService | None = None
    props: dict[str, Any] | None = None
    error: Exception | None = None
    try:
        service = ProviderHttpService(
            provider="openai-compatible",
            base_url=probe_base_url,
            headers={"Accept": "application/json", **(headers or {})},
            timeout_seconds=timeout_seconds,
        )
        candidate = service.get_json("/props", timeout=timeout_seconds)
        if not isinstance(candidate, dict):
            raise TypeError("server props response was not a JSON object")
        props = candidate
    except Exception as exc:  # noqa: BLE001 - optional capability probe never raises.
        error = exc
    finally:
        if service is not None:
            try:
                service.close()
            except Exception as exc:  # noqa: BLE001 - close failure also degrades the probe.
                error = error or exc

    if error is not None:
        _log_probe_failure(
            probe_base_url=probe_base_url,
            authenticated=bool((headers or {}).get("Authorization")),
            error=error,
        )
        return None
    if not isinstance(props, dict):
        return None

    log_event(
        logger,
        logging.DEBUG,
        component="ai.engines.local_server_props",
        event="ai.engines.local_server_props.probe_succeeded",
        message="Local server capability probe succeeded.",
        status="success",
        data={
            "base_url": probe_base_url,
            "has_modalities": isinstance(props.get("modalities"), dict),
        },
    )
    return props


def modality_from_props(props: dict[str, Any] | None, name: str) -> bool | None:
    """One ``/props`` modality verdict; only a real bool counts as the server's answer."""
    if not isinstance(props, dict):
        return None
    modalities = props.get("modalities")
    if not isinstance(modalities, dict):
        return None
    value = modalities.get(name)
    return value if isinstance(value, bool) else None


def vision_from_props(props: dict[str, Any] | None) -> bool | None:
    return modality_from_props(props, "vision")


def context_length_from_props(props: dict[str, Any] | None) -> int | None:
    if not isinstance(props, dict):
        return None
    settings = props.get("default_generation_settings")
    value = settings.get("n_ctx") if isinstance(settings, dict) else None
    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
        return value
    return None


def parallel_tool_calls_from_props(props: dict[str, Any] | None) -> bool | None:
    """Whether ``/props`` advertises ``chat_template_caps.supports_parallel_tool_calls``."""
    if not isinstance(props, dict):
        return None
    caps = props.get("chat_template_caps")
    if not isinstance(caps, dict):
        return None
    value = caps.get("supports_parallel_tool_calls")
    return value if isinstance(value, bool) else None


_KNOWN_EFFORT_ORDER = ("minimal", "low", "medium", "high", "xhigh", "max")
_FALLBACK_EFFORT_ALIASES = {
    "minimal": "low",
    "low": "low",
    "medium": "medium",
    "high": "high",
    "xhigh": "high",
    "max": "high",
}


def _parse_effort_levels(caps: dict[str, Any]) -> tuple[str, ...]:
    raw = caps.get("reasoning_effort_levels")
    if not isinstance(raw, list):
        return ()
    seen: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            continue
        token = item.strip().lower()
        if token in _KNOWN_EFFORT_ORDER and token not in seen:
            seen.append(token)
    return tuple(seen)


def resolve_native_effort(requested: str, effort_levels: tuple[str, ...]) -> str | None:
    """Map a requested effort onto the template's supported native levels."""
    if not effort_levels:
        return _FALLBACK_EFFORT_ALIASES.get(requested)
    if requested in effort_levels:
        return requested
    if requested not in _KNOWN_EFFORT_ORDER:
        return None
    target_rank = _KNOWN_EFFORT_ORDER.index(requested)
    ranked = sorted(
        (
            (_KNOWN_EFFORT_ORDER.index(lvl), lvl)
            for lvl in effort_levels
            if lvl in _KNOWN_EFFORT_ORDER
        ),
    )
    if not ranked:
        return None
    for rank, lvl in ranked:
        if rank >= target_rank:
            return lvl
    return ranked[-1][1]


@dataclass(frozen=True)
class ThinkingControl:
    """How the served chat template takes a thinking level (FG-010).

    ``native_effort``: the template reads ``reasoning_effort`` itself
    (``chat_template_caps.supports_reasoning_effort``). ``toggle``: it reads
    ``enable_thinking``, so None can turn thinking off and, without a native
    effort, a level becomes a per-request thinking token budget.
    ``effort_levels``: explicit supported levels advertised by ``/props``
    (e.g. ``("low", "high", "xhigh")`` for Qwen4), empty when unspecified.
    """

    native_effort: bool
    toggle: bool
    effort_levels: tuple[str, ...] = ()

    @property
    def offers_levels(self) -> bool:
        return self.native_effort or self.toggle


def thinking_control_from_props(props: dict[str, Any] | None) -> ThinkingControl | None:
    """Read the template's thinking control from ``/props``; None when it did not say."""
    if not isinstance(props, dict):
        return None
    caps = props.get("chat_template_caps")
    template = props.get("chat_template")
    if not isinstance(caps, dict) and not isinstance(template, str):
        return None
    native_effort = isinstance(caps, dict) and caps.get("supports_reasoning_effort") is True
    effort_levels = _parse_effort_levels(caps) if native_effort and isinstance(caps, dict) else ()
    toggle = isinstance(template, str) and _template_reads_variable(template, "enable_thinking")
    return ThinkingControl(
        native_effort=native_effort,
        toggle=toggle,
        effort_levels=effort_levels,
    )


_TEMPLATE_COMMENT_RE = re.compile(r"\{#.*?#\}", re.DOTALL)
_TEMPLATE_TAG_RE = re.compile(r"\{\{.*?\}\}|\{%.*?%\}", re.DOTALL)
_TEMPLATE_STRING_RE = re.compile(r"'(?:\\.|[^'\\])*'|\"(?:\\.|[^\"\\])*\"")


def _template_reads_variable(template: str, name: str) -> bool:
    """True when a Jinja expression or statement names ``name`` as a variable.

    Comments, string literals and plain template text do not count: a
    template that only mentions the word cannot be switched by it.
    """
    pattern = re.compile(rf"\b{re.escape(name)}\b")
    body = _TEMPLATE_COMMENT_RE.sub("", template)
    return any(
        pattern.search(_TEMPLATE_STRING_RE.sub("", tag.group(0)))
        for tag in _TEMPLATE_TAG_RE.finditer(body)
    )


def thinking_ladder(control: ThinkingControl) -> dict[str, Any] | None:
    """The effort ladder a detected control offers, or None when it offers none.

    Automatic stays the template's own default; otherwise the server's advertised
    native levels (or Low, Medium, High when unspecified) are offered.
    """
    if not control.offers_levels:
        return None
    levels = (
        list(control.effort_levels)
        if control.native_effort and control.effort_levels
        else ["low", "medium", "high"]
    )
    prefix = ["none"] if control.toggle and "none" not in levels else []
    return {
        "reasoning_effort": True,
        "reasoning_efforts": prefix + levels,
        "default_reasoning_effort": "default",
    }


def thinking_budget_ceiling(output_tokens: int) -> int:
    """Maximum server-side thinking tokens that stay under Jenny's char guard."""
    return int(
        max(int(output_tokens), 0)
        * THINKING_BUDGET_NUM_PREDICT_FRACTION
        * _THINKING_BUDGET_GUARD_SHARE
    )


def cap_thinking_budget(
    payload: dict[str, Any], output_tokens: int, *, off_effort: str | None = None
) -> None:
    """Keep a level's thinking budget under the guard share of ``output_tokens``.

    When that leaves less than a useful think, thinking turns off for the
    request instead of a budget larger than the guard or the output itself:
    through ``chat_template_kwargs`` by default, or, for a model whose wire
    takes no template kwargs, by sending ``off_effort`` as the level.
    """
    budget = payload.get("thinking_budget_tokens")
    if not isinstance(budget, int) or isinstance(budget, bool):
        return
    ceiling = thinking_budget_ceiling(output_tokens)
    capped = min(budget, ceiling)
    if capped >= _MIN_THINKING_BUDGET_TOKENS:
        payload["thinking_budget_tokens"] = capped
        return
    payload.pop("thinking_budget_tokens", None)
    if off_effort is not None:
        payload["reasoning_effort"] = off_effort
        return
    payload["chat_template_kwargs"] = {"enable_thinking": False}
    if "reasoning_effort" in payload:
        payload["reasoning_effort"] = "none"


__all__ = [
    "cap_thinking_budget",
    "ThinkingControl",
    "context_length_from_props",
    "modality_from_props",
    "parallel_tool_calls_from_props",
    "probe_server_modalities",
    "props_base_url",
    "resolve_native_effort",
    "thinking_budget_ceiling",
    "thinking_control_from_props",
    "thinking_ladder",
    "vision_from_props",
]
