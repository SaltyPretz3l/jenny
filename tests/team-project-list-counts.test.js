'use strict';

// new-test-file: tests/team-project-conversations.test.js (project-list.js's unit lane) is at the 600-line cap.
// Row 175 F9: project-list.js seeds the per-conversation activity and this member's waiting approvals from the host's
// `sessions.list` counts at connect, on a resync and on a reconnect, against a fake manager (no host); live events take
// over from the first one that names an approval; a malformed count from the host is dropped by main.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createProjectList } = require('../services/team/project-list');

const PROJECT = 'project_aaaaaaaaaaaa';
const S1 = 'sess_1111111111111111111111111111111a';
const S2 = 'sess_2222222222222222222222222222222b';
const S3 = 'sess_3333333333333333333333333333333c';

function listOf(role, sessions) {
  const answers = {
    'projects.list': { ok: true, projects: [{ id: PROJECT, name: 'Atlas', root_revision: 1, role }], files_supported: true },
    'sessions.list': { ok: true, sessions },
  };
  const pushes = [];
  const manager = { command: async (operation) => answers[operation] ?? { ok: true } };
  const list = createProjectList({ manager, teamId: 'team_a', push: (payload) => pushes.push(payload) });
  return { list, pushes, answers };
}
const row = (sessionId, waiting) => ({ session_id: sessionId, title: 'T', project_id: PROJECT, ...(waiting ? { waiting } : {}) });
const lastWaiting = (pushes, sessionId) => pushes.filter((p) => p.kind === 'project_waiting' && p.session_id === sessionId).at(-1);
const turn = () => new Promise((resolve) => setImmediate(resolve));

test('counts present at connect are seeded into the activity the store takes, and the waiting count of a writer', async () => {
  const { list, pushes } = listOf('writer', [row(S1, { approvals: 2, questions: 1 }), row(S2, { approvals: 0, questions: 0 }),
    row(S3, { approvals: 0, questions: 3 })]);
  assert.equal((await list.refresh()).ok, true);
  const view = pushes.filter((p) => p.kind === 'projects').at(-1);
  assert.deepEqual(view.activity, { [S1]: { approvals: 2, running: false, questions: 1 },
    [S3]: { approvals: 0, running: false, questions: 3 } });
  assert.deepEqual(lastWaiting(pushes, S1), { kind: 'project_waiting', team_id: 'team_a', session_id: S1, project_id: PROJECT, title: 'T', count: 2 });
  assert.equal(lastWaiting(pushes, S2), undefined, 'nothing waits there: no push');
  list.stop();
});

test('a reader\'s activity is seeded but nothing waits for them', async () => {
  const { list, pushes } = listOf('reader', [row(S1, { approvals: 1, questions: 0 })]);
  await list.refresh();
  assert.deepEqual(list.view().activity, { [S1]: { approvals: 1, running: false } });
  assert.equal(pushes.some((p) => p.kind === 'project_waiting'), false);
  list.stop();
});

test('live events take over from the seeded counts: a decision, a question answered, the run\'s end', async () => {
  const { list, pushes } = listOf('admin', [row(S1, { approvals: 1, questions: 1 }), row(S2, { approvals: 1, questions: 0 })]);
  await list.refresh();
  // The seeded approval is decided (its id was never seen live): the count goes, for the store and the waiting count.
  list.onEvent({ event_type: 'decision_changed', session_id: S1, stream_id: 'stream_1', approval_id: 'approval_x',
    prompter_member_id: null, approver_member_id: null, approved: true });
  assert.deepEqual(pushes.filter((p) => p.kind === 'activity').at(-1), { kind: 'activity', team_id: 'team_a', session_id: S1,
    approvals: 0, running: false, questions: 1 });
  assert.equal(lastWaiting(pushes, S1).count, 0);
  list.onEvent({ event_type: 'decision_changed', session_id: S1, stream_id: 'stream_1', question_ref: 'question_1',
    prompter_member_id: null });
  assert.deepEqual(pushes.filter((p) => p.kind === 'activity').at(-1), { kind: 'activity', team_id: 'team_a', session_id: S1,
    approvals: 0, running: false });
  // The host republishes the seeded approval as unattended: it counts once, by its id now.
  list.onEvent({ event_type: 'approval_unattended', session_id: S2, stream_id: 'stream_2', approval_id: 'approval_y',
    prompter_member_id: null });
  assert.equal(list.view().activity[S2].approvals, 1);
  assert.equal(lastWaiting(pushes, S2).count, 1);
  list.onEvent({ event_type: 'chat_stream', session_id: S2, stream_id: 'stream_2', event: { type: 'complete' } });
  assert.deepEqual(list.view().activity, {});
  assert.equal(lastWaiting(pushes, S2).count, 0);
  list.stop();
});

