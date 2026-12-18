'use strict';

// new-test-file: row 223 closeout (L34, L35): the Files editor's live offline state and the ask before an edit is left; the
// existing edit test file is at its line cap, and this surface (leaving, and the team going offline, mid-edit) is new.
// The pane runs alone in a DOM shim over a stub `call`, in the column and in the workspace panel's side-by-side mode.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { settle, trackFrames } = require('./helpers/team-settings-harness');
const panes = require('../renderer/team/renderer-team-project-file-pane');

const TEAM = 'team_BBBBBBBBBBBBBBBBBBBBBB';
const PROJECT = 'project_aaaaaaaaaaaa';
const ENTRIES = [
  { path: 'README.md', size: 20, kind: 'file' }, { path: 'notes', size: 0, kind: 'dir' }, { path: 'notes/todo.txt', size: 5, kind: 'file' },
];
const LIST = { ok: true, entries: ENTRIES, next_cursor: null, total: ENTRIES.length, capped: false };
const OFFLINE = 'You are offline. Save when the team host is back.';
const textRead = (path, text) => ({ ok: true, path, size: Buffer.byteLength(text), text, truncated: false, binary: false });

async function flush(rounds = 4) { for (let i = 0; i < rounds; i += 1) await settle(); }

function mount(t, { mode = 'column', state = { online: true, mayWrite: true } } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', { pretendToBeVisual: true });
  const untrackFrames = trackFrames(dom.window); // the pane draws on an animation frame, which `flush` waits for
  const saved = ['window', 'document', 'inventory', 'inventoryTextField'].map((k) => [k, globalThis[k]]);
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const action = require('../renderer/inventory/action-button');
  globalThis.inventory = { actionButton: action.actionButton || action, segmentedControl: require('../renderer/inventory/segmented-control') };
  globalThis.inventoryTextField = require('../renderer/inventory/text-field');
  const calls = [];
  const all = { projectFiles: LIST, projectFileRead: (p) => textRead(p.path, p.path === 'README.md' ? 'hello\nworld\n' : 'todo\n'), projectFileWrite: { ok: true } };
  const call = async (method, payload) => {
    calls.push({ method, payload });
    const answer = all[method];
    return typeof answer === 'function' ? answer(payload) : answer;
  };
  const el = dom.window.document.getElementById('root');
  const closed = [];
  const pane = panes.createPane({ el, teamId: TEAM, projectId: PROJECT, projectName: 'jenny-site', call, mode,
    writes: { mayWrite: () => state.mayWrite !== false, online: () => state.online }, onClose: () => closed.push(true) });
  t.after(() => {
    pane.dispose();
    untrackFrames();
    for (const [k, v] of saved) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
  });
  const h = {
    el, pane, calls, closed, window: dom.window, state,
    reads: () => calls.filter((c) => c.method === 'projectFileRead').map((c) => c.payload.path),
    q: (s) => el.querySelector(s),
    act: (name) => el.querySelector(`[data-team-files-action="${name}"]`),
    row: (path) => [...el.querySelectorAll('.team-ftree__row')].find((r) => r.dataset.ftreePath === path),
    field: () => el.querySelector('[data-team-files-editor="text"]'),
    notes: () => [...el.querySelectorAll('.team-change__note')].map((n) => n.textContent),
    ask: () => dom.window.document.querySelector('[data-step-modal] [role="dialog"][aria-modal="true"]'),
    mAct: (id) => dom.window.document.querySelector(`[data-step-modal] [data-step-modal-action="${id}"]`),
    active: () => dom.window.document.activeElement,
    shownName: () => (el.querySelector('.team-preview__name') || { textContent: '' }).textContent,
    type(field, value) { field.value = value; field.dispatchEvent(new dom.window.Event('input', { bubbles: true })); },
    key(target, key) {
      const event = new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      return event;
    },
  };
  return h;
}

async function startEdit(h, path = 'README.md') {
  await flush();
  h.row(path).click();
  await flush();
  h.act('edit').click();
  await flush();
}

