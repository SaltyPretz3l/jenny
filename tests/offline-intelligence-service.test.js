const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { cleanupTrackedResources, trackDirectory } = require('./helpers/resource-cleanup');
const {
  OfflineIntelligenceService,
  normalizeOfflineIntelligence,
  normalizeModelRecommendation,
} = require('../services/offline-intelligence-service');

test.afterEach(() => cleanupTrackedResources());

function createConfigService(offlineIntelligence) {
  let current = {
    mode: 'disabled',
    preferredLocalModel: '',
    ...(offlineIntelligence || {}),
  };
  return {
    getState() {
      return { offlineIntelligence: current };
    },
    updateOfflineIntelligence(patch) {
      current = {
        ...current,
        ...(patch && typeof patch === 'object' ? patch : {}),
      };
      return { offlineIntelligence: current };
    },
  };
}

function createBackendService(options = {}) {
  const status = {
    mode: 'managed-dev',
    phase: 'ready',
    ...(options.backendStatus || {}),
  };
  const snapshot = {
    engine: '',
    model: '',
    engine_fallback: null,
    ...(options.statusSnapshot || {}),
  };
  return {
    currentEngineType: options.currentEngineType || 'ollama',
    currentStatus: snapshot,
    getBackendStatus() {
      return status;
    },
    async refreshStatusSnapshot() {
      if (typeof options.refreshStatusSnapshot === 'function') {
        return options.refreshStatusSnapshot();
      }
      return snapshot;
    },
    async listModelsForEngine(engineType) {
      if (typeof options.listModelsForEngine === 'function') {
        return options.listModelsForEngine(engineType);
      }
      assert.equal(engineType, 'ollama');
      return {
        object: 'list',
        engine_type: 'ollama',
        available: true,
        reason: '',
        data: [{ id: 'qwen3.5:9b' }, { id: 'llava:7b' }],
      };
    },
  };
}

test('offline intelligence service reports optional local readiness when a local model is installed', async () => {
  const service = new OfflineIntelligenceService({
    configService: createConfigService({
      mode: 'disabled',
      preferredLocalModel: 'qwen3.5:9b',
    }),
    backendService: createBackendService(),
  });

  const state = await service.getState();
  assert.equal(state.mode, 'disabled');
  assert.equal(state.preferredLocalModel, 'qwen3.5:9b');
  assert.equal(state.selectedLocalModelInstalled, true);
  assert.equal(state.selectedLocalEngineType, 'ollama');
  assert.equal(state.localChatReady, true);
  assert.equal(state.summary, 'Local chat is ready with qwen3.5:9b.');
});

test('offline intelligence service does not reuse stale catalog readiness when managed sidecar stops being ready', async () => {
  const backendStatus = {
    mode: 'managed-dev',
    phase: 'ready',
  };
  const backendService = {
    currentStatus: {
      engine: '',
      model: '',
      engine_fallback: null,
    },
    getBackendStatus() {
      return backendStatus;
    },
    async refreshStatusSnapshot() {
      return this.currentStatus;
    },
    async listModelsForEngine(engineType) {
      assert.equal(engineType, 'ollama');
      return {
        object: 'list',
        engine_type: 'ollama',
        available: true,
        reason: '',
        data: [{ id: 'qwen3.5:9b' }],
      };
    },
  };
  const service = new OfflineIntelligenceService({
    configService: createConfigService({
      mode: 'disabled',
      preferredLocalModel: 'qwen3.5:9b',
    }),
    backendService,
  });

  const readyState = await service.getState();
  assert.equal(readyState.localChatReady, true);

  backendStatus.phase = 'starting';
  const startingState = await service.getState();

  assert.equal(startingState.selectedLocalModelInstalled, false);
  assert.equal(startingState.localChatReady, false);
  assert.equal(startingState.unavailableReason, 'Managed sidecar is not ready yet.');
  assert.equal(startingState.summary, 'Managed sidecar is not ready yet.');
});

test('offline intelligence service keeps force-local enabled but blocked when no model is selected', async () => {
  const service = new OfflineIntelligenceService({
    configService: createConfigService({
      mode: 'local_only',
      preferredLocalModel: '',
    }),
    backendService: createBackendService(),
  });

  const state = await service.getState();
  assert.equal(state.localChatReady, false);
  assert.equal(
    state.unavailableReason,
    'Pick a local model as the local default.'
  );
  assert.equal(
    state.summary,
    'Pick a local model as the local default.'
  );
});

