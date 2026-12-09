'use strict';

// new-test-file: row 223 closeout adds the member client's copy of an open conversation's newest page
// (services/team/project-conversation-copy.js, used by project-conversations.js): a teammate message's change applied
// without a read, and the newer thread counts kept over an older snapshot. tests/team-project-conversations.test.js is
// at its line cap; the same fake manager and fake timers, no host.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createProjectConversations } = require('../services/team/project-conversations');
const { patchedSnapshot, withNewerCounts, noteThreadChange, MAX_THREAD_NEWS } = require('../services/team/project-conversation-copy');
const { projectAnswer } = require('../services/team/project-answers');
const { fakeTimers } = require('./helpers/team-project-client-host');

const SESSION = 'sess_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ALICE = 'member_alice';
const BOB = 'member_bob';
const ROOT = 'msg_root_one';
const turn = () => new Promise((resolve) => setImmediate(resolve));
const row = (id, content = id, extra = {}) => ({ id, role: 'user', kind: 'team_message', content, author: { kind: 'member', member_id: ALICE },
  timestamp: '2026-12-08T10:00:00.000Z', mentions: [], refs: [], reactions: {}, edited_at: null, edits: [], deleted: null,
  reply_count: 0, last_reply_at: null, attachments: [], ...extra });
const summary = (rev, count = 1, root = ROOT) => ({ root_id: root, root_kind: 'message', reply_count: count, last_reply_at: '2026-12-08T10:00:00.000Z', rev });
const page = (messages = [], extra = {}) => ({ cursor: 1, session: { session_id: SESSION, title: 'T', revision: 'boot:1', plan_mode: false },
  messages, message_count: messages.length, has_more: false, active_turn: null, pending_approvals: [], pending_questions: [], ...extra });

// A fake manager whose `sessions.snapshot` answers `answers.page()` (a value or a promise).
function setup(initial = page(), { hold = false } = {}) {
  const state = { next: initial, reads: 0, release: [] };
  const manager = { command: async (operation) => {
    if (operation === 'sessions.snapshot') {
      state.reads += 1;
      const answer = { ok: true, snapshot: state.next };
      if (hold && state.reads > 1) return new Promise((resolve) => { state.release.push(() => resolve({ ok: true, snapshot: state.held ?? state.next })); });
      return answer;
    }
    return operation === 'session.view' ? { ok: true, viewing: true, viewers: [] } : { ok: true };
  } };
  const pushes = [];
  const conv = createProjectConversations({ manager, teamId: 'team_a', online: () => true, timers: fakeTimers(), push: (p) => pushes.push(p) });
  const event = (type, payload) => conv.onEvent({ event_type: type, session_id: SESSION, ...payload });
  const snapshots = () => pushes.filter((p) => p.kind === 'snapshot').map((p) => p.snapshot);
  return { conv, state, pushes, event, snapshots };
}
const changed = (change, message, extra = {}) => ({ reason: 'message', revision: 'boot:1', change, message_id: message.id, message, ...extra });

test('a teammate message posted, edited, reacted to and deleted reaches the page with no read; the renderer is told without the row', async () => {
  const t = setup(page([row('msg_a', 'first')]));
  await t.conv.call('conversationOpen', { session_id: SESSION });
  await turn();
  t.event('session_changed', changed('post', row('msg_b', 'second')));
  t.event('session_changed', changed('edit', row('msg_b', 'second, edited', { edited_at: '2026-12-08T10:01:00.000Z' })));
  t.event('session_changed', changed('react', row('msg_b', 'second, edited', { reactions: { '\u{1F44D}': [BOB] } })));
  t.event('session_changed', changed('delete', row('msg_b', '', { deleted: { by: ALICE, at: '2026-12-08T10:02:00.000Z' } })));
  await turn();
  assert.equal(t.state.reads, 1, 'the page was read once, at open');
  const shown = t.snapshots();
  assert.equal(shown.length, 4);
  assert.deepEqual(shown[0].messages.map((m) => m.id), ['msg_a', 'msg_b']);
  assert.equal(shown[0].message_count, 2);
  assert.equal(shown[1].messages[1].content, 'second, edited');
  assert.deepEqual(shown[2].messages[1].reactions, { '\u{1F44D}': [BOB] });
  assert.equal(shown[3].messages[1].deleted.by, ALICE);
  const told = t.pushes.filter((p) => p.kind === 'conversation_event');
  assert.equal(told.length, 4);
  assert.deepEqual([told[0].event.change, told[0].event.message_id, Object.hasOwn(told[0].event, 'message')], ['post', 'msg_b', false]);
  t.conv.stop();
});

