'use strict';

// Row 261 (Sections 1 & 2): Profile compatibility and selective defaults adoption.
// Distinguishes genuinely new profiles from sparse legacy records, restored profiles,
// and failed reads. Existing profiles keep their old effective values explicitly
// (even where a missing field previously selected a fallback) and are offered a
// dismissible, selective before/after preview without automatic relocation or
// retroactive file authority.

const fs = require('fs');
const path = require('path');

const { defaultFreshModelsDownloadDir, normalizeModelsFolder, normalizeStorage } = require('./shell-config-storage');

const EXISTING_PROFILE_MARKERS = Object.freeze([
  'sessions.db',
  'sessions',
  'setup.json',
  'memory.db',
  'personality',
]);

const LEGACY_AUTO_APPROVE_STREAK_CAP = 250;
const FRESH_AUTO_APPROVE_STREAK_CAP = 1000;

const LEGACY_LOCAL_BUDGETS = Object.freeze({
  maxToolsPerTurn: 500,
  maxChatLoopIterations: 300,
  maxTaskLoopIterations: 300,
  maxToolCallsPerSession: 10000,
  maxWebToolCallsPerTurn: 100,
  maxLoopWallSeconds: 7200,
});

const ADOPTION_KEY_SET = new Set([
  'autoApproveStreakCap',
  'localUnlimitedBudgets',
  'editorScrollback',
  'unfocusedSilentNotifications',
]);

function hasOwn(obj, key) {
  return Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key));
}

function detectSystem24HourClock() {
  try {
    const cycle = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hourCycle;
    return cycle === 'h23' || cycle === 'h24';
  } catch (_error) {
    return null;
  }
}

function hasExistingProfileArtifacts(userDataPath, { fsApi = fs } = {}) {
  const dir = String(userDataPath || '').trim();
  if (!dir) return false;
  for (const name of EXISTING_PROFILE_MARKERS) {
    try {
      if (fsApi.existsSync(path.join(dir, name))) return true;
    } catch (_error) { /* unreadable marker: continue */ }
  }
  return false;
}

function normalizeDefaultsAdoption(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const applied = Array.isArray(source.appliedKeys)
    ? Array.from(new Set(source.appliedKeys.map((k) => String(k || '').trim()).filter((k) => ADOPTION_KEY_SET.has(k))))
    : [];
  const fromVersion = Number(source.fromVersion);
  return {
    inheritedBudgets: Object.keys(LEGACY_LOCAL_BUDGETS).filter((key) =>
      Array.isArray(source.inheritedBudgets) && source.inheritedBudgets.includes(key)),
    available: source.available === true,
    dismissed: source.dismissed === true,
    appliedKeys: applied,
    fromVersion: Number.isSafeInteger(fromVersion) && fromVersion >= 1 ? fromVersion : 64,
  };
}

