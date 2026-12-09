'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { ModelTuningService } = require('../services/model-tuning-service');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ShellConfigService } = require('../services/shell-config-service');

test('failed tuning restores evicted profiles and timeouts using the persisted store', async (t) => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-tuning-rollback-'));
  t.after(() => fs.rmSync(userDataPath, { recursive: true, force: true }));
  const shellConfigService = new ShellConfigService({ userDataPath });
  const entries = Array.from({ length: 128 }, (_, index) => `saved-${index}`);
  shellConfigService.replaceState({ ...shellConfigService.getState(), modelTuning: {
    streamInactivitySecondsByModel: Object.fromEntries(entries.map((id) => [id, 180])),
    generationProfilesByModel: Object.fromEntries(entries.map((id) => [id, { temperature: 0.5 }])),
  } });
  const previous = shellConfigService.getModelTuning();
  let refreshCalls = 0;
  const service = new ModelTuningService({ shellConfigService, backendService: {
    async refreshManagedConfig() {
      refreshCalls += 1;
      if (refreshCalls === 1) {
        assert.equal(shellConfigService.getModelTuning().generationProfilesByModel['saved-0'], undefined);
        shellConfigService.updateUiLanguage('es');
        throw new Error('runtime refresh failed');
      }
      return { status: 'ready' };
    },
  } });
  const result = await service.update({
    modelId: 'new-model', streamInactivitySeconds: 60, generationProfile: { temperature: 0.7 },
  });
  assert.equal(result.status, 'rolled_back');
  const reloaded = new ShellConfigService({ userDataPath });
  assert.deepEqual(reloaded.getModelTuning(), previous);
  assert.equal(reloaded.getState().uiLanguage, 'es');
});

function createHarness({
  refreshFails = false,
  active = false,
  engineType = '',
  diagnosticsFails = false,
  nativeContextLength = 131072,
  modelInspection = null,
  modelRecommendations = null,
  modelFitEstimates = null,
  hardwareProfile = null,
  memory = null,
  localEngines = null, readHeader, currentModel = 'gemma3:latest',
} = {}) {
  const state = {
    model: { streamInactivitySecondsByModel: {}, generationProfilesByModel: {} },
    compaction: { ratioByModel: {}, contextLengthByModel: {}, customPrompt: '' },
  };
  let refreshCalls = 0;
  const refreshOptions = [];
  const logs = [];
  const inspectionCalls = [];
  const shellConfigService = {
    getState: () => ({ modelTuning: structuredClone(state.model) }),
    replaceState(snapshot) {
      state.model = structuredClone(snapshot.modelTuning);
      return this.getState();
    },
    getModelTuning: () => structuredClone(state.model),
    getCompactionTuning: () => structuredClone(state.compaction),
    getLocalEngines: () => localEngines,
    updateModelTuning(patch) {
      const modelId = patch.modelId;
      if (Object.hasOwn(patch, 'streamInactivitySeconds')) {
        if (patch.streamInactivitySeconds == null) delete state.model.streamInactivitySecondsByModel[modelId];
        else state.model.streamInactivitySecondsByModel[modelId] = patch.streamInactivitySeconds;
      }
      if (patch.resetGenerationProfile) delete state.model.generationProfilesByModel[modelId];
      else if (patch.generationProfile) state.model.generationProfilesByModel[modelId] = { ...patch.generationProfile };
      return this.getModelTuning();
    },
    setCompactionTuning(patch) {
      if (Object.hasOwn(patch, 'contextLength')) {
        if (patch.contextLength == null) delete state.compaction.contextLengthByModel[patch.modelId];
        else state.compaction.contextLengthByModel[patch.modelId] = patch.contextLength;
      }
      if (Object.hasOwn(patch, 'ratio')) {
        if (patch.ratio == null) delete state.compaction.ratioByModel[patch.modelId];
        else state.compaction.ratioByModel[patch.modelId] = patch.ratio;
      }
      if (Object.hasOwn(patch, 'customPrompt')) state.compaction.customPrompt = String(patch.customPrompt || '');
      return this.getCompactionTuning();
    },
  };
  const backendService = {
    currentModel,
    currentEngineType: engineType,
    activeStreams: new Map(active ? [['stream-1', {}]] : []),
    getBackendStatus: () => ({ native_context_length: nativeContextLength }),
    async listModelsForEngine(requestedEngineType, options) {
      inspectionCalls.push({ requestedEngineType, options });
      return modelInspection ? { modelInspection } : {};
    },
    async refreshManagedConfig(_reason, options) {
      refreshCalls += 1;
      refreshOptions.push(options);
      if (refreshFails && refreshCalls === 1) throw new Error('refresh failed');
      return { status: 'ready' };
    },
    _emitServiceLog(level, event, details) { logs.push({ level, event, details }); },
  };
  const offlineIntelligenceService = {
    async getDiagnostics() {
      if (diagnosticsFails) throw new Error('diagnostics failed with sensitive provider detail');
      return {
        modelRecommendations: modelRecommendations || [{
          modelId: 'gemma3:latest', contextLength: 65536, fits: true, fitsInVram: true,
        }],
        modelFitEstimates: modelFitEstimates || [],
        hardwareProfile: hardwareProfile || {},
        memory: memory || {},
      };
    },
  };
  return {
    service: new ModelTuningService({ shellConfigService, backendService, offlineIntelligenceService, readHeader }),
    state,
    shellConfigService,
    logs,
    inspectionCalls,
    refreshOptions,
    get refreshCalls() { return refreshCalls; },
  };
}

