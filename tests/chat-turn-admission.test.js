'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { assertChatTurnAdmissible, assertLinkedFirstTurnAdmissible } = require('../services/backend/chat-turn-admission');
const { captureRuntimeRoute } = require('../services/session-runtime/lanes');

function service({ gpuState = 'chat_resident', session = null } = {}) {
  return {
    currentEngineType: 'ollama',
    exclusiveGpuCoordinator: { getState: () => ({ state: gpuState, leaseId: null }) },
    sessionStore: { getSession: () => session },
  };
}

function route(engineType, resourceClass, requiresGpu) {
  return captureRuntimeRoute({
    engine_type: engineType,
    provider_id: engineType,
    configuration_revision: 'config-1',
    resource_class: resourceClass,
    requires_gpu: requiresGpu,
  });
}

test('chat admission rejects transitioning and privileged GPU ownership', () => {
  for (const gpuState of ['transitioning', 'privileged_resident']) {
    assert.throws(() => assertChatTurnAdmissible(service({ gpuState }), 'chat-session'),
      (error) => error.code === 'gpu_busy_plugin');
  }
});

test('chat admission rejects plugin sessions and admits chat or absent sessions', () => {
  assert.throws(() => assertChatTurnAdmissible(service({
    session: { id: 'plugin-session', session_type: 'plugin' },
  }), 'plugin-session'), (error) => error.code === 'session_type_mismatch');
  assert.doesNotThrow(() => assertChatTurnAdmissible(service({
    session: { id: 'chat-session', session_type: 'chat' },
  }), 'chat-session'));
  assert.doesNotThrow(() => assertChatTurnAdmissible(service(), 'missing-session'));
});

test('row 257: a helper session is refused with its own message and the plugin message is unchanged', () => {
  const refusal = (session) => {
    try { assertChatTurnAdmissible(service({ session }), session.id); } catch (error) { return error; }
    return null;
  };
  const helper = refusal({ id: 'helper-session', session_type: 'helper' });
  assert.equal(helper.code, 'session_type_mismatch');
  assert.equal(helper.message, 'This helper session does not accept chat turns.');
  const plugin = refusal({ id: 'plugin-session', session_type: 'plugin' });
  assert.equal(plugin.code, 'session_type_mismatch');
  assert.equal(plugin.message, 'This plugin session does not accept chat turns.');
  assert.equal(refusal({ id: 'chat-session', session_type: 'chat' }), null, 'an ordinary chat is still admitted');
});

test('a render nothing proved ended is refused by its own name, not as one still being drawn', () => {
  const stuck = { ...service({ gpuState: 'privileged_resident' }), chatGpuHandoff: { getState: () => ({ retained: true }) } };
  assert.throws(() => assertChatTurnAdmissible(stuck, 'chat-session'), (error) => error.code === 'gpu_render_unproven');
  stuck.chatGpuHandoff = { getState: () => ({ retained: false }) };
  assert.throws(() => assertChatTurnAdmissible(stuck, 'chat-session'), (error) => error.code === 'gpu_busy_plugin');
});

test('routed GPU admission distinguishes local GPU, local non-GPU, and cloud work', () => {
  const busy = service({ gpuState: 'privileged_resident' });
  busy.codexCliRuntimeService = {
    getState: () => ({ status: 'ready', authType: 'chatgpt' }),
  };
  busy.codexCliAuthService = { getCredentialEpoch: () => 1 };
  assert.throws(
    () => assertChatTurnAdmissible(busy, 'chat-session', route('ollama', 'local', true)),
    error => error.code === 'gpu_busy_plugin' && error.retryable === true
  );
  assert.doesNotThrow(
    () => assertChatTurnAdmissible(busy, 'chat-session', route('replay', 'local', false))
  );
  assert.doesNotThrow(
    () => assertChatTurnAdmissible(busy, 'chat-session', route('codex-cli', 'cloud', false))
  );
});

test('routed credentials use the captured engine when mutable selection changes', () => {
  const chatgptRoute = route('chatgpt', 'cloud', false);
  const capturedChatgpt = service({ gpuState: 'privileged_resident' });
  capturedChatgpt.currentEngineType = 'ollama';
  capturedChatgpt.chatgptAuthService = {
    hasCredential: () => false,
    getCredentialEpoch: () => 2,
  };
  capturedChatgpt._chatgptRuntimeCredentialEpoch = 2;
  assert.throws(
    () => assertChatTurnAdmissible(capturedChatgpt, 'chat-session', chatgptRoute),
    error => error.code === 'chatgpt_signed_out'
  );

  const capturedLocal = service();
  capturedLocal.currentEngineType = 'chatgpt';
  capturedLocal.chatgptAuthService = { hasCredential: () => false };
  assert.doesNotThrow(
    () => assertChatTurnAdmissible(capturedLocal, 'chat-session', route('mock', 'local', false))
  );
});

test('routed admission still enforces session type and rejects untrusted metadata', () => {
  const pluginSession = service({
    gpuState: 'privileged_resident',
    session: { id: 'plugin-session', session_type: 'plugin' },
  });
  assert.throws(
    () => assertChatTurnAdmissible(
      pluginSession,
      'plugin-session',
      route('chatgpt', 'cloud', false)
    ),
    error => error.code === 'session_type_mismatch'
  );
  assert.throws(
    () => assertChatTurnAdmissible(service(), 'chat-session', {
      engine_type: 'chatgpt', provider_id: 'chatgpt', configuration_revision: 'spoofed',
      resource_class: 'cloud', requires_gpu: false,
    }),
    /runtime_provider_route_untrusted/u
  );
});

