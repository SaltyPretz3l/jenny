'use strict';

// new-test-file: row 223 Phase 2 adds five team host operations on a project conversation's side-threads
// (server/team/conversation-threads.js and its store): read, post, edit, delete, react. Through the real router on
// the team project fixture: P has Alice admin, Carl writer, Rae reader (and a read-only team member); Q has Bob
// admin; the owner joined neither; Pia is pending.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { validateCommand } = require('../../server/api-contract');
const { buildPreparedContextHistory } = require('../../services/backend/chat-stream-reasoning');
const { newCollabId } = require('../../server/team/collab-schemas');
const { createConversationThreads } = require('../../server/team/conversation-threads');
const { createConversationThreadStore } = require('../../server/team/conversation-threads-store');
const { command, createFixture, createSession } = require('../helpers/command-router-fixture');
const { BOUNDED, frames, reasonOf, setup } = require('./helpers/team-approvals-fixture');
require('./helpers/no-disk-flush').stubForFile();

const OPS = Object.freeze(['read', 'post', 'edit', 'delete', 'react'].map((name) => `team.project.thread.${name}`));
const [READ, POST, EDIT, DELETE, REACT] = OPS;
const MESSAGE_POST = 'team.project.message.post';
const THUMB = String.fromCodePoint(0x1F44D);
const CHANGED = 'team_conv_thread_changed';
const NO_REPLY = `thr_${'0'.repeat(26)}`;
const SUMMARY_KEYS = ['api_version', 'boot_epoch', 'cursor', 'event_type', 'last_reply_at', 'reply_count', 'rev', 'root_id',
  'root_kind', 'session_id'];

// One operation on a conversation of the fixture; `sessionId` is the envelope's and the params' (`overrides` win).
function call(s, who, operation, params = {}, { sessionId = s.sP, projectId = s.P, envelope = sessionId } = {}) {
  return s.send(who, operation, { project_id: projectId, session_id: sessionId, ...params }, { session_id: envelope });
}
const post = (s, who, rootId, text, kind = 'message', where) => call(s, who, POST, { root_id: rootId, root_kind: kind, text }, where);
const read = (s, who, rootId, where) => call(s, who, READ, rootId === undefined ? {} : { root_id: rootId }, where);
const edit = (s, who, rootId, replyId, text) => call(s, who, EDIT, { root_id: rootId, reply_id: replyId, text });
const remove = (s, who, rootId, replyId) => call(s, who, DELETE, { root_id: rootId, reply_id: replyId });
const react = (s, who, rootId, replyId, key, on = true) => call(s, who, REACT, { root_id: rootId, reply_id: replyId, key, on });

const snapshotOf = async (s, who = 'alice', sessionId = s.sP) => (await s.look(who, sessionId)).snapshot;
const threadFile = (s, sessionId = s.sP) => path.join(s.h.config.userDataPath, 'team-conv-threads', `${sessionId}.json`);
const filesOf = (s) => { try { return fs.readdirSync(path.dirname(threadFile(s))); } catch { return []; } };
const store = (s) => s.h.backend.sessionStore;

// A teammate message of Carl's (a thread root of kind message).
async function rootMessage(s, who = 'carl', text = 'root words') {
  const answer = await call(s, who, MESSAGE_POST, { text });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.message_id;
}
// A prompt row (a user row with no kind), as a member's chat turn leaves it.
function promptRow(s, id, sessionId = s.sP) {
  assert.ok(store(s).appendMessage(sessionId, { id, role: 'user', content: 'a prompt', author: { kind: 'member', member_id: s.member('carl') } }));
  return id;
}
async function replied(s, who = 'carl', text = 'a reply', rootId) {
  const root = rootId ?? await rootMessage(s);
  const answer = await post(s, who, root, text);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return { root, replyId: answer.reply_id };
}
const threadOf = async (s, rootId, who = 'alice') => (await read(s, who, rootId)).thread;

