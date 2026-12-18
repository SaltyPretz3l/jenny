'use strict';

// new-test-file: row 223 Phase 6 Changes tab, a new surface
//
// The Changes tab of a team Project Chat's side column (renderer-team-project-changes.js): the by-line words, the reasons
// Revert is greyed, the list (scopes, paging, states), one change opened inside the tab (D1 A) with its diff, Revert
// through the app's confirm dialog (D2 B, D3 A), the host's push, and the token that drops a stale answer. The pane is
// mounted alone over a fake call whose every payload must pass main's own check (services/team/ipc-methods.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { P1, S1, OTHER, DOT, MAYA } = require('./helpers/team-project-renderer-host');
const { validatePayload } = require('../services/team/ipc-methods');
const { byLine, revertNote, createChangesPane } = require('../renderer/team/renderer-team-project-changes');

const snap = (n) => 'snap_' + String(n).padStart(26, '0');
const at = (n) => '2026-12-07T15:' + String(n).padStart(2, '0') + ':00.000Z';
const NAMES = { [DOT]: 'Dot', [MAYA]: 'Maya' };
const nameOf = (id) => NAMES[id] || '';
const timeText = (iso) => (iso ? iso.slice(11, 16) : '');
const errorText = (error) => 'E:' + error.reason;
const change = (n, over = {}) => ({ snapshot_id: snap(n), session_id: S1, session_title: 'Palette cleanup', source: 'edit_file', path: 'src/styles/tokens.css', status: 'modified',
  prompter_member_id: MAYA, approver_member_id: DOT, rule: false, at: at(n), reverted: null, lines_added: 6, lines_removed: 0, revert: null, ...over });
const page = (changes, more = false) => ({ ok: true, changes, more, total_bytes: 1024 });
const HUNK = { oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, lines: [' :root {', '+  --accent: #3b82f6;', ' }'] };
const one = (c, over = {}) => ({ ok: true, change: c, diff: { additions: 1, deletions: 0, hunks: [HUNK] }, diff_reason: null, ...over });
const LINE = { me: DOT, nameOf, timeText, scope: 'session', sessionId: S1 };
const flush = async () => { await new Promise((resolve) => setImmediate(resolve)); await new Promise((resolve) => setImmediate(resolve)); };

// ------------------------------------------------------------ the words

test('byLine: what happened, who asked, who allowed (you, a name, a project rule), the time, and a revert tag', () => {
  assert.equal(byLine(change(6), LINE), 'Edited · Maya asked · you allowed · 15:06');
  assert.equal(byLine(change(6, { status: 'created', prompter_member_id: DOT, approver_member_id: MAYA }), LINE), 'Created · you asked · Maya allowed · 15:06');
  assert.equal(byLine(change(7, { approver_member_id: null, rule: true }), LINE), 'Edited · Maya asked · allowed by a project rule · 15:07');
  assert.equal(byLine(change(8, { source: 'synced_writeback', prompter_member_id: null, approver_member_id: null }), LINE), 'Edited · 15:08', 'a part whose member is null is skipped');
  assert.equal(byLine(change(9, { prompter_member_id: 'member_gone', approver_member_id: null }), LINE), 'Edited · a member asked · 15:09', 'a name that is not known reads "a member"');
  // A member's own change: one sentence by the prompter, nothing asked or allowed.
  assert.equal(byLine(change(10, { source: 'revert', session_id: null, session_title: null, approver_member_id: null }), LINE), 'Reverted by Maya · 15:10');
  assert.equal(byLine(change(11, { source: 'inline_edit', session_id: null, session_title: null, prompter_member_id: DOT }), LINE), 'Edited by Dot in Files · 15:11');
  assert.equal(byLine(change(12, { source: 'upload', session_id: null, session_title: null }), LINE), 'Uploaded by Maya · 15:12');
  // Reverted, and the project scope's "In {chat}" for another chat only.
  const done = change(13, { session_id: 'sess_other', session_title: 'Token audit', reverted: { by: MAYA, at: at(14) } });
  assert.equal(byLine(done, { ...LINE, scope: 'project' }), 'Edited · In Token audit · Maya asked · you allowed · 15:13 · reverted by Maya');
  assert.equal(byLine(done, LINE), 'Edited · Maya asked · you allowed · 15:13 · reverted by Maya', 'no chat name in the chat\'s own scope');
  assert.equal(byLine(change(6), { ...LINE, scope: 'project' }), 'Edited · Maya asked · you allowed · 15:06', 'nor for this conversation\'s change');
  assert.equal(byLine(change(6, { session_id: 'sess_other', session_title: null }), { ...LINE, scope: 'project' }), 'Edited · Maya asked · you allowed · 15:06', 'nor without a title');
});

