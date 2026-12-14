"""The turn prompt builders, the full-schema count, and the retired tool filter's guard.

Row 230 R1 retired the budget-aware tool filter: the tool payload the contract builds is the
payload a turn sends, whatever the context pressure. This file holds the shared prompt-input
harness (other prompt tests import it), the builders' own cases, the budget preflight's
terminal-compaction cases that rode with the old filter's harness, and the regression guard
for the retirement.
"""

from __future__ import annotations

import logging
from dataclasses import replace
from typing import Any

import pytest

from sidecar.ai.config import RuntimeConfig
from sidecar.ai.config_models import ToolPolicySnapshot
from sidecar.ai.context.builder import ContextBuilder
from sidecar.ai.context.compaction import CompactionResult
from sidecar.ai.context.token_budget import BudgetTracker, CharEstimationBackend, TokenBudget
from sidecar.ai.routing import turn_prompt
from sidecar.ai.routing.chat_decision_preflight import (
    _BudgetPreflightContext,
    _CompactionInput,
    _terminal_compaction_result,
)
from sidecar.ai.routing.router import AgentKernel
from sidecar.ai.routing.turn_prompt import TurnPromptInput
from sidecar.ai.tools.assembly import AssembledToolContract, AssembledToolEntry
from sidecar.ai.tools.catalog import CanonicalToolDescriptor
from sidecar.ai.tools.models import GenerationResult
from sidecar.runtime.chat_models import ChatRequestContext
from sidecar.runtime.execution_context import ExecutionContext
from tests.sidecar.ai.routing.test_chat_decision import _StubMCPClient

_TOOL_COUNT = 24


class _Config:
    tools_enabled = True
    engine_type = "chatgpt"
    model = "probe-model"
    system_prompt = "s" * 52_000
    system_prompt_profile = "auto"
    assistant_name = "Jenny"
    tools_workspace_manifest_enabled = False


class _PromptEngine:
    pass


class _PromptContextBuilder:
    def build_system_prompt(self, prompt: str, **_kwargs: Any) -> str:
        return prompt

    def build_skills_system_message(self, **_kwargs: Any) -> str:
        return ""

    def build_context_pressure_advisory(self, _status: Any) -> str:
        return ""

    def insert_runtime_system_messages(
        self,
        messages: list[dict[str, object]],
        runtime_messages: list[str],
    ) -> list[dict[str, object]]:
        return [
            *messages,
            *(
                {"role": "system", "content": content.strip()}
                for content in runtime_messages
                if content.strip()
            ),
        ]


class _RecordingContextBuilder(_PromptContextBuilder):
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    def build_system_prompt(self, prompt: str, **kwargs: Any) -> str:
        self.calls.append(dict(kwargs))
        return prompt


class _PromptKernel:
    def __init__(self) -> None:
        self._config = _Config()
        self._engine = _PromptEngine()
        self._context_builder: Any = _PromptContextBuilder()


def _prompt_input(kernel: _PromptKernel, **changes: Any) -> TurnPromptInput:
    request_context = ChatRequestContext(
        request_id="req-prompt",
        trace_id=None,
        session_id="session-prompt",
        mode="chat",
        approvals_pre_granted=True,
    )
    base = TurnPromptInput.from_kernel(
        kernel=kernel,
        request_context=request_context,
        learned_lessons=None,
        prompt_cache_enabled=False,
        pinned_current_date="2026-08-29",
        latest_user_content="hello",
    )
    return replace(base, **changes)


def _execution_context(root_path: str | None) -> ExecutionContext:
    return ExecutionContext(
        schema_version=1, authority_revision="revision", project_id="project_probe",
        root_path=root_path, root_id="root" if root_path else None,
        root_revision=1 if root_path else 0, device_id=None, inode=None,
        tool_policy_snapshot=ToolPolicySnapshot(), knowledge_roots=(),
    )


