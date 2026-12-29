"""Per-request runtime context for the tool loop.

``LoopRuntime`` is an explicit dependency passed to ``run_tool_loop()`` --
not a global, not a ContextVar. It carries the event sink, optional
deadline state, and a lock for safe event emission.
"""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Callable, Mapping

from sidecar.ai.routing.loop_events import LoopEvent
from sidecar.ai.routing.tool_observation import (
    ToolObservationEvent,
    ToolObservationStore,
    micro_read_target,
    tool_argument_fingerprint,
)
from sidecar.runtime.chat_models import TerminalChatStateError
from sidecar.runtime.multiplexer import TurnCancellationHandle
from sidecar.runtime.turn_state import (
    TERMINAL_SUBCODE_TIMEOUT_TURN,
    TURN_STATE_TIMEOUT,
)

if TYPE_CHECKING:
    from sidecar.ai.routing.tool_resource_deferral import BeforeToolDispatchContinuation


def _noop_emit(_event: LoopEvent) -> None:
    """Default no-op emitter for non-streaming callers and tests."""


@dataclass
class LoopRuntime:
    """Per-request runtime context for the tool loop."""

    emit: Callable[[LoopEvent], None] = _noop_emit
    request_id: str = ""
    recall_history: dict[str, tuple[str, str, bool]] = field(default_factory=dict, repr=False)
    logical_turn_id: str | None = None
    trace_id: str = ""
    session_id: str = ""
    notification_writer: Callable[[dict[str, Any]], None] | None = None
    electron_tool_writer: Callable[[dict[str, Any]], None] | None = None
    electron_tool_reader: Callable[[float], dict[str, Any]] | None = None
    electron_tool_reader_factory: Callable[..., Callable[[float], dict[str, Any]]] | None = None
    operation_admission: Callable[..., dict[str, Any]] | None = None
    inference_admission: Callable[[Any], Any] | None = None
    continuation_checkpoint: (
        Callable[[BeforeToolDispatchContinuation], Mapping[str, Any]] | None
    ) = None
    continuation_resume: Callable[..., Any] | None = None
    max_iterations: int = 8
    # Absolute iteration numbering for this run starts at ``iteration_base + 1``.
    # Non-zero only on approval-resume: the resumed loop must CONTINUE the
    # paused turn's numbering (not restart at 1) because streamed thinking/phase
    # identities embed ``current_iteration`` and must stay unique per turn.
    iteration_base: int = 0
    # The highest ``web:N`` citation given in this turn (web_citation_numbering). None until
    # the first web result, which seeds it from the turn's earlier tool messages (a resume).
    web_citation_high: int | None = None
    # The sites and addresses its task and web results named (helper_web_sources.py, JB-619).
    web_hosts: set[str] | None = None
    wall_clock_deadline: float | None = None
    chunk_inactivity_seconds: float = 120.0
    # Longer grace governing the wait for the FIRST streamed chunk only (which
    # also covers a model (re)load into VRAM). After the first chunk arrives,
    # ``chunk_inactivity_seconds`` governs every subsequent wait unchanged.
    model_load_grace_seconds: float = 300.0
    streaming: bool = False
    cancel_handle: TurnCancellationHandle | None = None
    current_iteration: int = 0
    completion_reason: str | None = None
    phase_events_enabled: bool = True
    observation_store: ToolObservationStore | None = None
    request_context: Any | None = None
    # Pixels never enter outcomes, events, or persisted messages.
    preview_images: dict[str, Any] = field(default_factory=dict, repr=False)
    # The most tokens one of them takes on this turn's engine (set before each generation).
    image_token_limit: int = 4096
    # Row 237: transient Electron worktree transition consumed by the tool loop.
    pending_worktree_transition: dict[str, Any] | None = field(default=None, repr=False)
    # Row 237: initial ExecutionContext under which system_prompt/leading overlays
    # were rendered when a mid-turn worktree switch changes execution_context.
    prompt_execution_context: Any | None = field(default=None, repr=False)
    sub_agent_slot_allocator: Any | None = None
    tool_call_limit: int | None = None
    provider_cost_expected: bool = False
    tool_calls_consumed: int = 0
    quota_registry: Any | None = field(default=None, repr=False)
    quota_discipline_enabled: bool | None = None
    # TURN-scoped de-collision namespace for canonical tool-call ids. The
    # synthetic id formula is a pure function of (request_id, provider,
    # position, tool_name) -- all turn-constant or per-generation -- so two
    # iterations that call the same tool at the same ordinal mint BYTE-IDENTICAL
    # ids (the ordinary "read file A, then read file B" local-model shape).
    # Threading this set through ``canonicalize_tool_calls`` makes
    # ``safe_unique_tool_call_id`` rename the second occurrence deterministically
    # instead of letting it overwrite the first iteration's durable
    # tool_use/tool_result rows.
    turn_call_ids: set[str] = field(default_factory=set)
    # Set once the ids already in the conversation joined ``turn_call_ids`` (row 230 audit):
    # an id-less engine minted ``call_1`` every turn, so a later turn's id matched an older
    # row's and the cold-trim mark and the mid-turn snapshot cut resolved to the wrong one.
    history_call_ids_seeded: bool = False
    emitted_tool_calls: dict[str, dict[str, Any]] = field(default_factory=dict)
    tool_result_emitted_call_ids: set[str] = field(default_factory=set)
    # Most-recent iteration's visible-text deltas buffered without flushing
    # (the "preamble + tool_calls" shape). Drained by ``StopController``-driven
    # aborts in ``tool_loop.run_tool_loop`` so users see the partial answer
    # instead of just the stop-reason stub.
    last_iteration_unflushed: list[str] = field(default_factory=list)
    # REQUEST-SCOPED memo for the ephemeral ``context.usage`` meter stream: the
    # last emitted (used, threshold, window) triple, so an unchanged reading is
    # not re-sent. ``LoopRuntime`` is per-request, so this cannot leak across
    # turns; it is deliberately NOT a high-water mark (compaction legitimately
    # lowers the used figure mid-turn and the ring must follow it down).
    context_usage_memo: tuple[int, int, int] | None = None
    # Set by ``generation_runtime`` when the stream-inactivity watchdog fires so
    # ``tool_loop`` can build a phase-accurate user message: "model_load" (the
    # first chunk never arrived — the (re)load itself exceeded the grace) vs
    # "inactivity" (the model started, then stalled between tokens). ``None``
    # means no stall fired this turn.
    stall_phase: str | None = None
    # True when the engine was still reporting liveness activity through the
    # silence that tripped the watchdog (generation_runtime_stream_phases).
    stall_engine_was_active: bool = False
    # Thinking-budget checkpoint carry-forward applied on the next streamed
    # generation call and cleared immediately when consumed (tool_loop_finalize
    # -> generation_runtime_stream_state).
    next_reasoning_phase_summary: str | None = None
    next_thinking_budget_scale: float | None = None
    # Deadline time sources. Injectable because Windows' default monotonic
    # clock (GetTickCount64) has 15.625ms resolution: real-clock tests with
    # sub-tick deadlines quantize nondeterministically under load, so tests
    # supply a fake clock/sleep pair to make deadline decisions exact.
    clock: Callable[[], float] = field(default=time.monotonic, repr=False)
    sleep: Callable[[float], None] = field(default=time.sleep, repr=False)
    # Row 166: the ledger a helper shares with its parent, or the one a request/response method
    # reads back; a turn's own is made on first use (auxiliary_usage).
    auxiliary_ledger: Any | None = field(default=None, repr=False)
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)
    # call_id -> (the emitted arguments object, its fingerprint): emitted
    # arguments are immutable, so every audit of one call hashes them once.
    _argument_fingerprints: dict[str, tuple[Any, str]] = field(
        default_factory=dict, repr=False
    )

    def _preview_context_tokens(self, messages: list[Any]) -> int:
        """Release compacted observations before reserving their context cost."""
        from sidecar.ai.routing.preview_vision import (  # lazy preview path
            preview_token_cost,
            prune_previews,
        )

        prune_previews(self, messages)
        return preview_token_cost(self)

    def _trim_preview_images_for_budget(
        self,
        messages: list[Any],
        *,
        budget: Any = None,
        num_tools: int = 0,
        release_all: bool = False,
    ) -> int:
        """Batch-trim older supplied screenshots when they outgrow their context share."""
        if not self.preview_images:
            return 0
        try:
            from sidecar.ai.routing.preview_vision import (  # lazy preview path
                PREVIEW_BATCH_EVICT_KEEP,
                preview_image_token_budget,
                trim_preview_images,
            )

            if release_all:
                return trim_preview_images(
                    self,
                    messages,
                    token_budget=0,
                    keep_supplied=0,
                    reason="compaction_headroom",
                )
            return trim_preview_images(
                self,
                messages,
                token_budget=preview_image_token_budget(budget, num_tools),
                keep_supplied=PREVIEW_BATCH_EVICT_KEEP,
            )
        except Exception:  # noqa: BLE001 - preview trimming must never break the tool loop
            logging.getLogger("sidecar.ai.routing.tool_loop").warning(
                "Preview image trimming failed; continuing.", exc_info=True
            )
            return 0

    def _release_preview_headroom(
        self,
        messages: list[Any],
        *,
        base_budget: Any,
        preview_tokens: int,
    ) -> tuple[Any, int] | None:
        """Drop supplied screenshots to recover headroom before full compaction."""
        if preview_tokens <= 0 or not self._trim_preview_images_for_budget(
            messages, release_all=True
        ):
            return None
        after = self._preview_context_tokens(messages)
        updated_budget = base_budget.with_reserved_tokens(after) if after else base_budget
        return updated_budget, max(0, preview_tokens - after)

    def emit_safe(self, event: LoopEvent) -> None:
        """Emit an event while serializing cross-thread producers."""
        with self._lock:
            self.emit(event)

    def ensure_tool_call_budget(self, configured_limit: int) -> None:
        """Initialize the request-owned cumulative tool budget once."""

        with self._lock:
            if self.tool_call_limit is None:
                self.tool_call_limit = max(1, int(configured_limit))
            self.tool_calls_consumed = min(
                max(0, int(self.tool_calls_consumed)),
                self.tool_call_limit,
            )

    def raise_tool_call_limit(self, limit: int) -> None:
        """Widen a started budget to ``limit``; never shrinks it and never starts one."""

        with self._lock:
            if self.tool_call_limit is not None and int(limit) > self.tool_call_limit:
                self.tool_call_limit = int(limit)

    def reserve_tool_calls(self, requested: int) -> int:
        """Reserve up to the remaining cumulative budget and return the admitted count."""

        with self._lock:
            if self.tool_call_limit is None:
                raise RuntimeError("tool call budget is not initialized")
            remaining = max(self.tool_call_limit - self.tool_calls_consumed, 0)
            admitted = min(max(0, int(requested)), remaining)
            self.tool_calls_consumed += admitted
            return admitted

    @property
    def remaining_tool_calls(self) -> int:
        with self._lock:
            if self.tool_call_limit is None:
                return 0
            return max(self.tool_call_limit - self.tool_calls_consumed, 0)

    def record_tool_executing(
        self,
        *,
        call_id: str,
        tool_name: str,
        arguments: dict[str, Any] | None = None,
    ) -> None:
        normalized_call_id = str(call_id or "").strip()
        if not normalized_call_id:
            return
        with self._lock:
            if normalized_call_id in self.emitted_tool_calls:
                return
            self.emitted_tool_calls[normalized_call_id] = {
                "call_id": normalized_call_id,
                "tool_name": str(tool_name or "").strip(),
                "arguments": dict(arguments or {}),
            }

    def record_tool_result(self, call_id: str) -> None:
        normalized_call_id = str(call_id or "").strip()
        if not normalized_call_id:
            return
        with self._lock:
            self.tool_result_emitted_call_ids.add(normalized_call_id)

    def pending_tool_executions(self) -> tuple[dict[str, Any], ...]:
        with self._lock:
            return tuple(
                dict(record)
                for call_id, record in self.emitted_tool_calls.items()
                if call_id not in self.tool_result_emitted_call_ids
            )

    def observe(self, event: ToolObservationEvent) -> None:
        """Record a Phase-6 audit event; failures must never break the turn.

        Mirrors the ``emit_safe`` guard pattern: if no observation store is
        wired, this is a no-op. Any exception raised by the store is
        swallowed — audit emissions are diagnostic-only and must not
        propagate into routing-layer control flow.
        """
        store = self.observation_store
        if store is None:
            return
        try:
            store.record(event)
        except Exception:  # noqa: BLE001  # telemetry
            return

    def audit(self, kind: str, **fields: Any) -> None:
        """Emit a Phase-6 audit event without callers building the DTO.

        Skips the dataclass allocation entirely when no store is wired,
        which matters on the streaming hot path. Wraps construction in
        ``try/except`` so a malformed kwarg cannot break the turn.
        """
        if self.observation_store is None:
            return
        try:
            call_id = str(fields.get("tool_call_id") or "").strip()
            if call_id:
                if "_argument_fingerprint" not in fields:
                    fingerprint = self.argument_fingerprint(call_id)
                    if fingerprint is not None:
                        fields["_argument_fingerprint"] = fingerprint
                if "_micro_read_target" not in fields:
                    target = self.micro_read_target_for_call(call_id)
                    if target:
                        fields["_micro_read_target"] = target
            event = ToolObservationEvent(
                kind=kind,
                request_id=self.request_id,
                **fields,
            )
        except Exception:  # noqa: BLE001  # telemetry
            return
        self.observe(event)

    def argument_fingerprint(self, call_id: str) -> str | None:
        """Memoized ``tool_argument_fingerprint`` of an emitted call's arguments."""
        with self._lock:
            emitted_call = self.emitted_tool_calls.get(call_id)
            arguments = emitted_call.get("arguments") if isinstance(emitted_call, dict) else None
            cached = self._argument_fingerprints.get(call_id)
        if arguments is None:
            return None
        if cached is not None and cached[0] is arguments:
            return cached[1]
        fingerprint = tool_argument_fingerprint(arguments)
        with self._lock:
            self._argument_fingerprints[call_id] = (arguments, fingerprint)
        return fingerprint

    def micro_read_target_for_call(self, call_id: str) -> str:
        """Return the normalized micro-read path for an emitted call, if any."""
        with self._lock:
            emitted_call = self.emitted_tool_calls.get(call_id)
            if not isinstance(emitted_call, dict):
                return ""
            tool_name = emitted_call.get("tool_name")
            arguments = emitted_call.get("arguments")
        return micro_read_target(tool_name, arguments)

    @property
    def cancelled(self) -> bool:
        return self.cancel_handle.cancelled if self.cancel_handle is not None else False

    def auxiliary_usage(self) -> Any:
        """The request's ledger of model calls that are not its own replies."""
        with self._lock:
            if self.auxiliary_ledger is None:
                from sidecar.ai.routing.auxiliary_usage import AuxiliaryUsageLedger

                self.auxiliary_ledger = AuxiliaryUsageLedger(self.emit_safe)
            return self.auxiliary_ledger

    @property
    def is_sub_agent(self) -> bool:
        return int(getattr(self.request_context, 'agent_depth', 0) or 0) > 0

    @property
    def is_in_process_child(self) -> bool:
        """A helper inside its parent's turn; one with its own chat reports on its own turn."""
        return self.is_sub_agent and getattr(self.request_context, 'runtime_helper', None) is None

    def report_generation_usage(
        self, usage: Any | None, latest: Any | None, config: Any = None
    ) -> None:
        """Count a child's call and emit its accounting to the live-activity projection."""
        if self.is_in_process_child:
            self.auxiliary_usage().note("helper", latest, config)
        if self.streaming and self.is_sub_agent:
            from sidecar.ai.routing.loop_events import GenerationUsageEvent

            self.emit(GenerationUsageEvent(usage=usage, output_reported=any(
                getattr(latest, key, None) is not None for key in ('output_tokens', 'total_tokens')
            )))

    def raise_if_cancelled(self) -> None:
        if self.cancel_handle is None:
            return
        self.cancel_handle.raise_if_cancelled()

    def raise_if_deadline_exceeded(
        self,
        *,
        terminal_subcode: str = TERMINAL_SUBCODE_TIMEOUT_TURN,
        message: str = "chat.send wall-clock deadline exceeded",
    ) -> None:
        remaining = self.remaining_wall_clock_seconds()
        if remaining is None or remaining > 0:
            return
        raise TerminalChatStateError(
            status=TURN_STATE_TIMEOUT,
            message=message,
            terminal_subcode=terminal_subcode,
        )

    def raise_if_interrupted(
        self,
        *,
        terminal_subcode: str = TERMINAL_SUBCODE_TIMEOUT_TURN,
        message: str = "chat.send wall-clock deadline exceeded",
    ) -> None:
        """Raise the request's canonical cancellation or deadline terminal state."""

        self.raise_if_cancelled()
        self.raise_if_deadline_exceeded(
            terminal_subcode=terminal_subcode,
            message=message,
        )

    def remaining_wall_clock_seconds(self, *, now: float | None = None) -> float | None:
        if self.wall_clock_deadline is None:
            return None
        current = self.clock() if now is None else float(now)
        return self.wall_clock_deadline - current

    def tool_timeout_seconds(self, configured_timeout_seconds: float) -> float:
        configured = max(0.0, float(configured_timeout_seconds))
        remaining = self.remaining_wall_clock_seconds()
        if remaining is None:
            return configured
        return min(configured, max(0.0, remaining))

    def wait_interruptibly(
        self,
        delay_seconds: float,
        *,
        terminal_subcode: str = TERMINAL_SUBCODE_TIMEOUT_TURN,
        message: str = "chat.send wall-clock deadline exceeded",
    ) -> None:
        """Wait no longer than the request deadline and remain cancellation-aware."""

        self.raise_if_interrupted(
            terminal_subcode=terminal_subcode,
            message=message,
        )
        delay = max(0.0, float(delay_seconds))
        remaining = self.remaining_wall_clock_seconds()
        if remaining is not None:
            delay = min(delay, max(0.0, remaining))
        if self.cancel_handle is not None:
            self.cancel_handle.wait(delay)
        elif delay > 0:
            self.sleep(delay)
        self.raise_if_interrupted(
            terminal_subcode=terminal_subcode,
            message=message,
        )
