from __future__ import annotations

from sidecar.ai.error_codes import (
    CMP_LOOP_REPEATED_ERRORS,
    CMP_LOOP_REPEATED_OBSERVATIONS,
    CMP_LOOP_STUCK_SUSPECTED,
)
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.loop_stop import (
    LoopState,
    StopController,
    StopDecision,
)
from sidecar.ai.routing.stuck_loop_detector import (
    PATTERN_ALTERNATING_CYCLE,
    PATTERN_MICRO_READ_STEPPING,
    PATTERN_REPEATED_ERRORS,
    PATTERN_REPEATED_OBSERVATION,
    detect_stuck_loop,
)
from sidecar.ai.routing.tool_observation import (
    KIND_MODEL_REASONING_DELTA,
    KIND_MODEL_TOOL_REQUESTED,
    KIND_MODEL_VISIBLE_TEXT_DELTA,
    KIND_TOOL_EXECUTION_FAILED,
    KIND_TOOL_EXECUTION_OBSERVED,
    KIND_TOOL_EXECUTION_STARTED,
    ToolObservationEvent,
    ToolObservationStore,
)


def _event(
    kind: str,
    *,
    tool_name: str | None = "read_file",
    error_code: str | None = None,
    summary: str = "",
    request_id: str = "req",
    sequence: int = 0,
    argument_fingerprint: str = "args-shared",
    micro_read_target: str = "",
) -> ToolObservationEvent:
    return ToolObservationEvent(
        kind=kind,
        request_id=request_id,
        turn_id="turn",
        tool_call_id=f"call-{sequence}",
        tool_name=tool_name,
        summary=summary,
        error_code=error_code,
        sequence=sequence,
        _argument_fingerprint=argument_fingerprint,
        _micro_read_target=micro_read_target,
    )


# ---------------------------------------------------------------------------
# Negative cases
# ---------------------------------------------------------------------------


def test_returns_none_when_window_empty() -> None:
    assert detect_stuck_loop(()) is None


def test_returns_none_when_below_threshold() -> None:
    events = (
        _event(KIND_TOOL_EXECUTION_OBSERVED, summary="x", sequence=1),
        _event(KIND_TOOL_EXECUTION_OBSERVED, summary="x", sequence=2),
    )
    assert detect_stuck_loop(events) is None


def test_meaningful_progress_does_not_fire() -> None:
    events = tuple(
        _event(
            KIND_TOOL_EXECUTION_OBSERVED,
            tool_name=f"tool_{index}",
            summary=f"distinct-{index}",
            sequence=index,
        )
        for index in range(8)
    )
    assert detect_stuck_loop(events) is None


def test_streaming_model_deltas_do_not_count_as_repeated_observations() -> None:
    events = tuple(
        _event(
            KIND_MODEL_REASONING_DELTA,
            tool_name=None,
            summary="len=9",
            sequence=index,
        )
        for index in range(4)
    ) + tuple(
        _event(
            KIND_MODEL_VISIBLE_TEXT_DELTA,
            tool_name=None,
            summary="len=4",
            sequence=10 + index,
        )
        for index in range(4)
    )

    assert detect_stuck_loop(events) is None


