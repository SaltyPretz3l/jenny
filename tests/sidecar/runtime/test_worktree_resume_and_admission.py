"""Regression tests for Row 237 worktree transitions across resume, inference, snapshots, and checkpoints."""

from __future__ import annotations

from dataclasses import replace
from types import SimpleNamespace
from typing import Any

from sidecar.ai.routing.auto_checkpoint import _earlier_anchored_point
from sidecar.ai.routing.loop_runtime import LoopRuntime
from sidecar.ai.routing.router import ToolExecutionOutcome
from sidecar.ai.routing.tool_execution_snapshots import update_read_snapshot_cache
from sidecar.ai.routing.worktree_transition import consume_and_apply_transition
from sidecar.runtime import chat as chat_hub
from sidecar.runtime.chat_models import ChatRequestContext
from sidecar.runtime.chat_resume_prompt_states import rebuild_live_prompt_prefix
from sidecar.runtime.chat_resume_run import _transition_after_approved_calls
from sidecar.runtime.chat_resume_setup import ResumePlanState
from sidecar.runtime.execution_context import ExecutionContext, execution_context_from_params
from sidecar.runtime.inference_admission import (
    InferenceAttemptContext,
    InferenceAttemptOutcome,
    build_inference_admission_callback,
)
from sidecar.runtime.operation_admission import build_operation_admission_callback


def _make_ec(*, root_path: str, root_id: str, authority_revision: str) -> ExecutionContext:
    parsed = execution_context_from_params(
        {
            "execution_context": {
                "schema_version": 1,
                "authority_revision": authority_revision,
                "project_id": "project_1",
                "root_path": root_path,
                "root_id": root_id,
                "root_revision": 1,
                "device_id": "1",
                "inode": "100",
                "tool_policy_snapshot": {"version": 1, "legacy_policies": {}, "rules": []},
                "knowledge_roots": [],
                "skills_config": {
                    "skills_bundled_root": None,
                    "skills_user_root": None,
                    "skills_project_root": None,
                    "skills_bundled_enabled": False,
                    "skills_user_enabled": False,
                    "skills_project_enabled": False,
                    "skills_disabled_ids": [],
                    "skills_auto_index": "auto",
                },
            }
        }
    )
    assert parsed is not None
    return parsed


def test_inference_admission_and_operation_continuation_follow_worktree_transition() -> None:
    ec_main = _make_ec(root_path="D:/Work/jenny", root_id="root_main", authority_revision="rev_1")
    ec_wt = _make_ec(root_path="D:/scratch/jenny-wt/row236", root_id="root_wt", authority_revision="rev_2")
    sent: list[dict[str, Any]] = []

    def writer(msg: dict[str, Any]) -> None:
        sent.append(msg)

    def reader_factory(expected_id: int, **_kwargs: Any):
        def _read(_timeout: float) -> dict[str, Any]:
            params = sent[-1]["params"]
            status = "settled" if params["phase"] == "settle" else "granted"
            return {
                "jsonrpc": "2.0",
                "id": expected_id,
                "result": {
                    "schema_version": 1,
                    "status": status,
                    "operation_id": params["operation_id"],
                },
            }

        return _read

    inf_admit = build_inference_admission_callback(
        request_id="req_1",
        session_id="sess_1",
        execution_context=ec_main,
        engine_type="openai-compatible",
        write_message=writer,
        response_reader_factory=reader_factory,
        cancel_handle=None,
    )
    op_admit = build_operation_admission_callback(
        request_id="req_1",
        session_id="sess_1",
        execution_context=ec_main,
        write_message=writer,
        response_reader_factory=reader_factory,
        cancel_handle=None,
        continuation_enabled=True,
    )
    assert inf_admit is not None and op_admit is not None
    child_provider = inf_admit.bind_provider("fallback-provider")  # type: ignore[attr-defined]

    req_ctx = ChatRequestContext(
        request_id="req_1",
        trace_id="t1",
        session_id="sess_1",
        mode="assist",
        approvals_pre_granted=False,
        execution_context=ec_main,
    )
    runtime = LoopRuntime(
        request_id="req_1",
        session_id="sess_1",
        request_context=req_ctx,
        operation_admission=op_admit,
        inference_admission=inf_admit,
        continuation_checkpoint=lambda _payload: {"ok": True},
    )
    runtime.pending_worktree_transition = {
        "call_id": "c_wt",
        "execution_context": ec_wt.to_wire(),
    }

    consume_and_apply_transition(runtime, req_ctx, {})

    # C1: both parent and provider-bound inference admission send rev_2 on admit & settle.
    lease = inf_admit(
        InferenceAttemptContext(
            request_id="req_1",
            session_id="sess_1",
            provider="openai-compatible",
            model="qwen",
            request_source="chat",
            attempt=1,
            streaming=False,
        )
    )
    assert sent[-1]["params"]["authority_revision"] == "rev_2"
    lease.settle(InferenceAttemptOutcome(status="succeeded", cleanup="confirmed"))
    assert sent[-1]["params"]["authority_revision"] == "rev_2"

    child_lease = child_provider(
        InferenceAttemptContext(
            request_id="req_1",
            session_id="sess_1",
            provider="fallback-provider",
            model="qwen-fallback",
            request_source="chat",
            attempt=2,
            streaming=False,
        )
    )
    assert sent[-1]["params"]["authority_revision"] == "rev_2"
    child_lease.settle(InferenceAttemptOutcome(status="succeeded", cleanup="confirmed"))
    assert sent[-1]["params"]["authority_revision"] == "rev_2"

    # M1: continuation_checkpoint cleared and tool resource admission drops continuation_enabled.
    assert runtime.continuation_checkpoint is None
    res_lease = op_admit.acquire_resource(  # type: ignore[attr-defined]
        operation_id="op_res_1",
        tool_name="edit_file",
        arguments={"path": "app.txt"},
    )
    assert sent[-1]["params"]["authority_revision"] == "rev_2"
    assert res_lease is not None


