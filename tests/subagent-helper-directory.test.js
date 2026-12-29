'use strict';

// new-test-file: row 257 checkpoint 2A, a new module (a chat's helpers listed, read and messaged by helper session,
// with no live stream binding); subagent-control-service.test.js is at 588 lines and subagent-background-helpers.test.js
// covers only the live background helpers.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createSubagentControlService } = require('../services/backend/subagent-control-service');
const { buildRequestedSubagentControlCapabilities } = require('../services/backend/subagent-control-capabilities');
const { JENNY_SHELL_BRIDGE_DESCRIPTORS } = require('../services/ipc-contract');
const { CONTROL_METHODS } = require('../services/main/subagent-control-ipc');
const { UsageHistoryService } = require('../services/usage-history-service');
const { beginRuntimeInferenceInitialization, completeRuntimeInferenceInitialization } = require('../services/session-runtime/inference-protocol');

const wid = (n) => `childwork_${String(n).padStart(64, '0')}`;
const helperMeta = (parent, helperId) => ({ schema_version: 1, helper_id: helperId, parent_session_id: parent, root_run_id: 'r', depth: 1 });

// Chats `chat_a` and `chat_b`, helper sessions with their runtime work and transcripts, and a fake mail service.
function setup({ flags = {}, hostMode = 'desktop', message = true } = {}) {
  const sessions = new Map([
    ['chat_a', { id: 'chat_a', project_id: 'p1', root_id: 'r1', root_path: 'G:/proj1', title: 'A' }],
    ['chat_b', { id: 'chat_b', project_id: 'p2', root_id: 'r2', root_path: 'G:/proj2', title: 'B' }],
  ]);
  const records = new Map(); // work id -> record
  const transcripts = new Map(); // session id -> messages
  const events = [];
  const sent = [];
  const mail = { sendResult: () => ({ ok: true, operation: { state: 'delivered' } }) };
  const sidecarClient = { process: { pid: 1 }, connected: true, async request() { return { ok: true }; } };
  const tok = beginRuntimeInferenceInitialization(sidecarClient);
  completeRuntimeInferenceInitialization(sidecarClient, tok, {
    runtime_inference_admission_version: 1, subagent_control_version: 1,
    subagent_control_capabilities: { schema_version: 1, stop: true, message },
  }, { requestedSubagentControl: buildRequestedSubagentControlCapabilities(flags) });
  const backendService = {
    hostMode, featureFlags: flags, sidecarClient, activeStreams: new Map(),
    sessionStore: {
      getSession: (id) => sessions.get(id) || null,
      peekSessionSummary: (id) => sessions.get(id) || null,
      getSessionIds: () => [...sessions.keys()],
      listHelperSummaries: () => [...sessions.values()].filter((row) => row.session_type === 'helper').reverse(),
      peekSession: (id) => { const rows = transcripts.get(id); if (rows instanceof Error) throw rows; return sessions.has(id) ? { messages: rows || [] } : null; },
      listPromotedFrom: (origin) => [...sessions.values()].filter((s) => s.session_type !== 'helper' && s?.promoted_from?.origin_session_id === origin),
    },
    projectStore: { getProject: (id) => ({ id, root_id: id === 'p1' ? 'r1' : 'r2', root_path: id === 'p1' ? 'G:/proj1' : 'G:/proj2' }) },
    sessionRuntime: {
      store: {
        get: (id) => records.get(id) || null,
        listSummaries: ({ sessionId }) => ({ items: [...records.values()].filter((r) => r.session_id === sessionId).reverse(), next_cursor: null }),
        listRunSummaries: () => ({ items: [...records.values()].filter((r) => !['completed', 'failed', 'cancelled'].includes(r.status)), truncated: false }),
      },
      children: { isDetached: (record) => record?.detached === true },
    },
    chatMessages: {
      prepare: async (req) => { sent.push(req); return { ok: true, operation_id: `op_${sent.length}` }; },
      send: async () => mail.sendResult(),
      onMailChanged: () => () => {},
    },
  };
  const service = createSubagentControlService({ backendService, emit: (event) => events.push(event) });
  let n = 0;
  // `id` is also the work id of a helper with a valid child work id (`wid(n)`).
  const addHelper = (id, parent, { title = `Helper ${id}`, status = 'running', cancel = false, recovery = null, reason = '', detached = false,
    withWork = true, helperId = wid(n + 1), messages = [], extra = {}, turnId = `turn_${id}`, call = null } = {}) => {
    n += 1;
    sessions.set(id, { id, session_type: 'helper', title, project_id: 'p1', helper_meta: helperMeta(parent, helperId),
      updated_at: `2026-12-20T10:00:${String(n).padStart(2, '0')}Z`, last_model_used: 'glimmer-1.5', reasoning_effort: 'low', ...extra });
    transcripts.set(id, messages);
    if (withWork) {
      records.set(helperId, { work_id: helperId, session_id: id, turn_id: turnId, status, created_at: `2026-12-20T09:00:${String(n).padStart(2, '0')}Z`,
        updated_at: `2026-12-20T09:30:${String(n).padStart(2, '0')}Z`, detached,
        ...(cancel ? { control_request: { kind: 'cancel', reason: 'owner_stopped' } } : {}),
        ...(recovery ? { recovery: { kind: recovery } } : {}), ...(reason ? { transition: { reason } } : {}),
        input: { kind: 'child_chat', request: { runtimeHelper: call || { tool_call_id: 'call_1', ordinal: 2 } } } });
    }
    return helperId;
  };
  return { service, backendService, sessions, records, transcripts, events, sent, mail, addHelper,
    ids: (res) => res.helpers.map((row) => row.helperSessionId) };
}

