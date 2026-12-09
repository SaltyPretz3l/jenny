'use strict';

// new-test-file: renderer-team-project-lifecycle.js is a new module (row 223 Phase 7, C10): the pure ordering,
// grouping, name facts and menu entries of a project's chat list; no sibling test file covers it.

const test = require('node:test');
const assert = require('node:assert/strict');

const lifecycle = require('../renderer/team/renderer-team-project-lifecycle');

const row = (id, over = {}) => ({ session_id: 'sess_' + id, title: 'Chat ' + id, project_id: 'project_a', ...over });
const ids = (rows) => rows.map((r) => r.session_id.slice(5));

test('statusOf and pinnedOf trust only the two marks the host sets', () => {
  assert.deepEqual([lifecycle.statusOf(row('a')), lifecycle.statusOf(row('a', { team_status: 'needs_review' })), lifecycle.statusOf(row('a', { team_status: 'resolved' }))],
    ['active', 'needs_review', 'resolved']);
  for (const bad of ['active', 'RESOLVED', 3, null, {}, ['resolved']]) assert.equal(lifecycle.statusOf(row('a', { team_status: bad })), 'active', String(bad));
  assert.equal(lifecycle.statusOf(null), 'active');
  assert.deepEqual([lifecycle.pinnedOf(row('a')), lifecycle.pinnedOf(row('a', { team_pinned: true })), lifecycle.pinnedOf(row('a', { team_pinned: 'yes' })), lifecycle.pinnedOf(undefined)], [false, true, false, false]);
});

test('openChats: not resolved, pinned first, the host\'s order kept inside each group', () => {
  const rows = [row('1'), row('2', { team_status: 'resolved' }), row('3', { team_pinned: true }), row('4', { team_status: 'needs_review' }), row('5', { team_pinned: true, team_status: 'resolved' }),
    row('6', { team_pinned: true, team_status: 'needs_review' }), row('7')];
  assert.deepEqual(ids(lifecycle.openChats(rows)), ['3', '6', '1', '4', '7']);
  assert.deepEqual(ids(lifecycle.resolvedChats(rows)), ['2', '5'], 'the host\'s order');
  assert.deepEqual([lifecycle.openChats(null), lifecycle.openChats(undefined), lifecycle.resolvedChats('x')], [[], [], []]);
  assert.deepEqual(ids(lifecycle.openChats([null, row('1'), 7])), ['1'], 'a row that is not a row is skipped');
});

test('layout: the open chats, then one fold row with the count, shut by default; opened, the resolved chats follow', () => {
  const rows = [row('1', { team_status: 'resolved' }), row('2'), row('3', { team_pinned: true }), row('4', { team_status: 'resolved' })];
  const shut = lifecycle.layout(rows, { open: false });
  assert.deepEqual([ids(shut.chats), shut.fold, ids(shut.resolved)], [['3', '2'], { count: 2, open: false }, []]);
  const open = lifecycle.layout(rows, { open: true });
  assert.deepEqual([ids(open.chats), open.fold, ids(open.resolved)], [['3', '2'], { count: 2, open: true }, ['1', '4']]);
  assert.deepEqual(lifecycle.layout(rows).fold, { count: 2, open: false }, 'no option: shut');
});

test('layout: no resolved chat, no fold row; a resolved chat that is open stays drawn while the fold is shut', () => {
  const plain = lifecycle.layout([row('1'), row('2', { team_status: 'needs_review' })], { open: true });
  assert.deepEqual([ids(plain.chats), plain.fold, plain.resolved], [['1', '2'], null, []]);
  const rows = [row('1'), row('2', { team_status: 'resolved' }), row('3', { team_status: 'resolved' })];
  const shown = lifecycle.layout(rows, { open: false, current: 'sess_3' });
  assert.deepEqual([ids(shown.chats), shown.fold, ids(shown.resolved)], [['1'], { count: 2, open: false }, ['3']]);
  assert.deepEqual(ids(lifecycle.layout(rows, { open: false, current: 'sess_1' }).resolved), [], 'an open chat that is not resolved adds nothing');
  assert.deepEqual(lifecycle.layout(null, { open: true }), { chats: [], fold: null, resolved: [] });
});

