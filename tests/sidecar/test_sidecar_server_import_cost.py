"""The sidecar server import graph must stay bounded and provider-lazy.

Every sidecar spawn pays this import cost in a fresh interpreter, so anything
reachable from ``sidecar.server`` at module scope is on the launch path.

Recorded on 2026-09-03, measured the same way this test measures (a count of
loaded ``sidecar.*`` names after ``import sidecar.server`` in a clean
interpreter), before and after making the six provider engines lazy:

    sidecar.* modules   365 -> 345
    total sys.modules   598 -> 578

Every module shed is a ``sidecar.*`` module -- the two deltas are both 20, so
no third-party package leaves the graph. Wall clock is deliberately NOT recorded
here: the only honest way to measure it is to run the before-tree from a
different directory, which changes the .pyc cache and the disk it is read from,
and the answer moves between roughly 40ms and 130ms depending on the method. The
module counts are deterministic; the timings are not.

Note the units, which have been got wrong twice: an early note recorded "562"
(a *delta* of total ``sys.modules`` against an interpreter baseline, not the
``sidecar.*`` count asserted here), and a later correction recorded "633" for
the before-total, which does not reproduce -- it is 598. Measure with
``import sidecar.server`` in a clean interpreter, and count the two sets
separately.

These tests assert the import GRAPH, never wall-clock timings, so they stay
deterministic on a loaded CI box.
"""

from __future__ import annotations

import json
import subprocess
import sys

