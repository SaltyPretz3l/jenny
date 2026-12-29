'use strict';

const net = require('node:net');
const toolManifest = require('../tools/tool-manifest.json');
const { inferEngineTypeFromModel, resolveRequestedEngineType } = require('./backend-service-utils');
const { isReservedTeamModelId, liveTeamSelection } = require('./team-engine-models');
const { forcedLocalInference } = require('./api-provider-sidecar-config');
const { isCloudModelName } = require('../model-size-class');
const { DIGEST_NO_TOOLS_MARKER: NO_TOOLS_MARKER } = require('./application-turns');
const { AI_ERROR_CODES } = require('./error-codes');

const LOCKDOWN_REMOTE_ENGINE = 'lockdown_remote_engine';
// What Force local turns off besides cloud models (owner, 2026-12-24); remote MCP servers are left out of the
// sidecar's config (mcp-discovery-service.js). Commands, Python and local MCP servers keep their usual approvals.
const FORCE_LOCAL_DENIED_TOOLS = Object.freeze(['browser', 'fetch_url', 'web_search']);
const NETWORK_NONE = 'none';
const NETWORK_POSSIBLE = 'possible';
// What the openai-compatible endpoint counts as while a team model is live: the team engine port is a
// loopback address, but what it carries leaves this PC (team-engine-models.js).
const TEAM_ENGINE_REMOTE_URL = 'team-engine://remote';

// Checked-in, fail-closed classification for every canonical manifest tool.
// Dynamic MCP and plugin tools are intentionally absent and therefore denied.
const TOOL_NETWORK_CLASSIFICATION = Object.freeze({
  read_file: NETWORK_NONE,
  operation_status: NETWORK_NONE,
  write_file: NETWORK_NONE,
  edit_file: NETWORK_NONE,
  propose_change: NETWORK_NONE,
  delete_file: NETWORK_NONE,
  move_file: NETWORK_NONE,
  glob_files: NETWORK_NONE,
  list_dir: NETWORK_NONE,
  workspace_manifest_read: NETWORK_NONE,
  grep_search: NETWORK_NONE,
  knowledge_search: NETWORK_NONE,
  knowledge_view: NETWORK_NONE,
  knowledge_exec: NETWORK_NONE,
  git_status: NETWORK_NONE,
  git_log: NETWORK_NONE,
  git_diff: NETWORK_NONE,
  git_show: NETWORK_NONE,
  workspace_change_baseline: NETWORK_NONE,
  workspace_change_delta: NETWORK_NONE,
  web_search: NETWORK_POSSIBLE,
  fetch_url: NETWORK_POSSIBLE,
  wiki_search: NETWORK_NONE,
  wiki_read: NETWORK_NONE,
  create_artifact: NETWORK_NONE,
  worktree_list: NETWORK_NONE,
  worktree_create: NETWORK_NONE,
  worktree_select: NETWORK_NONE,
  worktree_delete: NETWORK_NONE,
  automation_list: NETWORK_NONE,
  workspace_present: NETWORK_NONE,
  list_build_targets: NETWORK_NONE,
  preview_test: NETWORK_NONE,
  verify: NETWORK_POSSIBLE,
  image_generate: NETWORK_NONE,
  home: NETWORK_NONE,
  task_board: NETWORK_NONE,
  project_notes: NETWORK_NONE,
  // Local store only; the sidecar handler still refuses memory in lockdown.
  memory: NETWORK_NONE,
  conversations_recent: NETWORK_NONE,
  conversation_open: NETWORK_NONE,
  conversations_search: NETWORK_NONE,
  delegate: NETWORK_POSSIBLE,
  python_execute: NETWORK_POSSIBLE,
  dataset_inspect: NETWORK_NONE,
  dataset_query: NETWORK_NONE,
  run_command: NETWORK_POSSIBLE,
  run_temp_script: NETWORK_POSSIBLE,
  monitor: NETWORK_POSSIBLE,
  check_background_job: NETWORK_NONE,
  stop_background_job: NETWORK_NONE,
  check_monitor: NETWORK_NONE,
  recall_tool_output: NETWORK_NONE,
  todo_write: NETWORK_NONE,
  todo_read: NETWORK_NONE,
  connections_list: NETWORK_NONE,
  report_findings: NETWORK_NONE,
  lsp: NETWORK_POSSIBLE,
  debug_read: NETWORK_NONE, // row 282: what the Debug tab loaded, held in this process
  exit_plan_mode: NETWORK_NONE,
  ask_user: NETWORK_NONE,
  suggest_next_step: NETWORK_NONE,
  message_helper: NETWORK_NONE,
  propose_git_action: NETWORK_NONE,
  propose_command: NETWORK_NONE,
  propose_session: NETWORK_NONE,
  propose_helper_merge: NETWORK_NONE,
  complete_session_handoff: NETWORK_NONE,
  session_message: NETWORK_POSSIBLE,
  browser: NETWORK_POSSIBLE,
  // Row 196: a program the computer tool drives can reach the network.
  computer: NETWORK_POSSIBLE,
  // Row 197: a picture of a local window through the helper; the restart runs a build and a program like run_command.
  run_view_look: NETWORK_NONE,
  view_picture: NETWORK_NONE, // the chat's own attachment store
  run_view_restart: NETWORK_POSSIBLE,
  // Session directory (row 69): local session index, runtime store and transcript reads only.
  sessions_list: NETWORK_NONE,
  session_status: NETWORK_NONE,
  session_transcript: NETWORK_NONE,
  session_stop: NETWORK_NONE,
  session_prioritize: NETWORK_NONE, // row 136: the in-process lane order only
  // Row 88: shell config, the local appearance relay and the history store; no network.
  settings_get: NETWORK_NONE,
  settings_change: NETWORK_NONE,
  // Row 94 P1: session store, project service and the history store; no network.
  chat_organize: NETWORK_NONE,
  chat_configure: NETWORK_NONE,
  // Row 94 P2: the project store, a local folder probe and the history store; no network.
  project_create: NETWORK_NONE,
  projects_list: NETWORK_NONE,
  // Row 94 P3: moves the app's own view; no network.
  app_view: NETWORK_NONE,
  // Row 94 P4: a file in Downloads and the main-side terminal tail; no network. terminal_run types a command
  // into the user's shell, which may reach the network like run_command, so it is a command.
  session_export: NETWORK_NONE,
  terminal_read: NETWORK_NONE,
  terminal_run: NETWORK_POSSIBLE,
  // Row 85: Home reminders in shell config and the history store; no network.
  schedule_list: NETWORK_NONE,
  schedule_change: NETWORK_NONE,
  // Row 86: facts main already holds (runtime snapshot, session directory, mail, history); no network.
  away_digest: NETWORK_NONE,
  // Bundled app guide (row 69 W4b): reads config/app-guide only.
  jenny_help: NETWORK_NONE,
  jenny_status: NETWORK_NONE,
  tool_search: NETWORK_NONE,
  load_skill: NETWORK_NONE,
});

