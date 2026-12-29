# Security Model

## Prompt-Injection Defense

The sidecar treats all tool output, model output, model-supplied tool arguments,
and workspace personality text as untrusted by default. The full filtering
pipeline lives in `sidecar/ai/tools/sanitization.py` and the wire-marker guard
in `sidecar/ai/tools/prompt_marker_guard.py`.

This page is the single discoverability surface for that pipeline. Audit agents
have repeatedly missed it because the relevant code is split across short
helpers in `sidecar/ai/tools/` and the personality sanitizer at
`sidecar/ai/personality/sanitization.py`.

### What gets sanitized, in order

`sanitize_tool_output()` is the canonical entry point for tool result text
heading back into the model (wrapping `sanitize_tool_output_no_truncate()` plus
`truncate_text()`). The pipeline runs each pass on the previous pass's output:

1. `_normalize_whitespace_and_control()` — replaces unpaired UTF-16
   surrogates with `U+FFFD`, strips ANSI escape sequences, removes the
   ASCII control band (`U+0000`–`U+001F` minus `\t \n`, plus `U+007F`),
   and normalizes `\r\n?` to `\n`.
2. `strip_invisible_chars()` — removes zero-width and direction-control
   codepoints (`U+00AD`, `U+200B`–`U+200F`, `U+2060`, `U+FEFF`) so
   homoglyph and zero-width bypass patterns cannot smuggle directives.
3. Gated NFKC normalization + `strip_special_tokens()` + `neutralize_prompt_injection()` —
   `_normalize_prompt_text()` computes an NFKC-normalized form to catch
   width-variant and homoglyph bypasses. When `has_control_tokens()` or any
   pattern in `PROMPT_INJECTION_PATTERNS` matches the NFKC text,
   `strip_special_tokens()` replaces ChatML / Llama 3 / Phi / Qwen / Gemma
   role and channel tokens (`<|im_start|>`, `<|tool_call|>`,
   `<end_of_turn>`, `[INST]`, etc.) with `[TOKEN_REDACTED]`, and
   `neutralize_prompt_injection()` replaces `PROMPT_INJECTION_PATTERNS`
   matches (hidden HTML comments, data exfiltration shapes,
   `ignore_previous`, `reveal_system_prompt`, `bypass_rules`,
   `[SYSTEM]/[USER]/[ASSISTANT]` role markers, etc.) with
   `[FILTERED_INSTRUCTION]` and logs
   `ai.tools.sanitization.prompt_injection_neutralized` with the family
   list, length, and 16-char SHA-256 prefix without persisting hostile text.
   When neither control tokens nor prompt-injection patterns match, the
   NFKC form is retained only if it exposes a wire prompt marker or secret
   (`_width_variant_matters()`); otherwise the pre-NFKC cleaned text is
   kept so ordinary characters such as `…` and `²` in source files remain
   intact for subsequent edits.
4. `neutralize_prompt_markers()` (from `prompt_marker_guard.py`) —
   escapes wire-level markers that look like ordinary text:
   the `<!-- CACHE_BOUNDARY -->` marker used by
   `sidecar/ai/context/prompt_cache.py` and the Llama
   `<<SYS>>` / `<</SYS>>` role separators. These are escaped, not
   deleted, so the data remains diagnosable in logs and to the model.
5. `redact_obvious_secrets()` (from `sidecar/ai/tools/secret_redaction.py`) —
   replaces credentials with `[REDACTED]` using two tiers:
   - *Unconditional shapes*: provider key prefixes (`sk-…`,
     `ghp_…`/`gho_…`/`ghs_…`/`ghr_…`/`ghu_…`, `github_pat_…`, `AKIA…`,
     `xox[baprs]-…`), PEM private-key blocks, URL `user:password@` userinfo
     (excluding doc forms such as `user:pass@`), AWS
     `X-Amz-Signature`/`Credential`/`Security-Token` parameters, and JWT
     triplets.
   - *Keyword/named shapes* (`api_key`, `authorization`, `token`, `secret`,
     `password`, `passwd`, `dsn`, `signature`/`sig`, and `Bearer …`):
     redacted only when the value looks like a literal credential rather
     than ordinary code (identifiers/attribute chains, placeholders such as
     `${VAR}` or `<your-token>`, short numbers, and language keywords are
     left untouched, and separators never cross a newline so reading and
     editing source or YAML does not write `[REDACTED]` back into code).
