const test = require('node:test');
const assert = require('node:assert/strict');

const featureFlagsModule = require('../services/feature-flags');
const {
  FEATURE_OVERRIDE_KEYS,
  RETIRED_FEATURE_FLAG_ENV_KEYS,
  buildFeatureFlagDefaults,
  buildFeatureFlags,
  isFeatureEnabledByDefault,
  normalizeFeatureOverrides,
} = featureFlagsModule;

test('dead internal/forceDeny export lists were removed from services/feature-flags', () => {
  assert.equal(Object.hasOwn(featureFlagsModule, 'INTERNAL_FEATURE_FLAG_KEYS'), false);
  assert.equal(Object.hasOwn(featureFlagsModule, 'FORCE_DENY_ENV_KEYS'), false);
});

test('session runtime defaults on and environment OFF cannot be overridden by stored preferences', () => {
  assert.equal(buildFeatureFlags({}).session_runtime, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_SESSION_RUNTIME: '0' }, { session_runtime: true }).session_runtime, false);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('session_runtime'), false);
  assert.deepEqual(normalizeFeatureOverrides({ session_runtime: true }), {});
});

test('remote_control (row 229) defaults on, has no Settings override, and the env OFF force-denies it', () => {
  assert.equal(buildFeatureFlags({}).remote_control, true);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('remote_control'), false);
  assert.deepEqual(normalizeFeatureOverrides({ remote_control: true }), {});
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_REMOTE_CONTROL: '0' }, { remote_control: true }).remote_control, false);
});

test('dictation (row 84) defaults on, follows the Settings switch, and the env OFF beats a stored ON', () => {
  assert.equal(buildFeatureFlags({}).dictation, true);
  assert.ok(FEATURE_OVERRIDE_KEYS.includes('dictation'));
  assert.equal(buildFeatureFlags({}, { dictation: false }).dictation, false);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_DICTATION: '0' }).dictation, false);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_DICTATION: '0' }, { dictation: true }).dictation, false);
  // Row 86 digests: off for everyone until the user turns them on; =0 force-denies a stored opt-in.
  assert.ok(FEATURE_OVERRIDE_KEYS.includes('primary_digests'));
  assert.equal(buildFeatureFlags({}).primary_digests, false);
  assert.equal(buildFeatureFlags({}, { primary_digests: true }).primary_digests, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_PRIMARY_DIGESTS: '0' }, { primary_digests: true }).primary_digests, false);
});

test('isFeatureEnabledByDefault falls back to the provided default for empty values', () => {
  assert.equal(isFeatureEnabledByDefault('', true), true);
  assert.equal(isFeatureEnabledByDefault('', false), false);
  assert.equal(isFeatureEnabledByDefault(undefined, false), false);
});

test('buildFeatureFlags no longer emits flags that were removed', () => {
  const flags = buildFeatureFlags({});

  assert.equal(Object.hasOwn(flags, 'tips_surface'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(flags, 'cost_tracker'), false);
  // Comet companion removed (sweep S9): both retired flags are gone from the map.
  assert.equal(Object.hasOwn(flags, 'comet_personality'), false);
  assert.equal(Object.hasOwn(flags, 'comet_overlay'), false);
  assert.equal(flags.pretext_layout, true);
});

test('retired thread map flag cannot be restored through environment overrides', () => {
  const flags = buildFeatureFlags({ JENNY_ENABLE_THREAD_MAP_RAIL: '1' });

  assert.equal(Object.prototype.hasOwnProperty.call(flags, 'thread_map_rail'), false);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('thread_map_rail'), false);
});

test('retired guidance and cost flags cannot be restored from the environment', () => {
  const reEnabled = buildFeatureFlags({
    JENNY_ENABLE_COST_TRACKER: '1',
    JENNY_ENABLE_TIPS_SURFACES: 'on',
  });
  assert.equal(Object.prototype.hasOwnProperty.call(reEnabled, 'cost_tracker'), false);
  assert.equal(Object.hasOwn(reEnabled, 'tips_surface'), false);
});

test('retired chat_turn_v2 flag cannot be restored through environment overrides', () => {
  const flags = buildFeatureFlags({ JENNY_ENABLE_CHAT_TURN_V2: '1' });

  assert.equal(Object.prototype.hasOwnProperty.call(flags, 'chat_turn_v2'), false);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('chat_turn_v2'), false);
  assert.deepEqual(
    normalizeFeatureOverrides({ chat_turn_v2: true }),
    {}
  );
});

