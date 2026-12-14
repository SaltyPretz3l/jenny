const {
  isPlainUserAssistantMessage,
} = require('./message-normalization');
const { APPLICATION_TURN_WAKE, isUnattendedApplicationTurn } = require('./application-turns');
const {
  normalizeManagedReasoningEffortForModel,
  normalizeReasoningEffort,
} = require('../../shared/reasoning-effort-profiles');
const {
  ensureArray,
} = require('../value-utils');

const { ALWAYS_ON_TOOL_NAMES, LEGACY_TOGGLE_TO_SURFACE, resolveRequestToolPreferences, defaultOffFamilySwitches } = require('../tools/tool-surface-families');

const LOCAL_AUTH_ACCOUNTS_KEY = 'local_auth_accounts_json';
const MANAGED_REASONING_EFFORT_SUPPORTED_ENGINES = new Set(['vllm', 'openai-compatible', 'codex-cli', 'chatgpt', 'api-provider']);
const KNOWN_OLLAMA_THINKING_MODEL_PREFIXES = [
  'qwen3.5',
  'qwen3.6',
  'qwen36',
  'qwen3.8',
  'qwen38',
  'qwen-3.8',
];
const KNOWN_VLLM_PREFIXES = [
  'qwen/',
  'meta-llama/',
  'mistralai/',
  'deepseek-ai/',
  'google/',
  'microsoft/',
  'tiiuae/',
  'internlm/',
  'internvl/',
  'openbmb/',
];
const KNOWN_VLLM_VISION_PREFIXES = [
  'qwen2-vl',
  'qwen2.5-vl',
  'llava',
  'pixtral',
  'internvl',
  'phi-3-vision',
  'minicpm-v',
];
function isLikelyVllmModel(model) {
  const token = String(model || '').trim().toLowerCase();
  if (!token) {
    return false;
  }
  // Protocol URLs and Windows-style drive letters are local file / URL
  // inputs, never HF-namespaced model IDs.  Keep them out of the vllm
  // bucket — GGUF paths belong to the user's openai-compatible server.
  if (token.includes('://') || /^[a-z]:[\\/]/.test(token)) {
    return false;
  }
  // Unix absolute paths and explicit .gguf tokens are similarly not
  // HF IDs — steer them away from vllm auto-inference.
  if (token.startsWith('/') || token.endsWith('.gguf')) {
    return false;
  }
  if (KNOWN_VLLM_PREFIXES.some((prefix) => token.startsWith(prefix))) {
    return true;
  }
  const tail = token.includes('/') ? token.split('/').pop() : token;
  if (KNOWN_VLLM_VISION_PREFIXES.some((prefix) => tail.startsWith(prefix))) {
    return token.includes('/');
  }
  return false;
}

// Row 194: the default for new chats is always a model on this PC. Throws for a cloud id, and (row 201 C1, OD-1)
// for a team model: a teammate's GPU is a third source class, never "On this PC". The save has no service, so
// the bare team prefix counts (fail closed); resolveDefaultChatModel ignores a saved one, flag aware.
function assertLocalDefaultModel(patch) {
  const requested = patch && (patch.preferredLocalModel ?? patch.preferred_local_model);
  if (typeof requested !== 'string') return;
  const invalid = require('./error-codes').CONFIG_ERROR_CODES.INVALID;
  if (require('./team-engine-models').isTeamModelId(requested.trim())) {
    throw Object.assign(new Error('The default model must be a model on this PC, not a team model.'), { code: invalid, reason: 'team_model_not_local' });
  }
  if (!require('../model-size-class').CLOUD_ENGINE_TYPES.has(inferEngineTypeFromModel(requested))) return;
  throw Object.assign(new Error('The default model must be a model on this PC.'), { code: invalid });
}

function inferEngineTypeFromModel(model) {
  const token = String(model || '').trim().toLowerCase();
  if (!token) {
    return 'ollama';
  }
  if (token.startsWith('codex-cli/')) {
    return 'codex-cli';
  }
  if (token.startsWith('api-provider/')) {
    return 'api-provider';
  }
  // Recognize Astra exactly; unknown future GPT families keep the local default.
  // The existing GPT-5 rule deliberately excludes gpt-oss and namespaced IDs.
  if (token === 'gpt-6-astra' || /^gpt-5([.:-]|$)/.test(token)) {
    return 'chatgpt';
  }
  if (token.startsWith('mock')) {
    return 'mock';
  }
  if (token.startsWith('replay')) {
    return 'replay';
  }
  if (isLikelyVllmModel(token)) {
    return 'vllm';
  }
  // GGUF filenames and absolute paths only resolve through a user-run
  // llama-server (the Slice B openai-compatible runtime) — Ollama uses
  // `model:tag` names and vLLM serves HF format, so a `.gguf` token
  // unambiguously targets the openai-compatible engine.
  if (token.endsWith('.gguf') || token.startsWith('/') || /^[a-z]:[\\/]/.test(token)) {
    return 'openai-compatible';
  }
  // Everything else stays conservative and falls through to ollama,
  // the safe local-runtime default.
  return 'ollama';
}

