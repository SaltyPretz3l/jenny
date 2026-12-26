/* renderer/features/renderer-specialist-notes.js - Settings > Memory > Specialist notes (row 257 Wave 5)
 * What specialists wrote down for themselves, one subgroup per specialist and place: approve, delete or clear notes,
 * and after a specialist was edited or removed keep them or move them.
 * Names and note text are text a model or a stranger could have written: all of it is escaped, and no selector or
 * attribute name is built from it. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(); return; }
  root.rendererSpecialistNotes = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const defaultEscapeHtml = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const CACHE_MS = 5000;
  const ARIA_TEXT_CHARS = 60;

  // status: 'idle' (nothing read yet), 'off', 'ready' or 'unavailable'; only the last two show the group.
  // names: project id -> name, or null while the projects could not be read.
  const initial = () => ({ status: 'idle', notes: [], truncated: false, names: null, lists: new Map(), picks: new Map(), spaces: [],
    fetchedAt: 0, note: '', busy: false, active: false, ctx: null, host: null, body: null, live: null, inFlight: null, dialog: null });
  const state = { ...initial(), version: 0, epoch: 0 };

  function resetSpecialistNotesCache() {
    state.dialog?.dispose();
    Object.assign(state, initial());
    state.version += 1;
    state.epoch += 1;
  }

  function slots() {
    return globalThis.rendererSettingsV2Surfaces || (typeof require === 'function' ? require('../shell/renderer-settings-v2-surfaces') : null);
  }

  function dayText(value) {
    const view = globalThis.rendererMemoryPageViewUtils || (typeof require === 'function' ? require('./renderer-memory-page-view-utils') : null);
    return view ? view.formatDay(value) : '';
  }

  const isPending = (entry) => entry.status === 'pending';

  function projectName(id) {
    if (!state.names) return jt('settings.specialistNotes.oneProject', 'one project');
    return state.names.has(id) ? state.names.get(id) : jt('settings.specialistNotes.projectGone', 'a project that is no longer here');
  }

  // A local-models note still belongs to one project, so it is named too: two of them must not read the same.
  function whereText({ scope, project_id: id }) {
    if (scope === 'user') return jt('settings.specialistNotes.everyProject', 'every project');
    if (scope === 'local') return jt('settings.specialistNotes.localModels', '{project} · this PC\'s models only', { project: projectName(id) });
    return projectName(id);
  }

  function originText(origin) {
    if (origin === 'project') return jt('settings.specialistNotes.originProject', 'project specialist');
    return origin === 'personal' ? jt('settings.specialistNotes.originPersonal', 'personal specialist') : jt('settings.specialistNotes.originBuiltin', 'built-in specialist');
  }

  function spacesOf(notes) {
    const byKey = new Map();
    for (const entry of notes) {
      const { namespace } = entry;
      const key = JSON.stringify([namespace.origin, namespace.specialist_id, namespace.project_id, namespace.scope]);
      if (!byKey.has(key)) byKey.set(key, { key, namespace, name: String(entry.name || namespace.specialist_id), notes: [] });
      byKey.get(key).notes.push(entry);
    }
    const spaces = [...byKey.values()].map((space) => {
      const gone = space.notes.some((entry) => entry.gone === true);
      return { ...space, gone, changed: !gone && space.notes.some((entry) => entry.changed === true),
        waiting: space.notes.some(isPending), where: whereText(space.namespace),
        notes: space.notes.sort((left, right) => Number(isPending(right)) - Number(isPending(left))) };
    });
    // A project's and a personal specialist of one name in one place would read the same: those two say which is which.
    const twins = spaces.filter((space) => spaces.some((other) => other !== space && other.name === space.name && other.where === space.where));
    for (const space of twins) space.where = `${originText(space.namespace.origin)} · ${space.where}`;
    return spaces.sort((left, right) => Number(right.waiting) - Number(left.waiting)
      || left.name.localeCompare(right.name) || left.where.localeCompare(right.where));
  }

  // The specialists a removed one's notes can move to: readable, in the same project and from the same place.
  function targetsFor({ namespace }) {
    const answer = state.lists.get(namespace.project_id);
    const rows = ['project', 'personal', 'builtin'].includes(namespace.origin) ? answer?.[namespace.origin]?.rows : null;
    return (Array.isArray(rows) ? rows : []).filter((row) => row.id && row.name && row.id !== namespace.specialist_id
      && row.status !== 'unusable' && row.status !== 'reserved');
  }

  function link(action, label, ariaLabel, dataset, danger) {
    return state.ctx.actionButton({ id: `spn-${action}`, plain: true, className: danger ? 'memory-link memory-link--danger' : 'memory-link',
      label, ariaLabel, dataset });
  }

  function noteMarkup(entry) {
    const { escapeHtml } = state.ctx;
    const full = String(entry.text || '');
    const text = full.length > ARIA_TEXT_CHARS ? `${full.slice(0, ARIA_TEXT_CHARS)}…` : full;
    const data = { 'note-id': String(entry.id) };
    const waiting = isPending(entry)
      ? '<span class="memory-meta-item spn-status"><span class="status-dot status-dot--warn" aria-hidden="true"></span>'
        + `${escapeHtml(jt('settings.specialistNotes.waiting', 'Waiting for you'))}</span>`
      : '';
    const approve = waiting
      ? link('approve', jt('settings.specialistNotes.approve', 'Approve'), jt('settings.specialistNotes.approveAria', 'Approve note: {text}', { text }), data)
      : '';
    return '<article class="memory-record" role="listitem">'
      + `<div class="memory-record-main"><p class="memory-text spn-text">${escapeHtml(full)}</p>`
      + `<div class="memory-meta"><span class="memory-meta-item">${escapeHtml(dayText(entry.updated_at))}</span>${waiting}</div></div>`
      + `<div class="memory-record-side">${approve}`
      + link('delete', jt('settings.specialistNotes.delete', 'Delete'), jt('settings.specialistNotes.deleteAria', 'Delete note: {text}', { text }), data, true)
      + '</div></article>';
  }

  function clearButton(space, index) {
    return link('clear', jt('settings.specialistNotes.clearAll', 'Clear all'),
      jt('settings.specialistNotes.clearAllAria', 'Clear all notes of {name}, {where}', { name: space.name, where: space.where }),
      { space: String(index) }, true);
  }

  function moveMarkup(space, index) {
    const targets = targetsFor(space);
    if (!targets.length) return '';
    const label = jt('settings.specialistNotes.belongsTo', 'Belongs to');
    const picked = state.picks.get(space.key);
    return state.ctx.selectField({ id: `spn-target-${index}`, label, ariaLabel: label, dataset: { space: String(index) },
      value: targets.some((row) => row.id === picked) ? picked : targets[0].id,
      options: targets.map((row) => ({ value: row.id, label: targets.some((other) => other !== row && other.name === row.name) ? `${row.name} (${row.id})` : row.name })) })
      + link('move', jt('settings.specialistNotes.move', 'Move'),
        jt('settings.specialistNotes.moveAria', 'Move the notes of {name}', { name: space.name }), { space: String(index) });
  }

  // What the owner has to decide about a whole subgroup, with the actions that answer it.
  function decisionMarkup(space, index) {
    if (!space.gone && !space.changed) return '';
    const text = space.gone
      ? jt('settings.specialistNotes.gone', 'This specialist no longer exists.')
      : jt('settings.specialistNotes.changed', '{name} was edited after it wrote these. Keep them if they still fit.', { name: space.name });
    const actions = space.gone ? clearButton(space, index) + moveMarkup(space, index)
      : link('keep', jt('settings.specialistNotes.keep', 'Keep'),
        jt('settings.specialistNotes.keepAria', 'Keep the notes of {name}', { name: space.name }), { space: String(index) })
        + clearButton(space, index);
    return '<div class="spn-line"><span class="status-dot status-dot--warn" aria-hidden="true"></span>'
      + `<span>${state.ctx.escapeHtml(text)}</span>${actions}</div>`;
  }

  function spaceMarkup(space, index) {
    const { escapeHtml } = state.ctx;
    const decision = decisionMarkup(space, index);
    return `<div class="spn-group" role="group" aria-labelledby="spn-heading-${index}">`
      + `<div class="spn-head"><h5 class="spn-heading" id="spn-heading-${index}">${escapeHtml(space.name)} <span class="spn-where">${escapeHtml(space.where)}</span></h5>`
      + `${decision ? '' : clearButton(space, index)}</div>${decision}`
      + `<div class="memory-record-list" role="list">${space.notes.map(noteMarkup).join('')}</div></div>`;
  }

  function bodyMarkup() {
    const { escapeHtml, actionButton } = state.ctx;
    const line = (text) => `<div class="settings-note">${escapeHtml(text)}</div>`;
    state.spaces = state.status === 'ready' ? spacesOf(state.notes) : [];
    if (state.status === 'unavailable') {
      return line(jt('settings.specialistNotes.unavailable', 'Notes can\'t be read right now.'))
        + `<div class="settings-actions">${actionButton({ id: 'spn-retry', label: jt('settings.specialistNotes.retry', 'Try again'), size: 'sm' })}</div>`;
    }
    if (!state.spaces.length) return line(jt('settings.specialistNotes.empty', 'No notes yet. A specialist writes some only when its settings let it keep notes.'));
    return state.spaces.map(spaceMarkup).join('')
      + (state.truncated ? `<p class="memory-fold-note spn-truncated">${escapeHtml(jt('settings.specialistNotes.truncated', 'Only the newest notes are shown.'))}</p>` : '');
  }

  const controls = (action) => [...state.body.querySelectorAll(action ? `[data-action="spn-${action}"]` : '[data-action], select[data-space]')];
  // Says which control this is, across a repaint that moves rows around.
  const markOf = (element) => JSON.stringify([element.dataset.action || '', element.dataset.noteId || '', state.spaces[element.dataset.space]?.key || '']);

  function paint() {
    if (!state.host || !state.ctx) return;
    const shown = state.status === 'ready' || state.status === 'unavailable';
    state.ctx.group.hidden = !shown;
    const active = state.host.ownerDocument.activeElement;
    const kept = active && state.body.contains(active) ? markOf(active) : null;
    const wrote = slots().paintSlot(state.body, shown ? bodyMarkup() : '');
    if (state.live.textContent !== state.note) state.live.textContent = state.note;
    if (wrote && kept) controls().find((element) => markOf(element) === kept)?.focus();
  }

  async function call(api, method, args) {
    try { return await api[method](args) || { ok: false, code: 'failed' }; } catch (_error) { return { ok: false, code: 'failed' }; }
  }

  function applyNotes(answer) {
    state.status = 'ready';
    state.notes = (Array.isArray(answer.notes) ? answer.notes : []).filter((entry) => entry && entry.namespace && Number.isSafeInteger(entry.id));
    state.truncated = answer.truncated === true;
  }

  async function readProjects(projectsApi) {
    try {
      const listed = await projectsApi.list();
      return Array.isArray(listed?.projects) ? new Map(listed.projects.map((project) => [project.id, String(project.name || project.id)])) : null;
    } catch (_error) { return null; }
  }

  // `keepNote`: the read follows a refused change, whose line stays.
  async function refresh(keepNote = false) {
    const version = ++state.version;
    const { api, projectsApi } = state.ctx;
    const general = await call(api, 'list', { projectId: '' });
    if (version !== state.version) return;
    const answer = general.enabled === false ? { ok: false, code: 'disabled' } : await call(api, 'notes', {});
    if (version !== state.version) return;
    if (answer.ok === true) {
      const lists = new Map([['', general]]);
      // Only a removed specialist needs the others of its project, to say where its notes can go.
      const needed = new Set((answer.notes || []).filter((entry) => entry?.gone && entry.namespace).map((entry) => entry.namespace.project_id));
      needed.delete('');
      const [names] = await Promise.all([
        readProjects(projectsApi),
        ...[...needed].map(async (projectId) => { lists.set(projectId, await call(api, 'list', { projectId })); }),
      ]);
      if (version !== state.version) return;
      Object.assign(state, { names, lists });
      applyNotes(answer);
    } else {
      Object.assign(state, { status: answer.code === 'disabled' ? 'off' : 'unavailable', notes: [], truncated: false });
    }
    if (!keepNote) state.note = '';
    state.fetchedAt = Date.now();
    paint();
  }

  function load() {
    if (state.inFlight) return state.inFlight;
    const run = refresh().finally(() => { if (state.inFlight === run) state.inFlight = null; });
    state.inFlight = run;
    return run;
  }

  // Runs one change. True when the list now shows its answer.
  async function change(args) {
    if (state.busy || !state.ctx) return false;
    state.busy = true;
    state.note = '';
    paint();
    const { epoch } = state;
    const result = await call(state.ctx.api, 'noteAction', args);
    if (epoch !== state.epoch) return false;
    state.busy = false;
    const ok = result.ok === true && Array.isArray(result.notes);
    if (ok) {
      state.version += 1; // newer than any read still on its way
      state.fetchedAt = Date.now();
      applyNotes(result);
    } else if (result.code === 'disabled') {
      state.status = 'off';
    } else {
      state.note = result.code === 'full'
        ? jt('settings.specialistNotes.full', 'Those notes don\'t fit with the ones it already has.')
        : jt('settings.specialistNotes.failed', 'That didn\'t work. Try again.');
      void refresh(true); // what is on screen may be why it was refused
    }
    paint();
    return ok;
  }

  // To the given control, else the group heading; never pulled back from somewhere else on the page.
  function focusOn(element) {
    const doc = state.host.ownerDocument;
    const active = doc.activeElement;
    if (active && active !== doc.body && !state.ctx.group.contains(active)) return;
    (element || doc.getElementById('specialistNotesHeading'))?.focus();
  }

  const deleteButton = (noteId) => controls('delete').find((element) => element.dataset.noteId === noteId);

  async function onDelete({ noteId }) {
    const order = controls('delete').map((element) => element.dataset.noteId);
    const at = order.indexOf(noteId);
    if (!await change({ action: 'delete', id: Number(noteId) })) return;
    // The row that followed, else the nearest one before it.
    focusOn([...order.slice(at + 1), ...order.slice(0, at).reverse()].map(deleteButton).find(Boolean));
  }

  async function onApprove({ noteId }) {
    if (await change({ action: 'approve', id: Number(noteId) })) focusOn(deleteButton(noteId));
  }

  async function onKeep({ space: index }) {
    const { key, namespace } = state.spaces[index];
    if (await change({ action: 'keep', namespace })) focusOn(controls('clear').find((element) => state.spaces[element.dataset.space]?.key === key));
  }

  function askToClear(name) {
    const doc = state.host.ownerDocument;
    const factory = doc.defaultView.rendererIdeConfirmDialog?.createIdeConfirmDialog;
    const overlay = doc.defaultView.inventoryHelpOverlay?.createHelpOverlay;
    if (!state.dialog && factory && overlay) {
      state.dialog = factory({ document: doc, actionButton: state.ctx.actionButton, helpOverlayFactory: overlay, hostId: 'specialistNotesConfirmOverlay' });
    }
    if (!state.dialog) return false; // no dialog: never delete without asking
    return state.dialog.confirm({
      title: jt('settings.specialistNotes.clearTitle', 'Delete all notes of {name}?', { name }),
      message: jt('settings.specialistNotes.clearMessage', 'They can\'t be brought back.'),
      confirmLabel: jt('settings.specialistNotes.clearConfirm', 'Delete all'), variant: 'danger',
    });
  }

  async function onClear({ space: index }) {
    const { name, namespace } = state.spaces[index];
    if (await askToClear(name) && await change({ action: 'clear', namespace })) focusOn();
  }

  async function onMove({ space: index }) {
    const space = state.spaces[index];
    const select = controls().find((element) => element.tagName === 'SELECT' && element.dataset.space === index);
    const picked = targetsFor(space).find((row) => row.id === select?.value);
    if (!picked) return;
    const { origin, project_id: projectId, scope } = space.namespace;
    const target = { origin, specialist_id: picked.id, project_id: projectId, scope };
    if (await change({ action: 'relink', namespace: space.namespace, target })) focusOn();
  }

  async function onRetry() {
    await load();
    if (state.status === 'ready') focusOn();
  }

  const ACTIONS = { 'spn-delete': onDelete, 'spn-approve': onApprove, 'spn-keep': onKeep, 'spn-clear': onClear, 'spn-move': onMove, 'spn-retry': onRetry };

  // The painted part and the line for refusals are separate, so the live region outlasts every repaint.
  function bind(host) {
    const doc = host.ownerDocument;
    state.host = host;
    state.body = doc.createElement('div');
    state.live = doc.createElement('div');
    state.live.className = 'settings-note spn-live';
    state.live.setAttribute('aria-live', 'polite');
    host.replaceChildren(state.body, state.live);
    host.addEventListener('click', (event) => {
      const button = event.target?.closest?.('[data-action]');
      if (!button || !host.contains(button) || !state.ctx) return;
      if (Object.hasOwn(ACTIONS, button.dataset.action)) void ACTIONS[button.dataset.action](button.dataset);
    });
    host.addEventListener('change', (event) => {
      const space = state.spaces[event.target?.dataset?.space];
      if (space) state.picks.set(space.key, event.target.value);
    });
    // Notes are written while the owner is elsewhere, so coming back to the window reads them again.
    doc.defaultView.addEventListener('focus', () => {
      if (state.host === host && state.active && state.ctx.group.parentElement?.offsetParent !== null) void load();
    });
  }

  function resolve(options, name, globalName) {
    if (typeof options[name] === 'function') return options[name];
    const candidate = globalThis.inventory?.[name] || globalThis[globalName];
    return typeof candidate === 'function' ? candidate : null;
  }

  // `active: false` (Memory is not the section on screen) neither paints nor fetches. Returns a promise that settles
  // after the fetch, or null when nothing was started.
  function renderSpecialistNotes(options) {
    state.active = Boolean(options) && options.active !== false;
    if (!state.active || typeof options.api?.notes !== 'function') return null;
    const doc = options.document || globalThis.document;
    const group = doc?.getElementById('specialistNotesGroup');
    const host = doc?.getElementById('specialistNotesHost');
    const actionButton = resolve(options, 'actionButton', 'inventoryActionButton');
    const selectField = resolve(options, 'selectField', 'inventorySelectField');
    if (!group || !host || !actionButton || !selectField) return null;
    if (state.host !== host) bind(host);
    state.ctx = {
      group, api: options.api, projectsApi: options.projectsApi, actionButton, selectField,
      escapeHtml: typeof options.escapeHtml === 'function' ? options.escapeHtml : defaultEscapeHtml,
    };
    paint();
    if (!state.inFlight && state.fetchedAt && Date.now() - state.fetchedAt < CACHE_MS) return Promise.resolve();
    return load();
  }

  return { renderSpecialistNotes, resetSpecialistNotesCache };
});
