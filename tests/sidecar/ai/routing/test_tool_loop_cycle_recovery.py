from __future__ import annotations

from types import SimpleNamespace

import pytest

from sidecar.ai.error_codes import (
    CMP_TOOL_BACKGROUND_NOT_FOUND,
    CMP_TOOL_DISABLED,
    CMP_TOOL_EXECUTION_FAILED,
    CMP_TOOL_RESOURCE_ADMISSION,
)
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.loop_stop import LoopState, StopController, advance_cycle_history
from sidecar.ai.routing.router import ToolExecutionOutcome
from sidecar.ai.routing.tool_loop_calls import _ToolCallPhasesMixin
from sidecar.ai.routing.tool_loop_cycle_recovery import (
    MissingStatusCounter,
    discovery_gate,
    discovery_generation_payload,
    next_recovery_payload,
    repeated_missing_status_tools,
)
from sidecar.ai.tools.models import GenerationResult, ToolCallRequest
from sidecar.ai.tools.tool_search import ToolResolutionContext


def _entry(name: str) -> SimpleNamespace:
    return SimpleNamespace(
        descriptor=SimpleNamespace(name=name),
        prompt_schema={
            "name": name,
            "description": name,
            "parameters": {"type": "object", "properties": {}},
        },
    )


class _Contract:
    def __init__(self) -> None:
        self.entries = (_entry("tool_search"), _entry("edit_file"), _entry("read_file"))
        self.prompt_schemas = tuple(entry.prompt_schema for entry in self.entries)

    def entry(self, name: str) -> SimpleNamespace | None:
        return next((entry for entry in self.entries if entry.descriptor.name == name), None)


def test_cycle_recovery_allows_one_discovery_and_one_discovered_execution() -> None:
    contract = _Contract()
    resolution = SimpleNamespace(un_deferred_names=set())

    discovery_payload = discovery_generation_payload(
        "discover",
        list(contract.prompt_schemas),
        contract,
    )
    assert [schema["name"] for schema in discovery_payload] == ["tool_search"]

    resolution.un_deferred_names.add("edit_file")
    phase, execution_payload = next_recovery_payload(
        phase="discover",
        resolution_context=resolution,
        baseline_undeferred=frozenset(),
        tool_contract=contract,
        outcomes=[SimpleNamespace(success=True, tool_name="tool_search")],
    )
    assert phase == "execute"
    assert [schema["name"] for schema in execution_payload] == ["edit_file"]

    phase, final_payload = next_recovery_payload(
        phase=phase,
        resolution_context=resolution,
        baseline_undeferred=frozenset(),
        tool_contract=contract,
        outcomes=[SimpleNamespace(success=True, tool_name="edit_file")],
    )
    assert phase == "done"
    assert final_payload == []


def test_failed_discovery_winds_down_without_reopening_all_tools() -> None:
    contract = _Contract()
    phase, payload = next_recovery_payload(
        phase="discover",
        resolution_context=SimpleNamespace(un_deferred_names=set()),
        baseline_undeferred=frozenset(),
        tool_contract=contract,
        outcomes=[SimpleNamespace(success=False, tool_name="tool_search")],
    )

    assert phase == "done"
    assert payload == []


def test_three_missing_identifier_failures_retire_only_the_repeated_status_tool() -> None:
    outcomes = [
        SimpleNamespace(
            tool_name="check_background_job",
            error_code=CMP_TOOL_BACKGROUND_NOT_FOUND,
        )
        for _ in range(3)
    ]
    outcomes.extend(
        SimpleNamespace(
            tool_name="check_monitor",
            error_code=CMP_TOOL_BACKGROUND_NOT_FOUND,
        )
        for _ in range(2)
    )

    assert repeated_missing_status_tools(outcomes) == frozenset({"check_background_job"})


