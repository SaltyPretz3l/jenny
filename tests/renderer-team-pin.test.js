'use strict';

// new-test-file: a new surface (renderer/team/renderer-team-pin.js, row 223 Phase 7 change C14 "Pin to board"): the menu entry's reasons, the
// list of boards, New board in place, the call and its toast, refusals; then the channel message menu through the real tab over the harness
// bridge. The Project Chat row's entry is tested in tests/renderer-team-project-actions.test.js (its own mounted conversation).

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const pinModule = require('../renderer/team/renderer-team-pin');
const words = require('../renderer/shell/renderer-settings-team-strings');
const { P1, P2, listAnswer, project, openProjects } = require('./helpers/team-project-renderer-host');
const { OTHER, CHAT_PEOPLE, flush, memberTeam, chatChannel, overview, message, msgId, menu } = require('./helpers/team-settings-harness');

const strip = (text) => String(text).replace(/[⁨⁩]/g, '');
const BOARD1 = 'board_00000000-0000-0000-0000-000000000001';
const BOARD2 = 'board_00000000-0000-0000-0000-000000000002';
const NEW_BOARD = 'board_00000000-0000-0000-0000-0000000000ff';
const CARD = '11111111-1111-1111-1111-111111111111';
const SOURCE = { kind: 'message', channel_id: 'chan_project_aaaaaaaaaaaa', message_id: msgId(1) };
const CHAT_SOURCE = { kind: 'conversation', session_id: 'sess_' + 'a'.repeat(32), message_id: 'm2' };
const failure = (reason, over = {}) => ({ ok: false, error: { code: 'CMP-HOST-0001', reason }, ...over });
const boards = (...list) => ({ ok: true, boards: list.map(([id, name]) => ({ id, name, rev: 1, created_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z', created_by: null })) });
const writer = (id, name, role = 'writer') => ({ id, name, role });
const WRITER_P1 = writer(P1, 'jenny-site');
const WRITER_P2 = writer(P2, 'palette-tools', 'admin');

// The module over a small page: a host with a row and its More button; every call recorded; the notify seam recorded.
function env(t, { answers = {}, projects = [WRITER_P1] } = {}) {
  const dom = new JSDOM('<body><div id="host"><div id="row" tabindex="0"><button id="more" type="button">more</button></div></div><button id="elsewhere" type="button">x</button></body>', { pretendToBeVisual: true });
  const saved = ['window', 'document', 'inventory', 'inventoryTextField'].map((k) => [k, globalThis[k]]);
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.inventory = { actionButton: require('../renderer/inventory/action-button') };
  globalThis.inventoryTextField = require('../renderer/inventory/text-field');
  t.after(() => { for (const [k, v] of saved) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; } });
  const doc = dom.window.document;
  const calls = [];
  const requests = [];
  const timers = new Map();
  let nextTimer = 1;
  let now = 1000;
  const holds = new Map();
  const pin = pinModule.createPin({ teamId: OTHER, host: () => doc.getElementById('host'), errorText: (error) => words.errorText(error), projects: () => projects, clock: () => now,
    timers: { set: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; }, clear: (id) => timers.delete(id) },
    notify: () => ({ request: (intent) => { requests.push(intent); return true; } }),
    call: async (method, payload) => {
      calls.push({ method, payload });
      if (holds.has(method)) await new Promise((resolve) => holds.set(method, resolve));
      const answer = answers[method];
      return typeof answer === 'function' ? answer(payload, calls) : (answer || { ok: true });
    } });
  t.after(() => pin.dispose());
  const more = doc.getElementById('more');
  const q = (selector) => doc.querySelector(selector);
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const key = (el, name, over = {}) => { const event = new dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...over }); el.dispatchEvent(event); return event; };
  const sent = (method) => calls.filter((c) => c.method === method).map((c) => c.payload);
  const opened = async (over = {}) => { const ok = await pin.open({ projects: projects.filter((p) => p.role !== 'reader'), source: SOURCE, anchor: more, back: () => more, ...over }); await flush(); return ok; };
  const names = () => all('[role="option"] .team-row__name').map((el) => el.textContent);
  const toast = () => (q('.team-copied .inv-toast__message') || { textContent: '' }).textContent;
  return { pin, dom, doc, calls, requests, timers, more, q, all, key, sent, opened, names, toast, tick: (ms) => { now += ms; }, hold: (method) => holds.set(method, true), release: (method) => { const fn = holds.get(method); holds.delete(method); fn(); }, window: dom.window };
}

// ------------------------------------------------------------------ the entry

test('the entry is greyed with its reason: one project the member cannot write, no writable project, the caller’s reason; enabled for a writer or admin', (t) => {
  const e = env(t);
  const item = (choices, over = {}) => e.pin.menuItem({ choices, source: SOURCE, ...over });
  assert.equal(item([WRITER_P1]).label, 'Pin to board…');
  assert.equal(item([WRITER_P1]).value, 'pin-board');
  assert.equal(item([WRITER_P1]).disabled, undefined, 'a writer');
  assert.equal(item([writer(P1, 'jenny-site', 'admin')]).disabled, undefined, 'an admin');
  const reader = item([writer(P1, 'jenny-site', 'reader')]);
  assert.equal(reader.disabled, true);
  assert.equal(strip(reader.description), 'Only writers can add to jenny-site’s boards.');
  const none = item([writer(P1, 'a', 'reader'), writer(P2, 'b', 'reader')]);
  assert.equal(none.description, 'You have no project to pin to.');
  assert.equal(item([]).description, 'You have no project to pin to.', 'no project at all');
  assert.equal(item([writer(P1, 'a', 'reader'), WRITER_P2]).disabled, undefined, 'one writable project among several is enough');
  assert.equal(item([WRITER_P1], { blocked: 'This answer is not saved yet.' }).description, 'This answer is not saved yet.');
  assert.equal(item([writer(P1, 'a', 'reader')], { blocked: 'Offline.' }).description.includes('Only writers'), true, 'the role reason comes first');
});

test('a board name or project name in a reason is isolated and one line', (t) => {
  const e = env(t);
  const hostile = e.pin.menuItem({ choices: [writer(P1, 'a\nb<x>', 'reader')], source: SOURCE });
  assert.equal(strip(hostile.description), 'Only writers can add to a b<x>’s boards.');
});

// ------------------------------------------------------------------ the list

test('the list is a listbox headed Pin to board with the boards and New board… last; names are one line, cut and escaped; bad rows are dropped', async (t) => {
  const long = 'x'.repeat(120);
  const e = env(t, { answers: { boardList: { ok: true, boards: [{ id: BOARD1, name: '<img src=x onerror=alert(1)>' }, { id: 'not-a-board', name: 'bad id' }, { id: BOARD2, name: long }, { id: BOARD1.replace('0001', '0003'), name: 12 }, null,
    { id: BOARD1.replace('0001', '0004'), name: 'line one\nline two' }] } } });
  assert.equal(await e.opened(), true);
  const list = e.q('.team-menu.team-menu--refs');
  assert.ok(list);
  assert.equal(list.getAttribute('role'), 'listbox');
  assert.equal(list.getAttribute('aria-label'), 'Pin to board');
  assert.equal(list.querySelector('.team-menu__group').textContent, 'Pin to board');
  assert.deepEqual(e.sent('boardList'), [{ team_id: OTHER, project_id: P1 }]);
  assert.deepEqual(e.names(), ['<img src=x onerror=alert(1)>', 'x'.repeat(79) + '…', 'line one line two', 'New board…']);
  assert.equal(list.querySelector('img'), null, 'a name is text');
  assert.equal(e.all('.team-menu__group').length, 1, 'one project: no group label of its own');
  assert.equal(e.doc.activeElement, list, 'the list has the focus');
  assert.equal(e.all('[aria-selected="true"]').length, 1);
});

test('a project with no board shows only New board…; at most 50 rows in all', async (t) => {
  const e = env(t, { answers: { boardList: boards() } });
  await e.opened();
  assert.deepEqual(e.names(), ['New board…']);
  e.pin.close();
  const many = env(t, { answers: { boardList: boards(...Array.from({ length: 70 }, (_x, i) => ['board_00000000-0000-0000-0000-' + String(i + 1).padStart(12, '0'), 'Board ' + i])) } });
  await many.opened();
  assert.equal(many.names().length, 50, 'the cap');
  assert.equal(many.names().at(-1), 'New board…', 'New board… is always there');
});

test('from several projects the list is grouped by project, each with its own New board…', async (t) => {
  const e = env(t, { projects: [WRITER_P1, WRITER_P2], answers: { boardList: (payload) => (payload.project_id === P1 ? boards([BOARD1, 'Launch plan']) : boards([BOARD2, 'Palette'])) } });
  await e.opened({ projects: [WRITER_P1, WRITER_P2] });
  assert.deepEqual(e.all('.team-menu__group').map((el) => el.textContent), ['Pin to board', 'jenny-site', 'palette-tools']);
  assert.deepEqual(e.names(), ['Launch plan', 'New board…', 'Palette', 'New board…']);
  assert.deepEqual(e.sent('boardList').map((p) => p.project_id), [P1, P2]);
});

test('a read that is refused for one project drops its group; when all are refused the sentence is toasted and no list opens', async (t) => {
  const e = env(t, { projects: [WRITER_P1, WRITER_P2], answers: { boardList: (payload) => (payload.project_id === P1 ? failure('team_not_found') : boards([BOARD2, 'Palette'])) } });
  await e.opened({ projects: [WRITER_P1, WRITER_P2] });
  assert.deepEqual(e.names(), ['Palette', 'New board…']);
  e.pin.close();
  const refused = env(t, { answers: { boardList: failure('team_board_unavailable') } });
  assert.equal(await refused.opened(), false);
  assert.equal(refused.q('.team-menu--refs'), null);
  assert.equal(refused.toast(), 'The team server cannot reach its boards right now. Try again in a moment.');
});

test('keys: Down, Up, Home, End move the selection; Enter picks; Esc closes and gives the focus to the More button', async (t) => {
  const e = env(t, { answers: { boardList: boards([BOARD1, 'Launch plan'], [BOARD2, 'Site map']), boardCardAdd: { ok: true, rev: 4, card_id: CARD } } });
  await e.opened();
  const list = e.q('.team-menu--refs');
  const selected = () => e.all('[role="option"]').findIndex((el) => el.getAttribute('aria-selected') === 'true');
  assert.equal(selected(), 0);
  e.key(list, 'ArrowDown');
  assert.equal(selected(), 1);
  e.key(list, 'End');
  assert.equal(selected(), 2, 'New board…');
  assert.equal(list.getAttribute('aria-activedescendant'), e.all('[role="option"]')[2].id);
  e.key(list, 'Home');
  assert.equal(selected(), 0);
  e.key(list, 'ArrowUp');
  assert.equal(selected(), 2, 'wraps');
  e.key(list, 'ArrowDown');
  e.key(list, 'Escape');
  assert.equal(e.q('.team-menu--refs'), null);
  assert.equal(e.doc.activeElement, e.more);
  assert.equal(e.calls.filter((c) => c.method === 'boardCardAdd').length, 0, 'Esc pinned nothing');
  await e.opened();
  e.key(e.q('.team-menu--refs'), 'ArrowDown');
  e.key(e.q('.team-menu--refs'), 'Enter');
  await flush();
  assert.deepEqual(e.sent('boardCardAdd'), [{ team_id: OTHER, project_id: P1, board_id: BOARD2, source: SOURCE }]);
});

test('a press outside the list closes it and gives the focus to the More button; a press inside keeps it', async (t) => {
  const e = env(t, { answers: { boardList: boards([BOARD1, 'Launch plan']) } });
  await e.opened();
  const down = (el) => el.dispatchEvent(new e.window.Event('pointerdown', { bubbles: true }));
  down(e.q('.team-menu__group'));
  assert.ok(e.q('.team-menu--refs'), 'inside');
  e.doc.getElementById('elsewhere').focus();
  down(e.doc.getElementById('elsewhere'));
  assert.equal(e.q('.team-menu--refs'), null);
  assert.equal(e.doc.activeElement, e.more);
});

// ------------------------------------------------------------------ the call and the toast

test('choosing a board sends boardCardAdd with the channel source and says Pinned to {board} with Open; Open asks the board intent', async (t) => {
  const e = env(t, { answers: { boardList: boards([BOARD1, 'Launch plan']), boardCardAdd: { ok: true, rev: 9, card_id: CARD } } });
  await e.opened();
  e.q('[data-pin-board]').click();
  await flush();
  assert.deepEqual(e.sent('boardCardAdd'), [{ team_id: OTHER, project_id: P1, board_id: BOARD1, source: SOURCE }]);
  assert.equal(e.q('.team-menu--refs'), null, 'the list closed');
  assert.equal(strip(e.toast()), 'Pinned to Launch plan.');
  const open = e.q('.team-copied [data-pin-open]');
  assert.equal(open.textContent.trim(), 'Open');
  open.click();
  assert.deepEqual(e.requests, [{ kind: 'board', teamId: OTHER, projectId: P1, boardId: BOARD1, cardId: CARD }]);
  assert.equal(e.q('.team-copied'), null, 'the toast goes once Open is used');
});

test('a Project Chat source is sent as a conversation source; a card id that is not one is left out of the intent', async (t) => {
  const e = env(t, { answers: { boardList: boards([BOARD1, 'Launch plan']), boardCardAdd: { ok: true, rev: 9, card_id: 'nope' } } });
  await e.opened({ source: CHAT_SOURCE });
  e.q('[data-pin-board]').click();
  await flush();
  assert.deepEqual(e.sent('boardCardAdd')[0].source, CHAT_SOURCE);
  e.q('[data-pin-open]').click();
  assert.deepEqual(e.requests, [{ kind: 'board', teamId: OTHER, projectId: P1, boardId: BOARD1 }]);
});

test('the toast goes by itself after 6 s', async (t) => {
  const e = env(t, { answers: { boardList: boards([BOARD1, 'Launch plan']), boardCardAdd: { ok: true, rev: 9, card_id: CARD } } });
  await e.opened();
  e.q('[data-pin-board]').click();
  await flush();
  const [timer] = [...e.timers.values()];
  assert.equal(timer.ms, 6000);
  timer.fn();
  assert.equal(e.q('.team-copied'), null);
});

test('a source that is not one of the two shapes opens nothing and calls nothing', async (t) => {
  const e = env(t, { answers: { boardList: boards([BOARD1, 'Launch plan']) } });
  for (const source of [null, {}, { kind: 'message', channel_id: 'chan_dm_' + 'a'.repeat(64), message_id: msgId(1) }, { kind: 'message', channel_id: 'chan_team', message_id: 'bad' },
    { kind: 'conversation', session_id: 'x', message_id: 'm1' }, { kind: 'conversation', session_id: 'sess_aa', message_id: '../x' }]) {
    assert.equal(await e.pin.open({ projects: [WRITER_P1], source, anchor: e.more }), false);
  }
  assert.equal(e.calls.length, 0);
  assert.equal(await e.pin.open({ projects: [writer(P1, 'x', 'reader')], source: SOURCE }), false, 'a reader’s project is never read');
  assert.equal(await e.pin.open({ projects: [writer('project_general', 'x')], source: SOURCE }), false, 'the general project has no team boards');
  assert.equal(e.calls.length, 0);
});

test('refusals are said in the toast place: boards unavailable, host too old, board full, project at its board limit, role, message gone, anything else', async (t) => {
  const cases = [
    [failure('team_board_unavailable'), 'The team server cannot reach its boards right now. Try again in a moment.'],
    [failure('unsupported_operation'), 'This team’s host cannot pin to a board yet.'],
    [failure('team_board_refused', { board: { reason: 'limit', detail: null, limit: 'cards', index: 0 } }), 'That board is full. Pin to another one.'],
    [failure('team_board_not_found'), 'This board no longer exists.'],
    [failure('team_forbidden'), 'Your role in this project does not allow that.'],
    [failure('team_message_not_found'), 'That message is gone, so it cannot be pinned.'],
    [failure('source_gone'), 'That message is gone, so it cannot be pinned.'],
    [failure('team_not_found'), words.errorText({ reason: 'team_not_found' })],
    [null, words.errorText({ reason: 'team_chat_answer_invalid' })],
  ];
  for (const [answer, sentence] of cases) {
    const e = env(t, { answers: { boardList: boards([BOARD1, 'Launch plan']), boardCardAdd: () => answer } });
    await e.opened();
    e.q('[data-pin-board]').click();
    await flush();
    assert.equal(e.toast(), sentence);
    assert.equal(e.q('[data-pin-open]'), null, 'a refusal has no Open');
    assert.equal(e.requests.length, 0);
    e.pin.dispose();
  }
});

test('a host with no boards is learned from a refusal: the entry is then greyed with the host’s sentence for a minute', async (t) => {
  const e = env(t, { answers: { boardList: failure('unsupported_operation') } });
  assert.equal(e.pin.menuItem({ choices: [WRITER_P1], source: SOURCE }).disabled, undefined, 'unknown until a call says so');
  await e.opened();
  const item = e.pin.menuItem({ choices: [WRITER_P1], source: SOURCE });
  assert.equal(item.disabled, true);
  assert.equal(item.description, 'This team’s host cannot pin to a board yet.');
  e.tick(61_000);
  assert.equal(e.pin.menuItem({ choices: [WRITER_P1], source: SOURCE }).disabled, undefined, 'asked again after a minute');
  const unavailable = env(t, { answers: { boardList: boards([BOARD1, 'Launch plan']), boardCardAdd: failure('team_board_unavailable') } });
  await unavailable.opened();
  unavailable.q('[data-pin-board]').click();
  await flush();
  assert.equal(unavailable.pin.menuItem({ choices: [WRITER_P1], source: SOURCE }).description, 'The team server cannot reach its boards right now. Try again in a moment.');
});

test('while one pin is out a second is not sent and the entry says so', async (t) => {
  const e = env(t, { answers: { boardList: boards([BOARD1, 'Launch plan']), boardCardAdd: { ok: true, rev: 9, card_id: CARD } } });
  await e.opened();
  e.hold('boardCardAdd');
  e.q('[data-pin-board]').click();
  await flush();
  assert.equal(e.pin.isBusy(), true);
  assert.equal(e.pin.menuItem({ choices: [WRITER_P1], source: SOURCE }).description, 'Wait for the last pin to finish.');
  assert.equal(await e.opened(), false, 'no list while a pin is out');
  assert.equal(e.sent('boardList').length, 1);
  e.release('boardCardAdd');
  await flush();
  assert.equal(e.sent('boardCardAdd').length, 1);
  assert.equal(e.pin.isBusy(), false);
  assert.equal(strip(e.toast()), 'Pinned to Launch plan.');
});

// ------------------------------------------------------------------ New board

test('New board… turns into a one-line name field in place; Enter creates the board and pins to it; the name field has no spellcheck', async (t) => {
  const e = env(t, { answers: { boardList: boards([BOARD1, 'Launch plan']), boardCreate: { ok: true, board: { id: NEW_BOARD, name: 'Site map', rev: 1 } }, boardCardAdd: { ok: true, rev: 2, card_id: CARD } } });
  await e.opened();
  [...e.all('[data-pin-new]')].at(-1).click();
  const field = e.q('[data-pin-name]');
  assert.ok(field, 'the field is in the list');
  assert.equal(field.getAttribute('spellcheck'), 'false');
  assert.equal(field.getAttribute('maxlength'), '200');
  assert.equal(e.doc.activeElement, field);
  assert.equal(e.all('[data-pin-new]').length, 0, 'the row is the field now');
  field.value = '  Site map  ';
  field.dispatchEvent(new e.window.Event('input', { bubbles: true }));
  assert.equal(e.key(field, 'Enter').defaultPrevented, true);
  await flush();
  assert.deepEqual(e.sent('boardCreate'), [{ team_id: OTHER, project_id: P1, name: 'Site map' }]);
  assert.deepEqual(e.sent('boardCardAdd'), [{ team_id: OTHER, project_id: P1, board_id: NEW_BOARD, source: SOURCE }]);
  assert.equal(strip(e.toast()), 'Pinned to Site map.');
  assert.equal(e.q('.team-menu--refs'), null);
});

test('an empty, too long or multi-line name is refused in the list with the Board tab’s sentence and nothing is sent; typing clears it', async (t) => {
  const e = env(t, { answers: { boardList: boards() } });
  await e.opened();
  e.q('[data-pin-new]').click();
  const type = (value) => { const f = e.q('[data-pin-name]'); f.value = value; f.dispatchEvent(new e.window.Event('input', { bubbles: true })); return f; };
  for (const value of ['   ', 'x'.repeat(201), 'one two', 'tab\there']) {
    e.key(type(value), 'Enter');
    assert.equal(e.q('[role="alert"]').textContent, 'A board name is 1 to 200 characters on one line.', JSON.stringify(value));
    assert.equal(e.q('[data-pin-name]').value, value, 'what was typed stays');
  }
  assert.equal(e.calls.filter((c) => c.method !== 'boardList').length, 0);
  type('ok');
  assert.equal(e.doc.activeElement, e.q('[data-pin-name]'));
});

test('Esc in the name field returns to the list with New board… selected and calls nothing; a second Esc closes the list', async (t) => {
  const e = env(t, { answers: { boardList: boards([BOARD1, 'Launch plan']) } });
  await e.opened();
  e.q('[data-pin-new]').click();
  e.key(e.q('[data-pin-name]'), 'Escape');
  assert.equal(e.q('[data-pin-name]'), null);
  assert.deepEqual(e.names(), ['Launch plan', 'New board…']);
  assert.equal(e.q('[data-pin-new]').getAttribute('aria-selected'), 'true');
  assert.equal(e.doc.activeElement, e.q('.team-menu--refs'));
  assert.equal(e.calls.filter((c) => c.method !== 'boardList').length, 0);
  e.key(e.q('.team-menu--refs'), 'Escape');
  assert.equal(e.q('.team-menu--refs'), null);
});

test('a refused create toasts the sentence and never sends a card; a created board whose card is refused says the card’s reason', async (t) => {
  const refused = env(t, { answers: { boardList: boards(), boardCreate: failure('team_board_limit') } });
  await refused.opened();
  refused.q('[data-pin-new]').click();
  const f = refused.q('[data-pin-name]');
  f.value = 'Plan';
  refused.key(f, 'Enter');
  await flush();
  assert.equal(refused.toast(), 'This project already has the most boards it can hold.');
  assert.equal(refused.calls.filter((c) => c.method === 'boardCardAdd').length, 0);
  const half = env(t, { answers: { boardList: boards(), boardCreate: { ok: true, board: { id: NEW_BOARD, name: 'Plan', rev: 1 } }, boardCardAdd: failure('team_message_not_found') } });
  await half.opened();
  half.q('[data-pin-new]').click();
  const g = half.q('[data-pin-name]');
  g.value = 'Plan';
  half.key(g, 'Enter');
  await flush();
  assert.equal(half.toast(), 'That message is gone, so it cannot be pinned.');
});

test('a host answer for a created board with a bad id pins nothing', async (t) => {
  const e = env(t, { answers: { boardList: boards(), boardCreate: { ok: true, board: { id: '../etc', name: 'x', rev: 1 } } } });
  await e.opened();
  e.q('[data-pin-new]').click();
  const f = e.q('[data-pin-name]');
  f.value = 'Plan';
  e.key(f, 'Enter');
  await flush();
  assert.equal(e.calls.filter((c) => c.method === 'boardCardAdd').length, 0);
  assert.equal(e.toast(), words.errorText({ reason: 'team_chat_answer_invalid' }));
});

// ------------------------------------------------------------------ the channel message menu, through the real tab

const SUB = 'chan_psub_' + P1 + '_' + 'b'.repeat(16);
const CUSTOM = 'chan_c_' + 'a'.repeat(16);
const AUDIENCE = ['member_me', 'member_dot', 'member_maya'];
const ROWS = [chatChannel({ name: 'team', topic: '', created_by: null, archived: false, archived_by: null, changes: [] }),
  chatChannel({ channel_id: CUSTOM, kind: 'channel', name: 'design', topic: '', created_by: 'member_maya', archived: false, archived_by: null, changes: [], rev: 3 }),
  chatChannel({ channel_id: 'chan_' + P1, kind: 'project', audience: AUDIENCE }),
  chatChannel({ channel_id: SUB, kind: 'project_sub', project_id: P1, name: 'palette-bugs', topic: '', created_by: 'member_maya', archived: false, archived_by: null, changes: [], audience: AUDIENCE, rev: 2 }),
  chatChannel({ channel_id: 'chan_dm_' + 'c'.repeat(64), kind: 'dm', participants: ['member_dot', 'member_me'].sort() })];
const DM = ROWS[4].channel_id;
const roles = (p1, p2 = 'admin') => listAnswer({ projects: [project(P1, 'jenny-site', p1), project(P2, 'palette-tools', p2)] });

async function openChannel(t, id, { list = roles('writer'), team = memberTeam(), answers = {} } = {}) {
  const { h } = await openProjects({ team, list, answers: {
    chatOverview: overview({ channels: ROWS, members: CHAT_PEOPLE }),
    chatHistory: (p) => ({ ok: true, has_more: false, channel_id: p.channel_id, messages: [message(1, { channel_id: p.channel_id, text: 'Keep all colours in tokens.css' }),
      message(2, { channel_id: p.channel_id, text: '', deleted: { at: '2026-11-12T10:00:00.000Z', by: 'member_dot' } })] }),
    boardList: (p) => boards([BOARD1, p.project_id === P1 ? 'Launch plan' : 'Palette']), boardCardAdd: { ok: true, rev: 5, card_id: CARD },
    boardCreate: { ok: true, board: { id: NEW_BOARD, name: 'Fresh', rev: 1 } }, ...answers } });
  t.after(h.restore);
  h.view.q('[data-team-channel="' + id + '"]').click();
  await flush();
  return h;
}
const rowOf = (h, seq = 1) => h.view.q('[data-team-region="timeline"] .team-msg[data-message-id="' + msgId(seq) + '"]');
const labelsOf = (h) => [...menu(h).querySelectorAll('.inv-context-menu-item')].map((el) => el.textContent.trim());
const pinItem = (h) => menu(h).querySelector('[data-value="pin-board"]');
const reasonOf = (h) => ((pinItem(h).querySelector('.inv-context-menu-description') || {}).textContent || '');
const openMenu = (h, seq = 1) => { rowOf(h, seq).querySelector('[data-team-msg-action="more"]').click(); return menu(h); };
const listOf = (h) => h.view.q('.team-menu--refs');

test('in a project channel and its sub-channel a writer gets Pin to board… after Copy with source; it is enabled', async (t) => {
  for (const id of ['chan_' + P1, SUB]) {
    const h = await openChannel(t, id);
    openMenu(h);
    const labels = labelsOf(h);
    assert.equal(labels[labels.indexOf('Copy with source') + 1], 'Pin to board…', id);
    assert.equal(pinItem(h).disabled, false, id);
    h.restore();
  }
});

test('greyed with its reason: a reader of the project, a read-only member, #team and a custom channel with no writable project; a direct message has none; a deleted message has none', async (t) => {
  const ONLY = 'Only writers can add to jenny-site’s boards.';
  const cases = [['chan_' + P1, { list: roles('reader') }, ONLY], [SUB, { list: roles('reader') }, ONLY],
    ['chan_' + P1, { team: memberTeam({ role: 'read_only' }) }, ONLY],
    ['chan_team', { list: roles('reader', 'reader') }, 'You have no project to pin to.'], [CUSTOM, { list: roles('reader', 'reader') }, 'You have no project to pin to.'],
    ['chan_team', { team: memberTeam({ role: 'read_only' }) }, 'You have no project to pin to.']];
  for (const [id, over, why] of cases) {
    const h = await openChannel(t, id, over);
    openMenu(h);
    assert.ok(pinItem(h), 'listed, not hidden: ' + id);
    assert.equal(pinItem(h).disabled, true, id);
    assert.equal(strip(reasonOf(h)), why, id);
    pinItem(h).click();
    await flush();
    assert.equal(listOf(h), null, 'a greyed entry opens nothing');
    assert.equal(h.sent('boardList').length, 0);
    h.restore();
  }
  const dm = await openChannel(t, DM);
  openMenu(dm);
  assert.equal(pinItem(dm), null, 'no entry in a direct conversation');
  dm.restore();
  const gone = await openChannel(t, 'chan_' + P1);
  openMenu(gone, 2);
  assert.equal(menu(gone) ? pinItem(gone) : null, null, 'not on a deleted message');
});

test('a right-click menu lists it too', async (t) => {
  const h = await openChannel(t, 'chan_' + P1);
  rowOf(h).dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 6 }));
  assert.ok(labelsOf(h).includes('Pin to board…'));
});