test('applies a bounded model profile only after runtime acknowledgement', async () => {
  const harness = createHarness();
  const result = await harness.service.update({
    modelId: 'gemma3:latest', contextLength: 65536, ratio: 0.8,
    generationProfile: { temperature: 0.6, topK: 20, maxOutputTokens: 4096 },
  });
  assert.equal(result.status, 'applied');
  assert.equal(result.preflight.fit, 'vram');
  assert.equal(harness.refreshCalls, 1);
  assert.deepEqual(harness.refreshOptions[0], {
    inactivityTimeoutMs: 30000,
    absoluteTimeoutMs: 30000,
  });
  assert.equal(harness.state.compaction.contextLengthByModel['gemma3:latest'], 65536);
});

test('rejects malformed values and active streams without persistence or cancellation', async () => {
  const malformed = createHarness();
  assert.equal((await malformed.service.update({ modelId: 'gemma3:latest', generationProfile: { topK: 1.5 } })).reason, 'malformed_generation_profile');
  assert.equal((await malformed.service.update({
    modelId: 'gemma3:latest', generationProfile: { retiredSampler: null },
  })).reason, 'malformed_generation_profile');
  assert.equal(malformed.refreshCalls, 0);
  const active = createHarness({ active: true });
  assert.equal((await active.service.update({ modelId: 'gemma3:latest', contextLength: 4096 })).reason, 'active_stream');
  assert.equal(active.refreshCalls, 0);
  assert.equal(active.service.backendService.activeStreams.size, 1);

  // F31: while the chat GPU handoff holds the lease (an image render), the
  // refusal names the image, not the parked turn, and is logged.
  const rendering = createHarness({ active: true });
  rendering.service.backendService.chatGpuHandoff = { launchRefusal: () => 'gpu_lease_held' };
  const refused = await rendering.service.update({ modelId: 'gemma3:latest', contextLength: 16384 });
  assert.equal(refused.status, 'rejected');
  assert.equal(refused.reason, 'gpu_lease_held');
  assert.equal(rendering.refreshCalls, 0);
  assert.deepEqual(rendering.state.compaction.contextLengthByModel, {});
  assert.deepEqual(rendering.logs.map((entry) => [entry.level, entry.event, entry.details.reason]), [
    ['WARN', 'model_tuning.apply_refused', 'gpu_lease_held'],
  ]);

  const unsupported = createHarness({ engineType: 'codex-cli' });
  assert.equal((await unsupported.service.update({
    modelId: 'gemma3:latest', generationProfile: { temperature: 0.5 },
  })).reason, 'unsupported_engine');
  assert.equal(unsupported.refreshCalls, 0);

  const fixedContext = createHarness({ engineType: 'vllm' });
  assert.equal((await fixedContext.service.update({
    modelId: 'gemma3:latest', contextLength: 4096,
  })).reason, 'unsupported_context_control');
  assert.equal(fixedContext.refreshCalls, 0);

  // The managed llama-server takes the window as -c on relaunch, so a context
  // change on the active openai-compatible model must not be rejected.
  const managedContext = createHarness({ engineType: 'openai-compatible' });
  assert.equal((await managedContext.service.update({
    modelId: 'gemma3:latest', contextLength: 4096,
  })).status, 'applied');
});

