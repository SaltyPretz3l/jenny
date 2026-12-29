const { DEFAULT_OFFLINE_INTELLIGENCE, normalizeOfflineIntelligence } = require('./shell-config-service');
const { isBackendRuntimeReady } = require('./backend/backend-observed-status');
const { normalizeString } = require('./backend/path-utils');
const { assertLocalDefaultModel } = require('./backend/backend-service-utils');
const { managedModelKey } = require('./shell-config-engines');
const { llamaServerModelHasVision, resolveScannedLlamaServerModel } = require('./backend/llama-server-model-entries');
const { t } = require('./i18n-main');
const { releaseSecondStack } = require('./backend/second-model-stack');
const { cancelCloudReplies } = require('./backend/turn-stack-slot');
const { forceLocalDeniedTools, remoteMcpToolNames } = require('./backend/session-lockdown-gate');
const { buildModelFitEstimates } = require('./model-fit-diagnostics');

const DIAGNOSTICS_CACHE_TTL_MS = 5000;
const VISION_MODEL_PREFIXES = [
  'llava',
  'bakllava',
  'moondream',
  'minicpm-v',
  'llama3.2-vision',
  'gemma3',
  'qwen2-vl',
  'qwen2.5-vl',
  'qwen2.5vl',
  'qwen-vl',
  'phi-3-vision',
  'phi3-vision',
];

function normalizeEngineFallback(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const requestedEngine = normalizeString(value.requested_engine || value.requestedEngine).toLowerCase();
  const reason = normalizeString(value.reason);
  if (!requestedEngine || !reason) {
    return null;
  }
  return {
    requestedEngine,
    reason,
  };
}

function _toNonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Sanitize a single hardware->model recommendation from the sidecar profile.
 * Maps the sidecar's snake_case payload to the renderer's camelCase shape.
 * Returns null for entries with no usable model id / pull tag.
 */
function normalizeModelRecommendation(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return null;
  }
  const modelId = normalizeString(entry.modelId || entry.model_id);
  const pullTag = normalizeString(entry.pullTag || entry.pull_tag) || modelId;
  if (!modelId && !pullTag) {
    return null;
  }
  return {
    tier: normalizeString(entry.tier),
    modelId: modelId || pullTag,
    displayName: normalizeString(entry.displayName || entry.display_name) || (modelId || pullTag),
    params: normalizeString(entry.params),
    quant: normalizeString(entry.quant),
    vramRequiredMb: _toNonNegInt(entry.vramRequiredMb ?? entry.vram_required_mb),
    ramRequiredMb: _toNonNegInt(entry.ramRequiredMb ?? entry.ram_required_mb),
    contextLength: _toNonNegInt(entry.contextLength ?? entry.context_length),
    fits: entry.fits === true,
    fitsInVram: (entry.fitsInVram ?? entry.fits_in_vram) === true,
    fitsInAccelerator: (entry.fitsInAccelerator ?? entry.fits_in_accelerator) === true,
    fitsOnCpu: (entry.fitsOnCpu ?? entry.fits_on_cpu) === true,
    downloadSizeMb: _toNonNegInt(entry.downloadSizeMb ?? entry.download_size_mb),
    diskRequiredMb: _toNonNegInt(entry.diskRequiredMb ?? entry.disk_required_mb),
    recommended: entry.recommended === true,
    preferred: entry.preferred === true,
    reason: normalizeString(entry.reason),
    pullTag,
  };
}

function normalizeMemory(memory) {
  const source = memory && typeof memory === 'object' && !Array.isArray(memory) ? memory : {};
  return {
    totalMb: _toNonNegInt(source.totalMb ?? source.total_mb),
    availableMb: _toNonNegInt(source.availableMb ?? source.available_mb),
  };
}

