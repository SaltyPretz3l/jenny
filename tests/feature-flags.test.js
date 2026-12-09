const test = require('node:test');
const assert = require('node:assert/strict');

const {
  FEATURE_OVERRIDE_KEYS,
  FORCE_DENY_ENV_KEYS,
  INTERNAL_FEATURE_FLAG_KEYS,
  RETIRED_FEATURE_FLAG_ENV_KEYS,
  buildFeatureFlagDefaults,
  buildFeatureFlags,
  isFeatureEnabledByDefault,
  normalizeFeatureOverrides,
} = require('../services/feature-flags');

test('session runtime defaults on and environment OFF cannot be overridden by stored preferences', () => {
  assert.equal(buildFeatureFlags({}).session_runtime, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_SESSION_RUNTIME: '0' }, { session_runtime: true }).session_runtime, false);
  assert.equal(FORCE_DENY_ENV_KEYS.session_runtime, 'JENNY_ENABLE_SESSION_RUNTIME');
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('session_runtime'));
  assert.deepEqual(normalizeFeatureOverrides({ session_runtime: true }), {});
});

test('remote_control (row 229) defaults on, has no Settings override, and the env OFF force-denies it', () => {
  assert.equal(buildFeatureFlags({}).remote_control, true);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('remote_control'));
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('remote_control'), false);
  assert.deepEqual(normalizeFeatureOverrides({ remote_control: true }), {});
  assert.equal(FORCE_DENY_ENV_KEYS.remote_control, 'JENNY_ENABLE_REMOTE_CONTROL');
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_REMOTE_CONTROL: '0' }, { remote_control: true }).remote_control, false);
});

test('dictation (row 84) defaults on, follows the Settings switch, and the env OFF beats a stored ON', () => {
  assert.equal(buildFeatureFlags({}).dictation, true);
  assert.ok(FEATURE_OVERRIDE_KEYS.includes('dictation'));
  assert.equal(buildFeatureFlags({}, { dictation: false }).dictation, false);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_DICTATION: '0' }).dictation, false);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_DICTATION: '0' }, { dictation: true }).dictation, false);
  assert.equal(FORCE_DENY_ENV_KEYS.dictation, 'JENNY_ENABLE_DICTATION');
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
  assert.equal(INTERNAL_FEATURE_FLAG_KEYS.includes('thread_map_rail'), false);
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

test('phase_events is an internal default-on flag that can be disabled from env', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({
    JENNY_ENABLE_PHASE_EVENTS: '0',
  });

  assert.equal(defaults.phase_events, true);
  assert.equal(disabled.phase_events, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('phase_events'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('phase_events'));
});

test('retired chat_turn_v2 flag cannot be restored through environment overrides', () => {
  const flags = buildFeatureFlags({ JENNY_ENABLE_CHAT_TURN_V2: '1' });

  assert.equal(Object.prototype.hasOwnProperty.call(flags, 'chat_turn_v2'), false);
  assert.equal(INTERNAL_FEATURE_FLAG_KEYS.includes('chat_turn_v2'), false);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('chat_turn_v2'), false);
  assert.deepEqual(
    normalizeFeatureOverrides({ chat_turn_v2: true }),
    {}
  );
});

test('image_generate is an internal default-on flag that can be disabled from env', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({
    JENNY_ENABLE_TOOLS_IMAGE_GENERATE: '0',
  });

  assert.equal(defaults.tools_image_generate_enabled, true);
  assert.equal(disabled.tools_image_generate_enabled, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('tools_image_generate_enabled'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('tools_image_generate_enabled'));
});

test('live_run_view (row 197) defaults on, is not a Settings override, and its kill switch turns it off', () => {
  assert.equal(buildFeatureFlags({}).live_run_view, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_LIVE_RUN_VIEW: '0' }).live_run_view, false);
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('live_run_view'));
  assert.ok(!INTERNAL_FEATURE_FLAG_KEYS.includes('live_run_view'));
});

test('workspace_test_runner is an internal default-on flag that can be disabled from env', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({
    JENNY_ENABLE_WORKSPACE_TEST_RUNNER: '0',
  });

  assert.equal(defaults.workspace_test_runner, true);
  assert.equal(disabled.workspace_test_runner, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('workspace_test_runner'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('workspace_test_runner'));
});