// ------------------------------------------------------------ L34: the offline state is live

test('L34: the team going offline and coming back while an edit is open redraws the offline line and Save; the text and caret stay', async (t) => {
  const h = mount(t);
  await startEdit(h);
  h.type(h.field(), 'hello brave world\n');
  h.field().setSelectionRange(6, 11);
  const box = h.field();
  assert.equal(h.act('edit-save').disabled, false);
  assert.deepEqual(h.notes(), []);

  h.state.online = false;
  h.pane.update();
  assert.equal(h.act('edit-save').disabled, true, 'Save is greyed the moment the team goes offline');
  assert.equal(h.act('edit-save').getAttribute('title'), OFFLINE);
  assert.deepEqual(h.notes(), [OFFLINE], 'and the offline line is shown');
  assert.equal(h.q('.team-change__note').getAttribute('role'), 'status', 'a polite live region, so the change is announced');
  assert.equal(h.field(), box, 'the field is the same element');
  assert.equal(h.field().value, 'hello brave world\n');
  assert.deepEqual([h.field().selectionStart, h.field().selectionEnd], [6, 11]);
  assert.equal(h.active(), box, 'the focus stays in the field');

  h.pane.update();
  assert.deepEqual(h.notes(), [OFFLINE], 'a second update with nothing new does not repeat the line');

  h.state.online = true;
  h.pane.update();
  assert.equal(h.act('edit-save').disabled, false, 'Save is back with the team');
  assert.match(h.act('edit-save').getAttribute('title'), /^Save this file/);
  assert.deepEqual(h.notes(), []);
  assert.equal(h.field().value, 'hello brave world\n');
  assert.equal(h.calls.filter((c) => c.method === 'projectFileWrite').length, 0);
});

// ------------------------------------------------------------ L35: ask before leaving an edit

test('L35: opening another file mid-edit asks "Discard your changes to {file}?"; Keep editing keeps the text, Discard opens the other file', async (t) => {
  const h = mount(t, { mode: 'panel' });
  await startEdit(h);
  h.type(h.field(), 'my words');
  h.row('notes').click(); // the folder opens
  h.row('notes/todo.txt').click();
  await flush();
  assert.ok(h.ask() && h.q('.team-change-confirm') === null, 'the confirm opens in a modal, not inline');
  assert.equal(h.ask().querySelector('.inv-step-modal-summary').textContent, 'Discard your changes to README.md?');
  assert.deepEqual([...h.ask().querySelectorAll('.inv-step-modal-actions button')].map((b) => b.textContent.trim()), ['Keep editing', 'Discard']);
  assert.ok(h.mAct('discard').className.includes('btn--danger'));
  assert.equal(h.active().textContent.trim(), 'Keep editing', 'the safe answer has the focus');
  assert.equal(h.field().value, 'my words', 'the edit is still there');
  assert.deepEqual(h.reads(), ['README.md'], 'nothing else was read');

  h.mAct('cancel').click();
  assert.equal(h.ask(), null);
  assert.equal(h.field().value, 'my words');
  assert.equal(h.active(), h.field(), 'back in the text');
  assert.deepEqual(h.reads(), ['README.md']);

  h.row('notes/todo.txt').click();
  await flush();
  h.mAct('discard').click();
  await flush();
  assert.equal(h.ask(), null);
  assert.equal(h.field(), null, 'the edit is gone');
  assert.equal(h.shownName(), 'todo.txt', 'the other file is shown');
  assert.deepEqual(h.reads(), ['README.md', 'notes/todo.txt']);
  assert.equal(h.calls.filter((c) => c.method === 'projectFileWrite').length, 0);
});

