'use strict';

// new-test-file: row 223 Phase 1 (H1) adds five team host operations on a project conversation
// (server/team/conversation-messages.js): human messages (post, edit, delete, react) and typing. Through the real
// router on the team project fixture: P has Alice admin, Carl writer, Rae reader (and a read-only team member);
// Q has Bob admin; the owner joined neither; Pia is pending.

const assert = require('node:assert/strict');
const test = require('node:test');

const { validateCommand } = require('../../server/api-contract');
const { command, createFixture, createSession } = require('../helpers/command-router-fixture');
const { dataFrames } = require('./helpers/session-scope-fixture');
const { BOUNDED, reasonOf, setup } = require('./helpers/team-approvals-fixture');
require('./helpers/no-disk-flush').stubForFile();

const POST = 'team.project.message.post';
const EDIT = 'team.project.message.edit';
const DELETE = 'team.project.message.delete';
const REACT = 'team.project.message.react';
const ASK_JENNY = 'team.project.message.ask_jenny';
const TYPING = 'team.project.typing';
const THUMB = String.fromCodePoint(0x1F44D);

// One operation on a conversation of the fixture; `sessionId` is the envelope's and the params' (`overrides` win).
function call(s, who, operation, params = {}, { sessionId = s.sP, projectId = s.P, envelope = sessionId } = {}) {
  return s.send(who, operation, { project_id: projectId, session_id: sessionId, ...params }, { session_id: envelope });
}
const post = (s, who, text, params = {}, where = {}) => call(s, who, POST, { text, ...params }, where);
const react = (s, who, messageId, key, on = true) => call(s, who, REACT, { message_id: messageId, key, on });

const snapshotOf = async (s, who = 'alice', sessionId = s.sP) => (await s.look(who, sessionId)).snapshot;
const teamRows = async (s, who) => (await snapshotOf(s, who)).messages.filter((row) => row.kind === 'team_message');
const rowOf = async (s, messageId) => (await teamRows(s, 'alice')).find((row) => row.id === messageId);
const frames = (response, type) => dataFrames(response.frames).filter((frame) => frame.event_type === type);

async function posted(s, who = 'carl', text = 'hello team', params = {}, where = {}) {
  const answer = await post(s, who, text, params, where);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.message_id;
}

test('a writer posts: the row is a team message by them, the revision stays, the conversation hears a message change', BOUNDED, async (t) => {
  const s = await setup(t);
  const streams = { alice: s.h.attach('alice'), carl: s.h.attach('carl'), bob: s.h.attach('bob') };
  const before = (await snapshotOf(s)).session.revision;
  const answer = await post(s, 'carl', '  hello team  ', { mentions: [s.member('alice'), s.member('bob')] });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.revision, before);
  assert.deepEqual(Object.keys(answer).sort(), ['message_id', 'ok', 'revision']);
  const snapshot = await snapshotOf(s, 'rae');
  assert.equal(snapshot.session.revision, before, 'a teammate\'s message does not move the revision');
  const row = snapshot.messages.find((entry) => entry.id === answer.message_id);
  assert.equal(row.kind, 'team_message');
  assert.equal(row.role, 'user');
  assert.equal(row.content, 'hello team');
  assert.deepEqual(row.author, { kind: 'member', member_id: s.member('carl') });
  assert.equal(Object.hasOwn(row, 'turn_id'), false);
  assert.deepEqual(row.mentions, [s.member('alice')], 'a mention of a member who cannot read the conversation is dropped');
  assert.equal(await s.h.backend.sessionStore.peekActiveTurn(s.sP), null, 'no turn started');
  for (const who of ['alice', 'carl']) {
    const seen = frames(streams[who], 'session_changed').filter((frame) => frame.reason === 'message');
    assert.equal(seen.length, 1, who);
    assert.equal(seen[0].session_id, s.sP);
    assert.equal(seen[0].revision, before);
  }
  assert.deepEqual(frames(streams.bob, 'session_changed'), [], 'a member outside the project hears nothing');
  // C12: the mentioned member hears the ask notice on their devices alone; the author and an outsider do not.
  const asked = frames(streams.alice, 'teammate_asked');
  assert.deepEqual(asked.map((frame) => [frame.session_id, frame.project_id, frame.asker_member_id, frame.asked_member_id,
    frame.message_id]), [[s.sP, s.P, s.member('carl'), s.member('alice'), answer.message_id]]);
  assert.deepEqual([frames(streams.carl, 'teammate_asked'), frames(streams.bob, 'teammate_asked')], [[], []]);
});