test('home_usage_stats is an internal default-on flag that can be disabled from env', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({
    JENNY_ENABLE_HOME_USAGE_STATS: '0',
  });

  assert.equal(defaults.home_usage_stats, true);
  assert.equal(disabled.home_usage_stats, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('home_usage_stats'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('home_usage_stats'));
});

test('read_only_commands is an internal default-on flag that can be disabled from env', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({
    JENNY_ENABLE_READ_ONLY_COMMANDS: '0',
  });

  assert.equal(defaults.read_only_commands, true);
  assert.equal(disabled.read_only_commands, false);
  assert.equal(defaults.follow_jenny, true, 'row 121');
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_FOLLOW_JENNY: '0' }).follow_jenny, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('follow_jenny'));
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('read_only_commands'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('read_only_commands'));
});

test('web_search_providers is an internal default-on flag that can be disabled from env', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({
    JENNY_ENABLE_WEB_SEARCH_PROVIDERS: '0',
  });

  assert.equal(defaults.web_search_providers, true);
  assert.equal(disabled.web_search_providers, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('web_search_providers'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('web_search_providers'));
  assert.deepEqual(
    normalizeFeatureOverrides({ web_search_providers: true }),
    {}
  );
});

test('canonical_bridge is an internal default-on rollout flag that rolls back by env', () => {
  const defaults = buildFeatureFlags({});
  const enabled = buildFeatureFlags({
    JENNY_ENABLE_CANONICAL_BRIDGE: '1',
  });
  const disabled = buildFeatureFlags({
    JENNY_ENABLE_CANONICAL_BRIDGE: '0',
  });

  assert.equal(defaults.canonical_bridge, true);
  assert.equal(enabled.canonical_bridge, true);
  assert.equal(disabled.canonical_bridge, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('canonical_bridge'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('canonical_bridge'));
  assert.deepEqual(
    normalizeFeatureOverrides({ canonical_bridge: true }),
    {}
  );
});

test('canonical_renderer_projection is internal, default-ON, and rolls back by env', () => {
  const defaults = buildFeatureFlags({});
  const enabled = buildFeatureFlags({
    JENNY_ENABLE_CANONICAL_RENDERER_PROJECTION: '1',
  });
  const disabled = buildFeatureFlags({
    JENNY_ENABLE_CANONICAL_RENDERER_PROJECTION: '0',
  });

  assert.equal(defaults.canonical_renderer_projection, true);
  assert.equal(enabled.canonical_renderer_projection, true);
  assert.equal(disabled.canonical_renderer_projection, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('canonical_renderer_projection'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('canonical_renderer_projection'));
  assert.deepEqual(
    normalizeFeatureOverrides({ canonical_renderer_projection: true }),
    {}
  );
});

test('canonical_m3_rollout defaults the canonical stack on with one env rollback', () => {
  const flags = buildFeatureFlags({});
  const rolledBack = buildFeatureFlags({
    JENNY_ENABLE_CANONICAL_M3_ROLLOUT: '0',
  });

  assert.equal(flags.canonical_m3_rollout, true);
  assert.equal(flags.canonical_turn_events, true);
  assert.equal(flags.canonical_bridge, true);
  assert.equal(flags.canonical_renderer_projection, true);
  assert.equal(rolledBack.canonical_m3_rollout, false);
  assert.equal(rolledBack.canonical_turn_events, false);
  assert.equal(rolledBack.canonical_bridge, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('canonical_m3_rollout'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('canonical_m3_rollout'));
  assert.deepEqual(
    normalizeFeatureOverrides({ canonical_m3_rollout: true }),
    {}
  );
});

test('canonical_m3_rollout preserves per-flag rollback env overrides', () => {
  const flags = buildFeatureFlags({
    JENNY_ENABLE_CANONICAL_M3_ROLLOUT: '1',
    JENNY_ENABLE_CANONICAL_BRIDGE: '0',
    JENNY_ENABLE_CANONICAL_RENDERER_PROJECTION: '0',
  });

  assert.equal(flags.canonical_m3_rollout, true);
  assert.equal(flags.canonical_turn_events, true);
  assert.equal(flags.canonical_bridge, false);
  assert.equal(flags.canonical_renderer_projection, false);
});

test('workspace_manifest is an internal DEFAULT-ON flag with an env rollback (owner-directed flip 2026-07-07)', () => {
  const defaults = buildFeatureFlags({});
  const enabled = buildFeatureFlags({
    JENNY_ENABLE_WORKSPACE_MANIFEST: '1',
  });
  const disabled = buildFeatureFlags({
    JENNY_ENABLE_WORKSPACE_MANIFEST: '0',
  });

  assert.equal(defaults.workspace_manifest, true);
  assert.equal(enabled.workspace_manifest, true);
  assert.equal(disabled.workspace_manifest, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('workspace_manifest'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('workspace_manifest'));
  assert.deepEqual(
    normalizeFeatureOverrides({ workspace_manifest: true }),
    {}
  );
});

test('repo_delta_resume is an internal DEFAULT-ON flag with an env rollback (owner-directed flip 2026-07-07)', () => {
  const defaults = buildFeatureFlags({});
  const enabled = buildFeatureFlags({
    JENNY_ENABLE_REPO_DELTA_RESUME: '1',
  });
  const disabled = buildFeatureFlags({
    JENNY_ENABLE_REPO_DELTA_RESUME: '0',
  });

  assert.equal(defaults.repo_delta_resume, true);
  assert.equal(enabled.repo_delta_resume, true);
  assert.equal(disabled.repo_delta_resume, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('repo_delta_resume'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('repo_delta_resume'));
  assert.deepEqual(
    normalizeFeatureOverrides({ repo_delta_resume: true }),
    {}
  );
});

test('tools_automations_enabled is an internal default-off rollout flag enabled only by env', () => {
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
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('tools_automations_enabled'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('tools_automations_enabled'));
  assert.deepEqual(
    normalizeFeatureOverrides({ tools_automations_enabled: true }),
    {}
  );
});

test('workspace_git is an internal default-on flag with an env rollback', () => {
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
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('workspace_git'));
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
  assert.ok(!INTERNAL_FEATURE_FLAG_KEYS.includes('workspace_auto_save'));
  assert.deepEqual(normalizeFeatureOverrides({ workspace_auto_save: false }), {});
});

test('workspace_artifact_panel is RETIRED (W1-5 studio removal — the panel is core)', () => {
  const defaults = buildFeatureFlags({});

  // With the Artifacts studio view removed, the review side panel is the only
  // in-app artifact surface; a flag-off state would mean zero artifact access,
  // so the key is gone from defaults and the override allowlist entirely.
  assert.ok(!Object.prototype.hasOwnProperty.call(defaults, 'workspace_artifact_panel'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('workspace_artifact_panel'));
  assert.deepEqual(normalizeFeatureOverrides({ workspace_artifact_panel: false }), {});
});

test('source_citations is an internal DEFAULT-ON flag with an env rollback (owner-directed pre-soak flip 2026-07-02)', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({ JENNY_ENABLE_SOURCE_CITATIONS: '0' });

  assert.equal(defaults.source_citations, true);
  assert.equal(disabled.source_citations, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('source_citations'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('source_citations'));
  assert.deepEqual(normalizeFeatureOverrides({ source_citations: true }), {});
});

test('ide_chat_dock is an internal DEFAULT-ON flag with an env rollback (Workspace Chat Dock)', () => {
  const defaults = buildFeatureFlags({});
  const enabled = buildFeatureFlags({ JENNY_ENABLE_IDE_CHAT_DOCK: '1' });
  const disabled = buildFeatureFlags({ JENNY_ENABLE_IDE_CHAT_DOCK: '0' });

  assert.equal(defaults.ide_chat_dock, true);
  assert.equal(enabled.ide_chat_dock, true);
  assert.equal(disabled.ide_chat_dock, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('ide_chat_dock'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('ide_chat_dock'));
  assert.deepEqual(normalizeFeatureOverrides({ ide_chat_dock: true }), {});
});

test('knowledge_layer is an internal DEFAULT-ON flag with an env rollback (owner-directed pre-soak flip 2026-07-02)', () => {
  const defaults = buildFeatureFlags({});
  const enabled = buildFeatureFlags({ JENNY_ENABLE_KNOWLEDGE_LAYER: '1' });
  const disabled = buildFeatureFlags({ JENNY_ENABLE_KNOWLEDGE_LAYER: '0' });

  assert.equal(defaults.knowledge_layer, true);
  assert.equal(enabled.knowledge_layer, true);
  assert.equal(disabled.knowledge_layer, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('knowledge_layer'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('knowledge_layer'));
  assert.deepEqual(normalizeFeatureOverrides({ knowledge_layer: true }), {});
});

test('semantic_catalog is an internal DEFAULT-ON flag with an env kill switch (row 41)', () => {
  assert.equal(buildFeatureFlags({}).semantic_catalog, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_SEMANTIC_CATALOG: '0' }).semantic_catalog, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('semantic_catalog'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('semantic_catalog'));
  assert.deepEqual(normalizeFeatureOverrides({ semantic_catalog: false }), {});
});

test('ninfer is an internal DEFAULT-ON flag with an env kill switch (row 54)', () => {
  assert.equal(buildFeatureFlags({}).ninfer, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_NINFER: '0' }).ninfer, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('ninfer'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('ninfer'));
  assert.deepEqual(normalizeFeatureOverrides({ ninfer: false }), {});
});

test('strata is an internal DEFAULT-ON flag with an env kill switch (row 200)', () => {
  assert.equal(buildFeatureFlags({}).strata, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_STRATA: '0' }).strata, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('strata'));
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
  assert.ok(!INTERNAL_FEATURE_FLAG_KEYS.includes('error_intake_routing'));
  assert.deepEqual(
    normalizeFeatureOverrides({ error_intake_routing: false }),
    { error_intake_routing: false }
  );
  const overridden = buildFeatureFlags({}, { error_intake_routing: false });
  assert.equal(overridden.error_intake_routing, false, 'the Settings Advanced toggle still rolls back');
  const envDisabled = buildFeatureFlags({ JENNY_ENABLE_ERROR_INTAKE_ROUTING: '0' });
  assert.equal(envDisabled.error_intake_routing, false, 'the env override still rolls back');
});

test('thread_root_markup_memo is an internal DEFAULT-ON flag with an env rollback (Finding 3 settled-root markup memoization)', () => {
  const defaults = buildFeatureFlags({});
  const enabled = buildFeatureFlags({ JENNY_ENABLE_THREAD_ROOT_MARKUP_MEMO: '1' });
  const disabled = buildFeatureFlags({ JENNY_ENABLE_THREAD_ROOT_MARKUP_MEMO: '0' });

  assert.equal(defaults.thread_root_markup_memo, true);
  assert.equal(enabled.thread_root_markup_memo, true);
  assert.equal(disabled.thread_root_markup_memo, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('thread_root_markup_memo'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('thread_root_markup_memo'));
  assert.deepEqual(normalizeFeatureOverrides({ thread_root_markup_memo: true }), {});
});

test('strict_auto_run is a user-overridable DEFAULT-OFF flag with an env opt-in', () => {
  const defaults = buildFeatureFlags({});
  const enabled = buildFeatureFlags({ JENNY_ENABLE_STRICT_AUTO_RUN: '1' });

  assert.equal(defaults.strict_auto_run, false);
  assert.equal(enabled.strict_auto_run, true);
  assert.ok(FEATURE_OVERRIDE_KEYS.includes('strict_auto_run'));
  assert.ok(!INTERNAL_FEATURE_FLAG_KEYS.includes('strict_auto_run'));
  assert.deepEqual(
    normalizeFeatureOverrides({ strict_auto_run: true }),
    { strict_auto_run: true }
  );
});

test('desktop_notifications is a default-on internal kill switch, not a user override', () => {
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
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('desktop_notifications'));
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
  assert.ok(!INTERNAL_FEATURE_FLAG_KEYS.includes('unattended_guard'));
  assert.deepEqual(
    normalizeFeatureOverrides({ unattended_guard: false }),
    { unattended_guard: false }
  );
});

test('primary_full_auto is an internal default-on flag with env rollback', () => {
  assert.equal(buildFeatureFlagDefaults({}).primary_full_auto, true);
  assert.equal(buildFeatureFlagDefaults({ JENNY_ENABLE_PRIMARY_FULL_AUTO: '0' }).primary_full_auto, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('primary_full_auto'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('primary_full_auto'));
  assert.deepEqual(normalizeFeatureOverrides({ primary_full_auto: false }), {});
});

test('ollama_tray_remediation is a DEFAULT-ON user override with env rollback', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({ JENNY_ENABLE_OLLAMA_TRAY_REMEDIATION: '0' });

  // Gates the owner-triggered ollamaTray.* remediation IPC surface (quit tray
  // app, disable Startup shortcut, restart engine). Ships ON; the env
  // override and the Settings user-override both roll it back.
  assert.equal(defaults.ollama_tray_remediation, true);
  assert.equal(disabled.ollama_tray_remediation, false);
  assert.ok(FEATURE_OVERRIDE_KEYS.includes('ollama_tray_remediation'));
  assert.ok(!INTERNAL_FEATURE_FLAG_KEYS.includes('ollama_tray_remediation'));
  assert.deepEqual(
    normalizeFeatureOverrides({ ollama_tray_remediation: false }),
    { ollama_tray_remediation: false }
  );
  const overridden = buildFeatureFlags({}, { ollama_tray_remediation: false });
  assert.equal(overridden.ollama_tray_remediation, false);
});

test('text_spellcheck is a default-on user override with an environment default rollback', () => {
  assert.ok(FEATURE_OVERRIDE_KEYS.includes('text_spellcheck'));
  assert.ok(!INTERNAL_FEATURE_FLAG_KEYS.includes('text_spellcheck'));
  assert.equal(buildFeatureFlagDefaults({}).text_spellcheck, true);
  assert.equal(
    buildFeatureFlagDefaults({ JENNY_ENABLE_TEXT_SPELLCHECK: '0' }).text_spellcheck,
    false
  );
});

test('change_pictures is a default-on user override with an environment default rollback', () => {
  assert.ok(FEATURE_OVERRIDE_KEYS.includes('change_pictures'));
  assert.ok(!INTERNAL_FEATURE_FLAG_KEYS.includes('change_pictures'));
  assert.equal(buildFeatureFlags({}).change_pictures, true);
  assert.equal(buildFeatureFlagDefaults({ JENNY_ENABLE_CHANGE_PICTURES: '0' }).change_pictures, false);
  assert.equal(buildFeatureFlags({}, { change_pictures: false }).change_pictures, false);
  // A stored choice beats the environment default.
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_CHANGE_PICTURES: '0' }, { change_pictures: true }).change_pictures, true);
});

