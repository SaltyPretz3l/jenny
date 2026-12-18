const path = require('path');
const { normalizeString } = require('./backend/path-utils');
const { canonicalizeModelToken } = require('./backend/llama-server-acceleration');
const { normalizeStrataBlock } = require('./strata-settings');
const { checkExtraArgs } = require('./llama-server-extra-args');
const { isLocalAbsolutePath } = require('./shared/local-absolute-path');

const DEFAULT_OFFLINE_INTELLIGENCE = Object.freeze({
  mode: 'disabled',
  preferredLocalModel: '',
});
const DEFAULT_LOCAL_ENGINES = Object.freeze({
  startupModelLoad: true,
  vllm: Object.freeze({
    port: 8000,
    maxModelLen: 131072,
    reasoningParser: 'qwen3',
    toolCallParser: 'qwen3_coder',
    enableAutoToolChoice: true,
    extraArgs: Object.freeze([]),
  }),
  // OpenAI-compatible entry applies to an unmanaged user-run server
  // (e.g. llama-server serving a GGUF quant).  Port defaults match the
  // llama-server convention; apiUrl overrides port when both present.
  openaiCompatible: Object.freeze({
    port: 8033,
    apiUrl: '',
    acceleration: Object.freeze({ mode: 'off', draftNMax: 0 }),
    managed: Object.freeze({
      enabled: false,
      profileId: '',
      lastUsedTag: '',
      lastPickDir: '',
      libraryRoots: Object.freeze([]),
      runtimeRoots: Object.freeze([]),
      perModel: Object.freeze({}),
    }),
  }),
  // The semantic catalog's bring-your-own embedding model, served by its own
  // managed llama-server (services/main/embedding-server-manager.js). Inert
  // while modelPath is empty; profileId '' means auto-detect, dims 0 native.
  embedding: Object.freeze({
    enabled: true,
    modelPath: '',
    profileId: '',
    device: 'cpu',
    dims: 0,
  }),
  // The managed NInfer runtime (row 54): lastUsedArtifactId is the boot
  // autostart / chat preflight target and is mutually exclusive with
  // openaiCompatible.managed.lastUsedTag (one managed server owns the GPU).
  // The watchdog is opt-in; its thresholds are the user's (a card limited
  // below 450 W wants a lower trip point).
  ninfer: Object.freeze({
    lastUsedArtifactId: '',
    suggestionDismissed: false,
    contextSize: 153600,
    mtp: true,
    vision: true,
    watchdog: Object.freeze({ enabled: false, maxWatts: 460, maxTempC: 83 }),
  }),
  // The managed Strata runtime (row 200): launch settings the owner picks in
  // the Tune drawer, the boot target (lastUsed), windows the engine reported at
  // unmeasured pairings, and the opt-in watchdog (strata-settings.js).
  strata: Object.freeze(normalizeStrataBlock({})),
});
const NINFER_ARTIFACT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const NINFER_CONTEXT_SIZES = Object.freeze([16384, 32768, 65536, 131072, 153600, 196608, 262144]);
const DEFAULT_CODEX_CLI = Object.freeze({
  enabled: false,
  commandPath: '',
  models: Object.freeze([]),
  requestTimeoutSeconds: 300,
});

function normalizeOfflineMode(value) {
  return normalizeString(value).toLowerCase() === 'local_only'
    ? 'local_only'
    : 'disabled';
}

function normalizeOfflineIntelligence(value = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const preferredLocalModel = source.preferredLocalModel ?? source.preferred_local_model;
  return {
    mode: normalizeOfflineMode(source.mode),
    preferredLocalModel: typeof preferredLocalModel === 'string'
      ? normalizeString(preferredLocalModel)
      : '',
  };
}

