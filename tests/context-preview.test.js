'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { previewContext, nextTurnContextSummary } = require('../services/backend/context-preview');

function fixture() {
  const calls = [];
  const session = { messages: [], run_mode: 'plan', context_preferences: {} };
  const binding = {};
  const service = {
    sessionStore: { peekSession: () => session, getSession: () => assert.fail('preview must not settle session state') },
    sidecarClient: { process: {}, request: async (method, params) => {
      calls.push({ method, params });
      return { status: 'estimated', used_tokens: 42, breakdown: { system_prompt: 42 } };
    } },
    sessionExecutionAuthority: {
      captureSession: () => binding,
      toExecutionContext: () => ({ project_id: 'project_general', root_path: null }),
      requireCurrent: () => {}, close: (value) => { assert.equal(value, binding); calls.push('closed'); },
    },
    personalityWorkspace: { getCompiledContext: async (options) => {
      assert.equal(options.ensure, false, 'preview never seeds personality files');
      return 'Be concise';
    } },
  };
  return { service, calls, session };
}

test('preview captures session authority, sends prepared history and closes transient binding', async () => {
  const { service, calls } = fixture();
  const result = await previewContext(service, 's1');
  assert.equal(result.status, 'estimated');
  assert.equal(calls[0].method, 'context.preview');
  assert.equal(calls[0].params.run_mode, 'plan');
  assert.equal(calls[0].params.execution_context.root_path, null);
  assert.deepEqual(calls[0].params.messages, []);
  assert.equal(calls.at(-1), 'closed');
  assert.ok(result.sampled_at);
});

test('row 206 C24: the preview carries the memory policy chat.send builds, and the nested breakdown reaches the caller unchanged', async () => {
  const { service, calls, session } = fixture();
  service.configService = { getState: () => ({ memory: { useInChats: true } }) };
  const detail = { version: 1, categories: [{ key: 'messages', tokens: 40 }, { key: 'memory', tokens: 2, items: [{ id: '7', tokens: 2 }] }], not_loaded_tools: { tokens: 0, items: [] } };
  service.sidecarClient.request = async (method, params) => {
    calls.push({ method, params });
    return { status: 'estimated', used_tokens: 42, breakdown: { messages: 40 }, breakdown_detail: detail, auto_compact_ratio: 0.85 };
  };
  const result = await previewContext(service, 's1');
  assert.deepEqual(calls[0].params.memory_policy, { enabled: true, project_id: 'project_general', capture: 'auto', recall: true, policy_epoch: 0 });
  assert.deepEqual(result.breakdown_detail, detail);
  assert.equal(result.auto_compact_ratio, 0.85);
  session.context_preferences = { include_memory: false };
  session.updated_at = 'memory-off';
  await previewContext(service, 's1');
  assert.equal(calls.filter((call) => call.method === 'context.preview').at(-1).params.memory_policy.recall, false, 'the chat’s own memory switch, as chat.send reads it');
});

test('preview failure and changed authority fail closed and release the binding', async () => {
  const { service, calls } = fixture();
  service.sessionExecutionAuthority.requireCurrent = () => { throw new Error('changed'); };
  assert.equal((await previewContext(service, 's1')).status, 'unavailable');
  assert.equal(calls.at(-1), 'closed');
  service.sidecarClient.process = null;
  assert.equal((await previewContext(service, 's1')).reason, 'backend_not_ready');
});

test('a session read failure fails closed instead of rejecting', async () => {
  const { service } = fixture();
  service.sessionStore.peekSession = () => { throw new Error('store unavailable'); };
  assert.deepEqual(await previewContext(service, 's1'), { status: 'unavailable', reason: 'preview_unavailable' });
});

test('concurrent previews of unchanged inputs share one sidecar call; changed inputs start another', async () => {
  const { service, calls, session } = fixture();
  const [first, second] = await Promise.all([previewContext(service, 's1'), previewContext(service, 's1')]);
  assert.equal(first, second);
  assert.equal(calls.filter((call) => call.method === 'context.preview').length, 1);
  const third = previewContext(service, 's1');
  session.run_mode = 'auto';
  await Promise.all([third, previewContext(service, 's1')]);
  assert.equal(calls.filter((call) => call.method === 'context.preview').length, 3, 'a mode change never joins the old call');
  await previewContext(service, 's1');
  assert.equal(calls.filter((call) => call.method === 'context.preview').length, 4, 'a settled call is never reused');
});