def test_retiring_a_status_tool_also_removes_it_from_the_searchable_set() -> None:
    """Retirement must survive the search-index rebuild that follows it.

    ``remaining_unexposed_names()`` is ``(deferred | budget_filtered) -
    un_deferred``, so moving a retired tool INTO budget_filtered and OUT of
    un_deferred used to land it squarely inside the searchable set -- letting
    ToolSearch re-promote the very tool the retirement had just removed.
    """
    resolution_context = ToolResolutionContext(
        deferred_names=frozenset({"check_background_job", "read_file"}),
        un_deferred_names={"check_background_job"},
    )
    stub = SimpleNamespace(
        tool_resolution_context=resolution_context,
        outcomes=[
            SimpleNamespace(
                tool_name="check_background_job",
                error_code=CMP_TOOL_BACKGROUND_NOT_FOUND,
            )
            for _ in range(3)
        ],
        request_id="req-1",
        session_id="session-1",
        missing_status_counter=MissingStatusCounter(),
    )

    retired = _ToolCallPhasesMixin._retire_repeated_missing_status_tools(stub)

    assert retired == frozenset({"check_background_job"})
    assert "check_background_job" not in resolution_context.un_deferred_names
    assert "check_background_job" in resolution_context.budget_filtered_names
    assert "check_background_job" not in resolution_context.remaining_unexposed_names()
    # The unrelated deferred tool is still discoverable.
    assert "read_file" in resolution_context.remaining_unexposed_names()



def _drive_failing_batches(error_code: str, rounds: int = 6) -> tuple[object | None, tuple, tuple]:
    """Repeat one failing call and return the first stop reason plus the final streak state."""
    runtime = LoopRuntime(request_id="req_cycle_admission")
    controller = StopController(runtime=runtime)
    loop_stub = SimpleNamespace(current_tool_signatures=None)
    history: tuple[tuple[str, ...], ...] = ()
    errors: tuple[str, ...] = ()
    for step in range(rounds):
        call = ToolCallRequest(
            tool_id="edit_file", arguments={"path": "a.py"}, call_id=f"call_{step}"
        )
        outcome = ToolExecutionOutcome(
            tool_name="edit_file",
            output="resource admission failed",
            success=False,
            error_code=error_code,
            call_id=call.call_id,
        )
        history, errors = advance_cycle_history(
            loop_stub, history, errors, (call,), outcome.output, (outcome,)
        )
        reason = controller.evaluate(
            LoopState(
                iteration=step + 2,
                max_iterations=30,
                elapsed_seconds=float(step),
                last_tool_calls=(call,),
                last_error_output=outcome.output,
                tool_call_history=history,
                error_output_history=errors,
                current_tool_signatures=loop_stub.current_tool_signatures,
                repeated_seen_streak=getattr(loop_stub, "repeated_seen_streak", 0),
                repeated_seen_window=getattr(loop_stub, "repeated_seen_window", ()),
            )
        )
        if reason is not None:
            return reason, history, errors
    return None, history, errors


def test_repeated_harness_admission_faults_never_trip_cycle_detection() -> None:
    reason, history, errors = _drive_failing_batches(CMP_TOOL_RESOURCE_ADMISSION)

    assert reason is None
    assert history == ()
    assert errors == ()


def test_the_same_repeated_failure_with_an_ordinary_code_still_trips_cycle_detection() -> None:
    reason, _history, _errors = _drive_failing_batches(CMP_TOOL_EXECUTION_FAILED)

    assert reason is not None


def test_cached_cycle_recovery_keeps_the_identical_tool_payload() -> None:
    contract = _Contract()
    full_payload = list(contract.prompt_schemas)

    cached = discovery_generation_payload("discover", full_payload, contract, cache_enabled=True)
    uncached = discovery_generation_payload("discover", full_payload, contract)

    assert cached is full_payload
    assert [schema["name"] for schema in uncached] == ["tool_search"]


def _gate_loop(*, cached: bool = True, phase: str = "discover") -> SimpleNamespace:
    contract = _Contract()
    return SimpleNamespace(
        runtime=LoopRuntime(request_id="req_gate"),
        request_id="req_gate",
        session_id="session_gate",
        kernel=SimpleNamespace(
            _assistant_tool_call_message=lambda _result, call: {"role": "assistant", "id": call.call_id},
            _tool_result_message=lambda call, outcome: {"role": "tool", "id": call.call_id, "content": outcome.output},
        ),
        outcome_index=0,
        outcomes=[],
        streamed_event_types=set(),
        working_messages=[],
        cycle_hint_attempted=True,
        cycle_recovery_phase=phase,
        cycle_recovery_baseline_undeferred=frozenset(),
        prompt_cache_enabled=cached,
        tool_contract=contract,
        tool_payload=list(contract.prompt_schemas),
        tool_resolution_context=SimpleNamespace(un_deferred_names=set()),
        last_tool_calls=(),
        previous_tool_calls=(),
        previous_error_output=None,
        tool_call_history=(),
        error_output_history=(),
        _append_failed_tool_context_if_needed=lambda: None,
        _advance_cycle_history=lambda history, errors, *_rest: (history, errors),
    )


