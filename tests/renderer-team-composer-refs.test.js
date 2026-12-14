'use strict';

// new-test-file: a new surface (renderer/team/renderer-team-composer-refs.js, row 223 Phase 7 change C12/C14): the `#` list, the staged chips and
// the Board chip in the channel message box, the chips under a sent channel message and the "Reply in #channel" hand-over. The composer test file
// (tests/renderer-team-composer.test.js) is at its line cap. Real composer, writes and rows over the harness window.

const test = require('node:test');
const assert = require('node:assert/strict');
const refsGlue = require('../renderer/team/renderer-team-composer-refs');
const chatWrites = require('../renderer/team/renderer-team-chat-writes');
const { OTHER, CHAN, DOT, flush, message, msgId, harness, type, key, heldAnswers, DRAFT_PAUSE_MS } = require('./helpers/team-settings-harness');
const { openProjects, P1, S1 } = require('./helpers/team-project-renderer-host');

const SITE = 'project_site';
const SITE_CHAN = 'chan_project_site';
const SESS2 = 'sess_' + 'b'.repeat(32);
const BOARD1 = 'board_00000000-0000-0000-0000-000000000001';
const BOARD2 = 'board_00000000-0000-0000-0000-000000000002';
const DEC1 = 'dec_' + '0'.repeat(25) + '1';
const ROOT = msgId(2);
const strip = (text) => String(text).replace(/[⁨⁩]/g, '');
const chat = (id = S1) => ({ kind: 'conversation', session_id: id });
const board = (project = SITE, id = BOARD1) => ({ kind: 'board', project_id: project, board_id: id });
const FULL = 'A message links at most 8 things.';

const PROJECTS = [{ id: SITE, name: 'Site', role: 'writer' }, { id: 'project_tools', name: 'Tools', role: 'admin' }];
const CONVERSATIONS = { [SITE]: [{ session_id: S1, title: 'Token audit', team_status: 'needs_review' }], project_tools: [] };
const BOARDS = { [SITE]: [{ id: BOARD1, name: 'Launch plan' }], project_tools: [] };
const DECISIONS = { [SITE]: [{ id: DEC1, title: 'Colours live in tokens.css', archived: false }], project_tools: [] };
const BRIDGE = {
  boardList: (p) => ({ ok: true, boards: BOARDS[p.project_id] || [] }),
  projectDecisionsList: (p) => ({ ok: true, decisions: DECISIONS[p.project_id] || [], rev: 1 }),
  chatPost: { ok: true, entry_id: 'out_1' },
};

// The project store and the notify module are page globals the Team tab loads; these stand in for them.
function stubGlobals(t, requests = [], { store = true } = {}) {
  const before = { store: globalThis.rendererTeamProjectStore, notify: globalThis.rendererTeamNotify };
  if (store) globalThis.rendererTeamProjectStore = { getProjectStore: () => ({ team: () => ({ projects: PROJECTS, conversations: Object.entries(CONVERSATIONS).flatMap(([id, rows]) => rows.map((r) => ({ ...r, project_id: id }))) }), project: (_team, id) => PROJECTS.find((p) => p.id === id) || null,
    conversationsOf: (_team, id) => CONVERSATIONS[id] || [], subscribe: () => () => {} }) };
  globalThis.rendererTeamNotify = { request: (intent) => { requests.push(intent); return true; } };
  t.after(() => {
    for (const [name, value] of [['rendererTeamProjectStore', before.store], ['rendererTeamNotify', before.notify]]) {
      if (value === undefined) delete globalThis[name]; else globalThis[name] = value;
    }
  });
  return requests;
}

const PEOPLE = { member_me: 'Olive', member_maya: 'Maya' };
const project = (over = {}) => ({ id: SITE, name: 'Site', role: 'writer', files: true, ...over });
const ctxOf = (over = {}) => ({ me: 'member_me', canWrite: true, kind: 'team', project: null, direct: false, channelName: 'team', channelId: CHAN, teamId: OTHER,
  nameOf: (id) => PEOPLE[id] || 'Former member', knownName: (id) => (id === 'jenny' ? 'Jenny' : PEOPLE[id] || ''),
  author: (a) => (a && a.kind === 'jenny' ? { name: 'Jenny', initial: 'J', jenny: true } : { name: PEOPLE[a.member_id] || 'Former member', initial: '' }),
  conversationTitleOf: () => '', openConversation: async () => true, online: true, state: 'online', locked: false, archived: false, ownerName: '',
  channelTitle: '#team', othersOf: () => null, people: [{ member_id: 'member_me', display_name: 'Olive' }, { member_id: 'member_maya', display_name: 'Maya' }], ...over });
