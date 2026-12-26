'use strict';

// new-test-file: row 257 section 8.2, a new surface (helper transcript caps) with its own module.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ElectronSessionStore } = require('../services/backend/electron-session-store');
const { createHelperSessionRetention, createHelperStorageFloor, planHelperRetention, removeOrphanedWork,
  HELPER_TRANSCRIPTS_PER_PARENT, HELPER_TRANSCRIPTS_TOTAL, HELPER_REPORTS_PER_PARENT, HELPER_REPORTS_TOTAL,
  HELPER_IDLE_DELETE_MS, STORAGE_FLOOR_BYTES } = require('../services/backend/helper-session-retention');
const { ownMessages } = require('../services/backend/helper-session-list');
const { deleteSessionWithQuiescence } = require('../services/backend/backend-session-delete-lifecycle');
const { idleChat, launchRunning, reply } = require('./helpers/subagent-idle-chat');
const { waitFor } = require('./helpers/session-runtime-chat-adapter-harness');

const NOW = Date.parse('2026-12-21T12:00:00Z');
const stamp = (ageMs = 0) => new Date(NOW - ageMs).toISOString();
const helper = (id, parent, { pruned = false, age = 0 } = {}) => ({ id, session_type: 'helper', updated_at: stamp(age),
  helper_meta: { parent_session_id: parent, helper_id: `work_${id}` }, ...(pruned ? { helper_pruned_at: stamp(age) } : {}) });
const chat = id => ({ id, session_type: 'chat', updated_at: stamp() });
const ids = rows => rows.map(row => row.id);

test('the caps are the section 8.2 numbers', () => {
  assert.deepEqual([HELPER_TRANSCRIPTS_PER_PARENT, HELPER_TRANSCRIPTS_TOTAL, HELPER_REPORTS_PER_PARENT, HELPER_REPORTS_TOTAL],
    [32, 128, 256, 2000]);
  assert.deepEqual([HELPER_IDLE_DELETE_MS, STORAGE_FLOOR_BYTES], [90 * 86_400_000, 512 * 1024 * 1024]);
});

test('the plan prunes the oldest full transcripts past the caps and deletes reports past theirs; chats are never candidates', () => {
  const rows = [helper('h5', 'a'), chat('c1'), helper('h4', 'a'), helper('h3', 'b'), helper('h2', 'a'), helper('h1', 'b')];
  assert.deepEqual(ids(planHelperRetention(rows, { limits: { perParent: 2, total: 10 }, nowMs: NOW }).prune), ['h2']);
  assert.deepEqual(ids(planHelperRetention(rows, { limits: { perParent: 10, total: 3 }, nowMs: NOW }).prune), ['h1', 'h2']);
  assert.deepEqual(planHelperRetention(rows, { nowMs: NOW }), { prune: [], remove: [] });
  assert.deepEqual(planHelperRetention(null), { prune: [], remove: [] });
  // Compact reports have their own, larger caps, and past them the session goes.
  const reports = [helper('r3', 'a', { pruned: true }), helper('f1', 'a'), helper('r2', 'a', { pruned: true }), helper('r1', 'a', { pruned: true })];
  const plan = planHelperRetention(reports, { limits: { perParent: 1, reportsPerParent: 1 }, nowMs: NOW });
  assert.deepEqual([ids(plan.prune), ids(plan.remove)], [[], ['r1', 'r2']], 'a full transcript does not count against the reports');
});

test('the plan deletes an orphan and a helper idle past 90 days, and under the storage floor prunes all but each chat\'s newest', () => {
  const rows = [helper('h4', 'a'), helper('h3', 'gone'), helper('h2', 'a'), helper('h1', 'b', { age: HELPER_IDLE_DELETE_MS + 1 }),
    helper('h0', 'b', { age: HELPER_IDLE_DELETE_MS - 1 })];
  const plan = planHelperRetention(rows, { nowMs: NOW, parentExists: id => id !== 'gone' });
  assert.deepEqual([ids(plan.prune), ids(plan.remove)], [[], ['h1', 'h3']]);
  const low = planHelperRetention(rows, { nowMs: NOW, parentExists: id => id !== 'gone', lowStorage: true });
  assert.deepEqual(ids(low.prune), ['h2'], 'each chat keeps its newest full transcript');
  assert.deepEqual(ids(planHelperRetention([{ ...helper('x', 'a'), helper_meta: {} }], { nowMs: NOW }).remove), ['x'],
    'a helper that names no parent is an orphan');
});

