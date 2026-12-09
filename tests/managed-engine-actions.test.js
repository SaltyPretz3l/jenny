'use strict';

// The direct start / stop / restart of a managed GPU server as one coordinated transition
// (the llamaServer.*, ninfer.* and strata.* IPCs).
const test = require('node:test');
const assert = require('node:assert/strict');

const { runManagedEngineAction } = require('../services/backend/managed-engine-actions');
const { isModelTransitionActive } = require('../services/backend/managed-engine-load');
const { modelLifecycleCoordinatorFor } = require('../services/backend/model-lifecycle-coordinator');

// A manager whose status follows its calls; every call lands in the shared `calls` log.
function fakeManager(calls, name, { state = 'stopped', alias = '', lastError = '', stopResult = null, extra = {} } = {}) {
  let status = { state, alias, lastError };
  const record = (method, next) => async (...args) => {
    calls.push([`${name}.${method}`, ...args]);
    if (next) status = { ...status, ...next };
    return { ...status };
  };
  return {
    getStatus: () => ({ ...status }),
    setStatus: (patch) => { status = { ...status, ...patch }; },
    start: record('start', { state: 'ready', alias: alias || `${name}-alias`, lastError: '' }),
    restart: record('restart', { state: 'ready', alias: alias || `${name}-alias`, lastError: '' }),
    stop: async (...args) => {
      calls.push([`${name}.stop`, ...args]);
      status = { ...status, state: 'stopped', lastError: stopResult?.lastError || '' };
      return { ...status };
    },
    ...extra,
  };
}

function fakeService({ currentEngineType = 'ollama', currentModel = '', managers = {}, calls = [] } = {}) {
  const service = {
    calls,
    currentEngineType,
    currentModel,
    activeStreams: new Map(),
    options: {
      getLlamaServerManager: () => managers['llama-server'] || null,
      getNinferManager: () => managers.ninfer || null,
      getStrataManager: () => managers.strata || null,
    },
    configService: { updatePreferredEngineType: (type) => calls.push(['updatePreferredEngineType', type]) },
    sidecarManager: { getStatus: () => ({ phase: 'ready' }) },
    sidecarClient: { modelsUnload: async (...args) => { calls.push(['sidecar.modelsUnload', ...args]); } },
    // The unload's one status push, with whether the transition marker was still held.
    emit: (name, payload) => { calls.push(['status', payload.model_lifecycle.state, isModelTransitionActive(service)]); },
    _buildManagedStatusSnapshot: (overrides = {}) => ({ ...overrides }),
    _emitServiceLog() {},
    _initializeManagedSidecar: async (options) => { calls.push(['initialize', options]); },
    refreshStatusSnapshot: async () => { calls.push(['refreshStatusSnapshot']); return null; },
  };
  return service;
}

const run = (service, { kind, action, call, forceDuringStream = false }) => runManagedEngineAction(service, {
  kind, action, call, forceDuringStream,
});

test('an NInfer restart while the chat runs on Ollama evicts the model first, then binds the sidecar once', async () => {
  const calls = [];
  const ninfer = fakeManager(calls, 'ninfer', { state: 'stopped', alias: 'qwen-nvfp4' });
  const service = fakeService({ currentEngineType: 'ollama', currentModel: 'old:latest', managers: { ninfer }, calls });
  service._teamEngineSelection = { id: 'team-model' };

  const result = await run(service, { kind: 'ninfer', action: 'restart', call: (manager) => manager.restart({ contextSize: 65536 }) });

  assert.equal(result.state, 'ready', 'the IPC answers what its manager call returned');
  assert.deepEqual(calls.map(([name]) => name), [
    'sidecar.modelsUnload', 'ninfer.restart', 'initialize', 'updatePreferredEngineType', 'refreshStatusSnapshot',
  ]);
  assert.deepEqual(calls[0], ['sidecar.modelsUnload', 'old:latest'], 'the Ollama model is evicted before the launch');
  assert.deepEqual(calls.find(([name]) => name === 'ninfer.restart'), ['ninfer.restart', { contextSize: 65536 }]);
  assert.deepEqual(calls.find(([name]) => name === 'initialize')[1], {
    reason: 'model_load', requestedModel: 'qwen-nvfp4', requestedEngineType: 'openai-compatible',
  });
  assert.deepEqual(calls.find(([name]) => name === 'updatePreferredEngineType'), ['updatePreferredEngineType', 'openai-compatible']);
  assert.equal(service._teamEngineSelection, null);
  assert.equal(isModelTransitionActive(service), false, 'the transition marker is released');
});

