"""Shared local-engine request-context wiring."""

from __future__ import annotations

import hashlib
import hmac
import math
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Iterable

from sidecar.ai.feature_flags import prompt_cache_key_enabled


@dataclass(frozen=True)
class _RequestBinding:
    engine: Any
    context: dict[str, Any]
    diagnostics_store: Any | None


_ACTIVE_REQUEST_BINDING: ContextVar[_RequestBinding | None] = ContextVar(
    "sidecar_active_local_engine_request",
    default=None,
)


def _current_binding(engine: Any) -> _RequestBinding | None:
    binding = _ACTIVE_REQUEST_BINDING.get()
    if binding is None or binding.engine is not engine:
        return None
    return binding


def build_app_profile_behavior(runtime_config: Any) -> dict[str, Any]:
    return {
        "family": getattr(runtime_config, "resolved_app_profile_family", None),
        "variant": getattr(runtime_config, "resolved_app_profile_variant", None),
        "temperature": getattr(runtime_config, "resolved_app_profile_temperature", None),
        "top_k": getattr(runtime_config, "resolved_app_profile_top_k", None),
        "top_p": getattr(runtime_config, "resolved_app_profile_top_p", None),
        "min_p": getattr(runtime_config, "resolved_app_profile_min_p", None),
        "presence_penalty": getattr(
            runtime_config,
            "resolved_app_profile_presence_penalty",
            None,
        ),
        "repeat_penalty": getattr(
            runtime_config,
            "resolved_app_profile_repeat_penalty",
            None,
        ),
        "reasoning_parser_start": getattr(
            runtime_config,
            "resolved_app_profile_reasoning_parser_start",
            None,
        ),
        "reasoning_parser_end": getattr(
            runtime_config,
            "resolved_app_profile_reasoning_parser_end",
            None,
        ),
        "thinking_sampler": getattr(
            runtime_config,
            "resolved_app_profile_thinking_sampler",
            None,
        ),
        "instruct_sampler": getattr(
            runtime_config,
            "resolved_app_profile_instruct_sampler",
            None,
        ),
        "max_output_tokens": getattr(
            runtime_config,
            "resolved_app_profile_max_output_tokens",
            None,
        ),
        "thinking_token_headroom": getattr(
            runtime_config,
            "resolved_app_profile_thinking_token_headroom",
            None,
        ),
    }


def install_request_context(
    engine: Any,
    *,
    request_id: str,
    trace_id: str | None = None,
    diagnostics_store: Any | None = None,
    debug_options: dict[str, Any] | None = None,
    mode: str | None = None,
    agent_id: str | None = None,
    agent_depth: int = 0,
    app_profile_behavior: dict[str, Any] | None = None,
    tracked_flags: Iterable[str] = (),
) -> None:
    context: dict[str, Any] = {
        "request_id": str(request_id or "").strip(),
        "trace_id": str(trace_id or "").strip() or None,
        "debug_options": dict(debug_options) if isinstance(debug_options, dict) else {},
        "mode": str(mode or "").strip() or None,
        "agent_id": str(agent_id or "").strip() or None,
        "agent_depth": max(0, int(agent_depth or 0)),
        "app_profile_behavior": (
            dict(app_profile_behavior) if isinstance(app_profile_behavior, dict) else {}
        ),
    }
    for flag in tracked_flags:
        token = str(flag or "").strip()
        if token:
            context[token] = False
    _ACTIVE_REQUEST_BINDING.set(
        _RequestBinding(
            engine=engine,
            context=context,
            diagnostics_store=diagnostics_store,
        )
    )


def clear_request_context(engine: Any, *, request_id: str | None = None) -> None:
    normalized = str(request_id or "").strip()
    binding = _current_binding(engine)
    if binding is None:
        return
    current_request_id = str(binding.context.get("request_id") or "").strip()
    if normalized and current_request_id and current_request_id != normalized:
        return
    _ACTIVE_REQUEST_BINDING.set(None)


def current_request_context(engine: Any) -> dict[str, Any] | None:
    binding = _current_binding(engine)
    if binding is not None:
        return binding.context
    return None


def current_diagnostics_store(engine: Any) -> Any | None:
    binding = _current_binding(engine)
    if binding is not None and binding.diagnostics_store is not None:
        return binding.diagnostics_store
    return getattr(engine, "_turn_diagnostics_store", None)


def request_id(engine: Any) -> str:
    context = current_request_context(engine)
    if context is None:
        return ""
    return str(context.get("request_id") or "").strip()


def current_time_to_first_visible_token_ms(engine: Any) -> float:
    """Measured time to first visible token for the engine's request in flight.

    Read from the turn diagnostics store so every local engine reports the
    same client-side measurement to usage history. Best-effort: ``0`` when no
    store is bound, the request snapshot is missing, or the value is
    not a positive finite number.
    """
    store = current_diagnostics_store(engine)
    active_request_id = request_id(engine)
    if store is None or not active_request_id or not hasattr(store, "get_snapshot_for_request"):
        return 0
    try:
        snapshot = store.get_snapshot_for_request(active_request_id)
        if not isinstance(snapshot, dict):
            return 0
        observed_request_id = str(snapshot.get("request_id") or "")
        if observed_request_id and observed_request_id != active_request_id:
            return 0
        value = float(snapshot.get("time_to_first_visible_token_ms") or 0)
    except Exception:  # noqa: BLE001  # Diagnostics are best-effort and must not break generation.
        return 0
    return value if math.isfinite(value) and value > 0 else 0


