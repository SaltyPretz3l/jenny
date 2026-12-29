"""Unmanaged OpenAI-compatible HTTP engine.

Thin subclass of :class:`~sidecar.ai.engines.vllm_engine.VLLMEngine` that
reuses the same HTTP request/streaming/tool-calling/reasoning pipeline
but points at a user-run server exposing the OpenAI REST shape
(``/v1/chat/completions``, ``/v1/models``). Typical use: a local
``llama-server`` (from llama.cpp) serving a GGUF quant, or any other
drop-in OpenAI-compatible process the user manages themselves.

The engine is deliberately protocol-scoped — "OpenAI-compatible" here
refers only to the HTTP schema, NOT to any cloud provider integration.
No cloud credentials, no Anthropic/OpenAI API keys, no telemetry.
"""

from __future__ import annotations

import json
import math
from functools import lru_cache
from typing import Any

from sidecar.ai.engines.base import EngineMessage
from sidecar.ai.engines.local_server_props import (
    ThinkingControl,
    cap_thinking_budget,
    resolve_native_effort,
    thinking_budget_ceiling,
)
from sidecar.ai.engines.model_name import (
    is_bonsai2_model,
    is_inkling_model,
    is_ornith15_model,
    is_qwen4_model,
    uses_qwen38_chat_contract,
)
from sidecar.ai.engines.request_model_profile import bounded_context_length, named_model
from sidecar.ai.engines.server_token_count import (
    ServerTokenCounter,
    audio_part_tokens,
    build_count_payload,
    payload_has_image,
)
from sidecar.ai.engines.vllm_engine import VLLMEngine

_OPENAI_COMPAT_DEFAULT_BASE_URL = "http://127.0.0.1:8033/v1"

# Output room left after the prompt: the same chars/4 estimate, 512-token
# margin and 1,024-token floor as Ollama's ``_remaining_context_tokens``. The
# floor matches TokenBudget's minimum reservation. An attached image counts a
# fixed share instead of its base64 length.
_PROMPT_ESTIMATE_MARGIN_TOKENS = 512
_MIN_OUTPUT_ROOM_TOKENS = 1_024
_IMAGE_PROMPT_TOKENS_ESTIMATE = 1_024
# The server's own prompt count over our chars/4 estimate, learned per model
# (``_record_prompt_usage``). chars/4 undercounts code-heavy prompts by up to
# ~1.4x. A reading below the band is most likely a cached-tail count, so it is
# dropped rather than trusted; the fit never scales the estimate below 1.0.
_MIN_PROMPT_SCALE = 0.9
_MAX_PROMPT_SCALE = 4.0
# With no scale known, an exact count is only worth asking for when the
# estimate (with the undercount allowance) plus the request nears the window.
_TIGHT_FIT_ESTIMATE_ALLOWANCE = 1.6
# A tight fit with no scale and no exact count assumes the measured code-heavy
# undercount (HB-028: ~1.37x) instead of trusting chars/4.
_COLD_FIT_ALLOWANCE = 1.4
_FIT_ESTIMATE_CONTEXT_KEY = "prompt_estimate_tokens"
# The turn's count-source scale (exact or calibrated), published by the budget
# preflight (``context_count.publish_request_token_scale``).
_REQUEST_SCALE_CONTEXT_KEY = "prompt_token_scale"

_QWEN38_LLAMA_EFFORT_MAP = {
    "default": "medium",
    "minimal": "low",
    "low": "low",
    "medium": "medium",
    "high": "xhigh",
    "xhigh": "xhigh",
    "max": "xhigh",
}
# Bonsai 2's card: `low` is unsupported and behaves close to `xhigh`. The cheap
# efforts background callers send (`minimal`, `low`) turn thinking off instead
# of becoming a thinking turn, and `low` is never sent.
_BONSAI2_THINKING_OFF_EFFORTS = frozenset({"none", "minimal", "low"})
_BONSAI2_LLAMA_EFFORT_MAP = {
    "default": "medium",
    "medium": "medium",
    "high": "xhigh",
    "xhigh": "xhigh",
    "max": "xhigh",
}


