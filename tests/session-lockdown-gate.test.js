'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const manifest = require('../services/tools/tool-manifest.json');
const {
  startManagedSidecarChatStream,
} = require('../services/backend/managed-sidecar-chat');
const {
  buildManagedChatRequest,
  createManagedChatServiceStub,
} = require('./helpers/managed-sidecar-chat-lifecycle-helpers');
const {
  LOCKDOWN_REMOTE_ENGINE,
  TOOL_NETWORK_CLASSIFICATION,
  applySessionLockdownToToolPreferences,
  assertSessionLockdownAllowsEngine,
  forceLocalDeniedTools,
  isSessionOfflineLockdownActive,
  isToolAvailableDuringSessionLockdown,
  resolveSessionLockdownRequest,
} = require('../services/backend/session-lockdown-gate');
const { DIGEST_NO_TOOLS_MARKER } = require('../services/backend/application-turns');
const { setSessionPreferences } = require('../services/backend/backend-sessions');
const { SessionExecutionAuthority } = require('../services/backend/session-execution-authority');
const { fixture } = require('./helpers/session-runtime-children-fixture');

test('lockdown classification covers every manifest tool exactly once', () => {
  const manifestNames = manifest.tools.map((tool) => tool.name).sort();
  const classifiedNames = Object.keys(TOOL_NETWORK_CLASSIFICATION).sort();

  assert.equal(manifestNames.length, 96);
  // Row 288: offline Wikipedia talks only to localhost kiwix-serve, never the internet.
  assert.equal(TOOL_NETWORK_CLASSIFICATION.wiki_search, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.wiki_read, 'none');
  // Row 282: it reads what the Debug tab already loaded.
  assert.equal(TOOL_NETWORK_CLASSIFICATION.debug_read, 'none');
  // Row 257 Wave 6: it reaches only the helpers of the same chat's run.
  assert.equal(TOOL_NETWORK_CLASSIFICATION.message_helper, 'none');
  // Row 238: the dataset worker reads only the named files, with DuckDB's external access off.
  assert.equal(TOOL_NETWORK_CLASSIFICATION.dataset_inspect, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.dataset_query, 'none');
  // Row 224 B6: the target list reads project files only.
  assert.equal(TOOL_NETWORK_CLASSIFICATION.list_build_targets, 'none');
  // Row 196: a driven program can reach the network.
  assert.equal(TOOL_NETWORK_CLASSIFICATION.computer, 'possible');
  // Row 94 P4: the export and the terminal read touch no network; terminal_run types into a real shell.
  assert.equal(TOOL_NETWORK_CLASSIFICATION.session_export, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.terminal_read, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.terminal_run, 'possible');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.recall_tool_output, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.report_findings, 'none');
  assert.deepEqual(classifiedNames, manifestNames);
  assert.equal(TOOL_NETWORK_CLASSIFICATION.task_board, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.project_notes, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.memory, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.propose_git_action, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.propose_command, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.propose_session, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.propose_helper_merge, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.complete_session_handoff, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.session_message, 'possible');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.conversations_recent, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.conversation_open, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.conversations_search, 'none');
  for (const name of ['sessions_list', 'session_status', 'session_transcript', 'session_stop', 'session_prioritize', 'jenny_help',
    'settings_get', 'settings_change', 'chat_organize', 'chat_configure', 'schedule_list', 'schedule_change', 'away_digest']) assert.equal(TOOL_NETWORK_CLASSIFICATION[name], 'none');
  assert.equal(Object.values(TOOL_NETWORK_CLASSIFICATION).every(
    (classification) => classification === 'none' || classification === 'possible'
  ), true);
});

test('lockdown is fail-closed for unknown tools and shell-capable builtins', () => {
  for (const toolName of [
    'future_unclassified_tool', 'run_command', 'python_execute', 'monitor', 'lsp', 'session_message',
  ]) {
    assert.equal(isToolAvailableDuringSessionLockdown(toolName, true), false);
    assert.equal(isToolAvailableDuringSessionLockdown(toolName, false), true);
  }
});

test('lockdown tool preferences deny network-capable tools without widening composer preferences', () => {
  const locked = applySessionLockdownToToolPreferences({
    enabled_tools: ['read_file', 'web_search', 'future_unclassified_tool'],
    disabled_tools: ['write_file'],
    disabled_tool_families: ['background'],
  }, true);

  assert.deepEqual(locked.enabled_tools, ['read_file']);
  assert.equal(locked.disabled_tools.includes('web_search'), true);
  assert.equal(locked.disabled_tools.includes('fetch_url'), true);
  assert.equal(locked.disabled_tools.includes('run_command'), true);
  assert.equal(locked.disabled_tools.includes('python_execute'), true);
  assert.deepEqual(locked.disabled_tool_families, ['background']);
  assert.deepEqual(
    applySessionLockdownToToolPreferences(null, false),
    null
  );
});

