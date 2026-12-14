"""Shared request-context, sampler, and reasoning forwarders for local engines.

Both ``OllamaEngine`` and ``VLLMEngine`` inherit this mixin through their
telemetry mixins, keeping engine hubs under the leaf import-fan-out cap and
deferred off the sidecar startup graph.
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

from sidecar.runtime.local_engine.reasoning import (
    create_request_reasoning_parser as _create_shared_reasoning_parser,
)
from sidecar.runtime.local_engine.reasoning import (
    extract_request_reasoning as _extract_shared_reasoning,
)
from sidecar.runtime.local_engine.reasoning import (
    log_reasoning_parser_fallback as _log_shared_reasoning_parser_fallback,
)
from sidecar.runtime.local_engine.request_context import (
    clear_request_context as _clear_shared_request_context,
)
from sidecar.runtime.local_engine.request_context import (
    current_app_profile_behavior as _shared_current_app_profile_behavior,
)
from sidecar.runtime.local_engine.request_context import (
    current_request_context as _shared_current_request_context,
)
from sidecar.runtime.local_engine.request_context import (
    current_time_to_first_visible_token_ms,
)
from sidecar.runtime.local_engine.request_context import (
    debug_option_enabled as _shared_debug_option_enabled,
)
from sidecar.runtime.local_engine.request_context import (
    effective_min_p as _shared_effective_min_p,
)
from sidecar.runtime.local_engine.request_context import (
    effective_presence_penalty as _shared_effective_presence_penalty,
)
from sidecar.runtime.local_engine.request_context import (
    effective_repeat_penalty as _shared_effective_repeat_penalty,
)
from sidecar.runtime.local_engine.request_context import (
    effective_sampler as _shared_effective_sampler,
)
from sidecar.runtime.local_engine.request_context import (
    effective_temperature as _shared_effective_temperature,
)
from sidecar.runtime.local_engine.request_context import (
    effective_top_k as _shared_effective_top_k,
)
from sidecar.runtime.local_engine.request_context import (
    effective_top_p as _shared_effective_top_p,
)
from sidecar.runtime.local_engine.request_context import (
    install_request_context as _install_shared_request_context,
)
from sidecar.runtime.local_engine.request_context import (
    request_id as _shared_request_id,
)

if TYPE_CHECKING:
    from sidecar.runtime.vllm_engine_support import (
        DelimitedReasoningParser,
        ReasoningExtraction,
    )


class _LocalEngineCommonMixin:
    """Request context, sampler, reasoning-parser, and store hooks for local engines."""

    _ENGINE_TYPE: str
    _REQUEST_CONTEXT_TRACKED_FLAGS: tuple[str, ...] = (
        "first_chunk_logged",
        "reasoning_parser_logged",
    )
    model_name: str | None
    _turn_diagnostics_store: Any | None
    _provider_capability_profile_store: Any | None

    def _reasoning_logger(self) -> logging.Logger:
        return logging.getLogger(type(self).__module__)

    def set_turn_diagnostics_store(self, store: Any | None) -> None:
        self._turn_diagnostics_store = store

    def set_provider_capability_profile_store(self, store: Any | None) -> None:
        self._provider_capability_profile_store = store

    def begin_request_context(  # noqa: PLR0913 - engine request-context contract.
        self,
        *,
        request_id: str,
        trace_id: str | None = None,
        diagnostics_store: Any | None = None,
        debug_options: dict[str, Any] | None = None,
        mode: str | None = None,
        agent_id: str | None = None,
        agent_depth: int = 0,
        app_profile_behavior: dict[str, Any] | None = None,
    ) -> None:
        _install_shared_request_context(
            self,
            request_id=request_id,
            trace_id=trace_id,
            diagnostics_store=diagnostics_store,
            debug_options=debug_options,
            mode=mode,
            agent_id=agent_id,
            agent_depth=agent_depth,
            app_profile_behavior=app_profile_behavior,
            tracked_flags=self._REQUEST_CONTEXT_TRACKED_FLAGS,
        )

    def clear_request_context(self, *, request_id: str | None = None) -> None:
        _clear_shared_request_context(self, request_id=request_id)

    def _current_request_context(self) -> dict[str, Any] | None:
        return _shared_current_request_context(self)

    def _current_app_profile_behavior(self) -> dict[str, Any]:
        return _shared_current_app_profile_behavior(self)

    def _request_id(self) -> str:
        return _shared_request_id(self)

    def _debug_option_enabled(self, key: str) -> bool:
        return _shared_debug_option_enabled(self, key)

    def _current_time_to_first_token_ms(self) -> float:
        return current_time_to_first_visible_token_ms(self)

    def _effective_temperature(self, requested_temperature: float) -> float:
        return _shared_effective_temperature(self, requested_temperature)

    def _effective_top_k(self) -> int | None:
        return _shared_effective_top_k(self)

    def _effective_top_p(self) -> float | None:
        return _shared_effective_top_p(self)

    def _effective_min_p(self) -> float | None:
        return _shared_effective_min_p(self)

    def _effective_presence_penalty(self) -> float | None:
        return _shared_effective_presence_penalty(self)

    def _effective_repeat_penalty(self) -> float | None:
        return _shared_effective_repeat_penalty(self)

    def _effective_sampler(
        self,
        requested_temperature: float,
        *,
        thinking: bool,
    ) -> dict[str, float | int | None]:
        return _shared_effective_sampler(
            self,
            requested_temperature,
            thinking=thinking,
        )

    def _create_request_reasoning_parser(self) -> DelimitedReasoningParser | None:
        return _create_shared_reasoning_parser(self._current_app_profile_behavior())

    def _extract_request_reasoning(
        self,
        text: str,
        *,
        parser_mode: str,
    ) -> ReasoningExtraction | None:
        return _extract_shared_reasoning(
            text,
            app_profile_behavior=self._current_app_profile_behavior(),
            parser_mode=parser_mode,
            logger=self._reasoning_logger(),
            context=self._current_request_context(),
            engine_type=self._ENGINE_TYPE,
            model_name=self.model_name,
        )

    def _log_reasoning_parser_fallback(
        self,
        *,
        parser_mode: str,
        reasoning_chars: int,
        visible_chars: int,
    ) -> None:
        _log_shared_reasoning_parser_fallback(
            logger=self._reasoning_logger(),
            context=self._current_request_context(),
            engine_type=self._ENGINE_TYPE,
            model_name=self.model_name,
            app_profile_behavior=self._current_app_profile_behavior(),
            parser_mode=parser_mode,
            reasoning_chars=reasoning_chars,
            visible_chars=visible_chars,
        )