function migrateV64Defaults(migrated, source, { isFreshProfile = false, systemUse24Hour = null, homedir = '', platform = process.platform } = {}) {
  const next = migrated;
  const rawStorage = normalizeStorage(next.storage || source.storage);
  if (isFreshProfile === true) {
    if (!rawStorage.modelsDownloadDir && !rawStorage.modelsFolder) {
      const defaultDir = defaultFreshModelsDownloadDir({ homedir, platform });
      if (defaultDir) rawStorage.modelsDownloadDir = defaultDir;
    }
    next.storage = rawStorage;
    if (!hasOwn(source, 'autoApproveStreakCap')) {
      next.autoApproveStreakCap = FRESH_AUTO_APPROVE_STREAK_CAP;
    }
    if (!hasOwn(source, 'use24HourTime') && typeof systemUse24Hour === 'boolean') {
      next.use24HourTime = systemUse24Hour;
    }
    next.defaultsAdoption = {
      available: false,
      dismissed: false,
      appliedKeys: [],
      fromVersion: 64,
    };
    return next;
  }

  // Existing, sparse legacy, restored, or unreadable profile: preserve every old
  // effective value explicitly so upgrading, opening Settings, saving an unrelated
  // field, or restarting never silently changes the user's setup.
  next.storage = rawStorage;
  if (!hasOwn(source, 'autoApproveStreakCap')) {
    next.autoApproveStreakCap = LEGACY_AUTO_APPROVE_STREAK_CAP;
  }
  const rawIde = (next.workspaceIde && typeof next.workspaceIde === 'object' ? next.workspaceIde : null)
    || (next.workspace_ide && typeof next.workspace_ide === 'object' ? next.workspace_ide : null)
    || {};
  const sourceIdePrefs = source.workspaceIde && typeof source.workspaceIde === 'object'
    ? (source.workspaceIde.preferences && typeof source.workspaceIde.preferences === 'object'
      ? source.workspaceIde.preferences
      : source.workspaceIde)
    : (source.workspace_ide && typeof source.workspace_ide === 'object'
      ? (source.workspace_ide.preferences && typeof source.workspace_ide.preferences === 'object'
        ? source.workspace_ide.preferences
        : source.workspace_ide)
      : {});
  if (!hasOwn(sourceIdePrefs, 'terminalScrollback')) {
    next.workspaceIde = {
      ...rawIde,
      preferences: {
        ...((rawIde.preferences && typeof rawIde.preferences === 'object') ? rawIde.preferences : {}),
        terminalScrollback: 1000,
      },
    };
  }
  const rawWindowUi = {
    ...(next.window_ui && typeof next.window_ui === 'object' ? next.window_ui : {}),
    ...(next.windowUi && typeof next.windowUi === 'object' ? next.windowUi : {}),
  };
  const sourceWindowUi = (source.windowUi && typeof source.windowUi === 'object' ? source.windowUi : null)
    || (source.window_ui && typeof source.window_ui === 'object' ? source.window_ui : null)
    || {};
  const sourceNotif = sourceWindowUi.notifications && typeof sourceWindowUi.notifications === 'object'
    ? sourceWindowUi.notifications
    : {};
  if (!hasOwn(sourceNotif, 'sound')) {
    next.windowUi = {
      ...rawWindowUi,
      notifications: {
        ...((rawWindowUi.notifications && typeof rawWindowUi.notifications === 'object')
          ? rawWindowUi.notifications
          : {}),
        sound: true,
      },
    };
  }
  const sourceTuning = (source.engineTuning && typeof source.engineTuning === 'object' && !Array.isArray(source.engineTuning))
    ? source.engineTuning
    : ((source.engine_tuning && typeof source.engine_tuning === 'object' && !Array.isArray(source.engine_tuning))
      ? source.engine_tuning
      : {});
  const existingNextTuning = (next.engineTuning && typeof next.engineTuning === 'object' && !Array.isArray(next.engineTuning))
    ? next.engineTuning
    : ((next.engine_tuning && typeof next.engine_tuning === 'object' && !Array.isArray(next.engine_tuning))
      ? next.engine_tuning
      : {});
  const nextTuning = { ...existingNextTuning };
  const inheritedBudgets = [];
  for (const [budgetKey, legacyDefault] of Object.entries(LEGACY_LOCAL_BUDGETS)) {
    if (!hasOwn(sourceTuning, budgetKey) && !hasOwn(nextTuning, budgetKey)) {
      inheritedBudgets.push(budgetKey);
      nextTuning[budgetKey] = legacyDefault;
    }
  }
  next.engineTuning = nextTuning;
  const existingAdoption = hasOwn(source, 'defaultsAdoption')
    ? normalizeDefaultsAdoption(source.defaultsAdoption)
    : null;
  const parsedFrom = Number(source.version ?? 1);
  const fromVersion = Number.isSafeInteger(parsedFrom) && parsedFrom >= 1 ? parsedFrom : 1;
  next.defaultsAdoption = existingAdoption || {
    inheritedBudgets,
    available: true,
    dismissed: false,
    appliedKeys: [],
    fromVersion,
  };
  return next;
}

function buildDefaultsAdoptionPreview(state) {
  const adoption = normalizeDefaultsAdoption(state?.defaultsAdoption);
  const items = [];
  const streak = Number(state?.autoApproveStreakCap);
  if (streak === LEGACY_AUTO_APPROVE_STREAK_CAP) {
    items.push({
      key: 'autoApproveStreakCap',
      title: 'Auto-mode check-in interval',
      before: 'Every 250 consecutive auto-approvals',
      after: 'Every 1,000 consecutive auto-approvals',
      increasesAutonomy: true,
      note: 'Increases autonomy in Auto mode. Ask mode, denials, and mandatory approvals stay unchanged.',
    });
  }
  const tuning = state?.engineTuning && typeof state.engineTuning === 'object' ? state.engineTuning : {};
  const hasLegacyLocalBudget = adoption.inheritedBudgets.some((k) => Number(tuning[k]) === LEGACY_LOCAL_BUDGETS[k]);
  if (hasLegacyLocalBudget) {
    items.push({
      key: 'localUnlimitedBudgets',
      title: 'Remove arbitrary local task caps',
      before: '500 calls / 300 rounds / 2 hours per local turn',
      after: 'No limit on local turns (cloud caps stay unchanged)',
      increasesAutonomy: true,
      note: 'Lets long local tasks finish without arbitrary cutoffs. Explicit user caps and cloud limits stay unchanged.',
    });
  }
  const idePrefs = state?.workspaceIde?.preferences || {};
  if (Number(idePrefs.terminalScrollback) === 1000) {
    items.push({
      key: 'editorScrollback',
      title: 'Editor terminal scrollback',
      before: '1,000 lines',
      after: '5,000 lines',
      increasesAutonomy: false,
      note: 'Keeps more terminal output history in the Workspace editor.',
    });
  }
  const notif = state?.windowUi?.notifications || {};
  if (notif.sound === true) {
    items.push({
      key: 'unfocusedSilentNotifications',
      title: 'Silent unfocused desktop notifications',
      before: 'Sound on',
      after: 'Silent when unfocused, without reply previews',
      increasesAutonomy: false,
      note: 'Keeps desktop notifications quiet while you work in other apps.',
    });
  }
  return {
    available: adoption.available && !adoption.dismissed && items.length > 0,
    dismissed: adoption.dismissed,
    appliedKeys: adoption.appliedKeys,
    fromVersion: adoption.fromVersion,
    items,
  };
}