test('in a project channel the list is that project’s boards; choosing one sends the channel source, toasts, and Open asks the board intent', async (t) => {
  const h = await openChannel(t, 'chan_' + P1);
  const asked = [];
  h.window.rendererTeamNotify = { request: (intent) => { asked.push(intent); return true; } };
  globalThis.rendererTeamNotify = h.window.rendererTeamNotify;
  t.after(() => { delete globalThis.rendererTeamNotify; });
  openMenu(h);
  pinItem(h).click();
  await flush();
  assert.deepEqual(h.sent('boardList').map((c) => c.payload), [{ team_id: OTHER, project_id: P1 }]);
  assert.deepEqual([...listOf(h).querySelectorAll('[role="option"] .team-row__name')].map((el) => el.textContent), ['Launch plan', 'New board…']);
  assert.equal(h.view.q('.team-main').contains(listOf(h)), true, 'drawn in the channel’s main area, which a redraw of the row leaves alone');
  listOf(h).querySelector('[data-pin-board]').click();
  await flush();
  assert.deepEqual(h.sent('boardCardAdd').map((c) => c.payload), [{ team_id: OTHER, project_id: P1, board_id: BOARD1, source: { kind: 'message', channel_id: 'chan_' + P1, message_id: msgId(1) } }]);
  assert.equal(strip(h.view.q('.team-copied .inv-toast__message').textContent), 'Pinned to Launch plan.');
  h.view.q('.team-copied [data-pin-open]').click();
  assert.deepEqual(asked, [{ kind: 'board', teamId: OTHER, projectId: P1, boardId: BOARD1, cardId: CARD }]);
});