const tool = (name, summary, status = 'done') => ({ role: 'assistant', kind: 'tool_use', tool_call: { tool_name: name, summary, status } });

test('listHelpers returns the chat\'s helpers newest first, settled ones included, and excludes a foreign chat\'s helper and an ordinary chat', () => {
  const h = setup();
  h.addHelper('h_done', 'chat_a', { status: 'completed' });
  h.addHelper('h_run', 'chat_a', { title: 'Read\u0007 the \u202elogs' });
  h.addHelper('h_other', 'chat_b');
  assert.deepEqual(h.ids(h.service.listHelpers({ sessionId: 'chat_a' })), ['h_run', 'h_done']);
  assert.deepEqual(h.ids(h.service.listHelpers({ sessionId: 'chat_b' })), ['h_other']);
  const [row] = h.service.listHelpers({ sessionId: 'chat_a' }).helpers;
  assert.deepEqual(row, { helperSessionId: 'h_run', workId: wid(2), title: 'Read the logs', state: 'running', background: false,
    model: 'glimmer-1.5', provider: null, effort: 'low', startedAt: '2026-12-20T09:00:02Z', endedAt: null, lastStep: null, partial: false,
    terminalReason: '', toolCallId: 'call_1', ordinal: 2, promotedChatId: '', promotedAt: null,
    helperId: wid(2), attempt: 1, pruned: false, write: null, approval: null });
  assert.deepEqual(h.service.listHelpers({ sessionId: 'chat_none' }), { ok: true, helpers: [] });
  assert.deepEqual(h.service.listHelpers({ sessionId: 'h_run' }), { ok: true, helpers: [] }, 'a helper session has no helpers');
});

test('listHelpers is bounded at 64 entries', () => {
  const h = setup();
  for (let i = 0; i < 70; i += 1) h.addHelper(`h_${i}`, 'chat_a', { status: 'completed' });
  const { helpers } = h.service.listHelpers({ sessionId: 'chat_a' });
  assert.equal(helpers.length, 64);
  assert.equal(helpers[0].helperSessionId, 'h_69');
});

test('listHelpers maps the runtime work to one state, a terminal reason and an end time', () => {
  const h = setup();
  h.addHelper('h_unknown', 'chat_a', { withWork: false });
  h.addHelper('h_queued', 'chat_a', { status: 'pending' });
  h.addHelper('h_paused', 'chat_a', { status: 'paused' });
  h.addHelper('h_run', 'chat_a');
  h.addHelper('h_stopping', 'chat_a', { cancel: true });
  h.addHelper('h_done', 'chat_a', { status: 'completed' });
  h.addHelper('h_failed', 'chat_a', { status: 'failed', reason: 'model_error' });
  h.addHelper('h_lost', 'chat_a', { status: 'failed', reason: 'sidecar_lost' });
  h.addHelper('h_restart', 'chat_a', { status: 'paused', recovery: 'restart_paused' });
  h.addHelper('h_owner', 'chat_a', { status: 'cancelled', reason: 'owner_stopped' });
  h.addHelper('h_odd', 'chat_a', { status: 'cancelled', reason: 'something_else' });
  h.addHelper('h_attention', 'chat_a', { status: 'needs_attention' });
  const by = Object.fromEntries(h.service.listHelpers({ sessionId: 'chat_a' }).helpers.map((row) => [row.helperSessionId, row]));
  const states = Object.fromEntries(Object.entries(by).map(([id, row]) => [id, row.state]));
  assert.deepEqual(states, { h_unknown: 'unknown', h_queued: 'queued', h_paused: 'queued', h_run: 'running', h_stopping: 'stopping',
    h_done: 'completed', h_failed: 'failed', h_lost: 'interrupted', h_restart: 'restart_paused', h_owner: 'cancelled', h_odd: 'cancelled',
    h_attention: 'needs_attention' });
  assert.equal(by.h_owner.terminalReason, 'owner_stopped');
  assert.equal(by.h_odd.terminalReason, '', 'an unlisted reason is not passed on');
  assert.equal(by.h_failed.terminalReason, '');
  assert.deepEqual([by.h_done.endedAt, by.h_run.endedAt, by.h_unknown.endedAt, by.h_unknown.startedAt], ['2026-12-20T09:30:06Z', null, null, null]);
  assert.equal(by.h_unknown.workId, wid(1), 'the helper meta names the work even when the runtime has none');
});