test('a change the copy cannot take is read as before: no row, a moved revision, an unknown row, a bad row, a read in flight', async () => {
  const t = setup(page([row('msg_a')]));
  await t.conv.call('conversationOpen', { session_id: SESSION });
  const cases = [
    ['an older host sends no row', { reason: 'message', revision: 'boot:1' }],
    ['the revision moved', changed('edit', row('msg_a', 'x'), { revision: 'boot:2' })],
    ['an edit of a row the copy does not hold', changed('edit', row('msg_zzz', 'x'))],
    ['a row that is not a teammate message', changed('edit', { ...row('msg_a', 'x'), kind: 'plan_document' })],
    ['a row that fails its rule', { ...changed('edit', row('msg_a')), message: 'not a row' }],
    ['another message id than the row', changed('edit', row('msg_a', 'x'), { message_id: 'msg_other' })],
  ];
  for (const [label, payload] of cases) {
    const before = t.state.reads;
    t.state.next = page([row('msg_a')], { session: { session_id: SESSION, title: 'T', revision: payload.revision ?? 'boot:1', plan_mode: false } });
    t.event('session_changed', payload);
    await turn();
    assert.equal(t.state.reads, before + 1, label);
  }
  t.conv.stop();
});

test('a change that arrives while a read is in flight reads again once that read has answered', async () => {
  const t = setup(page([row('msg_a')]), { hold: true });
  await t.conv.call('conversationOpen', { session_id: SESSION });
  t.event('session_changed', { reason: 'chat_saved', revision: 'boot:1' }); // starts a read that is held
  await turn();
  assert.equal(t.state.reads, 2);
  t.event('session_changed', changed('post', row('msg_b')));
  assert.deepEqual(t.snapshots(), [], 'nothing was applied to a copy that a read is replacing');
  t.state.release.shift()();
  await turn();
  await turn();
  assert.equal(t.state.reads, 3, 'one more read after the one in flight');
  t.state.release.shift()();
  await turn();
  t.conv.stop();
});

test('a post past a full page drops the oldest row and points at the page before it', () => {
  const full = page(Array.from({ length: 20 }, (_, n) => row(`msg_${n}`)), { message_count: 20 });
  const next = patchedSnapshot(full, { change: 'post', message_id: 'msg_new', message: row('msg_new'), revision: 'boot:1' }, 20);
  assert.equal(next.messages.length, 20);
  assert.deepEqual([next.messages[0].id, next.messages.at(-1).id, next.message_count, next.has_more, next.next_before_message_id],
    ['msg_1', 'msg_new', 21, true, 'msg_1']);
  assert.equal(full.messages.length, 20, 'the copy itself is not changed');
  const again = patchedSnapshot(next, { change: 'post', message_id: 'msg_new', message: row('msg_new', 'again'), revision: 'boot:1' }, 20);
  assert.deepEqual([again.messages.length, again.message_count, again.messages.at(-1).content], [20, 21, 'again'], 'a post already read is replaced');
});

test('a snapshot read before a thread change but answered after its event keeps the newer counts; one read after it shows the host\'s', async () => {
  const t = setup(page([row('msg_a')], { threads: [summary(4, 2)] }), { hold: true });
  await t.conv.call('conversationOpen', { session_id: SESSION });
  t.event('session_changed', { reason: 'chat_saved', revision: 'boot:1' }); // a read begins, held
  await turn();
  t.event('team_conv_thread_changed', { root_id: ROOT, root_kind: 'message', reply_count: 3, last_reply_at: '2026-12-08T10:05:00.000Z', rev: 5 });
  t.state.held = page([row('msg_a')], { threads: [summary(4, 2)] }); // what the host answered before the change
  t.state.release.shift()();
  await turn();
  assert.deepEqual(t.snapshots().at(-1).threads.map((s) => [s.root_id, s.reply_count, s.rev]), [[ROOT, 3, 5]], 'the newer count stays');
  // A read that began after the event heard it is as new as the host says.
  t.event('session_changed', { reason: 'chat_saved', revision: 'boot:1' });
  await turn();
  t.state.held = page([row('msg_a')], { threads: [summary(6, 4)] });
  t.state.release.shift()();
  await turn();
  assert.deepEqual(t.snapshots().at(-1).threads.map((s) => [s.reply_count, s.rev]), [[4, 6]]);
  t.conv.stop();
});