test('a start that fails to reach ready, or a reused server, binds nothing', async () => {
  for (const patch of [{ state: 'failed', lastError: 'launch failed' }, { state: 'ready', identityReused: true }]) {
    const calls = [];
    const llama = fakeManager(calls, 'llama', { state: 'stopped' });
    llama.start = async () => { calls.push(['llama.start']); llama.setStatus(patch); return llama.getStatus(); };
    const service = fakeService({ currentEngineType: 'openai-compatible', currentModel: 'ornith', managers: { 'llama-server': llama }, calls });

    await run(service, { kind: 'llama-server', action: 'start', call: (manager) => manager.start() });

    assert.equal(calls.some(([name]) => name === 'initialize'), false, JSON.stringify(patch));
    assert.equal(isModelTransitionActive(service), false);
    // Only the failed launch leaves the chat on a dead endpoint; a restored identity is still ready.
    assert.equal(calls.filter(([name]) => name === 'status').length, patch.state === 'failed' ? 1 : 0, JSON.stringify(patch));
  }
});

test('a llama-server start stops a live NInfer and Strata first, in rank order, before the launch', async () => {
  const calls = [];
  const ninfer = fakeManager(calls, 'ninfer', { state: 'ready' });
  const strata = fakeManager(calls, 'strata', { state: 'ready' });
  const llama = fakeManager(calls, 'llama', { state: 'stopped', alias: 'ornith' });
  const service = fakeService({ currentEngineType: 'ollama', currentModel: 'x', managers: { ninfer, strata, 'llama-server': llama }, calls });

  await run(service, { kind: 'llama-server', action: 'start', call: (manager) => manager.start({ modelTag: 'ornith' }) });

  assert.deepEqual(calls.map(([name]) => name).slice(0, 4), ['strata.stop', 'ninfer.stop', 'sidecar.modelsUnload', 'llama.start']);
  assert.deepEqual(calls[0], ['strata.stop', { stoppedBy: 'engine_switch' }]);
  assert.equal(calls.filter(([name]) => name === 'initialize').length, 1);
});

test('a higher-ranked server that cannot be confirmed stopped aborts the action without starting', async () => {
  const calls = [];
  const ninfer = fakeManager(calls, 'ninfer', { state: 'ready', stopResult: { lastError: 'stop_unconfirmed' } });
  const llama = fakeManager(calls, 'llama', { state: 'stopped' });
  const service = fakeService({ currentEngineType: 'openai-compatible', managers: { ninfer, 'llama-server': llama }, calls });

  await assert.rejects(
    run(service, { kind: 'llama-server', action: 'start', call: (manager) => manager.start() }),
    { category: 'engine_switch_aborted' }
  );

  assert.equal(calls.some(([name]) => name === 'llama.start'), false);
  assert.equal(calls.some(([name]) => name === 'initialize'), false);
  assert.equal(isModelTransitionActive(service), false, 'a failed switch still releases the marker');
});

test('stopping the server the chat runs on is an unload: sidecar unload, one status push, inside the transition marker', async () => {
  const calls = [];
  const llama = fakeManager(calls, 'llama', { state: 'ready' });
  const stop = llama.stop;
  llama.stop = async (...args) => { calls.push(['marker', isModelTransitionActive(service)]); return stop(...args); };
  const service = fakeService({ currentEngineType: 'openai-compatible', currentModel: 'ornith', managers: { 'llama-server': llama }, calls });

  const result = await run(service, { kind: 'llama-server', action: 'stop', call: (manager) => manager.stop() });

  assert.equal(result.state, 'stopped');
  assert.deepEqual(calls.map(([name]) => name), ['marker', 'llama.stop', 'sidecar.modelsUnload', 'status']);
  assert.equal(calls[0][1], true, 'the manager call runs inside the transition marker');
  assert.deepEqual(calls[3].slice(1), ['unloaded', false], 'the push comes after the marker is released');
  assert.equal(service.currentModel, '');
});

