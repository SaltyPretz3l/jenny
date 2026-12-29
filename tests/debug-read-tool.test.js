'use strict';

// new-test-file: the agent's `debug_read` tool and its per-turn gate (row 282) are a new surface.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tool = require('../services/tools/builtin/debug-read-tool');
const { withDebugEngineGate, withDebugReadGate, withoutDebugResults } = require('../services/backend/debug-read-tool-gate');
const { managedToolPreferenceInput } = require('../services/backend/managed-sidecar-chat-helpers');
const { executeElectronToolRequest } = require('../services/backend/electron-tool-bridge');
const { createTurnView } = require('../services/backend/turn-stack-slot');
const { TOOL_NETWORK_CLASSIFICATION } = require('../services/backend/session-lockdown-gate');
const { ALLOWED: SANDBOX_TOOLS } = require('../services/execution/command-bridge');
const { TOOL_ERROR_CODES } = require('../services/backend/error-codes');
const { buildFeatureFlags } = require('../services/feature-flags');
const { createConversationToolExecutor } = require('../services/host/conversation-tool-executor');
const { startManagedSidecarChatStream } = require('../services/backend/managed-sidecar-chat');
const { prepareSessionHistoryRequest } = require('../services/backend/backend-chat-stream');
const { BackendService } = require('../services/backend/backend-service');
const { MAX_OUTBOUND_FRAME_BODY_BYTES } = require('../services/backend/sidecar-client-transport-codec');
const { createFakeSafeStorage } = require('./helpers/fake-safe-storage');
const { buildManagedChatRequest, createManagedChatServiceStub } = require('./helpers/managed-sidecar-chat-lifecycle-helpers');
const manifest = require('../services/tools/tool-manifest.json');

const ROOT = path.join(os.tmpdir(), 'jenny-debug-read-project');
const DENIED = { disabled_tools: ['debug_read'] };

function setup({ answer = { status: 'running', debugger: 'node' }, engine = 'ollama', context = {} } = {}) {
  const calls = [];
  const service = { currentEngineType: engine, currentModel: 'm', activeStreams: new Map() };
  const full = { workingDirectory: ROOT, backendService: service, streamId: 's',
    workspaceDebugService: { read: async (args) => { calls.push(args); if (answer instanceof Error) throw answer; return answer; } }, ...context };
  return { calls, service, run: (input) => tool.execute(input, full) };
}

test('it is one read-only tool with three actions and no way to act on the program', () => {
  const entry = manifest.tools.find((item) => item.name === 'debug_read');
  assert.deepEqual([entry.owner, entry.read_only, entry.side_effecting, entry.tool_family], ['electron', true, false, 'code_intelligence']);
  assert.deepEqual(entry.surfaces, ['managed_sidecar']);
  assert.deepEqual(entry.parameters.properties.action.enum, ['status', 'stack', 'variables']);
  assert.deepEqual(Object.keys(entry.parameters.properties).sort(), ['action', 'frame_id', 'id', 'limit']);
  assert.equal(TOOL_NETWORK_CLASSIFICATION.debug_read, 'none');
  assert.equal(SANDBOX_TOOLS.has('debug_read'), true, 'it starts nothing, so the command sandbox keeps it');
  assert.equal(buildFeatureFlags({}).ide_debug_read, true);
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_IDE_DEBUG_READ: '0' }).ide_debug_read, false);
});

test('bad arguments are refused before the session is asked', async () => {
  for (const [input, message] of [
    [null, /action must be one of/],
    [{ action: 'evaluate', expression: '1' }, /action must be one of status, stack, variables/],
    [{ action: 'stack', limit: 0 }, /limit must be a whole number from 1 to 100/],
    [{ action: 'variables', limit: '5' }, /limit must be/],
    [{ action: 'variables', id: 12 }, /id must be an id this tool returned/],
    [{ action: 'variables', frame_id: '12' }, /frame_id must be an id this tool returned/],
    [{ action: 'variables', id: '1.2', frame_id: '1.3' }, /not both/],
  ]) {
    const { run, calls } = setup();
    const result = await run(input);
    assert.equal(result.isError, true);
    assert.equal(result.metadata.reason, 'invalid_arguments');
    assert.match(result.content, message);
    assert.equal(calls.length, 0);
  }
});