test('offline intelligence service reports force-local ready when the selected model is installed', async () => {
  const service = new OfflineIntelligenceService({
    configService: createConfigService({
      mode: 'local_only',
      preferredLocalModel: 'llava:7b',
    }),
    backendService: createBackendService(),
  });

  const state = await service.getState();
  assert.equal(state.localChatReady, true);
  assert.equal(state.localVisionReady, true);
  assert.equal(
    state.summary,
    'Force local inference is on. Jenny will use llava:7b for model inference.'
  );
});

test('offline intelligence service prefers catalog capability metadata for local vision readiness', async () => {
  const service = new OfflineIntelligenceService({
    configService: createConfigService({
      mode: 'local_only',
      preferredLocalModel: 'gemma3:4b',
    }),
    backendService: createBackendService({
      async listModelsForEngine(engineType) {
        assert.equal(engineType, 'ollama');
        return {
          object: 'list',
          engine_type: 'ollama',
          available: true,
          reason: '',
          data: [
            { id: 'gemma3:4b', capabilities: { vision: true } },
            { id: 'qwen3.5:9b' },
          ],
        };
      },
    }),
  });

  const state = await service.getState();
  assert.equal(state.localChatReady, true);
  assert.equal(state.localVisionReady, true);
  assert.equal(
    state.summary,
    'Force local inference is on. Jenny will use gemma3:4b for model inference.'
  );
});

test('offline intelligence service treats ollama engine fallback as unavailable local chat', async () => {
  const service = new OfflineIntelligenceService({
    configService: createConfigService({
      mode: 'local_only',
      preferredLocalModel: 'qwen3.5:9b',
    }),
    backendService: createBackendService({
      statusSnapshot: {
        engine: 'mock',
        model: 'mock-v1',
        engine_fallback: {
          requested_engine: 'ollama',
          reason: 'Ollama runtime is unavailable.',
        },
      },
    }),
  });

  const state = await service.getState();
  assert.equal(state.localChatReady, false);
  assert.deepEqual(state.engineFallback, {
    requestedEngine: 'ollama',
    reason: 'Ollama runtime is unavailable.',
  });
  assert.equal(state.unavailableReason, 'Ollama runtime is unavailable.');
});

test('offline intelligence service includes vllm catalog entries when vllm is active', async () => {
  const service = new OfflineIntelligenceService({
    configService: createConfigService({
      mode: 'local_only',
      preferredLocalModel: 'llama-3.1-8b',
    }),
    backendService: createBackendService({
      currentEngineType: 'vllm',
      async listModelsForEngine(engineType) {
        if (engineType === 'ollama') {
          return {
            object: 'list',
            engine_type: 'ollama',
            available: false,
            reason: 'Ollama runtime is unavailable.',
            data: [],
          };
        }
        assert.equal(engineType, 'vllm');
        return {
          object: 'list',
          engine_type: 'vllm',
          available: true,
          reason: '',
          data: [{ id: 'llama-3.1-8b' }],
        };
      },
    }),
  });

  const state = await service.getState();

  assert.equal(state.localCatalog.available, true);
  assert.equal(state.selectedLocalModelInstalled, true);
  assert.equal(state.selectedLocalEngineType, 'vllm');
  assert.equal(state.localChatReady, true);
  assert.equal(state.localCatalog.models.some((model) => model.id === 'llama-3.1-8b'), true);
});

test('offline intelligence service falls back to current status when status refresh fails', async () => {
  const service = new OfflineIntelligenceService({
    configService: createConfigService({
      mode: 'local_only',
      preferredLocalModel: 'qwen3.5:9b',
    }),
    backendService: createBackendService({
      statusSnapshot: {
        engine: 'mock',
        model: 'mock-v1',
        engine_fallback: {
          requested_engine: 'ollama',
          reason: 'Snapshot fallback reason.',
        },
      },
      refreshStatusSnapshot() {
        throw new Error('status probe failed');
      },
    }),
  });

  const state = await service.getState();

  assert.equal(state.localChatReady, false);
  assert.equal(state.unavailableReason, 'Snapshot fallback reason.');
});