// A card nobody answers starts to wait durably: the host withdraws the live one and sends no end of the turn (2026-12-25).
test('a card that starts to wait stops the running dot, and its count outlives the next turn in that chat', async () => {
  const { list, pushes, answers } = listOf('writer', [row(S1)]);
  await list.refresh();
  const stream = (stream_id, inner) => list.onEvent({ event_type: 'chat_stream', session_id: S1, stream_id, event: inner });
  stream('stream_1', { type: 'started' });
  stream('stream_1', { type: 'tool_approval_needed', approval_id: 'approval_1' });
  assert.deepEqual(list.view().activity[S1], { approvals: 1, running: true });
  list.onEvent({ event_type: 'decision_changed', session_id: S1, stream_id: 'stream_1', approval_id: 'approval_1', prompter_member_id: null });
  assert.equal(pushes.filter((p) => p.kind === 'activity').at(-1).running, false);
  answers['sessions.list'] = { ok: true, sessions: [row(S1, { approvals: 1, questions: 0 })] };
  list.onEvent({ event_type: 'session_changed', session_id: S1, reason: 'review' });
  for (let i = 0; i < 5; i += 1) await turn();
  const waits = { [S1]: { approvals: 1, running: false } };
  assert.deepEqual(list.view().activity, waits);
  stream('stream_2', { type: 'started' });
  stream('stream_2', { type: 'complete' });
  assert.deepEqual(list.view().activity, waits, 'no gap while the list is read');
  for (let i = 0; i < 5; i += 1) await turn();
  assert.deepEqual(list.view().activity, waits);
  assert.equal(lastWaiting(pushes, S1).count, 1);
  // An answered card's decision leaves the running state to its turn.
  stream('stream_3', { type: 'started' });
  list.onEvent({ event_type: 'decision_changed', session_id: S1, stream_id: 'stream_3', approval_id: 'approval_1', prompter_member_id: null, approved: true });
  assert.equal(list.view().activity[S1].running, true);
  list.stop();
});

test('a resync and a reconnect clear the counts and the read that follows seeds them again', async () => {
  const { list, pushes, answers } = listOf('writer', [row(S1, { approvals: 1, questions: 0 })]);
  await list.refresh();
  answers['sessions.list'] = { ok: true, sessions: [row(S1, { approvals: 0, questions: 0 }), row(S2, { approvals: 1, questions: 0 })] };
  list.onEvent({ event_type: 'resync_required' });
  for (let i = 0; i < 5; i += 1) await turn();
  assert.deepEqual(list.view().activity, { [S2]: { approvals: 1, running: false } });
  assert.equal(lastWaiting(pushes, S1).count, 0);
  assert.equal(lastWaiting(pushes, S2).count, 1);
  list.clearActivity();
  assert.deepEqual(list.view().activity, {});
  assert.equal(lastWaiting(pushes, S2).count, 0);
  await list.refresh();
  assert.deepEqual(list.view().activity, { [S2]: { approvals: 1, running: false } });
  list.stop();
});

test('a malformed count from the host is dropped by main and seeds nothing; an older host\'s rows change nothing', async () => {
  const { list, pushes } = listOf('writer', [row(S1, { approvals: 999, questions: 0 }), row(S2, { approvals: '1', questions: 0 }),
    row(S3)]);
  await list.refresh();
  const view = pushes.filter((p) => p.kind === 'projects').at(-1);
  assert.equal(view.conversations.length, 3, 'the rows stay');
  assert.equal(view.conversations.some((r) => Object.hasOwn(r, 'waiting')), false);
  assert.deepEqual(view.activity, {});
  assert.equal(pushes.some((p) => p.kind === 'project_waiting'), false);
  list.stop();
});