test('an answer is JSON; a refusal is an error with its one sentence; no value reaches the metadata', async () => {
  const ready = { status: 'paused', pause: 1, id: '1.4', total: 1, variables: [{ name: 'n', value: 'VALUE', type: 'int' }] };
  const good = setup({ answer: ready });
  const result = await good.run({ action: 'variables', id: '1.4', limit: 5 });
  assert.deepEqual(good.calls, [{ action: 'variables', frameId: undefined, id: '1.4', limit: 5 }]);
  assert.equal(result.isError, false);
  assert.deepEqual(JSON.parse(result.content), ready);
  assert.equal(JSON.stringify([result.metadata, result.summary]).includes('VALUE'), false);

  const refused = await setup({ answer: { status: 'not_paused', message: 'It is running.' } }).run({ action: 'stack' });
  assert.deepEqual([refused.isError, refused.content, refused.metadata.status], [true, 'It is running.', 'not_paused']);
  assert.equal((await setup({ answer: { status: 'no_session' } }).run({ action: 'status' })).isError, false, 'a fact, not a failure');

  for (const broken of [setup({ answer: new Error('C:\\secret\\place') }), setup({ context: { workspaceDebugService: null } }), setup({ context: { workingDirectory: '' } })]) {
    const gone = await broken.run({ action: 'status' });
    assert.deepEqual([gone.isError, gone.errorCode], [true, TOOL_ERROR_CODES.DISABLED]);
    assert.equal(gone.content.includes('secret'), false);
  }
});

test('the body refuses a model that is not on this PC, a second-stack cloud turn beside a local one included', async () => {
  const cloud = setup({ engine: 'chatgpt' });
  const refused = await cloud.run({ action: 'variables' });
  assert.equal(refused.isError, true);
  assert.match(refused.content, /only to a model on this PC/);
  assert.equal(cloud.calls.length, 0);
  const mixed = setup();
  mixed.service.activeStreams.set('s', { stackSlot: 'second', turnView: createTurnView(mixed.service, { engineType: 'chatgpt', model: 'gpt' }) });
  assert.equal((await mixed.run({ action: 'variables' })).isError, true);
  assert.equal(mixed.calls.length, 0);
});

function gateService({ offered = (root) => root === ROOT, root = ROOT, engine = 'ollama' } = {}) {
  return { currentEngineType: engine, currentModel: 'm', workspaceToolchain: offered && { debugReader: { offered } },
    projectAuthority: { captureSession: () => ({ project_id: 'p', root_path: root }) } };
}

test('a turn is offered it only in the project being debugged, never for a helper, a phone or an unreadable state', () => {
  const target = { sessionId: 'c', session: { id: 'c' } };
  const prefs = { disabled_tools: ['browser'] };
  assert.equal(withDebugReadGate(gateService(), target, prefs), prefs);
  for (const [name, service, who] of [
    ['no session here', gateService({ offered: () => false }), target],
    ['another project or a worktree', gateService({ root: `${ROOT}-worktree` }), target],
    ['no project', gateService({ root: '' }), target],
    ['no toolchain (hosted)', gateService({ offered: null }), target],
    ['a throwing holder', gateService({ offered: () => { throw new Error('x'); } }), target],
    ['not exactly true', gateService({ offered: () => 'yes' }), target],
    ['nothing at all', null, target],
    ['a helper', gateService(), { sessionId: 'h', session: { id: 'h', session_type: 'helper' } }],
    ['a phone', gateService(), { ...target, remoteDevice: true }],
    ['a hosted server', { ...gateService(), hostMode: 'server' }, target],
  ]) assert.deepEqual(withDebugReadGate(service, who, {}), DENIED, name);
  assert.ok(managedToolPreferenceInput({}, { service: gateService(), ...target, remoteDevice: true }).disabled_tools.includes('debug_read'));
  assert.equal(managedToolPreferenceInput({}, { service: gateService(), ...target }).disabled_tools.includes('debug_read'), false);
});

test('the engine check adds the denial for a cloud, Team or other-PC model, and leaves a fixed tool list alone', () => {
  assert.equal(withDebugEngineGate(gateService(), null), null);
  assert.deepEqual(withDebugEngineGate(gateService({ engine: 'chatgpt' }), null), DENIED);
  const far = { ...gateService({ engine: 'openai-compatible' }), configService: { getState: () => ({ localEngines: { openaiCompatible: { apiUrl: 'http://10.0.0.9:8000/v1' } } }) } };
  assert.deepEqual(withDebugEngineGate(far, {}), DENIED);
  const only = { enabled_tools: ['complete_session_handoff'] };
  assert.equal(withDebugEngineGate(gateService({ engine: 'chatgpt' }), only), only);
});

