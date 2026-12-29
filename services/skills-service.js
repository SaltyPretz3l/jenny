const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { normalizeString } = require('./shared/normalize');

const {
  DEFAULT_SKILLS,
  normalizeSkillSettings,
} = require('./shell-config-service');
const { isWorkspaceRootChangeReason } = require('./workspace-root-change-reasons');
const { authorityProjectRoot, createScopeFolder } = require('./skills-project-scope');
const { cloneSkillScope, cloneSkillsState } = require('./skills-state-clone');
const {
  SCOPE_BUNDLED,
  SCOPE_PROJECT,
  SCOPE_USER,
  buildEntryFromFile,
  readScope,
  scanScope,
} = require('./skills/skills-scope-scanner');
const { DEFAULT_DEBOUNCE_MS, DEFAULT_FALLBACK_MS, createSkillsWatcher } = require('./skills/skills-watch');
const { createSkillAuthoringManager } = require('./skills/skills-authoring');

function resolveScopeEnabled(scope, settings) {
  if (scope === SCOPE_BUNDLED) {
    return settings.bundledEnabled === true;
  }
  if (scope === SCOPE_USER) {
    return settings.userEnabled === true;
  }
  return settings.projectEnabled === true;
}

class SkillsService extends EventEmitter {
  constructor({
    configService,
    bundledRoot,
    openPathImpl,
    featureEnabled = false,
    userDataPath = '',
    isSaveSkillEnabled = () => true,
    homedir = os.homedir,
    logger = null,
    watchIntervalMs = DEFAULT_FALLBACK_MS,
    watchDebounceMs = DEFAULT_DEBOUNCE_MS,
    watchImpl = null,
    fsImpl = fs,
    readFileImpl = fs.readFileSync,
    buildEntryFromFileImpl = buildEntryFromFile,
    realpathImpl = fs.realpathSync.native ? (targetPath) => fs.realpathSync.native(targetPath) : (targetPath) => fs.realpathSync(targetPath),
  } = {}) {
    super();
    if (!configService) {
      throw new Error('configService is required for SkillsService.');
    }
    this.configService = configService;
    this.bundledRoot = normalizeString(bundledRoot);
    this.featureEnabled = featureEnabled === true;
    this.openPathImpl = typeof openPathImpl === 'function' ? openPathImpl : async () => '';
    this.homedir = typeof homedir === 'function' ? homedir : () => os.homedir();
    this.logger = typeof logger === 'function' ? logger : null;
    this.watchIntervalMs = Math.max(0, Number(watchIntervalMs) || 0);
    this.fsImpl = fsImpl || fs;
    this.readFileImpl = typeof readFileImpl === 'function' ? readFileImpl : fs.readFileSync;
    this.buildEntryFromFileImpl =
      typeof buildEntryFromFileImpl === 'function' ? buildEntryFromFileImpl : buildEntryFromFile;
    this.realpathImpl = typeof realpathImpl === 'function' ? realpathImpl : ((targetPath) => targetPath);
    this._windowVisible = true;
    this._watchScanInFlight = false;
    this._lastWatchSignature = '';
    this._lastScopeScan = null;
    this._bundledScan = null;
    this._bundledScopeState = null;
    // Nothing is read here: the first scan runs on the first getState() or
    // refreshState(), and only then do the folder watchers start.
    this.lastState = null;
    this._handleConfigChanged = this._handleConfigChanged.bind(this);
    this._pollForChanges = this._pollForChanges.bind(this);
    if (typeof this.configService.on === 'function') {
      this.configService.on('changed', this._handleConfigChanged);
    }
    this._watcher = createSkillsWatcher({
      onChange: this._pollForChanges,
      watchImpl: typeof watchImpl === 'function' ? watchImpl
        : (typeof this.fsImpl.watch === 'function' ? this.fsImpl.watch.bind(this.fsImpl) : fs.watch),
      debounceMs: watchDebounceMs,
      fallbackMs: this.watchIntervalMs,
      logger: this.logger,
    });
    this._authoring = createSkillAuthoringManager({
      skillService: this,
      userDataPath,
      isEnabled: () => this.featureEnabled && (typeof isSaveSkillEnabled === 'function' ? isSaveSkillEnabled() !== false : isSaveSkillEnabled !== false),
      fsImpl: this.fsImpl,
    });
  }

  dispose() {
    if (typeof this.configService.off === 'function') {
      this.configService.off('changed', this._handleConfigChanged);
    } else if (typeof this.configService.removeListener === 'function') {
      this.configService.removeListener('changed', this._handleConfigChanged);
    }
    this._watcher.close();
    this._authoring?.dispose();
  }