// Verdicts inferEngineTypeFromModel reaches from an UNAMBIGUOUS id anchor (the
// Astra id and 'codex-cli/', '^gpt-5', 'mock', 'replay' prefixes) rather than its
// conservative ollama fallback. Only these may override an explicit user pin.
const ID_ANCHORED_ENGINE_TYPES = Object.freeze(
  new Set(['codex-cli', 'chatgpt', 'api-provider', 'mock', 'replay'])
);
// Pins naming a LOCAL runtime the model string cannot reliably imply: e.g.
// 'NousResearch/Hermes-3-Llama-3.1-8B' misses isLikelyVllmModel's prefix list
// and falls through to 'ollama', discarding an explicit vLLM pin.
const LOCAL_RUNTIME_ENGINE_PINS = Object.freeze(new Set(['vllm', 'openai-compatible']));

// Resolve the engine a load request should target: the user's pin wins for
// local runtimes unless the model id itself names a different engine outright.
function resolveRequestedEngineType(pin, modelId) {
  const inferred = inferEngineTypeFromModel(modelId);
  const normalizedPin = String(pin || '').trim().toLowerCase();
  if (!LOCAL_RUNTIME_ENGINE_PINS.has(normalizedPin)) {
    return inferred;
  }
  return ID_ANCHORED_ENGINE_TYPES.has(inferred) ? inferred : normalizedPin;
}

function normalizeModelCapabilities(capabilities) {
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    return {};
  }
  const normalized = {};
  for (const [key, value] of Object.entries(capabilities)) {
    const normalizedKey = String(key || '').trim();
    if (!normalizedKey) {
      continue;
    }
    normalized[normalizedKey] = value === true;
  }
  return normalized;
}

function normalizeLocalRuntimeCapabilityEntry(entry, fallbackAvailable = false, fallbackSource = 'unsupported') {
  const normalizedAvailableFallbackSource = String(fallbackSource || '').trim().toLowerCase()
    || 'runtime';
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return {
      available: fallbackAvailable === true,
      source: fallbackAvailable === true
        ? normalizedAvailableFallbackSource
        : 'unsupported',
    };
  }
  const available = entry.available === true;
  return {
    available,
    source: String(entry.source || '').trim().toLowerCase()
      || (available ? normalizedAvailableFallbackSource : 'unsupported'),
  };
}

function getLocalRuntimeCapability(localRuntime, capabilityName) {
  const capabilities =
    localRuntime
    && typeof localRuntime === 'object'
    && !Array.isArray(localRuntime)
    && localRuntime.capabilities
    && typeof localRuntime.capabilities === 'object'
    && !Array.isArray(localRuntime.capabilities)
      ? localRuntime.capabilities
      : {};
  return normalizeLocalRuntimeCapabilityEntry(capabilities[capabilityName]);
}

function getLocalRuntimeReasoningSupport(localRuntime) {
  const reasoning =
    localRuntime
    && typeof localRuntime === 'object'
    && !Array.isArray(localRuntime)
    && localRuntime.reasoning
    && typeof localRuntime.reasoning === 'object'
    && !Array.isArray(localRuntime.reasoning)
      ? localRuntime.reasoning
      : null;
  const support = String(reasoning?.support || '').trim().toLowerCase();
  return support === 'supported' || support === 'unsupported' ? support : '';
}

function isKnownThinkingCapableModel(model) {
  const normalized = String(model || '').trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  if (normalized.includes('thinking')) {
    return true;
  }
  const tail = normalized.includes('/') ? normalized.split('/').pop() : normalized;
  return KNOWN_OLLAMA_THINKING_MODEL_PREFIXES.some(
    (prefix) => normalized.startsWith(prefix) || tail.startsWith(prefix),
  );
}