test('from #team the list is the boards of the projects the member can write, grouped by project; Esc gives the focus back to More', async (t) => {
  const h = await openChannel(t, 'chan_team', { list: roles('reader') });
  openMenu(h);
  assert.equal(pinItem(h).disabled, false, 'palette-tools is writable');
  pinItem(h).click();
  await flush();
  assert.deepEqual(h.sent('boardList').map((c) => c.payload.project_id), [P2], 'only the writable project is read');
  assert.deepEqual([...listOf(h).querySelectorAll('.team-menu__group')].map((el) => el.textContent), ['Pin to board']);
  listOf(h).dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(listOf(h), null);
  assert.equal(h.window.document.activeElement, rowOf(h).querySelector('[data-team-msg-action="more"]'));
  const both = await openChannel(t, CUSTOM);
  openMenu(both);
  pinItem(both).click();
  await flush();
  assert.deepEqual([...listOf(both).querySelectorAll('.team-menu__group')].map((el) => el.textContent), ['Pin to board', 'jenny-site', 'palette-tools']);
  listOf(both).querySelectorAll('[data-pin-board]')[1].click();
  await flush();
  assert.deepEqual(both.sent('boardCardAdd').map((c) => c.payload), [{ team_id: OTHER, project_id: P2, board_id: BOARD1, source: { kind: 'message', channel_id: CUSTOM, message_id: msgId(1) } }]);
});

test('RC-01: Pin selection to board forwards ONLY the selected excerpt in boardCardAdd', async (t) => {
  const h = await openChannel(t, 'chan_team', { list: roles('reader') });
  const row = rowOf(h);
  const textNode = row.querySelector('.team-msg__text');
  h.window.document.getSelection = () => ({ isCollapsed: false, toString: () => 'selected public part' });
  textNode.dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 12, clientY: 12 }));
  const pinSel = h.window.document.querySelector('.inv-context-menu [data-value="pin-selection"]');
  assert.ok(pinSel, 'selection context menu offers Pin selection to board…');
  pinSel.click();
  await flush();
  listOf(h).querySelector('[data-pin-board]').click();
  await flush();
  assert.deepEqual(h.sent('boardCardAdd').map((c) => c.payload), [{
    team_id: OTHER, project_id: P2, board_id: BOARD1,
    source: { kind: 'message', channel_id: 'chan_team', message_id: msgId(1) },
    excerpt: 'selected public part',
  }]);
});
