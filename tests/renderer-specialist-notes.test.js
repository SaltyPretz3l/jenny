'use strict';

// new-test-file: Settings > Memory > Specialist notes (row 257 Wave 5) is a new renderer module over its own IPC methods.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const specialistNotes = require('../renderer/features/renderer-specialist-notes');
const actionButton = require('../renderer/inventory/action-button');
const selectField = require('../renderer/inventory/select-field');
const helpOverlay = require('../renderer/inventory/help-overlay');
const confirmDialog = require('../renderer/features/renderer-ide-confirm-dialog');
const { escapeHtml } = require('../shared/string-utils');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 8; i += 1) await flush(); };
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

const PROJECTS = [{ id: 'p1', name: 'Tax tools' }, { id: 'p2', name: 'Garden' }];
const space = (over = {}) => ({ origin: 'project', specialist_id: 'reviewer', project_id: 'p1', scope: 'project', ...over });
const note = (id, over = {}) => ({
  id, text: `Note ${id}`, status: 'active', updated_at: '2026-12-10T12:00:00Z', namespace: space(), name: 'Reviewer', gone: false, changed: false, ...over,
});
const answer = (notes, over = {}) => ({ ok: true, truncated: false, notes, ...over });
const listRow = (id, over = {}) => ({ id, ref: `project.${id}`, status: 'ready', name: id, ...over });
const listing = ({ project = [], personal = [], builtin = [], enabled = true } = {}) => ({
  ok: true, enabled, project: { state: 'ok', rows: project }, personal: { state: 'ok', rows: personal }, builtin: { state: 'ok', rows: builtin },
});

// `answers` maps a method to a value or function(args). By default `noteAction` edits the notes and answers with them.
function fakeApi(answers = {}) {
  const calls = [];
  const api = { calls, data: (answers.data || []).slice() };
  const effect = ({ action, id }) => {
    if (action === 'delete') api.data = api.data.filter((entry) => entry.id !== id);
    if (action === 'approve') api.data = api.data.map((entry) => (entry.id === id ? { ...entry, status: 'active' } : entry));
    return { ...answer(api.data.slice()), changed: 1 };
  };
  const defaults = { list: () => listing(), notes: () => answer(api.data.slice()), noteAction: effect };
  for (const name of Object.keys(defaults)) {
    api[name] = async (args) => {
      calls.push([name, args]);
      const own = answers[name];
      if (own === undefined) return defaults[name](args);
      return typeof own === 'function' ? own(args, api) : own;
    };
  }
  api.of = (name) => calls.filter((call) => call[0] === name).map((call) => call[1]);
  return api;
}

function mount(t, answers = {}) {
  specialistNotes.resetSpecialistNotesCache?.();
  const dom = new JSDOM('<section><div id="specialistNotesGroup" hidden><h4 id="specialistNotesHeading" tabindex="-1">Specialist notes</h4>'
    + '<div id="specialistNotesHost"></div></div></section>');
  const doc = dom.window.document;
  // jsdom lays nothing out: the card says whether the page is on screen.
  const screen = { shown: true };
  Object.defineProperty(doc.querySelector('section'), 'offsetParent', { get: () => (screen.shown ? doc.body : null) });
  dom.window.rendererIdeConfirmDialog = confirmDialog;
  dom.window.inventoryHelpOverlay = helpOverlay;
  t.after(() => specialistNotes.resetSpecialistNotesCache?.());
  const api = fakeApi(answers);
  const projectsApi = { list: async () => ({ projects: answers.projects || PROJECTS }) };
  const start = (extra = {}) => specialistNotes.renderSpecialistNotes({
    card: null, active: true, api, projectsApi, activeProjectId: '', escapeHtml, actionButton, selectField, document: doc, ...extra,
  });
  const render = async (extra) => { await start(extra); await settle(); };
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const group = doc.getElementById('specialistNotesGroup');
  const host = doc.getElementById('specialistNotesHost');
  const groups = () => all('.spn-group');
  const heading = (element) => element.querySelector('.spn-heading').textContent;
  const texts = (element) => [...element.querySelectorAll('.memory-text')].map((entry) => entry.textContent);
  const click = async (element) => { element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); await settle(); };
  const button = (action, within = host) => within.querySelector(`[data-action="spn-${action}"]`);
  const noteButton = (action, id) => all(`[data-action="spn-${action}"]`).find((element) => element.dataset.noteId === String(id));
  const dialogButton = (action) => doc.querySelector(`[data-ide-confirm-action="${action}"]`);
  const focusWindow = async () => { dom.window.dispatchEvent(new dom.window.Event('focus')); await settle(); };
  return { dom, doc, screen, focusWindow, api, group, host, start, render, all, groups, heading, texts, click, button, noteButton, dialogButton };
}