  // The watchers only push 'changed' to the Skills UI; getState() rescans on
  // demand. So a hidden or minimised window releases them, and showing the
  // window runs one scan at once so the UI catches up and the watchers rebind.
  setWindowVisible(visible) {
    const nextVisible = visible !== false;
    if (nextVisible === this._windowVisible) return;
    this._windowVisible = nextVisible;
    if (!nextVisible) {
      this._watcher.pause();
      return;
    }
    if (this._canWatch()) this._pollForChanges();
  }

  _log(level, event, details = {}) {
    if (!this.logger) {
      return;
    }
    this.logger(level, event, details);
  }

  _handleConfigChanged(_state, context = {}) {
    const reason = normalizeString(context.reason);
    if (
      isWorkspaceRootChangeReason(reason)
      || reason === 'skills_settings_updated'
    ) {
      this.refreshState({
        emit: true,
        reason: reason || 'skills_state_refreshed',
        force: true,
      });
    }
  }

  _getSettings() {
    return normalizeSkillSettings(this.configService.getState()?.skills || DEFAULT_SKILLS);
  }

  _getToolsWorkspaceRoot() {
    return normalizeString(this.configService.getState()?.toolsWorkspaceRoot);
  }

  getBundledRoot() {
    return this.bundledRoot;
  }

  getUserRoot() {
    return path.join(this.homedir(), '.companion', 'skills');
  }

  getProjectRoot() {
    const workspaceRoot = this._getToolsWorkspaceRoot();
    if (!workspaceRoot) {
      return '';
    }
    return path.join(workspaceRoot, '.jenny', 'skills');
  }

  _buildScopes(settings = this._getSettings()) {
    const toolsWorkspaceRoot = this._getToolsWorkspaceRoot();
    return [
      {
        scope: SCOPE_BUNDLED,
        label: 'Bundled',
        root: this.getBundledRoot(),
        enabled: resolveScopeEnabled(SCOPE_BUNDLED, settings),
      },
      {
        scope: SCOPE_USER,
        label: 'User',
        root: this.getUserRoot(),
        enabled: resolveScopeEnabled(SCOPE_USER, settings),
      },
      {
        scope: SCOPE_PROJECT,
        label: 'Project',
        root: this.getProjectRoot(),
        enabled: resolveScopeEnabled(SCOPE_PROJECT, settings),
        blocked: !toolsWorkspaceRoot,
        workspaceRoot: toolsWorkspaceRoot || '',
      },
    ];
  }

  // Watching needs a first scan (nothing to compare before it), the feature on,
  // a visible window, and a non-zero fallback interval (0 turns watching off).
  _canWatch() {
    return this.featureEnabled && this._windowVisible && this.watchIntervalMs > 0 && this.lastState !== null;
  }

  // Bind the debounced watchers to the user and project roots the last scan saw
  // (never the read-only bundle). A folder the scan did not find rides the slow
  // fallback timer until it appears.
  _syncWatchers() {
    if (!this._canWatch()) {
      this._watcher.pause();
      return;
    }
    const watched = [];
    const missing = [];
    for (const { scopeDef, normalizedPath, rootStats } of this._lastScopeScan.scopes) {
      if (scopeDef.scope === SCOPE_BUNDLED || !scopeDef.enabled || scopeDef.blocked || !normalizedPath) continue;
      (rootStats?.isDirectory() ? watched : missing).push(normalizedPath);
    }
    this._watcher.update(watched, missing);
  }