test('feature rollback makes a persisted lockdown preference inert', () => {
  assert.equal(isSessionOfflineLockdownActive(
    { session_offline_lockdown: true }, { lockdown: true }
  ), true);
  assert.equal(isSessionOfflineLockdownActive(
    { session_offline_lockdown: false }, { lockdown: true }
  ), false);
  assert.equal(isSessionOfflineLockdownActive(
    { session_offline_lockdown: true }, { lockdown: 'true' }
  ), false);
});

test('remote engines refuse before dispatch while local engines remain available', () => {
  for (const engineType of ['ollama', 'vllm', 'mock', 'replay']) {
    assert.equal(assertSessionLockdownAllowsEngine({
      active: true, engineType,
    }), undefined);
  }
  assert.equal(assertSessionLockdownAllowsEngine({
    active: true,
    engineType: 'openai-compatible',
    openAiCompatibleApiUrl: 'http://127.0.0.1:8080',
  }), undefined);
  assert.equal(assertSessionLockdownAllowsEngine({
    active: true,
    engineType: 'openai-compatible',
    openAiCompatibleApiUrl: 'http://[::1]:8080',
  }), undefined);
  for (const engine of [
    { engineType: 'chatgpt' },
    { engineType: 'codex-cli' },
    { engineType: 'api-provider' },
    { engineType: 'openai-compatible', openAiCompatibleApiUrl: 'https://api.example.test/v1' },
    { engineType: 'openai-compatible', openAiCompatibleApiUrl: 'https://127.attacker.test/v1' },
  ]) {
    assert.throws(
      () => assertSessionLockdownAllowsEngine({ active: true, ...engine }),
      (error) => error?.code === LOCKDOWN_REMOTE_ENGINE
        && error?.retryable === false
        && error?.user_visible === true
    );
  }
  assert.equal(assertSessionLockdownAllowsEngine({
    active: false,
    engineType: 'chatgpt',
  }), undefined);
});

test('a requested local-looking model cannot hide the running remote engine', () => {
  const buildService = (apiUrl) => ({
    currentEngineType: 'openai-compatible',
    featureFlags: { session_offline_lockdown: true },
    configService: { getState: () => ({ localEngines: { openaiCompatible: { apiUrl } } }) },
  });
  const request = { requestedEngine: '', requestedModel: 'qwen2.5-coder:14b' };

  assert.throws(
    () => resolveSessionLockdownRequest(buildService('https://api.openai.com/v1'),
      { lockdown: true }, request, null),
    (error) => error?.code === LOCKDOWN_REMOTE_ENGINE
  );
  assert.doesNotThrow(() => resolveSessionLockdownRequest(
    buildService('http://127.0.0.1:8080'), { lockdown: true }, request, null
  ));
});

test('engine admission consults catalog hints and the configured pin, and re-checks the resolved engine', () => {
  const buildService = ({ hints = [], pin = 'ollama', apiUrl = 'http://127.0.0.1:8080' } = {}) => ({
    currentEngineType: 'ollama',
    featureFlags: { session_offline_lockdown: true },
    _modelEngineHints: new Map(hints),
    configService: { getState: () => ({ preferredEngineType: pin, localEngines: { openaiCompatible: { apiUrl } } }) },
  });
  const request = { requestedEngine: '', requestedModel: 'qwen2.5-coder:14b' };
  const isRefusal = (error) => error?.code === LOCKDOWN_REMOTE_ENGINE;

  // The catalog's provenance hint routes this local-looking model to a remote engine.
  assert.throws(() => resolveSessionLockdownRequest(
    buildService({ hints: [['qwen2.5-coder:14b', 'chatgpt']] }), { lockdown: true }, request, null
  ), isRefusal);
  // The configured openai-compatible pin points at a remote endpoint.
  assert.throws(() => resolveSessionLockdownRequest(
    buildService({ pin: 'openai-compatible', apiUrl: 'https://api.example.test/v1' }), { lockdown: true }, request, null
  ), isRefusal);
  // Local everywhere admits; the post-resolution re-check catches an engine switch.
  const service = buildService();
  const admitted = resolveSessionLockdownRequest(service, { lockdown: true }, request, null);
  assert.equal(admitted.active, true);
  assert.equal(admitted.assertResolvedEngine(), undefined);
  service.currentEngineType = 'chatgpt';
  assert.throws(() => admitted.assertResolvedEngine(), isRefusal);
});

async function settleManagedStream(service, request) {
  const stream = await startManagedSidecarChatStream(service, request);
  const controller = service.activeStreams.get(stream.streamId);
  await controller._pendingPromise;
  return stream;
}