6. `_redact_inline_data_uris()` — replaces base64 `data:` URIs with at
   least 256 base64 characters with a `[INLINE_DATA_URI_STRIPPED]`
   placeholder that records the mime type and approximate byte size.
7. `truncate_text()` — caps the output at `max_chars` (default 4000) with
   a `" [truncated]"` suffix (when `max_chars` is shorter than the suffix,
   it returns the leading `max_chars` slice of `" [truncated]"`).

`wrap_untrusted_tool_output()` escapes any embedded `<untrusted_tool_output>`
or `</untrusted_tool_output>` tags in the cleaned body and wraps it in
`<untrusted_tool_output>…</untrusted_tool_output>` boundary tags so the model
sees an explicit trust boundary.

### Pre-dispatch argument scanning

`scan_tool_arguments()` runs normalization plus injection-pattern and secret
detection over model-supplied tool arguments **before** dispatch (invoked at
policy filtering in `sidecar/ai/tools/policy.py`, approval evaluation in
`sidecar/ai/routing/tool_execution_approval.py`, and tool execution in
`sidecar/ai/routing/tool_execution.py`, with a bounded per-arguments LRU
cache). The scan does not mutate the arguments themselves; it returns a
`ToolArgumentScanResult(matched, pattern_families, sanitized_preview)` and
emits `ai.tools.sanitization.tool_arguments_flagged` with pattern families,
content length, and a 16-char SHA-256 prefix. **This pass is log-only audit
telemetry:** callers discard its return value and do not block or
force-escalate tool calls based on it.

### Assistant output sanitization

`sanitize_assistant_output()` and `sanitize_visible_reply()` run
`_sanitize_assistant_body()` on assistant text before it is persisted or
shown. That body pass normalizes whitespace/control characters, strips
invisible characters and leaked visible thought sentinels
(`_VISIBLE_THOUGHT_SENTINEL_RE`), cuts at the first leaked control token,
strips `### Tool Call / Analysis / Reasoning / Internal / Response`
post-response analysis blocks, drops payloads consisting solely of
`<tool_call>`/`<function=...>` blocks, removes leaked
`function_response\n{…}` JSON wrapper scaffolding (logged under
`ai.tools.sanitization.wrapper_scaffolding_stripped`), and applies
`redact_obvious_secrets()`. `sanitize_assistant_output()` then caps length
with `truncate_text()`; `sanitize_visible_reply()` caps at a paragraph,
sentence, or line boundary via `bound_visible_reply()` with a user-facing
cut footer.

### Personality and workspace text

`sidecar/ai/personality/sanitization.py` applies the same injection-pattern and
marker neutralization, secret redaction, Unicode normalization, and control-
character filtering to the canonical custom flavor and the typed
`context_blocks.kind = "personality"` value. `sidecar/ai/context/messages.py`
sanitizes the latter immediately before trusted-system admission, adds a fixed
user-authored-background wrapper, and omits an empty result. Electron's schema-
v2 compiler caps the complete advanced source block at 4 KiB before transport.

### Wire-marker guarantees

`prompt_marker_guard.py` guarantees:

- **Idempotent.** Running the guard twice produces the same output.
- **Non-destructive.** Markers are escaped, not deleted; the content
  remains diagnosable in logs and to the model.
- **Single-pass O(n).** One linear scan per regex.
- **Strict typing.** Non-`str` input raises `TypeError` so silent drops
  never hide a mismatched pipeline.

### Why this is a defense-in-depth chain, not a single filter

Each pass covers what the previous pass does not:

- Token redaction handles model-specific role tokens.
- Pattern rewrites handle natural-language injection ("ignore previous
  instructions"), HTML-comment-hidden directives, and `[SYSTEM]`-style
  role markers.
- Marker escaping handles wire-level markers that look like ordinary
  text and would slip through both of the above.
- Secret redaction and inline-data-URI stripping reduce the value of
  data exfiltration even if other layers are bypassed.
- The `<untrusted_tool_output>` wrapper sets an explicit trust boundary
  for the model itself.

The model is the last line of defense, not the only one.

### Audit log events

| Event | Source | Triggered when |
|---|---|---|
| `ai.tools.sanitization.prompt_injection_neutralized` | `neutralize_prompt_injection()` | A `PROMPT_INJECTION_PATTERNS` family rewrites tool output |
| `ai.tools.sanitization.tool_arguments_flagged` | `scan_tool_arguments()` | Pre-dispatch scan finds an injection or secret pattern in model-supplied tool arguments |
| `ai.tools.sanitization.wrapper_scaffolding_stripped` | `sanitize_assistant_output()` | A leaked `function_response\n{…}` block is removed from the assistant body |

All three events redact content and emit only family names, content length,
and a 16-char SHA-256 prefix.

### Related code

- `sidecar/ai/tools/sanitization.py` — pipeline entry points, pattern lists, argument scanning, and assistant-output sanitization.
- `sidecar/ai/tools/secret_redaction.py` — unconditional and code-aware keyword credential redaction.
- `sidecar/ai/tools/prompt_marker_guard.py` — wire-marker escape pass and threat-model docstring.
- `sidecar/ai/context/prompt_cache.py` — `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` (the marker the guard protects).
- `sidecar/ai/personality/sanitization.py` — the same defenses for custom flavor and typed advanced personality context.
- `sidecar/runtime/diagnostics.py` — terminal-error and structured-log redaction (key/header-aware) used at the diagnostics edge.
- `SECURITY.md` — supported runtime security policy.

## Sensitive files

A project's credential files are kept away from the model (row 214). The single source of truth is [`services/tools/sensitive-paths.json`](../services/tools/sensitive-paths.json), read by `sidecar/ai/tools/sensitive_paths.py` and `services/tools/sensitive-paths.js` (failing closed—treating every non-empty name as sensitive—if the list is missing, unreadable, or malformed). It defines four matching tiers:

- **`directory_names`** (matched anywhere in the path): `.ssh`, `.aws`, `.kube`, `.docker`, `.gnupg`, `.codex`.
- **`profile_directory_names`** (added for host/external paths such as attachments and external File access reads/walks, so a project's own `.config` folder is not blocked): `.config`.
- **Core file names** (`exact_names` + `basename_globs`): `.env` and `.env*` (broad prefix match), `.netrc`, `.pgpass`, `.npmrc`, `.pypirc`, `credentials`, `cookies.sqlite`, `login data`, `.git-credentials`, `.htpasswd`, `.dockercfg`, `.s3cfg`, `kubeconfig`, `terraform.tfstate`, `id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.kdbx`, `*.jks`, `*.keystore`, `*.ppk`, `*.ovpn`.
- **`allowed_exact_names`** (row 214 S7): `.env.example`, `.env.sample`, and `.env.template` are let through when outside a sensitive directory.
- **Broad file-name tier** (core names plus `broad_basename_globs`: `*credentials*`, `*secret*`, `auth.json`, `cookies`): applied to scripted change reviews and external File access/knowledge reads/walks, but not to ordinary in-project reads or attachments (so files such as `secret-santa.pdf` or `locales/en/auth.json` are not wrongly blocked).

A folder that merely has a matching file name (such as a `.env/` virtual environment) is not matched against the file-name globs.

- `read_file`, the rich-file readers, `dataset_inspect`, `dataset_query`, `load_skill`, `knowledge_view`, and `propose_change` (both `create` and `replace`) refuse the file with `CMP-TOOL-0039` and the reason `sensitive_path`. `git_diff` and `git_show` refuse explicit sensitive paths and strip sensitive file hunks from unfiltered patches (`[diff omitted: credentials or key file (sensitive_path)]`).
- `grep_search`, `glob_files`, `knowledge_search`, and `SemanticCatalog` indexing/search leave sensitive files out (with search tools reporting `skipped_sensitive_files`).
- The check looks at the real path and at the path as asked for, case-blind (with NFKC/case folding and Windows `:stream`/trailing dot/space stripping), so `..`, `./`, upper case, a link to the file, a link named like the file and a link to a credentials folder do not get around it.
- Context Jenny adds by herself follows the same rule (including links inside the project): the open file and an `@`-mention of such a file are not sent (the mention is replaced by a line saying so), codebase context skips it, and an attachment or an imported file that is a link to one is refused (`services/backend/chat-stream-context-assembly.js`, `codebase-context-utils.js`, `services/attachment-service.js`, `services/workspace-import-scan.js`).
- A `write_file` or `edit_file` on such a file is **not** force-carded; it follows the normal run-mode and approval rules (for example Ask prompts on a card, while Auto, Full auto, or a matching saved allow rule can run it without a card). Whenever displayed or stored, its contents are masked rather than shown or persisted: the approval card, parked approval cards, the Changes panel, Remote Control (live, parked, and history) and Team cards, rebuilt tool rows/diffs, the saved tool row, and oversized (> 64 KiB) IPC tool-input previews/spills (`sidecar/runtime/ipc_payloads.py`) replace content fields with `[contents hidden: sensitive file]` / "Contents hidden (sensitive file)" and line counts only, and the result sent back to the model has no hunks (`services/tools/sensitive-write-input.js`, `services/backend/chat-stream-exact-approval.js`, `sidecar/ai/tools/builtins/edit_hints.py`). The approval digest (`exact_approval.sha256`) and parked-row metadata (`sensitive_write`) still bind to the real input so Allow works from Desktop, the parked list, and Remote Control without ever sending contents.
- The command sandbox does not receive these files (row 214 S4): the isolated copy and the synced workspace both leave them out, a synced write-back never overwrites one the project already has (a `.env` a command creates where the project has none is written back like any new file), and the command's result says how many were left out. The project's `.env` variables that Jenny passes to a command are unaffected. `JENNY_ENABLE_SANDBOX_OMIT_SENSITIVE=0` copies them as before (`services/execution/desktop-workspace-snapshot.js`, `sandbox-mirror-sync.js`).
- `JENNY_ENABLE_SENSITIVE_PATH_GUARD=0` (flag `sensitive_path_guard`, default on) disables the guard for **in-workspace** reads, walks, git diffs/shows, context assembly, and write/IPC masking (`sidecar/ai/tools/builtins/filesystem_common.py`, `services/tools/sensitive-write-input.js`). **Reads and walks outside the bound project root** (`external=True`, via File access rules, knowledge folders, and semantic catalog) **remain guarded** even when `JENNY_ENABLE_SENSITIVE_PATH_GUARD=0` is set.

Limits: this is a guard on Jenny's own read tools, not a sandbox. A command run on this computer (`run_command`, `python_execute`) can still read the file, and `list_dir` still shows its name. A hard link to a credentials file under another name is not detected.

## File access rules (outside the project)

Row 252. By default, every file read, listing, or search outside the chat's bound project folder fails closed with `CMP-TOOL-0054` ("Outside the project folder."). On desktop only, the owner may grant read-only access to specific external files or folders per project in **Settings > Permissions > File access** (`services/tools/file-access-rules.js`).

- **Ownership and scope:** Rules are stored separately from `tool-permissions.json` (schema v2, up to 200 rules) and can be created only through desktop Settings—never by a model, permission import, Remote Control, or hosted/Team hosts. Each rule is bound to one project (`project_id`) and the project folder's root identity (`root_id`); rebinding the project folder marks existing rules `folder_changed` and inactive until added again.
- **What rules allow:** A `file` rule permits `read_file` on that single regular file. A `folder` rule permits `read_file`, `list_dir`, `glob_files`, and `grep_search` inside that folder, matching by whole path components (`D:\Ref` never covers `D:\Reference`). External access is strictly read-only (nothing outside the project is ever written) and text-only (images, PDFs, office documents, and online-only cloud files such as OneDrive placeholders are refused).
- **What rules deny:** `inspectExternalTarget()` / `protectedTarget()` refuses relative paths, Windows UNC and device paths (`\\server\share`, `\\?\`, `\\.\`), paths inside the project root, whole drives or filesystem roots, the home directory and its ancestors, OS application-data roots (`AppData`, `AppData/Roaming`, `AppData/Local`, `AppData/LocalLow`, `Library/Application Support`), anything overlapping Jenny's `userData` directory, symlinks or junctions anywhere along the target path (re-checked from disk on every read; links leading out of an allowed folder are also refused), and targets matching sensitive names or profile directories.
- **Combination with the sensitive-path guard:** External rules and external reads/walks (`external=True` in `sidecar/ai/tools/builtins/filesystem_common.py`) always enforce the **broad** sensitive basename tier (`*credentials*`, `*secret*`, plus core names) and **`profile_directory_names`** (`.config` plus `.ssh`, `.aws`, `.kube`, `.docker`, `.gnupg`). That external guard stays active even when `JENNY_ENABLE_SENSITIVE_PATH_GUARD=0` is set for in-workspace reads.
- **What is left out of a folder:** The owner may leave files and folders out of an allowed folder (up to 50 per folder, 500 in all; `services/tools/file-access-exclusions.js`). An exclusion only narrows: it is matched ignoring case and Unicode form on every OS, holds against every rule of that project, and stays in force when the item is missing. `read_file` answers `CMP-TOOL-0054` as for any closed path; listings and searches drop it and say in general that items may be left out, never which or how many. It does not bind commands or MCP servers, and the confirmation says so.

## Command and MCP tool rules for one project

Row 252. In **Settings > Permissions** the owner may set one command or one MCP tool to Always allow, Ask before or Never allow in one project (`services/tools/project-tool-rules.js`, its own file, schema v1, up to 200 rules). Only the desktop Settings window creates, changes or removes one.

- **Order:** hard restrictions and mandatory cards, then any Never (including older saved denies), then Ask before, then any Allow, then the older rules and defaults. Ask before is a fresh approval (`user_ask_fresh`): only the person's answer to that one card passes it, in Auto and Full auto too, and the card offers no Always allow. Live admission checks it again, so a Never saved while a card waits stops the call.
- **What a command rule covers:** Ask before and Never cover the command and anything typed after it, in `run_command`, `monitor`, `terminal_run`, `python_execute` and `run_temp_script`, checked for every part of a joined command (`services/tools/command-start.js`, mirrored in `sidecar/ai/tools/command_start.py`; both read `tests/fixtures/command-start-cases.json`). A command the matcher cannot read, such as one with a substitution, asks. So does one that names the ruled command further along the line (`sudo git push`, `if exist x git push`, but also `echo git push`), one that hands a shell or a launcher text to run (`powershell "..."`, `find -exec sh -c`, `GIT_SSH_COMMAND='...'`), one with a brace list where the command or its words stand (`git {push,origin}`), one that has the rule's options in another order or form (`rm -r -f` for `rm -rf`), one that gives a program another name (`git config alias.p push`, `Set-Alias`), and Python or JavaScript, also after `python -c` or `node -e`, that starts programs (`subprocess`, `os.system`, `child_process`). `propose_git_action` has its own card and is not checked here; the turn its Commit button starts asks before push, pull, merge, rebase, reset, amend and force in every run mode. A script file or program that runs the command by itself is not covered, and the page says so: these rules guard against surprises, they are not a sandbox.
- **What Always allow is bound to:** the exact text, run in the project folder, that folder's identity, and where commands ran. For an MCP tool: the server's reviewed configuration and tools. When any of these changes the rule stops applying and shows Needs review. Undo restores the removed record as it was and never renews it.
- **When the file cannot be read:** every command and MCP tool asks, in every project, until it is fixed. The file is not overwritten.
- **A changed MCP server:** approving a server whose configuration or tools changed first drops the older Always allow grants for its tools; if they cannot be dropped, the approval fails.
- **Elsewhere:** the CLI honours Ask and Never and never takes an Allow from this file. Hosted and Team hosts do not load it.

## Pages Jenny makes

An HTML page a model wrote runs in a frame with no origin of its own and a policy that allows no network. No content policy covers WebRTC, so three more things stop it on the desktop. The page's first script removes the WebRTC constructors (`shared/html-artifact-csp.js`). `preload.js` removes them from every frame of the main window, and does nothing else there. The page's header asks for trusted types, which refuses a nested frame's `javascript:` address, where no preload runs (`services/artifact-frame-protocol.js`). A page opened on a paired phone has the first of these only.

## Local pages only the owner may use

A local tool often keeps some buttons for the person, but a click by the `browser` tool looks the same to it. So a page on this PC
that the owner opens by hand in the Browser panel is locked to them, by port (row 285,
plan). The rule is enforced in the main process by `services/browser-use/page-lock.js`.
It is a refusal and never a question, so no approval, run mode, grant or address named in a message lifts it.

Cookies know no port, so the owner's sign-ins on locked local pages are removed before that browser loads a local page Jenny may
use, and a page that shows or calls a locked one stays locked until it has loaded again without it
(`services/browser-use/locked-reach.js`). A click by the owner on another page can open a locked page, but not send it a form. This
PC's own public addresses are refused like private ones.

It limits Jenny's browser, not the port. A command the owner approves, a third-party MCP server, `web_fetch` where the owner lets it
reach this PC, and Computer use in an outside browser the owner granted are governed by their own rules. A port nobody has locked
follows the ordinary browser rules. A tool that must be sure who is asking needs its own secret.

## Where commands run, and the rules that follow it

Row 214 S6. A saved "always allow" that can let a command run (`run_command`, a command prefix, or every tool) records where commands ran when it was given: on this computer, in the isolated copy, or in the synced workspace. It applies only there. Switching the sandbox on, off or to the other mode makes those rules stop applying until the owner allows again in the new place; nothing is deleted. Rules saved before this were stamped once with the profile's setting at upgrade (permission document schema 3, `services/tools/tool-permission-migrations.js`). When the setting cannot be read, no command rule applies and none can be saved.

Removing or changing a rule while a sandboxed command it admitted is still running stops that command, and the result says why (`services/execution/command-bridge.js`). A command a person approved on a card is not affected. A command running directly on this computer is not stopped this way.

A new profile starts with the sandbox on when Docker answers and the sandbox becomes ready at first start; otherwise commands stay on this computer. An existing profile is never changed: when a Docker CLI is installed it is offered the choice once. `JENNY_ENABLE_SANDBOX_DEFAULT_ON=0` turns both off (`services/execution/desktop-sandbox-service.js`, shell config version 63 `commandSandbox.intro`).

## Python Runtime Threat Model

Last reviewed: 2026-12-17

This document is the ground-truth threat model for the
`python_execute` tool (`sidecar/ai/tools/builtins/python_runtime/`).
The public descriptor is currently Windows-only; POSIX implementation notes below
describe the helper's platform behavior, not a shipped POSIX tool exposure.
It tells a reviewer what the sandbox is meant to block, what it is
NOT meant to block, and which risks have been explicitly accepted
as out of scope for this layer.

Trust boundary: **the sandbox is a defence-in-depth layer**, not a
primary security perimeter. The primary perimeter is model output
classification plus the user-approval gate (`sidecar/ai/routing/tool_execution_approval.py`,
`sidecar/ai/routing/auto_approval_scope.py`):

- **Default (Ask, no project folder, `strict_auto_run`, or `paranoid`):** every
  `python_execute` call and every `run_temp_script` call with `language: "python"`
  asks for approval, even if a saved `auto` policy rule exists; only an already
  approved call (or a chat-scoped Python grant where eligible) skips a new prompt.
  A policy `deny` always refuses the call.
- **Auto exception (`auto_runs_without_card` in `sidecar/ai/routing/auto_approval_scope.py`):**
  in **Auto** (`approval_mode == "auto_run"`, non-`paranoid` safety mode, and with
  the `strict_auto_run` feature flag off — `strict_auto_run` defaults to `false`,
  set `JENNY_ENABLE_STRICT_AUTO_RUN=1` to force cards in Auto):
  - `python_execute`, and `run_temp_script` with `language: "python"`, run without
    a card when the turn has a bound project folder and (for `run_temp_script`) `cwd`
    is omitted or resolves inside that bound root.
  - `delete_file` runs without a card only for a non-recursive delete of a regular
    file (never a directory or link) that this turn's workspace mutation journal
    created or edited and whose on-disk signature still matches what the turn last
    wrote (so the turn's change set can restore it, alongside `.jenny/trash`).
  - Everything else (no bound project folder, a directory or link, a path outside
    the folder, a file the turn did not write or that changed externally, an
    unreadable journal, `strict_auto_run`, or `paranoid` safety mode) keeps its
    approval card.
- **Full auto (`services/backend/full-auto-gate.js`):** in the primary Jenny chat
  when Full auto is armed (in `normal` or `strict` safety mode, for turns that
  captured `auto_run`), every approval card except `exit_plan_mode` and `computer`
  is approved without showing a card (deny rules, port refusals, duplicate checks,
  and `paranoid` safety mode still apply).

The sandbox is the last line of defence if the model slips past classification
and runs a hostile payload under Auto/Full auto or an approved card.

### Layers in play

1. **Tool contract** — `sidecar/ai/tools/builtins/python_runtime/tool.py`
   validates the request (allowed modes, size caps) and binds the run's
   authority root before dispatch: the bound workspace root, or, in a chat with
   no project, the run's own scratch directory (`create_scratch_dir`). The tool
   stays offered without a project (manifest `workspace_required: false`), but
   it never runs with a null root: `execute_sandboxed` refuses a null or missing
   root with `CMP-TOOL-0002` ("tools workspace root is not configured", the
   `WorkspaceGuard.require_root` shape) before anything launches (security
   review item 11, 2026-11-02).
2. **Interpreter bootstrap** — `interpreter.py` ensures the managed runtime
   exists under `{userData}/python-runtime/venv` (falling back to
   `~/.companion/python-runtime/venv` if unconfigured) and is owned
   exclusively by Jenny, always started with `-s` (no user site-packages)
   and no user-writable `PYTHONPATH` injection.
3. **Sandbox** — this document. Enforces resource limits and
   process-group containment on the child process.
4. **Exec wrapper** — `_exec_wrapper.py` runs the user script inside
   a subprocess with minimal env and captures stdout/stderr/result
   payload for reporting.
5. **Output filter** — `output.py` truncates stdout, stderr, and
   matplotlib image output before the result ever reaches the model.

### What the sandbox blocks

#### Resource exhaustion

| Limit | Windows | POSIX |
|---|---|---|
| Max child processes | Job Object `JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 5` | Not directly capped; rlimits mitigate tree escape |
| Memory (resident) | Job Object `JOB_OBJECT_LIMIT_PROCESS_MEMORY` **and** aggregate `JOB_OBJECT_LIMIT_JOB_MEMORY` = `memory_limit_mb × 1MB` | `RLIMIT_AS` = same value |
| CPU time | Parent polling deadline | `RLIMIT_CPU` = `timeout_seconds + 5s` grace |
| Wall-clock timeout | Concurrent bounded stdout/stderr readers plus process polling; Job closes on timeout | Same + `RLIMIT_CPU` backstop |
| File-descriptor count | Windows default | `RLIMIT_NOFILE = 256` |
| Core dumps | N/A | `RLIMIT_CORE = 0` (disabled) |

#### Lifetime containment

- **Windows**: the Job Object flag
  `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` guarantees every child and
  grandchild is killed when the Job Object handle is released,
  including on sidecar exit via `atexit`.
- **POSIX**: `preexec_fn` calls `os.setsid()` so the child starts a
  fresh session/process-group. If the tool execution is cancelled or
  times out, `killpg(-pgid, SIGKILL)` cleans up the whole tree; the
  parent-death signal on Linux is not used, so Mac/Linux parity holds.

#### stdout/stderr/output filesystem posture

- Scratch directory is an ephemeral `tempfile.mkdtemp(prefix="jenny-pyexec-")`
  holding the script, the result file and generated output. Cleaned on every
  exit path (success, exception, timeout, a refused root, a pre-set cancel).
- The child's `cwd` is the run's explicit authority root (`execute_sandboxed` in
  `sandbox.py`): the bound workspace root when one exists, otherwise that run's
  scratch directory, bound explicitly as the root (passed as both
  `working_directory` and `work_dir`). The files the runner itself mediates (the
  script, the result JSON and figure images, resolved strictly inside the scratch
  directory in `output.py`) stay contained to it; chart attachments keep flowing
  through the trusted-attachment admission (`trusted_attachments.py`). Per-call
  approval is unchanged.
- `env` is rebuilt from scratch, with no inherited parent env (`_child_environment`):
  `PATH` (the venv interpreter's directory, then `System32` and `SYSTEMROOT` on Windows
  or `/usr/local/bin`, `/usr/bin`, `/bin` on POSIX), `TEMP`, `TMP` and `JENNY_OUTPUT_DIR`
  (all the scratch directory), `MPLCONFIGDIR` (a runtime-owned `.mplconfig` in the venv,
  else scratch), `VIRTUAL_ENV`, and `OPENBLAS_NUM_THREADS`, `OMP_NUM_THREADS`,
  `MKL_NUM_THREADS`, `NUMEXPR_NUM_THREADS` = `1`. Windows adds `SYSTEMROOT`, `WINDIR`
  and `COMSPEC`; POSIX adds `HOME` and `TMPDIR` (scratch) and `LANG`/`LC_ALL` = `C.UTF-8`.
  `JENNY_WORKSPACE_ROOT` names the workspace when one is bound, never the scratch root.
- Wrapper stdout/stderr pipes are drained concurrently and retain at most
  512 KiB aggregate. Overflow terminates the owned process instead of buffering
  to completion; the versioned result JSON is stat/read/decode bounded to 4 MiB.
- `_exec_wrapper.py` caps child capture at 512 KiB per stdout/stderr stream,
  figures at four / 16 million pixels each, and table materialization at eight
  tables, 50 rows, 32 columns, 512 characters per cell, 100,000 characters per
  table, and 500,000 characters aggregate. Expression, error, and traceback
  fields have separate bounded text limits.
- Parent output admission rechecks image/table counts and bytes before reading
  or parsing artifacts. Scratch-cleanup failure emits a structured degradation
  warning and never replaces an otherwise successful tool result.

### What the sandbox does NOT block

These are **accepted risks** given the desktop trust model: Jenny is a
single-user local app; the approval gate is the primary enforcement
point.

#### Arbitrary Python

- The exec wrapper runs user code with full `__builtins__`. `import
  os`, `import subprocess`, `import socket` all work. AST-level
  denylists are intentionally not attempted (`ast.parse` denylists
  are trivial to bypass with `getattr(__builtins__, '__' + 'import'
  + '__')`).
- Impact: a hostile payload can call `os.system`, spawn
  `subprocess.Popen`, open sockets. The resource limits bound
  the blast radius (CPU, memory, fd count, kill-on-parent-exit).
- One mistake guard, not a boundary (2026-12-06, after a model ran
  `taskkill /F /IM python.exe` and ended the sidecar): the policy pre-filter
  (`sidecar/ai/tools/builtins/self_kill_guard.py`, called from
  `sidecar/ai/tools/policy.py`) refuses, before any card, a `python_execute`,
  `run_temp_script`, `run_command`, `monitor` or `terminal_run` call whose
  text ends Jenny's processes by image name or wildcard (python, pythonw,
  electron, jenny), ends this process's parent, or ends Jenny's own PIDs. It
  reads text only; code written to dodge it will. Ending any other program
  stays with the approval card.

#### Filesystem read outside workspace

- The subprocess starts in its authority root (the workspace, or the run's
  scratch directory), but that root is a working directory and containment for
  the runner's own files, not a jail. It can `open('/etc/passwd')` or `open(r'C:\Users\...')`.
- Impact: a hostile payload can exfiltrate files it can read as the
  Jenny user. Mitigation layer: output size cap in `output.py`
  limits what the model sees; tool approval gate limits when the
  payload runs at all.

#### Network

- The subprocess inherits the parent's network namespace. Outbound
  HTTP/DNS/raw sockets work.
- Impact: the model can exfiltrate data by making HTTP requests. No
  URL allowlist; no DNS sinkhole. Acceptable because any approved
  `python_execute` call implicitly already has equivalent authority
  via `curl` through the shell tool with approval.

#### Encoded payload detection

- The sandbox does not attempt to detect obfuscated payloads
  (e.g. base64-decoded code, AST-rewritten code, dynamically
  imported modules). Detection happens at the shell classifier for
  shell-facing decoders; equivalent payload forms inside
  `python_runtime` pass through.
- Mitigation: outside Auto's bound-project scope (or whenever `strict_auto_run`
  or `paranoid` safety mode is active), Python execution asks for approval; in
  Auto inside a bound project or Full auto, user opt-in to that run mode is the
  gate (see the trust boundary above).

#### AST / bytecode restriction

- No RestrictedPython, no `compile()` filter, no bytecode audit.
  `eval`, `exec`, `compile`, `__import__` all present.

#### chroot / container

- No chroot, no container, no sandboxed interpreter. Windows Job
  Objects provide the closest thing to a container on that
  platform; POSIX relies on rlimits + setsid.

### Deferred / follow-up items

The original review recorded these items under
`BACKEND_PROMPT_LIFECYCLE_REVIEW.md` Bundle 5B / 5E. Current priorities and gates
belong to NEXT_STEPS.md; this list does not authorize work.
Hosted policy does not expose `python_execute`, so Docker command isolation is
not a claim about this desktop helper.

- **Network namespace isolation** — would require launching the
  child inside a Linux network namespace or blocking outbound on
  Windows via firewall rules. Out of scope for this pass; the
  approval gate is the current mitigation.
- **Filesystem jail** — bind-mount or `os.chroot` (POSIX); mandatory
  integrity control (Windows). Neither is cheap for a local app;
  deferred.
- **AST-level allowlist** — requires forking the interpreter
  (RestrictedPython) or a bytecode audit. Adds significant
  complexity for marginal safety gain given the approval gate.
- **atexit sweep on sidecar crash** — Windows Job Object handles
  this already; on POSIX the setsid group is orphaned but Jenny's
  main process exit will not auto-kill it. Tracked in review-doc
  finding O12 (cross-platform orphan sweep).

### When to revisit

- A new execution mode lands that widens Python execution beyond the
  single-user local trust model (for example, exposing `python_execute` on
  hosted/Team servers or adding an unattended batch mode without Auto/Full auto
  opt-in). The sandbox would then become the *primary* perimeter and this
  document must be revised before that ships.
- A CVE surfaces in any of: the venv interpreter, matplotlib
  (rendering surface via `MPLCONFIGDIR`), or the tempfile path
  cleanup.
- Platform parity drifts (e.g. Ollama or vLLM Electron-side
  Windows Job Object wrapping lands as part of Bundle 5E — a
  similar preexec_fn / setsid pattern may become the right
  POSIX baseline for those managers too).