# Inkling 2 Mini's graded thinking levels: Jenny effort -> (wire reasoning_effort,
# thinking_budget_tokens). `auto` and `default` map to `medium` and are never
# sent: a server that reads them as "high" would turn every default turn into
# the longest think. `none` sends no budget.
_INKLING_EFFORT_LEVELS: dict[str, tuple[str, int | None]] = {
    "none": ("none", None),
    "minimal": ("minimal", 1_024),
    "low": ("low", 2_048),
    "medium": ("medium", 4_096),
    "default": ("medium", 4_096),
    "auto": ("medium", 4_096),
    "high": ("high", 8_192),
    "xhigh": ("xhigh", 16_384),
    "max": ("xhigh", 16_384),
}

# Graded levels for a template that reads enable_thinking but no effort level
# (FG-010): llama-server ends thinking at the per-request token budget and the
# model answers in the same request. The owner-approved levels are 1k/4k/8k.
_THINKING_LEVEL_ALIASES = {
    "minimal": "low",
    "low": "low",
    "medium": "medium",
    "high": "high",
    "xhigh": "high",
    "max": "high",
}
_THINKING_LEVEL_BUDGET_TOKENS = {"low": 1_024, "medium": 4_096, "high": 8_192}
# A native-only template cannot stop thinking: a request for None still thinks at
# its lowest level first, so a small answer budget (a chat name is 32 tokens)
# needs this much on top of it.
_LOWEST_LEVEL_THINKING_TOKENS = 1_024
# When /props did not answer: known template controls for local families.
_ORNITH15_THINKING_CONTROL = ThinkingControl(native_effort=False, toggle=True)
_QWEN4_THINKING_CONTROL = ThinkingControl(
    native_effort=True, toggle=True, effort_levels=("low", "high", "xhigh")
)