test('getDiagnostics returns state plus hardwareProfile field', async () => {
  const service = new OfflineIntelligenceService({
    configService: createConfigService({
      mode: 'disabled',
      preferredLocalModel: 'qwen3.5:9b',
    }),
    backendService: createBackendService(),
  });

  const diagnostics = await service.getDiagnostics();
  assert.equal(diagnostics.mode, 'disabled');
  assert.equal(diagnostics.preferredLocalModel, 'qwen3.5:9b');
  // hardwareProfile may be null when sidecar hasn't been probed yet
  assert.ok('hardwareProfile' in diagnostics);
});

test('getDiagnostics degrades gracefully when backend is not managed', async () => {
  const service = new OfflineIntelligenceService({
    configService: createConfigService({ mode: 'disabled' }),
    backendService: createBackendService(),
  });

  const diagnostics = await service.getDiagnostics();
  assert.equal(diagnostics.hardwareProfile, null);
});

test('getDiagnostics coalesces concurrent hardware profile fetches', async () => {
  let hardwareProfileFetches = 0;
  let releaseProfile;
  const profileGate = new Promise((resolve) => { releaseProfile = resolve; });
  const backend = createBackendService();
  backend.sidecarManager = { getStatus: () => ({ phase: 'ready' }) };
  backend.sidecarClient = {
    async hardwareProfile() {
      hardwareProfileFetches += 1;
      await profileGate;
      return { gpu: { type: 'cuda' } };
    },
  };
  const service = new OfflineIntelligenceService({
    configService: createConfigService({ mode: 'disabled' }),
    backendService: backend,
  });

  const first = service.getDiagnostics();
  const second = service.getDiagnostics();
  releaseProfile();
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(hardwareProfileFetches, 1);
  assert.deepEqual(firstResult, secondResult);
});

test('getDiagnostics caches within the TTL and force bypasses the cache', async () => {
  let now = 1000;
  let hardwareProfileFetches = 0;
  const backend = createBackendService();
  backend.sidecarManager = { getStatus: () => ({ phase: 'ready' }) };
  backend.sidecarClient = {
    async hardwareProfile() {
      hardwareProfileFetches += 1;
      return { gpu: { type: 'cuda' } };
    },
  };
  const service = new OfflineIntelligenceService({
    configService: createConfigService({ mode: 'disabled' }),
    backendService: backend,
    now: () => now,
  });

  await service.getDiagnostics();
  now += 4999;
  await service.getDiagnostics();
  assert.equal(hardwareProfileFetches, 1);

  now += 2;
  await service.getDiagnostics();
  assert.equal(hardwareProfileFetches, 2);

  await service.getDiagnostics({ force: true });
  assert.equal(hardwareProfileFetches, 3);
});

test('getDiagnostics does not cache a failed diagnostics fetch', async () => {
  let stateFetches = 0;
  let hardwareProfileFetches = 0;
  const backend = createBackendService();
  backend.getBackendStatus = () => {
    stateFetches += 1;
    if (stateFetches === 1) throw new Error('status fetch failed');
    return { mode: 'managed-dev', phase: 'ready' };
  };
  backend.sidecarManager = { getStatus: () => ({ phase: 'ready' }) };
  backend.sidecarClient = {
    async hardwareProfile() {
      hardwareProfileFetches += 1;
      return { gpu: { type: 'cuda' } };
    },
  };
  const service = new OfflineIntelligenceService({
    configService: createConfigService({ mode: 'disabled' }),
    backendService: backend,
  });

  await assert.rejects(service.getDiagnostics(), /status fetch failed/);
  await service.getDiagnostics();

  assert.equal(stateFetches, 3);
  assert.equal(hardwareProfileFetches, 1);
});

test('normalizeModelRecommendation maps snake_case to camelCase and drops empty ids', () => {
  assert.equal(normalizeModelRecommendation(null), null);
  assert.equal(normalizeModelRecommendation({ params: '7B' }), null); // no id/tag
  const r = normalizeModelRecommendation({
    tier: 'daily',
    model_id: 'gemma4:12b',
    display_name: 'Gemma 4 12B',
    params: '12B',
    quant: 'Q5_K_XL',
    vram_required_mb: 13000,
    ram_required_mb: '16000',
    context_length: 32768,
    fits: true,
    fits_in_vram: true,
    fits_in_accelerator: true,
    fits_on_cpu: true,
    download_size_mb: 9800,
    disk_required_mb: 11800,
    recommended: true,
    reason: 'best fit',
    pull_tag: 'gemma4:12b',
  });
  assert.equal(r.modelId, 'gemma4:12b');
  assert.equal(r.displayName, 'Gemma 4 12B');
  assert.equal(r.vramRequiredMb, 13000);
  assert.equal(r.ramRequiredMb, 16000); // coerced from string
  assert.equal(r.contextLength, 32768);
  assert.equal(r.fitsInVram, true);
  assert.equal(r.fitsInAccelerator, true);
  assert.equal(r.fitsOnCpu, true);
  assert.equal(r.downloadSizeMb, 9800);
  assert.equal(r.diskRequiredMb, 11800);
  assert.equal(r.recommended, true);
  assert.equal(r.pullTag, 'gemma4:12b');
});