test('image_generate is an env-only default-on flag that can be disabled from env', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({
    JENNY_ENABLE_TOOLS_IMAGE_GENERATE: '0',
  });

  assert.equal(defaults.tools_image_generate_enabled, true);
  assert.equal(disabled.tools_image_generate_enabled, false);
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('tools_image_generate_enabled'));
});

test('live_run_view (row 197) defaults on, is not a Settings override, and its kill switch turns it off', () => {
  assert.equal(buildFeatureFlags({}).live_run_view, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_LIVE_RUN_VIEW: '0' }).live_run_view, false);
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('live_run_view'));
});

test('workspace_test_runner is an env-only default-on flag that can be disabled from env', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({
    JENNY_ENABLE_WORKSPACE_TEST_RUNNER: '0',
  });

  assert.equal(defaults.workspace_test_runner, true);
  assert.equal(disabled.workspace_test_runner, false);
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('workspace_test_runner'));
});

test('read_only_commands and follow_jenny are env-only default-on flags that can be disabled from env', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({
    JENNY_ENABLE_READ_ONLY_COMMANDS: '0',
  });

  assert.equal(defaults.read_only_commands, true);
  assert.equal(disabled.read_only_commands, false);
  assert.equal(defaults.follow_jenny, true, 'row 121');
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_FOLLOW_JENNY: '0' }).follow_jenny, false);
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('read_only_commands'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('follow_jenny'));
});

test('canonical_* rollout flags are retired and silently ignored from env', () => {
  const defaults = buildFeatureFlags({});
  for (const key of ['canonical_m3_rollout', 'canonical_turn_events', 'canonical_bridge', 'canonical_renderer_projection']) {
    assert.equal(Object.hasOwn(defaults, key), false, `${key} retired`);
    assert.equal(FEATURE_OVERRIDE_KEYS.includes(key), false, `${key} not overridable`);
    assert.deepEqual(normalizeFeatureOverrides({ [key]: true }), {});
  }
  assert.deepEqual(
    buildFeatureFlags({
      JENNY_ENABLE_CANONICAL_M3_ROLLOUT: '0',
      JENNY_ENABLE_CANONICAL_TURN_EVENTS: '0',
      JENNY_ENABLE_CANONICAL_BRIDGE: '0',
      JENNY_ENABLE_CANONICAL_RENDERER_PROJECTION: '0',
    }),
    defaults
  );
});

test('tools_automations_enabled is an env-only default-off rollout flag enabled only by env', () => {
  const defaults = buildFeatureFlags({});
  const enabled = buildFeatureFlags({
    JENNY_ENABLE_TOOLS_AUTOMATIONS: '1',
  });
  const disabled = buildFeatureFlags({
    JENNY_ENABLE_TOOLS_AUTOMATIONS: '0',
  });

  assert.equal(defaults.tools_automations_enabled, false);
  assert.equal(enabled.tools_automations_enabled, true);
  assert.equal(disabled.tools_automations_enabled, false);
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('tools_automations_enabled'));
  assert.deepEqual(
    normalizeFeatureOverrides({ tools_automations_enabled: true }),
    {}
  );
});

test('workspace_git is an env-only default-on flag with an env rollback', () => {
  const defaults = buildFeatureFlags({});
  const enabled = buildFeatureFlags({
    JENNY_ENABLE_WORKSPACE_GIT: '1',
  });
  const disabled = buildFeatureFlags({
    JENNY_ENABLE_WORKSPACE_GIT: '0',
  });

  assert.equal(defaults.workspace_git, true);
  assert.equal(enabled.workspace_git, true);
  assert.equal(disabled.workspace_git, false);
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('workspace_git'));
  assert.deepEqual(
    normalizeFeatureOverrides({ workspace_git: true }),
    {}
  );
});

test('workspace_auto_save is retired in favor of the sole Editor preference', () => {
  const defaults = buildFeatureFlags({});
  assert.equal(Object.prototype.hasOwnProperty.call(defaults, 'workspace_auto_save'), false);
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('workspace_auto_save'));
  assert.deepEqual(normalizeFeatureOverrides({ workspace_auto_save: false }), {});
});