test('posting works while a turn runs with no control lease', BOUNDED, async (t) => {
  const s = await setup(t);
  const now = new Date().toISOString();
  s.h.backend.sessionStore.setActiveTurn(s.sP, { request_id: 'stream_x', stream_id: 'stream_x', user_message_id: 'message_x',
    started_at: now, last_event_at: now, status: 'awaiting_assistant' });
  const answer = await post(s, 'carl', 'while Jenny works');
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.ok(s.h.backend.sessionStore.peekActiveTurn(s.sP), 'the turn runs on');
  assert.equal((await rowOf(s, answer.message_id)).content, 'while Jenny works');
});

test('a reader, a read-only member, a pending member, a revoked member and a member of another project are refused', BOUNDED, async (t) => {
  const s = await setup(t);
  const messageId = await posted(s);
  const attempts = async (who) => [await post(s, who, 'no'), await call(s, who, EDIT, { message_id: messageId, text: 'no' }),
    await call(s, who, DELETE, { message_id: messageId }), await react(s, who, messageId, THUMB), await call(s, who, TYPING)];
  for (const [who, reason] of [['rae', 'role_forbidden'], ['pia', 'member_pending'], ['bob', 'team_not_found']]) {
    assert.deepEqual((await attempts(who)).map(reasonOf), Array(5).fill(reason), who);
  }
  // A full member who is a reader in this project.
  assert.equal((await s.send('alice', 'team.project.members.add', { project_id: s.P, member_id: s.member('bob'), role: 'reader' })).ok, true);
  assert.deepEqual((await attempts('bob')).map(reasonOf), Array(5).fill('team_project_read_only'), 'a reader');
  const owner = s.h.seats.owner.member_id;
  assert.equal((await s.h.store.revokeMember({ actorMemberId: owner, memberId: s.member('carl') })).ok, true);
  assert.deepEqual((await attempts('carl')).map(reasonOf), Array(5).fill('member_revoked'), 'revoked');
  assert.equal((await teamRows(s, 'alice')).length, 1, 'nothing was written');
});

test('a single-owner host does not answer these operations', BOUNDED, async (t) => {
  const f = createFixture();
  t.after(() => f.close());
  const sessionId = await createSession(f);
  const params = { [POST]: { text: 'hi' }, [EDIT]: { message_id: 'm1', text: 'hi' }, [DELETE]: { message_id: 'm1' },
    [REACT]: { message_id: 'm1', key: THUMB, on: true }, [TYPING]: {} };
  for (const [operation, extra] of Object.entries(params)) {
    const answer = await f.router.dispatch(command(f.a, operation,
      { project_id: 'project_x', session_id: sessionId, ...extra }, { session_id: sessionId }), f.contextA);
    assert.equal(reasonOf(answer), 'unsupported_operation', operation);
  }
  assert.equal(f.backend.sessionStore.getSession(sessionId).messages.length, 0);
});

test('a wrong project, a mismatched session, and a prompt or Jenny row are refused', BOUNDED, async (t) => {
  const s = await setup(t);
  const store = s.h.backend.sessionStore;
  assert.ok(store.appendMessage(s.sP, { id: 'message_q', role: 'user', content: 'secret prompt', author: { kind: 'member', member_id: s.member('carl') } }));
  assert.ok(store.appendMessage(s.sP, { id: 'message_q_answer', role: 'assistant', content: 'secret content' }));
  assert.equal(reasonOf(await post(s, 'carl', 'x', {}, { projectId: s.Q })), 'team_not_found', 'the conversation is not in Q');
  assert.equal(reasonOf(await post(s, 'carl', 'x', { session_id: s.sP2 }, { envelope: s.sP })), 'team_not_found', 'params and envelope name two conversations');
  assert.equal(reasonOf(await post(s, 'carl', 'x', {}, { sessionId: s.sQ, projectId: s.Q })), 'team_not_found', 'a conversation of a project they are not in');
  assert.equal(reasonOf(await call(s, 'carl', TYPING, {}, { projectId: s.Q })), 'team_not_found');
  const mine = await posted(s);
  for (const id of ['message_q', 'message_q_answer', 'message_missing']) {
    for (const [operation, params] of [[EDIT, { text: 'changed' }], [DELETE, {}], [REACT, { key: THUMB, on: true }]]) {
      assert.equal(reasonOf(await call(s, 'carl', operation, { message_id: id, ...params })), 'team_message_not_found', `${operation} ${id}`);
    }
  }
  // A message of another conversation of the project is not found either.
  assert.equal(reasonOf(await call(s, 'carl', EDIT, { message_id: mine, text: 'changed' }, { sessionId: s.sP2 })), 'team_message_not_found');
  const messages = store.getSession(s.sP).messages;
  assert.deepEqual(messages.filter((row) => !row.kind).map((row) => [row.id, row.content]),
    [['message_q', 'secret prompt'], ['message_q_answer', 'secret content']]);
});