// A reply and a thread of the stored shape, for files written beside the router.
const seedReply = (s, index, who = 'carl') => ({ id: newCollabId('thr_', 1_700_000_000_000 + index, crypto.randomBytes),
  author: { kind: 'member', member_id: s.member(who) }, text: `seed ${index}`, created_at: '2026-12-07T10:00:00.000Z',
  edited_at: null, edits: [], reactions: {}, deleted: null });
const seedThread = (rootId, replies = []) => ({ root_id: rootId, root_kind: 'message', created_at: '2026-12-07T10:00:00.000Z',
  reply_count: replies.length, last_reply_at: replies.length ? '2026-12-07T10:00:00.000Z' : null, replies });
function writeThreads(s, sessionId, threads) {
  fs.mkdirSync(path.dirname(threadFile(s)), { recursive: true });
  fs.writeFileSync(threadFile(s, sessionId), JSON.stringify({ schema_version: 1, session_id: sessionId, rev: 1, threads }));
}

test('a writer posts on a message root: the thread, the summary, the snapshot and an event with ids and counts only', BOUNDED, async (t) => {
  const s = await setup(t);
  const root = await rootMessage(s);
  const streams = { alice: s.h.attach('alice'), carl: s.h.attach('carl'), bob: s.h.attach('bob') };
  const first = await post(s, 'carl', root, '  first reply  ');
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(Object.keys(first).sort(), ['ok', 'reply_count', 'reply_id', 'rev', 'root_id']);
  assert.deepEqual([first.root_id, first.reply_count, first.rev], [root, 1, 1]);
  assert.deepEqual((await read(s, 'alice')).threads.map((entry) => [entry.root_id, entry.reply_count]), [[root, 1]]);
  assert.equal(frames(streams.alice, CHANGED).length, 1);
  const second = await post(s, 'alice', root, 'second reply');
  assert.equal(second.reply_count, 2);
  const listed = (await read(s, 'rae')).threads;
  assert.deepEqual(listed.map((entry) => [entry.root_id, entry.root_kind, entry.reply_count]), [[root, 'message', 2]]);
  assert.equal(typeof listed[0].last_reply_at, 'string');
  const { thread } = await read(s, 'alice', root);
  assert.deepEqual(thread.replies.map((reply) => [reply.id, reply.text, reply.author.member_id]),
    [[first.reply_id, 'first reply', s.member('carl')], [second.reply_id, 'second reply', s.member('alice')]]);
  assert.deepEqual((await snapshotOf(s, 'rae')).threads, listed, 'the snapshot carries the same summary');
  for (const who of ['alice', 'carl']) {
    const seen = frames(streams[who], CHANGED);
    assert.equal(seen.length, 2, who);
    assert.deepEqual(Object.keys(seen[0]).filter((key) => !SUMMARY_KEYS.includes(key)), [], 'ids and counts only');
    assert.deepEqual([seen[0].session_id, seen[0].root_id, seen[0].root_kind, seen[0].reply_count, seen[0].rev],
      [s.sP, root, 'message', 1, 1]);
    assert.equal(JSON.stringify(seen).includes('first reply'), false, 'no reply text in an event');
  }
  assert.deepEqual(frames(streams.bob, CHANGED), [], 'a member outside the project hears nothing');
});

test('C6: a thread reply never reaches a session row, a snapshot or the prompt history; it is stored on disk', BOUNDED, async (t) => {
  const s = await setup(t);
  const canary = 'canary-zq7x-never-for-jenny';
  const { root } = await replied(s, 'carl', canary);
  const rows = store(s).peekSessionMessages(s.sP);
  assert.equal(JSON.stringify(rows).includes(canary), false, 'not in a session message');
  assert.equal(JSON.stringify((await snapshotOf(s)).messages).includes(canary), false, 'not in a snapshot');
  assert.equal(JSON.stringify(await snapshotOf(s)).includes(canary), false, 'nor anywhere else in it');
  const history = buildPreparedContextHistory(rows, { history_scope: 'session' }, { speakers: () => null });
  assert.equal(JSON.stringify(history).includes(canary), false, 'not in what Jenny is sent');
  assert.equal(history.length > 0 || rows.length > 0, true);
  assert.equal(fs.readFileSync(threadFile(s), 'utf8').includes(canary), true, 'the reply is in the thread file');
  assert.equal((await threadOf(s, root)).replies[0].text, canary);
});