test('routed Codex CLI admission requires a current ChatGPT credential', () => {
  const codexRoute = route('codex-cli', 'cloud', false);
  const missing = service({ gpuState: 'privileged_resident' });
  missing.codexCliRuntimeService = {
    getState: () => ({ status: 'unavailable', authType: '' }),
  };
  assert.throws(
    () => assertChatTurnAdmissible(missing, 'chat-session', codexRoute),
    error => error.code === 'codex_cli_auth_required'
  );
  missing.codexCliRuntimeService.getState = () => ({ status: 'ready', authType: 'chatgpt' });
  missing.codexCliAuthService = { getCredentialEpoch: () => 1 };
  assert.doesNotThrow(() => assertChatTurnAdmissible(missing, 'chat-session', codexRoute));
});

test('queued admission reads canonical summaries without hydrating transcripts', () => {
  const captured = service();
  const summaries = new Map([
    ['chat-session', { id: 'chat-session', session_type: 'chat' }],
    ['plugin-session', { id: 'plugin-session', session_type: 'plugin' }],
  ]);
  const reads = [];
  captured.sessionStore = {
    getSessionSummary(id) { reads.push(id); return summaries.get(id) || null; },
    getSession() { assert.fail('pre-admission transcript hydration'); },
  };
  const local = route('mock', 'local', false);
  assert.doesNotThrow(() => assertChatTurnAdmissible(captured, 'chat-session', local));
  assert.throws(() => assertChatTurnAdmissible(captured, 'plugin-session', local),
    error => error.code === 'session_type_mismatch');
  assert.doesNotThrow(() => assertChatTurnAdmissible(captured, 'missing-session', local));
  assert.deepEqual(reads, ['chat-session', 'plugin-session', 'missing-session']);
});

test('a linked child waiting for its first turn refuses other turns; the first turn and other chats pass', () => {
  const calls = [];
  const svc = { chatProposals: { linkedFirstTurnBlock: (sessionId, key) => {
    calls.push([sessionId, key]);
    return sessionId === 'sess_child' && key !== 'pdk_first' ? 'linked_first_turn_pending' : null;
  } } };
  assert.throws(() => assertLinkedFirstTurnAdmissible(svc, ' sess_child '), (error) => error.code === 'linked_first_turn_pending'
    && error.retryable === false && error.submissionOutcome === 'rejected');
  assert.doesNotThrow(() => assertLinkedFirstTurnAdmissible(svc, 'sess_child', 'pdk_first'));
  assert.doesNotThrow(() => assertLinkedFirstTurnAdmissible(svc, 'sess_other'));
  assert.deepEqual(calls[0], ['sess_child', null], 'the id is trimmed and a missing key is null');
  assert.doesNotThrow(() => assertLinkedFirstTurnAdmissible({}, 'sess_child'), 'no proposal service, no fence');
});

test('Force local refuses a queued or paused turn whose captured route is not on this PC (JB-401)', () => {
  const target = service();
  target.offlineIntelligenceService = { getMode: () => 'local_only' };
  target.codexCliRuntimeService = { getState: () => ({ status: 'ready', authType: 'chatgpt' }) };
  target.codexCliAuthService = { getCredentialEpoch: () => 1 };
  const admit = (...args) => assertChatTurnAdmissible(target, 'chat-session', route(...args));
  assert.throws(() => admit('codex-cli', 'cloud', false), { code: 'force_local_inference', retryable: false });
  assert.doesNotThrow(() => admit('ollama', 'local', true));
  assert.doesNotThrow(() => admit('command', 'local', false));
  target.offlineIntelligenceService = { getMode: () => 'disabled' };
  assert.doesNotThrow(() => admit('codex-cli', 'cloud', false));
});

test('Force local judges a waiting turn by its model too: an Ollama cloud model is refused (JB-537)', () => {
  const target = service();
  target.offlineIntelligenceService = { getMode: () => 'local_only' };
  const admit = (model) => assertChatTurnAdmissible(target, 'chat-session', route('ollama', 'local', true), { model });
  assert.throws(() => admit('gpt-oss:120b-cloud'), { code: 'force_local_inference', retryable: false });
  assert.doesNotThrow(() => admit('qwen3.5:9b'));
  target.offlineIntelligenceService = { getMode: () => 'disabled' };
  assert.doesNotThrow(() => admit('gpt-oss:120b-cloud'));
});

test("Force local admits a waiting turn on a model of Jenny's own llama-server, whatever address is loaded or saved", () => {
  const target = service();
  Object.assign(target, {
    currentEngineType: 'openai-compatible',
    offlineIntelligenceService: { getMode: () => 'local_only' },
    configService: { getState: () => ({}), getLocalEngines: () => ({ openaiCompatible: { apiUrl: 'https://models.example.net/v1', managed: {
      enabled: true, perModel: { glimmer: { engine: 'llama-server', modelPath: 'D:/models/glimmer.gguf' } },
    } } }) },
  });
  const admit = (model) => assertChatTurnAdmissible(target, 'chat-session', route('openai-compatible', 'local', true), { model });
  assert.doesNotThrow(() => admit('glimmer'));
  assert.throws(() => admit('someone-elses'), { code: 'force_local_inference' });
  assert.throws(() => admit(''), { code: 'force_local_inference' });
});

test('a chat on a cloud model can be bound to a server Jenny runs when Force local moves it', () => {
  const { captureSessionRuntimeProviderSelection } = require('../services/backend/session-runtime-provider-route');
  const bind = captureSessionRuntimeProviderSelection({ configService: { getState: () => ({}) } }, 'codex-cli');
  assert.equal(bind('openai-compatible').engine_type, 'openai-compatible');
});
