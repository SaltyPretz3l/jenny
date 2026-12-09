'use strict';
// new-test-file: tests/model-tuning-service.test.js is at its 600-line ceiling; this is the live auto-compact path (row 206 C26)

/* Row 206 C26 (D16 A): saving one model's auto-compact ratio alone sets it in the running sidecar's
   live map with context.set_auto_compact_ratio: no re-initialize, accepted while a turn runs. A
   refusing sidecar gets the saved value by a re-initialize when idle, else at its next one. Other
   tuning fields keep the transaction. The context preview's key follows the saved ratios. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ModelTuningService } = require('../services/model-tuning-service');
const { LIVE_RATIO_METHOD } = require('../services/model-tuning-ratio-live');
const { API_VERSION } = require('../services/backend/sidecar-client');
const { previewInputsKey } = require('../services/backend/context-preview');
const { BackendService } = require('../services/backend/backend-service');
const { ShellConfigService } = require('../services/shell-config-service');
const { createFakeSafeStorage } = require('./helpers/fake-safe-storage');

const MODEL = 'gemma3:latest';

function harness({ active = false, sidecar = true, answer, engineType = '' } = {}) {
  const compaction = { ratioByModel: {}, compactTokensByModel: {}, contextLengthByModel: {}, customPrompt: '' };
  const calls = { requests: [], refreshes: 0, logs: [] };
  const shellConfigService = {
    getState: () => ({ modelTuning: { streamInactivitySecondsByModel: {}, generationProfilesByModel: {} } }),
    getModelTuning: () => ({ streamInactivitySecondsByModel: {}, generationProfilesByModel: {} }),
    getCompactionTuning: () => structuredClone(compaction),
    getLocalEngines: () => null,
    updateModelTuning: () => ({}),
    setCompactionTuning(patch) {
      if (Object.hasOwn(patch, 'ratio')) {
        if (patch.ratio == null) delete compaction.ratioByModel[patch.modelId];
        else compaction.ratioByModel[patch.modelId] = patch.ratio;
      }
      if (Object.hasOwn(patch, 'contextLength')) compaction.contextLengthByModel[patch.modelId] = patch.contextLength;
      if (Object.hasOwn(patch, 'compactTokens')) {
        if (patch.compactTokens == null) delete compaction.compactTokensByModel[patch.modelId];
        else compaction.compactTokensByModel[patch.modelId] = patch.compactTokens;
      }
      return structuredClone(compaction);
    },
  };
  const backendService = {
    currentModel: MODEL,
    currentEngineType: engineType,
    activeStreams: new Map(active ? [['stream-1', {}]] : []),
    getBackendStatus: () => ({ native_context_length: 131072 }),
    sidecarClient: sidecar ? {
      process: {},
      async request(method, params, options) {
        calls.requests.push({ method, params, options });
        if (answer) return answer(params);
        return { model: params.model, ratio: params.ratio, effective_ratio: params.ratio == null ? 0.8 : Math.min(params.ratio, 0.93) };
      },
    } : null,
    async refreshManagedConfig() { calls.refreshes += 1; return { status: 'ready' }; },
    _emitServiceLog(level, event, details) { calls.logs.push({ level, event, details }); },
  };
  const service = new ModelTuningService({ shellConfigService, backendService, offlineIntelligenceService: null });
  return { service, compaction, calls };
}

test('a ratio alone is saved and set live while a turn runs: no re-initialize, the sidecar asked once', async () => {
  const h = harness({ active: true });
  const result = await h.service.update({ modelId: MODEL, ratio: 0.75 });
  assert.equal(result.status, 'applied');
  assert.equal(result.reason, 'applied_live');
  assert.equal(result.runtimeAcknowledged, true);
  assert.equal(result.effectiveRatio, 0.75);
  assert.deepEqual(h.compaction.ratioByModel, { [MODEL]: 0.75 }, 'saved first, so the next initialize carries it');
  assert.deepEqual(h.calls.requests.map((call) => [call.method, call.params]), [[LIVE_RATIO_METHOD, { accept_version: API_VERSION, model: MODEL, ratio: 0.75 }]]);
  assert.equal(h.calls.refreshes, 0, 'no initialize is sent');
  assert.ok(h.calls.logs.some((entry) => entry.event === 'model_tuning.ratio_applied_live'));
});

test('clearing a model’s ratio sends null and removes the saved value', async () => {
  const h = harness();
  h.compaction.ratioByModel[MODEL] = 0.7;
  const result = await h.service.update({ modelId: MODEL, ratio: null });
  assert.equal(result.reason, 'applied_live');
  assert.equal(h.calls.requests[0].params.ratio, null);
  assert.deepEqual(h.compaction.ratioByModel, {});
});

test('a sidecar that refuses the method gets the saved value by a re-initialize when idle, and at the next one while busy', async () => {
  const refuse = () => { throw new Error('method not found'); };
  const idle = harness({ answer: refuse });
  const applied = await idle.service.update({ modelId: MODEL, ratio: 0.8 });
  assert.deepEqual([applied.status, applied.reason, idle.calls.refreshes], ['applied', 'applied_by_refresh', 1]);

  const busy = harness({ active: true, answer: refuse });
  const saved = await busy.service.update({ modelId: MODEL, ratio: 0.8 });
  assert.deepEqual([saved.status, saved.reason, saved.runtimeAcknowledged, busy.calls.refreshes], ['applied', 'saved_for_next_runtime', false, 0]);
  assert.deepEqual(busy.compaction.ratioByModel, { [MODEL]: 0.8 });

  const wrongModel = harness({ answer: (params) => ({ model: `${params.model}-other`, ratio: params.ratio }) });
  assert.equal((await wrongModel.service.update({ modelId: MODEL, ratio: 0.8 })).reason, 'applied_by_refresh', 'an answer for another model is not an acknowledgement');
});

test('with no running sidecar the ratio is saved for its next initialize and nothing is asked', async () => {
  const h = harness({ sidecar: false });
  const result = await h.service.update({ modelId: MODEL, ratio: 0.85 });
  assert.deepEqual([result.status, result.reason, h.calls.requests.length, h.calls.refreshes], ['applied', 'saved_for_next_runtime', 0, 0]);
  assert.deepEqual(h.compaction.ratioByModel, { [MODEL]: 0.85 });
});

test('a ratio with another tuning field keeps the transaction, still refused while a turn runs', async () => {
  const h = harness({ active: true });
  const result = await h.service.update({ modelId: MODEL, ratio: 0.8, contextLength: 8192 });
  assert.deepEqual([result.status, result.reason], ['rejected', 'active_stream']);
  assert.equal(h.calls.requests.length, 0);
  assert.deepEqual(h.compaction.ratioByModel, {}, 'a refused transaction writes nothing');
  assert.equal((await h.service.update({ modelId: MODEL, ratio: 2 })).reason, 'invalid_compaction_ratio');
});

test('the context preview’s key changes with the saved ratios', () => {
  const ratios = { ratioByModel: {} };
  const service = { configService: { getCompactionTuning: () => ratios } };
  const session = { project_id: 'p', updated_at: 't', messages: [], run_mode: 'ask', preferred_model: MODEL };
  const before = previewInputsKey(service, session);
  ratios.ratioByModel = { [MODEL]: 0.75 };
  assert.notEqual(previewInputsKey(service, session), before);
  const unreadable = { configService: { getCompactionTuning: () => { throw new Error('private path'); } } };
  assert.doesNotThrow(() => previewInputsKey(unreadable, session));
});

// Row 166 P2 screens (C4): the "Summarize at" token point, for the served api-provider model too.
const CLAUDE = 'claude-sonnet-4-5';

test('the state carries the saved token points and their bounds', () => {
  const h = harness({ engineType: 'api-provider' });
  h.compaction.compactTokensByModel[CLAUDE] = 400000;
  const state = h.service.getState();
  assert.deepEqual(state.compactTokensByModel, { [CLAUDE]: 400000 });
  assert.deepEqual(state.compactTokensBounds, { min: 65536, max: 10000000, default: 200000 });
});

test('a token point alone is saved for the served api-provider model and the sidecar is re-initialized', async () => {
  const h = harness({ engineType: 'api-provider' });
  h.service.backendService.currentModel = CLAUDE;
  const result = await h.service.update({ modelId: CLAUDE, compactTokens: 400000 });
  assert.deepEqual([result.status, h.calls.refreshes, h.calls.requests.length], ['applied', 1, 0]);
  assert.deepEqual(h.compaction.compactTokensByModel, { [CLAUDE]: 400000 });
  assert.deepEqual(result.state.compactTokensByModel, { [CLAUDE]: 400000 });
  const both = await h.service.update({ modelId: CLAUDE, compactTokens: 300000, ratio: 0.8 });
  assert.equal(both.status, 'applied');
  assert.deepEqual([h.compaction.compactTokensByModel[CLAUDE], h.compaction.ratioByModel[CLAUDE]], [300000, 0.8]);
  const ratioOnly = await h.service.update({ modelId: CLAUDE, ratio: 0.7 });
  assert.deepEqual([ratioOnly.status, ratioOnly.reason], ['applied', 'applied_live'], 'the percent stays the window guard for an api model');
});

test('a token point out of bounds, not a whole number or not a number is rejected and writes nothing', async () => {
  const h = harness({ engineType: 'api-provider' });
  h.service.backendService.currentModel = CLAUDE;
  for (const compactTokens of [65535, 10000001, 250000.5, '300000', Number.NaN, {}]) {
    const result = await h.service.update({ modelId: CLAUDE, compactTokens });
    assert.deepEqual([result.status, result.reason], ['rejected', 'invalid_compact_tokens'], String(compactTokens));
  }
  assert.deepEqual([h.compaction.compactTokensByModel, h.calls.refreshes], [{}, 0]);
  for (const compactTokens of [65536, 10000000]) assert.equal((await h.service.update({ modelId: CLAUDE, compactTokens })).status, 'applied');
});

test('null clears a model’s token point', async () => {
  const h = harness({ engineType: 'api-provider' });
  h.service.backendService.currentModel = CLAUDE;
  h.compaction.compactTokensByModel[CLAUDE] = 400000;
  const result = await h.service.update({ modelId: CLAUDE, compactTokens: null });
  assert.equal(result.status, 'applied');
  assert.deepEqual([h.compaction.compactTokensByModel, h.calls.refreshes], [{}, 1]);
});

test('an api-provider model still refuses a generation, stream or context field, alone or beside a token point', async () => {
  const h = harness({ engineType: 'api-provider' });
  h.service.backendService.currentModel = CLAUDE;
  for (const extra of [{ generationProfile: { temperature: 0.5 } }, { resetGenerationProfile: true }, { streamInactivitySeconds: 60 }, { contextLength: 8192 }]) {
    const result = await h.service.update({ modelId: CLAUDE, compactTokens: 400000, ...extra });
    assert.deepEqual([result.status, result.reason], ['rejected', 'unsupported_engine'], Object.keys(extra)[0]);
  }
  assert.deepEqual([h.compaction.compactTokensByModel, h.calls.refreshes], [{}, 0]);
});

test('local engines keep their rules; an engine with no tuning at all still refuses a token point', async () => {
  const local = harness({ engineType: 'ollama' });
  assert.equal((await local.service.update({ modelId: MODEL, compactTokens: 131072, contextLength: 8192 })).status, 'applied');
  assert.deepEqual(local.compaction.compactTokensByModel, { [MODEL]: 131072 });
  const cli = harness({ engineType: 'codex-cli' });
  assert.equal((await cli.service.update({ modelId: MODEL, compactTokens: 131072 })).reason, 'unsupported_engine');
  assert.equal((await cli.service.update({ modelId: MODEL, ratio: 0.8 })).reason, 'unsupported_engine');
  const idle = harness({ engineType: 'api-provider' });
  assert.equal((await idle.service.update({ modelId: 'other-model', compactTokens: 131072 })).status, 'applied', 'a model that is not the served one has no engine to refuse');
});

test('a failed refresh restores the model’s earlier token point', async () => {
  const h = harness({ engineType: 'api-provider' });
  h.service.backendService.currentModel = CLAUDE;
  h.compaction.compactTokensByModel[CLAUDE] = 250000;
  let first = true;
  h.service.backendService.refreshManagedConfig = async () => { if (first) { first = false; throw new Error('refresh failed'); } return { status: 'ready' }; };
  const result = await h.service.update({ modelId: CLAUDE, compactTokens: 500000 });
  assert.deepEqual([result.status, result.reason], ['rolled_back', 'runtime_refresh_failed']);
  assert.deepEqual(h.compaction.compactTokensByModel, { [CLAUDE]: 250000 });
});

test('the next initialize the sidecar receives after a token point is saved carries it', async (t) => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-compact-tokens-live-'));
  t.after(() => fs.rmSync(userDataPath, { recursive: true, force: true }));
  const configService = new ShellConfigService({ userDataPath });
  const backend = new BackendService({
    userDataPath, repoRoot: process.cwd(), pythonExecutable: process.execPath, safeStorage: createFakeSafeStorage(), configService,
  });
  const sent = [];
  backend.sidecarManager = { process: {}, getStatus: () => ({ phase: 'ready' }) };
  backend.sidecarClient = {
    process: backend.sidecarManager.process,
    connected: true,
    async initialize(payload) { sent.push(payload.config.token_budget_auto_compact_tokens_by_model); return { active_engine: 'api-provider', active_model: CLAUDE }; },
  };
  backend.refreshStatusSnapshot = async () => backend.currentStatus;
  backend._emitServiceLog = () => {};
  backend.currentEngineType = 'api-provider';
  backend.currentModel = CLAUDE;
  const service = new ModelTuningService({ shellConfigService: configService, backendService: backend });
  assert.equal((await service.update({ modelId: CLAUDE, compactTokens: 400000 })).status, 'applied');
  assert.deepEqual(sent, [{ [CLAUDE]: 400000 }]);
  assert.equal((await service.update({ modelId: CLAUDE, compactTokens: null })).status, 'applied');
  assert.deepEqual(sent.at(-1), null);
});
