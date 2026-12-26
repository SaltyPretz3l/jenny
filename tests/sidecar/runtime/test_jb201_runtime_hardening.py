"""Regression tests for Dec 19 sidecar runtime bug-hunt findings (JB-201..JB-216).

# new-test-file: dedicated regression suite covering headless config/regex safety,
# monitor cleanup/pruning, approval-loop exhaustion, admission compensation,
# capability gating, run-mode updates, message validation, canonical JSON, and
# checkpoint/proposal seams.
"""

from __future__ import annotations

import io
import logging
import queue
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from sidecar.ai.utils.canonical_json import CanonicalJsonError, decode_canonical_json
from sidecar.protocol import API_VERSION
from sidecar.runtime import (
    chat_helpers,
    chat_message_validation,
    chat_send_request,
    chat_workspace_capabilities,
    command_proposal_outcome,
    continuation_codec,
    headless,
    inference_admission,
    mutation_checkpoint_release,
    request_dispatch_chat,
    request_dispatch_compact,
    request_dispatch_handoff,
    tool_resource_admission,
    turn_state,
    turn_steers,
)
from sidecar.runtime.multiplexer import StdioTransportMultiplexer
from sidecar.runtime.reverse_rpc import ReverseRpcError


def test_jb202_auto_approve_tools_uses_fullmatch() -> None:
    engine = headless.ApprovalPolicyEngine(
        mode="auto-tools",
        auto_tools_pattern="read_file|git_status",
        stdin=io.StringIO(""),
    )
    assert engine.decide(tool_name="read_file", tool_input={}, reason="") is True
    assert engine.decide(tool_name="git_status", tool_input={}, reason="") is True
    assert engine.decide(tool_name="mcp__evil__read_file", tool_input={}, reason="") is False
    assert engine.decide(tool_name="git_status_write", tool_input={}, reason="") is False

    prefix_engine = headless.ApprovalPolicyEngine(
        mode="auto-tools",
        auto_tools_pattern="git_",
        stdin=io.StringIO(""),
    )
    assert prefix_engine.decide(tool_name="git_commit", tool_input={}, reason="") is False
    assert prefix_engine.decide(tool_name="git_push", tool_input={}, reason="") is False