test('two reviewer specialists of two projects stay two subgroups, ordered by project name', async (t) => {
  const h = mount(t, { data: [
    note(1), note(2, { namespace: space({ project_id: 'p2' }) }), note(3),
    note(4, { namespace: space({ origin: 'personal', scope: 'user', project_id: '' }), name: 'Archivist' }),
    note(5, { namespace: space({ project_id: 'gone', scope: 'local' }), name: 'Zed' }),
  ] });
  await h.render();
  assert.equal(h.group.hidden, false);
  assert.deepEqual(h.groups().map(h.heading), [
    'Archivist every project', 'Reviewer Garden', 'Reviewer Tax tools', 'Zed a project that is no longer here · this PC\'s models only',
  ]);
  assert.deepEqual(h.groups().map(h.texts), [['Note 4'], ['Note 2'], ['Note 1', 'Note 3'], ['Note 5']]);
  assert.equal(h.host.querySelector('.memory-meta-item').textContent, 'Dec 10');
});

test('Clear all asks first: "Cancel" sends nothing, "Delete all" sends the namespace unchanged', async (t) => {
  const h = mount(t, { data: [note(1)] });
  await h.render();
  await h.click(h.button('clear'));
  assert.equal(h.doc.querySelector('.inv-help-overlay-title').textContent, 'Delete all notes of Reviewer?');
  assert.equal(h.doc.querySelector('.ide-confirm-message').textContent, 'They can\'t be brought back.');
  assert.match(h.dialogButton('confirm').className, /btn--danger/);
  assert.equal(h.api.of('noteAction').length, 0);
  await h.click(h.dialogButton('cancel'));
  assert.equal(h.api.of('noteAction').length, 0);
  await h.click(h.button('clear'));
  assert.equal(h.dialogButton('confirm').textContent, 'Delete all');
  await h.click(h.dialogButton('confirm'));
  assert.deepEqual(h.api.of('noteAction'), [{ action: 'clear', namespace: space() }]);
});

test('waiting notes come first, their subgroup first, and Approve sends the id', async (t) => {
  const h = mount(t, { data: [
    note(1, { name: 'Alpha', namespace: space({ specialist_id: 'alpha' }) }),
    note(2), note(3, { status: 'pending' }),
  ] });
  await h.render();
  assert.deepEqual(h.groups().map(h.texts), [['Note 3', 'Note 2'], ['Note 1']]);
  assert.equal(h.host.querySelectorAll('.spn-status').length, 1);
  assert.equal(h.host.querySelector('.spn-status').textContent, 'Waiting for you');
  assert.equal(h.noteButton('approve', 2), undefined);
  assert.equal(h.noteButton('approve', 3).getAttribute('aria-label'), 'Approve note: Note 3');
  h.noteButton('approve', 3).focus();
  await h.click(h.noteButton('approve', 3));
  assert.deepEqual(h.api.of('noteAction'), [{ action: 'approve', id: 3 }]);
  assert.equal(h.host.querySelectorAll('.spn-status').length, 0);
  assert.equal(h.doc.activeElement, h.noteButton('delete', 3));
});

test('a changed specialist offers Keep and one Clear all, and Keep sends the namespace unchanged', async (t) => {
  const h = mount(t, { data: [note(1, { changed: true }), note(2)] });
  await h.render();
  assert.equal(h.host.querySelector('.spn-line').textContent.startsWith('Reviewer was edited after it wrote these. Keep them if they still fit.'), true);
  assert.equal(h.host.querySelectorAll('[data-action="spn-clear"]').length, 1);
  await h.click(h.button('keep'));
  assert.deepEqual(h.api.of('noteAction'), [{ action: 'keep', namespace: space() }]);
});