# 2026-09-05: 352 after the workspace recovery program (mutation journal
# lifecycle + task_board/connections policy mirrors on the tool-loop path);
# the recovery RPC family itself is lazy in request_dispatch.py.
# 2026-09-10: 345 after deferring MCP transport construction/inspection to
# request use. Runtime admission/continuation modules are included in this count.
# 2026-09-23: 353 (bisected; one per landing, no single eager regression):
# pipe_stdin (server stdio gate), media_site (optional PDF add-on check),
# pdf_text (PDF reader, used at filesystem_content module scope), and two
# file-size splits (builder_workspace_files, phase_trace).
# 2026-09-30: 359. The ChatGPT model catalog (sidecar/ai/engines/chatgpt_model_catalog.py and
# sidecar/runtime/chatgpt_model_catalog.py) is read by config_parsing and capabilities at startup;
# the prefix-stability meter is imported per request in generation_diagnostics.py instead.
# 2026-10-01: 365 (one per landing, no single eager regression). Dogfood batches: write_progress,
# build_turn_tools, text_tool_calls, plan_presentation and compaction_diagnostics, all imported by
# the tool loop and context modules that were already eager. Settings cohesion: request_safety,
# read by tool_execution at module scope. The count sat at the 364 cap before the last one.
# 2026-10-15: 374 (row 58 W1). The schema v9 memory store split into six mixin
# modules imported by store.py at class-definition time (store_v9_migration,
# store_operations, store_write_support, store_writes, store_undo, store_lifecycle);
# the same wave deleted families, store_project_move and memory_suggestions. The
# memory tool handler (tool_execution_memory) loads on first use, not at startup.
# 2026-10-15: 378 (row 59 cp5a-1). Four new modules, each imported by an already-eager
# seam: context_rows and session_handoff (messages/token_budget/compaction context-row
# dispatch), turn_boundary (router and chat_decision_render), handoff_preparation
# (chat.send param parsing and tool-contract restriction).
# 2026-10-15: 401 at the landing of rows 58 W2-W4, 59 and 60 on main (each program stayed
# under its own cap; the union crossed it at the merge). Row 58 W2-W4 +17, reached from the
# memory service and request dispatch at import time: memory reflection (memory_reflection,
# request_dispatch_memory_reflection, store_reflection, reflection_checks, reflection_epochs),
# hybrid recall (hybrid_recall, recall_pipeline, recall_scoring, store_vectors, vector_index,
# sidecar.ai.semantic.vectors) and store_v10_migration. Row 59 cp5b/cp6 +7: context_rows,
# session_handoff, session_messages, turn_boundary, handoff_preparation,
# chat_workspace_capabilities, command_proposal_worker. Row 60 +4: compaction_micro,
# heuristic_fires, tool_recall, builtins.shell_harness. prefill_progress left the graph (-1).
# Open follow-up: an eager-import diet for the memory service (reflection and recall are
# request-time features).
# 2026-10-15: 390 after that diet (-11). Now loaded on first request: memory reflection
# (runtime.memory_reflection, request_dispatch_memory_reflection behind a method gate,
# reflection_checks), the hybrid vector leg (hybrid_recall, vector_index), recall_scoring
# (first recall), sidecar.ai.semantic + semantic.vectors (first embed step), and the
# migration steps store_project_migration, store_v9_migration and store_v10_migration
# (only a database below SCHEMA_VERSION runs them). Still eager by construction: the
# store_reflection and store_vectors mixins (MemoryStore bases), recall_pipeline and
# reflection_epochs (built with MemoryService when the container opens the store).
# 2026-10-19 tool-review size split: four modules now reached at startup
# (lsp/languages, owned_process_capture, pdf_page_selection, trash_maintenance)
# were extracted from modules already on the path; no new eager code. The
# split's owned_process_posix and python_runtime/wheelhouse_manifest load on use.
# 2026-10-22: 400. Four small modules reached from already-eager seams: context_count (row 66
# count ladder, token_budget and chat_decision), primary_chat_overlay (row 69, prompt_modes),
# a tool-pairing helper (row 69; retired with the tool filter, row 230 R1) and
# advisory_file_lock (both ledgers).
# subagent_transcript (row 67) now loads with the first child run.
# 2026-11-02: 411. Small modules reached from already-eager seams: background_job_notices and
# turn_job_notices (row 71), read_only_command_grant and shell_path_scope (row 102),
# pending_todos, skill_mentions, executable_lookup, exact_secret_redaction, and row 103's
# verify_after_write (tool_loop hub, with verification_gate) and web_url_policy (split out
# of web_http, no new eager code). 412: row 103 item 2's command_prefix (with tools/policy).
# 2026-11-03: 420. Row 104 S6 size split: config_sections, tools/policy_rules,
# tools/approval_presentation, tool_loop_replies, tool_loop_result, tool_loop_run_lifecycle,
# tool_execution_admission and tool_execution_outcomes were extracted from modules already on
# the path (config, tools/policy, tool_loop, tool_loop_run, tool_execution); no new eager code.
# 2026-11-03: 423. Row 105 W2-G size split: chat_decision_preflight, tool_loop_call_state and
# tool_loop_wind_down were extracted from modules already on the path (chat_decision,
# tool_loop_calls, tool_loop_recovery); no new eager code.
# 2026-11-17: 434, cap raised to it with no headroom (owner approved). Six new startup modules:
# row 179 adds local_subagent_endpoint and provider_descriptor_v6 (config parsing of the local
# helper and namespaced model ids), subagent_local_engine, and model_profile_resolution (split
# out of container); row 180 adds turn_steers (the multiplexer's steer notification handlers)
# and user_steers (the tool loop's steer intake).
# 2026-11-22: 432. Rows 183-184 had taken the graph to 439 over the cap: auto_approval_scope
# (tool_execution_admission) stays, and delegate_write brought helper_worktree_admission,
# operation_admission and tool_resource_admission with it. The scheduler now loads delegate_write
# with the first delegate task (-4), and the never-enabled agent_executor wrapper and its
# sidecar.ai.tasks package were deleted (-3).
# 2026-12-05: 440. Row 207 split the six longest chat-turn functions under the split allowance
# (+8, the new modules): request_dispatch_handlers, request_dispatch_chat_approval,
# request_dispatch_chat_decision, generation_runtime_stream_state, generation_runtime_stream_phases,
# tool_loop_finalize_phases, tool_loop_calls_phases, tool_loop_run_steps.
# 2026-12-05: 443. Row 208 item 5 split four more chat-path functions under the split allowance
# (+3): chat_decision_render_phases, chat_decision_phases, chat_send_request. The approval resume's
# chat_resume_setup and chat_resume_run load with the first resume, so they add nothing here.
# 2026-12-05: 444. Row 208 item 5 batch 2 split six more long functions under the split allowance
# (+1): generation_runtime_step loads with generation_runtime. ollama_runtime_tool_stream,
# vllm_engine_generation_stream, tool_execution_approval, chat_router_response and
# chat_resume_validate load on first use, so they add nothing here.
# 2026-12-08: 437, re-recorded at the full CI gate on main after the row 223/224 merges (the
# graph fell below the 439 floor, so the budget is tightened back to what loads now).
# 2026-12-09: 397 (row 232 Slice A4: chat_decision_support.run_tool_loop defers
# sidecar.ai.routing.tool_loop and its 14 sibling modules + exclusive collaborators to first
# turn, shedding 40 eager boot modules; Slice A3 also folded tool_loop_text_tool_calls into
# tool_loop_wind_down).
# 2026-12-10: 391 (row 235 W3.1-W3.3: retired V5 ResponsesDescriptor and consolidated the four
# sidecar/ai/tools/builtins/*_settings.py leaves into builtins/settings.py, shedding 6 eager
# boot modules).
# 2026-12-10: 383 (row 235 W3.5: deferred request_dispatch_{commit,session_title,suggestions,compact}
# and their auxiliary prompt/helper modules behind per-method lazy imports in request_dispatch.py,
# shedding 8 eager boot modules).
# 2026-12-10: 381 (row 235 W4.4: deferred tool_execution_io, store_migrations_legacy, and
# diagnostics_handlers behind lazy runtime boundaries, shedding 3 eager boot modules).
# 2026-12-11: 373 (row 236 W4.4: workspace_manifest_scan reads filesystem_common instead of
# filesystem, and monitor_manager reads shell_background_process instead of shell_background,
# a net 10 eager boot modules shed; the owned_process split adds owned_process_termination and
# owned_process_types, +2). Merged with main's shell_read_extras (read-only command approvals,
# 8fb22d88c), which main carried inside its 381: 373 + 1 = 374.
# 2026-12-11: 375 (row 238 d9bc41741 moved the tool-policy dataclasses out of config_models,
# at the 600-line cap, into config_models_tool_policy; re-exported, no imports of its own, so it
# cannot load lazily). Raised with the owner's approval.
_MEASURED_SIDECAR_MODULES = 375
_MAX_SIDECAR_MODULES = _MEASURED_SIDECAR_MODULES
# Floored as well as capped: without a lower bound, a later graph reduction to
# (say) 320 would leave this recorded 345 stale and silently widen the slack to
# 30, so the next regression would have to be six times larger to trip the cap.
_MIN_SIDECAR_MODULES = _MEASURED_SIDECAR_MODULES - 5
_DEFERRED_PROVIDER_MODULES = {
    "sidecar.ai.engines.codex_cli",
    "sidecar.ai.engines.ollama",
    "sidecar.ai.engines.openai_compatible",
    "sidecar.ai.engines.replay",
    "sidecar.ai.engines.vllm_engine",
}