const inProject = (over = {}) => ctxOf({ kind: 'project', project: project(), channelName: 'site', channelId: SITE_CHAN, channelTitle: '#site', ...over });

// One harness window per test; `disposeAll` forgets the module state the harness does not know about.
function env(t, answers = {}, requests = []) {
  stubGlobals(t, requests);
  const h = harness({ show: false, answers: { ...BRIDGE, ...answers } });
  t.after(() => { refsGlue.disposeAll(); h.restore(); });
  return h;
}

function composerWith(t, h, c = ctxOf(), { threadRootId = null, channelId = c.channelId, call = null, posted = [] } = {}) {
  const root = h.window.document.createElement('div');
  h.window.document.body.append(root);
  const real = chatWrites.createWrites({ teamId: OTHER });
  const writes = { ...real, call: call || real.call, post: (...args) => { posted.push(args); return real.post(...args); } };
  const composer = require('../renderer/team/renderer-team-composer').createComposer({ root, chat: { typing: () => [] }, teamId: OTHER, channelId,
    ctx: () => c, writes, threadRootId, listen: () => () => {} });
  t.after(() => composer.dispose());
  const q = (selector) => root.querySelector(selector);
  return { h, root, q, posted, composer, input: () => q('.team-composer__input'), hint: () => q('.team-composer__hint').textContent, scope: () => q('.team-composer__scope'),
    list: () => q('.team-menu--refs'), rows: () => [...root.querySelectorAll('.team-menu--refs [data-ref-pick]')], names: () => [...root.querySelectorAll('.team-menu--refs [data-ref-pick] .team-row__name')].map((el) => el.textContent),
    chips: () => [...root.querySelectorAll('.team-composer .team-refs .team-ref')].map((el) => el.querySelector('.team-ref__kind').textContent + '|' + el.querySelector('.team-ref__name').textContent),
    active: () => h.window.document.activeElement };
}

// ------------------------------------------------------------------ the # list

test('typing # at a word start opens the list, each character filters it, and a pick adds a chip, removes the typed word and keeps the focus', async (t) => {
  const h = env(t);
  const c = composerWith(t, h);
  type(h, 'see #', c.input());
  await flush();
  assert.ok(c.list(), 'a # at the end of a word start opens the list');
  assert.equal(c.list().getAttribute('role'), 'listbox');
  assert.deepEqual(c.names(), ['Token audit', 'Launch plan', 'Colours live in tokens.css']);
  assert.equal(c.input().value, 'see #', 'the list never takes focus: the text stays');
  type(h, 'see #lau', c.input());
  assert.deepEqual(c.names(), ['Launch plan'], 'each further character filters');
  key(h, c.input(), 'Enter');
  assert.equal(c.input().value, 'see ', 'the typed #word is gone');
  assert.deepEqual(c.chips(), ['Board|Launch plan']);
  assert.equal(c.list(), null);
  assert.equal(c.active(), c.input(), 'the box keeps the focus');
  assert.equal(c.posted.length, 0, 'Enter picked, it did not send');
});

test('a pick in the middle of the text leaves one space, the caret where the word was', async (t) => {
  const h = env(t);
  const c = composerWith(t, h);
  c.input().value = 'a #audit b';
  c.input().setSelectionRange(8, 8);
  c.input().dispatchEvent(new h.window.Event('input', { bubbles: true }));
  await flush();
  assert.deepEqual(c.names(), ['Token audit']);
  key(h, c.input(), 'Tab');
  assert.equal(c.input().value, 'a b');
  assert.equal(c.input().selectionStart, 2);
  assert.deepEqual(c.chips(), ['Chat|Token audit']);
});