test('rejects when a stream starts during deferred tuning preflight', async () => {
  const harness = createHarness();
  let releasePreflight;
  harness.service.offlineIntelligenceService.getDiagnostics = () => new Promise((resolve) => {
    releasePreflight = () => resolve({ modelRecommendations: [{
      modelId: 'gemma3:latest', contextLength: 65536, fits: true, fitsInVram: true,
    }] });
  });

  const update = harness.service.update({ modelId: 'gemma3:latest', contextLength: 4096 });
  harness.service.backendService.activeStreams.set('stream-race', {});
  releasePreflight();
  const result = await update;

  assert.equal(result.reason, 'active_stream');
  assert.equal(harness.refreshCalls, 0);
  assert.equal(harness.state.compaction.contextLengthByModel['gemma3:latest'], undefined);
});

test('rolls persisted tuning back when refresh fails and fences disposed use', async () => {
  const harness = createHarness({ refreshFails: true });
  const result = await harness.service.update({
    modelId: 'gemma3:latest', contextLength: 4096,
    generationProfile: { temperature: 0.4 },
  });
  assert.equal(result.status, 'rolled_back');
  assert.equal(harness.state.compaction.contextLengthByModel['gemma3:latest'], undefined);
  assert.equal(harness.state.model.generationProfilesByModel['gemma3:latest'], undefined);
  harness.service.dispose();
  assert.equal((await harness.service.update({ modelId: 'gemma3:latest' })).reason, 'disposed');
});

test('degrades safely and emits bounded diagnostics when hardware preflight is unavailable', async () => {
  const harness = createHarness({ diagnosticsFails: true, nativeContextLength: 0 });
  const result = await harness.service.update({
    modelId: 'gemma3:latest',
    contextLength: 32768,
  });
  assert.equal(result.status, 'applied');
  assert.equal(result.preflight.status, 'degraded');
  assert.equal(result.preflight.reason, 'hardware_profile_unavailable');
  assert.deepEqual(harness.logs[0], {
    level: 'WARN',
    event: 'model_tuning.preflight_degraded',
    details: {
      event: 'model_tuning.preflight_degraded',
      modelId: 'gemma3:latest',
      status: 'degraded',
      reason: 'diagnostics_unavailable',
      requestedContextLength: 32768,
      contextLimit: null,
    },
  });
  assert.equal(JSON.stringify(harness.logs).includes('sensitive provider detail'), false);

  const unsafe = createHarness({ diagnosticsFails: true, nativeContextLength: 0 });
  assert.equal((await unsafe.service.update({
    modelId: 'gemma3:latest',
    contextLength: 65536,
  })).reason, 'hardware_profile_unavailable');
  assert.equal(unsafe.refreshCalls, 0);
});