test('thread counts heard after the copy was read stay over it when a teammate message is applied', async () => {
  const t = setup(page([row('msg_a')], { threads: [summary(4, 2)] }));
  await t.conv.call('conversationOpen', { session_id: SESSION });
  t.event('team_conv_thread_changed', { root_id: ROOT, root_kind: 'message', reply_count: 3, last_reply_at: '2026-12-08T10:05:00.000Z', rev: 5 });
  t.event('session_changed', changed('post', row('msg_b')));
  assert.deepEqual(t.snapshots().at(-1).threads.map((s) => s.reply_count), [3]);
  t.conv.stop();
});

test('the newest counts per thread are kept within a bound, a summary without a revision yields to the read order, and old ones go', () => {
  const entry = {};
  for (let n = 0; n < MAX_THREAD_NEWS + 5; n += 1) {
    noteThreadChange(entry, { root_id: `root_${n}`, root_kind: 'turn', reply_count: 1, last_reply_at: null, rev: n + 1 });
  }
  assert.equal(entry.threadNews.size, MAX_THREAD_NEWS);
  const none = withNewerCounts({}, page(), 0);
  assert.equal(none.threads, undefined);
  const older = withNewerCounts(entry, page([], { threads: [{ ...summary(0, 1, 'root_9') }] }), 0); // a host with no revisions: rev reads as 0
  assert.equal(older.threads.find((s) => s.root_id === 'root_9').rev, 10);
  assert.equal(entry.threadNews.size, MAX_THREAD_NEWS, 'kept for the next page');
  const fresh = withNewerCounts(entry, page(), entry.threadSeq);
  assert.equal(fresh.threads, undefined, 'a read that began after every change is as new as they are');
  assert.equal(entry.threadNews.size, 0);
});

test('the answers take a reply\'s mentions and a summary\'s revision, and refuse a mention that is not a member and a deleted reply\'s mentions', () => {
  const reply = (extra = {}) => ({ id: 'thr_0123456789ABCDEFGHJKMNPQRS', author: { kind: 'member', member_id: ALICE }, text: 'hi',
    created_at: '2026-12-08T10:00:00.000Z', edited_at: null, edits: [], reactions: {}, deleted: null, ...extra });
  const thread = (replies) => ({ ok: true, rev: 2, thread: { root_id: ROOT, root_kind: 'message', created_at: '2026-12-08T10:00:00.000Z',
    reply_count: 1, last_reply_at: '2026-12-08T10:00:00.000Z', replies } });
  const read = (replies) => projectAnswer('team.project.thread.read', thread(replies));
  assert.equal(read([reply()]).ok, true, 'an earlier reply has none');
  assert.deepEqual(read([reply({ mentions: [BOB] })]).thread.replies[0].mentions, [BOB]);
  assert.equal(read([reply({ mentions: ['jenny'] })]).ok, false);
  assert.equal(read([reply({ mentions: Array.from({ length: 17 }, (_, n) => `member_m${n}`) })]).ok, false);
  assert.equal(read([reply({ text: '', deleted: { by: ALICE, at: '2026-12-08T10:00:00.000Z' }, mentions: [BOB] })]).ok, false);
  const listed = projectAnswer('team.project.thread.read', { ok: true, rev: 3, threads: [summary(3), { ...summary(3, 1, 'root_old'), rev: undefined }] });
  assert.deepEqual(listed.threads.map((s) => s.rev), [3, undefined]);
});

// Final review: a teammate's message that arrives while a fresh look at an open conversation is out is not patched into the
// page that look replaces; one more read follows, so the message cannot be lost behind the older page.
test('a change during a re-open is read again after it, not patched into the page being replaced', async () => {
  const t = setup(page([row('msg_a')]), { hold: true });
  await t.conv.call('conversationOpen', { session_id: SESSION });
  const reopening = t.conv.call('conversationOpen', { session_id: SESSION }); // the second read is held
  await turn();
  t.event('session_changed', changed('post', row('msg_b', 'second')));
  await turn();
  assert.equal(t.snapshots().length, 0, 'nothing patched while the look is out');
  t.state.held = page([row('msg_a')]); // the host read the page before the message landed
  t.state.release.shift()();
  await reopening;
  await turn();
  await turn();
  assert.equal(t.state.reads, 3, 'one more read after the look');
  t.state.held = page([row('msg_a'), row('msg_b', 'second')]);
  t.state.release.shift()();
  await turn();
  await turn();
  assert.deepEqual(t.snapshots().at(-1).messages.map((m) => m.id), ['msg_a', 'msg_b']);
  t.conv.stop();
});