test('edit: the author keeps earlier versions (the ten latest), another writer and a deleted message are refused', BOUNDED, async (t) => {
  const s = await setup(t);
  const id = await posted(s, 'carl', 'v0');
  const edit = (who, text) => call(s, who, EDIT, { message_id: id, text });
  assert.equal(reasonOf(await edit('alice', 'hijack')), 'team_message_not_author', 'even a project admin');
  assert.equal((await rowOf(s, id)).content, 'v0');
  const first = await edit('carl', 'v1');
  assert.deepEqual(first, { ok: true, message_id: id, revision: (await snapshotOf(s)).session.revision });
  const once = await rowOf(s, id);
  assert.equal(once.content, 'v1');
  assert.deepEqual(once.edits.map((entry) => entry.text), ['v0']);
  assert.equal(typeof once.edited_at, 'string');
  assert.equal(once.edits[0].edited_at <= once.edited_at, true);
  for (let version = 2; version <= 12; version += 1) assert.equal((await edit('carl', `v${version}`)).ok, true);
  const capped = await rowOf(s, id);
  assert.equal(capped.content, 'v12');
  assert.deepEqual(capped.edits.map((entry) => entry.text), Array.from({ length: 10 }, (_, index) => `v${index + 2}`));
  assert.deepEqual(capped.author, { kind: 'member', member_id: s.member('carl') });
  assert.equal((await edit('carl', '  v12 ')).ok, true, 'the same words after trimming');
  assert.deepEqual((await rowOf(s, id)).edits, capped.edits, 'an edit that changes nothing adds no version');
  assert.equal(reasonOf(await edit('carl', '   ')), 'team_message_text_invalid');
  assert.equal((await call(s, 'carl', DELETE, { message_id: id })).ok, true);
  assert.equal(reasonOf(await edit('carl', 'back')), 'team_message_deleted');
});

test('delete: the author strips the text and keeps the row; a repeat is ok; another writer is refused', BOUNDED, async (t) => {
  const s = await setup(t);
  const id = await posted(s, 'carl', 'secret words', { mentions: [s.member('alice')] });
  assert.equal(reasonOf(await call(s, 'alice', DELETE, { message_id: id })), 'team_message_not_author');
  assert.equal((await rowOf(s, id)).content, 'secret words');
  const streams = s.h.attach('alice');
  const gone = await call(s, 'carl', DELETE, { message_id: id });
  assert.equal(gone.ok, true, JSON.stringify(gone));
  const row = await rowOf(s, id);
  assert.equal(row.content, '');
  assert.equal(row.deleted.by, s.member('carl'));
  assert.deepEqual(row.author, { kind: 'member', member_id: s.member('carl') });
  assert.deepEqual([row.mentions, row.edits, row.reactions], [[], [], {}]);
  assert.equal(frames(streams, 'session_changed').filter((frame) => frame.reason === 'message').length, 1);
  const again = await call(s, 'carl', DELETE, { message_id: id });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(frames(streams, 'session_changed').filter((frame) => frame.reason === 'message').length, 1, 'a repeat changes nothing');
  assert.deepEqual((await rowOf(s, id)).deleted, row.deleted, 'the first stamp stays');
});