test('workspace_artifact_panel is RETIRED (W1-5 studio removal — the panel is core)', () => {
  const defaults = buildFeatureFlags({});
  assert.ok(!Object.prototype.hasOwnProperty.call(defaults, 'workspace_artifact_panel'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('workspace_artifact_panel'));
  assert.deepEqual(normalizeFeatureOverrides({ workspace_artifact_panel: false }), {});
});

test('ide_chat_dock is an env-only DEFAULT-ON flag with an env rollback (Workspace Chat Dock)', () => {
  const defaults = buildFeatureFlags({});
  const enabled = buildFeatureFlags({ JENNY_ENABLE_IDE_CHAT_DOCK: '1' });
  const disabled = buildFeatureFlags({ JENNY_ENABLE_IDE_CHAT_DOCK: '0' });

  assert.equal(defaults.ide_chat_dock, true);
  assert.equal(enabled.ide_chat_dock, true);
  assert.equal(disabled.ide_chat_dock, false);
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('ide_chat_dock'));
  assert.deepEqual(normalizeFeatureOverrides({ ide_chat_dock: true }), {});
});

test('semantic_catalog is an env-only DEFAULT-ON flag with an env kill switch (row 41)', () => {
  assert.equal(buildFeatureFlags({}).semantic_catalog, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_SEMANTIC_CATALOG: '0' }).semantic_catalog, false);
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('semantic_catalog'));
  assert.deepEqual(normalizeFeatureOverrides({ semantic_catalog: false }), {});
});

test('ninfer is an env-only DEFAULT-ON flag with an env kill switch (row 54)', () => {
  assert.equal(buildFeatureFlags({}).ninfer, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_NINFER: '0' }).ninfer, false);
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('ninfer'));
  assert.deepEqual(normalizeFeatureOverrides({ ninfer: false }), {});
});

test('strata is an env-only DEFAULT-ON flag with an env kill switch (row 200)', () => {
  assert.equal(buildFeatureFlags({}).strata, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_STRATA: '0' }).strata, false);
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('strata'));
  assert.deepEqual(normalizeFeatureOverrides({ strata: false }), {});
});

test('buildFeatureFlags treats malformed env values as the default', () => {
  const flags = buildFeatureFlags({
    JENNY_ENABLE_TIPS_SURFACES: 'nah',
    JENNY_ENABLE_PRETEXT_LAYOUT: '???',
  });

  assert.equal(Object.hasOwn(flags, 'tips_surface'), false);
  assert.equal(flags.pretext_layout, true);
});

test('buildFeatureFlags allows pretext layout to be disabled explicitly from env', () => {
  const flags = buildFeatureFlags({
    JENNY_ENABLE_PRETEXT_LAYOUT: '0',
  });

  assert.equal(flags.pretext_layout, false);
});

test('error_intake_routing defaults on with rollback overrides intact (EH-W12 soak)', () => {
  const flags = buildFeatureFlags({});
  assert.equal(flags.error_intake_routing, true);
  assert.ok(FEATURE_OVERRIDE_KEYS.includes('error_intake_routing'));
  assert.deepEqual(
    normalizeFeatureOverrides({ error_intake_routing: false }),
    { error_intake_routing: false }
  );
  const overridden = buildFeatureFlags({}, { error_intake_routing: false });
  assert.equal(overridden.error_intake_routing, false, 'the Settings Advanced toggle still rolls back');
  const envDisabled = buildFeatureFlags({ JENNY_ENABLE_ERROR_INTAKE_ROUTING: '0' });
  assert.equal(envDisabled.error_intake_routing, false, 'the env override still rolls back');
});

test('thread_root_markup_memo is an env-only DEFAULT-ON flag with an env rollback', () => {
  const defaults = buildFeatureFlags({});
  const enabled = buildFeatureFlags({ JENNY_ENABLE_THREAD_ROOT_MARKUP_MEMO: '1' });
  const disabled = buildFeatureFlags({ JENNY_ENABLE_THREAD_ROOT_MARKUP_MEMO: '0' });

  assert.equal(defaults.thread_root_markup_memo, true);
  assert.equal(enabled.thread_root_markup_memo, true);
  assert.equal(disabled.thread_root_markup_memo, false);
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('thread_root_markup_memo'));
  assert.deepEqual(normalizeFeatureOverrides({ thread_root_markup_memo: true }), {});
});