test('a specialist that is gone offers only readable targets of its project and origin, and Move sends that target', async (t) => {
  const ghost = space({ specialist_id: 'ghost' });
  const h = mount(t, {
    data: [note(1, { namespace: ghost, name: 'ghost', gone: true, changed: false }), note(2, { namespace: { ...ghost, specialist_id: 'ghost2' }, name: 'ghost2', gone: true })],
    list: ({ projectId }) => (projectId === 'p1' ? listing({
      project: [listRow('auditor', { name: 'Auditor' }), listRow('broken', { status: 'unusable', name: '' }), listRow('explore', { status: 'reserved' }),
        listRow('checker', { status: 'new', name: 'Checker' })],
      personal: [listRow('mine')], builtin: [listRow('plan')],
    }) : listing()),
  });
  await h.render();
  const [first] = h.groups();
  assert.equal(first.querySelector('.spn-line').textContent.startsWith('This specialist no longer exists.'), true);
  assert.equal(h.button('keep'), null);
  const select = first.querySelector('select');
  assert.equal(select.getAttribute('aria-label'), 'Belongs to');
  assert.deepEqual([...select.options].map((option) => [option.value, option.textContent]), [['auditor', 'Auditor'], ['checker', 'Checker']]);
  assert.deepEqual(h.api.of('list'), [{ projectId: '' }, { projectId: 'p1' }], 'one list per project that needs it');
  select.value = 'checker';
  select.dispatchEvent(new h.dom.window.Event('change', { bubbles: true }));
  await h.click(h.button('move', first));
  assert.deepEqual(h.api.of('noteAction'), [{ action: 'relink', namespace: ghost, target: space({ specialist_id: 'checker' }) }]);
});

test('a gone specialist with nothing to move to shows only Clear all', async (t) => {
  const h = mount(t, {
    data: [note(1, { namespace: space({ origin: 'personal', scope: 'user', project_id: '' }), gone: true })],
    list: listing({ project: [listRow('auditor')] }),
  });
  await h.render();
  assert.equal(h.host.querySelector('select'), null);
  assert.equal(h.button('move'), null);
  assert.equal(h.host.querySelectorAll('[data-action="spn-clear"]').length, 1);
  assert.equal(h.api.of('list').length, 1, 'the list for no project is reused');
});

test('note text and names with HTML create no element and keep their line breaks', async (t) => {
  const text = 'line one\n<img src=x onerror=alert(1)> "quoted" </p><b>bold</b>';
  const h = mount(t, { data: [note(1, { text, name: '<i>Sly</i>', changed: true })] });
  await h.render();
  assert.equal(h.host.querySelectorAll('img, b, i').length, 0);
  assert.equal(h.host.querySelector('.memory-text').textContent, text);
  assert.equal(h.host.querySelector('.memory-text').classList.contains('spn-text'), true);
  assert.equal(h.heading(h.groups()[0]), '<i>Sly</i> Tax tools');
  await h.click(h.button('clear'));
  assert.equal(h.doc.querySelectorAll('.inv-help-overlay-title i').length, 0);
  await h.click(h.dialogButton('cancel'));
});

test('the group is hidden while the feature is off and says so when there is nothing or notes cannot be read', async (t) => {
  const off = mount(t, { list: listing({ enabled: false }) });
  await off.render();
  assert.equal(off.group.hidden, true);
  assert.equal(off.api.of('notes').length, 0);

  const refused = mount(t, { notes: { ok: false, code: 'disabled' } });
  await refused.render();
  assert.equal(refused.group.hidden, true);

  const empty = mount(t);
  await empty.render();
  assert.equal(empty.group.hidden, false);
  assert.equal(empty.host.textContent, 'No notes yet. A specialist writes some only when its settings let it keep notes.');

  let ready = false;
  const starting = mount(t, { notes: () => (ready ? answer([note(1)]) : { ok: false, code: 'unavailable' }) });
  await starting.render();
  assert.equal(starting.group.hidden, false);
  assert.equal(starting.host.querySelector('.settings-note').textContent, 'Notes can\'t be read right now.');
  ready = true;
  assert.equal(starting.button('retry').textContent, 'Try again');
  await starting.click(starting.button('retry'));
  assert.deepEqual(starting.texts(starting.host), ['Note 1']);
});

