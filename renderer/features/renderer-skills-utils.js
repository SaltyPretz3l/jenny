(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSkillsUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const windowRef = typeof globalThis !== 'undefined' ? globalThis : {};

  function createSkillsManager(deps) {
    const { state } = deps;
    const { TOAST_SOURCE } = deps.constants;
    const skillsSettingsSection = deps.dom.skillsSettingsSection;
    const {
      escapeHtml,
      renderSettings,
      showToastMessage,
      showShellErrorToast,
      toErrorMessage,
    } = deps.callbacks;
    const toggleSwitch = (typeof globalThis !== 'undefined' && globalThis.inventoryToggleSwitch?.toggleSwitch)
      || (typeof require === 'function' ? require('../inventory/toggle-switch').toggleSwitch : null);
    const actionButton = (typeof globalThis !== 'undefined' && globalThis.inventoryActionButton)
      || (typeof require === 'function' ? require('../inventory/action-button') : null);
    let foldersExpanded = false;

    function text(value) {
      return String(value || '').trim();
    }

    function normalizeEntry(entry) {
      const source = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
      return {
        id: text(source.id),
        enabled: source.enabled !== false,
        scope: text(source.scope),
        name: text(source.name) || 'Unnamed Skill',
        description: text(source.description),
        command: text(source.command),
        allowedTools: Array.isArray(source.allowedTools)
          ? source.allowedTools.map(text).filter(Boolean)
          : [],
      };
    }

    function normalizeWarning(warning) {
      const source = warning && typeof warning === 'object' && !Array.isArray(warning) ? warning : {};
      return { message: text(source.message) || jt('skills.errors.fileLoadFailed', 'A skill file could not be loaded.') };
    }

    function normalizeScope(scope) {
      const source = scope && typeof scope === 'object' && !Array.isArray(scope) ? scope : {};
      return {
        scope: text(source.scope),
        label: text(source.label || source.scope) || 'Scope',
        path: text(source.path),
        enabled: source.enabled === true,
        status: text(source.status) || 'missing',
        blocked: source.blocked === true || source.status === 'blocked',
        entries: Array.isArray(source.entries) ? source.entries.map(normalizeEntry) : [],
        warnings: Array.isArray(source.warnings) ? source.warnings.map(normalizeWarning) : [],
      };
    }

    function normalizeSkillsState(payload) {
      const source = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
      const settings = source.settings && typeof source.settings === 'object' && !Array.isArray(source.settings)
        ? source.settings
        : {};
      const scopes = Array.isArray(source.scopes) ? source.scopes.map(normalizeScope) : [];
      const disabledSkillIds = Array.isArray(settings.disabledSkillIds)
        ? Array.from(new Set(settings.disabledSkillIds.map(text).filter(Boolean)))
        : [];
      const autoIndex = ['auto', 'on', 'off'].includes(settings.autoIndex) ? settings.autoIndex : 'auto';
      return {
        loaded: true,
        featureEnabled: source.featureEnabled === true,
        settings: {
          bundledEnabled: settings.bundledEnabled !== false,
          userEnabled: settings.userEnabled === true,
          projectEnabled: settings.projectEnabled === true,
          disabledSkillIds,
          autoIndex,
        },
        scopes,
        entries: Array.isArray(source.entries) ? source.entries.map(normalizeEntry) : [],
        warnings: Array.isArray(source.warnings) ? source.warnings.map(normalizeWarning) : [],
      };
    }

    function applySkillsPayload(payload) {
      state.skills = normalizeSkillsState(payload);
      return state.skills;
    }

    async function refreshSkillsState() {
      const payload = await windowRef.jennyShell.skills.getState();
      applySkillsPayload(payload);
      return state.skills;
    }

    function skillRowMarkup(entry) {
      const command = entry.command || 'unavailable';
      const description = entry.description || jt('skills.descriptionUnavailable', 'No description provided.');
      const toolCount = entry.allowedTools.length ? escapeHtml(jt('skills.allowedToolsCount', ' · {count} tools', { count: entry.allowedTools.length })) : '';
      return '<div class="settings-field-row skills-settings-row'
        + (entry.enabled ? '' : ' settings-field-row--muted') + '" data-skill-id="' + escapeHtml(entry.id) + '">'
        + '<span class="settings-field-row-text"><strong>' + escapeHtml(entry.name) + '</strong><small>/'
        + escapeHtml(command) + ' · ' + escapeHtml(description) + escapeHtml(toolCount) + '</small></span>'
        + (toggleSwitch?.({ id: 'skillToggle:' + entry.id, checked: entry.enabled,
          label: jt('skills.settings.skillEnabled', '{name} enabled', { name: entry.name }), className: 'skills-settings-row-toggle' }) || '') + '</div>';
    }

    // Resolved at render time: the settings field modules load after this one.
    function descriptorRowMarkup(id, value, options) {
      const load = (path) => (typeof require === 'function' ? require(path) : null);
      const binding = windowRef.rendererSettingsFieldBinding || load('../shell/renderer-settings-field-binding');
      const descriptors = windowRef.rendererSettingsFieldDescriptors || load('../shell/renderer-settings-field-descriptors');
      const descriptor = descriptors?.getSettingDescriptor?.(id);
      if (!binding || !descriptor) return '';
      return binding.renderSettingRow(descriptor, descriptors.normalizeSettingValue(descriptor, value), options);
    }

    function warningMarkup(skillsState, scopes) {
      const warnings = skillsState.warnings.length
        ? skillsState.warnings
        : scopes.flatMap((scope) => scope.warnings);
      if (!warnings.length) return '';
      return '<p class="settings-note" data-skills-warning>'
        + escapeHtml(jtn('skills.warnings.skippedCount', warnings.length, { count: warnings.length, message: warnings[0].message }, '{count} skill file skipped: {message}', '{count} skill files skipped: {message}')) + '</p>';
    }

    function scopeByName(skillsState, scopeName) {
      return skillsState.scopes.find((scope) => scope.scope === scopeName) || normalizeScope({ scope: scopeName });
    }

    function folderControlsMarkup(scope, toggleId) {
      const blocked = scope.blocked || scope.status === 'blocked';
      return '<span class="skills-folder-row-controls">'
        + (toggleSwitch?.({ id: toggleId, checked: scope.enabled,
          label: scope.scope === 'user' ? jt('skills.scopes.personalEnabled', 'Personal skills enabled') : jt('skills.scopes.projectEnabled', 'Project skills enabled'),
          className: 'skills-settings-row-toggle' }) || '')
        + (actionButton?.({ label: jt('common.openFolder', 'Open folder'), variant: 'ghost', size: 'sm', disabled: blocked,
          dataset: { 'skills-action': 'open-folder', 'skills-scope': scope.scope } }) || '') + '</span>';
    }

    function foldersMarkup(skillsState) {
      const userScope = scopeByName(skillsState, 'user');
      const projectScope = scopeByName(skillsState, 'project');
      const userPath = userScope.path || jt('skills.folders.unavailable', 'Folder unavailable');
      const projectPath = projectScope.path || jt('skills.folders.noWorkspaceRoot', 'no workspace root');
      const manageButton = actionButton?.({ label: jt('skills.folders.manage', 'Manage'), variant: 'ghost', size: 'sm',
        ariaExpanded: foldersExpanded, ariaControls: 'skillsFoldersDisclosure',
        dataset: { 'skills-action': 'toggle-folders' } }) || '';
      return '<div class="settings-field-row skills-folders-summary">'
        + '<span class="settings-field-row-text"><strong>' + escapeHtml(jt('skills.folders.heading', 'Your skill folders')) + '</strong><small>'
        + escapeHtml(userPath) + ' · ' + (userScope.enabled ? 'on' : 'off') + ' · '
        + escapeHtml(projectPath) + ' · ' + (projectScope.enabled ? 'on' : 'off') + '</small></span>'
        + manageButton + '</div>'
        + '<div class="skills-folders-disclosure" id="skillsFoldersDisclosure" data-skills-folders-region'
        + (foldersExpanded ? '' : ' hidden') + '>'
        + '<div class="settings-field-row"><span class="settings-field-row-text"><strong>' + escapeHtml(jt('skills.folders.personal', 'Personal skills')) + '</strong><small>'
        + escapeHtml(userPath) + '</small></span>' + folderControlsMarkup(userScope, 'skillsUserToggle') + '</div>'
        + '<div class="settings-field-row"><span class="settings-field-row-text"><strong>' + escapeHtml(jt('skills.folders.project', 'Project skills')) + '</strong><small>'
        + escapeHtml(projectScope.path || jt('skills.folders.setWorkspaceRootFirst', 'Set a workspace root first')) + '</small></span>'
        + folderControlsMarkup(projectScope, 'skillsProjectToggle') + '</div></div>';
    }

    // The rows are rebuilt from markup on every change: a keyboard user's place is found again by the control's own switch name or action.
    function focusedControl() {
      const active = skillsSettingsSection.ownerDocument?.activeElement;
      if (!active || !skillsSettingsSection.contains(active)) return '';
      const quoted = (value) => '"' + String(value).replace(/["\\]/g, '\\$&') + '"';
      const { invToggle, skillsAction, skillsScope } = active.dataset || {};
      if (invToggle || active.id) return invToggle ? '[data-inv-toggle=' + quoted(invToggle) + ']' : '[id=' + quoted(active.id) + ']';
      return skillsAction ? '[data-skills-action=' + quoted(skillsAction) + ']' + (skillsScope ? '[data-skills-scope=' + quoted(skillsScope) + ']' : '') : '';
    }

    function renderSkillsManager() {
      if (!skillsSettingsSection) return;
      const rowsHost = skillsSettingsSection.querySelector('#skillsRowsHost');
      const foldersHost = skillsSettingsSection.querySelector('#skillsFoldersHost');
      if (!rowsHost || !foldersHost) return;
      const priorDisclosure = foldersHost.querySelector('[data-skills-folders-region]');
      if (priorDisclosure) foldersExpanded = !priorDisclosure.hidden;
      const skillsState = state.skills || normalizeSkillsState({});
      if (!skillsState.featureEnabled) {
        rowsHost.innerHTML = descriptorRowMarkup('skillsUserToggle', false, { managedBy: jt('skills.settings.managedReason', 'Skills are switched off for this PC by a start-up setting. Remove it and restart Jenny to use skills.') });
        foldersHost.replaceChildren();
        return;
      }
      const scopeOrder = new Map([['bundled', 0], ['user', 1], ['project', 2]]);
      const enabledScopes = skillsState.scopes.filter((scope) => scope.enabled)
        .sort((left, right) => (scopeOrder.get(left.scope) ?? 99) - (scopeOrder.get(right.scope) ?? 99));
      const focus = focusedControl();
      const entries = enabledScopes.length
        ? enabledScopes.flatMap((scope) => scope.entries)
        : skillsState.entries;
      rowsHost.innerHTML = entries.map(skillRowMarkup).join('')
        + warningMarkup(skillsState, enabledScopes) + descriptorRowMarkup('skillsAutoIndexToggle', skillsState.settings.autoIndex);
      foldersHost.innerHTML = foldersMarkup(skillsState);
      if (focus) skillsSettingsSection.querySelector(focus)?.focus?.({ preventScroll: true });
    }

    async function updateSettings(patch) {
      try {
        const payload = await windowRef.jennyShell.skills.updateSettings(patch);
        applySkillsPayload(payload);
        renderSettings();
        return payload;
      } catch (error) {
        showShellErrorToast(toErrorMessage(error, jt('skills.errors.updateFailed', 'Could not update skills settings.')), {
          title: jt('skills.errors.updateTitle', 'Skills Update Failed'),
          source: TOAST_SOURCE.settings,
          dedupeKey: `${TOAST_SOURCE.settings}:skills:error`,
        });
      }
    }

    async function openScopeFolder(scope) {
      try {
        const payload = await windowRef.jennyShell.skills.openScopeFolder(scope);
        applySkillsPayload(payload);
        renderSettings();
        showToastMessage(jt('skills.folders.opened', 'Opened skill folder.'), {
          title: jt('skills.notifications.title', 'Skills'),
          tone: 'success',
          source: TOAST_SOURCE.settings,
          dedupeKey: `${TOAST_SOURCE.settings}:skills:open:${scope}`,
        });
      } catch (error) {
        showShellErrorToast(toErrorMessage(error, jt('skills.errors.openFolderFailed', 'Could not open the skill folder.')), {
          title: jt('skills.errors.folderTitle', 'Skills Folder Failed'),
          source: TOAST_SOURCE.settings,
          dedupeKey: `${TOAST_SOURCE.settings}:skills:open:error`,
        });
      }
    }

    function bindShellEvents() {
      const cleanupFns = [];
      if (windowRef.jennyShell?.skills?.onChanged) {
        cleanupFns.push(windowRef.jennyShell.skills.onChanged((payload) => {
          applySkillsPayload(payload);
          renderSettings();
        }));
      }
      return () => {
        while (cleanupFns.length) {
          const cleanup = cleanupFns.pop();
          if (typeof cleanup === 'function') cleanup();
        }
      };
    }

    return {
      applySkillsPayload,
      refreshSkillsState,
      renderSkillsManager,
      updateSettings,
      openScopeFolder,
      bindShellEvents,
    };
  }

  return { createSkillsManager };
});