test('the list closes on a space, on deleting the #, on Esc and on a pick; a # inside a word does not open it', async (t) => {
  const h = env(t);
  const c = composerWith(t, h);
  type(h, 'a#b', c.input());
  assert.equal(c.list(), null, 'not at a word start');
  type(h, '#', c.input());
  assert.ok(c.list());
  type(h, '#x ', c.input());
  assert.equal(c.list(), null, 'a space closes it');
  type(h, '#', c.input());
  type(h, '', c.input());
  assert.equal(c.list(), null, 'deleting the # closes it');
  type(h, 'draft #', c.input());
  const event = key(h, c.input(), 'Escape');
  assert.equal(c.list(), null);
  assert.equal(event.defaultPrevented, true);
  assert.equal(c.input().value, 'draft #', 'Esc leaves the text');
  assert.equal(c.active(), c.input(), 'and the focus is in the box');
  assert.deepEqual(c.chips(), []);
});

test('the # button opens the list with an empty word; a pick by click adds a chip and leaves the text', async (t) => {
  const h = env(t);
  const c = composerWith(t, h);
  const button = c.q('[data-team-composer="refs"]');
  assert.equal(button.title, 'Link a chat, a board or a decision (or type #)');
  assert.equal(button.getAttribute('aria-label'), button.title);
  type(h, 'hello', c.input());
  button.click();
  await flush();
  assert.equal(c.rows().length, 3);
  assert.equal(c.active(), c.input(), 'the box has the focus');
  c.rows()[2].click();
  assert.equal(c.input().value, 'hello');
  assert.deepEqual(c.chips(), ['Decision|Colours live in tokens.css']);
  assert.equal(c.active(), c.input());
});

test('the list is shown the project of a project channel first; in #team every readable project is named', async (t) => {
  const h = env(t);
  const team = composerWith(t, h);
  type(h, '#', team.input());
  await flush();
  assert.deepEqual([...team.root.querySelectorAll('.team-menu--refs .team-row__note')].map((el) => el.textContent), ['needs review · Site', 'Site', 'Site']);
  const there = composerWith(t, h, inProject(), { channelId: SITE_CHAN });
  type(h, '#', there.input());
  await flush();
  assert.deepEqual([...there.root.querySelectorAll('.team-menu--refs .team-row__note')].map((el) => el.textContent), ['needs review'], 'no project is named for the channel’s own, and the other rows have no note');
});

test('the @ list is unchanged and exclusive: while it is open a # does not open the refs list', async (t) => {
  const h = env(t);
  const c = composerWith(t, h);
  type(h, '@', c.input());
  assert.equal(c.q('.team-menu--mention').hidden, false);
  assert.equal(c.list(), null);
  assert.deepEqual([...c.root.querySelectorAll('.team-menu--mention [role="option"] .team-row__name')].map((el) => el.textContent), ['@Jenny', 'Maya', '@channel']);
  key(h, c.input(), 'Escape');
  type(h, '', c.input());
  c.q('[data-team-composer="mention"]').click(); // from its button: no typed word, so the list stays open while text is typed
  assert.equal(c.q('.team-menu--mention').hidden, false);
  type(h, 'x #', c.input());
  assert.equal(c.q('.team-menu--mention').hidden, false, 'the @ list is as it was');
  assert.equal(c.list(), null, 'and no # list opens beside it');
  key(h, c.input(), 'Escape');
  assert.equal(c.q('.team-menu--mention').hidden, true);
  type(h, 'x #', c.input());
  assert.ok(c.list(), 'once it is closed # works again');
  c.input().focus();
  c.input().blur();
  assert.equal(c.list(), null, 'the focus leaving the box closes the list');
});

// ------------------------------------------------------------------ staged chips