test('listHelpers marks a background helper, live or settled, and reads a runtime that cannot answer as foreground', () => {
  const h = setup();
  h.addHelper('h_fg', 'chat_a');
  h.addHelper('h_bg', 'chat_a', { detached: true });
  h.addHelper('h_bg_done', 'chat_a', { status: 'completed', detached: true });
  const bg = Object.fromEntries(h.service.listHelpers({ sessionId: 'chat_a' }).helpers.map((row) => [row.helperSessionId, row.background]));
  assert.deepEqual(bg, { h_fg: false, h_bg: true, h_bg_done: true });
  h.backendService.sessionRuntime.children.isDetached = () => { throw new Error('unreadable'); };
  assert.equal(h.service.listHelpers({ sessionId: 'chat_a' }).helpers.every((row) => row.background === false), true);
});

test('listHelpers reads a transcript for a last step only for unfinished helpers and the 8 newest finished ones, and falls back per helper when the open page is truncated', () => {
  const h = setup();
  const reads = [];
  const peek = h.backendService.sessionStore.peekSession;
  h.backendService.sessionStore.peekSession = (id) => { if (id !== 'chat_a') reads.push(id); return peek(id); };
  for (let i = 0; i < 10; i += 1) h.addHelper(`h_done_${i}`, 'chat_a', { status: 'completed', messages: [tool('read_file', 'a.js')] });
  h.addHelper('h_run', 'chat_a', { messages: [tool('grep', 'one'), tool('read_file', 'b.js'), { role: 'assistant', content: 'x' }] });
  const { helpers } = h.service.listHelpers({ sessionId: 'chat_a' });
  assert.equal(reads.length, 9, 'the running helper and 8 settled ones');
  assert.deepEqual(helpers[0].lastStep, { tool: 'read_file', summary: 'b.js' });
  assert.deepEqual(helpers.slice(1, 9).map((row) => row.lastStep?.tool), Array(8).fill('read_file'));
  assert.deepEqual(helpers.slice(9).map((row) => row.lastStep), [null, null]);
  h.backendService.sessionRuntime.store.listRunSummaries = () => ({ items: [], truncated: true });
  assert.equal(h.service.listHelpers({ sessionId: 'chat_a' }).helpers[0].state, 'running', 'each helper is read on its own');
  // A helper whose meta names no valid work id is found through its session's newest work.
  h.addHelper('h_meta', 'chat_a', { helperId: 'w' });
  const found = h.service.listHelpers({ sessionId: 'chat_a' }).helpers[0];
  assert.deepEqual([found.helperSessionId, found.state, found.workId], ['h_meta', 'running', 'w']);
});

test('listHelpers hands on what the chat keeps of its deleted helpers, and a promoted writer of either kind is unknown', () => {
  const h = setup();
  const peek = h.backendService.sessionStore.peekSession;
  assert.equal('deletedPaths' in h.service.listHelpers({ sessionId: 'chat_a' }), false);
  h.backendService.sessionStore.peekSession = (id) => (id === 'chat_a' ? { messages: [], helper_paths: { paths: ['a.js'], paths_cut: true } } : peek(id));
  const answer = h.service.listHelpers({ sessionId: 'chat_a' });
  assert.deepEqual([answer.deletedPaths, answer.deletedPathsCut], [['a.js'], true]);
});