def test_streaming_model_deltas_do_not_shrink_semantic_window() -> None:
    events = (
        _event(KIND_TOOL_EXECUTION_OBSERVED, summary="repeat", sequence=1),
        _event(KIND_MODEL_REASONING_DELTA, tool_name=None, summary="len=3", sequence=2),
        _event(KIND_MODEL_VISIBLE_TEXT_DELTA, tool_name=None, summary="len=4", sequence=3),
        _event(KIND_TOOL_EXECUTION_OBSERVED, summary="repeat", sequence=4),
        _event(KIND_MODEL_REASONING_DELTA, tool_name=None, summary="len=5", sequence=5),
        _event(KIND_MODEL_VISIBLE_TEXT_DELTA, tool_name=None, summary="len=6", sequence=6),
        _event(KIND_TOOL_EXECUTION_OBSERVED, summary="repeat", sequence=7),
        _event(KIND_MODEL_REASONING_DELTA, tool_name=None, summary="len=7", sequence=8),
        _event(KIND_MODEL_VISIBLE_TEXT_DELTA, tool_name=None, summary="len=8", sequence=9),
        _event(KIND_TOOL_EXECUTION_OBSERVED, summary="repeat", sequence=10),
        _event(KIND_MODEL_REASONING_DELTA, tool_name=None, summary="len=9", sequence=11),
        _event(KIND_MODEL_VISIBLE_TEXT_DELTA, tool_name=None, summary="len=10", sequence=12),
    )

    finding = detect_stuck_loop(events, window=4)

    assert finding is not None
    assert finding.pattern == PATTERN_REPEATED_OBSERVATION


def test_alternating_cycle_below_length_six_does_not_fire() -> None:
    events = (
        _event(KIND_TOOL_EXECUTION_STARTED, tool_name="a", summary="a", sequence=1),
        _event(KIND_TOOL_EXECUTION_STARTED, tool_name="b", summary="b", sequence=2),
        _event(KIND_TOOL_EXECUTION_STARTED, tool_name="a", summary="a", sequence=3),
        _event(KIND_TOOL_EXECUTION_STARTED, tool_name="b", summary="b", sequence=4),
    )
    assert detect_stuck_loop(events) is None


def test_zero_window_returns_none() -> None:
    events = tuple(
        _event(KIND_TOOL_EXECUTION_FAILED, error_code="CMP-X", sequence=index)
        for index in range(5)
    )
    assert detect_stuck_loop(events, window=0) is None


# ---------------------------------------------------------------------------
# Pattern 1 — repeated_observation
# ---------------------------------------------------------------------------


def test_repeated_observation_pattern_fires() -> None:
    events = tuple(
        _event(
            KIND_TOOL_EXECUTION_OBSERVED,
            tool_name="read_file",
            summary="read_file path=README.md",
            sequence=index,
        )
        for index in range(4)
    )
    finding = detect_stuck_loop(events)
    assert finding is not None
    assert finding.pattern == PATTERN_REPEATED_OBSERVATION
    assert finding.code == CMP_LOOP_REPEATED_OBSERVATIONS
    assert "repeated" in finding.summary
    assert len(finding.signatures) == 4


def test_parallel_same_tool_with_distinct_arguments_does_not_fire() -> None:
    events = tuple(
        _event(
            KIND_TOOL_EXECUTION_OBSERVED,
            tool_name="read_file",
            sequence=index,
            argument_fingerprint=f"args-{index}",
        )
        for index in range(5)
    )
    assert detect_stuck_loop(events) is None


def test_repeated_observation_requires_consecutive_run() -> None:
    # Same signature appears 4 times but interleaved — pattern should NOT fire,
    # but pattern 2 (errors) and pattern 3 (alternating) also do not match.
    events = (
        _event(KIND_TOOL_EXECUTION_OBSERVED, tool_name="read_file", summary="a", sequence=1),
        _event(KIND_TOOL_EXECUTION_OBSERVED, tool_name="write_file", summary="b", sequence=2),
        _event(KIND_TOOL_EXECUTION_OBSERVED, tool_name="read_file", summary="a", sequence=3),
        _event(KIND_TOOL_EXECUTION_OBSERVED, tool_name="write_file", summary="b", sequence=4),
        _event(KIND_TOOL_EXECUTION_OBSERVED, tool_name="read_file", summary="a", sequence=5),
        # Length 5 — alternating-cycle requires ≥ 6.
    )
    assert detect_stuck_loop(events) is None


# ---------------------------------------------------------------------------
# Pattern 2 — repeated_errors
# ---------------------------------------------------------------------------


