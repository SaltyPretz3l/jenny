'use strict';
// new-test-file: the D7 context-change restart transaction (services/model-tuning-context-restart.js)
// is its own surface; model-tuning-service.test.js is past the size cap.

const test = require('node:test');
const assert = require('node:assert/strict');

const { ModelTuningService } = require('../services/model-tuning-service');

// A service over a fake config store and a fake backend whose managed engine action runs the
// call against a scripted llama-server manager: each restart() answers the next scripted state.
function createHarness({ restarts = ['ready'], engineType = 'openai-compatible', serverState = 'ready', active = false, saved = 8192, actionError = null } = {}) {
  const compaction = { ratioByModel: {}, contextLengthByModel: saved == null ? {} : { 'qwen:7b': saved }, customPrompt: '' };
  const calls = { refresh: 0, actions: [], restarts: [], contextAtRestart: [], logs: [] };
  const scripted = [...restarts];
  const manager = {
    getStatus: () => ({ state: serverState, alias: 'qwen:7b', reused: false }),
    async restart(spec) {
      calls.restarts.push(spec);
      calls.contextAtRestart.push(compaction.contextLengthByModel['qwen:7b'] ?? null);
      const next = scripted.shift() ?? 'ready';
      if (next instanceof Error) throw next;
      serverState = next;
      return { state: next, ok: next === 'ready' };
    },
  };
  const shellConfigService = {
    getState: () => ({ modelTuning: {} }),
    replaceState() {},
    getModelTuning: () => ({}),
    getCompactionTuning: () => structuredClone(compaction),
    updateModelTuning: () => ({}),
    setCompactionTuning(patch) {
      if (Object.hasOwn(patch, 'contextLength')) {
        if (patch.contextLength == null) delete compaction.contextLengthByModel[patch.modelId];
        else compaction.contextLengthByModel[patch.modelId] = patch.contextLength;
      }
      if (Object.hasOwn(patch, 'ratio')) compaction.ratioByModel[patch.modelId] = patch.ratio;
    },
  };
  const backendService = {
    currentModel: 'qwen:7b',
    currentEngineType: engineType,
    activeStreams: new Map(active ? [['stream-1', {}]] : []),
    options: { getLlamaServerManager: () => manager },
    getBackendStatus: () => ({ native_context_length: 131072 }),
    async refreshManagedConfig() { calls.refresh += 1; return { status: 'ready' }; },
    async runManagedEngineAction(action) {
      calls.actions.push({ kind: action.kind, action: action.action, forceDuringStream: action.forceDuringStream });
      if (actionError) throw actionError;
      return action.call(manager);
    },
    _emitServiceLog: (level, event, details) => calls.logs.push({ level, event, details }),
  };
  const service = new ModelTuningService({ shellConfigService, backendService });
  return { service, calls, compaction };
}

const busy = () => Object.assign(new Error('model_busy'), { category: 'model_busy', code: 'stream_active' });

test('a restart context change is one engine restart and no sidecar refresh', async () => {
  const h = createHarness();
  const result = await h.service.update({ modelId: 'qwen:7b', contextLength: 16384, restart: true });

  assert.equal(result.status, 'applied');
  assert.equal(result.restart, 'done');
  assert.equal(h.calls.refresh, 0, 'no refreshManagedConfig against the old server');
  assert.deepEqual(h.calls.actions, [{ kind: 'llama-server', action: 'restart', forceDuringStream: false }]);
  assert.equal(h.calls.restarts.length, 1);
  assert.equal(h.calls.contextAtRestart[0], 16384, 'the launch reads the new saved value');
  assert.equal(h.compaction.contextLengthByModel['qwen:7b'], 16384);
});

test('without restart: true the value is saved, nothing restarts and the sidecar is not refreshed', async () => {
  const h = createHarness();
  const result = await h.service.update({ modelId: 'qwen:7b', contextLength: 16384 });

  assert.equal(result.status, 'applied');
  assert.equal(result.restart, 'pending');
  assert.equal(h.calls.refresh, 0);
  assert.equal(h.calls.actions.length, 0);
  assert.equal(h.compaction.contextLengthByModel['qwen:7b'], 16384);
});

test('an active stream without forceDuringStream saves the value and leaves the server alone', async () => {
  const h = createHarness({ active: true });
  const result = await h.service.update({ modelId: 'qwen:7b', contextLength: 16384, restart: true });

  assert.equal(result.status, 'applied');
  assert.equal(result.restart, 'pending');
  assert.equal(h.calls.actions.length, 0);
  assert.equal(h.calls.refresh, 0);

  const forced = await h.service.update({ modelId: 'qwen:7b', contextLength: 32768, restart: true, forceDuringStream: true });
  assert.equal(forced.restart, 'done');
  assert.deepEqual(h.calls.actions, [{ kind: 'llama-server', action: 'restart', forceDuringStream: true }]);
});

test('a non-boolean restart is not a restart request', async () => {
  const h = createHarness();
  const result = await h.service.update({ modelId: 'qwen:7b', contextLength: 16384, restart: 'true' });
  assert.equal(result.restart, 'pending');
  assert.equal(h.calls.actions.length, 0);
});

