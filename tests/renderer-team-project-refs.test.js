'use strict';

// new-test-file: renderer-team-project-refs.js is a new module (row 223 Phase 7, C12 and C14): links (`#` and the File chips of `@`) in
// a Project Chat's box, the chips under a sent teammate message, "Reply in #channel" staging a chip, and the Board chip in the box's
// bar; with the leftovers of the same files (L41 author markup, L74.8 receipt foot, the `@` list's containment check, the files
// `line` and board `cardId` pass-through). The conversation is mounted over a fake project store whose every call must pass main's
// own payload check; the conversation suites' helper has no team-wide project list, which links need.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { P1, P2, S1, S2, S3, OTHER, DOT, MAYA, LENA, message, snapshot, members, flush, openProjects } = require('./helpers/team-project-renderer-host');
const { inventory } = require('./helpers/team-settings-harness');
const { METHODS, validatePayload } = require('../services/team/ipc-methods');
const words = require('../renderer/shell/renderer-settings-team-strings');

const NAMES = { [DOT]: 'Dot', [MAYA]: 'Maya', [LENA]: 'Lena' };
const uid = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const BOARD1 = 'board_' + uid(1);
const BOARD2 = 'board_' + uid(2);
const DEC1 = 'dec_' + '0'.repeat(25) + '1';
const CONVS = [{ session_id: S1, project_id: P1, title: 'Palette loader cleanup' }, { session_id: S2, project_id: P1, title: 'Blog post draft', team_status: 'needs_review' },
  { session_id: S3, project_id: P2, title: 'Contrast checker' }];
const BOARDS = { ok: true, boards: [{ id: BOARD1, name: 'Launch plan' }, { id: BOARD2, name: 'Site map' }] };
const files = (...paths) => ({ ok: true, entries: paths.map((path) => ({ kind: 'file', path, size: 10 })), next_cursor: null, total: paths.length, capped: false });
const ANSWERS = { boardList: BOARDS, projectDecisionsList: { ok: true, decisions: [{ id: DEC1, title: 'Colours live in tokens.css only' }] }, projectFiles: files('src/styles/tokens.css'),
  projectMembers: members([[DOT, 'writer'], [MAYA, 'admin'], [LENA, 'reader']]) };
const MODULES = ['project-box', 'project-conversation', 'project-conversation-parts', 'project-approvals', 'project-column', 'project-timeline', 'project-side', 'project-thread',
  'project-rows', 'project-paths', 'project-actions'];
const REFS_MODULE = require.resolve('../renderer/team/renderer-team-project-refs');
const REPLY = 'Links go with your next team message. Jenny reads the text and the file paths in it.';

// `keep`: the refs module stays loaded (its per-chat memory carries over, as it does while the app runs).
function mountConv(t, { role = 'writer', answers = {}, open = { ok: true, snapshot: snapshot() }, board, keep = false, shared = null } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', { pretendToBeVisual: true });
  const keys = ['window', 'document', 'inventory', 'inventoryTextField', 'inventoryContextMenu', 'markdownUtils', 'rendererTeamNotify', 'rendererTeamComposerRefs'];
  const saved = keys.map((k) => [k, globalThis[k]]);
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, inventory: inventory(), inventoryTextField: require('../renderer/inventory/text-field') });
  dom.window.markdownUtils = require('../renderer/shared/markdown-utils');
  globalThis.markdownUtils = dom.window.markdownUtils;
  const intents = [];
  globalThis.rendererTeamNotify = { request: (intent) => { intents.push(intent); return true; } };
  if (shared) globalThis.rendererTeamComposerRefs = shared;
  for (const name of MODULES) delete require.cache[require.resolve('../renderer/team/renderer-team-' + name)];
  if (!keep) delete require.cache[REFS_MODULE];
  const { createConversation } = require('../renderer/team/renderer-team-project-conversation');
  const { clean } = require('../renderer/team/renderer-team-project-column');
  const calls = [];
  const refused = [];
  const projects = [{ id: P1, name: 'jenny-site', role }, { id: P2, name: 'palette-tools', role: 'admin' }];
  const all = { ...ANSWERS, ...answers };
  const store = {
    call: (method, payload) => {
      calls.push({ method, payload });
      if (!Object.hasOwn(METHODS, method) || !validatePayload(method, payload).ok) refused.push(method);
      const answer = method === 'conversationOpen' ? open : all[method];
      return Promise.resolve(typeof answer === 'function' ? answer(payload) : (answer || { ok: true }));
    },
    project: (_team, id) => projects.find((p) => p.id === id) || null,
    conversationsOf: (_team, id) => CONVS.filter((c) => c.project_id === id),
    team: () => ({ projects, conversations: CONVS, filesSupported: true }),
  };
  let now = 1_000_000;
  let next = 1;
  const timers = new Map();
  const root = dom.window.document.getElementById('root');
  const conv = createConversation({ root, teamId: OTHER, projectId: P1, sessionId: S1, store, board,
    ctx: () => ({ team: { team_id: OTHER, team_name: 'Dot lab', state: 'online', member_id: DOT, role: 'member' }, nameOf: (id) => clean(NAMES[id] || 'Former member', 64), errorText: (e) => words.errorText(e) }),
    clock: () => now, timers: { set: (fn, ms) => { const id = next++; timers.set(id, { fn, at: now + ms }); return id; }, clear: (id) => timers.delete(id) },
    frames: { request: () => next++, cancel: () => {} } });
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    conv.dispose();
    for (const [k, v] of saved) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
    if (refused.length) throw new Error('main would refuse: ' + refused.join(', '));
  };
  t.after(restore);
  const q = (s) => root.querySelector(s);
  const event = (event_type, body) => conv.push({ kind: 'conversation_event', session_id: S1, event_type, event: { session_id: S1, ...body } });
  return { conv, root, q, calls, intents, restore, event, window: dom.window, sent: (m) => calls.filter((c) => c.method === m).map((c) => c.payload), advance: (ms) => { now += ms; } };
}

