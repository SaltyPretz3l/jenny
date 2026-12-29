/* renderer/features/renderer-skills-settings-view.js — Grouped Settings > Extensions > Skills UI (Row 281, lazy-loaded). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSkillsSettingsView = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };

  function createSkillsSettingsView(ctx) {
    const {
      state,
      windowRef,
      skillsSettingsSection,
      TOAST_SOURCE,
      escapeHtml,
      renderSettings,
      showToastMessage,
      showShellErrorToast,
      toErrorMessage,
      applySkillsPayload,
      normalizeScope,
      normalizeSkillsState,
      openSkillAuthoringDialogLazy,
    } = ctx;

    const toggleSwitch = (typeof globalThis !== 'undefined' && globalThis.inventoryToggleSwitch?.toggleSwitch)
      || (typeof require === 'function' ? require('../inventory/toggle-switch').toggleSwitch : null);
    const actionButton = (typeof globalThis !== 'undefined' && globalThis.inventoryActionButton)
      || (typeof require === 'function' ? require('../inventory/action-button') : null);
    const setSanitizedHtml = (windowRef?.stringUtils || globalThis.stringUtils
      || (typeof require === 'function' ? require('../../shared/string-utils') : null))?.setSanitizedHtml;
    const SANITIZE_OPTS = { config: { ADD_ATTR: ['hidden', 'aria-expanded', 'aria-controls', 'aria-checked', 'aria-label', 'aria-labelledby', 'aria-disabled', 'aria-describedby', 'role', 'tabindex'] } };
    let foldersExpanded = false;
    let pendingDelete = null;

    const text = (value) => String(value || '').trim();
    const saveSkillAllowed = () => state.features?.featureFlags?.save_skill !== false
      && typeof windowRef.jennyShell?.skills?.save === 'function';

    function skillRowMarkup(entry, { editable = false } = {}) {
      const command = entry.command || 'unavailable';
      const description = entry.description || jt('skills.descriptionUnavailable', 'No description provided.');
      const toolCount = entry.allowedTools.length
        ? jt('skills.allowedToolsCount', ' · {count} tools', { count: entry.allowedTools.length })
        : '';
      const autoNote = editable && entry.autoIndex
        ? jt('skills.autoSuggestOnTag', ' · Auto-suggest on')
        : '';
      const actions = editable && saveSkillAllowed()
        ? (actionButton?.({
          label: jt('common.edit', 'Edit'), variant: 'ghost', size: 'sm',
          ariaLabel: jt('skills.settings.editAria', 'Edit {name}', { name: entry.name }),
          dataset: { 'skills-action': 'edit-skill', 'skill-id': entry.id },
        }) || '')
          + (actionButton?.({
            label: jt('common.delete', 'Delete'), variant: 'ghost', size: 'sm',
            ariaLabel: jt('skills.settings.deleteAria', 'Delete {name}', { name: entry.name }),
            dataset: { 'skills-action': 'delete-skill', 'skill-id': entry.id },
          }) || '')
        : '';
      const confirmBar = pendingDelete && pendingDelete.id === entry.id
        ? '<div class="sk-delete-confirm" role="group" aria-label="'
          + escapeHtml(jt('skills.settings.confirmDeleteLabel', 'Confirm delete')) + '"><span>'
          + escapeHtml(jtn(
            'skills.settings.confirmDeleteExtraFiles',
            pendingDelete.extraFileCount,
            { name: entry.name, count: pendingDelete.extraFileCount },
            'Delete {name} and {count} extra file in its folder?',
            'Delete {name} and {count} extra files in its folder?',
          )) + '</span><span class="sk-row-actions">'
          + (actionButton?.({
            label: jt('common.delete', 'Delete'), variant: 'danger', size: 'sm',
            dataset: { 'skills-action': 'confirm-delete-skill', 'skill-id': entry.id },
          }) || '')
          + (actionButton?.({
            label: jt('common.cancel', 'Cancel'), variant: 'ghost', size: 'sm',
            dataset: { 'skills-action': 'cancel-delete-skill', 'skill-id': entry.id },
          }) || '')
          + '</span></div>'
        : '';
      return '<div class="settings-field-row skills-settings-row'
        + (entry.enabled ? '' : ' settings-field-row--muted') + '" data-skill-id="' + escapeHtml(entry.id) + '">'
        + '<span class="settings-field-row-text"><strong>' + escapeHtml(entry.name) + '</strong><small>/'
        + escapeHtml(command) + ' · ' + escapeHtml(description) + escapeHtml(toolCount) + escapeHtml(autoNote) + '</small></span>'
        + '<span class="sk-row-actions">' + actions
        + (toggleSwitch?.({
          id: 'skillToggle:' + entry.id, checked: entry.enabled,
          label: jt('skills.settings.skillEnabled', '{name} enabled', { name: entry.name }), className: 'skills-settings-row-toggle',
        }) || '') + '</span></div>' + confirmBar;
    }

    function descriptorRowMarkup(id, value, options) {
      const load = (p) => (typeof require === 'function' ? require(p) : null);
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

    function groupMarkup({ scopeName, heading, note, scope, toggleId, toggleLabel, editable, emptyText, offText, blockedText }) {
      const blocked = scope.blocked || scope.status === 'blocked';
      const switchHtml = toggleId
        ? (toggleSwitch?.({
          id: toggleId,
          checked: scope.enabled,
          disabled: blocked,
          label: toggleLabel,
          className: 'skills-settings-row-toggle',
        }) || '')
        : '';
      let body;
      if (blocked) body = '<p class="settings-note">' + escapeHtml(blockedText) + '</p>';
      else if (!scope.enabled) body = '<p class="settings-note">' + escapeHtml(offText) + '</p>';
      else if (!scope.entries.length) body = '<p class="settings-note">' + escapeHtml(emptyText) + '</p>';
      else body = scope.entries.map((entry) => skillRowMarkup(entry, { editable })).join('');
      return '<div class="sp-group sk-group" role="group" data-skills-group="' + escapeHtml(scopeName) + '" aria-labelledby="skills-group-' + escapeHtml(scopeName) + '">'
        + '<div class="sk-group-head"><h5 class="sp-group-heading" id="skills-group-' + escapeHtml(scopeName) + '">'
        + escapeHtml(heading) + '</h5>' + switchHtml + '</div>'
        + (note ? '<p class="settings-note">' + escapeHtml(note) + '</p>' : '')
        + body + '</div>';
    }

    function folderRowButton(scope) {
      const blocked = scope.blocked || scope.status === 'blocked';
      return actionButton?.({
        label: jt('common.openFolder', 'Open folder'), variant: 'ghost', size: 'sm', disabled: blocked,
        dataset: { 'skills-action': 'open-folder', 'skills-scope': scope.scope },
      }) || '';
    }

    function foldersMarkup(skillsState) {
      const userScope = scopeByName(skillsState, 'user');
      const projectScope = scopeByName(skillsState, 'project');
      const userPath = userScope.path || jt('skills.folders.unavailable', 'Folder unavailable');
      const manageButton = actionButton?.({
        label: jt('skills.folders.manageFolders', 'Manage folders'), variant: 'ghost', size: 'sm',
        ariaExpanded: foldersExpanded, ariaControls: 'skillsFoldersDisclosure',
        dataset: { 'skills-action': 'toggle-folders' },
      }) || '';
      return '<div class="settings-field-row skills-folders-summary">'
        + '<span class="settings-field-row-text"><strong>' + escapeHtml(jt('skills.folders.diskHeading', 'Skill folders on disk')) + '</strong><small>'
        + escapeHtml(jt('skills.folders.diskCopy', 'Open your Personal or Project skill folder in your file manager.')) + '</small></span>'
        + manageButton + '</div>'
        + '<div class="skills-folders-disclosure" id="skillsFoldersDisclosure" data-skills-folders-region'
        + (foldersExpanded ? '' : ' hidden') + '>'
        + '<div class="settings-field-row"><span class="settings-field-row-text"><strong>' + escapeHtml(jt('skills.folders.personal', 'Personal skills')) + '</strong><small>'
        + escapeHtml(userPath) + '</small></span><span class="skills-folder-row-controls">' + folderRowButton(userScope) + '</span></div>'
        + '<div class="settings-field-row"><span class="settings-field-row-text"><strong>' + escapeHtml(jt('skills.folders.project', 'Project skills')) + '</strong><small>'
        + escapeHtml(projectScope.path || jt('skills.folders.setWorkspaceRootFirst', 'Set a workspace root first')) + '</small></span><span class="skills-folder-row-controls">'
        + folderRowButton(projectScope) + '</span></div></div>';
    }

    function focusedControl() {
      const active = skillsSettingsSection.ownerDocument?.activeElement;
      if (!active || !skillsSettingsSection.contains(active)) return '';
      const quoted = (value) => '"' + String(value).replace(/["\\]/g, '\\$&') + '"';
      const { invToggle, skillsAction, skillsScope, skillId } = active.dataset || {};
      if (invToggle || active.id) return invToggle ? '[data-inv-toggle=' + quoted(invToggle) + ']' : '[id=' + quoted(active.id) + ']';
      return skillsAction
        ? '[data-skills-action=' + quoted(skillsAction) + ']'
          + (skillsScope ? '[data-skills-scope=' + quoted(skillsScope) + ']' : '')
          + (skillId ? '[data-skill-id=' + quoted(skillId) + ']' : '')
        : '';
    }

    function projectHeading(projectScope) {
      const root = projectScope.workspaceRoot || String(projectScope.path || '').replace(/[\\/]\.jenny[\\/]skills[\\/]*$/, '');
      const base = root ? root.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : '';
      return base
        ? jt('skills.groups.thisProjectNamed', 'This project · {name}', { name: base })
        : jt('skills.groups.thisProject', 'This project');
    }

    function render() {
      if (!skillsSettingsSection) return;
      const rowsHost = skillsSettingsSection.querySelector('#skillsRowsHost');
      const foldersHost = skillsSettingsSection.querySelector('#skillsFoldersHost');
      if (!rowsHost || !foldersHost) return;
      const priorDisclosure = foldersHost.querySelector('[data-skills-folders-region]');
      if (priorDisclosure) foldersExpanded = !priorDisclosure.hidden;
      const skillsState = state.skills || normalizeSkillsState({});
      if (!skillsState.featureEnabled) {
        setSanitizedHtml(rowsHost, descriptorRowMarkup('skillsUserToggle', false, { managedBy: jt('skills.settings.managedReason', 'Skills are switched off for this PC by a start-up setting. Remove it and restart Jenny to use skills.') }), SANITIZE_OPTS);
        foldersHost.replaceChildren();
        return;
      }
      const focus = focusedControl();
      const userScope = scopeByName(skillsState, 'user');
      const projectScope = scopeByName(skillsState, 'project');
      const bundledScope = scopeByName(skillsState, 'bundled');
      const enabledScopes = skillsState.scopes.filter((scope) => scope.enabled);

      const canCreate = saveSkillAllowed();
      const newSkillBtn = actionButton?.({
        label: jt('skills.settings.newSkill', 'New skill'),
        variant: 'secondary',
        size: 'sm',
        disabled: !canCreate,
        title: canCreate ? '' : jt('skills.settings.newSkillUnavailable', 'Skill authoring is turned off.'),
        dataset: { 'skills-action': 'new-skill' },
      }) || '';
      const topBar = '<div class="sk-settings-head-bar"><span class="settings-note">'
        + escapeHtml(jt('skills.settings.invokeOnlyNote', 'Saved skills run only when you ask for /command.'))
        + '</span>' + newSkillBtn + '</div>';

      const groupsHtml = ''
        + groupMarkup({
          scopeName: 'user',
          heading: jt('skills.groups.personal', 'Personal'),
          scope: userScope,
          toggleId: 'skillsUserToggle',
          toggleLabel: jt('skills.scopes.personalEnabled', 'Personal skills enabled'),
          editable: true,
          emptyText: jt('skills.groups.personalEmpty', 'No personal skills yet. Save one from any chat or press New skill.'),
          offText: jt('skills.groups.personalOff', 'Personal skills are off.'),
          blockedText: '',
        })
        + groupMarkup({
          scopeName: 'project',
          heading: projectHeading(projectScope),
          note: jt('skills.groups.projectSwitchNote', 'This switch turns Project skills on or off for every project.'),
          scope: projectScope,
          toggleId: 'skillsProjectToggle',
          toggleLabel: jt('skills.scopes.projectEnabled', 'Project skills enabled'),
          editable: true,
          emptyText: jt('skills.groups.projectEmpty', 'No skills in this project yet.'),
          offText: jt('skills.groups.projectOff', 'Project skills are off.'),
          blockedText: jt('skills.groups.projectBlocked', 'Set a project folder first.'),
        })
        + groupMarkup({
          scopeName: 'bundled',
          heading: jt('skills.groups.bundled', 'Bundled'),
          scope: bundledScope,
          toggleId: '',
          toggleLabel: '',
          editable: false,
          emptyText: jt('skills.groups.bundledEmpty', 'No bundled skills found.'),
          offText: jt('skills.groups.bundledOff', 'Bundled skills are off.'),
          blockedText: '',
        });

      setSanitizedHtml(
        rowsHost,
        topBar + groupsHtml + warningMarkup(skillsState, enabledScopes)
          + descriptorRowMarkup('skillsAutoIndexToggle', skillsState.settings.autoIndex),
        SANITIZE_OPTS,
      );
      setSanitizedHtml(foldersHost, foldersMarkup(skillsState), SANITIZE_OPTS);
      if (focus) skillsSettingsSection.querySelector(focus)?.focus?.({ preventScroll: true });
    }

    async function executeDelete(skillId) {
      try {
        const result = await windowRef.jennyShell.skills.delete({ id: skillId });
        pendingDelete = null;
        if (result?.ok !== true) {
          showShellErrorToast(String(result?.message || jt('skills.errors.deleteFailed', 'Could not delete that skill.')), {
            title: jt('skills.notifications.title', 'Skills'),
            source: TOAST_SOURCE.settings,
          });
          render();
          return;
        }
        if (result.state) applySkillsPayload(result.state);
        renderSettings();
        const undoToken = result.undoToken;
        showToastMessage(jt('skills.settings.deletedToast', 'Deleted {name}', { name: result.name || skillId }), {
          title: jt('skills.notifications.title', 'Skills'),
          tone: 'info',
          source: TOAST_SOURCE.settings,
          ...(undoToken && typeof windowRef.jennyShell?.skills?.undoDelete === 'function' ? {
            actions: [{
              id: 'skills-undo-delete',
              label: jt('common.undo', 'Undo'),
              onClick: async () => {
                const restored = await windowRef.jennyShell.skills.undoDelete({ undoToken });
                if (restored?.ok === true) {
                  if (restored.state) applySkillsPayload(restored.state);
                  renderSettings();
                  showToastMessage(jt('skills.settings.restoredToast', 'Restored {name}', { name: restored.name || result.name }), {
                    title: jt('skills.notifications.title', 'Skills'),
                    tone: 'success',
                    source: TOAST_SOURCE.settings,
                  });
                }
              },
            }],
          } : {}),
        });
      } catch (error) {
        pendingDelete = null;
        showShellErrorToast(toErrorMessage(error, jt('skills.errors.deleteFailed', 'Could not delete that skill.')), {
          title: jt('skills.notifications.title', 'Skills'),
          source: TOAST_SOURCE.settings,
        });
        render();
      }
    }

    async function handleAction(action, triggerEl) {
      const skillId = text(triggerEl?.dataset?.skillId);
      if (action === 'new-skill') {
        await openSkillAuthoringDialogLazy({
          windowRef,
          documentRef: skillsSettingsSection?.ownerDocument || windowRef.document,
          shell: windowRef.jennyShell,
          existingEntries: state.skills?.entries || [],
          returnFocusTo: triggerEl,
          showToastMessage,
          onSaved: (res) => { if (res?.state) applySkillsPayload(res.state); renderSettings(); },
        });
        return;
      }
      if (action === 'edit-skill' && skillId) {
        await openSkillAuthoringDialogLazy({
          windowRef,
          documentRef: skillsSettingsSection?.ownerDocument || windowRef.document,
          shell: windowRef.jennyShell,
          editingId: skillId,
          existingEntries: state.skills?.entries || [],
          returnFocusTo: triggerEl,
          showToastMessage,
          onSaved: (res) => { if (res?.state) applySkillsPayload(res.state); renderSettings(); },
        });
        return;
      }
      if (action === 'delete-skill' && skillId) {
        if (typeof windowRef.jennyShell?.skills?.readForEdit === 'function') {
          try {
            const info = await windowRef.jennyShell.skills.readForEdit({ id: skillId });
            if (info?.ok && Number(info.skill?.extraFileCount) > 0) {
              pendingDelete = { id: skillId, name: info.skill.draft?.name || skillId, extraFileCount: info.skill.extraFileCount };
              render();
              return;
            }
          } catch (_err) { /* fall through to delete */ }
        }
        await executeDelete(skillId);
        return;
      }
      if (action === 'confirm-delete-skill' && skillId) {
        await executeDelete(skillId);
        return;
      }
      if (action === 'cancel-delete-skill') {
        pendingDelete = null;
        render();
      }
    }

    return { render, handleAction };
  }

  return { createSkillsSettingsView };
});