function isLikelyVisionCapableLocalModel(modelId) {
  const normalized = normalizeString(modelId).toLowerCase();
  if (!normalized) {
    return false;
  }
  if (normalized.includes('vision')) {
    return true;
  }
  return VISION_MODEL_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function normalizeModelCatalogEntry(entry, fallbackEngineType = '') {
  const engineType = normalizeString(fallbackEngineType).toLowerCase();
  if (typeof entry === 'string') {
    const id = normalizeString(entry);
    return id ? { id, engineType, capabilities: {} } : null;
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return null;
  }
  const id = normalizeString(entry.id || entry.name || entry.model);
  if (!id) {
    return null;
  }
  const rawCapabilities =
    entry.capabilities && typeof entry.capabilities === 'object' && !Array.isArray(entry.capabilities)
      ? entry.capabilities
      : {};
  const normalizedCapabilities = {};
  for (const [key, value] of Object.entries(rawCapabilities)) {
    const normalizedKey = normalizeString(key);
    if (!normalizedKey) {
      continue;
    }
    normalizedCapabilities[normalizedKey] = value === true;
  }
  return {
    id,
    engineType: normalizeString(entry.engine_type || entry.engineType).toLowerCase() || engineType,
    capabilities: normalizedCapabilities,
  };
}

function findModelCatalogEntry(models, modelId) {
  const normalizedModelId = normalizeString(modelId);
  if (!normalizedModelId) {
    return null;
  }
  return (Array.isArray(models) ? models : []).find(
    (entry) => normalizeString(entry?.id) === normalizedModelId
  ) || null;
}

// A Model Library model a managed server serves here: installed and local, though the Ollama/vLLM catalog never
// lists it. `managedEngine` is what lets Force local use it: it loads through the openai-compatible engine, which can
// also be an address elsewhere (services/backend/local-engine-requests.js).
function findManagedLibraryModel(configService, modelId, backend = null) {
  const id = normalizeString(modelId);
  if (!id || !configService || typeof configService.getLocalEngines !== 'function') {
    return null;
  }
  let managed;
  try {
    managed = configService.getLocalEngines()?.openaiCompatible?.managed || null;
  } catch (_error) {
    return null;
  }
  const entry = managed?.enabled === true ? managed.perModel?.[managedModelKey(id)] : null;
  // A file in a model folder that was never loaded has no entry yet; its first load makes one.
  const modelPath = entry
    ? entry.engine === 'llama-server' && normalizeString(entry.modelPath)
    : resolveScannedLlamaServerModel(backend, id)?.modelPath;
  if (!modelPath) {
    return null;
  }
  const vision = llamaServerModelHasVision(backend, id, modelPath);
  return { id, engineType: 'openai-compatible', capabilities: { vision }, managedEngine: 'llama-server' };
}

// NInfer serves its own pinned artifacts, not perModel entries: a pin the model names, present on disk.
async function findNinferLibraryModel(backend, modelId) {
  const id = normalizeString(modelId);
  const artifacts = backend?.ninferRuntime?.artifacts;
  const pin = id && Array.isArray(artifacts?.artifacts)
    ? artifacts.artifacts.find((entry) => entry && (entry.model_id === id || entry.id === id))
    : null;
  if (!pin) {
    return null;
  }
  const resolved = await Promise.resolve().then(() => artifacts.resolveArtifactPath(pin.id)).catch(() => null);
  if (resolved?.ok !== true) return null;
  const vision = backend.configService?.getLocalEngines?.()?.ninfer?.vision !== false;
  return { id, engineType: 'openai-compatible', capabilities: { vision }, managedEngine: 'ninfer' };
}

function isVisionCapableLocalModel(entry, fallbackModelId) {
  if (entry?.capabilities?.vision === true) {
    return true;
  }
  // A managed server's model answers for itself; its name says nothing about a missing projector.
  return !entry?.managedEngine && isLikelyVisionCapableLocalModel(entry?.id || fallbackModelId);
}

function buildDisabledSummary({ localChatReady, preferredLocalModel, unavailableReason }) {
  if (localChatReady && preferredLocalModel) {
    return t('main.offlineIntelligence.localChatReady', 'Local chat is ready with {model}.', { model: preferredLocalModel });
  }
  if (preferredLocalModel) {
    return unavailableReason || t('main.offlineIntelligence.modelUnavailable', 'Selected local model {model} is unavailable right now.', { model: preferredLocalModel });
  }
  return t('main.offlineIntelligence.pickLocalModel', 'Pick a local model as the local default.');
}

function buildUnavailableReason({
  backendPhase,
  runtimeReady = undefined,
  preferredLocalModel,
  selectedLocalModelInstalled,
  catalogReason,
  ollamaFallback,
}) {
  if (runtimeReady === false || (runtimeReady === undefined && backendPhase !== 'ready')) {
    return t('main.backend.sidecarNotReady', 'Managed sidecar is not ready yet.');
  }
  if (!preferredLocalModel) {
    return t('main.offlineIntelligence.pickLocalModel', 'Pick a local model as the local default.');
  }
  if (!selectedLocalModelInstalled) {
    return catalogReason
      ? t('main.offlineIntelligence.selectInstalled', '{reason} Select an installed local model to continue.', { reason: catalogReason })
      : t('main.offlineIntelligence.notInstalled', 'Preferred local model {model} is not installed locally.', { model: preferredLocalModel });
  }
  if (ollamaFallback) {
    return ollamaFallback.reason;
  }
  return t('main.offlineIntelligence.forcedUnavailable', 'Forced local inference is unavailable right now.');
}

function buildVisionUnavailableReason({ localChatReady, preferredLocalModel, localVisionReady }) {
  if (!localChatReady) {
    return t('main.offlineIntelligence.visionNeedsReady', 'Local inference must be ready before image analysis can run locally.');
  }
  if (!preferredLocalModel) {
    return t('main.offlineIntelligence.visionPickModel', 'Pick a local model as the local default before using local vision.');
  }
  if (!localVisionReady) {
    return t('main.offlineIntelligence.visionUnsupported', 'Selected local model {model} does not appear to support vision.', { model: preferredLocalModel });
  }
  return '';
}

function cloneModelCatalogEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return null;
  }
  return {
    ...entry,
    capabilities: {
      ...(entry.capabilities && typeof entry.capabilities === 'object' && !Array.isArray(entry.capabilities)
        ? entry.capabilities
        : {}),
    },
  };
}

