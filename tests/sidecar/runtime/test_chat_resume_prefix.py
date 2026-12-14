"""Focused tests for ``sidecar.runtime.chat_resume_prefix`` helpers."""

from __future__ import annotations

from dataclasses import replace
from types import SimpleNamespace

import pytest

from sidecar.ai.context.builder import ContextBuilder
from sidecar.ai.context.runtime_message_markers import PLAN_MODE_OVERLAY_HEADING
from sidecar.runtime.chat import _validate_approval_plan_live_context
from sidecar.runtime.chat_resume_prefix import plan_personality_block_present
from sidecar.runtime.turn_retry import InnerRetryableTurnError
from tests.sidecar.runtime.test_chat import (
    _approval_validation_brain_container,
    _ApprovalResumeRouter,
    _build_approval_plan_for_chat_tests,
)


def test_plan_personality_block_present_reads_recorded_field() -> None:
    assert plan_personality_block_present(SimpleNamespace(personality_rendered=True)) is True
    assert plan_personality_block_present(SimpleNamespace(personality_rendered=False)) is False


def test_plan_personality_block_present_missing_plan_is_false() -> None:
    """chat_resume passes ``plan=None`` on resumes without a cached plan
    (it null-checks the plan only AFTER this call), so a missing plan must
    read as "no personality block" rather than raising."""
    assert plan_personality_block_present(None) is False


@pytest.mark.parametrize("typed_context", ["## Active File\nnotes.md", "## Personality\nOwner note"])
@pytest.mark.parametrize("changed_request", [False, True])
def test_budget_relocated_plan_overlay_does_not_self_drift(typed_context, changed_request):
    plan = _build_approval_plan_for_chat_tests()
    # Budget assembly reinserts runtime overlays after the entire system run,
    # including Electron's typed context. Reproduce that production operation.
    prefix = [*plan.working_messages[:-1], {"role": "system", "content": typed_context}]
    messages = ContextBuilder.insert_runtime_system_messages(
        SimpleNamespace(is_runtime_system_message=ContextBuilder.is_runtime_system_message),
        [*prefix, plan.working_messages[-1]],
        [f"{PLAN_MODE_OVERLAY_HEADING}\nInspect only"],
    )
    plan = replace(
        plan, working_messages=tuple(messages),
        request_context=replace(plan.request_context, plan_mode=True, read_only=True),
        personality_rendered=typed_context.startswith("## Personality"),
    )
    if plan.personality_rendered:
        # A typed personality replaces (not supplements) the bare overlay.
        plan = replace(plan, working_messages=tuple(
            row for i, row in enumerate(plan.working_messages) if i != 1
        ))
    router = _ApprovalResumeRouter(frozen_inputs=plan.frozen_inputs)
    params = {"messages": [{"role": "user", "content": "changed" if changed_request else "write notes.md"}]}
    if changed_request:
        with pytest.raises(InnerRetryableTurnError) as caught:
            _validate_approval_plan_live_context(
                plan, brain_container=_approval_validation_brain_container(router),
                live_params=params, canonical_session_messages=[],
            )
        assert caught.value.diagnostic_components == ("request_messages",)
    else:
        _validate_approval_plan_live_context(
            plan, brain_container=_approval_validation_brain_container(router),
            live_params=params, canonical_session_messages=[],
        )


def test_sub_agent_prompt_slimming_and_approval_resume_parity(tmp_path) -> None:
    """Row 234 1A & 2C: sub-agents omit Diagrams/Mockups/Personality on send AND resume; automation keeps them."""
    from sidecar.ai.config_models import RuntimeConfig
    from sidecar.ai.context.builder_shared import RuntimeToolStatus
    from sidecar.ai.routing.iteration_limits import (
        AGENT_SURFACE_AUTOMATION,
        AGENT_SURFACE_MAIN,
        AGENT_SURFACE_SUB_AGENT,
        is_sub_agent_surface,
    )
    from sidecar.ai.routing.turn_prompt import TurnPromptInput, build_system_prompt_for_statuses
    from sidecar.runtime.chat_models import ChatRequestContext
    from sidecar.runtime.chat_resume import (
        _build_live_approval_system_prompt,
        _build_live_dynamic_system_messages,
    )

    config = RuntimeConfig(
        engine_type="openai-compatible",
        model="Qwen4-35B-A3B",
        tools_workspace_root=str(tmp_path),
        session_start_date="2026-12-10",
    )
    builder = ContextBuilder(workspace_root=tmp_path)
    statuses = (
        RuntimeToolStatus(
            name="read_file", display_name="Read File", available=True, tool_family="filesystem"
        ),
    )

    # Predicate explicitly distinguishes sub_agent/depth>0 from main and automation.
    main_ctx = ChatRequestContext(
        request_id="req-main", trace_id=None, session_id="s1", mode="assist",
        approvals_pre_granted=False, agent_surface=AGENT_SURFACE_MAIN, agent_depth=0,
        session_start_date="2026-12-10", current_date="2026-12-10",
    )
    auto_ctx = replace(main_ctx, request_id="req-auto", agent_surface=AGENT_SURFACE_AUTOMATION)
    child_ctx = replace(
        main_ctx, request_id="req-child", agent_surface=AGENT_SURFACE_SUB_AGENT, agent_depth=1
    )
    assert is_sub_agent_surface(main_ctx) is False
    assert is_sub_agent_surface(auto_ctx) is False
    assert is_sub_agent_surface(child_ctx) is True

    kernel = SimpleNamespace(_config=config, _engine=None, _context_builder=builder)
    auto_prompt = str(
        build_system_prompt_for_statuses(
            TurnPromptInput.from_kernel(
                kernel=kernel, request_context=auto_ctx, learned_lessons=None,
                prompt_cache_enabled=True, pinned_current_date="2026-12-10",
                latest_user_content="Run scheduled brief",
            ),
            statuses,
        )
    )
    assert "## Diagrams" in auto_prompt
    assert "## Mockups" in auto_prompt

    child_prompt = str(
        build_system_prompt_for_statuses(
            TurnPromptInput.from_kernel(
                kernel=kernel, request_context=child_ctx, learned_lessons=None,
                prompt_cache_enabled=True, pinned_current_date="2026-12-10",
                latest_user_content="Inspect sidecar files",
            ),
            statuses,
        )
    )
    assert "## Diagrams" not in child_prompt
    assert "## Mockups" not in child_prompt
    assert "evidence-backed report" in child_prompt

    # Approval resume rebuilds the exact same slim prompt and suppresses Personality.
    brain = SimpleNamespace(
        stack=SimpleNamespace(
            config=config, engine=None, router=SimpleNamespace(_context_builder=builder)
        )
    )
    plan = SimpleNamespace(
        request_context=child_ctx,
        latest_user_content="Inspect sidecar files",
        prompt_cache_enabled=True,
        personality_rendered=False,
        working_messages=({"role": "system", "content": child_prompt},),
    )
    resumed_prompt = str(
        _build_live_approval_system_prompt(
            plan, brain_container=brain, live_params={}, tool_statuses=statuses
        )
    )
    assert resumed_prompt == child_prompt
    resumed_dynamic = _build_live_dynamic_system_messages(
        brain_container=brain, tool_statuses=statuses, plan=plan
    )
    assert all("## Personality" not in str(m.get("content") or "") for m in resumed_dynamic)