function getManagedReasoningEffortSupport(engineType, providerCapabilities = null, options = {}) {
  const normalizedEngine = String(engineType || '').trim().toLowerCase() || 'mock';
  const localRuntime =
    options.localRuntime
    && typeof options.localRuntime === 'object'
    && !Array.isArray(options.localRuntime)
      ? options.localRuntime
      : null;
  const localRuntimeSupport = getLocalRuntimeReasoningSupport(localRuntime);
  if (localRuntimeSupport) {
    return localRuntimeSupport;
  }
  const activeModelCapabilities = normalizeModelCapabilities(options.activeModelCapabilities);
  const modelId = String(options.modelId || '').trim();
  if (normalizedEngine === 'ollama') {
    if (getLocalRuntimeCapability(localRuntime, 'thinking').available === true) {
      return 'supported';
    }
    if (activeModelCapabilities.thinking === true) {
      return 'supported';
    }
    if (modelId && isKnownThinkingCapableModel(modelId)) {
      return 'supported';
    }
    if (Object.keys(activeModelCapabilities).length) {
      return 'unsupported';
    }
  }
  const capability =
    providerCapabilities
    && typeof providerCapabilities === 'object'
    && !Array.isArray(providerCapabilities)
      ? providerCapabilities[normalizedEngine]
      : null;
  const declaredSupport = String(capability?.reasoning_effort_support || '').trim().toLowerCase();
  if (declaredSupport === 'supported' || declaredSupport === 'unsupported') {
    return declaredSupport;
  }
  return MANAGED_REASONING_EFFORT_SUPPORTED_ENGINES.has(normalizedEngine)
    ? 'supported'
    : 'unsupported';
}

function normalizeManagedReasoningEffort(reasoningEffort, engineType, providerCapabilities = null, options = {}) {
  const normalizedEffort = normalizeReasoningEffort(reasoningEffort);
  if (normalizedEffort === 'default') {
    return 'default';
  }
  if (getManagedReasoningEffortSupport(engineType, providerCapabilities, options) !== 'supported') {
    return 'default';
  }
  return normalizeManagedReasoningEffortForModel(normalizedEffort, engineType, options);
}

function createReasoningEntry(text, index, timestamp, thinkingId) {
  return {
    id: `reasoning_${Date.now()}_${index}_${Math.random().toString(16).slice(2, 8)}`,
    text: String(text || '').trim(),
    timestamp: timestamp || new Date().toISOString(),
    thinkingId: String(thinkingId || ''),
  };
}

function summarizeToolPayload(toolName, toolInput) {
  const name = String(toolName || '').trim();
  const displayName = ({
    read_file: 'Read',
    edit_file: 'Edit',
    propose_change: 'Suggest',
    glob_files: 'Glob',
    grep_search: 'Grep',
    write_file: 'Write',
    run_command: 'Bash',
    run_temp_script: 'Temp script',
    create_artifact: 'CreateArtifact',
  })[name] || name;
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const filePath = String(input.file_path || input.path || input.cwd || '').trim();
  const command = String(input.command || '').trim();
  if (command) {
    return `${displayName} ${command}`.trim();
  }
  if (filePath) {
    return `${displayName} ${filePath}`.trim();
  }
  return displayName || 'Tool';
}

function extractClientMessageId(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return '';
  }
  return String(message.client_message_id || '').trim();
}

function dedupeSessionMessages(backendMessages, shadowMessages) {
  const persistedClientMessageIds = new Set(
    ensureArray(backendMessages)
      .filter((message) => isPlainUserAssistantMessage(message))
      .map((message) => extractClientMessageId(message))
      .filter(Boolean)
  );

  const filteredShadowMessages = ensureArray(shadowMessages).filter((message) => {
    if (!isPlainUserAssistantMessage(message)) {
      return true;
    }
    const clientMessageId = extractClientMessageId(message) || String(message.id || '').trim();
    return !persistedClientMessageIds.has(clientMessageId);
  });

  return {
    persistedClientMessageIds: [...persistedClientMessageIds],
    mergedMessages: [...ensureArray(backendMessages), ...filteredShadowMessages].sort(
      (left, right) => {
        const leftValue = String(left.timestamp || '');
        const rightValue = String(right.timestamp || '');
        return leftValue.localeCompare(rightValue);
      }
    ),
  };
}

