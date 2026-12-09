'use strict';

// new-test-file: a new surface (renderer/team/renderer-team-refs.js, row 223 Phase 7 change C12 "Linking things in a message"): the ref shapes the
// host accepts, the staged chips above a message's text, the line typed after a picked path and the `#` reference list. The sent chips under a
// message are tested in tests/renderer-team-ref-chips.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const refs = require('../renderer/team/renderer-team-refs');

const P1 = 'project_aaaaaaaaaaaa';
const P2 = 'project_bbbbbbbbbbbb';
const SESS = 'sess_' + 'a'.repeat(32);
const SESS2 = 'sess_' + 'b'.repeat(32);
const SESS3 = 'sess_' + 'c'.repeat(32);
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

// A page with a host element and the inventory's action button, as the Team tab has them.
function page(t) {
  const dom = new JSDOM('<body><div id="host"><textarea id="box"></textarea></div><button id="elsewhere" type="button">x</button></body>', { pretendToBeVisual: true });
  const saved = ['window', 'document', 'inventory'].map((k) => [k, globalThis[k]]);
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.inventory = { actionButton: require('../renderer/inventory/action-button') };
  t.after(() => { for (const [k, v] of saved) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; } });
  return dom;
}

// ------------------------------------------------------------------ shapes

test('cleanRef rebuilds every kind key by key in the host order and drops what the host would not read', () => {
  assert.equal(refs.REFS_MAX, 8);
  assert.deepEqual(Object.keys(refs.cleanRef({ session_id: SESS, extra: 1, kind: 'conversation' })), ['kind', 'session_id']);
  assert.deepEqual(refs.cleanRef(chat(SESS, { message_id: 'm2' })), { kind: 'conversation', session_id: SESS, message_id: 'm2' });
  assert.deepEqual(Object.keys(refs.cleanRef({ board_id: BOARD1, card_id: CARD, project_id: P1, kind: 'board' })), ['kind', 'project_id', 'board_id', 'card_id']);
  assert.deepEqual(refs.cleanRef(board()), { kind: 'board', project_id: P1, board_id: BOARD1 });
  assert.deepEqual(refs.cleanRef(decision()), { kind: 'decision', project_id: P1, decision_id: DEC1 });
  assert.deepEqual(Object.keys(refs.cleanRef({ line: 14, path: 'a/b.css', project_id: P1, kind: 'file' })), ['kind', 'project_id', 'path', 'line']);
  assert.deepEqual(refs.cleanRef(file('a/b.css', 14)), { kind: 'file', project_id: P1, path: 'a/b.css', line: 14 });
  assert.deepEqual(refs.cleanRef({ kind: 'file', project_id: P1, path: 'a.css' }), { kind: 'file', project_id: P1, path: 'a.css', line: null }, 'line is always there');
  assert.deepEqual(refs.cleanRef(message()), { kind: 'message', channel_id: 'chan_team', message_id: MSG });
  for (const channel of ['chan_project_aaaaaaaaaaaa', 'chan_dm_' + 'a'.repeat(64), 'chan_c_abcdefghijklmnop', 'chan_psub_project_aaaaaaaaaaaa_abcdefghijklmnop']) {
    assert.ok(refs.cleanRef({ kind: 'message', channel_id: channel, message_id: MSG }), channel);
  }
});

test('cleanRef answers null for any id, path or line that fails the host’s shape', () => {
  const bad = [null, undefined, 'x', 7, [], {}, { kind: 'nope' },
    chat('not a token'), chat(''), chat('x'.repeat(129)), chat(SESS, { message_id: 'bad id!' }), chat(7),
    board('board_xyz'), board(BOARD1, { card_id: 'nope' }), { kind: 'board', project_id: 'proj', board_id: BOARD1 }, { kind: 'board', project_id: P1 },
    decision('dec_lowercase0000000000000000'), decision('dec_' + '0'.repeat(25)), { kind: 'decision', project_id: P1 },
    file(''), file('a\nb'), file('a b'), file('a\u0000b'), file('x'.repeat(1025)), file('a.css', 0), file('a.css', -3), file('a.css', 1.5), file('a.css', '3'), file(7), { kind: 'file', project_id: 'p', path: 'a', line: null },
    { kind: 'message', channel_id: 'chan_nope', message_id: MSG }, { kind: 'message', channel_id: 'chan_team', message_id: 'msg_short' }, { kind: 'message', channel_id: 'chan_team' },
    { kind: 'message', channel_id: 'chan_psub_project_aaaaaaaaaaaa_abcdefghijklmnop'.padEnd(170, 'x'), message_id: MSG }];
  for (const ref of bad) assert.equal(refs.cleanRef(ref), null, JSON.stringify(ref));
  assert.ok(refs.cleanRef(file('x'.repeat(1024))), 'the host’s own bound is allowed');
});