test('accepts an uncatalogued Ollama context up to its exact native limit with a fit warning', async () => {
  const harness = createHarness({
    nativeContextLength: 0,
    modelInspection: {
      modelId: 'ornith15:9b-q6-256k',
      available: true,
      nativeContextLength: 262144,
      reason: '',
    },
    modelRecommendations: [],
  });

  const result = await harness.service.update({
    modelId: 'ornith15:9b-q6-256k',
    contextLength: 262144,
  });

  assert.equal(result.status, 'applied');
  assert.equal(result.preflight.fit, 'unverified');
  assert.equal(result.preflight.warning, 'hardware_fit_unverified');
  assert.equal(result.preflight.contextLimit, 262144);
  assert.equal(harness.state.compaction.contextLengthByModel['ornith15:9b-q6-256k'], 262144);
  assert.deepEqual(harness.inspectionCalls, [{
    requestedEngineType: 'ollama',
    options: { inspectModelId: 'ornith15:9b-q6-256k' },
  }]);
  assert.ok(harness.logs.some((entry) => (
    entry.event === 'model_tuning.preflight_unverified_fit'
    && entry.details.reason === 'hardware_fit_unverified'
  )));
});

test('inspects the managed llama-server model it serves for its trained window, not Ollama', async () => {
  // 2026-09-18: Bonsai 2 served on llama-server had no native window (Ollama
  // answered model_not_found), so every Tune context above 32768 was refused.
  const harness = createHarness({
    engineType: 'openai-compatible',
    nativeContextLength: 0,
    modelInspection: {
      modelId: 'ternary-bonsai-2-27b-pq2_0', available: true, nativeContextLength: 262144, reason: '',
    },
    modelRecommendations: [],
  });
  harness.service.backendService.currentModel = 'ternary-bonsai-2-27b-pq2_0';

  const result = await harness.service.update({ modelId: 'ternary-bonsai-2-27b-pq2_0', contextLength: 65536 });

  assert.equal(result.status, 'applied');
  assert.equal(result.preflight.warning, 'hardware_fit_unverified');
  assert.equal(result.preflight.contextLimit, 262144);
  assert.deepEqual(harness.inspectionCalls, [{
    requestedEngineType: 'openai-compatible',
    options: { inspectModelId: 'ternary-bonsai-2-27b-pq2_0' },
  }]);
});

test('accepts a non-catalog model whose scaled estimate fits, with the estimated fit warning', async () => {
  const harness = createHarness({
    nativeContextLength: 0,
    modelRecommendations: [],
    modelFitEstimates: [{
      modelId: 'ornith15:9b-q6-256k', sizeBytes: 9_000_000_000, params: '9B', quant: 'Q6_K',
    }],
    hardwareProfile: { gpu: { type: 'cuda', vram_mb: 24_000 } },
    memory: { totalMb: 32_000, availableMb: 32_000 },
  });

  const result = await harness.service.update({
    modelId: 'ornith15:9b-q6-256k',
    contextLength: 8192,
  });

  assert.equal(result.status, 'applied');
  assert.equal(result.preflight.fit, 'estimated');
  assert.equal(result.preflight.warning, 'hardware_fit_estimated');
  assert.equal(harness.state.compaction.contextLengthByModel['ornith15:9b-q6-256k'], 8192);
  const logged = harness.logs.find((entry) => entry.event === 'model_tuning.preflight_estimated_fit');
  assert.ok(logged);
  assert.equal(logged.details.reason, 'hardware_fit_estimated');
  assert.ok(logged.details.estimatedVramMb > 0);
  assert.equal(logged.details.confidence, 'medium');
});