test('react: two writers add and remove a key, an emptied key goes, the 21st key, an ASCII key and a deleted message are refused', BOUNDED, async (t) => {
  const s = await setup(t);
  const id = await posted(s);
  const [carl, alice] = [s.member('carl'), s.member('alice')];
  assert.equal((await react(s, 'carl', id, THUMB)).ok, true);
  assert.equal((await react(s, 'alice', id, THUMB)).ok, true);
  assert.equal((await react(s, 'alice', id, THUMB)).ok, true, 'a repeat is ok');
  assert.deepEqual((await rowOf(s, id)).reactions, { [THUMB]: [carl, alice] });
  assert.equal((await react(s, 'carl', id, THUMB, false)).ok, true);
  assert.deepEqual((await rowOf(s, id)).reactions, { [THUMB]: [alice] });
  assert.equal((await react(s, 'alice', id, THUMB, false)).ok, true);
  assert.equal((await react(s, 'alice', id, THUMB, false)).ok, true, 'removing what is not there is ok');
  assert.deepEqual((await rowOf(s, id)).reactions, {}, 'an emptied key is removed');
  for (const key of ['x', 'thumbs_up', 'a b', `${THUMB} `, '']) {
    const answer = await react(s, 'carl', id, key);
    assert.equal(answer.ok, false, JSON.stringify(key));
  }
  for (let index = 0; index < 20; index += 1) {
    assert.equal((await react(s, 'carl', id, String.fromCodePoint(0x1F600 + index))).ok, true, `key ${index}`);
  }
  assert.equal(reasonOf(await react(s, 'carl', id, String.fromCodePoint(0x1F700))), 'team_reactions_full');
  assert.equal((await react(s, 'alice', id, String.fromCodePoint(0x1F600))).ok, true, 'a full message still takes a reaction on a key it has');
  assert.equal(Object.keys((await rowOf(s, id)).reactions).length, 20);
  assert.equal((await call(s, 'carl', DELETE, { message_id: id })).ok, true);
  assert.equal(reasonOf(await react(s, 'carl', id, THUMB)), 'team_message_deleted');
});

test('a repeated client_message_id by the same member writes one row; another member\'s token is their own', BOUNDED, async (t) => {
  const s = await setup(t);
  const token = 'client_token_0001';
  const first = await post(s, 'carl', 'one', { client_message_id: token });
  const repeat = await post(s, 'carl', 'one again', { client_message_id: token });
  assert.equal(first.ok && repeat.ok, true, JSON.stringify([first, repeat]));
  assert.equal(repeat.message_id, first.message_id);
  assert.equal(repeat.revision, first.revision);
  const other = await post(s, 'alice', 'two', { client_message_id: token });
  assert.notEqual(other.message_id, first.message_id);
  const rows = await teamRows(s, 'alice');
  assert.deepEqual(rows.map((row) => row.content), ['one', 'two']);
  assert.equal((await post(s, 'carl', 'three')).ok, true);
  assert.equal((await teamRows(s, 'alice')).length, 3);
});

test('typing: one ephemeral event to the session audience, at most one in three seconds, never replayed', BOUNDED, async (t) => {
  const s = await setup(t);
  const live = { alice: s.h.attach('alice'), rae: s.h.attach('rae'), bob: s.h.attach('bob') };
  const answer = await call(s, 'carl', TYPING);
  assert.deepEqual(answer, { ok: true });
  for (const who of ['alice', 'rae']) {
    const seen = frames(live[who], 'team_conv_typing');
    assert.equal(seen.length, 1, who);
    assert.deepEqual([seen[0].session_id, seen[0].member_id, typeof seen[0].at], [s.sP, s.member('carl'), 'string']);
  }
  assert.deepEqual(frames(live.bob, 'team_conv_typing'), [], 'a member outside the project hears nothing');
  assert.deepEqual(await call(s, 'carl', TYPING), { ok: true });
  assert.equal(frames(live.alice, 'team_conv_typing').length, 1, 'an early repeat publishes nothing');
  assert.equal((await call(s, 'alice', TYPING)).ok, true, 'another device has its own window');
  assert.equal(frames(live.alice, 'team_conv_typing').length, 2);
  const late = s.h.attach('alice', { cursor: 0 });
  assert.deepEqual(frames(late, 'team_conv_typing'), [], 'live only: a late subscriber is not replayed');
});

test('posts are limited to 30 a minute per member; edits, deletes and reactions to 60', BOUNDED, async (t) => {
  const s = await setup(t);
  let last;
  for (let index = 0; index < 31; index += 1) last = await post(s, 'carl', `m${index}`);
  assert.equal(reasonOf(last), 'team_rate_limit');
  assert.equal((await teamRows(s, 'alice')).length, 30);
  assert.equal((await post(s, 'alice', 'mine')).ok, true, 'the limit is per member');
  const id = (await teamRows(s, 'alice'))[0].id;
  for (let index = 0; index < 60; index += 1) last = await react(s, 'alice', id, THUMB, index % 2 === 0);
  assert.equal(last.ok, true);
  assert.equal(reasonOf(await react(s, 'alice', id, THUMB)), 'team_rate_limit');
});

