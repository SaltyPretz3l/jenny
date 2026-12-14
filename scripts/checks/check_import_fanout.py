"""Fail if leaf sidecar modules import too many sibling modules."""
from __future__ import annotations

import ast
from collections.abc import Iterator
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TARGET = ROOT / "sidecar" / "ai"
MAX_IMPORTS = 6
EXEMPT = {
    (ROOT / "sidecar" / "server.py").resolve(),
    (ROOT / "sidecar" / "ai" / "container.py").resolve(),
    (ROOT / "sidecar" / "ai" / "routing" / "router.py").resolve(),
    (ROOT / "sidecar" / "ai" / "routing" / "tool_loop.py").resolve(),
    (ROOT / "sidecar" / "ai" / "mcp" / "builtin_server.py").resolve(),
    (ROOT / "sidecar" / "ai" / "tools" / "registry.py").resolve(),
    (ROOT / "sidecar" / "ai" / "mcp" / "client.py").resolve(),
    (ROOT / "sidecar" / "ai" / "tools" / "policy.py").resolve(),
    (ROOT / "sidecar" / "ai" / "tools" / "builtins" / "rich_files" / "pdf.py").resolve(),
    # read_file's rich-suffix dispatch leaf (W7a-S3): five of its seven imports
    # are function-level lazy imports of the optional-dependency inspect
    # adapters — deliberately deferred so importing filesystem tools never pulls
    # fitz/openpyxl/defusedxml at startup, and so tests can monkeypatch the
    # handler symbols on their modules. The counter cannot tell a deferred
    # optional-dependency import from top-level breadth.
    (ROOT / "sidecar" / "ai" / "tools" / "builtins" / "filesystem_rich.py").resolve(),
    # Top-level shell tool orchestrator: wires optional flag-gated tool-output
    # distillation (redaction + omission store + orchestrator) on top of its
    # existing security/background/git-tracking fan-in. Joins the other complex
    # builtins above rather than hiding the wiring behind indirection.
    (ROOT / "sidecar" / "ai" / "tools" / "builtins" / "shell.py").resolve(),
    # These two crossed the budget by exactly the one import that makes them
    # CHEAPER at startup: their configure_* entry point and its mutable settings
    # container moved into a *_settings.py sibling so sidecar.ai.tools.registry can
    # apply configuration without importing the handler graph (219 -> 129 modules
    # on the registry import). The counter measures sibling breadth, which does not
    # distinguish a heavy dependency from a settings leaf, so the +1 here is the
    # intended cost of removing these modules from the startup path -- not a module
    # growing into a hub.
    (ROOT / "sidecar" / "ai" / "tools" / "builtins" / "filesystem.py").resolve(),
    (ROOT / "sidecar" / "ai" / "tools" / "builtins" / "grep_search.py").resolve(),
    # The tool-event emit choke point sits at 7 because two of its imports are
    # function-level cycle-breakers, not breadth: router (which imports this
    # module transitively, so ToolExecutionOutcome must be imported late) and
    # tool_execution_results (whose derived-envelope annotation must run inside
    # emit_tool_result, BEFORE the notification copies outcome metadata, so the
    # persisted fields match what the turn rendered). The counter cannot tell a
    # deferred cycle-breaker from a top-level dependency.
    (ROOT / "sidecar" / "ai" / "routing" / "loop_event_emit.py").resolve(),
    # Crossed the budget by exactly the one import that keeps it under the
    # 600-line ratchet: the interruption-overlay cluster moved to
    # interruption_overlay.py (W8-S3) and this module re-exports the names so
    # import sites and monkeypatch targets survive. The counter cannot tell an
    # extraction facade from a module growing into a hub.
    (ROOT / "sidecar" / "ai" / "context" / "runtime_overlays.py").resolve(),
    # Crossed the budget (6 -> 7) by exactly the one import that keeps it under
    # the 1015-line ratchet: the mid-stream tool-call announcement builder moved
    # to ollama_tool_call_announce.py (tool-activity-row program, 2026-08-31)
    # because the runtime sat at 1014 of 1015 lines. Same extraction-not-hub
    # shape as runtime_overlays.py above.
    (ROOT / "sidecar" / "ai" / "engines" / "ollama_runtime.py").resolve(),
    # Both crossed the budget (6 -> 7) by exactly the one import that keeps a
    # sibling under its size ratchet (BENCH-3D silent-stop fix, 2026-08-31):
    # ollama.py gained ollama_stream_thinking.py (thinking-delta feed/emit moved
    # out of the at-cap runtime pair) and vllm_engine_generation.py gained
    # vllm_sse_stream.py (cancel-aware SSE line iteration). Same
    # extraction-not-hub shape as ollama_runtime.py above.
    (ROOT / "sidecar" / "ai" / "engines" / "ollama.py").resolve(),
    (ROOT / "sidecar" / "ai" / "engines" / "vllm_engine_generation.py").resolve(),
    # Crossed the budget (6 -> 8) through two sibling extractions that keep it
    # under the 1015-line ratchet: bootstrap phase telemetry moved to
    # bootstrap_telemetry.py, then the bootstrap lock moved to bootstrap_lock.py
    # (python-runtime headroom slices, 2026-09-04). Same extraction-not-hub shape
    # as ollama_runtime.py above; interpreter.py re-exports both clusters so
    # existing import sites remain stable.
    (ROOT / "sidecar/ai/tools/builtins/python_runtime/interpreter.py").resolve(),
    # Sits at 7 because two of its imports are function-level cycle-breakers
    # (file_history and trash_maintenance import the retention hooks back), and
    # the seventh is the canonical error-code constant that check_error_codes
    # requires in place of an inline literal (recovery program, 2026-09-05).
    # Same deferred-cycle-breaker shape as loop_event_emit.py above.
    (ROOT / "sidecar" / "ai" / "tools" / "workspace_retention.py").resolve(),
    # Crossed the budget (6 -> 7) by exactly the one import that keeps the
    # context-builder hub under the 600-line production ratchet: the
    # BOOTSTRAP/agentj.md loaders moved to builder_workspace_files.py (request-
    # root prompt fix, 2026-09-18; 592 -> 514 lines). Same extraction-not-hub
    # shape as ollama_runtime.py above.
    (ROOT / "sidecar" / "ai" / "context" / "builder.py").resolve(),
    # The memory store hub is a composition of per-concern mixin files (approved,
    # pending, lifecycle, undo) plus its bootstrap, operations and shared leaves;
    # each split keeps one file small rather than growing a hub. The schema v9
    # program (row 58) retired the project-move mixin and kept this shape. Same
    # extraction-not-hub shape as ollama_runtime.py above.
    (ROOT / "sidecar" / "ai" / "memory" / "store.py").resolve(),
    # The provider seam maps every wire role to engine messages; it crossed the
    # budget (6 -> 7) by the one import that renders the negotiated context role
    # (row 59 checkpoint 4, addressed session messages). Rendering in the caller
    # instead would let a context row become the vision anchor, which indexes
    # source messages inside this function.
    (ROOT / "sidecar" / "ai" / "routing" / "engine_messages.py").resolve(),
}