test('strict_auto_run is a user-overridable DEFAULT-OFF flag with an env opt-in', () => {
  const defaults = buildFeatureFlags({});
  const enabled = buildFeatureFlags({ JENNY_ENABLE_STRICT_AUTO_RUN: '1' });

  assert.equal(defaults.strict_auto_run, false);
  assert.equal(enabled.strict_auto_run, true);
  assert.ok(FEATURE_OVERRIDE_KEYS.includes('strict_auto_run'));
  assert.deepEqual(
    normalizeFeatureOverrides({ strict_auto_run: true }),
    { strict_auto_run: true }
  );
});

test('desktop_notifications is a default-on env-only kill switch, not a user override', () => {
  assert.equal(buildFeatureFlagDefaults({}).desktop_notifications, true);
  // Quiet agent launches default it off; JENNY_AGENT_QUIET=0 or the explicit switch restores it.
  assert.equal(buildFeatureFlagDefaults({ JENNY_AGENT_DEV: '1' }).desktop_notifications, false);
  assert.equal(buildFeatureFlagDefaults({ JENNY_AGENT_DEV: '1', JENNY_AGENT_QUIET: '0' }).desktop_notifications, true);
  assert.equal(
    buildFeatureFlagDefaults({ JENNY_AGENT_DEV: '1', JENNY_ENABLE_DESKTOP_NOTIFICATIONS: '1' }).desktop_notifications,
    true
  );
  assert.equal(
    buildFeatureFlagDefaults({ JENNY_ENABLE_DESKTOP_NOTIFICATIONS: '0' }).desktop_notifications,
    false
  );
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('desktop_notifications'));
  assert.deepEqual(normalizeFeatureOverrides({ desktop_notifications: false }), {});
});

test('unattended_guard is a default-on user override with env rollback', () => {
  assert.equal(buildFeatureFlagDefaults({}).unattended_guard, true);
  assert.equal(
    buildFeatureFlagDefaults({ JENNY_ENABLE_UNATTENDED_GUARD: '0' }).unattended_guard,
    false
  );
  assert.ok(FEATURE_OVERRIDE_KEYS.includes('unattended_guard'));
  assert.deepEqual(
    normalizeFeatureOverrides({ unattended_guard: false }),
    { unattended_guard: false }
  );
});

test('primary_full_auto is an env-only default-on flag with env rollback', () => {
  assert.equal(buildFeatureFlagDefaults({}).primary_full_auto, true);
  assert.equal(buildFeatureFlagDefaults({ JENNY_ENABLE_PRIMARY_FULL_AUTO: '0' }).primary_full_auto, false);
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('primary_full_auto'));
  assert.deepEqual(normalizeFeatureOverrides({ primary_full_auto: false }), {});
});

test('ollama_tray_remediation is a DEFAULT-ON user override with env rollback', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({ JENNY_ENABLE_OLLAMA_TRAY_REMEDIATION: '0' });

  assert.equal(defaults.ollama_tray_remediation, true);
  assert.equal(disabled.ollama_tray_remediation, false);
  assert.ok(FEATURE_OVERRIDE_KEYS.includes('ollama_tray_remediation'));
  assert.deepEqual(
    normalizeFeatureOverrides({ ollama_tray_remediation: false }),
    { ollama_tray_remediation: false }
  );
  const overridden = buildFeatureFlags({}, { ollama_tray_remediation: false });
  assert.equal(overridden.ollama_tray_remediation, false);
});

test('text_spellcheck is a default-on user override with an environment default rollback', () => {
  assert.ok(FEATURE_OVERRIDE_KEYS.includes('text_spellcheck'));
  assert.equal(buildFeatureFlagDefaults({}).text_spellcheck, true);
  assert.equal(
    buildFeatureFlagDefaults({ JENNY_ENABLE_TEXT_SPELLCHECK: '0' }).text_spellcheck,
    false
  );
});

test('change_pictures is a default-on user override with an environment default rollback', () => {
  assert.ok(FEATURE_OVERRIDE_KEYS.includes('change_pictures'));
  assert.equal(buildFeatureFlags({}).change_pictures, true);
  assert.equal(buildFeatureFlagDefaults({ JENNY_ENABLE_CHANGE_PICTURES: '0' }).change_pictures, false);
  assert.equal(buildFeatureFlags({}, { change_pictures: false }).change_pictures, false);
  // A stored choice beats the environment default.
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_CHANGE_PICTURES: '0' }, { change_pictures: true }).change_pictures, true);
});