test('the schema refuses text of 16001 code points, an empty text, and stray or malformed fields', () => {
  const base = { api_version: 1, operation: POST, request_id: 'request_1', client_id: 'client_1', boot_epoch: 'boot_1', session_id: 'session_1' };
  const project = 'project_p';
  const check = (params, operation = POST) => validateCommand({ ...base, operation, params }).ok;
  assert.equal(check({ project_id: project, session_id: 'session_1', text: 'a'.repeat(16000) }), true);
  assert.equal(check({ project_id: project, session_id: 'session_1', text: 'a'.repeat(16001) }), false);
  assert.equal(check({ project_id: project, session_id: 'session_1', text: THUMB.repeat(16000) }), true, 'code points, not UTF-16 units');
  assert.equal(check({ project_id: project, session_id: 'session_1', text: THUMB.repeat(16001) }), false);
  assert.equal(check({ project_id: project, session_id: 'session_1', text: '' }), false);
  assert.equal(check({ project_id: project, session_id: 'session_1' }), false);
  assert.equal(check({ project_id: project, session_id: 'session_1', text: 'hi', extra: 1 }), false);
  assert.equal(check({ project_id: project, session_id: 'session_1', text: 'hi', client_message_id: 'short' }), false);
  assert.equal(check({ project_id: project, session_id: 'session_1', text: 'hi', client_message_id: 'client_token_0001' }), true);
  assert.equal(check({ project_id: project, session_id: 'session_1', text: 'hi', mentions: Array(17).fill('member_a') }), false);
  assert.equal(check({ project_id: project, session_id: 'session_1', text: 'hi', mentions: ['jenny'] }), false);
  assert.equal(check({ project_id: project, session_id: 'session_1', message_id: 'm1', text: '' }, EDIT), false);
  assert.equal(check({ project_id: project, session_id: 'session_1', message_id: 'm1', key: THUMB }, REACT), false, 'on is required');
  assert.equal(check({ project_id: project, session_id: 'session_1', message_id: 'm1', key: THUMB, on: 'yes' }, REACT), false);
  assert.equal(check({ project_id: project, session_id: 'session_1', message_id: 'm1' }, DELETE), true);
  assert.equal(check({ project_id: project, session_id: 'session_1' }, TYPING), true);
});

test('whitespace-only and malformed text is refused by the handler; the text never reaches a log', BOUNDED, async (t) => {
  const s = await setup(t);
  assert.equal(reasonOf(await post(s, 'carl', ' \n\t ')), 'team_message_text_invalid');
  assert.equal(reasonOf(await post(s, 'carl', 'bad \ud800 text')), 'team_message_text_invalid');
  const id = await posted(s, 'carl', 'private words');
  assert.equal((await call(s, 'carl', EDIT, { message_id: id, text: 'other private words' })).ok, true);
  assert.equal(s.h.logText().includes('private words'), false);
  assert.equal((await teamRows(s, 'alice')).length, 1);
});

test('typing: the three-second limit is per device and conversation, so a second conversation is told at once', BOUNDED, async (t) => {
  const s = await setup(t);
  const live = s.h.attach('alice');
  assert.deepEqual(await call(s, 'carl', TYPING), { ok: true });
  assert.deepEqual(await call(s, 'carl', TYPING, {}, { sessionId: s.sP2 }), { ok: true });
  assert.deepEqual(frames(live, 'team_conv_typing').map((frame) => frame.session_id), [s.sP, s.sP2]);
  assert.deepEqual(await call(s, 'carl', TYPING), { ok: true });
  assert.deepEqual(await call(s, 'carl', TYPING, {}, { sessionId: s.sP2 }), { ok: true });
  assert.equal(frames(live, 'team_conv_typing').length, 2, 'an early repeat in either conversation publishes nothing');
});