test('listHelpers and getHelperDetail refuse a closed-schema violation, and answer disabled when disposed or hosted', () => {
  const h = setup();
  for (const raw of [undefined, null, 'chat_a', {}, { sessionId: '' }, { sessionId: 7 }, { sessionId: 'chat_a', extra: 1 }, { sessionId: ' chat_a' }]) {
    assert.deepEqual(h.service.listHelpers(raw), { ok: false, reason: 'invalid' }, JSON.stringify(raw));
  }
  for (const raw of [undefined, {}, { sessionId: 'chat_a' }, { helperSessionId: 'h' }, { sessionId: 'chat_a', helperSessionId: 'h', extra: 1 },
    { sessionId: 'chat_a', helperSessionId: 7 }]) {
    assert.deepEqual(h.service.getHelperDetail(raw), { ok: false, reason: 'invalid' }, JSON.stringify(raw));
  }
  const hosted = setup({ hostMode: 'server' });
  const disabled = { ok: false, reason: 'disabled' };
  assert.deepEqual(hosted.service.listHelpers({ sessionId: 'chat_a' }), disabled);
  assert.deepEqual(hosted.service.getHelperDetail({ sessionId: 'chat_a', helperSessionId: 'h' }), disabled);
  h.service.dispose();
  assert.deepEqual(h.service.listHelpers({ sessionId: 'chat_a' }), disabled);
  assert.deepEqual(h.service.getHelperDetail({ sessionId: 'chat_a', helperSessionId: 'h' }), disabled);
});

test('getHelperDetail takes a finished helper\'s tokens from the usage history, never a running one\'s', () => {
  const h = setup();
  const history = h.backendService.usageHistory = new UsageHistoryService({});
  const record = (id, tokens) => history.recordTurnUsage(id, { input_tokens: tokens, output_tokens: 1, total_tokens: tokens + 1, provider: 'local', model: 'glimmer' }, { streamId: `s-${id}-${tokens}` });
  for (const [id, tokens] of [['h1', 100], ['h1', 200], ['h2', 300], ['chat_a', 400]]) assert.equal(record(id, tokens).recorded, true);
  const messages = [{ role: 'user', content: 'Find it.' }, { role: 'assistant', turn_id: 'turn_h1', content: 'Done.' }];
  h.addHelper('h1', 'chat_a', { messages, status: 'completed' });
  h.addHelper('h2', 'chat_a', { messages, status: 'running' });
  const usage = (id) => h.service.getHelperDetail({ sessionId: 'chat_a', helperSessionId: id }).helper.usage;
  assert.deepEqual(usage('h1'), { input_tokens: 200, output_tokens: 1, total_tokens: 201, provider: 'local', model: 'glimmer' }, 'its own newest turn');
  assert.equal(usage('h2'), null, 'an earlier attempt\'s tokens are not this one\'s');
});

test('getHelperDetail returns the prompt, steps, answer and usage, each bounded and cleaned', () => {
  const h = setup();
  const answerRows = [{ role: 'assistant', turn_id: 'turn_h1', content: 'First part.' }, { role: 'assistant', turn_id: 'turn_h1', content: 'Second part.' },
    { role: 'assistant', turn_id: 'turn_other', content: 'Another turn.' }];
  const messages = [{ role: 'user', content: `Find\u0007 the bug ${'x'.repeat(3000)}` },
    ...Array.from({ length: 25 }, (_v, i) => tool(`tool_${i}`, `step ${i}`)), ...answerRows,
    { role: 'assistant', turn_id: 'turn_h1', content: 'Done.', usage: { input_tokens: 10, output_tokens: 5, total_tokens: -1, provider: 'llama-server',
      model: 'glimmer-1.5', secret: 'no', prompt_tokens: 3 } }];
  h.addHelper('h1', 'chat_a', { messages, status: 'completed' });
  const res = h.service.getHelperDetail({ sessionId: 'chat_a', helperSessionId: 'h1' });
  assert.equal(res.ok, true);
  const { helper } = res;
  assert.equal(helper.helperSessionId, 'h1');
  assert.equal(helper.state, 'completed');
  assert.deepEqual([helper.prompt.truncated, helper.prompt.text.length, helper.prompt.text.includes('\u0007')], [true, 2000, false]);
  assert.deepEqual([helper.steps.length, helper.stepCount, helper.steps[0].tool_name, helper.steps.at(-1).tool_name], [20, 25, 'tool_5', 'tool_24']);
  assert.deepEqual(helper.lastStep, { tool: 'tool_24', summary: 'step 24' });
  assert.deepEqual([helper.answer, helper.answerTruncated], ['First part.\n\nSecond part.\n\nDone.', false]);
  assert.deepEqual(helper.usage, { input_tokens: 10, output_tokens: 5, provider: 'llama-server', model: 'glimmer-1.5' });
  const rowKeys = Object.keys(h.service.listHelpers({ sessionId: 'chat_a' }).helpers[0]);
  assert.deepEqual(Object.keys(helper).slice(0, rowKeys.length), rowKeys, 'the detail leads with the row');
});