@pytest.mark.parametrize("root_path", [None, "C:/bound/project"])
def test_prompt_for_statuses_forwards_request_authority_root(root_path: str | None) -> None:
    """An unbound request (root None) must reach the builder as ``None``, not be omitted."""
    kernel = _PromptKernel()
    builder = _RecordingContextBuilder()
    kernel._context_builder = builder
    context = _prompt_input(kernel)
    context = replace(
        context,
        request_context=replace(
            context.request_context, execution_context=_execution_context(root_path)
        ),
    )

    turn_prompt.build_system_prompt_for_statuses(context, ())

    assert builder.calls and "request_workspace_root" in builder.calls[-1]
    assert builder.calls[-1]["request_workspace_root"] == root_path


def test_prompt_for_statuses_without_execution_context_keeps_builder_root() -> None:
    kernel = _PromptKernel()
    builder = _RecordingContextBuilder()
    kernel._context_builder = builder

    turn_prompt.build_system_prompt_for_statuses(_prompt_input(kernel), ())

    assert builder.calls and "request_workspace_root" not in builder.calls[-1]


def test_prompt_for_statuses_carries_the_turn_inputs_to_the_builder() -> None:
    kernel = _PromptKernel()
    builder = _RecordingContextBuilder()
    kernel._context_builder = builder
    statuses = (object(), object())

    turn_prompt.build_system_prompt_for_statuses(
        _prompt_input(kernel, latest_user_content="fix the parser"), statuses
    )

    call = builder.calls[-1]
    assert call["tool_statuses"] == list(statuses)
    assert call["latest_user_content"] == "fix the parser"
    assert call["current_date"] == "2026-08-29"
    assert call["engine_type"] == "chatgpt"
    assert "cache_aware" not in call


def test_count_full_tool_schemas_counts_only_schemas_with_parameters() -> None:
    payload = [
        {"name": "read_file", "parameters": {}},
        {"name": "web_search", "defer_loading": True},
        {"name": "grep_search", "parameters": {"type": "object"}},
    ]

    assert turn_prompt.count_full_tool_schemas(payload) == 2
    assert turn_prompt.count_full_tool_schemas([]) == 0


def _contract(hidden_names: frozenset[str] = frozenset()) -> AssembledToolContract:
    entries = []
    for index in range(_TOOL_COUNT):
        name = f"tool_{index:02d}"
        descriptor = CanonicalToolDescriptor(
            name=name,
            description=f"Tool {index}",
            input_schema={"type": "object", "properties": {}},
            side_effecting=False,
            read_only=True,
        )
        entries.append(
            AssembledToolEntry(
                descriptor=descriptor,
                available=True,
                prompt_schema=(
                    None
                    if name in hidden_names
                    else {
                        "name": name,
                        "description": descriptor.description,
                        "parameters": descriptor.input_schema,
                    }
                ),
            )
        )
    return AssembledToolContract(tuple(entries))


class _TerminalKernel:
    def __init__(self) -> None:
        self._context_builder = _PromptContextBuilder()

    def _context_tokens_estimate(self, messages: list[dict[str, object]]) -> int:
        return len(messages)


def _terminal_inputs(
    content: str,
) -> tuple[_BudgetPreflightContext, _CompactionInput, CompactionResult]:
    budget = TokenBudget(context_window=8_192, max_output_tokens=2_048)
    tracker = BudgetTracker(
        budget=budget,
        num_tools=24,
        backend=CharEstimationBackend(),
    )
    messages = [{"role": "user", "content": content}]
    context = _BudgetPreflightContext(
        kernel=_TerminalKernel(),
        feature_flags={},
        tool_payload=[{"parameters": {}}] * 24,
        prompt_cache_enabled=False,
        request_id="req-terminal",
        session_id="session-terminal",
        system_prompt_text="system",
        runtime=None,
        cache_break_detector=None,
        cache_source_key="cache-key",
        reasoning_effort=None,
        input_complete=True,
    )
    compaction = _CompactionInput(
        working_messages=messages,
        runtime_system_messages=[],
        budget=budget,
        budget_tracker=tracker,
        num_tools=24,
        status=object(),
    )
    result = CompactionResult(
        messages=messages,
        strategy="none",
        tokens_before=0,
        tokens_after=0,
        error="Context budget exhausted.",
    )
    return context, compaction, result