test('roots: a prompt, a Jenny turn, a plan and a waiting approval open a thread; anything else is not a root', BOUNDED, async (t) => {
  const s = await setup(t);
  const prompt = promptRow(s, 'message_prompt');
  assert.ok(store(s).appendMessage(s.sP, { id: 'answer_row', role: 'assistant', content: 'Jenny says', turn_id: 'turn_one' }));
  assert.ok(store(s).appendMessage(s.sP, { id: 'plan_document_one', role: 'assistant', kind: 'plan_document', content: '' }));
  const approval = s.openApproval(s.sP).approvalId;
  const mine = await rootMessage(s);
  for (const [rootId, kind] of [[prompt, 'message'], ['turn_one', 'turn'], ['plan_document_one', 'plan'], [approval, 'approval'], [mine, 'message']]) {
    const answer = await post(s, 'carl', rootId, `on ${kind}`, kind);
    assert.equal(answer.ok, true, `${kind}: ${JSON.stringify(answer)}`);
  }
  assert.deepEqual((await read(s, 'alice')).threads.map((entry) => entry.root_kind).sort(), ['approval', 'message', 'message', 'plan', 'turn']);
  const elsewhere = s.openApproval(s.sP2).approvalId;
  const refused = [['message_missing', 'message'], [mine, 'plan'], ['answer_row', 'message'], ['turn_missing', 'turn'], [elsewhere, 'approval'],
    ['approval_missing', 'approval'], [prompt, 'turn'], [mine, 'turn']];
  refused.push(['approval_sess_x_stream_y_functions.read_file:0', 'approval']); // an approval id's call id is the model's: any printable
  for (const [rootId, kind] of refused) assert.equal(reasonOf(await post(s, 'carl', rootId, 'x', kind)), 'team_thread_root_not_found', `${rootId} as ${kind}`);
  assert.equal(reasonOf(await post(s, 'carl', prompt, 'again', 'turn')), 'team_thread_root_not_found', 'an open thread keeps its kind');
  assert.equal((await post(s, 'carl', prompt, 'again')).reply_count, 2);
  assert.equal((await read(s, 'alice')).threads.length, 5, 'a refused root opened nothing');
  // A thread outlives its team-message root.
  assert.equal((await call(s, 'carl', 'team.project.message.delete', { message_id: mine })).ok, true);
  const kept = await threadOf(s, mine);
  assert.equal(kept.replies.length, 1);
  assert.equal(kept.replies[0].text, 'on message');
});

test('readers (C7): a read-only member and a project reader read threads and write none; pending, outside and revoked are refused', BOUNDED, async (t) => {
  const s = await setup(t);
  const { root, replyId } = await replied(s);
  const writes = async (who) => [await post(s, who, root, 'no'), await edit(s, who, root, replyId, 'no'),
    await remove(s, who, root, replyId), await react(s, who, root, replyId, THUMB)];
  const both = async (who) => [reasonOf(await read(s, who)), reasonOf(await read(s, who, root))];
  assert.deepEqual(await both('rae'), ['ok', 'ok']);
  assert.deepEqual((await writes('rae')).map(reasonOf), Array(4).fill('role_forbidden'));
  assert.deepEqual(await both('pia'), ['member_pending', 'member_pending']);
  assert.deepEqual((await writes('pia')).map(reasonOf), Array(4).fill('member_pending'));
  assert.deepEqual(await both('bob'), ['team_not_found', 'team_not_found'], 'before joining P');
  assert.equal((await s.send('alice', 'team.project.members.add', { project_id: s.P, member_id: s.member('bob'), role: 'reader' })).ok, true);
  assert.deepEqual(await both('bob'), ['ok', 'ok']);
  assert.equal((await threadOf(s, root, 'bob')).replies[0].text, 'a reply');
  assert.deepEqual((await writes('bob')).map(reasonOf), Array(4).fill('team_project_read_only'), 'a project reader');
  const owner = s.h.seats.owner.member_id;
  assert.equal((await s.h.store.revokeMember({ actorMemberId: owner, memberId: s.member('carl') })).ok, true);
  assert.deepEqual(await both('carl'), ['member_revoked', 'member_revoked']);
  assert.deepEqual((await writes('carl')).map(reasonOf), Array(4).fill('member_revoked'));
  const thread = await threadOf(s, root);
  assert.deepEqual([thread.reply_count, thread.replies.length, thread.replies[0].text, thread.replies[0].reactions], [1, 1, 'a reply', {}]);
});