test('a refused restart (model_busy) keeps the value and reports pending with the reason', async () => {
  const h = createHarness({ actionError: busy() });
  const result = await h.service.update({ modelId: 'qwen:7b', contextLength: 16384, restart: true });

  assert.equal(result.status, 'applied');
  assert.equal(result.restart, 'pending');
  assert.equal(result.restartReason, 'stream_active');
  assert.equal(h.compaction.contextLengthByModel['qwen:7b'], 16384);
  assert.equal(h.calls.actions.length, 1, 'no rollback restart after a refusal');
});

test('a superseded restart keeps the value and runs no rollback', async () => {
  const h = createHarness({ actionError: Object.assign(new Error('superseded'), { superseded: true }) });
  const result = await h.service.update({ modelId: 'qwen:7b', contextLength: 16384, restart: true });

  assert.equal(result.restart, 'pending');
  assert.equal(result.restartReason, undefined);
  assert.equal(h.compaction.contextLengthByModel['qwen:7b'], 16384);
  assert.equal(h.calls.actions.length, 1);
});

test('a server that does not come up rolls the value back and relaunches the previous one', async () => {
  const h = createHarness({ restarts: ['stopped', 'ready'] });
  const result = await h.service.update({ modelId: 'qwen:7b', contextLength: 65536, restart: true });

  assert.equal(result.status, 'rolled_back');
  assert.equal(result.reason, 'llama_server_restart_failed');
  assert.equal(result.restored, true);
  assert.equal(h.compaction.contextLengthByModel['qwen:7b'], 8192, 'the previous value is back in config');
  assert.deepEqual(h.calls.contextAtRestart, [65536, 8192], 'the restore launch reads the previous value');
  assert.equal(h.calls.refresh, 0);
  const logged = h.calls.logs.filter((entry) => entry.event === 'model_tuning.context_restart_rolled_back');
  assert.equal(logged.length, 1, 'one rollback log');
  assert.equal(logged[0].details.reason, 'llama_server_restart_failed');
});

test('an action that throws after the stop is rolled back too; a restore that fails reports restored: false', async () => {
  const h = createHarness({ restarts: [new Error('spawn failed'), 'stopped'] });
  const result = await h.service.update({ modelId: 'qwen:7b', contextLength: 65536, restart: true });

  assert.equal(result.status, 'rolled_back');
  assert.equal(result.restored, false);
  assert.equal(h.compaction.contextLengthByModel['qwen:7b'], 8192, 'rolled back even though the restore failed');
  assert.equal(h.calls.restarts.length, 2);
});

test('an update that is not a context change on the running managed server keeps the usual refresh', async () => {
  const other = createHarness({ engineType: 'ollama' });
  const result = await other.service.update({ modelId: 'qwen:7b', contextLength: 16384, restart: true });
  assert.equal(result.status, 'applied');
  assert.equal(result.restart, undefined);
  assert.equal(other.calls.refresh, 1);
  assert.equal(other.calls.actions.length, 0);

  const stopped = createHarness({ serverState: 'stopped' });
  await stopped.service.update({ modelId: 'qwen:7b', contextLength: 16384, restart: true });
  assert.equal(stopped.calls.refresh, 1);
  assert.equal(stopped.calls.actions.length, 0);

  const sameValue = createHarness({ saved: 16384 });
  await sameValue.service.update({ modelId: 'qwen:7b', contextLength: 16384, restart: true });
  assert.equal(sameValue.calls.actions.length, 0, 'an unchanged value restarts nothing');

  const ratioOnly = createHarness();
  await ratioOnly.service.update({ modelId: 'qwen:7b', ratio: 0.8, restart: true });
  assert.equal(ratioOnly.calls.actions.length, 0, 'the restart flag is for a context change only');
});

test('a co-edited field that needs the sidecar still refreshes when the restart is deferred', async () => {
  const h = createHarness();
  const result = await h.service.update({ modelId: 'qwen:7b', contextLength: 16384, ratio: 0.8 });
  assert.equal(result.restart, 'pending');
  assert.equal(h.calls.refresh, 1, 'the ratio change still reaches the sidecar');

  const streaming = createHarness({ active: true });
  const refused = await streaming.service.update({ modelId: 'qwen:7b', contextLength: 16384, ratio: 0.8 });
  assert.equal(refused.status, 'rejected');
  assert.equal(refused.reason, 'active_stream', 'a refresh cannot run under a stream: refused as before');
  assert.equal(streaming.compaction.contextLengthByModel['qwen:7b'], 8192);
});

test('a co-edited field rides the one restart: no refresh at all', async () => {
  const h = createHarness();
  const result = await h.service.update({ modelId: 'qwen:7b', contextLength: 16384, ratio: 0.8, restart: true });
  assert.equal(result.restart, 'done');
  assert.equal(h.calls.refresh, 0);
  assert.equal(h.compaction.ratioByModel['qwen:7b'], 0.8);
});