def test_compaction_soft_overrun_proceeds_below_physical_limit(
    caplog: pytest.LogCaptureFixture,
) -> None:
    context, compaction, compaction_result = _terminal_inputs("x" * 20_000)

    with caplog.at_level(logging.WARNING, logger="sidecar.ai.routing.chat_decision"):
        result = _terminal_compaction_result(context, compaction, compaction_result)

    assert result.terminal_decision is None
    records = [
        record
        for record in caplog.records
        if getattr(record, "event", None) == "ai.router.compaction_soft_overrun_proceeding"
    ]
    assert len(records) == 1
    assert records[0].data == {
        "tokens_used": 5_004,
        "hard_limit": 6_144,
        "num_tools": 24,
    }


def test_compaction_terminal_is_preserved_at_physical_limit() -> None:
    context, compaction, compaction_result = _terminal_inputs("x" * 25_000)

    result = _terminal_compaction_result(context, compaction, compaction_result)

    assert result.terminal_decision is not None
    assert result.terminal_decision.terminal_error_code == "CMP-CTX-0002"


class _CapturingEngine:
    supports_tool_calling = True

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    def generate_with_tools(self, **kwargs: Any) -> GenerationResult:
        self.calls.append(kwargs)
        return GenerationResult(content="ok", finish_reason="stop")

    def get_model_max_output_tokens(self) -> int:
        return 4_096

    def get_model_context_length(self) -> int:
        return 32_768


def _sent_tool_names(history_chars: int) -> tuple[list[str], int]:
    """Names of the tools one turn sends, and the decision's schema count, at this history size."""
    config = replace(
        RuntimeConfig(engine_type="mock", model="mock-v1"),
        tools_workspace_root="C:/workspace",
        mode="assist",
        feature_flags={"token_budget": True, "tool_search": True},
    )
    engine = _CapturingEngine()
    router = AgentKernel(
        config=config,
        engine=engine,
        mcp_client=_StubMCPClient(),
        context_builder=ContextBuilder(None),
    )

    def assemble(
        *, request_context: ChatRequestContext, resolution_context: Any = None, **_kwargs: Any
    ) -> AssembledToolContract:
        del request_context
        # Honours a budget filter's hidden names, as the real assembler does.
        return _contract(getattr(resolution_context, "budget_filtered_names", frozenset()))

    router._assemble_tool_contract = assemble  # type: ignore[method-assign]
    decision = router.build_chat_decision(
        request_context=ChatRequestContext(
            request_id="req-pressure",
            trace_id=None,
            session_id="session-pressure",
            mode="chat",
            approvals_pre_granted=True,
        ),
        request_id="req-pressure",
        messages=[
            {"role": "user", "content": "x " * (history_chars // 2)},
            {"role": "assistant", "content": "ok"},
            {"role": "user", "content": "go"},
        ],
        latest_user_content="go",
        mode="chat",
        approvals_pre_granted=True,
    )
    assert engine.calls, "the stub engine was never asked to generate"
    sent = [str(tool["name"]) for tool in engine.calls[0]["tools"]]
    return sent, decision.tool_schema_count


@pytest.mark.parametrize(
    "history_chars",
    [
        pytest.param(100, id="no-pressure"),
        pytest.param(60_000, id="warning-pressure"),
        pytest.param(70_000, id="error-pressure"),
    ],
)
def test_a_turn_under_context_pressure_sends_every_schema_the_contract_built(
    history_chars: int,
) -> None:
    """Regression guard for retiring the tool filter: pressure used to cap this at 12 or 5."""
    sent, schema_count = _sent_tool_names(history_chars)

    assert sent == [f"tool_{index:02d}" for index in range(_TOOL_COUNT)]
    assert schema_count == _TOOL_COUNT