# Hosted request assembly must combine descriptor owners with independent host
# admission policy. Edit orchestration adds the canonical atomic-write owner to
# existing read/checkpoint/result owners. Keep these explicit edges narrowly capped;
# do not obscure security ownership with forwarding modules or general exemptions.
WIRING_CAPS = {
    # Read-only context.preview composes the canonical prompt, overlays, tools
    # and counters without entering chat/inference orchestration. Keep its
    # nine direct owners, including history admission/framing, visible and
    # capped (CHAT_PANEL_SUMMARY_FIXES.md). Row 66 (2026-10-20): the count-source
    # ladder owner (context_count) so the next-send estimate counts in the
    # send's units (9 -> 10).
    (ROOT / "sidecar/ai/context/preview.py").resolve(): 8,
    # Row-48 review (2026-10-09): keep canonical error and request-preference
    # owners explicit instead of importing incidental re-exports through
    # delegate_contracts/config. Parent-reviewed composition edges, exactly 7.
    (ROOT / "sidecar/ai/routing/subagent_scheduler.py").resolve(): 7,
    (ROOT / "sidecar/ai/routing/subagent_model_routing.py").resolve(): 7,
    # Rise of Nations reliability (2026-10-09): the temporary-script runner
    # adds one bounded interpreter/probe owner (6 -> 7). Parent-reviewed:
    # preserve explicit execution/security imports and cap this composition
    # seam exactly, rather than forwarding dependencies through shell.py.
    (ROOT / "sidecar/ai/tools/builtins/temp_script.py").resolve(): 7,
    # Measured prefill adds the bounded request-local progress owner (12 -> 13),
    # keeping coalescing, suppression and attempt retirement outside the size-capped
    # stream orchestrator. Independently reviewed: explicit edge, no forwarding facade.
    (ROOT / "sidecar/ai/routing/generation_runtime_stream.py").resolve(): 13,
    # Desktop command sandbox adds one independent execution-policy owner at
    # these configuration/dispatch composition seams (DESKTOP_COMMAND_SANDBOX.md).
    # Exact caps preserve explicit security imports rather than hiding them in facades.
    # Row 104 S6 (2026-11-03): engine/tool section parsing moved to config_sections (7 -> 6).
    (ROOT / "sidecar/ai/config.py").resolve(): 6,
    # Combined hosted worker and desktop sandbox integration adds two canonical
    # policy owners (6 -> 8): hosted direct-dispatch fencing and desktop approval
    # routing. Independently reviewed; retain both visible security dependencies.
    (ROOT / "sidecar/ai/tools/assembly.py").resolve(): 8,
    # Plan Plus (2026-10-05): the pure matching helpers moved to edit_matching.py
    # so propose_change validates with exactly edit_file's matching (7 -> 8).
    # Extraction, not a hub; keep the shared-matching dependency visible.
    (ROOT / "sidecar/ai/tools/builtins/edit_file.py").resolve(): 8,
    # The tool-loop runner settles its workspace change set on every exit and
    # must recognise the approval-pause suspension type to do so (6 -> 7,
    # session-runtime review 2026-09-13). Reviewed; keep the dependency visible.
    (ROOT / "sidecar/ai/routing/tool_loop_run.py").resolve(): 7,
    # Tool assembly takes the request's safety mode (owner D3, Settings cohesion
    # 2026-09-30) from the request-scoped owner routing/request_safety so a
    # Strict switch blocks web tools from the next message (6 -> 7). Reviewed;
    # keep the safety-policy dependency visible.
    (ROOT / "sidecar/ai/routing/tool_resolution.py").resolve(): 7,
    # Subagent Monitor v2 (2026-09-28): both child-report builders attach the
    # monitor's UI-only steps/answer from one scrub owner (delegate_child_steps).
    # The V1 subagent_run executor was removed (DLG-07, 2026-10-03). Exact caps
    # keep the scrub visible, not forwarded.
    (ROOT / "sidecar/ai/routing/delegate.py").resolve(): 7,
    # MCP transport review (MCP-02/04, 2026-10-03): SSE server error text passes
    # through the shared tool-output sanitizer like stdio does (6 -> 7). Reviewed.
    (ROOT / "sidecar/ai/mcp/transport_sse.py").resolve(): 7,
    # Compaction diagnostics (dogfood FG-008, 2026-09-30): the mid-turn compaction
    # owner describes the window it rebuilt through the one content-free shape
    # owner (compaction_diagnostics), after its own re-pin (6 -> 7). Exact cap
    # keeps that scrub a visible edge rather than a forwarded one.
    (ROOT / "sidecar/ai/routing/tool_loop_compaction.py").resolve(): 7,
    # python_execute reads the per-call cancellation slot so Stop reaches its
    # child process (TEP-003, 2026-10-02; 6 -> 7), the same edge run_command's
    # handler has. Exact cap keeps the cancellation dependency a visible import
    # rather than one forwarded through the sandbox module.
    (ROOT / "sidecar/ai/tools/builtins/python_runtime/tool.py").resolve(): 7,
    # Row 60 (2026-10-15, harness A/B): the router re-bound reads the default-on
    # shell_head_tail_output flag owner (28 -> 29), and the background-job runner
    # takes its env and head+tail truncation from the shell_harness owner (7 -> 8).
    # Parent-reviewed explicit edges; the concrete pins below are retired for them.
    # 2026-10-19 tool review (C2 #1): the contract lookup for a call now goes
    # through tool_resolution.contract_entry_for_call so a bare MCP name resolves
    # to its namespaced contract entry (29 -> 30). Explicit security edge.
    # Row 102 (2026-11-01): the approval gate and dispatch consult the read-only
    # command grant owner, read_only_command_grant (30 -> 31). Explicit security edge.
    # Row 104 S6 (2026-11-03): admission/outcome helpers moved to tool_execution_admission
    # and tool_execution_outcomes (31 -> 30); the security edges above stay in this file.
    # Row 235 W4.4 (2026-12-10): routed duplicate collaborator imports through their owners
    # and extracted lazy dispatch I/O helpers to tool_execution_io (30 -> 13).
    (ROOT / "sidecar/ai/routing/tool_execution.py").resolve(): 13,
    # Row 102 (2026-11-01): leaves the concrete baseline below (15 -> 16): the
    # read-only dispatch check lets a read-only command through and names the
    # refusal for any other run_command (read_only_command_grant). Security edge.
    (ROOT / "sidecar/ai/routing/tool_call_execution.py").resolve(): 16,
    # Row 105 W2-G (2026-11-03): the pre-dispatch filter moved out of tool_call_execution
    # (whose cap stays 16) with its read-only security edges (read_only_command_grant,
    # plan_artifact_policy, tool_actions, tool_resolution, assembly). Security edges.
    (ROOT / "sidecar/ai/routing/tool_call_prefilter.py").resolve(): 9,
    # Row 60 W2: microcompaction and the compaction policy moved out to
    # compaction_micro (compaction.py 597 -> ~520 lines), one new edge (6 -> 7).
    (ROOT / "sidecar/ai/context/compaction.py").resolve(): 7,
    (ROOT / "sidecar/ai/tools/builtins/shell_background.py").resolve(): 8,
}


