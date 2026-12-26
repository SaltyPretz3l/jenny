'use strict';
// new-test-file: application-service.test.js is at 596 of 600 lines; these
// cases cover the snapshot row's start facts (2026-12-14 review F2).

const assert = require('node:assert/strict');
const test = require('node:test');

const { RuntimeApplicationService } = require('../../services/session-runtime/application-service');
const { RuntimeLaneAdmission } = require('../../services/session-runtime/lanes');
const { ResourceBroker } = require('../../services/session-runtime/resource-broker');
const { RuntimeProjectionError, projectWorkRecord } = require('../../services/session-runtime/projections');
const { RuntimeStore } = require('../../services/session-runtime/store');
const { SessionRuntimeScheduler } = require('../../services/session-runtime/scheduler');
const { cleanupTrackedResources, createTrackedTempDir } = require('../helpers/resource-cleanup');

test.afterEach(async () => cleanupTrackedResources());

function idFactory() {
  let sequence = 0;
  return prefix => `${prefix}_${++sequence}`;
}

function clock() {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 11, 14, 12, 0, tick++));
}

function submit(store, suffix) {
  return store.submit({
    idempotencyKey: `secret_idempotency_${suffix}`, projectId: 'project_s', sessionId: 'session_s',
    purpose: 'chat', input: { prompt: `super-secret-prompt-${suffix}` },
    authority: { project_id: 'project_s', root_path: 'G:\\private', root_id: 'root_s', root_revision: 1,
      device_id: 'device_s', inode: 'inode_s' },
    workId: `work_${suffix}`, turnId: `turn_${suffix}`,
  }).record;
}

function serviceFor(store) {
  const limits = {
    local: { runnable_turns: 4, inference_requests: 6, descendants: 8 },
    cloud: { runnable_turns: 2, inference_requests: 4, descendants: 0 },
    resources: { tool_operations: 4, native_processes: 3, tests: 2 },
  };
  const lanes = new RuntimeLaneAdmission({ limits, maxRunnableTurns: 3, maxInferenceRequests: 5 });
  const resourceBroker = new ResourceBroker({ limits: limits.resources, now: () => 10 });
  const real = new SessionRuntimeScheduler({
    store, lanes: new RuntimeLaneAdmission({ limits: { local: { runnable_turns: 1, inference_requests: 1,
      descendants: 0 } }, maxRunnableTurns: 1, maxInferenceRequests: 1 }),
    resolveRoute: () => null, validateWork: () => true, claimCanonical: () => true,
    startProducer: () => true, pauseProducer: () => true,
  });
  const scheduler = { enabled: false, closing: false, canResume: work => real.canResume(work),
    tryDispatch() { throw new Error('dispatch must not run during inspection'); } };
  return new RuntimeApplicationService({ getRuntime: () => ({ store, lanes, resourceBroker, scheduler }) });
}

// The reviewed session: a reply that had run 45 tool calls was paused by the
// restart and drawn as the owner's unsent queued message. The row now says the
// work already started and that a restart paused it.
test('snapshot rows say whether the work started and why a restart paused it', () => {
  const root = createTrackedTempDir('jenny-runtime-snapshot-started-');
  const store = new RuntimeStore(root, { createId: idFactory(), now: clock() });
  const attempt = { attempt_id: 'attempt_1', stream_id: 'stream_1', incarnation: 'incarnation_1',
    authority_revision: 'private_authority_revision' };
  const running = submit(store, '1');
  store.transition(running.work_id, { expectedRevision: running.revision, to: 'running', reason: 'started', attempt });
  const reopened = new RuntimeStore(root, { createId: idFactory(), now: clock() });
  submit(reopened, '2');
  const service = serviceFor(reopened);
  const facts = rows => Object.fromEntries(rows.map(row => [row.work_id, [row.status, row.started, row.recovery_kind, row.resumable]]));
  // Only a paused row is read: a pending one stays index-only (null facts).
  const expected = { work_1: ['paused', true, 'restart_paused', false], work_2: ['pending', null, null, null] };

  for (const request of [{ limit: 100 }, { view: 'runs', limit: 100, finished_since: '2026-12-14T00:00:00.000Z' }]) {
    const result = service.getSnapshot(request);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(facts(result.work), expected, JSON.stringify(request));
    const serialized = JSON.stringify(result);
    for (const forbidden of ['super-secret-prompt', 'private_authority_revision', 'attempt_1']) {
      assert.equal(serialized.includes(forbidden), false, forbidden);
    }
  }
  const work = service.getWork({ work_id: 'work_1' }).work;
  assert.deepEqual([work.started, work.recovery_kind], [true, 'restart_paused']);
});

test('finished rows stay index-only and the projection refuses a malformed start fact', () => {
  const store = new RuntimeStore(createTrackedTempDir('jenny-runtime-snapshot-finished-'), { createId: idFactory(), now: clock() });
  const work = submit(store, '3');
  store.transition(work.work_id, { expectedRevision: work.revision, to: 'cancelled', reason: 'user' });
  const service = serviceFor(store);
  let reads = 0;
  const get = store.get.bind(store);
  store.get = id => { reads += 1; return get(id); };
  const [row] = service.getSnapshot({ limit: 100 }).work;
  assert.deepEqual([row.status, row.started, row.recovery_kind, reads], ['cancelled', null, null, 0]);
  const record = get('work_3');
  assert.throws(() => projectWorkRecord({ ...record, started: 'yes' }), RuntimeProjectionError);
  assert.throws(() => projectWorkRecord({ ...record, recovery_kind: 'reboot' }), RuntimeProjectionError);
  assert.equal(projectWorkRecord(record).work.started, null, 'a record read with no decoration claims nothing');
});

test('a work read tells a person\'s waiting message from work the app queued, with its whole visible text (row 277 G8)', () => {
  const store = new RuntimeStore(createTrackedTempDir('jenny-runtime-waiting-text-'), { createId: idFactory(), now: clock() });
  const read = (suffix, input) => {
    const { record } = store.submit({ idempotencyKey: `message_key_${suffix}`, projectId: 'project_s', sessionId: 'session_s', purpose: 'chat', input,
      authority: { project_id: 'project_s', root_path: 'G:\\private', root_id: 'root_s', root_revision: 1, device_id: 'device_s', inode: 'inode_s' },
      workId: `work_m${suffix}`, turnId: `turn_m${suffix}` });
    const { work } = projectWorkRecord(record);
    return [work.user_message, work.waiting_text, work.rewritten];
  };
  const long = 'y'.repeat(500);
  assert.deepEqual(read('1', { kind: 'immediate_chat', request: { visiblePrompt: long, prompt: 'expanded' } }), [true, long, false]);
  assert.deepEqual(read('2', { kind: 'immediate_chat', request: { prompt: 'expanded' } }), [true, null, false], 'what only the model gets is never sent');
  assert.deepEqual(read('3', { kind: 'immediate_chat', request: { visiblePrompt: 'Check the build', prompt: 'x', applicationTurn: 'scheduled_check' } }), [false, null, false]);
  assert.deepEqual(read('4', { kind: 'command_proposal', command: 'npm test' }), [false, null, false]);
});