test('the ninth chip says the sentence in the box’s hint and adds nothing; a duplicate does nothing visible; removing a chip returns the focus to the box', async (t) => {
  const h = env(t);
  const c = composerWith(t, h);
  for (let i = 1; i <= 8; i += 1) assert.equal(refsGlue.stage(OTHER, CHAN, { ref: chat('sess_' + String(i).repeat(8)), label: 'Chat ' + i }), true);
  assert.equal(c.chips().length, 8, 'a staged chip of a live composer is taken at once');
  type(h, '#', c.input());
  await flush();
  key(h, c.input(), 'Enter');
  assert.equal(c.hint(), FULL);
  assert.equal(c.chips().length, 8);
  type(h, 'x', c.input());
  assert.equal(c.hint(), 'Markdown · Enter to send', 'typing takes the sentence away');
  c.q('[data-ref-remove="0"]').click();
  assert.equal(c.chips().length, 7);
  assert.equal(c.active(), c.input(), 'the box has the focus after a removal');
  assert.equal(refsGlue.stage(OTHER, CHAN, { ref: chat('sess_' + '2'.repeat(8)), label: 'again' }), true);
  assert.equal(c.chips().length, 7, 'the same chat twice is one chip');
  assert.equal(c.hint(), 'Markdown · Enter to send', 'and says nothing');
});

test('a message may carry chips and text; chips alone do not make an empty message sendable', async (t) => {
  const h = env(t);
  const c = composerWith(t, h);
  refsGlue.stage(OTHER, CHAN, { ref: chat(), label: 'Token audit' });
  assert.equal(c.q('[data-team-composer="send"]').disabled, true, 'Send is greyed with no text');
  key(h, c.input(), 'Enter');
  await flush();
  assert.equal(c.posted.length, 0);
  assert.equal(h.sent('chatPost').length, 0);
});

// ------------------------------------------------------------------ sending

test('a post carries refs only when there are some, after the attachment ids; the chips are cleared once it is taken', async (t) => {
  const h = env(t);
  const c = composerWith(t, h);
  type(h, 'plain', c.input());
  key(h, c.input(), 'Enter');
  await flush();
  assert.deepEqual(h.sent('chatPost').map((call) => call.payload), [{ team_id: OTHER, channel_id: CHAN, text: 'plain' }], 'no refs key');
  assert.equal(c.posted[0].length, 4);
  refsGlue.stage(OTHER, CHAN, { ref: chat(), label: 'Token audit' });
  refsGlue.stage(OTHER, CHAN, { ref: board(), label: 'Launch plan' });
  type(h, 'with links', c.input());
  key(h, c.input(), 'Enter');
  await flush();
  const sent = h.sent('chatPost')[1].payload;
  assert.deepEqual(sent.refs, [{ kind: 'conversation', session_id: S1 }, { kind: 'board', project_id: SITE, board_id: BOARD1 }]);
  assert.equal(sent.text, 'with links');
  assert.deepEqual(c.chips(), [], 'cleared after the host or the outbox took it');
  assert.equal(c.input().value, '');
});

test('a refusal keeps the chips and says the refusal’s sentence', async (t) => {
  const refusal = { ok: false, error: { code: 'invalid_request', reason: 'team_chat_ref_invalid' } };
  const h = env(t, { chatPost: refusal });
  const c = composerWith(t, h);
  refsGlue.stage(OTHER, CHAN, { ref: chat(), label: 'Token audit' });
  type(h, 'hi', c.input());
  key(h, c.input(), 'Enter');
  await flush();
  assert.equal(c.hint(), 'One of the links in this message points at something you cannot open. Remove it and send again.');
  assert.deepEqual(c.chips(), ['Chat|Token audit']);
  assert.equal(c.input().value, 'hi');
});

test('a thread box sends its refs with its thread_root_id', async (t) => {
  const h = env(t);
  const c = composerWith(t, h, ctxOf(), { threadRootId: ROOT });
  type(h, '#', c.input());
  await flush();
  key(h, c.input(), 'Enter');
  type(h, 'in thread', c.input());
  key(h, c.input(), 'Enter');
  await flush();
  const payload = h.sent('chatPost')[0].payload;
  assert.equal(payload.thread_root_id, ROOT);
  assert.deepEqual(payload.refs, [{ kind: 'conversation', session_id: S1 }]);
  assert.deepEqual(Object.keys(payload), ['team_id', 'channel_id', 'text', 'thread_root_id', 'refs']);
  assert.equal(c.posted[0][2], ROOT);
});