test('getHelperDetail cuts a long answer, reads the last assistant message when the turn is unknown, and has nulls for a helper with no transcript', () => {
  const h = setup();
  h.addHelper('h_long', 'chat_a', { messages: [{ role: 'assistant', turn_id: 'turn_h_long', content: `${'a'.repeat(32100)}` }], status: 'completed' });
  const long = h.service.getHelperDetail({ sessionId: 'chat_a', helperSessionId: 'h_long' }).helper;
  assert.deepEqual([long.answer.length, long.answerTruncated], [32000, true]);
  h.addHelper('h_nowork', 'chat_a', { withWork: false, messages: [{ role: 'assistant', content: 'old' }, { role: 'assistant', content: 'newest' }] });
  const unknown = h.service.getHelperDetail({ sessionId: 'chat_a', helperSessionId: 'h_nowork' }).helper;
  assert.deepEqual([unknown.state, unknown.answer], ['unknown', 'newest']);
  h.addHelper('h_empty', 'chat_a');
  assert.deepEqual(h.service.getHelperDetail({ sessionId: 'chat_a', helperSessionId: 'h_empty' }).helper,
    { ...h.service.listHelpers({ sessionId: 'chat_a' }).helpers[0], prompt: null, steps: [], stepCount: 0, answer: null, answerTruncated: false, usage: null,
      failure: null, lastNote: '', toolCounts: {}, lastCall: null });
});

test('getHelperDetail answers the same not_found for an unknown id, an ordinary chat and another chat\'s helper, and unavailable for an unreadable store', () => {
  const h = setup();
  h.addHelper('h_b', 'chat_b');
  h.addHelper('h_a', 'chat_a');
  const notFound = { ok: false, reason: 'not_found' };
  for (const helperSessionId of ['h_missing', 'chat_b', 'chat_a', 'h_b']) {
    assert.deepEqual(h.service.getHelperDetail({ sessionId: 'chat_a', helperSessionId }), notFound, helperSessionId);
  }
  const logs = [];
  const logged = createSubagentControlService({ backendService: h.backendService, log: (...args) => logs.push(args) });
  h.transcripts.set('h_a', new Error('secret title'));
  assert.deepEqual(logged.getHelperDetail({ sessionId: 'chat_a', helperSessionId: 'h_a' }), { ok: false, reason: 'unavailable' });
  assert.deepEqual(logs, [['WARN', 'subagent.helper_detail_failed', {}]], 'nothing but the event is logged');
  logged.dispose();
});

const msg = (over = {}) => ({ sessionId: 'chat_a', helperSessionId: 'h_a', actionId: 'act_1', text: 'Check the logs too.', ...over });

test('messageHelper sends the owner message as mail, keys the receipt by the work id and pushes a messages event', async () => {
  const h = setup();
  h.addHelper('h_a', 'chat_a', { extra: { provider: 'llama-server' } });
  const out = await h.service.messageHelper(msg());
  assert.deepEqual([out.ok, out.status, out.attemptId, out.actionId, out.provider, out.model], [true, 'queued', wid(1), 'act_1', 'llama-server', 'glimmer-1.5']);
  assert.deepEqual([out.receipt.action_id, out.receipt.status, out.receipt.sender, out.receipt.excerpt, 'counted' in out.receipt], ['act_1', 'queued', 'owner', 'Check the logs too.', false]);
  assert.deepEqual([h.sent[0].source_session_id, h.sent[0].destination_session_id, h.sent[0].body], ['chat_a', 'h_a', 'Check the logs too.']);
  const event = h.events.find((e) => e.kind === 'messages');
  assert.deepEqual([event.sessionId, event.attemptId, event.messages.map((m) => m.status)], ['chat_a', wid(1), ['queued']]);
  assert.deepEqual(h.service.listMessages({ sessionId: 'chat_a', attemptId: wid(1) }).messages.map((m) => m.action_id), ['act_1']);
  assert.deepEqual(h.service.listMessages({ sessionId: 'chat_b', attemptId: wid(1) }), { ok: false, reason: 'session_mismatch' });
});

test('messageHelper maps an unknown send to delivery_unknown and a rejected one to not_delivered with its reason', async () => {
  const h = setup();
  h.addHelper('h_a', 'chat_a');
  h.mail.sendResult = () => ({ ok: false, reason: 'unavailable' });
  const unknown = await h.service.messageHelper(msg());
  assert.deepEqual([unknown.ok, unknown.status, unknown.receipt.status], [false, 'delivery_unknown', 'delivery_unknown']);
  h.mail.sendResult = () => ({ ok: false, reason: 'recipient_closed' });
  const rejected = await h.service.messageHelper(msg({ actionId: 'act_2' }));
  assert.deepEqual([rejected.ok, rejected.status, rejected.reason], [false, 'not_delivered', 'recipient_closed']);
});