def test_repeated_errors_pattern_fires() -> None:
    events = (
        _event(KIND_TOOL_EXECUTION_FAILED, tool_name="a", error_code="CMP-TOOL-0008", summary="s1", sequence=1),
        _event(KIND_TOOL_EXECUTION_OBSERVED, tool_name="b", summary="s2", sequence=2),
        _event(KIND_TOOL_EXECUTION_FAILED, tool_name="c", error_code="CMP-TOOL-0008", summary="s3", sequence=3),
        _event(KIND_TOOL_EXECUTION_OBSERVED, tool_name="d", summary="s4", sequence=4),
        _event(KIND_TOOL_EXECUTION_FAILED, tool_name="e", error_code="CMP-TOOL-0008", summary="s5", sequence=5),
    )
    finding = detect_stuck_loop(events)
    assert finding is not None
    assert finding.pattern == PATTERN_REPEATED_ERRORS
    assert finding.code == CMP_LOOP_REPEATED_ERRORS
    assert "CMP-TOOL-0008" in finding.summary


def test_repeated_errors_requires_threshold_three() -> None:
    events = (
        _event(KIND_TOOL_EXECUTION_FAILED, error_code="CMP-X", summary="s1", sequence=1),
        _event(KIND_TOOL_EXECUTION_FAILED, error_code="CMP-X", summary="s2", sequence=2),
    )
    assert detect_stuck_loop(events) is None


# ---------------------------------------------------------------------------
# Pattern 3 — alternating_cycle
# ---------------------------------------------------------------------------


def test_alternating_cycle_pattern_fires() -> None:
    events = (
        _event(KIND_TOOL_EXECUTION_STARTED, tool_name="a", summary="a", sequence=1),
        _event(KIND_TOOL_EXECUTION_STARTED, tool_name="b", summary="b", sequence=2),
        _event(KIND_TOOL_EXECUTION_STARTED, tool_name="a", summary="a", sequence=3),
        _event(KIND_TOOL_EXECUTION_STARTED, tool_name="b", summary="b", sequence=4),
        _event(KIND_TOOL_EXECUTION_STARTED, tool_name="a", summary="a", sequence=5),
        _event(KIND_TOOL_EXECUTION_STARTED, tool_name="b", summary="b", sequence=6),
    )
    finding = detect_stuck_loop(events)
    assert finding is not None
    assert finding.pattern == PATTERN_ALTERNATING_CYCLE
    assert finding.code == CMP_LOOP_STUCK_SUSPECTED


# ---------------------------------------------------------------------------
# Priority + purity
# ---------------------------------------------------------------------------


def test_pattern_priority_repeated_observation_beats_repeated_errors() -> None:
    # Same kind + tool + error_code 4× consecutively. Pattern 1 must win
    # over pattern 2 (which would also match because the error_code repeats).
    events = tuple(
        _event(
            KIND_TOOL_EXECUTION_FAILED,
            tool_name="read_file",
            error_code="CMP-TOOL-0008",
            summary="s",
            sequence=index,
        )
        for index in range(5)
    )
    finding = detect_stuck_loop(events)
    assert finding is not None
    assert finding.pattern == PATTERN_REPEATED_OBSERVATION


def test_pure_function_same_input_same_output() -> None:
    events = tuple(
        _event(
            KIND_TOOL_EXECUTION_OBSERVED,
            tool_name="read_file",
            summary="x",
            sequence=index,
        )
        for index in range(4)
    )
    first = detect_stuck_loop(events)
    second = detect_stuck_loop(events)
    assert first == second


def test_window_parameter_respected() -> None:
    # 4 stuck observations followed by 4 distinct ones; with window=4 we
    # examine only the distinct tail and see no pattern.
    stuck = tuple(
        _event(
            KIND_TOOL_EXECUTION_OBSERVED,
            tool_name="read_file",
            summary="stuck",
            sequence=index,
        )
        for index in range(4)
    )
    distinct = tuple(
        _event(
            KIND_TOOL_EXECUTION_OBSERVED,
            tool_name=f"tool_{index}",
            summary=f"d-{index}",
            sequence=10 + index,
        )
        for index in range(4)
    )
    assert detect_stuck_loop(stuck + distinct, window=4) is None
    finding = detect_stuck_loop(stuck + distinct, window=8)
    assert finding is not None
    assert finding.pattern == PATTERN_REPEATED_OBSERVATION