// Row 175 F13 (D8): the host sends `teammate_asked` to the asked member alone; main tells it as an `asked` notice.
test('a teammate\'s ask is an asked notice naming the asker, each time; a malformed one tells nothing', async () => {
  const { list, pushes } = listOf('reader', [row(S1)]);
  await list.refresh();
  const asker = 'member_aaaaaaaaaaaaaaaaaaaaaa';
  const ask = { event_type: 'teammate_asked', session_id: S1, project_id: PROJECT, asker_member_id: asker,
    asked_member_id: 'member_bbbbbbbbbbbbbbbbbbbbbb' };
  list.onEvent(ask);
  list.onEvent({ ...ask, approval_id: 'approval_1', text: 'secret prompt' });
  list.onEvent({ ...ask, asker_member_id: 'Alice' });
  const told = pushes.filter((p) => p.kind === 'project_notice');
  assert.deepEqual(told.map(({ notice_id: _id, ...rest }) => rest), [
    { kind: 'project_notice', team_id: 'team_a', session_id: S1, project_id: PROJECT, title: 'T', notice: 'asked', asker_member_id: asker },
    { kind: 'project_notice', team_id: 'team_a', session_id: S1, project_id: PROJECT, title: 'T', notice: 'asked', asker_member_id: asker,
      approval_id: 'approval_1' }]);
  assert.notEqual(told[0].notice_id, told[1].notice_id);
  list.stop();
});

// Team review fixes (row 201), Part III: an approval that timed out ends with its `tool_use` alone (no
// decision_changed, the run goes on), so the badge count must leave with it, like the waiting count does.
test('a timed-out approval leaves the badge count; a live one and an unrelated tool_use stay', async () => {
  const { list, pushes } = listOf('writer', [row(S1)]);
  await list.refresh();
  const stream = (inner) => list.onEvent({ event_type: 'chat_stream', session_id: S1, stream_id: 'stream_1', event: inner });
  stream({ type: 'started' });
  stream({ type: 'tool_approval_needed', approval_id: 'approval_a', call_id: 'call_a' });
  stream({ type: 'tool_approval_needed', approval_id: 'approval_b', call_id: 'call_b' });
  assert.equal(list.view().activity[S1].approvals, 2);
  stream({ type: 'tool_use', approval_id: 'approval_a', status: 'running' });
  assert.equal(list.view().activity[S1].approvals, 2, 'a tool_use that is not a timeout changes nothing');
  stream({ type: 'tool_use', approval_id: 'approval_a', status: 'timeout' });
  assert.equal(list.view().activity[S1].approvals, 1);
  assert.deepEqual(pushes.filter((p) => p.kind === 'activity').at(-1), { kind: 'activity', team_id: 'team_a', session_id: S1,
    approvals: 1, running: true });
  stream({ type: 'tool_use', approval_id: 'approval_a', status: 'timeout' });
  assert.equal(list.view().activity[S1].approvals, 1, 'the same timeout twice counts once');
  stream({ type: 'tool_use', approval_id: 'approval_b', status: 'timeout' });
  assert.equal(list.view().activity[S1].approvals, 0);
  list.stop();
});

test('a timed-out approval the list only seeded (no live id) leaves the badge count too', async () => {
  const { list } = listOf('writer', [row(S1, { approvals: 1, questions: 0 })]);
  await list.refresh();
  list.onEvent({ event_type: 'chat_stream', session_id: S1, stream_id: 'stream_1',
    event: { type: 'tool_use', approval_id: 'approval_seeded', status: 'timeout' } });
  assert.equal(list.view().activity[S1]?.approvals ?? 0, 0);
  list.stop();
});

// Row 223 Phase 5 (C17): the push names the project and title, and carries the host's `since` while the count is seeded.
test('a seeded waiting count carries project, title and the host\'s since; a live approval event drops since', async () => {
  const since = '2026-12-07T09:30:00.000Z';
  const { list, pushes, answers } = listOf('writer', [row(S1, { approvals: 1, questions: 0, since }), row(S2, { approvals: 1, questions: 0, since: 'noon' })]);
  await list.refresh();
  assert.deepEqual(lastWaiting(pushes, S1), { kind: 'project_waiting', team_id: 'team_a', session_id: S1, project_id: PROJECT, title: 'T', count: 1, since });
  assert.equal(Object.hasOwn(lastWaiting(pushes, S2), 'since'), false, 'a malformed since is not sent');
  list.onEvent({ event_type: 'approval_unattended', session_id: S1, stream_id: 'stream_1', approval_id: 'approval_y', prompter_member_id: null });
  assert.equal(Object.hasOwn(lastWaiting(pushes, S1), 'since'), false, 'live ids count from here');
  assert.equal(lastWaiting(pushes, S1).count, 1);
  answers['sessions.list'] = { ok: true, sessions: [row(S2, { approvals: 1, questions: 0, since: '2026-12-07T10:00:00.000Z' })] };
  list.onEvent({ event_type: 'resync_required' });
  for (let i = 0; i < 5; i += 1) await turn();
  assert.equal(lastWaiting(pushes, S2).since, '2026-12-07T10:00:00.000Z', 'a moved since is pushed again');
  list.stop();
});