test('normalizeModelRecommendation passes through preferred: true and defaults it false', () => {
  const preferred = normalizeModelRecommendation({
    model_id: 'ornith:9b-q8_0',
    pull_tag: 'ornith:9b-q8_0',
    preferred: true,
  });
  assert.equal(preferred.preferred, true);

  const notPreferred = normalizeModelRecommendation({
    model_id: 'gemma4:12b',
    pull_tag: 'gemma4:12b',
  });
  assert.equal(notPreferred.preferred, false); // absent -> defaults false
});

test('getDiagnostics passes the catalog to the profile and surfaces normalized recs + meta', async () => {
  let receivedParams = null;
  const fakeProfile = {
    gpu: { type: 'cuda', name: 'RTX 4080', vram_mb: 16000 },
    memory: { total_mb: 32000, available_mb: 24000 },
    model_recommendations: [
      {
        tier: 'daily', model_id: 'gemma4:12b', display_name: 'Gemma', params: '12B', quant: 'Q5',
        vram_required_mb: 13000, ram_required_mb: 16000, context_length: 32768,
        fits: true, fits_in_vram: true, recommended: true, reason: 'best', pull_tag: 'gemma4:12b',
      },
      { params: '7B' }, // junk: no id -> dropped
    ],
  };
  const backend = createBackendService();
  backend.sidecarManager = { getStatus: () => ({ phase: 'ready' }) };
  backend.sidecarClient = {
    hardwareProfile: async (params) => {
      receivedParams = params;
      return fakeProfile;
    },
  };
  const modelCatalogService = {
    getCatalog: () => ({ catalogVersion: 4, updatedAt: '2026-06-13', source: 'remote', models: [] }),
    getMeta: () => ({ version: 4, updatedAt: '2026-06-13', source: 'remote' }),
    refresh: async () => {},
  };
  const service = new OfflineIntelligenceService({
    configService: createConfigService({ mode: 'local_only', preferredLocalModel: 'gemma4:12b' }),
    backendService: backend,
    modelCatalogService,
  });

  const diagnostics = await service.getDiagnostics();
  assert.ok(receivedParams && receivedParams.model_catalog, 'catalog passed to hardware profile');
  assert.equal(receivedParams.model_catalog.catalogVersion, 4);
  assert.equal(diagnostics.modelRecommendations.length, 1); // junk entry dropped
  assert.equal(diagnostics.modelRecommendations[0].pullTag, 'gemma4:12b');
  assert.equal(diagnostics.modelRecommendations[0].fitsInVram, true);
  assert.equal(diagnostics.modelRecommendations[0].recommended, true);
  assert.equal(diagnostics.memory.totalMb, 32000);
  assert.equal(diagnostics.memory.availableMb, 24000);
  assert.equal(diagnostics.catalogMeta.version, 4);
});

test('offline intelligence service returns isolated state snapshots', async () => {
  const service = new OfflineIntelligenceService({
    configService: createConfigService({
      mode: 'local_only',
      preferredLocalModel: 'llava:7b',
    }),
    backendService: createBackendService(),
  });

  const state = await service.getState();
  state.localCatalog.models[0].id = 'mutated-model';
  state.engineFallback = { requestedEngine: 'mock', reason: 'mutated' };

  const fresh = await service.getState();
  assert.equal(fresh.localCatalog.models[0].id, 'qwen3.5:9b');
  assert.equal(fresh.engineFallback, null);
});