test('messageHelper refuses with the reason: capability, not found, finished, stopping; and validates the payload', async () => {
  const h = setup();
  h.addHelper('h_a', 'chat_a');
  h.addHelper('h_done', 'chat_a', { status: 'completed' });
  h.addHelper('h_none', 'chat_a', { withWork: false });
  h.addHelper('h_stop', 'chat_a', { cancel: true });
  h.addHelper('h_b', 'chat_b');
  const reasonOf = async (over) => { const res = await h.service.messageHelper(msg(over)); return [res.ok, res.status, res.reason]; };
  for (const helperSessionId of ['h_missing', 'chat_a', 'chat_b', 'h_b']) {
    assert.deepEqual(await reasonOf({ helperSessionId }), [false, 'not_delivered', 'not_found'], helperSessionId);
  }
  assert.deepEqual(await reasonOf({ helperSessionId: 'h_done' }), [false, 'not_delivered', 'helper_finished']);
  assert.deepEqual(await reasonOf({ helperSessionId: 'h_none' }), [false, 'not_delivered', 'helper_finished']);
  assert.deepEqual(await reasonOf({ helperSessionId: 'h_stop' }), [false, 'not_delivered', 'stopping']);
  assert.deepEqual(await reasonOf({ text: '   ' }), [false, 'not_delivered', 'empty_message']);
  assert.deepEqual(await reasonOf({ text: 'x'.repeat(4097) }), [false, 'not_delivered', 'message_too_large']);
  for (const over of [{ extra: 1 }, { actionId: '' }, { actionId: 7 }, { text: 7 }, { helperSessionId: '' }, { sessionId: undefined }]) {
    assert.deepEqual(await h.service.messageHelper({ ...msg(), ...over }), { ok: false, reason: 'invalid' }, JSON.stringify(over));
  }
  assert.deepEqual(await h.service.messageHelper(null), { ok: false, reason: 'invalid' });
  assert.equal(h.sent.length, 0, 'nothing was sent');
  const off = setup({ message: false });
  off.addHelper('h_a', 'chat_a');
  assert.deepEqual(await off.service.messageHelper(msg()).then((r) => [r.status, r.reason]), ['not_delivered', 'capability_disabled']);
});

test('messageHelper answers disabled when hosted or disposed', async () => {
  const hosted = setup({ hostMode: 'server' });
  assert.deepEqual(await hosted.service.messageHelper(msg()), { ok: false, reason: 'disabled' });
  const h = setup();
  h.addHelper('h_a', 'chat_a');
  h.service.dispose();
  assert.deepEqual(await h.service.messageHelper(msg()), { ok: false, reason: 'disabled' });
});

test('messageHelper replays an action id, joins one in flight, refuses a changed text, and caps owner messages at 8 even when sent at once', async () => {
  const h = setup();
  h.addHelper('h_a', 'chat_a');
  const first = await h.service.messageHelper(msg());
  assert.deepEqual(await h.service.messageHelper(msg()), first, 'a replayed action answers its earlier outcome');
  assert.equal(h.sent.length, 1);
  assert.deepEqual(await h.service.messageHelper(msg({ text: 'Something else.' })), { ok: false, status: 'rejected', reason: 'action_id_conflict' });
  // Six more at once, held in flight: seven places are taken. Two more sent together fit only once, and the same action
  // already in flight is joined, a different text for it conflicts.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const send = h.backendService.chatMessages.send;
  h.backendService.chatMessages.send = async (req) => { await gate; return send(req); };
  const burst = Array.from({ length: 6 }, (_v, i) => h.service.messageHelper(msg({ actionId: `burst_${i}`, text: `n${i}` })));
  const joined = h.service.messageHelper(msg({ actionId: 'burst_0', text: 'n0' }));
  assert.deepEqual(await h.service.messageHelper(msg({ actionId: 'burst_0', text: 'different' })), { ok: false, status: 'rejected', reason: 'action_id_conflict' });
  const pair = [h.service.messageHelper(msg({ actionId: 'pair_1', text: 'p1' })), h.service.messageHelper(msg({ actionId: 'pair_2', text: 'p2' }))];
  release();
  const results = await Promise.all([...burst, joined, ...pair]);
  assert.deepEqual(results.map((r) => r.status), [...Array(7).fill('queued'), 'queued', 'not_delivered']);
  assert.equal(results[8].reason, 'queue_full', 'the second of two concurrent sends at the limit is refused');
  assert.deepEqual(results[0], results[6], 'the repeat joined the first send');
  assert.equal(h.sent.length, 8, 'eight messages in all');
  assert.equal((await h.service.messageHelper(msg({ actionId: 'tenth', text: 'again' }))).reason, 'queue_full');
});