test('sameRef compares the kind and every identifying key', () => {
  assert.equal(refs.sameRef(chat(), chat()), true);
  assert.equal(refs.sameRef(chat(), chat(SESS2)), false);
  assert.equal(refs.sameRef(chat(), chat(SESS, { message_id: 'm1' })), false, 'a chat and one of its messages are two things');
  assert.equal(refs.sameRef(board(), board(BOARD1, { card_id: CARD })), false);
  assert.equal(refs.sameRef(file('a', 3), file('a', 3)), true);
  assert.equal(refs.sameRef(file('a', 3), file('a', 4)), false);
  assert.equal(refs.sameRef(message(), message()), true);
  assert.equal(refs.sameRef(chat(), board()), false);
  assert.equal(refs.sameRef(null, chat()), false);
});

test('the kind words and plain words are exported for the wiring', () => {
  assert.deepEqual(['conversation', 'board', 'decision', 'file', 'message'].map(refs.kindWord), ['Chat', 'Board', 'Decision', 'File', 'Message']);
  assert.deepEqual(['conversation', 'board', 'decision', 'file', 'message'].map(refs.plainWord), ['a chat', 'a board', 'a decision', 'a file', 'a message']);
  assert.deepEqual(refs.chipFor('conversation', 'Token audit'), { word: 'Chat', name: 'Token audit' });
  assert.deepEqual(refs.chipFor('board', '  two\nlines  '), { word: 'Board', name: 'two lines' });
  assert.deepEqual(refs.chipFor('decision', ''), { word: 'Decision', name: 'a decision' }, 'no name: the plain word');
  assert.equal(refs.chipFor('file', 'x'.repeat(100)).name, 'x'.repeat(79) + '…');
  assert.equal(refs.FULL_TEXT, 'A message links at most 8 things.');
});

// ------------------------------------------------------------------ staged chips

test('staged: add, duplicate, invalid, full; refs() is the clean array to send and list() the draft', (t) => {
  page(t);
  let changes = 0;
  const staged = refs.createStaged({ onChange: () => { changes += 1; } });
  assert.equal(staged.add(chat(), 'Token audit'), 'added');
  assert.equal(staged.add(chat(), 'Token audit again'), 'duplicate');
  assert.equal(staged.add({ kind: 'board', project_id: 'x', board_id: 'y' }, 'Bad'), 'invalid');
  assert.equal(changes, 1, 'only the real change is told');
  assert.equal(staged.add(board(), 'Launch plan'), 'added');
  assert.equal(staged.add(file('a.css'), 'a.css'), 'added');
  assert.equal(staged.add(file('a.css', 9), 'a.css'), 'duplicate', 'one chip per file, whatever the line');
  assert.deepEqual(staged.refs(), [chat(), board(), file('a.css')]);
  assert.deepEqual(staged.list(), [{ ref: chat(), label: 'Token audit' }, { ref: board(), label: 'Launch plan' }, { ref: file('a.css'), label: 'a.css' }]);
  assert.equal(staged.full(), false);
  for (let i = 0; i < 5; i += 1) assert.equal(staged.add(chat('sess_n' + i), 'chat ' + i), 'added');
  assert.equal(staged.full(), true);
  const before = changes;
  assert.equal(staged.add(decision(), 'A ninth'), 'full');
  assert.equal(staged.refs().length, 8);
  assert.equal(changes, before, 'a ninth changes nothing');
  assert.equal(staged.add(chat(), 'dup when full'), 'duplicate', 'a duplicate is a duplicate even when full');
});

