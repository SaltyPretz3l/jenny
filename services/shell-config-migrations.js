/* services/shell-config-migrations.js - The CONFIG_VERSION ladder for shell-config.json.
 *
 * Extracted from shell-config-state.js as a behavior-preserving move: the
 * forward-only migrateState() steps (v2..v62) and the CONFIG_VERSION they
 * climb to live here; shell-config-state.js re-exports CONFIG_VERSION and calls
 * migrateState() from normalizeState(). Add a new step here and bump
 * CONFIG_VERSION in the same change.
 */
const { normalizeRunMode } = require('./backend/session-preferences-patch');
const { normalizeFeatureOverrides } = require('./feature-flags');
const {
  normalizeCompanion,
  normalizeSkillSettings,
  normalizeTelemetrySettings,
  normalizeTipsSettings,
  normalizeToolsSettings,
  normalizeSafetyMode,
  normalizeUiLanguage,
  normalizeUnattendedGuardMinutes,
  normalizeAutoApproveStreakCap,
  normalizeWorkspaceState,
} = require('./shell-config-normalizers');
const {
  normalizeAssistantIdentity,
  normalizeSetupState,
} = require('./shell-config-setup-state');
const {
  harvestLegacyEngineTuning,
  stripLegacyEngineTuningKeys,
} = require('./shell-config-engine-tuning');
const {
  normalizeOfflineIntelligence,
  normalizeLocalEngines,
  normalizeCodexCliSettings,
} = require('./shell-config-engines');
const {
  APP_ZOOM_DEFAULT,
  normalizeChatUiSettings,
  normalizeWindowUiSettings,
} = require('./shell-config-zoom-state');
const { normalizeHomeConfig } = require('./home-config-schema');
const {
  migrateWorkspaceIdeSplitDefault,
  normalizeWorkspaceIde,
  normalizeWorkspaceIdeStore,
} = require('./workspace-ide-config-schema');
const { isStructuredWorkspaceIde, migrateWorkspaceIdeV36 } = require('./shell-config-workspace-ide-migration');
const {
  normalizeModelTuning,
  normalizePendingLegacyStreamInactivitySeconds,
} = require('./shell-config-model-tuning');
const { normalizeFollowUp } = require('./shell-config-followups-schema');
const { normalizeSessionRuntime } = require('./shell-config-session-runtime');

const CONFIG_VERSION = 62;
const RETIRED_ENGINE_TUNING_KEYS = Object.freeze([
  'maxLoopIterations',
  'tokenBudgetReservedForSummary',
  'tokenBudgetToolOverhead',
  'tokenBudgetAutoCompactRatio',
]);
// v61 (owner decision 2026-12-09): work budgets that were raised, as [old default, new default].
const RAISED_WORK_BUDGET_DEFAULTS = Object.freeze({
  maxToolsPerTurn: [200, 500],
  cloudMaxToolsPerTurn: [200, 500],
  maxChatLoopIterations: [40, 300],
  cloudMaxChatLoopIterations: [40, 300],
  maxWebToolCallsPerTurn: [30, 100],
  cloudMaxWebToolCallsPerTurn: [30, 100],
  maxCodeIntelligenceToolCallsPerTurn: [16, 50],
  maxSubAgentLoopIterations: [25, 60],
});
// v62: v61 checked strictly above the Nov-11 defaults, missing pre-Nov-11 raises
// (0f3a0157f had no migration, e.g. maxToolsPerTurn 40 from default 20), stored
// values equal to an old default, and session/task/wall-clock budgets. Each entry
// is [original default, current default]; [original, current) is cleared once.
const RAISED_WORK_BUDGET_DEFAULTS_V62 = Object.freeze({
  maxToolsPerTurn: [20, 500],
  cloudMaxToolsPerTurn: [200, 500],
  maxChatLoopIterations: [8, 300],
  cloudMaxChatLoopIterations: [40, 300],
  maxTaskLoopIterations: [30, 300],
  maxWebToolCallsPerTurn: [10, 100],
  cloudMaxWebToolCallsPerTurn: [30, 100],
  maxCodeIntelligenceToolCallsPerTurn: [16, 50],
  maxSubAgentLoopIterations: [25, 60],
  maxToolCallsPerSession: [2000, 10000],
  cloudMaxToolCallsPerSession: [2000, 10000],
  maxLoopWallSeconds: [3600, 7200],
});