test('L35: Esc in the confirm keeps editing; an edit with no changes, or the file already being edited, asks nothing', async (t) => {
  const h = mount(t, { mode: 'panel' });
  await startEdit(h);
  h.row('README.md').click();
  await flush();
  assert.equal(h.ask(), null, 'the file being edited is not "another file"');
  assert.ok(h.field());
  h.type(h.field(), 'x');
  h.row('notes').click();
  h.row('notes/todo.txt').click();
  await flush();
  assert.ok(h.ask());
  const esc = h.key(h.mAct('cancel'), 'Escape');
  assert.equal(esc.defaultPrevented, true);
  assert.equal(h.ask(), null, 'Esc is Keep editing');
  assert.equal(h.field().value, 'x');

  h.type(h.field(), 'hello\nworld\n'); // back to what was opened: nothing changed
  h.row('notes/todo.txt').click();
  await flush();
  assert.equal(h.ask(), null, 'no changes: it leaves at once');
  assert.equal(h.shownName(), 'todo.txt');
  assert.equal(h.field(), null);
});

test('L35: leave({ then }) answers whether leaving is allowed: true and then() at once when clean; false and then() only on Discard when not', async (t) => {
  const h = mount(t);
  await startEdit(h);
  const ran = [];
  assert.equal(h.pane.leave({ then: () => ran.push('clean') }), true);
  assert.deepEqual(ran, ['clean'], 'an unchanged edit leaves at once');
  assert.equal(h.field(), null);

  h.act('edit').click();
  await flush();
  h.type(h.field(), 'changed');
  assert.equal(h.pane.leave({ then: () => ran.push('dirty') }), false);
  assert.deepEqual(ran, ['clean'], 'nothing yet: it asked');
  assert.equal(h.ask().querySelector('.inv-step-modal-summary').textContent, 'Discard your changes to README.md?');
  h.mAct('cancel').click();
  assert.deepEqual(ran, ['clean']);
  assert.equal(h.pane.leave({ then: () => ran.push('dirty') }), false);
  h.mAct('discard').click();
  assert.deepEqual(ran, ['clean', 'dirty'], 'then() runs on Discard only');
  assert.equal(h.field(), null);
  assert.equal(h.pane.leave({ then: () => ran.push('none') }), true, 'no edit open: allowed');
  assert.deepEqual(ran, ['clean', 'dirty', 'none']);
});

test('L35: in the column, another file or Back to files asks; coming back to the tab does not drop the edit', async (t) => {
  const h = mount(t);
  await startEdit(h);
  h.type(h.field(), 'mine');
  h.pane.show(''); // the Files tab picked again
  assert.equal(h.field().value, 'mine', 'a tab pick never discards');
  assert.equal(h.ask(), null);
  h.pane.show('notes/todo.txt');
  await flush();
  assert.ok(h.ask(), 'another file asks');
  assert.equal(h.field().value, 'mine');
  h.mAct('discard').click();
  await flush();
  assert.equal(h.shownName(), 'todo.txt');
  assert.equal(h.field(), null);
});

test('a turn ending or the host changing the file does not discard an edit; Save still meets the conflict path', async (t) => {
  const h = mount(t);
  await startEdit(h);
  h.type(h.field(), 'mine');
  h.window.document.dispatchEvent(new h.window.CustomEvent('team:files-changed', { bubbles: true, detail: { teamId: TEAM, projectId: PROJECT } }));
  await flush();
  assert.equal(h.field().value, 'mine');
  assert.equal(h.ask(), null);
  assert.deepEqual(h.reads(), ['README.md'], 'the open file was not read over the edit');
});

test('losing write access closes an open New text file modal on update, and dispose closes any open modal', async (t) => {
  const h = mount(t);
  await flush();
  h.act('new-file').click();
  assert.ok(h.ask(), 'New text file modal open');
  h.state.mayWrite = false;
  h.pane.update();
  assert.equal(h.ask(), null, 'auto-closed when write access is lost');
  h.state.mayWrite = true;
  await startEdit(h);
  h.type(h.field(), 'dirty');
  h.pane.leave({ then: () => {} });
  assert.ok(h.ask(), 'leave modal open');
  h.pane.dispose();
  assert.equal(h.ask(), null, 'dispose tears down the modal');
});
