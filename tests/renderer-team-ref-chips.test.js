'use strict';

// new-test-file: a new surface (renderer/team/renderer-team-ref-chips.js, row 223 Phase 7 change C12): the chips under a sent message, their names
// resolved on this PC, the "cannot open" forms and the intents a click asks the Team tab for. The shapes, the staged chips and the # list are
// tested in tests/renderer-team-refs.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const chips = require('../renderer/team/renderer-team-ref-chips');
const refsModule = require('../renderer/team/renderer-team-refs');

const P1 = 'project_aaaaaaaaaaaa';
const P2 = 'project_bbbbbbbbbbbb';
const SESS = 'sess_' + 'a'.repeat(32);
const SESS2 = 'sess_' + 'b'.repeat(32);
const BOARD1 = 'board_00000000-0000-0000-0000-000000000001';
const BOARD2 = 'board_00000000-0000-0000-0000-000000000002';
const CARD = '11111111-1111-1111-1111-111111111111';
const DEC1 = 'dec_' + '0'.repeat(25) + '1';
const DEC2 = 'dec_' + '0'.repeat(25) + '2';
const MSG = 'msg_' + '0'.repeat(25) + '1';
const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

const chat = (id = SESS, extra = {}) => ({ kind: 'conversation', session_id: id, ...extra });
const board = (id = BOARD1, extra = {}) => ({ kind: 'board', project_id: P1, board_id: id, ...extra });
const decision = (id = DEC1) => ({ kind: 'decision', project_id: P1, decision_id: id });
const file = (path = 'src/a.css', line = null) => ({ kind: 'file', project_id: P1, path, line });
const message = () => ({ kind: 'message', channel_id: 'chan_team', message_id: MSG });

function env(t, over = {}) {
  const dom = new JSDOM('<body><div id="log"></div></body>', { pretendToBeVisual: true });
  const doc = dom.window.document;
  const requests = [];
  const boardReads = [];
  const decisionReads = [];
  const state = { changes: 0, now: 1000 };
  const titles = over.titles || { [SESS]: 'Token audit' };
  const sent = chips.createSent({ teamId: 'team_1', clock: () => state.now,
    projects: () => over.projects || [{ id: P1, name: 'jenny-site', role: 'writer' }],
    conversationTitle: (id) => titles[id] || '',
    boards: async (id) => { boardReads.push(id); return Object.hasOwn(over, 'boards') ? over.boards : [{ id: BOARD1, name: 'Launch plan' }]; },
    decisions: async (id) => { decisionReads.push(id); return Object.hasOwn(over, 'decisions') ? over.decisions : [{ id: DEC1, title: 'Colours live in tokens.css only', archived: false }]; },
    notify: () => ({ request: (intent) => { requests.push(intent); return true; } }),
    onChange: () => { state.changes += 1; } });
  t.after(() => sent.dispose());
  const draw = (list) => { doc.getElementById('log').innerHTML = sent.html(list); return [...doc.querySelectorAll('.team-ref')]; };
  const texts = (els) => els.map((c) => c.querySelector('.team-ref__kind').textContent + '|' + c.querySelector('.team-ref__name').textContent);
  return { dom, doc, sent, requests, boardReads, decisionReads, state, draw, texts };
}

test('rendererTeamRefs.createSent is this module’s createSent', () => {
  assert.equal(refsModule.createSent, chips.createSent);
});

test('html: nothing for no refs; a chip per clean ref (at most 8), the unclean left out; each a link with its index', (t) => {
  const e = env(t);
  assert.equal(e.sent.html([]), '');
  assert.equal(e.sent.html(undefined), '');
  assert.equal(e.sent.html('nope'), '');
  assert.equal(e.sent.html([{ kind: 'board' }, null]), '');
  const els = e.draw([chat(), { kind: 'bad' }, file('src/a.css', 14), message()]);
  assert.equal(e.doc.querySelector('.team-refs').className, 'team-refs');
  assert.equal(els.length, 3);
  assert.deepEqual(els.map((c) => c.getAttribute('role')), ['link', 'link', 'link']);
  assert.deepEqual(els.map((c) => c.getAttribute('tabindex')), ['0', '0', '0']);
  assert.deepEqual(els.map((c) => c.dataset.refOpen), ['0', '1', '2'], 'the index counts the clean refs');
  assert.deepEqual(e.texts(els), ['Chat|Token audit', 'File|src/a.css:14', 'Message|a message']);
  const nine = Array.from({ length: 12 }, (_x, i) => chat('sess_x' + i));
  assert.equal(e.draw(nine).length, 8);
});