test('surface_effect_gallery is an internal flag patterned on agent_test_hooks (agent/dev launcher default, env-only override)', () => {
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
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('surface_effect_gallery'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('surface_effect_gallery'));
  assert.deepEqual(normalizeFeatureOverrides({ surface_effect_gallery: true }), {});
});

test('session_offline_lockdown is internal, default-on, and rolls back by env', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({ JENNY_ENABLE_SESSION_OFFLINE_LOCKDOWN: '0' });
  const enabled = buildFeatureFlags({ JENNY_ENABLE_SESSION_OFFLINE_LOCKDOWN: '1' });

  assert.equal(defaults.session_offline_lockdown, true);
  assert.equal(disabled.session_offline_lockdown, false);
  assert.equal(enabled.session_offline_lockdown, true);
  assert.equal(INTERNAL_FEATURE_FLAG_KEYS.includes('session_offline_lockdown'), true);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('session_offline_lockdown'), false);
  assert.deepEqual(normalizeFeatureOverrides({ session_offline_lockdown: false }), {});
});

test('tools_task_board_enabled is internal, default-on, and rolls back by env', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({ JENNY_ENABLE_TOOLS_TASK_BOARD_ENABLED: '0' });
  const enabled = buildFeatureFlags({ JENNY_ENABLE_TOOLS_TASK_BOARD_ENABLED: '1' });

  assert.equal(defaults.tools_task_board_enabled, true);
  assert.equal(disabled.tools_task_board_enabled, false);
  assert.equal(enabled.tools_task_board_enabled, true);
  assert.equal(INTERNAL_FEATURE_FLAG_KEYS.includes('tools_task_board_enabled'), true);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('tools_task_board_enabled'), false);
  assert.deepEqual(normalizeFeatureOverrides({ tools_task_board_enabled: false }), {});
});