test('surface_effect_gallery is an env-only flag patterned on agent_test_hooks (agent/dev launcher default)', () => {
  const offEverywhere = buildFeatureFlags({});
  const onUnderAgentDev = buildFeatureFlags({ JENNY_AGENT_DEV: '1' });
  const explicitlyDisabledUnderAgentDev = buildFeatureFlags({
    JENNY_AGENT_DEV: '1',
    JENNY_ENABLE_SURFACE_EFFECT_GALLERY: '0',
  });
  const explicitlyEnabledOutsideAgentDev = buildFeatureFlags({
    JENNY_ENABLE_SURFACE_EFFECT_GALLERY: '1',
  });

  assert.equal(offEverywhere.surface_effect_gallery, false, 'off by default outside the agent/dev launcher');
  assert.equal(onUnderAgentDev.surface_effect_gallery, true, 'on by default under JENNY_AGENT_DEV');
  assert.equal(explicitlyDisabledUnderAgentDev.surface_effect_gallery, false, 'env override still rolls back under the launcher');
  assert.equal(explicitlyEnabledOutsideAgentDev.surface_effect_gallery, true, 'env override opts in for an owner review session');
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('surface_effect_gallery'));
  assert.deepEqual(normalizeFeatureOverrides({ surface_effect_gallery: true }), {});
});

test('session_offline_lockdown is env-only, default-on, and rolls back by env', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({ JENNY_ENABLE_SESSION_OFFLINE_LOCKDOWN: '0' });
  const enabled = buildFeatureFlags({ JENNY_ENABLE_SESSION_OFFLINE_LOCKDOWN: '1' });

  assert.equal(defaults.session_offline_lockdown, true);
  assert.equal(disabled.session_offline_lockdown, false);
  assert.equal(enabled.session_offline_lockdown, true);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('session_offline_lockdown'), false);
  assert.deepEqual(normalizeFeatureOverrides({ session_offline_lockdown: false }), {});
});

test('tools_task_board_enabled is env-only, default-on, and rolls back by env', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({ JENNY_ENABLE_TOOLS_TASK_BOARD_ENABLED: '0' });
  const enabled = buildFeatureFlags({ JENNY_ENABLE_TOOLS_TASK_BOARD_ENABLED: '1' });

  assert.equal(defaults.tools_task_board_enabled, true);
  assert.equal(disabled.tools_task_board_enabled, false);
  assert.equal(enabled.tools_task_board_enabled, true);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('tools_task_board_enabled'), false);
  assert.deepEqual(normalizeFeatureOverrides({ tools_task_board_enabled: false }), {});
});

test('tools_project_notes_enabled is env-only, default-on, and rolls back by env', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({ JENNY_ENABLE_TOOLS_PROJECT_NOTES_ENABLED: '0' });
  const enabled = buildFeatureFlags({ JENNY_ENABLE_TOOLS_PROJECT_NOTES_ENABLED: '1' });

  assert.equal(defaults.tools_project_notes_enabled, true);
  assert.equal(disabled.tools_project_notes_enabled, false);
  assert.equal(enabled.tools_project_notes_enabled, true);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('tools_project_notes_enabled'), false);
  assert.deepEqual(normalizeFeatureOverrides({ tools_project_notes_enabled: false }), {});
});

test('lsp_edit_diagnostics (row 224 C4) is env-only, default-on, and rolls back by env', () => {
  assert.equal(buildFeatureFlags({}).lsp_edit_diagnostics, true);
  assert.equal(buildFeatureFlagDefaults({}).lsp_edit_diagnostics, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_LSP_EDIT_DIAGNOSTICS: '0' }).lsp_edit_diagnostics, false);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('lsp_edit_diagnostics'), false);
});

test('vector_matrix_cache (row 236 W2.4) is env-only, default-on, and rolls back by env', () => {
  assert.equal(buildFeatureFlags({}).vector_matrix_cache, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_VECTOR_MATRIX_CACHE: '0' }).vector_matrix_cache, false);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('vector_matrix_cache'), false);
});