test('the gate: a wrong project, a mismatched session and a conversation of another project read as not found', BOUNDED, async (t) => {
  const s = await setup(t);
  const root = await rootMessage(s);
  const cases = [['wrong project', 'carl', { projectId: s.Q }], ['envelope differs', 'carl', { envelope: s.sP2 }],
    ['not their project', 'carl', { sessionId: s.sQ, projectId: s.Q }], ['not their project (read)', 'alice', { sessionId: s.sQ, projectId: s.Q }]];
  for (const [label, who, where] of cases) {
    assert.equal(reasonOf(await read(s, who, undefined, where)), 'team_not_found', `read: ${label}`);
    assert.equal(reasonOf(await read(s, who, root, where)), 'team_not_found', `read root: ${label}`);
    assert.equal(reasonOf(await post(s, who, root, 'x', 'message', where)), 'team_not_found', `post: ${label}`);
  }
  assert.equal(reasonOf(await call(s, 'carl', READ, { session_id: s.sP2 }, { envelope: s.sP })), 'team_not_found', 'params name another conversation');
  assert.equal(fs.existsSync(threadFile(s)), false, 'nothing was written');
  assert.deepEqual((await read(s, 'alice')).threads, []);
});

test('edit, delete and react: author-only text, a stripped reply keeps its place, any writer reacts', BOUNDED, async (t) => {
  const s = await setup(t);
  const { root, replyId } = await replied(s, 'carl', 'v0');
  const [carl, alice] = [s.member('carl'), s.member('alice')];
  assert.equal(reasonOf(await edit(s, 'alice', root, replyId, 'hijack')), 'team_message_not_author', 'even a project admin');
  assert.equal(reasonOf(await remove(s, 'alice', root, replyId)), 'team_message_not_author');
  assert.equal((await threadOf(s, root)).replies[0].text, 'v0');
  const once = await edit(s, 'carl', root, replyId, '  v1 ');
  assert.deepEqual([once.ok, once.reply_id, once.reply_count], [true, replyId, 1]);
  const [after] = (await threadOf(s, root)).replies;
  assert.deepEqual([after.text, after.edits.map((entry) => entry.text), typeof after.edited_at], ['v1', ['v0'], 'string']);
  for (let version = 2; version <= 11; version += 1) assert.equal((await edit(s, 'carl', root, replyId, `v${version}`)).ok, true);
  const capped = (await threadOf(s, root)).replies[0];
  assert.equal(capped.text, 'v11');
  assert.deepEqual(capped.edits.map((entry) => entry.text), Array.from({ length: 10 }, (_, index) => `v${index + 1}`), 'the ten latest');
  assert.equal((await edit(s, 'carl', root, replyId, ' v11 ')).ok, true);
  assert.equal((await threadOf(s, root)).replies[0].edits.length, 10, 'an edit that changes nothing adds no version');
  assert.equal(reasonOf(await edit(s, 'carl', root, replyId, '   ')), 'team_message_text_invalid');
  // React: any writer, on a key of their own.
  assert.equal((await react(s, 'alice', root, replyId, THUMB)).ok, true);
  assert.equal((await react(s, 'carl', root, replyId, THUMB)).ok, true);
  assert.deepEqual((await threadOf(s, root)).replies[0].reactions, { [THUMB]: [alice, carl] });
  assert.equal((await react(s, 'alice', root, replyId, THUMB, false)).ok, true);
  assert.deepEqual((await threadOf(s, root)).replies[0].reactions, { [THUMB]: [carl] });
  assert.equal(reasonOf(await react(s, 'alice', root, replyId, '+1')), 'team_reaction_invalid');
  for (const op of [edit(s, 'carl', root, NO_REPLY, 'x'), remove(s, 'carl', root, NO_REPLY), react(s, 'carl', root, NO_REPLY, THUMB),
    edit(s, 'carl', 'message_none', NO_REPLY, 'x')]) assert.equal(reasonOf(await op), 'team_message_not_found');
  // Delete: the reply keeps its id, author and place, and nothing else.
  const second = await post(s, 'alice', root, 'kept');
  assert.equal(second.reply_count, 2);
  const gone = await remove(s, 'carl', root, replyId);
  assert.deepEqual([gone.ok, gone.reply_count], [true, 1]);
  const [stub, kept] = (await threadOf(s, root)).replies;
  assert.deepEqual([stub.id, stub.author.member_id, stub.text, stub.edits, stub.reactions, stub.deleted.by, typeof stub.deleted.at],
    [replyId, carl, '', [], {}, carl, 'string']);
  assert.equal(kept.text, 'kept');
  const again = await remove(s, 'carl', root, replyId);
  assert.deepEqual([again.ok, again.reply_count], [true, 1], 'a repeat is ok');
  assert.deepEqual((await threadOf(s, root)).replies[0].deleted, stub.deleted, 'the first stamp stays');
  assert.equal(reasonOf(await edit(s, 'carl', root, replyId, 'back')), 'team_message_deleted');
  assert.equal(reasonOf(await react(s, 'alice', root, replyId, THUMB)), 'team_message_deleted');
  assert.deepEqual((await read(s, 'alice')).threads.map((entry) => entry.reply_count), [1]);
});