test('tools_project_notes_enabled is internal, default-on, and rolls back by env', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({ JENNY_ENABLE_TOOLS_PROJECT_NOTES_ENABLED: '0' });
  const enabled = buildFeatureFlags({ JENNY_ENABLE_TOOLS_PROJECT_NOTES_ENABLED: '1' });

  assert.equal(defaults.tools_project_notes_enabled, true);
  assert.equal(disabled.tools_project_notes_enabled, false);
  assert.equal(enabled.tools_project_notes_enabled, true);
  assert.equal(INTERNAL_FEATURE_FLAG_KEYS.includes('tools_project_notes_enabled'), true);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('tools_project_notes_enabled'), false);
  assert.deepEqual(normalizeFeatureOverrides({ tools_project_notes_enabled: false }), {});
});

test('data_usage_page (row 95) is internal, default-on, and rolls back by env', () => {
  assert.equal(buildFeatureFlags({}).data_usage_page, true);
  assert.equal(buildFeatureFlagDefaults({}).data_usage_page, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_DATA_USAGE_PAGE: '0' }).data_usage_page, false);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_DATA_USAGE_PAGE: '1' }).data_usage_page, true);
  assert.equal(INTERNAL_FEATURE_FLAG_KEYS.includes('data_usage_page'), true);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('data_usage_page'), false);
  assert.deepEqual(normalizeFeatureOverrides({ data_usage_page: false }), {});
});