test('backup_gzip (row 236 W4.3) is env-only, default-on, and rolls back by env', () => {
  assert.equal(buildFeatureFlags({}).backup_gzip, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_BACKUP_GZIP: '0' }).backup_gzip, false);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('backup_gzip'), false);
});

test('row 214 flags are env-only, default-on, and roll back by env', () => {
  for (const [key, env] of [['sensitive_path_guard', 'JENNY_ENABLE_SENSITIVE_PATH_GUARD'],
    ['sandbox_omit_sensitive', 'JENNY_ENABLE_SANDBOX_OMIT_SENSITIVE'],
    ['sandbox_default_on', 'JENNY_ENABLE_SANDBOX_DEFAULT_ON']]) {
    assert.equal(buildFeatureFlags({})[key], true, key);
    assert.equal(buildFeatureFlags({ [env]: '0' })[key], false, key);
    assert.equal(FEATURE_OVERRIDE_KEYS.includes(key), false, key);
  }
});

test('memory_v2_enabled is env-only, default-on, and rolls back by env', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({ JENNY_ENABLE_MEMORY_V2: '0' });

  assert.equal(defaults.memory_v2_enabled, true);
  assert.equal(disabled.memory_v2_enabled, false);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('memory_v2_enabled'), false);
  assert.deepEqual(normalizeFeatureOverrides({ memory_v2_enabled: false }), {});
});

test('remaining active row 60 flags (context_cold_trim, prompt_cache_key) are env-only, default-on, and roll back by env', () => {
  const keys = {
    context_cold_trim: 'JENNY_ENABLE_CONTEXT_COLD_TRIM',
    prompt_cache_key: 'JENNY_ENABLE_PROMPT_CACHE_KEY',
  };
  const defaults = buildFeatureFlags({});
  for (const [key, envKey] of Object.entries(keys)) {
    assert.equal(defaults[key], true, key);
    assert.equal(buildFeatureFlags({ [envKey]: '0' })[key], false, key);
    assert.equal(FEATURE_OVERRIDE_KEYS.includes(key), false, key);
  }
});

test('memory_hybrid_recall is env-only, default-off, and turns on by env (row 58 W4)', () => {
  assert.equal(buildFeatureFlags({}).memory_hybrid_recall, false);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_MEMORY_HYBRID_RECALL: '1' }).memory_hybrid_recall, true);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('memory_hybrid_recall'), false);
  assert.deepEqual(normalizeFeatureOverrides({ memory_hybrid_recall: true }), {});
});

// 2026-12-10 Row 235 W3.1: expired removeIn: 1.11.0 shims (retired 2026-11-22) were
// dropped from RETIRED_FEATURE_FLAG_ENV_KEYS, and 37 newly retired flags (dead
// agent_progress_durable + 36 graduated Cohort A / non-canonical B / C flags) were
// recorded with removeIn: '2.1.0'.
const EXPIRED_1_11_0_SHIMS = Object.freeze([
  'chat_stream_paint_v2',
  'chat_stream_token_fade',
  'reasoning_live_box',
  'chat_render_content_visibility',
  'chat_timeline_streaming_article_morph',
  'chat_long_thread_bounds',
  'agent_executor',
  'task_lifecycle',
  'task_capsule',
  'mcp_resources',
  'workspace_ghost_edit',
  'start_minimized_to_tray',
]);

const RETIRED_2026_12_10 = Object.freeze([
  'agent_progress_durable',
  'shell_noninteractive_env',
  'shell_head_tail_output',
  'loop_result_aware_signature',
  'edit_match_fallbacks',
  'compaction_reject_truncated_summary',
  'compaction_recall_tool',
  'compaction_touched_files',
  'fetch_main_content',
  'grep_grouped_output',
  'multiplexer',
  'chat_cancel',
  'phase_events',
  'workspace_manifest',
  'repo_delta_resume',
  'session_journal',
  'web_search_providers',
  'source_citations',
  'knowledge_layer',
  'prefill_progress',
  'home_usage_stats',
  'session_model_titles',
  'team_titles',
  'model_catalog_guard',
  'no_silent_model_pull',
  'vram_load_check',
  'scheduled_check_model_floor',
  'gguf_companions',
  'docx_page_view',
  'file_map_components',
  'data_usage_page',
  'session_directory_tool_gate',
  'session_message_wake',
  'background_job_wake',
  'child_auto_resume',
  'helper_worktrees',
  'absolute_path_links',
  'canonical_m3_rollout',
  'canonical_turn_events',
  'canonical_bridge',
  'canonical_renderer_projection',
]);

