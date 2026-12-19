'use strict';

// new-test-file: row 223 Phase 7 (C4) adds one team host board operation, `team.board.card_add` (Pin to board;
// server/team/boards/board-card-add.js), which reads a message on the host and writes one card. Through the real router
// on the board fixture (helpers/team-board-live-kit.js): project X has Alice admin, Carl writer, Rae (a read-only team
// member) reader; project Y has Bob admin and Carl reader; the owner joined neither; Pia is pending.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createBoardCardAdd, PIN_NOTE_CHARS } = require('../../server/team/boards/board-card-add');
const { command, createFixture } = require('../helpers/command-router-fixture');
const { dataFrames } = require('./helpers/session-scope-fixture');
const { setupBoards } = require('./helpers/team-board-live-kit');
require('./helpers/no-disk-flush').stubForFile();

const OP = 'team.board.card_add';
const CANARY = 'canaryword-zx81';
const channelOf = (p) => `chan_${p.id}`;

// The fixture's chat store has no messages: `say` puts one in it (and `gone` a deleted one) for `getMessage`.
async function setup(t, options) {
  const s = await setupBoards(t, options);
  const messages = new Map();
  s.h.state.chat.getMessage = (channelId, messageId) => ({ ok: true, message: messages.get(`${channelId}/${messageId}`) ?? null });
  const say = (p, id, text, extra = {}) => messages.set(`${channelOf(p)}/${id}`,
    { id, channel_id: channelOf(p), text, deleted: null, thread_root_id: null, ...extra });
  const rows = s.h.backend.sessionStore;
  const row = (sessionId, message) => assert.ok(rows.appendMessage(sessionId, { timestamp: new Date().toISOString(), ...message },
    { updatePreview: false, keepDraft: true }));
  const message = (who, sessionId, p, text) => s.h.ok(s.h.send(who, 'team.project.message.post',
    { project_id: p.id, session_id: sessionId, text }, { session_id: sessionId }), 'post');
  const pin = (who, p, source, extra = {}, request = {}) => s.h.send(who, OP, { project_id: p.id, board_id: p.live, source, ...extra }, request);
  const fromMessage = (p, id) => ({ kind: 'message', channel_id: channelOf(p), message_id: id });
  const fromChat = (sessionId, id) => ({ kind: 'conversation', session_id: sessionId, message_id: id });
  const cards = async (p) => Object.values((await s.board(p)).cards);
  const rev = async (p) => (await s.board(p)).rev;
  return { ...s, say, row, message, pin, fromMessage, fromChat, cards, rev };
}

test('card_add: the matrix on the board, a refusal writes nothing', async (t) => {
  const s = await setup(t);
  s.say(s.X, 'm1', 'A plan worth keeping');
  const base = (await s.cards(s.X)).length;
  const columns = [
    ['project admin', 'alice', s.X, 'ok'],
    ['project writer', 'carl', s.X, 'ok'],
    ['read-only team member', 'rae', s.X, 'role_forbidden'],
    ['project reader', 'carl', s.Y, 'team_project_read_only'],
    ['member of another project', 'bob', s.X, 'team_not_found'],
    ['owner without a row', 'owner', s.X, 'team_not_found'],
    ['pending member', 'pia', s.X, 'member_pending'],
  ];
  let added = 0;
  for (const [label, who, p, want] of columns) {
    const before = await s.rev(p);
    const answer = await s.pin(who, p, s.fromMessage(s.X, 'm1'));
    if (want === 'ok') {
      assert.equal(answer.ok, true, `${label}: ${JSON.stringify(answer)}`);
      assert.deepEqual([answer.rev, typeof answer.card_id], [before + 1, 'string'], label);
      added += 1;
      continue;
    }
    assert.equal(answer.error?.reason, want, label);
    assert.equal(await s.rev(p), before, `${label} wrote`);
  }
  assert.equal((await s.cards(s.X)).length, base + added);
  // A revoked member is refused as well, and nothing more is written.
  await s.h.ok(s.h.send('owner', 'team.member.revoke', { member_id: s.id('carl') }), 'revoke');
  const before = await s.rev(s.X);
  assert.equal((await s.pin('carl', s.X, s.fromMessage(s.X, 'm1'))).error?.reason, 'member_revoked');
  assert.equal(await s.rev(s.X), before);
});

