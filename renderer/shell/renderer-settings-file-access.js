/* renderer/shell/renderer-settings-file-access.js - Settings > Permissions > File access (row 252).
 * One group inside the Permissions card, before Saved rules: the files and folders outside a project's folder that
 * Jenny may read in that project's chats. List, add (Add… › File… or Folder…, the native picker of that kind, then a
 * confirm strip) and remove (at once, with an Undo toast).
 * Rules come from window.jennyShell.tools on demand, only while Permissions is on screen, cached briefly so a
 * Settings repaint is not an IPC round trip. A path reaches `saveFileAccessRule` only from the picker (or a removed
 * rule's own path for Undo); it is never typed, pre-filled or suggested. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsFileAccess = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const defaultEscapeHtml = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const CACHE_MS = 5000;
  const GROUP_ID = 'permissionsFileAccessGroup';
  const SELECT_ID = 'file-access-project';

  // One card, one group: the state lives here and `resetFileAccessCache` clears it for tests.
  const state = {
    projects: null, projectId: '', rules: null, revision: 0, readOnlyReason: '', status: 'idle',
    fetchedAt: 0, version: 0, pending: null, note: '', busy: false, ctx: null, inFlight: null,
  };

  function slots() {
    return globalThis.rendererSettingsV2Surfaces
      || (typeof require === 'function' ? require('./renderer-settings-v2-surfaces') : null);
  }

  function resetFileAccessCache() {
    Object.assign(state, { projects: null, projectId: '', rules: null, revision: 0, readOnlyReason: '', status: 'idle',
      fetchedAt: 0, pending: null, note: '', busy: false, ctx: null, inFlight: null });
    state.version += 1;
  }

  const selectedProject = () => (state.projects || []).find((project) => project.id === state.projectId) || null;
  const errorText = (error) => String((error && (error.message || error.code)) || jt('settings.fileAccess.errorUnknown', 'Something went wrong.'));

  function fileName(path) {
    return String(path || '').split(/[\\/]/).filter(Boolean).pop() || String(path || '');
  }

  // --- markup ---------------------------------------------------------------

  function ruleRowMarkup(ctx, entry, pending) {
    const { escapeHtml, actionButton } = ctx;
    const folderChanged = entry.status === 'folder_changed';
    const stale = folderChanged || entry.status === 'needs_review';
    const folder = entry.kind === 'folder';
    const name = entry.name || fileName(entry.path);
    const staleDetail = folder
      ? jt('settings.fileAccess.staleFolderDetail', 'No longer a plain folder. Jenny stops reading it until you remove it or it is a plain folder again.')
      : jt('settings.fileAccess.staleDetail', 'No longer a plain file. Jenny stops reading it until you remove it or it is a plain file again.');
    const detail = folderChanged
      ? jt('settings.fileAccess.folderChangedDetail', 'The project\'s folder changed since this was allowed. Jenny does not read it. Remove it, and add it again if you still want it.')
      : stale ? staleDetail : entry.path;
    const label = folder
      ? jt('settings.fileAccess.folderRuleLabel', 'Read this folder and everything in it: {name}', { name })
      : jt('settings.fileAccess.ruleLabel', 'Read this file only: {name}', { name });
    const review = stale
      ? '<span class="file-access-review"><span class="status-dot status-dot--warn" aria-hidden="true"></span>'
        + escapeHtml(jt('settings.fileAccess.needsReview', 'Needs review')) + '</span>'
      : '';
    const removeName = jt('settings.fileAccess.removeAria', 'Remove: read {name}', { name });
    const remove = pending ? '' : actionButton({
      id: 'file-access-remove', label: jt('common.remove', 'Remove'), variant: 'secondary', size: 'sm',
      disabled: Boolean(state.readOnlyReason),
      ariaLabel: removeName, title: removeName,
      dataset: { 'rule-id': entry.id },
    });
    return `<div class="tools-approval-rule file-access-rule${pending ? ' file-access-rule--pending' : ''}"`
      + (pending ? '' : ` data-rule-id="${escapeHtml(entry.id)}"`) + (stale ? ' data-stale' : '')
      + ` title="${escapeHtml(entry.path)}"><div class="tools-approval-rule-text">`
      + `<span class="tools-approval-rule-label">${escapeHtml(label)}</span>`
      + `<span class="tools-approval-rule-detail">${escapeHtml(detail)}</span></div>`
      + `<div class="file-access-rule-actions">${review}${remove}</div></div>`;
  }

  function confirmMarkup(ctx) {
    const { escapeHtml, actionButton } = ctx;
    const project = selectedProject()?.name || '';
    const folder = state.pending?.kind === 'folder';
    const text = folder
      ? jt('settings.fileAccess.confirmFolderText', 'Jenny can read this folder and everything in it in {project} chats, but not edit anything. What she reads goes into the chat and to the model it uses, which may be a cloud provider. Removing the rule stops future reads; it cannot take back earlier replies.', { project })
      : jt('settings.fileAccess.confirmText', 'Jenny can read this one file in {project} chats. Not its folder, and no editing. What she reads goes into the chat and to the model it uses, which may be a cloud provider. Removing the rule stops future reads; it cannot take back earlier replies.', { project });
    const title = folder
      ? jt('settings.fileAccess.confirmFolderTitle', 'Allow reading this folder?')
      : jt('settings.fileAccess.confirmTitle', 'Allow reading this file?');
    return '<div class="projects-confirm file-access-confirm" role="group" aria-label="'
      + escapeHtml(title) + '">'
      + `<p>${escapeHtml(text)}</p><div class="settings-actions">`
      + actionButton({ id: 'file-access-save', label: jt('settings.fileAccess.allow', 'Allow reading'), variant: 'primary', size: 'sm' })
      + actionButton({ id: 'file-access-cancel', label: jt('common.cancel', 'Cancel'), variant: 'ghost', size: 'sm' })
      + '</div></div>';
  }

  function listMarkup(ctx) {
    const { escapeHtml } = ctx;
    const note = (text) => `<div class="settings-note">${escapeHtml(text)}</div>`;
    let inner;
    if (state.status === 'failed') inner = note(jt('settings.fileAccess.loadFailed', 'File access rules could not be loaded.'));
    else if (!state.rules) inner = note(jt('settings.fileAccess.loading', 'Checking this project\'s file access…'));
    else {
      inner = state.rules.map((entry) => ruleRowMarkup(ctx, entry, false)).join('');
      if (state.pending) inner += ruleRowMarkup(ctx, state.pending, true) + confirmMarkup(ctx);
      else if (!state.rules.length) {
        inner = note(jt('settings.fileAccess.empty', 'No files or folders outside the project folder yet. Jenny reads only inside {root}.', { root: selectedProject()?.root_path || '' }));
      }
      if (state.readOnlyReason) inner += note(jt('settings.fileAccess.readOnly', 'File access rules are read-only right now.'));
    }
    return `<div class="tools-approval-rules file-access-list" aria-live="polite">${inner}</div>`
      + (state.note ? `<div class="settings-note file-access-note">${escapeHtml(state.note)}</div>` : '');
  }

  function groupMarkup(ctx) {
    const { escapeHtml, actionButton, selectField } = ctx;
    const projects = state.projects || [];
    const unread = state.projects === null;
    const none = !unread && !projects.length;
    const addDisabled = none || unread || state.status !== 'ready' || Boolean(state.readOnlyReason) || Boolean(state.pending);
    const projectLabel = jt('settings.fileAccess.project', 'Project');
    const options = none
      ? [{ value: '', label: jt('settings.fileAccess.noProject', 'No project has a folder yet') }]
      : projects.map((project) => ({ value: project.id, label: `${project.name} · ${project.root_path}` }));
    return '<div class="file-access-heading-row">'
      + `<h4 class="settings-group-heading" id="permissionsFileAccessHeading">${escapeHtml(jt('settings.fileAccess.heading', 'File access'))}</h4>`
      + actionButton({ id: 'file-access-add', label: jt('settings.fileAccess.add', 'Add…'), variant: 'secondary', size: 'sm', disabled: addDisabled, ariaHaspopup: 'menu' })
      + '</div>'
      + `<p class="settings-group-copy">${escapeHtml(jt('settings.fileAccess.description', 'Files and folders outside a project\'s folder that Jenny may read in that project\'s chats. Everything else outside the folder stays closed.'))}</p>`
      + `<div class="file-access-scope">${escapeHtml(jt('settings.fileAccess.scope', 'This computer'))}</div>`
      + selectField({ id: SELECT_ID, label: projectLabel, ariaLabel: projectLabel, value: state.projectId, options, disabled: none || unread })
      + (none
        ? `<div class="settings-note">${escapeHtml(jt('settings.fileAccess.noProjectHelp', 'A rule belongs to one project. Create a project with a folder in Settings › Projects first.'))}</div>`
        : listMarkup(ctx));
  }

  // --- paint and focus ------------------------------------------------------

  function group() {
    return state.ctx?.group || null;
  }

  // A repaint replaces the group's markup; focus on a control with an id (the select) survives it.
  function paint() {
    const ctx = state.ctx;
    const host = ctx?.group;
    if (!host) return;
    const active = host.ownerDocument.activeElement;
    const keepId = active && host.contains(active) ? active.id : '';
    if (!slots().paintSlot(host, groupMarkup(ctx))) return;
    if (keepId) host.ownerDocument.getElementById(keepId)?.focus();
  }

  function focusAdd() {
    const add = group()?.querySelector('[data-action="file-access-add"]');
    if (add && !add.disabled) add.focus();
  }

  function focusRemove(ruleId) {
    const rows = [...(group()?.querySelectorAll('.file-access-rule[data-rule-id]') || [])];
    rows.find((row) => row.dataset.ruleId === ruleId)?.querySelector('[data-action="file-access-remove"]')?.focus();
  }

  // --- data -----------------------------------------------------------------

  async function fetchRules() {
    const ctx = state.ctx;
    const version = ++state.version;
    const projectId = state.projectId;
    state.status = state.rules ? 'ready' : 'loading';
    paint();
    let result;
    try { result = await ctx.api.listFileAccessRules({ projectId }); } catch (_error) { result = null; }
    if (version !== state.version) return;
    if (result && result.ok === true) {
      state.rules = Array.isArray(result.rules) ? result.rules.filter((entry) => entry && entry.id) : [];
      state.revision = Number.isInteger(result.revision) ? result.revision : 0;
      state.readOnlyReason = typeof result.read_only_reason === 'string' ? result.read_only_reason : '';
      state.status = 'ready';
      state.fetchedAt = Date.now();
    } else {
      state.rules = null;
      state.status = 'failed';
      state.fetchedAt = Date.now();
    }
    paint();
  }

  async function refresh() {
    const ctx = state.ctx;
    const version = ++state.version;
    let listed;
    try { listed = await ctx.projectsApi?.list?.(); } catch (_error) { listed = null; }
    if (version !== state.version) return;
    state.fetchedAt = Date.now();
    state.projects = (Array.isArray(listed?.projects) ? listed.projects : [])
      .filter((project) => project && project.id && typeof project.root_path === 'string' && project.root_path.trim());
    if (!state.projects.some((project) => project.id === state.projectId)) {
      const preferred = state.projects.find((project) => project.id === ctx.activeProjectId) || state.projects[0];
      state.projectId = preferred ? preferred.id : '';
      state.rules = null;
      state.pending = null;
    }
    if (!state.projectId) { state.status = 'idle'; paint(); return; }
    await fetchRules();
  }

  // --- actions --------------------------------------------------------------

  async function onProjectChange(projectId) {
    if (projectId === state.projectId || !(state.projects || []).some((project) => project.id === projectId)) return;
    Object.assign(state, { projectId, rules: null, pending: null, note: '', readOnlyReason: '' });
    await fetchRules();
  }

  const canAdd = () => !state.busy && !state.pending && state.status === 'ready' && !state.readOnlyReason;

  // Add… opens a two-item menu; each item opens the native picker of its kind.
  function onAdd(button) {
    const { contextMenu } = state.ctx;
    if (!canAdd()) return;
    const items = [
      { label: jt('settings.fileAccess.addFile', 'File…'), action: () => { void pick('file'); } },
      { label: jt('settings.fileAccess.addFolder', 'Folder…'), action: () => { void pick('folder'); } },
    ];
    if (!contextMenu || typeof contextMenu.show !== 'function') { void pick('file'); return; }
    contextMenu.show({
      rootEl: button.ownerDocument.body, anchorEl: button, placement: 'below', restoreFocusTo: button,
      ariaLabel: jt('settings.fileAccess.addMenu', 'Allow reading'), items,
    });
  }

  async function pick(kind) {
    const { api } = state.ctx;
    if (!canAdd()) return;
    state.busy = true;
    state.note = '';
    const projectId = state.projectId;
    let picked;
    try { picked = await api.pickFileAccessTarget({ projectId, kind }); } catch (error) { picked = { ok: false, error }; }
    state.busy = false;
    if (projectId !== state.projectId) return;
    if (picked && picked.ok === true && typeof picked.path === 'string' && picked.path) {
      state.pending = { id: '', kind, path: picked.path, name: picked.name || fileName(picked.path), status: 'ok' };
      paint();
      group()?.querySelector('[data-action="file-access-cancel"]')?.focus();
      return;
    }
    if (picked && !picked.cancelled) state.note = jt('settings.fileAccess.pickFailed', 'Couldn\'t choose that: {message}', { message: errorText(picked.error) });
    paint();
    focusAdd();
  }

  function onCancel() {
    if (state.busy) return; // a save already sent finishes and shows its row
    state.pending = null;
    state.note = '';
    paint();
    focusAdd();
  }

  async function onSave() {
    const { api } = state.ctx;
    const pending = state.pending;
    if (!pending || state.busy) return;
    state.busy = true;
    state.note = '';
    const projectId = state.projectId;
    let result;
    try {
      result = await api.saveFileAccessRule({ projectId, path: pending.path, kind: pending.kind, expectedRevision: state.revision });
    } catch (error) { result = { ok: false, error }; }
    state.busy = false;
    if (state.pending !== pending) return; // cancelled, or the project changed while saving
    const code = result?.error?.code;
    if (result?.ok === true) {
      state.pending = null;
      if (result.rule) state.rules = [...(state.rules || []), result.rule];
      if (Number.isInteger(result.revision)) state.revision = result.revision;
      if (!result.rule) await fetchRules(); else paint();
      if (result.rule) focusRemove(result.rule.id);
      return;
    }
    if (code === 'already_allowed') {
      state.pending = null;
      state.note = jt('settings.fileAccess.already', 'Already allowed.');
      paint();
      const existing = [...(group()?.querySelectorAll('.file-access-rule[data-rule-id]') || [])].find((row) => row.dataset.ruleId === result.rule?.id);
      existing?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    if (code === 'stale_revision') {
      await fetchRules();
      state.note = jt('settings.fileAccess.stale', 'The list changed. Try again.');
      paint();
      return;
    }
    state.note = code === 'too_broad'
      ? jt('settings.fileAccess.tooBroad', 'Choose a narrower location outside protected profile and credential paths.')
      : jt('settings.fileAccess.saveFailed', 'Couldn\'t save: {message}', { message: errorText(result?.error) });
    paint();
  }

  async function onRemove(ruleId) {
    const { api } = state.ctx;
    const index = (state.rules || []).findIndex((entry) => entry.id === ruleId);
    if (index < 0 || state.busy) return;
    const removed = state.rules[index];
    const projectId = state.projectId;
    state.busy = true;
    state.note = '';
    let result;
    try { result = await api.removeFileAccessRule({ id: ruleId, expectedRevision: state.revision }); } catch (error) { result = { ok: false, error }; }
    state.busy = false;
    if (projectId !== state.projectId) return;
    if (result?.ok !== true) {
      if (result?.error?.code === 'stale_revision') {
        await fetchRules();
        state.note = jt('settings.fileAccess.stale', 'The list changed. Try again.');
      } else {
        state.note = jt('settings.fileAccess.removeFailed', 'Couldn\'t remove: {message}', { message: errorText(result?.error) });
      }
      paint();
      return;
    }
    state.rules = state.rules.filter((entry) => entry.id !== ruleId);
    if (Number.isInteger(result.revision)) state.revision = result.revision;
    paint();
    const next = state.rules[Math.min(index, state.rules.length - 1)];
    if (next) focusRemove(next.id); else focusAdd();
    offerUndo(removed, projectId);
  }

  function offerUndo(removed, projectId) {
    const { showToast } = state.ctx;
    if (typeof showToast !== 'function') return;
    let done = false;
    const name = removed.name || fileName(removed.path);
    showToast(jt('settings.fileAccess.removed', 'Removed. Jenny can no longer read {name}. What she already read stays in earlier replies.', { name }), {
      tone: 'info',
      actions: [{ id: 'file-access-undo', label: jt('common.undo', 'Undo'), kind: 'primary', onClick: () => {
        if (done) return;
        done = true;
        void undoRemove(removed, projectId);
      } }],
    });
  }

  async function undoRemove(removed, projectId) {
    const ctx = state.ctx;
    if (!ctx) return;
    let result;
    try {
      result = await ctx.api.saveFileAccessRule({ projectId, path: removed.path, kind: removed.kind, expectedRevision: state.revision });
    } catch (error) { result = { ok: false, error }; }
    const code = result?.error?.code;
    if (result?.ok === true || code === 'already_allowed') {
      if (projectId === state.projectId) await fetchRules();
      return;
    }
    if (projectId !== state.projectId) return;
    if (code === 'stale_revision') {
      await fetchRules();
      state.note = jt('settings.fileAccess.stale', 'The list changed. Try again.');
    } else {
      state.note = jt('settings.fileAccess.saveFailed', 'Couldn\'t save: {message}', { message: errorText(result?.error) });
    }
    paint();
  }

  // --- wiring ---------------------------------------------------------------

  // One delegated listener set per group element; it reads the live state, so a re-render never rebinds.
  function bind(host) {
    if (host.dataset.fileAccessBound === '1') return;
    host.dataset.fileAccessBound = '1';
    host.addEventListener('click', (event) => {
      const button = event.target?.closest?.('[data-action]');
      if (!button || !host.contains(button) || button.disabled || !state.ctx) return;
      const action = button.dataset.action;
      if (action === 'file-access-add') onAdd(button);
      else if (action === 'file-access-cancel') onCancel();
      else if (action === 'file-access-save') void onSave();
      else if (action === 'file-access-remove') void onRemove(button.dataset.ruleId || '');
    });
    host.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !state.pending) return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    });
    host.addEventListener('change', (event) => {
      if (event.target?.id === SELECT_ID && state.ctx) void onProjectChange(event.target.value);
    });
  }

  function ensureGroup(card) {
    let host = card.querySelector(`#${GROUP_ID}`);
    if (host) return host;
    host = card.ownerDocument.createElement('div');
    host.id = GROUP_ID;
    host.className = 'settings-group file-access-group';
    host.setAttribute('role', 'group');
    host.setAttribute('aria-labelledby', 'permissionsFileAccessHeading');
    const saved = card.querySelector('#permissionsRulesHeading')?.closest('.settings-group');
    if (saved && saved.parentNode) saved.parentNode.insertBefore(host, saved); else card.appendChild(host);
    return host;
  }

  function resolve(options, name, globalName) {
    if (typeof options[name] === 'function') return options[name];
    const candidate = globalThis.inventory?.[name] || globalThis[globalName];
    return typeof candidate === 'function' ? candidate : null;
  }

  // `active: false` (Permissions is not the section on screen) neither paints nor fetches. Returns a promise that
  // settles after the fetch, or null when nothing was started.
  function renderFileAccess(options) {
    const card = options?.card;
    if (!card || options.active === false || typeof options.api?.listFileAccessRules !== 'function') return null;
    const actionButton = resolve(options, 'actionButton', 'inventoryActionButton');
    const selectField = resolve(options, 'selectField', 'inventorySelectField');
    if (!actionButton || !selectField) return null;
    const host = ensureGroup(card);
    state.ctx = {
      group: host, api: options.api, projectsApi: options.projectsApi, activeProjectId: String(options.activeProjectId || ''),
      escapeHtml: typeof options.escapeHtml === 'function' ? options.escapeHtml : defaultEscapeHtml,
      actionButton, selectField, showToast: options.showToast,
      contextMenu: options.contextMenu || globalThis.inventoryContextMenu || null,
    };
    bind(host);
    paint();
    if (state.inFlight) return state.inFlight;
    if (state.projects && Date.now() - state.fetchedAt < CACHE_MS) return Promise.resolve();
    const run = refresh().finally(() => { if (state.inFlight === run) state.inFlight = null; });
    state.inFlight = run;
    return run;
  }

  return { renderFileAccess, resetFileAccessCache };
});