const field = (m) => m.q('[id$="teamConversationInput"]');
function type(m, value) {
  const f = field(m);
  f.focus();
  f.value = value;
  f.setSelectionRange(value.length, value.length);
  f.dispatchEvent(new m.window.Event('input', { bubbles: true }));
}
const key = (m, el, name, extra = {}) => el.dispatchEvent(new m.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...extra }));
const click = (m, el) => el.dispatchEvent(new m.window.MouseEvent('click', { bubbles: true, cancelable: true }));
const refList = (m) => m.q('.team-menu--refs[aria-label="Chats, boards and decisions"]');
const boardList = (m) => m.q('.team-menu--refs[aria-label="Board for this chat"]');
const names = (list) => [...list.querySelectorAll('[role="option"] .team-row__name')].map((el) => el.textContent);
const chips = (m) => [...m.q('[data-conv-box="staged"]').querySelectorAll('.team-ref')].map((c) => c.querySelector('.team-ref__kind').textContent + ' ' + c.querySelector('.team-ref__name').textContent);
const hint = (m) => m.q('[id$="teamConversationHint"]').textContent;
const active = (m) => m.window.document.activeElement;
const boardChip = (m) => m.q('[data-board-chip]');
async function pickRef(m, text) { type(m, text); await flush(); key(m, field(m), 'Enter'); await flush(); }

// ------------------------------------------------------------ A. links in the box

test('# at a word start opens the list (this chat noted), filters as you type, and a pick stages a chip, removes the #word and keeps the focus', async (t) => {
  const m = mountConv(t);
  await flush();
  type(m, 'Same as #');
  await flush();
  const list = refList(m);
  assert.ok(list, 'the list opened');
  assert.deepEqual([...list.querySelectorAll('.team-menu__group')].map((el) => el.textContent), ['Project Chats', 'Boards', 'Decisions']);
  const here = [...list.querySelectorAll('[role="option"]')].find((el) => el.querySelector('.team-row__name').textContent === 'Palette loader cleanup');
  assert.equal(here.querySelector('.team-row__note').textContent, 'this chat');
  type(m, 'Same as #blog');
  assert.deepEqual(names(refList(m)), ['Blog post draft']);
  assert.equal(active(m), field(m), 'the list never takes the focus');
  key(m, field(m), 'Enter');
  await flush();
  assert.equal(refList(m), null);
  assert.equal(field(m).value, 'Same as ');
  assert.deepEqual(chips(m), ['Chat Blog post draft']);
  assert.equal(active(m), field(m));
  assert.equal(m.sent('conversationMessagePost').length, 0, 'Enter picked; nothing was sent');
  click(m, m.q('[data-ref-remove="0"]'));
  assert.deepEqual([chips(m), active(m) === field(m)], [[], true], 'the x removes the chip and the box keeps the keyboard');
});