function cloneOfflineState(state = {}) {
  const source = state && typeof state === 'object' && !Array.isArray(state) ? state : {};
  const localCatalog = source.localCatalog && typeof source.localCatalog === 'object' && !Array.isArray(source.localCatalog)
    ? source.localCatalog
    : {};
  return {
    ...source,
    localCatalog: {
      ...localCatalog,
      models: (Array.isArray(localCatalog.models) ? localCatalog.models : [])
        .map((entry) => cloneModelCatalogEntry(entry))
        .filter(Boolean),
    },
    managedSidecar: {
      ...(source.managedSidecar && typeof source.managedSidecar === 'object' && !Array.isArray(source.managedSidecar)
        ? source.managedSidecar
        : {}),
    },
    engineFallback:
      source.engineFallback && typeof source.engineFallback === 'object' && !Array.isArray(source.engineFallback)
        ? { ...source.engineFallback }
        : null,
  };
}

// A local reply that is still running may not search the web from here on; later turns are never offered it.
function disableToolsInRunningTurns(service) {
  const denied = forceLocalDeniedTools(service);
  service?.sessionExecutionAuthority?.disableToolsInRunningTurns?.(denied);
  for (const [approvalId, pending] of service?.pendingToolApprovals || []) {
    // A card can be for a tool that has already left the tool list, so its own name is judged (JB-503).
    if (denied.includes(pending.toolName) || remoteMcpToolNames(service, [String(pending.toolName || '')]).length) service.denyToolCall(approvalId);
  }
}

// What may still be talking to the internet when Force local goes on: browser pages (JB-504) and a Test of a remote server.
function stopNetworkUse(service) {
  for (const stop of [
    () => service?.toolExecutor?.browserUse?.closeAll?.(),
    () => service?.mcpDiscoveryService?.cancelRemoteInspections?.(),
  ]) {
    try {
      Promise.resolve(stop()).catch(() => null);
    } catch (_error) { /* one that fails must not keep the rest running */ }
  }
}

class OfflineIntelligenceService {
  constructor({
    configService,
    backendService,
    modelCatalogService = null,
    modelFitObservationStore = null,
    now = () => Date.now(),
  } = {}) {
    this.configService = configService || null;
    this.backendService = backendService || null;
    this.modelCatalogService = modelCatalogService || null;
    // Wave 4 "record on first load, then self-catalog": when present, feeds
    // buildModelFitEstimates() a measured-footprint store so an
    // already-observed model gets a source:'observed' fit instead of a pure
    // estimate. Optional — null when no store is wired.
    this.modelFitObservationStore = modelFitObservationStore || null;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.lastState = this._buildDefaultState();
    this.stateRequestGeneration = 0;
    this._diagnosticsLastResult = null;
    this._diagnosticsInFlightPromise = null;
  }