test('a board’s name and a decision’s title come from the reads; until they arrive the plain word shows, and onChange is told once', async (t) => {
  const e = env(t);
  const list = [board(), decision(), board(BOARD1, { card_id: CARD })];
  assert.deepEqual(e.texts(e.draw(list)), ['Board|a board', 'Decision|a decision', 'Board|a board']);
  assert.equal(e.state.changes, 0);
  await flush();
  assert.equal(e.state.changes, 1, 'once for the names that arrived together');
  assert.deepEqual(e.boardReads, [P1]);
  assert.deepEqual(e.decisionReads, [P1]);
  assert.deepEqual(e.texts(e.draw(list)), ['Board|Launch plan', 'Decision|Colours live in tokens.css only', 'Board|Launch plan']);
  await flush();
  assert.equal(e.state.changes, 1, 'drawing again with known names asks for nothing');
  assert.deepEqual(e.boardReads, [P1]);
});

test('names are re-read after a minute and onChange is told only when something changed', async (t) => {
  const e = env(t);
  e.draw([board()]);
  await flush();
  assert.equal(e.state.changes, 1);
  e.state.now += 61_000;
  assert.deepEqual(e.texts(e.draw([board()])), ['Board|Launch plan'], 'the old name shows while it asks again');
  await flush();
  assert.equal(e.boardReads.length, 2);
  assert.equal(e.state.changes, 1, 'the same names: no redraw asked for');
});

test('a ref the viewer cannot read shows as “a … you cannot open”, aria-disabled and with no data-ref-open', async (t) => {
  const e = env(t, { boards: null, decisions: [{ id: DEC2, title: 'Another', archived: false }] });
  const list = [chat(SESS2), { kind: 'board', project_id: P2, board_id: BOARD1 }, board(), decision(), file('a.css', null), { ...file('b.css'), project_id: P2 }, message()];
  e.draw(list);
  await flush();
  const els = e.draw(list);
  assert.deepEqual(e.texts(els), ['Chat|a chat you cannot open', 'Board|a board you cannot open', 'Board|a board you cannot open', 'Decision|a decision you cannot open',
    'File|a.css', 'File|a file you cannot open', 'Message|a message']);
  assert.deepEqual(els.map((c) => c.getAttribute('aria-disabled')), ['true', 'true', 'true', 'true', null, 'true', null]);
  assert.deepEqual(els.map((c) => c.hasAttribute('data-ref-open')), [false, false, false, false, true, false, true]);
  assert.deepEqual(e.boardReads, [P1], 'a project the viewer cannot read is never asked about');
  const none = e.sent.activate(els[0]);
  assert.equal(none, false);
  assert.equal(e.requests.length, 0, 'a chip that cannot open does nothing');
});

test('a board or decision that is not in a read that succeeded is a thing the viewer cannot open', async (t) => {
  const e = env(t, { boards: [{ id: BOARD2, name: 'Other' }], decisions: [] });
  e.draw([board(), decision()]);
  await flush();
  assert.deepEqual(e.texts(e.draw([board(), decision()])), ['Board|a board you cannot open', 'Decision|a decision you cannot open']);
});

test('activate asks the Team tab for the right intent for each kind (the shapes rendererTeamNotify already runs)', async (t) => {
  const e = env(t);
  const list = [chat(), chat(SESS, { message_id: 'm2' }), file('src/a.css', 14), file('src/b.css'), board(), board(BOARD1, { card_id: CARD }), decision(), message()];
  e.draw(list);
  await flush();
  const els = e.draw(list);
  const results = els.map((c) => e.sent.activate(c));
  assert.deepEqual(results, list.map(() => true));
  assert.deepEqual(e.requests, [
    { kind: 'conversation', teamId: 'team_1', sessionId: SESS },
    { kind: 'conversation', teamId: 'team_1', sessionId: SESS, messageId: 'm2' },
    { kind: 'files', teamId: 'team_1', projectId: P1, path: 'src/a.css', line: 14 },
    { kind: 'files', teamId: 'team_1', projectId: P1, path: 'src/b.css' },
    { kind: 'board', teamId: 'team_1', projectId: P1, boardId: BOARD1 },
    { kind: 'board', teamId: 'team_1', projectId: P1, boardId: BOARD1, cardId: CARD },
    { kind: 'project', teamId: 'team_1', projectId: P1, view: 'settings', section: 'decisions', decisionId: DEC1 },
    { kind: 'open', teamId: 'team_1', channelId: 'chan_team', messageId: MSG },
  ]);
});

test('activate takes the click on a chip’s inner span, and answers false for a target that is no chip or for a notify that is missing', async (t) => {
  const e = env(t);
  const els = e.draw([chat()]);
  assert.equal(e.sent.activate(els[0].querySelector('.team-ref__name')), true);
  assert.equal(e.sent.activate(e.doc.getElementById('log')), false);
  assert.equal(e.sent.activate(null), false);
  const tampered = e.draw([chat()])[0];
  tampered.setAttribute('data-ref', '{"kind":"conversation","session_id":"not a token"}');
  const before = e.requests.length;
  assert.equal(e.sent.activate(tampered), false, 'the ref is checked again before it is asked for');
  assert.equal(e.requests.length, before);
  const mute = chips.createSent({ teamId: 'team_1', projects: () => [], conversationTitle: () => 'x', boards: async () => null, decisions: async () => null, notify: () => null });
  const el = e.doc.getElementById('log');
  el.innerHTML = mute.html([chat()]);
  assert.equal(mute.activate(el.querySelector('.team-ref')), false);
  mute.dispose();
});