function normalizeVllmLaunchArgs(value = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const defaults = DEFAULT_LOCAL_ENGINES.vllm;
  const portRaw = Number(source.port ?? defaults.port);
  const port = Number.isFinite(portRaw) && portRaw > 0 && portRaw <= 65535
    ? Math.trunc(portRaw)
    : defaults.port;
  const maxModelLenRaw = Number(source.maxModelLen ?? source.max_model_len ?? defaults.maxModelLen);
  const maxModelLen = Number.isFinite(maxModelLenRaw) && maxModelLenRaw > 0
    ? Math.trunc(maxModelLenRaw)
    : defaults.maxModelLen;
  const reasoningParserRaw = normalizeString(
    source.reasoningParser ?? source.reasoning_parser ?? defaults.reasoningParser
  );
  const reasoningParser = /^[A-Za-z0-9_.-]*$/.test(reasoningParserRaw)
    ? reasoningParserRaw
    : defaults.reasoningParser;
  const toolCallParserRaw = normalizeString(
    source.toolCallParser ?? source.tool_call_parser ?? defaults.toolCallParser
  );
  const toolCallParser = /^[A-Za-z0-9_.-]*$/.test(toolCallParserRaw)
    ? toolCallParserRaw
    : defaults.toolCallParser;
  const enableAutoToolChoice = source.enableAutoToolChoice === undefined
    && source.enable_auto_tool_choice === undefined
    ? defaults.enableAutoToolChoice
    : (source.enableAutoToolChoice === true || source.enable_auto_tool_choice === true);
  const rawExtra = Array.isArray(source.extraArgs)
    ? source.extraArgs
    : (Array.isArray(source.extra_args) ? source.extra_args : []);
  const extraArgs = rawExtra
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry) => entry && !/[\r\n\0]/.test(entry));
  return {
    port,
    maxModelLen,
    reasoningParser,
    toolCallParser,
    enableAutoToolChoice,
    extraArgs,
  };
}

function normalizeAcceleration(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const mode = ['off', 'mtp', 'ngram'].includes(source.mode) ? source.mode : 'off';
  const draftNMaxRaw = Number(source.draftNMax ?? source.draft_n_max);
  const draftNMax = Number.isInteger(draftNMaxRaw) && draftNMaxRaw >= 1 && draftNMaxRaw <= 6
    ? draftNMaxRaw
    : 0;
  return { mode, draftNMax };
}

// perModel key: the family token with the size/quant tag preserved
// ('gemma4:12b' -> 'gemma4-12b'). canonicalizeModelToken alone folds every
// size of a family into one entry, so every reader and writer of perModel /
// lastUsedTag goes through this helper.
function managedModelKey(tag) {
  return canonicalizeModelToken(String(tag || '').replace(/:/g, '-'));
}

// A folder list (GGUF library folders, runtime folders): local absolute
// paths up to 512 characters, deduped case-insensitively, order kept, capped.
// Existence is not checked here.
function normalizeFolderList(value, cap) {
  const folders = [];
  const seen = new Set();
  for (const item of Array.isArray(value) ? value : []) {
    const folder = typeof item === 'string' ? normalizeString(item) : '';
    const key = folder.toLowerCase();
    if (!isLocalAbsolutePath(folder) || folder.length > 512 || seen.has(key)) {
      continue;
    }
    seen.add(key);
    folders.push(folder);
    if (folders.length >= cap) {
      break;
    }
  }
  return folders;
}

