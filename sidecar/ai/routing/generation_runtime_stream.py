"""Streamed tool-call generation extracted from the generation-runtime hub.

Owns ``stream_generate_with_tools`` and its exclusive stream-reader helper
cluster. Hub-defined and monkeypatched dependencies are resolved late-bound
through ``sidecar.ai.routing.generation_runtime`` so the test suite's patches
on the hub module object keep working. The generation's shared emit state
lives in ``generation_runtime_stream_state`` and its named phases and chunk
handlers in ``generation_runtime_stream_phases``; both read this module's names
(including the ones tests patch here) at call time.
"""

from __future__ import annotations

import logging
import queue
import threading
import time
from collections.abc import Callable
from contextlib import suppress
from contextvars import copy_context
from dataclasses import dataclass
from typing import Any

from sidecar.ai import engine_liveness as _engine_liveness
from sidecar.ai import error_codes as _error_codes
from sidecar.ai import thinking_guard as _thinking_guard
from sidecar.ai.engines import engine_events as _engine_events
from sidecar.ai.engines.admitted import mark_provider_cleanup_uncertain
from sidecar.ai.routing import generation_runtime_stream_phases as _phases
from sidecar.ai.routing import generation_runtime_stream_state as _turn_state
from sidecar.ai.tools import models as _tool_models

# Emit under the generation-runtime hub's logger name (not this module's) so
# the streamed-generation log records keep their pre-split logger identity —
# ``caplog.at_level(logger="sidecar.ai.routing.generation_runtime")`` in the
# test suite gates the guard-trip/sampler INFO records on exactly that name.
logger = logging.getLogger("sidecar.ai.routing.generation_runtime")

CMP_LOOP_ENGINE_STALLED = _error_codes.CMP_LOOP_ENGINE_STALLED
CMP_LOOP_GENERATION_FAILED = _error_codes.CMP_LOOP_GENERATION_FAILED
CMP_LOOP_INVALID_TOOL_CALL = _error_codes.CMP_LOOP_INVALID_TOOL_CALL
CMP_RESOURCE_EXCEEDED = _error_codes.CMP_RESOURCE_EXCEEDED
CMP_STREAM_REASONING_ONLY = _error_codes.CMP_STREAM_REASONING_ONLY
EngineEvent = _engine_events.EngineEvent
ENGINE_EVENT_DONE = _engine_events.ENGINE_EVENT_DONE
ENGINE_EVENT_FAILED = _engine_events.ENGINE_EVENT_FAILED
ENGINE_EVENT_REASONING_DELTA = _engine_events.ENGINE_EVENT_REASONING_DELTA
ENGINE_EVENT_TEXT_DELTA = _engine_events.ENGINE_EVENT_TEXT_DELTA
ENGINE_EVENT_TOOL_CALL_BOUNDARY = _engine_events.ENGINE_EVENT_TOOL_CALL_BOUNDARY
ENGINE_EVENT_TOOL_CALL_COMPLETED = _engine_events.ENGINE_EVENT_TOOL_CALL_COMPLETED
ENGINE_EVENT_TOOL_CALL_DELTA = _engine_events.ENGINE_EVENT_TOOL_CALL_DELTA
ThinkingRepetitionGuard = _thinking_guard.ThinkingRepetitionGuard
resolve_thinking_budget_chars = _thinking_guard.resolve_thinking_budget_chars
THINKING_STATUS_EVENT_KIND = _thinking_guard.THINKING_STATUS_EVENT_KIND
GenerationResult = _tool_models.GenerationResult
StreamChunk = _tool_models.StreamChunk

_STREAM_READER_QUEUE_MAXSIZE = 32
_STREAM_READER_SHUTDOWN_GRACE_SECONDS = 0.5
_STREAM_CANCEL_POLL_SECONDS = 0.1
_STREAM_READER_CAP = 16
_PROVIDER_INTERRUPT_MESSAGE = "turn working-time limit exceeded during provider generation"

# Process-wide reader ownership. A wedged provider iterator retains its slot
# until its daemon reader actually exits, so sequential stalls cannot grow
# threads or engine-liveness generations without bound.
@dataclass
class _ZombieReaderStats:
    total: int = 0


_zombie_reader_count_lock = threading.Lock()
_zombie_reader_stats = _ZombieReaderStats()
_quarantined_reader_names: set[str] = set()
_live_stream_reader_count = 0