def _sidecar_modules_after_server_import() -> set[str]:
    code = (
        "import json, sys\n"
        "import sidecar.server\n"
        "print(json.dumps(sorted("
        "n for n in sys.modules if n == 'sidecar' or n.startswith('sidecar.')"
        ")))\n"
    )
    completed = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        check=True,
    )
    return set(json.loads(completed.stdout))


def test_server_import_graph_stays_within_module_budget() -> None:
    loaded = _sidecar_modules_after_server_import()

    assert loaded.isdisjoint({
        "sidecar.ai.routing.preview_vision",
        "sidecar.ai.tools.preview_image",
    }), "Preview helpers must load on use rather than during server startup"
    assert loaded.isdisjoint({
        "sidecar.ai.mcp.client",
        "sidecar.ai.mcp.inspection",
        "sidecar.runtime.chat_continuation_resume",
        "sidecar.runtime.chat_resume_admission",
        "sidecar.runtime.chat_resume_snapshots",
        "sidecar.runtime.decision_checkpoint",
        "sidecar.runtime.owned_process_tracking",
        "sidecar.runtime.owned_process_ledger",
        "sidecar.runtime.owned_process_identity",
        "sidecar.ai.tools.workspace_mutation_journal_store",
        "sidecar.ai.tools.workspace_retention",
        "sidecar.ai.routing.tool_loop",
        "sidecar.ai.routing.tool_loop_run",
        # Row 257 Wave 5: a session without specialists never loads their code.
        "sidecar.ai.memory.specialist_memory",
        "sidecar.ai.memory.store_specialist",
        "sidecar.ai.tools.own_notes",
        "sidecar.runtime.helper_specialist",
    }), "MCP transports, tool loop, resume execution and journal storage must load on request use"
    assert len(loaded) <= _MAX_SIDECAR_MODULES, (
        f"importing sidecar.server loaded {len(loaded)} sidecar modules; "
        f"the limit is {_MAX_SIDECAR_MODULES}. Investigate the new eager import "
        "that expanded the startup graph rather than simply raising the limit."
    )
    assert len(loaded) >= _MIN_SIDECAR_MODULES, (
        f"importing sidecar.server loaded only {len(loaded)} sidecar modules, below "
        f"the recorded floor of {_MIN_SIDECAR_MODULES}. The graph shrank -- re-record "
        "_MEASURED_SIDECAR_MODULES so the budget keeps its original tightness."
    )