test('chat-writes: refs follow attachment_ids and are left out when empty, for a first send and a retry', async (t) => {
  const h = env(t);
  const writes = chatWrites.createWrites({ teamId: OTHER });
  await writes.post(CHAN, 'a', null, ['att_' + '1'.padStart(26, '0')], [chat()]);
  await writes.post(CHAN, 'b', ROOT, null, []);
  await writes.retry({ entry_id: 'out_1_entry_00000000', operation: 'post', channel_id: CHAN, text: 'c', refs: [chat()] }, 1);
  const payloads = h.sent('chatPost').map((call) => call.payload);
  assert.deepEqual(Object.keys(payloads[0]), ['team_id', 'channel_id', 'text', 'attachment_ids', 'refs']);
  assert.equal(Object.hasOwn(payloads[1], 'refs'), false);
  assert.deepEqual(payloads[2].refs, [chat()]);
});

// ------------------------------------------------------------------ kept per channel

test('chips survive leaving a channel and coming back, are not in the draft, and are dropped with the team', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] }); // the 500 ms draft pause runs on the mock clock
  const h = env(t);
  const first = composerWith(t, h);
  refsGlue.stage(OTHER, CHAN, { ref: chat(), label: 'Token audit' });
  type(h, 'half a thought', first.input());
  first.composer.dispose();
  const again = composerWith(t, h);
  assert.deepEqual(again.chips(), ['Chat|Token audit'], 'the same channel keeps them');
  const other = composerWith(t, h, ctxOf({ channelId: 'chan_c_abcdefghijklmnop', kind: 'channel', channelName: 'design' }), { channelId: 'chan_c_abcdefghijklmnop' });
  assert.deepEqual(other.chips(), [], 'another channel does not');
  const thread = composerWith(t, h, ctxOf(), { threadRootId: ROOT });
  assert.deepEqual(thread.chips(), [], 'nor does a thread box of the channel');
  t.mock.timers.tick(DRAFT_PAUSE_MS + 150);
  await flush();
  assert.equal(h.sent('chatDraftSet').every((call) => !JSON.stringify(call.payload).includes('sess_')), true, 'the draft is text only');
  again.composer.dispose();
  refsGlue.forgetTeam(OTHER);
  assert.deepEqual(composerWith(t, h).chips(), [], 'forgetTeam drops them');
});

test('stage: a ref that is not clean answers false; a chip staged for a channel appears when its composer is created; at most 8 wait', async (t) => {
  const h = env(t);
  assert.equal(refsGlue.stage(OTHER, CHAN, { ref: { kind: 'board', project_id: 'x' }, label: 'bad' }), false);
  assert.equal(refsGlue.stage(OTHER, CHAN, null), false);
  assert.equal(refsGlue.stage('', CHAN, { ref: chat(), label: 'x' }), false);
  for (let i = 0; i < 11; i += 1) refsGlue.stage(OTHER, CHAN, { ref: chat('sess_' + String(i).padStart(8, 'q')), label: 'Chat ' + i });
  refsGlue.stage(OTHER, CHAN, { ref: chat(), label: 'Token\naudit' });
  const c = composerWith(t, h);
  assert.equal(c.chips().length, 8, 'at most 8 wait; the oldest go');
  assert.equal(c.chips()[7], 'Chat|Token audit', 'a label is one line');
  assert.equal(c.chips()[0], 'Chat|Chat 4');
  assert.equal(c.root.querySelector('.team-refs').getAttribute('role'), 'group');
});

// ------------------------------------------------------------------ the Board chip