test('limits: blank or over-long text is refused, 16000 code points pass, a thread holds 200 replies', BOUNDED, async (t) => {
  const s = await setup(t);
  const root = await rootMessage(s);
  assert.equal(reasonOf(await post(s, 'carl', root, ' \n\t ')), 'team_message_text_invalid');
  assert.equal(reasonOf(await post(s, 'carl', root, 'a'.repeat(16001))), 'team_message_text_invalid');
  assert.equal(reasonOf(await post(s, 'carl', root, THUMB.repeat(16001))), 'team_message_text_invalid', 'code points, not UTF-16 units');
  assert.equal(fs.existsSync(threadFile(s)), false, 'nothing was written');
  const long = await post(s, 'carl', root, THUMB.repeat(16000));
  assert.equal(long.ok, true, JSON.stringify(long));
  assert.equal([...(await threadOf(s, root)).replies[0].text].length, 16000);
  // The fixture's rate limit (30 posts a minute) is below the cap: a thread at 199 replies is written beside the router.
  const second = promptRow(s, 'message_full', s.sP2);
  writeThreads(s, s.sP2, [seedThread(second, Array.from({ length: 199 }, (_, index) => seedReply(s, index)))]);
  const where = { sessionId: s.sP2 };
  assert.equal((await post(s, 'carl', second, 'the 200th', 'message', where)).reply_count, 200);
  assert.equal(reasonOf(await post(s, 'carl', second, 'the 201st', 'message', where)), 'team_thread_limit');
  assert.equal((await read(s, 'alice', second, where)).thread.replies.length, 200);
});