test('staged: remove, clear, restore (drops what is not clean, cuts at max, drops repeats)', (t) => {
  page(t);
  let changes = 0;
  const staged = refs.createStaged({ max: 3, onChange: () => { changes += 1; } });
  staged.restore([{ ref: chat(), label: 'one' }, { ref: { kind: 'board' }, label: 'bad' }, null, { ref: chat(), label: 'again' }, { ref: board(), label: 'two' },
    { ref: decision(), label: 'three\nlines' }, { ref: file('a'), label: 'four' }]);
  assert.deepEqual(staged.list(), [{ ref: chat(), label: 'one' }, { ref: board(), label: 'two' }, { ref: decision(), label: 'three lines' }]);
  assert.equal(staged.full(), true);
  assert.equal(staged.add(file('a'), 'x'), 'full');
  assert.equal(staged.remove(7), false);
  assert.equal(staged.remove(-1), false);
  assert.equal(staged.remove(1), true);
  assert.deepEqual(staged.refs(), [chat(), decision()]);
  staged.restore('nope');
  assert.deepEqual(staged.refs(), [], 'a draft that is not a list restores nothing');
  staged.add(chat(), 'a');
  const before = changes;
  staged.clear();
  assert.deepEqual(staged.refs(), []);
  assert.equal(changes, before + 1);
  staged.clear();
  assert.equal(changes, before + 1, 'clearing nothing tells no one');
});

test('staged: setLine sets and clears the line of the File chip with that path', (t) => {
  page(t);
  let changes = 0;
  const staged = refs.createStaged({ onChange: () => { changes += 1; } });
  staged.add(file('src/a.css'), 'a.css');
  staged.add(file('src/b.css'), 'b.css');
  assert.equal(staged.setLine('src/a.css', 14), true);
  assert.deepEqual(staged.refs()[0], file('src/a.css', 14));
  assert.equal(staged.setLine('src/a.css', 14), false, 'no change');
  assert.equal(staged.setLine('src/nothing.css', 3), false);
  assert.equal(staged.setLine('src/a.css', 0), false, 'not a line');
  assert.equal(staged.setLine('src/a.css', 'x'), false);
  assert.equal(staged.setLine('src/a.css', null), true);
  assert.deepEqual(staged.refs()[0], file('src/a.css', null));
  assert.equal(changes, 4);
  staged.add(chat(), 'chat');
  assert.equal(staged.setLine(SESS, 3), false, 'only a File chip has a line');
});

test('staged html: kind word, name (one line, cut at 80, escaped), file path:line, a remove button per chip', (t) => {
  const dom = page(t);
  const staged = refs.createStaged({});
  assert.equal(staged.html(), '', 'no chips, no markup');
  staged.add(chat(), '<img src=x onerror=alert(1)>');
  staged.add(board(), 'x'.repeat(120));
  staged.add(decision(), 'two\nlines');
  staged.add(file('src/tokens.css'), 'tokens.css');
  staged.setLine('src/tokens.css', 14);
  staged.add(message(), '');
  const holder = dom.window.document.createElement('div');
  holder.innerHTML = staged.html();
  const root = holder.firstElementChild;
  assert.equal(root.className, 'team-refs');
  assert.equal(root.querySelector('img'), null, 'a name is text');
  const chips = [...root.querySelectorAll('.team-ref')];
  assert.deepEqual(chips.map((c) => c.querySelector('.team-ref__kind').textContent), ['Chat', 'Board', 'Decision', 'File', 'Message']);
  assert.deepEqual(chips.map((c) => c.querySelector('.team-ref__name').textContent), ['<img src=x onerror=alert(1)>', 'x'.repeat(79) + '…', 'two lines', 'tokens.css:14', 'a message']);
  assert.ok(chips.every((c) => c.querySelector('.team-ref__name').getAttribute('dir') === 'auto'));
  const removes = [...root.querySelectorAll('[data-ref-remove]')];
  assert.deepEqual(removes.map((b) => b.dataset.refRemove), ['0', '1', '2', '3', '4']);
  assert.equal(removes[3].getAttribute('aria-label'), 'Remove tokens.css:14');
  assert.equal(removes[3].getAttribute('title'), 'Remove tokens.css:14');
  assert.equal(removes[0].tagName, 'BUTTON');
});

// ------------------------------------------------------------------ the line after a picked path