test('a message change names the closed row it left, to the same audience as before; a row too big for an event is left out', BOUNDED, async (t) => {
  const s = await setup(t);
  const streams = { alice: s.h.attach('alice'), rae: s.h.attach('rae'), bob: s.h.attach('bob') };
  const id = await posted(s, 'carl', 'first words');
  assert.equal((await call(s, 'carl', EDIT, { message_id: id, text: 'second words' })).ok, true);
  assert.equal((await react(s, 'alice', id, THUMB)).ok, true);
  assert.equal((await call(s, 'carl', DELETE, { message_id: id })).ok, true);
  const changes = (who) => frames(streams[who], 'session_changed').filter((frame) => frame.reason === 'message');
  const seen = changes('alice');
  assert.deepEqual(seen.map((frame) => [frame.change, frame.message_id]), [['post', id], ['edit', id], ['react', id], ['delete', id]]);
  assert.deepEqual(seen.map((frame) => frame.message.content), ['first words', 'second words', 'second words', '']);
  assert.deepEqual(seen[2].message.reactions, { [THUMB]: [s.member('alice')] });
  assert.equal(seen[3].message.deleted.by, s.member('carl'));
  const now = JSON.parse(JSON.stringify(await rowOf(s, id)));
  assert.deepEqual(JSON.parse(JSON.stringify(seen[3].message)), now, 'the event row is the snapshot row');
  assert.equal(changes('rae').length, 4, 'a reader hears it as before');
  assert.deepEqual(changes('bob'), [], 'a member outside the project hears nothing');
  assert.equal(s.h.logText().includes('second words'), false);
  const big = await posted(s, 'carl', 'a'.repeat(16000));
  for (let version = 0; version < 5; version += 1) {
    assert.equal((await call(s, 'carl', EDIT, { message_id: big, text: String(version).repeat(16000) })).ok, true);
  }
  const last = changes('alice').at(-1);
  assert.deepEqual([last.change, last.message_id, Object.hasOwn(last, 'message')], ['edit', big, false]);
});

test('editing or deleting a message inside the summarized prefix drops the compaction summary; a reaction and a later edit keep it', BOUNDED, async (t) => {
  const s = await setup(t);
  const store = s.h.backend.sessionStore;
  const first = await posted(s, 'carl', 'summarized words');
  const later = await posted(s, 'carl', 'after the summary');
  const summarize = () => assert.ok(store.setCompactionSnapshot(s.sP, { version: 2, origin: 'manual', created_at: new Date().toISOString(),
    strategy: 'full', tokens_before: 10, tokens_after: 5, boundary_message_id: first, boundary_message_count: 1,
    messages: [{ role: 'system', content: '## Compacted Conversation Summary\nthe gist' }] }));
  const held = () => Boolean(store.getSession(s.sP).compaction_snapshot);
  summarize();
  assert.equal((await react(s, 'alice', first, THUMB)).ok, true);
  assert.equal((await call(s, 'carl', EDIT, { message_id: later, text: 'later edit' })).ok, true);
  assert.equal(held(), true, 'a reaction and an edit after the prefix keep it');
  assert.equal((await call(s, 'carl', EDIT, { message_id: first, text: 'edited words' })).ok, true);
  assert.equal(held(), false, 'an edit inside the prefix drops it');
  summarize();
  assert.equal((await call(s, 'carl', DELETE, { message_id: first })).ok, true);
  assert.equal(held(), false, 'a delete inside the prefix drops it');
});

// ------------------------------------------------------------ row 259 F13: team.project.message.ask_jenny

test('ask_jenny: own un-threaded team_message starts a turn and removes the original cleanly with zero duplicate or tombstone', BOUNDED, async (t) => {
  const s = await setup(t);
  const streams = s.h.attach('alice');
  const submitted = [];
  const origSubmit = s.h.backend.runtimeApplicationService.submit;
  s.h.backend.runtimeApplicationService.submit = (payload, opts) => { submitted.push({ payload, opts }); return origSubmit(payload, opts); };
  const beforeRev = (await snapshotOf(s)).session.revision;
  const id = await posted(s, 'carl', 'Summarize the deploy notes');
  const asked = await call(s, 'carl', ASK_JENNY, { message_id: id });
  assert.equal(asked.ok, true, JSON.stringify(asked));
  assert.equal(asked.accepted, true);
  assert.equal(asked.removed, true);
  assert.notEqual(asked.revision, beforeRev);
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0].opts.author, { kind: 'member', member_id: s.member('carl') });
  const snap = await snapshotOf(s);
  assert.equal(snap.messages.some((row) => row.id === id), false, 'original team_message removed cleanly with no tombstone');
  assert.equal(snap.messages.filter((row) => row.kind === 'team_message').length, 0);
  const prompts = snap.messages.filter((row) => row.role === 'user' && !row.kind);
  assert.equal(prompts.length, 1, 'exactly one Jenny prompt exists');
  assert.equal(prompts[0].content, 'Summarize the deploy notes');
  assert.ok(frames(streams, 'session_changed').some((f) => f.reason === 'chat_saved'), 'viewers notified via chat_saved');
});