function validateClassificationTable() {
  const manifestNames = new Set(toolManifest.tools.map((tool) => String(tool.name || '')));
  const classifiedNames = Object.keys(TOOL_NETWORK_CLASSIFICATION);
  if (classifiedNames.length !== manifestNames.size
    || classifiedNames.some((name) => !manifestNames.has(name))
    || [...manifestNames].some((name) => !Object.hasOwn(TOOL_NETWORK_CLASSIFICATION, name))) {
    throw new Error('session_lockdown_tool_classification_drift');
  }
}

validateClassificationTable();

function isSessionOfflineLockdownActive(featureFlags, session) {
  return featureFlags?.session_offline_lockdown === true && session?.lockdown === true;
}

/** Whether `chat` (a session summary) is locked; a helper's chat follows the chat it works for, too. */
function isChatOrParentLocked(service, chat) {
  const parentId = chat?.helper_meta?.parent_session_id;
  return [chat, parentId ? service.sessionStore.peekSessionSummary(parentId) : null]
    .some(session => isSessionOfflineLockdownActive(service.featureFlags, session));
}

function isToolAvailableDuringSessionLockdown(toolName, active) {
  if (!active) return true;
  return TOOL_NETWORK_CLASSIFICATION[String(toolName || '').trim()] === NETWORK_NONE;
}