test('preview sends the stored calibration and omits an invalid or missing one', async () => {
  const calibration = {
    provider_tokens: 150000, estimate_tokens: 110000, engine: 'ninfer', model: 'qwen3.8', estimator: 'CharEstimationBackend',
  };
  const { service, calls, session } = fixture();
  session.context_usage = { version: 1, used_tokens: 150000, context_window: 262144, compact_threshold_tokens: 0,
    model: 'qwen3.8', usage_source: 'provider', updated_at: '2026-10-20T12:00:00.000Z', calibration };
  const previews = () => calls.filter((call) => call.method === 'context.preview');
  await previewContext(service, 's1');
  assert.deepEqual(previews().at(-1).params.context_calibration, calibration);

  session.updated_at = 'changed-1';
  session.context_usage = { ...session.context_usage, calibration: { ...calibration, estimate_tokens: 0 } };
  await previewContext(service, 's1');
  assert.equal(previews().length, 2);
  assert.equal(Object.hasOwn(previews().at(-1).params, 'context_calibration'), false);

  session.updated_at = 'changed-2';
  delete session.context_usage;
  await previewContext(service, 's1');
  assert.equal(previews().length, 3);
  assert.equal(Object.hasOwn(previews().at(-1).params, 'context_calibration'), false);
});

test('row 69: the primary chat preview mirrors session_role and the profile overview block', async () => {
  const { service, calls, session } = fixture();
  const previews = () => calls.filter((call) => call.method === 'context.preview');
  await previewContext(service, 's1');
  assert.equal(Object.hasOwn(previews().at(-1).params, 'session_role'), false);
  assert.equal(previews().at(-1).params.context_blocks.some((block) => block.kind === 'profile_overview'), false);

  session.session_role = 'primary';
  session.updated_at = 'primary-1';
  service.getSessionDirectory = () => ({ list: () => ({ ok: true, scope_kind: 'profile', truncated: false, rows: [] }) });
  await previewContext(service, 's1');
  const params = previews().at(-1).params;
  assert.equal(params.session_role, 'primary');
  assert.equal(params.context_blocks.at(-1).kind, 'profile_overview');
  assert.match(params.context_blocks.at(-1).content, /^## Profile Overview\n/);

  service.featureFlags = { primary_chat: false };
  session.updated_at = 'primary-2';
  await previewContext(service, 's1');
  assert.equal(Object.hasOwn(previews().at(-1).params, 'session_role'), false);
  assert.equal(previews().at(-1).params.context_blocks.some((block) => block.kind === 'profile_overview'), false);
});

test('row 242: the preview ships the send\'s canonical tool rows, so a tool_search load reaches the sidecar', async () => {
  const { service, calls, session } = fixture();
  const metadata = { kind: 'tool_search_result', discovered_tools: ['image_generate'] };
  session.messages = [
    { id: 'u1', role: 'user', content: 'Make an image.' },
    { id: 't1', role: 'tool', kind: 'tool_result', content: 'long prose the sidecar never reads',
      tool_result: { call_id: 'call_ts', tool_name: 'tool_search', output: 'Loaded.', metadata } },
    { id: 'a1', role: 'assistant', content: 'Done.' },
  ];
  await previewContext(service, 's1');
  const { params } = calls.find((call) => call.method === 'context.preview');
  assert.deepEqual(params.canonical_session_messages, [
    { id: 't1', kind: 'tool_result', role: 'tool', tool_result: { tool_name: 'tool_search', metadata } },
  ]);
  assert.equal(params.messages.some((message) => message.role === 'tool' && message.name === 'tool_search'), true,
    'the provider rows are unchanged beside it');
});

test('row 242: a compaction snapshot hides rows from the provider history, never from the canonical rows', async () => {
  const { buildAutomaticCompactionSnapshot } = require('../services/backend/session-compaction-snapshot');
  const { service, calls, session } = fixture();
  const metadata = { kind: 'tool_search_result', discovered_tools: ['image_generate'] };
  session.messages = [
    { id: 'u1', role: 'user', content: 'Make an image.' },
    { id: 't1', role: 'tool', kind: 'tool_result', content: 'x',
      tool_result: { call_id: 'call_ts', tool_name: 'tool_search', output: 'Loaded.', metadata } },
    { id: 'u2', role: 'user', content: 'Thanks.' },
  ];
  service.featureFlags = { context_compaction: true };
  session.compaction_snapshot = buildAutomaticCompactionSnapshot({
    summaryMessage: { role: 'system', content: '## Compacted Conversation Summary\nThe user asked for an image.' },
    tokensBefore: 900, tokensAfter: 100, boundaryMessageId: 't1', boundaryMessageCount: 2,
  });
  assert.ok(session.compaction_snapshot, 'the fixture snapshot is valid');
  await previewContext(service, 's1');
  const { params } = calls.find((call) => call.method === 'context.preview');
  assert.equal(params.messages.some((message) => message.name === 'tool_search'), false, 'the provider history no longer holds the load');
  assert.deepEqual(params.canonical_session_messages.map((message) => message.id), ['t1']);
});

test('row 242: only tool_search rows ride the preview, so a long tool history never makes it large', async () => {
  const { service, calls, session } = fixture();
  const metadata = { kind: 'tool_search_result', discovered_tools: ['image_generate'] };
  session.messages = [
    ...Array.from({ length: 24 }, (_unused, index) => ({
      id: `t${index}`, role: 'tool', kind: 'tool_result', content: 'x',
      tool_result: { call_id: `call_${index}`, tool_name: 'read_file', output: 'x', metadata: { snapshot: 'y'.repeat(512 * 1024) } },
    })),
    { id: 'ts', role: 'tool', kind: 'tool_result', content: 'x', tool_result: { call_id: 'call_ts', tool_name: 'tool_search', output: 'Loaded.', metadata } },
  ];
  const result = await previewContext(service, 's1');
  assert.equal(result.status, 'estimated');
  const { params } = calls.find((call) => call.method === 'context.preview');
  assert.deepEqual(params.canonical_session_messages.map((row) => row.id), ['ts']);
  assert.ok(Buffer.byteLength(JSON.stringify(params.canonical_session_messages), 'utf8') < 1024);
});

test('row 230 R4: the IPC reply is the shared preview alone; the retired History-scope summary fields and module are gone', async () => {
  const { service } = fixture();
  service.sessionStore.getSession = () => assert.fail('the summary must not settle or write session state');
  const reply = await nextTurnContextSummary(service, 's1');
  assert.deepEqual(Object.keys(reply), ['preview']);
  assert.equal(reply.preview.status, 'estimated');
  assert.equal(reply.preview.used_tokens, 42);
  assert.deepEqual(await nextTurnContextSummary({ sessionStore: { peekSession: () => null } }, 'missing'),
    { preview: { status: 'unavailable', reason: 'session_not_found' } }, 'fails closed in the same shape');
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'services', 'backend', 'next-turn-context-summary.js')), false);
});