test('lineAfter reads :14 and :14-20 right after the inserted path (the first line of a range), else null', () => {
  const text = 'See src/a.css:14 for it';
  assert.deepEqual(refs.lineAfter(text, 16, 'src/a.css'), { line: 14 });
  assert.deepEqual(refs.lineAfter(text, text.length, 'src/a.css'), { line: 14 }, 'the caret may be further on');
  assert.equal(refs.lineAfter(text, 12, 'src/a.css'), null, 'the caret is inside the digits');
  assert.deepEqual(refs.lineAfter('src/a.css:14-20', 15, 'src/a.css'), { line: 14 });
  assert.deepEqual(refs.lineAfter('src/a.css:14-', 13, 'src/a.css'), { line: 14 });
  assert.deepEqual(refs.lineAfter('src/a.css:1', 11, 'src/a.css'), { line: 1 });
  assert.equal(refs.lineAfter('src/a.css 14', 12, 'src/a.css'), null);
  assert.equal(refs.lineAfter('src/a.css:', 10, 'src/a.css'), null);
  assert.equal(refs.lineAfter('src/a.css:0', 11, 'src/a.css'), null, 'line 0 is not a line');
  assert.equal(refs.lineAfter('src/a.css:1234567', 17, 'src/a.css'), null, 'at most six digits');
  assert.deepEqual(refs.lineAfter('src/a.css:123456', 16, 'src/a.css'), { line: 123456 });
  assert.equal(refs.lineAfter('src/a.css:14', 5, 'src/a.css'), null, 'the caret is before the digits');
  assert.equal(refs.lineAfter('src/a.css', 9, 'src/a.css'), null);
  assert.equal(refs.lineAfter('xsrc/a.css:14', 13, 'src/a.css'), null, 'the path is the word that was inserted');
  assert.deepEqual(refs.lineAfter('src/a.css:3 and src/a.css:9', 27, 'src/a.css'), { line: 9 }, 'the last one the caret has passed');
  assert.equal(refs.lineAfter('', 0, 'src/a.css'), null);
  assert.equal(refs.lineAfter('a', 1, ''), null);
  assert.equal(refs.lineAfter(null, 0, 'a'), null);
});

// ------------------------------------------------------------------ the # list

const PROJECTS = [{ id: P1, name: 'jenny-site', role: 'writer' }, { id: P2, name: 'palette-tools', role: 'admin' }];
const CHATS = {
  [P1]: [{ session_id: SESS, title: 'Release notes colours', status: 'active' }, { session_id: SESS2, title: 'Token audit', status: 'needs_review' }],
  [P2]: [{ session_id: SESS3, title: 'Contrast checker', status: 'resolved' }],
};
const BOARDS = { [P1]: [[BOARD1, 'Launch plan']], [P2]: [[BOARD2, 'Palette']] };
const DECISIONS = { [P1]: [{ id: DEC1, title: 'Colours live in tokens.css only', archived: false }], [P2]: [{ id: DEC2, title: 'Old rule', archived: true }] };

function listEnv(t, over = {}) {
  const dom = page(t);
  const doc = dom.window.document;
  const calls = [];
  const decisionCalls = [];
  const picks = [];
  const backs = [];
  let now = 1000;
  const boardAnswer = over.boardList || ((payload) => ({ ok: true, boards: (BOARDS[payload.project_id] || []).map(([id, name]) => ({ id, name })) }));
  const list = refs.createList({ teamId: 'team_1', host: () => doc.getElementById('host'), clock: () => now,
    projects: () => over.projects || PROJECTS,
    conversations: (id) => (over.chats || CHATS)[id] || [],
    decisions: async (id) => { decisionCalls.push(id); return Object.hasOwn(over, 'decisions') ? over.decisions(id) : (DECISIONS[id] || []); },
    call: async (method, payload) => { calls.push({ method, payload }); return typeof boardAnswer === 'function' ? boardAnswer(payload) : boardAnswer; } });
  t.after(() => list.dispose());
  const box = doc.getElementById('box');
  const open = (extra = {}) => list.open({ anchor: box, query: '', here: { projectId: P1, sessionId: SESS }, onPick: (ref, label) => picks.push({ ref, label }), back: () => backs.push('back'), ...extra });
  const key = (name, extra = {}) => { const event = new dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...extra }); const took = list.key(event); return { took, event }; };
  const q = (selector) => doc.querySelector(selector);
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const names = () => all('[role="option"] .team-row__name').map((el) => el.textContent);
  const notes = () => all('[role="option"]').map((el) => (el.querySelector('.team-row__note') || { textContent: '' }).textContent);
  const selected = () => all('[role="option"]').findIndex((el) => el.getAttribute('aria-selected') === 'true');
  return { dom, doc, list, calls, decisionCalls, picks, backs, box, open, key, q, all, names, notes, selected, tick: (ms) => { now += ms; } };
}