def test_signature_volatility_resilient() -> None:
    # Different request_id / sequence per event but identical semantic key.
    events = tuple(
        _event(
            KIND_MODEL_TOOL_REQUESTED,
            tool_name="read_file",
            summary="read_file path=README.md",
            request_id=f"req_{index}",
            sequence=index,
        )
        for index in range(4)
    )
    finding = detect_stuck_loop(events)
    assert finding is not None
    assert finding.pattern == PATTERN_REPEATED_OBSERVATION


# ---------------------------------------------------------------------------
# Pattern 4 — micro_read_stepping
# ---------------------------------------------------------------------------


def test_micro_read_stepping_fires_on_six_consecutive_tiny_slices() -> None:
    events: list[ToolObservationEvent] = []
    seq = 1
    for step in range(6):
        fp = f"args-offset-{394 + step * 2}"
        events.append(
            _event(
                KIND_MODEL_TOOL_REQUESTED,
                tool_name="read_file",
                sequence=seq,
                argument_fingerprint=fp,
            )
        )
        seq += 1
        events.append(
            _event(
                KIND_TOOL_EXECUTION_STARTED,
                tool_name="read_file",
                sequence=seq,
                argument_fingerprint=fp,
                micro_read_target="server/team/chat-room.js",
            )
        )
        seq += 1
        events.append(
            _event(
                KIND_TOOL_EXECUTION_OBSERVED,
                tool_name="read_file",
                sequence=seq,
                argument_fingerprint=fp,
                micro_read_target="server/team/chat-room.js",
            )
        )
        seq += 1

    finding = detect_stuck_loop(events)
    assert finding is not None
    assert finding.pattern == PATTERN_MICRO_READ_STEPPING
    assert finding.code == CMP_LOOP_STUCK_SUSPECTED
    assert "server/team/chat-room.js" in finding.summary


def test_micro_read_stepping_does_not_fire_below_threshold_or_across_files() -> None:
    five_same = tuple(
        _event(
            KIND_TOOL_EXECUTION_OBSERVED,
            tool_name="read_file",
            sequence=index,
            argument_fingerprint=f"fp-{index}",
            micro_read_target="a.py",
        )
        for index in range(5)
    )
    assert detect_stuck_loop(five_same) is None

    two_files = five_same + (
        _event(
            KIND_TOOL_EXECUTION_OBSERVED,
            tool_name="read_file",
            sequence=99,
            argument_fingerprint="fp-other",
            micro_read_target="b.py",
        ),
    )
    assert detect_stuck_loop(two_files) is None


def test_micro_read_stepping_resets_when_model_switches_tool_or_reads_large_chunk() -> None:
    six_micro = tuple(
        _event(
            KIND_TOOL_EXECUTION_OBSERVED,
            tool_name="read_file",
            sequence=index,
            argument_fingerprint=f"fp-{index}",
            micro_read_target="a.py",
        )
        for index in range(6)
    )
    large_read = (
        _event(
            KIND_TOOL_EXECUTION_OBSERVED,
            tool_name="read_file",
            sequence=7,
            argument_fingerprint="fp-large",
            micro_read_target="",
        ),
    )
    assert detect_stuck_loop(six_micro + large_read) is None