test('request assembly isolates locked and unlocked tool offers in one process', async () => {
  const captured = [];
  const service = createManagedChatServiceStub({
    featureFlags: { session_offline_lockdown: true },
  });
  // A real BackendService always carries an engine type; the resolved-engine
  // re-check fails closed on an empty one.
  service.currentEngineType = 'ollama';
  service.setSessionPreferences = async (sessionId, preferences) =>
    service.sessionStore.setSessionPreferences(sessionId, preferences);
  service.sidecarClient = {
    async chatSend(params, options = {}) {
      captured.push(params);
      options.onNotification({ method: 'chat.done', params: {} });
      return { status: 'completed' };
    },
  };
  const toolPreferences = { web_search: true, file_tools: true };

  await settleManagedStream(service, buildManagedChatRequest({
    sessionId: 'session-locked-tools',
    normalizedPreferences: { lockdown: true },
    toolPreferences,
  }));
  await settleManagedStream(service, buildManagedChatRequest({
    sessionId: 'session-unlocked-tools',
    normalizedPreferences: { lockdown: false },
    toolPreferences,
  }));

  assert.equal(captured[0].session_offline_lockdown, true);
  assert.equal(captured[0].tool_preferences.enabled_tools.includes('read_file'), true);
  assert.equal(captured[0].tool_preferences.enabled_tools.includes('web_search'), false);
  assert.equal(captured[0].tool_preferences.enabled_tools.includes('fetch_url'), false);
  assert.equal(captured[0].tool_preferences.disabled_tools.includes('web_search'), true);
  assert.equal(captured[0].tool_preferences.disabled_tools.includes('fetch_url'), true);
  assert.equal(captured[1].session_offline_lockdown, false);
  // Deny-list contract (composer Chat panel, 2026-09-30): an unlocked request with
  // nothing switched off carries no deny entries for these tools.
  const unlockedDenied = captured[1].tool_preferences?.disabled_tools || [];
  assert.equal(unlockedDenied.includes('read_file'), false);
  assert.equal(unlockedDenied.includes('web_search'), false);
  assert.equal(unlockedDenied.includes('fetch_url'), false);
});

test('managed remote refusal happens before sidecar dispatch and locked local send proceeds', async () => {
  let sidecarCalls = 0;
  let modelResolutionCalls = 0;
  const service = createManagedChatServiceStub({
    featureFlags: { session_offline_lockdown: true },
  });
  service.setSessionPreferences = async (sessionId, preferences) =>
    service.sessionStore.setSessionPreferences(sessionId, preferences);
  service.currentEngineType = 'mock';
  service._resolveModel = async () => {
    modelResolutionCalls += 1;
    return 'test-model';
  };
  service.sidecarClient = {
    async chatSend(_params, options = {}) {
      sidecarCalls += 1;
      options.onNotification({ method: 'chat.done', params: {} });
      return { status: 'completed' };
    },
  };

  await settleManagedStream(service, buildManagedChatRequest({
    sessionId: 'session-locked-engine',
    runtimePreferredEngineType: 'codex-cli',
    normalizedPreferences: { lockdown: true },
  }));
  const refusal = service.emittedEvents.find(
    (entry) => entry.eventName === 'chat-stream'
      && entry.payload?.error_code === LOCKDOWN_REMOTE_ENGINE
  );
  assert.equal(sidecarCalls, 0);
  assert.equal(modelResolutionCalls, 0);
  assert.equal(refusal.payload.status, 'runtime_error');
  assert.equal(refusal.payload.retryable, false);

  await settleManagedStream(service, buildManagedChatRequest({
    sessionId: 'session-locked-engine',
    runtimePreferredEngineType: 'mock',
    normalizedPreferences: { lockdown: true },
  }));
  assert.equal(sidecarCalls, 1);
  assert.equal(modelResolutionCalls, 1);

  await settleManagedStream(service, buildManagedChatRequest({
    sessionId: 'session-locked-engine',
    runtimePreferredModel: 'gpt-5.2',
    normalizedPreferences: { lockdown: true },
  }));
  assert.equal(sidecarCalls, 1);
  assert.equal(modelResolutionCalls, 1);
});