test('the list is a listbox with Project Chats, Boards, Decisions in that order; here first, each other project’s rows note their project', async (t) => {
  const e = listEnv(t);
  assert.equal(e.open(), true);
  await flush();
  const el = e.q('.team-menu.team-menu--refs');
  assert.ok(el);
  assert.equal(el.getAttribute('role'), 'listbox');
  assert.equal(el.getAttribute('aria-label'), 'Chats, boards and decisions');
  assert.deepEqual(e.all('.team-menu__group').map((g) => g.textContent), ['Project Chats', 'Boards', 'Decisions']);
  assert.ok(e.all('.team-menu__group').every((g) => g.getAttribute('role') === 'presentation' && g.tabIndex !== 0));
  assert.deepEqual(e.names(), ['Release notes colours', 'Token audit', 'Contrast checker', 'Launch plan', 'Palette', 'Colours live in tokens.css only', 'Old rule']);
  assert.deepEqual(e.notes(), ['this chat', 'needs review', 'resolved · palette-tools', '', 'palette-tools', '', 'archived · palette-tools']);
  assert.ok(e.all('[role="option"]').every((o) => o.hasAttribute('aria-selected')));
  assert.equal(e.selected(), 0, 'the first row is selected');
  assert.equal(el.getAttribute('aria-activedescendant'), e.all('[role="option"]')[0].id);
});

test('with here in the second project its rows come first; with no project every readable project is listed, each noting its project', async (t) => {
  const e = listEnv(t);
  e.open({ here: { projectId: P2, sessionId: null } });
  await flush();
  assert.deepEqual(e.names(), ['Contrast checker', 'Release notes colours', 'Token audit', 'Palette', 'Launch plan', 'Old rule', 'Colours live in tokens.css only']);
  assert.deepEqual(e.notes(), ['resolved', 'jenny-site', 'needs review · jenny-site', '', 'jenny-site', 'archived', 'jenny-site']);
  e.list.close();
  e.open({ here: { projectId: null, sessionId: null } });
  await flush();
  assert.deepEqual(e.names(), ['Release notes colours', 'Token audit', 'Contrast checker', 'Launch plan', 'Palette', 'Colours live in tokens.css only', 'Old rule']);
  assert.deepEqual(e.notes(), ['jenny-site', 'needs review · jenny-site', 'resolved · palette-tools', 'jenny-site', 'palette-tools', 'jenny-site', 'archived · palette-tools']);
});

test('nothing at all shows one disabled row; an empty group is left out', async (t) => {
  const e = listEnv(t, { chats: {}, boardList: { ok: true, boards: [] }, decisions: () => [] });
  e.open();
  await flush();
  assert.deepEqual(e.names(), ['Nothing to link yet.']);
  assert.equal(e.q('[role="option"]').getAttribute('aria-disabled'), 'true');
  assert.equal(e.all('.team-menu__group').length, 0);
  assert.equal(e.key('Enter').took, false, 'nothing to pick: the key is the box’s');
  assert.deepEqual(e.picks, []);
  const some = listEnv(t, { boardList: { ok: true, boards: [] }, decisions: () => [] });
  some.open();
  await flush();
  assert.deepEqual(some.all('.team-menu__group').map((g) => g.textContent), ['Project Chats'], 'no boards, no decisions: those groups are not drawn');
});

test('filter narrows by the typed word on the name or the project’s name, case-insensitively, and selects the first row', async (t) => {
  const e = listEnv(t);
  e.open();
  await flush();
  e.key('ArrowDown');
  e.list.filter('TOKEN');
  assert.deepEqual(e.names(), ['Token audit', 'Colours live in tokens.css only']);
  assert.equal(e.selected(), 0);
  e.list.filter('palette');
  assert.deepEqual(e.names(), ['Contrast checker', 'Palette', 'Old rule'], 'the project name matches too');
  e.list.filter('#colours');
  assert.deepEqual(e.names(), ['Release notes colours', 'Colours live in tokens.css only'], 'a leading # is ignored');
  e.list.filter('zzz');
  assert.deepEqual(e.names(), ['Nothing to link yet.']);
  e.list.filter('');
  assert.equal(e.names().length, 7);
});