// Row 257 2F: a helper opened as a chat leaves a receipt row in its old chat's list.
test('listHelpers adds the chat\'s promoted helpers as receipt rows, newest first among the helpers and within the cap', () => {
  const h = setup();
  h.addHelper('h_old', 'chat_a', { status: 'completed' });
  const promotedWork = h.addHelper('h_new', 'chat_a', { status: 'completed' });
  const promote = (id, origin, at) => {
    const { helper_meta: meta, ...rest } = h.sessions.get(id);
    h.sessions.set(id, { ...rest, session_type: 'chat', title: 'Read\u0007 the logs',
      promoted_from: { helper_id: meta.helper_id, origin_session_id: origin, promoted_at: at } });
  };
  promote('h_new', 'chat_a', '2026-12-21T10:00:00Z');
  h.sessions.set('chat_c', { id: 'chat_c', session_type: 'chat', title: 'Other', promoted_from: { helper_id: wid(9), origin_session_id: 'chat_b', promoted_at: '2026-12-21T11:00:00Z' } });
  h.addHelper('h_live', 'chat_a', { extra: { updated_at: '2026-12-21T12:00:00Z' } });
  const rows = h.service.listHelpers({ sessionId: 'chat_a' }).helpers;
  assert.deepEqual(rows.map((row) => [row.helperSessionId, row.state, row.promotedChatId]),
    [['h_live', 'running', ''], ['h_new', 'promoted', 'h_new'], ['h_old', 'completed', '']]);
  const receipt = rows[1];
  assert.deepEqual([receipt.workId, receipt.title, receipt.background, receipt.toolCallId, receipt.ordinal], [promotedWork, 'Read the logs', false, 'call_1', 2]);
  assert.deepEqual([receipt.promotedAt, receipt.endedAt, rows[0].promotedAt, rows[2].promotedAt], ['2026-12-21T10:00:00Z', '2026-12-21T10:00:00Z', null, null],
    'a receipt ends when it was opened as a chat');
  assert.deepEqual(Object.keys(receipt), Object.keys(rows[0]), 'one row shape');
  assert.deepEqual(h.ids(h.service.listHelpers({ sessionId: 'chat_b' })), ['chat_c'], 'each chat sees only its own receipts');
  assert.equal(h.service.getHelperDetail({ sessionId: 'chat_a', helperSessionId: 'h_new' }).reason, 'not_found', 'a receipt has no live detail');
  for (let i = 0; i < 70; i += 1) h.addHelper(`h_more_${i}`, 'chat_a', { status: 'completed', extra: { updated_at: `2026-12-22T00:00:${String(i).padStart(2, '0')}Z` } });
  assert.equal(h.service.listHelpers({ sessionId: 'chat_a' }).helpers.length, 64);
});

test('the receipt of a writing helper says its edits are not known; a reading helper\'s does not', () => {
  const h = setup();
  const writer = h.addHelper('h_write', 'chat_a', { status: 'completed' });
  h.addHelper('h_read', 'chat_a', { status: 'completed' });
  h.records.get(writer).input.request.runtimeChildWrite = 'worktree';
  for (const id of ['h_write', 'h_read']) {
    const { helper_meta: meta, ...rest } = h.sessions.get(id);
    h.sessions.set(id, { ...rest, session_type: 'chat', promoted_from: { helper_id: meta.helper_id, origin_session_id: 'chat_a', promoted_at: '2026-12-21T10:00:00Z' } });
  }
  const rows = h.service.listHelpers({ sessionId: 'chat_a' }).helpers;
  assert.deepEqual(Object.fromEntries(rows.map((row) => [row.helperSessionId, row.editsUnknown === true])), { h_write: true, h_read: false });
});

test('the three methods have an IPC descriptor and a channel mapping that agree', () => {
  for (const name of ['listHelpers', 'getHelperDetail', 'messageHelper']) {
    assert.equal(CONTROL_METHODS[`subagentControl.${name}`], name);
    assert.equal(typeof JENNY_SHELL_BRIDGE_DESCRIPTORS[`subagentControl.${name}`], 'object', name);
  }
});

test('listHelpers reads a finished helper\'s work record once and keeps it; a live one is read each time', () => {
  const h = setup();
  const done = h.addHelper('h_done', 'chat_a', { status: 'completed' });
  const live = h.addHelper('h_run', 'chat_a');
  const reads = [];
  const get = h.backendService.sessionRuntime.store.get;
  h.backendService.sessionRuntime.store.get = (id) => { reads.push(id); return get(id); };
  h.service.listHelpers({ sessionId: 'chat_a' });
  h.service.listHelpers({ sessionId: 'chat_a' });
  assert.equal(reads.filter((id) => id === done).length, 1, 'a finished record never changes');
  assert.equal(reads.filter((id) => id === live).length, 2);
  assert.equal(h.service.listHelpers({ sessionId: 'chat_b' }).helpers.length, 0, 'a kept record is never served to another chat');
});