test('flag off keeps persisted lockdown inert at request assembly and engine dispatch', async () => {
  const captured = [];
  const service = createManagedChatServiceStub({
    featureFlags: { session_offline_lockdown: false },
  });
  service.setSessionPreferences = async (sessionId, preferences) =>
    service.sessionStore.setSessionPreferences(sessionId, preferences);
  service.sidecarClient = {
    async chatSend(params, options = {}) {
      captured.push(params);
      options.onNotification({ method: 'chat.done', params: {} });
      return { status: 'completed' };
    },
  };

  await settleManagedStream(service, buildManagedChatRequest({
    sessionId: 'session-lockdown-rollback',
    runtimePreferredEngineType: 'codex-cli',
    normalizedPreferences: { lockdown: true },
    toolPreferences: { web_search: true, Bash: true },
  }));

  assert.equal(captured.length, 1);
  assert.equal(captured[0].session_offline_lockdown, false);
  const denied = captured[0].tool_preferences?.disabled_tools || [];
  assert.equal(denied.includes('web_search'), false);
  assert.equal(denied.includes('fetch_url'), false);
  assert.equal(denied.includes('run_command'), false);
});

test('the getState fallback still reads the snake_case local_engines spelling under lockdown', () => {
  const service = {
    currentEngineType: 'openai-compatible',
    featureFlags: { session_offline_lockdown: true },
    configService: { getState: () => ({ local_engines: { openai_compatible: { api_url: 'https://api.openai.com/v1' } } }) },
  };
  assert.throws(
    () => resolveSessionLockdownRequest(service, { lockdown: true }, { requestedEngine: '', requestedModel: 'qwen2.5-coder:14b' }, null),
    (error) => error?.code === LOCKDOWN_REMOTE_ENGINE
  );
});

test('4b member wiring: a team model is a remote engine for a locked conversation, before and after the switch', () => {
  const { isLocalEngine, openAiCompatibleUrlFromService } = require('../services/backend/session-lockdown-gate');
  const service = {
    currentEngineType: 'ollama',
    featureFlags: { session_offline_lockdown: true, team: true },
    _modelEngineHints: new Map([['team/team_alpha1/alpha', 'openai-compatible']]),
    configService: { getState: () => ({ preferredEngineType: 'ollama', localEngines: { openaiCompatible: { apiUrl: 'http://127.0.0.1:8080' } } }) },
  };
  const isRefusal = (error) => error?.code === LOCKDOWN_REMOTE_ENGINE;
  // The port is loopback and the configured endpoint local: the id alone refuses, well formed or not.
  for (const requestedModel of ['team/team_alpha1/alpha', 'team/../x', 'team/']) {
    assert.throws(() => resolveSessionLockdownRequest(service, { lockdown: true }, { requestedEngine: '', requestedModel }, null),
      isRefusal, requestedModel);
    assert.doesNotThrow(() => resolveSessionLockdownRequest(service, { lockdown: false }, { requestedEngine: '', requestedModel }, null));
  }
  // A conversation with no pick admitted on Ollama, then the resolver switched to a team model.
  const admitted = resolveSessionLockdownRequest(service, { lockdown: true }, { requestedEngine: '', requestedModel: '' }, null);
  service.currentEngineType = 'openai-compatible';
  service._teamEngineSelection = { id: 'team/team_alpha1/alpha', teamId: 'team_alpha1', modelId: 'alpha' };
  assert.throws(() => admitted.assertResolvedEngine(), isRefusal);
  assert.equal(isLocalEngine('openai-compatible', openAiCompatibleUrlFromService(service)), false,
    'memory reflection and chat naming see a team model as remote too');
  // The selection only counts while its engine runs.
  service.currentEngineType = 'ollama';
  assert.equal(openAiCompatibleUrlFromService(service), 'http://127.0.0.1:8080');
});

test('E71: with the team flag off a `team/` id is judged like any local id by a locked conversation', () => {
  const service = {
    currentEngineType: 'ollama',
    featureFlags: { session_offline_lockdown: true, team: false },
    configService: { getState: () => ({ preferredEngineType: 'ollama', localEngines: { openaiCompatible: { apiUrl: 'http://127.0.0.1:8080' } } }) },
  };
  for (const requestedModel of ['team/llama3:8b', 'team/team_alpha1/alpha', 'team/']) {
    assert.doesNotThrow(() => resolveSessionLockdownRequest(service, { lockdown: true }, { requestedEngine: '', requestedModel }, null), requestedModel);
  }
  service.configService = { getState: () => ({ preferredEngineType: 'ollama', localEngines: { openaiCompatible: { apiUrl: 'https://api.openai.com/v1' } } }) };
  assert.throws(
    () => resolveSessionLockdownRequest(service, { lockdown: true }, { requestedEngine: 'openai-compatible', requestedModel: 'team/llama3:8b' }, null),
    (error) => error?.code === LOCKDOWN_REMOTE_ENGINE, 'a remote endpoint is still refused by its URL, not by the prefix'
  );
});