function applySessionLockdownToToolPreferences(toolPreferences, active) {
  if (!active) return toolPreferences;
  const source = toolPreferences && typeof toolPreferences === 'object' ? toolPreferences : {};
  // An empty allowlist means "no restriction" everywhere, so one that lockdown empties names a tool that does not exist
  // (JB-436). The marker is never denied by name: the sidecar takes the denied names off the allowlist first.
  const explicitlyEnabled = Array.isArray(source.enabled_tools) && source.enabled_tools.length ? source.enabled_tools : null;
  const allowedTools = Object.keys(TOOL_NETWORK_CLASSIFICATION)
    .filter((name) => TOOL_NETWORK_CLASSIFICATION[name] === NETWORK_NONE);
  const enabledTools = explicitlyEnabled
    ? explicitlyEnabled.filter((name) => isToolAvailableDuringSessionLockdown(name, true))
    : allowedTools;
  const deniedTools = new Set(Array.isArray(source.disabled_tools) ? source.disabled_tools : []);
  for (const [name, classification] of Object.entries(TOOL_NETWORK_CLASSIFICATION)) {
    if (classification === NETWORK_POSSIBLE) deniedTools.add(name);
  }
  for (const name of explicitlyEnabled || []) {
    if (name !== NO_TOOLS_MARKER && !isToolAvailableDuringSessionLockdown(name, true)) deniedTools.add(name);
  }
  return {
    enabled_tools: enabledTools.length ? [...new Set(enabledTools)].sort() : [NO_TOOLS_MARKER],
    disabled_tools: [...deniedTools].sort(),
    disabled_tool_families: Array.isArray(source.disabled_tool_families)
      ? [...source.disabled_tool_families] : [],
  };
}

function isLoopbackUrl(value) {
  try {
    const hostname = new URL(String(value || '')).hostname.toLowerCase();
    return hostname === 'localhost' || hostname === 'localhost.'
      || hostname === '::1' || hostname === '[::1]' || hostname === '0.0.0.0'
      || (net.isIP(hostname) === 4 && hostname.split('.')[0] === '127');
  } catch (_error) {
    return false;
  }
}

// `model` matters only to Ollama, which sends its `-cloud` models to its own hosted service.
function isLocalEngine(engineType, openAiCompatibleApiUrl = '', model = '') {
  const normalized = String(engineType || '').trim().toLowerCase();
  if (normalized === 'ollama' && isCloudModelName(model)) return false;
  if (['ollama', 'vllm', 'mock', 'replay'].includes(normalized)) return true;
  if (normalized !== 'openai-compatible') return false;
  return !String(openAiCompatibleApiUrl || '').trim() || isLoopbackUrl(openAiCompatibleApiUrl);
}

function lockdownRemoteEngineError(engineType) {
  return Object.assign(
    new Error('Offline lockdown blocks this session from using a remote engine.'),
    {
      code: LOCKDOWN_REMOTE_ENGINE,
      reason: LOCKDOWN_REMOTE_ENGINE,
      engine_type: String(engineType || '').trim().toLowerCase(),
      category: 'availability',
      status: 'runtime_error',
      terminal_subcode: LOCKDOWN_REMOTE_ENGINE,
      retryable: false,
      user_visible: true,
    }
  );
}

function assertSessionLockdownAllowsEngine({
  active,
  engineType,
  openAiCompatibleApiUrl = '',
  model = '',
} = {}) {
  if (active && !isLocalEngine(engineType, openAiCompatibleApiUrl, model)) {
    throw lockdownRemoteEngineError(engineType);
  }
}

/** Whether the model `service` has loaded runs on this PC. */
function loadedEngineIsLocal(service) {
  return isLocalEngine(service?.currentEngineType, openAiCompatibleUrlFromService(service), service?.currentModel);
}

const forceLocalBlocks = (service, engineType, model = '') => forcedLocalInference(service)
  && !isLocalEngine(engineType, openAiCompatibleUrlFromService(service, model), model);

const forceLocalError = (message) => Object.assign(new Error(message), {
  code: 'force_local_inference', error_code: AI_ERROR_CODES.ENGINE_CONNECTION, category: 'setup', retryable: false,
});

/** Force local, for a route already picked: a queued, paused or background request keeps the one it was given. */
function assertForceLocalAllows(service, { engineType, model = '' }) {
  if (!forceLocalBlocks(service, engineType, model)) return;
  throw forceLocalError('Force local inference is on, so only a model on this PC can be used.');
}