test('revertNote: a reader first, then no dialog, then the verdicts; a newer change is named when the list knows it', () => {
  const base = { nameOf, timeText, mayWrite: true, projectName: 'jenny-site', dialogAvailable: true, me: DOT };
  const note = (c, over = {}) => revertNote(c, { ...base, ...over });
  assert.equal(note(change(6)), '', 'allowed');
  assert.equal(note(change(6, { revert: 'cleared' }), { mayWrite: false }), 'Only writers can revert changes in jenny-site.', 'a reader beats every verdict');
  assert.equal(note(change(6, { revert: 'reverted' }), { dialogAvailable: false }), 'Revert is not available in this window.', 'no dialog beats a verdict');
  assert.equal(note(change(6, { revert: 'reverted', reverted: { by: MAYA, at: at(20) } })), 'Already reverted by Maya at 15:20.');
  assert.equal(note(change(6, { revert: 'not_kept' })), 'No copy was kept: the file was over 32 MB.');
  assert.equal(note(change(6, { revert: 'cleared' })), 'The copy was cleared to make room.');
  assert.equal(note(change(6, { revert: 'pending' })), 'Jenny is waiting for approval to change this file. Answer that first.');
  for (const verdict of ['newer', 'changed']) assert.equal(note(change(6, { revert: verdict })), 'This file changed after this edit. Revert the newer change first.');
  const newer = change(9, { source: 'inline_edit', session_id: null, session_title: null, prompter_member_id: MAYA });
  assert.equal(note(change(6, { revert: 'newer' }), { newer }),
    'tokens.css changed after this edit (Edited by Maya in Files at 15:09). Revert that change first, or ask Jenny to undo this one.');
});

// ------------------------------------------------------------ the pane

// The pane alone in a document, over a fake `call` that checks every payload as main would. `answers`: method -> answer or (payload) => answer.
function mount(t, { answers = {}, mayWrite = true, dialog = 'yes', sessionId = S1 } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="el"></div></body>', { pretendToBeVisual: true });
  const win = dom.window;
  const tops = new WeakMap();
  Object.defineProperty(win.Element.prototype, 'scrollTop', { configurable: true, get() { return tops.get(this) || 0; }, set(v) { tops.set(this, v); } });
  const saved = ['rendererIdeConfirmDialog', 'inventoryHelpOverlay', 'inventoryActionButton'].map((k) => [k, globalThis[k]]);
  const confirms = [];
  const made = [];
  if (dialog) {
    globalThis.rendererIdeConfirmDialog = { createIdeConfirmDialog: (options) => { made.push(options); return { confirm: (payload) => { confirms.push(payload); return Promise.resolve(dialog === 'yes'); } }; } };
    globalThis.inventoryHelpOverlay = { createHelpOverlay: () => ({}) };
    globalThis.inventoryActionButton = require('../renderer/inventory/action-button');
  } else for (const k of ['rendererIdeConfirmDialog', 'inventoryHelpOverlay', 'inventoryActionButton']) delete globalThis[k];
  const calls = [];
  const refused = [];
  const listeners = new Set();
  const state = { unsubscribed: 0, writer: mayWrite };
  const call = (method, payload) => {
    calls.push({ method, payload });
    if (!validatePayload(method, payload).ok) refused.push(method);
    const answer = answers[method];
    return Promise.resolve(typeof answer === 'function' ? answer(payload) : (answer === undefined ? { ok: true } : answer));
  };
  const el = win.document.getElementById('el');
  const pane = createChangesPane({ el, teamId: OTHER, projectId: P1, sessionId, projectName: () => 'jenny-site', call, listen: (fn) => { listeners.add(fn); return () => { state.unsubscribed += 1; listeners.delete(fn); }; },
    mayWrite: () => state.writer, online: () => true, me: () => DOT, nameOf, timeText, errorText, onClose: () => {} });
  t.after(() => {
    pane.dispose();
    for (const [k, v] of saved) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
    assert.deepEqual(refused, [], 'main would refuse these payloads');
  });
  const m = { el, pane, calls, listeners, state, confirms, made, win, tops,
    sent: (method) => calls.filter((c) => c.method === method).map((c) => c.payload),
    rows: () => [...el.querySelectorAll('[data-changes-action="open"]')],
    act: (name) => el.querySelector(`[data-changes-action="${name}"]`),
    text: (selector) => (el.querySelector(selector) || { textContent: null }).textContent,
    active: () => win.document.activeElement,
    push: (event) => { for (const fn of [...listeners]) fn(event); },
    scope: (value) => { const group = el.querySelector('.inv-segmented'); group.dispatchEvent(new win.CustomEvent('inv-segmented-change', { bubbles: true, detail: { id: group.dataset.invSegmented, value } })); },
    key: (name) => { const event = new win.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }); return [pane.key(event), event.defaultPrevented]; } };
  return m;
}
const two = () => page([change(7, { path: 'docs/notes.md', status: 'created', lines_added: 7, lines_removed: null }), change(6)]);
const open = async (m, id) => { m.rows().find((row) => row.dataset.snapshotId === id).click(); await flush(); };

