'use strict';

// The one declarative feature-flag table. services/feature-flags.js derives
// every exported list and the defaults from it; nothing else declares a flag.
//
// Row shape: { key, env, default, override?, forceDeny?, dynamicDefault? }
// - key: the flag name in the resolved flags map.
// - env: the JENNY_ENABLE_<env> suffix that sets the default (1/true/yes/on or
//   0/false/no/off; anything else keeps the default).
// - default: the boolean default. Features default ON behind the
//   JENNY_ENABLE_<env>=0 kill switch; a false default is an explicit decision.
// - override: user-overridable in Settings (FEATURE_OVERRIDE_KEYS; a stored
//   override beats the env default).
// - forceDeny: JENNY_ENABLE_<env>=0 also beats a stored override.
// - dynamicDefault: the default is computed from the environment by the named
//   resolver in feature-flags.js; `default` is its fallback.
//
// Order matters: FEATURE_OVERRIDE_KEYS keeps the row order, and
// canonical_m3_rollout must precede the rows that follow it.
// Adding a flag = adding one row in the right section.

const FEATURE_FLAG_ROWS = [
  // ---- User-overridable in Settings (FEATURE_OVERRIDE_KEYS) ----
  { key: 'token_budget', env: 'TOKEN_BUDGET', default: true, override: true },
  { key: 'context_compaction', env: 'CONTEXT_COMPACTION', default: true, override: true },
  { key: 'api_retry', env: 'API_RETRY', default: true, override: true },
  { key: 'skills_system', env: 'SKILLS_SYSTEM', default: true, override: true },
  { key: 'shell_security', env: 'SHELL_SECURITY', default: true, override: true },
  // DEFAULT-OFF: fail-closed classification makes Auto mode chattier, so this stays opt-in.
  { key: 'strict_auto_run', env: 'STRICT_AUTO_RUN', default: false, override: true },
  { key: 'git_tracking', env: 'GIT_TRACKING', default: true, override: true },
  { key: 'pretext_layout', env: 'PRETEXT_LAYOUT', default: true, override: true },
  { key: 'command_palette', env: 'COMMAND_PALETTE', default: true, override: true },
  { key: 'resource_discipline', env: 'RESOURCE_DISCIPLINE', default: true, override: true },
  // Error-surfacing overhaul W7: unified error intake routing (normalize + route
  // every renderer error through one policy table), the EH intake controller
  // (W8+) and the W11 error-center recorder. Default-on since the EH-W12 soak;
  // Settings Advanced / JENNY_ENABLE_ERROR_INTAKE_ROUTING=0 roll back (the raw
  // toast controller stays wired as the rollback surface) until the flag is
  // removed at the end of the cleanup wave (the top_nav_shell precedent), so
  // rollback never needs an env var.
  { key: 'error_intake_routing', env: 'ERROR_INTAKE_ROUTING', default: true, override: true },
  // User-overridable so the idle safety fallback can be disabled without
  // removing its main-process wiring.
  { key: 'unattended_guard', env: 'UNATTENDED_GUARD', default: true, override: true },
  // The owner-triggered Ollama tray-conflict remediation surface (ollamaTray.*
  // IPC: quit the tray app, disable its Startup shortcut, restart the engine).
  // Explicit-click actions only; detection (ollama-tray-conflict.js) stays
  // always-on and unaffected by this flag. Default-ON; user-overridable in
  // Settings so it can be turned off per-user without an env var;
  // JENNY_ENABLE_OLLAMA_TRAY_REMEDIATION=0 rolls back.
  { key: 'ollama_tray_remediation', env: 'OLLAMA_TRAY_REMEDIATION', default: true, override: true },
  // text_spellcheck is user-overridable (Settings > Appearance > "Check
  // spelling as you type") and default-ON; JENNY_ENABLE_TEXT_SPELLCHECK=0 sets
  // the default off while a stored user override still wins.
  //
  // OFF IS NOT A ROLLBACK TO PRE-CHANGE BEHAVIOUR, deliberately. It disables
  // Chromium's spellchecker for the whole default session (see
  // services/main/spellcheck-session-controller.js), so the chat composer also
  // loses the squiggles and correction suggestions it had BEFORE this flag
  // existed -- Chromium spellchecks it by webPreferences default, which is why
  // spellcheck-menu-bridge.js predates this flag. That is the only coherent
  // reading of the user-facing toggle: "check spelling as you type: off" that
  // still underlines your chat message would be a bug. An operator who wants
  // only the DELEGATED menu gone with the composer untouched must revert the
  // change, not set the env var.
  //
  // The DOM keeps its inert spellcheck="true" attributes while off, so flag-off
  // is behaviourally coherent but NOT byte-identical markup.
  { key: 'text_spellcheck', env: 'TEXT_SPELLCHECK', default: true, override: true },
  // Row 84 mic + shortcut (Settings > Dictation); the env var force-denies it.
  { key: 'dictation', env: 'DICTATION', default: true, override: true, forceDeny: true },
  // Row 247 Enhance prompt button beside the mic (Settings > Chat); the env var force-denies it.
  { key: 'prompt_enhance', env: 'PROMPT_ENHANCE', default: true, override: true, forceDeny: true },
  // Row 86 "While you were away" digests in the Jenny chat: DEFAULT-OFF for
  // everyone (owner, 2026-11-02), the user turns them on in Settings; the env
  // var force-denies them.
  { key: 'primary_digests', env: 'PRIMARY_DIGESTS', default: false, override: true, forceDeny: true },
  // Row 122 before and after pictures of the pages a turn changed (Settings >
  // Appearance > Chat layout). Off takes no pictures and shows none.
  { key: 'change_pictures', env: 'CHANGE_PICTURES', default: true, override: true },
  // Row 236 W4.3b: a modified page's After and Before pictures render in two hidden windows at once
  // (=0: one after the other, as before). Env-only; a busy second window falls back to serial.
  { key: 'change_pictures_parallel_capture', env: 'CHANGE_PICTURES_PARALLEL_CAPTURE', default: true },

  // ---- Internal, env-only (no Settings toggle) ----
  // Row 270: the "Worked for" line under a reply of a minute or more. =0 draws none.
  { key: 'run_timeline', env: 'RUN_TIMELINE', default: true },
  // Row 278: bookmarks on messages and their tab in the Chats sidebar. =0 hides both and keeps stored bookmarks.
  { key: 'message_bookmarks', env: 'MESSAGE_BOOKMARKS', default: true },
  // Environment OFF cannot be overridden by stored preferences.
  { key: 'session_runtime', env: 'SESSION_RUNTIME', default: true, forceDeny: true },
  // Full cumulative `aggregate` values on live delta frames. Checkpoints avoid
  // frames x final_length serialization growth and keep background-session
  // deltas under the buffered-bytes cap.
  { key: 'aggregate_checkpoints', env: 'AGGREGATE_CHECKPOINTS', default: true },
  // Emits proven append edits plus periodic snapshots. DEFAULT-ON since
  // 2026-10-05 (owner); consumers discriminate per entry unconditionally, so
  // edit and snapshot shapes coexist. Still owed: a trace crossing the
  // truncation cap and `npm run smoke:gui`. =0 rolls back to full snapshots.
  { key: 'reasoning_wire_deltas', env: 'REASONING_WIRE_DELTAS', default: true },
  // Default-off automation list/read tools.
  { key: 'tools_automations_enabled', env: 'TOOLS_AUTOMATIONS', default: false },
  // The workspace_present presentation tool; =0 leaves it unregistered
  // (byte-identical to flag-off behavior).
  { key: 'tools_workspace_present_enabled', env: 'TOOLS_WORKSPACE_PRESENT', default: true },
  // The preview_test workspace HTML tester; =0 leaves it unregistered.
  { key: 'tools_preview_test_enabled', env: 'TOOLS_PREVIEW_TEST', default: true },
  // The model-driven `browser` tool (row 114). On here, but each chat's Browser switch defaults off
  // (DEFAULT_OFF_FAMILIES in tools/tool-surface-families.js); =0 leaves the tool unregistered.
  { key: 'tools_browser_use_enabled', env: 'TOOLS_BROWSER_USE', default: true },
  // Row 197: run_view_look and run_view_restart, the Live tab's tools; offered only to a chat whose project has a
  // confirmed run command (backend/run-view-tool-gate.js), and off with live_run_view. =0 leaves both unregistered.
  { key: 'tools_run_view_enabled', env: 'TOOLS_RUN_VIEW', default: true },
  // Row 196: the `computer` tool, the real mouse and keyboard in programs the owner grants. On here, but each chat's
  // Computer switch defaults off (DEFAULT_OFF_FAMILIES); Windows only. =0 leaves the tool unregistered.
  { key: 'tools_computer_use_enabled', env: 'TOOLS_COMPUTER_USE', default: true },
  // view_picture: the model may look again at a picture attached earlier (backend/chat-picture-tool-gate.js). =0 hides it.
  { key: 'tools_view_picture', env: 'TOOLS_VIEW_PICTURE', default: true },
  // Row 238: dataset_inspect and dataset_query, read-only SQL over large data files. =0 leaves both unregistered.
  { key: 'tools_dataset_enabled', env: 'TOOLS_DATASET', default: true },
  // The `verify` tool, which lets the model run one of the user's own saved
  // Workspace Test Runner configurations. DEFAULT-OFF pending owner sign-off;
  // =1 registers it (flag-off: the tool is not registered and never reaches the
  // manifest-derived contract).
  { key: 'tools_verify_enabled', env: 'TOOLS_VERIFY', default: false },
  // The image_generate local image tool; =0 leaves it unregistered.
  { key: 'tools_image_generate_enabled', env: 'TOOLS_IMAGE_GENERATE', default: true },
  // Row 127: image_generate on a ComfyUI model set (Jenny starts the user's ComfyUI per image); =0 refuses those sets.
  { key: 'image_comfyui_enabled', env: 'IMAGE_COMFYUI', default: true },
  // The consolidated `home` tool (calendar, reminders, read-only scratchpad); =0 unregisters it.
  { key: 'tools_home_enabled', env: 'TOOLS_HOME', default: true },
  // Row 97 suggest_next_step card tool; =0 unregisters it.
  { key: 'tools_next_step_enabled', env: 'TOOLS_NEXT_STEP', default: true },
  // Durable model-authored Open Loops tasks (task_board); =0 removes the tool from both catalogs.
  { key: 'tools_task_board_enabled', env: 'TOOLS_TASK_BOARD_ENABLED', default: true },
  // The model's read/append/replace access to the per-project note (project_notes);
  // =0 removes it from both catalogs.
  { key: 'tools_project_notes_enabled', env: 'TOOLS_PROJECT_NOTES_ENABLED', default: true },
  // Row 69: the one profile-wide Jenny chat (=0: none is created, existing ones stay).
  { key: 'primary_chat', env: 'PRIMARY_CHAT', default: true },
  // sessions_list/session_status/session_transcript/session_stop.
  { key: 'tools_session_directory_enabled', env: 'TOOLS_SESSION_DIRECTORY_ENABLED', default: true },
  // Row 70: a finished background job that settles mid-turn is pushed to the live turn.
  { key: 'background_job_notices', env: 'BACKGROUND_JOB_NOTICES', default: true },
  // Row 186: an approval card nobody answered waits for the owner for up to 7 days (=0: it times out as before).
  { key: 'deferred_approvals', env: 'DEFERRED_APPROVALS', default: true },
  // Row 180: a message sent while a turn works is taken at the model's next tool-loop step (=0: offers refused).
  { key: 'mid_turn_steer', env: 'MID_TURN_STEER', default: true },
  // Row 212: a ChatGPT or API-key chat answers beside a chat on the loaded model
  // (services/backend/turn-stack-slot.js). JENNY_ENABLE_TWO_MODEL_STREAMING=0 makes it wait and switch models.
  { key: 'two_model_streaming', env: 'TWO_MODEL_STREAMING', default: true },
  // Default-on kill switches. Row 76 (plan PRIMARY_CHAT_CONTROLS_2026-10-25.md):
  // the primary's standing launch permission, activity log and Pause/Reset/Forget
  // controls; row 88: settings_get/settings_change; row 94: chat_organize/
  // chat_configure, P2 project_create/projects_list and the propose_session fork,
  // P3 app_view, P4 session_export and the terminal_read/terminal_run pair;
  // row 85: schedule_list/schedule_change and fired checks; row 87: the Jenny
  // chat's per-action rules.
  { key: 'primary_launch_permission', env: 'PRIMARY_LAUNCH_PERMISSION', default: true },
  { key: 'primary_activity_log', env: 'PRIMARY_ACTIVITY_LOG', default: true },
  { key: 'primary_chat_controls', env: 'PRIMARY_CHAT_CONTROLS', default: true },
  { key: 'primary_settings_writes', env: 'PRIMARY_SETTINGS_WRITES', default: true },
  { key: 'primary_chat_manage', env: 'PRIMARY_CHAT_MANAGE', default: true },
  { key: 'primary_chat_placement', env: 'PRIMARY_CHAT_PLACEMENT', default: true },
  { key: 'primary_app_view', env: 'PRIMARY_APP_VIEW', default: true },
  { key: 'primary_chat_export', env: 'PRIMARY_CHAT_EXPORT', default: true },
  // Full auto (plan PRIMARY_FULL_AUTO_2026-11-08.md): the armed state over the Jenny chat's Auto mode;
  // =0 refuses arming and the armed read. Also off when primary_chat is off.
  { key: 'primary_full_auto', env: 'PRIMARY_FULL_AUTO', default: true },
  { key: 'terminal_tools', env: 'TERMINAL_TOOLS', default: true },
  { key: 'primary_scheduled_checks', env: 'PRIMARY_SCHEDULED_CHECKS', default: true },
  { key: 'primary_action_rules', env: 'PRIMARY_ACTION_RULES', default: true },
  // Kill switch for agentic memory v2: the sidecar-owned `memory` tool
  // (managed-sidecar `tools_memory_enabled` derives from it), later reflection
  // and episodic recall; =0 removes the tool from the managed-sidecar catalog.
  // The user's memory toggles (pause, ask before saving) are separate and ride
  // each request.
  { key: 'memory_v2_enabled', env: 'MEMORY_V2', default: true },
  // Kill switches only. Row 78: =0 hides API-key providers and hands no key to the sidecar
  // (keys stay stored); row 82: =0 stops every IDE hot-exit backup read/write.
  { key: 'api_providers', env: 'API_PROVIDERS', default: true },
  // Row 123 slice 1f-1: off registers no team IPC, loads no services/team module,
  // reads nothing under <userData>/team/, opens no team connection and hides the
  // Settings > Team section. DEFAULT-ON (owner, 2026-11-15; it was off from the
  // 1.7.0 cut of 2026-11-10 until then); JENNY_ENABLE_TEAM=0 is the kill switch.
  { key: 'team', env: 'TEAM', default: true },
  // Row 123 slice 6-5: kill switch for model sharing on the member side; =0 answers every model method
  // team_model_sharing_off and builds, reads and sends nothing. The host's own switch is a separate setting.
  { key: 'team_model_sharing', env: 'TEAM_MODEL_SHARING', default: true },
  // Row 229: Desktop Remote Control. The flag is on so Settings can show the page; the owner's own switch
  // (shell config remoteControl.enabled) is off on a fresh install. =0 beats everything: no listener, no
  // tray, no IPC answers, and nothing under services/remote/ is loaded.
  { key: 'remote_control', env: 'REMOTE_CONTROL', default: true, forceDeny: true },
  // Row 288: offline Wikipedia. Default ON so the Settings > Tools section shows; the owner's own switch
  // (shell config wikipedia.enabled) is separate and off on a fresh install. =0 beats everything: no process, no tools.
  { key: 'offline_wikipedia', env: 'OFFLINE_WIKIPEDIA', default: true, forceDeny: true },
  { key: 'ide_hot_exit', env: 'IDE_HOT_EXIT', default: true },
  // Row 230: the cold-chat tool trim and the per-conversation prompt_cache_key.
  { key: 'context_cold_trim', env: 'CONTEXT_COLD_TRIM', default: true },
  { key: 'prompt_cache_key', env: 'PROMPT_CACHE_KEY', default: true },
  // Row 58 W4 hybrid (vector + lexical) memory recall: adds the vector leg and
  // lets the conversation index pump embed memories. DEFAULT-OFF until the
  // owner's real-model qualification; =1 turns it on.
  { key: 'memory_hybrid_recall', env: 'MEMORY_HYBRID_RECALL', default: false },
  // Every OS toast (replies, failures, permissions, questions, reminders).
  // DEFAULT-ON, off for quiet agent launches; Settings owns the user switch.
  { key: 'desktop_notifications', env: 'DESKTOP_NOTIFICATIONS', default: true, dynamicDefault: 'agent_quiet_off' },
  // The window.__jennyAgent automation surface and DEBUG-level renderer log
  // forwarding. Defaults on under the agent/dev launcher (JENNY_AGENT_DEV) and
  // off everywhere else.
  { key: 'agent_test_hooks', env: 'AGENT_TEST_HOOKS', default: false, dynamicDefault: 'agent_dev' },
  // The dev-only surface-effect review gallery (Background Effects v3, packet
  // S5): a full-screen overlay for visually reviewing a background effect with
  // pinned parameters (effect / palette / motion / phase / energy / pointer /
  // viewport / DPR / seed / tier). Nav-unlinked: no Settings entry point and no
  // keyboard shortcut; opened only programmatically via
  // window.__jennySurfaceGallery.open() from a dev/owner review session.
  // Defaults on under the agent/dev launcher (JENNY_AGENT_DEV) and off
  // everywhere else, same as agent_test_hooks, so it never ships reachable in
  // an end-user build. =1 opts in for an owner review session outside the
  // agent/dev launcher.
  { key: 'surface_effect_gallery', env: 'SURFACE_EFFECT_GALLERY', default: false, dynamicDefault: 'agent_dev' },
  // Kill switch for the boot curtain's starfield (a short swirl that collapses
  // into the wordmark once the shell is ready). The per-user choice is the
  // persisted Settings > Appearance > "Startup animation" toggle, so this stays
  // env-only; =0 rolls back to the plain curtain (no stars, no minimum hold).
  { key: 'startup_animation', env: 'STARTUP_ANIMATION', default: true },
  // The workspaceGit.* SCM-foundation IPC namespace + the Tier-2 Source Control
  // IDE slice (panel, tree decorations, diff-vs-HEAD, statusbar branch chip).
  // Default-on after the slice soaked.
  { key: 'workspace_git', env: 'WORKSPACE_GIT', default: true },
  // The Tier-3 keyword code-search context backend task: a bounded
  // keyword/substring search over the workspace root spliced into chat context
  // so the model can cite real file:line locations. Plain keyword grounding --
  // NOT embeddings or semantic Q&A. Default-ON now that the IDE is mature. Also
  // gated by the include_codebase_context context-pref (default-on).
  { key: 'workspace_codebase_context', env: 'WORKSPACE_CODEBASE_CONTEXT', default: true },
  // The Tier-3 "implicit active-file context + @-mentions" feature: the active
  // editor file's cursor-region slice (shown via a removable composer chip) plus
  // @-mentioned file contents are spliced into chat context per turn.
  // Default-ON for real-world soak now that the viability gate (deterministic
  // context-budget trimmer + large-file "too large to auto-context" signal,
  // 6c1cd33) is satisfied. When on, the in-composer chip defaults to active for
  // the session.
  { key: 'workspace_active_file_context', env: 'WORKSPACE_ACTIVE_FILE_CONTEXT', default: true },
  // The Workspace IDE Test Runner: headless execution of a project's own test
  // commands (own process + real exit code, run through a shell) feeding a Home
  // dashboard trend widget AND the IDE bottom-panel "Test Runner" view (config
  // authoring + live run/abort). DEFAULT-ON now that the authoring UI + live
  // panel have landed.
  { key: 'workspace_test_runner', env: 'WORKSPACE_TEST_RUNNER', default: true },
  // Shared Test Runner monitor; model awareness remains a separate, deferred gate.
  { key: 'activity_monitor', env: 'ACTIVITY_MONITOR', default: false },
  // Provider-aware prompt caching and bounded deferred tool search are runtime
  // policy, not routine user preferences. Both remain default-on with an
  // environment-only rollback switch.
  { key: 'prompt_cache', env: 'PROMPT_CACHE', default: true },
  { key: 'tool_search', env: 'TOOL_SEARCH', default: true },
  // Row 41: the passive bring-your-own embedding index over the knowledge
  // folders. Local and offline, so DEFAULT-ON; inert until the user picks an
  // embedding GGUF in Settings. =0 stops the scheduler and the embedder and
  // withdraws the sidecar catalog config.
  { key: 'semantic_catalog', env: 'SEMANTIC_CATALOG', default: true },
  // Settled-root markdown->HTML memoization in the thread-DOM renderer (finding
  // #3): unchanged settled roots reuse a cached article-markup string instead of
  // rebuilding it every full render. =0 rolls back to always-rebuild-fresh
  // (byte-identical output either way).
  { key: 'thread_root_markup_memo', env: 'THREAD_ROOT_MARKUP_MEMO', default: true },
  // The Workspace Chat Dock: the live chat transcript + active-turn deck +
  // composer subtree relocated into a full-height side column of the Workspace
  // IDE (relocation, not duplication -- the one always-alive chat controller
  // keeps driving the moved nodes). =0 is byte-identical: nodes never leave
  // #chatView, main-chat approval-lock unchanged.
  { key: 'ide_chat_dock', env: 'IDE_CHAT_DOCK', default: true },
  // The turn-finalization verification gate (sidecar routing/verification_gate.py)
  // that runs the user's designated Test Runner configuration after a typed file
  // mutation and hands a failing verdict back to the model. It also requires
  // tools_verify_enabled, since the gate reaches the Test Runner through the
  // `verify` tool. The gate can never prevent a turn from completing: a failing
  // or unrunnable gate becomes one honest sentence on the model's own response.
  // DEFAULT-OFF pending owner sign-off; =1 to try it.
  { key: 'verification_gate', env: 'VERIFICATION_GATE', default: false },
  // Per-session chat egress gate. Default-on with env-only rollback.
  { key: 'session_offline_lockdown', env: 'SESSION_OFFLINE_LOCKDOWN', default: true },
  // The managed llama-server product surface: speculative-decoding launch args,
  // the per-model Engine/MTP controls in the Model library (row pills + Tune
  // drawer Engine section), and the `engines.updateSettings {acceleration,
  // managed}` keys. DEFAULT-ON since 2026-09-01; =0 rolls back byte-identical
  // (no probe, no args, no DOM).
  { key: 'llama_server_acceleration', env: 'LLAMA_SERVER_ACCELERATION', default: true },
  // Row 142: a model the bundled llama-server cannot read launches on the newest
  // trusted build that can (services/main/llama-server-runtime-choice.js); =0
  // keeps every launch on the saved or bundled build and refuses runtime folders.
  { key: 'auto_runtime_pick', env: 'AUTO_RUNTIME_PICK', default: true },
  // Row 143: audio and video attachments offered by what the model can take
  // (composer gate + intake); =0 keeps images as the only attachable media.
  { key: 'media_attachments', env: 'MEDIA_ATTACHMENTS', default: true },
  // Row 54: the managed NInfer runtime for an eligible RTX 5090. With the flag
  // off there is no nvidia-smi probe for NInfer, no NInfer IPC data and no
  // NInfer DOM. Not user-overridable.
  { key: 'ninfer', env: 'NINFER', default: true },
  // Row 200: the managed Strata runtime (Inkling 2 Mini) over the owner's own
  // Strata install. With the flag off there is no install probe, no Strata IPC
  // data and no Strata DOM. Not user-overridable.
  { key: 'strata', env: 'STRATA', default: true },
  // Row 102: allowlisted read-only shell commands run without an approval card,
  // in Plan and Propose too; =0 restores the ask-first behaviour.
  { key: 'read_only_commands', env: 'READ_ONLY_COMMANDS', default: true },
  // Row 121: Follow Jenny. Workspace shows a file while the model writes it (a
  // read-only draft tab, the chat row's four-line tail); =0 restores the 4 KB
  // argument preview and removes the draft, the tail and the status-bar switch.
  { key: 'follow_jenny', env: 'FOLLOW_JENNY', default: true },
  // Sketch blocks: the system prompt teaches the sketch grammar (Settings > Chat >
  // Drawing instructions picks which text); =0 puts back the one Mermaid line.
  { key: 'sketch_blocks', env: 'SKETCH_BLOCKS', default: true },
  // Row 150: project boards (the Board tab, the board store and its IPC). On by default
  // since the owner's decision D27 (2026-11-14); =0 leaves no Board tab, no board IPC and
  // no startup read.
  { key: 'project_boards', env: 'PROJECT_BOARDS', default: true },
  // Row 179: a cloud primary keeps the picked local subagent engine (NInfer or
  // llama-server) running for its delegate children (services/backend/local-subagent-engine.js).
  // Inert until a model is picked; =0 restores "a cloud load stops every managed server".
  { key: 'local_subagent_engine', env: 'LOCAL_SUBAGENT_ENGINE', default: true },
  // Row 224 C4: while the agent's lsp tools are on, an edit_file / write_file result lists the
  // written file's language-server errors (the sidecar reads it from feature_flags); =0 leaves it out.
  { key: 'lsp_edit_diagnostics', env: 'LSP_EDIT_DIAGNOSTICS', default: true },
  // Row 220: an edit_file / write_file result says when the written Python or JSON file does not
  // parse (read by the sidecar tool subprocess, no app involved); =0 leaves it out.
  { key: 'edit_syntax_check', env: 'EDIT_SYNTAX_CHECK', default: true },
  // Rows 96-97 (2026-11-01): live test-run progress, cross-process work leases on run_command.
  { key: 'test_progress', env: 'TEST_PROGRESS', default: true },
  { key: 'work_leases', env: 'WORK_LEASES', default: true },
  // Row 138: live output tail for a running background command (live-output.json beside status.json).
  { key: 'background_live_output', env: 'BACKGROUND_LIVE_OUTPUT', default: true },
  // Row 178: the chat's Terminal side panel (the Workspace's terminals in the chat); =0 removes the More-menu entry and Ctrl+`.
  { key: 'chat_terminal_panel', env: 'CHAT_TERMINAL_PANEL', default: true },
  // Row 197: the chat's Live tab (the project's own program in its own window, shown live);
  // =0 hides the tab and every run-view call answers `disabled`.
  { key: 'live_run_view', env: 'LIVE_RUN_VIEW', default: true },
  // Row 224: the project's environment (a `.env` or a confirmed setup script) applied to
  // the terminal, Run tasks and the test runner; =0 gives every spawn the base environment
  // and never starts the jenny-toolchain helper for it.
  { key: 'project_env', env: 'PROJECT_ENV', default: true },
  // Row 244: the owner's own scripts from a project's .jenny/hooks.json, each run only after the
  // owner reviewed its exact contents. Desktop only. =0 runs none and hides the Settings group.
  { key: 'project_hooks', env: 'PROJECT_HOOKS', default: true, forceDeny: true },
  // Row 224 C1: language servers for a Workspace project (found on PATH, never downloaded),
  // run inside the jenny-toolchain helper after the owner confirmed the project's tooling.
  // =0 starts none.
  { key: 'ide_lsp', env: 'IDE_LSP', default: true },
  // Row 224 C5: the Workspace debugger (adapters found on the machine, never downloaded),
  // started in the jenny-toolchain helper after the same project-tooling grant. =0 starts none.
  { key: 'ide_debug', env: 'IDE_DEBUG', default: true },
  // Row 282: Jenny's `debug_read` tool, which reads what the Debug tab loaded at a pause and only for a model
  // on this PC. =0 offers it to no turn.
  { key: 'ide_debug_read', env: 'IDE_DEBUG_READ', default: true },
  // Row 224 Track D: a project's dev container, made by the owner's own `devcontainer` CLI and
  // Docker (found, never downloaded) after the owner confirmed its config. =0 opens none and
  // every Workspace process runs on this PC.
  { key: 'devcontainer', env: 'DEVCONTAINER', default: true },
  // Row 224 setup check: Settings > "Tools on this PC", one read-only list of the tools the
  // Workspace can use, found on this PC without starting any of them. =0 searches nothing.
  { key: 'ide_setup_check', env: 'IDE_SETUP_CHECK', default: true },
  // Row 233: boot the sidecar runtime unloaded in parallel with managed GPU servers so
  // non-inference features are usable immediately; =0 restores blocking startup model join.
  { key: 'decoupled_startup_load', env: 'DECOUPLED_STARTUP_LOAD', default: true },
  // Row 236 W2.4: the sidecar keeps recently scored float32 vector matrices (knowledge,
  // conversation and memory search) in one 128 MiB cache; =0 scores straight from SQLite.
  { key: 'vector_matrix_cache', env: 'VECTOR_MATRIX_CACHE', default: true },
  // Row 236 W4.3: the builtin tool subprocess stores checkpoint snapshots over 256 KiB
  // gzipped (.bak.gz); =0 writes plain .bak again (gzip snapshots stay readable).
  { key: 'backup_gzip', env: 'BACKUP_GZIP', default: true },
  // Row 236 W2.1: a cold reopen of a long chat mounts the newest articles and every pinned one,
  // and the older settled ones as virtualizer shells it rebuilds on scroll or find; =0 mounts all.
  { key: 'chat_tail_first_reopen', env: 'CHAT_TAIL_FIRST_REOPEN', default: true },
  // Row 214 S3/Q7: the model's read_file, grep_search and glob_files leave out a project's .env
  // and key files (services/tools/sensitive-paths.json, core tier), and a write or edit of one
  // shows "contents hidden" in the approval card, the Changes panel and the tool result. =0
  // reads and shows them as before.
  { key: 'sensitive_path_guard', env: 'SENSITIVE_PATH_GUARD', default: true },
  // Row 214 S4: the command sandbox's isolated copy and synced mirror leave out the same .env
  // and key files and say how many; the .env variables still reach the command (row 224 D3).
  // =0 copies every file again.
  { key: 'sandbox_omit_sensitive', env: 'SANDBOX_OMIT_SENSITIVE', default: true },
  // Row 214 S6/Q3: a new profile starts with the command sandbox on when Docker is found, and
  // an existing profile with it off sees the choice once. =0 starts new profiles on the host
  // and shows no notice.
  { key: 'sandbox_default_on', env: 'SANDBOX_DEFAULT_ON', default: true },
  // Row 257 Wave 0: Desktop subagent A+B controls (independently negotiated with sidecar; =0 disables each).
  { key: 'subagent_stop', env: 'SUBAGENT_STOP', default: true, forceDeny: true },
  { key: 'subagent_message', env: 'SUBAGENT_MESSAGE', default: true, forceDeny: true },
  // Row 257 1E: a finished helper wakes its parent chat (also needs Settings > Chat > Wake Jenny when helpers finish).
  { key: 'subagent_auto_wake', env: 'SUBAGENT_AUTO_WAKE', default: true, forceDeny: true },
  // Row 257 1F: background helpers (a delegate task's `background: true`) on the unified runtime; off runs them in the foreground.
  { key: 'subagent_background', env: 'SUBAGENT_BACKGROUND', default: true, forceDeny: true },
  // Row 257 Wave 1: children run as durable hidden 'helper' sessions on the session runtime (on since
  // checkpoint 1F; =0 returns read helpers to the sidecar's in-process path).
  { key: 'subagent_unified_runtime', env: 'SUBAGENT_UNIFIED_RUNTIME', default: true, forceDeny: true },
  // Row 257 Wave 3: follow up with a finished helper as its next attempt (exact copy of its transcript, or fresh).
  { key: 'subagent_resume', env: 'SUBAGENT_RESUME', default: true, forceDeny: true },
  // Row 257 Wave 3: Jenny (the model) may resume a finished helper exactly (`delegate` task `resume`); also needs
  // Settings > Chat > Helpers "Let Jenny resume helpers".
  { key: 'subagent_model_resume', env: 'SUBAGENT_MODEL_RESUME', default: true, forceDeny: true },
  // Row 257 Wave 4: helpers that write, in a Git worktree of their own or (after the owner confirms) in the project
  // folder; also needs Settings > Chat > Helpers "Let helpers edit files".
  { key: 'subagent_write_helpers', env: 'SUBAGENT_WRITE_HELPERS', default: true, forceDeny: true },
  // Row 257 Wave 5: reusable specialists (built-in, project and personal), approved by content hash.
  { key: 'subagent_specialists', env: 'SUBAGENT_SPECIALISTS', default: true, forceDeny: true },
  // Row 257 Wave 6: a helper started with a redacted, frozen copy of the chat.
  { key: 'subagent_context_fork', env: 'SUBAGENT_CONTEXT_FORK', default: true, forceDeny: true },
  // Row 257 Wave 6: helpers of one run may message each other; also needs "Let helpers message each other".
  { key: 'subagent_sibling_messaging', env: 'SUBAGENT_SIBLING_MESSAGING', default: true, forceDeny: true },
  // Row 286: a helper that only reads may search and read the web; also needs "Let helpers use the web".
  { key: 'subagent_web', env: 'SUBAGENT_WEB', default: true, forceDeny: true },
  // Row 286: a helper in its own worktree may run commands there; also needs "Let helpers run commands".
  { key: 'subagent_commands', env: 'SUBAGENT_COMMANDS', default: true, forceDeny: true },
  // Row 286: Jenny may put a Merge card in the chat for a writing helper's edits; only the owner's click merges.
  { key: 'subagent_merge_proposals', env: 'SUBAGENT_MERGE_PROPOSALS', default: true, forceDeny: true },
  // Row 280: on-demand "Where we left off" personal project recap in the Project tab; =0 hides it.
  { key: 'project_recap', env: 'PROJECT_RECAP', default: true, forceDeny: true },
  // Row 281: save a chat workflow as a personal or project skill, and create/edit/delete skills in Settings; =0 hides it.
  { key: 'save_skill', env: 'SAVE_SKILL', default: true, forceDeny: true },
  // Row 284: point at an element in the Workspace HTML preview to inspect its HTML/CSS source and ask Jenny for a change; =0 hides it.
  { key: 'preview_point_to_edit', env: 'PREVIEW_POINT_TO_EDIT', default: true, forceDeny: true },
  // Row 289: "Explain this" on a waiting permission card, a side request that never enters the chat; =0 hides it.
  { key: 'approval_explain', env: 'APPROVAL_EXPLAIN', default: true, forceDeny: true },
];