test('fetch_main_content (row 185) is internal, default-on, and rolls back by env', () => {
  assert.equal(buildFeatureFlags({}).fetch_main_content, true);
  assert.equal(buildFeatureFlagDefaults({}).fetch_main_content, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_FETCH_MAIN_CONTENT: '0' }).fetch_main_content, false);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_FETCH_MAIN_CONTENT: '1' }).fetch_main_content, true);
  assert.equal(INTERNAL_FEATURE_FLAG_KEYS.includes('fetch_main_content'), true);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('fetch_main_content'), false);
  assert.deepEqual(normalizeFeatureOverrides({ fetch_main_content: false }), {});
});

test('grep_grouped_output (row 108) is internal, default-on, and rolls back by env', () => {
  assert.equal(buildFeatureFlags({}).grep_grouped_output, true);
  assert.equal(buildFeatureFlagDefaults({}).grep_grouped_output, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_GREP_GROUPED_OUTPUT: '0' }).grep_grouped_output, false);
  assert.equal(INTERNAL_FEATURE_FLAG_KEYS.includes('grep_grouped_output'), true);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('grep_grouped_output'), false);
});

test('lsp_edit_diagnostics (row 224 C4) is internal, default-on, and rolls back by env', () => {
  assert.equal(buildFeatureFlags({}).lsp_edit_diagnostics, true);
  assert.equal(buildFeatureFlagDefaults({}).lsp_edit_diagnostics, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_LSP_EDIT_DIAGNOSTICS: '0' }).lsp_edit_diagnostics, false);
  assert.equal(INTERNAL_FEATURE_FLAG_KEYS.includes('lsp_edit_diagnostics'), true);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('lsp_edit_diagnostics'), false);
});