test('the first show reads this chat\'s list with its session; one row per change: name, folder, counts and the by-line', async (t) => {
  const m = mount(t, { answers: { projectChangesList: two() } });
  m.pane.show();
  assert.equal(m.text('.team-preview__state'), 'Loading changes…', 'loading, announced');
  assert.equal(m.el.querySelector('.team-preview__state').getAttribute('role'), 'status');
  await flush();
  assert.deepEqual(m.sent('projectChangesList'), [{ team_id: OTHER, project_id: P1, scope: 'session', session_id: S1 }]);
  assert.equal(m.el.getAttribute('aria-label'), 'Changes in jenny-site');
  assert.equal(m.text('.team-preview__name'), 'Changes');
  assert.equal(m.text('.team-preview__meta'), '2 file changes');
  assert.deepEqual(m.rows().map((r) => [r.querySelector('.team-row__name').textContent, r.querySelector('.team-row__meta').textContent, r.querySelector('.team-change__stat').textContent, r.querySelector('.team-change__by').textContent]), [
    ['notes.md', 'docs', '+7', 'Created · Maya asked · you allowed · 15:07'],
    ['tokens.css', 'src/styles', '+6−0', 'Edited · Maya asked · you allowed · 15:06']]);
  assert.equal(m.el.querySelector('.team-changes').getAttribute('role'), 'list');
  assert.equal(m.el.querySelectorAll('.team-changes > [role="listitem"] > button').length, 2, 'each row is a button inside a list item');
  assert.equal(m.text('.team-change__keep'), 'The host keeps a copy of each file before it changes, up to 512 MB for this project; the oldest go first.');
  const seg = m.el.querySelector('.inv-segmented');
  assert.deepEqual([seg.classList.contains('inv-segmented--compact'), seg.getAttribute('aria-label'), [...seg.querySelectorAll('[role="radio"]')].map((r) => [r.dataset.value, r.textContent, r.getAttribute('aria-checked')])],
    [true, 'Show changes from', [['session', 'This chat', 'true'], ['project', 'Project', 'false']]]);
});

test('a row without counts has no stat, a lone change counts "1 file change", and a row with no folder shows the project', async (t) => {
  const m = mount(t, { answers: { projectChangesList: page([change(6, { path: 'JENNY.md', lines_added: null, lines_removed: null })]) } });
  m.pane.show();
  await flush();
  assert.equal(m.text('.team-preview__meta'), '1 file change');
  assert.deepEqual([m.rows()[0].querySelector('.team-change__stat'), m.rows()[0].querySelector('.team-row__meta').textContent], [null, 'jenny-site']);
});

test('the segmented control switches to the project: a new read without a session, rows name the other chat', async (t) => {
  const m = mount(t, { answers: { projectChangesList: (p) => (p.scope === 'project' ? page([change(8, { session_id: 'sess_other', session_title: 'Token audit' }), change(6)]) : page([change(6)])) } });
  m.pane.show();
  await flush();
  m.scope('project');
  await flush();
  assert.deepEqual(m.sent('projectChangesList')[1], { team_id: OTHER, project_id: P1, scope: 'project' });
  assert.deepEqual(m.rows().map((r) => r.querySelector('.team-change__by').textContent), ['Edited · In Token audit · Maya asked · you allowed · 15:08', 'Edited · Maya asked · you allowed · 15:06']);
  assert.equal(m.el.querySelector('[data-value="project"]').getAttribute('aria-checked'), 'true');
  m.pane.show();
  await flush();
  assert.equal(m.sent('projectChangesList')[2].scope, 'project', 'show() with no argument keeps the scope last used');
});

test('empty lists say so per scope; a failed read shows the sentence and Try again reads again', async (t) => {
  let n = 0;
  const m = mount(t, { answers: { projectChangesList: (p) => { n += 1; return n === 1 ? { ok: false, error: { reason: 'team_not_found' } } : page([]); } } });
  m.pane.show();
  await flush();
  assert.match(m.text('.team-preview__state'), /^E:team_not_found/);
  m.act('retry').click();
  await flush();
  assert.equal(m.sent('projectChangesList').length, 2);
  assert.equal(m.el.querySelector('.team-preview__state b').textContent, 'No files changed in this chat yet');
  assert.match(m.text('.team-preview__state'), /When Jenny or a teammate changes a project file, it shows here with a way to put it back\.$/);
  m.scope('project');
  await flush();
  assert.equal(m.el.querySelector('.team-preview__state b').textContent, 'No files changed in this project yet');
  assert.equal(m.el.querySelector('.team-change__keep'), null, 'the keep line is for a list');
});

test('Show older changes reads the next page from the last row, appends it and goes once there is no more', async (t) => {
  const first = page([change(9), change(8)], true);
  const m = mount(t, { answers: { projectChangesList: (p) => (p.before ? page([change(7), change(8)]) : first) } });
  m.pane.show();
  await flush();
  m.act('more').click();
  await flush();
  assert.deepEqual(m.sent('projectChangesList')[1], { team_id: OTHER, project_id: P1, scope: 'session', session_id: S1, before: snap(8) });
  assert.deepEqual(m.rows().map((r) => r.dataset.snapshotId), [snap(9), snap(8), snap(7)], 'appended, a repeated id once');
  assert.equal(m.act('more'), null, 'the last page: no more');
});