test('an unconfirmed stop does not report the model unloaded', async () => {
  const calls = [];
  const llama = fakeManager(calls, 'llama', { state: 'ready', stopResult: { lastError: 'stop_unconfirmed' } });
  const service = fakeService({ currentEngineType: 'openai-compatible', currentModel: 'ornith', managers: { 'llama-server': llama }, calls });

  await run(service, { kind: 'llama-server', action: 'stop', call: (manager) => manager.stop() });

  assert.deepEqual(calls.map(([name]) => name), ['llama.stop']);
});

test('a stop of a server the chat does not run on is the plain manager call', async () => {
  const calls = [];
  const ninfer = fakeManager(calls, 'ninfer', { state: 'ready' });
  const service = fakeService({ currentEngineType: 'ollama', currentModel: 'old', managers: { ninfer }, calls });

  await run(service, { kind: 'ninfer', action: 'stop', call: (manager) => manager.stop() });

  assert.deepEqual(calls.map(([name]) => name), ['ninfer.stop']);
});

test('stopping a server that is not running is not refused under a response; a restart is, unless forced', async () => {
  const calls = [];
  const strata = fakeManager(calls, 'strata', { state: 'failed', lastError: 'strata_exited:1' });
  const service = fakeService({ currentEngineType: 'ollama', managers: { strata }, calls });
  service.activeStreams.set('stream-1', {});

  await run(service, { kind: 'strata', action: 'stop', call: (manager) => manager.stop() });
  assert.deepEqual(calls.map(([name]) => name), ['strata.stop']);

  await assert.rejects(
    async () => run(service, { kind: 'strata', action: 'restart', call: (manager) => manager.restart() }),
    { category: 'model_busy', code: 'stream_active' }
  );
  assert.equal(calls.some(([name]) => name === 'strata.restart'), false);

  // A live server's stop is refused too: it would pull the model from under the response.
  strata.setStatus({ state: 'ready', lastError: '' });
  await assert.rejects(
    async () => run(service, { kind: 'strata', action: 'stop', call: (manager) => manager.stop() }),
    { code: 'stream_active' }
  );

  await run(service, { kind: 'strata', action: 'restart', call: (manager) => manager.restart(), forceDuringStream: true });
  assert.equal(calls.some(([name]) => name === 'strata.restart'), true);
});

test('a GPU lease refuses an engine action even when forced', async () => {
  const calls = [];
  const llama = fakeManager(calls, 'llama', { state: 'ready' });
  const service = fakeService({ managers: { 'llama-server': llama }, calls });
  service.exclusiveGpuCoordinator = { getState: () => ({ state: 'leased' }) };

  await assert.rejects(
    async () => run(service, { kind: 'llama-server', action: 'restart', call: (manager) => manager.restart(), forceDuringStream: true }),
    { category: 'model_busy', code: 'gpu_busy_plugin' }
  );
  assert.deepEqual(calls, []);
});

test('a server that is the cloud primary\'s local helper takes the direct call: no eviction, no sidecar initialize', async () => {
  const calls = [];
  const ninfer = fakeManager(calls, 'ninfer', { state: 'stopped', alias: 'helper-alias' });
  const service = fakeService({ currentEngineType: 'chatgpt', currentModel: 'gpt', managers: { ninfer }, calls });
  service.featureFlags = { local_subagent_engine: true };
  service.configService.getState = () => ({ localSubagentEngine: { engine: 'ninfer', model: 'helper-model' } });

  await run(service, { kind: 'ninfer', action: 'restart', call: (manager) => manager.restart() });

  assert.deepEqual(calls.map(([name]) => name), ['ninfer.restart']);
});

test('an unknown kind or action, or a missing manager, is rejected before anything is touched', async () => {
  const calls = [];
  const service = fakeService({ calls });
  await assert.rejects(run(service, { kind: 'vllm', action: 'start', call: () => null }), /managed_engine_action_invalid/);
  await assert.rejects(run(service, { kind: 'ninfer', action: 'pause', call: () => null }), /managed_engine_action_invalid/);
  await assert.rejects(run(service, { kind: 'ninfer', action: 'start', call: () => null }), /manager_unavailable/);
  assert.deepEqual(calls, []);
});