def test_stop_controller_catches_micro_read_stepping_through_streaming_deltas() -> None:
    store = ToolObservationStore(max_events_per_turn=64)
    store.ensure_turn(request_id="req_micro")
    emitted: list[object] = []
    runtime = LoopRuntime(
        emit=emitted.append,
        request_id="req_micro",
        observation_store=store,
    )
    controller = StopController(runtime=runtime, observation_store=store)

    for step in range(6):
        # Heavy streaming reasoning deltas must not evict tool observations.
        for chunk in range(15):
            runtime.audit(KIND_MODEL_REASONING_DELTA, summary=f"len={chunk + 1}")
        call_id = f"call-{step}"
        args = {"path": "server/team/chat-room.js", "offset": 394 + step * 2, "limit": 2}
        runtime.record_tool_executing(call_id=call_id, tool_name="read_file", arguments=args)
        runtime.audit(KIND_MODEL_TOOL_REQUESTED, tool_call_id=call_id, tool_name="read_file")
        runtime.audit(KIND_TOOL_EXECUTION_STARTED, tool_call_id=call_id, tool_name="read_file")
        runtime.audit(KIND_TOOL_EXECUTION_OBSERVED, tool_call_id=call_id, tool_name="read_file")

    reason = controller.evaluate(
        LoopState(iteration=7, max_iterations=50, elapsed_seconds=1.2)
    )
    assert reason is not None
    assert reason.decision is StopDecision.DEGRADE
    assert reason.code == CMP_LOOP_STUCK_SUSPECTED
    assert "tiny read_file slices" in reason.user_hint
    assert emitted == []


def test_real_interleaved_stream_catches_repeat_period_three_and_period_four() -> None:
    from sidecar.ai.routing.loop_stop import SEMANTIC_STUCK_LOOP_WINDOW
    from sidecar.ai.routing.tool_observation import result_digest

    def _record(
        runtime: LoopRuntime,
        call_id: str,
        tool_name: str,
        arguments: dict[str, object],
        output: str,
        *,
        pending: bool = False,
    ) -> None:
        # Real order: requested BEFORE record_tool_executing.
        runtime.audit(KIND_MODEL_TOOL_REQUESTED, tool_call_id=call_id, tool_name=tool_name)
        runtime.record_tool_executing(call_id=call_id, tool_name=tool_name, arguments=arguments)
        runtime.audit(KIND_TOOL_EXECUTION_STARTED, tool_call_id=call_id, tool_name=tool_name)
        runtime.audit(
            KIND_TOOL_EXECUTION_OBSERVED,
            tool_call_id=call_id,
            tool_name=tool_name,
            _result_digest=result_digest(output),
            _pending_result=pending,
        )

    store = ToolObservationStore()
    store.ensure_turn(request_id="req_r")
    rt = LoopRuntime(request_id="req_r", observation_store=store)
    for i in range(4):
        _record(rt, f"c-{i}", "grep_search", {"path": "a.js", "pattern": "x"}, "line 2")
    f_rep = detect_stuck_loop(
        store.recent_events(request_id="req_r", limit=64, exclude_deltas=True),
        window=SEMANTIC_STUCK_LOOP_WINDOW,
    )
    assert f_rep is not None and f_rep.pattern == PATTERN_REPEATED_OBSERVATION

    for period in (3, 4):
        st = ToolObservationStore()
        rid = f"req_p{period}"
        st.ensure_turn(request_id=rid)
        r = LoopRuntime(request_id=rid, observation_store=st)
        for i in range(period * 3):
            pat = f"p{i % period}"
            _record(r, f"p-{i}", "grep_search", {"path": "h.js", "pattern": pat}, f"m:{pat}")
        finding = detect_stuck_loop(
            st.recent_events(request_id=rid, limit=64, exclude_deltas=True),
            window=SEMANTIC_STUCK_LOOP_WINDOW,
        )
        assert finding is not None
        assert finding.pattern == PATTERN_ALTERNATING_CYCLE
        assert f"{period}-step cycle" in finding.summary

    # Changing outputs and pending polls must never false-positive.
    for pending, make_out in (
        (False, lambda i: f"progress={i}"),
        (True, lambda _i: '{"state":"running"}'),
    ):
        st = ToolObservationStore()
        st.ensure_turn(request_id="req_ok")
        r = LoopRuntime(request_id="req_ok", observation_store=st)
        for i in range(6):
            _record(r, f"ok-{i}", "remote_lookup", {"k": "v"}, make_out(i), pending=pending)
        assert (
            detect_stuck_loop(
                st.recent_events(request_id="req_ok", limit=64, exclude_deltas=True),
                window=SEMANTIC_STUCK_LOOP_WINDOW,
            )
            is None
        )