test('card_add: a message the caller cannot read, a conversation of another project and an unknown board write nothing', async (t) => {
  const s = await setup(t);
  s.say(s.Y, 'other', 'Words in project Y');
  s.row(s.sY, { id: 'msg_in_y', role: 'user', content: 'a prompt in Y' });
  s.row(s.sX, { id: 'msg_in_x', role: 'user', content: 'a prompt in X' });
  const before = await s.rev(s.X);
  const refusal = async (call, want, where) => {
    const answer = await call();
    assert.equal(answer.ok, false, where);
    assert.equal(answer.error.reason, want, where);
    assert.equal(await s.rev(s.X), before, `${where} wrote`);
  };
  // Alice and Carl are not in Y: neither its channel nor its conversation is theirs to read.
  await refusal(() => s.pin('alice', s.X, s.fromMessage(s.Y, 'other')), 'team_not_found', 'channel of Y');
  await refusal(() => s.pin('alice', s.X, s.fromChat(s.sY, 'msg_in_y')), 'team_not_found', 'conversation of Y');
  // Carl reads Y as a reader, so the source is his to read; it is still not a conversation of the board's project.
  await refusal(() => s.pin('carl', s.X, s.fromChat(s.sY, 'msg_in_y')), 'team_board_chat_outside_project', 'conversation of Y by a reader there');
  await refusal(() => s.pin('carl', s.X, s.fromChat(s.sG, 'msg_in_y')), 'team_not_found', 'conversation in no project');
  // A board of another project, and one that is not there, are the store's own refusals.
  await refusal(() => s.pin('alice', { ...s.X, live: s.Y.live }, s.fromChat(s.sX, 'msg_in_x')), 'team_board_not_found', 'board of Y');
  assert.deepEqual((await s.cards(s.Y)).map((card) => card.data.text), ['The plan of project Y']);
});

test('card_add: a tool row, a deleted teammate message and an unknown id are one answer; the rows that may be pinned are', async (t) => {
  const s = await setup(t);
  s.row(s.sX, { id: 'msg_tool', role: 'tool', content: 'tool output' });
  s.row(s.sX, { id: 'msg_system', role: 'system', content: 'a system row' });
  s.row(s.sX, { id: 'msg_empty', role: 'assistant', content: '   ' });
  s.row(s.sX, { id: 'msg_prompt', role: 'user', content: 'Ship the\n  board   this week' });
  s.row(s.sX, { id: 'msg_reply', role: 'assistant', content: 'Jenny says: yes' });
  const posted = (await s.message('carl', s.sX, s.X, 'a teammate speaks')).message_id;
  const doomed = (await s.message('carl', s.sX, s.X, 'regretted words')).message_id;
  await s.h.ok(s.h.send('carl', 'team.project.message.delete', { project_id: s.X.id, session_id: s.sX, message_id: doomed },
    { session_id: s.sX }), 'delete');
  s.say(s.X, 'm_gone', '', { deleted: { by: s.id('carl'), at: new Date().toISOString() } });
  const before = await s.rev(s.X);
  for (const source of [s.fromChat(s.sX, 'msg_tool'), s.fromChat(s.sX, 'msg_system'), s.fromChat(s.sX, 'msg_empty'),
    s.fromChat(s.sX, doomed), s.fromChat(s.sX, 'msg_missing'), s.fromMessage(s.X, 'm_gone'), s.fromMessage(s.X, 'm_missing')]) {
    const answer = await s.pin('carl', s.X, source);
    assert.equal(answer.error?.reason, 'team_message_not_found', JSON.stringify(source));
  }
  assert.equal(await s.rev(s.X), before, 'no refusal wrote');
  const chatCards = [];
  for (const [id, who] of [['msg_prompt', 'carl'], ['msg_reply', 'alice'], [posted, 'carl']]) {
    const answer = await s.pin(who, s.X, s.fromChat(s.sX, id));
    assert.equal(answer.ok, true, `${id}: ${JSON.stringify(answer)}`);
    chatCards.push((await s.cards(s.X)).find((card) => card.id === answer.card_id));
  }
  assert.deepEqual(chatCards.map((card) => [card.kind, card.data.session_id, card.data.message_id, card.data.title, card.data.excerpt]), [
    ['chat', s.sX, 'msg_prompt', 'In X', 'Ship the board this week'],
    ['chat', s.sX, 'msg_reply', 'In X', 'Jenny says: yes'],
    ['chat', s.sX, posted, 'In X', 'a teammate speaks'],
  ]);
  assert.equal(chatCards[0].created_by, s.id('carl'));
});