  _buildDefaultState() {
    return {
      mode: DEFAULT_OFFLINE_INTELLIGENCE.mode,
      preferredLocalModel: DEFAULT_OFFLINE_INTELLIGENCE.preferredLocalModel,
      localCatalog: {
        available: false,
        reason: '',
        models: [],
      },
      managedSidecar: {
        mode: '',
        phase: 'stopped',
        ready: false,
      },
      currentEngine: '',
      currentModel: '',
      selectedLocalEngineType: '',
      engineFallback: null,
      selectedLocalModelInstalled: false,
      localChatReady: false,
      localVisionReady: false,
      selectedManagedEngine: '',
      unavailableReason: t('main.backend.sidecarNotReady', 'Managed sidecar is not ready yet.'),
      visionUnavailableReason: t('main.offlineIntelligence.visionNeedsReady', 'Local inference must be ready before image analysis can run locally.'),
      summary: t('main.offlineIntelligence.pickLocalModel', 'Pick a local model as the local default.'),
    };
  }

  _getSettings() {
    if (!this.configService || typeof this.configService.getState !== 'function') {
      return DEFAULT_OFFLINE_INTELLIGENCE;
    }
    return normalizeOfflineIntelligence(this.configService.getState()?.offlineIntelligence);
  }

  // Settings-only read for the per-turn hot path: getState() probes the model
  // catalog over a sidecar round trip, which only force-local needs.
  getMode() {
    return this._getSettings().mode;
  }

  // Settings-only: the Model Library default a "Default" chat runs on.
  getPreferredLocalModel() {
    return normalizeString(this._getSettings().preferredLocalModel);
  }

  async _probeLocalCatalog() {
    const previousModels = Array.isArray(this.lastState?.localCatalog?.models)
      ? this.lastState.localCatalog.models
      : [];
    const backend = this.backendService;
    if (!backend) {
      return {
        available: false,
        reason: t('main.offlineIntelligence.forceLocalRequiresBackend', 'Force local inference requires the managed local backend.'),
        models: previousModels,
      };
    }
    const backendStatus = backend.getBackendStatus();
    if (!isBackendRuntimeReady(backendStatus)) {
      return {
        available: false,
        reason: t('main.backend.sidecarNotReady', 'Managed sidecar is not ready yet.'),
        models: previousModels,
      };
    }
    try {
      const ollamaPayload = await backend.listModelsForEngine('ollama');
      const ollamaModels = Array.isArray(ollamaPayload?.data)
        ? ollamaPayload.data.map((entry) => normalizeModelCatalogEntry(entry, 'ollama')).filter(Boolean)
        : [];

      const shouldProbeVllm = backend.currentEngineType === 'vllm';
      const vllmPayload = shouldProbeVllm
        ? await backend.listModelsForEngine('vllm').catch(() => null)
        : null;
      const vllmModels = Array.isArray(vllmPayload?.data)
        ? vllmPayload.data.map((entry) => normalizeModelCatalogEntry(entry, 'vllm')).filter(Boolean)
        : [];

      const models = [...ollamaModels, ...vllmModels];
      const available = (ollamaPayload?.available !== false) || (vllmPayload?.available === true);
      const reasons = [
        normalizeString(ollamaPayload?.reason),
        normalizeString(vllmPayload?.reason),
      ].filter(Boolean);
      return {
        available,
        reason: reasons.join('; '),
        models,
      };
    } catch (error) {
      return {
        available: false,
        reason: normalizeString(error?.message || error) || t('main.offlineIntelligence.catalogQueryFailed', 'Could not query the local model catalog.'),
        models: previousModels,
      };
    }
  }