class _StreamReaderCapacityExceeded(RuntimeError):
    pass


def zombie_reader_count() -> int:
    """Return the running total of stream-reader cleanup timeouts."""
    with _zombie_reader_count_lock:
        return _zombie_reader_stats.total


def quarantined_reader_count() -> int:
    """Return readers still alive after their owner stopped awaiting them."""
    with _zombie_reader_count_lock:
        return len(_quarantined_reader_names)


def live_stream_reader_count() -> int:
    with _zombie_reader_count_lock:
        return _live_stream_reader_count


def _reserve_stream_reader_slot() -> bool:
    global _live_stream_reader_count  # noqa: PLW0603
    with _zombie_reader_count_lock:
        if _live_stream_reader_count >= _STREAM_READER_CAP:
            return False
        _live_stream_reader_count += 1
        return True


def _release_stream_reader_slot() -> None:
    global _live_stream_reader_count  # noqa: PLW0603
    with _zombie_reader_count_lock:
        _live_stream_reader_count = max(0, _live_stream_reader_count - 1)


def _reset_zombie_reader_count_for_tests() -> None:
    """Test-only: reset the zombie-reader counter for isolated assertions."""
    with _zombie_reader_count_lock:
        _zombie_reader_stats.total = 0
        _quarantined_reader_names.clear()

# Engine-liveness deferral (2026-07-11 RCA): Ollama buffers a tool call until
# it is fully parsed, so a model composing a multi-thousand-token write_file
# streams NOTHING for minutes while decoding healthily — the fixed silence
# window alone killed such a turn 3 seconds before its tool call completed.
# When the window expires but the shell's managed-engine capture stamped the
# liveness clock recently (sidecar/ai/engine_liveness.py), the watchdog defers
# the stall verdict and re-checks on a short interval; an absolute silence
# ceiling still bounds a pathological run (e.g. runaway decode that never
# yields a chunk). Deliberately constants, not config: the user-tunable knob
# stays ``chunk_inactivity_seconds`` — these are safety internals, and adding
# config fields would re-open the un-threaded-flag bug class across the four
# LoopRuntime construction sites.
_ENGINE_ACTIVITY_FRESH_SECONDS = 30.0
_ENGINE_LIVENESS_RECHECK_SECONDS = 30.0
_ENGINE_SILENCE_CEILING_SECONDS = 1800.0
# Bounded fallback ceiling when multiple generations share one managed server
# and only process-wide engine telemetry is available (prevents killing a
# healthy second slot mid-prefill/tool-compose while still bounding wedged slots).
_ENGINE_CONCURRENT_SILENCE_CEILING_SECONDS = 300.0


@dataclass(frozen=True)
class _StreamTerminal:
    result: Any


@dataclass(frozen=True)
class _StreamFailure:
    error: BaseException