class OpenAICompatibleEngine(VLLMEngine):
    """OpenAI-compatible local HTTP engine (e.g. llama-server, vLLM, TGI)."""

    _PROVIDER_LABEL = "openai-compatible"
    _DEFAULT_BASE_URL = _OPENAI_COMPAT_DEFAULT_BASE_URL
    _ENGINE_TYPE = "openai-compatible"
    _DISPLAY_NAME = "OpenAI-compatible server"
    _START_COMMAND_HINT = "your OpenAI-compatible server (e.g. llama-server, vllm, tgi)"
    # Chat-completion calls carry the request's routing token to a loopback gateway.
    _SENDS_ROUTE_TOKEN = True
    # ``_fit_output_to_window`` clamps max_tokens to the room the prompt leaves,
    # so the budget may hold back only the answer floor (token_budget.py).
    fits_output_to_window = True

    def get_inference_budget_context_length(self) -> int | None:
        # This subclass may inflate output for reasoning beyond its served hint.
        # Do not inherit plain vLLM's enforceable-ceiling claim.
        return None

    def __init__(
        self,
        *,
        host: str | None = None,
        api_key: str | None = None,
        configured_context_length: int | None = None,
        profile_max_output_tokens: int | None = None,
        profile_thinking_headroom: int | None = None,
    ) -> None:
        headers = {"Authorization": f"Bearer {api_key}"} if api_key else None
        super().__init__(host=host, headers=headers)
        self._prefill_progress_enabled = False
        self._json_schema_response_format = False
        self._configured_context_length = _positive_int(configured_context_length)
        self._profile_max_output_tokens = _positive_int(profile_max_output_tokens)
        self._profile_thinking_headroom = _positive_int(profile_thinking_headroom) or 0
        # Bounded process-local state, used only to size ``max_tokens``: one
        # float for the served model (cleared on model change or unload) plus
        # the last fitted estimate when no request context carries it.
        self._prompt_scale: tuple[str | None, float] | None = None
        self._fit_estimate: int | None = None
        # Count routes that failed this load (``server_token_count``).
        self._token_counter = ServerTokenCounter()

    def load_model(self, model_path: str) -> None:
        self._token_counter.reset()
        super().load_model(model_path)

    def unload_model(self, _name: str | None = None) -> None:
        super().unload_model(_name)
        self._prompt_scale = None
        self._fit_estimate = None
        self._token_counter.reset()

    def set_prefill_progress_enabled(self, enabled: bool) -> None:
        """Adopt the application's verified managed-server capability."""
        self._prefill_progress_enabled = enabled is True

    def set_json_schema_response_format(self, enabled: bool) -> None:
        """Opt in to llama.cpp's strict ``json_schema`` response_format."""
        self._json_schema_response_format = enabled is True

    def set_profile_output_limits(
        self,
        *,
        max_output_tokens: int | None,
        thinking_headroom: int | None,
    ) -> None:
        """Adopt the app profile's limits, which resolve after the model loads."""
        self._profile_max_output_tokens = _positive_int(max_output_tokens)
        self._profile_thinking_headroom = _positive_int(thinking_headroom) or 0

    def get_configured_context_length(self) -> int | None:
        # /props reports the window requests are actually served with; Electron's
        # value is the fallback when the probe fails. Keep this getter subclass-only:
        # resolve_context_window_hint treats its presence as stamping a real request
        # window, which holds for llama-server but not a generic vLLM endpoint.
        # A request's model profile may lower it (request_model_profile), never raise it.
        loaded = _positive_int(self._served_context_length) or self._configured_context_length
        return bounded_context_length(loaded)

    def get_model_context_length(self) -> int | None:
        return bounded_context_length(super().get_model_context_length())

    def _contract_model_name(self) -> str | None:
        """The name the chat contract and thinking support are detected from.

        The request's named model when the caller named one, else the loaded
        model. Never sent upstream: the request's ``model`` stays the loaded name.
        """
        return named_model() or self.model_name

    def _native_thinking(self) -> bool:
        named = named_model()
        return self._thinking or (named is not None and _name_detects_thinking(named))

    @staticmethod
    def _detect_thinking(model_name: str) -> bool:
        # Every Qwen3.8-contract name gets `enable_thinking`, including separator
        # variants (`Ternary_Bonsai_2_27B`) the prefix lists miss; keep their
        # reasoning output visible. Ornith 1.5 reasons natively too (dogfood
        # TR-018): unrecognised, its reasoning was dropped and no guard ran.
        return (
            VLLMEngine._detect_thinking(model_name)
            or uses_qwen38_chat_contract(model_name)
            or is_qwen4_model(model_name)
            or is_ornith15_model(model_name)
            or is_inkling_model(model_name)
        )

    def get_model_max_output_tokens(self) -> int | None:
        return self._profile_max_output_tokens

    def get_request_output_reservation(
        self,
        reasoning_effort: str | None = None,
    ) -> int | None:
        final_tokens = self.get_model_max_output_tokens()
        if final_tokens is None:
            return None
        requested = str(reasoning_effort or "default").strip().lower() or "default"
        if not _reserves_thinking_headroom(self._contract_model_name(), requested):
            return final_tokens
        return final_tokens + self._profile_thinking_headroom

    def _build_payload(  # noqa: PLR0913 - inherited provider payload contract.
        self,
        *,
        prompt: str,
        max_tokens: int,
        temperature: float,
        reasoning_effort: str | None,
        prompt_cache_enabled: bool,
        system: str,
        messages: list[EngineMessage] | None,
        response_format: Any,
    ) -> dict[str, Any]:
        payload = super()._build_payload(
            prompt=prompt,
            max_tokens=max_tokens,
            temperature=temperature,
            reasoning_effort=reasoning_effort,
            prompt_cache_enabled=prompt_cache_enabled,
            system=system,
            messages=messages,
            response_format=response_format,
        )
        requested = str(reasoning_effort or "default").strip().lower() or "default"
        contract_name = self._contract_model_name()
        if is_inkling_model(contract_name):
            self._apply_inkling_thinking(payload, requested, max_tokens)
            return payload
        if not uses_qwen38_chat_contract(contract_name):
            self._apply_thinking_control(payload, requested, max_tokens)
            return payload

        template_kwargs: dict[str, Any] = {}
        if _thinking_disabled(contract_name, requested):
            template_kwargs["enable_thinking"] = False
            payload["reasoning_effort"] = "none"
            thinking = False
        else:
            resolved = _resolve_llama_effort(contract_name, requested)
            template_kwargs.update(
                {
                    "enable_thinking": True,
                    "reasoning_effort": resolved,
                }
            )
            payload["reasoning_effort"] = resolved
            thinking = True
        sampler = self._effective_sampler(temperature, thinking=thinking)
        for key in (
            "temperature",
            "top_k",
            "top_p",
            "min_p",
            "presence_penalty",
            "repeat_penalty",
        ):
            value = sampler.get(key)
            if value is not None:
                payload[key] = value
        if thinking and self._profile_thinking_headroom:
            # Fitted to the prompt's leftover room once the payload is final.
            payload["max_tokens"] = int(max_tokens) + self._profile_thinking_headroom
        payload["chat_template_kwargs"] = template_kwargs
        return payload

    def _apply_inkling_thinking(
        self, payload: dict[str, Any], requested: str, max_tokens: int
    ) -> None:
        """Send Inkling 2 Mini's graded level and its thinking budget.

        The level and the budget are explicit for every thinking request, with
        the profile's thinking headroom added to ``max_tokens``. The model reads
        no ``chat_template_kwargs``, and a falsy ``enable_thinking`` there would
        override the level, so none is sent; a budget the cap collapses is sent
        as level ``none`` instead.
        """
        resolved = _INKLING_EFFORT_LEVELS.get(requested)
        if resolved is None:
            raise ValueError(f"Unsupported Inkling 2 reasoning effort: {requested}")
        level, budget = resolved
        payload["reasoning_effort"] = level
        if budget is None:
            return
        payload["thinking_budget_tokens"] = budget
        if self._profile_thinking_headroom:
            # Fitted to the prompt's leftover room once the payload is final.
            payload["max_tokens"] = int(max_tokens) + self._profile_thinking_headroom
        cap_thinking_budget(payload, payload["max_tokens"], off_effort="none")

    def _thinking_control(self) -> ThinkingControl | None:
        control = self._served_thinking_control
        if control is not None:
            return control
        contract_name = self._contract_model_name()
        if is_ornith15_model(contract_name):
            return _ORNITH15_THINKING_CONTROL
        if is_qwen4_model(contract_name):
            return _QWEN4_THINKING_CONTROL
        return None

    def _native_off_effort(self, control: ThinkingControl | None) -> str | None:
        if control is None or control.toggle or not control.native_effort:
            return None
        return control.effort_levels[0] if control.effort_levels else "low"

    def _apply_served_thinking_ceiling(
        self, payload: dict[str, Any], control: ThinkingControl, max_tokens: int
    ) -> None:
        if not (self._served_props_ok and control.offers_levels):
            return
        payload["thinking_budget_tokens"] = thinking_budget_ceiling(max_tokens)
        cap_thinking_budget(payload, max_tokens, off_effort=self._native_off_effort(control))

    def forced_thinking_tokens(self, reasoning_effort: str | None) -> int:
        """Room on top of the answer for a model asked for None that thinks all the same."""
        contract_name = self._contract_model_name()
        if str(reasoning_effort or "").strip().lower() != "none" or (
            is_inkling_model(contract_name) or uses_qwen38_chat_contract(contract_name)
        ):
            return 0
        native_only = self._native_off_effort(self._thinking_control()) is not None
        return _LOWEST_LEVEL_THINKING_TOKENS if native_only else 0

    def _apply_thinking_control(
        self, payload: dict[str, Any], requested: str, max_tokens: int
    ) -> None:
        """Send the level the served template understands (FG-010).

        None turns a toggle template's thinking off: the top-level effort alone
        left Ornith 1.5 (and the wind-down legs that send None) thinking at full
        length. Automatic keeps the template default, capped under Jenny's char
        guard on llama.cpp-style servers so long thinks close cleanly server-side.
        """
        control = self._thinking_control()
        if control is None:
            return
        if requested == "default":
            self._apply_served_thinking_ceiling(payload, control, max_tokens)
            return
        if requested == "none":
            if control.toggle:
                payload["chat_template_kwargs"] = {"enable_thinking": False}
            elif control.native_effort:
                # A native-only template takes no None: the wind-down and
                # recovery legs that send it get the lowest level it has.
                payload["reasoning_effort"] = (
                    control.effort_levels[0] if control.effort_levels else "low"
                )
                payload["max_tokens"] = int(max_tokens) + self.forced_thinking_tokens(requested)
            return
        if control.native_effort:
            level = resolve_native_effort(requested, control.effort_levels)
            if level is None:
                return
            payload["reasoning_effort"] = level
            if control.toggle:
                payload["chat_template_kwargs"] = {"enable_thinking": True}
            self._apply_served_thinking_ceiling(payload, control, max_tokens)
            return
        level = _THINKING_LEVEL_ALIASES.get(requested)
        if level is None:
            return
        if control.toggle:
            payload["chat_template_kwargs"] = {"enable_thinking": True}
            payload["thinking_budget_tokens"] = _THINKING_LEVEL_BUDGET_TOKENS[level]
            cap_thinking_budget(payload, max_tokens)

    def _fit_output_to_window(self, payload: dict[str, Any]) -> int:
        """Clamp the wire ``max_tokens`` to the room the prompt leaves.

        llama-server rejects a request whose prompt plus ``max_tokens`` exceeds
        its slot, and final + thinking headroom can equal the whole window.
        """
        requested = int(payload.get("max_tokens") or 0)
        # Recorded before any early return, so this request's usage can never
        # pair with an older request's estimate.
        estimate = _estimate_prompt_tokens(payload)
        # An image is estimated at a flat share, so its request teaches no ratio.
        self._remember_fit_estimate(None if payload_has_image(payload) else estimate)
        window = self.get_configured_context_length()
        if window is None or requested <= 0:
            return requested
        room = window - self._prompt_tokens_for_fit(payload, estimate, requested, window)
        room -= _PROMPT_ESTIMATE_MARGIN_TOKENS
        fitted = min(requested, max(room, _MIN_OUTPUT_ROOM_TOKENS), window)
        payload["max_tokens"] = fitted
        # The budget follows the fitted output, not the requested one.
        off_effort = (
            "none"
            if is_inkling_model(self._contract_model_name())
            else self._native_off_effort(self._thinking_control())
        )
        cap_thinking_budget(payload, fitted, off_effort=off_effort)
        return fitted

    def _prompt_tokens_for_fit(
        self, payload: dict[str, Any], estimate: int, requested: int, window: int
    ) -> int:
        """Prompt size for the fit: the larger known scale (never below 1.0),
        else an exact count when tight, else the cold undercount allowance."""
        scales = [s for s in (self._request_token_scale(), self._learned_prompt_scale()) if s]
        if scales:
            return math.ceil(estimate * max(1.0, *scales))
        if estimate * _TIGHT_FIT_ESTIMATE_ALLOWANCE + requested <= window:
            return estimate
        try:
            exact = self._exact_prompt_tokens(payload)
        except Exception:  # noqa: BLE001 - the count is best-effort
            exact = None
        if isinstance(exact, int) and not isinstance(exact, bool) and exact > 0:
            return exact
        return math.ceil(estimate * _COLD_FIT_ALLOWANCE)

    def _request_token_scale(self) -> float | None:
        context = self._current_request_context()
        value = context.get(_REQUEST_SCALE_CONTEXT_KEY) if isinstance(context, dict) else None
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        return float(value) if math.isfinite(value) and value > 0 else None

    def _exact_prompt_tokens(self, payload: dict[str, Any]) -> int | None:
        """The server's token count of ``payload``, or None when it has no cheap one."""
        return self._token_counter.count(
            self._service._client,
            self._base_url,
            payload,
            llama_props=self._served_props_ok,
        )

    def count_request_tokens(
        self, *, messages: list[Any], tools: list[dict[str, Any]]
    ) -> int | None:
        """The server's count of the request these router messages would send."""
        payload = build_count_payload(model=self.model_name, messages=messages, tools=tools)
        return None if payload is None else self._exact_prompt_tokens(payload)

    def _learned_prompt_scale(self) -> float | None:
        learned = self._prompt_scale
        if learned is None or learned[0] != self.model_name:
            return None
        return learned[1]

    def _remember_fit_estimate(self, estimate: int | None) -> None:
        context = self._current_request_context()
        if isinstance(context, dict):
            context[_FIT_ESTIMATE_CONTEXT_KEY] = estimate
        else:
            self._fit_estimate = estimate

    def _record_provider_usage(self, body: dict[str, Any] | None) -> None:
        super()._record_provider_usage(body)
        usage = body.get("usage") if isinstance(body, dict) else None
        if isinstance(usage, dict):
            self._record_prompt_usage(usage.get("prompt_tokens"))

    def _record_prompt_usage(self, prompt_tokens: Any) -> None:
        """Learn the server-over-estimate ratio from a finished request's usage."""
        context = self._current_request_context()
        if isinstance(context, dict):
            estimate = context.pop(_FIT_ESTIMATE_CONTEXT_KEY, None)
        else:
            estimate, self._fit_estimate = self._fit_estimate, None
        tokens = _positive_int(prompt_tokens)
        if tokens is None or self.model_name is None or not self.reports_full_prompt_input_tokens:
            return
        if not isinstance(estimate, int) or isinstance(estimate, bool) or estimate <= 0:
            return
        scale = tokens / estimate
        if math.isfinite(scale) and _MIN_PROMPT_SCALE <= scale <= _MAX_PROMPT_SCALE:
            self._prompt_scale = (self.model_name, scale)

    def _build_not_reachable_message(self) -> str:
        return (
            f"{self._DISPLAY_NAME} is not reachable at {self._base_url}. "
            f"Ensure {self._START_COMMAND_HINT} is running and accessible."
        )

    def _build_not_serving_message(self, requested: str, available: str) -> str:
        return (
            f"{self._DISPLAY_NAME} at {self._base_url} is not serving model "
            f"'{requested}'. Available models: {available}. "
            f"Restart {self._START_COMMAND_HINT} with the desired model."
        )