# Concrete-edge baseline (CHK-15, 2026-10-03). The counter used to collapse
# `from sidecar.ai.pkg import a, b, c` into one edge; it now counts each module.
# These modules were already that broad, so they are pinned at the counts
# measured when the counting changed. A pin may only go down; growth needs its
# own reviewed WIRING_CAPS entry.
CONCRETE_EDGE_BASELINE = {
    (ROOT / "sidecar/ai/engines/ollama_generation.py").resolve(): 7,
    (ROOT / "sidecar/ai/mcp/builtin_request_scope.py").resolve(): 9,
    # Row 66 (2026-10-20): turn start resolves the count-source ladder
    # (context_count) and publishes its scale to the engine (15 -> 16).
    # Row 105 W2-G (2026-11-03): the budget preflight moved to chat_decision_preflight (16 -> 14).
    # Row 230 R1: the tool filter and the liveness probe left chat_decision (14 -> 13).
    (ROOT / "sidecar/ai/routing/chat_decision.py").resolve(): 12,
    (ROOT / "sidecar/ai/routing/generation_runtime.py").resolve(): 15,
    (ROOT / "sidecar/ai/routing/route_policy_runtime.py").resolve(): 12,
    # Row 232 Slice A1 (2026-12-09): sub_agent_invocation.py left this table
    # once TYPE_CHECKING-only imports stopped counting as runtime fan-out (7 -> 6).
    # tool_loop_calls.py left this table on 2026-12-06: dropping the duplicate
    # parse-success count took it to the limit of 6.
    # Row 207 (2026-12-05): the final-response phases moved to tool_loop_finalize_phases (8 -> 7).
    (ROOT / "sidecar/ai/routing/tool_loop_finalize.py").resolve(): 7,
    # Row 232 Slice A3 (2026-12-09): tool_loop_recovery.py left this table after
    # approval_with_recovery moved to tool_loop_calls_phases and emit_degradation_status
    # moved to tool_loop_result (7 -> 6).
    (ROOT / "sidecar/ai/tools/assembly.py").resolve(): 9,
    # 2026-10-19 tool review (C7 #1/#10): the manifest's git commands take the
    # neutralizing config and environment from the git_process owner, and the
    # rendered block runs each item through the prompt-marker and injection
    # neutralizers (7 -> 10). Explicit security edges, not a facade. The
    # 2026-10-31 refresh detach dropped owned_process_settlement (10 -> 9).
    (ROOT / "sidecar/ai/tools/workspace_manifest.py").resolve(): 9,
    (ROOT / "sidecar/ai/tools/builtins/file_state.py").resolve(): 8,
}