test('at most 50 rows in all, names one line, cut and escaped, bad rows dropped', async (t) => {
  const many = Array.from({ length: 70 }, (_x, i) => ({ session_id: 'sess_c' + i, title: 'Chat ' + i, status: 'active' }));
  const e = listEnv(t, { chats: { [P1]: many } });
  e.open();
  await flush();
  assert.equal(e.names().length, 50);
  assert.equal(e.all('.team-menu__group').length, 1, 'the chats used the rows; the later groups do not fit');
  e.list.close();
  const hostile = listEnv(t, { chats: { [P1]: [{ session_id: SESS, title: '<img src=x onerror=alert(1)>', status: 'active' }, { session_id: 'bad id', title: 'bad', status: 'active' },
    { session_id: SESS2, title: 'x'.repeat(120), status: 'active' }, { session_id: SESS3, title: 'a\nb', status: 'weird' }, null, { session_id: 'sess_d', title: 7 }] } });
  hostile.open();
  await flush();
  assert.equal(hostile.q('.team-menu--refs img'), null);
  assert.deepEqual(hostile.names().slice(0, 4), ['<img src=x onerror=alert(1)>', 'x'.repeat(79) + '…', 'a b', 'Untitled chat']);
  assert.equal(hostile.names().includes('bad'), false);
});

test('keys: Down, Up, Home, End move; Enter and Tab pick a clean ref and its one-line label; Esc closes and calls back; other keys are not taken', async (t) => {
  const e = listEnv(t);
  e.open();
  await flush();
  assert.equal(e.key('ArrowDown').took, true);
  assert.equal(e.selected(), 1);
  assert.equal(e.key('End').took, true);
  assert.equal(e.selected(), 6);
  assert.equal(e.key('ArrowDown').took, true);
  assert.equal(e.selected(), 0, 'wraps');
  e.key('ArrowUp');
  assert.equal(e.selected(), 6);
  e.key('Home');
  assert.equal(e.selected(), 0);
  const typed = e.key('a');
  assert.equal(typed.took, false);
  assert.equal(typed.event.defaultPrevented, false);
  const down = e.key('ArrowDown');
  assert.equal(down.event.defaultPrevented, true);
  assert.equal(e.key('Enter', { ctrlKey: true }).took, false, 'a chorded key is the box’s');
  assert.equal(e.key('Enter').took, true);
  assert.deepEqual(e.picks, [{ ref: chat(SESS2), label: 'Token audit' }]);
  assert.equal(e.list.isOpen(), false);
  assert.equal(e.q('.team-menu--refs'), null);
  assert.deepEqual(e.backs, [], 'a pick leaves the focus to the caller');
  assert.equal(e.key('Enter').took, false, 'closed: nothing is taken');
  e.open();
  await flush();
  e.key('End');
  e.key('Tab');
  assert.deepEqual(e.picks.at(-1), { ref: { kind: 'decision', project_id: P2, decision_id: DEC2 }, label: 'Old rule' });
  e.open();
  await flush();
  assert.equal(e.key('Escape').took, true);
  assert.equal(e.list.isOpen(), false);
  assert.deepEqual(e.backs, ['back']);
  assert.equal(e.picks.length, 2);
});