test('expired 1.11.0 shims are dropped and retired 2026-12-10 flags are silently ignored until 2.1.0', () => {
  const defaults = buildFeatureFlags({});
  const defaultsViaHelper = buildFeatureFlagDefaults({});

  for (const expired of EXPIRED_1_11_0_SHIMS) {
    assert.equal(Object.hasOwn(RETIRED_FEATURE_FLAG_ENV_KEYS, expired), false, `${expired} shim dropped`);
    assert.equal(Object.hasOwn(defaults, expired), false);
    assert.equal(FEATURE_OVERRIDE_KEYS.includes(expired), false);
  }

  assert.equal(Object.keys(RETIRED_FEATURE_FLAG_ENV_KEYS).length, RETIRED_2026_12_10.length);
  for (const key of RETIRED_2026_12_10) {
    const env = `JENNY_ENABLE_${key.toUpperCase()}`;
    assert.deepEqual(RETIRED_FEATURE_FLAG_ENV_KEYS[key], { env, removeIn: '2.1.0' });
    assert.equal(FEATURE_OVERRIDE_KEYS.includes(key), false, `${key} is not user-overridable`);
    assert.equal(Object.hasOwn(defaults, key), false, `${key} is not emitted`);
    assert.equal(Object.hasOwn(defaultsViaHelper, key), false, `${key} has no default`);
  }
  // A stale stored override for any retired key is dropped, not rejected.
  const staleOverrides = Object.fromEntries(RETIRED_2026_12_10.map((key) => [key, false]));
  assert.deepEqual(normalizeFeatureOverrides(staleOverrides), {});
  // Both kill-switch values are accepted and change nothing.
  for (const value of ['0', '1', 'false', 'true']) {
    const env = Object.fromEntries(RETIRED_2026_12_10.map((key) => [`JENNY_ENABLE_${key.toUpperCase()}`, value]));
    let flags;
    assert.doesNotThrow(() => { flags = buildFeatureFlags(env, staleOverrides); });
    assert.deepEqual(flags, defaults, `JENNY_ENABLE_*=${value} for retired keys must be ignored`);
  }
});

test('the declarative flag table is well formed and every derived export agrees with it', () => {
  const { FEATURE_FLAG_TABLE } = require('../services/feature-flag-table');
  const keys = FEATURE_FLAG_TABLE.map((row) => row.key);
  assert.equal(new Set(keys).size, keys.length, 'every row has a unique key');
  assert.equal(new Set(FEATURE_FLAG_TABLE.map((row) => row.env)).size, keys.length, 'every row has a unique env suffix');
  const allowed = new Set(['key', 'env', 'default', 'override', 'forceDeny', 'dynamicDefault']);
  for (const row of FEATURE_FLAG_TABLE) {
    assert.match(row.key, /^[a-z][a-z0-9_]*$/, `${row.key}: key`);
    assert.match(row.env, /^[A-Z][A-Z0-9_]*$/, `${row.key}: env suffix (no JENNY_ENABLE_ prefix)`);
    assert.equal(typeof row.default, 'boolean', `${row.key}: boolean default`);
    for (const field of Object.keys(row)) assert.ok(allowed.has(field), `${row.key}: unknown field ${field}`);
    for (const field of ['override', 'forceDeny']) {
      assert.ok(row[field] === undefined || row[field] === true, `${row.key}: ${field} is true or absent`);
    }
    assert.equal(Object.isFrozen(row), true);
  }
  assert.deepEqual(FEATURE_OVERRIDE_KEYS, FEATURE_FLAG_TABLE.filter((row) => row.override).map((row) => row.key));
  assert.equal(Object.isFrozen(FEATURE_OVERRIDE_KEYS), true);

  // Every row is emitted, each static default holds, and its kill switch flips it both ways.
  const defaults = buildFeatureFlagDefaults({});
  assert.deepEqual(Object.keys(defaults), keys);
  for (const row of FEATURE_FLAG_TABLE.filter((entry) => !entry.dynamicDefault)) {
    assert.equal(defaults[row.key], row.default, `${row.key}: default`);
    const envKey = `JENNY_ENABLE_${row.env}`;
    assert.equal(buildFeatureFlagDefaults({ [envKey]: '0' })[row.key], false, `${envKey}=0`);
    assert.equal(buildFeatureFlagDefaults({ [envKey]: '1' })[row.key], true, `${envKey}=1`);
  }
  // Retired env names never collide with a live row.
  const liveEnvs = new Set(FEATURE_FLAG_TABLE.map((row) => `JENNY_ENABLE_${row.env}`));
  for (const [key, entry] of Object.entries(RETIRED_FEATURE_FLAG_ENV_KEYS)) {
    assert.equal(keys.includes(key), false, `${key} is retired`);
    assert.equal(liveEnvs.has(entry.env), false, `${entry.env} is retired`);
  }
});