test('out-of-order state completion does not replace the newest cached snapshot', async () => {
  const configService = createConfigService({ mode: 'local_only', preferredLocalModel: 'old' });
  const service = new OfflineIntelligenceService({
    configService,
    backendService: createBackendService(),
  });
  let releaseOlder;
  const olderGate = new Promise((resolve) => { releaseOlder = resolve; });
  let probes = 0;
  service._probeLocalCatalog = async () => {
    probes += 1;
    if (probes === 1) {
      await olderGate;
      return { available: true, models: [{ id: 'old', engineType: 'ollama' }] };
    }
    return { available: true, models: [{ id: 'new', engineType: 'ollama' }] };
  };

  const older = service.getState();
  configService.updateOfflineIntelligence({ preferredLocalModel: 'new' });
  const newer = await service.getState();
  releaseOlder();
  const olderResult = await older;

  assert.equal(olderResult.preferredLocalModel, 'old');
  assert.equal(newer.preferredLocalModel, 'new');
  assert.equal(service.lastState.preferredLocalModel, 'new');
});

test('offline intelligence service keeps stale catalog rows display-only after a probe failure', async () => {
  let failCatalogProbe = false;
  const service = new OfflineIntelligenceService({
    configService: createConfigService({
      mode: 'local_only',
      preferredLocalModel: 'qwen3.5:9b',
    }),
    backendService: createBackendService({
      async listModelsForEngine(engineType) {
        assert.equal(engineType, 'ollama');
        if (failCatalogProbe) throw new Error('catalog unavailable');
        return {
          object: 'list',
          engine_type: 'ollama',
          available: true,
          reason: '',
          data: [{ id: 'qwen3.5:9b' }],
        };
      },
    }),
  });

  const readyState = await service.getState();
  assert.equal(readyState.localChatReady, true);

  failCatalogProbe = true;
  const failedState = await service.getState();
  assert.equal(failedState.localCatalog.available, false);
  assert.equal(failedState.localCatalog.models[0].id, 'qwen3.5:9b');
  assert.equal(failedState.selectedLocalModelInstalled, false);
  assert.equal(failedState.localChatReady, false);
  assert.match(failedState.unavailableReason, /^catalog unavailable/);
});

test('offline config rejects malformed model values without weakening force-local mode', () => {
  assert.deepEqual(normalizeOfflineIntelligence({ mode: 'local_only', preferredLocalModel: {} }), {
    mode: 'local_only', preferredLocalModel: '',
  });
});

test('getDiagnostics carries modelFitEstimates for a non-catalog installed model', async () => {
  const fakeProfile = {
    gpu: { type: 'cuda', name: 'RTX 4080', vram_mb: 16000 },
    memory: { total_mb: 32000, available_mb: 24000 },
    model_recommendations: [],
  };
  const backend = createBackendService({
    listModelsForEngine: async (engineType) => {
      assert.equal(engineType, 'ollama');
      return {
        object: 'list',
        engine_type: 'ollama',
        available: true,
        reason: '',
        data: [
          {
            id: 'unknown-model:9b',
            available: true,
            engine_type: 'ollama',
            size: 9_000_000_000,
            parameterSize: '9B',
            quantizationLevel: 'Q6_K',
          },
        ],
      };
    },
  });
  backend.sidecarManager = { getStatus: () => ({ phase: 'ready' }) };
  backend.sidecarClient = { hardwareProfile: async () => fakeProfile };

  const service = new OfflineIntelligenceService({
    configService: createConfigService({ mode: 'disabled' }),
    backendService: backend,
  });

  const diagnostics = await service.getDiagnostics();
  assert.equal(diagnostics.modelFitEstimates.length, 1);
  const est = diagnostics.modelFitEstimates[0];
  assert.equal(est.modelId, 'unknown-model:9b');
  assert.equal(est.catalogMatched, false);
  assert.equal(est.source, 'estimated');
  assert.ok(est.vramRequiredMb > 0);
});

test('getMode reads the configured mode without probing the model catalog', () => {
  let catalogProbes = 0;
  const service = new OfflineIntelligenceService({
    configService: createConfigService({ mode: 'local_only', preferredLocalModel: 'qwen3.5:9b' }),
    backendService: createBackendService({
      listModelsForEngine: () => { catalogProbes += 1; return { data: [] }; },
    }),
  });
  assert.equal(service.getMode(), 'local_only');
  assert.equal(new OfflineIntelligenceService({ configService: createConfigService() }).getMode(), 'disabled');
  assert.equal(new OfflineIntelligenceService({}).getMode(), 'disabled');
  assert.equal(catalogProbes, 0);
});

// A GGUF added to the Model Library and served by the managed llama-server:
// the Ollama catalog never lists it, yet it is installed and local.
const LIBRARY_GGUF = 'ternary-bonsai-2-27b-pq2_0';