  // `forTurn`: a chat turn is waiting. For a model one of Jenny's own servers runs, the last catalog is used: asking
  // Ollama again takes 2 s while it is not running, and its answer does not matter.
  async getState({ forTurn = false } = {}) {
    const requestGeneration = ++this.stateRequestGeneration;
    const settings = this._getSettings();
    const backend = this.backendService;
    const backendStatus = backend && typeof backend.getBackendStatus === 'function'
      ? backend.getBackendStatus()
      : {};
    const managedSidecar = {
      mode: normalizeString(backendStatus?.mode),
      phase: normalizeString(backendStatus?.phase) || 'stopped',
      ready: Boolean(backend) && isBackendRuntimeReady(backendStatus),
    };

    let currentStatus = backend?.currentStatus || null;
    if (managedSidecar.ready && backend && typeof backend.refreshStatusSnapshot === 'function') {
      currentStatus = await backend.refreshStatusSnapshot().catch(() => currentStatus);
    }

    const last = forTurn ? this.lastState : null;
    const localCatalog = last?.selectedManagedEngine && last.preferredLocalModel === settings.preferredLocalModel
      ? last.localCatalog
      : await this._probeLocalCatalog();
    const currentEngine = normalizeString(currentStatus?.engine).toLowerCase();
    const currentModel = normalizeString(currentStatus?.model);
    const engineFallback = normalizeEngineFallback(currentStatus?.engine_fallback);
    const preferredLocalModel = settings.preferredLocalModel;
    const catalogEntry = findModelCatalogEntry(localCatalog.models, preferredLocalModel);
    const catalogEngineType = normalizeString(catalogEntry?.engineType).toLowerCase();
    const catalogInstalled = localCatalog.available === true
      && Boolean(catalogEntry)
      && (catalogEngineType === 'ollama' || catalogEngineType === 'vllm');
    // The Ollama/vLLM catalog wins; a Model Library model counts only when the catalog does not install it.
    const libraryEntry = catalogInstalled
      ? null
      : findManagedLibraryModel(this.configService, preferredLocalModel, backend)
        || await findNinferLibraryModel(backend, preferredLocalModel);
    const selectedModelEntry = libraryEntry || catalogEntry;
    const selectedLocalEngineType = libraryEntry ? libraryEntry.engineType : catalogEngineType;
    const selectedLocalModelInstalled = catalogInstalled || Boolean(libraryEntry);
    // An Ollama fallback says nothing about a model a managed server serves.
    const ollamaFallback = engineFallback && engineFallback.requestedEngine === 'ollama' && !libraryEntry
      ? engineFallback
      : null;
    const localChatReady = managedSidecar.ready
      && selectedLocalModelInstalled
      && !ollamaFallback;
    const localVisionReady = localChatReady
      && isVisionCapableLocalModel(selectedModelEntry, preferredLocalModel);
    const unavailableReason = buildUnavailableReason({
      backendPhase: managedSidecar.phase,
      runtimeReady: managedSidecar.ready,
      preferredLocalModel,
      selectedLocalModelInstalled,
      catalogReason: localCatalog.reason,
      ollamaFallback,
    });
    const visionUnavailableReason = buildVisionUnavailableReason({
      localChatReady,
      preferredLocalModel,
      localVisionReady,
    });
    const summary = settings.mode === 'local_only'
      ? (localChatReady
        ? t('main.offlineIntelligence.forcedUsing', 'Force local inference is on. Jenny will use {model} for model inference.', { model: preferredLocalModel })
        : unavailableReason)
      : buildDisabledSummary({
        localChatReady,
        preferredLocalModel,
        unavailableReason,
      });

    const state = {
      mode: settings.mode,
      preferredLocalModel,
      localCatalog,
      managedSidecar,
      currentEngine,
      currentModel,
      selectedLocalEngineType,
      selectedManagedEngine: libraryEntry?.managedEngine || '',
      engineFallback,
      selectedLocalModelInstalled,
      localChatReady,
      localVisionReady,
      unavailableReason,
      visionUnavailableReason,
      summary,
    };
    if (requestGeneration === this.stateRequestGeneration) this.lastState = state;
    return cloneOfflineState(state);
  }

