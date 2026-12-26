'use strict';

// The scheduler under a real RuntimeStore and lane admission, with every port a recording double.
// Shared by scheduler.test.js and settlement-persistence.test.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RuntimeStore, createRuntimeStoreIO } = require('../../services/session-runtime/store');
const { RuntimeLaneAdmission, captureRuntimeRoute } = require('../../services/session-runtime/lanes');
const { SessionRuntimeScheduler } = require('../../services/session-runtime/scheduler');
const { deferred } = require('./deferred');

function harness(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-runtime-scheduler-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let sequence = 0;
  const store = new RuntimeStore(root, { io: { ...createRuntimeStoreIO() },
    createId: prefix => `${prefix}-${++sequence}` });
  const lanes = new RuntimeLaneAdmission();
  const producerCalls = [];
  const claims = [];
  const preparations = [];
  const canonical = new Map();
  const attention = [];
  const local = captureRuntimeRoute({ engine_type: 'ollama', provider_id: 'ollama',
    configuration_revision: 'config-1', resource_class: 'local', requires_gpu: true });
  const cloud = captureRuntimeRoute({ engine_type: 'chatgpt', provider_id: 'chatgpt',
    configuration_revision: 'config-1', resource_class: 'cloud', requires_gpu: false });
  const scheduler = new SessionRuntimeScheduler({ store, lanes,
    createId: () => `runtime-${++sequence}`,
    resolveRoute: work => work.input.cloud ? cloud : local,
    validateWork: () => {},
    prepareCanonical: work => { preparations.push(work.work_id); },
    claimCanonical: work => {
      claims.push(work.work_id);
      const claim = { streamId: `stream-${++sequence}`, authorityRevision: 'authority-1',
        rollbackBeforeStart: () => { canonical.delete(work.session_id); return true; },
        assertCurrent: () => assert.equal(canonical.get(work.session_id), claim) };
      canonical.set(work.session_id, claim);
      return claim;
    },
    startProducer: context => {
      // This port stands for the existing managed producer, which owns canonical
      // terminal persistence and physical cleanup before returning its proof.
      assert.equal(store.get(context.work.work_id).status, 'running');
      const waiting = deferred();
      producerCalls.push({ ...context, waiting });
      return waiting.promise;
    },
    onAttention: event => attention.push(event), ...overrides });
  function submit(sessionId, cloudRequest = false) {
    return store.submit({ idempotencyKey: `submit-${++sequence}`, sessionId,
      projectId: 'project_general', purpose: 'chat', input: { cloud: cloudRequest, prompt: 'hello' },
      authority: { project_id: 'project_general', root_path: null, root_id: null,
        root_revision: 0, device_id: null, inode: null } }).record;
  }
  return { store, lanes, scheduler, submit, producerCalls, claims, preparations, canonical, attention };
}

module.exports = { harness };