def debug_option_enabled(engine: Any, key: str) -> bool:
    context = current_request_context(engine)
    if context is None:
        return False
    debug_options = context.get("debug_options")
    return isinstance(debug_options, dict) and debug_options.get(key) is True


def current_app_profile_behavior(engine: Any) -> dict[str, Any]:
    context = current_request_context(engine)
    if context is None:
        return {}
    behavior = context.get("app_profile_behavior")
    return dict(behavior) if isinstance(behavior, dict) else {}


def effective_temperature(engine: Any, requested_temperature: float) -> float:
    behavior = current_app_profile_behavior(engine)
    override = behavior.get("temperature")
    if isinstance(override, (int, float)):
        return float(override)
    return requested_temperature


def effective_top_k(engine: Any) -> int | None:
    behavior = current_app_profile_behavior(engine)
    override = behavior.get("top_k")
    if isinstance(override, (int, float)):
        candidate = int(override)
        if candidate > 0:
            return candidate
    return None


def _bounded_float_from_behavior(
    engine: Any,
    key: str,
    *,
    min_value: float,
    max_value: float,
    exclusive_min: bool = False,
) -> float | None:
    behavior = current_app_profile_behavior(engine)
    override = behavior.get(key)
    if not isinstance(override, (int, float)):
        return None
    candidate = float(override)
    if exclusive_min:
        if not (min_value < candidate <= max_value):
            return None
    elif not (min_value <= candidate <= max_value):
        return None
    return candidate


def effective_top_p(engine: Any) -> float | None:
    return _bounded_float_from_behavior(
        engine,
        "top_p",
        min_value=0.0,
        max_value=1.0,
    )


def effective_min_p(engine: Any) -> float | None:
    return _bounded_float_from_behavior(
        engine,
        "min_p",
        min_value=0.0,
        max_value=1.0,
    )


def effective_presence_penalty(engine: Any) -> float | None:
    return _bounded_float_from_behavior(
        engine,
        "presence_penalty",
        min_value=-2.0,
        max_value=2.0,
    )


def effective_repeat_penalty(engine: Any) -> float | None:
    return _bounded_float_from_behavior(
        engine,
        "repeat_penalty",
        min_value=0.0,
        max_value=2.0,
        exclusive_min=True,
    )


def effective_sampler(
    engine: Any,
    requested_temperature: float,
    *,
    thinking: bool,
) -> dict[str, float | int | None]:
    """Resolve a mode preset, falling back to the legacy per-field behavior."""

    behavior = current_app_profile_behavior(engine)
    preset_key = "thinking_sampler" if thinking else "instruct_sampler"
    preset = behavior.get(preset_key)
    if isinstance(preset, dict):
        return {
            "temperature": preset.get("temperature", requested_temperature),
            "top_k": preset.get("top_k"),
            "top_p": preset.get("top_p"),
            "min_p": preset.get("min_p"),
            "presence_penalty": preset.get("presence_penalty"),
            "repeat_penalty": preset.get("repeat_penalty"),
        }
    return {
        "temperature": effective_temperature(engine, requested_temperature),
        "top_k": effective_top_k(engine),
        "top_p": effective_top_p(engine),
        "min_p": effective_min_p(engine),
        "presence_penalty": effective_presence_penalty(engine),
        "repeat_penalty": effective_repeat_penalty(engine),
    }


def bind_chat_request_context(
    engine: Any,
    *,
    request_context: Any,
    runtime_config: Any,
    diagnostics_store: Any | None = None,
) -> None:
    if not hasattr(engine, "begin_request_context"):
        return
    engine.begin_request_context(
        request_id=str(getattr(request_context, "request_id", "") or "").strip(),
        trace_id=str(getattr(request_context, "trace_id", "") or "").strip() or None,
        diagnostics_store=diagnostics_store,
        debug_options=getattr(request_context, "debug_options", None),
        mode=getattr(request_context, "mode", None),
        agent_id=getattr(request_context, "agent_id", None),
        agent_depth=getattr(request_context, "agent_depth", 0),
        app_profile_behavior=build_app_profile_behavior(runtime_config),
    )
    if (context := current_request_context(engine)) is not None:
        context.update(getattr(request_context, "performance_request_fields", lambda: {})())
        context["session_id"] = str(getattr(request_context, "session_id", "") or "").strip()
        context["prompt_cache_key"] = prompt_cache_key_enabled(runtime_config)