test('an ask carries its note and tag into the asked notice only when the event had them', async () => {
  const { list, pushes } = listOf('reader', [row(S1)]);
  await list.refresh();
  const ask = { event_type: 'teammate_asked', session_id: S1, project_id: PROJECT, asker_member_id: 'member_aaaaaaaaaaaaaaaaaaaaaa',
    asked_member_id: 'member_bbbbbbbbbbbbbbbbbbbbbb', approval_id: 'approval_1' };
  list.onEvent(ask);
  list.onEvent({ ...ask, note: 'Please check the path', tagged: true });
  list.onEvent({ ...ask, note: 'x'.repeat(201) });
  const told = pushes.filter((p) => p.kind === 'project_notice');
  assert.equal(Object.hasOwn(told[0], 'note') || Object.hasOwn(told[0], 'tagged'), false, 'an older host\'s event adds nothing');
  assert.deepEqual([told[1].note, told[1].tagged], ['Please check the path', true]);
  assert.equal(told.length, 2, 'a note over 200 characters fails the event');
  list.stop();
});

test('row 223 Phase 5: a session_changed review reads the list again, so a card that began waiting durably is counted with its since', async () => {
  const { list, pushes, answers } = listOf('writer', [row(S1)]);
  assert.equal((await list.refresh()).ok, true);
  assert.equal(lastWaiting(pushes, S1), undefined);
  answers['sessions.list'] = { ok: true, sessions: [row(S1, { approvals: 1, questions: 0, since: '2026-12-07T09:30:00.000Z' })] };
  list.onEvent({ event_type: 'session_changed', session_id: S1, reason: 'review' });
  await turn(); await turn();
  assert.deepEqual(lastWaiting(pushes, S1), { kind: 'project_waiting', team_id: 'team_a', session_id: S1, project_id: PROJECT, title: 'T',
    count: 1, since: '2026-12-07T09:30:00.000Z' });
});

// Row 223 L10: an ask that joined Next up keeps its own-turn notice by its queue id until its turn starts.
const Q1 = 'q_0123456789ABCDEFGHJKMNPQR1';
const Q2 = 'q_0123456789ABCDEFGHJKMNPQR2';
const stream = (type, id = 'stream_1', event = {}) => ({ event_type: 'chat_stream', session_id: S1, stream_id: id, event: { type, ...event } });
const notices = (pushes) => pushes.filter((p) => p.kind === 'project_notice').map((p) => p.notice);
async function queuedList() { const f = listOf('writer', [row(S1)]); await f.list.refresh(); return f; }

test('a queued ask starts as this member\'s turn after the ones ahead of it; a dropped or removed ask, a delete and a stop forget it', async () => {
  const { list, pushes } = await queuedList();
  list.sending(S1); list.queued(S1, Q1, 4); // three asks wait ahead of it
  list.onEvent(stream('started', 'stream_a')); list.onEvent(stream('complete', 'stream_a'));
  list.onEvent({ event_type: 'team_conv_queue_changed', session_id: S1, size: 1, dropped: ['q_0123456789ABCDEFGHJKMNPQRX'] });
  list.onEvent(stream('started', 'stream_b')); list.onEvent(stream('complete', 'stream_b'));
  assert.deepEqual(notices(pushes), [], 'the turns ahead of it are not this member\'s');
  list.onEvent(stream('started', 'stream_c')); list.onEvent(stream('complete', 'stream_c'));
  assert.deepEqual(notices(pushes), ['finished']);
  list.sending(S1); list.queued(S1, Q2, 1);
  list.onEvent({ event_type: 'team_conv_queue_changed', session_id: S1, size: 0, dropped: [Q2] });
  list.onEvent(stream('started', 'stream_d')); list.onEvent(stream('complete', 'stream_d'));
  list.sending(S1); list.queued(S1, Q2, 1); list.queueGone(S1, Q2);
  list.onEvent(stream('started', 'stream_e')); list.onEvent(stream('complete', 'stream_e'));
  list.sending(S1); list.queued(S1, Q2, 1);
  list.onEvent({ event_type: 'session_changed', session_id: S1, reason: 'renamed', state: 'deleted' });
  list.onEvent(stream('started', 'stream_f')); list.onEvent(stream('complete', 'stream_f'));
  list.sending(S1); list.queued(S1, Q2, 1); list.stop();
  list.onEvent(stream('started', 'stream_g'));
  assert.deepEqual(notices(pushes), ['finished'], 'dropped, removed, deleted and stopped asks tell nothing');
});