test('the # button opens the list beside @; the two lists are never open together; Esc closes and leaves the text', async (t) => {
  const m = mountConv(t);
  await flush();
  const button = m.q('[data-project-action="ref-open"]');
  assert.deepEqual([button.getAttribute('aria-label'), button.title], ['Link a chat, a board or a decision (or type #)', 'Link a chat, a board or a decision (or type #)']);
  assert.equal(button.previousElementSibling.dataset.projectAction, 'at-file', 'right after @');
  type(m, 'See @');
  await flush();
  assert.equal(m.q('.team-menu--files').hidden, false, 'the @ list is open');
  click(m, button);
  await flush();
  assert.ok(refList(m));
  assert.equal(m.q('.team-menu--files').hidden, true, 'opening # closed @');
  assert.equal(field(m).value, 'See @ #');
  key(m, field(m), 'Escape');
  assert.deepEqual([refList(m), field(m).value, active(m) === field(m)], [null, 'See @ #', true]);
  type(m, 'See #pal');
  await flush();
  type(m, 'See #pal @');
  assert.deepEqual([refList(m), m.q('.team-menu--files').hidden], [null, false], 'typing @ closes #');
});

test('a file picked from @ still goes in as text and adds a File chip; :14 and :14-20 after it set its line; deleting the text keeps the chip', async (t) => {
  const m = mountConv(t);
  await flush();
  type(m, 'Look at @tok');
  await flush();
  key(m, field(m), 'Enter');
  await flush();
  assert.equal(field(m).value, 'Look at src/styles/tokens.css ');
  assert.deepEqual(chips(m), ['File tokens.css']);
  type(m, 'Look at src/styles/tokens.css:14');
  assert.deepEqual(chips(m), ['File tokens.css:14']);
  type(m, 'Look at src/styles/tokens.css:14-20 here');
  assert.deepEqual(chips(m), ['File tokens.css:14']);
  type(m, 'Look at it');
  assert.deepEqual(chips(m), ['File tokens.css'], 'the line goes, the chip stays');
});

test('a ninth link is refused with the host\'s limit in the hint place', async (t) => {
  const paths = Array.from({ length: 9 }, (_, i) => 'src/f' + i + '.js');
  const m = mountConv(t, { answers: { projectFiles: files(...paths) } });
  await flush();
  for (let i = 0; i < 9; i += 1) { await pickRef(m, '@f' + i); }
  assert.equal(chips(m).length, 8);
  assert.equal(hint(m), 'A message links at most 8 things.');
});

test('a team message carries refs only when there are chips; a refusal keeps them and says why; a sent one clears them', async (t) => {
  const m = mountConv(t, { answers: { conversationMessagePost: (p) => (p.text === 'fail' ? { ok: false, error: { code: '', reason: 'team_chat_ref_invalid' } } : { ok: true }) } });
  await flush();
  type(m, 'plain');
  key(m, field(m), 'Enter');
  await flush();
  assert.equal(Object.hasOwn(m.sent('conversationMessagePost')[0], 'refs'), false);
  await pickRef(m, '#blog');
  type(m, 'fail');
  key(m, field(m), 'Enter');
  await flush();
  assert.deepEqual(m.sent('conversationMessagePost')[1].refs, [{ kind: 'conversation', session_id: S2 }]);
  assert.deepEqual(chips(m), ['Chat Blog post draft']);
  assert.equal(m.q('[data-outbox] .team-failed').textContent, 'Not sent. One of the links in this message points at something you cannot open. Remove it and send again.');
  type(m, 'ok now');
  key(m, field(m), 'Enter');
  await flush();
  assert.deepEqual(m.sent('conversationMessagePost')[2].refs, [{ kind: 'conversation', session_id: S2 }]);
  assert.deepEqual(chips(m), []);
  assert.ok(m.sent('projectDraftSet').every((p) => !Object.hasOwn(p, 'refs')), 'chips never go into the saved draft');
});

test('Ask Jenny takes no refs: the chips stay for the next team message and the hint says so; chips alone never send', async (t) => {
  const m = mountConv(t);
  await flush();
  await pickRef(m, '#blog');
  key(m, field(m), 'Enter');
  await flush();
  assert.equal(m.sent('conversationMessagePost').length, 0, 'an empty box with a chip does not send');
  type(m, 'Explain this');
  click(m, m.q('[data-project-action="ask"]'));
  await flush();
  const asked = m.sent('conversationSend');
  assert.equal(asked.length, 1);
  assert.equal(Object.hasOwn(asked[0], 'refs'), false);
  assert.deepEqual(chips(m), ['Chat Blog post draft']);
  assert.equal(hint(m), REPLY);
});