test('card_add: a long message becomes a note of exactly 2000 characters; a conversation row becomes a chat card', async (t) => {
  const s = await setup(t);
  assert.equal(PIN_NOTE_CHARS, 2000);
  s.say(s.X, 'long', 'x'.repeat(2500));
  s.say(s.X, 'pairs', `${'a'.repeat(1998)}${String.fromCodePoint(0x1f600)}tail`);
  s.say(s.X, 'short', '  tidy\r\nup  ');
  const note = async (id) => (await s.cards(s.X)).find((card) => card.id === (id));
  const long = (await note((await s.pin('alice', s.X, s.fromMessage(s.X, 'long'))).card_id)).data.text;
  assert.deepEqual([long.length, long.endsWith('…'), long.slice(0, 1999) === 'x'.repeat(1999)], [2000, true, true]);
  const pairs = (await note((await s.pin('alice', s.X, s.fromMessage(s.X, 'pairs'))).card_id)).data.text;
  assert.equal(pairs.endsWith('…'), true);
  assert.equal(pairs.isWellFormed(), true, 'never ends inside a surrogate pair');
  assert.equal((await note((await s.pin('alice', s.X, s.fromMessage(s.X, 'short'))).card_id)).data.text, 'tidy\nup');
  const found = await note((await s.pin('alice', s.X, s.fromMessage(s.X, 'short'))).card_id);
  assert.equal(found.kind, 'note');
  assert.equal(found.created_by, s.id('alice'));
});

test('card_add: one batch with one card.add is journaled, the rev moves by one and a member with the board open hears it', async (t) => {
  const s = await setup(t);
  s.say(s.X, 'm1', 'Pin me');
  await s.h.ok(s.h.send('carl', 'team.board.view', s.at(s.X)), 'view');
  const stream = s.h.attach('carl');
  const before = await s.rev(s.X);
  const answer = await s.h.ok(s.pin('alice', s.X, s.fromMessage(s.X, 'm1')), 'pin');
  assert.deepEqual([answer.rev, Object.keys(answer).sort()], [before + 1, ['card_id', 'ok', 'rev']]);
  const heard = dataFrames(stream.frames).filter((frame) => frame.event_type === 'team_board_changed');
  assert.equal(heard.length, 1);
  const { ops } = heard[0].batch.applied;
  assert.deepEqual([heard[0].board_id, heard[0].rev, ops.length, ops[0].op, heard[0].batch.actor],
    [s.X.live, before + 1, 1, 'card.add', s.id('alice')]);
  assert.equal(ops[0].card.id, answer.card_id);
  const history = await s.h.ok(s.h.send('alice', 'team.board.history', s.at(s.X)), 'history');
  assert.equal(history.changes[0].rev, before + 1, 'newest first');
  assert.equal(history.changes[0].actor, s.id('alice'));
  assert.equal(history.rev, before + 1);
  assert.deepEqual(s.audit(s.X), [], 'a one-card apply is not audited');
});

test('card_add: the same command sent twice adds one card', async (t) => {
  const s = await setup(t);
  s.say(s.X, 'm1', 'Pin me once');
  const request = { request_id: 'request_pin_once' };
  const first = await s.h.ok(s.pin('alice', s.X, s.fromMessage(s.X, 'm1'), {}, request), 'first');
  const base = (await s.cards(s.X)).length;
  const again = await s.h.ok(s.pin('alice', s.X, s.fromMessage(s.X, 'm1'), {}, request), 'again');
  assert.deepEqual([again.rev, again.card_id], [first.rev, first.card_id]);
  assert.equal((await s.cards(s.X)).length, base, 'the retry added nothing');
  assert.equal((await s.pin('alice', s.X, s.fromMessage(s.X, 'm1'))).ok, true, 'a new request is a new card');
  assert.equal((await s.cards(s.X)).length, base + 1);
});

test('card_add: a single-owner host has no team project boards, so it does not serve the operation', async (t) => {
  const f = createFixture();
  t.after(() => f.close());
  const answer = await f.router.dispatch(command(f.a, OP, { project_id: 'project_x',
    board_id: 'board_00000000-0000-4000-8000-00000000dead', source: { kind: 'message', channel_id: 'chan_team', message_id: 'm1' } }), f.contextA);
  assert.equal(answer.ok, false);
  assert.equal(answer.error.reason, 'team_not_found');
});

