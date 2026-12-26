/* renderer/shell/renderer-settings-specialists.js - Settings > Extensions > Specialists (row 257 Wave 5)
 * The page: the project choice, the three groups, the review that approves a file, the switches and Delete. The editor
 * and the import preview take its place (renderer-settings-specialist-editor.js). A specialist file is text a model or
 * a stranger could have written: all of it is escaped, and no selector is built from it. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(); return; }
  root.rendererSettingsSpecialists = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const defaultEscapeHtml = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const CACHE_MS = 5000;
  const HOST_ID = 'specialistsHost';
  const SELECT_ID = 'sp-project';
  const LABEL_ID = 'sp-detail-label';

  const INITIAL = { projects: null, projectId: '', data: null, loadFailed: false, off: false, detail: null, screen: null,
    screenProject: '', returnTo: null, choosing: false, note: '', failures: [], busy: false, active: false, fetchedAt: 0,
    ctx: null, host: null, inFlight: null, dialog: null };
  const state = { ...INITIAL, version: 0 };
  const bound = new WeakSet();

  function resetSpecialistsCache() {
    Object.assign(state, INITIAL);
    state.version += 1;
  }

  const editor = () => globalThis.rendererSettingsSpecialistEditor || require('./renderer-settings-specialist-editor');
  const slots = () => globalThis.rendererSettingsV2Surfaces || require('./renderer-settings-v2-surfaces');

  // ---- Words ----

  const personalLabel = () => jt('settings.specialists.personal', 'Personal');
  const builtinLabel = () => jt('settings.specialists.builtin', 'Built-in');
  function originLabel(origin) {
    if (origin === 'project') return jt('settings.specialists.project', 'Project');
    return origin === 'builtin' ? builtinLabel() : personalLabel();
  }
  const rowName = (row) => row.name || row.file || row.id;
  const needsOwner = (status) => status === 'new' || status === 'changed';

  function statusText(row) {
    if (row.status === 'ready') return jt('settings.specialists.status.on', 'On');
    if (row.status === 'off') return jt('settings.specialists.status.off', 'Off');
    if (row.status === 'new') return jt('settings.specialists.status.new', 'Not reviewed');
    if (row.status === 'changed') return jt('settings.specialists.status.changed', 'Changed since you approved it');
    if (row.status === 'reserved') return jt('settings.specialists.status.reserved', 'This name belongs to a built-in specialist');
    return jt('settings.specialists.status.unusable', 'Can\'t be read: {reason}', { reason: editor().fileReason(row.code, row.field) });
  }

  // What matters when several specialists answer to one short name.
  function sameNameText(row, rows) {
    if (!row.id) return '';
    const same = rows.filter((other) => other.id === row.id);
    if (row.applies) return same.length > 1 ? jt('settings.specialists.usedHere', 'Used here') : '';
    const first = row.shadowed ? same.find((other) => other.origin === 'project') : null;
    return first ? jt('settings.specialists.notUsedHere', 'Not used here: {origin} {name} has the same name and comes first.',
      { origin: originLabel(first.origin), name: rowName(first) }) : '';
  }

  // ---- Detail markup ----

  // Why a review did not come back: the call itself failed, or the file has a mistake.
  const reviewFailure = ({ code, field }) => (['failed', 'disabled', 'not_found', 'changed', 'unavailable'].includes(code) ? editor().actionFailed(code)
    : jt('settings.specialists.status.unusable', 'Can\'t be read: {reason}', { reason: editor().fileReason(code, field) }));

  const paragraph = (text, className = 'sp-note') => `<p class="${className}">${state.ctx.escapeHtml(text)}</p>`;

  function reviewBody(detail) {
    const data = detail.data;
    const { label, codeBlock, diffMarkup, settingChanges, accessMarkup, factsMarkup, hooksMarkup } = editor().reviewParts(state.ctx.escapeHtml);
    const changed = data.row.status === 'changed';
    // Nothing in the file reads differently, so a script of its hooks is what changed.
    const scripts = changed && data.changedScripts?.length ? data.changedScripts.join(', ') : '';
    const scriptOnly = scripts && data.before?.instructions === data.instructions
      && !editor().changedSettings(data.before.definition, data.definition).length;
    let text;
    if (scriptOnly) text = '';
    else if (changed && data.before) {
      text = label(jt('settings.specialists.review.instructionChanges', 'What changed in the instructions'))
        + diffMarkup(data.before.instructions, data.instructions)
        + label(jt('settings.specialists.review.settingChanges', 'Settings that changed'))
        + settingChanges(data.before.definition, data.definition);
    } else {
      text = (changed && data.approvedBefore ? paragraph(jt('settings.specialists.review.noOldText', 'The text you approved before isn\'t saved, so all of it is shown.')) : '')
        + label(jt('settings.specialists.instructions', 'Instructions')) + codeBlock(data.instructions);
    }
    if (scripts) text += paragraph(jt('settings.specialists.review.scriptsChanged', 'Hook scripts that changed: {list}', { list: scripts }));
    return text + accessMarkup(data.access) + factsMarkup(data.definition) + hooksMarkup(data.hooks, { on: data.hooksOn, open: changed })
      + (data.shadows && needsOwner(data.row.status)
        ? paragraph(jt('settings.specialists.review.shadows', 'Approving it replaces your personal specialist of the same name in this project.')) : '');
  }

  function detailMarkup() {
    const { ui } = state.ctx;
    const detail = state.detail;
    let body = detail.changed ? paragraph(changedText()) : '';
    let approve = '';
    let blocked = '';
    if (detail.status === 'loading') body += paragraph(jt('settings.specialists.review.loading', 'Loading…'));
    else if (detail.status === 'failed') body += paragraph(reviewFailure(detail.data));
    else {
      body += reviewBody(detail);
      if (needsOwner(detail.data.row.status)) {
        if (editor().hooksBlocked(detail.data.hooks)) blocked = editor().blockedText();
        approve = ui.actionButton({ id: 'sp-approve', label: jt('settings.specialists.review.approve', 'Approve this version'), variant: 'primary', size: 'sm',
          // Greyed, still reachable by Tab, with the reason under it.
          ...(blocked ? { title: blocked, attrs: { 'aria-disabled': true, 'aria-describedby': 'sp-approve-reason' } } : {}) });
      }
    }
    const close = ui.actionButton({ id: 'sp-close', label: jt('settings.specialists.review.close', 'Close'), variant: 'ghost', size: 'sm' });
    let coverage = approve ? paragraph(jt('settings.specialists.review.coverage', 'Approval covers exactly what is shown. Any later edit has to be reviewed again.')) : '';
    if (blocked) coverage = `<p class="sp-note" id="sp-approve-reason">${state.ctx.escapeHtml(blocked)}</p>`;
    return `<div class="sp-detail" role="group" aria-labelledby="${LABEL_ID}">${body}<div class="settings-actions">${approve}${close}</div>${coverage}</div>`;
  }

  // ---- List markup ----

  function rowButtons(row, open) {
    const name = rowName(row);
    const button = (action, text, ariaLabel, extra) => state.ctx.ui.actionButton({
      id: `sp-${action}`, label: text, ariaLabel, variant: 'secondary', size: 'sm', dataset: { 'row-key': row.key }, ...extra,
    });
    // Greyed, still reachable by Tab, with the reason on it.
    const blocked = (reason) => ({ attrs: { 'aria-disabled': true }, title: reason, ariaDescription: reason });
    let out = '';
    if (needsOwner(row.status)) {
      out += button('review', jt('settings.specialists.row.review', 'Review'), jt('settings.specialists.row.reviewAria', 'Review {name}', { name }), { ariaExpanded: open });
    } else if (row.status === 'ready' || row.status === 'off') {
      out += button('view', jt('settings.specialists.row.view', 'View'), jt('settings.specialists.row.viewAria', 'View {name}', { name }), { ariaExpanded: open });
    }
    if (row.origin !== 'builtin' && row.status !== 'unusable') {
      out += button('edit', jt('settings.specialists.row.edit', 'Edit'), jt('settings.specialists.row.editAria', 'Edit {name}', { name }));
    }
    const turnOff = row.status === 'ready';
    let why = '';
    if (needsOwner(row.status)) why = jt('settings.specialists.row.reviewFirst', 'Review it first');
    else if (row.status === 'unusable') why = jt('settings.specialists.row.fixFirst', 'Fix the file first');
    else if (row.status === 'reserved') why = jt('settings.specialists.row.renameFirst', 'Give it another short name first');
    out += button('toggle',
      turnOff ? jt('settings.specialists.row.turnOff', 'Turn off') : jt('settings.specialists.row.turnOn', 'Turn on'),
      turnOff ? jt('settings.specialists.row.turnOffAria', 'Turn off {name}', { name }) : jt('settings.specialists.row.turnOnAria', 'Turn on {name}', { name }),
      why ? blocked(why) : {});
    if (row.origin !== 'builtin') {
      out += button('delete', jt('settings.specialists.row.delete', 'Delete'), jt('settings.specialists.row.deleteAria', 'Delete {name}', { name }));
    }
    return out;
  }

  function rowMarkup(row, rows) {
    const { escapeHtml } = state.ctx;
    const open = state.detail?.key === row.key;
    const attention = needsOwner(row.status) || row.status === 'unusable';
    const status = [statusText(row), sameNameText(row, rows)].filter(Boolean).join(' · ');
    return `<div class="sp-row" data-row-key="${escapeHtml(row.key)}"${open ? ' data-open="true"' : ''}>`
      + `<div class="sp-row-text"><span class="sp-row-name"${open ? ` id="${LABEL_ID}"` : ''}>${escapeHtml(rowName(row))}</span>`
      + (row.description ? `<span class="sp-row-description">${escapeHtml(row.description)}</span>` : '')
      + `<span class="sp-row-status">${attention ? '<span class="status-dot status-dot--warn" aria-hidden="true"></span> ' : ''}${escapeHtml(status)}</span>`
      + `</div><div class="sp-row-actions">${rowButtons(row, open)}</div></div>`
      + (open ? detailMarkup() : '');
  }

  function groupMarkup(id, heading, group, emptyText, rows) {
    let body = group.rows.map((row) => rowMarkup(row, rows)).join('');
    if (group.state === 'unsafe') body = paragraph(jt('settings.specialists.folderLink', 'The specialists folder is a link, so it isn\'t read.'));
    else if (group.state === 'too_many') body = paragraph(jt('settings.specialists.folderTooMany', 'More than 64 files, so none is read.'));
    else if (!group.rows.length) body = paragraph(emptyText);
    return `<div class="sp-group" role="group" aria-labelledby="sp-group-${id}">`
      + `<h5 class="sp-group-heading" id="sp-group-${id}">${state.ctx.escapeHtml(heading)}</h5>${body}</div>`;
  }

  const allRows = () => (state.data
    ? [...(state.projectId ? state.data.project.rows : []), ...state.data.personal.rows, ...state.data.builtin.rows] : []);
  const findRow = (key) => allRows().find((row) => row.key === key) || null;
  const projectName = () => (state.projects || []).find((project) => project.id === state.projectId)?.name || '';

  function groupsMarkup() {
    if (state.loadFailed) return paragraph(jt('settings.specialists.loadFailed', 'Specialists could not be loaded.'));
    if (!state.data) return paragraph(jt('settings.specialists.loading', 'Loading specialists…'));
    const rows = allRows();
    const { project, personal, builtin } = state.data;
    return (state.projectId ? groupMarkup('project', projectName(), project, jt('settings.specialists.noneProject', 'No specialists in this project.'), rows) : '')
      + groupMarkup('personal', personalLabel(), personal, jt('settings.specialists.nonePersonal', 'No personal specialists.'), rows)
      + groupMarkup('builtin', builtinLabel(), builtin, jt('settings.specialists.noneBuiltin', 'No built-in specialists.'), rows);
  }

  function listMarkup() {
    const { ui } = state.ctx;
    const projects = state.projects || [];
    const projectLabel = jt('settings.specialists.project', 'Project');
    const options = projects.length
      ? projects.map((project) => ({ value: project.id, label: `${project.name} · ${project.root_path}` }))
      : [{ value: '', label: jt('settings.specialists.noProject', 'No project has a folder yet') }];
    const button = (id, text, extra) => ui.actionButton({ id, label: text, variant: 'secondary', size: 'sm', ...extra });
    const importText = jt('settings.specialists.importButton', 'Import from Claude Code');
    const choice = state.choosing
      ? `<div class="sp-choice" role="group" aria-label="${state.ctx.escapeHtml(importText)}"><div class="sp-actions">`
        + button('sp-import-files', jt('settings.specialists.import.files', 'Choose files'))
        + button('sp-import-folder', jt('settings.specialists.import.folder', 'Choose a folder'))
        + button('sp-import-cancel', jt('common.cancel', 'Cancel'), { variant: 'ghost' })
        + `</div>${paragraph(jt('settings.specialists.import.readsOnly', 'Reads Markdown agent files only. Nothing in that folder is changed.'))}</div>`
      : '';
    return ui.selectField({ id: SELECT_ID, label: projectLabel, ariaLabel: projectLabel, value: state.projectId, options, disabled: !projects.length })
      + '<div class="sp-actions">' + button('sp-new', jt('settings.specialists.new', 'New specialist'))
      + button('sp-import', importText, { ariaExpanded: state.choosing }) + `</div>${choice}${groupsMarkup()}`;
  }

  // ---- Painting and focus ----

  const controls = () => [...(state.host?.querySelectorAll('[data-action]') || [])];
  const actionIn = (action, rowKey = '') => controls().find((element) => element.dataset.action === action && (element.dataset.rowKey || '') === rowKey);
  // A row's first button is the one that reads it.
  const focusRow = (key) => controls().find((element) => element.dataset.rowKey === key)?.focus();

  // The body is painted when it changes; the message line under it stays in the page so it is announced.
  function parts(host) {
    if (!host.firstElementChild?.hasAttribute('data-sp-body')) {
      const body = host.ownerDocument.createElement('div');
      body.setAttribute('data-sp-body', '');
      const status = host.ownerDocument.createElement('div');
      status.className = 'sp-status';
      status.setAttribute('data-sp-status', '');
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      host.replaceChildren(body, status);
    }
    return { body: host.children[0], status: host.children[1] };
  }

  function paintStatus(status, lines) {
    const text = lines.join('\n');
    if ((status.dataset.lines || '') === text) return;
    status.dataset.lines = text;
    status.replaceChildren(...lines.map((line) => {
      const element = status.ownerDocument.createElement('p');
      element.className = 'sp-note';
      element.textContent = line;
      return element;
    }));
  }

  function focusedIn(host) {
    const element = host.ownerDocument.activeElement;
    if (!element || !host.contains(element)) return null;
    return { id: element.id, action: element.dataset.action, rowKey: element.dataset.rowKey, value: element.dataset.value,
      segment: element.closest('[data-inv-segmented]')?.dataset.invSegmented, start: element.selectionStart, end: element.selectionEnd };
  }

  function restoreFocus(host, kept) {
    let target = null;
    if (kept.id) target = host.ownerDocument.getElementById(kept.id);
    else if (kept.action) target = actionIn(kept.action, kept.rowKey || '');
    else if (kept.segment) {
      const group = [...host.querySelectorAll('[data-inv-segmented]')].find((element) => element.dataset.invSegmented === kept.segment);
      target = [...(group?.querySelectorAll('[data-value]') || [])].find((element) => element.dataset.value === kept.value);
    }
    target?.focus();
    if (typeof kept.start === 'number') target?.setSelectionRange?.(kept.start, kept.end);
  }

  function paint() {
    const host = state.host;
    if (!host || !state.ctx) return;
    const { body, status } = parts(host);
    if (state.off) {
      slots().paintSlot(body, paragraph(jt('settings.specialists.off', 'Specialists are turned off.')));
      paintStatus(status, []);
      return;
    }
    const kept = focusedIn(host);
    let wrote = false;
    if (state.screen) wrote = slots().paintSlot(body, state.screen.signature(), state.screen.markup);
    else if (state.projects) wrote = slots().paintSlot(body, listMarkup());
    if (wrote && kept) restoreFocus(host, kept);
    paintStatus(status, [state.note, ...state.failures].filter(Boolean));
  }

  // ---- Data ----

  async function call(method, args) {
    try { return (await state.ctx.api[method](args)) || { ok: false, code: 'failed' }; } catch (_error) { return { ok: false, code: 'failed' }; }
  }

  const groupOf = (origin, group) => ({ state: group?.state || 'none',
    rows: (Array.isArray(group?.rows) ? group.rows : []).filter((row) => row && typeof row === 'object')
      .map((row) => ({ ...row, key: `${origin}:${row.file || row.ref}` })) });

  // A list-shaped answer for the selected project.
  function apply(result) {
    state.loadFailed = result?.ok !== true;
    state.off = result?.ok === true && result.enabled === false;
    if (state.loadFailed || state.off) {
      Object.assign(state, { data: null, detail: null, choosing: false });
      if (state.off) Object.assign(state, { screen: null, note: '', failures: [] });
      return;
    }
    state.data = { project: groupOf('project', result.project), personal: groupOf('personal', result.personal), builtin: groupOf('builtin', result.builtin) };
    if (state.detail && !findRow(state.detail.key)) state.detail = null;
  }

  async function fetchList() {
    const version = ++state.version;
    const result = await call('list', { projectId: state.projectId });
    if (version !== state.version) return;
    state.fetchedAt = Date.now();
    apply(result);
    paint();
  }

  async function refresh() {
    const ctx = state.ctx;
    const version = ++state.version;
    let listed;
    try { listed = await ctx.projectsApi?.list?.(); } catch (_error) { listed = null; }
    if (version !== state.version) return;
    state.projects = (Array.isArray(listed?.projects) ? listed.projects : []).filter((project) => project && project.id && typeof project.root_path === 'string' && project.root_path.trim());
    const known = state.projects.some((project) => project.id === state.projectId);
    const preferred = state.projects.find((project) => project.id === ctx.activeProjectId) || state.projects[0];
    const projectId = known ? state.projectId : (preferred ? preferred.id : '');
    if (projectId !== state.projectId) Object.assign(state, { projectId, data: null, detail: null, note: '', failures: [] });
    await fetchList();
    // Edited in another program while it was open: read it again rather than show the old text.
    const detail = state.detail;
    const row = detail?.status === 'ready' ? findRow(detail.key) : null;
    // Only a file that now waits for the owner is announced: their own switch is not news.
    if (row && row.status !== detail.data.row.status) await openDetail(detail.key, needsOwner(row.status) || row.status === 'unusable');
  }

  function load() {
    if (state.inFlight) return state.inFlight;
    const run = refresh().finally(() => { if (state.inFlight === run) state.inFlight = null; });
    state.inFlight = run;
    return run;
  }

  async function onProjectChange(projectId) {
    if (projectId === state.projectId || !(state.projects || []).some((project) => project.id === projectId)) return;
    Object.assign(state, { projectId, data: null, loadFailed: false, detail: null, choosing: false, note: '', failures: [] });
    paint();
    await fetchList();
  }

  // ---- Changes ----

  const changedText = () => jt('settings.specialists.changedWhileLooking', 'It changed while you were looking. Check it again.');

  // Runs one change. Returns its answer, or null when it must not touch what is now on screen.
  async function change(method, args) {
    if (state.busy) return null;
    state.busy = true;
    Object.assign(state, { note: '', failures: [] });
    const projectId = state.projectId;
    const result = await call(method, { projectId, ...args });
    state.busy = false;
    return projectId === state.projectId ? result : null;
  }

  // Applies a successful list answer (newer than any list still in flight); otherwise says why not.
  function settle(result) {
    const ok = result.ok === true;
    if (ok) { state.version += 1; apply(result); } else state.note = editor().actionFailed(result.code);
    paint();
    return ok;
  }

  async function openDetail(key, changed = false) {
    const row = findRow(key);
    if (!row) return;
    const detail = { key, ref: row.ref, status: 'loading', data: null, changed };
    state.detail = detail;
    paint();
    const result = await call('review', { projectId: state.projectId, ref: row.ref });
    if (state.detail !== detail) return;
    detail.status = result.ok === true ? 'ready' : 'failed';
    detail.data = result;
    paint();
  }

  function closeDetail() {
    const key = state.detail?.key;
    state.detail = null;
    paint();
    focusRow(key);
  }

  async function onApprove() {
    const detail = state.detail;
    if (detail?.status !== 'ready') return;
    const result = await change('approve', { ref: detail.ref, version: detail.data.version });
    if (!result) return;
    if (result.code === 'changed') {
      await fetchList();
      // The reload closes the review when the file is gone; the message then goes under the list.
      if (state.detail === detail) await openDetail(detail.key, true);
      else { state.note = changedText(); paint(); }
      return;
    }
    if (result.ok === true && state.detail === detail) state.detail = null;
    if (settle(result)) focusRow(detail.key);
  }

  async function onToggle(key) {
    const row = findRow(key);
    if (!row) return;
    const enabled = row.status !== 'ready';
    const projectId = state.projectId;
    const result = await change('setEnabled', { ref: row.ref, enabled });
    if (result && settle(result) && !enabled) offerUndo(projectId, row);
  }

  function offerUndo(projectId, row) {
    const { showToast } = state.ctx;
    if (typeof showToast !== 'function') return;
    let done = false;
    const undo = async () => {
      if (done || !state.ctx) return;
      done = true;
      const result = await call('setEnabled', { projectId, ref: row.ref, enabled: true });
      if (projectId === state.projectId) settle(result);
    };
    showToast(jt('settings.specialists.turnedOff', 'Turned off {name}.', { name: rowName(row) }), {
      tone: 'info',
      actions: [{ id: 'sp-undo', label: jt('settings.specialists.undo', 'Undo'), kind: 'primary', onClick: () => { void undo(); } }],
    });
  }

  async function onDelete(key) {
    const row = findRow(key);
    if (!row || state.busy) return;
    const projectId = state.projectId;
    const yes = await state.ctx.confirm({
      title: jt('settings.specialists.deleteTitle', 'Delete {name}?', { name: rowName(row) }),
      // Notes belong to a short name: a file Jenny can't use has none of its own.
      message: row.status === 'unusable' ? jt('settings.specialists.deleteFileMessage', 'The file goes to the recycle bin.')
        : jt('settings.specialists.deleteMessage', 'Its file goes to the recycle bin and its notes are deleted. The notes can\'t be brought back.'),
      confirmLabel: jt('settings.specialists.row.delete', 'Delete'), cancelLabel: jt('common.cancel', 'Cancel'), variant: 'danger',
    });
    if (yes !== true || projectId !== state.projectId) return;
    const index = allRows().findIndex((entry) => entry.key === key);
    const result = await change('remove', { origin: row.origin, file: row.file });
    if (result?.notes_left === true) state.note = jt('settings.specialists.notesLeft', 'The file was deleted, but its notes could not be. You can clear them on the Memory page.');
    if (!result || !settle(result)) return;
    const rows = allRows();
    const next = rows[Math.min(index, rows.length - 1)];
    if (next) focusRow(next.key); else actionIn('sp-new')?.focus();
  }

  // ---- Editor and import ----

  function screenEnv() {
    return {
      escapeHtml: state.ctx.escapeHtml,
      host: () => state.host,
      run: call,
      confirm: (spec) => state.ctx.confirm(spec),
      current: (screen) => state.screen === screen,
      repaint: paint,
      note: (text) => { state.note = text; paint(); },
      leave,
    };
  }

  function showScreen(screen, returnTo) {
    Object.assign(state, { screen, returnTo, screenProject: state.projectId, detail: null, choosing: false });
    paint();
  }

  // Back to the list, on the row that was saved or imported, else on the control the screen was opened from.
  function leave({ list, ref, results, note = '' }) {
    state.screen = null;
    const saved = Array.isArray(results) ? results : [];
    state.note = note;
    state.failures = saved.filter((entry) => !entry.ok).map((entry) => jt('settings.specialists.import.failure', '{file}: {reason}', {
      file: entry.file,
      reason: entry.code === 'bad_field' || entry.code === 'missing_field' ? editor().fileReason(entry.code, entry.field) : editor().actionFailed(entry.code),
    }));
    const stale = list && state.screenProject !== state.projectId;
    if (list && !stale) { state.version += 1; apply(list); }
    paint();
    if (stale) void fetchList();
    const refs = ref ? [ref] : saved.filter((entry) => entry.ok).map((entry) => entry.ref);
    const row = allRows().find((entry) => refs.includes(entry.ref));
    if (row) focusRow(row.key);
    else (actionIn(state.returnTo?.action, state.returnTo?.rowKey) || actionIn('sp-new'))?.focus();
  }

  async function openEditor(key) {
    const row = key ? findRow(key) : null;
    if (state.busy || (key && !row)) return;
    state.busy = true;
    Object.assign(state, { note: '', failures: [] });
    const projectId = state.projectId;
    const [review, choices] = await Promise.all([
      row ? call('review', { projectId, ref: row.ref }) : null,
      call('choices', { projectId }),
    ]);
    state.busy = false;
    if (projectId !== state.projectId || state.screen || state.off) return;
    if (row && review.ok !== true) {
      state.note = reviewFailure(review);
      paint();
      return;
    }
    showScreen(editor().createEditor(screenEnv(), { projectId, projectName: projectName(), review, choices: choices.ok === true ? choices : null }),
      row ? { action: 'sp-edit', rowKey: row.key } : { action: 'sp-new' });
    (row ? state.host.querySelector('.sp-heading') : state.host.querySelector('[data-field="name"]'))?.focus();
  }

  function openChoice() {
    state.choosing = !state.choosing;
    paint();
    if (state.choosing) actionIn('sp-import-files')?.focus();
  }

  function closeChoice() {
    state.choosing = false;
    paint();
    actionIn('sp-import')?.focus();
  }

  async function startImport(kind) {
    if (state.busy) return;
    state.busy = true;
    Object.assign(state, { note: '', failures: [] });
    const projectId = state.projectId;
    const result = await call('importPreview', { projectId, kind });
    state.busy = false;
    if (projectId !== state.projectId || state.screen || state.off) return;
    if (result.ok !== true) {
      if (result.code !== 'cancelled') state.note = editor().actionFailed(result.code);
      paint();
      return;
    }
    showScreen(editor().createImport(screenEnv(), { projectId, preview: result }), { action: 'sp-import' });
    state.host.querySelector('.sp-heading')?.focus();
  }

  const toggleDetail = (key) => (state.detail?.key === key ? closeDetail() : openDetail(key));
  const ACTIONS = {
    'sp-review': toggleDetail, 'sp-view': toggleDetail, 'sp-close': closeDetail, 'sp-approve': onApprove, 'sp-toggle': onToggle,
    'sp-delete': onDelete, 'sp-edit': openEditor, 'sp-new': () => openEditor(''), 'sp-import': openChoice, 'sp-import-cancel': closeChoice,
    'sp-import-files': () => startImport('files'), 'sp-import-folder': () => startImport('folder'),
  };

  // One delegated listener set per host; it reads the live state, so a re-render never rebinds.
  function bind(host) {
    if (bound.has(host)) return;
    bound.add(host);
    host.addEventListener('click', (event) => {
      const button = event.target?.closest?.('[data-action]');
      if (!button || !host.contains(button) || button.disabled || button.getAttribute('aria-disabled') === 'true' || !state.ctx) return;
      const action = button.dataset.action;
      if (state.screen) void state.screen.action(action);
      else if (Object.hasOwn(ACTIONS, action)) void ACTIONS[action](button.dataset.rowKey || '');
    });
    host.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || state.screen) return;
      const inDetail = state.detail && event.target?.closest?.('.sp-detail, .sp-row');
      const inChoice = !inDetail && state.choosing && event.target?.closest?.('.sp-choice, .sp-actions');
      if (!inDetail && !inChoice) return;
      event.preventDefault();
      event.stopPropagation();
      if (inDetail) closeDetail(); else closeChoice();
    });
    host.addEventListener('input', (event) => { state.screen?.input(event.target); });
    host.addEventListener('change', (event) => {
      if (event.target?.id === SELECT_ID && state.ctx) void onProjectChange(event.target.value);
      else state.screen?.change(event.target);
    });
    host.addEventListener('inv-segmented-change', (event) => { state.screen?.segment(event.detail?.id, event.detail?.value); });
    // Specialist files are edited in other programs, so coming back to the window reads them again.
    host.ownerDocument.defaultView.addEventListener('focus', () => { if (state.host === host && state.active && host.offsetParent !== null) void load(); });
  }

  // The app's shared confirm dialog. With none available nothing is confirmed, so nothing is deleted or thrown away.
  function sharedConfirm(doc, actionButton) {
    return (spec) => {
      const view = doc.defaultView;
      const factory = (view?.rendererIdeConfirmDialog || globalThis.rendererIdeConfirmDialog)?.createIdeConfirmDialog;
      const overlay = (view?.inventoryHelpOverlay || globalThis.inventoryHelpOverlay)?.createHelpOverlay;
      if (!state.dialog && factory && overlay) state.dialog = factory({ document: doc, actionButton, helpOverlayFactory: overlay, hostId: 'specialistsConfirmOverlay' });
      return state.dialog ? state.dialog.confirm(spec) : false;
    };
  }

  // `active: false` (Extensions is not the section on screen) neither paints nor fetches. Returns a promise that
  // settles after the fetch, or null when nothing was started.
  function renderSpecialists(options) {
    const doc = options?.document || (typeof document !== 'undefined' ? document : null);
    const host = doc?.getElementById(HOST_ID) || null;
    state.active = Boolean(host) && options.active !== false;
    if (!state.active || typeof options.api?.list !== 'function') return null;
    const ui = editor().primitives();
    state.host = host;
    state.ctx = {
      api: options.api, projectsApi: options.projectsApi, activeProjectId: String(options.activeProjectId || ''), ui, showToast: options.showToast,
      escapeHtml: typeof options.escapeHtml === 'function' ? options.escapeHtml : defaultEscapeHtml,
      confirm: typeof options.confirm === 'function' ? options.confirm : sharedConfirm(doc, ui.actionButton),
    };
    bind(host);
    paint();
    if (!state.inFlight && state.projects && Date.now() - state.fetchedAt < CACHE_MS) return Promise.resolve();
    return load();
  }

  return { renderSpecialists, resetSpecialistsCache };
});