test('row 230 audit M6: Compact now reads the next request overhead from the preview, null when unavailable', async () => {
  const { nextRequestOverheadTokens } = require('../services/backend/context-preview');
  const { service } = fixture();
  service.sidecarClient.request = async () => ({ status: 'estimated', used_tokens: 15000, breakdown: { messages: 6000, tools: 6000 } });
  assert.equal(await nextRequestOverheadTokens(service, 's1'), 9000);
  service.sidecarClient.request = async () => ({ status: 'unavailable', reason: 'preview_unavailable' });
  service.sessionStore.peekSession = () => ({ messages: [], updated_at: 'changed' });
  assert.equal(await nextRequestOverheadTokens(service, 's1'), null);
});

test('row 230 audit L4: a saved compaction or a moved trim mark changes the preview key', () => {
  const { previewInputsKey } = require('../services/backend/context-preview');
  const service = {};
  const session = { project_id: 'p', updated_at: 'same', messages: [], run_mode: 'ask' };
  const before = previewInputsKey(service, session);
  session.compaction_snapshot = { created_at: '2026-12-09T10:00:00.000Z' };
  const afterSnapshot = previewInputsKey(service, session);
  assert.notEqual(afterSnapshot, before);
  session.context_usage = { tool_trim_mark: 'call_7' };
  assert.notEqual(previewInputsKey(service, session), afterSnapshot);
});

test('row 257: the preview policy of a helper session captures nothing; an ordinary chat still captures', async () => {
  const { service, calls, session } = fixture();
  service.configService = { getState: () => ({ memory: { useInChats: true } }) };
  session.session_type = 'helper';
  await previewContext(service, 's1');
  assert.equal(calls[0].params.memory_policy.capture, 'off');
  session.session_type = 'chat';
  session.updated_at = 'now-a-chat';
  await previewContext(service, 's1');
  assert.equal(calls.filter((call) => call.method === 'context.preview').at(-1).params.memory_policy.capture, 'auto');
});