/** Whether Force local runs `model` on a server Jenny starts herself (llama-server, NInfer, Strata). */
const forcedOntoOwnServer = (service, engineType, model) => forcedLocalInference(service)
  && String(engineType || '').trim().toLowerCase() === 'openai-compatible'
  && Boolean(require('./ninfer-load-path').managedServerKindForModel(service, model, { routing: true }));

/** The same for `model`, or the one the sidecar has or is getting: a saved address is then not its endpoint, up or down. */
const savedUrlIsBarred = (service, model = '') => forcedOntoOwnServer(service, 'openai-compatible',
  model || service._managedPendingModel || service.currentModel || service.defaultModel);

/**
 * Force local, for a turn whose model may not be served yet. For a model of Jenny's own servers the endpoint in use
 * is still the one the load or restart replaces, so assertForceLocalServes judges it once that is done.
 */
function assertForceLocalAdmits(service, { engineType, model = '' }) {
  if (!forcedOntoOwnServer(service, engineType, model)) assertForceLocalAllows(service, { engineType, model });
}

/**
 * Force local, before a prompt goes to a model of Jenny's own servers: the address the sidecar holds
 * (initializeManagedSidecar) must be that server, running. Another address on this PC is not enough, because what
 * listens there may pass the prompt on.
 */
function assertForceLocalServes(service, { engineType, model = '' }) {
  if (!forcedOntoOwnServer(service, engineType, model)) return;
  const owner = require('./managed-server-owner').resolveManagedServerOwner(service, service._managedApiUrl);
  if (owner && owner.kind !== 'team-engine' && owner.status.state === 'ready') return;
  throw forceLocalError("Force local inference is on, and Jenny's own model server is not running this model.");
}

/** The same check for a turn: a sidecar that still holds an older address is given the running server's first. */
async function ensureForceLocalServes(service, route) {
  try {
    assertForceLocalServes(service, route);
  } catch (error) {
    if (!require('./managed-server-owner').ownServerOrigin(service)) throw error;
    await Promise.resolve(service.refreshManagedConfig?.('force_local_changed')).catch(() => null); // logs its own failure
    assertForceLocalServes(service, route);
  }
}

/** Whether an MCP server is a program on this PC. One reached by an address counts as elsewhere, a local address too (JB-404). */
const mcpServerRunsHere = (server) => (String(server?.transport || '').trim().toLowerCase() || 'stdio') === 'stdio';

const forceLocalRefusesMcpServer = (service, server) => Boolean(service) && !mcpServerRunsHere(server) && forcedLocalInference(service);

/** The MCP tools of these that Force local refuses: all but those only programs on this PC can own, so on a doubt too (JB-503). */
function remoteMcpToolNames(service, names) {
  const mcpNames = names.filter((name) => name.startsWith('mcp__'));
  if (!mcpNames.length) return [];
  let servers = [];
  try { servers = service.mcpDiscoveryService.toolServers(); } catch (_error) { /* nothing says which run here */ }
  const { mcpToolPrefix } = require('../mcp-config-store');
  const owners = servers.map((server) => ({ prefix: mcpToolPrefix(server.name), here: mcpServerRunsHere(server) }));
  return mcpNames.filter((name) => {
    const own = owners.filter(({ prefix }) => name.startsWith(prefix));
    return !own.length || own.some(({ here }) => !here);
  });
}

/** The tools no turn may call while Force local is on. */
const forceLocalDeniedTools = (service) => (forcedLocalInference(service)
  ? [...FORCE_LOCAL_DENIED_TOOLS, ...remoteMcpToolNames(service, Object.keys(service.currentStatus?.tools_status || {}))] : []);

// Per-send reads use the config service's narrow getters instead of cloning the
// whole config; a duck-typed config service that only has getState still works.
function readConfigValue(service, getter, ...keys) {
  const config = service?.configService;
  if (typeof config?.[getter] === 'function') return config[getter]();
  const state = config?.getState?.() || {};
  return keys.map((key) => state[key]).find((value) => value !== undefined);
}