def _is_type_checking_expr(expr: ast.expr) -> bool:
    if isinstance(expr, ast.Name):
        return expr.id == "TYPE_CHECKING"
    if isinstance(expr, ast.Attribute):
        return expr.attr == "TYPE_CHECKING" and isinstance(expr.value, ast.Name)
    return False


def _iter_runtime_ast_nodes(root: ast.AST) -> Iterator[ast.AST]:
    """Yield AST nodes reachable at runtime, skipping ``if TYPE_CHECKING:`` bodies."""
    stack: list[ast.AST] = [root]
    while stack:
        current = stack.pop()
        yield current
        if isinstance(current, ast.If):
            if _is_type_checking_expr(current.test):
                stack.extend(current.orelse)
                continue
            if (
                isinstance(current.test, ast.UnaryOp)
                and isinstance(current.test.op, ast.Not)
                and _is_type_checking_expr(current.test.operand)
            ):
                stack.extend(current.body)
                continue
        stack.extend(ast.iter_child_nodes(current))


def count_internal_imports(path: Path) -> int:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    imported: set[str] = set()
    package_parts = path.parent.relative_to(ROOT).parts
    for node in _iter_runtime_ast_nodes(tree):
        if isinstance(node, ast.ImportFrom):
            if node.level:
                parts = package_parts[:len(package_parts) - node.level + 1]
                if node.module:
                    parts = (*parts, *node.module.split("."))
                module_name = ".".join(parts)
            elif node.module and node.module.startswith("sidecar.ai"):
                module_name = node.module
            else:
                continue
            base_path = ROOT.joinpath(*module_name.split("."))
            for alias in node.names:
                candidate = base_path / alias.name
                if candidate.with_suffix(".py").is_file() or (candidate / "__init__.py").is_file():
                    imported.add(f"{module_name}.{alias.name}")
                else:
                    imported.add(module_name)
        elif isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name.startswith("sidecar.ai"):
                    imported.add(alias.name)
    return len(imported)