# Row 236 W4.4: building a stack must not pull the builtin tool handler trees.
# The registry binds lazy proxies and configures tools through builtins.settings,
# so the handlers load with the first tool call, not with the container.
_CONFIGURE_DEFERRED_HANDLER_MODULES = (
    "sidecar.ai.tools.builtins.filesystem",
    "sidecar.ai.tools.builtins.shell",
    "sidecar.ai.tools.builtins.shell_background",
    "sidecar.ai.tools.builtins.git_ops",
    "sidecar.ai.tools.builtins.git_tracking",
    "sidecar.ai.tools.builtins.grep_search",
)


def test_container_configure_defers_builtin_tool_handlers() -> None:
    code = (
        "import json, sys\n"
        "from sidecar.ai.container import BrainContainer\n"
        "container = BrainContainer()\n"
        "container.configure({})\n"
        f"watched = {_CONFIGURE_DEFERRED_HANDLER_MODULES!r}\n"
        "print(json.dumps([n for n in watched if n in sys.modules]))\n"
        "container.close()\n"
    )
    completed = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        check=True,
    )
    loaded = json.loads(completed.stdout.strip().splitlines()[-1])
    assert loaded == [], f"BrainContainer.configure() imported tool handler modules: {loaded}"


def test_server_import_defers_provider_engines() -> None:
    loaded = _sidecar_modules_after_server_import()

    assert loaded.isdisjoint(_DEFERRED_PROVIDER_MODULES), (
        "importing sidecar.server eagerly loaded provider engines: "
        f"{sorted(loaded & _DEFERRED_PROVIDER_MODULES)}"
    )


# 2026-10-19 (row 62 Wave C): httpx (~70 ms with the click/pygments its CLI module
# drags in), filelock and asyncio (~40 ms) load on first use. Total sys.modules
# after ``import sidecar.server`` fell 704 -> 593 on the owner's machine; the
# sidecar.* count asserted above did not move.
_DEFERRED_THIRD_PARTY_PACKAGES = ("httpx", "filelock", "asyncio", "click", "pygments")


def test_server_and_router_import_defer_http_and_lock_packages() -> None:
    code = (
        "import json, sys\n"
        "import sidecar.server\n"
        "import sidecar.ai.routing.router\n"
        f"roots = {_DEFERRED_THIRD_PARTY_PACKAGES!r}\n"
        "print(json.dumps(sorted(n for n in sys.modules if n.split('.')[0] in roots)))\n"
    )
    completed = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        check=True,
    )
    loaded = json.loads(completed.stdout)
    assert loaded == [], f"startup imported packages that must load on first use: {loaded}"