test('rejects a non-catalog model whose scaled estimate exceeds VRAM and RAM budgets', async () => {
  const harness = createHarness({
    nativeContextLength: 0,
    modelRecommendations: [],
    modelFitEstimates: [{
      modelId: 'ornith15:9b-q6-256k', sizeBytes: 9_000_000_000, params: '9B', quant: 'Q6_K',
    }],
    hardwareProfile: { gpu: { type: 'cuda', vram_mb: 512 } },
    memory: { totalMb: 512, availableMb: 512 },
  });

  const result = await harness.service.update({
    modelId: 'ornith15:9b-q6-256k',
    contextLength: 8192,
  });

  assert.equal(result.reason, 'insufficient_memory');
  assert.equal(harness.refreshCalls, 0);
  assert.equal(harness.state.compaction.contextLengthByModel['ornith15:9b-q6-256k'], undefined);
  // This case's params ('9B') parse cleanly, so the estimate is
  // 'medium'-confidence — a non-fit at that confidence is trustworthy
  // enough to hard-reject (see the low-confidence-accepts case below).
  assert.equal(harness.logs.some((entry) => (
    entry.event === 'model_tuning.preflight_rejected' && entry.details.reason === 'insufficient_memory'
  )), true);
});

test('accepts a low-confidence non-fitting estimate rather than rejecting (Ollama mmap paging can still succeed)', async () => {
  const harness = createHarness({
    nativeContextLength: 0,
    modelRecommendations: [],
    modelFitEstimates: [{
      // Unparseable params ('') -> paramsBillions === 0 -> confidence 'low',
      // even though the same tiny hardware budget as the medium-confidence
      // rejection case above makes scaled.fits === false.
      modelId: 'ornith15:9b-q6-256k', sizeBytes: 9_000_000_000, params: '', quant: 'Q6_K',
    }],
    hardwareProfile: { gpu: { type: 'cuda', vram_mb: 512 } },
    memory: { totalMb: 512, availableMb: 512 },
  });

  const result = await harness.service.update({
    modelId: 'ornith15:9b-q6-256k',
    contextLength: 8192,
  });

  assert.equal(result.status, 'applied');
  assert.equal(result.preflight.status, 'accepted');
  assert.equal(result.preflight.fit, 'estimated');
  assert.equal(result.preflight.warning, 'hardware_fit_estimated');
  assert.equal(harness.state.compaction.contextLengthByModel['ornith15:9b-q6-256k'], 8192);
  const logged = harness.logs.find((entry) => entry.event === 'model_tuning.preflight_estimated_fit');
  assert.ok(logged);
  assert.equal(logged.details.confidence, 'low');
});

test('ignores the estimate entirely when no hardware profile is detected', async () => {
  const harness = createHarness({
    nativeContextLength: 0,
    modelRecommendations: [],
    modelFitEstimates: [{
      modelId: 'ornith15:9b-q6-256k', sizeBytes: 9_000_000_000, params: '9B', quant: 'Q6_K',
    }],
    hardwareProfile: {},
    memory: {},
  });

  const result = await harness.service.update({
    modelId: 'ornith15:9b-q6-256k',
    contextLength: 65536,
  });

  assert.equal(result.reason, 'hardware_profile_unavailable');
  assert.equal(harness.refreshCalls, 0);
  assert.equal(harness.logs.some((entry) => entry.event === 'model_tuning.preflight_estimated_fit'), false);
});

test('an empty modelFitEstimates (flag off) falls back to the old unverified behaviour', async () => {
  const harness = createHarness({
    nativeContextLength: 0,
    modelInspection: {
      modelId: 'ornith15:9b-q6-256k',
      available: true,
      nativeContextLength: 262144,
      reason: '',
    },
    modelRecommendations: [],
    modelFitEstimates: [],
    hardwareProfile: { gpu: { type: 'cuda', vram_mb: 24_000 } },
    memory: { totalMb: 32_000, availableMb: 32_000 },
  });

  const result = await harness.service.update({
    modelId: 'ornith15:9b-q6-256k',
    contextLength: 262144,
  });

  assert.equal(result.status, 'applied');
  assert.equal(result.preflight.fit, 'unverified');
  assert.equal(result.preflight.warning, 'hardware_fit_unverified');
});