test('a hostile name is one line, cut and escaped; ids never reach markup except as escaped attribute text', async (t) => {
  const e = env(t, { titles: { [SESS]: '<img src=x onerror=alert(1)>\nsecond line' }, boards: [{ id: BOARD1, name: '"><script>alert(1)</script>' + 'x'.repeat(120) }] });
  e.draw([chat(), board()]);
  await flush();
  const els = e.draw([chat(), board()]);
  assert.equal(e.doc.querySelector('.team-refs img'), null);
  assert.equal(e.doc.querySelector('.team-refs script'), null);
  assert.equal(els[0].querySelector('.team-ref__name').textContent, '<img src=x onerror=alert(1)> second line');
  assert.equal(els[1].querySelector('.team-ref__name').textContent.length, 80);
  assert.ok(els.every((c) => c.querySelector('.team-ref__name').getAttribute('dir') === 'auto'));
});

test('dispose stops late names from calling onChange', async (t) => {
  const e = env(t);
  e.draw([board()]);
  e.sent.dispose();
  await flush();
  assert.equal(e.state.changes, 0);
});

test('createReads: one read per project within a minute for boards and decisions, a refusal remembered, bad rows dropped', async (t) => {
  let now = 0;
  const calls = [];
  let answer = { ok: true, boards: [{ id: BOARD1, name: 'A' }, { id: 'nope', name: 'bad' }, null] };
  const decisionCalls = [];
  const reads = refsModule.createReads({ teamId: 'team_1', clock: () => now, call: async (method, payload) => { calls.push({ method, payload }); return answer; },
    decisions: async (id) => { decisionCalls.push(id); return [{ id: DEC1, title: 'T', archived: true }, { id: 'bad', title: 'x' }, { id: DEC2, title: '', archived: false }]; } });
  const [a, b] = await Promise.all([reads.boards(P1), reads.boards(P1)]);
  assert.deepEqual(a, [{ id: BOARD1, name: 'A' }]);
  assert.equal(b, a, 'concurrent asks share one read');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { method: 'boardList', payload: { team_id: 'team_1', project_id: P1 } });
  assert.deepEqual(await reads.decisions(P1), [{ id: DEC1, title: 'T', archived: true }, { id: DEC2, title: 'Untitled decision', archived: false }]);
  await reads.decisions(P1);
  assert.equal(decisionCalls.length, 1);
  assert.equal(await reads.boards('not a project'), null);
  assert.equal(calls.length, 1);
  answer = { ok: false };
  now = 61_000;
  assert.equal(await reads.boards(P1), null, 'a refusal is no boards');
  answer = { ok: true, boards: [] };
  now = 100_000;
  assert.equal(await reads.boards(P1), null, 'and is remembered');
  now = 122_000;
  assert.deepEqual(await reads.boards(P1), []);
  assert.equal(calls.length, 3);
  t.after(() => {});
});

// Live gate run 2026-12-08 (P3-3): right after "Continue in Project Chat" the chip named a chat the list did not hold yet and read "a chat you
// cannot open" until the channel was opened again. A list that arrives later re-resolves it.
test('a chat chip the list does not hold yet re-resolves when the list updates (listChanged), and only then', (t) => {
  const titles = {};
  const e = env(t, { titles });
  const list = [chat(SESS2)];
  assert.deepEqual(e.texts(e.draw(list)), ['Chat|a chat you cannot open']);
  assert.equal(e.sent.listChanged(), false, 'a list update that still lacks the chat redraws nothing');
  assert.equal(e.state.changes, 0);
  titles[SESS2] = 'Palette plan';
  assert.equal(e.sent.listChanged(), true, 'the chat arrived: a redraw is asked for');
  assert.equal(e.state.changes, 1);
  assert.deepEqual(e.texts(e.draw(list)), ['Chat|Palette plan']);
  assert.equal(e.sent.listChanged(), false, 'nothing is waiting any more');
  assert.equal(e.state.changes, 1);
});

test('a chip still unknown after the list updated stays “a chat you cannot open”, aria-disabled', (t) => {
  const e = env(t, { titles: {} });
  const els = e.draw([chat(SESS2)]);
  e.sent.listChanged();
  assert.deepEqual(e.texts(e.draw([chat(SESS2)])), ['Chat|a chat you cannot open']);
  assert.equal(els[0].getAttribute('aria-disabled'), 'true');
  assert.equal(e.state.changes, 0);
});