test('chips are kept per chat while the app runs: closing and opening the chat again shows them; forgetTeam drops them', async (t) => {
  const first = mountConv(t);
  await flush();
  await pickRef(first, '#blog');
  first.restore();
  const again = mountConv(t, { keep: true });
  await flush();
  assert.deepEqual([chips(again), field(again).value], [['Chat Blog post draft'], '']);
  again.restore();
  require(REFS_MODULE).forgetTeam(OTHER);
  const third = mountConv(t, { keep: true });
  await flush();
  assert.deepEqual(chips(third), []);
});

// ------------------------------------------------------------ sent chips

const linked = (refs) => ({ ok: true, snapshot: snapshot({ messages: [...snapshot().messages, message('tm1', 'user', 'See these', { kind: 'team_message', author: { kind: 'member', member_id: MAYA }, refs })] }) });
const sentChips = (m) => [...m.q('[data-message-id="tm1"]').querySelectorAll('.team-refs .team-ref')];

test('a sent message shows its chips; a late board name redraws them; a chip to this chat lands in place; others ask the Team tab; a cannot-open chip does nothing', async (t) => {
  const refs = [{ kind: 'conversation', session_id: S1, message_id: 'm1' }, { kind: 'board', project_id: P1, board_id: BOARD1 }, { kind: 'conversation', session_id: S2 },
    { kind: 'decision', project_id: 'project_zzzzzzzzzzzz', decision_id: DEC1 }, { kind: 'board', project_id: P1, board_id: '<b>' }];
  const m = mountConv(t, { open: linked(refs) });
  await flush();
  await flush();
  const text = () => sentChips(m).map((c) => c.textContent);
  assert.deepEqual(text(), ['ChatPalette loader cleanup', 'BoardLaunch plan', 'ChatBlog post draft', 'Decisiona decision you cannot open'], 'a bad ref is not drawn');
  assert.equal(m.sent('boardList').length, 1, 'one read for the board names');
  const [here, boardChipEl, other, cannot] = sentChips(m);
  click(m, cannot);
  assert.deepEqual(m.intents, []);
  click(m, here);
  await flush();
  assert.deepEqual(m.intents, [], 'this chat: no page change');
  assert.equal(m.q('[data-message-id="m1"]').getAttribute('data-jumped'), 'true', 'landed on the message');
  click(m, boardChipEl);
  key(m, other, 'Enter');
  assert.deepEqual(m.intents, [{ kind: 'board', teamId: OTHER, projectId: P1, boardId: BOARD1 }, { kind: 'conversation', teamId: OTHER, sessionId: S2 }]);
  assert.equal(m.q('[data-message-id="tm1"]').querySelectorAll('.team-refs').length, 1, 'drawn once');
});

test('with the channel slice loaded, the sent chips are its one per-team set: drawn once, opened through it, drawn again when its late names arrive', async (t) => {
  const used = [];
  const watchers = [];
  const chip = '<div class="team-refs"><span class="team-ref" role="link" tabindex="0" data-ref-open="0" data-ref="{}">X</span></div>';
  const shared = { sentFor: (teamId) => ({ html: (refs) => { used.push(['html', teamId, refs.length]); return chip; }, activate: () => { used.push(['activate']); return true; } }),
    readsFor: () => ({ boards: async () => BOARDS.boards, decisions: async () => [] }), onNames: (fn) => { watchers.push(fn); return () => {}; }, rev: () => 0 };
  const m = mountConv(t, { shared, open: linked([{ kind: 'conversation', session_id: S2 }]) });
  await flush();
  assert.equal(m.q('[data-message-id="tm1"]').querySelectorAll('.team-refs').length, 1);
  assert.deepEqual(used[0], ['html', OTHER, 1]);
  click(m, sentChips(m)[0]);
  assert.deepEqual(used.filter((u) => u[0] === 'activate').length, 1);
  const before = used.length;
  watchers.forEach((fn) => fn(OTHER));
  assert.ok(used.length > before, 'late names draw the rows again');
});

// ------------------------------------------------------------ Reply in #channel