test('row 197 review F2.2: the endpoint read for "is this engine local" is the one the sidecar uses', () => {
  const { isLocalEngine, openAiCompatibleUrlFromService } = require('../services/backend/session-lockdown-gate');
  let ninferState = 'ready';
  const service = {
    currentEngineType: 'openai-compatible',
    featureFlags: {},
    options: { getNinferManager: () => ({ getStatus: () => ({ state: ninferState }), getBaseUrl: () => 'http://127.0.0.1:39281/v1' }) },
    configService: { getState: () => ({ localEngines: { openaiCompatible: { apiUrl: 'http://192.168.1.50:8000' } } }) },
  };
  assert.equal(openAiCompatibleUrlFromService(service), 'http://127.0.0.1:39281', 'managed NInfer wins over a saved LAN server');
  assert.equal(isLocalEngine('openai-compatible', openAiCompatibleUrlFromService(service)), true);
  ninferState = 'starting';
  assert.equal(openAiCompatibleUrlFromService(service), 'http://192.168.1.50:8000', 'NInfer that is not ready is not the target');
  assert.equal(isLocalEngine('openai-compatible', openAiCompatibleUrlFromService(service)), false);
  ninferState = 'ready';
  // JB-537: managed Strata is an endpoint of this PC as well, and comes before NInfer as it does for the sidecar.
  service.options.getStrataManager = () => ({ getStatus: () => ({ state: 'ready' }), getBaseUrl: () => 'http://127.0.0.1:8035/v1' });
  assert.equal(openAiCompatibleUrlFromService(service), 'http://127.0.0.1:8035');
  assert.equal(isLocalEngine('openai-compatible', openAiCompatibleUrlFromService(service)), true);
  service.hostMode = 'server';
  service.options.modelEndpoint = { engine: 'openai-compatible', apiUrl: 'https://models.example.net' };
  assert.equal(openAiCompatibleUrlFromService(service), 'https://models.example.net', "a hosted server's endpoint comes first");
});

test('Force local judges the pinned route, then the model that is really loaded; Ollama cloud models are remote (JB-402, JB-414)', () => {
  const target = { currentEngineType: 'chatgpt', currentModel: 'gpt-5.1', offlineIntelligenceService: { getMode: () => 'local_only' } };
  const ask = (requestedEngine, requestedModel) => resolveSessionLockdownRequest(target, {}, { requestedEngine, requestedModel }, null);
  const refused = { code: 'force_local_inference' };
  assert.throws(() => ask('chatgpt', 'gpt-5.1'), refused);
  assert.throws(() => ask('ollama', 'qwen3-coder:480b-cloud'), refused);
  // The cloud model still loaded when the mode went on does not block the move to a local one.
  for (const engine of ['ollama', '']) {
    const admitted = ask(engine, 'qwen3.5:9b');
    assert.throws(() => admitted.assertResolvedEngine(), refused);
  }
  Object.assign(target, { currentEngineType: 'ollama', currentModel: 'qwen3.5:9b' });
  assert.equal(ask('ollama', 'qwen3.5:9b').assertResolvedEngine(), undefined);
  assert.deepEqual([...forceLocalDeniedTools(target)], ['browser', 'fetch_url', 'web_search']);
  target.offlineIntelligenceService = { getMode: () => 'disabled' };
  assert.deepEqual([...forceLocalDeniedTools(target)], []);
  assert.throws(() => assertSessionLockdownAllowsEngine({ active: true, engineType: 'ollama', model: 'gpt-oss:cloud' }),
    { code: LOCKDOWN_REMOTE_ENGINE });
});

// Force local on a model of the managed llama-server. `apiUrl` is a saved address, `state` the server's.
// `held` is the address the sidecar last accepted.
function ownServerService({ state = 'ready', apiUrl = '', mode = 'local_only', loaded = 'glimmer', held = 'http://127.0.0.1:8033' } = {}) {
  const localEngines = { openaiCompatible: { port: 8033, apiUrl, managed: {
    enabled: true, perModel: { glimmer: { engine: 'llama-server', modelPath: 'D:/models/glimmer.gguf', tag: 'glimmer' } },
  } } };
  return {
    _managedApiUrl: held,
    currentEngineType: 'openai-compatible', currentModel: loaded, featureFlags: {},
    offlineIntelligenceService: { getMode: () => mode },
    options: { userDataPath: 'D:/profile', getLlamaServerManager: () => ({
      getStatus: () => ({ state, alias: state === 'ready' ? 'glimmer' : '' }),
      getBaseUrl: () => (state === 'ready' ? 'http://127.0.0.1:8033/v1' : ''),
    }) },
    configService: { getState: () => ({ localEngines }), getLocalEngines: () => localEngines },
  };
}

const ROUTE = { engineType: 'openai-compatible', model: 'glimmer' };