test('a Board chip of the channel’s project adds the board to the scope line when Jenny is asked in a project channel; in #team it is only a link', async (t) => {
  const h = env(t);
  const base = 'Jenny reads this message and up to 10 before it, and can read Site’s files. Everyone in #site sees her reply.';
  const there = composerWith(t, h, inProject(), { channelId: SITE_CHAN, call: async () => ({ ok: false, error: { code: '', reason: 'team_brain_off' } }) });
  refsGlue.stage(OTHER, SITE_CHAN, { ref: board(), label: 'Launch plan' });
  type(h, 'hello', there.input());
  assert.equal(there.scope().hidden, true, 'no ask: no scope line');
  type(h, '@j', there.input());
  key(h, there.input(), 'Enter');
  assert.equal(strip(there.scope().textContent), base + ' · Launch plan (board)');
  const sub = composerWith(t, h, inProject({ kind: 'project_sub' }), { channelId: SITE_CHAN, threadRootId: ROOT, call: async () => ({ ok: false, error: { code: '', reason: 'team_brain_off' } }) });
  assert.equal(strip(sub.scope().textContent), '', 'a chip held for the channel is not the thread box’s');
  there.composer.dispose();
  sub.composer.dispose();
  refsGlue.forgetTeam(OTHER);
  refsGlue.stage(OTHER, SITE_CHAN, { ref: board('project_tools', BOARD2), label: 'Other project' });
  refsGlue.stage(OTHER, SITE_CHAN, { ref: chat(), label: 'Token audit' });
  const none = composerWith(t, h, inProject(), { channelId: SITE_CHAN, call: async () => ({ ok: false, error: { code: '', reason: 'team_brain_off' } }) });
  type(h, '@j', none.input());
  key(h, none.input(), 'Enter');
  assert.equal(strip(none.scope().textContent), base, 'another project’s board and a chat chip add nothing');
  const team = composerWith(t, h);
  refsGlue.stage(OTHER, CHAN, { ref: board(), label: 'Launch plan' });
  type(h, '@j', team.input());
  key(h, team.input(), 'Enter');
  assert.equal(strip(team.scope().textContent), 'Jenny reads this message and up to 10 before it. Everyone in #team sees her reply.');
});

// ------------------------------------------------------------------ the chips under a sent message

const sentMessage = (seq, refs, over = {}) => message(seq, { text: 'see these', refs, ...over });
const chipEls = (h) => [...h.view.qa('[data-team-region="timeline"] .team-msg .team-ref')];

test('a sent channel message draws its chips under the text; a click and Enter on a chip ask the Team tab to open it', async (t) => {
  const requests = [];
  stubGlobals(t, requests, { store: false });
  const gate = heldAnswers({ ok: true, boards: [{ id: BOARD1, name: 'Launch plan' }] });
  const { h } = await openProjects({ answers: { chatHistory: { ok: true, messages: [sentMessage(1, [chat(S1), { kind: 'board', project_id: P1, board_id: BOARD1 },
    { kind: 'file', project_id: P1, path: 'src/a.css', line: 14 }, chat('sess_' + 'z'.repeat(32))])], has_more: false },
  boardList: gate.answer, projectDecisionsList: { ok: true, decisions: [], rev: 1 } } });
  t.after(() => { refsGlue.disposeAll(); h.restore(); });
  const words = () => chipEls(h).map((el) => el.querySelector('.team-ref__kind').textContent + '|' + el.querySelector('.team-ref__name').textContent);
  const body = h.view.q('.team-msg__body');
  assert.ok(body.querySelector('.team-refs'), 'under the text');
  assert.ok(body.querySelector('.team-msg__text').nextElementSibling.classList.contains('team-refs'));
  assert.deepEqual(words(), ['Chat|Palette loader cleanup', 'Board|a board', 'File|src/a.css:14', 'Chat|a chat you cannot open']);
  const row = h.view.q('.team-msg');
  const seen = [];
  const watch = new h.window.MutationObserver((records) => seen.push(...records));
  watch.observe(row, { childList: true });
  gate.release();
  await flush();
  watch.disconnect();
  assert.equal(words()[1], 'Board|Launch plan', 'the late name arrived');
  assert.equal(seen.length, 1, 'the row redrew once');
  assert.equal(gate.calls.length, 1);
  chipEls(h)[0].click();
  assert.deepEqual(requests.pop(), { kind: 'conversation', teamId: OTHER, sessionId: S1 });
  const enter = key(h, chipEls(h)[1], 'Enter');
  assert.equal(enter.defaultPrevented, true);
  assert.deepEqual(requests.pop(), { kind: 'board', teamId: OTHER, projectId: P1, boardId: BOARD1 });
  key(h, chipEls(h)[2], ' ');
  assert.deepEqual(requests.pop(), { kind: 'files', teamId: OTHER, projectId: P1, path: 'src/a.css', line: 14 });
  chipEls(h)[3].click();
  key(h, chipEls(h)[3], 'Enter');
  assert.deepEqual(requests, [], 'a chip that cannot be opened does nothing');
  key(h, chipEls(h)[0], 'a');
  assert.deepEqual(requests, []);
});