def conversation_cache_key(engine: Any, route: str, account: str = "") -> str | None:
    """A stable key per conversation for a provider's prompt cache (row 230), or ``None``.

    OpenAI routes the requests that share it to the same cache, so a chat's next turn and
    its compaction summary read what the last request wrote. It is a hash: no session id
    leaves the machine. A sub-agent mixes in its own id, since its prefix differs. A turn's
    own agent is named after its request, so mixing that in would give every turn a new key.
    ``route`` names the sign-in used: an API key and the ChatGPT sign-in share no cache, and
    one key for both would tell OpenAI that the two accounts are one person's (JB-600).
    ``account`` is what that sign-in is known by to the provider itself; it salts the hash, so
    two API keys or two ChatGPT accounts used in one chat send different keys as well.
    """
    context = current_request_context(engine) or {}
    if context.get("prompt_cache_key") is False:  # JENNY_ENABLE_PROMPT_CACHE_KEY=0
        return None
    session = str(context.get("session_id") or "").strip()
    if not session:
        return None
    agent = str(context.get("agent_id") or "").strip()
    if agent.startswith(("main@", "helper@")):
        agent = ""
    message = f"jenny-prompt-cache|{route}|{session}|{agent}".encode()
    digest = hmac.new(account.encode(), message, hashlib.sha256).hexdigest()
    return f"jenny-{digest[:40]}"


def clear_chat_request_context(engine: Any, *, request_id: str) -> None:
    if not hasattr(engine, "clear_request_context"):
        return
    engine.clear_request_context(request_id=request_id)


@contextmanager
def scoped_chat_request_context(
    engine: Any,
    *,
    request_context: Any,
    runtime_config: Any,
    diagnostics_store: Any | None = None,
):
    """Bind a nested engine context and restore the previous binding exactly."""

    previous = _ACTIVE_REQUEST_BINDING.get()
    bind_chat_request_context(
        engine,
        request_context=request_context,
        runtime_config=runtime_config,
        diagnostics_store=diagnostics_store,
    )
    try:
        yield
    finally:
        clear_chat_request_context(
            engine,
            request_id=str(getattr(request_context, "request_id", "") or "").strip(),
        )
        _ACTIVE_REQUEST_BINDING.set(previous)


_PROVIDER_CALL_PURPOSE_KEY = "provider_call_purpose"


def set_next_provider_call_purpose(engine: Any, purpose: str) -> None:
    """Tag the NEXT provider call this engine makes for turn diagnostics.

    Consumed once by the engine's ``_record_provider_request``; a turn's
    internal reasoning summary or checkpoint continuation is then recorded as
    such instead of masquerading as the user-visible answer. No-op without an
    active request binding (unit tests, non-local engines).
    """
    binding = _current_binding(engine)
    if binding is None:
        return
    binding.context[_PROVIDER_CALL_PURPOSE_KEY] = str(purpose or "").strip()


_THINKING_BUDGET_SCALE_KEY = "thinking_budget_scale"


def set_thinking_budget_scale(engine: Any, scale: float | None) -> None:
    """Scale the thinking-guard budget of the generation now starting.

    The router sets it at the start of every tool-loop generation (``None``
    clears it), so the engine's guard and the router's guard for one call read
    the same value. A thinking-budget continuation leg gets a fraction of the
    first leg's budget (session review F1, 2026-11-11). No-op without an
    active request binding.
    """
    binding = _current_binding(engine)
    if binding is None:
        return
    if scale is None or not math.isfinite(scale) or not 0 < scale < 1:
        binding.context.pop(_THINKING_BUDGET_SCALE_KEY, None)
    else:
        binding.context[_THINKING_BUDGET_SCALE_KEY] = float(scale)


def thinking_budget_scale(engine: Any) -> float:
    """The scale set by :func:`set_thinking_budget_scale`, or 1.0."""
    binding = _current_binding(engine)
    if binding is None:
        return 1.0
    value = binding.context.get(_THINKING_BUDGET_SCALE_KEY)
    return float(value) if isinstance(value, float) and 0 < value < 1 else 1.0


_THINKING_ACTION_LOOP_CHECK_KEY = "thinking_action_loop_check"


def set_thinking_action_loop_check(engine: Any, enabled: bool) -> None:
    """Enable or disable the opt-in short-action-declaration loop detector (row 258)."""
    binding = _current_binding(engine)
    if binding is None:
        return
    if enabled:
        binding.context[_THINKING_ACTION_LOOP_CHECK_KEY] = True
    else:
        binding.context.pop(_THINKING_ACTION_LOOP_CHECK_KEY, None)


def thinking_action_loop_check(engine: Any) -> bool:
    """Whether the opt-in action-loop detector is active for this generation."""
    binding = _current_binding(engine)
    if binding is None:
        return False
    return binding.context.get(_THINKING_ACTION_LOOP_CHECK_KEY) is True


def consume_provider_call_purpose(engine: Any) -> str | None:
    """Pop the purpose set by :func:`set_next_provider_call_purpose`, if any."""
    binding = _current_binding(engine)
    if binding is None:
        return None
    value = binding.context.pop(_PROVIDER_CALL_PURPOSE_KEY, None)
    text = str(value or "").strip()
    return text or None