const FEATURE_FLAG_TABLE = Object.freeze(FEATURE_FLAG_ROWS.map((row) => Object.freeze(row)));

// Retired flags whose JENNY_ENABLE_* name is still ACCEPTED AND IGNORED until
// the listed release, so a leftover operator setting stays harmless: no flag
// key is emitted and nothing reads the env var. Drop each entry at removeIn.
const RETIRED_FEATURE_FLAG_ENV_KEYS = Object.freeze({
  // 2026-12-10 Row 235 W3.1: retired dead default-off flag (agent_progress_durable)
  // and graduated Cohorts A / non-canonical B / C (36 default-ON flags).
  agent_progress_durable: Object.freeze({ env: 'JENNY_ENABLE_AGENT_PROGRESS_DURABLE', removeIn: '2.1.0' }),
  shell_noninteractive_env: Object.freeze({ env: 'JENNY_ENABLE_SHELL_NONINTERACTIVE_ENV', removeIn: '2.1.0' }),
  shell_head_tail_output: Object.freeze({ env: 'JENNY_ENABLE_SHELL_HEAD_TAIL_OUTPUT', removeIn: '2.1.0' }),
  loop_result_aware_signature: Object.freeze({ env: 'JENNY_ENABLE_LOOP_RESULT_AWARE_SIGNATURE', removeIn: '2.1.0' }),
  edit_match_fallbacks: Object.freeze({ env: 'JENNY_ENABLE_EDIT_MATCH_FALLBACKS', removeIn: '2.1.0' }),
  compaction_reject_truncated_summary: Object.freeze({ env: 'JENNY_ENABLE_COMPACTION_REJECT_TRUNCATED_SUMMARY', removeIn: '2.1.0' }),
  compaction_recall_tool: Object.freeze({ env: 'JENNY_ENABLE_COMPACTION_RECALL_TOOL', removeIn: '2.1.0' }),
  compaction_touched_files: Object.freeze({ env: 'JENNY_ENABLE_COMPACTION_TOUCHED_FILES', removeIn: '2.1.0' }),
  fetch_main_content: Object.freeze({ env: 'JENNY_ENABLE_FETCH_MAIN_CONTENT', removeIn: '2.1.0' }),
  grep_grouped_output: Object.freeze({ env: 'JENNY_ENABLE_GREP_GROUPED_OUTPUT', removeIn: '2.1.0' }),
  multiplexer: Object.freeze({ env: 'JENNY_ENABLE_MULTIPLEXER', removeIn: '2.1.0' }),
  chat_cancel: Object.freeze({ env: 'JENNY_ENABLE_CHAT_CANCEL', removeIn: '2.1.0' }),
  phase_events: Object.freeze({ env: 'JENNY_ENABLE_PHASE_EVENTS', removeIn: '2.1.0' }),
  workspace_manifest: Object.freeze({ env: 'JENNY_ENABLE_WORKSPACE_MANIFEST', removeIn: '2.1.0' }),
  repo_delta_resume: Object.freeze({ env: 'JENNY_ENABLE_REPO_DELTA_RESUME', removeIn: '2.1.0' }),
  session_journal: Object.freeze({ env: 'JENNY_ENABLE_SESSION_JOURNAL', removeIn: '2.1.0' }),
  web_search_providers: Object.freeze({ env: 'JENNY_ENABLE_WEB_SEARCH_PROVIDERS', removeIn: '2.1.0' }),
  source_citations: Object.freeze({ env: 'JENNY_ENABLE_SOURCE_CITATIONS', removeIn: '2.1.0' }),
  knowledge_layer: Object.freeze({ env: 'JENNY_ENABLE_KNOWLEDGE_LAYER', removeIn: '2.1.0' }),
  prefill_progress: Object.freeze({ env: 'JENNY_ENABLE_PREFILL_PROGRESS', removeIn: '2.1.0' }),
  home_usage_stats: Object.freeze({ env: 'JENNY_ENABLE_HOME_USAGE_STATS', removeIn: '2.1.0' }),
  session_model_titles: Object.freeze({ env: 'JENNY_ENABLE_SESSION_MODEL_TITLES', removeIn: '2.1.0' }),
  team_titles: Object.freeze({ env: 'JENNY_ENABLE_TEAM_TITLES', removeIn: '2.1.0' }),
  model_catalog_guard: Object.freeze({ env: 'JENNY_ENABLE_MODEL_CATALOG_GUARD', removeIn: '2.1.0' }),
  no_silent_model_pull: Object.freeze({ env: 'JENNY_ENABLE_NO_SILENT_MODEL_PULL', removeIn: '2.1.0' }),
  vram_load_check: Object.freeze({ env: 'JENNY_ENABLE_VRAM_LOAD_CHECK', removeIn: '2.1.0' }),
  scheduled_check_model_floor: Object.freeze({ env: 'JENNY_ENABLE_SCHEDULED_CHECK_MODEL_FLOOR', removeIn: '2.1.0' }),
  gguf_companions: Object.freeze({ env: 'JENNY_ENABLE_GGUF_COMPANIONS', removeIn: '2.1.0' }),
  docx_page_view: Object.freeze({ env: 'JENNY_ENABLE_DOCX_PAGE_VIEW', removeIn: '2.1.0' }),
  file_map_components: Object.freeze({ env: 'JENNY_ENABLE_FILE_MAP_COMPONENTS', removeIn: '2.1.0' }),
  data_usage_page: Object.freeze({ env: 'JENNY_ENABLE_DATA_USAGE_PAGE', removeIn: '2.1.0' }),
  session_directory_tool_gate: Object.freeze({ env: 'JENNY_ENABLE_SESSION_DIRECTORY_TOOL_GATE', removeIn: '2.1.0' }),
  session_message_wake: Object.freeze({ env: 'JENNY_ENABLE_SESSION_MESSAGE_WAKE', removeIn: '2.1.0' }),
  background_job_wake: Object.freeze({ env: 'JENNY_ENABLE_BACKGROUND_JOB_WAKE', removeIn: '2.1.0' }),
  child_auto_resume: Object.freeze({ env: 'JENNY_ENABLE_CHILD_AUTO_RESUME', removeIn: '2.1.0' }),
  helper_worktrees: Object.freeze({ env: 'JENNY_ENABLE_HELPER_WORKTREES', removeIn: '2.1.0' }),
  absolute_path_links: Object.freeze({ env: 'JENNY_ENABLE_ABSOLUTE_PATH_LINKS', removeIn: '2.1.0' }),
  // 2026-12-10 Row 235 W4.1: retired canonical timeline & wire rollout flags (unconditional).
  canonical_m3_rollout: Object.freeze({ env: 'JENNY_ENABLE_CANONICAL_M3_ROLLOUT', removeIn: '2.1.0' }),
  canonical_turn_events: Object.freeze({ env: 'JENNY_ENABLE_CANONICAL_TURN_EVENTS', removeIn: '2.1.0' }),
  canonical_bridge: Object.freeze({ env: 'JENNY_ENABLE_CANONICAL_BRIDGE', removeIn: '2.1.0' }),
  canonical_renderer_projection: Object.freeze({ env: 'JENNY_ENABLE_CANONICAL_RENDERER_PROJECTION', removeIn: '2.1.0' }),
});

module.exports = {
  FEATURE_FLAG_TABLE,
  RETIRED_FEATURE_FLAG_ENV_KEYS,
};