test('card_add: no message text, title or id reaches a log line', async (t) => {
  const s = await setup(t);
  s.say(s.X, 'm_canary', `${CANARY} in a channel`);
  s.row(s.sX, { id: 'msg_canary', role: 'user', content: `${CANARY} in a chat` });
  assert.equal((await s.pin('alice', s.X, s.fromMessage(s.X, 'm_canary'))).ok, true);
  assert.equal((await s.pin('alice', s.X, s.fromChat(s.sX, 'msg_canary'))).ok, true);
  assert.equal((await s.pin('rae', s.X, s.fromMessage(s.X, 'm_canary'))).ok, false);
  assert.equal((await s.pin('alice', s.X, s.fromMessage(s.X, 'm_none'))).ok, false);
  const text = s.h.logText();
  for (const word of [CANARY, 'm_canary', 'msg_canary', 'In X', 'Roadmap']) assert.equal(text.includes(word), false, word);
});

test('card_add: authorization runs before the store is asked and again in the queue; a missing port is unavailable', async () => {
  const allowed = { ok: true };
  const denied = { ok: false, error: { code: 'CMP-TEAM-0001', reason: 'team_not_found' } };
  let answer = allowed;
  const calls = [];
  const sources = { chat: () => ({ getMessage: (channelId, messageId) => { calls.push(['read', channelId, messageId]); return { ok: true,
    message: { id: messageId, text: 'hello', deleted: null } }; } }), sessions: () => null };
  const add = createBoardCardAdd({ authorize: (...args) => { calls.push(['authorize', args[1]]); return answer; }, sources, sessionProject: () => null });
  const params = { project_id: 'project_p', board_id: 'board_b', source: { kind: 'message', channel_id: 'chan_team', message_id: 'm1' } };
  assert.equal(add.check({ params, deviceId: 'device_d' }), null);
  answer = denied;
  assert.equal(add.check({ params, deviceId: 'device_d' }).error.reason, 'team_not_found', 'the check asks again');
  const stored = [];
  const boards = { apply: async (args) => { stored.push(args); return { ok: true, rev: 2 }; } };
  assert.equal((await add.run({ boards, params, actor: 'member_a', deviceId: 'device_d', recheck: () => null })).error.reason, 'team_not_found');
  assert.deepEqual(stored, [], 'a refused read asks no store');
  assert.equal(calls.some(([name]) => name === 'read'), false);
  const bare = createBoardCardAdd({ authorize: null, sources: null, sessionProject: () => null });
  const missing = bare.check({ params, deviceId: 'device_d' });
  assert.deepEqual([missing.error.reason, missing.error.retryable], ['team_board_unavailable', true]);
});