test("Force local sends a llama-server model's prompt only to the server Jenny runs", async () => {
  const { ensureForceLocalServes, openAiCompatibleUrlFromService } = require('../services/backend/session-lockdown-gate');
  const { buildManagedSidecarConfig } = require('../services/backend/managed-sidecar-config');
  const refused = { code: 'force_local_inference', retryable: false };
  const ask = (service) => resolveSessionLockdownRequest(service, {}, { requestedEngine: 'openai-compatible', requestedModel: 'glimmer' }, null);
  for (const apiUrl of ['', 'http://127.0.0.1:4000/v1', 'https://models.example.net/v1']) {
    // A saved address, elsewhere or a proxy on this PC, neither stops the load nor receives the prompt.
    const serving = ownServerService({ apiUrl });
    assert.equal(ask(serving).assertResolvedEngine(), undefined, apiUrl);
    await ensureForceLocalServes(serving, ROUTE);
    assert.match(openAiCompatibleUrlFromService(serving), /^(http:\/\/127\.0\.0\.1:8033)?$/);
    assert.equal(buildManagedSidecarConfig(serving).api_url, 'http://127.0.0.1:8033', apiUrl);
    // A server that is down does not stop the turn before the restart step. Still down after it, the turn is refused,
    // never sent to the saved address or to whatever holds the port.
    for (const state of ['stopped', 'starting', 'crashed']) {
      const down = ownServerService({ apiUrl, state });
      assert.equal(buildManagedSidecarConfig(down).api_url, 'http://127.0.0.1:8033', 'the sidecar is never given the saved address');
      assert.equal(ask(down).assertResolvedEngine(), undefined, `${apiUrl} ${state}`);
      await assert.rejects(ensureForceLocalServes(down, ROUTE), refused, `${apiUrl} ${state}`);
    }
    // The sidecar still holds the address it had before Force local: it is given the server's first, or the turn stops.
    const stale = ownServerService({ apiUrl, held: 'http://127.0.0.1:4000/v1' });
    stale.refreshManagedConfig = async () => { throw new Error('refresh failed'); };
    await assert.rejects(ensureForceLocalServes(stale, ROUTE), refused);
    stale.refreshManagedConfig = async (reason) => { assert.equal(reason, 'force_local_changed'); stale._managedApiUrl = 'http://127.0.0.1:8033'; };
    await ensureForceLocalServes(stale, ROUTE);
  }
  // A team model still loaded does not stop the move to this PC, and is refused if the move did not happen.
  const team = { ...ownServerService({ loaded: 'team/t1/m' }), _teamEngineSelection: { id: 'team/t1/m', teamId: 't1', modelId: 'm' } };
  const admitted = ask(team);
  assert.throws(() => admitted.assertResolvedEngine(), refused);
  // A model of no server of Jenny's keeps the old rule: a saved address elsewhere is refused before anything loads.
  assert.throws(() => resolveSessionLockdownRequest(ownServerService({ state: 'stopped', apiUrl: 'https://models.example.net/v1' }), {},
    { requestedEngine: 'openai-compatible', requestedModel: 'someone-elses' }, null), refused);
});

test('with Force local off a saved address still wins over the managed llama-server', () => {
  const { openAiCompatibleUrlFromService } = require('../services/backend/session-lockdown-gate');
  const service = ownServerService({ mode: 'disabled', apiUrl: 'http://127.0.0.1:4000/v1' });
  assert.equal(openAiCompatibleUrlFromService(service), 'http://127.0.0.1:4000/v1');
});

test('an allowlist lockdown empties matches nothing, an empty one is no allowlist, and applying it twice changes nothing (JB-436)', () => {
  const marker = [DIGEST_NO_TOOLS_MARKER];
  for (const enabled of [marker, ['web_search', 'fetch_url'], ['mcp__docs__search']]) {
    const locked = applySessionLockdownToToolPreferences({ enabled_tools: enabled }, true);
    assert.deepEqual(locked.enabled_tools, marker, enabled.join());
    // The sidecar takes the denied names off the allowlist first, so a denied marker would leave "no allowlist".
    assert.equal(locked.disabled_tools.includes(DIGEST_NO_TOOLS_MARKER), false);
    assert.deepEqual(applySessionLockdownToToolPreferences(locked, true), locked, 'request preparation and the send both apply it');
  }
  const missing = applySessionLockdownToToolPreferences({}, true).enabled_tools;
  assert.equal(missing.includes('read_file'), true);
  assert.deepEqual(applySessionLockdownToToolPreferences({ enabled_tools: [] }, true).enabled_tools, missing);
});

