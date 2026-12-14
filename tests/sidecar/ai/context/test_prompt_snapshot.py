"""Phase 12A I.B.2: snapshot tests for the system-prompt assembly.

These scenarios lock the cacheable-prefix shape and runtime-overlay insertion
ordering established by Phases 9A/9B. They snapshot the **shape** (sections,
headings, the ``<!-- CACHE_BOUNDARY -->`` marker, runtime-overlay order),
not the prose — see ``_snapshot_support.py:redact`` for the redaction
contract and the snapshot-drift discipline.

Drift from these snapshots will silently break prompt caching. Treat a
failure here as a load-bearing signal:

1. Read the unified diff in pytest output.
2. If the change is intentional, regenerate with ``JENNY_UPDATE_SNAPSHOTS=1``.
3. If accidental, fix the regression.

Phase 12B / I.B.6 reuses the assembly helpers via
``_prompt_assembly_support.py`` and adds a parametrized cross-mode table at
``test_prompt_cross_mode.py``.
"""

from __future__ import annotations

from tests.sidecar.ai.context._prompt_assembly_support import (
    SNAPSHOTS_ROOT,
    assemble,
    memory_overlay,
    plan_overlay,
)
from tests.sidecar.ai.context._snapshot_support import assert_matches_snapshot


def test_default_no_overlays_snapshot() -> None:
    """Locks the bare cacheable prefix and the ``<!-- CACHE_BOUNDARY -->`` marker."""
    actual = assemble(runtime_overlays=[])
    assert_matches_snapshot(actual, SNAPSHOTS_ROOT / "default_no_overlays.txt")


def test_memory_only_snapshot() -> None:
    """Memory-recall overlay alone."""
    actual = assemble(runtime_overlays=[memory_overlay()])
    assert_matches_snapshot(actual, SNAPSHOTS_ROOT / "default_memory_only.txt")


def test_plan_only_snapshot() -> None:
    """Plan-mode overlay alone."""
    actual = assemble(runtime_overlays=[plan_overlay()])
    assert_matches_snapshot(actual, SNAPSHOTS_ROOT / "default_plan_only.txt")


def test_row234_baseline_coding_turn_prompt_size_budget(tmp_path) -> None:
    """Row 234 §3D: local Qwen-style coding turn stays at or under 8,000 chars."""
    from types import SimpleNamespace

    from sidecar.ai.config_models import RuntimeConfig
    from sidecar.ai.context.builder import ContextBuilder
    from sidecar.ai.context.builder_shared import RuntimeToolStatus
    from sidecar.ai.routing.system_messages import (
        build_leading_runtime_overlays,
        render_turn_context_row,
    )
    from sidecar.ai.routing.turn_prompt import TurnPromptInput, build_system_prompt_for_statuses
    from sidecar.runtime.chat_models import ChatRequestContext

    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "main.py").write_text("print('hi')\n", encoding="utf-8")
    config = RuntimeConfig(
        engine_type="openai-compatible",
        model="Qwen4-35B-A3B",
        tools_workspace_root=str(tmp_path),
        tools_workspace_manifest_enabled=True,
        session_start_date="2026-12-10",
    )
    builder = ContextBuilder(workspace_root=tmp_path)
    engine = SimpleNamespace(supports_tool_calling=True, supports_inband_tool_calling=False)
    kernel = SimpleNamespace(_config=config, _engine=engine, _context_builder=builder)
    req_ctx = ChatRequestContext(
        request_id="req-budget",
        trace_id=None,
        session_id="sess-budget",
        mode="assist",
        approvals_pre_granted=False,
        session_start_date="2026-12-10",
        current_date="2026-12-10",
        workspace_root_present=True,
    )
    tool_statuses = (
        RuntimeToolStatus(name="read_file", display_name="Read File", available=True, tool_family="filesystem"),
        RuntimeToolStatus(name="grep_search", display_name="Grep Search", available=True, tool_family="filesystem"),
        RuntimeToolStatus(name="glob_files", display_name="Glob Files", available=True, tool_family="filesystem"),
        RuntimeToolStatus(name="list_dir", display_name="List Dir", available=True, tool_family="filesystem"),
        RuntimeToolStatus(name="edit_file", display_name="Edit File", available=True, tool_family="filesystem"),
        RuntimeToolStatus(name="write_file", display_name="Write File", available=True, tool_family="filesystem"),
        RuntimeToolStatus(name="run_command", display_name="Run Command", available=True, tool_family="shell"),
        RuntimeToolStatus(name="git_status", display_name="Git Status", available=True, tool_family="git"),
        RuntimeToolStatus(name="git_diff", display_name="Git Diff", available=True, tool_family="git"),
        RuntimeToolStatus(name="git_log", display_name="Git Log", available=True, tool_family="git"),
        RuntimeToolStatus(name="tool_search", display_name="Tool Search", available=True, tool_family="discovery"),
        RuntimeToolStatus(
            name="workspace_manifest_read",
            display_name="Workspace Manifest Read",
            available=False,
            deferred=True,
            tool_family="workspace",
        ),
    )
    tool_payload = [{"name": s.name, "parameters": {"type": "object"}} for s in tool_statuses if s.available]
    user_query = "Inspect the routing pipeline files and check git diff for recent changes."
    turn_input = TurnPromptInput.from_kernel(
        kernel=kernel,
        request_context=req_ctx,
        learned_lessons=None,
        prompt_cache_enabled=True,
        pinned_current_date="2026-12-10",
        latest_user_content=user_query,
    )
    base_prompt = str(build_system_prompt_for_statuses(turn_input, tool_statuses))
    leading_overlays = build_leading_runtime_overlays(
        kernel, req_ctx, tool_payload=tool_payload, request_id="req-budget", session_id="sess-budget"
    )
    turn_ctx_row = render_turn_context_row(
        builder,
        config,
        tool_statuses=tool_statuses,
        latest_user_content=user_query,
        trailing_context_blocks=(),
        root_kwargs={"request_workspace_root": tmp_path},
    )
    trailing_text = str(turn_ctx_row["content"]) if turn_ctx_row else ""
    total_chars = len(base_prompt) + sum(len(o) for o in leading_overlays) + len(trailing_text)
    assert total_chars <= 8_000, (
        f"Baseline local coding turn exceeded 8,000-char budget: {total_chars} chars "
        f"(base={len(base_prompt)}, overlays={sum(len(o) for o in leading_overlays)}, "
        f"trailing={len(trailing_text)})"
    )