test('opening a change replaces the list: head, by-line with its chat, the diff in the chat\'s look; Back keeps the list, its scroll and the focus', async (t) => {
  const c = change(6, { session_title: 'Token audit' });
  const m = mount(t, { answers: { projectChangesList: (p) => (p.snapshot_id ? one(c) : two()) } });
  m.pane.show();
  await flush();
  m.el.querySelector('.team-preview__body').scrollTop = 120;
  await open(m, snap(6));
  assert.deepEqual(m.sent('projectChangesList')[1], { team_id: OTHER, project_id: P1, scope: 'project', snapshot_id: snap(6) });
  assert.deepEqual([m.rows().length, m.act('back').textContent.trim(), m.text('.team-preview__name'), m.text('.team-preview__meta')], [0, 'Back to changes', 'tokens.css', 'src/styles · Edited · +6 −0']);
  assert.equal(m.text('.team-change__by--head'), 'Edited · Maya asked · you allowed · 15:06 · in Token audit');
  assert.ok(m.el.querySelector('.file-diff-body .diff-line-add'), 'the diff in the chat\'s look');
  assert.equal(m.active(), m.act('back'), 'the focus goes to Back');
  m.act('back').click();
  await flush();
  assert.equal(m.sent('projectChangesList').length, 2, 'Back reads nothing again');
  assert.deepEqual([m.rows().length, m.el.querySelector('.team-preview__body').scrollTop, m.active().dataset.snapshotId], [2, 120, snap(6)]);
});

test('Esc in a change goes back to the list and is the pane\'s; in the list it is not', async (t) => {
  const m = mount(t, { answers: { projectChangesList: (p) => (p.snapshot_id ? one(change(6)) : two()) } });
  m.pane.show();
  await flush();
  assert.deepEqual(m.key('Escape'), [false, false], 'the column\'s own Esc closes it');
  await open(m, snap(6));
  assert.deepEqual(m.key('Enter'), [false, false]);
  assert.deepEqual(m.key('Escape'), [true, true]);
  assert.equal(m.rows().length, 2);
  assert.equal(m.active().dataset.snapshotId, snap(6));
});

test('a change with no diff says why in one line: cleared, too large, not text, or the newer version not kept', async (t) => {
  const reasons = { cleared: 'The copy of the earlier version was cleared to make room, so the changes cannot be shown.', too_large: 'This change is too large to show here.',
    binary: 'This file is not text, so the changes cannot be shown.', unknown: 'The newer version of this file was not kept, so the changes cannot be shown.' };
  for (const [reason, sentence] of Object.entries(reasons)) {
    const m = mount(t, { answers: { projectChangesList: (p) => (p.snapshot_id ? one(change(6), { diff: null, diff_reason: reason }) : two()) } });
    m.pane.show();
    await flush();
    await open(m, snap(6));
    assert.equal(m.el.querySelector('.file-diff-body'), null, reason);
    assert.equal([...m.el.querySelectorAll('.team-change__note')].pop().textContent, sentence, reason);
  }
});

test('a failed read of one change shows its sentence with Back and Try again', async (t) => {
  let n = 0;
  const m = mount(t, { answers: { projectChangesList: (p) => { if (!p.snapshot_id) return two(); n += 1; return n === 1 ? { ok: false, error: { reason: 'team_change_not_found' } } : one(change(6)); } } });
  m.pane.show();
  await flush();
  await open(m, snap(6));
  assert.match(m.text('.team-preview__state'), /^E:team_change_not_found/);
  assert.ok(m.act('back'));
  m.act('retry').click();
  await flush();
  assert.ok(m.el.querySelector('.file-diff-body'));
});

// ------------------------------------------------------------ Revert

async function opened(t, c, options = {}) {
  const m = mount(t, { ...options, answers: { projectChangesList: (p) => (p.snapshot_id ? one(c) : two()), ...(options.answers || {}) } });
  m.pane.show();
  await flush();
  await open(m, c.snapshot_id);
  return m;
}

test('Revert is greyed with its reason as the title and as a note: a reader, no dialog and each verdict', async (t) => {
  const cases = [
    [change(6), { mayWrite: false }, 'Only writers can revert changes in jenny-site.'],
    [change(6), { dialog: false }, 'Revert is not available in this window.'],
    [change(6, { revert: 'reverted', reverted: { by: MAYA, at: at(20) } }), {}, 'Already reverted by Maya at 15:20.'],
    [change(6, { revert: 'not_kept' }), {}, 'No copy was kept: the file was over 32 MB.'],
    [change(6, { revert: 'cleared' }), {}, 'The copy was cleared to make room.'],
    [change(6, { revert: 'pending' }), {}, 'Jenny is waiting for approval to change this file. Answer that first.'],
    [change(6, { revert: 'changed' }), {}, 'This file changed after this edit. Revert the newer change first.']];
  for (const [c, options, reason] of cases) {
    const m = await opened(t, c, options);
    const button = m.act('revert');
    assert.deepEqual([button.disabled, button.getAttribute('title'), m.el.querySelector('.team-change__note').textContent], [true, reason, reason], reason);
    button.click();
    await flush();
    assert.equal(m.sent('projectChangeRevert').length, 0, reason);
  }
});