const defaultsAdoptionMethods = {
  setModelsDownloadDir(dir) {
    const clean = normalizeModelsFolder(dir);
    if (!clean) {
      throw new Error('Models download directory must be a valid local absolute path.');
    }
    const nextState = {
      ...this.state,
      storage: {
        ...normalizeStorage(this.state.storage),
        modelsDownloadDir: clean,
      },
    };
    this._writeState(nextState, 'storage_models_download_dir_updated');
    return this.getState();
  },

  getDefaultsAdoptionPreview() {
    return buildDefaultsAdoptionPreview(this.state);
  },

  dismissDefaultsAdoption() {
    const current = normalizeDefaultsAdoption(this.state.defaultsAdoption);
    const nextState = {
      ...this.state,
      defaultsAdoption: { ...current, dismissed: true },
    };
    this._writeState(nextState, 'defaults_adoption_dismissed');
    return this.getDefaultsAdoptionPreview();
  },

  applyDefaultsAdoption({ keys = [], dismiss = false } = {}) {
    const chosen = Array.isArray(keys)
      ? Array.from(new Set(keys.map((k) => String(k || '').trim()).filter((k) => ADOPTION_KEY_SET.has(k))))
      : [];
    const prevAdoption = normalizeDefaultsAdoption(this.state.defaultsAdoption);
    const nextState = { ...this.state };
    const applied = [];
    for (const key of chosen) {
      if (key === 'autoApproveStreakCap') {
        nextState.autoApproveStreakCap = FRESH_AUTO_APPROVE_STREAK_CAP;
        applied.push(key);
      } else if (key === 'localUnlimitedBudgets') {
        const nextTuning = { ...(nextState.engineTuning && typeof nextState.engineTuning === 'object' ? nextState.engineTuning : {}) };
        for (const [budgetKey, legacyDefault] of Object.entries(LEGACY_LOCAL_BUDGETS)) {
          if (prevAdoption.inheritedBudgets.includes(budgetKey) && Number(nextTuning[budgetKey]) === legacyDefault) {
            delete nextTuning[budgetKey];
          }
        }
        nextState.engineTuning = nextTuning;
        applied.push(key);
      } else if (key === 'editorScrollback') {
        nextState.workspaceIde = {
          ...(nextState.workspaceIde || {}),
          preferences: {
            ...((nextState.workspaceIde && nextState.workspaceIde.preferences) || {}),
            terminalScrollback: 5000,
          },
        };
        applied.push(key);
      } else if (key === 'unfocusedSilentNotifications') {
        nextState.windowUi = {
          ...(nextState.windowUi || {}),
          notifications: {
            ...((nextState.windowUi && nextState.windowUi.notifications) || {}),
            onlyWhenUnfocused: true,
            sound: false,
            replyPreview: false,
          },
        };
        applied.push(key);
      }
    }
    const mergedApplied = Array.from(new Set([...prevAdoption.appliedKeys, ...applied]));
    nextState.defaultsAdoption = {
      ...prevAdoption,
      inheritedBudgets: applied.includes('localUnlimitedBudgets') ? [] : prevAdoption.inheritedBudgets,
      appliedKeys: mergedApplied,
      dismissed: dismiss === true ? true : prevAdoption.dismissed,
    };
    const reasons = [];
    if (applied.includes('autoApproveStreakCap')) reasons.push('auto_approve_streak_cap_updated');
    if (applied.includes('editorScrollback')) reasons.push('workspace_ide_preferences_updated');
    if (applied.includes('unfocusedSilentNotifications')) reasons.push('window_ui_settings_updated');
    try {
      this._writeState(nextState, 'defaults_adoption_applied', { reasons });
    } catch (error) {
      return {
        ok: false,
        reason: 'write_failed',
        message: String(error?.message || error || 'Could not save settings.'),
        preview: this.getDefaultsAdoptionPreview(),
      };
    }
    return {
      ok: true,
      appliedKeys: applied,
      preview: this.getDefaultsAdoptionPreview(),
      state: this.getState(),
    };
  },
};

module.exports = {
  ADOPTION_KEY_SET,
  FRESH_AUTO_APPROVE_STREAK_CAP,
  LEGACY_AUTO_APPROVE_STREAK_CAP,
  buildDefaultsAdoptionPreview,
  defaultsAdoptionMethods,
  detectSystem24HourClock,
  hasExistingProfileArtifacts,
  migrateV64Defaults,
  normalizeDefaultsAdoption,
};