function normalizeManagedLlamaServer(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const profileIdRaw = typeof source.profileId === 'string'
    ? normalizeString(source.profileId).toLowerCase()
    : '';
  const profileId = /^[a-z0-9._-]{0,64}$/.test(profileIdRaw) ? profileIdRaw : '';
  const lastUsedTagRaw = typeof source.lastUsedTag === 'string'
    ? managedModelKey(normalizeString(source.lastUsedTag))
    : '';
  const lastUsedTag = /^[a-z0-9-]{0,128}$/.test(lastUsedTagRaw) ? lastUsedTagRaw : '';
  const lastPickDirRaw = typeof source.lastPickDir === 'string'
    ? normalizeString(source.lastPickDir)
    : '';
  const lastPickDir = isLocalAbsolutePath(lastPickDirRaw) && lastPickDirRaw.length <= 512
    ? lastPickDirRaw
    : '';
  const libraryRoots = normalizeFolderList(source.libraryRoots, 16);
  // Row 142: folders main may run llama-server builds from. Only a main dialog
  // adds one (llama-server-runtime.js reconcileRuntimeRoots).
  const runtimeRoots = normalizeFolderList(source.runtimeRoots, 8);
  const rawPerModel = source.perModel
    && typeof source.perModel === 'object'
    && !Array.isArray(source.perModel)
    ? source.perModel
    : {};
  const perModel = {};
  for (const rawKey of Object.keys(rawPerModel).sort()) {
    const token = managedModelKey(rawKey);
    if (!token || !/^[a-z0-9-]{1,128}$/.test(token)) {
      continue;
    }
    if (!(token in perModel) && Object.keys(perModel).length >= 64) {
      continue;
    }
    const entry = rawPerModel[rawKey]
      && typeof rawPerModel[rawKey] === 'object'
      && !Array.isArray(rawPerModel[rawKey])
      ? rawPerModel[rawKey]
      : {};
    const modelPathRaw = typeof entry.modelPath === 'string'
      ? normalizeString(entry.modelPath)
      : '';
    const modelPath = isManagedModelPath(modelPathRaw) ? modelPathRaw : '';
    const mtp = entry.mtp && typeof entry.mtp === 'object' && !Array.isArray(entry.mtp)
      ? entry.mtp
      : {};
    const draftNMaxRaw = Number(mtp.draftNMax);
    // The display tag the key was derived from ('gemma4:12b'): the boot
    // autostart and the chat preflight alias the server with it, so every
    // launch path serves the same model id.
    const tagRaw = typeof entry.tag === 'string' ? normalizeString(entry.tag) : '';
    const tag = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(tagRaw) && managedModelKey(tagRaw) === token
      ? tagRaw
      : '';
    const runtimePath = typeof entry.runtimePath === 'string' ? normalizeString(entry.runtimePath) : '';
    const runtimeBuild = Number(entry.runtimeBuild);
    perModel[token] = {
      engine: ['ollama', 'llama-server'].includes(entry.engine) ? entry.engine : 'ollama',
      modelPath,
      tag,
      mtp: {
        mode: ['off', 'mtp'].includes(mtp.mode) ? mtp.mode : 'off',
        draftNMax: Number.isInteger(draftNMaxRaw)
          && draftNMaxRaw >= 1
          && draftNMaxRaw <= 6
          ? draftNMaxRaw
          : 4,
      },
    };
    // A per-model llama-server build. Only the main process writes it (the
    // runtime reconcile); the shape check keeps a hand-edited file from naming
    // any other executable. Omitted when empty so existing entries keep their shape.
    if (isLlamaServerRuntimePath(runtimePath)) {
      perModel[token].runtimePath = runtimePath;
      if (Number.isSafeInteger(runtimeBuild) && runtimeBuild >= 1 && runtimeBuild <= MAX_RUNTIME_BUILD) {
        perModel[token].runtimeBuild = runtimeBuild;
      }
    }
    // The model's own launch options (row 205 S5b). Main's dialog gates what the
    // app writes; the same check keeps a hand-edited file inside the rule.
    if (Array.isArray(entry.extraArgs) && entry.extraArgs.length && checkExtraArgs(entry.extraArgs).ok) {
      perModel[token].extraArgs = [...entry.extraArgs];
    }
    // Concurrency & KV memory settings (omitted at defaults to keep existing
    // entry shapes unchanged): slots (1-4, default 1), kvCacheType (default q8_0),
    // skipFitCap (default false).
    const slotsRaw = Number(entry.slots);
    if (Number.isInteger(slotsRaw) && slotsRaw >= 2 && slotsRaw <= 4) {
      perModel[token].slots = slotsRaw;
    }
    const kvRaw = typeof entry.kvCacheType === 'string' ? normalizeString(entry.kvCacheType).toLowerCase() : '';
    if (kvRaw === 'f16' || kvRaw === 'q4_0') {
      perModel[token].kvCacheType = kvRaw;
    }
    if (entry.skipFitCap === true) {
      perModel[token].skipFitCap = true;
    }
  }
  return {
    enabled: source.enabled === true,
    profileId,
    // The boot autostart target must still exist and still run on llama-server:
    // removing a model from the library (perModel[key] = null) must not leave a
    // launch that fails every boot, and a model moved to Ollama in Tune must not
    // start llama-server at boot.
    lastUsedTag: Object.prototype.hasOwnProperty.call(perModel, lastUsedTag)
      && perModel[lastUsedTag].engine === 'llama-server' ? lastUsedTag : '',
    lastPickDir,
    libraryRoots,
    runtimeRoots,
    perModel,
  };
}

function normalizeOpenAICompatibleSettings(value = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const defaults = DEFAULT_LOCAL_ENGINES.openaiCompatible;
  const portRaw = Number(source.port ?? defaults.port);
  const port = Number.isFinite(portRaw) && portRaw > 0 && portRaw <= 65535
    ? Math.trunc(portRaw)
    : defaults.port;
  const apiUrlRaw = normalizeString(source.apiUrl ?? source.api_url ?? defaults.apiUrl);
  // Only accept http:// or https:// URLs.  Anything else (file paths,
  // protocol-less strings, javascript:) collapses to empty so the sidecar
  // picks up the default via port-based synthesis.
  let apiUrl = '';
  try {
    const parsed = new URL(apiUrlRaw);
    if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password) {
      apiUrl = apiUrlRaw;
    }
  } catch (_error) {
    // Invalid URLs collapse to the port-derived default.
  }
  return {
    port,
    apiUrl,
    acceleration: normalizeAcceleration(source.acceleration),
    managed: normalizeManagedLlamaServer(source.managed),
  };
}