test('ask_jenny: busy conversation queues into Next up and removes own un-threaded team_message cleanly', BOUNDED, async (t) => {
  const s = await setup(t);
  const now = new Date().toISOString();
  s.h.backend.sessionStore.setActiveTurn(s.sP, { request_id: 'stream_busy', stream_id: 'stream_busy', user_message_id: 'message_busy',
    started_at: now, last_event_at: now, status: 'awaiting_assistant' });
  const id = await posted(s, 'carl', 'Queue this for Jenny');
  const asked = await call(s, 'carl', ASK_JENNY, { message_id: id });
  assert.equal(asked.ok, true, JSON.stringify(asked));
  assert.equal(asked.queued, true);
  assert.equal(asked.position, 1);
  assert.equal(asked.removed, true);
  const snap = await snapshotOf(s);
  assert.equal(snap.messages.some((row) => row.id === id), false, 'original team_message removed cleanly when queued');
  assert.equal(snap.queue.length, 1);
  assert.equal(snap.queue[0].prompt, 'Queue this for Jenny');
  assert.equal(snap.queue[0].member_id, s.member('carl'));
});

test('ask_jenny: teammate message or threaded message stays intact while starting Jenny turn', BOUNDED, async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createConversationThreadStore } = require('../../server/team/conversation-threads-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-ask-threads-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const threadStore = createConversationThreadStore({ userDataPath: dir });
  const s = await setup(t, { coreOptions: { threadStore } });
  // Case 1: Alice asks Jenny about Carl's team_message -> Carl's message stays intact.
  const carlsId = await posted(s, 'carl', 'Carl wrote this');
  const fromAlice = await call(s, 'alice', ASK_JENNY, { message_id: carlsId });
  assert.equal(fromAlice.ok, true, JSON.stringify(fromAlice));
  assert.equal(fromAlice.removed, false);
  assert.equal((await rowOf(s, carlsId))?.content, 'Carl wrote this', 'teammate message kept intact');
  // Case 2: Own message that already has a side-thread reply -> kept intact.
  const threadedId = await posted(s, 'carl', 'Thread root question', {}, { sessionId: s.sP2 });
  const reply = await s.send('alice', 'team.project.thread.post', { project_id: s.P, session_id: s.sP2,
    root_id: threadedId, root_kind: 'message', text: 'Side note' }, { session_id: s.sP2 });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  const fromCarl = await call(s, 'carl', ASK_JENNY, { message_id: threadedId }, { sessionId: s.sP2 });
  assert.equal(fromCarl.ok, true, JSON.stringify(fromCarl));
  assert.equal(fromCarl.removed, false);
  const snap2 = await snapshotOf(s, 'alice', s.sP2);
  assert.equal(snap2.messages.some((row) => row.id === threadedId && row.kind === 'team_message' && !row.deleted), true,
    'threaded message kept intact');
});