test('memory_v2_enabled is internal, default-on, and rolls back by env', () => {
  const defaults = buildFeatureFlags({});
  const disabled = buildFeatureFlags({ JENNY_ENABLE_MEMORY_V2: '0' });

  assert.equal(defaults.memory_v2_enabled, true);
  assert.equal(disabled.memory_v2_enabled, false);
  assert.equal(INTERNAL_FEATURE_FLAG_KEYS.includes('memory_v2_enabled'), true);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('memory_v2_enabled'), false);
  assert.deepEqual(normalizeFeatureOverrides({ memory_v2_enabled: false }), {});
});

test('row 60 harness fixes are internal, default-on, and roll back by env', () => {
  const keys = {
    shell_noninteractive_env: 'JENNY_ENABLE_SHELL_NONINTERACTIVE_ENV',
    shell_head_tail_output: 'JENNY_ENABLE_SHELL_HEAD_TAIL_OUTPUT',
    loop_result_aware_signature: 'JENNY_ENABLE_LOOP_RESULT_AWARE_SIGNATURE',
    edit_match_fallbacks: 'JENNY_ENABLE_EDIT_MATCH_FALLBACKS',
    compaction_reject_truncated_summary: 'JENNY_ENABLE_COMPACTION_REJECT_TRUNCATED_SUMMARY',
    compaction_recall_tool: 'JENNY_ENABLE_COMPACTION_RECALL_TOOL',
    compaction_touched_files: 'JENNY_ENABLE_COMPACTION_TOUCHED_FILES',
    context_cold_trim: 'JENNY_ENABLE_CONTEXT_COLD_TRIM',
    prompt_cache_key: 'JENNY_ENABLE_PROMPT_CACHE_KEY',
  };
  const defaults = buildFeatureFlags({});
  for (const [key, envKey] of Object.entries(keys)) {
    assert.equal(defaults[key], true, key);
    assert.equal(buildFeatureFlags({ [envKey]: '0' })[key], false, key);
    assert.equal(INTERNAL_FEATURE_FLAG_KEYS.includes(key), true, key);
    assert.equal(FEATURE_OVERRIDE_KEYS.includes(key), false, key);
  }
});