test('a catalog recommendation still wins over a conflicting fit estimate for the same model', async () => {
  const harness = createHarness({
    modelRecommendations: [{
      modelId: 'gemma3:latest', contextLength: 65536, fits: true, fitsInVram: true,
    }],
    modelFitEstimates: [{
      modelId: 'gemma3:latest', sizeBytes: 1, params: '9B', quant: 'Q6_K',
    }],
    hardwareProfile: { gpu: { type: 'cuda', vram_mb: 24_000 } },
    memory: { totalMb: 32_000, availableMb: 32_000 },
  });

  const result = await harness.service.update({
    modelId: 'gemma3:latest', contextLength: 65536,
  });

  assert.equal(result.status, 'applied');
  assert.equal(result.preflight.fit, 'vram');
});

test('native metadata stays a hard cap and catalog-proven memory failure stays authoritative', async () => {
  const inspection = {
    modelId: 'ornith15:9b-q6-256k',
    available: true,
    nativeContextLength: 131072,
    reason: '',
  };
  const aboveNative = createHarness({
    nativeContextLength: 0,
    modelInspection: inspection,
    modelRecommendations: [],
  });
  assert.equal((await aboveNative.service.update({
    modelId: 'ornith15:9b-q6-256k', contextLength: 262144,
  })).reason, 'exceeds_native_context');
  assert.equal(aboveNative.refreshCalls, 0);

  const insufficient = createHarness({
    nativeContextLength: 0,
    modelInspection: { ...inspection, nativeContextLength: 262144 },
    modelRecommendations: [{
      modelId: 'ornith15:9b-q6-256k', contextLength: 262144, fits: false,
    }],
  });
  assert.equal((await insufficient.service.update({
    modelId: 'ornith15:9b-q6-256k', contextLength: 262144,
  })).reason, 'insufficient_memory');
  assert.equal(insufficient.refreshCalls, 0);
});

test('a delayed exact-model inspection is fenced by disposal', async () => {
  const harness = createHarness({ nativeContextLength: 0, modelRecommendations: [] });
  let releaseInspection;
  harness.service.backendService.listModelsForEngine = () => new Promise((resolve) => {
    releaseInspection = () => resolve({ modelInspection: {
      modelId: 'ornith15:9b-q6-256k', available: true, nativeContextLength: 262144, reason: '',
    } });
  });

  const update = harness.service.update({
    modelId: 'ornith15:9b-q6-256k', contextLength: 262144,
  });
  harness.service.dispose();
  releaseInspection();
  const result = await update;

  assert.equal(result.reason, 'disposed');
  assert.equal(harness.refreshCalls, 0);
  assert.equal(harness.state.compaction.contextLengthByModel['ornith15:9b-q6-256k'], undefined);
});

test('custom guidance rejects malformed or oversized values and rolls back refresh failures', async () => {
  const malformed = createHarness();
  assert.equal((await malformed.service.updateCustomPrompt({ injected: true })).reason, 'malformed_custom_prompt');
  assert.equal((await malformed.service.updateCustomPrompt('x'.repeat(20_001))).reason, 'custom_prompt_too_long');
  assert.equal(malformed.refreshCalls, 0);

  const rollback = createHarness({ refreshFails: true });
  rollback.state.compaction.customPrompt = 'Previous guidance.';
  const result = await rollback.service.updateCustomPrompt('New guidance.');
  assert.equal(result.status, 'rolled_back');
  assert.equal(rollback.state.compaction.customPrompt, 'Previous guidance.');
  assert.equal(rollback.refreshCalls, 2);
});

test('persists stream timeout preferences without waiting for runtime acknowledgement', async () => {
  const harness = createHarness({ active: true });
  const result = await harness.service.update({
    modelId: 'gemma3:latest', streamInactivitySeconds: 180,
  });
  assert.equal(result.status, 'applied');
  assert.equal(result.runtimeAcknowledged, false);
  assert.equal(result.reason, 'saved_for_next_runtime');
  assert.equal(result.state.streamInactivitySecondsByModel['gemma3:latest'], 180);
  assert.equal(harness.refreshCalls, 0);
  assert.equal((await harness.service.update({
    modelId: 'gemma3:latest', streamInactivitySeconds: 'bad',
  })).reason, 'invalid_stream_timeout');
});

