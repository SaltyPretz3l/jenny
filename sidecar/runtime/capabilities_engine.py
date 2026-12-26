"""The engine half of an initialize answer, and the load of the second stack slot (row 212)."""

from __future__ import annotations

from typing import Any, Callable

from sidecar.ai.container import BrainContainer
from sidecar.ai.container_slots import SECOND_SLOT
from sidecar.protocol import STACK_SLOT_PARAM
from sidecar.runtime.local_engine.load_failure import load_failure_listener
from sidecar.runtime.local_engine.snapshot import (
    active_app_profile_payload,
    active_model_capabilities_payload,
    build_local_runtime_payload,
    derive_legacy_runtime_aliases,
)
from sidecar.runtime.provider_capability_profile import provider_capability_profiles_payload


def engine_result(stack: Any) -> dict[str, Any]:
    """What an initialize answers about the engine it loaded."""
    engine_fallback = None
    if stack.engine_fallback_from:
        engine_fallback = {
            "requested_engine": stack.engine_fallback_from,
            "reason": stack.engine_fallback_reason or "Engine initialization failed",
        }
    local_runtime = build_local_runtime_payload(
        runtime_config=stack.config,
        engine=stack.engine,
        engine_fallback=engine_fallback,
    )
    return {
        "provider_capability_profiles": provider_capability_profiles_payload(
            getattr(stack, "provider_capability_profiles", None),
        ),
        "local_runtime": local_runtime,
        **derive_legacy_runtime_aliases(
            local_runtime=local_runtime,
            active_app_profile=active_app_profile_payload(stack.config),
            active_model_capabilities=active_model_capabilities_payload(stack.engine),
        ),
    }


def initialize_second_result(
    params: Any,
    *,
    brain_container: BrainContainer,
    progress_callback: Callable[[dict[str, Any]], None] | None,
    notification_writer: Callable[[dict[str, Any]], None],
) -> dict[str, Any]:
    """Load the second stack (row 212) and describe its engine only.

    The policy latches, negotiated chat capabilities, helper control, logging, telemetry and owned
    process settings are the process's own; they follow the first stack and are left alone here.
    """
    from sidecar.runtime.capabilities import _runtime_initialize_config, initialize_secrets

    stack = brain_container.configure(
        _runtime_initialize_config(params),
        secrets=initialize_secrets(params),
        progress_callback=progress_callback,
        load_failure_callback=load_failure_listener(notification_writer),
    )
    return {STACK_SLOT_PARAM: SECOND_SLOT, **engine_result(stack)}