def test_chat_resume_run_preserves_mid_turn_worktree_transition() -> None:
    ec_main = _make_ec(root_path="D:/Work/jenny", root_id="root_main", authority_revision="rev_1")
    ec_wt = _make_ec(root_path="D:/scratch/jenny-wt/row236", root_id="root_wt", authority_revision="rev_2")

    pre_ctx = ChatRequestContext(
        request_id="req_1",
        trace_id="t1",
        session_id="sess_1",
        mode="assist",
        approvals_pre_granted=False,
        execution_context=ec_main,
    )
    post_ctx = replace(pre_ctx, execution_context=ec_wt)
    runtime = LoopRuntime(request_id="req_1", session_id="sess_1", request_context=post_ctx)

    assembled_contexts: list[Any] = []
    contract = SimpleNamespace(status_entries=(), prompt_schemas=())
    kernel = SimpleNamespace(
        _assemble_tool_contract=lambda *, request_context, resolution_context: (
            assembled_contexts.append(request_context) or contract
        )
    )
    plan = SimpleNamespace(
        request_context=pre_ctx,
        tool_resolution_context=None,
        system_prompt="base prompt",
    )
    state = ResumePlanState(
        working_messages=[{"role": "system", "content": "base prompt"}],
        outcomes=[],
        streamed_event_types=set(),
        tool_payload=[],
        iteration_calls=[],
        request_context=pre_ctx,
        tool_contract=contract,
        round_carry=None,  # type: ignore[arg-type]
        refused_repeatedly=False,
        remaining_calls=[],
        audit_metadata_by_call={},
        trusted_plan_artifact_write_call_ids=frozenset(),
        change_set_id="",
    )

    next_state, _prompt = _transition_after_approved_calls(
        plan=plan,  # type: ignore[arg-type]
        stack=SimpleNamespace(config=SimpleNamespace()),
        kernel=kernel,
        brain_container=SimpleNamespace(),  # type: ignore[arg-type]
        runtime=runtime,
        state=state,
        live_params={},
    )
    assert next_state.request_context.execution_context == ec_wt
    assert runtime.request_context.execution_context == ec_wt
    assert assembled_contexts[-1].execution_context == ec_wt


def test_read_snapshot_cache_clears_on_worktree_switch_and_delete() -> None:
    cache: dict[str, dict[str, object]] = {"app.txt": {"path": "app.txt", "hash": "main_hash"}}
    update_read_snapshot_cache(
        SimpleNamespace(),
        cache,
        tool_name="worktree_select",
        success=True,
        metadata={"result_kind": "worktree_select", "active_root_changed": True},
    )
    assert cache == {}

    cache["app.txt"] = {"path": "app.txt", "hash": "wt_hash"}
    update_read_snapshot_cache(
        SimpleNamespace(),
        cache,
        tool_name="worktree_delete",
        success=True,
        metadata={"result_kind": "worktree_delete", "active_root_cleared": True},
    )
    assert cache == {}


