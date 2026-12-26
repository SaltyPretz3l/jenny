"""Unit contract for the process-wide engine-activity clock.

The clock feeds the stream-inactivity watchdog's liveness deferral
(generation_runtime_stream); its whole API is three functions, but the
None-before-first-stamp and monotone-age behaviors are load-bearing — a wrong
default would either defer stalls forever (age 0 when unstamped) or never
defer them (None after stamping).
"""

from __future__ import annotations

import time
from collections.abc import Iterator

import pytest

from sidecar.ai import engine_liveness


@pytest.fixture(autouse=True)
def _isolate_engine_liveness_state() -> Iterator[None]:
    with engine_liveness._state.lock:
        engine_liveness._state.last_activity_monotonic = None
        engine_liveness._state.active_generations = 0
        engine_liveness._state.request_activity_monotonic.clear()
    yield
    with engine_liveness._state.lock:
        engine_liveness._state.last_activity_monotonic = None
        engine_liveness._state.active_generations = 0
        engine_liveness._state.request_activity_monotonic.clear()


def test_clock_is_none_until_first_stamp_and_ages_after() -> None:
    assert engine_liveness.seconds_since_engine_activity() is None

    engine_liveness.record_engine_activity()
    first = engine_liveness.seconds_since_engine_activity()
    assert first is not None and 0.0 <= first < 5.0

    # Windows timer granularity (~15.6ms) can under-sleep; assert monotone
    # growth rather than an exact floor.
    time.sleep(0.05)
    aged = engine_liveness.seconds_since_engine_activity()
    assert aged is not None and aged > first and aged >= 0.01

    # A fresh stamp rewinds the age.
    engine_liveness.record_engine_activity()
    restamped = engine_liveness.seconds_since_engine_activity()
    assert restamped is not None and restamped < aged


def test_generation_counter_tracks_flight_and_floors_at_zero() -> None:
    assert engine_liveness.active_generation_count() == 0
    engine_liveness.begin_generation()
    engine_liveness.begin_generation()
    assert engine_liveness.active_generation_count() == 2
    engine_liveness.end_generation()
    assert engine_liveness.active_generation_count() == 1
    engine_liveness.end_generation()
    # Extra ends never go negative (idempotent close paths).
    engine_liveness.end_generation()
    assert engine_liveness.active_generation_count() == 0


def test_per_request_activity_tracks_and_cleans_up_on_end_generation() -> None:
    assert engine_liveness.seconds_since_request_activity("req-a") is None
    engine_liveness.begin_generation()
    engine_liveness.record_request_activity("req-a")
    age = engine_liveness.seconds_since_request_activity("req-a")
    assert age is not None and 0.0 <= age < 5.0
    assert engine_liveness.last_activity_timestamp() is not None
    engine_liveness.end_generation(request_id="req-a")
    assert engine_liveness.seconds_since_request_activity("req-a") is None


def test_jb126_lru_eviction_keeps_recently_active_first_inserted_request() -> None:
    engine_liveness.record_engine_activity(request_id="hot-req")
    for idx in range(engine_liveness._MAX_TRACKED_REQUESTS - 1):
        engine_liveness.record_engine_activity(request_id=f"idle-{idx}")
    # Touch hot-req again so it is most recently active, then insert one more to trigger eviction.
    engine_liveness.record_engine_activity(request_id="hot-req")
    engine_liveness.record_engine_activity(request_id="overflow-req")
    assert engine_liveness.seconds_since_request_activity("hot-req") is not None
    assert engine_liveness.seconds_since_request_activity("idle-0") is None


def test_a_cloud_stream_neither_counts_as_a_local_generation_nor_borrows_the_local_clock() -> None:
    from sidecar.ai.routing import generation_runtime_stream as streams
    from sidecar.ai.routing import generation_runtime_stream_phases as phases

    before = engine_liveness.active_generation_count()
    reader = streams._StreamReader(iter(()), on_this_pc=False)
    assert engine_liveness.active_generation_count() == before
    reader.join()
    assert engine_liveness.active_generation_count() == before

    engine_liveness.record_engine_activity()
    assert phases._fresh_engine_activity_age(200.0) is not None
    assert phases._fresh_engine_activity_age(200.0, on_this_pc=False) is None
    engine_liveness.record_engine_activity(request_id="cloud-turn")
    age = phases._fresh_engine_activity_age(200.0, request_id="cloud-turn", on_this_pc=False)
    assert age is not None, "its own activity still counts"
    engine_liveness.clear_request_activity("cloud-turn")