test('messageHelper: a helper that ends while the mail is sent gets a not_delivered receipt that holds no place', async () => {
  const h = setup();
  const work = h.addHelper('h_run', 'chat_a');
  h.mail.sendResult = () => { h.records.get(work).status = 'completed'; return { ok: true, operation: { state: 'delivered' } }; };
  const res = await h.service.messageHelper({ sessionId: 'chat_a', helperSessionId: 'h_run', actionId: 'a1', text: 'one more thing' });
  assert.deepEqual([res.ok, res.status, res.reason], [false, 'not_delivered', 'settled_before_inclusion']);
});

test('a helper that runs as a specialist carries its reference in the list and the detail; one that does not has no field', () => {
  const h = setup();
  h.addHelper('h_plain', 'chat_a', { status: 'completed' });
  h.addHelper('h_spec', 'chat_a', { status: 'completed' });
  h.sessions.get('h_spec').helper_meta.specialist_ref = 'project.reviewer';
  const by = Object.fromEntries(h.service.listHelpers({ sessionId: 'chat_a' }).helpers.map((row) => [row.helperSessionId, row]));
  assert.equal(by.h_spec.specialistRef, 'project.reviewer');
  assert.equal(Object.hasOwn(by.h_plain, 'specialistRef'), false);
  assert.equal(h.service.getHelperDetail({ sessionId: 'chat_a', helperSessionId: 'h_spec' }).helper.specialistRef, 'project.reviewer');
});

test('getHelperDetail: the report is the text after the last tool call, with its partial mark, note and tool counts; no transcript unless asked', () => {
  const h = setup();
  const row = (extra) => ({ role: 'assistant', turn_id: 'turn_h1', ...extra });
  const messages = [row({ content: 'Looking.' }), row(tool('read_file', 'a.js')), row({ content: '**PARTIAL**: ran out.\n\nBody.' })];
  h.addHelper('h1', 'chat_a', { messages, status: 'completed' });
  const ask = (extra = {}) => h.service.getHelperDetail({ sessionId: 'chat_a', helperSessionId: 'h1', ...extra }).helper;
  const plain = ask();
  assert.deepEqual([plain.answer, plain.partial, plain.lastNote, plain.toolCounts, plain.failure],
    ['**PARTIAL**: ran out.\n\nBody.', true, '**PARTIAL**: ran out.\n\nBody.', { read_file: 1 }, null]);
  assert.equal('transcript' in plain || 'transcriptDropped' in plain, false);
  assert.equal('transcript' in ask({ transcript: false }), false);
  const full = ask({ transcript: true });
  assert.deepEqual([full.transcript.map((e) => e.kind), full.transcriptDropped], [['text', 'tool', 'text'], 0]);
  assert.equal(h.service.listHelpers({ sessionId: 'chat_a' }).helpers[0].partial, true);
  for (const bad of [{ transcript: 'yes' }, { transcript: 1 }, { extra: true }]) {
    assert.deepEqual(h.service.getHelperDetail({ sessionId: 'chat_a', helperSessionId: 'h1', ...bad }), { ok: false, reason: 'invalid' });
  }
});

test('getHelperDetail: a failed helper gives its failure and is never partial; a live call is running', () => {
  const h = setup();
  h.addHelper('h_bad', 'chat_a', { status: 'failed', messages: [{ role: 'assistant', turn_id: 'turn_h_bad', content: 'PARTIAL: some' },
    { role: 'assistant', turn_id: 'turn_h_bad', content: '', status: 'runtime_error', stream_error: 'CMP-AI-0002 lost', error_code: 'CMP-AI-0002' }] });
  const failed = h.service.getHelperDetail({ sessionId: 'chat_a', helperSessionId: 'h_bad' }).helper;
  assert.deepEqual([failed.failure.kind, failed.failure.code, failed.partial], ['connection', 'CMP-AI-0002', false]);
  h.addHelper('h_lost', 'chat_a', { status: 'failed', reason: 'sidecar_lost', messages: [{ role: 'assistant', turn_id: 'turn_h_lost', content: '', error_code: 'CMP-AI-0002' }] });
  assert.equal(h.service.getHelperDetail({ sessionId: 'chat_a', helperSessionId: 'h_lost' }).helper.failure, null, 'interrupted keeps none');
  h.addHelper('h_run', 'chat_a', { messages: [{ role: 'assistant', turn_id: 'turn_h_run', kind: 'tool_use', tool_call: { call_id: 'c1', tool_name: 'grep_search' } }] });
  const live = h.service.getHelperDetail({ sessionId: 'chat_a', helperSessionId: 'h_run', transcript: true }).helper;
  assert.deepEqual([live.transcript[0].status, live.answer, live.partial], ['running', null, false]);
});