def main() -> int:
    violations: list[str] = []
    for file_path in TARGET.rglob("*.py"):
        if file_path.name == "__init__.py" or file_path.resolve() in EXEMPT:
            continue
        import_count = count_internal_imports(file_path)
        wiring_cap = WIRING_CAPS.get(file_path.resolve(), MAX_IMPORTS)
        pin = CONCRETE_EDGE_BASELINE.get(file_path.resolve(), 0)
        if import_count > max(wiring_cap, pin):
            violations.append(
                f"{file_path.relative_to(ROOT)} imports {import_count} sibling/internal modules"
            )
        elif pin > wiring_cap and import_count < pin:
            # The ratchet: a module that shed edges must not regrow to its old pin.
            violations.append(
                f"{file_path.relative_to(ROOT)} imports {import_count}, below its "
                f"CONCRETE_EDGE_BASELINE pin of {pin}; lower the pin (or drop it at "
                f"{wiring_cap} or fewer)"
            )
    for pinned, pin in CONCRETE_EDGE_BASELINE.items():
        if not pinned.is_file():
            violations.append(
                f"{pinned.relative_to(ROOT)} is pinned in CONCRETE_EDGE_BASELINE but is gone"
            )
            continue
        wiring_cap = WIRING_CAPS.get(pinned, MAX_IMPORTS)
        if pin <= wiring_cap:
            violations.append(
                f"{pinned.relative_to(ROOT)} has redundant CONCRETE_EDGE_BASELINE pin {pin} "
                f"(already covered by wiring cap {wiring_cap}); drop it from CONCRETE_EDGE_BASELINE"
            )

    if violations:
        print("FAIL: leaf import fan-out exceeded")
        for item in violations:
            print(f"  - {item}")
        return 1

    print("PASS: import fan-out check")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