def test_earlier_anchored_point_ignores_checkpoints_before_worktree_switch() -> None:
    main_point = {
        "kind": "git_checkpoint",
        "ref": "refs/jenny/checkpoints/sess1/1",
        "created_at": "2026-12-11T10:00:00.000Z",
    }
    wt_point = {
        "kind": "git_checkpoint",
        "ref": "refs/jenny/checkpoints/sess1/2",
        "created_at": "2026-12-11T10:01:00.000Z",
    }

    pre_switch_outcome = ToolExecutionOutcome(
        tool_name="edit_file",
        output="edited main",
        success=True,
        tool_input={},
        error_code=None,
        metadata={"scripted_change_review": {"restore_point": main_point}},
        call_id="c1",
    )
    switch_outcome = ToolExecutionOutcome(
        tool_name="worktree_select",
        output="switched",
        success=True,
        tool_input={},
        error_code=None,
        metadata={"result_kind": "worktree_select", "active_root_changed": True},
        call_id="c2",
    )
    post_switch_outcome = ToolExecutionOutcome(
        tool_name="edit_file",
        output="edited wt",
        success=True,
        tool_input={},
        error_code=None,
        metadata={"scripted_change_review": {"restore_point": wt_point}},
        call_id="c3",
    )

    loop_after_switch = SimpleNamespace(
        restore_point=None,
        outcomes=[pre_switch_outcome, switch_outcome],
    )
    assert _earlier_anchored_point(loop_after_switch) is None

    loop_after_wt_edit = SimpleNamespace(
        restore_point=None,
        outcomes=[pre_switch_outcome, switch_outcome, post_switch_outcome],
    )
    assert _earlier_anchored_point(loop_after_wt_edit) == wt_point


def test_rebuild_live_prompt_prefix_accepts_post_switch_prompt_execution_context(monkeypatch) -> None:
    from sidecar.runtime.approval_plan import ApprovalPlan

    ec_main = _make_ec(root_path="D:/Work/jenny", root_id="root_main", authority_revision="rev_1")
    ec_wt = _make_ec(root_path="D:/scratch/jenny-wt/row236", root_id="root_wt", authority_revision="rev_2")

    def fake_build_prompt(target_plan: Any, **_kwargs: Any) -> str:
        root = target_plan.request_context.execution_context.root_path
        return f"SYSTEM_PROMPT::{root}"

    def fake_dynamic(**kwargs: Any) -> list[dict[str, Any]]:
        target_plan = kwargs.get("plan")
        root = target_plan.request_context.execution_context.root_path
        return [{"role": "system", "content": f"## Runtime Skills Overlay\nRoot: {root}"}]

    monkeypatch.setattr(chat_hub, "_build_live_approval_system_prompt", fake_build_prompt)
    monkeypatch.setattr(chat_hub, "_build_live_dynamic_system_messages", fake_dynamic)

    wt_ctx = ChatRequestContext(
        request_id="req_1",
        trace_id="t1",
        session_id="sess_1",
        mode="assist",
        approvals_pre_granted=False,
        execution_context=ec_wt,
    )
    plan = ApprovalPlan(
        call_id="c_edit",
        approved_call_id="c_edit",
        request_id="req_1",
        trace_id="t1",
        session_id="sess_1",
        request_context=wt_ctx,
        latest_user_content="edit app.txt",
        working_messages=(
            {"role": "system", "content": "SYSTEM_PROMPT::D:/Work/jenny"},
            {"role": "system", "content": "## Runtime Skills Overlay\nRoot: D:/Work/jenny"},
            {"role": "user", "content": "edit app.txt"},
        ),
        generation_result=SimpleNamespace(),
        tool_calls=(),
        frozen_inputs=(),
        tool_contract=SimpleNamespace(status_entries=()),
        tool_resolution_context=None,
        read_snapshot_cache={},
        outcomes=(),
        usage_totals=None,
        streamed_event_types=frozenset(),
        system_prompt="SYSTEM_PROMPT::D:/Work/jenny",
        prompt_cache_enabled=False,
        cache_source_key="",
        remaining_iterations=4,
        request_messages_hash="",
        tool_payload=(),
        tool_statuses=(),
        tool_contract_hash="",
        effective_args_fingerprint="",
        execution_context_fingerprint="",
        model_identity_fingerprint="",
        system_prompt_hash="",
        sampling_params_hash="",
        message_history_hash="",
        parent_approval_plan_hash="",
        approval_plan_hash="",
        personality_rendered=False,
        prompt_execution_context=ec_main,
    )
    brain = SimpleNamespace(
        stack=SimpleNamespace(
            config=SimpleNamespace(engine_type="openai-compatible"),
            router=SimpleNamespace(),
        )
    )
    prefix = rebuild_live_prompt_prefix(
        plan,
        brain_container=brain,
        live_params={},
        canonical_session_messages=None,
        tool_contract=SimpleNamespace(status_entries=()),
    )
    assert prefix.system_prompt_mismatch is False
    assert prefix.message_history_mismatch is False

    # External tampering with frozen system prompt still triggers drift!
    tampered = replace(plan, system_prompt="SYSTEM_PROMPT::TAMPERED")
    tampered_prefix = rebuild_live_prompt_prefix(
        tampered,
        brain_container=brain,
        live_params={},
        canonical_session_messages=None,
        tool_contract=SimpleNamespace(status_entries=()),
    )
    assert tampered_prefix.system_prompt_mismatch is True