test('an inactive page fetches nothing, a fresh answer is reused and window focus reads again', async (t) => {
  const h = mount(t, { data: [note(1)] });
  assert.equal(h.start({ active: false }), null);
  assert.equal(h.api.calls.length, 0);
  await h.render();
  await h.render();
  assert.equal(h.api.of('notes').length, 1, 'cached');
  h.api.data.push(note(2));
  h.screen.shown = false;
  await h.focusWindow();
  assert.equal(h.api.of('notes').length, 1, 'not while the page is off screen');
  h.screen.shown = true;
  await h.focusWindow();
  assert.equal(h.api.of('notes').length, 2);
  assert.deepEqual(h.texts(h.host), ['Note 1', 'Note 2']);
});

test('an answer that arrives after a newer one is dropped', async (t) => {
  const slow = deferred();
  let count = 0;
  const h = mount(t, { data: [note(1), note(2)], notes: (_args, api) => { count += 1; return count === 1 ? answer(api.data.slice()) : slow.promise; } });
  await h.render();
  const stale = answer(h.api.data.slice());
  await h.focusWindow();
  assert.equal(count, 2, 'a read is on its way');
  await h.click(h.noteButton('delete', 1));
  assert.deepEqual(h.texts(h.host), ['Note 2']);
  slow.resolve(stale);
  await settle();
  assert.deepEqual(h.texts(h.host), ['Note 2']);
});

test('after a delete the focus goes to the next row, then to the group heading', async (t) => {
  const h = mount(t, { data: [note(1), note(2), note(3)] });
  await h.render();
  h.noteButton('delete', 2).focus();
  await h.click(h.noteButton('delete', 2));
  assert.deepEqual(h.api.of('noteAction'), [{ action: 'delete', id: 2 }]);
  assert.equal(h.doc.activeElement, h.noteButton('delete', 3));
  await h.click(h.noteButton('delete', 3));
  assert.equal(h.doc.activeElement, h.noteButton('delete', 1));
  await h.click(h.noteButton('delete', 1));
  assert.equal(h.doc.activeElement, h.doc.getElementById('specialistNotesHeading'));
  assert.equal(h.host.textContent, 'No notes yet. A specialist writes some only when its settings let it keep notes.');
});

test('a refusal says one line in the live area and keeps the notes; the newest-only line comes last', async (t) => {
  let code = 'full';
  const h = mount(t, {
    notes: answer([note(1)], { truncated: true }),
    noteAction: () => { if (code === 'throw') throw new Error('gone'); return { ok: false, code }; },
  });
  await h.render();
  const live = h.host.querySelector('[aria-live="polite"]');
  assert.equal(live.textContent, '');
  assert.equal(h.host.querySelector('.spn-truncated').textContent, 'Only the newest notes are shown.');
  await h.click(h.noteButton('delete', 1));
  assert.equal(live.textContent, 'Those notes don\'t fit with the ones it already has.');
  code = 'throw';
  await h.click(h.noteButton('delete', 1));
  assert.equal(live.textContent, 'That didn\'t work. Try again.');
  assert.deepEqual(h.texts(h.host), ['Note 1']);
});

test('two that would read the same say where each comes from, and a refused change reads the notes again', async (t) => {
  const personal = space({ origin: 'personal' });
  let refuse = false;
  const page = mount(t, { data: [note(1), note(2, { namespace: personal })],
    noteAction: () => { refuse = true; return { ok: false, code: 'unavailable' }; },
    notes: () => answer(refuse ? [note(1)] : [note(1), note(2, { namespace: personal })]) });
  await page.render();
  assert.deepEqual(page.groups().map((group) => group.querySelector('.spn-where').textContent), ['personal specialist · Tax tools', 'project specialist · Tax tools']);
  await page.click(page.all('[data-action="spn-delete"]')[0]);
  assert.equal(page.groups().length, 1);
  assert.equal(page.group.querySelector('[aria-live]').textContent, 'That didn\'t work. Try again.');
});