function createLibraryConfigService(offlineIntelligence, managedOverrides = {}) {
  const base = createConfigService(offlineIntelligence);
  return {
    ...base,
    getLocalEngines() {
      return {
        openaiCompatible: {
          managed: {
            enabled: true,
            perModel: {
              'ternary-bonsai-2-27b-pq2-0': {
                engine: 'llama-server',
                modelPath: 'D:\\models\\Ternary-Bonsai-2-27B-PQ2_0.gguf',
                tag: LIBRARY_GGUF,
              },
            },
            ...managedOverrides,
          },
        },
      };
    },
  };
}

test('a Model Library GGUF served by llama-server counts as installed and local', async () => {
  const service = new OfflineIntelligenceService({
    configService: createLibraryConfigService({ mode: 'disabled', preferredLocalModel: LIBRARY_GGUF }),
    backendService: createBackendService({ currentEngineType: 'openai-compatible' }),
  });

  const state = await service.getState();
  assert.equal(state.selectedLocalModelInstalled, true);
  assert.equal(state.selectedLocalEngineType, 'openai-compatible');
  assert.equal(state.localChatReady, true);
  assert.equal(state.summary, `Local chat is ready with ${LIBRARY_GGUF}.`);
  assert.doesNotMatch(state.unavailableReason, /not installed/);
});

test('a Model Library GGUF stays installed while Ollama cannot be listed', async () => {
  const service = new OfflineIntelligenceService({
    configService: createLibraryConfigService({ mode: 'disabled', preferredLocalModel: LIBRARY_GGUF }),
    backendService: createBackendService({
      listModelsForEngine: async () => ({ available: false, reason: 'Ollama is not running.', data: [] }),
    }),
  });

  const state = await service.getState();
  assert.equal(state.selectedLocalModelInstalled, true);
  assert.equal(state.localChatReady, true);
  assert.doesNotMatch(state.summary, /not installed|Ollama is not running/);
});

test('force local inference is ready with a llama-server GGUF, also while Ollama cannot be listed', async () => {
  for (const listModelsForEngine of [undefined, async () => ({ available: false, reason: 'Ollama is not running.', data: [] })]) {
    const state = await new OfflineIntelligenceService({
      configService: createLibraryConfigService({ mode: 'local_only', preferredLocalModel: LIBRARY_GGUF }),
      backendService: createBackendService(listModelsForEngine ? { listModelsForEngine } : {}),
    }).getState();
    assert.equal(state.localChatReady, true);
    assert.equal(state.selectedLocalEngineType, 'openai-compatible');
    assert.equal(state.selectedManagedEngine, 'llama-server');
    assert.equal(state.summary, `Force local inference is on. Jenny will use ${LIBRARY_GGUF} for model inference.`);
  }
});

test('a chat turn on a model of Jenny\'s own server does not ask Ollama again', async () => {
  let asked = 0;
  const service = new OfflineIntelligenceService({
    configService: createLibraryConfigService({ mode: 'local_only', preferredLocalModel: LIBRARY_GGUF }),
    backendService: createBackendService({ listModelsForEngine: async () => { asked += 1; return { available: false, data: [] }; } }),
  });
  for (const [options, expected] of [[{ forTurn: true }, 1], [{ forTurn: true }, 1], [undefined, 2]]) {
    assert.equal((await service.getState(options)).localChatReady, true);
    assert.equal(asked, expected);
  }
});

test('a downloaded GGUF that was never loaded counts as installed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-offline-scan-'));
  trackDirectory(dir);
  fs.mkdirSync(path.join(dir, 'models', 'fresh-7b'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'models', 'fresh-7b', 'fresh-7b.gguf'), 'x');
  const configService = createLibraryConfigService({ mode: 'local_only', preferredLocalModel: 'fresh-7b' }, { enabled: false, perModel: {} });
  const state = await new OfflineIntelligenceService({
    configService,
    backendService: { ...createBackendService(), configService, options: { storageRoot: dir, userDataPath: dir, getLlamaServerManager: () => ({}) } },
  }).getState();
  assert.equal(state.selectedManagedEngine, 'llama-server');
  assert.equal(state.localChatReady, true);
});

