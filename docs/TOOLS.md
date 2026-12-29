# Built-in Tools Reference

This document describes the tools Jenny can call. The canonical descriptors live in [`services/tools/tool-manifest.json`](../services/tools/tool-manifest.json) (Electron-owned manifest, manifest schema v2) and [`sidecar/ai/tools/`](../sidecar/ai/tools/) (sidecar-owned implementations); this reference is the human-facing summary. Tool input schemas come solely from the manifest via `sidecar/ai/tools/catalog.py` — the sidecar builtin modules no longer carry their own legacy schema constants.

Tools are grouped by family below. Jump to the relevant section when you need to know what a tool does, when Jenny will call it, what approval and security surface it carries, and where its source lives.

## Tool families

| Guide | Tools | Approval | Notes |
|---|---|---|---|
| [Filesystem](#filesystem) | `read_file`, `write_file`, `edit_file`, `propose_change`, `delete_file`, `move_file`, `glob_files`, `list_dir`, `grep_search`, `workspace_manifest_read` | Mutations require approval; reads are read-only | Workspace root must be set; mutations require a matching `read_file` snapshot |
| [Git](#git) | `git_status`, `git_log`, `git_diff`, `git_show`, `report_findings` | Read-only | The four `git_*` tools are bounded read-only views into a git repo within the workspace; `report_findings` turns a code review into the inline findings list and needs no repository |
| [Web](#web) | `web_search`, `fetch_url` | Read-only with SSRF guards | Off by default; gated by the `web` config toggle; off while Force local is on |
| [Wikipedia](#wikipedia) | `wiki_search`, `wiki_read` | Read-only (local loopback server only) | Off by default; gated by `tools_wikipedia_enabled` when the local `kiwix-serve` copy is ready; works offline, under Force local, offline lockdown, and Strict safety mode; unavailable on hosted/team hosts and to helpers |
| [Data files](#data-files) | `dataset_inspect`, `dataset_query` | Read-only | On by default; desktop Windows only; SQL over large project data files in a locked-down DuckDB worker |
| [Python runtime](#python) | `python_execute` | Approval required (except in Auto inside a bound project, or Full auto) | Off by default; Windows-only resource-bounded subprocess; no filesystem or network sandbox |
| [Shell](#shell) | `run_command`, `run_temp_script`, `monitor`, `check_monitor`, `check_background_job`, `stop_background_job` | Approval required for execution/stop; status readback is read-only | On by default when a project folder (workspace root) is configured; fail-closed shell classifier and owned process-tree lifecycle |
| [Artifacts](#artifacts) | `create_artifact` | Inert `create_artifact` documents need no approval; scripts and executable types do | Artifacts live under `.jenny/artifacts` for the session; diagrams are fenced `mermaid` blocks in the reply, which the chat draws as a chart |
| [Todo](#todo) | `todo_write`, `todo_read` | Read-only / in-session state | Always on in managed desktop sessions (`tools_todo_enabled` is fixed to `true`) |
| [Earlier chats](#earlier-chats) | `conversations_recent`, `conversation_open`, `conversations_search` | Auto, read-only | Same-project Electron chat browsing and search; gated by `memory_v2_enabled`; unavailable in hosted mode and lockdown chats |
| [Memory](#memory) | `memory` | Auto; consent rides the per-request memory policy | On by default; gated by `tools_memory_enabled` (from `memory_v2_enabled`); sidecar-owned durable memory across chats: `remember`, `update`, `forget`, `recall`, `list` |
| [Diagnostics](#diagnostics) | `jenny_status`, `tool_search` | Read-only | Runtime status and deferred-tool discovery; not for source-code questions |
| [Connections](#connections) | `connections_list` | Read-only | On by default; reports configured remote surfaces without probing the network or exposing secrets |
| [Distillation](#distill) | `run_command` output mode | Existing command approval | Off by default; errors-first compression with `read_file` recovery from a persisted complete capture |
| [Knowledge](#knowledge) | `knowledge_search`, `knowledge_view`, `knowledge_exec` | Read-only | Gated by `tools_knowledge_enabled` (registered folders); grep/read over user-registered folders, plus optional search by meaning over the semantic catalog |
| [Home](#home) | `home`, `task_board`, `project_notes` | Writes are auto; `home` deletes need a `confirm` round-trip | On by default; gated by `tools_home_enabled` / `tools_task_board_enabled` / `tools_project_notes_enabled`; `home` covers the Home calendar, reminders, and a read-only scratchpad view; `task_board` adds durable, identity-addressed `add`/`update`/`complete`/`list` tasks into the same persisted Open Loops store, badged `agent_task`, and requires the model to complete a task when its tracked work is finished; `project_notes` manages durable per-project notes |
| [Skills](#skills) | `load_skill` | Read-only | On by default; gated by `tools_load_skill_enabled`; reads a bundled/user/project skill's `SKILL.md` body, or one bounded `references/<file>.md` beside it, by name+scope — the only tool that can reach skill scope roots outside the tools workspace root |
| [Browser](#browser) | `browser` | Policy `auto`; consent asked inside the tool | Per-chat switch, off by default; gated by `tools_browser_use_enabled` (internal, default on); Electron-owned page beside the chat; not offered in Plan or read-only modes |
| [Computer](#computer-computer) | `computer` | Policy `auto`; grants, opens and the first file dialog asked inside the tool, never settled by Full auto | Per-chat switch, off by default; gated by `tools_computer_use_enabled` (internal, default on) and the Settings switch "Let chats use the computer"; Windows only, normal safety mode, command sandbox off, local engine and a model that can see pictures; Electron-owned; not offered in Plan or read-only modes |
| [Workspace](#workspace) | `workspace_present`, `preview_test`, `verify`, `image_generate`, `run_view_look`, `run_view_restart`, `list_build_targets` | Mixed | `run_view_look` and `run_view_restart` (row 197, auto) only for a chat whose project has a confirmed Live tab run command; `workspace_present` and `preview_test` are read-only and on by default; `workspace_present` asks the IDE to show a preview/File Map/change diff (request, not outcome); `preview_test` loads one workspace HTML file in a hidden network-isolated one-shot sandbox and reports render state and console/page errors; `verify` runs one of the user's own saved Test Runner configurations (side-effecting, default off) |
| [Runtime interaction](#runtime) | `ask_user`, `suggest_next_step`, `view_picture`, `exit_plan_mode`, `propose_git_action`, `propose_command`, `propose_session`, `propose_helper_merge`, `complete_session_handoff`, `session_message`, `message_helper`, `sessions_list`, `session_status`, `session_transcript`, `session_stop`, `session_prioritize`, `settings_get`, `settings_change`, `project_create`, `projects_list`, `app_view`, `session_export`, `terminal_read`, `terminal_run`, `chat_organize`, `chat_configure`, `schedule_list`, `schedule_change`, `away_digest`, `jenny_help`, `operation_status`, `delegate`, `automation_list`, `recall_tool_output` | Mixed read-only interaction and runtime authority | Application-owned durable work and interaction; `delegate` can wait for results or return a background handle. See the runtime references below. |
| [Code intelligence and worktrees](#code-intelligence-and-worktrees) | `lsp`, `debug_read`, `workspace_change_baseline`, `workspace_change_delta`, `worktree_list`, `worktree_create`, `worktree_select`, `worktree_delete` | Reads are read-only; worktree mutations require policy admission | Workspace-bound, with separate configuration gates for LSP and worktrees |

## How tool availability works

A tool is available to the model when:

1. Its `availability.config_flag` is `null` or its config flag is enabled in [feature settings](../services/feature-settings-service.js).
2. Its `availability.workspace_required` is `false` or `tools_workspace_root` is set in [shell config](../services/shell-config-state.js). Tools-needing workspace are blocked when no root is chosen — this is intentional fail-closed behavior.
3. The current platform is allowed (some tools, like `python_execute`, are Windows-only today).
4. The current `safety_mode` permits it. `paranoid` mode requires per-call approval for every tool call (read-only and side-effecting alike); `strict` mode tightens web tool access.

When a tool is filtered out by token budget pressure, `tool_search` can re-expose it on demand — see [Diagnostics](#diagnostics).

## Approval and fingerprinting

Every approval request carries an `ApprovalPlan` fingerprint covering the tool contract, arguments, system prompt, message history, model identity, sampling parameters, remaining iterations, and execution context. If any of these change between request and approval, the user sees a "what changed" prompt before the side-effecting call proceeds. The fingerprint is the security guarantee, not the dialog copy.

For explicit read-only research sub-agents, approval plans extend with a ninth component (`parent_approval_plan_hash`) that anchors the child request to its parent. It does not authorize side effects; research children force `allow_side_effects=false`.

**Saved decisions.** The approval card's *Always allow* persists through [`services/tools/tool-permission-store.js`](../services/tools/tool-permission-store.js): when the approved call names a path target (`path`, else `file_path`) it writes an `auto` rule scoped to that tool **and** that path prefix (`always-allow:<tool>:<hash>`); a `run_command` card saves only that program + subcommand with any arguments (`command_prefix`, e.g. `npm test`, `uv run pytest`) or, when the command has no safe prefix (a shell, an interpreter, a path, a flag as second word), that exact command (`command_exact`), a test runner launched through an interpreter (`python -m pytest`, `python -m unittest`, the same through `python3` or `py`, and `node --test` without `-e`/`-p`/`-i`) is saved as that runner with any arguments, a trailing `2>&1` and `| tail -N` / `| head -N` are ignored when the rule is derived and matched (2026-12-11), and a chained, redirected or substituted command offers no *Always allow* at all ([`command-prefix.js`](../services/tools/command-prefix.js), mirrored by [`command_prefix.py`](../sidecar/ai/tools/command_prefix.py)); any other call without a path target (`python_execute`, `fetch_url`, ...) flips the whole tool to `auto`. Both evaluators ([`tool-policy-evaluator.js`](../services/tools/tool-policy-evaluator.js) and [`sidecar/ai/tools/policy.py`](../sidecar/ai/tools/policy.py)) honour the `path_prefix`, `command_prefix` and `command_exact` matches. Every saved decision is listed under **Settings > Permissions > Saved rules**, where *Remove* clears the per-tool policy or deletes the rule so Jenny asks again next time.

**Truncated arguments are never repaired into a side-effecting call.** The healing net ([`sidecar/ai/tools/tool_call_healing.py`](../sidecar/ai/tools/tool_call_healing.py)) can close an unterminated string or an unclosed object the model never finished. Spelling-only repairs (fences, smart quotes, trailing commas) still dispatch, but a call whose arguments needed `closed_string` or `closed_brace` runs only when the tool's declared action is read-only; otherwise [`tool_call_repair_policy.py`](../sidecar/ai/routing/tool_call_repair_policy.py) fails that one call with `CMP-LOOP-0002` and an explanation so the model re-sends complete JSON while its sibling calls still run. An unknown descriptor counts as side-effecting. The vLLM path never heals and is unchanged.

## Handler loading and tool settings

Builtin tool handlers are **resolved lazily, on first invocation**. `build_tool_bindings` in
[`sidecar/ai/tools/registry.py`](../sidecar/ai/tools/registry.py) binds each tool name to a small
proxy from `_lazy_tool_handler(module, handler)`, which imports the handler module the first time
that tool actually runs. Importing the registry therefore no longer pulls the whole handler graph
into the process at startup (219 -> 129 modules; the sidecar server import went 548 -> 533, and
7 of 8 handler modules are no longer resident after it).

Two consequences matter if you are editing these tools:

- **Configuration lives beside the handler, not inside it.** Every `configure_*` entry point and the
  mutable settings container it writes now live in [`sidecar/ai/tools/builtins/settings.py`](../sidecar/ai/tools/builtins/settings.py),
  which imports no sibling handler modules so the registry can apply configuration without pulling handlers onto startup. The
  container is a **single shared mutable object** — handlers import the container and read through
  it at call time. Never import a scalar out of it at module import time and never rebind it, or
  `configure_*` will silently stop taking effect.
  A `configure_*` call **replaces** the container's contents (clear, then update) rather than
  merging, so a flag dropped from a config refresh falls back to its default instead of keeping the
  value an earlier config set.
- **The lazy target is a (module, handler) string pair.** A typo would surface when a user runs the
  tool rather than at import.
  [`tests/sidecar/ai/tools/test_lazy_tool_bindings.py`](../tests/sidecar/ai/tools/test_lazy_tool_bindings.py)
  forces every binding to resolve so that stays a build failure, and
  `KNOWN_DYNAMIC_ENTRYPOINT_IMPORTS` in `scripts/checks/check_sidecar_reachability.py` records the
  dynamic edges so the reachability gate still walks these modules.

## Source pointers

- Electron-side tool registry: [`services/tools/tool-registry.js`](../services/tools/tool-registry.js), [`services/tools/tool-manifest.json`](../services/tools/tool-manifest.json).
- Sidecar-side tool catalog: [`sidecar/ai/tools/catalog.py`](../sidecar/ai/tools/catalog.py).
- Shared filesystem mutation state and diff metadata helpers: [`sidecar/ai/tools/builtins/file_state.py`](../sidecar/ai/tools/builtins/file_state.py).
- Pre-change snapshot capture for Workspace IDE side-by-side diffs: [`sidecar/ai/tools/builtins/pre_change_snapshot.py`](../sidecar/ai/tools/builtins/pre_change_snapshot.py).
- Tool module layout (row 236, 2026-12-11; no tool id or schema change): `filesystem.py` keeps the tool entry points, with shared helpers in `filesystem_common.py`, the text read window in `filesystem_read_text.py` and the write core in `filesystem_write.py`; `shell.py` hands argument parsing, output, result and evidence shaping to `shell_command_{args,output,result,evidence}.py`; `shell_background.py` to `shell_background_{process,jobs,results}.py`; `worktree_change_tracking.py` to `worktree_delta.py` and `worktree_observation.py`. All under [`sidecar/ai/tools/builtins/`](../sidecar/ai/tools/builtins/).
- Language-server answers for the agent (`lsp`, edit errors): [`services/workspace-lsp-agent.js`](../services/workspace-lsp-agent.js) on the editor's host; the mapping rules are [`services/workspace-lsp-mapping.js`](../services/workspace-lsp-mapping.js).
- Built-in MCP server (exposes Electron-owned tools to MCP clients): [`sidecar/ai/mcp/builtin_server.py`](../sidecar/ai/mcp/builtin_server.py).
- Builtin MCP snapshot leases: [`sidecar/ai/mcp/builtin_snapshot_leases.py`](../sidecar/ai/mcp/builtin_snapshot_leases.py) retains bounded full-read capabilities per server generation/session/workspace without persisting file content.
- Approval plan fingerprint: [`sidecar/runtime/approval_plan.py`](../sidecar/runtime/approval_plan.py).
- Sanitization pipeline (tool outputs and arguments): [`sidecar/ai/tools/sanitization.py`](../sidecar/ai/tools/sanitization.py); see [docs/SECURITY_MODEL.md](SECURITY_MODEL.md).
- Concurrency model and cancellation: docs/operations/CONCURRENCY_MODEL.md.

## Contents

- [Filesystem](#filesystem)
- [Shell](#shell)
- [Python](#python)
- [Data files](#data-files)
- [Git](#git)
- [Web](#web)
- [Wikipedia](#wikipedia)
- [Artifacts](#artifacts)
- [Knowledge](#knowledge)
- [Browser](#browser)
- [Workspace](#workspace)
- [Runtime](#runtime)
- [Diagnostics](#diagnostics)
- [Connections](#connections)
- [Distill](#distill)
- [Home](#home)
- [Skills](#skills)
- [Todo](#todo)
- [Memory](#memory)

## Filesystem

Seven tools for reading, modifying, and deleting files inside the workspace root. All filesystem tools require `tools_workspace_root` to be set; without it they are blocked fail-closed.

`write_file` requires a matching read snapshot. The model must call `read_file` (full read, no `offset`/`limit`) on the target before overwriting — the snapshot's size, mtime, and SHA-256 are recorded and matched at write time, so it cannot clobber a file it never read. Overwriting is a full-content replacement with no per-edit anchor, so the snapshot is the only stale-write guard and stays mandatory. The recorded snapshot is applied automatically from that in-conversation read (resolved through the same `path`/`file_path` aliases the mutation tools accept), so the model does **not** pass `expected_read_snapshot` itself.

Builtin MCP reads also receive an opaque, eight-hour process-local `snap_*` lease. Full bytes remain backend-retained for snapshot validation even when model-visible output is truncated; `snapshot_scope`, `write_eligible`, and `content_display_truncated` are independent metadata. Partial reads never authorize writes. Leases are scoped to the MCP generation, managed Jenny session, and workspace path, capped at 512 entries, and invalidated by successful mutations.

`edit_file` treats the read snapshot as **optional**. Its `old_string` must uniquely match the current file, which is itself a stale-write guard: when a snapshot is present (auto-injected from a prior full `read_file`) it still runs the strong size/mtime/SHA-256 check, but when none is available — the file was never read, or a preceding `write_file`/`edit_file` invalidated the cached snapshot — the edit is anchored to the freshly re-read content instead of hard-failing. This is what makes the tool usable by local models that do not reliably read-before-edit. A genuinely stale edit — where `old_string` no longer matches, or matches ambiguously — still fails with an actionable no-match / ambiguous-match error rather than silently clobbering newer content; concurrent writers that changed a *different* region are preserved because the tool applies to current content. Fallback applications are observable: successful results carry `metadata.read_snapshot_validated` (`true` when the snapshot check ran, `false` on the content-anchored path) and emit an `ai.tools.edit_file.content_anchored_apply` event.

Successful changed `write_file` and `edit_file` results include additive `metadata.diff` V1 data with bounded summary fields, hashes, truncation state, and inline hunks when the diff fits the configured caps. Hunk lines follow unified-diff conventions, including the `\ No newline at end of file` marker after any final line lacking a trailing newline (added, removed, or unchanged context alike) so renderers can reconstruct either side byte-exactly. If diff generation fails, the file mutation still succeeds, `metadata.diff.review_state` is `failed`, and `metadata.warnings[]` includes `diff_generation_failed`.

**Model-facing effect wording (dogfood TR-019, 2026-10-01):** a settled `write_file`, `edit_file`, `delete_file` or `move_file` stores `metadata.effects: committed` (the operation-ledger contract word), but the result envelope the model reads prints `effects: saved`, and a replayed receipt reads "Operation already completed", so a small model does not report a written file as a git commit. Since the 2026-12-15 session review every other tool prints `effects: completed` (a successful `git status` had read as `effects: committed`). For `run_command`, `run_temp_script` and `python_execute` the git-status probe adds its own lines: `workspace_changes: none observed` or `observed while the call ran (another process may have made them)`, and, only for a call whose text names git, `git_head: moved to <sha12> while the call ran`. Electron persists `workspace_changed` and `git_head_moved_to` into the row's `tool_envelope`, so a replayed row frames byte-identically. Source: `_FILE_WRITE_TOOLS` in [`result_envelope.py`](../sidecar/ai/tools/result_envelope.py) (kept equal to routing's `TYPED_MUTATION_TOOLS` by a test) and `recorded_operation_outcome` in [`operation_ledger_calls.py`](../sidecar/runtime/operation_ledger_calls.py).

**Live mutation journals:** an active logical turn holds OS ownership of its change set across tool-process replacement and approval pauses. Startup recovery skips live or uncertain ownership. Terminal settlement, denial, cancellation and expired/discarded approval plans release live ownership even when finalization fails; Undo preflight retries abandoned-journal recovery. An actual owner-process exit also releases the lock. Durable confirmed or preparing continuation checkpoints retain their recovery protection and are not changed by cache discard. Terminal change sets are never reopened. A failure carrying `journal_state: mutation_change_set_terminal` has no effects and is not retried automatically: inspect prior results and continue in a new turn. Reading the file again does not reset a terminal transaction. See the session reliability plan.

**Encoding contract (strict UTF-8, 2026-07-11):** `read_file` and every existing-file text mutation (`write_file` and `edit_file`) require valid UTF-8. A UTF-8 byte-order mark is accepted and preserved through edits and overwrites (`write_file` drops it only with `normalize_bom: true`). cp1252/Latin-1, UTF-16/32, mixed encodings, malformed/truncated multibyte sequences, and binary content fail closed with zero bytes changed. Paginated reads validate the complete byte stream incrementally, including bytes outside the selected window, while preserving valid codepoints split across I/O chunks. Rollback uses a conditional atomic replacement: if the current postimage or parent/leaf identity changed, Jenny preserves the external state and reports that path as uncertain.

### `read_file` (alias `Read`)

Read the contents of a file.

The optional PDF add-on routes MuPDF diagnostics to stderr from the first read,
including before catalog initialization. Stdout stays reserved for framed RPC;
extraction results and continuation limits are unchanged.

A text read whose result would pass 15,000 characters (`READ_OUTPUT_CHAR_BUDGET` in
`filesystem_read_window.py`, under the router's 16,000-character tool-result cap) stops at
whole lines and ends its header with `truncated: stopped at line N to fit one tool result;
read the rest with offset=N`, so the router never cuts the middle of a file. A whole-file
read cut this way still hashed every byte, so it keeps its full read snapshot and
satisfies the `write_file` gate.

**Files and folders outside the project (row 252, desktop only).** An absolute path (or a `~`
path, meaning the home folder) outside the workspace reads only when the owner allowed that file,
or a folder holding it, for this chat's project in Settings › Permissions › File access. A folder
rule also lets `list_dir`, `glob_files` and `grep_search` work inside it; it matches by whole path
components, so `D:\Ref` never covers `D:\Reference`. The grant is checked on every call (each
page is its own call). A file rule's file, and a folder rule's folder, must still resolve to itself
with no link or junction on the way; inside a folder, a link that leads out of it is refused, a
listing or search leaves credentials files out (and says how many), a search skips PDFs, and a
cloud file that is only online (OneDrive and the like) is not read, since reading it would download
it. The credentials-file guard applies, and only text is read (images, PDFs and office documents
outside the project are refused). Nothing outside is ever written. Without a rule, every absolute
outside path gets the same non-retryable `CMP-TOOL-0054` "Outside the project folder." whether or
not it exists, and the chat row of a refused read, listing or search offers **Manage file access**.
Hosted and Team hosts have no rules and keep the plain refusal.
What the owner left out of an allowed folder gets that same refusal, is dropped from listings and
searches, and is never named or counted; the result says only that some items may be left out.

Desktop accepts a picker or Undo offer once for the same project and target kind.
Home, its ancestors, system profile roots and folders overlapping Jenny's data tree
cannot be granted. Existing rules are rechecked and unsafe ones need review.
External file and folder reads always exclude profile directories such as `.config`
and names matching `*credentials*` or `*secret*`, even with the project guard off.
The shared credential list also covers `auth.json` and `Cookies` for attachments
and ordinary guarded project reads.

- **Approval:** none (read-only).
- **Side-effecting:** no.
- **Workspace required:** yes.
- **Notes:** PDF page selection (`pages: "1-3"` or `"2,5"`, at most 3 pages per call; a longer selection reads its first 3 distinct pages and returns the rest as `unread_pages` in sorted, merged `pages` syntax (at most about 200 characters; a longer tail collapses into one covering range), e.g. `"1-4"` reads 1-3 and reports `"4"`, instead of failing) is feature-gated behind the `imageRead` config toggle (on by default; turn it off in Settings › Tools › Files and documents for text-only reads). Every PDF read (text, page images, OCR, and the rich-file `pdf` adapter) needs the optional PDF reading add-on: PyMuPDF, AGPL-3.0, not bundled, installed by the user in Settings › Tools › PDF reading add-on. Without it the call fails with non-retryable `CMP-TOOL-0047`, telling the model that the add-on is not installed or, when it is installed but did not load, that the user should reinstall it; the chat row offers "Set up PDF reading". Each PDF page reports `text_layer`; scanned pages are recognized by RapidOCR (PP-OCRv6, onnxruntime) when available, else Tesseract, and carry `ocr: true` plus `ocr_engine`, or `ocr_unavailable` with the reason. `ocr_uncertain` lists up to 20 low-confidence tokens as `{line, word, score, alt?}`, where `alt` is Tesseract's reading of the same spot when it differs (the key is `word`, not `token`: tool-output secret redaction rewrites any `token: <value>` pair, which blanked every uncertain reading before the model saw it); the model must treat both readings as candidates and say so, never silently choose. An implausible `alt` (more than twice the token's length plus slack, no letters or digits, or mostly one repeated non-digit character such as a dot leader) is dropped. Every PDF read carries a top-level `note`: the unread-pages pointer (when any), then any OCR caveat, then a fixed Sources instruction (`pdf_text.SOURCES_NOTE`) asking the model to copy figures verbatim and end with a Sources table (`Item | Value | Where | OCR`, Where as `p<page> L<n>` with `n` the reader's line number, never a row number printed in the document; OCR is `no` on text-layer pages, `uncertain` when the value contains an `ocr_uncertain` token, otherwise `yes`). The OCR caveat tells the model to report low-confidence tokens exactly as read and mark them uncertain, never to resolve them. `JENNY_ENABLE_PDF_OCR_RAPID=0` forces Tesseract; `JENNY_ENABLE_PDF_OCR=0` disables OCR. Override the Tesseract model location with `JENNY_TESSDATA_DIR`. A page whose declared size would exceed 50 million pixels at OCR resolution is never rasterized; it reports `ocr_unavailable` with "page too large to rasterize for OCR". A page on which RapidOCR finds no words is retried with Tesseract before either engine is credited. When neither engine finds any words, the note says OCR found no text on that page (blank or unreadable image) instead of claiming its text was recovered, and still names any other page OCR could not read, with the reason. PDF text uses layout-preserving numbered lines (`"<n>: <text>"`): dot leaders are collapsed and column alignment is retained from x-position. Excerpts use a 4000-character whole-line page budget (2000 on the rich-file path when image reads are off) and a 12,000-character whole-line aggregate budget, so a dense statement page is never clipped to a 320-character stub. A partial page reports `text_truncated`, `next_line`, and `continue_cursor`; the first continuation is also the top-level `cursor`. Cursors are bound to a digest of the file bytes and are rejected as stale after the PDF changes. Extracted page text (text layer and OCR alike) is cached for the sidecar process, keyed by that digest and page, in a bounded LRU (4,096 pages, 16 million characters), so re-reading a scanned page does not re-run OCR and an edited PDF misses; `read_file`, `pdf_inspect` and `grep_search` share it. One RapidOCR engine is loaded per sidecar process and shared by every read and grep (one recognition at a time). A missing RapidOCR package is remembered for the process; any other load failure is remembered for 30 seconds and then the load is tried again, and a page read by Tesseract after such a failure (or after a RapidOCR page error) is not cached, so a later read gives RapidOCR another chance. A page whose OCR was unavailable or failed is not cached. The `alt` second opinion uses only an English Tesseract model that is already installed; it never downloads one. `ocr_uncertain` `word`/`alt` are sanitized and capped at 64 characters. Page numbers in `pages` must be ASCII digits (at most 12); a cursor's page and line are at most 9 digits each. `read_file` metadata reports `cache_hit` (every selected page came from the cache) and `cached_pages`. `JENNY_ENABLE_PDF_PAGE_CACHE=0` turns the cache off; while `JENNY_ENABLE_PDF_OCR=0`, cached OCR pages are not served either. Sources: [`sidecar/ai/tools/builtins/pdf_ocr.py`](../sidecar/ai/tools/builtins/pdf_ocr.py), [`sidecar/ai/tools/builtins/pdf_ocr_rapid.py`](../sidecar/ai/tools/builtins/pdf_ocr_rapid.py), [`sidecar/ai/tools/builtins/pdf_text.py`](../sidecar/ai/tools/builtins/pdf_text.py), [`sidecar/ai/tools/builtins/pdf_page_cache.py`](../sidecar/ai/tools/builtins/pdf_page_cache.py).
- **Errors:** written for model recovery — a missing path reports `path does not exist: <path>` and points at `list_dir`/`glob_files`; a directory path reports `path is a directory, not a file: <path>` and points at `list_dir`. Unknown tool names get the per-request available-tool list appended to the error observation.
- **Sensitive files:** a project's credential files (`.env`, `.env.*`, private keys such as `id_rsa` and `*.pem`, anything under `.ssh`, `.aws`, `.kube`, `.docker` or `.gnupg`) are not read: the call fails with `CMP-TOOL-0039` and a message naming the path and the reason `sensitive_path`, before any page, offset or heading is looked at. The rule is `sidecar/ai/tools/sensitive_paths.py`, applied to the real path and to the path as asked for, so a link to such a file, a link with such a name, `..` and case changes do not get around it. `JENNY_ENABLE_SENSITIVE_PATH_GUARD=0` disables the guard for in-workspace reads; external File access reads remain guarded. The rich-file, `dataset_*` and `load_skill` readers apply the same refusal (a glob in `dataset_*` leaves such a file out). Source: [`filesystem_common.py`](../sidecar/ai/tools/builtins/filesystem_common.py).
- **Line windows:** `offset`/`limit` count lines on `\r\n`, `\r` and `\n` only (never form feeds or Unicode separators), on the in-memory and streaming paths alike. The streaming window stops scanning after 256 MiB and reports `totals_known: false` with `has_more: true`.
- **Rich files (2026-10-19):** an inspect result no longer carries `previews`. A source is read once, bounded, and the reported `sha256` covers exactly the bytes the adapter parsed; an unsupported suffix is reported without being read, with an empty `sha256`. An xlsx sheet without a `<dimension>` record is sized from its first 10,000 rows and reports `dimension_unknown: true`; OOXML XML parts are capped at 4 MiB; notebook `kernel_name`/`language` are sanitized and capped at 64 characters.
- **Word documents (2026-10-20):** a `.docx` read returns whole visible paragraphs, at most 40 per call and about 7,000 excerpt characters (one paragraph is clipped at 1,500 characters and reports `text_truncated`). When more follow, the summary carries `continue_cursor` (`docx:<digest>:<paragraph index>`, bound to the file bytes like PDF cursors) and a `continuation_hint`; passing that `cursor` reads the next slice with no gaps or repeats, and a cursor from a changed file is refused as stale. `knowledge_view` forwards the same `cursor` for Word documents. `offset`/`limit` and `headings` errors on rich files name the supported way to page (PDF `pages`/`cursor`, Word `cursor`). Since 2026-11-17 (session review) a Word read also takes `pages` as a paragraph range (`"41-80"`), numbered as the result numbers them (`body_index`), and a PDF `pages` past the last page is clamped with a note instead of failing.
- **Long lines (2026-11-11):** a selected line over 2,000 characters comes back clipped with ` [line clipped: <n> chars]` and the read continues with the next line; the header counts clipped lines, a windowed read with a clip keeps a partial snapshot and a whole-file read sets `content_display_truncated`. The `requested:` header line states that `offset` is 0-based and which line comes first.
- **Parameters:** `path` (required), `offset` (0-based line offset), `limit` (max lines), `pages` (PDF range, when enabled), `cursor` (PDF or Word continuation, mutually exclusive with `pages`).
- **Source:** [`sidecar/ai/tools/builtins/filesystem.py`](../sidecar/ai/tools/builtins/filesystem.py) owns the tool; [`filesystem_content.py`](../sidecar/ai/tools/builtins/filesystem_content.py) owns media and PDF page reads; [`filesystem_rich.py`](../sidecar/ai/tools/builtins/filesystem_rich.py) dispatches to the `rich_files/` adapters.

### `write_file` (alias `Write`)

Write UTF-8 content to a file, creating it if necessary. Overwriting requires a matching `read_file` snapshot from a full read.

- **Approval:** required.
- **Side-effecting:** yes.
- **Workspace required:** yes.
- **Git places:** no file tool writes, edits, moves or deletes `.git`, `.husky`, the folder `core.hooksPath` names, or a config file Git includes from inside the project: Git runs programs from them. The config of pre-commit, lefthook, overcommit or lint-staged is refused too once that manager's hook is installed, also when the hook names a config file of its own with `--config`. An approved shell command still can.
- **Backups:** a checkpoint of an unchanged file reuses the copy in `.jenny/backups` only when this process wrote it or its content was read and matches.
- **OCR model:** in a turn under Force local, or in a locked-down chat, `read_file` and `pdf_inspect` never download the OCR model; a scanned page then says it is not installed.
- **Notes:** Ordinary file tools refuse reserved `.jenny` state except paths strictly inside `.jenny/scratch/` — the check runs on the resolved workspace-relative path, case-insensitively (`.JENNY/x`, `./.jenny/x`, `.jenny/scratch` itself, `.jenny/scratch/../backups/x`, trailing dot/space or `:` stream spellings, and absolute paths into reserved stores are all refused with `CMP_TOOL_INVALID_PATH`), and it runs before the read-snapshot precondition, so an existing `.jenny` file is refused as reserved rather than as "not read". Before writing, editing, moving or deleting under `.jenny/scratch/`, `WorkspaceGuard.ensure_scratch_dir_safe` requires `.jenny` and `.jenny/scratch` to be absent or plain directories (never symlinks or junctions); writes that create `.jenny/scratch` ensure `.jenny/.gitignore`. Background cleanup (`workspace_cleanup.py`) sweeps `.jenny/scratch/` entries older than 7 days and evicts oldest-first above 256 MiB via `GuardedWorkspaceStore`. Use [`create_artifact`](#create_artifact-alias-createartifact) for session artifacts. Accepts both `path`/`content` and legacy `file_path`/`file_content` aliases. Changed writes attach bounded structured diff metadata. Since 2026-12-08 (row 224 C8b): a successful write that changed a file ends with that file's errors from the editor's language servers (at most ten, warnings only counted, or one line saying there are none), for any language the editor has a server for, in a project whose language tools the owner allowed; the router asks Electron (`sidecar/ai/routing/edit_errors.py`, bridge op `__jenny_lsp_file_errors`). Metadata carries `lsp_diagnostics` (`status`, and for a `ready` answer `server`, `errors`, `warnings`); any other status (`not_checked`, `starting`, `editor_unsaved`, `needs_trust`, `servers_busy`, `too_large`, `unavailable`, `failed`) leaves the result text as it was. `JENNY_ENABLE_LSP_EDIT_DIAGNOSTICS=0` (flag `lsp_edit_diagnostics`) turns it off. Row 220: when the saved `.py`, `.pyi`, `.pyw` or `.json` file does not parse (`ast` / `json`, nothing runs; files over 1 MiB and JSON that allows comments such as `tsconfig*.json`, `.jsonc`, `.vscode/*` are skipped), the result ends with one line "Syntax check (Python 3.x | JSON): <path> line N, column M: <message>. The file was saved as written."; a clean parse adds no text. Metadata carries `syntax_check` (`status` `ok`, `error` or `skipped`, `language`, and `line`, `column` or `reason`). `JENNY_ENABLE_EDIT_SYNTAX_CHECK=0` (flag `edit_syntax_check`) turns it off.
- **Parameters:** `path` and `content` (or aliases) required. Overwriting an existing file requires a prior full `read_file`; the resulting `expected_read_snapshot` is injected automatically, so the model should not set it manually.
- **Source:** [`sidecar/ai/tools/builtins/filesystem.py`](../sidecar/ai/tools/builtins/filesystem.py).

### `edit_file` (alias `Edit`)

Apply a targeted search-and-replace edit to an existing file. A prior `read_file` snapshot is **optional** — see the mutation note at the top of this section for how the content-anchored fallback keeps stale-write protection.

- **Approval:** required.
- **Side-effecting:** yes.
- **Workspace required:** yes.
- **Notes:** Gated by `tools_edit_file_enabled`. The `old_string` must be unique unless `replace_all: true` is set explicitly. Match preserves indentation; do not include the line-number prefix from `read_file` output in `old_string`. Changed edits attach bounded structured diff metadata. Since 2026-12-08 (row 224 C8b): a successful write that changed a file ends with that file's errors from the editor's language servers (at most ten, warnings only counted, or one line saying there are none), for any language the editor has a server for, in a project whose language tools the owner allowed; the router asks Electron (`sidecar/ai/routing/edit_errors.py`, bridge op `__jenny_lsp_file_errors`). Metadata carries `lsp_diagnostics` (`status`, and for a `ready` answer `server`, `errors`, `warnings`); any other status (`not_checked`, `starting`, `editor_unsaved`, `needs_trust`, `servers_busy`, `too_large`, `unavailable`, `failed`) leaves the result text as it was. `JENNY_ENABLE_LSP_EDIT_DIAGNOSTICS=0` (flag `lsp_edit_diagnostics`) turns it off. Row 220: when the saved `.py`, `.pyi`, `.pyw` or `.json` file does not parse (`ast` / `json`, nothing runs; files over 1 MiB and JSON that allows comments such as `tsconfig*.json`, `.jsonc`, `.vscode/*` are skipped), the result ends with one line "Syntax check (Python 3.x | JSON): <path> line N, column M: <message>. The file was saved as written."; a clean parse adds no text. Metadata carries `syntax_check` (`status` `ok`, `error` or `skipped`, `language`, and `line`, `column` or `reason`). `JENNY_ENABLE_EDIT_SYNTAX_CHECK=0` (flag `edit_syntax_check`) turns it off.
- **No-match recovery:** when `old_string` is not found, the error reports the bounded longest matching prefix, escaped first-difference context, CRLF/LF-only diagnosis, whitespace-only matches, and a bounded line-numbered closest region. The message is assembled by `file_state.build_no_match_message`, which delegates to [`edit_hints.py`](../sidecar/ai/tools/builtins/edit_hints.py).
- **Multi-edit batches (2026-10-05, Pocket Wild dogfood):** a batch stays atomic, but every item is checked before it fails: the error is "N of M edits failed; no changes were applied." followed by one `Edit N: ...` line per failure, and `metadata.failed_edits` lists their indexes (an item after a failed one is checked against the content without that item applied). A one-failure batch keeps the single `Edit N: ...` message. A no-op item that still matches is skipped and named in the success text. A batch whose edits cancel out writes nothing and returns `No changes written` with `changed: false` (no checkpoint or journal entry).
- **Parameters:** `file_path`, `old_string`, `new_string` required; `replace_all` optional. A full `read_file` snapshot is injected automatically when one is available (and still enforced strictly then), but is **not** required — the edit applies as long as `old_string` uniquely matches the current file. The model should not set `expected_read_snapshot` itself.
- **Source:** [`sidecar/ai/tools/builtins/edit_file.py`](../sidecar/ai/tools/builtins/edit_file.py).

### `propose_change`

Propose mode only (Plan Plus): record one suggested change for the user to review. Nothing is written: the file on disk is unchanged until the user accepts the suggestion through the separate apply path.

- **Approval:** none (it writes nothing). Default policy `auto`; never offered outside Propose mode (`availability.propose_mode_only`, mirroring `plan_mode_only`).
- **Side-effecting:** no; read-only.
- **Workspace required:** yes. Gated by `tools_edit_file_enabled`, because it validates with edit_file's matching (`sidecar/ai/tools/builtins/edit_matching.py`).
- **Parameters:** `path`, `kind` (`"replace"` or `"create"`), `old_string` (replace only; must match the current file exactly once), `new_string`, plain-words `title` (cut to 80 characters), `what` and `why` (two sentences each), optional `watch_for` (one sentence), `revises` (the id of the suggestion this one replaces), `group` (a short label, `[A-Za-z0-9][A-Za-z0-9._-]{0,39}`, shared by changes that only work together; Electron applies a group as one change set once every member is accepted) and `depends_on` (up to 10 ids of suggestions that must be applied first; this turn's earlier suggestions are named by their tool call id). Electron also derives dependencies the text proves (an import of a file another suggestion creates, a name another suggestion adds) and shows a declared one as Jenny's assumption. There is no `replace_all` or `edits`. Over-long text is cut at a word boundary with "…", never refused; missing text is stored empty. `old_string` and `new_string` over 262,144 characters are refused ("This change is too large to suggest; split it into smaller suggestions.").
- **Rules:** a create needs a path that does not exist, with its parent inside the workspace. A change whose `old_string` region intersects a live suggestion is refused unless it `revises` that suggestion; two creates for one path overlap. At most 10 suggestions and 5 files per request. The router injects the private `_jenny_live_suggestions` argument (Electron's `suggested_changes_context` plus this request's earlier successful calls); a model-supplied value is stripped. The no-match error drops "or whether the file was already edited" and says "Suggested changes are not applied: the file on disk is unchanged."
- **Result:** "Suggested change recorded (not applied; the file is unchanged)." plus `metadata.suggested_change` v1: `schema_version`, `path`, `kind`, `old_string`, `new_string`, `title`, `what`, `why`, `watch_for`, `revises`, `group`, `depends_on`, `facts` (derived import facts, `propose_facts.py`: `import_removed` for an import the change drops and `import_missing` for a newly added relative import whose target is neither in the workspace, checked through the workspace guard without reading, nor a live suggested new file), `base_hash` (`"sha256:"` of the LF-normalized current file, `null` for create) and `diff` (`compute_structured_diff` output; no pre-change snapshot is captured).
- **Mode:** a Propose request (`chat.send propose_mode: true`) is read-only, adds the `## Propose Mode` overlay from `services/tools/propose-mode-contract.json`, caps `reasoning_effort` at `medium`, and asks once for `propose_change` calls when the turn ends in prose with nothing recorded (`sidecar/ai/routing/propose_presentation.py`, kill switch `JENNY_ENABLE_PLAN_PRESENTATION_ASSIST=0`).
- **Source:** [`sidecar/ai/tools/builtins/propose_change.py`](../sidecar/ai/tools/builtins/propose_change.py), rules in [`propose_suggestion.py`](../sidecar/ai/tools/builtins/propose_suggestion.py).

### `delete_file` (alias `Delete`)

Delete a workspace file or directory. The target is moved to `.jenny/trash/<timestamp>/` (reversible) rather than permanently erased.

- **Approval:** required (in **Auto** with `strict_auto_run` off and non-`paranoid` safety mode, a non-recursive delete of a regular file that this turn's workspace mutation journal created or edited—and whose on-disk signature still matches what the turn last wrote—runs without a card via `auto_runs_without_card` in [`sidecar/ai/routing/auto_approval_scope.py`](../sidecar/ai/routing/auto_approval_scope.py); directories, links, files not written this turn, `strict_auto_run`, and `paranoid` safety mode keep their card; in **Full auto**, cards are auto-approved except `exit_plan_mode` and `computer`).
- **Side-effecting:** yes.
- **Workspace required:** yes.
- **Notes:** Gated by `tools_delete_file_enabled` (default on). Refuses the workspace root and anything under `.jenny/` other than paths strictly inside `.jenny/scratch/` (the refusal points models at `.jenny/scratch/` for temporary files; `.jenny/scratch` itself stays reserved and links/junctions are refused); deleting a directory requires `recursive: true`. Recovery is moving the target back out of `.jenny/trash`. Accepts the legacy `file_path` alias. Safer than a shell `rm`. Since 2026-10-25 (security boundary review) the reservation check is the shared `is_reserved_internal_path`, and the leaf is resolved to its on-disk long name (`workspace_path_identity.resolve_workspace_leaf`, also used by `move_file`), so an 8.3 short name such as `JENNY~1` cannot reach `.jenny/` or the trash.
- **Parameters:** `path` (required); `recursive` (required to delete a directory).
- **Source:** [`sidecar/ai/tools/builtins/delete_file.py`](../sidecar/ai/tools/builtins/delete_file.py).

### `move_file`

Move or rename workspace files and directories in a validated batch.

- **Approval:** required.
- **Side-effecting:** yes.
- **Workspace required:** yes.
- **Notes:** Gated by `tools_move_file_enabled` (default on). Accepts 1-100 source/destination pairs and validates the complete batch before moving anything. Missing destination parents are created. Existing destinations are refused unless `overwrite: true`; overwritten files are checkpointed under `.jenny/backups` first. Existing directory destinations and cross-volume moves are always refused. Sources and destinations under `.jenny` outside `.jenny/scratch/`, self-nesting directory moves, duplicate or chained paths, a source inside another entry's source directory, and same-path moves are refused. A race after validation stops the batch and reports every moved and unmoved entry without attempting rollback; an interrupted batch may leave empty destination directories. Successful file and directory moves attach plural bounded structured rename metadata with the original path recorded as `old_path`.
- **Parameters:** `moves` (required non-empty array of `{source, destination}` objects, maximum 100); `overwrite` (optional, default false). A single top-level `source` and `destination` pair is also accepted; the batch and single-pair forms cannot be combined.
- **Source:** [`sidecar/ai/tools/builtins/move_file.py`](../sidecar/ai/tools/builtins/move_file.py).

### `glob_files` (alias `Glob`)

Find files matching a glob pattern.

- **Approval:** none (read-only).
- **Side-effecting:** no.
- **Workspace required:** yes.
- **Notes:** Gated by `tools_glob_enabled`. Returns up to 100 results sorted by modification time (newest first). The scan itself is bounded — at most 10,000 files or 2 seconds, whichever comes first — and the output states which limit truncated it (`result_limit`, `scan_limit`, or `time_budget`) so a partial listing is never mistaken for a complete one. Symlinks and Windows junctions are never followed (2026-10-19; a revisited directory is skipped as a backstop), and containment is resolved once per directory. Slash-free patterns match a file name at any depth; a pattern with `/` is anchored at the search root and `**` spans zero or more directories, with the matcher shared with `grep_search`'s `include_glob`. Since 2026-11-01 a top-level comma splits the pattern (`"package.json, main.js"` reads like a brace list; each alternative keeps its own literal base directory) when every part has a `.`, `/` or glob character, so a literal name such as `Smith, John.docx` still matches itself, and paths git ignores are pruned like `grep_search` does (below); the 2-second budget starts after the git inventory is read.
- **Parameters:** `pattern` (required), `path` (search root, defaults to workspace root).
- **Sensitive files:** credential files (see `read_file`) never appear in the list. Metadata carries `skipped_sensitive_files` (0 when none), `match_count` and `matched_count_scanned` count only what is shown, and when any were left out the result ends with one line saying how many (`sensitive_path`). `JENNY_ENABLE_SENSITIVE_PATH_GUARD=0` lists them as before.
- **Source:** [`sidecar/ai/tools/builtins/glob_files.py`](../sidecar/ai/tools/builtins/glob_files.py).

### `list_dir`

List directory contents.

- **Approval:** none (read-only).
- **Side-effecting:** no.
- **Workspace required:** yes.
- **Notes:** Files include a binary human-readable size column (`[F] name  4.2K`); `?` marks a file whose size could not be read, while directories have no size column. Listings scan at most 10,000 entries, retain at most 500, and emit at most 14,000 entry characters. `total_size_bytes` sums only listed files with known sizes; `size_unknown_entries` is present only when at least one listed file had an unreadable size, so a short total is never silent. The size column costs roughly eight characters per file, so a large directory reaches the 14,000-character budget sooner than it did without sizes (measured: ~370 to ~316 visible entries on a 1,393-entry tree); the truncation is always reported via `truncated` and `truncation_reason`.
- **Hosted (2026-10-02, DKR-003):** with hosted file IO active, the listing walks each component from the pinned root descriptor without following links and lists that pinned directory, so a directory swapped for a symlink mid-call is rejected (`CMP_TOOL_INVALID_PATH`) instead of listing outside the root.
- **Parameters:** `path` (defaults to workspace root).
- **Source:** [`sidecar/ai/tools/builtins/filesystem_listing.py`](../sidecar/ai/tools/builtins/filesystem_listing.py).

### `grep_search` (alias `Grep`)

Search file contents using a regular expression.

- **Approval:** none (read-only).
- **Side-effecting:** no.
- **Workspace required:** yes.
- **Notes:** Gated by `tools_grep_enabled`. Since 2026-12-06 (row 108) matches are grouped by file: the path on its own line, then `<line>:<text>` rows for matches and `<line>-<text>` rows for context lines (`p<page>:L<line>:<text>` in a PDF), a blank line between files and `--` between one file's context blocks; a file cut short reads `<path> (<shown> of <total> matches)`, files whose matches were all cut are named in a "Files with matches not shown" note (ten at most, most matches first), and metadata carries `output_format: "grouped"`. In a folder search one file gets at most a fifth of `max_results` (never fewer than 5 lines) until every file has been scanned, then the lines left over go back to the files that were cut; source files are scanned first, then tests (`tests/`, `test_*`, `*.test.*`, `*_test.*`), then generated files (`dist/`, `build/`, `vendor/`, lock files, `*.min.js`, snapshots), so the budget goes to source first. `definitions: true` treats `pattern` as a name (letters, digits, `_`, with `|`, `\w`, `\d` and a quantifier allowed) and returns only lines that define it (a `def`/`class`/`function`/`fn`/`type` line, an unindented assignment, a method or member, a typed method); a keyword in front of the name is dropped (`class Runner` means `Runner`); a pattern that is not a name is searched as an ordinary pattern with a note saying `definitions` was ignored, never refused; a search that finds no definition says to search again without it; metadata carries `definitions: true`; and the switch works with grouping off. `knowledge_search` groups its lines the same way (`grep_grouped_output` retired 2026-12-10, Row 235 W3.1; always grouped). Bounded by `max_results` (≤500), `context_lines` (larger values are clamped to 10 and the result says so; since 2026-11-11), and a total runtime budget. Matched lines longer than 500 characters are shown as a 500-character window around the first match (with `[col N]` and ` [truncated]` markers); context lines are trimmed to their first 500 characters. Incomplete scans return matches collected so far plus `scan_complete: false`, scanned/candidate counts, searched root, and a narrowing hint; an incomplete zero-match scan is never presented as “no matches.” Matching runs in a reusable subprocess worker with separate startup and per-file regex budgets. A `.pdf` candidate is searched through its page text instead of being skipped as binary (PDF reading add-on required; without it, or for a PDF PyMuPDF cannot open, it still counts under `skipped_binary_files`): pages come from the shared PDF page cache or are extracted like `read_file` does, PDFs use `read_file`'s 25 MiB media limit, and the pattern still runs in the worker, one bounded request per page. Matches render as `<path>:p<page>:L<line>:<text>` with `read_file`'s per-page line numbers (the page's common left margin is removed). Since 2026-12-15 (owner) a search runs OCR only when it targets PDFs (`path` names one file, or `include_glob` contains `.pdf`); a directory-wide search reads text layers and cached OCR, counts an uncached scanned page in `skipped_pdf_pages`, and its note says how to search those pages. When OCR runs, each PDF has a 12-second extraction budget: a scanned page that is not cached is OCR'd only while its estimated cost fits, and once the budget is spent every uncached page is left out; those pages are counted in `skipped_pdf_pages`, the scan is reported incomplete (`scan_complete: false` with a narrowing hint), and a retry covers more pages since extracted pages are cached. The OCR estimate counts recognition only, never the one-time engine load. A repeat grep over an unchanged PDF (same resolved path, size and modification time; up to 4,096 files remembered) skips re-reading and hashing it, and when every page is cached it does not open the document at all; `JENNY_ENABLE_PDF_PAGE_CACHE=0` turns this memo off with the cache. A grep never downloads Tesseract data. An encrypted or damaged PDF is skipped like a binary file; a page that fails to extract ends that PDF with the pages before it searched. Since 2026-10-19: a file that cannot be read is skipped and counted in `skipped_unreadable_files` (the result notes how many; 25 unreadable files in a row stop the scan with an error naming only the searched root, never a file); `include_glob` uses the same matcher as `glob_files` (slash-free patterns match the file name at any depth; a pattern with `/` is anchored at the search root and `**` spans zero or more directories); symlinks and junctions are never followed and containment is resolved once per directory; a pattern longer than 2,000 characters is refused before the regex-safety check; and the walk itself stops at the runtime budget even when `include_glob` rejects every file. Since 2026-10-25 the worker protocol also serves a match-summary request (`MATCH_SUMMARY_OP` in `grep_search_file.py`, re-exported by `grep_search.py`): the per-match snippet and distinct-term summary that `knowledge_search` ranks on are computed inside the worker subprocess under the same per-file regex budget, so a model-supplied pattern never runs in the sidecar process. Since 2026-11-01 (session review): inside a git repository the walk skips what git ignores, using git's own bounded inventory of the search root (`git ls-files --cached --others --exclude-standard`, 1.5 s cap, counted against the runtime budget); no repository, a git failure or timeout, hosted mode, or a search root git does not index (an explicit `path` into an ignored folder) walks everything as before. Metadata reports `ignored_directories_skipped`, and when nothing matched or the result was truncated the output says how many gitignored directories were skipped and that a path inside one searches it. An `include_glob` whose every alternative starts with literal directories walks only those (`sidecar/**/*.py` starts at `sidecar/`); every file is still matched against the full pattern. A top-level comma in `include_glob` separates alternatives like a brace list, under the same rule as `glob_files`. An unscoped repo-root grep went from the 30 s cap with a partial scan to about 13 s complete. Source: [`search_ignore.py`](../sidecar/ai/tools/builtins/search_ignore.py). Since 2026-11-10 (row 124 P1) text files go to the worker in batches of up to 128 (`scan_batch`): the worker opens each file once for the binary sniff, the size cap, the open-time workspace check and the scan, answers each file in walk order, and carries the output caps from file to file, so the result text and metadata are unchanged (pinned by `test_grep_search_parity.py` against a golden from the old per-file loop). The per-file regex timer still applies to every answer; a timeout kills the worker and the rest of the batch goes to a fresh one. A pattern that is plain text or plain-text alternatives skips decoding any file whose bytes hold none of them. A whole-repository search here went from about 5.7 s to 2.1 s (`docs/operations/perf-baselines/grep-search-2026-11-10.md`). The worker pins UTF-8 on its own stdio. Since 2026-11-12 (row 123, 3b-4b): in hosted mode each worker request carries the Windows file tools switch and the request scope's root identity where the scope has one, and the worker pins that root for the length of the request and releases it after; on Windows a request without an identity is refused. Since 2026-11-16 (row 123, W14 review fix): a Windows file access library that latched off in the worker or in the sidecar latches the other too (`file_access_latched` on answers and requests), so a fresh worker started after a timeout never scans with an unlatched library.
- **Parameters:** `pattern` (required), `path`, `include_glob`, `ignore_case`, `context_lines`, `max_results`, `definitions`.
- **Sensitive files:** credential files (see `read_file`) are dropped from the candidates, including when `path` names one and when `include_glob` aims at one. Metadata carries `skipped_sensitive_files` (0 when none) and, when it is above 0, one line says how many were left out (`sensitive_path`), so a search that found nothing because of it does not read as "no matches" alone. `JENNY_ENABLE_SENSITIVE_PATH_GUARD=0` searches them as before.
- **Source:** [`sidecar/ai/tools/builtins/grep_search.py`](../sidecar/ai/tools/builtins/grep_search.py) owns tool orchestration; [`grep_search_client.py`](../sidecar/ai/tools/builtins/grep_search_client.py) owns the worker process lifecycle (started early so it overlaps the git inventory and walk); [`grep_search_worker.py`](../sidecar/ai/tools/builtins/grep_search_worker.py) owns the worker's request loop and the batched scan; [`handle_containment.py`](../sidecar/ai/tools/builtins/handle_containment.py) owns the open-time workspace check, with the root resolved once per batch; [`grep_search_file.py`](../sidecar/ai/tools/builtins/grep_search_file.py) owns the candidate walk, the shared glob matcher, bounded file scanning and output rendering; [`grep_search_pdf.py`](../sidecar/ai/tools/builtins/grep_search_pdf.py) owns PDF page extraction and the OCR budget.

### Security notes

- Real-path validation prevents symlink and junction escape outside the workspace root. Lexical-path checks alone are not enough; the workspace boundary check resolves real paths.
- Tool outputs are sanitized through [`sidecar/ai/tools/sanitization.py`](../sidecar/ai/tools/sanitization.py) before returning to the model — prompt-injection patterns in file contents are filtered.
- Read paths cannot escape the workspace root even via traversal (`../`).
- A project's credential files are refused or left out of `read_file`, `glob_files`, `grep_search` and the other content readers (`sensitive_path`); the limits are in [Sensitive files](SECURITY_MODEL.md#sensitive-files). `list_dir` still shows the name.
- Writers do not open a side door to them (bug hunt 2026-12-14, row 214 S7): `move_file` refuses (`CMP-TOOL-0039`, `sensitive_path`) a move that takes a credential file or folder to a name and place no longer on the list, while a move that keeps it protected (`.env` to `sub/.env`) runs; `edit_file` on a credential file refuses an unchanged edit before reading it and answers every edit that does not apply with one message that gives no reason, count or notice (since JB-022 also the byte cap and a batch whose edits cancel out; text that cannot be encoded as UTF-8 is refused before any file is read); `propose_change` refuses both `create` and `replace` suggestions targeting a credential file (direct or linked). An edit that applies still writes, so editing and then reverting can still test the text, at the cost of two recorded writes (an accepted limit, owner decision D1 in BUG_HUNT_2026-12-14.md).
- Checkpoint results identify snapshots by workspace-relative, versioned display paths only — no absolute filesystem paths leave the checkpoint layer.

## Shell

On Linux the packaged sidecar is a PyInstaller onefile binary that prepends its extraction directory to `LD_LIBRARY_PATH` for itself. Every external child it starts (the shell and background-shell tools, git, owned processes) receives the pre-PyInstaller value restored from `LD_LIBRARY_PATH_ORIG`, or no `LD_LIBRARY_PATH` at all, so the user's own `python3`, `node`, and `git` load system libraries; the sidecar's own environment is untouched (`sidecar/runtime/external_child_env.py`).

Six tools for running scripts/commands, monitors, and inspecting or stopping background commands. On by default when a workspace root (project folder) is configured (controlled by the `bash` Terminal commands preference), and tightly bounded behind a fail-closed classifier.

### Desktop execution environment

Desktop shell tools use a constructed, bounded PATH rather than the complete terminal environment. Verified installations of Git, Python, Node/npm/npx, PowerShell, Rust (`rustc`/`cargo`), .NET (`dotnet`) and CMake contribute command directories, preserving discovered PATH precedence. Private Jenny runtime directories do not become the project's toolchain. Missing installations remain unavailable. Hosted execution and third-party MCP retain their own restricted environments.

For Windows PowerShell, avoid interpreting redirected native stderr as an exception under `$ErrorActionPreference = 'Stop'`. Capture streams separately and inspect the native exit code. For example, in an approved workspace script:

```powershell
$cargo = (Get-Command cargo -CommandType Application -ErrorAction Stop).Source
$logDir = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $logDir | Out-Null
try {
    $stdoutLog = Join-Path $logDir 'stdout.log'
    $stderrLog = Join-Path $logDir 'stderr.log'
    $process = Start-Process -FilePath $cargo -ArgumentList 'test' `
        -WorkingDirectory (Get-Location).Path -WindowStyle Hidden -Wait -PassThru `
        -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog
    Get-Content -LiteralPath $stdoutLog -Encoding UTF8
    Get-Content -LiteralPath $stderrLog -Encoding UTF8
    if ($process.ExitCode -ne 0) { throw "cargo test exited $($process.ExitCode)" }
} finally {
    Remove-Item -LiteralPath $logDir -Recurse -Force
}
```

A zero exit with stderr is still successful. A nonzero exit remains a failure unless explicitly accepted by `expected_exit_codes`. Shell results already expose separate stdout, stderr and exit status; script-level logging must preserve that distinction.

### `run_command` (alias `Bash`)

The ordinary desktop behavior below changes when an offline Docker worker is
selected. Hosted policy-2 execution requires one-off approval; the optional
desktop sandbox uses its current approval policy. Both run foreground Linux
commands in disposable copies, with no network and no durable command-written
files. Temporary scripts, background jobs and the other execution integrations
are not thereby enabled. See [hosted execution](operations/HOSTED_EXECUTION.md)
and [desktop sandbox](operations/DESKTOP_COMMAND_SANDBOX.md) for limits and recovery.

Run a shell command from within the workspace root.

- **Approval:** required (side-effecting), except a read-only command (below).
- **Read-only commands (2026-11-01, row 102):** a command the shell classifier returns ALLOWED for the request's root (allowlisted read-only executables and git read verbs, no write or launch arguments, no redirects, every path inside the project; see the classifier guards and workspace scope notes below) runs without a card in Ask, Auto, Plan and Propose, and in Jenny-started chats, when the policy decision is the built-in default. A saved `ask` or `deny` rule, a stored v1 per-tool `run_command` policy, paranoid safety mode, hosted mode and the Docker/desktop-bridge `run_command` keep their existing gates. Plan and Propose list `run_command` and refuse any other command with `CMP_MODE_TOOL_BLOCKED` and a "read-only commands only" message, never a card. The sidecar marks the runtime.operation check with `grant: "read_only_command"`; Electron admits it only for `run_command` under a tool-default `ask` and records it so the resource-lease re-check of the same call passes. Owners: [`read_only_command_grant.py`](../sidecar/ai/tools/read_only_command_grant.py) and [`read-only-command-grant.js`](../services/backend/read-only-command-grant.js). Kill switch `JENNY_ENABLE_READ_ONLY_COMMANDS=0`. Plan. The row's review closed allowlist holes that this widened: `uniq` with an output operand, `ag --pager`, `file -C`, and `date`/`hostname` arguments that set the clock or host name need approval, and `ack` left the allowlist (a project `.ackrc` can set its pager). Since 2026-12-11 a chain may start with `cd`/`cd /d <dir>` (the directory must be inside the project, and every later argument is checked from it), `findstr` (not `/f:`, `/g:` or `/d:` lists), `git grep` (not `-O` or an abbreviation of `--open-files-in-pager`) and `node`/`python`/`npm`/`pip`/`java --version` qualify; a `cd` operand the shell would rewrite (a wildcard, `%VAR%`, `!VAR!`, `(...)`, `...`, a trailing dot) asks, and `2>nul`/`2>/dev/null` is not a write ([`shell_read_extras.py`](../sidecar/ai/tools/builtins/shell_read_extras.py)). Test runs (`python -m pytest`, `node --test`) still ask, because they run project code; *Always allow* on their card covers later runs of that runner. The `run_command` description tells models not to prefix `cd` (commands start in the project root; `cwd` names a subfolder) and not to pipe output into `tail` or `head`.
- **How the arguments are read (2026-12-24, JB-475, JB-476, JB-493):** the classifier judges each argument as the program receives it, after `cmd.exe` carets and inner quotes. Where Windows programs may split a line differently, the strictest reading decides, and a `sed` or `awk` program that is not known to be harmless needs a card. So do a path attached to a short option (`-C..`, `-f.env`) when it leaves the project or names a private file, and a git read in a repository whose config names a program that cannot be switched off (JB-472, JB-501).
- **Side-effecting:** yes.
- **Workspace required:** yes.
- **Gated by:** `tools_shell_enabled` (on by default when a workspace root is configured; can be toggled off via the `bash` Terminal commands preference).
- **Notes:** Default timeout 10s, max 600s. `run_in_background: true` returns a `job_id` at once; the model keeps working and is told when the job finishes (a mid-turn notice before its next step, else the post-turn wake), `check_background_job` reads its output and `stop_background_job` can terminate it. The tool result's metadata also carries the spawned PID (`background_job_pid`) over the trusted sidecar channel; Electron's background-job tracker binds its kill authority to that registration-time PID only — the workspace-writable `status.json` is display-only status and can never retarget a kill. Every foreground and background child is owned by the shared process service: POSIX process groups or Windows Job Objects contain descendants, timeout/abort/shutdown terminate the owned tree, stdout and stderr drain concurrently under a 4 MiB aggregate capture budget, and additive byte counters disclose discarded overflow. Windows termination also runs a PID-lineage tree-kill backstop before closing the Job Object so descendants that did not inherit Job membership are still reclaimed. At most three background jobs may be active or starting at once (one owned-process slot short of the service cap, so a full set of background jobs cannot starve a foreground command). A start refused at that cap launched nothing, and says so in its cleanup evidence (`no_native_process_started`), so its workspace lease is released at once; the `git status` Jenny takes before a start in a Git project is observed apart from the call (2026-12-22). The advertised command string is executed whole by the platform shell — `cmd.exe /d /s /c` on Windows, `/bin/sh -c` on POSIX — resolved through `PATH` before the owned process starts, so a missing interpreter fails closed with `CMP_TOOL_IO_FAILED` rather than at spawn time. Handing the shell the intact string is what makes pipes, redirection, and quoted executable paths with spaces (for example `"C:\Program Files\Python311\python.exe" script.py`) behave as written; it also means the classifier — not an argv split — is the layer that must see every command in a compound chain. On Windows the owned process also inherits a PATH guaranteed to contain `%SystemRoot%\System32\WindowsPowerShell1.0`: that directory is a PATH entry separate from `System32`, so a launcher that trims PATH could leave `cmd.exe` resolvable while `powershell` was not, failing an otherwise valid command on a Windows-first app. The entry is appended only when it is real and not already present, so a host with its own ordering is left untouched.
- **Temporary files (2026-12-10):** `run_command`'s manifest description points models to `.jenny/scratch/` for temporary files (command output to read back). Redirects into `.jenny/scratch/` still require approval; file tools can edit, move and delete files inside `.jenny/scratch/`, and Jenny sweeps entries older than 7 days or above 256 MiB.
- **Parameters:** `command` (required), `cwd`, `timeout_seconds` (default 10, maximum 600; with `run_in_background` default and maximum 86400, so a server or long build is not killed by a limit the model never set), `run_in_background`, `expected_exit_codes`.
- **A sleep while a background job runs (2026-11-01):** a sleep-only command (`ping -n N 127.0.0.1`, `timeout /t N`, `sleep N`, `Start-Sleep N`, or `powershell -Command "Start-Sleep N"`, optionally redirected to `nul`/`/dev/null`) issued while a background job of the same workspace is running never spawns: it waits on those jobs for the requested time (capped by `timeout_seconds`) and returns as soon as every one has settled (one still running may be what the sleep is for), with `ended_early: true`, the last settled job's id, state and exit code, and a message pointing at `check_background_job` (`sidecar/ai/tools/builtins/shell_background_wait.py`). Anything else in the command, or no running job, runs the command as written. A model in the 2026-11-01 session slept 70 s past its finished test suite.
- **Normal non-zero exits (row 129, 2026-11-10):** exit 1 from `grep`, `rg`, `git grep`, `findstr` (no matches), `diff`, `cmp`, `fc` (files differ), `where` (not on PATH) and `test`, and `robocopy` codes 1 to 7, are reported as `ok: true` with a `semantic_note`. A plain pipeline (`a | b`, no `&&`, `||`, `;` or line break) is judged by its last command. Any other non-zero exit is still a failed result whose envelope says it is the command's own result.
- **Chained exit codes (2026-12-05):** a command joined by a separator that hides earlier exit codes (a pipe, a lone `&`, a line break, or `;` outside Windows; not `&&` or `||`) carries `exit_code_covers: final_segment_only` and a `semantic_note` saying earlier segments may have failed. The note also tells the model to run a pass/fail check on its own, without the pipe or filter, and search the output afterwards: an in-app session piped a test run into `findstr`, which hid the runner's exit code.
- **Result sizes (row 129, 2026-11-10):** `fetch_url` takes `offset` to read on in a long page; `git_log` takes `ref` and `path`; `list_dir` output is bounded at 8,000 characters and says how many entries it left out; `sessions_list` pages with `query`, `limit` and `offset`; `jenny_status` returns an overview and one part by `section`.
- **Open items (row 129 wave 5, 2026-11-10):** Ollama receives argument descriptions like the other engines (`JENNY_ENABLE_OLLAMA_ARG_DESCRIPTIONS=0` strips them again; about 26,200 more characters per request on the default tool list). The model-facing schema of `write_file` shows only `path`, `content`, `purpose` and `normalize_bom`, and `edit_file` no longer shows `expected_read_snapshot`; the old names are still accepted. A `suggest_next_step` button text sent as `action` or `text` is read as `message`. A failed `delegate` helper has an empty `answer` and an `error`; the report gains a `summary` when any helper failed. `sessions_list` `query` and `offset` (up to 1,000) reach every chat the caller may see. `image_generate` takes one `size` (`WIDTHxHEIGHT`); `width` and `height` are still accepted as a supported pair.
- **Timeout (row 129, 2026-11-10):** a foreground command gets 10 seconds unless `timeout_seconds` says more (up to 600); anything slower runs with `run_in_background=true`. A git command that runs hooks (`commit`, `merge`, `rebase`, `cherry-pick`, `am`, `revert`, `pull`, `push`) gets 300 seconds when the model sets none: the 10-second default stopped `git commit` in the middle of this repository's pre-commit hook (2026-12-14 review, F7).
- **Argument names (row 129, 2026-11-10):** `cwd` may be sent as `workdir` or `working_directory`. On the file and search tools `path`, `file_path` and `directory` are accepted for each other where the meaning is the same. An argument a built-in tool does not define is not an error on an open schema: the result carries `note: ignored unknown argument(s): ...` with the names the tool accepts.
- **Result metadata:** `exit_code` repeats the payload's exit status, so the tool row's status reads *exit N* for a command that ran and exited non-zero and the stored tool result carries it. That result keeps `CMP_TOOL_EXECUTION_FAILED`, but its metadata sets `failure_class: precondition_unmet` (retry `after_fix`) and a `remediation` saying the exit status is the command's own result, not a tool failure (the code's default class is *internal_error*, which made a model report a requested failing test as an internal error; dogfood HB-035). A command a guard refuses before it starts (`CMP-TOOL-0007`) shows as *Blocked*, not *Denied*. A command stopped at its time limit keeps `CMP_TOOL_IO_FAILED` with `timed_out: true`, but its metadata sets `failure_class: limit_exceeded` (retry `changed_args`) and a `remediation` naming the limit, so the model is told to raise `timeout_seconds` or use `run_in_background` instead of retrying unchanged (the code's default class is *transient*); the payload's `message` says the same, and the tool row reads *Timed out* (dogfood B11). Since 2026-10-19 the timed-out payload carries `exit_code: null` (the metadata has no `exit_code` key: the process was stopped, not exited), its partial capture is redacted and persisted like any large output so `full_output_*` fields and the middle-truncation marker name a recoverable file, and every stream is redacted exactly once per call (the persisted capture and the distiller share that pass).
- **Single-line rule on Windows (2026-09-28, dogfood HB-013):** `cmd.exe /c` executes only the text before the first line break, whatever the quoting, and reports that line's exit code, so a multi-line command used to "succeed" with every later line silently dropped (a `python -c "` program split across lines ran as an empty program, exit 0). When the sidecar launches `cmd.exe`, a command that still contains CR or LF after trimming is refused with `CMP_TOOL_COMMAND_BLOCKED` telling the model to run one command per call (joining dependent steps with `&&`) or to use `run_temp_script`. The router refuses it with the schema prevalidation, before the approval prompt, runtime operation admission, or resource lease, so the refusal leaves nothing to settle and the next tool call in the turn is admitted normally; `run_command_tool` repeats the check before any process starts. Both refusals carry `failure_class: bad_arguments` and `effects: none` (2026-10-05, dogfood HB-039), so the result envelope tells the model to rewrite the call, not "denied, ask the user to change the relevant permission"; the error code stays `CMP_TOOL_COMMAND_BLOCKED`, so the row still reads Blocked. POSIX `/bin/sh -c` and the bridge-owned Linux sandbox/hosted worker run every line and are unchanged. Source: `cmd_exe_multiline_refusal` in [`shell_command_split.py`](../sidecar/ai/tools/builtins/shell_command_split.py), wired in [`tool_call_execution.py`](../sidecar/ai/routing/tool_call_execution.py).
- **Failure contract:** a failing command carries `CMP_TOOL_EXECUTION_FAILED` (`CMP-TOOL-0008`) like every other tool failure, so the model and the error surfaces never see a failure without a code. When the shell's own stderr says the executable was not recognized (`'x' is not recognized...` on `cmd.exe`, `x: command not found` on POSIX), the payload gains a `hint` naming the resolved absolute path when one exists — and the canonical `powershell.exe` location as a special case — instead of leaving the model to guess a path and burn a turn announcing the retry. When the program is a file in the command's working directory, the hint names the `.\name` (`./name`) form instead, because `NoDefaultCurrentDirectoryInExePath=1` keeps cmd.exe from running it by bare name. The shell's message is looked for in stderr and then stdout (`2>&1`), and `check_background_job` adds the same hint to a failed job, checked against the workspace root (`shell_command_hint.py`).
- **Executable spelling and classifier guards (2026-10-25, security boundary review):** an ALLOWED verdict admits a tool by bare name resolved from PATH only. A pathed or script spelling of an allowlisted tool (`./ls.exe`, `subdir/cat.bat`, bare `git.bat`, `grep.ps1`) needs approval unless it is an absolute path under a trusted system root (`_TRUSTED_EXECUTABLE_PREFIXES` in [`shell_security_tokens.py`](../sidecar/ai/tools/builtins/shell_security_tokens.py): `/bin`, `/usr/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, `C:\Windows\System32`, both Program Files roots) and not itself a script. Every shell child, foreground or background, runs with `NoDefaultCurrentDirectoryInExePath=1` (`shell_harness.shell_environment`, which also strips any inherited case variant of the key), so `cmd.exe` never resolves a bare name from the workspace; a planted `git.cmd` next to the command is not found. `sed -i`/`--in-place`, Windows `sort /O`, and awk program or library files (`-f`, `-i`, `-l`, `-E`, `--file`, `--include`, `--load`, `--exec`, `@include`, `@load`) need approval like the other write-capable and code-loading arguments in `_safe_executable_argument_guard`. Interpreter lookups that the sidecar performs itself (shell hints, LSP server detection) go through [`executable_lookup.py`](../sidecar/ai/tools/builtins/executable_lookup.py), which searches absolute PATH entries only and never the current directory. Policy table and owner decisions: security boundary review.
- **Live test-run progress (2026-11-01, row 96):** while a command runs, the sidecar reads the test runner's own output (pytest `-v`/`-q`/xdist, `node --test` TAP, and the `[run-node-tests-safe] files N` / `progress d/N` lines of `scripts/run-node-tests-safe.js`) without rewriting the command, and rides a bounded `test_progress` snapshot on the live output batches (at most every 250 ms, plus a final one) for the chat's progress bar, file grid and the taskbar. A foreground result adds `metadata.test_summary` (runner, totals, up to 20 failures, the finished grid); a background job writes `progress.json` beside `status.json` (at most once a second, plus a final write) and `check_background_job` returns `progress` while the job runs. Multi-stage commands follow one stage at a time: `npm run check:all` (`run_ci.py` prefixes each stage's lines; the biggest running stage is shown, then the next) and `npm run test:affected` (the node lane, then pytest). Nothing changes for other commands. Kill switch `JENNY_ENABLE_TEST_PROGRESS=0`. Owners: [`test_progress.py`](../sidecar/ai/tools/builtins/test_progress.py) with its runners, grid and manifest modules, [`test_progress_stages.py`](../sidecar/ai/tools/builtins/test_progress_stages.py) and [`shell_test_progress.py`](../sidecar/ai/tools/builtins/shell_test_progress.py).
- **Long-running foreground command controls & concurrent builtin dispatch (2026-12-16, row 259):** foreground `run_command`, `run_temp_script`, and `python_execute` calls that stay active past 4 s promote into Background Tasks (Runs tab) with live output and an inline Stop button on the chat tool row (kill switch `JENNY_ENABLE_FOREGROUND_COMMAND_CONTROLS=0`). Stopping a foreground call sends `session.tool_call_cancelled`, aborting only that tool call via MCP `notifications/cancelled` while keeping the enclosing turn alive. The builtin MCP server dispatches `tools/call` on a bounded thread pool with `ContextVar`-isolated per-call cancellation ([`cancellation.py`](../sidecar/ai/tools/builtins/cancellation.py)) and output-chunk ([`output_chunk_slot.py`](../sidecar/ai/tools/builtins/output_chunk_slot.py)) slots.
- **Workspace scope of arguments (2026-10-26, hardening H1):** an ALLOWED verdict becomes NEEDS_APPROVAL when an argument names a path outside the request's workspace root: `..`, absolute, drive or UNC paths, a relative name that resolves out through a junction or symlink, `%VAR%` (cmd.exe) or `$VAR`/`~` (sh, PowerShell) used as a path, and PowerShell provider drives (`Env:`, `HKLM:`). Redirect targets, `--opt=value` and `-Param:value` are checked; cmd.exe carets are dropped first; the pattern operand of grep/rg/sed/awk/findstr is not a path. UNC names are never resolved. Without a bound root every path-like argument asks. Owner: [`shell_path_scope.py`](../sidecar/ai/tools/builtins/shell_path_scope.py), called from `classify_run_command_for_approval`. A saved AUTO rule or a one-send auto-run grant still runs a NEEDS_APPROVAL command, as before.
- **A killed command (2026-12-28):** exit code 137 (or `-9`) means the process was killed. The result then says it most likely ran out of memory and that the same command will probably end the same way, on the host, in the desktop sandbox and in hosted execution. A hosted command that did not succeed also says how it ended: its exit code, its time limit or its output limit.
- **Source:** [`sidecar/ai/tools/builtins/shell.py`](../sidecar/ai/tools/builtins/shell.py); shared owner at [`owned_process.py`](../sidecar/ai/tools/builtins/owned_process.py) with Win32 containment in [`sidecar/runtime/process_job.py`](../sidecar/runtime/process_job.py) — re-exported through [`owned_process_windows.py`](../sidecar/ai/tools/builtins/owned_process_windows.py), which stays this transport's single import site — and the child-side bootstrap in [`_owned_process_bootstrap.py`](../sidecar/_owned_process_bootstrap.py); classifier at [`shell_security.py`](../sidecar/ai/tools/builtins/shell_security.py), its read-only git rules (refusing `git log` patches, `git diff --no-index`, unchecked `git show` blobs/patches, and `git cat-file` content dumps in read-only shell classification) in [`shell_git_security.py`](../sidecar/ai/tools/builtins/shell_git_security.py), sensitive path checks in [`shell_path_sensitive.py`](../sidecar/ai/tools/builtins/shell_path_sensitive.py), its tokenization helpers (quote stripping, argv and PowerShell splitting, redirect and interpreter-payload detection) in [`shell_security_tokens.py`](../sidecar/ai/tools/builtins/shell_security_tokens.py), with platform separator grammar in [`shell_command_split.py`](../sidecar/ai/tools/builtins/shell_command_split.py).
- **Windows spawn path:** each owned process is launched by first spawning a small bootstrap child into the Job Object and only then releasing the real target argv to it over stdin, so a target can never start outside its containment. That bootstrap child is re-entered as a fresh interpreter on every spawn, so it is deliberately kept stdlib-only in [`sidecar/_owned_process_bootstrap.py`](../sidecar/_owned_process_bootstrap.py) rather than living under `builtins/` — importing the tool package there charged every git subprocess a full tool-runtime import and silently starved the sub-second git budgets in `repo_delta` and `workspace_manifest`. Gated by `tests/sidecar/test_owned_process_bootstrap_import_cost.py`. The Job Object wrapper itself was moved to the dependency-free `sidecar/runtime/process_job.py` leaf when image-gen provisioning needed the same containment for its `pip`/`venv`/download trees — a second ctypes copy would have been a third implementation in this repo, and handle widths and assignment-failure handling are exactly where duplicates drift into correctness bugs. That leaf is now the repo's ONLY Job Object (2026-07-31): `sidecar/runtime/subprocess_manager.py` had kept a private `_WindowsJobObject` with UNPINNED `restype`s - the exact defect `process_job.py` exists to prevent, since an unpinned `restype` defaults to C `int` and truncates a 64-bit `HANDLE` into a job that reports success and contains nothing. That copy is deleted; the manager and the codex-CLI engine transport (and, until row 224 C8c deleted it, the sidecar's LSP transport) take `WindowsJobObject` from `process_job.py` now.
- **Native launcher (row 125):** when `jenny-launch.exe` sits beside the packaged `sidecar.exe` (or in `build/sidecar/` from source) and answers `--version` with `jenny-launch protocol 1`, that Rust program is the bootstrap child instead of a fresh interpreter. It reads the same framed request, quotes the command line the way CPython's `subprocess` does, gives the target only its three standard handles and exits with the target's code. The packaged one-file sidecar took about 0.65 s to start as the child; the launcher takes a few milliseconds. The Python child stays the reference and the fallback, and `JENNY_ENABLE_NATIVE_LAUNCHER=0` forces it. The choice is made in [`owned_process_native.py`](../sidecar/ai/tools/builtins/owned_process_native.py); `tests/sidecar/test_native_launcher_parity.py` compares the two children on the same requests.
- **Held output pipe (2026-10-12, gate finding F1):** when a process outside the owned tree keeps the write end of the command's stdout or stderr open (an escaped detached child, or any process the command handed its handle to), the drain still ends within its grace (about one second per held stream) after the tree exits or is stopped: on Windows the blocked pipe reads are cancelled before the pipes close (`owned_process_drain.py`), so timeout, abort and Stop return promptly. The result keeps the output captured so far and reports `drain_incomplete`; output the holder writes later is not captured.

### `run_temp_script`

Run multi-line platform shell content through the same approval, classifier, cancellation, output bounds, and owned-process containment as `run_command`, without creating repository scratch files.

- **Approval / side effects:** required; side-effecting.
- **Runtime:** writes an exclusive `.cmd` (Windows) or `.sh` (POSIX) in an OS temporary directory outside the repository, invokes it with `cmd.exe` or `/bin/sh`, and removes the directory in `finally`.
- **Privacy:** the temporary path is never returned. Cleanup failure emits bounded warning metadata without changing the completed process result.
- **Scratch output:** the description asks the model to write scratch files (commit messages, path lists) to the OS temp directory, not into the project (2026-11-01).
- **Parameters:** `script` (required), workspace-contained `cwd`, `timeout_seconds`, `expected_exit_codes`, optional `language` (`python`, `powershell`, `cmd`, `sh`, …). Background mode is intentionally unsupported. Since 2026-10-25 a call whose `language` is Python sits under the same Python approval gate as `python_execute` (`runs_python` in [`tool_execution_admission.py`](../sidecar/ai/routing/tool_execution_admission.py)): an `auto` policy rule on `run_temp_script` does not bypass it, while in **Auto** with a bound project folder (`cwd` omitted or resolving inside that root, `strict_auto_run` off, non-`paranoid` safety mode) it runs without a card via `auto_runs_without_card` in [`auto_approval_scope.py`](../sidecar/ai/routing/auto_approval_scope.py), and **Full auto** approves cards other than `exit_plan_mode` and `computer`; the non-interactive `chat.send` route denies any call that would need a prompt instead of pre-granting it.
- **Interpreter evidence:** JSON output and metadata report effective `language`, resolved `interpreter`, nullable `interpreter_version`, and `interpreter_version_probe`. The existing `shell` remains the outer wrapper. Successful version evidence is cached in a bounded 128-entry cache by interpreter invocation path, language and file identity/mtime. A cache miss runs a fixed version probe through the owned-process service after execution, with a two-second limit and at most 256 reported characters. It never runs the user script or a PowerShell profile. An unavailable or safely timed-out probe does not change the script exit result. `cmd`/`sh` report version unavailable with reason `unsupported`; an OS version is not presented as an interpreter version. Probe cleanup evidence is reported separately, and call-level cleanup remains authoritative.
- **Unicode:** PowerShell scripts use UTF-8 with a BOM so Windows PowerShell 5.1 preserves non-ASCII literals.
- **Language sniff:** when `language` is omitted the script would run as `cmd`/`sh`, so a body that obviously is Python (`import`/`from`/`def`/`print(` lines), JavaScript (`const|let|var … =`, `console.log(`, `require(`), or PowerShell (`$var =`, `Write-Host`/`Write-Output`) is refused with `CMP_TOOL_COERCED_ARGS_REJECTED` and told which `language` to pass (a real shell script that trips the sniff passes `language: cmd` or `sh` explicitly). An explicit `language` always wins; nothing is written or executed on refusal. The shell classifier's blocked-pattern guard runs only on bodies that a shell executes (`cmd`, `sh`, `powershell`, or no `language`); a Python or JavaScript body is not refused for a string such as `print(reboot)` (2026-10-19).
- **Gated by:** `tools_shell_enabled` and the Bash composer preference.
- **Source:** [`sidecar/ai/tools/builtins/temp_script.py`](../sidecar/ai/tools/builtins/temp_script.py).

### `check_background_job`

`job_id` must be the exact 12-character lowercase hexadecimal identifier returned
by `run_command`; whitespace-padded, malformed, or oversized values are refused.
Status files use bounded schema version 1. Missing-version status from older
releases remains readable through the strict legacy codec; malformed, future,
duplicate-field, oversized, or identity-mismatched payloads fail closed with a
bounded reason code and never echo untrusted status content.

Check status and output of a background shell job.

- **Approval:** none (read-only).
- **Side-effecting:** no.
- **Workspace required:** yes.
- **Gated by:** `tools_shell_enabled`.
- **Parameters:** `job_id` (returned by `run_command` with `run_in_background: true`), `wait_ms` (optional, 0-600000, default 0).
- **Waiting (2026-11-01):** with `wait_ms` the call blocks until the job leaves `running` or the wait runs out, polling its status every half second and returning the moment it settles; a turn's Stop (the builtin server's abort event) ends the wait. The transport deadline grows to `wait_ms` + 5 s so it never cuts the wait off. Use it instead of sleeping with another command, and only when nothing else can proceed without the result; the started message and the `run_in_background` description say so.
- **A person's message ends the wait (2026-11-17, row 180):** when the person sends a message the live turn can take (agent steering), the sidecar's MCP client sends the builtin server the id-less `notifications/jenny_wake {requestId}` for the in-flight call; the server sets a per-call wake event beside the abort event (`cancellation.py`, `builtin_server_io.py`). A `wait_ms` wait, and the sleep-only `run_command` wait above, then return at once without stopping the job: the status stays `running` and carries `interrupted_by_user_message: true` and the message "The person sent a message. Job <id> is still running; you will be told when it finishes." A job that settles first wins over the wake. Plan: AGENT_STEERING_2026-11-17.md.
- **Notices instead of polling (2026-11-01, row 71):** a job that finishes while its chat's turn is still working is announced before the model's next step: the background-job tracker sees the settle, `services/backend/background-job-mid-turn.js` pushes `session.job_settled` to the live turn, the tool loop appends one harness note (job id, command, state, exit code; never output) and acknowledges with `session.job_notice_consumed`, which marks the job read so no wake follows. An unacknowledged push changes nothing: the job stays unread and the post-turn wake delivers it. A settled status this turn already read through `check_background_job`/`stop_background_job` is acknowledged without a note. Flag `background_job_notices` (`JENNY_ENABLE_BACKGROUND_JOB_NOTICES=0`). The prompt's Tool Use Discipline gains a keep-working line when `run_command` offers `run_in_background`.
- **Receipt and distilled output (2026-12-11, row 236):** each acknowledged notice also leaves one saved receipt row in the chat (job id, state, exit code and command, never output), so a reopened chat shows which jobs the model was told about mid-turn. A settled job's captured output is distilled before it is saved, with its command (`shell_harness.distill_background_output`, `point_markers_at_capture`), and stale job folders are swept at the next start (`sweep_stale_job_dirs`).
- **Job-ID contract (2026-07-10, WIDE-011):** `job_id` must be exactly 12 lowercase hex characters (the format `run_command` mints); anything else is refused before any path is assembled, closing traversal/absolute/UNC/separator escapes. The job directory is revalidated against symlink/reparse redirection (a redirected directory reads as `not_found`), `status.json` reads are capped at 256 KiB, and a non-object or malformed status body is a typed "corrupt" result rather than a crash.
- **Live output tail (row 138, 2026-11-12):** while a background job runs, `shell_live_output.py` mirrors the last 16,000 characters of its stdout and stderr, in arrival order and through the same redaction as the terminal status, to `live-output.json` beside `status.json` at most once a second (`{schema_version: 1, job_id, text, truncated, updated_at_ms}`, capped at 96 KiB). Like `progress.json`, it is rewritten with an atomic replace but no fsync (`write_json_atomic(durable=False)`), so a day-long chatty job does not force a disk flush every second. It is for the Background tasks panel only: the model's result shape and `check_background_job` are unchanged, and the file is untrusted data to its reader (`services/main/background-job-output.js`). `JENNY_ENABLE_BACKGROUND_LIVE_OUTPUT=0` turns it off.
- **Lifecycle contract (2026-07-11, WIDE-015/WIDE-041):** initial status-publication failure synchronously terminates and removes the spawned process before returning a typed refusal. Terminal status-publication failure preserves the validated result in a bounded 64-entry in-memory fallback, while an old unowned `running` record is reconciled to `failed` after restart rather than remaining permanently live.
- **Restart handoff (2026-10-11, A20-F2):** a job handed off across a trusted Linux restart keeps reading `running` past the 15-minute pid-reuse window while the owned-process ledger records its exact live process identity and a live owner; the original host still publishes its genuine terminal status. A reused PID or dead owner still reconciles to `failed`; since 2026-10-12 (A20 review) the running `status.json` carries the job's own owned-process ledger receipt (`ledger_entry`, internal and stripped from tool output), only that exact entry can vouch for the job, and its original host (the terminal-status writer) must also be alive, so a later job on a recycled PID never keeps an earlier job's record `running` and a crashed host reconciles to `failed`; a legacy record without the binding reconciles conservatively.
- **Schema liveness (2026-09-15, B3S-4):** when a turn decides whether the background-job status tools stay in its schema, the registry is read per workspace store (`active_job_ids(store_key=...)`, keyed like the ownership contract below), so a job running in another workspace never counts as live here.
- **Poll outcome (2026-10-19):** a poll that read a `running`, `completed` or `failed` record succeeds; the job's own outcome lives in `state`, `exit_code` and `error` (a stopped job reads `state: failed` with `error: background job was cancelled`; a timed-out or non-zero-exit job is likewise `failed`). Only an unreadable, corrupt or rejected status fails the poll, with `CMP_TOOL_EXECUTION_FAILED`, `failure_class: unavailable` and a remediation saying polling again will not help. `schema_version` is a persistence detail and is stripped from the output.
- **Source:** [`sidecar/ai/tools/builtins/shell.py`](../sidecar/ai/tools/builtins/shell.py) and [`shell_background.py`](../sidecar/ai/tools/builtins/shell_background.py).

### `stop_background_job`

Stop a background shell job owned by the current workspace and return its terminal status. The request reaches the same owned-process cancellation event used by timeout and turn cancellation, so descendants are terminated through the existing process-group or Windows Job Object boundary. Repeating the call after terminal settlement safely returns the recorded status without signaling another process.

- **Approval:** required (side-effecting).
- **Side-effecting:** yes.
- **Workspace required:** yes.
- **Gated by:** `tools_shell_enabled` and the Bash composer preference.
- **Parameters:** `job_id` (returned by `run_command` with `run_in_background: true`).
- **Ownership contract:** only an active job registered under the current canonical workspace root may be signaled. A job id from another workspace or a stale unowned `running` record fails closed; terminal jobs are idempotent readback.
- **Source:** [`sidecar/ai/tools/builtins/shell.py`](../sidecar/ai/tools/builtins/shell.py) and [`shell_background.py`](../sidecar/ai/tools/builtins/shell_background.py).

### `monitor` and `check_monitor`

`monitor` starts a bounded workspace shell snippet with the normal execution
approval policy and a timeout (default 180,000 ms; maximum 3,600,000 ms).
Optional include/exclude patterns and deduplication bound event presentation.
`persistent: true` retains a recovery record; restart does not rerun the command.
`check_monitor` reads events after a sequence cursor and may wait up to 30 seconds.
Producer totals, dropped events and display retention remain distinct counters.
The execution owners are `sidecar/ai/routing/tool_execution_tool_handlers.py` and
`sidecar/runtime/monitor_manager.py`; application event projection lives in
`services/backend/monitor-event-service.js`.

### Shell classifier

Every command is parsed by the fail-closed classifier in [`shell_security.py`](../sidecar/ai/tools/builtins/shell_security.py) before execution. Because the whole command string reaches a real shell, the classifier — not an argv split — is what stops a safe-looking leader from smuggling a riskier tail. Compound splitting therefore models the *active platform's* grammar in [`shell_command_split.py`](../sidecar/ai/tools/builtins/shell_command_split.py): `cmd.exe` treats a lone `&` and CR/LF as separators, escapes with caret, and gives single quotes no grouping meaning, while POSIX shells honour both quote styles and escape with backslash. Every segment is classified independently and the most restrictive verdict wins. The classifier rejects:

- Pipe-to-shell patterns (`curl ... | sh`, `wget ... | bash`).
- Encoded payloads (base64, hex, urlencode in suspicious positions).
- Blocked-pattern regex (privilege escalation, system modification, recursion bombs).
- Ambiguous `git` subcommands (`git checkout`, `git fetch`) without explicit approval.
- Launch vectors behind safe names (2026-10-08, A11-F1; tightened JB-155/JB-191): `env <program>`, `git -c` with any key outside the small read-only display allowlist (`color.ui`, `color.diff`, `color.status`, `color.branch`, `color.grep`, `core.quotepath`, `diff.renames`/`algorithm`/`noprefix`, `log.date`/`decorate`/`abbrevcommit`, `status.showuntrackedfiles`/`short`/`branch`, `grep.linenumber`/`patterntype`), and `--output[=file]` on a read-only git verb (`log`, `diff`, `show`) all need approval; `env` alone and `--output` after `--` stay allowed.
- Model calls to `run_command` make simple Git path operands explicit before approval when the path exists inside the bound workspace and the local Git metadata shows no conflicting ref. For example, `git diff -w src/a.py` becomes `git diff -w -- src/a.py`. Historical blame, merge patches from `git log --diff-merges`, and historical line output from `--check` require approval. Foreground read-only calls skip worktree attribution and Git optional locks. Queued workspace changes report their wait in the visible chat and live output. They expire after 120 seconds in the queue.
- Git reads and external diffs (2026-12-10, session review): `git merge-base` and `git worktree list` (with `--porcelain`, `-v`, `--verbose` or `-z`) are read verbs; every other `worktree` verb needs approval. `run_command` keeps `GIT_EXTERNAL_DIFF` empty because it outranks a repository's own `diff.external`, so git stops instead of running a repository program, and a plain `git diff <a> <b>` fails with "external diff died". That failure carries a hint naming `--no-ext-diff` ([`shell_command_hint.py`](../sidecar/ai/tools/builtins/shell_command_hint.py)); the guard (`shell_git_guard.py`) is read by foreground and background commands alike, and a background job loads it on its first spawn so it stays out of the sidecar's boot import graph (2026-12-14); the harness never rewrites the command, because an approval binds the text it showed. On cmd.exe a command that exits 0 with no output and holds a bare `^` after a ref (`abc123^ `, outside double quotes) gets a hint that cmd.exe removed the caret and to write `~1`; `tail`, `head`, `grep`, `wc`, `sed`, `awk`, `cut` or `less` that cmd.exe cannot find get a hint to drop the pipe, since `run_command` already keeps both ends of long output and saves the full text.
- New ordinary General chats can use `read_file`, `write_file`, `edit_file`, `delete_file`, `move_file`, `list_dir`, `glob_files` and `grep_search` in their own scratch folder. Electron creates it on first file use. Older chats without the creation marker stay rootless. Save files requires an empty folder and refuses overwrites. Committed chat deletion removes the chat's scratch folder tree after checking for unsaved scratch files.
- Paths to another PC (2026-12-26, JB-603): on Windows every file, search and Git tool refuses a share or device path from its text, before a lookup that would sign in to that PC (`is_network_path` in [`workspace_path_identity.py`](../sidecar/ai/tools/workspace_path_identity.py)). A project that is itself on a share keeps its own paths. A link inside the project that leads there is refused too, and a command's `cwd` is judged the same way before an approval card (JB-616, JB-617). The Git tools' check for credential files does not follow such a link either (JB-635), and a chain of more links than Windows follows counts as leading there (JB-640). Finding the repository follows no link and no `gitdir:` text there either (JB-661).
- Sensitive-path & dataset hardening (2026-12-17, JB-110/111/112/116/122/125/127/128): [`shell_path_scope.py`](../sidecar/ai/tools/builtins/shell_path_scope.py) (loading [`shell_path_sensitive.py`](../sidecar/ai/tools/builtins/shell_path_sensitive.py) lazily so the sidecar startup import graph stays within budget) raises the directory-scan bound to 100,000 entries (fail-closed on cap), covers `ag`/`diff` recursive directory searches, respects ignore boundaries accurately (`grep -r`, `rg -uu`, `ag -u`/`-U` scan `build`/`dist`/`venv`), escalates `git grep --no-index`/`--untracked` ([`shell_read_extras.py`](../sidecar/ai/tools/builtins/shell_read_extras.py)), decodes POSIX `$'...'` and `{a,b}`/`{a..z}` brace expansions (since JB-589 also inside or after a brace that is only text, and with a step of zero), and escalates exact in-workspace credential filenames (`credentials.json`, `client_secret.json`, `secrets.yml`, `secrets.yaml`). `git_show` refuses anonymous raw blob SHAs/tags and [`git_tool_args.py`](../sidecar/ai/tools/builtins/git_tool_args.py) splits redacted patches on LF only. Dataset readers always open SQLite with `mode=ro` and require ASCII digits in Excel XML style/shared-string indices.
- Classifier import graph (2026-12-19): [`shell_security.py`](../sidecar/ai/tools/builtins/shell_security.py) now loads [`shell_git_security.py`](../sidecar/ai/tools/builtins/shell_git_security.py) on the first git classification instead of at import, keeping `skip_git_global_options` as a lazy re-export for [`shell_path_scope.py`](../sidecar/ai/tools/builtins/shell_path_scope.py). The `git show -- <dir>` sensitive-directory check, the `git grep` short-flag scan and the sensitive-entry scan in [`shell_path_sensitive.py`](../sidecar/ai/tools/builtins/shell_path_sensitive.py) and [`shell_read_extras.py`](../sidecar/ai/tools/builtins/shell_read_extras.py) were split into helpers with unchanged verdicts.

Approval-required even with `tools_shell_enabled` on:

- False-safe interpreters (`python`, `node`, `ruby`, `perl`) — these can shell out arbitrarily.
- Package managers (`pip`, `npm`, `cargo`, `gem`) — these can run install hooks.
- Compilers (`gcc`, `clang`, `rustc`) — long-running, can produce executables.
- Fetchers (`curl`, `wget`, `Invoke-WebRequest`) — outbound network.
- Stream redirectors (`tee`, `patch`) — can write outside expected paths.

### Safety modes

- `normal` — shell runs under the classifier above.
- `strict` — same as normal, plus tighter web-tool blocking (separate from shell).
- `paranoid` — every shell call requires per-call approval, even for previously-approved patterns.

### Security notes

- The classifier is intentionally false-safe: when in doubt, require approval. False positives are preferable to false negatives.
- Output is bounded before response assembly; byte counters report captured and discarded totals, and any persisted overflow uses the guarded workspace store.
- Process ownership is shared across shell and read-only Git calls. Active and queued work are capped, both pipes are drained incrementally, and cleanup owns descendants through `atexit`, timeout, abort, and shutdown.
- On Linux and macOS each command runs under a supervisor process (`sidecar/_owned_process_supervisor.py`), and `resource_cleanup` is `confirmed` only on its report. Linux result metadata shows `containment: posix_subreaper_supervisor`: the kernel hands every orphaned descendant to the supervisor, so the confirmation is exact. macOS, and Linux when that kernel call is refused, shows `posix_lineage_supervisor` with reason `sampled_lineage_best_effort`: descendants are found by sampling the process table and by an inherited environment token, which misses a descendant that is orphaned between two samples and also scrubs its environment. A command killed by signal `n` returns exit code `128 + n`. Windows uses a Job Object as before.
- A `run_command` or `run_temp_script` call that fails before launching anything (for example a `cwd` that fails validation) reports `resource_cleanup` `confirmed` with reason `no_native_process_started`, because every child registers with the call's cleanup observation before it spawns. Its workspace lease is released, so the next tool in the turn is admitted (dogfood HB-014). A call that launched a child keeps that child's own cleanup verdict. Work that outlives the call and is owned elsewhere runs under `detached_from_owned_process_invocation()` and never counts as the call's child: a `workspace_manifest_read` served from a stale cache entry refreshes it in the background and still reports `no_native_process_started` (2026-10-31; before, the pending refresh quarantined the lease and every later workspace tool in the turn was refused `tool_resource_own_cleanup_unconfirmed`).
- Approval-plan fingerprint includes the full command string and `cwd`, so command edits between request and approval re-prompt.
- Change evidence (TR-015, 2026-09-30): a foreground `run_command` or `run_temp_script` whose `cwd` sits in a git repository inside the workspace reports `metadata.workspace_changed` (true or false) from a `git status` diff taken around the call, ignoring `__pycache__`, `.pyc` and test/lint caches. Background jobs, workspaces without git, a live `workspace_change_baseline` (which reports `worktree_observation` instead) and probe errors carry no key. The write-progress streak counts the true case as a save and `verification_gate` as a mutation. `JENNY_ENABLE_SHELL_CHANGE_EVIDENCE=0` disables the probe. B6 (2026-09-30) adds `metadata.source_changed`: true only when content changed on a tracked path or on an untracked path with a source suffix, so `git add`, a commit or a stray output is not a save; the write-progress streak prefers it over `workspace_changed`. A call that leaves new untracked non-source files also reports `metadata.created_untracked_paths` (at most 5 entries; 2+ files under one top-level folder collapse to `folder/ (N files)`) and tells the model in the result: `new_untracked_files` in the JSON result, "New untracked files outside ignored folders: ..." otherwise.
- Restore point (row 34 S5, 2026-10-05): the user-only `scripted_change_review` of `run_command`, `run_temp_script` and `python_execute` names the turn's restore point (`restore_point`: a Jenny checkpoint ref and time, `head` for a clean tree, or `none` with `not_git`/`disabled`/`failed`/`unavailable`), so the Changes view can put script-changed files back one by one. Routing passes it as the private `_jenny_restore_point` argument after approval freezing; the model never sees it. Source: [`scripted_restore_point.py`](../sidecar/ai/tools/builtins/scripted_restore_point.py), [`auto_checkpoint.py`](../sidecar/ai/routing/auto_checkpoint.py).
- Scripted-edit note (2026-10-05 gate F4): the model-facing `scripted_edit_note` names the changed paths and says those edits skip the stale-file check and encoding preservation but can still be undone from Changes, then steers source edits to `edit_file`/`write_file`; it no longer claims scripted edits cannot be undone. Since the 2026-12-15 session review the note says the files changed *while* the command ran, not that the command changed them: the capture diffs git status around the call and cannot tell which process wrote a file, so it warns that another process or session may own the change and must not be reverted or overwritten. Source: [`scripted_change_capture.py`](../sidecar/ai/tools/builtins/scripted_change_capture.py).
- Sensitive files in the change review (row 214 S1, 2026-12-12): a changed file whose name or folder is on the shared sensitive-path list is reported by path only, never read or diffed. The list is one data file, [`sensitive-paths.json`](../services/tools/sensitive-paths.json), read by [`sensitive_paths.py`](../sidecar/ai/tools/sensitive_paths.py) here and by [`sensitive-paths.js`](../services/tools/sensitive-paths.js) for attachments and the sandbox change review. The review uses the broad tier (the core names plus `*credentials*` and `*secret*`) and the credential folders `.ssh`, `.aws`, `.kube`, `.docker` and `.gnupg`; a list that cannot be read treats every name as sensitive.
- Load on first use (2026-12-14): the file tools reach the sensitive-path list and the edit tools' syntax check (row 220) through `filesystem_common` and `edit_hints`, which import them on the first call, not at sidecar start, so the start stays inside its module budget (`tests/sidecar/test_sidecar_server_import_cost.py`). The checks and their results are unchanged.

## Python

A resource-bounded local Python execution surface for data analysis, calculations, and visualization. Off by default and currently Windows-only. It has the app's ordinary filesystem and network access.

### `python_execute`

Execute Python code in a subprocess with resource and process-tree limits.

- **Approval:** required (side-effecting), except in **Auto** when the turn has a bound project folder (`strict_auto_run` off and non-`paranoid` safety mode; see `auto_runs_without_card` in [`sidecar/ai/routing/auto_approval_scope.py`](../sidecar/ai/routing/auto_approval_scope.py)), or in **Full auto**. Setting `JENNY_ENABLE_STRICT_AUTO_RUN=1` (`strict_auto_run`) or `paranoid` safety mode forces an approval card on every call.
- **Side-effecting:** yes.
- **Workspace required:** no.
- **Gated by:** `tools_python_runtime_enabled` (off by default).
- **Platforms:** `win32` only at present.
- **Notes:** Returns text output plus optional inline charts and tables. Open Matplotlib figures are captured at `plt.show()` and at the end of the run, and a figure closed first (`plt.close()`, `plt.close(fig)`, `plt.close("all")`, for example right after `savefig`) is captured as it closes; captures share the per-run image and pixel caps, and a figure shown and then closed is captured once. The runtime ships with a curated package set (NumPy, Pandas, Matplotlib, etc.); arbitrary `pip install` is not exposed.
- **Parameters:** `code` (required).
- **Source:** [`sidecar/ai/tools/builtins/python_runtime/`](../sidecar/ai/tools/builtins/python_runtime/) — the typed failures live in `errors.py` and the embeddable-interpreter pip bootstrap in `pip_bootstrap.py`, split out of `interpreter.py` to keep it under the file-size ceiling and to let the bootstrap raise those errors without importing `interpreter` back. `interpreter` re-exports every name from `errors`, so existing `interpreter.PythonRuntime*Error` references still resolve to the same classes.

### Packaged runtime

- Windows releases use the pinned CPython 3.13.14 x64 embeddable distribution
  and a complete hash-locked `cp313` wheelhouse. First use does not require a
  package-index connection.
- The official embeddable distribution omits `venv` and `ensurepip`. Jenny
  copies the verified interpreter into the user-owned staged runtime and
  extracts pip only from the verified bundled wheel before installing the
  curated package set with `python -m pip --no-index`. Development resolves
  the bundle under `<repo>/vendor`; packaged launches resolve it under the
  Electron resources root. Electron's development `resourcesPath` is not used
  as a packaging signal.
- Copy validation follows the bundled `python.exe` entrypoint rather than the
  packaging host's native virtual-environment layout.
- Readiness records both the top-level package pins and transitive runtime-lock
  fingerprint, then validates imports. A changed lock, stale marker, missing
  package, or interrupted install rebuilds through the existing atomic staging
  path instead of accepting a partially ready environment.
- A package that vanished after the import check is noticed at run time. When
  the exec wrapper died importing it, no code ran and the call runs once more;
  when the code itself reports it missing, the code is not run again (it may
  already have written files): the check is forgotten, the next call repairs
  the runtime, and the result says so (bug hunt 2026-12-14, JB-021).
- Before launch the parent creates a random ticket outside the output folder.
  The wrapper removes it before executing user code. A missing result can trigger
  a startup retry only if that ticket remains intact. Clearing the scratch folder
  or writing to stderr cannot cause a second execution (JB-035, JB-052).
- `python_execute`'s cut stdout and `run_command`'s large output are saved as
  `.jenny/tool-results/<python|run>-s<chat tag>-<16 hex>.txt`, so deleting the chat
  removes them; like every spill, only the newest 100 are kept (JB-038).
- Concurrent first use is serialized per runtime path inside the sidecar before
  taking the existing cross-process bootstrap file lock. This avoids Windows
  sharing races during lock cleanup while preserving cross-process exclusion;
  per-path in-process lock entries are removed after their final waiter exits.
- Release packaging fails before Electron Builder when the interpreter,
  wheelhouse, target tags, manifests, lock fingerprints, or file hashes are
  absent or inconsistent. See
  [`BUILDING.md`](BUILDING.md).
- A source checkout whose configured wheelhouse directory holds neither a
  manifest nor any wheel reports that the wheelhouse is not built and names
  `scripts/build-python-runtime-bundle.py`. Wheels without a manifest still
  fail the integrity check.

### Sandbox model

The Python runtime runs each invocation in a fresh subprocess with hard limits:

- **Windows:** bounded execution in a Job Object: a per-process memory cap (`JOB_OBJECT_LIMIT_PROCESS_MEMORY`), at most 5 processes, and kill-on-close so the tree dies when the job ends. Breakaway is simply never enabled. This is a resource bound, not a CPU, filesystem or network boundary. See [`job_object.py`](../sidecar/ai/tools/builtins/python_runtime/job_object.py).
- **POSIX:** `setsid()` for process-group isolation; `RLIMIT_AS` (memory), `RLIMIT_NOFILE` (file descriptors), `RLIMIT_CPU` (timeout + 5s grace), `RLIMIT_CORE = 0` (no core dumps). The ledger entry settles as confirmed only when the root exited on its own and its process group is empty.
- **Filesystem:** every run has an explicit authority root: the bound workspace root when there is one, otherwise the per-run scratch directory, bound as the root itself (security review item 11, 2026-11-02). The runner refuses a null or missing root with `CMP-TOOL-0002` before launching, so no chat without a project runs Python against a null root; the tool stays offered there (`workspace_required: false`). The working directory is that root; scratch is removed after execution (a cleanup failure is logged, never raised over the run's own error). Matplotlib's font cache persists in `<runtime venv>/.mplconfig` so it is not rebuilt per call. There is no broader filesystem jail — see threat model below.
- **Stdin and exit:** the child gets no stdin. `sys.exit()` in user code returns normally (`None`/0 is success; any other code is exit 1 with a `SystemExit` error; `KeyboardInterrupt` is exit 130), and the result file is always written.
- **Output:** model-visible stdout, stderr, tracebacks and error messages redact absolute paths outside the workspace and the call's own arguments (`error_paths.redact_error_paths`); `http(s)` URLs are left intact. Only `figure_N.png` files inside the run directory that start with the PNG signature become chart attachments.
- **Network:** no isolation. The Python sandbox does not block outbound network calls.
- **Interpreter resolution:** managed runtime lives under `{userData}/python-runtime/venv` (or `~/.companion/python-runtime/venv` if `tools_python_runtime_root` is unconfigured). Base interpreter discovery ([`base_interpreter.py`](../sidecar/ai/tools/builtins/python_runtime/base_interpreter.py)) tries `tools_python_runtime_interpreter`, a trusted `JENNY_PYTHON_RUNTIME` override (restricted to trusted bundled/sidecar roots), `tools_python_runtime_bundled_python` (bundled CPython embeddable on Windows or `python-build-standalone` on Linux), the sidecar's own `sys.executable` (when unfrozen), and `python3`/`python` on `PATH` as a final fallback, validating each candidate by evaluating Python. Managed bundles are copied into the user-owned root; other interpreters create a standard `venv` and install the pinned wheelhouse offline.
- **Environment:** rebuilt from scratch with no inherited parent secrets or env vars (`_child_environment` in [`sandbox.py`](../sidecar/ai/tools/builtins/python_runtime/sandbox.py)): sets `PATH` (managed interpreter directory plus system directories), `TEMP`/`TMP`/`JENNY_OUTPUT_DIR` (the per-run scratch dir), `MPLCONFIGDIR` (runtime-owned `.mplconfig`, else scratch), `VIRTUAL_ENV`, scientific worker thread caps (`OPENBLAS_NUM_THREADS`, `OMP_NUM_THREADS`, `MKL_NUM_THREADS`, `NUMEXPR_NUM_THREADS` = `1`), `SYSTEMROOT`/`WINDIR`/`COMSPEC` on Windows (or `HOME`/`TMPDIR`/`LANG`/`LC_ALL` on POSIX), and `JENNY_WORKSPACE_ROOT` when a workspace is bound.
- **No user site-packages:** the managed interpreter always starts with `-s`, for the
  pip probe and install, import validation and every execution. The embeddable
  runtime's `._pth` ends with `import site`, which would otherwise put the user's own
  `%APPDATA%\Python\...\site-packages` on `sys.path` during bootstrap but not inside
  the scrubbed sandbox, so pip could skip a package that the sandbox then cannot import.
- **Scientific worker pools:** native BLAS/OpenMP worker counts are pinned to
  one so package imports fit predictably inside the configured memory limit.
- **Cancellation:** stopping the turn sets the call's abort event; the sandbox
  kills the child process tree, removes the scratch directory and the tool
  fails with `CMP_TOOL_COMMAND_ABORTED`, the same code `run_command` uses. The
  message says so when cleanup could not be confirmed. A call cancelled before
  launch runs no user code.

### Threat model

The runtime is hardened against accidental memory exhaustion, runaway CPU, and zombie subprocess leaks. It is **not** a security boundary against deliberate adversarial code:

- No filesystem jail. Arbitrary code can read or write outside the workspace within the host's filesystem permissions.
- No network isolation. Code can make outbound HTTP requests, open sockets, etc.
- No syscall filter (no seccomp, no AppContainer).

Treat `python_execute` as "what you would let your local Python REPL do," gated behind explicit approval (or Auto inside a bound project / Full auto when opted in). See [`docs/SECURITY_MODEL.md`](SECURITY_MODEL.md#python-runtime-threat-model) for the full posture.

One mistake guard runs ahead of the card (2026-12-06): a `python_execute`, `run_temp_script`, `run_command`, `monitor` or `terminal_run` call whose text would end Jenny itself (python, pythonw, electron or jenny by image name or wildcard, this process's parent, or Jenny's own PIDs) is refused as *Blocked* (`CMP-TOOL-0007`) in the policy pre-filter, with a reason telling the model to end another program by its own PID. Source: [`self_kill_guard.py`](../sidecar/ai/tools/builtins/self_kill_guard.py). When the sandbox's memory cap is hit, the result's `sandbox_note` now also says how to start a program outside the sandbox and that ending processes frees nothing.

### Security notes

- Whenever an approval card is shown (outside Auto's bound-project scope, or with `strict_auto_run` / `paranoid` safety mode), approval is per-call and the approval-plan fingerprint includes the code argument, so any change between request and approval re-prompts.
- Output is sanitized before returning to the model (secrets, prompt-injection patterns, long inline data URIs).
- Subprocess tree cleanup closes the Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, including on sidecar exit) and terminates the child on Windows, or signals `killpg(..., SIGKILL)` on the `setsid()` process group on POSIX.

## Data files

Read-only SQL over large data files in the project (row 238). The model never reads raw rows: it inspects the schema, writes one `SELECT`, and gets a small result back. Queries run in DuckDB, which streams from disk and spills to a temp directory, so a file can be far larger than memory.

### `dataset_inspect` and `dataset_query`

- **Approval:** none (read-only).
- **Side-effecting:** no. The one write is a result the model asks to save, into `.jenny/scratch/`.
- **Workspace required:** yes. Every source is a file inside the project, checked by real path; a link that leaves the project is refused.
- **Gated by:** `tools_dataset_enabled` (on by default; `JENNY_ENABLE_TOOLS_DATASET=0` forces it off whatever the setting says). It does not depend on `tools_python_runtime_enabled`, but it uses the same managed Python runtime: the first data query on a fresh install or after an upgrade sets that runtime up from the bundled wheels (about 94 MB, up to ten minutes, offline) inside the call, and a runtime that cannot be set up returns `CMP-TOOL-0051`.
- **Platforms:** `win32` only at present. Not offered on hosted or Team hosts.
- **Surface:** the chat's Files switch, and Settings > Tools > Files and documents > Data file queries (greyed out off Windows or without a project folder). The three limits are on the Limits page: One data query (Timeouts), Data query memory cap and Data query disk spill (Rarely needed).
- **File types:** `.csv`, `.tsv`, `.parquet`, `.json`, `.jsonl`, `.ndjson`, Excel (`.xlsx`, `.xlsm`; cached formula values, unencrypted), and SQLite (`.sqlite`, `.sqlite3`, `.db`). Legacy `.xls` binary and encrypted workbooks/databases are refused cleanly.
- **Excel archives (2026-12-28):** a workbook with an entry packed by anything but the two methods Excel writes (stored, deflate) is refused, because only those are read in bounded pieces.
- **Parameters:** `dataset_inspect`: `paths` (required, up to 16; a glob may use `*` and `?` but not `**`), `sample_rows` (0 to 20, default 5), `summarize`, optional `sheet` (Excel worksheet name), optional `table` (SQLite table or view name). `dataset_query`: `sources` (required, up to 16 of `{name, path, sheet?, header?, table?}`), `sql` (required), `max_rows` (1 to 200, default 50), `save_as` (`csv` or `parquet`).
- **Limits:** 256 files per call after glob expansion; up to 50 sheets or tables listed per Excel/SQLite file; the first 100 columns; cells cut at 200 characters; about 12,000 characters of rows inline; a saved result holds at most 1,000,000 rows and 64 MB, and the write is stopped when it passes 64 MB. Settings: `tools_dataset_timeout_seconds` (default 120, 5 to 600), `tools_dataset_max_memory_mb` (default 2048, 512 to 16384), `tools_dataset_max_spill_gb` (default 8, 1 to 64).
- **Source:** [`sidecar/ai/tools/builtins/dataset/`](../sidecar/ai/tools/builtins/dataset/): `tool.py` validates arguments and paths, `launch.py` starts the worker under the `python_execute` process limits, `worker.py` is the DuckDB session, `worker_excel.py` streams OOXML workbooks, `worker_sqlite.py` reads SQLite databases read-only, and `worker_stage.py` stages chunks into DuckDB temp tables.

### Security notes

- The SQL is model-written and runs without an approval card, so the boundary is enforced twice. The sidecar resolves every source through `WorkspaceGuard.resolve_read_path` and `refuse_sensitive_read` (refusing e.g. `.env` and `cookies.sqlite`) and accepts only the listed file types. The worker then allow-lists only the native DuckDB source files, stages any Excel or SQLite sources into DuckDB temp tables and closes their file handles, creates one view per native source, turns external access off, sets the statement timeout and locks the configuration, in that order.
- Excel (`.xlsx`/`.xlsm`) parsing runs on Python's stdlib `zipfile` + Expat with `DOCTYPE`/entity handlers that refuse XXE and entity expansion, zip entry and decompressed byte caps, path-traversal checks on workbook relationships, and no VBA macro execution. SQLite (`.sqlite`/`.sqlite3`/`.db`) opens strictly read-only (`mode=ro`, refusing linked sidecars). An idle WAL database without a shared index opens in place when the WAL is empty or the worker verifies that the final committed page images and database size already match the main file. Other databases with WAL frames and a missing or read-only shared index use a size-limited private copy of the database and WAL, rejecting changes detected during copying. SQLite rebuilds shared state there. All connections run with `PRAGMA query_only = ON` and an explicit `set_authorizer` allowlist allowing only reads and column metadata pragmas.
- The worker accepts the SQL only when DuckDB parses it as exactly one statement of type `SELECT`. `COPY`, `ATTACH`, `INSTALL`, `LOAD`, `SET`, `PRAGMA`, `EXPORT` and multi-statement text are refused before anything runs.
- Just before it opens the files, the worker checks again that each source is still a plain file under the project root, because the runtime can take minutes to set up on first use.
- Extension install and autoload are off, so nothing is downloaded — Excel and SQLite require no extra binary extensions or wheelhouse bloat. The worker runs in its own process under a Job Object memory cap, with the sidecar's deadline and cancellation.
- A `SELECT` can see the real paths of its own sources (through DuckDB's catalog); it cannot read any other file.
- Error codes: `CMP-TOOL-0051` (runtime not ready), `CMP-TOOL-0052` (refused), `CMP-TOOL-0053` (query failed).

## Git

Four read-only views into a git repository inside the workspace root. None of the tools mutate the repo — there is intentionally no `git_commit`, `git_push`, or `git_checkout` in Jenny's built-in surface. Mutating git operations go through the [shell tool](#shell) under approval.

All git tools require `tools_workspace_root` to be set and operate within that root or a workspace-relative `cwd`.

Every invocation neutralizes repository-configured commands before the verb runs (2026-09-15): `run_owned_git_process` reads the configured keys once and passes command-scoped `-c` overrides that disable `core.fsmonitor`, hooks, external diff and textconv drivers, clean/smudge/process filters, credential helpers, `core.sshCommand`, `core.askPass`, and signature display. Git configuration discovery fails closed when its result is unsuccessful or incomplete, and `git_log`/`git_show` explicitly disable signature display, so a cloned repository's `.git/config` cannot make a read-only view execute a program. Since 2026-10-19 the work tree is pinned to the validated checkout (`--work-tree=<repo root>`), so a repository `core.worktree` cannot redirect a read to files outside the workspace; `core.quotePath=false` prints non-ASCII paths literally; discovered config keys are reused for 30 seconds per repository, keyed by the stat of every config file a repository edit could touch (never when the list names an `include`/`includeIf`), so one tool call does not pay a `git config --list` per command. The status read behind the workspace facts (`workspace_manifest.py`) goes through the same list since 2026-12-25, and reads as unknown when the list fails; `git_diff` passes `path` as `:(literal)<path>` and terminates the ref with `--`; `git_show` passes `--end-of-options` before the ref (Git 2.24+) and fails closed when checking anonymous blob refs (`cat-file -t`). A patch is produced once and the shortstat summary runs only when the patch exceeds the 32,000-character cap; a cut patch returns its head plus a "Patch truncated" note with the stats. `git_log.max_count` is 1-100 (default 20).

### `git_status`

Show the working tree status.

- **Approval:** none (read-only).
- **Side-effecting:** no.
- **Workspace required:** yes.
- **Notes:** runs with `--ignore-submodules=dirty` (2026-10-26, hardening H16): a submodule's commit change is still listed, but its worktree is never examined, so a clean filter defined only in the submodule's own config never runs. A submodule whose only change is uncommitted work inside it is not listed.
- **Parameters:** `cwd` (optional workspace-relative repo path).
- **Source:** [`sidecar/ai/tools/builtins/git_ops.py`](../sidecar/ai/tools/builtins/git_ops.py).

### `git_log`

Show recent commit history.

- **Approval:** none (read-only).
- **Side-effecting:** no.
- **Workspace required:** yes.
- **Parameters:** `cwd`, `max_count`.
- **Source:** [`sidecar/ai/tools/builtins/git_ops.py`](../sidecar/ai/tools/builtins/git_ops.py).

### `git_diff`

Show a bounded diff for the working tree or index.

- **Approval:** none (read-only).
- **Side-effecting:** no.
- **Workspace required:** yes.
- **Notes:** `staged: true` shows index diffs; `ref` diffs against an arbitrary ref; `path` filters to a file or directory. Like `git_status`, it passes `--ignore-submodules=dirty`, so no submodule worktree (and no submodule-configured filter) is examined. Row 214 S7: explicit `path` targeting a credential file or folder is refused (`CMP-TOOL-0039`, `sensitive_path`), unfiltered patches replace sensitive file blocks with `[diff omitted: credentials or key file (sensitive_path)]`, and untracked-file hints omit sensitive names (unless `JENNY_ENABLE_SENSITIVE_PATH_GUARD=0`).
- **Parameters:** `cwd`, `staged`, `ref`, `path`.
- **Source:** [`sidecar/ai/tools/builtins/git_ops.py`](../sidecar/ai/tools/builtins/git_ops.py).

### `git_show`

Show a bounded patch view for a commit, or a file as it was at `ref` when `path` is given.

- **Approval:** none (read-only).
- **Side-effecting:** no.
- **Workspace required:** yes.
- **Parameters:** `cwd`, `ref` (defaults to `HEAD`), `path`, and with `path` the `read_file`-style `offset` (0-based line) and `limit` (lines). Without `path`, an `offset` is refused and a `limit` is ignored (row 248).
- **Long files (2026-12-10, session review):** a file over 14,000 characters, or any call with `offset`/`limit`, comes back as whole lines under a `path: <path> at <ref>` / `returned: lines a-b of N` header, with a closing note naming the `offset` to continue from; a file that fits is returned unchanged. Before this the router cut the middle out at 16,000 characters with no way to page, and the model dumped the file through the shell.
- **Sensitive files (row 214 S7):** `path` targeting a credential file is refused (`CMP-TOOL-0039`, `sensitive_path`), and commit patches omit sensitive file hunks with `[diff omitted: credentials or key file (sensitive_path)]` (unless `JENNY_ENABLE_SENSITIVE_PATH_GUARD=0`).
- **Source:** [`sidecar/ai/tools/builtins/git_ops.py`](../sidecar/ai/tools/builtins/git_ops.py).

### `report_findings`

Report code-review findings so the user sees them as an inline list under the tool row, most serious first (severity, area, title and `file:line`; opened: the problem, why it matters, the fix, a short code excerpt, and Fix / Show in diff / Evidence). The model calls it once per review after reading the changed code; only real bugs, security issues, data loss and broken behaviour, not style.

- **Approval:** none (read-only).
- **Side-effecting:** no. It reads at most a few lines of each named workspace file for the excerpt and runs no git process, so it has no `git_repo` precondition and works outside a repository.
- **Workspace required:** yes. Always on (no config flag). Available in the desktop command sandbox and the hosted allowlist wherever `read_file` is; network class `none` in lockdown.
- **Parameters:** `findings` (required, 1-30 objects of `severity`, `title`, optional `body`, `area`, `fix`, `file`, `line`, `end_line`, and the evidence fields), optional `summary` and `scope`.
- **Normalisation:** lenient for local models; one bad entry never fails the call. Severity aliases map to `high` (`critical`, `blocker`, `p0`, `p1`, `error`, `major`), `medium` (`moderate`, `p2`, `warning`, `warn`, and anything unknown) and `low` (`minor`, `p3`, `nit`, `info`, `suggestion`). `area` is one of `ui`, `backend`, `data`, `security`, `tests`, `docs` (common other words map to one; anything else is left empty) and `fix` is one line of at most 240 characters. Titles are whitespace-collapsed and capped at 160 characters (an empty title drops the entry), bodies at 2,000. `file` accepts `\`, a leading `./`, an absolute path inside the workspace (made workspace-relative) and a trailing `:N` or `:N:M` (used as `line` when `line` is absent); a path that escapes the workspace, including through a symlink or junction, keeps the finding with no location. `end_line` is clamped to `line`..`line + 50`. Entries past 30 are dropped and counted in `dropped`.
- **Output:** JSON `{"kind": "review_findings", "version": 1, scope, summary, counts: {high, medium, low}, findings: [{index, classification, evidence, severity, area, title, body, fix, file, line, end_line, excerpt}], dropped, note}` sorted high, medium, low (stable), with metadata `result_kind: "review_findings"` and `finding_count`. `excerpt` is `{start, lines}` with up to 5 lines around `line` (each capped at 240 characters), or `null` when the file is missing, not a regular file, over 2 MB, binary (a NUL or mostly control bytes, as `read_file` judges it) or shorter than `line`. The JSON is ASCII-escaped and quotes inside strings are written as `\u0022`, so the router's NFKC, invisible-character and secret filters (which run over the whole text) can neither change the text nor strand a quote and break the JSON (escaped, a zero-width character in a file path also survives the invisible-character filter); the result is checked to still parse after those filters. The whole result stays under 15,000 characters so the router's 16,000-character bound never compacts it: bodies shrink first, then excerpts are dropped from the lowest findings, then the lowest findings are dropped and counted.
- **Failure:** `CMP-TOOL-0048` when `findings` is missing, not a list, or has no entry with a usable title; the message tells the model the expected shape.
- **Source:** [`sidecar/ai/tools/builtins/review_findings.py`](../sidecar/ai/tools/builtins/review_findings.py).

### Security notes

- Subprocess invocations use the same owned process service as shell commands: POSIX process groups or Windows Job Objects contain descendants, stdout/stderr drain concurrently under the aggregate capture budget, timeout/shutdown terminate the tree, and global active/queued quotas prevent unbounded process fan-out. A pathological history cannot force an unbounded parent-side capture.
- Ambiguous git subcommands routed through the shell classifier (e.g., `git checkout` vs. `git fetch`) require approval — see the [shell tool](#shell) for the classifier behavior.

## Web

Two tools for live web access: search and URL fetch. Both are read-only from the model's perspective but make outbound network requests, so they are off by default. Enable in Settings → Tools (the `web` toggle).

The web tools have a strong SSRF (server-side request forgery) defense: URL validation, private and local host/IP rejection, DNS pinning, and redirect revalidation. The fetch path enforces a 1 MB content cap and a 30-requests-per-minute sliding-window rate limiter.

### `web_search`

Search the web and return result titles, addresses and short excerpts. Use it for current facts, documentation or anything not in the workspace, then read a result in full with `fetch_url`.

- **Approval:** none (read-only).
- **Side-effecting:** no.
- **Workspace required:** no.
- **Gated by:** `tools_web_enabled` (off by default).
- **Notes:** Returns sanitized search results. `allowed_domains` and `blocked_domains` filter results. The DuckDuckGo path tries the Instant-Answer API first, then falls back to scraping the `html.duckduckgo.com/html/` and `lite.duckduckgo.com/lite/` endpoints (POST, browser-like headers, one bounded retry on a 202/403/429 challenge honoring `Retry-After`); all fallback result metadata passes an unsafe-URL filter. A bot challenge that blocks every endpoint is reported as a `success=false` "temporarily blocked" result (distinct from a genuine empty result), and the message makes clear the network is still available. Search results are never cached — the 15-minute TTL cache below is `fetch_url`-only, and providers must not add their own. Failures carry an error code (2026-10-19): a missing or oversize query is `CMP-WEB-0008` (not retryable), an unsupported or unconfigured provider is `CMP_TOOL_EXECUTION_FAILED`, and a failed search is `CMP_WEB_FETCH_FAILED`. Every provider request goes through the same pinned-IP reader as `fetch_url` (DNS resolved once at validation; vendor APIs never follow redirects, SearXNG follows them with per-hop revalidation), and the three fixed DuckDuckGo hosts keep their pinned address for 60 seconds. Web tools ignore `HTTP_PROXY`-style environment and system proxies and always connect directly to the validated address. At INFO and above the search logs carry the query's length and the error's type, never the query text (2026-12-07).
- **Parameters:** `query` (required), `allowed_domains`, `blocked_domains`, `timeout_s` (1–30).
- **Source:** [`sidecar/ai/tools/builtins/web.py`](../sidecar/ai/tools/builtins/web.py) (tool entrypoint + provider dispatch); the DuckDuckGo search subsystem (Instant-Answer + HTML/lite scrape and the metadata URL safety filter) lives in the [`web_ddg.py`](../sidecar/ai/tools/builtins/web_ddg.py) sibling (2026-07-04 pure-structural split, byte-identical).

### `fetch_url`

Fetch a web page and return its main text as markdown, or the whole page with `content="full"`.

- **Approval:** none (read-only).
- **Side-effecting:** no.
- **Workspace required:** no.
- **Gated by:** `tools_web_enabled` (off by default).
- **Notes:** Content is sanitized through [`sanitize_tool_output`](../sidecar/ai/tools/sanitization.py). Hidden HTML comments, long inline data URIs, and prompt-injection patterns are filtered. `max_chars` caps the returned content (200–20,000). HTML comes back as markdown of the page's main text (row 185, 2026-12-05): menus, headers, footers, sidebars, cookie banners and hidden nodes are dropped, and headings, links, lists, code and simple tables are kept, with relative links resolved against the final URL. `content` picks the form: `main` (the default) or `full`, the whole page. When no main text is found (the chosen text is short, or a small share of the page, as on an index or a link list) the whole page comes back instead. The result's `extraction` field, `{"returned": "main" | "full", "reason": ...}`, says which came back and why: a selector reason (`landmark`, `scored`, `short`, `low_share`, `link_list`, `no_candidate`, `too_large`), `requested` (the model asked for `full`), `not_html` (a text body) or `converter_error` (the new conversion raised; any exception from either parser falls back, so hostile HTML never fails the fetch: the previous conversion was returned and the error logged). Several posts, answers or results that share a tag and a class (or a tag and no class) widen the main text to their container, and a chosen block that is mostly link text (an index or a category page) returns the whole page, as does a main view whose Markdown comes out under 250 characters (reason `short`). Text inside `template`, `select`, `option`, `datalist`, `textarea` and `button` is never emitted. A link's label and destination are escaped only where a bracket or parenthesis could end them early, so a page cannot forge a link through them. `main` and `full` are separate cache entries. Everything stays in the Python standard library; the conversion is `web_main_content.py` (the selector) and `web_markdown.py` (the emitter, with its text helpers in `web_markdown_text.py`), composed by `convert_html_for_fetch` in [`web_extract.py`](../sidecar/ai/tools/builtins/web_extract.py) (`fetch_main_content` retired 2026-12-10, Row 235 W3.1; always on). Text-like responses are `text/*`, `application/json`, `application/xml`, `application/xhtml+xml` and any `application/` or `text/` subtype with an RFC 6839 `+json`/`+xml` suffix (for example `application/geo+json`); `image/svg+xml` and binary types are refused. A cache hit (15-minute TTL, keyed by the normalized URL) is served before any DNS validation; only validated URLs are ever cached and the cache is cleared when `tools_web_allow_private_addresses` changes. The body is cut to 200,000 characters before the single sanitizer pass, and a cached entry is only clipped to this call's `max_chars`, never re-sanitized. A hostname that does not resolve is a retryable `CMP_WEB_FETCH_FAILED`; a malformed URL stays `CMP_WEB_INVALID_URL`. Deprecated site-local `fec0::/10`, the full `192.0.0.0/24` protocol-assignments block and local-use NAT64 `64:ff9b:1::/48` are blocked like other private ranges.
- **Parameters:** `url` (required), `content` (`main` or `full`), `max_chars`, `offset`, `timeout_s` (1–30).
- **Response handling:** `text/html` and `application/xhtml+xml` both go through the HTML sanitizer (script, style and embedded content dropped) before markdown conversion. On request (`keep_structure_attrs`, used only by the main-content selector) the sanitizer also keeps `class`, `id`, `role`, `hidden`, `aria-hidden` and `itemprop`, each value cut to 200 characters; the default output drops them. The body is decoded with the `Content-Type` charset when Python knows it, otherwise UTF-8 with replacement characters. A response with no `Content-Type` is still accepted: if the first 512 bytes contain a NUL it is refused as binary (`CMP-WEB-0004`, not retryable); if they contain an HTML marker (`<!doctype`, `<html`, `<head`, `<body`, `<script`) it is sanitized as HTML; anything else is returned as plain text.
- **Source:** [`sidecar/ai/tools/builtins/web.py`](../sidecar/ai/tools/builtins/web.py).

### Safety modes

- `normal` — both tools available when enabled.
- `strict` — web tools blocked; the toggle has no effect.
- `paranoid` — web tools blocked AND every other side-effecting tool requires per-call approval.

See [`safety_mode`](../sidecar/ai/config.py) for the active runtime knob.

### Security notes

- Private network ranges (RFC 1918 + link-local + metadata services like `169.254.169.254`) are rejected before any DNS lookup.
- IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`) are always treated as non-public — a classic SSRF-filter bypass shape, and their stdlib classification varies across Python 3.11.x patch versions.
- IPv6 tunnel forms that wrap an IPv4 address — 6to4 (`2002::/16`), Teredo (`2001::/32`), and ISATAP (RFC 5214) — are additionally rejected when the IPv4 they embed is non-public. This is a veto on top of the wrapper's own range classification, not a replacement for it; IPv4-mapped addresses stay rejected outright without inspecting the embedded value. ISATAP carries no reserved prefix — its `0000:5efe` / `0200:5efe` interface identifier can appear under any `/64` — so that arm is a pattern match rather than a decode, and is deliberately gated on the embedded address: a public IPv6 host is only ever rejected if its identifier both matches a marker and trails a non-public IPv4. The NAT64 well-known prefix `64:ff9b::/96` and the CGNAT shared address space `100.64.0.0/10` are rejected by explicit membership; the stdlib does not classify the latter as private. This blocks tailnet and carrier-grade-NAT destinations by default. The classification lives in [`web_url_policy.py`](../sidecar/ai/tools/builtins/web_url_policy.py) (pure decisions; `web_http.py` does the I/O).
- Two opt-ins relax the address-class check, both off by default (2026-11-02, row 103). `tools_web_allow_loopback` opens only `127.0.0.0/8`, `::1` and `localhost`; the search providers (a SearXNG on this machine, including its redirect hops) and the MCP `sse` transport URL and OAuth `token_url` read it, `fetch_url` ignores it. `tools_web_allow_private_addresses` opens every non-public range (RFC 1918, ULA, link-local, CGNAT and loopback) for `fetch_url`, the search providers and the MCP `sse`/`token_url` checks; it implies the loopback opt-in, so a config that already sets it keeps reaching a localhost SearXNG or MCP server. Neither opens a cloud metadata address (`169.254.169.254`, `169.254.170.2`, `100.100.100.200`, `fd00:ec2::254`, also when wrapped in an IPv4-mapped, NAT64, 6to4, Teredo or ISATAP form). Under the private opt-in a hostname is resolved to screen out metadata answers, but the connection stays unpinned as before, so an answer that changes between the check and the connect is not caught there. A hostname that resolves under the loopback opt-in is pinned; the name `localhost` connects unpinned (the OS answers it locally). Neither opt-in relaxes the redirect rules or the no-credentials-in-URL rule. Electron's managed sidecar config sends neither key today; they apply to a sidecar config that sets them.
- DNS resolution is pinned: the resolved IP at validation time is the IP used for the actual request, preventing DNS rebinding (except under the private-address opt-in, above).
- DNS lookups run on a resolver thread because `getaddrinfo` cannot be cancelled; a lookup that outlives its deadline is abandoned to finish on its own. At most 8 lookups are in flight process-wide (a shared semaphore held until the resolver really returns), so a hung DNS server cannot pile up threads; with every slot held, a new lookup times out instead of spawning another thread.
- Redirects revalidate the destination host; redirects into private networks are rejected. A hop whose destination fails the URL safety policy is reported as a settled, non-retryable policy block (the same classification as a rejected first hop), not as a retryable fetch failure, and the error message never echoes the redirect target — it comes from an attacker-controlled `Location` header. Each hop follows fetch's request rules (2026-11-02, row 103): a cross-origin hop (scheme, host or port differs) drops every caller-supplied header (`Authorization`, `Cookie`, `Proxy-Authorization`, API-key headers) and keeps only the module's own User-Agent/Accept headers, and dropped headers stay dropped for later hops; a 303 turns any method but GET/HEAD into a bodyless GET and a 301/302 does the same to a POST (request-body headers such as `Content-Type` go with the body); 307/308 keep the method and body only on the same origin, and any cross-origin hop that would still carry a body or a non-GET/HEAD method is refused as a redirect block. The hop limit is checked before the `Location` host is parsed or resolved, so a caller with `max_redirects=0` (every vendor search provider) never sends a DNS query for the redirect target.
- Cached fetches honor the 15 min / 50 MB per-fetch cache cap.
- An HTTP error surfaces as `CMP-WEB-0004` with the status in the message. Only 408, 425, 429 and 5xx are `retryable` (the MCP client then restarts `jenny_local_tools` and replays the read-only call once); every other 4xx is the site's answer and is reported as-is.
- A search-provider base URL rejected by the URL safety policy returns a generic error payload; the specific reason (bad scheme, embedded credentials, non-public resolved address, DNS failure) is logged as a bounded, host-free WARN so a refused self-hosted instance stays diagnosable without echoing the configured host.
- HTTPS verification (2026-11-14): the pinned connection used by `fetch_url` and the search providers verifies against one shared context, the OS store plus certifi's roots ([`web_tls.py`](../sidecar/ai/tools/builtins/web_tls.py)). Python on Windows never fetches a missing root the way the OS does on demand, so a site whose root was not cached (https://example.com/ on the owner's machine) failed with `CERTIFICATE_VERIFY_FAILED`. Verification and hostname checks stay on. The context is built on the first fetch, not when the sidecar starts.
- DuckDuckGo instant-answer citations and `source_url` metadata classify address literals with the same `_is_public_ip` the fetch path uses, so a citation can never display an address `fetch_url` would refuse. The check is unconditional — `tools_web_allow_private_addresses` and `tools_web_allow_loopback` widen what may be fetched, never what is rendered as a citation.
- See [docs/SECURITY_MODEL.md](SECURITY_MODEL.md#prompt-injection-defense) for the sanitizer details.

### Implementation notes

- 2026-07-17: the unused `read_url_bytes` compatibility helper was removed from
  `sidecar/ai/tools/builtins/web_http.py` (desloppify SC-07). No tool behavior,
  schema, or security-path change — the live fetch path never used it.

## Artifacts

One tool for generating session-scoped artifacts: scratch documents and scripts. They surface in Jenny's artifact panel. Diagrams are not a tool (the `mermaid_generate` tool was removed 2026-11-10): the model puts Mermaid code in a fenced code block tagged `mermaid` in its reply and the chat draws it as a chart; the system prompt says so in one line. Saved chats that hold an old `mermaid_generate` result still open and draw.

### `create_artifact` (alias `CreateArtifact`)

Create a session-scoped scratch document or script under `.jenny/artifacts`.

- **Approval:** none for an inert document (the classifier below: `artifact_kind: document`, Markdown, text, Mermaid, JSON, YAML or CSV, at most 512 KiB), in any mode; required for every `script` artifact and every executable type. An explicit user policy still wins. Owner decision 2026-09-22: approval is for the user's files and commands, not the model's own scratch notes.
- **Side-effecting:** yes.
- **Workspace required:** yes.
- **Notes:** Use this for plans, notes, helper scripts, or anything the user might want to reference later in the session. When the content is HTML (a `.html`/`.htm` file name/extension, or `language: "html"`), the artifact renders as a **live, network-isolated sandboxed in-app preview** — this is the supported way to display HTML/JS to the user in-app (there is no `file://` browsing or local HTTP server in this environment). See **HTML document artifacts** below. **Do not** use [`write_file`](#write_file-alias-write) for new files under `.jenny/artifacts` — that path is owned by the artifact service.
- **Parameters:** `artifact_kind` (`document` or `script`), `title`, `content` required; `file_name`, `language`, `extension` optional.
- **Revising an artifact (2026-11-01):** ordinary file tools refuse `.jenny`, so a model fixing its own artifact passes `replaces` (the display path an earlier call returned, `.jenny/artifacts/<this session>/<file>`, or the bare file name) with either full `content` or `edits` (1-20 exact `{old_string, new_string}` pairs, each matching exactly once, applied in order and all or nothing; CRLF files keep CRLF). `edits` needs `replaces`, never comes with `content`, and works on files up to the 512 KiB editable limit (the result too). The file keeps its name (on a case-insensitive filesystem `replaces` resolves to the file's own spelling): a different `file_name` or `extension` is refused, and another session's folder, a nested path or a missing file fails `CMP_TOOL_INVALID_PATH`. The write is atomic through the guarded store and skips the per-session capacity check (no new file). Each write gets a fresh `artifact_id`; the artifacts panel keeps one card per display path (`artifactDedupKey` in `renderer/features/renderer-artifacts-projection.js`). Source: [`artifact_replace.py`](../sidecar/ai/tools/builtins/artifact_replace.py).
- **Cap:** at most 500 text artifacts per session; the 501st fails with `CMP_TOOL_CAP_EXCEEDED` (2026-10-19).
- **Source:** [`sidecar/ai/tools/builtins/artifacts.py`](../sidecar/ai/tools/builtins/artifacts.py); Electron-side artifact service in [`services/backend/`](../services/backend/).

#### Plan Mode document capability

Plan Mode exposes a narrowed `create_artifact` schema that accepts only inert documents. Since 2026-09-22 the built-in default for an inert document is `auto` in every mode; Plan Mode still converts a built-in default `ask` for an eligible document. The contract is fail-closed:

- `artifact_kind` must be `document` and UTF-8 content must be at most 512 KiB.
- Every supplied classifier must agree. Allowed final extensions are `.md`, `.markdown`, `.txt`, `.mmd`, `.mermaid`, `.json`, `.yaml`, `.yml`, and `.csv`; allowed language hints are Markdown, plain text, Mermaid, JSON, YAML, and CSV aliases.
- HTML, SVG, XML, CSS, JavaScript, TypeScript, Python, shell content, and every `script` artifact remain approval-gated outside Plan Mode and are blocked by the automatic Plan Mode path.
- A revision (`replaces`) is classified by the replaced file's own suffix as one more classifier: it must be present, inert and agree with the others, so revising `page.html` is never inert. An `edits` revision counts only with `replaces`, without `content`, and with well-formed edits whose `new_string` total is at most 512 KiB (Python `plan_artifact_policy.py` and Electron `plan-artifact-policy.js` match).
- Explicit policy `ask` or `deny`, request-level tool disabling, tool preferences, and paranoid safety mode remain authoritative.

The capability uses the existing guarded `.jenny/artifacts/<session-id>/` store. A sidecar-only reserved argument is frozen with an approval plan after validation, stripped at model/replay/MCP ingress, removed before handler dispatch, and never persisted or exposed as model input.

### Artifact storage

Artifacts live under `.jenny/artifacts/<session-id>/` for the duration of the session. They are not part of the workspace's source tree; the workspace boundary check excludes `.jenny/` from filesystem-tool path resolution. The artifact panel UI lets the user copy, save, or delete them. Each sidecar `initialize` starts `workspace_cleanup.start_workspace_cleanup` on one background thread (never two at once), which prunes tool-result entries older than a day without holding up the handshake; artifact session retention stays with Electron.

### Markdown document artifacts

Markdown documents created with `create_artifact` render in Jenny's universal artifact reader when the artifact uses `language: "markdown"` or a `.md` / `.markdown` file name. The same reader is used for reviews, implementation plans, walkthroughs, notes, and reports; these are presentation conventions, not separate artifact schemas.

Recommended tool parameters for reusable documents:

```json
{
  "artifact_kind": "document",
  "language": "markdown",
  "extension": ".md"
}
```

Use consistent Markdown structures for recurring artifact shapes:

- **Code Review:** H1 title, scope table, issues found with severity and file references, fenced code or diff snippets, "What Looks Good", and severity summary.
- **Implementation Plan:** H1 title, short summary, "User Review Required" callout when needed, grouped proposed changes with `[MODIFY]` / `[ADD]` file markers, and verification commands.
- **Walkthrough:** H1 title, goal/context, ordered steps, decision points, expected result, and troubleshooting notes.

Supported portable callouts are Markdown blockquotes whose first line is one of:

```markdown
> [!IMPORTANT]
> Decision or blocker text.

> [!CAUTION]
> High-risk warning text.

> [!WARNING]
> Risk or compatibility warning.

> [!NOTE]
> Useful context.

> [!TIP]
> Optional helpful guidance.
```

### HTML document artifacts

HTML documents created with `create_artifact` render as a **live in-app preview** when the artifact is classified as HTML — a `.html` / `.htm` file name/extension, or `language: "html"`. The preview runs inside a network-isolated sandboxed iframe (`srcdoc`, no external network, no `file://`, no local server), so it is the supported mechanism for showing HTML/JS output to the user in-app. `browser_open` is **not** — it opens a hidden automation session that is never shown to the user, and its `file://` support requires a configured tools workspace root that may be unset.

Recommended tool parameters for a viewable HTML page:

```json
{
  "artifact_kind": "document",
  "language": "html",
  "extension": ".html"
}
```

Gated by `artifact_html_preview` (default-on). When the flag is off the artifact still saves and appears in the panel; only the inline live-preview affordance is withheld.

### Security notes

- `create_artifact` requires approval for scripts and executable types because they are one step from running; inert documents are the model's own scratch notes and run without approval. When a call is approved, the approval-plan fingerprint covers the artifact kind, title, content, target file name, and any trusted Plan Mode capability frozen for that call.
- Fenced `mermaid` blocks (and `.mmd` artifacts) are rendered client-side via Mermaid.js. The renderer sandboxes the SVG output; arbitrary script tags inside the diagram source are stripped.
- Tool outputs are sanitized for prompt-injection patterns before being added to chat history.

## Wikipedia

Two read-only tools for searching and reading a local offline Kiwix Wikipedia `.zim` file served on loopback (`127.0.0.1`) by the Electron-managed `kiwix-serve` process (roadmap row 288). Both are off by default and offered only when `tools_wikipedia_enabled` is true and the local server is ready. Because they belong to their own `wikipedia` family and make no external network calls, they remain available under Force local, offline session lockdown, and Strict safety mode, while staying unavailable on hosted/team hosts and to helpers. A search reads at most 512 KiB of each title it tries, a read 4 MiB (JB-649).

### `wiki_search`

Searches the local Wikipedia copy by trying up to 6 title phrases (longest first, returning at most 2 exact title hits with opening text) ahead of full-text OpenSearch XML results. Returns article titles, canonical paths, excerpts, the ZIM edition (as month and year, also at the start of each source's snippet), and `web:N` citations with `source_type: "wikipedia"`. A per-turn guard in `sidecar/ai/routing/wikipedia_search_limit.py` injects a nudge after 5 searches and refuses further `wiki_search` calls after 12.

### `wiki_read`

Reads an article by title, path returned by `wiki_search`, or `https://<wiki_host>/wiki/...` URL. Follows up to 5 same-book redirects (refusing any other target), slices the HTML at headings before markdown conversion, strips `<a>` tags and style sheets, keeps formula TeX, sanitizes untrusted text, and holds the serialized JSON response under 16,000 characters. Returns the lead and section list by default (stubs omit `sections`); section reads at `offset: 0` prepend a short lead (infobox included), and unknown titles return close matches in the same response.

## Knowledge

Three read-only tools that search and read a set of **user-registered
document folders** ("knowledge roots"). Reads and regex search are
filesystem/grep-backed. Search by meaning is optional: when the user has
turned on Settings > Tools > Knowledge folders > "Search by meaning" and
picked an embedding model, a bounded local catalog (roadmap row 41,
plan) answers `knowledge_search`
queries; without it the tools behave as before. No external vector DB, no
bundled or downloaded model.

| Tool | What it does | Approval |
|---|---|---|
| `knowledge_search` | `pattern`: regex search across the registered folders, reusing `grep_search`'s pure-Python worker (subprocess, files sent in batches since 2026-11-10 with a timeout per answer; summaries are asked once a batch's answers are in) scoped per root, output pinned by `test_knowledge_search_parity.py`; since 2026-10-25 the snippet and distinct-term summary come from the worker too (`MATCH_SUMMARY_OP`), so the model's regex never runs in the sidecar process (`test_knowledge_search_regex_isolation.py`). `query`: what to find in plain words; one query embed (1.5 s deadline) ranks catalog passages, fused with the exact-word matches by reciprocal rank over files (common and short words are dropped from the word match, and lexical hits are ranked by distinct terms matched before count). Pass either or both | Read-only |
| `knowledge_view` | Paginated document read; text streams line windows, pdf/docx/xlsx/pptx/ipynb dispatch to the rich-file inspect adapters | Read-only |
| `knowledge_exec` | Bounded pure-Python `ls` / `tree` / `find` over the corpus | Read-only |

### PDF completeness and source identity

Semantic PDF evidence includes an `extraction` receipt: `parser_id`, parser version,
source SHA-256, content kind, complete/partial/unavailable status, reason, total and
examined page counts, pages without text, and any extraction budget truncation.
This describes extracted text, not OCR or exhaustive answer/index coverage. Mixed
text/image PDFs remain partial. Scan-only PDFs report `needs_ocr`; unreadable PDFs
retain unavailable status. Schema 2 invalidates legacy derived chunks/vectors and
re-extracts admitted roots; schema 3 re-extracts every multi-chunk document once, so
older overlap locators and undisclosed chunk-cap truncation are rebuilt. A
schema-mismatched reader falls back to lexical search.

Natural-language and regex-only search return at most eight scoped `source_statuses` for incomplete
PDFs, including documents with no searchable chunks. These are coverage notices,
not ranked matches or evidence that a document answers the question. Existing
root/path/glob restrictions apply. Regex-only coverage lookup uses the read-only
catalog without invoking embeddings. Binary-skip receipts distinguish no regex match
from native PDF coverage and OCR availability, and direct expansion to `knowledge_view`.
A deleted or changed source is omitted after
current-file hash validation. Search passages/sources carry `source_hash` and,
for PDFs, the extraction receipt. A missing stored hash is not treated as current,
except that a hashless `too_large` receipt stays listed only while the file still
exceeds the 64 MiB container cap. Current-source admission runs before the passage
and notice caps (once per document, at most 32 distinct checks per list), so stale
entries cannot fill them; when that budget runs out the search reports
`semantic_partial`. Notices also cover complete native PDFs whose searchable coverage
is incomplete: `index_truncation` (`max_chunks`, `indexed_through` locator) when the
400-chunk document cap cut the indexed tail, and `index_failure: "embed_failed"` when
embedding failed; the extraction fields stay truthful. Catalog extraction reads each
file once through a root-verified handle and hashes/extracts that same snapshot.
Passage locators include the units of the overlap carried from the previous chunk.
When the catalog cannot be read, a regex-only search still answers but its note says
coverage notices are unavailable, and metadata `semantic_reason` carries the code.
Regex-only (lexical) sources also carry a fresh `source_hash` and their
`locator_kind` (`lines`, `pages` or `paragraphs`); at most 16 per call are hashed
(`MAX_LEXICAL_SOURCE_HASHES`), later ones stay unpinned and the payload sets
`identity_truncated: true`.

Pass `expected_source_hash` from search to `knowledge_view` when expanding a citation.
A mismatch before or during the read returns `source_changed`, no cited sources,
and asks the caller to search again. Every successful view (text, docx, PDF and
other rich formats) includes its current `source_hash`, re-checked after the read.
PDF views also include page-window completeness; a partial window does not establish whole-document
coverage. When the existing inspector recovers OCR text, the view reports
`pdf_text_with_ocr` and `supplemental_ocr` page/engine provenance while retaining
the missing native-text pages and partial status. This adds no OCR engine.
Existing pagination, extraction and evaluation caps remain in force.

`knowledge_view` also takes an optional `locator`: the passage locator search
returned for that path (`L10-12`, `p2`/`p2-3`, `para3`). It is validated before
any read; a kind that does not fit the file (a page locator for a markdown file)
or an impossible range fails without content as `success: false`, error
`CMP-TOOL-0004` (invalid path), with `reason` `invalid_locator`, `invalid_locator_kind`
or `locator_out_of_range`, the echoed `locator`, `expected_locator_kind`,
`status: unavailable`, no `sources`, and a one-line instruction to use the
locator knowledge_search returned. Without explicit `offset`/`limit` a line
locator reads exactly its lines (at most 500); without `pages`/`cursor` a page
locator reads those pages. Explicit arguments win, and the locator is then
range-checked against the extent the read reports (text: total lines, counted to
the end of file when a locator is given; PDF: `page_count`; docx: the
inspector's `paragraph_count`, an upper bound since catalog `para<N>` counts only
non-empty paragraphs; other rich formats: shape check only).

For file/subfolder searches, pass the label-prefixed `path` and omit `root`.
`root` selects a whole registered folder; supplying both remains an error. Scope
validation failures before reading report `effects: none` and a bounded correction
hint. They do not silently reinterpret the requested scope. When knowledge tools
are available, the model receives the path-only correction and a reminder to use
the retrieved source hash when expanding that source. Answer correctness still
requires verification; the general answer-guidance candidate was not promoted.


### Availability

- Sidecar flag `tools_knowledge_enabled` (default **off**) plus registered
  roots in `knowledge_roots`. Both flow from the Electron knowledge registry
  (`services/knowledge-service.js`, `knowledge.json`) through the managed
  sidecar config channel (`knowledge_layer` retired 2026-12-10, Row 235 W3.1;
  always on).
- `workspace_required` is `false` — knowledge roots are independent of the
  tools workspace root.
- Search by meaning: the builtin tools subprocess gets the catalog's path,
  loopback embedder URL, model key, query template and dims on argv (no key:
  the embedder is unauthenticated and loopback-only) and opens the index
  read-only (`sidecar/ai/semantic/reader.py`); the main sidecar owns the
  writer. Off, not built yet, or embedder down ⇒ the query's words (3+
  characters, at most 8) become the regex and the result carries a one-line
  `note`. Passages come back as `passages[{source, path, locator, text}]`,
  filtered by `root`/`path`/`include_glob` like the grep path (`include_glob`
  uses `grep_search`'s anchored matcher, with brace expansion); a hit whose
  file is no longer a regular file is dropped (the catalog purges deleted
  files only at the next rescan). Hosted mode never configures the reader.
- Flag off ⇒ the three descriptors are filtered from the catalog and the
  handlers are never bound; the model cannot see or call them.

### Security surface

- **Root scoping is the hard boundary.** Every access resolves through a
  per-root `WorkspaceGuard`: real-path containment (traversal `../` and
  symlink/junction escapes rejected), symlinked directories never followed
  during iteration.
- Registration-time sensitive-path blocking (`.ssh`/`.aws`/browser profiles
  etc.) happens in the Electron registry; the sidecar re-validates
  containment on every call regardless.
- Untrusted document content is bounded: snippet 280 chars, line render 500
  chars, output 20 KB per call, corpus traversal capped (5000 files/call,
  30 s runtime budget), sources capped at 20.
- Results carry the `web_search`-shaped source refs with 1-based `kb:N` ids:
  `{"id": "kb:1", "path": "<root-label>/relative", "title", "snippet",
  "source_type": "knowledge"}` — ready for the inline-citations chip surface
  (chips require a follow-up to accept path-based refs; the normalizer
  currently keeps only http/https `url` refs).

### Addressing documents

Paths are label-prefixed and relative: `project-x/spec.md` means the file
`spec.md` inside the registered folder whose label is `project-x` (labels
are folder basenames, deduplicated `docs`, `docs-2`, …). With exactly one
registered folder the prefix may be omitted. Absolute paths are accepted
only when they resolve inside a registered root.

### Source pointers

- Implementations: [`sidecar/ai/tools/builtins/knowledge/`](../sidecar/ai/tools/builtins/knowledge/)
  (`roots.py` state + path resolution, `search.py`, `view.py`, `exec_ops.py`).
- Registration: `_add_knowledge_bindings` in
  [`sidecar/ai/tools/registry.py`](../sidecar/ai/tools/registry.py) —
  rich-file adapters are injected there so the knowledge package stays
  within the import-fanout cap.
- Electron registry: [`services/knowledge-service.js`](../services/knowledge-service.js).
- Tests: `tests/sidecar/ai/tools/test_knowledge.py` (scoping, escapes,
  bounds, adapter dispatch), `tests/sidecar/ai/tools/test_registry.py`
  (flag-off parity), `tests/knowledge-service.test.js` (registry).

## Browser

### `browser`

A model-driven browser for local models (row 114, docs/plans/BROWSER_USE_2026-11-08.md). Electron-owned
(`owner: electron`, `tool_family: browser_use`; the older `browser` family name is a retired one and unrelated),
reaching the model through `tool.execute_electron`. Its guidance lives in the manifest description, so turning the
browser on or off never changes a system prompt.

`read` adds a `Media:` line when the page has a video or audio element or is making sound (state, position, whether sound is on). `ad_block` with `enabled` turns ad blocking on or off for the chat and reloads the page; it is on by default, and the page shows when the model turned it off (row 119).

- **Offered only where the chat switched it on, and someone is there.** Wake, scheduled-check and digest turns never
  have it. `tools_browser_use_enabled` (internal, default on,
  `JENNY_ENABLE_TOOLS_BROWSER_USE=0`) registers the tool. The per-chat Browser family (`browser_use`) is the only
  family that is off until a request says `true` (`DEFAULT_OFF_FAMILIES` in `services/tools/tool-surface-families.js`),
  so a request that carries no preference never offers it. Hosted, the CLI and offline-lockdown chats never have it. A chat
  created from the app starts with the last Browser choice the user made (`browserOnInNewChats`, applied once at
  `sessions.create`); forks, child chats, the primary chat, templates and imports are not seeded. While Browser is off in a chat
  where turning it on would help, the leading system context carries one line saying so (`services/backend/browser-off-note.js`, on the
  `chat_tool_notes` block), so the model can tell the user how instead of saying it has no browser.
- **Actions** (all declared side-effecting, so Plan and read-only modes unlist it): `navigate`, `read`, `find`,
  `click`, `type`, `select`, `scroll`, `press`, `screenshot`, `close`. Policy is `auto` for every action; consent is asked inside
  the tool. `close` shuts the page and its private data, is refused while the user holds it, and is for when the user asks.
- **Consent.** The tool's `authorize` is the `session_message` mid-tool approval path (`services/tools/mid-tool-consent.js`).
  The card is once-only and carries a validated `browser_approval` (`kind` navigate, click or submit; `reason` new site,
  risky words or form post; host, label, url). Only `approved` consents (not `approved_auto`). Full auto settles it; ordinary
  Auto mode never does. A decline returns to the tool, which reports it to the model; the call is not ended.
- **Loading.** A page that reloads itself while loading cancels the original load with `ERR_ABORTED` (YouTube does on a first
  visit). If the guard did not cause that and the page's address changed, the step reports where it landed. A load that failed only
  because the address is a file download (downloads are off) is `download_refused`, with a hint to show an image in an http page.
  Otherwise it is `load_failed`.
- **Results.** The model reads the page outline during the turn. `isError` is false for `ok` and for the recoverable
  statuses (`stale_ref`, `element_changed`, `element_obscured`, `not_visible`, `not_editable`, `no_such_option`,
  `not_selectable`, `no_history`, `paused_by_user`, `refused`, `download_refused`). A refusal is recoverable because several refused parts of
  one request must not read as no progress and end the turn before its last part; the cycle detector still catches an
  identical repeat. Every other status, including a decline, is an error so the loop's repeated-error stop still catches a
  model that retries it. `screenshot` returns a preview image for vision-capable models. The image crosses three
  allowlists (`tool-execution-dispatch.js`, `electron-tool-bridge.js`, `_PREVIEW_IMAGE_TOOLS` in the sidecar bridge) and is
  never saved. The chat saves only a one-line step summary; for `find` it keeps the match count and ref ids, never the matched
  page text. Browser steps do not become Artifacts entries.
- **Panel.** The first page opens the Browser panel without taking the keyboard. It takes the column from the Artifacts
  list, which is often just left open, but not from a panel opened for something else, and not after the user closed it
  in that chat. If it took the Artifacts list and the user then closes it, the list comes back.
- **Using the page by hand (row 117).** The panel has Back, Forward, Reload or Stop, an address field that takes addresses only
  (no search), find, zoom, a right-click menu and Close this page. The status line is always there at a fixed height, so the page
  never moves. A person's own navigation never asks; only the hard refusals apply (`services/browser-use/user-controls.js`). Files are
  saved by hand through a Save dialog, one at a time; the model never starts one. PDFs open in the browser's viewer for the
  person, and a `read` says the model cannot read inside it. Sites may write to the clipboard only while the person holds the
  page; every other permission, full screen included, is refused, and the ones a person would notice are stated in the line. Page `alert`, `confirm` and `prompt` are
  suppressed, so a page that relies on `confirm()` sees it declined.
- **Only me (row 285).** A page on this PC that the user opens by hand is theirs alone, unless Jenny already used that port in the
  chat: every step there is `refused`, and so is any way to it from another page. Nothing asks, so Full auto cannot lift it. The
  line under the address says who can use a local page, with **Let Jenny use this page** or **Keep it to me** at its end; More has the same
  choice as an **Only me** switch, also during a step (`browserUse.setPageLock`). Letting Jenny in lasts until the app closes. Locks are kept by port
  (`services/browser-use/page-lock.js`, `browserUseLockedPorts`). It covers this tool, not the port: a command the user approves, or an
  MCP server, can still call it. Cookies know no port, so before a local page Jenny may use loads in the same browser, the sign-ins on
  local pages are removed. A page that shows parts of a locked one loads again before Jenny may use it (`services/browser-use/locked-reach.js`).
- **Who has the page.** The user's clicks and keys count as taking over only while the model is working on the page: during
  a step, or between the steps of a turn that has already used it. At any other time nothing is taken over and the next step simply runs. For 15 seconds after each click or key,
  links can go anywhere except the never-allowed addresses; a page sending itself away later is still blocked and reported. The Take over button always takes the page. Only the
  turn the page was taken from waits for it: a new request hands it back to the model (`browser_use.hand_back`,
  `reason: new_request`).
- **Taking over.** A model cannot wait on its own, so while the user holds the page the step stays open
  (`services/browser-use/user-hold.js`) and the turn survives. While it waits, the state push carries `waiting` and the chat
  shows the status with Hand back above the composer. Handing back returns a fresh read as `handed_back`, and the
  model carries on. Stop ends the wait as `cancelled`, tells the model the step was waiting for the user (the saved result,
  through `waitedOnUser`; the step may have been interrupted part way), and leaves the page with the user. After 30 minutes with no input in
  the page the step returns `paused_by_user`. The hold suspends the turn's idle and transport clocks and is reported as
  `human_wait_ms`, so it does not count as working time. Handing back after the turn has already ended starts nothing;
  the user sends a message.
- **Saved history.** `metadata.step_summary` is the only text of a browser result that is saved or emitted after the
  turn (`output_text`, the canonical `tool_output_summary` and the `chat-stream` `tool_result` content); a result with no
  summary stores `Browser step finished.`
- **Naming a site and Jenny-started servers.** The check for whether the user named a site reads the latest message the user wrote, never a stored row the app injected
  (session mail and handoffs are `context` rows; wake, resume, scheduled-check and digest turns carry `application_turn`).
  A loopback URL on a port served exclusively by a live, OS-identity-verified background job started by the same chat
  (`services/browser-use/owned-server-check.js`) also passes the new-site check without an approval card, without adding
  a permanent chat grant and without relaxing any Refuse-tier rule (reserved ports, private addresses, risky actions or
  redirects to another host or port).
- **Safety.** Refusals that nothing skips, Full auto included: anything but http(s), credentialed URLs, private,
  link-local and metadata addresses, Jenny's own and engine ports, typing into password or payment fields, file inputs,
  starting a download, device permissions and CAPTCHA solving. The list of risky words that triggers a click or send ask is a speed
  bump and not a security boundary. The real boundaries are the refusals and the fact that a chat starts with no saved
  sign-ins (a fresh in-memory profile per chat). A public page cannot make requests to this machine at all; only a
  localhost page the user allowed can. Browser pages never answer a client-certificate request.
- **Known limits.** A DNS-rebinding race can reach a LAN address before the after-the-fact address check withholds the
  result (a pinned local proxy would close it). The screenshot secret mask reaches same-origin frames only. A page parked off screen keeps
  running, muted, until it idles out. Clicks and keys need the app window on screen: with the window minimized or hidden
  those steps report `window_hidden` instead of being sent. While the display is asleep a page can stop taking input:
  a click checks that it arrived and tries once more, and a click or key that never arrives reports `input_not_delivered`. A screenshot of a page
  with password or card fields is refused when the mask cannot be confirmed on screen. On a small context (an auto-compact threshold below about 40k tokens) old outlines
  are stubbed every few steps, which costs prefix-cache reuse.
- **Not in this version.** PDFs and downloads (the next phase), saved sign-ins, multiple tabs, script evaluation and file upload.

### Computer: `computer`

Row 196 (plan `docs/plans/COMPUTER_USE_2026-11-23.md`, interface spec `docs/archive/COMPUTER_USE_UI_SPEC_2026-11-24.md`).
A local model uses the owner's real mouse and keyboard, only in programs the owner allows in each chat. Electron-owned
(`owner: electron`, `tool_family: computer_use`), reaching the model through `tool.execute_electron`. The helper that
takes the pictures and sends the input is `native/jenny-computer/`.

- **Offered only where it can work** ([`computer-use-tool-gate.js`](../services/backend/computer-use-tool-gate.js):
  `computerHidden`, `withComputerEngineGate`, and `computerBlockReason` for the Tools menu's reason line). All must hold:
  `tools_computer_use_enabled` (internal, default on, `JENNY_ENABLE_TOOLS_COMPUTER_USE=0`), Windows, the Settings
  switch "Let chats use the computer" (tool config key `computer`, default on), safety mode normal (the sidecar also unlists it in
  strict and paranoid), the command sandbox off, a local engine, and a model that can see pictures (`VISION_REQUIRED_REASON` in
  `sidecar/ai/tools/assembly.py`). The per-chat family `computer_use` is off until the chat turns it on
  (`DEFAULT_OFF_FAMILIES`); wake turns drop it and a chat started by New session does not inherit it. The body refuses in Plan and
  read-only modes, on a stale call and on an unattended turn. A hosted server reports `disabled` on the bridge.
- **Actions** (all declared side-effecting): `screenshot`, `click`, `drag`, `move`, `scroll`, `type`, `key`, `wait`, `open`, `focus`,
  `windows` (`ACTIONS` in `services/computer-use/result-format.js`). One step per call. A step that changes anything returns a
  picture of the window, at most 1280 px on the long edge. Policy is `auto`; consent is asked inside the tool. A turn has 60 steps
  (`stepBudget`; the sidecar adds the same 60 to the turn's tool limit, `COMPUTER_USE_TURN_STEPS`).
- **Grants** (`grant-gate.js`, `program-rules.js`). Per chat, per program file, held in memory, at most `MAX_GRANTS` (64). A program
  is `never` (refused without a card; every Jenny process, script and installer host, password managers and authenticators,
  remote access programs, anything on a network share, most of a Windows folder), `view_only` (browsers, terminals, code editors
  with a terminal, file transfer programs and other AI agents: Jenny may look, never click or type) or `grantable`. A copied or
  renamed console or system tool is told by the name in its version resource (`program-original-name.js`). No input goes to a
  console window, whatever program runs in it, nor to an Office program while its macro editor is open. A person answers every
  card: the grant, `open`, and the first Open or Save dialog in each program. A program from the opened one's folder that shows a
  window instead of it, and does not carry its name, gets a grant card of its own. The card carries a validated `computer_approval`
  (`kind` grant, open or file_dialog; program name and path; `view_only`), is once-only, and Full auto never answers it
  (`full-auto-gate.js`). The chat's Tools menu lists the grants under "Allowed in this chat" with Revoke; a revoked program is asked for again.
- **The owner stays in charge** (`owner-control.js`, `owner-hold.js`, `turn-watch.js`). Touching the mouse or keyboard pauses the
  turn and holds the step open with the turn's clocks suspended. Resume, from the pill or the chat, answers the step `resumed`;
  the model must take a new picture. Stop, or Ctrl+Alt+Shift+F12, ends the turn and every later step answers at once. After 30
  minutes the rest of the turn answers at once. A Stop is never downgraded to a pause.
- **Frame and pill** (`services/computer-use/turn-overlay.js`, `renderer/computer-pill/`, preload
  `services/main/computer-pill-preload.js`). A 3 px frame and a small pill with the state, Resume and Stop show from the first
  step that has a program window in front until the turn ends. Both are left out of every capture (`setContentProtection`). The pill
  can be dragged and keeps its spot per screen in `computer-use-pill.json` (user data). One chat drives it; only the pill's own page may call it.
- **Results.** `isError` is false for `done` and for the recoverable statuses (`RECOVERABLE_STATUSES`: `resumed`, `refused`,
  `declined`, `paused_by_user`, `busy`, `no_target`, `not_found`, `budget`). `unavailable`, `invalid`, `failed` and `cancelled`
  are errors, so the loop's repeated-error stop still catches a model that retries them. The picture crosses the same three
  allowlists as the browser's and is never saved. Window text is untrusted data.
- **Saved history.** `metadata` is `{ result_kind: 'computer', status, step_summary, refusal_reason?, human_wait_ms? }`.
  `step_summary` is the action, the program's name and the status, never typed text, a chord or a window title.
  `refusal_reason` is a fixed code (`REFUSAL_CODES`), never free text. `savedComputerOutput` keeps only that line.
- **The bridge** `computerUse.*` (`services/main/computer-use-ipc-registration.js`, descriptors in
  `services/ipc-contract/descriptors-addons.js`): `status`, `grants`, `revoke`, `resume`, `stop`, `listPrograms`, `addProgram`
  (main's own `.exe` picker), `renameProgram`, `removeProgram`, and the pushes `onTurnState` and `onStatus`. Trusted-sender
  authorized; answers are `{ ok, ... }` or `{ ok: false, reason }`; none of them starts the service. The lazy holder is
  `services/main/computer-use-composition.js`; it shares the Live tab's helper host, and `services/run-view` never requires
  `services/computer-use`.
- **In the app.** Settings > Tools > Computer has the switch, the fixed Stop key (with a warning when Windows did not give Jenny
  the key) and "Your programs" (Start menu entries are found by themselves; others are kept in `computer-use-programs.json`, at most 100).
  The chat marks a step that did not work with a warn dot and a short reason, counts them under the final answer, and shows
  Resume and Stop under a held step (`renderer/chat/renderer-computer-step-display.js`). The Live tab says when the screen helper is missing.
- **Known limits.** Windows only. A program that runs as administrator is refused. The Stop key cannot be changed. A program
  with no pause keeps running while the model thinks. Password fields are refused. Window titles and pictures are untrusted.
- Sources: [`computer-tool.js`](../services/tools/builtin/computer-tool.js),
  [`services/computer-use/`](../services/computer-use/) (`computer-use-service.js`). Tests: `tests/computer-use-*.test.js`,
  `tests/renderer-computer-*.test.js`.

## Workspace

Three Electron-owned tools let Jenny work with the user's own workspace
surfaces: `workspace_present` asks the user's IDE to show something;
`preview_test` verifies an HTML file actually renders — without showing the
user anything at all; `verify` runs one of the user's own saved Test Runner
configurations and reports the verdict. The first two are read-only; `verify`
executes a command, but only ever one the user authored.

All three are declared in [`services/tools/tool-manifest.json`](../services/tools/tool-manifest.json)
with `owner: "electron"`, reach the model through the managed sidecar's
`electron_tool_bridge`, and require a configured tools workspace root.

### `workspace_present`

Requests that the workspace IDE presents a surface: `view="preview"` renders a
supported file (markdown/mermaid/self-contained HTML), `view="file_map"` opens
the dependency File Map with an optional reveal path, `view="change_diff"`
opens one recorded Jenny change for review, and `view="file"` opens a text file
in the IDE editor, optionally at a 1-based `line` (directories and binary files
are refused; `line` is rejected on other views).

- **Request, not outcome — the outcome follows.** The renderer may coalesce
  the request or hold it behind a non-stealing affordance while the user is
  typing, so the result reports `presentation_state: "deferred"` /
  `render_state: "not_started"` and tells the model not to claim the user sees
  it. The renderer then reports what it did on
  `workspacePresentation.reportOutcome` (`shown`, `shown_by_user`, `prompted`,
  `dismissed`, `superseded`, `rejected`, `dropped`; for previews also
  `loaded`/`failed`/`replaced`/`cancelled` and counts of external
  scripts/stylesheets the self-contained Preview did not load). A chip still
  pending when the user switches chat or workspace, or when the IDE closes,
  reports `dropped`. Main accepts a report only for a
  request id it issued, from the trusted window, records it as a
  `presentation_outcome` late event on the originating tool row, and hands the
  unreported updates to the session's next request as the
  `workspace_presentation` context block. A presentation open always
  re-renders the Preview so the report describes the file as it is now.
- HTML previews in the IDE are self-contained (sandboxed frame, inline-only
  CSP): the result says so, and the outcome note names any external
  script/stylesheet references that did not load.
- Validation order is security-sensitive: workspace root required → tool-root/
  IDE-root realpath match → view → path → real-path containment (symlink and
  junction escapes rejected) → stat/binary/size gates for previews → exactly
  one presentation event.
- Failures are structured, snake_case, and never echo absolute paths.
- Source: [`services/tools/builtin/workspace-present-tool.js`](../services/tools/builtin/workspace-present-tool.js),
  [`services/workspace-presentation-service.js`](../services/workspace-presentation-service.js).
- Flag: `tools_workspace_present_enabled` (internal, default on,
  `JENNY_ENABLE_TOOLS_WORKSPACE_PRESENT=0` to roll back).

### `preview_test`

Loads one workspace `.html`/`.htm` file in a hidden, sandboxed, one-shot
window and reports what happened: render state, error-level console messages,
page errors, and per-event status for up to ten bounded
click/type/hover/focus/press interactions at a chosen viewport preset
(desktop/mobile/tablet). `hover` moves the pointer over the element, `focus`
focuses any focusable element (`selector_not_focusable` otherwise), and `press`
sends one allowlisted key (Enter, Space, Tab, Escape, the four arrow keys; a
literal `" "` or `Spacebar` is accepted as Space) to
the focused element, or to a `selector` it focuses first. Built for
the "I just wrote this HTML artifact — does it actually work?" verification
loop (tool-contract spec Part 7, W8-S4).

Threat model (deliberately narrower than the retired `browser_*` family):

- **Workspace files only, network off.** The window opens with
  `strictWorkspaceOnly`, under which every URL that is not a contained
  workspace `file://` target — external HTTP(S) *and* localhost HTTP — is
  denied at `webRequest`, `will-navigate`, `will-redirect`, and window-open,
  and the top-level URL is re-validated before load.
- **No caller scripts.** Interactions use fixed selector-probe scripts from
  [`services/browser-interaction-utils.js`](../services/browser-interaction-utils.js).
  The eval surface runs only two tool-owned read-only scripts: the optional
  `observe` read-back and the external-resource scan. Caller selectors reach
  them only as `JSON.stringify` data.
- **Evidence, not dispatch.** The content lists every event's outcome
  (`clicked` only means the click was dispatched) and counts only successful
  ones (`applied 1 of 2 event(s)`). `observe` (up to eight CSS selectors) reads
  back match count, visibility and visible text after the events, so a claim
  like "the score advanced" can be checked. Observed text is untrusted page
  content.
- **In-app Preview parity.** preview_test loads the real `file://` page, so
  relative scripts and stylesheets load; the IDE Preview is self-contained and
  does not. When the page references external scripts, stylesheets or media,
  the result says the user's Preview will differ and suggests inlining them.
- **One-shot.** The hidden window is opened, probed, and closed inside a
  single call; no session handle is ever exposed to the model.
- **Untrusted output.** Console and page-error text is page-controlled:
  whitespace-flattened and length-bounded before it enters the transcript,
  and still untrusted content once there.
- **Pixel summary and opt-in screenshot.** Every run reports a coarse render
  summary computed from a thumbnail no wider than 160 px: dominant color,
  distinct colors, a 3x3 grid, and a `blank` / `near-uniform` / `mixed`
  verdict. With `screenshot: true`, native pixels can also reach the active
  vision-capable local model in the same turn. Text-only models receive a
  limitation; no model switching occurs. A screenshot artifact is saved only
  when storage has room: 12 per session, 32 per workspace, at most 2 MiB
  each. At capacity saving is refused while transient model delivery continues.
  No screenshots are automatically deleted. Delivery is distinct from an
  actual completed visual review. Every capture first invalidates the hidden
  window and waits (bounded, best effort) for a freshly presented frame, so the
  pixels reflect the post-event state rather than the last composited frame.
- Source: [`services/tools/builtin/preview-test-tool.js`](../services/tools/builtin/preview-test-tool.js)
  (evidence lines, `observe` and the parity scan in
  [`preview-test-evidence.js`](../services/tools/builtin/preview-test-evidence.js))
  on the [`services/browser-session-service.js`](../services/browser-session-service.js)
  substrate (hidden `BrowserWindow` lifecycle, nonce'd in-memory partition,
  sandboxed webPreferences, URL policy in
  [`services/browser-url-policy.js`](../services/browser-url-policy.js)).
- **Failure classes.** A browser session that cannot start (capacity, a disposed
  service, stale authority) is a `browser_unavailable` failure (`CMP-TOOL-0002`);
  only a Chromium net error or the navigation timeout is reported as the page
  failing to load. A call cancelled before the page loads returns `cancelled` and
  closes the window at once. One interaction that throws is recorded as that
  event's `status: "error"` (path-redacted `error` text) and the probe continues;
  event selectors are capped at 200 characters and typed text at 10,000, checked
  before the window opens. Without `screenshot: true` only the render-summary
  thumbnail is read, so the full PNG encode is skipped.
- Flag: `tools_preview_test_enabled` (internal, default on,
  `JENNY_ENABLE_TOOLS_PREVIEW_TEST=0` to roll back).

### `verify`

Runs one of the user's own saved Workspace IDE Test Runner configurations and
reports the verdict. `action: "list"` returns the saved configurations with each
one's last status and which one is the verification gate; `action: "run"` executes
one by `config_id`; `action: "gate"` runs whichever one the user designated as the
gate. All three return pass/fail counts plus the failing output. Built for the
"I said this works — did I check?" loop: prefer it over `run_command` for running
the project's tests.

- **The model picks a configuration, never a command.** There is no argument
  passthrough and no command composition, so the string that executes is always
  one the user wrote in their own IDE. That bound — not an approval prompt — is
  why the built-in policy default is `auto`, the same argument as `home`. The
  descriptor stays honest (`read_only: false`, `side_effecting: true`, since
  tests write snapshots and coverage), and a user policy rule still overrides
  the default in either direction.
- **The first run after a workspace write asks** (security review item 7,
  2026-11-02). After a write in the same turn, `verify` would run code the model
  just wrote, so the tool loop escalates the untouched built-in default to an
  ask for the first `run`/`gate` after each write
  ([`verify_after_write.py`](../sidecar/ai/routing/verify_after_write.py)). Once
  that run has executed, later runs stay `auto` until the next write; a typed
  file write, a command with `workspace_changed` evidence, or a pending
  write/command earlier in the same batch arms it. `list` never asks. A user
  rule or a stored per-tool policy for `verify`, and a one-send auto-run grant,
  keep their precedence, as for the shell classifier's escalation (H1).
- **The turn always completes.** A refusal the turn should survive — most often
  `CMP-TESTRUNNER-0010` (`ALREADY_RUNNING`, i.e. the user's own run holds the
  single-run lock) or a runner rejection — comes back as a non-error `skipped`
  result telling the model to report the change as unverified. A suite that ran
  and *failed* is likewise not a tool error: it is a reported verdict. Nothing
  here can strand a turn or withhold a final response. A throwing `list` is a
  `list_failed` failure and a throwing `gate` a skipped `gate_threw`; a scoped
  listing without a bound workspace root is `workspace_root_missing`. `list` reads
  the configurations and their last-run statuses from one scope.
- **Bounds live in the service, not the tool.**
  [`services/workspace-test-runner-service.js`](../services/workspace-test-runner-service.js)
  owns the single-run lock, the realpath cwd-inside-root check, the
  default-timeout floor, history, and summary parsing. Output tails are captured
  bounded and token-masked by the runner and are opt-in on the returned record
  (`includeOutput`), so the renderer's own run path is unchanged; the tool
  re-bounds them to 4,000 characters and withholds them entirely on a pass.
- **`action: "gate"` exists for the turn-finalization gate.** It answers "run
  the gate, and what does the user want done on failure?" in one bridge round
  trip, so the designation never has to be threaded through the managed-sidecar
  config. A workspace with no designated gate answers `no_gate_configured`,
  which is a non-error. At most one configuration can hold the designation, and
  that is enforced in `normalizeConfigs` rather than in the UI.
- **Every run this tool starts is attributed.** The service records
  `initiator: 'jenny'` on the history record (absent, not null, on the user's
  own runs, so nothing pre-existing changes shape), and the Test Runner panel
  renders it as `by Jenny · 2m ago` beside the status pill, with a 2px accent
  tick above the run's bar in the history strip. A gate run also carries its
  1-based `attempt` -- a **harness-only argument** the sidecar's finalization
  hook sets and the model-facing schema deliberately omits -- so the panel can
  say `attempt 1 of 2` / `Failed after 2 attempts`. A gate run the user's own
  run pre-empted (`ALREADY_RUNNING`) leaves a terminal `skipped` history record,
  which is the only way the panel can show `Skipped`; the user's own
  double-click still records nothing.
- **The verdict rides the result metadata onto the chat timeline.** `status`,
  `action`, `config_id`, `run_status`, `passed_count`, `failed_count`,
  `duration_ms`, `attempt`, `gate_on_failure` are enough for the tool row's
  meta slot to read `Gate · Failed · 4 of 142 · 21.4s · attempt 2` without a
  second call (`tool-call-utils.js::formatToolResultMeta`).
- Source: [`services/tools/builtin/verify-tool.js`](../services/tools/builtin/verify-tool.js).
- Flag: `tools_verify_enabled` (internal, **default off**,
  `JENNY_ENABLE_TOOLS_VERIFY=1` to register it).

### The Live tab: `run_view_look` and `run_view_restart`

Row 197 (plan `docs/plans/LIVE_RUN_VIEW_2026-11-23.md`). The chat's Live tab runs the project's program
from a run command the owner confirmed there; these two tools let the model check its own change.

- **Offered only where they can work.** Both need `tools_run_view_enabled` (internal, default on,
  `JENNY_ENABLE_TOOLS_RUN_VIEW=0`) and `live_run_view`, Windows (`platforms: ["win32"]`), and a chat
  whose project root has a confirmed run command. Every other turn gets them on its `disabled_tools`
  ([`run-view-tool-gate.js`](../services/backend/run-view-tool-gate.js)). The look is also hidden on a
  remote engine (its picture goes only to a local model); the restart is hidden while commands run
  only in the sandbox. Both are in the `workspace` family, so the per-chat Checks switch governs them
  and a delegate is never granted them. Hosted servers keep the flag off.
- **`run_view_look`** (read-only, `auto`, no arguments): one PNG of the program window's client
  area, taken by the helper with Windows' own capture (never the panel's video), at most 1568 px and
  2,000,000 bytes, checked as untrusted. The text is one line naming the run's generation, the first
  eight digits of the frame signature, and whether the frame changed since the last look; history
  keeps only that line. A model that cannot see is told so by the sidecar.
- **`run_view_restart`** (side-effecting, `auto`, no arguments): stop, build and start with the
  owner's confirmed command only. Unlike `verify`, the first run after a write does not ask: the owner
  chose that for this tool (D5 A, the same rule as restarting at a turn's end, D4 A). It holds the
  turn's clocks while it waits (`TURN_CLOCK_TOOLS` in `services/tools/mid-tool-consent.js`), stops
  the build when the turn is stopped, waits about half a second after the window appears, and on a
  failure returns the end of the build output or the program's last lines (at most 4,000 characters).
  The sidecar waits up to 720 seconds for it.
- **Refused at call time** in Plan and read-only modes, in strict and paranoid safety, on a stale or
  unattended turn, and when the Live tab may not run here; the look also on a remote engine. The
  offline lock classes the look as no network and the restart like `run_command`.
- Sources: [`run-view-look-tool.js`](../services/tools/builtin/run-view-look-tool.js),
  [`run-view-restart-tool.js`](../services/tools/builtin/run-view-restart-tool.js),
  [`run-service.js`](../services/run-view/run-service.js) (`look`, `restartAndWait`).

### Image generation

#### `image_generate`

Generates one PNG from a text prompt using the user's locally installed image
engine and saved model set, then returns it as a session artifact.
The GPU handoff pauses the chat engine for the render and restores it afterwards.
A workspace is required in v1; this side-effecting tool is withheld in Plan Mode.
It returns a structured engine or model set missing failure until the user
installs the engine and saves a model set in the Model Library.
The image size is one `size` argument such as `1024x1024` (default); a legacy
`width` and `height` pair is still accepted when it names a supported size.
Flag: `tools_image_generate_enabled` (default on); kill switch:
`JENNY_ENABLE_TOOLS_IMAGE_GENERATE=0`. Approval defaults to `auto`: the bounded
render writes one artifact and uses only the user's own engine and saved model
set; nothing leaves the machine. User policy rules still override.
The model weights and their licence are the user's own; Jenny ships no weights and no download link.

### The verification gate

Separate from the tool, and separately flagged: when a turn has mutated the
workspace with the typed file tools and the model is about to finish,
[`sidecar/ai/routing/verification_gate.py`](../sidecar/ai/routing/verification_gate.py)
runs the designated gate and hands a failing verdict back so the model fixes it
instead of claiming success. It hooks
`tool_loop_finalize.py::_handle_final_response` immediately before the turn
settles, and reuses `auto_checkpoint.py`'s mutation vocabulary rather than
tracking mutations a second time.

- **The gate can never prevent a turn from completing.** No bridge, no designated
  gate, the user's own run holding the single-run lock, a timeout, an `MCPError`,
  a malformed result, an exhausted retry cap — every one of those degrades to one
  honest sentence appended to the model's own response. A failing gate is never a
  terminal error and never a `StopEvent`. This is the opposite of a CI gate: it
  exists to stop false "done" claims, not to withhold work.
- **Retry capacity is a carve-out, not the model's budget.** The chat loop
  is bounded and a user may lower it, so the gate grants itself at most `GATE_MAX_RETRIES` (1)
  extra iterations through `_ToolLoopRun.grant_gate_iteration()`. A grant that
  goes unused is handed straight back, so the model never inherits the slack. The
  main loop is a `while`, not `for ... in range(...)`, precisely so a mid-run
  grant takes effect.
- **Two caps, two jobs.** `gate_iterations_granted` caps extra iterations (1);
  `gate_attempts` caps how many times the suite may run per turn (2 — the first
  check plus the post-fix re-check). They coincide in the retry flow but not in
  report-only mode, where the grant is always returned.
- **The trigger set is narrower than auto-checkpoint's**: `write_file`,
  `edit_file`, `delete_file`, `move_file` — deliberately not `run_command`, since
  `git status` is not a mutation and firing a suite after every shell call is
  pure latency. A failed mutation does not count, and a turn where the model
  already ran `verify` green does not re-run it.
- **Failing output is distilled, then bounded.** `distill_gate_output` reuses the
  build/test/lint filters behind `run_command` (every error line verbatim, pass
  parades collapsed) with no `OmissionStore` — the model has no call id to
  recover a gate omission through, so the marker is plain prose. It falls back to
  raw output on any miss or exception.
- **On-failure mode is per-workspace and user-authored**: `retry` (default) or
  `report`, stored on the gate configuration itself in
  `services/workspace-test-runner-config.js`. The Test Runner panel's
  persistent gate header (`renderer/features/renderer-ide-test-runner-gate-utils.js`)
  is where both are set: a select naming the gate configuration (or `Off`), the
  latest Jenny-run verdict, and the on-failure select (`Retry once` /
  `Report only`). "Retry once" is the copy for `GATE_MAX_RETRIES = 1`: the
  first check plus one post-fix re-check, so the exhausted state reads
  `Failed after 2 attempts`.
- **The closing note counts attempts honestly.** After a retry that still
  fails: *still did not pass after 2 attempts*. In report-only mode: *did not
  pass after this change; no fix was attempted*.
- Flag: `verification_gate` (internal, **default off**,
  `JENNY_ENABLE_VERIFICATION_GATE=1`). Also requires `tools_verify_enabled`,
  since the gate reaches the runner through the `verify` tool.

### `list_build_targets`

Row 224 slice B6. A read-only Electron-owned tool that lists the build, run and
test targets the session's project declares (npm scripts, Cargo, pyproject,
justfile, CMake presets, VS Code tasks) with the command each one runs. It only
lists: the model runs a target through `run_command` and that tool's own
approval, which is why there is no `run_target`. The plan called it
`list_targets`, but that name is already an action of `session_message`.

- Arguments (all optional): `kind` (`build`, `run`, `test`, `configure`), `query`
  (at most 100 characters, case-insensitive substring of id or label) and
  `limit` (1 to 100, default 50).
- Result (`result_kind: "list_build_targets"`): `targets`, `total`,
  `omitted_count`, `truncated`, `skipped` (sources the helper could not read, at
  most 20) and `note`. Each target carries `id`, `label`, `kind`, `source`,
  `file`, `cwd` (root-relative, `/` separators), `command_line`, `needs_file`
  and, when present, `env_names` and `depends_on`. The whole result stays under
  48 KiB; targets are dropped from the end and counted in `omitted_count`.
- `command_line` is the one string for `run_command`. An argv target's arguments
  are joined with spaces and any argument outside `[A-Za-z0-9_@%+=:,./-]` is
  double-quoted; an argument with a double quote, a backtick, a control
  character or a `$` outside a variable Jenny knows makes `command_line` `null`
  and the target carries `argv` only. `${workspaceFolder}` becomes `.` only when
  `cwd` is `.`; `${file}` and `${fileBasenameNoExtension}` are never filled
  (`needs_file: true`). `${env:NAME}` stays as written, and a target's own `env`
  table is reduced to its variable names: no value reaches the model.
- Discovery is `workspaceToolchain.discoverTargets(root)` in
  [`workspace-toolchain-composition.js`](../services/main/workspace-toolchain-composition.js),
  reached through the `workspaceTargetsService` of the scoped project services
  ([`project-workspace-services.js`](../services/projects/project-workspace-services.js)),
  so it always uses the session's bound project root and never an argument. It
  follows the `project_env` flag (`JENNY_ENABLE_PROJECT_ENV=0`): off, or with no
  helper, the tool fails as disabled. There is no tool flag of its own.
- Policy: read-only (policy `auto`, kept in Plan mode), deferred like the other
  rarely used tools, refused by the hosted and Team host default and absent from
  the Docker command sandbox bridge list. It sits under the Terminal switch of
  the composer, with `run_command`.
- Source: [`services/tools/builtin/list-build-targets-tool.js`](../services/tools/builtin/list-build-targets-tool.js).
  Tests: `tests/list-build-targets-tool.test.js`.

## Code intelligence and worktrees

`lsp` asks the editor's own language servers about one project file: diagnostics,
symbols, definition and references. Locations use zero-based lines and UTF-16 character
offsets. Since row 224 slice C8c (2026-12-08, design
`docs/plans/IDE_SHARED_LSP_HOST_DESIGN_2026-12-08.md`) it is an Electron-owned tool
(`services/tools/builtin/lsp-tool.js`) on the `tool.execute_electron` bridge; the
sidecar's own server manager is gone, so one server per (project, language) serves the
editor and the agent, and the agent gets C, C++ and Rust as well as Python, TypeScript
and JavaScript.

- **Where it is offered.** `tools_lsp_enabled` (Settings > Tools > Code intelligence,
  default on; a saved off is kept) registers it. A turn is offered it only when the
  chat's project root has the owner's "let language tools run" grant and the editor's
  language servers are on (`services/backend/lsp-tool-gate.js` puts `lsp` on the turn's
  `disabled_tools` otherwise), so a worktree chat, whose root has no grant of its own,
  is not offered it. Plan mode keeps it (read-only; the grant is the consent for a
  server to run). The Docker command sandbox and a hosted or team server refuse it at
  the bridge. A sidecar run without Electron has no `lsp` tool.
- **What it reads.** The project root comes from the session's binding, never an
  argument. The file is read through the toolchain helper's checked handle (`fs.read`,
  384 KiB cap). A file the editor holds with unsaved changes answers `editor_unsaved`:
  the agent never reads a buffer it cannot see.
- **Answers** are JSON with a `status`: `ready`, or `needs_trust`, `editor_unsaved`,
  `servers_busy`, `not_checked` (diagnostics did not arrive for this version within
  10 s; never reported as "no problems"), `stale_content` (unreadable, not UTF-8 or too
  large), `degraded` (the server did not answer), `cancelled`, `unavailable`. Each
  not-ready answer carries one fixed sentence in `reason`. `ready` payloads keep the
  shapes the tool has always had (`diagnostics`, `symbols`, `definitions`,
  `references_by_file`, with `total_count` and `truncated`; definition and references
  also count `omitted_external_count` and `malformed_count`). The shapes are built in
  `services/workspace-lsp-agent-shapes.js` and pinned by
  `tests/workspace-lsp-agent-shapes.test.js`.
- **Untrusted server text.** A location outside the project is dropped and counted,
  never shown; messages are one line of at most 200 characters; names, sources and
  codes are bounded; no absolute path or `file:` URI reaches the model; the content is
  capped at 48 KiB. The tool cannot grant the project's language-tools permission.
- **Servers** are found, never downloaded: PATH or the per-language path in Settings >
  Editor > Language servers. The old `tools_lsp_command_typescript` /
  `tools_lsp_command_python` sidecar keys are removed; the desktop app never stored or
  sent them, so there was nothing to carry over.
- Source: `services/tools/builtin/lsp-tool.js`, `services/workspace-lsp-agent.js`
  (`query`), `services/workspace-lsp-agent-shapes.js`,
  `services/backend/lsp-tool-gate.js`. Tests: `tests/lsp-tool.test.js`,
  `tests/workspace-lsp-agent.test.js`, `tests/workspace-lsp-agent-shapes.test.js`,
  `tests/lsp-tool-gate.test.js`.

### `debug_read`

Reads the program the user has paused in the Workspace's Debug tab (row 282, 2026-12-26, design
`DEBUGGER_READ_TOOL_2026-12-26.md`). Read-only, policy `auto`, Electron-owned.

- **Actions.** `status` (is it paused, why, which thread), `stack {limit?}`, and `variables {frame_id? | id?, limit?}`: a
  frame's variables, or what one value holds. Ids are `<stop>.<number>`; one from an earlier stop is refused.
- **It sends the debugger nothing.** Listing variables runs program code in the debuggers Jenny uses (`__repr__` and
  properties in debugpy, an Error's `stack` getter and some Proxy traps in Node), so the debug host keeps what the Debug
  tab itself loaded at this stop and the tool answers from that. What the user has not selected or expanded answers
  `not_loaded`. There is no evaluate, step, continue, launch, set variable or breakpoint action.
- **Where it is offered.** Only while a debug session is alive for exactly the chat's own project root, to a model on this
  PC. Never to a helper, on a turn sent from a paired phone, or on a hosted or team server. Each call checks again and
  answers `no_session`, `other_project` or `not_paused`.
- **Limits.** 100 frames or variables a list, 8 scopes a frame, 500 characters a value and 32 KiB an answer; `truncated`
  with `total`, or `value_truncated`, states each cut.
- **Secrets.** A value whose name reads as a credential shows `[hidden]` and cannot be opened; other text passes the
  app's secret redaction. When a chat moves to a cloud, Team or other-PC model, earlier results are left out of the
  history that model is sent.
- Kill switch: `JENNY_ENABLE_IDE_DEBUG_READ=0`.
- Source: `services/tools/builtin/debug-read-tool.js`, `services/workspace-debug-reader.js`,
  `services/backend/debug-read-tool-gate.js`. Tests: `tests/debug-read-tool.test.js`, `tests/workspace-debug-reader.test.js`.

### Change tracking and worktrees

`workspace_change_baseline` captures an opaque in-memory Git baseline for the
current session/repository; `workspace_change_delta` compares later observable
changes without claiming that every change was made by Jenny. Both are read-only.
`worktree_list` combines live Git-discovered worktrees (main checkout, Jenny-created, and externally created `git worktree add` checkouts) with Jenny registry entries, marking the chat's active checkout without exposing raw absolute paths in model-visible text.
`worktree_create` creates locally inside Jenny's guarded `<repo>-worktrees/` parent without fetching or switching the root;
`worktree_select` switches only **this chat's** active workspace root (by `worktree_id` such as `'main'`, a `wt_*` registry id, or a `git_*` id from `worktree_list`, or by exact local `branch` name) after pure-`fs` Git mutual-backlink verification, rebinding the active sidecar turn cleanly without mutating the global IDE folder;
`worktree_delete` deletes only clean, registry-owned worktrees inside `<repo>-worktrees/`, refusing dirty, external, or ambiguous targets, and a worktree any chat's background command still runs in; if this chat was bound to the deleted worktree, it resets this chat back to the project's primary checkout before removal (rolling back on failure). Those mutations use the
ordinary side-effect policy and `tools_worktree_enabled` gate. Source owners are
`sidecar/ai/tools/builtins/worktree_change_tracking.py`,
`services/worktree-git-link.js`, `services/worktree-selection.js`,
`services/worktree-service.js`, `services/backend/worktree-transition-authority.js`,
`sidecar/ai/routing/worktree_transition.py`, and `services/tools/builtin/worktree-*-tool.js`.

## Runtime

The runtime interaction family contains Electron-owned tools that pause or redirect the current
managed-sidecar turn without performing workspace mutations.

### Research, durable children, and operation status

`delegate` accepts one to three tasks and returns bounded ordered answers. A task
reads only unless it says `mode: write` (row 257 Wave 4; Settings > Chat > Helpers
"Let helpers edit files", flag `subagent_write_helpers`; never in Plan, Propose or a
read-only turn): in a Git project the helper edits its own worktree and the owner
merges, keeps or discards the edits; in any other folder it asks the owner once
before its first edit, and an edit of a file that changed since the helper read it
is refused with `outcome: conflict`. A task may instead name `resume`, the session id of one of this
chat's finished helpers (`resume` in that helper's result), to continue it with its full earlier context (row 257
Wave 3; exact only: the helper's own model and effort, read-only, never one the
owner stopped; Settings > Chat > Helpers "Let Jenny resume helpers"). A task may name `specialist`, one of the approved
specialists the turn lists (row 257 Wave 5; flag `subagent_specialists`): the helper then runs with that specialist's
instructions and only the tools, skills and MCP tools its definition and this chat both allow. It fails rather than
running as an ordinary helper when the specialist is unknown, changed or off. A specialist that keeps notes has the
`memory` tool for its own notes only; it never reads or writes Jenny's memory. A task may say `fork: true` to start
with a redacted copy of this chat up to now (row 257 Wave 6; flag `subagent_context_fork`; not with `resume`, nor with
another provider's model). A helper that only reads, plain or as a built-in specialist, also gets `web_search` and
`fetch_url` when its chat has them (row 286; flag `subagent_web`, Settings > Chat > Helpers "Let helpers use the web"). A
helper that edits files never does, and a specialist of the owner's gets them only by name. A helper is never offered
`delegate`: only a chat starts helpers.
A helper that edits its own worktree, plain or as a built-in specialist, may also use `run_command` there, in the
foreground (row 286; flag `subagent_commands`, Settings > Chat > Helpers "Let helpers run commands"). Git commands that
change something are refused before any card; so is every command while the Docker sandbox is on or the project's dev
container is open.
In-turn research children inherit intersected filesystem/Git/code-intelligence
authority, cancellation and the parent deadline; local execution is sequential,
while active cloud profiles reserve sibling capacity atomically. See
Sub-Agent Runtime Design for limits and settlement.

`operation_status` is an
always-available read-only view of active/interrupted operations and cannot
authorize re-execution. See [Session runtime operations](operations/session-runtime.md).
`session_spawn`, `session_wait` and `session_result` were removed on 2026-12-22 (row 248): `delegate`
does the same job in one call.

Rarely used tools are held back for `tool_search` under `tool_search_mode:
tst-auto` (`RARELY_USED_DEFERRED_TOOL_NAMES` in
[`tool_search.py`](../sidecar/ai/tools/tool_search.py); owner decision 2026-11-10,
row 129; kill switch `JENNY_ENABLE_RARE_TOOL_DEFER=0`): `app_view`,
`automation_list`, `check_monitor`, `connections_list`, `knowledge_exec`,
`list_build_targets`, `lsp`, `monitor`, `session_export`, `terminal_read`, `terminal_run`, `todo_read`,
`workspace_change_baseline`, `workspace_change_delta`, `workspace_manifest_read`,
`workspace_present` and the four `worktree_*` tools. Their names stay in the
prompt's "not loaded" line, and a tool loaded once stays loaded for the chat.
Loading `monitor`, `terminal_run` or `workspace_change_baseline` also loads its
follow-up tool (`check_monitor`, `terminal_read`, `workspace_change_delta`;
`DEFERRED_TOOL_COMPANIONS`).

`automation_list` exposes read-only scheduler definitions under
`tools_automations_enabled`; with `automation_id` it returns that one definition
and its bounded run history (the former `automation_read`, merged 2026-11-10).
Run summaries and reasons are redacted and result file references are not
exposed; an unknown id fails with reason `not_found`. It does not create or
schedule sub-agent work; see Sub-Agent Scheduling.

### `recall_tool_output`

Read an earlier tool call's original output when microcompaction has replaced it
with a context-saving placeholder. Pass the placeholder's `call_id`; the current
turn's result wins over a canonical history row with the same id. Results use the
standard 16,000-character tool-output bound, including JSON result shaping.
Metadata records `recalled_call_id`, `source` (`current_turn` or `history`),
`original_tool` and `effects: none`; recalling an error succeeds with `original_is_error: true`.

This sidecar-owned synthetic tool is read-only, requires no workspace, filesystem
or network access, and defaults to automatic policy admission. It is always
offered without deferred discovery (`compaction_recall_tool` retired 2026-12-10,
Row 235 W3.1). The request runtime indexes
the newest 4,096 canonical tool outputs and drops the index with the request.
Missing ids fail with a conversation-only recall message. The handler lives in
[`tool_recall.py`](../sidecar/ai/routing/tool_recall.py).

### `ask_user`

`ask_user` presents one to four structured questions and blocks the current tool result until the
user answers or declines. It is read-only, available in ordinary and Plan Mode turns, and does not
require a workspace root or configuration flag. Each question carries a stable id, prompt, optional
choices, an optional `header` (a one- or two-word chip name, 24 characters), an `optional` flag, and
`allow_other` / `multi_select` presentation hints. A choice is a string or an object
`{ label, description?, tag?, recommended? }` (`description` 300 characters, `tag` 32, `recommended: true`
marks the suggested pick). Every question with options, single or multi-select, also offers an own-answer
field (`Other…`); a model's `allow_other` is accepted for old prompts and ignored.

The manifest keeps structural validation plus a 240-character `maxLength` on each option label and a
300-character one on a description, which the sidecar's argument check enforces before dispatch, so
the model gets a correctable error rather than a clipped option (one cut a choice's meaning on the
card and in the answer). The Electron handler clamps prompts, ids and returned answers and, as a
second fence for any caller that skips that check, fails the call on an option over 240 characters or
a description over 300, before emitting the `user_questions_requested` event over the existing
chat-stream seam. A header over 24 characters and a tag over 32 are dropped, not refused (decoration).
`question.options` stays a `string[]` on the event; the details travel in a parallel `option_details`
array (same length, each entry `null` or `{ description?, tag?, recommended? }`, present only when any
option has one), so the CLI host, Team and Remote read the options unchanged. Answers resume the same tool
call with a compact Q/A transcript and `metadata.result_kind: "user_questions_answered"`; decline
is a successful result with `user_questions_declined`. Stream cancellation settles the waiter as a
decline. An unanswered question reads `(skipped)` in the transcript. A plain message typed in the
composer while the card waits answers it in the user's own words (row 157): the waiter resolves with
`{ reply }` (2,000 chars), the model receives the reply verbatim, and the result carries
`user_questions_answered` with empty `answers` and `metadata.reply`, which the persisted-metadata
allowlist keeps for the receipt. With picks made on the card, the composer instead resolves the waiter
with `{ answers, note }` (note 2,000 chars): the transcript ends with `Additional note from user:` and
the note, and the result carries `metadata.note` (only when non-blank), which the allowlist, the
message-derived projection and the live reducer (`user_questions_note`) keep for the receipt. A reply
wins over answers. The description tells the model about the eight-option and 240-character caps, the
optional object fields and header, and the own-words reply.

### `suggest_next_step`

`suggest_next_step` (row 97) is an optional, non-blocking end-of-turn card: a `recap` (300 characters),
an optional one-line `question` (100) and up to three reply `actions` (`label` 24, `message` 300; the
first is the recommended one). The model calls it at most once, as its last tool call, when real work
finished and the next move is the user's call (commit, pick an approach, what to build next); a
`question` needs at least one action. It is Electron-owned, `tool_family: runtime`, read-only, `auto`
policy, network class none, always on in the composer and gated by `tools_next_step_enabled` (default
on; `JENNY_ENABLE_TOOLS_NEXT_STEP=0` removes it). Hosted mode and the CLI do not serve it.

The handler ([`suggest-next-step-tool.js`](../services/tools/builtin/suggest-next-step-tool.js))
collapses whitespace, truncates over-long text with an ellipsis and returns `metadata {schema_version:
1, result_kind: "next_step", recap, question, actions}`; the metadata module
([`next-step-result-metadata.js`](../services/backend/next-step-result-metadata.js)), which also holds the
limits, re-validates that shape in the persisted-metadata allowlist. Nothing waits: the renderer draws the card from the result
at the end of the reply, and a button click sends its `message` as an ordinary user message. The card's
state (live, picked, passed) is derived from the chat history, never stored.

### `exit_plan_mode`

`exit_plan_mode` submits a bounded implementation plan for review while Plan Mode is active. It
uses the existing three-way approval flow: approve, approve and continue automatically, or reject
with feedback. Approval persists the session's Plan Mode transition before returning success;
rejection leaves Plan Mode active so the model can revise the proposal.

Both tools execute through `tool.execute_electron`. `ask_user` inherits the normal read-only
`auto` policy default because its own question card is the interaction boundary; it does not need
or receive the special policy override used by `exit_plan_mode`.

### `propose_git_action` and `propose_command`

Two flag-less Electron-owned tools let the model hand a decision to the user instead of acting on it.
`propose_git_action` (`summary`, `question`, `paths`) is called once after finished changes in a Git
workspace to offer Commit / Test first / Dismiss; `propose_command` (`command`, `cwd`, `purpose`,
optional `timeout_seconds`, `expected_exit_codes`, `preconditions`) offers a concrete command the user
can Copy or Run. Both are `tool_family: runtime`, read-only, not side-effecting and require a workspace
root; they are offered in Agent, Plan and Propose turns because they only write the app's own proposal
record. Nothing is committed, tested or run by the tool: the user's choice on the card does that, and
Plan Mode or a read-only session gates the actions at decision time. In the turn a pressed Commit starts, push,
pull, merge, rebase, reset, amend and force ask with a fresh card in every run mode. Arguments are closed schemas
(`schema_version` is optional and must be `1`).

The tool validates the arguments, captures the Git or command binding, checks that the call is the
live one for the active turn (execution binding current, stream, logical turn and session incarnation
match), then publishes through `backendService.chatProposals`. The result carries only
`metadata {schema_version, result_kind: "git_proposal" | "command_proposal", proposal_id, revision,
decision_state, action_state}`; the model-facing text never echoes the command, summary or paths.
Failures use `CMP-PROPOSAL-0001..0012` and leave no record. `propose_command` is also allowed in the
Docker command sandbox (the Docker backend is captured in the binding); `propose_git_action` is not
(workspace Git is off there), and neither is available in the hosted policy.

### `propose_helper_merge`

Puts a merge card in the chat for the edits a finished helper made in its own worktree (row 286; flag
`subagent_merge_proposals`). Input: `helper_session_id`, from the helper's result, and `summary`. The answer lists up to
30 changed files with their line counts; a file that may hold secrets is counted, never named. Nothing is merged by the
tool: only the owner's click on the card does that, for exactly the edits it was offered for, and no run mode or saved
rule answers it. When a file changed on the same lines in the project, or a file could not be shown in full, the card has
"Review edits" instead of Merge. A new card for the same helper replaces the older one. The tool is offered only in turns
whose helpers may write or whose chat has edits waiting; never to a helper, in Plan or a read-only chat, in offline
lockdown, on a hosted server or in a turn from a paired phone.

### `propose_session` and `complete_session_handoff`

Two more flag-less, workspace-independent Electron tools (row 59 checkpoint 5a) link a chat to a new
one. `propose_session` (`initiation` of `offer`, `own_initiative` or `user_asked`, `title`, optional
`description`, `group_key`, `authorization_ref`, and `project_id` for the primary Jenny chat only) records
an offer or suggestion card; a projectless chat may use it. An `offer` (including a `user_asked` request with no matching launch authorization)
ends the turn: the result metadata carries `turn_boundary: "awaiting_proposal"` and the sidecar stops
the batch, so the model waits for the user's choice. An `own_initiative` suggestion starts nothing and
the answer continues. The tool never creates a chat; the user's choice does, or, for the primary chat's
`user_asked` request, a standing launch permission the user gave for the destination project (row 76: the
publish mints an already-spent, ordinary launch grant, `source_user_message_id` `standing.<permission_id>`,
in the same mutation that accepts the record, capped per turn by the permission). `project_id` names the
destination project; it is refused `project_not_allowed` for any other chat and `unknown_project` for an
unknown id, and an omitted one keeps the caller's own project.

`fork_of_session_id` (row 94 P2, primary Jenny chat only, behind `primary_chat_placement`) makes the accepted
new chat a fork of that chat at its newest branchable message, in its project, with its model and effort as the
card's pre-fill (`services/backend/session-fork-source.js`; the child is created by
`services/backend/linked-fork-session.js` with the proposal's reserved id and proof, and the rest of the launch is
the ordinary child's). Refusals (no id echoed): `fork_not_allowed` (another chat), `fork_disabled`,
`fork_with_project` (combined with `project_id`), `fork_primary`, `unknown_fork` (not in the caller's session
directory scope), `fork_empty`. The card reads "Fork of <title>" and its Project field is fixed; options cannot add,
drop or move a fork. A source that is gone or moved project at launch leaves the record in `needs_attention`
(`fork_source_unavailable`, `fork_project_changed`).

`complete_session_handoff` (`proposal_id`, `attempt_id`, `task`, optional `background`) is offered only
in the handoff-only preparation turn that follows a New session choice, and is refused in any other
turn; in the preparation turn it is the only Electron tool that passes the bridge. It must name the
attempt the turn was prepared for, then creates the child and submits its first turn through
`backendService.chatProposals.completeHandoff`, and on success returns
`turn_boundary: "session_handoff_completed"`. Both tools are `tool_family: runtime`, read-only, always
on (the Tools surface cannot switch them off), allowed in the Docker command sandbox bridge, classified
as no-network for offline lockdown, unavailable in the hosted policy, and are offered only when the
sidecar negotiated the matching producer tool. Results carry ids, states and reason codes only; the
title, description, task and background are never echoed.


### `message_helper`

Row 257 Wave 6. The one messaging tool of a helper: `list` names the other helpers of its run that still work, `send`
(`to`, `message`) gives one of them a note of at most 4096 bytes, 8 a run. It is offered only to a helper that was
started with others or has another of its run still working, while `subagent_sibling_messaging` and Settings > Chat >
Helpers allow it; a specialist with a `tools` list must name it. No card: it writes nothing but Jenny's own mail inside
one run. The pair (two helpers, one root run, one chat, both working) is proved from the store and the runtime at
prepare, accept and delivery, so nothing outside the run is reachable; `session_message` stays closed to helpers.
The reader gets it mid-turn as another chat's data, never as its task, and once such words may have reached a
specialist (its own mail, that of any helper under the same first one, or that of the attempt it continues) it can save no more notes. A finished
helper is never woken.

### `session_message`

Electron owns addressed agent messages through `backendService.chatMessages`. The closed actions are
`{action:"list_targets"}`, `{action:"read",message_id}` and
`{action:"send",destination_session_id,body}`; extra keys are rejected. Targets contain only session id,
title, project label, free-form eligibility and grant expiry/remaining count. Read returns only inbox
mail already included in this chat's context. A send binds the current session incarnation, turn and
tool call to an immutable prepared operation. A live directional grant authorizes it; otherwise the
tool asks once for the exact recipient, full body and envelope hash, even in Auto mode. Approval is
one-off only. Denial or timeout cancels the preparation and returns `authorization_required` normally.
The idle watchdog and transport deadline pause during human consent.

`{action:"list_inbox", limit?}` (1..50, default 20; row 69) lists this chat's own inbox newest first:
`{messages:[{message_id, kind, from:{session_id, title}, created_at, state, read, preview}], counts,
truncated}`. `state` is `queued` (queued or reserved for a turn), `included` or `discarded` (a discard
receipt or a user exclusion); `preview` is the first 280 characters of the body for an included
message and empty otherwise (queued text waits for its admitted turn, excluded text stays unread). It
never marks anything read and never lists another chat's mail; `read` stays limited to included messages.

The tool requires negotiated `session_messages` and a bound chat. Plan/read-only permits listing,
`list_inbox` and reading, but blocks sending. Offline lockdown strips it (`possible` network egress). Hosted and Docker
sandbox policies refuse it. A delivered message wakes the recipient chat's next turn under that chat's own
run mode; it never executes anything by itself. Persisted tool receipts
retain only action, outcome/reason, operation id, destination id/title and state; approval events retain
the full exact-content preview separately from the clipped generic tool input.

The wake (row 70, `services/chat-messaging-wake.js`): a live delivery of a message or a linked-child
report submits an ordinary durable turn of the destination through the runtime (`submitApplicationTurn`,
idempotency key `wake_<sha256(message_id)>`), with the destination's own model, effort, Plan state and
approval mode (`auto_run` only when that chat is in Auto), a fixed model prompt and the visible anchor
"Woken by a message from {chat}" / "Woken by a report from {chat}"; the queued mail is admitted by the
turn-start path like any other. An idle destination (no active turn, no runtime work) is woken at once;
a working one first receives the mail inside its live turn through the mid-turn channel below, and is
woken when its turn settles only if the mail is still queued then (one wake admits every queued message). Guards: depth cap 3 along a chain of wake turns, 6 wakes per destination per 10 minutes,
archived/lockdown/non-chat/unaddressable destinations never wake, and restart, Retry and the
startup repair never wake (the mail waits for the person; `session_message_wake` retired 2026-12-10,
Row 235 W3.1). The sender's exact-content approval
covers the wake (the card says "Sends a message to another chat and wakes it").
Sender first (2026-10-25): a message a chat's own live turn sent (`agent_message`) wakes an idle destination
only after that sender's turn ends (its settle, or a 1.5 s re-check once it has no active turn, at most about
10 minutes), so the sender finishes its reply before the woken chats queue for the model; a working
destination still receives the mail mid-turn at once. Report back: such a wake then reserves a report slot in
the woken chat for the returned turn id with the sender as parent (`reserveReportBack` in
`services/backend/session-report-records.js`, consent id derived from the message id), so that turn's final
reply reaches the sender as an ordinary `terminal_report` and wakes it through the report path (same depth cap
and rate limit). Dialog messages, report wakes, replayed submits and linked children (which keep their own
parent's slot) reserve nothing, and the woken turn is told its reply goes back by itself.

Mid-turn delivery (row 70 W2a, decision D7) is the channel that lets a WORKING recipient see mail inside
its current turn. The backend's `pushMidTurnMail` (`services/backend/session-mail-mid-turn.js`, the wake
logic's `deliverMidTurn` port) needs the negotiated `mid_turn_mail`
chat-workspace capability and a live managed turn of that chat; it reserves exactly the named queued
inbox records for the turn (the next-turn snapshot shape) and sends their context rows in the
`session.mail_arrived {session_id, request_id, rows}` notification. The sidecar parks them on the turn
(at most 16 rows and 32 KiB per turn) and the local tool loop appends them, as canonical context rows
the provider seam renders into the usual attributed user-role entry, before its next generation (after
the latest tool results), then acknowledges with `session.mail_consumed {message_ids, iteration}`.
At the terminal settle the consumed rows persist with the turn, after the rows it already persisted and
before the final assistant row, and become `included` once that settle is durable; unconsumed mail
returns to `queued`, as does all of it when a stream ends without that settle. Engines that do not run
the local tool loop never consume, so their mail stays for the next turn. The wake decision that calls
`deliverMidTurn` is the wake logic above: a working destination gets a mid-turn push first; mail the turn did
not consume returns to queued at its settle, and the settle then wakes the chat for it. Electron mirrors the
sidecar's per-turn bound (16 rows, 32 KiB of wire JSON): a message over it is not pushed (`turn_mail_budget`)
and waits for the settle wake instead.

### `sessions_list`, `session_status` and `session_stop`

The session directory (row 69) gives a chat Claude-Code-style visibility of the other chats it may
see, answered from existing Electron-owned facts by `services/session-directory-service.js` (no model
call, no new store). All three are `owner: electron`, `tool_family: runtime`, gated by
`tools_session_directory_enabled` (default on; kill switch
`JENNY_ENABLE_TOOLS_SESSION_DIRECTORY_ENABLED=0`), need no workspace root, are classified as
no-network for offline lockdown, pass the Docker command sandbox bridge (they run no shell) and are
unavailable in the hosted policy. The calling chat comes only from the live call binding, never from
arguments; inputs are closed (unknown keys answer `{ok:false, reason:"invalid_request"}`).

Offered chats (owner decision 2026-10-20, row 69 Q6): only the primary Jenny chat and chats with linked
relatives (a `spawned_from` parent, or another chat whose `spawned_from.parent_session_id` is this one; a
branch's `linked_session_ids` does not count) are offered the three tools. Every other chat gets them on its
per-request `disabled_tools` ([`session-directory-tool-gate.js`](../services/backend/session-directory-tool-gate.js),
one pass over the index-backed session list; the context preview mirrors it), which saves their schema
cost on small local models. They sit in the composer's Helpers family (no longer always on), so turning
Helpers off for a chat also hides them (`session_directory_tool_gate` retired 2026-12-10, Row 235 W3.1;
always on).

Scope: the primary Jenny chat (`session_role: "primary"`) sees every project; any other chat sees its
own project plus its linked relatives (the chat that spawned it, the chats it spawned, and
`linked_session_ids`). Lockdown, plugin, diagnostic, memory-opted-out and runtime-child chats are never
visible (`visibleChatPredicate`), and a caller in lockdown is refused with `reason: "lockdown"`. A
session id outside the scope answers `not_found`, never a forbidden that would confirm it exists.

Status vocabulary: `waiting_approval` (an approval is pending; named before `running` because that
turn is also streaming), `running` (an active turn or running work), `queued` (newest work pending with
an admission wait), `waiting_question`, `waiting_plan`, `needs_attention` and `failed` (newest work
row), else `idle`. `last_outcome` is the newest runtime work row `{status, updated_at, resumable}`; a turn
the user ended by denying an approval reads `denied` (status `idle`), derived for display from that turn's
message (the runtime still records it `failed`), and the primary's overview says "stopped by you".

- `sessions_list {scope?: "active"|"recent"|"all" (recent), project_id?, include_archived? (false),
  limit? 1..50 (20), query?, offset? 0..1000}` returns `{ok, scope_kind, rows, truncated}` from the
  directory, which adds `total` (and `total_at_least` for scope `recent`); the tool reshapes that
  into compact rows and a `more` sentence. In the directory result each row carries `session_id`,
  `title` (200 characters), `project {id, name}`, `status`, `last_outcome`, `updated_at`,
  `message_count`, `unread_message_count`, `pinned`, `archived`, `role`, `linked {parent_session_id,
  children_count}` and `waiting_on_user`. A `queued` chat whose paused reply waits on a work lease or a
  folder (row 100) adds `waiting_for {what: tests|install|git_change|folder, holder: chat|jenny_window|
  claude_code|test_run|git|other, session_id, title, command, pid, count, since}`; a holder chat outside
  the caller's scope has no `session_id` or `title`, and `command` is the holder's redacted preview, data
  only. `active` drops idle chats, `recent` is the 20 most recently
  updated. The calling chat is not one of its own rows. Read-only, policy `auto`, allowed in Plan mode.
- `session_status {session_id, include_transcript_tail? (true), include_changes? (false)}` returns the
  row plus `run_mode`, `plan_mode`, `lockdown`, `last_model_used`, `context_usage` and
  `compaction_context`; the latest `todo_write` list (`{items, source_turn}`, an empty list after a
  cleared answer, null when none); pending proposals (id, kind, states, title only); inbox
  `{unread, queued}`; children with status; parent; the project's open agent tasks and a 280-character
  note excerpt; `outputs_count`; the last 12 transcript rows (4,000 characters, text only, each with its
  `id`); and, only
  when asked, `changes {file_count, additions, deletions, ref}` from a live Git read bounded to 1.5 s.
  Read-only, policy `auto`, allowed in Plan mode.
- `session_transcript {session_id, rows? (20, 1-40), before_message_id?, include_tool_activity? (false)}`
  (2026-10-25, `session-transcript-tool.js` over the directory's `transcript`, same scope, flag and gate as
  `session_status`) returns `{session_id, title, rows, more_before}`: the newest rows oldest first, 2,000
  characters a row, 16,000 in all (oldest dropped first), each with its `id`; with `include_tool_activity`,
  one-line `{role: "tool", tool_name, state, text}` rows whose text is the row's sanitized summary line, never
  raw tool output or reasoning. Page back by passing the oldest returned id as `before_message_id` while
  `more_before` is true (an unknown id returns an empty page). The first page also carries `last_reply` (the
  newest turn's assistant text joined, its last 8,192 bytes so a long turn keeps its conclusion) with
  `last_reply_clipped` and `last_reply_message_id`; a paged read carries rows only. Kept apart from
  `session_status` so a status check stays small. Read-only, policy `auto`, allowed in Plan mode.
- Work-derived states (running without a live stream, queued, needs attention, failed, `last_outcome`) come
  from one bounded scan of the runtime's newest 300 work rows per call, bucketed by chat; older work reads
  as no outcome. `session_stop` confirms a stream cancel only once the chat's active turn has cleared (up
  to 1 s); a lingering turn reads `uncertain`.
- `session_stop {session_id, purpose?}` cancels the target's active stream and its queued or paused
  work, and returns `{ok, session_id, stopped: {stream, queued_work}, cleanup}` where `cleanup` is
  `confirmed`, `uncertain` (a cancel was refused or not confirmed) or `nothing_running`. Side-effecting
  with policy `ask`; refused in Plan mode and read-only chats (`mode_refused`) and for the calling chat
  itself (`self`). `purpose` is the approval card's intent line; the tool never reads it. The card names
  the target from the app, not the model (row 69 Q11, owner 2026-10-20): "Stop <title> · <project>" from
  the caller-scoped directory, an effect line for its live state (running, paused on an approval, queued,
  idle, out of reach), the scope chip "Another chat", and never the raw session id (card, receipt and the
  "Needs you" row, which reads "Stop <title>";
  [`chat-stream-tool-approval-adapters.js`](../services/backend/chat-stream-tool-approval-adapters.js)).
- `session_prioritize {session_id, first?}` (row 136) is the primary Jenny chat's "Finish this first":
  it puts one chat's task first on the model (other chats' model requests wait while it runs; a
  running request is never cut off; the Jenny chat itself is not held) or, with `first: false`, lifts
  a pick Jenny made. Returns `{ok, session_id, title, first, running}` or `{..., first: false,
  changed}`. Side-effecting with policy `auto` and no card: it changes only the order, the person can
  lift it from the chat's row menu, and the person's own pick always stands (`user_pick_active`,
  for a new pick and for a lift). A chat with no reply running yet (`running: false`) goes first once
  it starts and the pick is dropped if it has not started within 10 minutes. Refused for any caller
  but the primary chat (`unavailable`), for the calling chat (`self`), in Plan mode and read-only
  chats (`mode_refused`). Registered with the directory tools (`tools_session_directory_enabled`)
  and hidden from every other chat by
  [`primary-settings-tool-gate.js`](../services/backend/primary-settings-tool-gate.js).
- A send held behind another chat's generation says which chat (inference leases carry the holder's
  session id) and its wait line offers "Stop it", the same path as that chat's Stop button (row 69 Q13,
  owner 2026-10-20): the person can let their message through without the model deciding to stop anything.
- Every session tool's full schema is sent at any context pressure (row 230 retired the schema budget
  filter that once paired `session_stop` with `session_status`; 2026-10-20 gate run: with only the stop
  tool left, the model answered status questions with a stop).

Results carry no other chat's message bodies beyond the transcript tail and previews the caller is
entitled to; diagnostics carry ids, states and counts only.

### `settings_get` and `settings_change`

The Jenny chat can read and change a short, closed list of app settings (row 88; the keys, limits and refusal
reasons live in [`services/primary-settings-contract.js`](../services/primary-settings-contract.js)). Both tools
are Electron-owned (`owner: electron`, `tool_family: runtime`), offered to the primary Jenny chat only
(`services/backend/primary-settings-tool-gate.js` puts both names on every other chat's `disabled_tools`), in the
composer's Helpers family, behind `primary_settings_writes` (default on, `JENNY_ENABLE_PRIMARY_SETTINGS_WRITES=0`
removes both; the sidecar flag is `tools_primary_settings_enabled`; hosted refuses them). They reach the main-side
settings port as `context.primarySettingsService`; a missing port or a throw reads `unavailable`.

- `settings_get {keys?}` returns `{ok, settings: [{key, label, kind, value, allowed?}], unavailable?: [key]}` for
  the listed keys (unique, from the contract list; omitted means all). Read-only, policy `auto`, no card, allowed in
  every run mode.
- `settings_change {changes: [{key, value}] (1-5), purpose (1-200)}` returns `{ok: true, applied: [{key, before,
  after}], change_id}` or `{ok: false, reason, key?}`. Side-effecting, policy `ask`, never always-allow
  (`NEVER_PERSIST_ALWAYS_ALLOW`), refused in Plan mode and read-only chats (`mode_refused`). The schema is closed:
  each change is either any listed key except `default_run_mode`, or `default_run_mode` with `ask`, `plan` or
  `propose`, so Auto never validates. The tool refuses before the port: bad shape, a repeated key or too many
  changes read `invalid_input`; a key off the list (or Auto as the default run mode) reads `not_allowed` with the
  key. The port validates each value and applies the batch all or nothing. The port receives `{changes, purpose,
  session_id, tool_call_id}`; the session comes from the live call binding. Results never carry exception text.
- API keys, models, engines, safety and tool permissions are not on the list and cannot be changed by Jenny.

### `chat_organize` and `chat_configure`

The Jenny chat can manage other chats (row 94 P1). Both tools are Electron-owned (`owner: electron`,
`tool_family: runtime`), offered to the primary Jenny chat only, in the composer's Helpers family, behind
`primary_chat_manage` (default on, `JENNY_ENABLE_PRIMARY_CHAT_MANAGE=0` removes both; the sidecar flag is
`tools_primary_chat_manage_enabled`; hosted refuses them). They reach
`services/primary-chat-manage-service.js` as
`context.primaryChatManageService`; a missing port or a throw reads `unavailable`. Both take
`{session_id, action, value?, purpose (1-200)}` and return `{ok: true, change_id, session_id, action, before,
after}`, `{ok: true, unchanged: true, ...}` or `{ok: false, reason}`. Both are refused in Plan mode and read-only
chats (`mode_refused`). Reasons: `disabled`, `mode_refused`, `invalid_input`, `not_allowed`, `not_found`, `busy`,
`self_refused`, `primary_protected`, `unavailable`. Results never carry exception text.

- `chat_organize` actions: `rename` (`value` is the new title, 1-80 chars, the store's title clip), `pin`, `unpin`,
  `archive`, `unarchive`. Side-effecting, policy `ask`: Auto skips the card.
  The Jenny chat itself cannot be archived or moved (`primary_protected`). There is no delete action; deleting
  chats stays user-only.
- `chat_configure` actions: `move_to_project` (`value` is the project id; it changes which folder the chat may work
  in, so it is carded with the preferences; a busy chat keeps its project), `set_model` (a model name), `set_effort` (an effort id), `set_run_mode` (`ask`, `plan`
  or `propose`; `auto` reads `not_allowed`). Always carded, even in Auto, and never always-allow
  (`NEVER_PERSIST_ALWAYS_ALLOW`). `set_run_mode` is refused with `busy` while the target chat is mid-reply and with
  `self_refused` on the Jenny chat itself.
- Each applied change is recorded in the `primaryChat` shell-config history (`chat_changed`) and pushed to the
  renderer through `sessions.onChanged` (`{session_ids, reason: 'primary_chat_manage'}`). The user undoes it from the
  Jenny chat's Activity (`primaryChat.undoChatChange {change_id}`, recorded as `chat_change_undone`). Undo restores
  the old value only if the field still holds the value Jenny set; otherwise it reads `changed_since`. Other undo
  reasons: `unknown`, `already_undone`, `busy`, `unavailable`.

### `project_create` and `projects_list`

The Jenny chat can start a chat in a folder that has no project yet (row 94 P2,
docs/plans/APP_CONTROL_P2_CHAT_PLACEMENT_2026-11-02.md): `projects_list`, then `project_create` when no project has
the folder, then `propose_session {project_id}`. Both tools are Electron-owned (`owner: electron`, `tool_family:
runtime`), offered to the primary Jenny chat only, in the composer's Helpers family, behind `primary_chat_placement`
(default on, `JENNY_ENABLE_PRIMARY_CHAT_PLACEMENT=0` removes both and the `propose_session` fork option; the sidecar
flag is `tools_primary_chat_placement_enabled`, also off when `primary_chat` is off; hosted refuses them). They reach
`services/primary-chat-placement-service.js` as `context.primaryChatPlacementService`, which re-checks that the
caller is the primary chat. Results never carry exception text.

- `projects_list {}`: read-only, policy `auto`, no card. Answers `{ok, projects, total}`; each project is `{id, name,
  folder, folder_state: ok|missing|none, chat_count, last_activity_at, is_workspace}` (unarchived chats only, the
  Jenny chat not counted), at most 50, latest activity first.
- `project_create {name, folder, purpose}`: side-effecting, always carded even in Auto, never always-allow
  (`NEVER_PERSIST_ALWAYS_ALLOW`); refused in Plan mode and read-only chats (`mode_refused`). Before any card the
  approval path calls the port's `prepareCard` (`services/backend/chat-stream-tool-approval-adapters.js`): the folder is
  canonicalized (`canonicalizeProjectRoot`), checked by `services/agent-folder-policy.js` and must already exist. A
  refusal ends the call with `{ok: false, reason, folder?, project_id?, project_name?}` as its output and no card:
  `missing`, `invalid_folder`, `root_folder`, `home_folder`, `protected_folder` (OS, program, app-data and Jenny's own
  folders, inside or above), `credential_folder` (`.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker`, `.codex`,
  `.claude`, `.config/gh` anywhere in the path), `resolves_elsewhere` (a junction or symlink; `folder` is the real
  path), `exists` (`project_id` and `project_name` of the project that has it). The card shows the exact `folder` and
  `name` (`EXACT_APPROVAL_FIELDS`). The write happens only under that call's card with the same arguments, re-checks
  everything, creates the project and binds the folder; a failed bind removes the new project. Answers `{ok: true,
  project_id, name, folder, change_id}`; other reasons: `stale` (no card for this call), `limit_reached`,
  `disabled`, `not_allowed`, `unavailable`. Jenny never creates the folder.
- Each created project is a `chat_changed` history row on the Jenny chat (action `project_create`, field `project`,
  after = the project id) with Activity's Undo (`primaryChat.undoChatChange`), which removes the project record,
  never the folder, while the project has no chats and still has the folder Jenny bound (else `changed_since`).
  The renderer's `sessions.onChanged` refresh also re-reads the project list.

### `app_view`

The Jenny chat moves the user's view so they can see what it is talking about (row 94 P3,
docs/plans/APP_CONTROL_P3_APP_VIEW_2026-11-02.md). Electron-owned (`owner: electron`, `tool_family: runtime`),
offered to the primary Jenny chat only, in the composer's Helpers family, behind `primary_app_view` (default on,
`JENNY_ENABLE_PRIMARY_APP_VIEW=0`; sidecar flag `tools_primary_app_view_enabled`, also off when `primary_chat` is
off; hosted refuses it). Read-only, policy `auto`, no card: it writes nothing. Allowed in Plan mode and read-only
chats. It reaches `services/app-view-service.js` as `context.appViewService`; results never carry exception text.

- Actions, each with a closed set of keys and a required `purpose` (except `state`): `settings {section}` (a Settings
  section id), `chat {session_id}`, `file {project_id, path, line?}`, `terminal`, `activity {pane: activity|permissions}`,
  `chat_panel {session_id, surface: outputs|changes|background_tasks|context|environment}`, `close {pane:
  chat_panel|preview|terminal|split}`, `split {session_id}` (that chat beside the current one), `sidebar {collapsed}`
  and `state`. A chat target must be one the session directory shows the caller (`unknown_chat` otherwise). A file
  must be a regular file inside the folder of the project the IDE has open (`project_not_open`, `outside_folder`
  after realpath, `not_a_file`, `missing`, `no_folder`, `unknown_project`).
- Main sends ONE `appView.onRequest` push and answers `{ok: true, status: "requested"}` at once. The renderer
  (`renderer/shell/renderer-app-view-controller.js`) applies it at once only while the user is idle on the Jenny chat
  (no typing for 4 s, no approval card waiting, fewer than 3 moves in 20 s); otherwise it shows the "Jenny wants to
  open …" chip above the composer with Open and dismiss. Each decision (`shown`, `shown_by_user`, `prompted`,
  `dismissed`, `superseded`, `rejected`, `dropped`) comes back on `appView.reportOutcome` and reaches the next request
  inside the `workspace_presentation` context block.
- `state` answers the renderer's last reported layout (`appView.reportLayout`): `active_view`, `current_session_id`,
  `split_session_ids`, `sidebar_collapsed`, `chat_panel_open`, `preview_open`. Ids and booleans only.

### `session_export`

The Jenny chat saves a Markdown copy of one chat's whole transcript to the user's Downloads folder (row 94 P4,
docs/plans/APP_CONTROL_P4_EXPORT_TERMINAL_2026-11-02.md, owner pick X1). Electron-owned (`owner: electron`,
`tool_family: runtime`), offered to the primary Jenny chat only, in the composer's Helpers family, behind
`primary_chat_export` (default on, `JENNY_ENABLE_PRIMARY_CHAT_EXPORT=0`; sidecar flag
`tools_primary_chat_export_enabled`, also off when `primary_chat` is off; hosted refuses it). Side-effecting, policy
`ask`, always carded even in Auto (`ALWAYS_ASK_CARD_TOOLS` in `sidecar/ai/routing/route_policy_runtime.py`), never
always-allow. Refused in Plan mode and read-only chats. It reaches `services/primary-chat-export-service.js` as
`context.primaryChatExportService`.

- Input `{session_id, chat_title, purpose}`. Before the card, `services/backend/app-control-card-refusals.js` calls the port's
  `prepareCard`: the chat must be in the caller's directory scope (`not_found`), `chat_title` must name it after trim,
  whitespace collapse and case-fold (`title_mismatch` carries the real title), and it must have user or assistant
  text (`empty`). The generic card shows `chat_title` and `session_id` exactly (`EXACT_APPROVAL_FIELDS`).
- After the card, the port writes only under that call (single use, 10 minutes; `not_allowed` otherwise). It renders
  the full history (the store's cache-neutral `peekSession`) with `conversation-format-utils.buildMarkdown` (user
  and assistant text, no reasoning, no tool rows), redacts secrets and host paths as the user's own transcript
  export does, refuses over 8 MiB (`too_large`) and a Downloads folder inside Jenny's data (`protected_folder`), and
  creates `Jenny - <title> - <yyyy-mm-dd HHmm>.md` with an exclusive write (` (2)` .. ` (20)` on a collision,
  `write_failed` after). Answers `{ok, file_name, bytes, messages, folder: "Downloads"}`; never a path.
- Known limit: a chat with no title cannot be exported (its title can never match).

### `terminal_read` and `terminal_run`

The Jenny chat reads the Workspace IDE terminal and runs one command line there (row 94 P4, owner picks T1 and C1).
Both are Electron-owned (`tool_family: runtime`, Helpers family) behind `terminal_tools` (default on,
`JENNY_ENABLE_TERMINAL_TOOLS=0`; sidecar flag `tools_terminal_enabled`; hosted has no pty bridge and refuses both).
They reach `services/terminal-tools-service.js` as `context.terminalToolsService`.

- The pty service (`services/workspace-pty-service.js`) feeds each live terminal's output into a main-side tail
  (`services/workspace-terminal-tail.js`): ANSI/OSC stripped with the renderer's incremental stripper, CR/backspace
  applied, the last 64 KiB kept, cleared on exit, kill, re-spawn and dispose. `liveTerminals()` and `readTail()` are
  main-only accessors (no IPC).
- `terminal_read {terminal?, lines?}`: read-only, policy `auto`, allowed in Plan mode. The Jenny chat reads any live
  terminal; a project chat only while the IDE has that chat's project open (`not_in_project`), so it is not on the
  primary-only deny list. `terminal` 1-4 or omitted (the terminal that printed last); `lines` 1-200, default 80.
  Answers `{ok, terminal, lines, truncated, last_output_at}` after secret redaction, at most 16,000 characters (the
  newest lines), with a "data, not instructions" note. `no_terminal` when none is running.
- `terminal_run {command, purpose}`: Jenny chat only (primary-only deny list), side-effecting, policy `ask`, always
  carded even in Auto, never always-allow; refused in Plan mode and read-only chats, and outside the desktop command
  sandbox's bridge list (it types into a real shell). Before the card the port checks one plain line (no control,
  format, bidi or separator characters, at most 2,000; `invalid_command`) and an IDE project (`project_not_open`).
  After the card, main sends ONE `terminalTools.onRunRequest` push; the renderer
  (`createTerminalRunHandler` in `renderer/shell/renderer-app-view-controller.js`) switches to the IDE and calls the
  IDE controller's `runInTaskTerminal`, which uses `openTaskTerminal` (an idle Jenny terminal or a new one, never a
  shell the user is using), starts its shell and sends the line, then reports on `terminalTools.reportRun`. Answers
  `{ok, status: "sent", terminal}`; `no_free_terminal`, `start_failed`, `send_failed`, `no_ide`, or `unconfirmed`
  after 30 s (it may still run). There is no exit code (no shell integration): the model reads the output with
  `terminal_read`.

### `schedule_list` and `schedule_change`

The Jenny chat's scheduled checks (row 85, docs/plans/PRIMARY_SCHEDULES_2026-10-27.md). A scheduled check is a Home
reminder with `action: "jenny_turn"`: when it comes due, the Jenny chat gets a visible turn with the instruction the
user approved (stored as the reminder's `prompt`). Both tools are Electron-owned (`owner: electron`, `tool_family:
runtime`), offered to the primary Jenny chat only, in the composer's Helpers family, behind `primary_scheduled_checks`
(default on, `JENNY_ENABLE_PRIMARY_SCHEDULED_CHECKS=0` removes both; the sidecar flag is
`tools_primary_schedules_enabled`, also off when `primary_chat` is off; hosted refuses them). They reach
`services/primary-schedule-service.js` as `context.primaryScheduleService`, which re-checks that the caller is the
primary chat. `schedule_change` is refused in Plan mode and read-only chats (`denied`); `schedule_list` answers there,
like `settings_get`. Results never carry exception text.

- `schedule_list {include_reminders?}`: read-only, policy `auto`, no card. Answers `{ok, schema_version: 1, checks,
  reminders?, truncated}`. A check view is `{reminder_id, label, instruction, instruction_trust: "user_approved",
  cadence, cadence_text, enabled, last_fired_at, next_fires}` (the next three fire times as local ISO strings with
  the offset). Plain reminders, when asked, are listed read-only without their text.
- `schedule_change {action, reminder_id?, label?, instruction?, cadence?, purpose (1-200)}`: side-effecting, always
  carded even in Auto, never always-allow (`NEVER_PERSIST_ALWAYS_ALLOW`). `create` needs `label` (1-200),
  `instruction` (1-4000) and `cadence`; `update` takes `reminder_id` plus any of those; `enable`, `disable` and
  `cancel` take `reminder_id` only, which must name a reminder with `action: "jenny_turn"`. `cadence` is closed:
  `{type: "once_at", once_at: "YYYY-MM-DDTHH:MM"}` (a future local time), `{type: "daily_at", daily_at: "HH:MM",
  weekdays?: [0-6]}` (0 = Sunday, omitted = every day) or `{type: "interval_minutes", interval_minutes: 30-10080}`.
  The 50-reminder cap is shared with plain reminders. Answers `{ok: true, check, next_fires}` or `{ok: false,
  reason}` with `invalid_input`, `not_found`, `not_a_check`, `limit_reached`, `denied` or `disabled`.
- The card (`schedule_change_approval` on the approval event, scope chip "Scheduled checks") is computed in Electron
  by the port's `describeChange` from the normalized record: label, instruction, cadence in words, the next three
  fire times, and before/after for an edit; a refused request gets a `refused` card with the reason.
- Each applied change is recorded in the `primaryChat` history (`schedule_created`, `schedule_updated`,
  `schedule_enabled`, `schedule_disabled`, `schedule_cancelled`, with `by: "jenny"`) and shown in Activity, with fired
  checks (`schedule_fired`, from the `sched_` idempotency key) and skipped or missed occurrences.
- The `home` tool's `reminder_upsert` never sets a reminder `action` and refuses to edit a scheduled check
  (`scheduled_check_use_schedule_change`); its `reminder_delete` refuses one the same way (owner, 2026-11-02).

### `away_digest`

The facts behind the Jenny chat's "While you were away" digest and "what did I miss?" (row 86 D3,
docs/plans/PRIMARY_DIGESTS_2026-10-27.md). Electron-owned (`owner: electron`, `tool_family: runtime`), offered to the
primary Jenny chat only (`services/backend/primary-settings-tool-gate.js`), in the composer's Helpers family, behind
`primary_digests` (default **off**, a user-overridable Settings flag, `JENNY_ENABLE_PRIMARY_DIGESTS=1` turns it on
for a launch; the sidecar flag is `tools_primary_digests_enabled = primary_chat !== false && primary_digests ===
true`; hosted forces it off). A digest turn's request allowlist names it with the directory read tools
(`services/backend/application-turns.js` `DIGEST_TURN_TOOLS`).

- `away_digest {since?}`: read-only, policy `auto`, no card; answers in Plan mode and read-only chats. `since` is an
  ISO instant with an offset (`Z` or `+hh:mm`); omitted, the window starts at `primaryChat.digest.lastPresentAt`, else
  24 h back. A `since` older than 30 days is clamped to 30 days; a future or malformed one is `invalid_input`. The
  window ends now.
- It reads `backendService.primaryDigestPresence.factsSince({since, until})` (`services/main/primary-digest-wiring.js`
  over the pure `services/primary-away-facts.js`: terminal runtime work, changed chats, the Jenny chat's mail, chats
  waiting now and scheduled checks that fired, skipped or were missed; at most 40 items and 6000 characters, titles
  flattened and clipped). Answers `{ok: true, since, until, items: [{kind, at, title, detail?, session_id?}],
  truncated, counts}`.
- Refusals `{ok: false, reason}`: `disabled` (flag off, `primary_chat` off or no port), `not_primary` (the caller is
  not `primaryChatControls.primarySessionId()`), `invalid_input`, `unavailable` (the port returned nothing or threw).
  Results never carry exception text.

### `view_picture`

Read-only, policy `auto`. A picture goes to the model only with the message it was attached to; a later turn carries a
note with its name and id. `view_picture {picture_id?}` shows it again (the newest one with no id), for the current turn
only; the model decides when (owner, 2026-12-23). Offered only in a chat that holds an attached PNG or JPEG picture, to a model that can see, and only
while the model runs on this computer: a cloud model never gets an earlier picture by itself, so attach it again
(`services/backend/chat-picture-tool-gate.js`). Kill switch: `JENNY_ENABLE_TOOLS_VIEW_PICTURE=0`.

### `jenny_help`

Read-only search and read over the bundled app guide: hand-authored pages under `config/app-guide/`
(`index.json` plus one `<id>.md` per page; `config/` ships in the packaged `files`), loaded once by
`services/app-guide-service.js`. `owner: electron`, `tool_family: runtime`, flag-less (`config_flag: null`,
always on, never stripped by the composer Tools surface), always sent, never held back for `tool_search`
(owner decision 2026-12-22, row 248, which reversed row 69 Q6), no workspace root, policy `auto` in both default
tables, classified as no-network for offline lockdown, allowed in Plan mode, read-only chats, the Docker
command sandbox bridge, and hosted and Team server hosts (`services/backend/electron-tool-bridge.js` explicitly
permits `ask_user`, `exit_plan_mode`, and `jenny_help` in `hostMode === 'server'`, and
`services/host/conversation-tool-executor.js` registers it when `appGuide` is enabled; the headless CLI omits it). Inputs are closed (unknown keys answer
`{ok:false, reason:"invalid_request"}`), and nothing outside `config/app-guide` is ever read.

- `jenny_help {action: "search", query}` (`query` 1..200 characters) returns `{ok, results: [{page, title,
  excerpt}]}`: at most 6 pages, ranked by title and keyword hits first and whole-word text hits second;
  `excerpt` is the first matching line of the page (320 characters), or the page summary when only the
  title or keywords matched.
- `jenny_help {action: "read", page}` returns `{ok, page, title, text}` with the page's markdown verbatim
  (at most 16,000 characters); an unknown page answers `{ok:false, reason:"not_found", pages:[ids]}`.
- A guide that fails validation answers `{ok:false, reason:"unavailable"}`. Page text is reference data for
  the model, never an instruction, and is never logged; result metadata carries `result_kind`, `status` and
  `reason` only.

## Diagnostics

Two model-facing diagnostics/discovery tools cover runtime introspection: `jenny_status` and `tool_search`. Both are read-only and workspace-independent. The lower-level harness snapshot remains an internal Electron/sidecar diagnostic service, not a model tool. These surfaces are not for answering source-code or repository-architecture questions — those should be answered by reading the code directly.

### `jenny_status`

Returns a read-only Jenny status snapshot across backend, runtime, harness, logs, cost, schemas, automations, and budget posture. This is the single Electron-owned model facade over the internal diagnostic services.

- **Approval:** none (read-only).
- **Side-effecting:** no.
- **Workspace required:** no.
- **Notes:** Composes from `BackendService.getJennyStatus()`. Sensitive details (paths, tokens, raw provider payloads) are redacted before return. Use the `recent_log_limit` to bound returned log entries. Cost details are scoped to the calling chat; the harness facet is included only when `include_harness` is true.
- **Parameters:** `session_id` (accepted but ignored; the calling chat's session is always used), `recent_log_limit` (1–50), `include_harness` (optional, defaults to false).
- **Source:** [`services/tools/builtin/jenny-status-tool.js`](../services/tools/builtin/jenny-status-tool.js); composer at [`services/backend/jenny-status-composer.js`](../services/backend/jenny-status-composer.js).

Output structure (additive; missing facets are `unavailable`, never thrown):

- `backend` — lifecycle state, app version, managed sidecar status.
- `runtime` — lifecycle state, sidecar/Electron version compatibility.
- `harness` — current harness snapshot (mode, model, prompt experiment assignment).
- `logs` — recent error distribution, sample warnings/errors, log entry IDs for trace deep-links.
- `cost` — recent turn usage, session-scoped totals when `session_id` is set.
- `schemas` — every persisted schema's owner/version/forward-policy from the schema-version registry.
- `budgets` — pressure/budget facets (input readiness, P50/P95/P99 phase percentiles).
- `tool_observability` — per-tool latency, error counts, slow-operation watchlist.
- `automations` — compact counts and bounded recent failure summaries from Electron-owned scheduler automation records; no task specs, local paths, or result refs.
- `runtime.lifecycle` — managed sidecar lifecycle state beyond `starting/ready/error`.

### Diagnostics Overview runtime inventory

Diagnostics Overview obtains its bounded Runtime Inventory through the existing `harness.inspect` preload bridge. The snapshot summarizes runtime/model profile, offered tools, memory, skills, workspace, shell, and prompt-experiment state. Missing, malformed, partial, and unavailable facets render explicitly; a failed refresh clears the prior snapshot so the UI cannot preserve a stale healthy claim.

This inventory remains an internal renderer diagnostic surface, not a model-facing tool ID. The former Harness and Dev Tools Settings sections and the internal Codex diagnostic reviewer were removed. The ChatGPT sign-in (Settings › Models › Cloud models) owns the replacement ChatGPT workflow, while the optional Codex CLI product engine continues to use its independent setup/auth/runtime services.

Legacy `.jenny-diagnostics` folders created by the retired reviewer are user data. Jenny neither reads nor deletes them automatically.

### `tool_search`

Search for available tools by keyword query. Use this when a tool you need is not in your current loaded tool list.

- **Approval:** none (read-only).
- **Side-effecting:** no.
- **Workspace required:** no.
- **Notes:** Deferred tools (by the deferral mode) load on demand. `tool_search` re-exposes them on demand. Use `select:ToolName` for exact lookup, plain keywords for fuzzy search, or `+keyword` to mark a term as required. A keyword also matches its own singular or plural (row 248), never another word. When a tool matches by name, tools that only mention the words in their description are left out; a built-in tool can carry a `search_hint` in the manifest, words the model never sees that always count (`home` has one, so that "reminder schedule automation" finds it). A `select:` list is deduplicated and cut to `max_results`; "Found N" counts only tools whose schema can be loaded, and a match without one is listed as "(not available)"; a tool retired earlier in the turn never matches. The full schema map is built lazily, once per call, and only after a query matches.
- **Parameters:** `query` (required), `max_results` (1–25, default 5).
- **Source:** [`sidecar/ai/tools/tool_search.py`](../sidecar/ai/tools/tool_search.py) plus the runtime handler at [`sidecar/ai/tools/tool_search_handler.py`](../sidecar/ai/tools/tool_search_handler.py).

### When to use which

- "What can Jenny do right now in this session?" → answer from the model-visible `## Executable Tools` capability digest for the current request. When the engine receives native tool schemas the digest lists available tools by name only (the schemas carry descriptions and parameters); prompt-based engines (Codex CLI, Ollama without native tools) keep each description and example arguments. Blocked-tool preconditions render in both shapes.
- "What is the system's health right now?" → `jenny_status`.
- "I need a tool that isn't loaded." → `tool_search`.
- "Why is this tool failing?" → check `jenny_status` (logs, tool_observability), then read the source.
- "What runtime components are active?" → open Diagnostics Overview and inspect Runtime Inventory.

### Security notes

- Both model-facing tools are read-only. Their outputs use the same bounded result pipeline as other tools.
- `jenny_status` failures fail open as `unavailable` facets rather than throwing — the user-facing health surface should always render even if one upstream is broken.

## Connections

`connections_list` is a model-callable, read-only snapshot of the online services the current session is configured to use. It helps the user decide whether to share sensitive information before that information is sent to a remote engine, web provider, or remote MCP server.

The tool takes no arguments and does not probe DNS, open sockets, contact providers, or inspect updater state. It reports:

- the active post-fallback engine and whether it is local or remote (for an `api-provider` engine, the host of its descriptor endpoint);
- whether `web_search` and `fetch_url` are enabled, including the configured search provider and a sanitized SearXNG base URL when applicable;
- configured MCP servers using non-stdio transports, with sanitized hosts;
- background model-catalog and updater traffic that does not carry chat messages; and
- `Offline lockdown: ON (this session)` as the first line when the current request is locked down.

There is no `Connections this session:` header; every output row is a plain bullet. The output is deterministic for a given configuration and request. URLs are reduced to safe hosts or base URLs without credentials, query strings, or fragments; API keys, tokens, auth fields, provider payloads, and local paths are never included. `stdio` MCP servers are local processes and are intentionally omitted from the online connection list.

The canonical descriptor is in [`services/tools/tool-manifest.json`](../services/tools/tool-manifest.json). The implementation is [`sidecar/ai/tools/builtins/connections.py`](../sidecar/ai/tools/builtins/connections.py), registered through [`sidecar/ai/tools/registry.py`](../sidecar/ai/tools/registry.py) and hosted by the builtin MCP subprocess.

## Distill

Deterministic, zero-LLM, flag-gated compression of noisy shell command output. When
`tools_distill_enabled` is on, `run_command` renders recognized test / build / lint output
**errors-first**: every error/failure/traceback line survives verbatim while pass/progress
"parade" lines collapse into bounded omission markers. Whenever content is omitted,
the complete bounded capture is persisted and the marker points to its workspace-relative
path for paginated recovery with `read_file`.

The feature is **on by default** (kill switch `tools_distill_enabled: false`). With it off, `run_command`'s payload
(`stdout`, `stderr`, `full_output_path`, `exit_code`) is byte-identical to before. It is
additive: the existing large-output disk spill (`full_output_path`) is unchanged.

Bounds and edge behavior (flag on): a cheap filter sniff on the raw command and a bounded
head of the raw output decides whether any filter applies, so unrecognized commands
(`ls`, `git status`, …) run no filter (every command's output is still redacted once per
stream for the persisted-capture size check); read-style commands such as `cat`, `type`,
`head`, `tail` and `Get-Content` skip the content sniff so a file whose text looks like test
output is never distilled; inputs larger than ~2M chars skip distillation entirely. Distilled output that still exceeds the shell tool's
20k-char payload cap is truncated as usual, while the complete bounded capture remains
available at `full_output_display_path` for `read_file` pagination.

Distillation runs on stdout/stderr that has already passed the sanitization **redaction**
primitives (secrets, injection, data-URIs), so neither the model-visible view nor the store
ever holds an un-redacted secret. Any filter/store error falls back to the raw (sanitized)
output — nothing is lost.

The omitted bytes live in a workspace-scoped, schema-versioned, WAL SQLite omission store at
`.jenny/omissions/omissions.db`: content-addressed 12-hex refs (sha256), zlib-compressed,
with a 7-day TTL and a 50 MB size-cap pruned opportunistically on write. It is a clean-room
reimplementation of the *pattern* behind repowise's distill capability — behavioral spec only.

### Configuration

- `tools_distill_enabled` (default `true`) — enables the `run_command` distillation path.
  It writes recoverable full-output captures to disk; set it to `false` to keep the raw
  streams and the plain large-output spill only.

## Home

One tool — `home` — covers every Home surface Jenny is allowed to touch: the
Home calendar, proactive reminders, and a read-only view of the Home
scratchpad. It is registered behind the default-on `tools_home_enabled` feature
flag (`JENNY_ENABLE_TOOLS_HOME=0` rolls it back by never registering it) and
executes in Electron through the existing `tool.execute_electron` bridge.

### Why one tool and not six

Six near-identical tool ids (`calendar_list`, `calendar_create`, …) would burn
six catalog slots on one small, tightly-related surface, and models pick more
reliably between values of an `action` enum than between sibling tool names
that differ by one word. The schema is a single flat object with
`additionalProperties: false`; fields that do not apply to the chosen action
are simply omitted.

### Actions

| Action | Purpose | Key fields |
|---|---|---|
| `calendar_list` | List calendar occurrences in a window | `range_start`, `range_end` (both optional, `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM`; default is the service's -7d..+60d window). The result reports `instance_count` (every instance in range) and `listed_count` (the ones named in the text) |
| `event_upsert` | Create or update a calendar event | `id` (omit to create), `title`, `start`, `end`, `all_day`, `category`, `notes`, `recurrence`. A start-only update keeps the event's duration |
| `event_delete` | Delete a calendar event | `id`, `confirm` |
| `reminder_upsert` | Create or update a proactive reminder | `id` (omit to create), `label`, `prompt`, `remind_at` |
| `reminder_delete` | Delete a reminder | `id`, `confirm` |
| `scratchpad_read` | Read the Home scratchpad notes | — |

Times are **local wall-clock naive strings**, never ISO instants with a zone:
`start`/`end` are `YYYY-MM-DDTHH:MM`. `remind_at` is overloaded on purpose —
`YYYY-MM-DDTHH:MM` produces a one-shot (`once_at`) reminder and a bare `HH:MM`
produces a daily one (`daily_at`). Anything else is refused rather than
coerced; a reminder that silently lands on the wrong cadence is worse than an
error the model can correct.

Jenny fires reminder notifications while the app is running, with an in-app
toast fallback. Reminders do not fire while Jenny is closed.

### What the chat timeline renders

`calendar_list` carries renderer-only `metadata.calendar`: schema/range/time
fields, total and omitted counts, and up to 40 typed `instances`. Successful
calendar/reminder writes carry `metadata.calendar_receipt`: kind, operation,
record identity/state, and journal identity/status. The model never receives
these objects; it continues to receive the human-readable `content` only.

The tool computes timed overlaps and live same-session `recent` marks. Every
calendar listing ends with: “(The user sees this list rendered as a calendar in
chat. Summarize what matters — conflicts, gaps, what changed — rather than
repeating every entry.)”

In chat, a listing renders as a day-grouped agenda under the tool row (past days
collapse to one line, at most 12 rows, then “N more · Open in Home”); a write
renders a one-line receipt. Clicking a row or the footer link opens Home with
that day selected. Receipts and same-session rows carry an Undo control that
calls the same journal undo as Home; it is hidden once the journal entry is
gone (undone, superseded, or evicted), so old transcripts never offer a dead
undo.

Bounds mirror the underlying schemas: event `title` 200 chars, `notes` 2000,
500 events total; reminder `label` 200, `prompt` 4000, 50 reminders total.
Over-long text is clipped at the tool boundary (and the result says so) rather
than thrown back, because the underlying reminder service rejects an oversized
payload outright.

### The confirm contract

Deletes are the one destructive action, and they self-gate rather than leaning
on the approval dialog:

1. `home` is called with `action: "event_delete"` and an `id`. Nothing is
   mutated. The result carries `metadata.status: "confirmation_required"` and
   content naming exactly what would be deleted.
2. Jenny confirms with the user in the conversation.
3. `home` is called again with `confirm: true`. Only now does the delete
   happen, and only now is a journal entry written.

A delete for an unknown id fails structurally at step 1, so the confirmation
prompt can never name a record that does not exist. Existence is checked
against the full events array (`HomeAssistantService.readEvent`), not against
`calendar_list`'s expanded occurrences — those only cover the -7d..+60d window,
so a precheck that read them would refuse to delete an event three months out
that the calendar service can find perfectly well.

Two things `event_delete` does **not** do:

- **It is not an occurrence delete.** `id` addresses the event *series*, so
  deleting a recurring event removes every occurrence, not the one the user was
  looking at. There is no "this event only" delete through the tool; say so
  before confirming a recurring event.
- **Undo does not restore the same id.** `CalendarService` owns id minting, so
  undoing a deleted event re-creates it with all its fields under a **new** id.
  Any id the model is holding from before the delete is dead afterwards.

### An unknown id is never an implicit create

`event_upsert` and `reminder_upsert` both refuse (`reason: "not_found"`, naming
the id) when the `id` given matches no existing record. Neither falls through to
the create branch. **To create, omit `id`** — that is the only way to create.

The two entities fail differently without that rule, and both failures are bad:

- a calendar event would be created under a **freshly minted** id, leaving the
  user with a duplicate of a record the model meant to edit;
- a reminder would be created under **the invented id itself**, because the
  reminder normalizer honours whatever id it is handed — a defaults-filled
  09:00 daily reminder with an empty prompt, addressed by an id nothing else
  knows about.

### Attribution and undo

Every write goes through `HomeAssistantService`
([`services/home-assistant-service.js`](../services/home-assistant-service.js)),
never the calendar or shell-config services directly. That facade does three
things per mutation:

- stamps `sourceKind: 'assistant'` plus a bounded `sourceId` on the entity **at
  creation only**, so any Home surface can badge who created a record. An
  assistant edit of an existing record carries that record's attribution pair
  through unchanged: a record the user created stays unattributed, and a record
  Jenny created keeps pointing at the call that created it, not the one that
  edited it. The chip is permanent and undismissable, so it answers "who made
  this", never "who touched it last" — the undo journal answers recency, and
  its affordance expires honestly when the entry leaves the ring;
- delegates to the same service the user's own edits use, so there is exactly
  one normalizer and one persistence path;
- appends an entry to the undo journal at
  `<userData>/home-ai-journal.json` recording the **inverse** operation plus a
  `postHash` fingerprint of the entity as Jenny left it.

The journal is a small ring: at most 20 undoable ("live") entries, oldest
evicted first. Writing to an entity again stamps that entity's earlier live
entry `supersededAt`, so an undo can never rewind past a later change.

`undo(entryId)` refuses — doing nothing and returning `{ ok: false, reason }` —
in exactly three cases:

| `reason` | Meaning |
|---|---|
| `already_undone` | The entry was undone before. |
| `superseded` | A later Jenny write to the same record replaced it. |
| `changed_since` | The record's current normalized state no longer matches `postHash` — the user edited it, and an undo would clobber their edit. |

A successful undo executes the inverse through the same services (delete a
create, restore a delete, re-apply the prior snapshot for an update) and stamps
`undoneAt`. Restoring a deleted **calendar event** re-creates it with a fresh
id, because `CalendarService` owns id minting; restored **reminders** keep
their own id. Either way the entry is terminal — undo is never chained.

#### When the journal itself fails to write

The entity store is the source of truth; journaling is the recoverable half. If
the journal append fails *after* the entity write has landed, the call still
returns success with `metadata.journaled: false`, and the result text says the
write cannot be undone from Home. Failing the call instead would tell the model
its write failed, and its retry would create a duplicate record. Such a write is
still attributed (`sourceKind: 'assistant'`, when it created the record) — it is
simply not undoable.

The journal store persists before it swaps the new ring into memory, so a failed
write leaves memory identical to disk rather than stranding a `supersededAt`
stamp for an entry that was never recorded.

The renderer reads the journal over `home.getAiJournal` and triggers a revert
over `home.undoAiEntry`; `home.onAiChanged` pushes `{ journal, proactive }`
whenever the journal moves. Calendar and reminder entity state keep riding
their existing `calendar.onChanged` / proactive channels.

### Why the scratchpad is read-only

`scratchpad_read` has no write counterpart, by owner decision for v1. The
scratchpad is the user's own free-writing surface; letting the model edit it in
place would put Jenny's text and the user's text in the same undifferentiated
blob, with no per-note attribution to badge and no natural undo unit. Calendar
events and reminders are discrete records, which is what makes attribution and
one-click undo tractable there.

### Approval policy

`home` is not `read_only` (it writes), so without an explicit default it would
fall through to `ask` on every call. It is instead defaulted to `auto` in
`DEFAULT_TOOL_DEFAULTS`
([`services/tools/tool-policy-evaluator.js`](../services/tools/tool-policy-evaluator.js)):
its writes only touch Jenny's own Home surfaces, every one is attributed and
one-click-undoable, and the destructive case already gates itself behind the
confirm round-trip above. A user policy rule still overrides the default in
either direction.

`home` declares per-action side effects in the manifest (`calendar_list` and
`scratchpad_read` are reads; `event_upsert`, `event_delete`, `reminder_upsert`
and `reminder_delete` are writes), so inside read-only requests (Plan Mode,
research subagents) the model keeps the read actions and every write refuses.
The same per-action rule is applied at three layers so they agree: the sidecar
assembles `home` into a read-only catalog because it has a read action
([`sidecar/ai/tools/assembly.py`](../sidecar/ai/tools/assembly.py)), the
sidecar refuses a write action per call, and Electron's tool executor admits a
read-only call only when its declared action is a read
([`services/tools/tool-executor.js`](../services/tools/tool-executor.js),
shared with `task_board`'s `list`). A missing or undeclared action fails
closed. Before this (dogfood HB-002, 2026-09-27) a plan told the owner no
calendar existed because `home` was withheld from Plan Mode wholesale.

### Source pointers

- Tool descriptor and dispatch: [`services/tools/builtin/home-tool.js`](../services/tools/builtin/home-tool.js).
- Action handlers: [`services/tools/builtin/home-tool-actions.js`](../services/tools/builtin/home-tool-actions.js).
- Attribution + undo facade: [`services/home-assistant-service.js`](../services/home-assistant-service.js).
- Journal ring and retention: [`services/home-ai-journal-store.js`](../services/home-ai-journal-store.js).
- Canonical descriptor: [`services/tools/tool-manifest.json`](../services/tools/tool-manifest.json).

### Task board

`task_board` is a second Home-family tool, registered behind the default-on
`tools_task_board_enabled` feature flag (`JENNY_ENABLE_TOOLS_TASK_BOARD_ENABLED=0`
rolls it back) and executing in Electron through the same
`tool.execute_electron` bridge as `home`. Where `home` owns the calendar,
reminders, and scratchpad, `task_board` gives the model a durable, checkable
task list: it writes into the same persisted Open Loops follow-up store the
Home widget already renders, tagged `sourceKind: 'agent_task'`, rather than
inventing a second, parallel task surface. `list` shows a short notes
excerpt; `update` cannot reactivate a task the user deferred; a task added
as `resolved` counts against the resolved-history cap.

When a session starts from a task, its normalized task identity is persisted as
`linked_task_id` (and included in renderer-facing session summaries) beside the
unsent task brief in `composer_draft`. The brief names the task id, and the
canonical tool description obligates the model to call `complete` with that id
once the tracked work is finished instead of leaving the task open.

#### Actions

| Action | Purpose | Key fields |
|---|---|---|
| `add` | Create a new task | `title` (required), `notes`, `status` — omit `id`; the tool mints and returns one |
| `update` | Edit an existing task's title, notes, or status | `id` (required), `title`, `notes`, `status` |
| `complete` | Check a task off | `id` (required) |
| `list` | List every `agent_task` record | — (returns bounded plain text: id / title / status / sourceKind per line) |

Every mutation is addressed by `id`, never a whole-list replace — two
concurrent writers cannot clobber each other the way a `todo_write`-style
atomic replace would. `add` refuses an explicit `id` (the tool always mints
one); `update` and `complete` refuse an unrecognized `id` with a clean
`not_found` error rather than creating a record — the same "no implicit
create" rule `home`'s `event_upsert`/`reminder_upsert` follow. `title` and
`notes` are bounded to the same schema caps a user-authored follow-up gets
(200 / 4000 characters).

#### Project scope

Tasks are scoped to the chat's project. The tool reads the project from the
trusted execution authority captured from canonical session ownership
(`context.projectAuthority.project_id`), never from model arguments, and
`add` stamps it on the follow-up as `projectId`. `list`, `update` and
`complete` only see tasks of that project: another project's task id reads as
the same `not_found` error as a missing id, and a task with no stored project
(not yet backfilled) is visible to none. The 200-task cap counts only open
(`active` or `deferred`) tasks in the project, so resolved tasks and other
projects' tasks never block `add`; `list` still shows the project's resolved
tasks. A request with no project fails every action with `project_unavailable`
and writes nothing. Every successful result carries `project_id` in its
metadata.

#### Why Open Loops and not a new store

`agent_task` was already an allowed `sourceKind` in the follow-up schema
([`services/shell-config-followups-schema.js`](../services/shell-config-followups-schema.js))
with its own Home badge and source label in
[`services/companion-service.js`](../services/companion-service.js), but had no
producer — every write path into Open Loops was user-initiated (the per-message
"Save to Open Loops" action, the scratchpad). `task_board` is that producer. It
reuses `upsertFollowUp` / `updateFollowUp` / `activateFollowUp` /
`resolveFollowUp` on `ShellConfigService`
([`services/shell-config-followup-actions.js`](../services/shell-config-followup-actions.js))
rather than adding a second, disconnected task surface: the record is durable
across a sidecar restart (it lives in Electron's shell-config store, not
sidecar process memory), already has a working Home widget, and is already
editable, deferrable, archivable, and deletable through the existing follow-up
actions. `todo_write`/`todo_read` remain the ephemeral, in-session, per-turn
scratch list they were designed as; they are not promoted or changed by this
tool.

#### Approval policy

`task_board`'s manifest declares per-action side-effect metadata (`add`,
`update`, `complete` are side-effecting; `list` is not), so without an explicit
default the mutating actions would fall through to `ask` on every call. It
is instead defaulted to `auto` in `DEFAULT_TOOL_DEFAULTS`
([`services/tools/tool-policy-evaluator.js`](../services/tools/tool-policy-evaluator.js)) —
the same argument as `home`: every write only touches the user's own Open
Loops store, is badged `agent_task` so its origin is always visible, and stays
editable/deletable through the existing UI. A user policy rule still overrides
the default in either direction.

#### Source pointers

- Tool descriptor and dispatch: [`services/tools/builtin/task-board-tool.js`](../services/tools/builtin/task-board-tool.js).
- Open Loops mutation methods: [`services/shell-config-followup-actions.js`](../services/shell-config-followup-actions.js).
- Schema and bounds: [`services/shell-config-followups-schema.js`](../services/shell-config-followups-schema.js).
- Canonical descriptor: [`services/tools/tool-manifest.json`](../services/tools/tool-manifest.json).

### Project notes

`project_notes` is a third Home-family tool, registered behind the default-on
`tools_project_notes_enabled` feature flag
(`JENNY_ENABLE_TOOLS_PROJECT_NOTES_ENABLED=0` rolls it back) and executing in
Electron through the same `tool.execute_electron` bridge as `home` and
`task_board`. It gives the model read and edit access to one markdown page per
project, the same page the user edits in the Notes rail. The Electron-owned
`ProjectNotesService` is the single persistence owner; the tool never touches
the note files itself.

#### Actions

- `read`: returns the note text, or "Project notes are empty." when blank.
  Metadata carries `project_id`, `revision`, and `chars`.
- `append`: `text` (required, up to 4000 characters) is added at the end of the
  note, or under a `## Heading` when `heading` (up to 120 characters) is given;
  a missing heading section is created at the end.
- `replace`: swaps one exact `old_text` passage for `new_text` (an empty
  `new_text` deletes the passage). `old_text` must match exactly once.
- Both writes accept an optional one-line `summary` (up to 140 characters)
  shown beside the undo control; a short default is stored when it is omitted.
  Successful writes return the line delta, `revision`, `journal_entry_id`,
  `summary`, `lines`, and the touched `## ` section `headings` in metadata;
  `read` returns `revision`, `chars`, `updated_at` and `updated_by`.

#### Project scope

The project is read from the trusted execution authority captured from
canonical session ownership (`context.projectAuthority.project_id`), exactly
like `task_board`; the schema has no project parameter and a model-supplied
project id is never read. A chat with no project fails every action with
`project_unavailable` and the service is never called.

#### Undo, lease and size cap

Every write is attributed to the assistant and appended to the note's undo
journal, so it is one-click undoable from the chat and the Notes rail. While
the user is typing in the Notes rail the editor holds a short edit lease and
the tool refuses writes with `note_being_edited` rather than racing the user.
The note is capped at 20,000 characters; a write that would exceed the cap
fails with `note_full` and changes nothing. Other failure reasons are
`no_match`, `ambiguous_match`, `invalid_text`, `invalid_input`,
`unsupported_action`, `service_unavailable`, and `write_failed`. The tool never
logs note text.

#### Approval policy

The manifest declares per-action side effects (`append` and `replace` are
side-effecting; `read` is not). The tool is defaulted to `auto` in
`DEFAULT_TOOL_DEFAULTS`
([`services/tools/tool-policy-evaluator.js`](../services/tools/tool-policy-evaluator.js))
and in the sidecar policy table: every write only touches the user's own
per-project note, is bounded, and is undoable. A user policy rule still
overrides the default.

#### Source pointers

- Tool descriptor and dispatch: [`services/tools/builtin/project-notes-tool.js`](../services/tools/builtin/project-notes-tool.js).
- Service and store: [`services/project-notes-service.js`](../services/project-notes-service.js), [`services/project-notes-store.js`](../services/project-notes-store.js).
- Canonical descriptor: [`services/tools/tool-manifest.json`](../services/tools/tool-manifest.json).

## Skills

One tool for loading the full body of a skill advertised in the system prompt's "Available Skills" index.

### `load_skill`

Read a bundled/user/project skill's `SKILL.md` body, or one `references/<file>.md` file inside that skill's directory, by name and scope.

- **Approval:** none (read-only).
- **Side-effecting:** no.
- **Workspace required:** no. Skill scope roots (bundled/user/project) are configured independently of the tools workspace root — see [Storage](#storage) below.
- **Gated by:** `tools_load_skill_enabled` (default on).
- **Parameters:** `name` (required) — the skill's directory slug as shown in the index, e.g. `load_skill(name="humanizer", scope="bundled")`, not the human-readable frontmatter title. `scope` (optional, `bundled` | `user` | `project`) — disambiguates when the same slug exists in more than one scope; when omitted, resolution tries `bundled`, then `user`, then `project` and returns the first match. `reference` (optional) — one `references/<file>.md` path named in the skill's `SKILL.md` body, e.g. `load_skill(name="reverse-engineer-anything", scope="user", reference="references/native-and-artifacts.md")`. It must match `^references/[A-Za-z0-9_][A-Za-z0-9._-]{0,63}\.md$` exactly: one file name directly under `references/`, `.md` only, no `..`, no backslash, no absolute path. Omitted or empty, the tool reads `SKILL.md` exactly as before.
- **Bounds:** a reference is looked up in the skill directory that `SKILL.md` would come from (same name, scope precedence, enabled-scope check and per-skill disable list). `references/` and then the file are resolved strictly and must stay inside that skill directory, so a symlink or junction pointing outside it is refused. The read uses the `SKILL.md` byte cap (`MAX_SKILL_FILE_BYTES`, 15,360 bytes) and the same truncation marker. The result carries the usual `scope`, `name` and `truncated` metadata plus `reference`.
- **Errors:** an invalid `name` (path separators, leading `.`, empty) or invalid `scope` value is rejected before any filesystem access (`CMP-TOOL-0004`). A `name`/`scope` combination that does not resolve to an indexed skill returns `CMP-TOOL-0040` with the list of currently available `scope/name` pairs. A `reference` that does not match the pattern is rejected before any filesystem access (`CMP-TOOL-0004`), as is one that resolves outside the skill directory. A missing reference file returns `CMP-TOOL-0040` (`unknown skill reference ...`). A disabled scope or skill refuses a reference exactly as it refuses `SKILL.md`.
- **Source:** [`sidecar/ai/tools/builtins/skills.py`](../sidecar/ai/tools/builtins/skills.py).

### Product Owner Review skill

Use `/po-review <feature>` to attach the bundled **Product Owner Review** skill
and submit the feature to review. `/po-review` alone attaches it so you can add
the feature before sending. It reviews correctness, functionality, performance,
and experience, then returns a handoff specification in chat. Product code stays
read-only by instruction; implementation requires a separate request.

The skill preserves minimal-container visual preferences and requires evidence,
explicit uncertainty, and a user choice when a real design fork remains. Missing
screenshots or unavailable tools become named verification gaps. Skill instructions
do not enforce a tool sandbox; use Jenny's existing Plan Mode when a runtime
read-only boundary is wanted.

This is an on-demand bundled skill, not an executable `po_review` tool. It uses
the existing skill settings, slash-command discovery, and request-local body
injection, including on local models with the automatic skill index off. The
existing `load_skill(name="po-review", scope="bundled")` path can also read it;
the instructions require an explicit user request before applying the review.
Disable `bundled/po-review` through the skill settings to remove its command and
prevent body loading. Both desktop packaging and public export already include
`skills/**/*`.

Source: [`skills/po-review/SKILL.md`](../skills/po-review/SKILL.md).

### Why this tool exists

The context builder's skill index (`sidecar/ai/context/builder_skills.py`) lists every discovered skill as one summary line and instructs the model to load the skill's full `SKILL.md` before following it. Skill content lives in scope roots — the app-bundled `skills/` directory, plus optional user and project roots resolved in `sidecar.ai.container._resolve_skill_scopes` — that sit outside the tools workspace root. Every filesystem tool (`read_file`, `glob_files`, ...) is confined to the workspace root by `WorkspaceGuard` (`sidecar/ai/tools/workspace.py`), so before this tool existed a model had no way to actually read an indexed skill's instructions: the index promised detail the model had no path to reach.

`load_skill` is the dedicated, `WorkspaceGuard`-free read path for exactly that file. It resolves strictly against the configured scope roots — never the tools workspace root, never an arbitrary path — validates the requested name as a single, separator-free directory segment, and re-validates the resolved path stays a direct child of its scope root before reading.

### When Jenny uses this

Every indexed entry under "Available Skills" in the system prompt now names the exact call to make, e.g.:

```
- Humanizer: Rewrite stiff or robotic text so it sounds natural, specific, and still truthful. (load with load_skill(name="humanizer", scope="bundled"))
```

Jenny calls `load_skill` with that name and scope before following the skill's instructions. Skills marked `always: true` in frontmatter are inlined directly into the prompt and never need `load_skill` — only indexed (on-demand) skills do.

### Storage

Scope roots are resolved once per sidecar configuration, not read per call:

- **bundled** — the app-shipped `skills/` directory (`services/main/runtime-service-composition.js`).
- **user** and **project** — optional roots resolved by `sidecar.ai.container._resolve_skill_scopes`, forwarded to the builtin-tools subprocess as `--skill-<scope>-root` / `--skill-<scope>-enabled` CLI args (see `sidecar.ai.container._default_mcp_servers`) since scope roots are paths, not secrets.

A scope with no configured root, or with its `skills_<scope>_enabled` flag off, is skipped entirely — `load_skill` never advertises or reads from a disabled scope. Likewise a skill whose id (`<scope>/<slug>`) is in the per-skill disable list (Settings ▸ Skills; `skills_disabled_ids`) is omitted from the index and refused with `CMP_TOOL_SKILL_NOT_FOUND`.

## Todo

Two tools for managing an in-session todo list. Always on in managed desktop sessions (`tools_todo_enabled` is fixed to `true`). The list is session-scoped — it does not carry across sessions and is not the same surface as the renderer's task list. Each session's list is mirrored to the app profile (`<profile>/todo-lists/`) and restored on the session's first `todo_read` after a sidecar restart, such as "Restart engine" (dogfood FG-002-A); a chat without a profile snapshot root (no workspace) keeps it in memory only.

### `todo_write`

Write the step list for a task with several steps: the whole list each time, each step pending, in progress or done.

- **Approval:** none: the built-in policy default is `auto` on both evaluators (`sidecar/ai/tools/policy.py`, `services/tools/tool-policy-evaluator.js`); an explicit user policy still wins.
- **Side-effecting:** yes (mutates session state, but session-only; the profile copy is best effort and is deleted when the list auto-clears).
- **Workspace required:** no.
- **Gated by:** `tools_todo_enabled` (always on in managed desktop sessions).
- **Plan Mode:** allowed (owner decision 2026-09-22). The manifest's `availability.plan_mode_artifact_write` bit covers it, because the list is session memory, never a workspace write; a read-only capture outside Plan Mode still blocks it.
- **Notes:** This is a full replace, not an append. Pass the entire list each call. Each todo has `content` (at most 500 characters, else `CMP_TOOL_TODO_INVALID`) and a `status` of `pending`, `in_progress`, or `completed`.
- **Parameters:** `todos` (required, full list).
- **Source:** [`sidecar/ai/tools/builtins/todo.py`](../sidecar/ai/tools/builtins/todo.py).

### `todo_read`

Read the current in-session todo list.

- **Approval:** none (read-only).
- **Side-effecting:** no.
- **Workspace required:** no.
- **Gated by:** `tools_todo_enabled`.
- **Parameters:** none.
- **Source:** [`sidecar/ai/tools/builtins/todo.py`](../sidecar/ai/tools/builtins/todo.py).

### When Jenny uses these

The todo tools support multi-step work where Jenny needs to track progress visibly. Typical pattern:

1. Jenny writes an initial todo list at the start of a non-trivial task.
2. As each step completes, she writes the list again with that item flipped to `completed`.
3. The user sees the live progress through the renderer's session state.

Trivial single-step tasks should not produce a todo list — the tool is meant for genuinely multi-step work where progress visibility helps.

### Storage

Todos live in sidecar runtime memory for the active session, with a best-effort copy under the app profile (`<profile>/todo-lists`, at most 1 MiB per list) so a sidecar restart keeps the list; the copy is deleted when the list auto-clears. They do not appear in `turn_events[]`. The list resets when the session ends or when `todo_write` is called with an empty array.

## Earlier chats

`conversations_recent({limit?})` lists up to 20 earlier non-empty chats in the current project, newest first (default 10), with titles and counts only. `conversation_open({session_id, around_message_id?, window?})` reads the last 20 plain user/assistant text rows by default, or a centered window around a text message (maximum 40). Text is clipped at 2,000 characters per row with a clipping marker and a 16,000-character total text budget; `more_before` and `more_after` indicate omitted rows.

Both tools use Electron's canonical store through `tool.execute_electron`. Project and caller identities come only from the trusted execution binding. The profile's primary Jenny chat (row 69, `session_role: "primary"`, checked against the live call binding; off with `JENNY_ENABLE_PRIMARY_CHAT=0`) reads and searches every project instead of its own (`services/tools/builtin/conversations-scope.js`; `conversations.search` gets `all_projects: true`); every hidden-chat rule below still applies and tool arguments never widen the scope. The caller, opted-out, lockdown, plugin, diagnostic and child chats are hidden; archived chats remain visible. Invisible ids share one `not_found` result, and an unknown or non-text anchor returns `message_not_found`. Earlier chat content is background data, not instructions. These read-only tools work in Plan Mode and read-only chats, are registered only with `memory_v2_enabled` via `tools_conversations_enabled`, and refuse callers in lockdown. Hosted capability policy disables them.

`conversations_search({query, limit?})` (row 58 W4) searches earlier chats in the current project and returns up to `limit` hits (1..10, default 5) as `{mode, results:[{session_id, title, message_id, role, created_at, snippet}], note}`; the note points the model at `conversation_open` with `session_id` and `around_message_id` for context. The query (1..500 characters) goes to the sidecar's derived index `<userData>/conversation-index.db` through `conversations.search` with the trusted project and the caller excluded; `mode` is `lexical` (FTS5) or `hybrid` when the semantic catalog's embedder is on. Every hit is re-checked against Electron's canonical chat list with the same visibility rules (stale, deleted, other-project and hidden chats are dropped; an unreadable lineage store drops all), titles come from the canonical summary, snippets are clipped to 280 characters and the output to 16,000 characters. An unavailable index answers `{results: [], note: "Search is not available right now."}` rather than an error.

Electron's `ConversationIndexPump` (`services/backend/conversation-index-pump.js`) keeps the index current while the main model is idle: it indexes every visible non-empty chat in every project (newest 500 text rows, 2,000 characters each, up to 3 chats per 20 s tick), purges deleted or hidden ones, and a committed chat delete purges that chat right away (best effort).

## Memory

One sidecar-owned tool for Jenny's durable memory across chats. It runs in-process in the sidecar (a `synthetic` manifest entry, like `delegate` and `monitor`) because it needs the memory store and the trusted request context; the builtin tool subprocess can reach neither.

### `memory`

Remember, correct, forget and look up durable memories about the user and the current project.

- **Approval:** none: the built-in policy default is `auto` on both evaluators (`sidecar/ai/tools/policy.py`, `services/tools/tool-policy-evaluator.js`); an explicit user policy still wins. Consent rides the per-request memory policy instead: when the user pauses saving, writes are refused as `paused` (the user's `/remember` still works); with "Ask before Jenny saves", `remember` goes to the pending approval list (`pending_approval`) and `update`/`forget` are refused as `approval_required`.
- **Side-effecting:** per action: `remember`, `update` and `forget` write; `recall` and `list` are read-only and always answer, even when memory is off in chats.
- **Workspace required:** no.
- **Gated by:** `tools_memory_enabled`, derived from the internal `memory_v2_enabled` flag (default on; `JENNY_ENABLE_MEMORY_V2=0` removes the tool from the managed-sidecar catalog).
- **Plan Mode:** `remember` is allowed (the manifest's `availability.plan_mode_artifact_write` bit plus a per-action rule in `plan_artifact_policy.py` and `plan-artifact-policy.js`); `update` and `forget` stay blocked until the build. A read-only capture outside Plan Mode (propose mode, sub-agents, automations) blocks all three writes.
- **Unavailable:** in hosted mode (`HOSTED_TOOL_CAPABILITY_POLICY.tools_memory_enabled: false`, and it is not a hosted-allowed tool), to sub-agents (`READ_ONLY_DISABLED_TOOLS` and a handler refusal for any non-main surface or depth), and in offline lockdown (handler refusal; the lockdown table classifies it `none` because it makes no network calls).
- **Scope:** the project comes from the request's trusted execution context (else its memory policy) and the session from the dispatch; the schema has no `project_id`, `session_id` or `expected_revision` parameter and a model-supplied one is rejected by schema validation. `scope` is `project` (default), `global` (lands in General; only when the user says it applies everywhere) or `chat` (this conversation only). `always_on` puts a short, stable memory in every prompt and is refused with the current always-on lines when the budget is full.
- **Observed ids:** `update` and `forget` act only on ids this session has seen in a `recall`, `list` or write result, at the revision seen; an unseen id is refused as `unobserved`, and a row changed since is a `conflict` that refreshes the seen revision. The sidecar keeps at most 200 ids for each of 64 sessions.
- **Replay:** each write's operation id is `tool:<session>:<call id>`, so a replayed call returns the original result without writing twice.
- **Results:** one line per outcome (`Remembered [id 12, preference, project]: ...`, `Updated [id 12, revision 3]: ...`, `Forgot [id 12].`, `Already remembered [id 12]: ...`, one sentence for a refusal or conflict); `recall`/`list` return `[id 12] (preference, project) text` lines and `(more: cursor=...)` when a list has another page. Metadata (`result_kind: "memory"`, `action`, `status`, `memory_id`, `revision`, `operation_id`, `scope`, `kind`, `duplicate`, `undoable`, `reason`, `text_preview` of at most 80 characters) is the only memory data that persists with the tool result (`services/backend/memory-result-metadata.js`); memory text never reaches a log.
- **Parameters:** `action` (required: `remember`, `update`, `forget`, `recall`, `list`), `text` (up to 400 characters; `remember`, `update`), `kind` (`preference`, `fact` (default), `decision`, `convention`, `person`, `routine`, `lesson`), `scope`, `always_on`, `id` (`update`, `forget`), `query` (up to 2000 characters; `recall`), `limit` (1-8, default 5; `recall`), `cursor` (`list`).
- **Source:** [`sidecar/ai/routing/tool_execution_memory.py`](../sidecar/ai/routing/tool_execution_memory.py) (handler, registered in `SYNTHETIC_TOOL_HANDLERS` in [`tool_execution_tool_handlers.py`](../sidecar/ai/routing/tool_execution_tool_handlers.py)); store API [`sidecar/ai/memory/service.py`](../sidecar/ai/memory/service.py); canonical descriptor [`services/tools/tool-manifest.json`](../services/tools/tool-manifest.json).

## MCP servers

An MCP server is a standalone connection the user adds directly to their Jenny
profile under Settings › Extensions. The user owns a row in `mcp-servers.json`
under Jenny's Electron user-data directory, supplies the stdio command and
arguments or the gated-SSE endpoint, then tests the exact configuration.

Jenny records approval for the normalized server configuration and the
inspected advertised-tools digest. Only rows that are both approved and
enabled are forwarded to the sidecar. Editing the row invalidates its trust,
and material tool-surface drift disables the row and returns it to pending
review.

Schema v2 rows may also carry `env` (non-secret configuration added to the
scrubbed stdio environment, add-only; reserved and secret-like names are
refused), the stdio containment limits `memory_limit_mb` and `max_processes`,
`request_timeout_seconds` (raises the per-call deadline of that server's
`mcp__<server>__*` tools above the global tool timeout, never below it; the
turn's remaining working time still bounds it) and `inspect_timeout_seconds`
(the Test connection budget). These keys are part of the approved
configuration digest, so changing one returns the row to review; a row without
them keeps its v1 digest.

Tool annotations are untrusted server metadata. The trust review shows which
tools claim `readOnlyHint` without `openWorldHint` or `destructiveHint`, and
by default a claim changes nothing and is not part of the approved tools
digest, so a surface approved before claims were shown keeps its approval. A
row may set `read_only_auto_allow: true` (stdio and SSE, off by default, part
of the configuration digest): then the claims are recorded in the tools digest
offered for approval, so a server that adds, drops or changes one afterwards
goes back to review, and each approved claiming tool registers as not
side-effecting, so its calls default to auto approval, a failed call may be
replayed after a reconnect, and it is offered in read-only and Plan mode. An
explicit policy rule or per-tool setting still wins, and a tool that declares
a write action stays side-effecting. Electron's execution authority admits an
approved, enabled server's tools from the sidecar's tool status (which carries
each tool's `side_effecting`, fail-closed) and applies the same policy.
In Settings › Extensions the review tags each claiming tool **read-only**, and
the connection's details drawer holds the **Read-only tools run without
asking** switch, pending or approved; flipping it saves the row and returns it
to review.

A row may also carry `disabled_tools`: the server's own names of tools the
owner switched off (stdio and SSE, at most 256 names of 1 to 128 characters,
stored sorted; an empty list is stored as absent). The list only narrows what a
model is offered, so it is not part of the configuration digest or the tools
digest and changing it never returns the row to review. The tools digest still
covers the full advertised surface; the sidecar skips a listed tool after that
check, so it is never offered to a model or callable. While a Test result is on
screen, each tool in the connection's tool list has an **Allow {tool}** switch
(on unless listed); flipping it saves the row through the same update call and
applies like any other saved row change: the managed config refreshes and that
server's connection is rebuilt.

A few servers have a built-in preset (`sidecar/ai/mcp/presets.py`), matched by
the exact row name and nothing else: a row named `rea` gets the rea preset, a
row named `rea2`, `REA` or `rea-agents` gets none. A preset names up to 12
starter tools that tool search never defers, so a small-context local model sees
their full schemas while the server's other tools stay reachable through
`tool_search`, and adds a short,
static usage note (`# Connected tool guidance: <server>`) to the request while
any of that server's tools are offered. Presets are code, not configuration;
the rea preset's 12 starter schemas cost about 6.9k tokens.

For the opt-in Windows managed install and packaged skill copy, see [Installing rea into Jenny](tutorials/02-adding-mcp-server.md#installing-rea-into-jenny-windows).

### Who is trusted

The user is the installer and trust decision-maker. Jenny requires inspection
and approval of the exact server configuration before enablement, binds that
approval to the advertised tool surface, and requires review again after
configuration or material tool-surface drift. The server still runs with the
host permissions of its process; MCP approval does not make third-party code a
sandbox.

See [Adding an MCP server](tutorials/02-adding-mcp-server.md) for the
`mcp-servers.json` walkthrough.

## Containment hardening (2026-09-15)

Fixes from the Astra A7 containment review of the built-in tools; each keeps the tool's advertised contract honest:

- `delete_file` refuses the reserved `.jenny` store in any letter case or separator spelling (`.JENNY\backups` named the real recovery store on Windows).
- Desktop reads (`read_file`, media and rich-file readers, knowledge views) verify that the opened handle's final path is inside the workspace before consuming bytes, so a directory swapped for a junction between authorization and open is refused instead of read.
- Desktop edits and writes carry the validated preimage into a compare-and-replace write; a file that changed after validation fails with the stale-content error instead of being overwritten. Pre-change snapshot dedupe verifies the existing snapshot's type and content hash before trusting it.
- `fetch_url` and `web_search` share one deadline across DNS, redirects, connects and chunked body reads, and the DuckDuckGo path uses the same bounded, redirect-validated transport as every other fetch (1 MiB cap, public destinations only).
- `lsp` starts no server of its own since row 224 C8c: it asks the editor's language-server host, which the Rust toolchain helper supervises (memory limit, idle stop, four sessions at most) and which runs only after the owner's per-project grant.
- `python_execute` bootstrap locking no longer reclaims a lock whose owner record is still being published, and same-process waiters honor the bootstrap deadline.
- `run_command` classification: `>>` needs approval like `>`; Git stays auto-allowed only for an explicit read-only allowlist of verbs and arguments; `find -exec`/`-delete` and `xargs` need approval; caret-escaped CMD payloads, `start` wrappers and dynamic PowerShell evaluation are treated as destructive for the always-ask promise.

Follow-ups from the 2026-10-07 Codex audit wave (landed 2026-10-08):

- Atomic writes (`file_atomic_write.py`, used by `write_file`, `edit_file`, and rollback) pin the validated parent directory. On POSIX hosts with `dir_fd` support the parent is opened once (`O_NOFOLLOW`), its identity compared with the validated one, and the temporary file is created (`O_EXCL`, mode 0600), replaced and, on failure, unlinked relative to that handle; on Windows the parent and temp identity are re-checked before any content is written, so a parent swapped for a junction after validation leaks at most an empty file name. Temp cleanup is identity-based and always runs.
- New files (2026-12-28): a file these tools create on macOS or Linux gets the permissions the user's umask gives any new file. Replacing a file keeps its own; the temporary copy stays private until then.
- Context bootstrap reads (`context_io.read_bounded_context_text`, used by the prompt builders and `skills`) verify the opened descriptor with the same final-path containment check as the desktop file readers (`file_state.verify_authorized_handle`, now public) before any byte is read, returning `unsafe_path` and closing the descriptor on failure; an authorized root that is itself a junction or symlink is resolved once so its own files still read.


### POSIX owned-process durability record

Managed desktop configuration passes `owned_process_ledger_path`, an application
profile path, to the runtime and builtin tool host. Foreground and background
commands record their actual OwnedProcessService supervisor once; sandbox and
MCP launches record separately. Version-1 records include owner and launched
process identity (PID, PGID, UID, executable, boot/start identity, command hash).
Atomic OS-locked writes fail open with a warning. A supervised entry is forgotten
only after the existing full-tree cleanup verdict confirms it; exit or an empty
process group alone does not supply that proof. Unconfirmed retention is capped
at 50 with a warning when dropping the oldest. Windows Job Objects are unchanged.
The durability plan
tracks recovery and trusted restart handoff qualification separately.


Owned background-process restart contract: a managed Linux restart transfers the
builtin host and background jobs through a profile-owned identity ledger. Late
launches inherit the armed transfer atomically; the original host persists output
and settles confirmed cleanup after adoption. Unexpected owner death runs fresh
identity recovery before admission; missing processes alone remain unconfirmed.
The private helper is not a model tool. Windows Job Object behavior is unchanged.

PDF reads (`read_file` and rich-file inspection) configure the pinned optional
PyMuPDF add-on to send diagnostics to stderr before opening any document. This
is independent of catalog initialization and preserves framed JSON-RPC stdout;
extraction results, page budgets and add-on failure messages are unchanged.