test('a newer change of the same file in the list is named in the reason (any letter case)', async (t) => {
  const newer = change(9, { path: 'SRC/Styles/tokens.css', source: 'inline_edit', session_id: null, session_title: null, prompter_member_id: MAYA, approver_member_id: null });
  const m = await opened(t, change(6, { revert: 'newer' }), { answers: { projectChangesList: (p) => (p.snapshot_id ? one(change(6, { revert: 'newer' })) : page([newer, change(6)])) } });
  assert.equal(m.act('revert').title, 'tokens.css changed after this edit (Edited by Maya in Files at 15:09). Revert that change first, or ask Jenny to undo this one.');
});

test('Revert asks in the dialog with the exact words; a No calls nothing; a Yes reverts once, reads the change and says so', async (t) => {
  const no = await opened(t, change(6), { dialog: 'no' });
  no.act('revert').click();
  await flush();
  assert.deepEqual(no.confirms, [{ title: 'Revert this change?', message: 'Put tokens.css back as it was before Maya’s edit at 15:06? The revert shows in Changes too, so you can undo it.',
    confirmLabel: 'Revert file', cancelLabel: 'Cancel', variant: 'danger' }]);
  assert.equal(no.made[0].hostId, 'teamChangesRevertConfirmOverlay');
  assert.deepEqual([no.sent('projectChangeRevert'), no.act('revert').disabled], [[], false], 'a No leaves everything as it was');
  let released = null;
  let reads = 0;
  const m = await opened(t, change(6), { answers: { projectChangeRevert: () => new Promise((resolve) => { released = () => resolve({ ok: true, snapshot_id: snap(30) }); }),
    projectChangesList: (p) => { if (!p.snapshot_id) return two(); reads += 1; return reads === 1 ? one(change(6)) : one(change(6, { revert: 'reverted', reverted: { by: DOT, at: at(31) } })); } } });
  m.act('revert').click();
  await flush();
  assert.deepEqual([m.act('revert').disabled, m.act('revert').getAttribute('aria-busy')], [true, 'true'], 'busy while it runs');
  assert.deepEqual(m.sent('projectChangeRevert'), [{ team_id: OTHER, project_id: P1, snapshot_id: snap(6) }]);
  released();
  await flush();
  assert.equal(m.sent('projectChangeRevert').length, 1);
  assert.deepEqual(m.sent('projectChangesList').filter((p) => p.snapshot_id).length, 2, 'the change was read again');
  assert.equal(m.el.querySelector('[role="status"]').textContent, 'Reverted tokens.css.');
  assert.equal(m.act('revert').title, 'Already reverted by Dot at 15:31.', 'it now reads reverted');
  m.act('back').click();
  await flush();
  assert.equal(m.sent('projectChangesList').filter((p) => !p.snapshot_id).length, 2, 'Back reads the list, which was marked stale');
});

test('reverting a created file asks to remove it', async (t) => {
  const m = await opened(t, change(6, { status: 'created', path: 'docs/new.md', prompter_member_id: MAYA }));
  m.act('revert').click();
  await flush();
  assert.equal(m.confirms[0].message, 'Remove new.md? Maya created it at 15:06. The revert shows in Changes too, so you can undo it.');
});

test('a refused revert shows the host\'s sentence as an alert and reads the change again', async (t) => {
  const m = await opened(t, change(6), { answers: { projectChangeRevert: { ok: false, error: { reason: 'team_change_pending' } } } });
  m.act('revert').click();
  await flush();
  assert.equal(m.el.querySelector('[role="alert"]').textContent, 'E:team_change_pending');
  assert.equal(m.sent('projectChangesList').filter((p) => p.snapshot_id).length, 2);
  assert.equal(m.el.querySelector('[role="status"]'), null);
});

// ------------------------------------------------------------ pushes, tokens and the end

test('a changes push for this project reads again (this chat\'s list only for this chat or none; an open change too); others are ignored', async (t) => {
  const m = mount(t, { answers: { projectChangesList: (p) => (p.snapshot_id ? one(change(6)) : two()) } });
  m.pane.show();
  await flush();
  const lists = () => m.sent('projectChangesList').filter((p) => !p.snapshot_id).length;
  m.push({ type: 'changes', team_id: OTHER, project_id: 'project_zzzzzzzzzzzz', session_id: null });
  m.push({ type: 'changes', team_id: 'team_CCCCCCCCCCCCCCCCCCCCCC', project_id: P1, session_id: null });
  m.push({ type: 'rules', team_id: OTHER, project_id: P1 });
  m.push({ type: 'changes', team_id: OTHER, project_id: P1, session_id: 'sess_other' });
  await flush();
  assert.equal(lists(), 1, 'nothing read for another project, team, kind or chat');
  m.push({ type: 'changes', team_id: OTHER, project_id: P1, session_id: null });
  m.push({ type: 'changes', team_id: OTHER, project_id: P1, session_id: S1 });
  await flush();
  assert.equal(lists(), 3);
  assert.equal(m.rows().length, 2, 'the list stays on screen while it is read');
  m.scope('project');
  await flush();
  m.push({ type: 'changes', team_id: OTHER, project_id: P1, session_id: 'sess_other' });
  await flush();
  assert.equal(lists(), 5, 'the project list always');
  await open(m, snap(6));
  m.push({ type: 'changes', team_id: OTHER, project_id: P1, session_id: 'sess_other' });
  await flush();
  assert.equal(m.sent('projectChangesList').filter((p) => p.snapshot_id).length, 2, 'the open change was read again');
});