// Total over every older config (a missing block reads back as the defaults),
// so adding it needs no CONFIG_VERSION bump.
function normalizeEmbeddingSettings(value, { platform = process.platform } = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const modelPathRaw = typeof source.modelPath === 'string' ? source.modelPath.trim() : '';
  const modelPath = modelPathRaw.length <= 1024
    && isLocalAbsolutePath(modelPathRaw, { platform })
    && /\.gguf$/i.test(modelPathRaw)
    ? modelPathRaw
    : '';
  const profileId = typeof source.profileId === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(source.profileId)
    ? source.profileId
    : '';
  const dims = Number.isInteger(source.dims) && source.dims >= 0 && source.dims <= 4096 ? source.dims : 0;
  return {
    enabled: source.enabled !== false,
    modelPath,
    profileId,
    device: source.device === 'gpu' ? 'gpu' : 'cpu',
    dims,
  };
}

// Total over older configs (a missing block reads back as the defaults), so
// no CONFIG_VERSION bump. Thresholds are bounded, never trusted raw.
function normalizeNinferSettings(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const defaults = DEFAULT_LOCAL_ENGINES.ninfer;
  const watchdogSource = source.watchdog && typeof source.watchdog === 'object' && !Array.isArray(source.watchdog)
    ? source.watchdog : {};
  const bounded = (raw, min, max, fallback) => (Number.isInteger(raw) && raw >= min && raw <= max ? raw : fallback);
  return {
    lastUsedArtifactId: typeof source.lastUsedArtifactId === 'string' && NINFER_ARTIFACT_ID.test(source.lastUsedArtifactId)
      ? source.lastUsedArtifactId : '',
    suggestionDismissed: source.suggestionDismissed === true,
    contextSize: NINFER_CONTEXT_SIZES.includes(source.contextSize) ? source.contextSize : defaults.contextSize,
    mtp: source.mtp !== false,
    vision: source.vision !== false,
    watchdog: {
      enabled: watchdogSource.enabled === true,
      maxWatts: bounded(watchdogSource.maxWatts, 100, 1000, defaults.watchdog.maxWatts),
      maxTempC: bounded(watchdogSource.maxTempC, 40, 110, defaults.watchdog.maxTempC),
    },
  };
}

function normalizeLocalEngines(value = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    startupModelLoad: source.startupModelLoad !== false,
    vllm: normalizeVllmLaunchArgs(source.vllm),
    openaiCompatible: normalizeOpenAICompatibleSettings(
      source.openaiCompatible ?? source.openai_compatible,
    ),
    embedding: normalizeEmbeddingSettings(source.embedding),
    ninfer: normalizeNinferSettings(source.ninfer),
    strata: normalizeStrataBlock(source.strata),
  };
}

// Empty means infer from the model; an explicit override keeps the selected
// engine catalog discoverable.
const VALID_PREFERRED_ENGINE_TYPES = Object.freeze([
  '',
  'ollama',
  'vllm',
  'openai-compatible',
  'codex-cli',
  'chatgpt',
  'api-provider',
  'mock',
  // Deterministic scripted engine for agentic GUI testing (dev/CI).
  'replay',
]);

function normalizePreferredEngineType(value) {
  const token = String(value || '').trim().toLowerCase();
  return VALID_PREFERRED_ENGINE_TYPES.includes(token) ? token : '';
}

// The model of the last successful ChatGPT load (B13). Shape only, the same id
// shape the authenticated catalog admits: startup sends it only while the
// current catalog still lists it, so a stale id falls back to booting unloaded.
const CHATGPT_MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
function normalizeLastChatgptModel(value) {
  const token = typeof value === 'string' ? normalizeString(value) : '';
  return CHATGPT_MODEL_ID.test(token) ? token : '';
}

// Cloud models group (plugin platform retirement, stage 2): null until the
// one-time migration from the retired ChatGPT plugin records the user's
// choice; null and true both mean the ChatGPT models are shown.
function normalizeChatgptModelsEnabled(value) {
  return typeof value === 'boolean' ? value : null;
}