test('BackendService.runManagedEngineAction wires the real Ollama eviction and unload settle into the action', async () => {
  const { BackendService } = require('../services/backend/backend-service');
  const calls = [];
  const ninfer = fakeManager(calls, 'ninfer', { state: 'stopped', alias: 'qwen-nvfp4' });
  const service = fakeService({ currentEngineType: 'ollama', currentModel: 'old:latest', managers: { ninfer }, calls });
  service.sidecarClient.modelsUnload = async (model) => { calls.push(['sidecar.modelsUnload', model]); };

  const result = await BackendService.prototype.runManagedEngineAction.call(service, {
    kind: 'ninfer', action: 'restart', call: (manager) => manager.restart(),
  });

  assert.equal(result.state, 'ready');
  assert.deepEqual(calls.map(([name]) => name).slice(0, 3), ['sidecar.modelsUnload', 'ninfer.restart', 'initialize']);
  assert.deepEqual(calls[0], ['sidecar.modelsUnload', 'old:latest']);
  service.activeStreams.set('s1', {});
  await assert.rejects(
    BackendService.prototype.runManagedEngineAction.call(service, { kind: 'ninfer', action: 'start', call: () => null }),
    { category: 'model_busy', code: 'stream_active' },
    'the service method answers a refusal as a rejection, never a sync throw'
  );
});

// A coordinated start or restart that ends with the managed server not ready leaves the sidecar
// configured for a dead endpoint: the action settles the unloaded state itself, once.
function chatOnManagedServer(relaunch) {
  const calls = [];
  const llama = fakeManager(calls, 'llama', { state: 'ready', alias: 'ornith' });
  llama.restart = async () => { calls.push(['llama.restart']); llama.setStatus(relaunch); return llama.getStatus(); };
  const service = fakeService({ currentEngineType: 'openai-compatible', currentModel: 'ornith', managers: { 'llama-server': llama }, calls });
  return { service, llama, calls };
}

const restartLlama = (service) => run(service, { kind: 'llama-server', action: 'restart', call: (manager) => manager.restart() });
const statusPushes = (calls) => calls.filter(([name]) => name === 'status');

test('a restart whose relaunch fails, with the chat on that server, ends with no model and one status push', async () => {
  const { service, calls } = chatOnManagedServer({ state: 'failed', lastError: 'launch failed' });

  const result = await restartLlama(service);

  assert.equal(result.state, 'failed', 'the IPC still answers what the manager call returned');
  assert.equal(service.currentModel, '');
  assert.deepEqual(statusPushes(calls), [['status', 'unloaded', false]]);
  assert.equal(calls.some(([name]) => name === 'initialize'), false);
});

test('a failed restart settles nothing when the server comes back, the chat is not on it, or a newer request owns the state', async () => {
  const back = chatOnManagedServer({ state: 'ready' });
  await restartLlama(back.service);
  assert.equal(back.service.currentModel, 'ornith');
  assert.equal(statusPushes(back.calls).length, 0);

  const other = chatOnManagedServer({ state: 'failed', lastError: 'launch failed' });
  other.service.currentEngineType = 'ollama';
  await restartLlama(other.service);
  assert.equal(statusPushes(other.calls).length, 0);

  const replaced = chatOnManagedServer({ state: 'failed', lastError: 'aborted' });
  const restart = replaced.llama.restart;
  replaced.llama.restart = async () => {
    const answer = await restart();
    modelLifecycleCoordinatorFor(replaced.service).close();
    return answer;
  };
  await restartLlama(replaced.service);
  assert.equal(replaced.service.currentModel, 'ornith');
  assert.equal(statusPushes(replaced.calls).length, 0);

  // A refused start leaves the server the chat runs on up: nothing is unbound.
  const refused = chatOnManagedServer({ state: 'failed', lastError: 'ninfer_running' });
  const ninfer = fakeManager(refused.calls, 'ninfer', { state: 'stopped' });
  ninfer.start = async () => { ninfer.setStatus({ state: 'stopped', lastError: 'strata_running' }); return ninfer.getStatus(); };
  refused.service.options.getNinferManager = () => ninfer;
  await run(refused.service, { kind: 'ninfer', action: 'start', call: (manager) => manager.start() });
  assert.equal(refused.service.currentModel, 'ornith');
  assert.equal(statusPushes(refused.calls).length, 0);
});
