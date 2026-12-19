/* services/shell-config-migrations.js - The CONFIG_VERSION ladder for shell-config.json.
 *
 * Forward-only stateful migrateState() steps (v5..v63) and the CONFIG_VERSION they
 * climb to live here; shell-config-state.js re-exports CONFIG_VERSION and calls
 * migrateState() from normalizeState(). Pure additive-only steps whose normalizers
 * run unconditionally in normalizeState() (and subsumed intermediate steps) were
 * pruned in row 235 W1.3 and pinned by tests/release-compat/test_shell_config_migration_ladder.js.
 * Add any new stateful step here and bump CONFIG_VERSION in the same change.
 */
const { normalizeFeatureOverrides } = require('./feature-flags');
const {
  normalizeTipsSettings,
  normalizeWorkspaceState,
} = require('./shell-config-normalizers');
const {
  harvestLegacyEngineTuning,
  stripLegacyEngineTuningKeys,
} = require('./shell-config-engine-tuning');
const {
  APP_ZOOM_DEFAULT,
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
const { migrateCommandSandboxIntro } = require('./shell-config-command-sandbox');
const { migrateV64Defaults } = require('./shell-config-defaults-adoption');

const CONFIG_VERSION = 64;
const RETIRED_ENGINE_TUNING_KEYS = Object.freeze([
  'maxLoopIterations',
  'tokenBudgetReservedForSummary',
  'tokenBudgetToolOverhead',
  'tokenBudgetAutoCompactRatio',
]);
// v62 (strictly subsumes v61): clear pre-Nov-11 and Nov-11 work-budget raises
// plus stored values equal to an old default, while keeping intentional lowerings
// below the original default and overrides at or above the current default.
// Each entry is [original default, current default]; [original, current) is cleared once.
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

function migrateState(value = {}, validWorkspaceSessionIds = null, options = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const isFreshProfile = options && options.isFreshProfile === true;
  const parsedVersion = Number(source.version ?? 1);
  const version = Number.isSafeInteger(parsedVersion) && parsedVersion >= 1 ? parsedVersion : 1;
  const migrated = { ...source };
  if (version < 5) {
    migrated.followUps = [];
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
  // A slice already in the per-root store shape (v37+, e.g. a current file
  // whose version key was lost) skips the flat v35 step: it would drop its
  // preferences and roots. The v36 step normalizes it as a store.
  const flatIde = !isStructuredWorkspaceIde(source.workspaceIde || source.workspace_ide);
  if (version < 35 && flatIde) {
    // Flip a flat Workspace IDE slice still on the pre-v35 default rail layout;
    // keep any customized layout (detection + flip live in workspace-ide-config-schema.js).
    const normalizedFlat = normalizeWorkspaceIde(source.workspaceIde || source.workspace_ide);
    migrated.workspaceIde = migrateWorkspaceIdeSplitDefault(
      source.workspaceIde || source.workspace_ide,
      normalizedFlat
    );
  }
  if (version < 36) {
    migrated.workspaceIde = migrateWorkspaceIdeV36(
      migrated.workspaceIde || source.workspaceIde || source.workspace_ide,
      migrated.toolsWorkspaceRoot || source.tools_workspace_root
    );
  }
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
  if (version < 42) {
    // v39/v40/v42 normalized featureOverrides to drop retired keys prior to v45.
    const rawOverrides = migrated.featureOverrides || source.featureOverrides || source.feature_overrides;
    const overrideSource = rawOverrides && typeof rawOverrides === 'object'
      && !Array.isArray(rawOverrides) ? rawOverrides : {};
    migrated.featureOverrides = normalizeFeatureOverrides(overrideSource);
    delete migrated.feature_overrides;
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
  if (version < 48) {
    // Move legacy flat tuning keys into the owned engineTuning block, then strip
    // the flats; forward-only like every block above.
    migrated.engineTuning = harvestLegacyEngineTuning(migrated, source);
    stripLegacyEngineTuningKeys(migrated);
  }
  if (version < 50) {
    // W7a retired browser/apply_patch; strip legacy flat aliases before
    // normalizeToolsSettings reads them as fallbacks.
    delete migrated.tools_browser_enabled;
    delete migrated.toolsBrowserEnabled;
    delete migrated.tools_apply_patch_enabled;
    delete migrated.toolsApplyPatchEnabled;
  }
  if (version < 56) {
    // Split view: seed the v56 workspace pane layout before v60 checks tabPanes.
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
  if (version < 62) {
    // Clear pre-Nov-11 and Nov-11 work-budget raises, stored values equal to an
    // old default, and session/task/wall-clock budgets, while keeping intentional
    // lowerings below the original default and overrides at or above current default.
    dropRaisedWorkBudgetOverrides(migrated, RAISED_WORK_BUDGET_DEFAULTS_V62, {
      inclusiveLower: true,
    });
  }
  if (version < 63) {
    // Row 214 Q3: a profile with no file yet is new and may start in the command sandbox; an existing
    // profile keeps its setting, and one with the sandbox off is offered the choice once.
    migrated.commandSandbox = migrateCommandSandboxIntro(
      migrated.commandSandbox,
      typeof options?.isFreshProfile === 'boolean' ? isFreshProfile : Object.keys(source).length === 0
    );
  }
  if (version < 64) {
    // Row 261: apply fresh desktop defaults only on genuinely new profiles; preserve
    // all old effective values explicitly on existing, sparse, restored, or failed reads.
    migrateV64Defaults(migrated, source, {
      isFreshProfile,
      systemUse24Hour: typeof options?.systemUse24Hour === 'boolean' ? options.systemUse24Hour : null,
    });
  }
  migrated.version = CONFIG_VERSION;
  return migrated;
}

module.exports = {
  CONFIG_VERSION,
  migrateState,
};