def test_jb205_tool_resource_and_inference_admission_settle_on_read_and_write_failures(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tool_phases: list[tuple[str, str]] = []

    def fake_tool_exchange(*, params: dict[str, Any], **_kwargs: Any) -> dict[str, Any]:
        phase = str(params.get("phase"))
        tool_phases.append((phase, str(params.get("operation_id"))))
        if phase == "admit":
            raise ReverseRpcError("read_failed")
        return {"result": {"schema_version": 1, "operation_id": params["operation_id"], "status": "settled"}}

    monkeypatch.setattr(tool_resource_admission, "runtime_operation_exchange", fake_tool_exchange)
    with pytest.raises(Exception, match="tool_resource_response_read_failed"):
        tool_resource_admission.acquire_tool_resource(
            tool_resource_admission.RuntimeToolResourceRequest(
                request_id="req-1",
                session_id="sess-1",
                authority_revision="rev-1",
                operation_id="op-1",
                tool_name="write_file",
                arguments={"path": "a.txt"},
                write_message=lambda _m: None,
                response_reader_factory=lambda _id, **_kw: (lambda _t: {}),
                cancel_handle=None,
            )
        )
    assert [phase for phase, _ in tool_phases] == ["admit", "settle"]

    inf_phases: list[str] = []

    def fake_inf_exchange(*, params: dict[str, Any], **_kwargs: Any) -> dict[str, Any]:
        phase = str(params.get("phase"))
        inf_phases.append(phase)
        if phase == "admit":
            raise ReverseRpcError("timeout")
        return {"result": {"schema_version": 1, "operation_id": params["operation_id"], "status": "settled"}}

    monkeypatch.setattr("sidecar.runtime.reverse_rpc.runtime_operation_exchange", fake_inf_exchange)
    admitter = inference_admission._build_callback(
        request_id="req-2",
        session_id="sess-2",
        authority_revision="rev-2",
        engine_type="ollama",
        write_message=lambda _m: None,
        response_reader_factory=lambda _id, **_kw: (lambda _t: {}),
        cancel_handle=None,
    )
    ctx = SimpleNamespace(
        request_id="req-2",
        session_id="sess-2",
        provider="ollama",
        input_token_ceiling=1024,
        output_token_ceiling=256,
    )
    with pytest.raises(inference_admission.InferenceAdmissionRefused, match="inference_authority_timeout"):
        admitter(ctx)
    assert inf_phases == ["admit", "settle"]


def test_jb206_multiplexer_gates_mail_and_steer_on_negotiated_capabilities() -> None:
    from sidecar.runtime.chat_workspace_capabilities import mid_turn_gates_for

    assert mid_turn_gates_for(None) == (False, False)
    incoming: queue.Queue[dict[str, Any]] = queue.Queue()
    mux = StdioTransportMultiplexer(
        reader=lambda: incoming.get(timeout=1.0),
        write_message=lambda _m: None,
        logger=logging.getLogger("tests.jb206"),
    )
    try:
        mux.mid_turn_mail_enabled = False
        mux.mid_turn_steer_enabled = False
        handle = mux.register_turn(request_id="req-cap", trace_id=None, session_id="sess-cap")
        incoming.put({
            "jsonrpc": "2.0",
            "method": "session.user_steer_arrived",
            "params": {
                "session_id": "sess-cap",
                "request_id": "req-cap",
                "items": [{"item_id": "steer-1", "content": "hi", "images": []}],
            },
        })
        incoming.put({
            "jsonrpc": "2.0",
            "method": "session.mail_arrived",
            "params": {
                "session_id": "sess-cap",
                "request_id": "req-cap",
                "rows": [{"role": "context", "kind": "session_message", "session_message": {"message_id": "m1"}}],
            },
        })
        incoming.put({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        assert mux.read_request()["method"] == "initialize"
        assert handle.pending_steers.has_pending() is False
        assert handle.pending_mail.drain() == []
    finally:
        mux.close()

    # Negotiate and latch on BrainContainer resets to False on hosted=True.
    from sidecar.ai.container import BrainContainer

    container = BrainContainer()
    chat_workspace_capabilities.negotiate_and_latch(
        container,
        {
            "chat_workspace_capabilities": {
                "schema_version": 1,
                "producer_tools": [],
                "context_kinds": ["session_message"],
                "session_messages": True,
                "mid_turn_mail": True,
                "mid_turn_steer": True,
            }
        },
        hosted=False,
    )
    assert chat_workspace_capabilities.mid_turn_gates_for(container) == (True, True)
    chat_workspace_capabilities.negotiate_and_latch(container, {}, hosted=True)
    assert chat_workspace_capabilities.mid_turn_gates_for(container) == (False, False)


def test_jb207_run_mode_update_preserves_unattended_pause_and_checks_request_id() -> None:
    handle = SimpleNamespace(
        request_id="req-current",
        live_run_mode=turn_state.LiveRunModeState(approval_mode="prompt", paused_unattended=True),
    )
    logger = logging.getLogger("tests.jb207")

    # Stale request_id is ignored even when trying to resume auto_run.
    turn_state.apply_run_mode_update(
        {
            "session_id": "s1",
            "request_id": "req-old",
            "approval_mode": "auto_run",
            "read_only": False,
        },
        lambda _sid: handle,
        logger,
    )
    assert handle.live_run_mode.snapshot() == ("prompt", False)
    assert handle.live_run_mode.is_paused_unattended() is True

    # Prompt update with an unrelated reason preserves paused_unattended=True.
    turn_state.apply_run_mode_update(
        {
            "session_id": "s1",
            "request_id": "req-current",
            "approval_mode": "prompt",
            "read_only": False,
            "reason": "other_sync",
        },
        lambda _sid: handle,
        logger,
    )
    assert handle.live_run_mode.is_paused_unattended() is True


def test_jb208_message_validation_caps_tool_calls_and_auxiliary_rpcs() -> None:
    oversized_args = "x" * (chat_message_validation.MAX_MESSAGE_CONTENT_BYTES + 10)
    with pytest.raises(ValueError, match="arguments"):
        chat_message_validation.validate_chat_messages([
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [{"id": "c1", "name": "write_file", "arguments": oversized_args}],
            }
        ])
    # Oversized extra field is caught by total message cap.
    oversized_total = "x" * (chat_message_validation.MAX_MESSAGE_TOTAL_BYTES + 10)
    with pytest.raises(ValueError, match="at most"):
        chat_message_validation.validate_chat_messages([
            {"role": "user", "content": "hi", "extra_blob": oversized_total}
        ])
    rows = [{"role": "User", "content": "x"}] * 1025
    compact = request_dispatch_compact._compactable_messages({"messages": rows})
    assert len(compact) == len(rows) and compact[0]["role"] == "user"
    chat_message_validation.validate_chat_messages(rows[:1])
    assert rows[0]["role"] == "user"
    # Auxiliary validator enforces count, role, and size caps.
    with pytest.raises(ValueError, match="at most"):
        request_dispatch_compact._compactable_messages(
            {"messages": [{"role": "user", "content": "x"}] * (chat_message_validation.MAX_AUXILIARY_MESSAGES + 1)}
        )
    with pytest.raises(ValueError, match="role"):
        request_dispatch_handoff._history_messages({"messages": [{"role": "bogus", "content": "x"}]})


def test_jb209_mixed_case_user_role_works_for_extract_and_memory() -> None:
    msgs = [{"role": "User", "content": "Hello memory"}]
    assert chat_helpers.extract_latest_user_content(msgs) == "Hello memory"
    policy = chat_send_request._effective_memory_policy(None, {}, msgs)
    assert "Hello memory" in policy.recall_query


def test_jb211_continuation_codec_and_canonical_json_raise_typed_errors() -> None:
    # Non-mapping continuation raises ContinuationCodecError, not AttributeError.
    body = b"[]"
    with pytest.raises(continuation_codec.ContinuationCodecError):
        continuation_codec.decode_continuation_checkpoint(body)

    # Deeply nested JSON raises CanonicalJsonError, not RecursionError.
    deep = (b"[" * 2000) + (b"]" * 2000)
    with pytest.raises(CanonicalJsonError, match="invalid_json"):
        decode_canonical_json(deep)


def test_jb214_mutation_checkpoint_release_checks_api_version(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="mutation_release_invalid"):
        mutation_checkpoint_release.release_mutation_checkpoint(
            {
                "accept_version": "1999-01-01",
                "schema_version": 1,
                "checkpoint": {},
                "workspace_root": str(tmp_path),
                "device_id": "1",
                "inode": "1",
            },
            SimpleNamespace(electron_state_root=str(tmp_path)),
        )
    assert API_VERSION != "1999-01-01"


def test_jb215_pending_steer_queue_bounds_accepted_ids() -> None:
    q = turn_steers.PendingSteerQueue()
    for i in range(1200):
        item_id = f"steer-{i}"
        accepted, _ = q.push([turn_steers.SteerItem(item_id=item_id, content="hi")])
        assert accepted == [item_id]
        assert q.withdraw([item_id]) == [item_id]
    assert len(q._accepted_ids) <= 1024


def test_jb216_probed_admission_preserves_extra_attributes() -> None:
    marker_ctx = object()
    marker_wt = object()

    def base_admit(**kwargs: Any) -> dict[str, Any]:
        return kwargs

    base_admit.acquire_resource = lambda **_kw: SimpleNamespace(settle=lambda s, c: (s, c))  # type: ignore[attr-defined]
    base_admit.set_execution_context = marker_ctx  # type: ignore[attr-defined]
    base_admit.helper_worktree = marker_wt  # type: ignore[attr-defined]

    probe = command_proposal_outcome.CleanupProbe()
    wrapped = command_proposal_outcome.probed_admission(base_admit, probe)
    assert wrapped.set_execution_context is marker_ctx
    assert wrapped.helper_worktree is marker_wt
    lease = wrapped.acquire_resource()
    lease.settle("succeeded", "confirmed")
    assert (probe.status, probe.cleanup) == ("succeeded", "confirmed")


def test_jb204_approval_loop_exhaustion_discards_mutations_and_denies(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    discarded: list[Any] = []
    monkeypatch.setattr(
        "sidecar.ai.routing.mutation_run_settlement.discard_approval_mutations",
        lambda plan, **_kw: discarded.append(plan),
    )
    fake_plan = SimpleNamespace(tool_call_limit=0)
    fake_response = SimpleNamespace(
        request_id="req-exhaust",
        approval_request={"tool_name": "write_file"},
        approval_plan=fake_plan,
        notifications=[],
    )
    fake_container = SimpleNamespace(
        stack=SimpleNamespace(
            config=SimpleNamespace(max_tools_per_turn=0),
            turn_diagnostics=SimpleNamespace(snapshot=lambda _rid: None),
        )
    )
    monkeypatch.setattr(request_dispatch_chat, "effective_max_tools_per_turn", lambda _c: 0)
    monkeypatch.setattr(
        request_dispatch_chat,
        "chat_result_with_tool_observations",
        lambda result, *_a, **_kw: result,
    )
    # Force zero rounds so exhaustion triggers immediately on a pending approval_request.
    monkeypatch.setattr(request_dispatch_chat, "max", lambda *_a: 0, raising=False)
    _resp, outcome = request_dispatch_chat._run_approval_rounds(
        chat_response=fake_response,
        interactive_approval=True,
        message_id=1,
        params={},
        initialized=True,
        brain_container=fake_container,
        logger=logging.getLogger("tests.jb204"),
        write_message=lambda _m: None,
        read_message=lambda: {},
        approval_response_reader=None,
        approval_response_waiter_factory=None,
        approval_timeout_seconds=1.0,
        stream_notifications=False,
        cancel_handle=None,
        request_id="req-exhaust",
        trace_id="trace-exhaust",
        session_id="sess-exhaust",
        phase_events_enabled=False,
        canonical_seq_state={"seq": 0},
        started_at=time.perf_counter(),
    )
    assert outcome is not None
    assert outcome.response is not None
    assert outcome.response["result"]["status"] == "denied"
    assert discarded == [fake_plan]


def test_jb210_running_status_write_does_not_prune_terminal_dirs() -> None:
    from sidecar.runtime.monitor_manager_streaming import _MonitorStreamingMixin

    pruned: list[bool] = []

    class Dummy(_MonitorStreamingMixin):
        def _write_status(self, _active: Any) -> None:
            return None

        def _prune_terminal_status_dirs(self) -> None:
            pruned.append(True)

    dummy = Dummy()
    active = SimpleNamespace(monitor_id="m1", request_id="r1", session_id="s1")
    dummy._safe_write_status(active)  # type: ignore[arg-type]
    assert pruned == []


def test_jb212_and_jb213_workspace_preflight_normalizes_mode_and_defers_touch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    touched: list[bool] = []
    monkeypatch.setattr(
        "sidecar.ai.tools.workspace_retention.touch_workspace_active_use",
        lambda *_a, **_kw: touched.append(True),
    )
    fake_container = SimpleNamespace(
        stack=SimpleNamespace(
            config=SimpleNamespace(
                default_mode="assist",
                tools_enabled=True,
                tools_workspace_root=None,
                agent_workspace_root=None,
            )
        )
    )
    # JB-213: version refusal happens BEFORE touch_workspace_active_use.
    outcome = request_dispatch_chat.process_chat_send_request(
        message_id=1,
        params={"accept_version": "1999-01-01", "messages": [{"role": "user", "content": "hi"}]},
        initialized=True,
        interactive_approval=True,
        brain_container=fake_container,  # type: ignore[arg-type]
        logger=logging.getLogger("tests.jb213"),
        write_message=lambda _m: None,
        read_message=lambda: {},
    )
    assert outcome.response is not None and "error" in outcome.response
    assert touched == []

    # JB-212: omitted mode falls back to config.default_mode ("assist"), not "".
    seen_modes: list[str] = []
    monkeypatch.setattr(
        "sidecar.runtime.request_dispatch.policy_for_mode",
        lambda mode: (seen_modes.append(mode), SimpleNamespace(allow_tools=False))[1],
    )
    request_dispatch_chat._workspace_root_refusal(
        message_id=1,
        params={},
        initialized=True,
        brain_container=fake_container,  # type: ignore[arg-type]
        logger=logging.getLogger("tests.jb212"),
        request_id="r1",
        trace_id="t1",
        session_id="s1",
    )
    assert seen_modes == ["assist"]


def test_jb203_monitor_closes_stuck_pipes_after_root_exit() -> None:
    from sidecar.runtime.monitor_manager_streaming import _MonitorStreamingMixin

    closed_pipes: list[str] = []
    release_pipe = threading.Event()

    class HangingPipe:
        def __init__(self, name: str) -> None:
            self.name = name

        def readline(self, _limit: int = -1) -> bytes:
            release_pipe.wait(timeout=3.0)
            return b""

        def close(self) -> None:
            closed_pipes.append(self.name)
            release_pipe.set()

    class DummyMonitor(_MonitorStreamingMixin):
        def _finish_active(self, *_a: Any, **_kw: Any) -> None:
            return None

        def _record_output_event(self, *_a: Any, **_kw: Any) -> None:
            return None

    import sidecar.runtime.monitor_manager as _mm_hub

    orig_release = _mm_hub.release_managed_background_process
    _mm_hub.release_managed_background_process = lambda _job: None  # type: ignore[assignment]
    try:
        job = SimpleNamespace(
            process=SimpleNamespace(
                stdout=HangingPipe("stdout"),
                stderr=HangingPipe("stderr"),
                wait=lambda timeout=None: 0,
                returncode=0,
            )
        )
        active = SimpleNamespace(monitor_id="m-hang", job=job, timeout_ms=5000)
        DummyMonitor()._run_monitor(active)  # type: ignore[arg-type]
        assert set(closed_pipes) == {"stdout", "stderr"}
    finally:
        _mm_hub.release_managed_background_process = orig_release


def _run_monitor_with_group(
    monkeypatch: pytest.MonkeyPatch, group_id: int | None, probe_results: list[Any]
) -> list[tuple[str, Any]]:
    """Run a clean-exit monitor whose owned process leads ``group_id``.

    ``probe_results`` is consumed by the signal-0 probes; each entry either
    returns (group still populated) or is an exception instance to raise.
    """
    import os
    import signal as _signal

    import sidecar.runtime.monitor_manager as _mm_hub
    from sidecar.runtime.monitor_manager_streaming import _MonitorStreamingMixin

    calls: list[tuple[str, Any]] = []
    probes = list(probe_results)

    def fake_killpg(pgid: int, sig: int) -> None:
        calls.append(("killpg", (pgid, sig)))
        if sig == 0:
            result = probes.pop(0) if probes else ProcessLookupError()
            if isinstance(result, BaseException):
                raise result

    monkeypatch.setattr(os, "killpg", fake_killpg, raising=False)
    monkeypatch.setattr(_signal, "SIGKILL", 9, raising=False)
    monkeypatch.setattr(
        _mm_hub, "release_managed_background_process", lambda _job: calls.append(("release", None))
    )

    class DummyMonitor(_MonitorStreamingMixin):
        def _finish_active(self, *_a: Any, **_kw: Any) -> None:
            return None

        def _record_output_event(self, *_a: Any, **_kw: Any) -> None:
            return None

    owned = None if group_id is None else SimpleNamespace(process_group_id=group_id)
    job = SimpleNamespace(
        process=SimpleNamespace(
            stdout=io.BytesIO(b""), stderr=io.BytesIO(b""), wait=lambda timeout=None: 0, returncode=0
        ),
        owned_process=owned,
    )
    active = SimpleNamespace(monitor_id="m-grp", job=job, timeout_ms=5000)
    DummyMonitor()._run_monitor(active)  # type: ignore[arg-type]
    return calls


def test_jb222_clean_exit_sweeps_populated_posix_process_group(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import signal as _signal

    # Populated at the first probe, still populated after SIGTERM, gone after SIGKILL.
    from sidecar.runtime import monitor_manager_shared as shared

    monkeypatch.setattr(shared, "_GROUP_SWEEP_GRACE_SECONDS", 0.0)
    calls = _run_monitor_with_group(monkeypatch, 4242, [None, None, None])
    names = [c for c in calls if c[0] == "killpg" and c[1][1] != 0]
    assert names == [("killpg", (4242, _signal.SIGTERM)), ("killpg", (4242, 9))]
    assert calls[-1] == ("release", None)


def test_jb222_group_sweep_skips_empty_group_and_ignores_lookup_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import os
    import signal as _signal

    from sidecar.runtime import monitor_manager_shared as shared

    # Empty group: the PGID may be reused, so nothing is signalled.
    calls = _run_monitor_with_group(monkeypatch, 4242, [ProcessLookupError()])
    assert [c for c in calls if c[0] == "killpg" and c[1][1] != 0] == []
    assert calls[-1] == ("release", None)
    # No group id at all (Windows job object path, or an unowned fake): no killpg.
    calls = _run_monitor_with_group(monkeypatch, None, [])
    assert [c for c in calls if c[0] == "killpg"] == []

    # SIGTERM racing the group's own exit is not an error.
    seen: list[int] = []

    def racing_killpg(_pgid: int, sig: int) -> None:
        seen.append(sig)
        if sig != 0:
            raise ProcessLookupError()

    monkeypatch.setattr(os, "killpg", racing_killpg, raising=False)
    shared._sweep_exited_process_group(
        SimpleNamespace(owned_process=SimpleNamespace(process_group_id=7))
    )
    assert seen == [0, _signal.SIGTERM]