test('a burst of pushes is one more read once the read out lands; a hidden pane reads nothing until shown', async (t) => {
  const held = [];
  const m = mount(t, { answers: { projectChangesList: () => new Promise((resolve) => held.push(resolve)) } });
  m.pane.show();
  await flush();
  held.shift()(two());
  await flush();
  const before = m.sent('projectChangesList').length;
  for (let i = 0; i < 5; i += 1) m.push({ type: 'changes', team_id: OTHER, project_id: P1, session_id: null });
  await flush();
  assert.equal(m.sent('projectChangesList').length, before + 1, 'one read out for five pushes');
  held.shift()(two());
  await flush();
  assert.equal(m.sent('projectChangesList').length, before + 2, 'and one more for the pushes that came meanwhile');
  held.shift()(two());
  await flush();
  m.el.hidden = true;
  m.push({ type: 'changes', team_id: OTHER, project_id: P1, session_id: null });
  await flush();
  assert.equal(m.sent('projectChangesList').length, before + 2, 'hidden: nothing read');
  m.el.hidden = false;
  m.pane.show();
  await flush();
  assert.equal(m.sent('projectChangesList').length, before + 3, 'shown again: read');
});

test('an older answer never overwrites a newer one, and an answer after dispose draws nothing', async (t) => {
  const held = [];
  const m = mount(t, { answers: { projectChangesList: () => new Promise((resolve) => held.push(resolve)) } });
  m.pane.show();
  m.pane.show();
  assert.equal(held.length, 2, 'two reads were out');
  held[1](page([change(7)]));
  await flush();
  held[0](page([change(6), change(5)]));
  await flush();
  assert.deepEqual(m.rows().map((r) => r.dataset.snapshotId), [snap(7)], 'the newer read stands');
  m.pane.show();
  m.pane.dispose();
  held[2](page([change(8)]));
  await flush();
  assert.equal(m.el.innerHTML, '', 'nothing drawn after dispose');
  m.push({ type: 'changes', team_id: OTHER, project_id: P1, session_id: null });
  assert.deepEqual([m.state.unsubscribed, held.length], [1, 3], 'the listener was dropped and a push reads nothing');
  m.pane.dispose();
  assert.equal(m.state.unsubscribed, 1, 'dispose is once');
});

test('show with a path opens the project list and focuses the newest row for that file; show with a snapshot opens that change, Back reads the list', async (t) => {
  const rows = [change(9, { path: 'docs/Notes.md' }), change(8), change(7, { path: 'docs/notes.md' })];
  const m = mount(t, { answers: { projectChangesList: (p) => (p.snapshot_id ? one(change(8)) : page(rows)) } });
  m.pane.show({ scope: 'project', path: 'docs/notes.md' });
  await flush();
  assert.equal(m.sent('projectChangesList')[0].scope, 'project');
  assert.equal(m.active().dataset.snapshotId, snap(9));
  m.pane.show({ snapshotId: snap(8) });
  await flush();
  assert.deepEqual(m.sent('projectChangesList')[1], { team_id: OTHER, project_id: P1, scope: 'project', snapshot_id: snap(8) });
  assert.equal(m.text('.team-preview__name'), 'tokens.css');
  m.act('back').click();
  await flush();
  assert.equal(m.sent('projectChangesList').length, 2, 'the list was already held: Back reads nothing');
  assert.deepEqual([m.rows().length, m.active().dataset.snapshotId], [3, snap(8)]);
  const fresh = mount(t, { answers: { projectChangesList: (p) => (p.snapshot_id ? one(change(8)) : page(rows)) } });
  fresh.pane.show({ snapshotId: snap(8) });
  await flush();
  fresh.act('back').click();
  await flush();
  assert.deepEqual([fresh.sent('projectChangesList').length, fresh.sent('projectChangesList')[1].scope, fresh.active().dataset.snapshotId], [2, 'session', snap(8)], 'no list yet: Back reads it');
});

test('host text is text: a path, a chat title and an error sentence never become markup', async (t) => {
  const evil = '<img src=x onerror=alert(1)>';
  const c = change(6, { path: 'a/' + evil + '.css', session_title: evil });
  const m = mount(t, { answers: { projectChangesList: (p) => (p.snapshot_id ? one(c) : page([c])) } });
  m.pane.show();
  await flush();
  assert.equal(m.el.querySelector('img'), null);
  assert.equal(m.rows()[0].querySelector('.team-row__name').textContent, evil + '.css');
  assert.equal(m.rows()[0].querySelector('.team-row__name').getAttribute('dir'), 'auto');
  await open(m, snap(6));
  assert.equal(m.el.querySelector('img'), null);
  assert.match(m.text('.team-change__by--head'), /in <img src=x onerror=alert\(1\)>$/);
});

