'use strict';

// Plan Q13 (row 69): the primary Jenny chat's chat turns take one priority slot per lane so the
// orchestrating chat runs beside a streaming or approval-paused worker chat.

const assert = require('node:assert/strict');
const test = require('node:test');

const { RuntimeLaneAdmission, captureRuntimeRoute } = require('../../services/session-runtime/lanes');
const { RuntimeStore } = require('../../services/session-runtime/store');
const { SessionRuntimeScheduler } = require('../../services/session-runtime/scheduler');
const { cleanupTrackedResources, createTrackedTempDir } = require('../helpers/resource-cleanup');

test.afterEach(async () => cleanupTrackedResources());

function createStore(prefix) {
  let sequence = 0;
  let tick = 0;
  return new RuntimeStore(createTrackedTempDir(prefix), {
    createId: p => `${p}_${++sequence}`,
    now: () => new Date(Date.UTC(2026, 9, 20, 12, 0, tick++)),
  });
}

function submit(store, suffix, { sessionId }) {
  const projectId = `project_${suffix}`;
  return store.submit({
    idempotencyKey: `idempotency_${suffix}`,
    projectId,
    sessionId,
    purpose: 'chat',
    input: { prompt: `prompt-${suffix}` },
    authority: {
      project_id: projectId, root_path: `G:\\private-${suffix}`, root_id: `root_${suffix}`,
      root_revision: Number(suffix), device_id: `device_${suffix}`, inode: `inode_${suffix}`,
    },
    workId: `work_${suffix}`,
    turnId: `turn_${suffix}`,
  }).record;
}

test('the scheduler admits a priority turn beside a running worker on the same local lane (plan Q13)', async () => {
  const store = createStore('jenny-runtime-application-priority-');
  const lanes = new RuntimeLaneAdmission();
  const route = captureRuntimeRoute({ engine_type: 'ollama', provider_id: 'ollama',
    configuration_revision: 'revision_1', requires_gpu: true, resource_class: 'local' });
  const producerCalls = [];
  const scheduler = new SessionRuntimeScheduler({ store, lanes, resolveRoute: () => route,
    validateWork: () => {}, claimCanonical: work => ({ streamId: `stream_${work.work_id}`,
      authorityRevision: 'authority_1', rollbackBeforeStart: () => true, assertCurrent: () => {} }),
    startProducer: () => new Promise((resolve, reject) => producerCalls.push({ resolve, reject })),
    isPriorityTurn: work => work.session_id === 'session_jenny' });
  const worker = submit(store, '1', { sessionId: 'session_worker' });
  assert.equal(scheduler.tryDispatch(worker.work_id).status, 'started');
  const other = submit(store, '2', { sessionId: 'session_other' });
  assert.equal(scheduler.tryDispatch(other.work_id).reason, 'lane_capacity', 'an ordinary second turn waits');
  const jenny = submit(store, '3', { sessionId: 'session_jenny' });
  assert.equal(scheduler.tryDispatch(jenny.work_id).status, 'started', 'the primary takes the priority slot');
  assert.equal(scheduler.tryDispatch(other.work_id).reason, 'lane_capacity', 'the worker slot is unchanged');
  assert.equal(lanes.snapshot().active_leases, 2);
  for (const call of producerCalls) call.resolve({ status: 'completed', producerSettled: true, canonicalSettled: true });
});

test('row 257 1F: a background helper on the loaded model goes first; one passed over three times keeps its place', () => {
  const loaded = new Set(['bg_same']);
  const scheduler = new SessionRuntimeScheduler({ store: createStore('jenny-runtime-model-order-'),
    lanes: new RuntimeLaneAdmission(), resolveRoute: () => null, validateWork: () => {}, claimCanonical: () => null,
    startProducer: () => {}, isBackgroundPending: item => item.work_id.startsWith('bg_'),
    isOnLoadedModel: item => loaded.has(item.work_id) });
  const ids = ['owner_1', 'bg_other', 'bg_same', 'owner_2'];
  const order = (list = ids) => scheduler.passOrder(scheduler, list.map(work_id => ({ work_id }))).map(item => item.work_id);
  assert.deepEqual(order(), ['owner_1', 'owner_2', 'bg_same', 'bg_other'], 'owner work first, then the same-model helper');
  order();
  order();
  assert.deepEqual(order(), ['owner_1', 'owner_2', 'bg_same', 'bg_other'], 'passes that dispatch nothing never age it');
  // Same-model helpers run ahead of it one after another (each pass sees the last one gone). The pass that sees the
  // third one gone is the one that keeps its place: exactly three ran ahead of it, not four.
  for (const [next, first] of [['bg_same_2', 'bg_same_2'], ['bg_same_3', 'bg_same_3'], ['bg_same_4', 'bg_other']]) {
    loaded.add(next);
    assert.deepEqual(order(['owner_1', 'bg_other', next]), ['owner_1', first, ...(first === next ? ['bg_other'] : [next])],
      `with ${next} waiting`);
  }
  assert.equal(scheduler.modelSkips.get('bg_other'), 3);
  loaded.add('bg_same_5');
  assert.deepEqual(order(['bg_other', 'bg_same_5']), ['bg_other', 'bg_same_5'], 'it keeps its place while it waits');
  loaded.clear();
  scheduler.passOrder(scheduler, [{ work_id: 'owner_1' }, { work_id: 'bg_new' }]);
  assert.equal(scheduler.modelSkips.size, 0, 'a helper that is no longer waiting is forgotten');
});

test('row 257 1F: a waiting work is on the loaded model only when its engine and its own request\'s model match, read once', () => {
  const { createLoadedModelCheck } = require('../../services/session-runtime/composition');
  const works = { a: ['openai-compatible', 'glimmer-1.5'], b: ['openai-compatible', 'qwen-4'], c: ['openai-compatible', ''],
    d: ['ollama', 'glimmer-1.5'] };
  const reads = [];
  const store = { get: (id) => { reads.push(id); return id in works
    ? { input: { route: { engine_type: works[id][0] }, request: { runtimePreferredModel: works[id][1] } } } : null; } };
  const onLoadedModel = createLoadedModelCheck(store, 4);
  const key = 'openai-compatible\nglimmer-1.5';
  const at = id => onLoadedModel(key, { work_id: id });
  assert.deepEqual([at('a'), at('b'), at('c'), at('d'), onLoadedModel('', { work_id: 'a' }), at('gone')],
    [true, false, false, false, false, false], 'the same model on another engine is not the loaded one');
  assert.deepEqual([at('b'), at('c'), at('d'), at('gone'), at('a')], [false, false, false, false, true]);
  assert.deepEqual(reads, ['a', 'b', 'c', 'd', 'gone', 'a'], 'each waiting work is read once; the oldest is dropped past the cap');
});