function rowMenu(t, m, id) {
  const shown = [];
  globalThis.inventoryContextMenu = { show: (opts) => shown.push(opts), hide: () => {} };
  const row = m.q('[data-message-id="' + id + '"]');
  row.dispatchEvent(new m.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  return shown[0].items;
}

test('Reply in #channel stages a Chat chip in the channel\'s composer before it opens; without that module, or when it says no, the link is pasted', async (t) => {
  const m = mountConv(t);
  await flush();
  const order = [];
  const staged = [];
  globalThis.rendererTeamNotify = { request: (intent) => { order.push(intent.kind); return true; } };
  globalThis.rendererTeamComposerRefs = { stage: (...args) => { order.push('stage'); staged.push(args); return true; } };
  const slot = m.window.document.createElement('div');
  slot.dataset.teamRegion = 'composer';
  m.window.document.body.appendChild(slot);
  const restored = [];
  slot.addEventListener('team-restore', (event) => restored.push(event.detail.text));
  rowMenu(t, m, 'm1').find((i) => i.value === 'reply-project').action();
  assert.deepEqual(order, ['stage', 'open']);
  assert.deepEqual(staged, [[OTHER, 'chan_' + P1, { ref: { kind: 'conversation', session_id: S1, message_id: 'm1' }, label: 'Palette loader cleanup' }]]);
  assert.deepEqual(restored, []);
  globalThis.rendererTeamComposerRefs = { stage: () => false };
  rowMenu(t, m, 'm1').find((i) => i.value === 'reply-project').action();
  delete globalThis.rendererTeamComposerRefs;
  rowMenu(t, m, 'm1').find((i) => i.value === 'reply-project').action();
  assert.equal(restored.length, 2);
  assert.match(restored[0], /^jenny-team:/);
});

// ------------------------------------------------------------ B. the Board chip

test('the Board chip: none, after Plan; its list (No board, the boards) walks with the keys; a pick sets it and the next ask carries board_id; No board drops it', async (t) => {
  const m = mountConv(t);
  await flush();
  const chip = () => boardChip(m);
  assert.deepEqual([chip().querySelector('.inv-chip-label').textContent, chip().querySelector('.inv-chip-count'), chip().getAttribute('aria-haspopup')], ['Board', null, 'listbox'], 'idle: the word Board, no value to correct');
  assert.equal(chip().getAttribute('aria-label'), 'Board for this chat: none', 'the unset state is still announced');
  assert.equal(chip().getAttribute('data-chip-idle'), 'true');
  assert.equal(chip().title, 'Jenny can read this board and propose changes to it in this chat. A member accepts each proposal.');
  assert.ok(chip().closest('.team-conv-ctl').previousElementSibling.matches('.team-conv-ctl--plan'), 'after Plan');
  click(m, chip());
  await flush();
  const list = boardList(m);
  assert.deepEqual([list.querySelector('.team-menu__group').textContent, names(list)], ['Board for this chat', ['No board', 'Launch plan', 'Site map']]);
  assert.equal(active(m), list);
  const selected = () => list.querySelector('[aria-selected="true"] .team-row__name').textContent;
  key(m, list, 'End');
  assert.equal(selected(), 'Site map');
  key(m, list, 'Home');
  key(m, list, 'ArrowDown');
  assert.equal(selected(), 'Launch plan');
  key(m, list, 'Enter');
  assert.equal(boardList(m), null);
  assert.equal(chip().querySelector('.inv-chip-label').textContent, 'Launch plan', 'the picked board is the chip\'s name');
  assert.equal(active(m), chip(), 'the focus goes back to the chip');
  type(m, '@Jenny add a card');
  key(m, field(m), 'Enter');
  await flush();
  assert.equal(m.sent('conversationSend')[0].board_id, BOARD1);
  click(m, chip());
  await flush();
  key(m, boardList(m), 'Escape');
  assert.deepEqual([boardList(m), active(m) === chip()], [null, true]);
  click(m, chip());
  await flush();
  key(m, boardList(m), 'Home');
  key(m, boardList(m), 'Enter');
  assert.deepEqual([chip().querySelector('.inv-chip-label').textContent, chip().getAttribute('aria-label')], ['Board', 'Board for this chat: none']);
  type(m, '@Jenny again');
  key(m, field(m), 'Enter');
  await flush();
  assert.equal(Object.hasOwn(m.sent('conversationSend')[1], 'board_id'), false);
});

test('the Board chip is greyed with its reason when the host has no boards and for a reader; the Board column has no chip, no # and no list', async (t) => {
  const m = mountConv(t, { answers: { boardList: { ok: false, error: { code: '', reason: 'team_board_unavailable' } } } });
  await flush();
  click(m, boardChip(m));
  await flush();
  assert.equal(boardList(m), null);
  assert.equal(boardChip(m).getAttribute('aria-disabled'), 'true');
  assert.match(boardChip(m).title, /The team server cannot reach its boards right now/);
  const reader = mountConv(t, { role: 'reader' });
  await flush();
  click(reader, boardChip(reader));
  await flush();
  assert.deepEqual([boardChip(reader).getAttribute('aria-disabled'), reader.sent('boardList').length], ['true', 0]);
  assert.match(boardChip(reader).title, /Only its writers and admins can send/);
  const column = mountConv(t, { board: { id: () => '', hint: '', viewers: () => '' } });
  await flush();
  assert.deepEqual([boardChip(column), column.q('[data-project-action="ref-open"]')], [null, null]);
  type(column, 'See #');
  await flush();
  assert.equal(refList(column), null);
});

test('a board deleted while set: the host refuses the ask, the chip returns to none with the reason, the text stays; the next ask goes without it', async (t) => {
  const m = mountConv(t, { answers: { conversationSend: (p) => (p.board_id ? { ok: false, error: { code: '', reason: 'team_board_not_found' } } : { ok: true }) } });
  await flush();
  click(m, boardChip(m));
  await flush();
  key(m, boardList(m), 'ArrowDown');
  key(m, boardList(m), 'Enter');
  type(m, '@Jenny go');
  key(m, field(m), 'Enter');
  await flush();
  assert.deepEqual([boardChip(m).querySelector('.inv-chip-count'), boardChip(m).getAttribute('aria-label'), boardChip(m).getAttribute('data-chip-idle')], [null, 'Board for this chat: none', 'true']);
  assert.equal(hint(m), 'That board is gone or you can no longer read it. Ask again to send without it.');
  assert.equal(field(m).value, '@Jenny go');
  key(m, field(m), 'Enter');
  await flush();
  assert.deepEqual(m.sent('conversationSend').map((p) => Object.hasOwn(p, 'board_id')), [true, false]);
});

// ------------------------------------------------------------ C. leftovers

test('L41: the rows draw the author with its title and the "asked Jenny" tag themselves; a body that holds that markup is never edited', () => {
  const dom = new JSDOM('<!doctype html><body></body>');
  const saved = ['window', 'document', 'inventory'].map((k) => [k, globalThis[k]]);
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, inventory: inventory() });
  try {
    delete require.cache[require.resolve('../renderer/team/renderer-team-project-rows')];
    const { createRows } = require('../renderer/team/renderer-team-project-rows');
    const rows = createRows({ nameOf: (id) => NAMES[id] || '', markdown: (text) => '<p>' + text + '</p>', timeText: () => '10:31', dayLabel: () => 'Today', roleOf: (id) => (id === MAYA ? 'Admin' : '') });
    const at = (min) => '2026-11-12T10:' + min + ':00.000Z';
    const item = (id, kind, by, min, content) => ({ kind: 'member', message: { id, role: 'user', kind, content, timestamp: at(min), author: { kind: 'member', member_id: by } } });
    const sneaky = '<span class="team-msg__author" dir="auto">x</span>';
    const holder = dom.window.document.createElement('div');
    holder.innerHTML = rows.html([item('p1', 'message', MAYA, 31, 'Why twice?'), item('p2', 'message', MAYA, 32, sneaky), item('t1', 'team_message', DOT, 50, 'Looks right'), item('f1', 'team_message', 'member_gone', 55, 'Old')]);
    const meta = (id) => holder.querySelector('[data-message-id="' + id + '"] .team-msg__meta').innerHTML.replace(/<time[\s\S]*$/, '');
    assert.equal(meta('p1'), '<span class="team-msg__author" dir="auto" title="Maya · Admin">Maya</span><span class="team-msg__role team-msg__asked-tag">asked Jenny</span>');
    assert.equal(meta('t1'), '<span class="team-msg__author" dir="auto" title="Dot">Dot</span>');
    assert.equal(meta('f1'), '<span class="team-msg__author" dir="auto" data-former="true" title="This person is no longer on the team">Former member</span>');
    assert.equal(holder.querySelector('[data-message-id="p2"] .team-msg__text').innerHTML, '<p>' + sneaky + '</p>', 'the body is untouched');
  } finally { for (const [k, v] of saved) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; } }
});