def _batch(*tool_ids: str) -> GenerationResult:
    return GenerationResult(
        content="",
        tool_calls=tuple(
            ToolCallRequest(tool_id=tool_id, arguments={}, call_id=f"call_{index}")
            for index, tool_id in enumerate(tool_ids)
        ),
    )


def test_cached_discovery_gate_settles_other_tools_unrun_and_winds_down() -> None:
    loop = _gate_loop()

    result, ended = discovery_gate(loop, _batch("edit_file", "read_file"), last_error_output=None)

    assert ended is True
    assert result.tool_calls == ()
    assert [(o.tool_name, o.success, o.error_code) for o in loop.outcomes] == [
        ("edit_file", False, CMP_TOOL_DISABLED),
        ("read_file", False, CMP_TOOL_DISABLED),
    ]
    assert "only tool_search is allowed" in loop.outcomes[0].output
    assert loop.cycle_recovery_phase == "done"
    assert loop.tool_payload == []
    assert [row["role"] for row in loop.working_messages] == ["assistant", "tool"] * 2


def test_cached_discovery_gate_lets_tool_search_run_beside_rejected_calls() -> None:
    loop = _gate_loop()

    result, ended = discovery_gate(
        loop, _batch("edit_file", "tool_search"), last_error_output=None
    )

    assert ended is False
    assert [call.tool_id for call in result.tool_calls] == ["tool_search"]
    assert [o.tool_name for o in loop.outcomes] == ["edit_file"]
    assert loop.cycle_recovery_phase == "discover"  # the normal post-execution step advances it
    assert len(loop.tool_payload) == 3  # the full payload is untouched


@pytest.mark.parametrize(
    ("cached", "phase", "tool_ids"),
    [
        (False, "discover", ("edit_file",)),  # uncached: the narrow payload enforces it
        (True, "execute", ("edit_file",)),
        (True, "", ("edit_file",)),
        (True, "discover", ("tool_search",)),
    ],
)
def test_discovery_gate_leaves_every_other_case_alone(cached: bool, phase: str, tool_ids) -> None:
    loop = _gate_loop(cached=cached, phase=phase)
    batch = _batch(*tool_ids)

    result, ended = discovery_gate(loop, batch, last_error_output=None)

    assert (result, ended) == (batch, False)
    assert loop.outcomes == []


def test_a_cached_loop_keeps_its_tool_payload_when_the_cycle_hint_fires() -> None:
    contract = _Contract()
    loop = SimpleNamespace(
        prompt_cache_enabled=True,
        cycle_recovery_phase="discover",
        tool_payload=list(contract.prompt_schemas),
        tool_contract=contract,
    )

    payload = _ToolCallPhasesMixin._cycle_recovery_generation_payload(loop)
    assert payload is loop.tool_payload

    loop.prompt_cache_enabled = False
    assert [s["name"] for s in _ToolCallPhasesMixin._cycle_recovery_generation_payload(loop)] == [
        "tool_search"
    ]


@pytest.mark.parametrize(("cached", "kept"), [(True, True), (False, False)])
def test_cycle_hint_empties_the_tool_payload_only_when_uncached(cached: bool, kept: bool) -> None:
    loop = SimpleNamespace(
        runtime=LoopRuntime(),
        working_messages=[],
        tool_resolution_context=None,
        request_id="req-hint",
        session_id="session-hint",
        streamed_event_types=set(),
        prompt_cache_enabled=cached,
        tool_payload=[{"name": "read_file"}],
    )
    reason = SimpleNamespace(code="CMP-LOOP-0014", user_hint="Summarize and stop.")

    _ToolCallPhasesMixin._apply_cycle_hint(loop, reason, 3, reset_visible_text=False)

    assert loop.cycle_recovery_phase == "discover"
    assert bool(loop.tool_payload) is kept