test('dynamic defaults follow the agent launcher', () => {
  assert.equal(buildFeatureFlagDefaults({}).agent_test_hooks, false);
  assert.equal(buildFeatureFlagDefaults({ JENNY_AGENT_DEV: '1' }).agent_test_hooks, true);
  assert.equal(buildFeatureFlagDefaults({ JENNY_AGENT_DEV: '1' }).surface_effect_gallery, true);
  assert.equal(buildFeatureFlagDefaults({ JENNY_AGENT_DEV: '1', JENNY_ENABLE_AGENT_TEST_HOOKS: '0' }).agent_test_hooks, false);
  assert.equal(buildFeatureFlagDefaults({}).desktop_notifications, true);
  assert.equal(buildFeatureFlagDefaults({ JENNY_AGENT_DEV: '1' }).desktop_notifications, false);
  assert.equal(buildFeatureFlagDefaults({ JENNY_AGENT_DEV: '1', JENNY_AGENT_QUIET: '0' }).desktop_notifications, true);
});

test('team is an env-only default-on flag that env can turn off (row 123; owner, 2026-11-15)', () => {
  assert.equal(buildFeatureFlags({}).team, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_TEAM: '1' }).team, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_TEAM: '0' }).team, false);
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('team'));
});

test('sketch_blocks is an env-only default-on flag with the env-only kill switch JENNY_ENABLE_SKETCH_BLOCKS', () => {
  assert.equal(buildFeatureFlags({}).sketch_blocks, true);
  assert.equal(buildFeatureFlagDefaults({}).sketch_blocks, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_SKETCH_BLOCKS: '0' }).sketch_blocks, false);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_SKETCH_BLOCKS: '1' }).sketch_blocks, true);
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('sketch_blocks'));
  assert.equal(buildFeatureFlags({}, { sketch_blocks: false }).sketch_blocks, true, 'no stored override');
});

test('project_boards is an env-only default-on flag with the env-only kill switch JENNY_ENABLE_PROJECT_BOARDS', () => {
  assert.equal(buildFeatureFlags({}).project_boards, true);
  assert.equal(buildFeatureFlagDefaults({}).project_boards, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_PROJECT_BOARDS: '0' }).project_boards, false);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_PROJECT_BOARDS: '1' }).project_boards, true);
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('project_boards'));
  assert.equal(buildFeatureFlags({}, { project_boards: false }).project_boards, true, 'no stored override');
});

test('change_pictures_parallel_capture is a default-on internal flag with an environment kill switch', () => {
  assert.equal(buildFeatureFlags({}).change_pictures_parallel_capture, true);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('change_pictures_parallel_capture'), false);
  assert.deepEqual(normalizeFeatureOverrides({ change_pictures_parallel_capture: false }), {});
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_CHANGE_PICTURES_PARALLEL_CAPTURE: '0' }).change_pictures_parallel_capture, false);
});

test('tools_dataset_enabled (row 238) is env-only, default-on, and JENNY_ENABLE_TOOLS_DATASET=0 turns it off', () => {
  assert.equal(buildFeatureFlags({}).tools_dataset_enabled, true);
  assert.equal(buildFeatureFlagDefaults({}).tools_dataset_enabled, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_TOOLS_DATASET: '0' }).tools_dataset_enabled, false);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('tools_dataset_enabled'), false);
  assert.deepEqual(normalizeFeatureOverrides({ tools_dataset_enabled: false }), {});
});