test('the conversation holds 500 threads: refused while every root exists, a thread whose root is gone makes room', BOUNDED, async (t) => {
  const s = await setup(t);
  const roots = (prefix, count) => Array.from({ length: count }, (_, index) => `message_${prefix}_${index}`);
  for (const id of roots('full', 500)) promptRow(s, id);
  writeThreads(s, s.sP, roots('full', 500).map((id) => seedThread(id)));
  const extra = promptRow(s, 'message_extra');
  assert.equal(reasonOf(await post(s, 'carl', extra, 'no room')), 'team_thread_limit');
  assert.equal(JSON.parse(fs.readFileSync(threadFile(s), 'utf8')).threads.length, 500, 'nothing was dropped or written');
  for (const id of roots('room', 499)) promptRow(s, id, s.sP2);
  writeThreads(s, s.sP2, [seedThread('message_gone'), ...roots('room', 499).map((id) => seedThread(id))]);
  const fresh = promptRow(s, 'message_fresh', s.sP2);
  // Rows that cannot be read while room is made drop nothing (every root would look gone).
  const sessions = store(s);
  const real = sessions.peekSessionMessages;
  let peeks = 0;
  sessions.peekSessionMessages = function peek(...args) { peeks += 1; if (peeks > 1) throw new Error('busy'); return real.apply(this, args); };
  try { assert.equal(reasonOf(await post(s, 'carl', fresh, 'no rows', 'message', { sessionId: s.sP2 })), 'team_thread_limit'); }
  finally { if (Object.hasOwn(Object.getPrototypeOf(sessions), 'peekSessionMessages')) delete sessions.peekSessionMessages; else sessions.peekSessionMessages = real; }
  assert.equal(JSON.parse(fs.readFileSync(threadFile(s, s.sP2), 'utf8')).threads.length, 500, 'no thread was dropped');
  const answer = await post(s, 'carl', fresh, 'room made', 'message', { sessionId: s.sP2 });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const stored = JSON.parse(fs.readFileSync(threadFile(s, s.sP2), 'utf8')).threads;
  assert.equal(stored.length, 500);
  assert.equal(stored.some((thread) => thread.root_id === 'message_gone'), false, 'the orphan was dropped');
  assert.equal(stored.at(-1).root_id, fresh);
});

test('deleting the project removes its thread files; a start prune drops a file of a conversation that is gone and keeps a live one', BOUNDED, async (t) => {
  const s = await setup(t);
  await replied(s);
  const inQ = await call(s, 'bob', MESSAGE_POST, { text: 'q root' }, { sessionId: s.sQ, projectId: s.Q });
  assert.equal((await post(s, 'bob', inQ.message_id, 'q reply', 'message', { sessionId: s.sQ, projectId: s.Q })).ok, true);
  assert.equal(fs.existsSync(threadFile(s)), true);
  await s.h.ok(s.send('alice', 'team.project.delete', { project_id: s.P }), 'delete');
  assert.equal(fs.existsSync(threadFile(s)), false, 'the conversation took its threads with it');
  assert.equal(fs.existsSync(threadFile(s, s.sQ)), true, 'another project\'s file stays');
  writeThreads(s, 'sess_ghost_conversation', []);
  assert.equal(filesOf(s).includes('sess_ghost_conversation.json'), true);
  const list = store(s).listSessions;
  store(s).listSessions = () => [];
  try { assert.equal(s.h.core.router.pruneThreads(), 0, 'an empty listing (an index not loaded yet) keeps every file'); }
  finally { store(s).listSessions = list; }
  assert.equal(s.h.core.router.pruneThreads(), 1);
  assert.deepEqual(filesOf(s), [`${s.sQ}.json`]);
});