def test_repeated_errors_allows_tdd_distinct_failures_and_post_fix_success() -> None:
    from sidecar.ai.routing.loop_stop import SEMANTIC_STUCK_LOOP_WINDOW
    from sidecar.ai.routing.tool_observation import result_digest

    # Normal TDD: 3 failing pytest runs with distinct failure outputs + edits between them.
    tdd_events = (
        ToolObservationEvent(
            kind=KIND_TOOL_EXECUTION_FAILED, request_id="r", tool_name="run_command",
            error_code="CMP-TOOL-0008", sequence=1, _argument_fingerprint="pytest",
            _result_digest=result_digest("FAILED test_one"),
        ),
        _event(KIND_TOOL_EXECUTION_OBSERVED, tool_name="edit_file", sequence=2, argument_fingerprint="e1"),
        ToolObservationEvent(
            kind=KIND_TOOL_EXECUTION_FAILED, request_id="r", tool_name="run_command",
            error_code="CMP-TOOL-0008", sequence=3, _argument_fingerprint="pytest",
            _result_digest=result_digest("FAILED test_two"),
        ),
        _event(KIND_TOOL_EXECUTION_OBSERVED, tool_name="edit_file", sequence=4, argument_fingerprint="e2"),
        ToolObservationEvent(
            kind=KIND_TOOL_EXECUTION_FAILED, request_id="r", tool_name="run_command",
            error_code="CMP-TOOL-0008", sequence=5, _argument_fingerprint="pytest",
            _result_digest=result_digest("FAILED test_three"),
        ),
    )
    assert detect_stuck_loop(tdd_events, window=SEMANTIC_STUCK_LOOP_WINDOW) is None

    # Approval-resume shape: 3 identical failures followed by a successful edit -> must not fire.
    same_digest = result_digest("FAILED test_same")
    resumed_events = (
        ToolObservationEvent(
            kind=KIND_TOOL_EXECUTION_FAILED, request_id="r", tool_name="run_command",
            error_code="CMP-TOOL-0008", sequence=1, _argument_fingerprint="pytest",
            _result_digest=same_digest,
        ),
        _event(KIND_TOOL_EXECUTION_OBSERVED, tool_name="read_file", sequence=2, argument_fingerprint="r1"),
        ToolObservationEvent(
            kind=KIND_TOOL_EXECUTION_FAILED, request_id="r", tool_name="run_command",
            error_code="CMP-TOOL-0008", sequence=3, _argument_fingerprint="pytest",
            _result_digest=same_digest,
        ),
        _event(KIND_TOOL_EXECUTION_OBSERVED, tool_name="read_file", sequence=4, argument_fingerprint="r2"),
        ToolObservationEvent(
            kind=KIND_TOOL_EXECUTION_FAILED, request_id="r", tool_name="run_command",
            error_code="CMP-TOOL-0008", sequence=5, _argument_fingerprint="pytest",
            _result_digest=same_digest,
        ),
        _event(KIND_TOOL_EXECUTION_OBSERVED, tool_name="edit_file", sequence=6, argument_fingerprint="fix"),
    )
    assert detect_stuck_loop(resumed_events, window=SEMANTIC_STUCK_LOOP_WINDOW) is None
    # Before the successful edit (ending on the 3rd identical failure), it DOES fire.
    finding = detect_stuck_loop(resumed_events[:-1], window=SEMANTIC_STUCK_LOOP_WINDOW)
    assert finding is not None and finding.pattern == PATTERN_REPEATED_ERRORS