function normalizeRecallQueryFragment(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function buildRecallQuery(messages, prompt, options = {}) {
  const maxPriorMessages = Math.max(0, Number(options.maxPriorMessages || 2));
  const maxFragmentLength = Math.max(1, Number(options.maxFragmentLength || 200));
  const maxQueryLength = Math.max(1, Number(options.maxQueryLength || 600));
  const normalizedPrompt = normalizeRecallQueryFragment(prompt);
  const priorUserMessages = ensureArray(messages)
    .filter(
      (message) =>
        isPlainUserAssistantMessage(message) && String(message?.role || '').trim() === 'user'
    )
    .slice(-maxPriorMessages);
  const fragments = [];
  const seen = new Set();

  for (const candidate of priorUserMessages.map((message) => message?.content)) {
    const normalized = normalizeRecallQueryFragment(candidate);
    if (!normalized || normalized === normalizedPrompt || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    fragments.push(normalized.slice(0, maxFragmentLength));
  }

  if (normalizedPrompt) {
    fragments.push(normalizedPrompt.slice(0, maxFragmentLength));
  }

  if (!fragments.length) {
    return '';
  }

  const cappedFragments = [...fragments];
  let joined = cappedFragments.join('\n');
  let overflow = joined.length - maxQueryLength;
  let index = 0;
  while (overflow > 0 && index < cappedFragments.length) {
    const fragment = cappedFragments[index];
    if (!fragment) {
      index += 1;
      continue;
    }
    const trimBy = Math.min(overflow, fragment.length);
    cappedFragments[index] = fragment.slice(0, fragment.length - trimBy).trim();
    overflow -= trimBy;
    index += 1;
  }

  joined = cappedFragments.filter(Boolean).join('\n');
  return joined.slice(0, maxQueryLength);
}

function normalizeManagedToolPreferences(toolPreferences, { catalog } = {}) {
  if (!toolPreferences || typeof toolPreferences !== 'object' || Array.isArray(toolPreferences)) {
    return undefined;
  }
  if (['enabled_tools', 'disabled_tools', 'disabled_tool_families'].some(key => Object.hasOwn(toolPreferences, key))) {
    const normalized = {};
    for (const key of ['disabled_tools', 'disabled_tool_families']) {
      const values = Array.isArray(toolPreferences[key]) ? toolPreferences[key] : [];
      const names = [...new Set(values.filter(value => typeof value === 'string')
        .map(value => value.trim()).filter(Boolean))]
        .filter(name => key !== 'disabled_tools' || !ALWAYS_ON_TOOL_NAMES.includes(name)).sort();
      if (names.length) normalized[key] = names;
    }
    return Object.keys(normalized).length ? normalized : undefined;
  }
  if (Object.hasOwn(toolPreferences, 'families') || Object.hasOwn(toolPreferences, 'connections')) {
    return resolveRequestToolPreferences(toolPreferences, catalog);
  }
  const families = {};
  for (const [key, surface] of Object.entries(LEGACY_TOGGLE_TO_SURFACE)) {
    if (typeof toolPreferences[key] === 'boolean') families[surface] = toolPreferences[key];
  }
  return resolveRequestToolPreferences({ families }, catalog);
}

// What a turn starts from. A turn that names no preference (wake, resume, a scheduled check, a child) is
// not a chat asking for everything: a default-off family still follows that chat's own switch.
function requestToolPreferences(toolPreferences, { catalog, session, applicationTurn = '' } = {}) {
  if (toolPreferences && typeof toolPreferences === 'object' && !Array.isArray(toolPreferences)) {
    return normalizeManagedToolPreferences(toolPreferences, { catalog });
  }
  // A woken chat keeps its Browser switch so it can close a page it left open when another chat asks:
  // browser-tool.js refuses every other step of a turn nobody typed. A check or digest still gets none.
  // Row 196: a woken chat never gets the Computer switch; only a turn a person started uses the mouse.
  let chatSwitches = isUnattendedApplicationTurn(applicationTurn) && applicationTurn !== APPLICATION_TURN_WAKE
    ? null : session?.tool_category_overrides;
  if (applicationTurn === APPLICATION_TURN_WAKE && chatSwitches?.computer_use === true) {
    chatSwitches = { ...chatSwitches, computer_use: false };
  }
  return resolveRequestToolPreferences({ families: defaultOffFamilySwitches(chatSwitches) }, catalog);
}

// The tools a chat's stored per-chat switches turn off, resolved exactly as a
// request start resolves them. A missing catalog still resolves manifest tools.
function resolveSessionToolDenyList(session, catalog) {
  return normalizeManagedToolPreferences({
    families: session?.tool_category_overrides,
    connections: session?.tool_connection_overrides,
  }, { catalog })?.disabled_tools || [];
}

module.exports = {
  LOCAL_AUTH_ACCOUNTS_KEY,
  assertLocalDefaultModel,
  inferEngineTypeFromModel,
  resolveRequestedEngineType,
  normalizeModelCapabilities,
  normalizeLocalRuntimeCapabilityEntry,
  getLocalRuntimeCapability,
  getLocalRuntimeReasoningSupport,
  isKnownThinkingCapableModel,
  getManagedReasoningEffortSupport,
  normalizeManagedReasoningEffort,
  createReasoningEntry,
  summarizeToolPayload,
  extractClientMessageId,
  dedupeSessionMessages,
  normalizeRecallQueryFragment,
  buildRecallQuery,
  normalizeManagedToolPreferences,
  requestToolPreferences,
  resolveSessionToolDenyList,
};