test('a llama-server GGUF takes pictures only with a projector beside its file, whatever its name says', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-offline-vision-'));
  trackDirectory(dir);
  const modelPath = path.join(dir, 'gemma3-12b.gguf');
  fs.writeFileSync(modelPath, 'x');
  const read = () => new OfflineIntelligenceService({
    configService: createLibraryConfigService({ mode: 'local_only', preferredLocalModel: 'gemma3-12b' }, {
      perModel: { 'gemma3-12b': { engine: 'llama-server', modelPath, tag: 'gemma3-12b' } },
    }),
    backendService: createBackendService(),
  }).getState();
  assert.equal((await read()).localVisionReady, false);
  fs.writeFileSync(path.join(dir, 'mmproj-gemma3-12b.gguf'), 'x');
  assert.equal((await read()).localVisionReady, true);
});

test('only an enabled llama-server library entry with a model file counts as installed', async () => {
  const variants = [
    { enabled: false },
    { perModel: { 'ternary-bonsai-2-27b-pq2-0': { engine: 'ollama', modelPath: 'D:\\m.gguf', tag: LIBRARY_GGUF } } },
    { perModel: { 'ternary-bonsai-2-27b-pq2-0': { engine: 'llama-server', modelPath: '', tag: LIBRARY_GGUF } } },
    { perModel: {} },
  ];
  for (const overrides of variants) {
    const service = new OfflineIntelligenceService({
      configService: createLibraryConfigService({ mode: 'disabled', preferredLocalModel: LIBRARY_GGUF }, overrides),
      backendService: createBackendService(),
    });
    const state = await service.getState();
    assert.equal(state.selectedLocalModelInstalled, false, JSON.stringify(overrides));
    assert.equal(state.unavailableReason, `Preferred local model ${LIBRARY_GGUF} is not installed locally.`);
  }
});

test('the Ollama catalog wins over a library entry for the same model', async () => {
  const service = new OfflineIntelligenceService({
    configService: createLibraryConfigService({ mode: 'local_only', preferredLocalModel: 'qwen3.5:9b' }, {
      perModel: { 'qwen3-5-9b': { engine: 'llama-server', modelPath: 'D:\\q.gguf', tag: 'qwen3.5:9b' } },
    }),
    backendService: createBackendService(),
  });

  const state = await service.getState();
  assert.equal(state.selectedLocalEngineType, 'ollama');
  assert.equal(state.localChatReady, true);
});

// NInfer serves its own pinned artifacts (not perModel entries, which only name
// ollama and llama-server): a pin the preferred model names, present on disk.
const NINFER_PIN = { id: 'qwen3.8-27b-nvfp4', model_id: 'qwen3.8-27b-nvfp4' };

function createNinferBackendService(present = true) {
  return {
    ...createBackendService({ currentEngineType: 'openai-compatible' }),
    ninferRuntime: {
      artifacts: {
        artifacts: [NINFER_PIN],
        async resolveArtifactPath(id) { return present && id === NINFER_PIN.id ? { ok: true, path: 'D:/models/qwen.ninfer' } : { ok: false }; },
      },
    },
  };
}

test('a pinned NInfer model present on this PC counts as installed and is not reported missing', async () => {
  const service = new OfflineIntelligenceService({
    configService: createConfigService({ mode: 'disabled', preferredLocalModel: NINFER_PIN.model_id }),
    backendService: createNinferBackendService(),
  });

  const state = await service.getState();
  assert.equal(state.selectedLocalModelInstalled, true);
  assert.equal(state.selectedManagedEngine, 'ninfer');
  assert.doesNotMatch(`${state.unavailableReason} ${state.summary}`, /not installed/);
});

test('force local inference is ready with a NInfer model, which takes pictures unless that is turned off', async () => {
  for (const vision of [true, false]) {
    const state = await new OfflineIntelligenceService({
      configService: createConfigService({ mode: 'local_only', preferredLocalModel: NINFER_PIN.model_id }),
      backendService: { ...createNinferBackendService(), configService: { getLocalEngines: () => ({ ninfer: { vision } }) } },
    }).getState();
    assert.equal(state.localChatReady, true);
    assert.equal(state.selectedManagedEngine, 'ninfer');
    assert.equal(state.localVisionReady, vision);
  }
});

test('a NInfer pin whose file is missing is not installed', async () => {
  const service = new OfflineIntelligenceService({
    configService: createConfigService({ mode: 'disabled', preferredLocalModel: NINFER_PIN.model_id }),
    backendService: createNinferBackendService(false),
  });

  const state = await service.getState();
  assert.equal(state.selectedLocalModelInstalled, false);
  assert.equal(state.selectedManagedEngine, '');
  assert.equal(state.unavailableReason, `Preferred local model ${NINFER_PIN.model_id} is not installed locally.`);
});

