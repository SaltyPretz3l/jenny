(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSkillsUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const windowRef = typeof globalThis !== 'undefined' ? globalThis : {};

  async function openSkillAuthoringDialogLazy(options = {}) {
    const win = options.windowRef || windowRef;
    const tasks = [];
    if (!win.rendererSkillAuthoringDialog && typeof win.scriptLoaderUtils?.ensureScript === 'function') {
      tasks.push(win.scriptLoaderUtils.ensureScript({
        src: 'renderer/features/renderer-skill-authoring-dialog.js',
        isReady: () => Boolean(win.rendererSkillAuthoringDialog),
      }));
    }
    if (typeof win.stylesheetLoaderUtils?.ensureGroup === 'function') {
      tasks.push(Promise.resolve(win.stylesheetLoaderUtils.ensureGroup('skill-authoring')).catch(() => false));
    }
    if (tasks.length) await Promise.all(tasks);
    const mod = win.rendererSkillAuthoringDialog
      || (typeof require === 'function' ? require('./renderer-skill-authoring-dialog') : null);
    return mod?.openSkillAuthoringDialog?.(options) ?? { ok: false, reason: 'unavailable' };
  }

  function canSaveChatSkill(state, summary, win = windowRef) {
    return Boolean(summary && state?.features?.featureFlags?.save_skill !== false && summary.session_type !== 'plugin'
      && !summary.archived_at && (summary.message_count === undefined || Number(summary.message_count) > 0)
      && typeof win?.jennyShell?.skills?.save === 'function');
  }

  function openSkillFromChat({ windowRef: win = windowRef, state, sessionId, returnFocusTo, showToastMessage } = {}) {
    return openSkillAuthoringDialogLazy({
      windowRef: win, documentRef: win.document, shell: win.jennyShell, sessionId, returnFocusTo, showToastMessage,
      existingEntries: state?.skills?.entries || [],
      onUseSkill: (skill) => {
        if (!skill) return;
        win.rendererSkillSlashCommands?.attachSkillInvocation?.({ state, skill, document: win.document, focus: true });
      },
    });
  }

  function createSkillsManager(deps) {
    const { state } = deps;
    const { TOAST_SOURCE } = deps.constants;
    const skillsSettingsSection = deps.dom.skillsSettingsSection;
    const { escapeHtml, renderSettings, showToastMessage, showShellErrorToast, toErrorMessage } = deps.callbacks;
    const text = (value) => String(value || '').trim();
    let settingsView = null;
    let loadingView = null;

    function normalizeEntry(e) {
      const s = e && typeof e === 'object' && !Array.isArray(e) ? e : {};
      return {
        id: text(s.id), enabled: s.enabled !== false, scope: text(s.scope),
        name: text(s.name) || 'Unnamed Skill', description: text(s.description), command: text(s.command),
        autoIndex: s.autoIndex !== false,
        allowedTools: Array.isArray(s.allowedTools) ? s.allowedTools.map(text).filter(Boolean) : [],
      };
    }

    function normalizeWarning(w) {
      const s = w && typeof w === 'object' && !Array.isArray(w) ? w : {};
      return { message: text(s.message) || jt('skills.errors.fileLoadFailed', 'A skill file could not be loaded.') };
    }

    function normalizeScope(sc) {
      const s = sc && typeof sc === 'object' && !Array.isArray(sc) ? sc : {};
      return {
        scope: text(s.scope), label: text(s.label || s.scope) || 'Scope', path: text(s.path),
        workspaceRoot: text(s.workspaceRoot), enabled: s.enabled === true, status: text(s.status) || 'missing',
        blocked: s.blocked === true || s.status === 'blocked',
        entries: Array.isArray(s.entries) ? s.entries.map(normalizeEntry) : [],
        warnings: Array.isArray(s.warnings) ? s.warnings.map(normalizeWarning) : [],
      };
    }

    function normalizeSkillsState(payload) {
      const s = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
      const cfg = s.settings && typeof s.settings === 'object' && !Array.isArray(s.settings) ? s.settings : {};
      return {
        loaded: true, featureEnabled: s.featureEnabled === true,
        settings: {
          bundledEnabled: cfg.bundledEnabled !== false, userEnabled: cfg.userEnabled === true,
          projectEnabled: cfg.projectEnabled === true,
          disabledSkillIds: Array.isArray(cfg.disabledSkillIds) ? [...new Set(cfg.disabledSkillIds.map(text).filter(Boolean))] : [],
          autoIndex: ['auto', 'on', 'off'].includes(cfg.autoIndex) ? cfg.autoIndex : 'auto',
        },
        scopes: Array.isArray(s.scopes) ? s.scopes.map(normalizeScope) : [],
        entries: Array.isArray(s.entries) ? s.entries.map(normalizeEntry) : [],
        warnings: Array.isArray(s.warnings) ? s.warnings.map(normalizeWarning) : [],
      };
    }

    const applySkillsPayload = (payload) => { state.skills = normalizeSkillsState(payload); return state.skills; };
    const refreshSkillsState = async () => applySkillsPayload(await windowRef.jennyShell.skills.getState());

    function ensureViewSync() {
      if (settingsView) return settingsView;
      const mod = windowRef.rendererSkillsSettingsView || (typeof require === 'function' ? require('./renderer-skills-settings-view') : null);
      if (!mod?.createSkillsSettingsView) return null;
      settingsView = mod.createSkillsSettingsView({
        state, windowRef, skillsSettingsSection, TOAST_SOURCE, escapeHtml, renderSettings,
        showToastMessage, showShellErrorToast, toErrorMessage, applySkillsPayload,
        normalizeScope, normalizeSkillsState, openSkillAuthoringDialogLazy,
      });
      return settingsView;
    }

    const loadView = () => windowRef.scriptLoaderUtils?.ensureScript?.({
      src: 'renderer/features/renderer-skills-settings-view.js',
      isReady: () => Boolean(windowRef.rendererSkillsSettingsView),
    });

    function renderSkillsManager() {
      if (!skillsSettingsSection) return;
      const view = ensureViewSync();
      if (view) { view.render(); return; }
      if (!loadingView && typeof windowRef.scriptLoaderUtils?.ensureScript === 'function') {
        loadingView = loadView().finally(() => { loadingView = null; }).then(() => { ensureViewSync()?.render(); }, () => {});
      }
    }

    async function updateSettings(patch) {
      try {
        const payload = await windowRef.jennyShell.skills.updateSettings(patch);
        applySkillsPayload(payload); renderSettings(); return payload;
      } catch (error) {
        showShellErrorToast(toErrorMessage(error, jt('skills.errors.updateFailed', 'Could not update skills settings.')), {
          title: jt('skills.errors.updateTitle', 'Skills Update Failed'), source: TOAST_SOURCE.settings, dedupeKey: `${TOAST_SOURCE.settings}:skills:error`,
        });
      }
    }

    async function openScopeFolder(scope) {
      try {
        const payload = await windowRef.jennyShell.skills.openScopeFolder(scope);
        applySkillsPayload(payload); renderSettings();
        showToastMessage(jt('skills.folders.opened', 'Opened skill folder.'), {
          title: jt('skills.notifications.title', 'Skills'), tone: 'success', source: TOAST_SOURCE.settings, dedupeKey: `${TOAST_SOURCE.settings}:skills:open:${scope}`,
        });
      } catch (error) {
        showShellErrorToast(toErrorMessage(error, jt('skills.errors.openFolderFailed', 'Could not open the skill folder.')), {
          title: jt('skills.errors.folderTitle', 'Skills Folder Failed'), source: TOAST_SOURCE.settings, dedupeKey: `${TOAST_SOURCE.settings}:skills:open:error`,
        });
      }
    }

    async function handleSectionAction(action, triggerEl) {
      let view = ensureViewSync();
      if (!view && typeof windowRef.scriptLoaderUtils?.ensureScript === 'function') { await loadView(); view = ensureViewSync(); }
      return view?.handleAction(action, triggerEl);
    }

    function bindShellEvents() {
      const cleanups = [];
      if (windowRef.jennyShell?.skills?.onChanged) {
        cleanups.push(windowRef.jennyShell.skills.onChanged((payload) => { applySkillsPayload(payload); renderSettings(); }));
      }
      if (skillsSettingsSection) {
        const actions = new Set(['new-skill', 'edit-skill', 'delete-skill', 'confirm-delete-skill', 'cancel-delete-skill']);
        const onClick = (ev) => {
          const el = ev.target?.closest?.('[data-skills-action]');
          if (el && skillsSettingsSection.contains(el) && !el.disabled && actions.has(el.dataset.skillsAction)) void handleSectionAction(el.dataset.skillsAction, el);
        };
        skillsSettingsSection.addEventListener('click', onClick);
        cleanups.push(() => skillsSettingsSection.removeEventListener('click', onClick));
      }
      return () => { while (cleanups.length) cleanups.pop()?.(); };
    }

    return { applySkillsPayload, refreshSkillsState, renderSkillsManager, updateSettings, openScopeFolder, handleSectionAction, bindShellEvents };
  }

  return { createSkillsManager, openSkillAuthoringDialogLazy, openSkillFromChat, canSaveChatSkill };
});