  _buildWatchSignature() {
    const settings = this._getSettings();
    const scopes = this._buildScopes(settings).map((scopeDef) => {
      // Safe to memoize: the bundled tree is read-only at runtime (packed
      // into the asar), so it cannot change out from under a cached scan.
      // `refreshState({ force: true })` clears this cache explicitly for the
      // one case where it can change -- editing a bundled SKILL.md in dev.
      if (scopeDef.scope === SCOPE_BUNDLED && scopeDef.enabled && this._bundledScan) {
        return { ...this._bundledScan, scopeDef };
      }
      const scopeScan = scanScope(scopeDef, this.fsImpl);
      if (scopeDef.scope === SCOPE_BUNDLED && scopeDef.enabled) {
        this._bundledScan = scopeScan;
      }
      return scopeScan;
    });
    this._lastScopeScan = { settings, scopes };
    const snapshot = scopes.map((scopeScan) => {
      const { scopeDef, normalizedPath, rootStats, files } = scopeScan;
      if (!scopeDef.enabled) {
        return {
          scope: scopeDef.scope,
          enabled: false,
          path: normalizedPath,
          status: 'disabled',
        };
      }
      if (scopeDef.blocked) {
        return {
          scope: scopeDef.scope,
          blocked: true,
          workspaceRoot: normalizeString(scopeDef.workspaceRoot),
        };
      }
      if (!normalizedPath) {
        return {
          scope: scopeDef.scope,
          path: '',
          status: 'missing',
        };
      }
      if (!rootStats || !rootStats.isDirectory()) {
        return {
          scope: scopeDef.scope,
          path: normalizedPath,
          status: rootStats ? 'invalid' : 'missing',
        };
      }
      return {
        scope: scopeDef.scope,
        path: normalizedPath,
        status: 'ready',
        entries: files.map((file) => file.signatureEntry),
        partial: files.partial === true,
      };
    });
    // Fold the settings into the signature, not just the file stats. _buildState
    // derives entry.enabled from settings.disabledSkillIds, so a signature keyed
    // only on files would let refreshState() serve a memoized snapshot after a
    // skill was disabled. Scope toggles already reach scopeDef.enabled above;
    // this covers the rest of the settings surface.
    return JSON.stringify({ settings, scopes: snapshot });
  }

  _readScope(scopeScan, seenRealPaths) {
    return readScope(scopeScan, seenRealPaths, {
      realpathImpl: this.realpathImpl,
      readFileImpl: this.readFileImpl,
      buildEntryFromFileImpl: this.buildEntryFromFileImpl,
      log: (level, event, details) => this._log(level, event, details),
    });
  }

  _pollForChanges() {
    if (this._watchScanInFlight) {
      return;
    }
    this._watchScanInFlight = true;
    try {
      const nextSignature = this._buildWatchSignature();
      if (nextSignature === this._lastWatchSignature) {
        this._syncWatchers();
        return;
      }
      this._log('INFO', 'skills.changed_detected', {
        reason: 'skills_files_changed',
      });
      this.refreshState({
        emit: true,
        reason: 'skills_files_changed',
        signature: nextSignature,
      });
    } finally {
      this._watchScanInFlight = false;
    }
  }

  _buildState() {
    const { settings, scopes: scopeScans } = this._lastScopeScan;
    const disabledSkillIds = new Set(settings.disabledSkillIds);
    const seenRealPaths = new Set();
    const scopes = scopeScans.map((scopeScan) => {
      const { scopeDef } = scopeScan;
      if (scopeDef.scope === SCOPE_BUNDLED && scopeDef.enabled && this._bundledScopeState) {
        const bundledScope = cloneSkillScope(this._bundledScopeState);
        for (const entry of bundledScope.entries) {
          seenRealPaths.add(entry.realPath);
        }
        return bundledScope;
      }
      const scope = this._readScope(scopeScan, seenRealPaths);
      if (scopeDef.scope === SCOPE_BUNDLED && scopeDef.enabled) {
        this._bundledScopeState = cloneSkillScope(scope);
      }
      return scope;
    });
    return this._summarizeState(scopes, settings, disabledSkillIds);
  }

  _summarizeState(scopes, settings, disabledSkillIds) {
    for (const scope of scopes) {
      for (const entry of scope.entries) {
        const relPath = entry.relPath.replace(/\\/g, '/');
        const skillSlug = relPath.endsWith('/SKILL.md')
          ? relPath.slice(0, -'/SKILL.md'.length)
          : entry.name;
        entry.id = `${scope.scope}/${skillSlug}`;
        entry.enabled = !disabledSkillIds.has(entry.id);
      }
    }
    const entries = scopes.flatMap((scope) => scope.entries);
    const warnings = scopes.flatMap((scope) => scope.warnings || []);
    return {
      featureEnabled: this.featureEnabled,
      settings,
      scopes,
      entries,
      warnings,
      counts: {
        total: entries.filter((entry) => entry.enabled).length,
        always: entries.filter((entry) => entry.enabled && entry.always).length,
        warnings: warnings.length,
      },
    };
  }

  refreshState({
    emit = false,
    reason = 'skills_state_refreshed',
    signature = null,
    force = false,
  } = {}) {
    if (force) {
      // The bundled-scope short-circuits below are safe to memoize because
      // the bundled tree is packed read-only into the asar at runtime -- but
      // that assumption doesn't hold in the dev loop, where a bundled
      // SKILL.md can be edited on disk. force explicitly busts both caches
      // so a forced refresh can actually observe those edits.
      this._bundledScan = null;
      this._bundledScopeState = null;
    }
    const nextSignature = signature === null ? this._buildWatchSignature() : signature;
    if (!force && this.lastState !== null && nextSignature === this._lastWatchSignature) {
      const snapshot = cloneSkillsState(this.lastState);
      this._syncWatchers();
      if (emit) {
        this.emit('changed', snapshot, { reason });
      }
      return snapshot;
    }
    const nextState = this._buildState();
    this.lastState = nextState;
    this._lastWatchSignature = nextSignature;
    const snapshot = cloneSkillsState(this.lastState);
    this._syncWatchers();
    if (emit) {
      this.emit('changed', snapshot, { reason });
    }
    return snapshot;
  }