test('memory_hybrid_recall is internal, default-off, and turns on by env (row 58 W4)', () => {
  assert.equal(buildFeatureFlags({}).memory_hybrid_recall, false);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_MEMORY_HYBRID_RECALL: '1' }).memory_hybrid_recall, true);
  assert.equal(INTERNAL_FEATURE_FLAG_KEYS.includes('memory_hybrid_recall'), true);
  assert.equal(FEATURE_OVERRIDE_KEYS.includes('memory_hybrid_recall'), false);
  assert.deepEqual(normalizeFeatureOverrides({ memory_hybrid_recall: true }), {});
});

// 2026-11-22: these default-ON chat render flags were collapsed to their ON
// behaviour, and agent_executor, task_lifecycle, task_capsule, mcp_resources and
// workspace_ghost_edit (default OFF, never shipped enabled, or read by nothing)
// were deleted with their code. Their JENNY_ENABLE_<KEY> names stay
// accepted-and-ignored until 1.11.0. Entries past their removeIn release are dropped from the table, so
// the flags retired on 2026-10-05 and 2026-10-06 are no longer listed.
const RETIRED_2026_11_22 = Object.freeze([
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
]);

test('retired 2026-11-22 flags are gone from the registry and their env names are silently ignored', () => {
  const defaults = buildFeatureFlags({});
  const defaultsViaHelper = buildFeatureFlagDefaults({});
  for (const key of RETIRED_2026_11_22) {
    const env = `JENNY_ENABLE_${key.toUpperCase()}`;
    assert.deepEqual(RETIRED_FEATURE_FLAG_ENV_KEYS[key], { env, removeIn: '1.11.0' });
    assert.equal(INTERNAL_FEATURE_FLAG_KEYS.includes(key), false, `${key} left INTERNAL_FEATURE_FLAG_KEYS`);
    assert.equal(FEATURE_OVERRIDE_KEYS.includes(key), false, `${key} is not user-overridable`);
    assert.equal(Object.hasOwn(defaults, key), false, `${key} is not emitted`);
    assert.equal(Object.hasOwn(defaultsViaHelper, key), false, `${key} has no default`);
    assert.equal(Object.values(FORCE_DENY_ENV_KEYS).includes(env), false);
  }
  // A stale stored override for a retired key is dropped, not rejected.
  const staleOverrides = Object.fromEntries(RETIRED_2026_11_22.map((key) => [key, false]));
  assert.deepEqual(normalizeFeatureOverrides(staleOverrides), {});
  // Both kill-switch values are accepted and change nothing.
  for (const value of ['0', '1', 'false', 'true']) {
    const env = Object.fromEntries(RETIRED_2026_11_22.map((key) => [`JENNY_ENABLE_${key.toUpperCase()}`, value]));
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
  const allowed = new Set(['key', 'env', 'default', 'override', 'internal', 'forceDeny', 'dynamicDefault']);
  for (const row of FEATURE_FLAG_TABLE) {
    assert.match(row.key, /^[a-z][a-z0-9_]*$/, `${row.key}: key`);
    assert.match(row.env, /^[A-Z][A-Z0-9_]*$/, `${row.key}: env suffix (no JENNY_ENABLE_ prefix)`);
    assert.equal(typeof row.default, 'boolean', `${row.key}: boolean default`);
    assert.ok(!(row.override && row.internal), `${row.key}: override and internal are exclusive`);
    for (const field of Object.keys(row)) assert.ok(allowed.has(field), `${row.key}: unknown field ${field}`);
    for (const field of ['override', 'internal', 'forceDeny']) {
      assert.ok(row[field] === undefined || row[field] === true, `${row.key}: ${field} is true or absent`);
    }
    assert.equal(Object.isFrozen(row), true);
  }
  const followers = FEATURE_FLAG_TABLE.filter((row) => row.dynamicDefault === 'canonical_m3_rollout');
  assert.deepEqual(followers.map((row) => row.key), ['canonical_turn_events', 'canonical_bridge']);
  for (const row of followers) assert.ok(keys.indexOf('canonical_m3_rollout') < keys.indexOf(row.key));

  assert.deepEqual(FEATURE_OVERRIDE_KEYS, FEATURE_FLAG_TABLE.filter((row) => row.override).map((row) => row.key));
  assert.deepEqual(INTERNAL_FEATURE_FLAG_KEYS, FEATURE_FLAG_TABLE.filter((row) => row.internal).map((row) => row.key));
  assert.deepEqual(FORCE_DENY_ENV_KEYS, Object.fromEntries(FEATURE_FLAG_TABLE
    .filter((row) => row.forceDeny).map((row) => [row.key, `JENNY_ENABLE_${row.env}`])));
  for (const list of [FEATURE_OVERRIDE_KEYS, INTERNAL_FEATURE_FLAG_KEYS, FORCE_DENY_ENV_KEYS]) assert.equal(Object.isFrozen(list), true);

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

test('dynamic defaults follow the agent launcher and the canonical M3 rollout', () => {
  assert.equal(buildFeatureFlagDefaults({}).agent_test_hooks, false);
  assert.equal(buildFeatureFlagDefaults({ JENNY_AGENT_DEV: '1' }).agent_test_hooks, true);
  assert.equal(buildFeatureFlagDefaults({ JENNY_AGENT_DEV: '1' }).surface_effect_gallery, true);
  assert.equal(buildFeatureFlagDefaults({ JENNY_AGENT_DEV: '1', JENNY_ENABLE_AGENT_TEST_HOOKS: '0' }).agent_test_hooks, false);
  assert.equal(buildFeatureFlagDefaults({}).desktop_notifications, true);
  assert.equal(buildFeatureFlagDefaults({ JENNY_AGENT_DEV: '1' }).desktop_notifications, false);
  assert.equal(buildFeatureFlagDefaults({ JENNY_AGENT_DEV: '1', JENNY_AGENT_QUIET: '0' }).desktop_notifications, true);
  const rolledBack = buildFeatureFlagDefaults({ JENNY_ENABLE_CANONICAL_M3_ROLLOUT: '0' });
  assert.equal(rolledBack.canonical_turn_events, false);
  assert.equal(rolledBack.canonical_bridge, false);
  assert.equal(buildFeatureFlagDefaults({}).canonical_bridge, true);
  assert.equal(buildFeatureFlagDefaults({ JENNY_ENABLE_CANONICAL_M3_ROLLOUT: '0', JENNY_ENABLE_CANONICAL_BRIDGE: '1' }).canonical_bridge, true);
});

test('team is an internal default-on flag that env can turn off (row 123; owner, 2026-11-15)', () => {
  assert.equal(buildFeatureFlags({}).team, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_TEAM: '1' }).team, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_TEAM: '0' }).team, false);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('team'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('team'));
});