test('isChangesPush matches only a changes push for this team and project; the host bounds it repeats are exported', () => {
  const mod = require('../renderer/team/renderer-team-project-changes');
  const push = { type: 'changes', team_id: OTHER, project_id: P1, session_id: S1 };
  assert.equal(mod.isChangesPush(push, OTHER, P1), true);
  assert.deepEqual([null, undefined, { ...push, type: 'activity' }, { ...push, team_id: 'team_x' }, { ...push, project_id: 'project_x' }].map((e) => mod.isChangesPush(e, OTHER, P1)),
    [false, false, false, false, false]);
  assert.deepEqual([mod.SNAPSHOT_PROJECT_MAX_BYTES, mod.SNAPSHOT_KEEP_FILE_MAX_BYTES], [512 * 1024 * 1024, 32 * 1024 * 1024]);
});

test('Team change diff uses shared two-gutter viewer with word marks, gap labels, created-file plain mode, and never invokes revert on open', async (t) => {
  const edited = change(6, { path: 'src/greet.js', status: 'modified' });
  const hunks = [
    { oldStart: 2, oldLines: 2, newStart: 2, newLines: 2, lines: [' const a = 1;', '-const msg = "hello";', '+const msg = "world";'] },
    { oldStart: 12, oldLines: 1, newStart: 12, newLines: 1, lines: ['+const b = 2;'] },
  ];
  const m = mount(t, { answers: { projectChangesList: (p) => (p.snapshot_id ? one(edited, { diff: { status: 'modified', hunks } }) : page([edited])) } });
  m.pane.show();
  await flush();
  await open(m, snap(6));
  const body = m.el.querySelector('.file-diff-body[role="list"]');
  assert.ok(body, 'shared file-diff-body carries role="list"');
  assert.equal(body.querySelector('.diff-hunk-header'), null, 'no decorative @@ headers');
  assert.equal(body.querySelector('.diff-line-remove .diff-marker').textContent, '−');
  assert.equal(body.querySelector('.diff-line-remove mark.diff-word').textContent, 'hello');
  assert.equal(body.querySelector('.diff-line-add mark.diff-word').textContent, 'world');
  assert.equal(body.querySelectorAll('.diff-line-context .diff-gutter').length, 2, 'two gutters on context lines');
  assert.match(body.querySelector('.diff-gap-label').textContent, /8 unmodified lines/);
  assert.equal(m.sent('projectChangeRevert').length, 0, 'opening a diff never invokes revert');

  const created = change(7, { path: 'src/new.js', status: 'created' });
  const mNew = mount(t, { answers: { projectChangesList: (p) => (p.snapshot_id ? one(created, { diff: { status: 'created', hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ['+export const x = 1;'] }] } }) : page([created])) } });
  mNew.pane.show();
  await flush();
  await open(mNew, snap(7));
  assert.ok(mNew.el.querySelector('.file-diff-body--new-file'), 'confirmed created file uses plain-code treatment');
});

// ------------------------------------------------------------ Slice 3B: filter, row menu, diff code actions & find

test('filename filter appears when >0 snapshots, filters rows by path, and Escape clears it', async (t) => {
  const m = mount(t, { answers: { projectChangesList: two() } });
  m.pane.show();
  await flush();
  const input = m.el.querySelector('[data-changes-filter]');
  assert.ok(input, 'filter input renders when snapshots exist');
  input.value = 'notes';
  input.dispatchEvent(new m.win.Event('input', { bubbles: true }));
  assert.deepEqual(m.rows().map((r) => r.dataset.snapshotId), [snap(7)]);
  input.value = 'nonexistent';
  input.dispatchEvent(new m.win.Event('input', { bubbles: true }));
  assert.equal(m.rows().length, 0);
  assert.match(m.text('.team-change__note'), /No matching file changes/);
  input.dispatchEvent(new m.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(input.value, '');
  assert.equal(m.rows().length, 2, 'Escape clears filter and restores rows');

  const empty = mount(t, { answers: { projectChangesList: page([]) } });
  empty.pane.show();
  await flush();
  assert.equal(empty.el.querySelector('[data-changes-filter]'), null, 'no filter input when 0 snapshots');
});

test('snapshot rows open context menu on right-click and Shift+F10 with Open diff, Open in Files, Copy path, Copy diff', async (t) => {
  const menus = [];
  const copied = [];
  const previews = [];
  const savedMenu = globalThis.inventoryContextMenu;
  globalThis.inventoryContextMenu = { show: (opts) => menus.push(opts) };
  t.after(() => { if (savedMenu === undefined) delete globalThis.inventoryContextMenu; else globalThis.inventoryContextMenu = savedMenu; });
  const m = mount(t, { answers: { projectChangesList: (p) => (p.snapshot_id ? one(change(6)) : two()) } });
  m.win.jennyShell = { clipboard: { writeText: (text) => { copied.push(text); return Promise.resolve(); } } };
  m.el.addEventListener('team:file-preview', (e) => previews.push(e.detail));
  m.pane.show();
  await flush();
  const row = m.rows().find((r) => r.dataset.snapshotId === snap(6));
  row.dispatchEvent(new m.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 60 }));
  assert.equal(menus.length, 1);
  assert.deepEqual(menus[0].items.map((i) => i.value), ['open-diff', 'open-files', 'copy-path', 'copy-diff', 'ask-jenny']);
  menus[0].items.find((i) => i.value === 'copy-path').action();
  await flush();
  assert.equal(copied[0], 'src/styles/tokens.css');
  menus[0].items.find((i) => i.value === 'copy-diff').action();
  await flush();
  assert.match(copied[1], /^--- a\/src\/styles\/tokens\.css\n\+\+\+ b\/src\/styles\/tokens\.css\n@@ -1,2 \+1,3 @@\n/);
  menus[0].items.find((i) => i.value === 'open-files').action();
  assert.equal(previews.length, 1);
  assert.equal(previews[0].path, 'src/styles/tokens.css');
  row.dispatchEvent(new m.win.KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }));
  assert.equal(menus.length, 2);
  assert.equal(menus[1].anchorEl, row, 'Shift+F10 anchors to the row');
  menus[1].items.find((i) => i.value === 'open-diff').action();
  await flush();
  assert.ok(m.el.querySelector('.file-diff-body'), 'Open diff opens the change detail');
});