test('ask_jenny: refuses readers, outsiders, deleted messages, non-team rows, and single-owner host; stales compaction prefix', BOUNDED, async (t) => {
  const s = await setup(t);
  const id = await posted(s, 'carl', 'Hello Jenny');
  assert.equal(reasonOf(await call(s, 'rae', ASK_JENNY, { message_id: id })), 'role_forbidden');
  assert.equal(reasonOf(await call(s, 'bob', ASK_JENNY, { message_id: id })), 'team_not_found');
  assert.equal((await s.send('alice', 'team.project.members.add', { project_id: s.P, member_id: s.member('bob'), role: 'reader' })).ok, true);
  assert.equal(reasonOf(await call(s, 'bob', ASK_JENNY, { message_id: id })), 'team_project_read_only');
  // Non-team row & deleted row refused.
  const store = s.h.backend.sessionStore;
  assert.ok(store.appendMessage(s.sP, { id: 'plain_prompt', role: 'user', content: 'already a prompt' }));
  assert.equal(reasonOf(await call(s, 'carl', ASK_JENNY, { message_id: 'plain_prompt' })), 'team_message_not_found');
  assert.equal((await call(s, 'carl', DELETE, { message_id: id })).ok, true);
  assert.equal(reasonOf(await call(s, 'carl', ASK_JENNY, { message_id: id })), 'team_message_deleted');
  // Compaction snapshot inside prefix is dropped when removeMessage runs.
  const inside = await posted(s, 'carl', 'inside prefix', {}, { sessionId: s.sP2 });
  assert.ok(store.setCompactionSnapshot(s.sP2, { version: 2, origin: 'manual', created_at: new Date().toISOString(),
    strategy: 'full', tokens_before: 10, tokens_after: 5, boundary_message_id: inside, boundary_message_count: 1,
    messages: [{ role: 'system', content: '## Compacted Conversation Summary\nthe gist' }] }));
  assert.equal((await call(s, 'carl', ASK_JENNY, { message_id: inside }, { sessionId: s.sP2 })).ok, true);
  assert.equal(store.getSession(s.sP2).compaction_snapshot, null, 'compaction snapshot dropped when removed inside prefix');
  // Single-owner host refuses ask_jenny.
  const f = createFixture();
  t.after(() => f.close());
  const sessionId = await createSession(f);
  const single = await f.router.dispatch(command(f.a, ASK_JENNY,
    { project_id: 'project_x', session_id: sessionId, message_id: 'm1' }, { session_id: sessionId }), f.contextA);
  assert.equal(reasonOf(single), 'unsupported_operation');
});

test('RC-02: ask_jenny preserves original threaded message on both immediate and queued paths when thread store is unreadable', BOUNDED, async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createConversationThreadStore } = require('../../server/team/conversation-threads-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-rc02-threads-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseStore = createConversationThreadStore({ userDataPath: dir });
  let failRead = false;
  const threadStore = Object.freeze({
    ...baseStore,
    read: (sessionId) => (failRead ? { ok: false, reason: 'corrupt' } : baseStore.read(sessionId)),
    confirmedNoReplies: (sessionId, rootId) => (failRead ? false : baseStore.confirmedNoReplies(sessionId, rootId)),
  });
  const s = await setup(t, { coreOptions: { threadStore } });

  // 1) Immediate submission path: post message + side-thread reply, then make thread store unreadable.
  const immediateId = await posted(s, 'carl', 'Immediate prompt with replies');
  const r1 = await s.send('alice', 'team.project.thread.post', { project_id: s.P, session_id: s.sP,
    root_id: immediateId, root_kind: 'message', text: 'Important reply 1' }, { session_id: s.sP });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  failRead = true;
  const askedNow = await call(s, 'carl', ASK_JENNY, { message_id: immediateId });
  assert.equal(askedNow.ok, true, JSON.stringify(askedNow));
  assert.equal(askedNow.removed, false, 'unreadable thread store must not remove original on immediate path');
  assert.equal((await rowOf(s, immediateId))?.content, 'Immediate prompt with replies', 'original message survives immediate ask_jenny');

  // 2) Queued submission path: active turn in s.sP2, post message + reply, then make thread store unreadable.
  failRead = false;
  const queuedId = await posted(s, 'carl', 'Queued prompt with replies', {}, { sessionId: s.sP2 });
  const r2 = await s.send('alice', 'team.project.thread.post', { project_id: s.P, session_id: s.sP2,
    root_id: queuedId, root_kind: 'message', text: 'Important reply 2' }, { session_id: s.sP2 });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  const now = new Date().toISOString();
  s.h.backend.sessionStore.setActiveTurn(s.sP2, { request_id: 'stream_rc02', stream_id: 'stream_rc02', user_message_id: 'message_rc02',
    started_at: now, last_event_at: now, status: 'awaiting_assistant' });
  failRead = true;
  const askedQueued = await call(s, 'carl', ASK_JENNY, { message_id: queuedId }, { sessionId: s.sP2 });
  assert.equal(askedQueued.ok, true, JSON.stringify(askedQueued));
  assert.equal(askedQueued.queued, true);
  assert.equal(askedQueued.removed, false, 'unreadable thread store must not remove original on queued path');
  const snap2 = await snapshotOf(s, 'alice', s.sP2);
  assert.equal(snap2.messages.some((row) => row.id === queuedId && row.kind === 'team_message' && !row.deleted), true,
    'original message survives queued ask_jenny');
});
