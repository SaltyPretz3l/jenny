"""Watchdog and interrupt paths must tear down the provider transport (ELC-12).

The engines register their "close the HTTP response" callback on the handle they
are given. A watchdog timeout must not cancel the turn's own handle (the turn
ends as a timeout, not a user cancellation), so the provider stream gets its own
stream-scoped child handle that the reader cleanup can cancel on its own.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Iterator
from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai import engine_liveness
from sidecar.ai.error_codes import CMP_LOOP_ENGINE_STALLED
from sidecar.ai.routing import generation_runtime_stream
from sidecar.ai.routing.generation_runtime import stream_generate_with_tools
from sidecar.ai.routing.loop_events import StopEvent
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.tools.models import GenerationResult, StreamingEvent
from sidecar.runtime.chat_models import TerminalChatStateError
from sidecar.runtime.multiplexer import TurnCancellationHandle


def _reader_threads() -> list[threading.Thread]:
    return [
        thread
        for thread in threading.enumerate()
        if thread.name == "router-stream-reader" and thread.is_alive()
    ]


def _join_readers(timeout_seconds: float = 2.0) -> None:
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline and _reader_threads():
        time.sleep(0.01)


@pytest.fixture(autouse=True)
def _clean_reader_state() -> Iterator[None]:
    _join_readers(10.0)
    generation_runtime_stream._reset_zombie_reader_count_for_tests()
    with engine_liveness._state.lock:
        engine_liveness._state.last_activity_monotonic = None
        engine_liveness._state.active_generations = 0
    yield
    _join_readers()


class _TransportEngine:
    """Provider fake whose blocked read is released only by closing its transport."""

    def __init__(self, *, parent: TurnCancellationHandle | None = None) -> None:
        self._parent = parent
        self.handles: list[Any] = []
        self.child_registered_with_parent: list[bool] = []
        self.entered = threading.Event()
        self.transport_closed = threading.Event()
        self.generator_finished = threading.Event()
        self.block = True

    def stream_with_tools(self, **kwargs: Any):
        handle = kwargs.get("cancel_handle")
        self.handles.append(handle)
        if self._parent is not None:
            self.child_registered_with_parent.append(
                any(child is handle for child in self._parent._children)
            )
        if handle is not None:
            handle.register_cancel_callback(lambda _reason: self.transport_closed.set())
        return self._stream()

    def _stream(self):
        self.entered.set()
        try:
            if self.block:
                self.transport_closed.wait(timeout=5.0)
            else:
                yield StreamingEvent(kind="content", text="ok")
        finally:
            self.generator_finished.set()
        return GenerationResult(content="ok", finish_reason="stop")


def _call(engine: Any, runtime: LoopRuntime) -> Any:
    kernel = SimpleNamespace(
        _engine=engine,
        _config=SimpleNamespace(temperature=0.0, reasoning_effort=None, feature_flags={}),
        _system_prompt_for_engine=str,
    )
    return stream_generate_with_tools(
        kernel,
        runtime=runtime,
        latest_user_content="hello",
        prompt_messages=[],
        max_tokens=128,
        reasoning_effort=None,
        prompt_cache_enabled=False,
        system_prompt="sys",
        tool_schemas=[],
    )


def test_watchdog_timeout_closes_provider_transport_without_cancelling_the_turn() -> None:
    parent = TurnCancellationHandle(request_id="req-abort-watchdog")
    engine = _TransportEngine(parent=parent)
    events: list[object] = []
    runtime = LoopRuntime(
        request_id="req-abort-watchdog",
        emit=events.append,
        cancel_handle=parent,
        chunk_inactivity_seconds=0.05,
        model_load_grace_seconds=0.05,
    )

    try:
        result, _emitted = _call(engine, runtime)
        assert engine.entered.is_set()
        # The reader was released by the transport close, not by the 5 s fallback.
        assert engine.transport_closed.is_set()
        assert engine.generator_finished.wait(timeout=2.0)
        _join_readers()
        assert generation_runtime_stream.quarantined_reader_count() == 0
    finally:
        engine.transport_closed.set()

    assert result.finish_reason == "timeout"
    assert any(
        isinstance(event, StopEvent) and event.code == CMP_LOOP_ENGINE_STALLED
        for event in events
    )
    # A timeout is not a user cancellation: the turn's own handle is untouched.
    assert parent.cancelled is False
    # The provider got a stream-scoped child, which is detached on the way out.
    assert engine.handles[0] is not parent
    assert engine.child_registered_with_parent == [True]
    assert parent._children == []  # no public accessor for the child list


def test_user_cancel_still_reaches_the_provider_transport_callback() -> None:
    parent = TurnCancellationHandle(request_id="req-abort-user-cancel")
    engine = _TransportEngine(parent=parent)
    runtime = LoopRuntime(
        request_id="req-abort-user-cancel",
        emit=lambda _event: None,
        cancel_handle=parent,
        chunk_inactivity_seconds=5.0,
        model_load_grace_seconds=5.0,
    )
    canceller = threading.Thread(
        target=lambda: (engine.entered.wait(timeout=2.0), parent.cancel(reason="chat_cancelled"))
    )
    canceller.start()
    try:
        with pytest.raises(TerminalChatStateError):
            _call(engine, runtime)
    finally:
        engine.transport_closed.set()
        canceller.join(timeout=2.0)

    assert not canceller.is_alive()
    assert engine.transport_closed.is_set()
    assert parent.cancelled is True
    assert parent._children == []


def test_children_are_detached_after_each_generation() -> None:
    parent = TurnCancellationHandle(request_id="req-abort-detach")
    engine = _TransportEngine(parent=parent)
    engine.block = False
    runtime = LoopRuntime(
        request_id="req-abort-detach",
        emit=lambda _event: None,
        cancel_handle=parent,
        chunk_inactivity_seconds=5.0,
        model_load_grace_seconds=5.0,
    )

    for _ in range(2):
        result, _emitted = _call(engine, runtime)
        assert result.finish_reason == "stop"
        assert parent._children == []  # no public accessor for the child list

    assert engine.child_registered_with_parent == [True, True]


def test_runtime_without_a_cancel_handle_passes_none_to_the_provider() -> None:
    engine = _TransportEngine()
    engine.block = False
    runtime = LoopRuntime(
        request_id="req-abort-no-handle",
        emit=lambda _event: None,
        chunk_inactivity_seconds=5.0,
        model_load_grace_seconds=5.0,
    )

    result, _emitted = _call(engine, runtime)

    assert result.finish_reason == "stop"
    assert engine.handles == [None]


def test_first_chunk_wait_uses_the_longer_model_load_grace() -> None:
    from sidecar.ai.routing.generation_runtime_stream_phases import _ChunkSignal, _model_load_grace

    assert _model_load_grace(SimpleNamespace(model_load_grace_seconds=90.0), 30.0) == 90.0
    # Never shorter than the between-token window, even when misconfigured below it.
    assert _model_load_grace(SimpleNamespace(model_load_grace_seconds=5.0), 30.0) == 30.0
    assert _model_load_grace(SimpleNamespace(model_load_grace_seconds=None), 30.0) == 30.0
    assert _model_load_grace(SimpleNamespace(), 30.0) == 30.0
    assert {signal.name for signal in _ChunkSignal} == {"CONTINUE", "BUDGET_ABORT"}


def test_stream_turn_state_starts_with_empty_buffers() -> None:
    from sidecar.ai.routing.generation_runtime_stream_state import _StreamTurnState

    state = _StreamTurnState(
        kernel=None, runtime=None, emitted_event_types=set(), iteration=1, thinking_id="t",
        phase_events_enabled=False, thinking_guard=None, thinking_budget_chars=0,  # type: ignore[arg-type]
        pending_phase_summary=None,
    )
    assert (state.content_parts, state.content_tail, state.token_index) == ([], "", 0)
    assert state.content_scanned_clean is True
    assert state.current_phase is None and state.thinking_budget_aborted is False


def _new_stream_state() -> Any:
    from sidecar.ai.routing.generation_runtime_stream_state import _StreamTurnState

    return _StreamTurnState(
        kernel=None, runtime=None, emitted_event_types=set(), iteration=1, thinking_id="t",
        phase_events_enabled=False, thinking_guard=None, thinking_budget_chars=0,  # type: ignore[arg-type]
        pending_phase_summary=None,
    )


class _WholeTextBuffer:
    """The buffering rule as it was before the tail scan: the whole text, every delta."""

    def __init__(self) -> None:
        self.parts: list[str] = []
        self.text = ""
        self.suppressed = False

    def feed(self, delta: str) -> None:
        from sidecar.ai.tools import sanitization as san

        if not delta or self.suppressed:
            return
        if san.has_control_tokens(delta):
            if self.parts:
                self.suppressed = True
                return
            delta = san.drop_special_tokens(delta)
            if not delta:
                return
        if san._POST_RESPONSE_ANALYSIS_RE.search(self.text + delta):
            self.suppressed = True
            return
        delta = san.drop_special_tokens(delta)
        if not self.parts:
            delta = san.strip_visible_thought_sentinels(delta)
        if not delta:
            return
        self.parts.append(delta)
        self.text += delta


def test_tail_scan_buffers_exactly_like_scanning_the_whole_text() -> None:
    import random

    pieces = [
        "\n", "\n\n", "\n\n\n", "#", "##", "####", "#####", " ", "\t", "  \n ",
        "Tool", "tool", "Call", "CALL", " Call", "Tool  Call", "Analy", "sis", "Analysis",
        "REASON", "ing", "Reasoning", "Internal", "Response", "Responses", "x", "word ",
        "The answer is 42.", "<|im_end|>", "<|im_", "end|>", "<eos>", "thought: ", "analysis>",
        "ſ", "K", " ", " ", " " * 300, "a" * 40,
    ]
    rng = random.Random(207)
    for _ in range(4000):
        state, expected = _new_stream_state(), _WholeTextBuffer()
        for _ in range(rng.randint(1, 40)):
            delta = "".join(rng.choice(pieces) for _ in range(rng.randint(1, 4)))
            state.buffer_content(delta)
            expected.feed(delta)
            assert state.content_suppressed is expected.suppressed, (expected.parts, delta)
            assert state.content_parts == expected.parts, delta


def test_tail_scan_finds_a_heading_split_across_deltas_at_any_point() -> None:
    headings = [
        "\n\n## Tool Call", "\n\n####Reasoning", "\n\n\n#   Analysis", "\n\n##\tTool \n Call",
        "\n\n# Response", "\n\n#### INTERNAL", "\n\n## Tool Calls", "\n\n#####Analysis",
    ]
    leads = ["", "prose", "a" * 300, "words " * 60, " " * 300, "##"]
    for lead in leads:
        for heading in headings:
            text = lead + heading + " and more"
            for first in range(1, len(text)):
                for second in (first + 1, first + 7, len(text)):
                    deltas = [text[:first], text[first:second], text[second:]]
                    state, expected = _new_stream_state(), _WholeTextBuffer()
                    for delta in deltas:
                        state.buffer_content(delta)
                        expected.feed(delta)
                    assert state.content_suppressed is expected.suppressed, deltas
                    assert state.content_parts == expected.parts, deltas


def test_post_response_analysis_scan_bound_matches_the_pattern() -> None:
    import re
    import sys

    from sidecar.ai.routing import generation_runtime_stream_state as stream_state
    from sidecar.ai.tools.sanitization import _POST_RESPONSE_ANALYSIS_RE

    # The tail scan's bound (13 non-whitespace characters) is derived from this
    # exact pattern: four '#' plus the longest keyword. Re-derive it if this fails.
    assert _POST_RESPONSE_ANALYSIS_RE.pattern == (
        r"\n{2,}#{1,4}\s*(?:Tool\s+Call|Analysis|Reasoning|Internal|Response)\b"
    )
    assert stream_state._ANALYSIS_MATCH_MAX_SOLID == 4 + len("Reasoning")
    # The walk treats str.isspace() as the regex's \s; they must agree everywhere.
    space = re.compile(r"\s")
    assert all(
        bool(space.match(chr(code))) == chr(code).isspace() for code in range(sys.maxunicode + 1)
    )
    text = "some prose here \n\n## Tool Ca"
    # Thirteen non-whitespace characters back: "e", "here", "##", "Tool", "Ca".
    assert stream_state._analysis_scan_start(text) == len(text) - len("e here \n\n## Tool Ca")
    assert stream_state._analysis_scan_start("") == 0


def test_a_provider_bounded_engine_gets_a_guard_without_the_repetition_check() -> None:
    # Row 166 P1l: the Claude API route's paid thinking is not cut by the local-model check.
    from sidecar.ai.engines.api_provider_anthropic import ApiProviderAnthropicEngine
    from sidecar.ai.routing.generation_runtime_stream_state import _begin_stream_turn

    def begin(engine: Any) -> Any:
        kernel = SimpleNamespace(_engine=engine, _config=SimpleNamespace(feature_flags={}))
        runtime = SimpleNamespace(request_id="r1", current_iteration=0)
        return _begin_stream_turn(kernel, runtime=runtime, max_tokens=4096, event_types_sink=None)

    assert begin(object.__new__(ApiProviderAnthropicEngine)).thinking_guard.repetition_check is False
    assert begin(SimpleNamespace()).thinking_guard.repetition_check is True