test('diff detail mounts rendererPanelCodeActions and rendererPanelCodeFind and disposes cleanly on Back and dispose', async (t) => {
  const menus = [];
  const copied = [];
  const savedMenu = globalThis.inventoryContextMenu;
  globalThis.inventoryContextMenu = { show: (opts) => menus.push(opts) };
  t.after(() => { if (savedMenu === undefined) delete globalThis.inventoryContextMenu; else globalThis.inventoryContextMenu = savedMenu; });
  const m = mount(t, { answers: { projectChangesList: (p) => (p.snapshot_id ? one(change(6)) : two()) } });
  m.win.jennyShell = { clipboard: { writeText: (text) => { copied.push(text); return Promise.resolve(); } } };
  m.pane.show();
  await flush();
  await open(m, snap(6));
  const diffBody = m.el.querySelector('.file-diff-body');
  assert.ok(m.el.querySelector('.panel-code-ask'), 'panelCodeActions chip mounted');
  diffBody.querySelector('.diff-line-add').dispatchEvent(new m.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 20 }));
  assert.equal(menus.length, 1);
  const copyDiffItem = menus[0].items.find((i) => i.label === 'Copy diff');
  assert.ok(copyDiffItem, 'diff context menu exposes Copy diff');
  await copyDiffItem.action();
  await flush();
  assert.match(copied[0], /\+ {2}--accent: #3b82f6;/);
  diffBody.dispatchEvent(new m.win.KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
  const findInput = m.el.querySelector('.panel-code-find-input');
  assert.ok(findInput, 'Ctrl+F mounts panelCodeFind bar');
  findInput.value = 'accent';
  findInput.dispatchEvent(new m.win.Event('input', { bubbles: true }));
  findInput.dispatchEvent(new m.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.equal(m.el.querySelector('.panel-code-find-count').textContent, '1 of 1');
  m.act('back').click();
  await flush();
  assert.equal(m.el.querySelector('.panel-code-ask'), null, 'Back detaches panelCodeActions chip');
  assert.equal(m.el.querySelector('.panel-code-find'), null, 'Back detaches panelCodeFind bar');
});

test('UI-02/UI-03: switching This chat / Project keeps the segmented switcher node intact and caches scope lists without repaint flicker', async (t) => {
  let calls = 0;
  const m = mount(t, { answers: { projectChangesList: (p) => { calls += 1; return p.scope === 'project' ? { ok: true, changes: [change(9, { path: 'proj.js' })], more: false } : two(); } } });
  m.pane.show();
  await flush();
  assert.equal(calls, 1);
  const segBefore = m.el.querySelector('.inv-segmented');
  assert.ok(segBefore, 'scope segmented switcher mounted');
  segBefore.querySelector('[data-value="project"]').click();
  await flush();
  assert.equal(calls, 2);
  assert.equal(m.el.querySelector('.inv-segmented'), segBefore, 'segmented switcher DOM node is preserved in place for slide animation');
  assert.ok(m.el.textContent.includes('proj.js'));
  // Switching back to This chat uses cached session list with zero extra fetch or loading flash.
  segBefore.querySelector('[data-value="session"]').click();
  assert.equal(m.el.textContent.includes('Loading changes'), false, 'no loading flash on cached scope switch');
  assert.equal(calls, 2, 'cached scope avoids redundant projectChangesList call');
  assert.equal(m.el.querySelector('.inv-segmented'), segBefore, 'segmented switcher node still intact');
  // A changes push marks the inactive project scope stale so switching back refreshes quietly without loading flash.
  m.push({ type: 'changes', team_id: OTHER, project_id: P1, session_id: 'other_sess' });
  await flush();
  segBefore.querySelector('[data-value="project"]').click();
  assert.equal(m.el.textContent.includes('Loading changes'), false, 'quiet refresh keeps cached rows visible');
  await flush();
  assert.equal(calls, 3, 'stale scope refreshed quietly');
});