// JB-435: lockdown switched on while a reply runs.
function runningChat({ engine = 'ollama', flag = true, helpers = [] } = {}) {
  const chats = new Map([['chat', { id: 'chat', session_type: 'chat' }], ['other', { id: 'other', session_type: 'chat' }],
    ...helpers.map((id) => [id, { id, session_type: 'helper', helper_meta: { parent_session_id: 'chat' } }])]);
  const seen = { stopped: [], denied: [] };
  const project = { project_id: 'p', root_path: null, root_id: null, root_revision: 1, device_id: null, inode: null };
  const sessionStore = {
    getSession: (id) => (chats.has(id) ? { ...chats.get(id) } : null), getSessionSummary: (id) => (chats.has(id) ? { ...chats.get(id) } : null),
    listSessions: () => [...chats.values()].map((row) => ({ ...row })),
    getActiveTurn: (id) => ({ stream_id: `stream_${id}` }),
    setSessionPreferences: (id, patch) => { Object.assign(chats.get(id), patch); return { ...chats.get(id) }; },
  };
  const sessionExecutionAuthority = new SessionExecutionAuthority({
    projectAuthority: { _sessionStore: sessionStore, captureSession: () => project, requireCurrent: (current) => current },
    permissionStore: { getSnapshot: () => ({ version: 1, legacy_policies: {}, rules: [] }) },
    knowledgeService: { getSidecarConfig: () => ({ knowledge_roots: [] }) }, resolveProjectWorkspaceServices: () => ({}),
    isSessionLockedDown: (id) => isSessionOfflineLockdownActive({ session_offline_lockdown: flag }, sessionStore.getSessionSummary(id)),
  });
  const service = {
    currentEngineType: engine, featureFlags: { session_offline_lockdown: flag }, sessionStore, sessionExecutionAuthority,
    activeStreams: new Map([...chats.keys()].map((id) => [`stream_${id}`, {}])),
    pendingToolApprovals: new Map([...chats.keys()].flatMap((id) => ['web_search', 'mcp__docs__search', 'write_file']
      .map((toolName) => [`${id}:${toolName}`, { sessionId: id, toolName }]))),
    cancelChatStream: (id) => { seen.stopped.push(id); return true; },
    denyToolCall: (id) => { seen.denied.push(id); return true; },
  };
  const capture = (id) => sessionExecutionAuthority.captureSession(id, { requestId: `stream_${id}`, mode: 'assist' });
  const bindings = new Map([...chats.keys()].map((id) => [id, capture(id)]));
  const off = (id, tool, binding = bindings.get(id)) => sessionExecutionAuthority.isToolSwitchedOff(binding, tool);
  return { service, chats, seen, bindings, capture, off };
}

test('lockdown switched on mid-reply takes every network, MCP and unknown tool from a local reply and denies their cards (JB-435)', async () => {
  const h = runningChat();
  await setSessionPreferences(h.service, 'chat', { lockdown: true });
  assert.deepEqual(h.seen, { stopped: [], denied: ['chat:web_search', 'chat:mcp__docs__search'] });
  assert.deepEqual(['web_search', 'run_command', 'mcp__docs__search', 'plugin_tool', 'read_file'].map((tool) => h.off('chat', tool)),
    [true, true, true, true, false]);
  assert.equal(h.off('other', 'web_search'), false, 'another chat keeps its tools');
  assert.doesNotThrow(() => h.service.sessionExecutionAuthority.requireCurrent(h.bindings.get('chat')), 'the local reply goes on');
  assert.equal(h.off('chat', 'web_search', h.capture('chat')), true, 'a binding captured later in the turn starts locked');
  // Off again: the running turn keeps what it lost; a new binding follows the chat.
  await setSessionPreferences(h.service, 'chat', { lockdown: false });
  assert.equal(h.off('chat', 'web_search'), true);
  assert.equal(h.off('chat', 'web_search', h.capture('chat')), false);
  // Locked before this app started: the chat itself says so, not something remembered from the switch.
  h.chats.get('other').lockdown = true;
  assert.equal(h.off('other', 'mcp__docs__search', h.capture('other')), true);
});

test('lockdown switched on mid-reply refuses the call itself, not only its card (JB-435)', async () => {
  const h = runningChat();
  const authority = h.service.sessionExecutionAuthority;
  const binding = h.bindings.get('chat');
  const check = (tool, args) => authority.checkRuntimeOperation(binding, { api_version: '2026-10-15', schema_version: 1, phase: 'check',
    request_id: 'stream_chat', session_id: 'chat', authority_revision: authority.toExecutionContext(binding).authority_revision,
    operation_id: `op_${tool}`, tool_name: tool, arguments: args });
  assert.notEqual(check('web_search', { query: 'x' }).error?.reason, 'tool_disabled');
  await setSessionPreferences(h.service, 'chat', { lockdown: true });
  assert.equal(check('web_search', { query: 'x' }).error.reason, 'tool_disabled');
  assert.notEqual(check('todo_read', {}).error?.reason, 'tool_disabled');
});