test('a broken file is set aside and reads as empty; a newer schema is unavailable and left untouched', BOUNDED, async (t) => {
  const s = await setup(t);
  fs.mkdirSync(path.dirname(threadFile(s)), { recursive: true });
  fs.writeFileSync(threadFile(s), '{ not json');
  const answer = await read(s, 'alice');
  assert.deepEqual([answer.ok, answer.threads], [true, []]);
  assert.equal(filesOf(s).some((name) => name.startsWith(`${s.sP}.refused-`) && name.endsWith('.json')), true, 'set aside');
  assert.equal(fs.existsSync(threadFile(s)), false);
  assert.equal((await post(s, 'carl', await rootMessage(s), 'fresh start')).ok, true, 'the conversation starts over');
  const newer = JSON.stringify({ schema_version: 2, session_id: s.sP2, rev: 1, threads: [] });
  fs.writeFileSync(threadFile(s, s.sP2), newer);
  const root = promptRow(s, 'message_newer', s.sP2);
  const where = { sessionId: s.sP2 };
  assert.equal(reasonOf(await read(s, 'alice', undefined, where)), 'team_thread_unavailable');
  assert.equal(reasonOf(await post(s, 'carl', root, 'x', 'message', where)), 'team_thread_unavailable');
  assert.equal(fs.readFileSync(threadFile(s, s.sP2), 'utf8'), newer, 'left untouched');
  assert.equal(filesOf(s).some((name) => name.startsWith(`${s.sP2}.refused-`)), false, 'and not set aside');
});

test('a single-owner host does not answer these operations', BOUNDED, async (t) => {
  const f = createFixture();
  t.after(() => f.close());
  const sessionId = await createSession(f);
  const reply = { root_id: 'm1', reply_id: NO_REPLY };
  const params = { [READ]: {}, [POST]: { root_id: 'm1', root_kind: 'message', text: 'hi' }, [EDIT]: { ...reply, text: 'hi' },
    [DELETE]: reply, [REACT]: { ...reply, key: THUMB, on: true } };
  for (const operation of OPS) {
    const answer = await f.router.dispatch(command(f.a, operation,
      { project_id: 'project_x', session_id: sessionId, ...params[operation] }, { session_id: sessionId }), f.contextA);
    assert.equal(reasonOf(answer), 'unsupported_operation', operation);
  }
});

test('each summary carries the thread document\'s revision; a snapshot reuses one summary list until the next change', BOUNDED, async (t) => {
  const s = await setup(t);
  const { root } = await replied(s);
  const listed = (await read(s, 'alice')).threads;
  assert.deepEqual(listed.map((entry) => [entry.root_id, entry.reply_count, entry.rev]), [[root, 1, 1]]);
  assert.deepEqual((await snapshotOf(s, 'rae')).threads, listed, 'the snapshot carries the same summary');
  const first = s.h.core.router.snapshot(s.sP).threads;
  assert.equal(s.h.core.router.snapshot(s.sP).threads, first, 'a second snapshot does not rebuild the counts');
  assert.equal((await post(s, 'alice', root, 'second')).ok, true);
  const second = s.h.core.router.snapshot(s.sP).threads;
  assert.notEqual(second, first);
  assert.deepEqual(second.map((entry) => [entry.reply_count, entry.rev]), [[2, 2]]);
});

// A thread module on its own, with the conversation's audience handed in, to see who a mention reaches.
function aloneWith(t, audience) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-threads-mentions-'));
  t.after(() => fs.rmSync(userDataPath, { recursive: true, force: true }));
  const sessionId = 'sess_aaaaaaaaaaaaaaaaaaaaaaaa';
  const rows = [{ id: 'message_root', role: 'user', content: 'a prompt' }];
  const heard = [];
  const module = createConversationThreads({
    backend: { sessionStore: { peekSessionMessages: () => rows, peekSessionSummary: () => ({ project_id: 'project_p' }) } },
    conversationGate: { gate: () => null }, receipts: { lookup: () => ({ found: false }) }, runReceipt: (_command, _context, run) => run(),
    queue: { run: (_id, run) => run() }, trustedAuthor: (context) => ({ member_id: context.member }),
    publish: (type, payload, options) => heard.push({ type, payload, options }), canAdmit: () => true, approvalKnown: () => false,
    threads: createConversationThreadStore({ userDataPath }), audienceOf: () => audience });
  const send = (operation, who, params) => module.dispatch({ operation, request_id: 'request_1', session_id: sessionId,
    params: { project_id: 'project_p', session_id: sessionId, root_id: 'message_root', ...params } }, { deviceId: 'device_x', member: who });
  return { heard, send, userDataPath, sessionId };
}