// A real session store with helpers of one parent chat, and a runtime store the test sets.
function realStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-helper-retention-'));
  const store = new ElectronSessionStore(path.join(dir, 'sessions.json'), { logger() {} });
  t.after(() => { store.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const parent = store.createSession({ title: 'Parent' }).id;
  let n = 0;
  const addHelper = () => {
    n += 1;
    const id = `sess_child_${String(n).repeat(64).slice(0, 64)}`;
    store.createSessionWithId(id, { title: `Helper ${n}`, sessionType: 'helper',
      helperMeta: { schema_version: 1, helper_id: `childwork_${String(n).repeat(64).slice(0, 64)}`, parent_session_id: parent,
        root_run_id: `rootrun_${'9'.repeat(64)}`, depth: 1 } });
    store.appendMessage(id, { id: `u_${n}`, role: 'user', kind: 'message', content: `Read part ${n}.`, turn_id: `turn_${n}` });
    store.appendMessage(id, { id: `t_${n}`, role: 'assistant', kind: 'message', content: '', tool_call: { name: 'read_file' }, turn_id: `turn_${n}` });
    store.appendMessage(id, { id: `a_${n}`, role: 'assistant', kind: 'message', content: `Part ${n} ${'x'.repeat(5000)}`, turn_id: `turn_${n}` });
    return id;
  };
  return { store, parent, addHelper };
}

test('pruneHelperTranscript keeps the first task and a 4,000-character report in one durable write, and refuses a stale or second prune', t => {
  const { store, addHelper } = realStore(t);
  const id = addHelper();
  const before = store.getSessionSummary(id);
  assert.equal(store.pruneHelperTranscript(id, { expectedUpdatedAt: 'stale', report: 'x' }), null);
  const summary = store.pruneHelperTranscript(id, { expectedUpdatedAt: before.updated_at, report: `R${'y'.repeat(5000)}` });
  assert.ok(summary.helper_pruned_at);
  const rows = store.getSession(id).messages;
  assert.deepEqual(rows.map(row => [row.role, row.content.length]), [['user', 'Read part 1.'.length], ['assistant', 4000]]);
  assert.equal(rows[1].turn_id, 'turn_1');
  assert.equal(store.getSessionSummary(id).message_count, 2);
  assert.equal(store.pruneHelperTranscript(id, { expectedUpdatedAt: summary.updated_at, report: 'again' }), null, 'pruned once');
  assert.equal(store.updateSession(id, { helper_pruned_at: null }).helper_pruned_at, summary.helper_pruned_at, 'no patch clears it');
  assert.equal(store.pruneHelperTranscript(store.createSession({ title: 'A chat' }).id, { expectedUpdatedAt: '', report: '' }), null);
});

test('pruning a helper that started with a copy of the chat keeps its own task and drops the copy', t => {
  const { store, parent } = realStore(t);
  const id = `sess_child_${'7'.repeat(64)}`;
  store.createSessionWithId(id, { title: 'Forked', sessionType: 'helper',
    helperMeta: { schema_version: 1, helper_id: `childwork_${'7'.repeat(64)}`, parent_session_id: parent, root_run_id: `rootrun_${'9'.repeat(64)}`, depth: 1, fork: { rows: 2, omitted: 3 } },
    seed: { messages: [{ id: 'c1', role: 'user', content: 'The chat asked.' }, { id: 'c2', role: 'assistant', content: 'Copy ends.' }], compactionSnapshot: null } });
  store.appendMessage(id, { id: 'task', role: 'user', content: 'My task', turn_id: 'turn_7' });
  store.appendMessage(id, { id: 'answer', role: 'assistant', content: 'My answer', turn_id: 'turn_7' });
  assert.ok(store.pruneHelperTranscript(id, { expectedUpdatedAt: store.getSessionSummary(id).updated_at, turnId: 'turn_7',
    report: rows => rows.map(row => row.content).join('|') }));
  const session = store.getSession(id);
  assert.deepEqual(session.messages.map(row => row.content), ['My task', 'My task|My answer']);
  assert.deepEqual(ownMessages(session).length, 2);
  assert.deepEqual(session.helper_meta.fork, { rows: 0, omitted: 3 }, 'it still says it had a copy');
});

function harness(t, { flag = true, refuse = [], works = {}, low = false } = {}) {
  const { store, parent, addHelper } = realStore(t);
  const helpers = [addHelper(), addHelper(), addHelper()]; // oldest first
  const deleted = [];
  let clock = NOW;
  const service = { featureFlags: { subagent_unified_runtime: flag }, _emitServiceLog: () => {}, sessionStore: store,
    helperStorage: { isLow: () => low },
    // The pass reads statuses from the runtime index; `get` must not be needed for them.
    sessionRuntime: { store: { get: () => assert.fail('a status is read from the index'),
      index: { summaries: Object.entries(works).map(([workId, work]) => ({ work_id: workId, status: work.status })) } } } };
  const attempts = [];
  const prune = createHelperSessionRetention(service, { now: () => clock, limits: { perParent: 1 },
    deleteSession: async (_service, id, options) => {
      assert.deepEqual(Object.keys(options), ['onlyIfIdle', 'expectedUpdatedAt']);
      attempts.push(id);
      if (refuse.includes(id)) return { deleted: false, reason: 'runtime_work_active' };
      deleted.push(id);
      store.deleteSession(id);
      return { deleted: true };
    } });
  return { store, parent, helpers, prune, deleted, attempts, advance: ms => { clock += ms; } };
}

test('a pass prunes the oldest finished transcripts past the cap, skips one still running, and is rate limited', async t => {
  const h = harness(t, { works: { [`childwork_${'1'.repeat(64)}`]: { status: 'running' } } });
  assert.equal(await h.prune(), 1);
  const pruned = h.helpers.map(id => Boolean(h.store.getSessionSummary(id).helper_pruned_at));
  assert.deepEqual(pruned, [false, true, false], 'the running helper and the newest are kept');
  assert.match(h.store.getSession(h.helpers[1]).messages[1].content, /^Part 2 x+$/u, 'the report is the helper\'s last answer');
  assert.equal(await h.prune(), 0, 'no second pass inside the interval');
  assert.deepEqual(h.deleted, []);
});

test('a pass deletes the helpers of a deleted chat, idle-only', async t => {
  const h = harness(t, { refuse: [`sess_child_${'2'.repeat(64)}`] });
  h.store.deleteSession(h.parent);
  assert.equal(await h.prune(), 2);
  assert.deepEqual(h.deleted, [h.helpers[0], h.helpers[2]], 'the busy helper stays for the next pass');
  // A refused removal waits an hour before it is tried again, so a stuck helper cannot hold the head of the queue.
  h.advance(61_000);
  await h.prune();
  assert.equal(h.attempts.filter(id => id === h.helpers[1]).length, 1);
  h.advance(60 * 60 * 1000);
  await h.prune();
  assert.equal(h.attempts.filter(id => id === h.helpers[1]).length, 2);
});

test('nothing is pruned while the unified runtime is off', async t => {
  const h = harness(t, { flag: false });
  assert.equal(await h.prune(), 0);
});

test('the storage floor reads statfs at most every 30 s and is low only on evidence', () => {
  let clock = 0;
  let free = 600 * 1024 * 1024;
  let reads = 0;
  const floor = createHelperStorageFloor('G:/profile', { now: () => clock, statfs: dir => {
    reads += 1;
    assert.equal(dir, 'G:/profile');
    if (free === null) throw new Error('EACCES');
    return { bavail: free / 4096, bsize: 4096 };
  } });
  assert.equal(floor.isLow(), false);
  free = 100 * 1024 * 1024;
  clock += 29_999;
  assert.equal(floor.isLow(), false, 'cached');
  clock += 1;
  assert.equal(floor.isLow(), true);
  free = null;
  clock += 30_000;
  assert.equal(floor.isLow(), false, 'an unreadable volume never refuses');
  assert.equal(reads, 3);
});

test('orphaned helper records go with their root; a root with a session left, an unsettled work or a run\'s child stays', () => {
  const id = n => `childwork_${String(n).repeat(64)}`;
  const grants = { 1: ['r_gone', 'owner'], 2: ['r_shared', 'turn'], 3: ['r_shared', 'turn'], 4: ['r_busy', 'turn'], 5: ['r_run', 'run'], 6: ['r_retired', 'turn'] };
  const work = n => ({ work_id: id(n), status: 'completed', input: { kind: 'child_chat', child_run: { schema_version: 2, root_run_id: grants[n][0], root_kind: grants[n][1] } } });
  const roots = new Map([['r_gone', [1]], ['r_shared', [2, 3]], ['r_busy', [4]], ['r_run', [5]]]);
  const pruned = [];
  const dropped = [];
  let pending = false;
  const service = {
    sessionStore: { peekSessionSummary: sessionId => (sessionId === 's3' ? { id: sessionId } : null), hasNewerSchema: () => false,
      hasPendingWrites: () => pending },
    sessionRuntime: { _lineageWorkSettled: workId => workId !== id(4),
      checkpointStore: { discardWorkCheckpoints: workId => dropped.push(workId) },
      store: { readOnly: false, get: workId => work(Number(workId.at(-1))), pruneWorkIds: ids => pruned.push(...ids),
        index: { summaries: [6, 5, 4, 3, 2, 1].map(n => ({ work_id: id(n), session_id: `s${n}`, status: 'completed', submission_sequence: n })) } },
      lineageStore: { readOnly: false, rootIds: { has: rootId => roots.has(rootId) },
        get: rootId => ({ children: roots.get(rootId).map(n => ({ session_id: `s${n}` })) }), retireRoot: rootId => roots.delete(rootId) } },
  };
  pending = true;
  assert.deepEqual(removeOrphanedWork(service), { removed: 0, roots: 0, after: 0 }, 'a deletion not on disk yet proves nothing');
  pending = false;
  assert.deepEqual(removeOrphanedWork(service), { removed: 2, roots: 1, after: 0 });
  assert.deepEqual([pruned, [...roots.keys()]], [[id(1), id(6)], ['r_shared', 'r_busy', 'r_run']]);
  assert.deepEqual(dropped, pruned, 'and their checkpoints first');
  service.sessionRuntime.checkpointStore.discardWorkCheckpoints = workId => { if (workId === id(1)) throw new Error('EBUSY'); };
  pruned.length = 0;
  removeOrphanedWork(service);
  assert.deepEqual(pruned, [id(6)], 'JB-358: one whose checkpoint is in use keeps its record; the rest go');
  service.sessionStore.hasNewerSchema = () => assert.fail('no lineage, no scan');
  delete service.sessionRuntime.lineageStore;
  assert.equal(removeOrphanedWork(service).removed, 0);
});

// An owner-launched helper that answered, over the real session, lineage and work stores.
async function finishedOwnerHelper(t) {
  const h = await idleChat(t);
  const launched = await launchRunning(h);
  reply(h, launched.work, 'Three modules.');
  launched.entry.complete();
  await waitFor(() => h.runtime.store.get(launched.work.work_id).status === 'completed');
  const { helper_meta: meta } = h.service.sessionStore.getSessionSummary(launched.answer.helperSessionId);
  const left = () => ({ session: Boolean(h.service.sessionStore.getSessionSummary(launched.answer.helperSessionId)),
    root: h.runtime.lineageStore.rootIds.has(meta.root_run_id), work: Boolean(h.runtime.store.get(launched.work.work_id)) });
  assert.deepEqual(left(), { session: true, root: true, work: true });
  return { h, id: launched.answer.helperSessionId, left };
}

test('row 257 audit: a helper retention deletes takes its lineage root and its work record with it, through the real deletion', async t => {
  const { h, left } = await finishedOwnerHelper(t);
  assert.equal(await createHelperSessionRetention(h.service, { limits: { idleMs: -1 } })(), 1, JSON.stringify(h.logs.slice(-3)));
  assert.deepEqual(left(), { session: false, root: false, work: false });
});

test('row 257 audit: an app exit between the deletion and the cleanup leaves a record the next pass removes; live records stay', async t => {
  const { h, id, left } = await finishedOwnerHelper(t);
  const kept = await launchRunning(h, { launchId: 'launch_kept' });
  const summary = h.service.sessionStore.getSessionSummary(id);
  assert.equal((await deleteSessionWithQuiescence(h.service, id, { onlyIfIdle: true, expectedUpdatedAt: summary.updated_at })).deleted, true);
  assert.deepEqual(left(), { session: false, root: false, work: true }, 'the deletion alone leaves the work record');
  await createHelperSessionRetention(h.service)();
  assert.equal(left().work, false);
  assert.ok(h.runtime.store.get(kept.work.work_id), 'a helper whose session is there keeps its record');
  assert.ok(h.runtime.store.get(h.started.work_id), 'a chat turn is never a candidate');
  kept.entry.complete();
});

test('row 257 audit: pruning keeps the report of the attempt itself, never an earlier attempt\'s answer', async t => {
  const { store, addHelper } = realStore(t);
  const id = addHelper();
  // A continuation is born with attempt 1's rows; its own turn asked and got no answer.
  store.appendMessage(id, { id: 'u_next', role: 'user', kind: 'message', content: 'And the tests?', turn_id: 'turn_next' });
  const service = { featureFlags: { subagent_unified_runtime: true }, _emitServiceLog: () => {}, sessionStore: store,
    sessionRuntime: { store: { index: { summaries: [{ work_id: `childwork_${'1'.repeat(64)}`, status: 'failed', turn_id: 'turn_next' }] } } } };
  assert.equal(await createHelperSessionRetention(service, { limits: { perParent: 0 } })(), 1);
  assert.deepEqual(store.getSession(id).messages.map(row => [row.role, row.content]), [['user', 'Read part 1.']]);
});

test('JB-325: helpers are not removed as orphans while the store cannot prove their chat is gone', async t => {
  for (const doubt of ['hasNewerSchema', 'hasPendingWrites']) {
    const h = harness(t);
    h.store.deleteSession(h.parent);
    const real = h.store[doubt].bind(h.store);
    h.store[doubt] = () => true;
    await h.prune();
    assert.deepEqual(h.deleted, [], doubt);
    h.store[doubt] = real;
    h.advance(61_000);
    await h.prune();
    assert.equal(h.deleted.length, 3, `${doubt}: the next pass removes them`);
  }
});