class _StreamReader:
    def __init__(
        self, stream: Any, *, request_id: str | None = None, on_this_pc: bool = True
    ) -> None:
        self.queue: queue.Queue[StreamChunk | _StreamTerminal | _StreamFailure] = queue.Queue(
            maxsize=_STREAM_READER_QUEUE_MAXSIZE
        )
        self._stream = stream
        self._request_id = str(request_id or "").strip() or None
        # Closes the provider transport (cancels the stream-scoped handle);
        # generator.close() cannot interrupt a thread inside next(stream).
        self.abort_transport: Callable[[], None] | None = None
        self._stop = threading.Event()
        # A reader's lifetime IS a generation's flight time, so it carries the
        # engine-liveness generation accounting (the deferral is only sound
        # when a single generation can claim the process-wide activity clock).
        # Accounting ends exactly once, on worker exit. A close request may leave
        # next(stream) wedged; retaining that generation prevents its engine
        # telemetry from being attributed to a later turn.
        # A cloud engine never stamps that clock, so its streams are not counted (row 212).
        self._generation_ended = not on_this_pc
        self._quarantine_recorded = False
        self._generation_lock = threading.Lock()
        worker_context = copy_context()
        if on_this_pc:
            _engine_liveness.begin_generation()
        self.thread = threading.Thread(
            target=worker_context.run,
            args=(self._worker,),
            name="router-stream-reader",
            daemon=True,
        )
        try:
            self.thread.start()
        except BaseException:
            self._end_generation_once()
            raise

    def _end_generation_once(self) -> None:
        with self._generation_lock:
            if self._generation_ended:
                return
            self._generation_ended = True
        _engine_liveness.end_generation(request_id=self._request_id)

    def _put(self, item: StreamChunk | _StreamTerminal | _StreamFailure) -> None:
        while not self._stop.is_set():
            try:
                self.queue.put(item, timeout=0.05)
                return
            except queue.Full:
                continue

    def _worker(self) -> None:
        try:
            while not self._stop.is_set():
                try:
                    chunk = next(self._stream)
                except StopIteration as stop:
                    self._put(_StreamTerminal(result=stop.value))
                    return
                if self._stop.is_set():
                    return
                self._put(chunk)
        except BaseException as error:  # noqa: BLE001
            if not self._stop.is_set():
                self._put(_StreamFailure(error=error))
        finally:
            self.close()
            quarantine_name = _reader_quarantine_name(threading.current_thread())
            with _zombie_reader_count_lock:
                _quarantined_reader_names.discard(quarantine_name)
            self._end_generation_once()
            _release_stream_reader_slot()

    def mark_quarantined_once(self) -> bool:
        with self._generation_lock:
            if self._quarantine_recorded:
                return False
            self._quarantine_recorded = True
            return True

    def close(self) -> None:
        self._stop.set()
        close = getattr(self._stream, "close", None)
        if callable(close):
            try:
                close()
            except Exception:  # noqa: BLE001 - provider close is best-effort.
                pass

    def join(self, timeout_seconds: float = 1.0) -> None:
        if self.thread.is_alive():
            self.thread.join(timeout=max(0.0, float(timeout_seconds)))


def _spawn_stream_reader(
    stream: Any, *, on_this_pc: bool = True
) -> _StreamReader:
    if not _reserve_stream_reader_slot():
        raise _StreamReaderCapacityExceeded("provider stream reader capacity exhausted")
    try:
        return _StreamReader(stream, on_this_pc=on_this_pc)
    except BaseException:
        _release_stream_reader_slot()
        raise


def _reader_quarantine_name(thread: threading.Thread) -> str:
    return f"{thread.name}:{thread.ident or 'pending'}"


def _close_stream_reader(reader: _StreamReader, *, runtime: Any, reason: str) -> None:
    reader.close()
    # Unblock a reader parked inside next(stream) by closing its transport. Off
    # this thread: a provider callback that blocks must not outlast the grace.
    abort_thread = None
    if reader.abort_transport is not None:
        try:
            abort_thread = threading.Thread(
                target=reader.abort_transport, name="router-stream-abort", daemon=True
            )
            abort_thread.start()
        except Exception:  # noqa: BLE001 - still join and account for the reader.
            abort_thread = None
    reader.join(timeout_seconds=_STREAM_READER_SHUTDOWN_GRACE_SECONDS)
    if abort_thread is not None:
        abort_thread.join(timeout=_STREAM_READER_SHUTDOWN_GRACE_SECONDS)
        if abort_thread.is_alive():
            mark_provider_cleanup_uncertain()  # a blocked abort callback is unconfirmed cleanup
    if reader.thread.is_alive() and reader.mark_quarantined_once():
        mark_provider_cleanup_uncertain()
        quarantine_name = _reader_quarantine_name(reader.thread)
        with _zombie_reader_count_lock:
            _zombie_reader_stats.total += 1
            _quarantined_reader_names.add(quarantine_name)
            zombie_reader_total = _zombie_reader_stats.total
            quarantined_reader_total = len(_quarantined_reader_names)
        if not reader.thread.is_alive():
            with _zombie_reader_count_lock:
                _quarantined_reader_names.discard(quarantine_name)
                quarantined_reader_total = len(_quarantined_reader_names)
        try:
            logger.warning(
                "Provider stream reader did not stop within the cleanup grace.",
                extra={
                    "event": "generation.stream_reader_cleanup_incomplete",
                    "request_id": str(getattr(runtime, "request_id", "") or ""),
                    "reason": reason,
                    "grace_seconds": _STREAM_READER_SHUTDOWN_GRACE_SECONDS,
                    "zombie_reader_count": zombie_reader_total,
                    "quarantined_reader_count": quarantined_reader_total,
                    "reader_name": quarantine_name,
                },
            )
        except Exception:  # noqa: BLE001 - logging must not replace the owner's error.
            pass