test('lockdown switched on mid-reply stops a reply whose model is not on this PC, for that chat and its helpers only (JB-435)', async () => {
  const h = runningChat({ engine: 'chatgpt', helpers: ['helper'] });
  await setSessionPreferences(h.service, 'chat', { lockdown: true });
  assert.deepEqual(h.seen.stopped, ['stream_chat', 'stream_helper']);
  const again = h.seen.stopped.length;
  await setSessionPreferences(h.service, 'chat', { lockdown: true });
  assert.equal(h.seen.stopped.length, again, 'only the change does it');
  const off = runningChat({ engine: 'chatgpt', flag: false });
  await setSessionPreferences(off.service, 'chat', { lockdown: true });
  assert.deepEqual([off.seen.stopped, off.seen.denied, off.off('chat', 'web_search')], [[], [], false], 'inert while the feature is off');
});

test('lockdown switched on mid-reply reaches the helpers of the chat, one still waiting to start too (JB-435)', async () => {
  const h = runningChat({ helpers: ['helper', 'queued'] });
  h.service.activeStreams.delete('stream_queued');
  await setSessionPreferences(h.service, 'chat', { lockdown: true });
  assert.deepEqual(['helper', 'queued', 'other'].map((id) => h.chats.get(id).lockdown === true), [true, true, false]);
  assert.equal(h.off('helper', 'web_search'), true);
  assert.equal(h.seen.denied.includes('helper:web_search'), true);
  assert.equal(h.seen.denied.some((id) => id.startsWith('other:') || id.endsWith(':write_file')), false);
});

test('lockdown switched on closes the browser page of the chat and its helpers, and a failure there stops nothing else (JB-504)', async () => {
  const h = runningChat({ helpers: ['helper'] });
  const closed = [];
  h.service.toolExecutor = { browserUse: { closeSession: (id, options) => { closed.push([id, options]); if (id === 'chat') throw new Error('gone'); return Promise.reject(new Error('later')); } } };
  await setSessionPreferences(h.service, 'chat', { lockdown: true });
  assert.deepEqual(closed, [['chat', { offline: true }], ['helper', { offline: true }]]);
  assert.equal(h.seen.denied.includes('chat:web_search'), true);
  await setSessionPreferences(h.service, 'chat', { lockdown: false });
  assert.equal(closed.length, 2);
});

test('a turn still choosing its model when lockdown goes on may not land on a remote one (JB-435)', () => {
  let lockdown = false;
  const service = { currentEngineType: 'ollama', featureFlags: { session_offline_lockdown: true },
    sessionStore: { getSessionSummary: (id) => ({ id, lockdown }) } };
  const admitted = resolveSessionLockdownRequest(service, { id: 'chat' }, { requestedEngine: 'chatgpt', requestedModel: 'gpt-5.1' }, null);
  service.currentEngineType = 'chatgpt';
  assert.equal(admitted.assertResolvedEngine(), undefined);
  lockdown = true;
  assert.throws(() => admitted.assertResolvedEngine(), { code: LOCKDOWN_REMOTE_ENGINE });
});

test('a helper of a locked chat is born locked, and a locked chat does not reuse a helper made unlocked (JB-434)', async (t) => {
  const spawn = (callId) => ({ action: 'spawn', call_id: callId, ordinal: 1, count: 1, task: 'Read the project' });
  const h = await fixture(t, { turn: true, before: ({ service }) => { service.featureFlags.session_offline_lockdown = true; } });
  const store = h.service.sessionStore;
  const made = await h.batch(spawn('open'));
  assert.equal(made.status, 'ok', JSON.stringify(made));
  assert.equal(store.getSessionSummary(made.helper_batch.session_id).lockdown, false);
  // A publication that fails after the session was written is retried on that same session.
  const prepare = h.runtime.chatAdapter.prepareImmediate;
  h.runtime.chatAdapter.prepareImmediate = async () => { throw Object.assign(new Error('later'), { code: 'later' }); };
  assert.notEqual((await h.batch(spawn('retried'))).status, 'ok');
  h.runtime.chatAdapter.prepareImmediate = prepare;
  store.setSessionPreferences(h.sessionId, { lockdown: true });
  const retried = await h.batch(spawn('retried'));
  assert.equal(retried.error?.reason, 'runtime_child_session_changed', JSON.stringify(retried));
  const locked = await h.batch(spawn('locked'));
  assert.equal(locked.status, 'ok', JSON.stringify(locked));
  assert.equal(store.getSessionSummary(locked.helper_batch.session_id).lockdown, true);
  const { toolPreferences } = h.runtime.store.get(locked.helper_batch.child_work_id).input.request;
  assert.equal(toolPreferences.disabled_tools.includes('web_search'), true);
});