test('a chat moved to a model that is not on this PC does not carry earlier debugger values with it', () => {
  const messages = [
    { role: 'user', content: 'why?' },
    { role: 'tool', name: 'debug_read', tool_call_id: '1', content: 'VALUE', metadata: { status: 'paused' } },
    { role: 'tool', name: 'read_file', tool_call_id: '2', content: 'file' },
  ];
  assert.equal(withoutDebugResults(gateService(), messages), messages);
  const sent = withoutDebugResults(gateService({ engine: 'chatgpt' }), messages);
  assert.equal(JSON.stringify(sent).includes('VALUE'), false);
  assert.deepEqual([sent[1].tool_call_id, sent[1].name, sent[2]], ['1', 'debug_read', messages[2]]);
  assert.equal(messages[1].content, 'VALUE', 'the chat keeps its own copy');
});

const HISTORY = [
  { id: 'u1', role: 'user', content: 'why did it stop?', attachments: [] },
  { id: 'c1', role: 'assistant', kind: 'tool_use', content: '', tool_call: { call_id: 'd1', tool_name: 'debug_read', input_json: '{"action":"variables"}', status: 'completed' } },
  { id: 'r1', role: 'tool', kind: 'tool_result', content: '', tool_result: { call_id: 'd1', tool_name: 'debug_read', output_text: 'HEAPVALUE', summary: '1 variable' } },
  { id: 'a1', role: 'assistant', content: 'It hit the breakpoint.' },
];

test('a stored result stays out of a cloud turn, also when a frame that is too large is built again', async () => {
  for (const [engine, filler, holds] of [['ollama', 0, true], ['chatgpt', 0, false], ['ollama', 60, true], ['chatgpt', 60, false]]) {
    const service = createManagedChatServiceStub();
    service.currentEngineType = engine;
    // Above what one frame carries, and older than the debugger rows: the turn is rebuilt from a narrowed history.
    const old = Array.from({ length: filler }, (_v, i) => ({ id: `f${i}`, role: i % 2 ? 'assistant' : 'user', content: 'x'.repeat(MAX_OUTBOUND_FRAME_BODY_BYTES / 50), attachments: [] }));
    service.sessionMessages.push(...structuredClone([...old, ...HISTORY]));
    const sent = [];
    service.sidecarClient = { connected: true, chatSend: async (params, options = {}) => {
      sent.push(JSON.stringify(params));
      options.onNotification({ method: 'chat.token', params: { delta: 'ok' } });
      options.onNotification({ method: 'chat.done', params: { stop_reason: 'stop' } });
      return { status: 'completed' };
    } };
    const stream = await startManagedSidecarChatStream(service, buildManagedChatRequest({ prompt: 'and now?' }));
    await service.activeStreams.get(stream.streamId)?._pendingPromise;
    assert.equal(sent[0].includes('It hit the breakpoint.'), true);
    assert.equal(service.serviceLogs.some((entry) => entry.details?.historyScopeFallback === 'recent'), filler > 0);
    assert.equal(sent[0].includes('HEAPVALUE'), holds, `${engine}, ${filler ? 'rebuilt' : 'as is'}`);
  }
});

test('a compaction or handoff by a model that is not on this PC does not read stored results either', async (t) => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-debug-compact-'));
  const service = new BackendService({ userDataPath, safeStorage: createFakeSafeStorage() });
  t.after(() => { service.dispose(); fs.rmSync(userDataPath, { recursive: true, force: true }); });
  service.sidecarManager.getStatus = () => ({ phase: 'ready' });
  service.sidecarClient = { dispose() {}, off() {} };
  service.sessionStore.createSessionWithId('s', { title: 'S' });
  for (const row of structuredClone(HISTORY)) service.sessionStore.appendMessage('s', row);
  for (const [engine, holds] of [['ollama', true], ['chatgpt', false]]) {
    service.currentEngineType = engine;
    const prepared = await prepareSessionHistoryRequest(service, 's');
    assert.equal(prepared.ok, true);
    assert.equal(JSON.stringify(prepared.messages).includes('HEAPVALUE'), holds, engine);
    assert.equal(prepared.payload.messages, prepared.messages);
  }
});

test('the bridge refuses it on a hosted server, and the conversation host has none', async () => {
  const hosted = await executeElectronToolRequest({ hostMode: 'server' }, { params: { tool_name: 'debug_read', arguments: { action: 'status' } } });
  assert.equal(hosted.success, false);
  assert.equal(hosted.error_code, TOOL_ERROR_CODES.DISABLED);
  assert.equal(createConversationToolExecutor({ configService: null, logger: () => {} }).registry.getTool('debug_read'), undefined);
});