test('partial compaction patches preserve omitted sibling overrides', async () => {
  const harness = createHarness();
  harness.state.compaction.contextLengthByModel['gemma3:latest'] = 4096;
  harness.state.compaction.ratioByModel['gemma3:latest'] = 0.7;
  assert.equal((await harness.service.update({
    modelId: 'gemma3:latest', ratio: 0.8,
  })).status, 'applied');
  assert.equal(harness.state.compaction.contextLengthByModel['gemma3:latest'], 4096);
  assert.equal((await harness.service.update({
    modelId: 'gemma3:latest', contextLength: 8192,
  })).status, 'applied');
  assert.equal(harness.state.compaction.ratioByModel['gemma3:latest'], 0.8);
});

test('contains config read and write failures behind structured results', async () => {
  const harness = createHarness();
  harness.shellConfigService.updateModelTuning = () => { throw new Error('private config path'); };
  const writeResult = await harness.service.update({
    modelId: 'gemma3:latest', streamInactivitySeconds: 60,
  });
  assert.equal(writeResult.reason, 'config_write_failed');
  assert.doesNotMatch(JSON.stringify(harness.logs), /private config path/);

  const missing = new ModelTuningService({ shellConfigService: null });
  assert.equal((await missing.update({
    modelId: 'gemma3:latest', streamInactivitySeconds: 60,
  })).reason, 'config_service_unavailable');

  const unreadable = createHarness();
  unreadable.shellConfigService.getCompactionTuning = () => { throw new Error('private config path'); };
  const readResult = await unreadable.service.update({
    modelId: 'gemma3:latest', ratio: 0.8,
  });
  assert.equal(readResult.reason, 'config_read_failed');
  assert.equal(unreadable.refreshCalls, 0);
  assert.deepEqual(unreadable.state.compaction.ratioByModel, {});
});

test('a saved llama-server GGUF header supplies the trained window of a model that is not served', async () => {
  const id = 'qwen4exp-27b';
  const saved = { engine: 'llama-server', tag: id, modelPath: path.join(os.tmpdir(), 'qwen4exp-27b-Q4_K_M.gguf') };
  const run = async (entry, length, { throws = false, serve = false } = {}) => {
    let reads = 0;
    const readHeader = () => { reads += 1; if (throws) throw new Error('unreadable'); return { architecture: 'qwen4exp', kv: { 'qwen4exp.context_length': length } }; };
    const localEngines = { openaiCompatible: { managed: { perModel: entry ? { [id]: entry } : {} } } };
    const harness = createHarness({ nativeContextLength: serve ? 524288 : 0, modelRecommendations: [], localEngines, readHeader, currentModel: serve ? id : 'other' });
    return harness.service.update({ modelId: id, contextLength: 262144 }).then((r) => [r.status === 'applied' ? r.preflight.warning : r.reason, r.preflight.contextLimit, reads]);
  };
  for (const [length, expected] of [[1048576, 'hardware_fit_unverified'], [131072, 'exceeds_native_context']]) assert.deepEqual(await run(saved, length), [expected, length, 1]);
  // Row 205 F17: before the header read, each of these was rejected the same way.
  assert.deepEqual(await run(null, 1048576), ['hardware_profile_unavailable', 32768, 0], 'no saved entry');
  assert.deepEqual(await run({ ...saved, engine: 'ollama' }, 1048576), ['hardware_profile_unavailable', 32768, 0], 'not llama-server');
  assert.deepEqual(await run(saved, 1048576, { throws: true }), ['hardware_profile_unavailable', 32768, 1], 'unreadable header');
  assert.equal((await run(saved, 131072, { serve: true }))[2], 0, 'a served model is never read from its file');
});