test('a reply may mention members who read the conversation: they alone are told, the author never, the event holds no words', BOUNDED, async (t) => {
  const { heard, send } = aloneWith(t, new Set(['member_alice', 'member_carl', 'member_rae']));
  const answer = await send(POST, 'member_carl', { root_kind: 'message', text: 'look, secret words',
    mentions: ['member_alice', 'member_bob', 'member_carl', 'member_alice', 'jenny'] });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const { thread } = await send(READ, 'member_rae', {});
  assert.deepEqual(thread.replies[0].mentions, ['member_alice', 'member_carl'], 'a stranger, a repeat and a non-member are dropped');
  const asked = heard.filter((entry) => entry.type === 'teammate_asked');
  assert.deepEqual(asked.map((entry) => [entry.payload.asked_member_id, entry.payload.asker_member_id, entry.payload.message_id]),
    [['member_alice', 'member_carl', answer.reply_id]]);
  assert.deepEqual([...asked[0].options.audience], ['member_alice'], 'on their devices alone');
  const changed = heard.filter((entry) => entry.type === CHANGED);
  assert.equal(JSON.stringify(changed).includes('secret words') || JSON.stringify(changed).includes('member_alice'), false, 'ids and counts only');
  // Editing keeps the mentions and tells nobody again; a delete takes them away with the text.
  const edited = await send(EDIT, 'member_carl', { reply_id: answer.reply_id, text: 'edited' });
  assert.equal(edited.ok, true);
  assert.equal(heard.filter((entry) => entry.type === 'teammate_asked').length, 1);
  assert.deepEqual((await send(READ, 'member_rae', {})).thread.replies[0].mentions, ['member_alice', 'member_carl']);
  assert.equal((await send(DELETE, 'member_carl', { reply_id: answer.reply_id })).ok, true);
  const gone = (await send(READ, 'member_rae', {})).thread.replies[0];
  assert.deepEqual([gone.text, Object.hasOwn(gone, 'mentions')], ['', false]);
  // A reply with no mention stores none, as every earlier reply does.
  const plain = await send(POST, 'member_carl', { root_kind: 'message', text: 'plain' });
  assert.equal(Object.hasOwn((await send(READ, 'member_rae', {})).thread.replies.find((reply) => reply.id === plain.reply_id), 'mentions'), false);
});

test('a reply with no audience to check mentions against keeps none; an earlier stored reply without the field stays valid', BOUNDED, async (t) => {
  const { send, userDataPath, sessionId } = aloneWith(t, null);
  const answer = await send(POST, 'member_carl', { root_kind: 'message', text: 'hi', mentions: ['member_alice'] });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(Object.hasOwn((await send(READ, 'member_carl', {})).thread.replies[0], 'mentions'), false);
  const file = path.join(userDataPath, 'team-conv-threads', `${sessionId}.json`);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).threads[0].replies[0].text, 'hi');
});

test('the thread post schema takes up to 16 distinct member mentions and nothing else', () => {
  const base = { api_version: 1, operation: POST, request_id: 'request_1', client_id: 'client_1', boot_epoch: 'boot_1', session_id: 'session_1' };
  const check = (extra) => validateCommand({ ...base, params: { project_id: 'project_p', session_id: 'session_1', root_id: 'm1',
    root_kind: 'message', text: 'hi', ...extra } }).ok;
  assert.equal(check({}), true);
  assert.equal(check({ mentions: ['member_a', 'member_b'] }), true);
  assert.equal(check({ mentions: Array.from({ length: 16 }, (_, index) => `member_${index}`) }), true);
  assert.equal(check({ mentions: Array.from({ length: 17 }, (_, index) => `member_${index}`) }), false);
  assert.equal(check({ mentions: ['member_a', 'member_a'] }), false);
  assert.equal(check({ mentions: ['jenny'] }), false);
  assert.equal(check({ attachment_ids: ['attachment_1'] }), true, 'row 223 L73: a reply may carry staged files');
});