test('a board and a decision pick give their own clean refs; a click picks; a press outside closes without back()', async (t) => {
  const e = listEnv(t);
  e.open();
  await flush();
  e.all('[role="option"]')[3].dispatchEvent(new e.dom.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(e.picks[0], { ref: board(), label: 'Launch plan' });
  e.open();
  await flush();
  e.all('[role="option"]')[5].dispatchEvent(new e.dom.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(e.picks[1], { ref: decision(), label: 'Colours live in tokens.css only' });
  e.open();
  await flush();
  e.q('.team-menu__group').dispatchEvent(new e.dom.window.MouseEvent('click', { bubbles: true }));
  assert.equal(e.list.isOpen(), true, 'a group label is not a choice');
  e.doc.getElementById('elsewhere').dispatchEvent(new e.dom.window.Event('pointerdown', { bubbles: true }));
  assert.equal(e.list.isOpen(), false);
  assert.deepEqual(e.backs, []);
  assert.equal(e.picks.length, 2);
});

test('nothing is read until open; one boardList call per project within 60 s; a refusal is remembered as no boards for 60 s', async (t) => {
  const e = listEnv(t);
  await flush();
  assert.deepEqual(e.calls, []);
  assert.deepEqual(e.decisionCalls, []);
  e.open();
  await flush();
  assert.deepEqual(e.calls.map((c) => c.payload), [{ team_id: 'team_1', project_id: P1 }, { team_id: 'team_1', project_id: P2 }]);
  assert.equal(e.calls[0].method, 'boardList');
  assert.deepEqual(e.decisionCalls, [P1, P2]);
  e.list.close();
  e.tick(59_000);
  e.open();
  await flush();
  assert.equal(e.calls.length, 2, 'remembered');
  assert.equal(e.decisionCalls.length, 2);
  e.list.close();
  e.tick(2000);
  e.open();
  await flush();
  assert.equal(e.calls.length, 4, 'after a minute it asks again');

  const refused = listEnv(t, { boardList: { ok: false, error: { reason: 'team_board_unavailable' } } });
  refused.open();
  await flush();
  assert.deepEqual(refused.names(), ['Release notes colours', 'Token audit', 'Contrast checker', 'Colours live in tokens.css only', 'Old rule'], 'no boards');
  assert.equal(refused.calls.length, 2);
  refused.list.close();
  refused.open();
  await flush();
  assert.equal(refused.calls.length, 2, 'a refusal is not asked again within a minute');
  refused.list.close();
  refused.tick(61_000);
  refused.open();
  await flush();
  assert.equal(refused.calls.length, 4);
});

test('at most 12 projects are read; the project the box is in is read first; a throwing call and a bad answer are no boards', async (t) => {
  const twenty = Array.from({ length: 20 }, (_x, i) => ({ id: 'project_p' + String(i).padStart(2, '0'), name: 'P' + i, role: 'writer' }));
  const e = listEnv(t, { projects: twenty, chats: {}, decisions: () => [] });
  e.open({ here: { projectId: 'project_p15', sessionId: null } });
  await flush();
  assert.equal(e.calls.length, 12);
  assert.equal(e.calls[0].payload.project_id, 'project_p15');
  const odd = listEnv(t, { boardList: (payload) => { if (payload.project_id === P1) throw new Error('boom'); return { ok: true, boards: [{ id: 'not-a-board', name: 'bad' }, { id: BOARD2, name: 7 }, { id: BOARD2, name: 'Fine' }] }; } });
  odd.open();
  await flush();
  assert.deepEqual(odd.names().filter((n) => ['Fine', 'Launch plan'].includes(n)), ['Fine']);
});

test('rows draw at once from what is held; boards and decisions arrive later and the list redraws keeping the selection by identity', async (t) => {
  let release = null;
  const e = listEnv(t, { boardList: (payload) => new Promise((resolve) => { release = () => resolve({ ok: true, boards: [{ id: BOARD1, name: 'Launch plan' }] }); }) });
  e.open();
  assert.deepEqual(e.names(), ['Release notes colours', 'Token audit', 'Contrast checker'], 'chats at once');
  e.key('ArrowDown');
  e.key('ArrowDown');
  assert.equal(e.names()[e.selected()], 'Contrast checker');
  await flush();
  assert.ok(e.names().includes('Colours live in tokens.css only'), 'decisions arrived');
  assert.equal(e.names()[e.selected()], 'Contrast checker', 'the same row is selected');
  assert.ok(typeof release === 'function');
  release();
  await flush();
  assert.ok(e.names().includes('Launch plan'));
  assert.equal(e.names()[e.selected()], 'Contrast checker');
  e.list.close();
  release();
  await flush();
  assert.equal(e.q('.team-menu--refs'), null, 'a read that lands after close draws nothing');
});

test('open filters by the query it is given; opening again replaces the list; dispose removes it', async (t) => {
  const e = listEnv(t);
  e.open({ query: 'audit' });
  await flush();
  assert.deepEqual(e.names(), ['Token audit']);
  e.open({ query: '' });
  await flush();
  assert.equal(e.all('.team-menu--refs').length, 1);
  e.list.dispose();
  assert.equal(e.q('.team-menu--refs'), null);
  assert.equal(e.open(), false, 'a disposed list does not open');
});