function dropRaisedWorkBudgetOverrides(migrated, ranges, { inclusiveLower = false } = {}) {
  for (const containerKey of ['engineTuning', 'engine_tuning']) {
    const container = migrated[containerKey];
    if (!container || typeof container !== 'object' || Array.isArray(container)) continue;
    const nextTuning = { ...container };
    for (const [key, [oldDefault, newDefault]] of Object.entries(ranges)) {
      if (!Object.prototype.hasOwnProperty.call(nextTuning, key)) continue;
      const stored = Number(nextTuning[key]);
      const aboveLower = inclusiveLower ? stored >= oldDefault : stored > oldDefault;
      if (Number.isFinite(stored) && aboveLower && stored < newDefault) delete nextTuning[key];
    }
    migrated[containerKey] = nextTuning;
  }
}


function migrateState(value = {}, validWorkspaceSessionIds = null) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const parsedVersion = Number(source.version ?? 1);
  const version = Number.isSafeInteger(parsedVersion) && parsedVersion >= 1 ? parsedVersion : 1;
  const migrated = { ...source };
  if (version < 2) {
    migrated.offlineIntelligence = normalizeOfflineIntelligence(
      source.offlineIntelligence || source.offline_intelligence
    );
  }
  if (version < 3) {
    migrated.workspace = normalizeWorkspaceState(
      source.workspace || source.workspace_state,
      validWorkspaceSessionIds
    );
  }
  if (version < 4) {
    migrated.companion = normalizeCompanion(source.companion);
  }
  if (version < 5) {
    migrated.followUps = [];
  }
  if (version < 6) {
    migrated.skills = normalizeSkillSettings(source.skills);
    migrated.tips = normalizeTipsSettings(source.tips);
  }
  if (version < 7) {
    migrated.tools = normalizeToolsSettings(source.tools, source);
    migrated.featureOverrides = normalizeFeatureOverrides(
      source.featureOverrides || source.feature_overrides
    );
  }
  if (version < 10) {
    migrated.followUps = Array.isArray(source.followUps)
      ? source.followUps
        .map((followUp) => normalizeFollowUp(followUp))
        .filter((followUp) => followUp.id)
      : [];
  }
  if (version < 11) {
    migrated.followUps = Array.isArray(migrated.followUps)
      ? migrated.followUps
        .map((followUp) => normalizeFollowUp({
          ...followUp,
          archivedAt: '',
          history: [],
        }))
        .filter((followUp) => followUp.id)
      : [];
  }
  if (version < 12) {
    migrated.chatUi = normalizeChatUiSettings(source.chatUi || source.chat_ui, source);
  }
  if (version < 13) {
    // No downgrade path: older shells will re-run this migration on read, which is
    // idempotent because normalizeLocalEngines fills defaults for missing keys.
    migrated.localEngines = normalizeLocalEngines(source.localEngines || source.local_engines);
  }
  if (version < 14) {
    migrated.telemetry = normalizeTelemetrySettings(source.telemetry || source, source);
  }
  if (version < 15) {
    migrated.setup = normalizeSetupState(source.setup || source.onboarding);
    migrated.assistantIdentity = normalizeAssistantIdentity(
      source.assistantIdentity || source.assistant_identity
    );
  }
  if (version < 19) {
    migrated.codexCli = normalizeCodexCliSettings(source.codexCli || source.codex_cli);
  }
  if (version < 20) {
    // jen-e desktop overlay was removed in the lean-harness trim. Drop its
    // persisted config key without throwing on legacy payloads that still
    // carry it; unknown keys are otherwise ignored on read.
    delete migrated.jenE;
    delete migrated.jen_e;
  }
  if (version < 21) {
    // local_speech (STT/TTS) was removed in the lean-harness trim. Drop its
    // persisted config key without throwing on legacy payloads that still
    // carry it; unknown keys are otherwise ignored on read.
    delete migrated.speech;
  }
  if (version < 22) {
    // auto_dream (background memory consolidation) was removed in the
    // lean-harness trim. Drop its persisted feature override so legacy payloads
    // that still carry it do not resurface the toggle; normalizeFeatureOverrides
    // already filters unknown keys, this makes the removal explicit.
    if (migrated.featureOverrides && typeof migrated.featureOverrides === 'object') {
      delete migrated.featureOverrides.auto_dream;
    }
    if (migrated.feature_overrides && typeof migrated.feature_overrides === 'object') {
      delete migrated.feature_overrides.auto_dream;
    }
  }
  if (version < 23) {
    // Home dashboard config (link-tile groups).
    migrated.home = normalizeHomeConfig(source.home);
  }
  // A slice already in the per-root store shape (v37+, e.g. a current file
  // whose version key was lost) skips the flat v24-v35 steps: they would drop
  // its preferences and roots. The v36 step normalizes it as a store.
  const flatIde = !isStructuredWorkspaceIde(source.workspaceIde || source.workspace_ide);
  if (version < 24 && flatIde) {
    // Workspace IDE page UI state (open tabs, rail layout).
    migrated.workspaceIde = normalizeWorkspaceIde(source.workspaceIde || source.workspace_ide);
  }
  if (version < 25 && flatIde) {
    // Workspace IDE editor preferences (fontSize/tabSize/minimap/lineNumbers/
    // renderWhitespace/eol). Base off the already-migrated slice so a v24 payload
    // keeps its tabs/rail layout and only gains the new defaults; normalizeWorkspaceIde
    // is idempotent so re-normalizing is harmless.
    migrated.workspaceIde = normalizeWorkspaceIde(migrated.workspaceIde || source.workspaceIde || source.workspace_ide);
  }
  if (version < 26 && flatIde) {
    // Workspace IDE bottom panel: Terminal + Problems were re-homed out of the
    // rail into a collapsible bottom container, adding bottomPanelOpen/Height/
    // ActiveView and dropping 'terminal'/'problems' from the railPanel whitelist.
    // normalizeWorkspaceIde is idempotent and now omits those rail values, so a
    // single re-run BOTH fills the new defaults AND coerces a stale
    // railPanel:'terminal'/'problems' back to 'explorer'. Base off the already-
    // migrated slice so tabs + editor prefs survive the v24/v25 chain.
    migrated.workspaceIde = normalizeWorkspaceIde(migrated.workspaceIde || source.workspaceIde || source.workspace_ide);
  }
  if (version < 27 && flatIde) {
    // Workspace IDE secondary sidebar: a second static side container opposite
    // the primary rail, hosting one of the existing rail panels. Adds
    // secondaryPanelOpen/secondaryPanel/secondaryWidth. normalizeWorkspaceIde is
    // idempotent and now fills those defaults, so a single re-run off the
    // already-migrated slice keeps tabs/rail/editor/bottom-panel state intact.
    migrated.workspaceIde = normalizeWorkspaceIde(migrated.workspaceIde || source.workspaceIde || source.workspace_ide);
  }
  if (version < 28 && flatIde) {
    // Workspace IDE secondary sidebar moves from a second-instance "clone" model
    // to a single-instance per-panel LOCATION model (VSCode "Move View"): adds
    // panelLocations (id -> 'primary'|'secondary', all 'primary' by default).
    // No seeding from the old secondaryPanel/secondaryPanelOpen clone fields —
    // the feature was unpushed, a clone != a location, and a clean all-primary
    // default is least-surprising. normalizeWorkspaceIde is idempotent and now
    // fills the panelLocations default + cross-validates the active railPanel/
    // secondaryPanel against it, so one re-run off the already-migrated slice
    // keeps tabs/rail/editor/bottom-panel state intact.
    migrated.workspaceIde = normalizeWorkspaceIde(migrated.workspaceIde || source.workspaceIde || source.workspace_ide);
  }
  if (version < 29 && flatIde) {
    // v29 added the Workspace IDE inline-autocomplete preferences (the feature
    // was removed 2026-10-01; normalizing now drops those keys). The step stays
    // a plain re-normalize: normalizeWorkspaceIde is idempotent, so one re-run
    // off the already-migrated slice keeps all prior IDE state intact.
    migrated.workspaceIde = normalizeWorkspaceIde(migrated.workspaceIde || source.workspaceIde || source.workspace_ide);
  }
  if (version < 30) {
    // Scratchpad goes from a single { text, updatedAt } blob to multiple named
    // notes (tabs). normalizeHomeConfig -> normalizeHomeScratchpad promotes a
    // legacy { text } into one seed note ("Note 1") and always emits >= 1 note,
    // so re-normalizing the already-migrated home slice BOTH seeds the new
    // multi-note shape AND leaves an already-v30 payload untouched. Base off
    // migrated.home (set at v23) so links/widgets/calendar/focusMode
    // survive the chain.
    migrated.home = normalizeHomeConfig(migrated.home || source.home);
  }
  if (version < 31 && flatIde) {
    // Workspace IDE debounced auto-save adds `autoSaveEnabled` (DEFAULT-OFF —
    // this writes the user's files, so existing configs must NOT silently start
    // auto-writing; normalizeWorkspaceIde defaults a missing/non-true value to
    // false). normalizeWorkspaceIde is idempotent, so a single re-run off the
    // already-migrated slice fills the new default while keeping all prior IDE
    // state intact (the v24–v29 idiom).
    migrated.workspaceIde = normalizeWorkspaceIde(migrated.workspaceIde || source.workspaceIde || source.workspace_ide);
  }
  if (version < 32 && flatIde) {
    // Workspace IDE pinned tabs now persist across restart. Previously the
    // normalizer stripped `pinned` from each open tab (runtime-only); the
    // schema now passes it through. This migration is a pure re-normalize:
    // old configs simply have no pinned tabs, so there is nothing to backfill.
    // normalizeWorkspaceIde is idempotent, so a single re-run off the
    // already-migrated slice keeps all prior IDE state intact (the v24–v31 idiom).
    migrated.workspaceIde = normalizeWorkspaceIde(migrated.workspaceIde || source.workspaceIde || source.workspace_ide);
  }
  if (version < 33) {
    // Overall app zoom (Electron webContents.setZoomFactor) adds the windowUi
    // slice. Old configs have no windowUi, so normalizeWindowUiSettings fills
    // the current default — nothing to backfill.
    migrated.windowUi = normalizeWindowUiSettings(source.windowUi || source.window_ui, source);
  }
  if (version < 34 && flatIde) {
    // Workspace IDE editor column rulers (`rulers`, array of column ints, default
    // []) + save-time hygiene (`formatOnSave`/`trimTrailingWhitespace`/
    // `insertFinalNewline`, all DEFAULT-OFF). Old configs have none, so
    // normalizeWorkspaceIde defaults rulers to [] and the bools to false —
    // nothing to backfill. Idempotent re-run off the already-migrated slice keeps
    // prior IDE state intact (the v24–v33 idiom; normalizeState also re-normalizes
    // workspaceIde unconditionally on every read).
    migrated.workspaceIde = normalizeWorkspaceIde(migrated.workspaceIde || source.workspaceIde || source.workspace_ide);
  }
  if (version < 35 && flatIde) {
    // The default Workspace IDE rail layout split: Explorer + Search dock left
    // (primary rail), Jenny's Changes + Source Control dock right (secondary
    // sidebar, collapsed). Flip a slice still on the prior default; keep any
    // customized layout (detection + flip live in workspace-ide-config-schema.js).
    migrated.workspaceIde = migrateWorkspaceIdeSplitDefault(
      source.workspaceIde || source.workspace_ide,
      migrated.workspaceIde
    );
  }
  if (version < 36) {
    migrated.workspaceIde = migrateWorkspaceIdeV36(
      migrated.workspaceIde || source.workspaceIde || source.workspace_ide,
      migrated.toolsWorkspaceRoot || source.tools_workspace_root
    );
  }
  if (version < 37) migrated.workspaceIde = normalizeWorkspaceIdeStore(migrated.workspaceIde);
  if (version < 38) {
    const rawOldOverrides = source.featureOverrides || source.feature_overrides;
    const oldOverrideSource = rawOldOverrides && typeof rawOldOverrides === 'object'
      && !Array.isArray(rawOldOverrides) ? rawOldOverrides : {};
    const oldOverrides = normalizeFeatureOverrides(oldOverrideSource);
    migrated.workspaceIde = normalizeWorkspaceIdeStore(
      migrated.workspaceIde || source.workspaceIde || source.workspace_ide
    );
    if (oldOverrideSource.workspace_auto_save === false) {
      migrated.workspaceIde = {
        ...migrated.workspaceIde,
        preferences: {
          ...migrated.workspaceIde.preferences,
          // Row 82: the mode is the gate; the boolean is its mirror.
          autoSaveMode: 'off',
          autoSaveEnabled: false,
        },
      };
    }
    const nextOverrides = { ...oldOverrides };
    delete nextOverrides.workspace_auto_save;
    migrated.featureOverrides = nextOverrides;
    delete migrated.feature_overrides;
    migrated.modelTuning = normalizeModelTuning(
      source.modelTuning || source.model_tuning,
      normalizePendingLegacyStreamInactivitySeconds(
        source.chunkInactivitySeconds ?? source.chunk_inactivity_seconds
      )
    );
    delete migrated.chunkInactivitySeconds;
    delete migrated.chunk_inactivity_seconds;
    delete migrated.preserveThinking;
    delete migrated.preserve_thinking;
  }
  if (version < 39) {
    const rawOverrides = migrated.featureOverrides || source.featureOverrides || source.feature_overrides;
    const overrideSource = rawOverrides && typeof rawOverrides === 'object'
      && !Array.isArray(rawOverrides) ? rawOverrides : {};
    const nextOverrides = { ...overrideSource };
    delete nextOverrides.memory_extraction;
    delete nextOverrides.session_memory;
    delete nextOverrides.cron_scheduler;
    migrated.featureOverrides = normalizeFeatureOverrides(nextOverrides);
    delete migrated.feature_overrides;
  }
  if (version < 40) {
    const rawOverrides = migrated.featureOverrides || source.featureOverrides || source.feature_overrides;
    const overrideSource = rawOverrides && typeof rawOverrides === 'object'
      && !Array.isArray(rawOverrides) ? rawOverrides : {};
    const nextOverrides = { ...overrideSource };
    delete nextOverrides.cost_tracker;
    migrated.featureOverrides = normalizeFeatureOverrides(nextOverrides);
    delete migrated.feature_overrides;
  }
  // v41 introduced memory.captureSuggestions; retired 2026-10-14 without a
  // version bump, the key is dropped on load. The memory section now carries
  // the memory v2 switches; normalizeMemorySettings defaults a missing one.
  if (version < 42) {
    const rawOverrides = migrated.featureOverrides || source.featureOverrides || source.feature_overrides;
    const overrideSource = rawOverrides && typeof rawOverrides === 'object'
      && !Array.isArray(rawOverrides) ? rawOverrides : {};
    const nextOverrides = { ...overrideSource };
    delete nextOverrides.prompt_cache;
    delete nextOverrides.tool_search;
    migrated.featureOverrides = normalizeFeatureOverrides(nextOverrides);
    delete migrated.feature_overrides;
  }
  if (version < 43) {
    // Generation profiles are additive and default-empty. The bounded
    // normalizer preserves every v42 stream-timeout entry while discarding any
    // malformed forward-written profile independently.
    migrated.modelTuning = normalizeModelTuning(
      migrated.modelTuning || source.modelTuning || source.model_tuning
    );
  }
  if (version < 44) {
    // Personal and project skill bodies are trust-bearing context. Historical
    // releases defaulted both scopes on, so a stored true cannot prove that
    // the owner opted in. Revoke those implicit grants once; bundled skills
    // remain enabled and either untrusted scope can be enabled explicitly.
    migrated.skills = {
      bundledEnabled: true,
      userEnabled: false,
      projectEnabled: false,
    };
  }
  if (version < 45) {
    // Contextual tips used to require two independent switches:
    // featureOverrides.tips_surface and tips.enabled. Preserve their effective
    // conjunction once, then retire both persisted controls in favor of the
    // single Home-owned showContextualTips preference.
    const rawHome = migrated.home || source.home;
    const homeSource = rawHome && typeof rawHome === 'object' && !Array.isArray(rawHome)
      ? rawHome
      : {};
    const rawTips = migrated.tips || source.tips;
    const tipsSource = rawTips && typeof rawTips === 'object' && !Array.isArray(rawTips)
      ? rawTips
      : {};
    const rawOverrides = migrated.featureOverrides || source.featureOverrides || source.feature_overrides;
    const overrideSource = rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)
      ? rawOverrides
      : {};
    const originalHome = source.home && typeof source.home === 'object' && !Array.isArray(source.home)
      ? source.home
      : {};
    const showContextualTips = Object.prototype.hasOwnProperty.call(originalHome, 'showContextualTips')
      ? originalHome.showContextualTips === true
      : source.version == null
        ? true
        : overrideSource.tips_surface === true && tipsSource.enabled !== false;
    migrated.home = normalizeHomeConfig({ ...homeSource, showContextualTips });
    migrated.tips = normalizeTipsSettings(tipsSource);
    const nextOverrides = { ...overrideSource };
    delete nextOverrides.tips_surface;
    migrated.featureOverrides = normalizeFeatureOverrides(nextOverrides);
    delete migrated.feature_overrides;
  }
  if (version < 46) {
    // Retired the inline-autocomplete GPU opt-in. Re-normalizing drops it from
    // both legacy flat and v37+ store shapes while preserving every remaining
    // global preference and root-scoped IDE state.
    migrated.workspaceIde = normalizeWorkspaceIdeStore(
      migrated.workspaceIde || source.workspaceIde || source.workspace_ide
    );
  }
  if (version < 47) {
    // Personality v3 retired the four canned profiles and the custom-text
    // overlay: the assistant identity is now the NAME only, and tone lives in
    // the user-owned PERSONALITY.md note. The personality-workspace v3
    // migration reads the retired `profile` / `customText` values from the
    // on-disk shell-config before this bump drops them, so no user text is
    // lost. Re-normalizing is what removes the keys; agentName is preserved.
    // The personality-workspace v3 migration is what carries any retired
    // customText into PERSONALITY.md; it snapshots shell-config.json at
    // service construction, before this bump can rewrite the file.
    migrated.assistantIdentity = normalizeAssistantIdentity(
      migrated.assistantIdentity || source.assistantIdentity || source.assistant_identity
    );
    delete migrated.assistant_identity;
  }
  if (version < 48) {
    // Move legacy flat tuning keys into the owned engineTuning block, then strip
    // the flats; forward-only like every block above.
    migrated.engineTuning = harvestLegacyEngineTuning(migrated, source);
    stripLegacyEngineTuningKeys(migrated);
  }
  if (version < 49) {
    migrated.defaultRunMode = normalizeRunMode(migrated.defaultRunMode);
  }
  if (version < 50) {
    // W7a retired browser/apply_patch; re-normalizing strips the nested
    // tools.browser/tools.applyPatch keys through the allowlist-shaped schema.
    delete migrated.tools_browser_enabled;
    delete migrated.toolsBrowserEnabled;
    delete migrated.tools_apply_patch_enabled;
    delete migrated.toolsApplyPatchEnabled;
  }
  if (version < 51) {
    migrated.skills = normalizeSkillSettings(migrated.skills || source.skills);
  }
  if (version < 52) {
    migrated.uiLanguage = normalizeUiLanguage(source.uiLanguage);
    migrated.safetyMode = normalizeSafetyMode(source.safetyMode);
    migrated.unattendedGuardMinutes = normalizeUnattendedGuardMinutes(
      source.unattendedGuardMinutes
    );
  }
  if (version < 54) migrated.sessionRuntime = normalizeSessionRuntime(source.session_runtime || source.sessionRuntime);
  if (version < 55) {
    migrated.autoApproveStreakCap = normalizeAutoApproveStreakCap(source.autoApproveStreakCap);
  }
  if (version < 56) {
    // Split view: the workspace gains its pane layout (panes, focusedPaneId,
    // splitRatio). A v55 file has none, so one pane is seeded from the active
    // tab; openSessionIds is untouched and never grown from the panes.
    migrated.workspace = normalizeWorkspaceState(
      migrated.workspace || migrated.workspace_state,
      validWorkspaceSessionIds
    );
  }
  if (version < 57) {
    // Stored 100 cannot be distinguished from an explicit choice. Flipping it
    // is the owner's call (2026-09-29), like the v35 default flip. Compare the
    // NORMALIZED value: a string "100" or the snake_case alias reads as 100.
    const storedWindowUi = migrated.windowUi || migrated.window_ui;
    if (normalizeWindowUiSettings(storedWindowUi, migrated).appZoomPercent === 100) {
      migrated.windowUi = { ...storedWindowUi, appZoomPercent: APP_ZOOM_DEFAULT };
    }
  }
  if (version < 58) {
    // The token-budget switch and four compaction/loop tuning knobs left the
    // Settings UI. A stored value would keep acting invisibly (an override beats
    // JENNY_ENABLE_TOKEN_BUDGET), so drop them once and let the defaults apply.
    const rawOverrides = migrated.featureOverrides || source.featureOverrides || source.feature_overrides;
    const overrideSource = rawOverrides && typeof rawOverrides === 'object'
      && !Array.isArray(rawOverrides) ? rawOverrides : {};
    const nextOverrides = { ...overrideSource };
    delete nextOverrides.token_budget;
    migrated.featureOverrides = normalizeFeatureOverrides(nextOverrides);
    delete migrated.feature_overrides;
    for (const containerKey of ['engineTuning', 'engine_tuning']) {
      const container = migrated[containerKey];
      if (!container || typeof container !== 'object' || Array.isArray(container)) continue;
      const nextTuning = { ...container };
      for (const key of RETIRED_ENGINE_TUNING_KEYS) delete nextTuning[key];
      migrated[containerKey] = nextTuning;
    }
  }
  if (version < 59) {
    // Home weather was retired on the owner's decision (DPR-010, 2026-10-02):
    // it polled Open-Meteo with a saved location and no visible control.
    // Forget any stored coordinates once; normalizeHomeConfig no longer
    // carries the key either.
    const home = migrated.home || source.home;
    if (home && typeof home === 'object' && !Array.isArray(home)) {
      const { weather: _retiredWeather, ...homeWithoutWeather } = home;
      migrated.home = homeWithoutWeather;
    }
  }
  if (version < 60) {
    // Chat tabs belong to a pane (row 190 Wave 3). A two-pane workspace seeds
    // its pane-1 session into the sparse `tabPanes` map; every other tab stays
    // in pane 0. A workspace that already stores the map is left as stored.
    const storedWorkspace = migrated.workspace || migrated.workspace_state;
    if (storedWorkspace && typeof storedWorkspace === 'object' && !Array.isArray(storedWorkspace)
      && !Object.prototype.hasOwnProperty.call(storedWorkspace, 'tabPanes')) {
      const workspace = normalizeWorkspaceState(storedWorkspace, validWorkspaceSessionIds);
      const paneOneSessionId = workspace.panes.length > 1 ? workspace.panes[1].sessionId : '';
      migrated.workspace = paneOneSessionId
        ? { ...workspace, tabPanes: { [paneOneSessionId]: 1 } }
        : workspace;
    }
  }
  if (version < 61) {
    // The work budgets were raised. A stored value strictly between the old and
    // the new default was a raise and would now read as a lowering, so drop it
    // once and let the new default apply. Lowered values and values at or above
    // the new default are kept.
    dropRaisedWorkBudgetOverrides(migrated, RAISED_WORK_BUDGET_DEFAULTS);
  }
  if (version < 62) {
    // Follow-up to v61: also clear pre-Nov-11 raises (such as maxToolsPerTurn: 40
    // from the old 20 default), stored values equal to an old default, and the
    // omitted session/task/wall-clock budgets, while keeping intentional lowerings
    // below the original default and overrides at or above the current default.
    dropRaisedWorkBudgetOverrides(migrated, RAISED_WORK_BUDGET_DEFAULTS_V62, {
      inclusiveLower: true,
    });
  }
  migrated.version = CONFIG_VERSION;
  return migrated;
}

module.exports = {
  CONFIG_VERSION,
  migrateState,
};