def stream_generate_with_tools(
    kernel: Any,
    *,
    runtime: Any,
    **kwargs: Any,
) -> tuple[GenerationResult, set[str]]:
    # The provider gets a child of the turn's handle so reader cleanup can
    # close its transport without cancelling the turn (a watchdog timeout is
    # not a user cancellation); a parent cancel still propagates to the child.
    parent: Any = getattr(runtime, "cancel_handle", None)
    create_child = getattr(parent, "create_child", None)
    if not callable(create_child):
        return _stream_generate_with_tools(
            kernel, runtime=runtime, provider_cancel_handle=parent, **kwargs
        )
    stream_cancel = create_child(request_id=getattr(parent, "request_id", ""))
    try:
        return _stream_generate_with_tools(
            kernel,
            runtime=runtime,
            provider_cancel_handle=stream_cancel,
            abort_transport=lambda: stream_cancel.cancel(reason="provider_stream_closed"),
            **kwargs,
        )
    finally:
        parent.detach_child(stream_cancel)


def _stream_generate_with_tools(
    kernel: Any,
    *,
    runtime: Any,
    provider_cancel_handle: Any,
    abort_transport: Callable[[], Any] | None = None,
    latest_user_content: str,
    prompt_messages: list[Any],
    max_tokens: int,
    reasoning_effort: str | None,
    prompt_cache_enabled: bool,
    system_prompt: Any,
    tool_schemas: list[dict[str, Any]],
    response_format: Any | None = None,
    event_types_sink: set[str] | None = None,
) -> tuple[GenerationResult, set[str]]:
    """Run one streamed generation: open the stream, read chunks under the watchdog, close.

    Shared emit state lives on ``_StreamTurnState``; each phase and chunk kind
    is one named function in ``generation_runtime_stream_phases``.
    """
    import sidecar.ai.routing.generation_runtime as _gr_hub

    effort = reasoning_effort or kernel._config.reasoning_effort or None
    state = _turn_state._begin_stream_turn(
        kernel,
        runtime=runtime,
        max_tokens=_thinking_guard.guarded_output_tokens(kernel._engine, max_tokens, effort),
        event_types_sink=event_types_sink,
    )
    stream_method = kernel._engine.stream_with_tools
    _phases._log_sampler_params(kernel, runtime, reasoning_effort)
    stream = stream_method(
        prompt=latest_user_content,
        tools=tool_schemas,
        max_tokens=max_tokens,
        temperature=kernel._config.temperature,
        reasoning_effort=effort,
        prompt_cache_enabled=prompt_cache_enabled,
        system=_gr_hub._system_prompt_for_generation(
            kernel, system_prompt, prompt_cache_enabled=prompt_cache_enabled
        ),
        messages=prompt_messages,
        response_format=response_format,
        cancel_handle=provider_cancel_handle,
        wall_clock_deadline=getattr(runtime, "wall_clock_deadline", None),
    )
    inactivity_limit = runtime.chunk_inactivity_seconds
    model_load_grace = _phases._model_load_grace(runtime, inactivity_limit)
    on_this_pc = _phases._engine_on_this_pc(kernel)
    try:
        stream_reader = _spawn_stream_reader(stream, on_this_pc=on_this_pc)
    except _StreamReaderCapacityExceeded:
        return _phases._reject_for_reader_capacity(state, stream)
    stream_reader._request_id = str(getattr(runtime, "request_id", "") or "").strip() or None
    cleanup_reason = "provider_exit"
    from sidecar.ai.routing.inference_performance import GenerationStatus
    prefill_status = GenerationStatus(runtime, state.thinking_id)
    try:
        stream_reader.abort_transport = abort_transport
        stream_queue = stream_reader.queue
        received_first_chunk = False
        silence_started = time.monotonic()
        next_watchdog_at = silence_started + model_load_grace
        liveness_deferrals = 0
        while True:
            try:
                runtime.raise_if_interrupted(message=_PROVIDER_INTERRUPT_MESSAGE)
            except Exception:
                cleanup_reason = "request_interrupted"
                _phases._record_interruption(state, "timeout")
                raise
            base_window = inactivity_limit if received_first_chunk else model_load_grace
            # Once deferring, re-check on the short interval so a subsequently-dead
            # engine is still detected promptly and the ceiling stays accurate.
            current_timeout = (
                _ENGINE_LIVENESS_RECHECK_SECONDS if liveness_deferrals else base_window
            )
            wait_timeout = _phases._queue_wait_timeout(runtime, prefill_status, next_watchdog_at)
            try:
                chunk = stream_queue.get(timeout=wait_timeout)
            except queue.Empty:
                try:
                    runtime.raise_if_interrupted(message=_PROVIDER_INTERRUPT_MESSAGE)
                except Exception:
                    cleanup_reason = "request_interrupted"
                    _phases._record_interruption(state, "timeout")
                    raise
                now = time.monotonic()
                if now < next_watchdog_at:
                    continue
                silent_for = now - silence_started
                engine_age = _phases._fresh_engine_activity_age(
                    silent_for,
                    request_id=str(getattr(runtime, "request_id", "") or ""),
                    silence_started=silence_started,
                    base_window=base_window,
                    on_this_pc=on_this_pc,
                )
                if engine_age is not None:
                    liveness_deferrals += 1
                    recheck = (
                        min(_ENGINE_LIVENESS_RECHECK_SECONDS, max(base_window, 0.05))
                        if _engine_liveness.active_generation_count() > 1
                        else _ENGINE_LIVENESS_RECHECK_SECONDS
                    )
                    next_watchdog_at = now + recheck
                    _phases._log_stall_deferred(silent_for, engine_age, liveness_deferrals)
                    continue
                stall_reason, synthetic = _phases._record_stall(
                    runtime,
                    received_first_chunk=received_first_chunk,
                    current_timeout=current_timeout,
                    silent_for=silent_for,
                    liveness_deferrals=liveness_deferrals,
                )
                cleanup_reason = "provider_stalled"
                return _phases._stop_with_synthetic(
                    state,
                    reason=stall_reason,
                    code=CMP_LOOP_ENGINE_STALLED,
                    synthetic=synthetic,
                    finish_reason="timeout",
                )
            is_prefill, moved = prefill_status.accept(chunk, time.monotonic())
            if is_prefill:
                if moved:
                    # Prefill is still before the first token; keep that window and label.
                    silence_started = time.monotonic()
                    next_watchdog_at = silence_started + model_load_grace
                    liveness_deferrals = 0
                continue
            # Any item (delta, tool boundary, terminal, or failure) means the model
            # is alive: every subsequent wait reverts to the inactivity window.
            received_first_chunk = True
            silence_started = time.monotonic()
            next_watchdog_at = silence_started + inactivity_limit
            liveness_deferrals = 0
            try:
                runtime.raise_if_interrupted(message=_PROVIDER_INTERRUPT_MESSAGE)
            except Exception:
                cleanup_reason = "request_interrupted"
                _phases._record_interruption(state, "cancelled")
                raise
            if isinstance(chunk, _StreamFailure):
                cleanup_reason = "provider_failure"
                with suppress(Exception):  # Diagnostics cannot replace the provider error.
                    state.record_unflushed_content("stream_failure")
                raise chunk.error
            if isinstance(chunk, _StreamTerminal):
                cleanup_reason = "provider_terminal"
                return _phases._handle_terminal_chunk(state, chunk.result)
            if _phases._handle_stream_chunk(state, chunk) is _phases._ChunkSignal.BUDGET_ABORT:
                break

        cleanup_reason = "thinking_budget"
        return _phases._thinking_budget_result(state)
    finally:
        with suppress(Exception):  # Cleanup must preserve the original provider failure.
            prefill_status.finish(cleanup_reason)
        with suppress(Exception):
            _engine_liveness.clear_request_activity(str(getattr(runtime, "request_id", "") or ""))
        # Retire or quarantine the producer before the wrapper detaches its child.
        # A terminal producer is finishing on its own: join before aborting it.
        if cleanup_reason == "provider_terminal":
            stream_reader.join(timeout_seconds=_STREAM_READER_SHUTDOWN_GRACE_SECONDS)
        if cleanup_reason != "provider_terminal" or stream_reader.thread.is_alive():
            _close_stream_reader(stream_reader, runtime=runtime, reason=cleanup_reason)