test('the reason with no default model avoids naming a page', async () => {
  const empty = await new OfflineIntelligenceService({
    configService: createConfigService({ mode: 'local_only', preferredLocalModel: '' }),
    backendService: createBackendService(),
  }).getState();
  assert.doesNotMatch(`${empty.unavailableReason} ${empty.summary} ${empty.visionUnavailableReason}`, /Model Library/);
});

test('row 194: the default model is never a cloud model; the save refuses it with a config error', async () => {
  const patches = [];
  const service = new OfflineIntelligenceService({
    configService: { ...createConfigService({ mode: 'disabled', preferredLocalModel: 'qwen3.5:9b' }), updateOfflineIntelligence: (patch) => patches.push(patch) },
    backendService: createBackendService(),
  });
  for (const id of ['api-provider/openrouter/qwen3.8-72b', 'codex-cli/gpt-5.1-codex', 'gpt-5.1', 'gpt-oss:120b-cloud']) {
    await assert.rejects(service.updateSettings({ preferredLocalModel: id }), { code: 'CMP-CONFIG-0001' });
  }
  assert.deepEqual(patches, [], 'nothing is stored');
  await service.updateSettings({ preferredLocalModel: 'llava:7b' });
  assert.deepEqual(patches, [{ preferredLocalModel: 'llava:7b' }]);
});

test('turning Force local on stops a reply that runs on a cloud model (JB-385)', async () => {
  const stopped = [];
  let mode = 'disabled';
  const backend = { ...createBackendService(), activeStreams: new Map([['s1', {}]]), currentEngineType: 'chatgpt',
    cancelChatStream: (id) => { stopped.push(id); return true; } };
  const service = new OfflineIntelligenceService({
    configService: { ...createConfigService({ mode, preferredLocalModel: 'qwen3.5:9b' }), updateOfflineIntelligence: (patch) => { mode = patch.mode; } },
    backendService: backend,
  });
  service.getMode = () => mode;
  await service.updateSettings({ mode: 'disabled' });
  assert.deepEqual(stopped, []);
  await service.updateSettings({ mode: 'local_only' });
  assert.deepEqual(stopped, ['s1']);
});

test('row 233: OfflineIntelligenceService probes local catalog while model_loading if runtime_phase is ready', async () => {
  const backend = createBackendService();
  backend.getBackendStatus = () => ({ phase: 'model_loading', runtime_phase: 'ready', model_state: 'loading' });
  const service = new OfflineIntelligenceService({
    configService: createConfigService({ mode: 'disabled', preferredLocalModel: 'qwen3.5:9b' }),
    backendService: backend,
  });
  const state = await service.getState();
  assert.equal(state.managedSidecar.ready, true);
  assert.equal(state.localCatalog.available, true);
});

test('turning Force local on takes the web tools from running turns, denies their cards and reconfigures the sidecar once (JB-402, JB-404)', async () => {
  let mode = 'disabled';
  const seen = { denied: [], disabled: [], refreshed: [] };
  const backend = { ...createBackendService(),
    pendingToolApprovals: new Map([['a1', { toolName: 'web_search' }], ['a2', { toolName: 'run_command' }]]),
    denyToolCall: (id) => { seen.denied.push(id); return true; },
    sessionExecutionAuthority: { disableToolsInRunningTurns: (names) => seen.disabled.push([...names]) },
    refreshManagedConfig: async (reason) => { seen.refreshed.push(reason); } };
  const service = new OfflineIntelligenceService({
    configService: { ...createConfigService({ mode, preferredLocalModel: 'qwen3.5:9b' }), updateOfflineIntelligence: (patch) => { mode = patch.mode || mode; } },
    backendService: backend,
  });
  service.getMode = () => mode;
  backend.offlineIntelligenceService = service;
  await service.updateSettings({ mode: 'local_only' });
  assert.deepEqual(seen, { denied: ['a1'], disabled: [['browser', 'fetch_url', 'web_search']], refreshed: ['force_local_changed'] });
  await service.updateSettings({ preferredLocalModel: 'llava:7b' });
  assert.equal(seen.refreshed.length, 1, 'only a change of mode reconfigures');
  await service.updateSettings({ mode: 'disabled' });
  assert.equal(seen.refreshed.length, 2);
});
