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
  isSessionOfflineLockdownActive,
  isToolAvailableDuringSessionLockdown,
  resolveSessionLockdownRequest,
} = require('../services/backend/session-lockdown-gate');

test('lockdown classification covers every manifest tool exactly once', () => {
  const manifestNames = manifest.tools.map((tool) => tool.name).sort();
  const classifiedNames = Object.keys(TOOL_NETWORK_CLASSIFICATION).sort();

  assert.equal(manifestNames.length, 93);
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
  assert.equal(TOOL_NETWORK_CLASSIFICATION.complete_session_handoff, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.session_message, 'possible');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.conversations_recent, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.conversation_open, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.conversations_search, 'none');
  for (const name of ['sessions_list', 'session_status', 'session_transcript', 'session_stop', 'session_prioritize', 'jenny_help',
    'settings_get', 'settings_change', 'chat_organize', 'chat_configure', 'schedule_list', 'schedule_change', 'away_digest']) assert.equal(TOOL_NETWORK_CLASSIFICATION[name], 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.session_spawn, 'possible');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.session_wait, 'none');
  assert.equal(TOOL_NETWORK_CLASSIFICATION.session_result, 'none');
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
  service.hostMode = 'server';
  service.options.modelEndpoint = { engine: 'openai-compatible', apiUrl: 'https://models.example.net' };
  assert.equal(openAiCompatibleUrlFromService(service), 'https://models.example.net', "a hosted server's endpoint comes first");
});