@lru_cache(maxsize=64)
def _name_detects_thinking(model_name: str) -> bool:
    """A named model's thinking support, worked out once per name (bounded)."""
    return OpenAICompatibleEngine._detect_thinking(model_name)


def _thinking_disabled(model_name: str | None, requested: str) -> bool:
    """Return whether ``requested`` turns the Qwen3.8-contract template's thinking off."""
    if is_bonsai2_model(model_name):
        return requested in _BONSAI2_THINKING_OFF_EFFORTS
    return requested == "none"


def _reserves_thinking_headroom(model_name: str | None, requested: str) -> bool:
    """Return whether a request at ``requested`` may think past its visible answer."""
    if is_inkling_model(model_name):
        return requested != "none"
    return uses_qwen38_chat_contract(model_name) and not _thinking_disabled(model_name, requested)


def _resolve_llama_effort(model_name: str | None, requested: str) -> str:
    """Map a Jenny effort onto the levels this Qwen3.8-contract template accepts."""
    if is_bonsai2_model(model_name):
        family, effort_map = "Bonsai 2", _BONSAI2_LLAMA_EFFORT_MAP
    else:
        family, effort_map = "Qwen3.8", _QWEN38_LLAMA_EFFORT_MAP
    resolved = effort_map.get(requested)
    if resolved is None:
        raise ValueError(f"Unsupported {family} reasoning effort: {requested}")
    return resolved


def _estimate_prompt_tokens(payload: dict[str, Any]) -> int:
    """chars/4 estimate of the messages and tool schemas the server will template."""
    chars = len(json.dumps(payload.get("tools") or [], ensure_ascii=False, default=str))
    images = audio_tokens = 0
    for message in payload.get("messages") or ():
        if not isinstance(message, dict):
            continue
        for key, value in message.items():
            if key != "content" or not isinstance(value, list):
                chars += len(json.dumps(value, ensure_ascii=False, default=str))
                continue
            for block in value:
                if isinstance(block, dict) and block.get("type") == "image_url":
                    images += 1
                elif isinstance(block, dict) and block.get("type") == "input_audio":
                    audio_tokens += audio_part_tokens(block)
                else:
                    chars += len(json.dumps(block, ensure_ascii=False, default=str))
    return chars // 4 + images * _IMAGE_PROMPT_TOKENS_ESTIMATE + audio_tokens


def _positive_int(value: int | None) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        return None
    return value


__all__ = ["OpenAICompatibleEngine"]