test('RC-01: pinning a selected excerpt keeps only the excerpt and never discloses unselected text across projects', async (t) => {
  const s = await setup(t);
  const UNSELECTED = 'UNSELECTED_SENTINEL_9481';
  // Message in #team (readable by Bob who writes in Y, different membership from X) with Markdown + unselected trailing text.
  s.h.state.chat.getMessage = (channelId, messageId) => {
    const map = new Map([
      ['chan_team/m_pub', { id: 'm_pub', channel_id: 'chan_team', text: '**Public summary** for `snake_case_id` (2 * 3).\n```js\nconst my_var = 1;\n```\n\n' + UNSELECTED, deleted: null, thread_root_id: null }],
    ]);
    return { ok: true, message: map.get(`${channelId}/${messageId}`) ?? null };
  };
  s.row(s.sX, { id: 'msg_sel', role: 'user', content: 'Visible project note.\n\n' + UNSELECTED });

  // Bob pins ONLY the selected rendered Markdown excerpt (including snake_case, multiplication, and code block) from #team into project Y's board.
  const wanted = 'Public summary for snake_case_id (2 * 3). const my_var = 1;';
  const cross = await s.h.ok(s.pin('bob', s.Y, { kind: 'message', channel_id: 'chan_team', message_id: 'm_pub' }, { excerpt: wanted }), 'cross-project excerpt');
  const noteCard = (await s.cards(s.Y)).find((card) => card.id === cross.card_id);
  assert.equal(noteCard.kind, 'note');
  assert.equal(noteCard.data.text, wanted);
  assert.equal(noteCard.data.text.includes(UNSELECTED), false, 'unselected sentinel never appears on destination board');

  // Alice pins ONLY the selected excerpt from a Project Chat row into project X's board.
  const chatPin = await s.h.ok(s.pin('alice', s.X, s.fromChat(s.sX, 'msg_sel'), { excerpt: 'Visible project note.' }), 'chat excerpt');
  const chatCard = (await s.cards(s.X)).find((card) => card.id === chatPin.card_id);
  assert.equal(chatCard.kind, 'chat');
  assert.equal(chatCard.data.excerpt, 'Visible project note.');
  assert.equal(chatCard.data.excerpt.includes(UNSELECTED), false, 'unselected sentinel never appears on chat card');

  // Forged excerpt not present in source is refused fail-closed (never falls back to full message).
  const beforeY = await s.rev(s.Y);
  const forgedMsg = await s.pin('bob', s.Y, { kind: 'message', channel_id: 'chan_team', message_id: 'm_pub' }, { excerpt: 'Fabricated text not in message' });
  assert.equal(forgedMsg.ok, false);
  assert.equal(forgedMsg.error?.reason, 'team_board_excerpt_mismatch');
  assert.equal(await s.rev(s.Y), beforeY);

  const beforeX = await s.rev(s.X);
  const forgedChat = await s.pin('alice', s.X, s.fromChat(s.sX, 'msg_sel'), { excerpt: 'Fabricated chat excerpt' });
  assert.equal(forgedChat.ok, false);
  assert.equal(forgedChat.error?.reason, 'team_board_excerpt_mismatch');
  assert.equal(await s.rev(s.X), beforeX);

  assert.equal(s.h.logText().includes(UNSELECTED), false, 'sentinel never reaches logs');
  assert.equal(s.h.logText().includes('Public summary'), false, 'excerpt never reaches logs');
});

test('JB-109: DM channels and another project channel cannot be pinned onto a project board', async (t) => {
  const { dmChannelId } = require('../../services/host/team-chat-schema');
  const s = await setup(t);
  const dmChannel = dmChannelId([s.id('carl'), s.id('alice')]);
  const prevGet = s.h.state.chat.getMessage;
  s.h.state.chat.getMessage = (channelId, messageId) => {
    if (channelId === dmChannel && messageId === 'm_dm') {
      return { ok: true, message: { id: 'm_dm', channel_id: dmChannel, text: 'Private DM secret', deleted: null, thread_root_id: null } };
    }
    return prevGet(channelId, messageId);
  };
  s.say(s.Y, 'm_y_only', 'Project Y channel text');
  const beforeX = await s.rev(s.X);
  // Router schema refuses DM channel ids before dispatch.
  const dmRes = await s.pin('carl', s.X, { kind: 'message', channel_id: dmChannel, message_id: 'm_dm' });
  assert.equal(dmRes.ok, false);
  assert.equal(dmRes.error?.reason, 'invalid_command_parameters');
  // JB-197: defense-in-depth in createBoardCardAdd refuses DM channels with team_board_chat_outside_project
  // even when authorize grants chat.read on the DM channel.
  const directAdd = createBoardCardAdd({
    authorize: () => ({ ok: true }),
    sources: {
      chat: () => ({ getMessage: () => ({ ok: true, message: { id: 'm_dm', text: 'Private DM secret', deleted: null } }) }),
      sessions: () => null,
    },
    sessionProject: () => null,
  });
  const directDm = directAdd.check({
    params: { project_id: s.X.id, board_id: s.X.live, source: { kind: 'message', channel_id: dmChannel, message_id: 'm_dm' } },
    deviceId: 'device_carl',
  });
  assert.equal(directDm?.ok, false);
  assert.equal(directDm?.error?.reason, 'team_board_chat_outside_project');
  // Carl reads project Y and writes project X, but project Y's channel cannot be pinned onto project X's board.
  const crossProj = await s.pin('carl', s.X, s.fromMessage(s.Y, 'm_y_only'));
  assert.equal(crossProj.ok, false);
  assert.equal(crossProj.error?.reason, 'team_board_chat_outside_project');
  assert.equal(await s.rev(s.X), beforeX);
});