const threadSummary = (root_id) => ({ root_id, root_kind: 'approval', reply_count: 1, last_reply_at: '2026-11-12T10:40:00.000Z' });
const threadRead = (p) => ({ ok: true, rev: 1, thread: { root_id: p.root_id, root_kind: 'approval', created_at: '2026-11-12T10:40:00.000Z', reply_count: 0, last_reply_at: null, replies: [] } });

test('L74.8: a decided approval\'s receipt (under its turn, and below the timeline) has the reply foot of its thread, and the link opens it', async (t) => {
  const tool = message('t1', 'assistant', '', { kind: 'tool_use', turn_id: 'turn_1', tool_call: { call_id: 'call_t1', tool_name: 'edit_file', input_json: '{}', status: 'complete' } });
  const turn = [message('u1', 'user', 'Edit it', { author: { kind: 'member', member_id: DOT }, turn_id: 'turn_1' }), tool, message('a1', 'assistant', 'done', { turn_id: 'turn_1' })];
  const receipt = { seq: 1, session_id: S1, outcome: 'expired', tool_name: 'edit_file', call_id: 'call_t1', approval_id: 'approval_x_s_call_t1', approver_member_id: null, prompter_member_id: DOT, decided_at: '2026-11-12T10:32:00.000Z' };
  const m = mountConv(t, { open: { ok: true, snapshot: snapshot({ messages: turn, receipts: [receipt], threads: [threadSummary('approval_x_s_call_t1'), threadSummary('appr_live')] }) },
    answers: { conversationThreadRead: threadRead } });
  await flush();
  const under = m.q('[data-turn-id="turn_1"] .team-conv__receipts--turn');
  const link = under.querySelector('.team-plan-thread .team-thread-link');
  assert.ok(link, 'the receipt under its turn has the foot');
  click(m, link);
  await flush();
  assert.equal(m.sent('conversationThreadRead')[0].root_id, 'approval_x_s_call_t1');
  m.event('decision_changed', { stream_id: 's', approval_id: 'appr_live', approver_member_id: MAYA, approved: false });
  await flush();
  assert.ok(m.q('[data-conv-region="live"] .team-conv__receipts .team-plan-thread .team-thread-link'), 'a receipt heard live has it too');
});