test('words: what a row\'s accessible name ends with, in the order pinned, needs review, resolved', () => {
  assert.deepEqual(lifecycle.words(row('1')), []);
  assert.deepEqual(lifecycle.words(row('1', { team_pinned: true })), ['pinned']);
  assert.deepEqual(lifecycle.words(row('1', { team_status: 'needs_review' })), ['needs review']);
  assert.deepEqual(lifecycle.words(row('1', { team_status: 'resolved' })), ['resolved']);
  assert.deepEqual(lifecycle.words(row('1', { team_pinned: true, team_status: 'needs_review' })), ['pinned', 'needs review']);
  assert.deepEqual(lifecycle.words(row('1', { team_pinned: true, team_status: 'resolved' })), ['pinned', 'resolved']);
});

test('marks: the amber dot with its title, the pin glyph, the fold row\'s words', () => {
  const dot = lifecycle.reviewMark();
  assert.match(dot, /^<span class="team-wait" title="Needs review" aria-hidden="true"><span class="status-dot status-dot--pending"><\/span><\/span>$/);
  assert.match(lifecycle.PIN, /^<svg viewBox="0 0 16 16" aria-hidden="true">/);
  assert.equal(lifecycle.foldLabel(3), 'Resolved (3)');
  assert.deepEqual([lifecycle.foldTip(true), lifecycle.foldTip(false)], ['Hide resolved chats', 'Show resolved chats']);
});

const rowsOf = (items) => items.map((i) => [i.id, i.label, i.disabled, i.description]);
const WHY = 'Only writers can change a chat’s status.';

test('menu: the three entries in each state, with the exact change each sends', () => {
  const read = (over, mark) => lifecycle.menu({ row: row('1', mark), role: 'writer', ...over });
  assert.deepEqual(rowsOf(read({})), [['pin', 'Pin to the top', false, ''], ['review', 'Mark “Needs review”', false, ''], ['resolve', 'Resolve', false, '']]);
  assert.deepEqual(read({}).map((i) => i.change), [{ pinned: true }, { status: 'needs_review' }, { status: 'resolved' }]);
  const marked = read({}, { team_pinned: true, team_status: 'needs_review' });
  assert.deepEqual(rowsOf(marked), [['pin', 'Unpin', false, ''], ['review', 'Clear “Needs review”', false, ''], ['resolve', 'Resolve', false, '']]);
  assert.deepEqual(marked.map((i) => i.change), [{ pinned: false }, { status: 'active' }, { status: 'resolved' }]);
  const done = read({}, { team_status: 'resolved' });
  assert.deepEqual(rowsOf(done), [['pin', 'Pin to the top', false, ''], ['review', 'Mark “Needs review”', false, ''], ['resolve', 'Reopen', false, '']]);
  assert.deepEqual(done.map((i) => i.change), [{ pinned: true }, { status: 'needs_review' }, { status: 'active' }], 'Reopen sends active; marking review of a resolved chat is allowed');
});

test('menu: who may: writers, admins, the project owner and the team owner; a reader and a read-only member see them greyed with the reason', () => {
  const state = (over) => lifecycle.menu({ row: row('1'), ...over }).map((i) => [i.disabled, i.description]);
  const open = [[false, ''], [false, ''], [false, '']];
  const shut = [[true, WHY], [true, WHY], [true, WHY]];
  for (const role of ['writer', 'admin', 'owner']) assert.deepEqual(state({ role }), open, role);
  assert.deepEqual(state({ role: 'reader', owner: true }), open, 'the team owner counts as an admin');
  assert.deepEqual(state({ role: 'reader' }), shut);
  assert.deepEqual(state({ role: 'reader', teamRole: 'read_only' }), shut);
  assert.deepEqual(state({ role: 'writer', teamRole: 'read_only' }), shut, 'a read-only member of the team may not');
  assert.deepEqual(state({ role: null }), shut);
  assert.deepEqual(state({}), shut, 'no role: no change');
  assert.ok(lifecycle.menu({ row: row('1'), role: 'reader' }).every((i) => i.change), 'a greyed entry still names its change');
});
