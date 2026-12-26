/* renderer/shell/renderer-settings-file-access.js - Settings > Permissions > File access (row 252).
 * The files and folders outside a project's folder that Jenny may read in that project's chats, and what is left out
 * of an allowed folder. List, add (Add… or Leave out… › File… or Folder…, the native picker of that kind, then a
 * confirm strip) and remove (at once, with an Undo toast). It also renders the shared project picker above it and the
 * command and MCP groups below (renderer-settings-project-rules*.js).
 * Rules come from window.jennyShell.tools on demand, only while Permissions is on screen, cached briefly so a
 * Settings repaint is not an IPC round trip. A path reaches a save only from the picker (or a removed record's own
 * path for Undo); it is never typed, pre-filled or suggested. */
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

  // One card, one group: the state lives here and `resetFileAccessCache` clears it for tests.
  const state = {
    projectId: '', rules: null, revision: 0, readOnlyReason: '', status: 'idle',
    fetchedAt: 0, version: 0, pending: null, note: '', busy: false, picking: false, ctx: null, inFlight: null,
  };

  function resolveModule(globalName, path) {
    return globalThis[globalName] || (typeof require === 'function' ? require(path) : null);
  }
  const scope = () => resolveModule('rendererSettingsProjectRulesScope', './renderer-settings-project-rules-scope');
  const projectRules = () => resolveModule('rendererSettingsProjectRules', './renderer-settings-project-rules');

  function resetFileAccessCache() {
    Object.assign(state, { projectId: '', rules: null, revision: 0, readOnlyReason: '', status: 'idle',
      fetchedAt: 0, pending: null, note: '', busy: false, picking: false, ctx: null, inFlight: null });
    state.version += 1;
    scope().reset();
    projectRules().reset();
  }

  const selectedProject = () => scope().selected();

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
      ? scope().reviewChip(escapeHtml)
      : '';
    const removeName = jt('settings.fileAccess.removeAria', 'Remove: read {name}', { name });
    const leaveOut = pending || !folder ? '' : actionButton({
      id: 'file-access-leave-out', label: jt('settings.fileAccess.leaveOut', 'Leave out…'), variant: 'secondary', size: 'sm',
      disabled: Boolean(state.readOnlyReason) || state.picking || Boolean(state.pending), ariaHaspopup: 'menu',
      dataset: { 'rule-id': entry.id },
    });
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
      + `<div class="file-access-rule-actions">${review}${leaveOut}${remove}</div></div>`;
  }

  function exclusionMarkup(ctx, entry, exclusion) {
    const { escapeHtml, actionButton } = ctx;
    const name = exclusion.name || fileName(exclusion.path);
    const text = exclusion.kind === 'folder'
      ? jt('settings.fileAccess.exceptFolder', 'Except folder {name}', { name: '\u0000' })
      : jt('settings.fileAccess.exceptFile', 'Except file {name}', { name: '\u0000' });
    const missing = exclusion.status === 'missing'
      ? scope().warnChip(escapeHtml, jt('settings.fileAccess.exceptMissing', 'Not found. If you moved it, leave it out again.'))
      : '';
    const removeName = jt('settings.fileAccess.removeExceptAria', 'Remove: leave out {name}', { name });
    return '<li class="file-access-except">'
      + `<span class="file-access-except-text" title="${escapeHtml(exclusion.path)}">`
      + escapeHtml(text).replace('\u0000', () => `<code>${escapeHtml(name)}</code>`) + `</span>${missing}`
      + actionButton({
        id: 'file-access-exclusion-remove', label: jt('common.remove', 'Remove'), variant: 'ghost', size: 'sm',
        disabled: Boolean(state.readOnlyReason), ariaLabel: removeName, title: removeName,
        dataset: { 'rule-id': entry.id, 'exclusion-id': exclusion.id },
      })
      + '</li>';
  }

  // A rule's row with what is left out of it, and the confirm strip while something more is being left out.
  function entryMarkup(ctx, entry) {
    const exclusions = Array.isArray(entry.exclusions) ? entry.exclusions : [];
    const pending = state.pending?.ruleId === entry.id;
    return '<div class="file-access-entry">' + ruleRowMarkup(ctx, entry, false)
      + (exclusions.length ? `<ul class="file-access-excepts">${exclusions.map((item) => exclusionMarkup(ctx, entry, item)).join('')}</ul>` : '')
      + (pending ? confirmExclusionMarkup(ctx, entry) : '') + '</div>';
  }

  function stripMarkup(ctx, title, text, confirmLabel) {
    const { escapeHtml, actionButton } = ctx;
    return '<div class="projects-confirm file-access-confirm" role="group" aria-label="'
      + escapeHtml(title) + '">'
      + `<p>${escapeHtml(text)}</p><div class="settings-actions">`
      + actionButton({ id: 'file-access-save', label: confirmLabel, variant: 'primary', size: 'sm' })
      + actionButton({ id: 'file-access-cancel', label: jt('common.cancel', 'Cancel'), variant: 'ghost', size: 'sm' })
      + '</div></div>';
  }

  function confirmExclusionMarkup(ctx, entry) {
    const text = jt('settings.fileAccess.confirmExceptText', 'Jenny will not open, list or search {name} in {project} chats, even though {folder} is allowed. It does not cover commands Jenny runs or MCP servers, which have their own access. Earlier replies stay as they are.', {
      name: state.pending.name, project: selectedProject()?.name || '', folder: entry.name || fileName(entry.path),
    });
    return stripMarkup(ctx, jt('settings.fileAccess.confirmExceptTitle', 'Leave this out?'), text,
      jt('settings.fileAccess.leaveOutConfirm', 'Leave out'));
  }

  function confirmMarkup(ctx) {
    const project = selectedProject()?.name || '';
    const folder = state.pending?.kind === 'folder';
    const text = folder
      ? jt('settings.fileAccess.confirmFolderText', 'Jenny can read this folder and everything in it in {project} chats, but not edit anything. What she reads goes into the chat and to the model it uses, which may be a cloud provider. Removing the rule stops future reads; it cannot take back earlier replies.', { project })
      : jt('settings.fileAccess.confirmText', 'Jenny can read this one file in {project} chats. Not its folder, and no editing. What she reads goes into the chat and to the model it uses, which may be a cloud provider. Removing the rule stops future reads; it cannot take back earlier replies.', { project });
    const title = folder
      ? jt('settings.fileAccess.confirmFolderTitle', 'Allow reading this folder?')
      : jt('settings.fileAccess.confirmTitle', 'Allow reading this file?');
    return stripMarkup(ctx, title, text, jt('settings.fileAccess.allow', 'Allow reading'));
  }

  function listMarkup(ctx) {
    const { escapeHtml } = ctx;
    const note = (text) => `<div class="settings-note">${escapeHtml(text)}</div>`;
    let inner;
    if (!state.projectId) return '';
    if (state.status === 'failed') inner = note(jt('settings.fileAccess.loadFailed', 'File access rules could not be loaded.'));
    else if (!state.rules) inner = note(jt('settings.fileAccess.loading', 'Checking this project\'s file access…'));
    else {
      inner = state.rules.map((entry) => entryMarkup(ctx, entry)).join('');
      if (state.pending && !state.pending.ruleId) inner += ruleRowMarkup(ctx, state.pending, true) + confirmMarkup(ctx);
      else if (!state.rules.length) {
        inner = note(jt('settings.fileAccess.empty', 'No files or folders outside the project folder yet. Jenny reads only inside {root}.', { root: selectedProject()?.root_path || '' }));
      }
      if (state.readOnlyReason) inner += note(jt('settings.fileAccess.readOnly', 'File access rules are read-only right now.'));
    }
    return `<div class="tools-approval-rules file-access-list" aria-live="polite">${inner}</div>`
      + (state.note ? `<div class="settings-note file-access-note">${escapeHtml(state.note)}</div>` : '');
  }

  function groupMarkup(ctx) {
    const { escapeHtml, actionButton } = ctx;
    const addDisabled = !state.projectId || state.status !== 'ready' || Boolean(state.readOnlyReason) || Boolean(state.pending);
    return '<div class="file-access-heading-row">'
      + `<h4 class="settings-group-heading" id="permissionsFileAccessHeading">${escapeHtml(jt('settings.fileAccess.heading', 'File access'))}</h4>`
      + actionButton({ id: 'file-access-add', label: jt('settings.fileAccess.add', 'Add…'), variant: 'secondary', size: 'sm', disabled: addDisabled, ariaHaspopup: 'menu' })
      + '</div>'
      + `<p class="settings-group-copy">${escapeHtml(jt('settings.fileAccess.description', 'Files and folders outside a project\'s folder that Jenny may read in that project\'s chats. Everything else outside the folder stays closed.'))}</p>`
      + listMarkup(ctx);
  }

  // --- paint and focus ------------------------------------------------------

  function group() {
    return state.ctx?.group || null;
  }

  function paint() {
    const ctx = state.ctx;
    if (ctx?.group) scope().repaint(ctx.group, groupMarkup(ctx));
  }

  function focusAdd() {
    const add = group()?.querySelector('[data-action="file-access-add"]');
    if (add && !add.disabled) add.focus();
  }

  function focusRule(ruleId, action = 'remove') {
    const rows = [...(group()?.querySelectorAll('.file-access-rule[data-rule-id]') || [])];
    rows.find((row) => row.dataset.ruleId === ruleId)?.querySelector(`[data-action="file-access-${action}"]`)?.focus();
  }

  // Back to whatever opened the strip: the folder's Leave out…, else Add…
  const focusOpener = (ruleId) => (ruleId ? focusRule(ruleId, 'leave-out') : focusAdd());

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
      // A strip whose folder is gone would block Add… with nothing on screen to cancel.
      if (state.pending?.ruleId && !state.rules.some((entry) => entry.id === state.pending.ruleId)) state.pending = null;
    } else {
      state.rules = null;
      state.status = 'failed';
      state.fetchedAt = Date.now();
    }
    paint();
  }

  // Another project closes open strips here and open forms below, and drops what was asked for the old one.
  function syncProject() {
    const projectId = scope().projectId();
    projectRules().setProject(projectId);
    if (projectId === state.projectId) return;
    Object.assign(state, { projectId, rules: null, pending: null, note: '', readOnlyReason: '', status: 'idle' });
    state.version += 1;
  }

  async function fetchAll() {
    syncProject();
    if (!state.projectId) { paint(); void projectRules().load(); return; }
    await Promise.all([fetchRules(), projectRules().load()]);
  }

  async function refresh() {
    const ctx = state.ctx;
    if (!(await scope().load(ctx.projectsApi, ctx.activeProjectId))) return;
    state.fetchedAt = Date.now();
    await fetchAll();
  }

  // --- actions --------------------------------------------------------------

  const canAdd = () => !state.busy && !state.pending && state.status === 'ready' && !state.readOnlyReason;

  // Add… and Leave out… open a two-item menu; each item opens the native picker of its kind.
  function offerKinds(button, ariaLabel, ruleId) {
    const { contextMenu } = state.ctx;
    const items = [
      { label: jt('settings.fileAccess.addFile', 'File…'), action: () => { void pick('file', ruleId); } },
      { label: jt('settings.fileAccess.addFolder', 'Folder…'), action: () => { void pick('folder', ruleId); } },
    ];
    if (!contextMenu || typeof contextMenu.show !== 'function') { void pick('file', ruleId); return; }
    contextMenu.show({ rootEl: button.ownerDocument.body, anchorEl: button, placement: 'below', restoreFocusTo: button, ariaLabel, items });
  }

  function onAdd(button) {
    if (canAdd()) offerKinds(button, jt('settings.fileAccess.addMenu', 'Allow reading'), '');
  }

  function onLeaveOut(button) {
    if (canAdd()) offerKinds(button, jt('settings.fileAccess.leaveOutMenu', 'Leave out'), button.dataset.ruleId || '');
  }

  async function pick(kind, ruleId) {
    const { api } = state.ctx;
    if (!canAdd()) return;
    state.busy = true;
    state.picking = true;
    state.note = '';
    paint();
    const projectId = state.projectId;
    let picked;
    try { picked = await api.pickFileAccessTarget({ projectId, kind, ...(ruleId ? { ruleId } : {}) }); } catch (error) { picked = { ok: false, error }; }
    state.busy = false;
    state.picking = false;
    if (projectId !== state.projectId) { paint(); return; }
    if (picked && picked.ok === true && typeof picked.path === 'string' && picked.path) {
      state.pending = { id: '', ruleId, kind, path: picked.path, name: picked.name || fileName(picked.path), status: 'ok' };
      paint();
      group()?.querySelector('[data-action="file-access-cancel"]')?.focus();
      return;
    }
    if (picked && !picked.cancelled) state.note = pickError(picked.error);
    paint();
    focusOpener(ruleId);
  }

  function pickError(error) {
    if (error?.code === 'not_in_folder') return notInFolderText();
    return jt('settings.fileAccess.pickFailed', 'Couldn\'t choose that: {message}', { message: scope().errorText(error) });
  }

  const notInFolderText = () => jt('settings.fileAccess.notInFolder', 'That is not inside this folder.');

  // A refused change: reload a stale list, else say why.
  // After a change of project the list on screen has no place for it, so a toast says it (JB-541).
  async function refused(error, describe, projectId = state.projectId, showToast = null) {
    const stale = error?.code === 'stale_revision';
    if (stale) await fetchRules();
    const words = stale ? scope().staleText() : describe(error);
    if (projectId !== state.projectId) { showToast?.(words, { tone: 'info' }); return; }
    state.note = words;
    paint();
  }

  // Undo's request with the revision its own project has now, also when another project is shown.
  async function undoWith(ctx, projectId, request) {
    try {
      const shown = projectId === state.projectId && state.status === 'ready';
      const current = shown ? { ok: true, revision: state.revision } : await ctx.api.listFileAccessRules({ projectId });
      return current?.ok === true ? await request(current.revision) : current;
    } catch (error) { return { ok: false, error }; }
  }

  function onCancel() {
    if (state.busy) return; // a save already sent finishes and shows its row
    const ruleId = state.pending?.ruleId;
    state.pending = null;
    state.note = '';
    paint();
    focusOpener(ruleId);
  }

  const replaceRule = (rule) => { state.rules = (state.rules || []).map((entry) => (entry.id === rule.id ? rule : entry)); };

  async function onSaveExclusion() {
    const { api } = state.ctx;
    const pending = state.pending;
    state.busy = true;
    state.note = '';
    let result;
    try {
      result = await api.saveFileAccessExclusion({
        projectId: state.projectId, ruleId: pending.ruleId, kind: pending.kind, path: pending.path, expectedRevision: state.revision,
      });
    } catch (error) { result = { ok: false, error }; }
    state.busy = false;
    if (state.pending !== pending) return;
    const code = result?.error?.code;
    if (result?.ok === true && result.rule) {
      state.pending = null;
      replaceRule(result.rule);
      if (Number.isInteger(result.revision)) state.revision = result.revision;
      paint();
      focusOpener(pending.ruleId);
      return;
    }
    if (code === 'stale_revision') {
      await fetchRules();
      state.note = scope().staleText();
    } else if (code === 'already_left_out' || code === 'not_in_folder') {
      state.pending = null;
      state.note = code === 'not_in_folder' ? notInFolderText() : jt('settings.fileAccess.alreadyLeftOut', 'Already left out.');
    } else {
      state.note = scope().saveFailedText(result?.error);
    }
    paint();
    if (!state.pending) focusOpener(pending.ruleId);
  }

  async function onSave() {
    const { api } = state.ctx;
    const pending = state.pending;
    if (!pending || state.busy) return;
    if (pending.ruleId) { await onSaveExclusion(); return; }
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
      if (result.rule) focusRule(result.rule.id);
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
      state.note = scope().staleText();
      paint();
      return;
    }
    state.note = code === 'too_broad'
      ? jt('settings.fileAccess.tooBroad', 'Choose a narrower location outside protected profile and credential paths.')
      : scope().saveFailedText(result?.error);
    paint();
  }

  async function onRemove(ruleId) {
    const { ctx } = state;
    const { api } = ctx;
    const index = (state.rules || []).findIndex((entry) => entry.id === ruleId);
    if (index < 0 || state.busy) return;
    const removed = state.rules[index];
    const projectId = state.projectId;
    state.busy = true;
    state.note = '';
    let result;
    try { result = await api.removeFileAccessRule({ id: ruleId, expectedRevision: state.revision }); } catch (error) { result = { ok: false, error }; }
    state.busy = false;
    if (result?.ok !== true) {
      await refused(result?.error, scope().removeFailedText, projectId, ctx.showToast);
      return;
    }
    offerUndo(removed, projectId, ctx);
    // Another project is shown, or this one is being read again: read the list and its revision.
    if (projectId !== state.projectId || !state.rules) { await fetchRules(); return; }
    state.rules = state.rules.filter((entry) => entry.id !== ruleId);
    if (Number.isInteger(result.revision)) state.revision = result.revision;
    paint();
    const next = state.rules[Math.min(index, state.rules.length - 1)];
    if (next) focusRule(next.id); else focusAdd();
  }

  function offerUndo(removed, projectId, ctx) {
    const name = removed.name || fileName(removed.path);
    const message = removed.exclusions?.length
      ? jt('settings.fileAccess.removedWithExcepts', 'Removed. Jenny can no longer read {name}. What she already read stays in earlier replies. Undo brings back the folder and what you left out.', { name })
      : jt('settings.fileAccess.removed', 'Removed. Jenny can no longer read {name}. What she already read stays in earlier replies.', { name });
    scope().undoToast(ctx.showToast, message, 'file-access-undo', () => undoRemove(removed, projectId, ctx));
  }

  async function onRemoveExclusion(ruleId, id) {
    const { ctx } = state;
    const { api, showToast } = ctx;
    const rule = (state.rules || []).find((entry) => entry.id === ruleId);
    const exclusion = rule?.exclusions?.find((entry) => entry.id === id);
    if (!exclusion || state.busy) return;
    const projectId = state.projectId;
    state.busy = true;
    state.note = '';
    let result;
    try { result = await api.removeFileAccessExclusion({ ruleId, id, expectedRevision: state.revision }); } catch (error) { result = { ok: false, error }; }
    state.busy = false;
    if (result?.ok !== true) {
      await refused(result?.error, scope().removeFailedText, projectId, showToast);
      return;
    }
    const name = exclusion.name || fileName(exclusion.path);
    scope().undoToast(showToast, jt('settings.fileAccess.exceptRemoved', 'Removed. {name} is no longer left out.', { name }),
      'file-access-undo', () => undoRemoveExclusion(ruleId, exclusion, projectId, ctx));
    if (projectId !== state.projectId || !state.rules) { await fetchRules(); return; }
    replaceRule({ ...rule, exclusions: rule.exclusions.filter((entry) => entry.id !== id) });
    if (Number.isInteger(result.revision)) state.revision = result.revision;
    paint();
    focusAdd();
  }

  async function undoRemoveExclusion(ruleId, exclusion, projectId, ctx) {
    const result = await undoWith(ctx, projectId, (expectedRevision) => ctx.api.saveFileAccessExclusion({
      projectId, ruleId, kind: exclusion.kind, path: exclusion.path, expectedRevision,
    }));
    if (result?.ok === true || result?.error?.code === 'already_left_out') { await fetchRules(); return; }
    await refused(result?.error, scope().saveFailedText, projectId, ctx.showToast);
  }

  async function undoRemove(removed, projectId, ctx) {
    const result = await undoWith(ctx, projectId, (expectedRevision) => ctx.api.saveFileAccessRule({
      projectId, path: removed.path, kind: removed.kind, expectedRevision,
    }));
    if (result?.ok === true || result?.error?.code === 'already_allowed') { await fetchRules(); return; }
    await refused(result?.error, scope().saveFailedText, projectId, ctx.showToast);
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
      else if (action === 'file-access-leave-out') onLeaveOut(button);
      else if (action === 'file-access-exclusion-remove') void onRemoveExclusion(button.dataset.ruleId || '', button.dataset.exclusionId || '');
    });
    host.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !state.pending) return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    });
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
    const escapeHtml = typeof options.escapeHtml === 'function' ? options.escapeHtml : defaultEscapeHtml;
    // Order in the card: the project picker, File access, then the command and MCP groups.
    scope().attach({ card, escapeHtml, selectField, onChange: () => { void fetchAll(); } });
    const host = scope().ensureGroup(card, GROUP_ID, 'permissionsFileAccessHeading', true);
    state.ctx = {
      group: host, api: options.api, projectsApi: options.projectsApi, activeProjectId: String(options.activeProjectId || ''),
      escapeHtml, actionButton, showToast: options.showToast,
      contextMenu: options.contextMenu || globalThis.inventoryContextMenu || null,
    };
    bind(host);
    paint();
    projectRules().attach({ ...options, card, escapeHtml, actionButton, selectField });
    if (state.inFlight) return state.inFlight;
    if (scope().projects() && Date.now() - state.fetchedAt < CACHE_MS) return Promise.resolve();
    const run = refresh().finally(() => { if (state.inFlight === run) state.inFlight = null; });
    state.inFlight = run;
    return run;
  }

  return { renderFileAccess, resetFileAccessCache };
});