test('an Allow whose file had changed leaves a Not run line under its turn, in place of the withdrawal heard live', async (t) => {
  const tool = message('t1', 'assistant', '', { kind: 'tool_use', turn_id: 'turn_1', tool_call: { call_id: 'call_t1', tool_name: 'edit_file', input_json: '{}', status: 'pending_approval' } });
  const turn = [message('u1', 'user', 'Edit it', { author: { kind: 'member', member_id: DOT }, turn_id: 'turn_1' }), tool];
  const receipt = { seq: 1, session_id: S1, outcome: 'changed', tool_name: 'edit_file', call_id: 'call_t1', approval_id: 'approval_x_s_call_t1', approver_member_id: MAYA, prompter_member_id: DOT, decided_at: '2026-11-12T10:32:00.000Z' };
  const m = mountConv(t, { open: { ok: true, snapshot: snapshot({ messages: turn, receipts: [receipt] }) } });
  await flush();
  m.event('decision_changed', { stream_id: 's', approval_id: 'approval_x_s_call_t1' });
  await flush();
  const text = globalThis.document.getElementById('root').textContent;
  assert.match(text, /Not run: Maya[^.]* allowed this at [^,]+, but the file had changed while it waited\. Nothing was written\./);
  assert.doesNotMatch(text, /Withdrawn at/);
});

test('the @ list takes a pick only from inside itself: a look-alike option elsewhere in the conversation is ignored', async (t) => {
  const m = mountConv(t);
  await flush();
  type(m, 'See @tok');
  await flush();
  const fake = m.window.document.createElement('div');
  fake.dataset.teamPick = '0';
  m.q('.team-conv__stage').appendChild(fake);
  click(m, fake);
  assert.deepEqual([field(m).value, m.q('.team-menu--files').hidden], ['See @tok', false]);
});