test('a milestone record is a note, not a message row: its conversation ref is not drawn as a chip as well; sentHtml says nothing for it', async (t) => {
  stubGlobals(t, [], { store: false });
  const pulse = message(1, { author: { kind: 'system' }, text: '', pulse: { event: 'conversation' }, refs: [chat(S1)] });
  const { h } = await openProjects({ answers: { chatHistory: { ok: true, messages: [pulse], has_more: false } } });
  t.after(() => { refsGlue.disposeAll(); h.restore(); });
  assert.ok(h.view.q('[data-team-region="timeline"] .team-pulse'), 'the milestone line');
  assert.equal(h.view.q('[data-team-region="timeline"] .team-refs'), null);
  assert.equal(refsGlue.sentHtml(OTHER, pulse), '');
  assert.equal(refsGlue.sentHtml(OTHER, { ...pulse, author: { kind: 'member', member_id: DOT }, pulse: undefined }).includes('team-ref'), true, 'an ordinary message with the same ref does show it');
  assert.equal(refsGlue.sentHtml(OTHER, { refs: [chat()], deleted: { by: DOT } }), '', 'a deleted message shows none');
  assert.equal(refsGlue.sentHtml(OTHER, { refs: [] }), '');
  assert.equal(refsGlue.sentHtml(OTHER, null), '');
});

test('the sent chips and the reads are one per team, for whoever else draws chips', (t) => {
  env(t);
  assert.equal(refsGlue.readsFor(OTHER), refsGlue.readsFor(OTHER));
  assert.equal(refsGlue.sentFor(OTHER), refsGlue.sentFor(OTHER));
  assert.notEqual(refsGlue.readsFor(OTHER), refsGlue.readsFor('team_CCCCCCCCCCCCCCCCCCCCCC'));
  assert.equal(refsGlue.sentFor(''), null);
  assert.equal(refsGlue.rev(OTHER), 0);
});

// Live gate run 2026-12-08 (P3-3): a chat made a moment ago was not in the list when its link chip first drew; the chip said "a chat you cannot open"
// until the channel was opened again. The project store's list update re-resolves it.
test('a chat chip drawn before the list holds the chat re-resolves when the project store updates its list', async (t) => {
  const listeners = new Set();
  const conversations = [];
  const before = { store: globalThis.rendererTeamProjectStore, notify: globalThis.rendererTeamNotify };
  globalThis.rendererTeamProjectStore = { getProjectStore: () => ({ team: () => ({ projects: PROJECTS, conversations }), project: () => null, conversationsOf: () => [],
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } }) };
  t.after(() => { for (const [name, value] of [['rendererTeamProjectStore', before.store], ['rendererTeamNotify', before.notify]]) { if (value === undefined) delete globalThis[name]; else globalThis[name] = value; } refsGlue.disposeAll(); });
  const message = { refs: [chat(S1)] };
  const draw = () => refsGlue.sentHtml(OTHER, message);
  const names = [];
  const off = refsGlue.onNames((teamId) => names.push(teamId));
  t.after(off);
  assert.match(draw(), /a chat you cannot open/);
  const revBefore = refsGlue.rev(OTHER);
  for (const fn of [...listeners]) fn({ type: 'projects', team_id: OTHER });
  assert.equal(refsGlue.rev(OTHER), revBefore, 'a list that still lacks the chat redraws nothing');
  conversations.push({ session_id: S1, title: 'Palette plan', project_id: SITE });
  for (const fn of [...listeners]) fn({ type: 'activity', team_id: OTHER, session_id: S1 });
  assert.equal(refsGlue.rev(OTHER), revBefore, 'only a list update counts');
  for (const fn of [...listeners]) fn({ type: 'projects', team_id: 'team_other_zzzzzzzzzzzzzz' });
  assert.equal(refsGlue.rev(OTHER), revBefore, 'another team’s list is not this team’s');
  for (const fn of [...listeners]) fn({ type: 'projects', team_id: OTHER });
  assert.equal(refsGlue.rev(OTHER), revBefore + 1);
  assert.deepEqual(names, [OTHER]);
  assert.match(draw(), /Palette plan/);
  assert.doesNotMatch(draw(), /you cannot open/);
});
