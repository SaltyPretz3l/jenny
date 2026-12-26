'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createAdapterHarness } = require('../helpers/session-runtime-chat-adapter-harness');

// Split view gate B8 (2026-09-25): with two local turns admitted at once, the
// second turn's model lazy-load re-initialized the one sidecar stack under the
// first stream, whose reply then came from the other model under its own label.
const ROUTE = Object.freeze({ engine_type: 'ollama' });
const AUTHORITY = Object.freeze({ project_id: 'project_general' });

function context(workId, sessionId, model, extra = {}) {
  return { workId, sessionId, turnId: `turn_${workId}`, authority: AUTHORITY, route: ROUTE,
    request: { runtimePreferredModel: model }, ...extra };
}

function work(workId, sessionId, status = 'pending') {
  return { work_id: workId, session_id: sessionId, turn_id: `turn_${workId}`,
    project_id: 'project_general', status };
}

function isModelWait(error) {
  return error?.code === 'runtime_model_switch_busy' && error?.retryable === true;
}

function admit(adapter, workId, sessionId, model, extra) {
  const own = context(workId, sessionId, model, extra);
  adapter.contexts.set(workId, own);
  return () => adapter.assertModelAdmission(work(workId, sessionId), own);
}

test('admission: a turn on another model waits while an admitted turn runs', (t) => {
  const { adapter, service, sessionId } = createAdapterHarness(t);
  service.currentModel = 'model-a';
  adapter.contexts.set('running', context('running', 'other_session', 'model-a', { lease: { identity: {} } }));
  adapter.contexts.set('b', context('b', sessionId, 'model-b'));
  assert.throws(() => adapter.validateWork(work('b', sessionId), ROUTE), isModelWait);
  // F20: the wait names the chat holding the model, so the waiting send can say so.
  assert.throws(() => adapter.validateWork(work('b', sessionId), ROUTE), { blocking_session_id: 'other_session' });
});

test('the same model runs beside it; no preference is the bound model; another engine waits', (t) => {
  const { adapter, service, sessionId } = createAdapterHarness(t);
  service.currentModel = 'model-a';
  adapter.contexts.set('running', context('running', 'other_session', 'model-a', { lease: { identity: {} } }));
  assert.doesNotThrow(admit(adapter, 'c', sessionId, 'model-a'));
  assert.doesNotThrow(admit(adapter, 'd', sessionId, ''));
  assert.throws(admit(adapter, 'e', sessionId, 'model-a', { route: { engine_type: 'llama-server' } }), isModelWait);
});

test('only an admitted turn holds the model: a queued context does not, a reserved or resuming one does', (t) => {
  const { adapter, service, sessionId } = createAdapterHarness(t);
  service.currentModel = 'model-a';
  const tryB = admit(adapter, 'b', sessionId, 'model-b');
  adapter.contexts.set('queued', context('queued', 'other_session', 'model-a'));
  assert.doesNotThrow(tryB);
  adapter.contexts.set('queued', context('queued', 'other_session', 'model-a', { initialInferenceLease: {} }));
  assert.throws(tryB, isModelWait);
  adapter.contexts.set('queued', context('queued', 'other_session', 'model-a', { checkpointResume: {} }));
  assert.throws(tryB, isModelWait);
  adapter.contexts.delete('queued');
  assert.doesNotThrow(tryB);
});

test('a running turn is not re-checked against its neighbours', (t) => {
  const { adapter, sessionId } = createAdapterHarness(t);
  adapter.contexts.set('running', context('running', 'other_session', 'model-a', { lease: { identity: {} } }));
  adapter.contexts.set('b', context('b', sessionId, 'model-b', { lease: { identity: {} } }));
  assert.throws(() => adapter.validateWork(work('b', sessionId, 'running'), ROUTE), (error) => !isModelWait(error));
});

test('row 212: a cloud turn and a local turn run together in either order; a third model waits', (t) => {
  const { adapter, service, sessionId } = createAdapterHarness(t);
  Object.assign(service, { currentModel: 'model-a', currentEngineType: 'ollama', featureFlags: { two_model_streaming: true } });
  const cloud = { route: { engine_type: 'chatgpt' } };
  const start = (workId, model, extra = {}) => {
    admit(adapter, workId, sessionId, model, extra)();
    const own = adapter.contexts.get(workId);
    own.lease = { identity: {} };
    return own.stackSlot;
  };
  const end = (...ids) => ids.forEach((id) => adapter.contexts.delete(id));
  assert.deepEqual([start('local', 'model-a'), start('cloud', 'gpt-x', cloud)], ['primary', 'second'], 'local first');
  end('local', 'cloud');
  assert.deepEqual([start('cloud', 'gpt-x', cloud), start('local', 'model-a')], ['second', 'primary'], 'cloud first');
  assert.equal(start('cloud2', 'gpt-x', cloud), 'second', 'the same cloud model again');
  assert.throws(admit(adapter, 'third', sessionId, 'gpt-y', cloud), isModelWait);
  assert.throws(admit(adapter, 'local2', sessionId, 'model-b'), isModelWait, 'two local models still wait');
  end('third', 'local2', 'local');
  assert.throws(admit(adapter, 'third', sessionId, 'gpt-y', cloud), isModelWait,
    'an idle local model keeps its place, so a second cloud model waits (two models at most)');
  end('third', 'cloud', 'cloud2');
  Object.assign(service, { currentModel: 'gpt-x', currentEngineType: 'chatgpt' });
  assert.deepEqual([start('one', 'gpt-x', cloud), start('two', 'vendor', { route: { engine_type: 'api-provider' } })], ['primary', 'second'], 'two cloud models');
  end('one', 'two');
  Object.assign(service, { currentModel: 'model-a', currentEngineType: 'ollama', featureFlags: {} });
  start('local', 'model-a');
  assert.throws(admit(adapter, 'off', sessionId, 'gpt-x', cloud), isModelWait, 'flag off: as before');
});

test('row 257 1F: a helper turn that changes the local model is counted; the same model and cloud routes are not', (t) => {
  const { adapter, service, sessionId } = createAdapterHarness(t);
  const logs = [];
  service._emitServiceLog = (level, event, details) => logs.push([event, details.count]);
  const local = { engine_type: 'openai-compatible', requires_gpu: true };
  const helper = { runtimeHelper: { schema_version: 1 } };
  const run = (workId, model, { request = {}, route = local } = {}) => {
    const own = context(workId, sessionId, model, { route });
    own.request = { ...own.request, ...request };
    adapter.contexts.set(workId, own);
    const before = adapter.lastLocalModelKey;
    adapter.assertModelAdmission(work(workId, sessionId), own);
    assert.equal(adapter.lastLocalModelKey, before, 'validation alone records nothing: the turn may still wait');
    adapter.noteLocalModel(work(workId, sessionId), own); // what claimCanonical does once the turn holds its lease
    adapter.contexts.delete(workId);
  };
  run('owner_a', 'model-a');
  run('helper_a', 'model-a', { request: helper });
  assert.equal(adapter.helperModelReloads, 0, 'a helper on the loaded model reloads nothing');
  run('owner_b', 'model-b');
  assert.equal(adapter.helperModelReloads, 0, 'an owner turn that switches is not a helper reload');
  run('helper_back', 'model-a', { request: helper });
  assert.equal(adapter.helperModelReloads, 1);
  run('cloud_helper', 'gpt-x', { route: { engine_type: 'chatgpt', requires_gpu: false }, request: helper });
  assert.equal(adapter.helperModelReloads, 1, 'a cloud route holds no local model');
  assert.deepEqual(logs, [['session_runtime.helper_model_reload', 1]]);
});