test('open-at targets: a files intent carries its line to the preview; a board intent carries a card id of the right shape', async (t) => {
  const { h } = await openProjects({ answers: { projectFiles: files() } });
  const saved = ['rendererBoardTeam', 'rendererTopNavShellController'].map((k) => [k, globalThis[k]]);
  const asked = [];
  globalThis.rendererBoardTeam = { requestOpen: (request) => { asked.push(request); return true; } };
  globalThis.rendererTopNavShellController = { openBoardView: () => true, openTeamView: () => true };
  t.after(() => { h.restore(); for (const [k, v] of saved) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; } });
  const details = [];
  h.window.document.addEventListener('team:file-preview', (event) => details.push(event.detail));
  const notify = require('../renderer/team/renderer-team-notify');
  notify.request({ kind: 'files', teamId: OTHER, projectId: P1, path: 'src/app.js', line: 14 });
  await flush();
  notify.request({ kind: 'files', teamId: OTHER, projectId: P1, path: 'src/app.js', line: '14' });
  await flush();
  assert.deepEqual(details.map((d) => d.line), [14, undefined]);
  notify.request({ kind: 'board', teamId: OTHER, projectId: P1, boardId: BOARD1, cardId: uid(7) });
  await flush();
  notify.request({ kind: 'board', teamId: OTHER, projectId: P1, boardId: BOARD1, cardId: 'card_1' });
  await flush();
  assert.deepEqual(asked, [{ teamId: OTHER, projectId: P1, boardId: BOARD1, cardId: uid(7) }, { teamId: OTHER, projectId: P1, boardId: BOARD1 }]);
});

test('the file pane opened at a line shows the file as source with that line marked and scrolled to', async (t) => {
  const dom = new JSDOM('<!doctype html><body><div id="pane"></div></body>', { pretendToBeVisual: true });
  const saved = ['window', 'document', 'inventory'].map((k) => [k, globalThis[k]]);
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, inventory: inventory() });
  t.after(() => { for (const [k, v] of saved) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; } });
  const scrolled = [];
  dom.window.Element.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this.getAttribute('data-preview-line')); };
  dom.window.Element.prototype.getBoundingClientRect = function rect() { return { top: this.hasAttribute('data-preview-line') ? 520 : 100 }; };
  const { createPane } = require('../renderer/team/renderer-team-project-file-pane');
  const call = async (method) => (method === 'projectFileRead' ? { ok: true, path: 'docs/a.md', size: 8, text: 'a\nb\nc\nd', truncated: false, binary: false } : files('docs/a.md'));
  const pane = createPane({ el: dom.window.document.getElementById('pane'), teamId: OTHER, projectId: P1, call, path: 'docs/a.md', line: 3 });
  t.after(() => pane.dispose());
  await flush();
  const row = dom.window.document.querySelector('[data-preview-line="3"]');
  assert.ok(row, 'a Markdown file opened at a line shows as source');
  assert.deepEqual([row.classList.contains('is-cited'), row.getAttribute('aria-current')], [true, 'true']);
  assert.deepEqual(scrolled, [], 'scrollIntoView would move the whole Team view');
  assert.equal(row.closest('[tabindex]').scrollTop, 420, 'the pane itself scrolls to the line');
});

test('C7: Board chip marks data-chip-idle="true" when none is picked and clears it once a board is selected', async (t) => {
  const m = mountConv(t);
  await flush();
  const chip = () => m.q('[data-board-chip]');
  assert.equal(chip().getAttribute('data-chip-idle'), 'true', 'Board none is idle');
  click(m, chip());
  await flush();
  key(m, boardList(m), 'ArrowDown');
  key(m, boardList(m), 'Enter');
  assert.equal(chip().hasAttribute('data-chip-idle'), false, 'selected board is active');
});

test('C4: the Board chip draws a 16px outline icon; idle it reads Board, selected it reads the board name with the idle mark gone and the name in the accessible label', async (t) => {
  const m = mountConv(t);
  await flush();
  const chip = () => m.q('[data-board-chip]');
  const svg = () => chip().querySelector('.inv-chip-icon svg');
  assert.deepEqual(['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin'].map((name) => svg().getAttribute(name)), ['none', 'currentColor', '1.5', 'round', 'round']);
  assert.ok(svg().querySelector('rect'), 'the board outline');
  assert.equal(svg().getAttribute('viewBox'), '0 0 16 16');
  click(m, chip());
  await flush();
  key(m, boardList(m), 'ArrowDown');
  key(m, boardList(m), 'Enter');
  assert.equal(chip().querySelector('.inv-chip-label').textContent, 'Launch plan');
  assert.equal(chip().querySelector('.inv-chip-count'), null);
  assert.equal(chip().getAttribute('aria-label'), 'Board for this chat: Launch plan');
  assert.equal(chip().hasAttribute('data-chip-idle'), false);
});