test('a queued ask keeps at most eight entries per conversation', async () => {
  const { list, pushes } = await queuedList();
  for (let i = 0; i < 10; i += 1) { list.sending(S1); list.queued(S1, 'q_0123456789ABCDEFGHJKMNPQ0' + (i % 10), 1); }
  for (let i = 0; i < 10; i += 1) { list.onEvent(stream('started', 'stream_' + i)); list.onEvent(stream('complete', 'stream_' + i)); }
  assert.equal(notices(pushes).length, 8);
});

// A question asked mid-turn is counted from its live event (the list read is not waited for).
const asked = (stream_id = 'stream_1') => ({ event_type: 'chat_stream', session_id: S1, stream_id,
  event: { type: 'question_batch', call_id: 'call_q', text: 'secret question' } });
const answered = (ref) => ({ event_type: 'decision_changed', session_id: S1, stream_id: 'stream_1', question_ref: ref, prompter_member_id: null });
const run = (type, stream_id = 'stream_1') => ({ event_type: 'chat_stream', session_id: S1, stream_id, event: { type } });

test('a live question counts at once, leaves when answered, and a second one in the same turn counts again', async () => {
  const { list, pushes } = listOf('writer', [row(S1)]);
  await list.refresh();
  list.sending(S1);
  list.onEvent(run('started'));
  list.onEvent(asked());
  assert.deepEqual(pushes.filter((p) => p.kind === 'activity').at(-1), { kind: 'activity', team_id: 'team_a', session_id: S1,
    approvals: 0, running: true, questions: 1 });
  list.onEvent(asked()); // the same question told twice is one
  assert.equal(list.view().activity[S1].questions, 1);
  assert.deepEqual(notices(pushes), ['question'], 'one notice for the one question');
  assert.equal(pushes.some((p) => p.kind === 'project_waiting'), false, 'a question is not a waiting approval too');
  list.onEvent(answered('question_1'));
  assert.deepEqual(list.view().activity[S1], { approvals: 0, running: true });
  list.onEvent(asked());
  assert.equal(list.view().activity[S1].questions, 1);
  list.onEvent(answered('question_2'));
  assert.equal(list.view().activity[S1].questions, undefined);
  list.stop();
});

test('a live question leaves with its turn (ended or failed), and a new turn starts with none', async () => {
  const { list } = listOf('writer', [row(S1)]);
  await list.refresh();
  for (const end of ['complete', 'error', 'cancelled', 'failed']) {
    list.onEvent(run('started'));
    list.onEvent(asked());
    assert.equal(list.view().activity[S1].questions, 1, end);
    list.onEvent(run(end));
    assert.deepEqual(list.view().activity, {}, end);
  }
  list.onEvent(asked()); // a turn that ended on its questions sends no end
  list.onEvent(run('started', 'stream_2'));
  assert.deepEqual(list.view().activity[S1], { approvals: 0, running: true });
  list.stop();
});

test('a list read and a live question count the same question once; a read older than the question does not drop it', async () => {
  for (const [listed, order] of [[1, 'read first'], [1, 'event first'], [0, 'event first']]) {
    const { list, answers } = listOf('writer', [row(S1)]);
    await list.refresh();
    answers['sessions.list'] = { ok: true, sessions: [row(S1, { approvals: 0, questions: listed })] };
    const read = async () => { list.onEvent({ event_type: 'session_changed', session_id: S1, reason: 'status' }); for (let i = 0; i < 5; i += 1) await turn(); };
    list.onEvent(run('started'));
    if (order === 'read first') { await read(); list.onEvent(asked()); } else { list.onEvent(asked()); await read(); }
    assert.equal(list.view().activity[S1].questions, 1, `${listed} ${order}`);
    list.onEvent(answered('question_1'));
    assert.equal(list.view().activity[S1].questions, undefined, `${listed} ${order}: answered`);
    list.stop();
  }
});