test('sketch_blocks is an internal default-on flag with the env-only kill switch JENNY_ENABLE_SKETCH_BLOCKS', () => {
  assert.equal(buildFeatureFlags({}).sketch_blocks, true);
  assert.equal(buildFeatureFlagDefaults({}).sketch_blocks, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_SKETCH_BLOCKS: '0' }).sketch_blocks, false);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_SKETCH_BLOCKS: '1' }).sketch_blocks, true);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('sketch_blocks'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('sketch_blocks'));
  assert.equal(buildFeatureFlags({}, { sketch_blocks: false }).sketch_blocks, true, 'no stored override');
});

test('project_boards is an internal default-on flag with the env-only kill switch JENNY_ENABLE_PROJECT_BOARDS', () => {
  assert.equal(buildFeatureFlags({}).project_boards, true);
  assert.equal(buildFeatureFlagDefaults({}).project_boards, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_PROJECT_BOARDS: '0' }).project_boards, false);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_PROJECT_BOARDS: '1' }).project_boards, true);
  assert.ok(INTERNAL_FEATURE_FLAG_KEYS.includes('project_boards'));
  assert.ok(!FEATURE_OVERRIDE_KEYS.includes('project_boards'));
  assert.equal(buildFeatureFlags({}, { project_boards: false }).project_boards, true, 'no stored override');
});