  // No authority: the open Workspace's catalog (Settings, the watcher). With a
  // captured project authority: the same catalog with the project scope read
  // from THAT project's root (a null root lists no project skills). The scoped
  // read is request-local: it never touches the watch signature or lastState.
  getState({ authority } = {}) {
    const state = this.refreshState();
    if (authority === undefined) return state;
    const projectRoot = authorityProjectRoot(authority);
    const scopeDef = {
      scope: SCOPE_PROJECT,
      label: 'Project',
      root: projectRoot,
      enabled: resolveScopeEnabled(SCOPE_PROJECT, state.settings),
      blocked: !projectRoot,
      workspaceRoot: authority.root_path || '',
    };
    const seenRealPaths = new Set(state.scopes
      .filter((scope) => scope.scope !== SCOPE_PROJECT)
      .flatMap((scope) => scope.entries.map((entry) => entry.realPath)));
    const projectScope = this._readScope(scanScope(scopeDef, this.fsImpl), seenRealPaths);
    const scopes = state.scopes.map((scope) => (scope.scope === SCOPE_PROJECT ? projectScope : scope));
    return cloneSkillsState(this._summarizeState(scopes, state.settings,
      new Set(state.settings.disabledSkillIds)));
  }

  setFeatureEnabled(enabled) {
    const nextValue = enabled === true;
    if (nextValue === this.featureEnabled) {
      // Boot re-applies the same flag: that must not trigger the first scan.
      return this.lastState === null ? null : this.getState();
    }
    this.featureEnabled = nextValue;
    return this.refreshState({
      emit: true,
      reason: 'skills_feature_enabled_updated',
      force: true,
    });
  }

  updateSettings(patch = {}) {
    this.configService.updateSkillsSettings(patch);
    return this.refreshState({
      emit: true,
      reason: 'skills_settings_updated',
    });
  }

  async openScopeFolder(scope) {
    const normalizedScope = normalizeString(scope).toLowerCase();
    const state = this.getState();
    const targetScope = state.scopes.find((entry) => entry.scope === normalizedScope);
    if (!targetScope) {
      throw new Error(`Unknown skill scope: ${normalizedScope}`);
    }
    if (targetScope.status === 'blocked') {
      throw new Error(targetScope.message || 'Project skills are blocked until a workspace root is set.');
    }
    let targetPath = targetScope.path;
    if (!targetPath) {
      if (normalizedScope === SCOPE_BUNDLED) {
        throw new Error('Bundled skills path is unavailable.');
      }
      targetPath = normalizedScope === SCOPE_USER ? this.getUserRoot() : this.getProjectRoot();
    }
    if (normalizedScope !== SCOPE_BUNDLED) {
      createScopeFolder(targetPath, { project: normalizedScope === SCOPE_PROJECT });
    }
    const openResult = await Promise.resolve(this.openPathImpl(targetPath));
    const openError = normalizeString(openResult);
    if (openError) {
      throw new Error(openError);
    }
    return this.refreshState();
  }

  readForEdit(options = {}) {
    return this._authoring.readForEdit(options);
  }

  saveSkill(options = {}) {
    return this._authoring.save(options);
  }

  deleteSkill(options = {}) {
    return this._authoring.remove(options);
  }

  undoDeleteSkill(options = {}) {
    return this._authoring.undoDelete(options);
  }

  getSidecarConfig({ authority } = {}) {
    const projectRoot = authority === undefined ? this.getProjectRoot()
      : authorityProjectRoot(authority);
    const settings = this._getSettings();
    return {
      skills_bundled_root: this.getBundledRoot() || null,
      skills_user_root: this.getUserRoot() || null,
      skills_project_root: projectRoot || null,
      skills_bundled_enabled: settings.bundledEnabled === true,
      skills_user_enabled: settings.userEnabled === true,
      skills_project_enabled: settings.projectEnabled === true && (authority === undefined || !!projectRoot),
      skills_disabled_ids: [...settings.disabledSkillIds],
      skills_auto_index: settings.autoIndex,
    };
  }
}

module.exports = {
  SkillsService,
};