  getDiagnostics(options = {}) {
    if (this._diagnosticsInFlightPromise) {
      return this._diagnosticsInFlightPromise;
    }
    const now = this.now();
    const lastResult = this._diagnosticsLastResult;
    if (options.force !== true && lastResult
        && now >= lastResult.at && now - lastResult.at < DIAGNOSTICS_CACHE_TTL_MS) {
      return Promise.resolve(lastResult.result);
    }

    const inFlightPromise = (async () => {
      try {
        const state = await this.getState();
        const backend = this.backendService;
        const catalogService = this.modelCatalogService;
        const catalog = catalogService && typeof catalogService.getCatalog === 'function'
          ? catalogService.getCatalog()
          : null;
        // Fire-and-forget, throttled refresh so opening the scan keeps the catalog fresh.
        if (catalogService && typeof catalogService.refresh === 'function') {
          Promise.resolve(catalogService.refresh()).catch(() => {});
        }
        let hardwareProfile = null;
        if (backend) {
          try {
            const { getHardwareProfile } = require('./backend/backend-runtime');
            hardwareProfile = await getHardwareProfile(backend, { modelCatalog: catalog });
          } catch (_) {
            // hardware profile unavailable — degrade gracefully
          }
        }
        const rawRecs = Array.isArray(hardwareProfile?.model_recommendations)
          ? hardwareProfile.model_recommendations
          : [];
        const modelRecommendations = rawRecs.map(normalizeModelRecommendation).filter(Boolean);
        const memory = normalizeMemory(hardwareProfile?.memory);
        const catalogMeta = catalogService && typeof catalogService.getMeta === 'function'
          ? catalogService.getMeta()
          : null;
        // localCatalog.models (from getState) is stripped down for the UI and
        // drops size/parameterSize/quantizationLevel needed here, so fetch the
        // raw Ollama list again rather than reuse it.
        const modelFitEstimates = await buildModelFitEstimates({
          backend,
          hardwareProfile,
          memory,
          modelRecommendations,
          observationStore: this.modelFitObservationStore,
          loadContextLengthFor: (modelId) => this._ollamaLoadContextLength(modelId),
        }).catch(() => []);
        const result = {
          ...state,
          hardwareProfile,
          modelRecommendations,
          memory,
          catalogMeta,
          modelFitEstimates,
        };
        this._diagnosticsLastResult = { result, at: this.now() };
        return result;
      } finally {
        if (this._diagnosticsInFlightPromise === inFlightPromise) {
          this._diagnosticsInFlightPromise = null;
        }
      }
    })();
    this._diagnosticsInFlightPromise = inFlightPromise;
    return inFlightPromise;
  }

  // The n_ctx an Ollama load gets: the per-model Settings override, else the
  // managed shell clamp (managed-sidecar-config.js sends the same pair).
  _ollamaLoadContextLength(modelId) {
    const {
      getConfiguredContextLengthOverride,
    } = require('./backend/managed-sidecar-config');
    const { DEFAULT_MANAGED_SHELL_CONTEXT_LENGTH } = require('./backend/backend-config');
    const config = this.configService;
    const tuning = typeof config?.getCompactionTuning === 'function'
      ? config.getCompactionTuning()
      : config?.getState?.()?.compactionTuning;
    return getConfiguredContextLengthOverride(tuning, modelId, 'ollama')
      ?? DEFAULT_MANAGED_SHELL_CONTEXT_LENGTH;
  }

  async updateSettings(patch = {}) {
    if (!this.configService || typeof this.configService.updateOfflineIntelligence !== 'function') return this.getState();
    assertLocalDefaultModel(patch); // row 194: a cloud id is refused, not stored
    const previousMode = this.getMode();
    this.configService.updateOfflineIntelligence(patch);
    // Row 212: with Force local on, nothing keeps a cloud model's credential loaded.
    // A reply already running on one would go on sending what its tools read (JB-385).
    if (this.getMode() === 'local_only') {
      cancelCloudReplies(this.backendService);
      releaseSecondStack(this.backendService, { reason: 'force_local' });
      stopNetworkUse(this.backendService);
      disableToolsInRunningTurns(this.backendService);
    }
    // The running sidecar holds the credential, the web tools and the remote MCP servers it was started with.
    if (this.getMode() !== previousMode) {
      require('./backend/local-subagent-engine').followForceLocal(this.backendService);
    }
    return this.getState();
  }
}

module.exports = {
  DEFAULT_OFFLINE_INTELLIGENCE,
  OfflineIntelligenceService,
  cloneOfflineState,
  isLikelyVisionCapableLocalModel,
  normalizeModelRecommendation,
  normalizeMemory,
  normalizeOfflineIntelligence,
};