// The OpenAI-compatible endpoint the sidecar really talks to, in the same order as
// resolveOpenAICompatibleApiUrl (managed-sidecar-config-model.js): a hosted server's endpoint, a team
// model, a server of Jenny's own that takes the endpoint (ownServerOrigin), then the saved URL.
function openAiCompatibleUrlFromService(service, model = '') {
  const hosted = require('./managed-sidecar-config-readers').getHostedModelEndpoint(service);
  if (hosted?.engine === 'openai-compatible' && hosted.apiUrl) return String(hosted.apiUrl).trim();
  if (liveTeamSelection(service)) return TEAM_ENGINE_REMOTE_URL;
  const managedOrigin = require('./managed-server-owner').ownServerOrigin(service);
  if (managedOrigin) return managedOrigin;
  if (savedUrlIsBarred(service, model)) return '';
  const engines = readConfigValue(service, 'getLocalEngines', 'localEngines', 'local_engines') || {};
  const settings = engines.openaiCompatible || engines.openai_compatible || {};
  return String(settings.apiUrl || settings.api_url || '').trim();
}

function resolveSessionLockdownRequest(service, session, { requestedEngine, requestedModel }, toolPreferences) {
  const active = isSessionOfflineLockdownActive(service?.featureFlags, session);
  const pinned = String(requestedEngine || '').trim().toLowerCase();
  const model = String(requestedModel || '').trim();
  // Every engine the loader could pick for this turn: the running one, the
  // catalog's provenance hint for the model, the configured engine pin, and the
  // id-inferred fallback (backend-model-load.js normalizeModelLoadRequest /
  // loadModel). Admission is conservative; assertResolvedEngine() re-checks the
  // engine the resolver actually switched to before anything is dispatched.
  const candidates = (pinned
    ? [pinned]
    : [
      String(service?.currentEngineType || '').trim().toLowerCase(),
      model ? String(service?._modelEngineHints?.get?.(model) || '').trim().toLowerCase() : '',
      model ? resolveRequestedEngineType(readConfigValue(service, 'getPreferredEngineType', 'preferredEngineType'), model) : '',
      model ? inferEngineTypeFromModel(model) : '',
    ]).filter(Boolean);
  // A team model is remote whatever engine it names; with Team on, fail closed on any `team/...` id, well formed or not
  // (with Team off the prefix is reserved by nothing: E71).
  if (active && isReservedTeamModelId(service, model)) throw lockdownRemoteEngineError('openai-compatible');
  // Force local puts a model of Jenny's own servers on that server, never on the address in use now.
  const urlFor = (engineType, id) => (forcedOntoOwnServer(service, engineType, id) ? '' : openAiCompatibleUrlFromService(service, id));
  const openAiCompatibleApiUrl = urlFor(pinned, model);
  for (const engineType of candidates.length ? candidates : ['']) {
    assertSessionLockdownAllowsEngine({ active, engineType, openAiCompatibleApiUrl, model });
  }
  // An unpinned turn is judged once its model is resolved: the model loaded now may be the cloud one it is leaving.
  if (pinned) assertForceLocalAdmits(service, { engineType: pinned, model });
  return {
    active,
    toolPreferences: applySessionLockdownToToolPreferences(toolPreferences, active),
    assertResolvedEngine: () => {
      const loaded = { engineType: String(service?.currentEngineType || '').trim().toLowerCase(), model: service?.currentModel };
      // Lockdown may have gone on while the model was being chosen or loaded (JB-435).
      const lockedNow = active || isSessionOfflineLockdownActive(service?.featureFlags, service?.sessionStore?.getSessionSummary?.(session?.id));
      assertSessionLockdownAllowsEngine({ active: lockedNow, ...loaded, openAiCompatibleApiUrl: urlFor(loaded.engineType, loaded.model) });
      assertForceLocalAdmits(service, loaded); // its server may be down: ensureForceLocalServes judges it once it is brought back
    },
  };
}

module.exports = {
  LOCKDOWN_REMOTE_ENGINE,
  NETWORK_NONE,
  NETWORK_POSSIBLE,
  TOOL_NETWORK_CLASSIFICATION,
  applySessionLockdownToToolPreferences,
  assertForceLocalAdmits,
  assertForceLocalAllows,
  assertForceLocalServes,
  ensureForceLocalServes,
  forceLocalBlocks,
  assertSessionLockdownAllowsEngine,
  forceLocalDeniedTools,
  forceLocalRefusesMcpServer,
  isChatOrParentLocked,
  isLocalEngine,
  isSessionOfflineLockdownActive,
  isToolAvailableDuringSessionLockdown,
  loadedEngineIsLocal,
  mcpServerRunsHere,
  openAiCompatibleUrlFromService,
  savedUrlIsBarred,
  remoteMcpToolNames,
  resolveSessionLockdownRequest,
};