function normalizeCodexCliModelId(value, { allowDefault = false } = {}) {
  if (typeof value !== 'string') {
    return '';
  }
  let token = normalizeString(value);
  if (!token) {
    return '';
  }
  if (token.toLowerCase() === 'codex-cli') {
    return '';
  }
  if (token.toLowerCase().startsWith('codex-cli/')) {
    token = token.slice('codex-cli/'.length).trim();
  }
  if (!token || (token.toLowerCase() === 'default' && !allowDefault)) {
    return '';
  }
  return token;
}

function normalizeCodexCliSettings(value = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const models = [];
  const seen = new Set();
  for (const item of Array.isArray(source.models) ? source.models : []) {
    const model = normalizeCodexCliModelId(item);
    const key = model.toLowerCase();
    if (!model || seen.has(key)) {
      continue;
    }
    seen.add(key);
    models.push(model);
  }
  const timeout = Number(
    source.requestTimeoutSeconds ?? source.request_timeout_seconds
  );
  return {
    enabled: source.enabled === true,
    commandPath: (
      typeof (source.commandPath ?? source.command_path) === 'string'
        ? normalizeString(source.commandPath ?? source.command_path).slice(0, 1000)
        : ''
    ),
    models,
    requestTimeoutSeconds: Number.isFinite(timeout) && timeout >= 30 && timeout <= 3600
      ? Math.trunc(timeout)
      : DEFAULT_CODEX_CLI.requestTimeoutSeconds,
  };
}

// A launchable managed model path: a local absolute `.gguf`, or Ollama's own
// blob copy of one (`sha256-<64 hex>`, extensionless; the sidecar sniffed its
// GGUF magic before the path ever reached the shell). The launch spec
// normalizer and the persisted-path rescan share this predicate so the three
// seams cannot drift.
const OLLAMA_BLOB_BASENAME = /^sha256-[0-9a-f]{64}$/i;
function isManagedModelPath(value, { platform = process.platform } = {}) {
  const modelPath = String(value || '');
  if (!isLocalAbsolutePath(modelPath, { platform })) return false;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  return /\.gguf$/i.test(modelPath) || OLLAMA_BLOB_BASENAME.test(pathApi.basename(modelPath));
}

// A per-model llama-server build: an absolute, already-normalized path whose
// basename is exactly the server executable. On win32 only drive paths qualify
// (no UNC, device, root-relative or drive-relative forms). Shape only, never
// existence: the normalizer and the runtime reconcile share it.
const MAX_RUNTIME_PATH_LENGTH = 1024;
const MAX_RUNTIME_BUILD = 999_999_999;
function isLlamaServerRuntimePath(value, { platform = process.platform } = {}) {
  if (typeof value !== 'string' || !value || value.length > MAX_RUNTIME_PATH_LENGTH) return false;
  // eslint-disable-next-line no-control-regex -- an executable path rejects C0 controls and DEL.
  if (/[\u0000-\u001f\u007f]/.test(value) || /[\\/]$/.test(value)) return false;
  if (platform === 'win32') {
    return /^[A-Za-z]:\\/.test(value)
      && value.indexOf(':', 2) === -1
      && path.win32.normalize(value) === value
      && path.win32.basename(value).toLowerCase() === 'llama-server.exe';
  }
  return value.startsWith('/')
    && path.posix.normalize(value) === value
    && path.posix.basename(value) === 'llama-server';
}

module.exports = {
  isLocalAbsolutePath,
  isManagedModelPath,
  isLlamaServerRuntimePath,
  MAX_RUNTIME_BUILD,
  DEFAULT_OFFLINE_INTELLIGENCE,
  DEFAULT_LOCAL_ENGINES,
  DEFAULT_CODEX_CLI,
  normalizeOfflineMode,
  normalizeOfflineIntelligence,
  normalizeVllmLaunchArgs,
  managedModelKey,
  normalizeAcceleration,
  normalizeManagedLlamaServer,
  normalizeOpenAICompatibleSettings,
  normalizeEmbeddingSettings,
  normalizeNinferSettings,
  NINFER_ARTIFACT_ID,
  NINFER_CONTEXT_SIZES,
  normalizeLocalEngines,
  normalizePreferredEngineType,
  normalizeLastChatgptModel,
  normalizeChatgptModelsEnabled,
  normalizeCodexCliModelId,
  normalizeCodexCliSettings,
};
