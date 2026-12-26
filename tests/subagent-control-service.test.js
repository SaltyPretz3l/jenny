'use strict';

// Section A & B backend tests: capability negotiation, opaque live binding broker,
// authority checks, reused IDs, colliding clipped prefixes, disconnect (no cancelChatStream),
// write helper refusal, message validation/idempotency/receipts (row 257).

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSubagentControlService } = require('../services/backend/subagent-control-service');
const { MODEL_WAIT_HELPER_NOTICE_MS, createModelWaitClock, createModelWaitNotice } = require('../services/backend/managed-sidecar-model-wait');
const {
  buildRequestedSubagentControlCapabilities,
  intersectSubagentControlCapabilities,
} = require('../services/backend/subagent-control-capabilities');
const {
  beginRuntimeInferenceInitialization,
  completeRuntimeInferenceInitialization,
  negotiatedSubagentControlCapabilities,
} = require('../services/session-runtime/inference-protocol');
const { normalizeSubagentBatchReport } = require('../services/backend/subagent-report-metadata');
const { applyDelegateChildEvent } = require('../services/backend/delegate-active-turn-children');

function makeHarness({ flags = {}, ackCaps = { schema_version: 1, stop: true, message: true }, hostMode = 'desktop', connected = true } = {}) {
  const proc = { pid: 1234 };
  const requests = [];
  let cancelCalls = 0;
  let replyFn = async () => ({ ok: true, status: 'stopping' });
  const sidecarClient = {
    process: proc,
    connected,
    async request(method, params) {
      requests.push({ method, params });
      return replyFn(method, params);
    },
  };
  const requested = buildRequestedSubagentControlCapabilities(flags);
  const tok = beginRuntimeInferenceInitialization(sidecarClient);
  completeRuntimeInferenceInitialization(sidecarClient, tok, {
    runtime_inference_admission_version: 1,
    subagent_control_version: ackCaps ? 1 : undefined,
    subagent_control_capabilities: ackCaps,
  }, { requestedSubagentControl: requested });

  const sessions = new Map([
    ['s1', { id: 's1', project_id: 'p1', root_id: 'r1', root_path: 'G:/proj1' }],
    ['s2', { id: 's2', project_id: 'p2', root_id: 'r2', root_path: 'G:/proj2' }],
  ]);
  const projects = new Map([
    ['p1', { id: 'p1', root_id: 'r1', root_path: 'G:/proj1' }],
    ['p2', { id: 'p2', root_id: 'r2', root_path: 'G:/proj2' }],
  ]);
  const activeStreams = new Map([['str_1', {}], ['str_2', {}]]);
  const events = [];
  const backendService = {
    hostMode,
    featureFlags: flags,
    sidecarClient,
    activeStreams,
    sessionStore: { getSession: (id) => sessions.get(id) || null },
    projectStore: { getProject: (id) => projects.get(id) || null },
    cancelChatStream: () => { cancelCalls += 1; },
  };
  const service = createSubagentControlService({ backendService, emit: (e) => events.push(e) });
  return {
    service, backendService, sidecarClient, proc, requests, events, sessions, projects, activeStreams,
    setReply: (fn) => { replyFn = fn; },
    cancelCalls: () => cancelCalls,
  };
}

function childEvent(overrides = {}) {
  return {
    type: 'agent_status', streamId: 'str_1', sessionId: 's1', requestId: 'str_1',
    taskId: 'batch_1', taskType: 'sub_agent', source: 'delegate', status: 'running',
    toolCallId: 'call_1', childTaskId: 'batch_1:task:1', childAgentId: 'research@str_1:call_1:1',
    childLabel: 'Inspect settings', childTerminal: false, attemptId: 'att_1',
    helperId: 'hlp_1', childMode: 'read', provider: 'openai-compatible', model: 'qwen4',
    routeBound: true,
    ...overrides,
  };
}

test('capabilities intersect independently and reject old/hosted sidecars', () => {
  const req = buildRequestedSubagentControlCapabilities({ subagent_stop: true, subagent_message: false });
  assert.equal(req.stop, true);
  assert.equal(req.message, false);
  const ack = { schema_version: 1, stop: true, message: true };
  const merged = intersectSubagentControlCapabilities(req, ack);
  assert.equal(merged.stop, true);
  assert.equal(merged.message, false);
  assert.equal(intersectSubagentControlCapabilities(req, { schema_version: 1, stop: true, extra: true }).stop, false);
  assert.equal(intersectSubagentControlCapabilities(req, null).stop, false);

  const old = makeHarness({ ackCaps: null });
  assert.equal(negotiatedSubagentControlCapabilities(old.sidecarClient).stop, false);
  assert.equal(old.service.capabilitiesFor().stop, false);
});

test('opaque controlRef, wrong session, stale ref, reused IDs, colliding prefixes, write refusal', async (t) => {
  const h = makeHarness();
  t.after(() => h.service.dispose());

  // Two children with identical clipped 60-char prefix across reused task IDs in two turns.
  const longPrefix = 'A'.repeat(80);
  const e1 = h.service.observeAgentStatus({ streamId: 'str_1', resolvedSessionId: 's1', turnId: 't1' }, childEvent({
    attemptId: 'att_turn1', childLabel: `${longPrefix}1`,
  }));
  assert.ok(e1.controlRef.startsWith('scref_'));
  assert.equal(e1.canStop, true);

  // Renderer row ID cannot stop.
  const fake = await h.service.stopHelper({ sessionId: 's1', controlRef: 'batch_1:task:1', actionId: 'a1' });
  assert.equal(fake.ok, false);
  assert.equal(fake.reason, 'stale_or_unknown_target');

  // Wrong session rejected.
  const wrongSess = await h.service.stopHelper({ sessionId: 's2', controlRef: e1.controlRef, actionId: 'a2' });
  assert.equal(wrongSess.reason, 'session_mismatch');

  // Settle turn 1 -> ref retired; turn 2 reuses task_id/agent_id with new attempt_id.
  h.service.observeAgentStatus({ streamId: 'str_1', resolvedSessionId: 's1' }, childEvent({
    attemptId: 'att_turn1', childTerminal: true, status: 'completed',
  }));
  const e2 = h.service.observeAgentStatus({ streamId: 'str_2', resolvedSessionId: 's1', turnId: 't2' }, childEvent({
    streamId: 'str_2', attemptId: 'att_turn2', childLabel: `${longPrefix}2`,
  }));
  assert.notEqual(e2.controlRef, e1.controlRef);
  const stale = await h.service.stopHelper({ sessionId: 's1', controlRef: e1.controlRef, actionId: 'a3' });
  assert.equal(stale.reason, 'stale_or_unknown_target');

  // Write helper refused at service boundary even when forged.
  const ew = h.service.observeAgentStatus({ streamId: 'str_2', resolvedSessionId: 's1' }, childEvent({
    streamId: 'str_2', attemptId: 'att_w', childMode: 'write',
  }));
  assert.equal(ew.canStop, false);
  const stopW = await h.service.stopHelper({ sessionId: 's1', controlRef: ew.controlRef, actionId: 'aw' });
  assert.equal(stopW.ok, false);
  assert.equal(stopW.reason, 'write_helper_unsupported');
  assert.equal(h.requests.length, 0);
});

test('a helper that goes from queued to running says so once', (t) => {
  const h = makeHarness();
  t.after(() => h.service.dispose());
  for (const status of ['queued', 'running', 'running']) h.service.observeAgentStatus({ streamId: 'str_1', resolvedSessionId: 's1' }, childEvent({ attemptId: 'att_q', status }));
  assert.deepEqual(h.events.map((e) => [e.kind, e.binding?.status]), [['added', 'queued'], ['updated', 'running']]);
});

test('stop succeeds, prevents status revert, caches actionId, detects authority change & disconnect without cancelChatStream', async (t) => {
  const h = makeHarness();
  t.after(() => h.service.dispose());

  const e = h.service.observeAgentStatus({ streamId: 'str_1', resolvedSessionId: 's1' }, childEvent());
  const r1 = await h.service.stopHelper({ sessionId: 's1', controlRef: e.controlRef, actionId: 'act_1' });
  assert.equal(r1.ok, true);
  assert.equal(r1.status, 'stopping');
  assert.equal(h.requests.length, 1);

  // Duplicate click reuses cached outcome, does not re-send RPC.
  const r2 = await h.service.stopHelper({ sessionId: 's1', controlRef: e.controlRef, actionId: 'act_1' });
  assert.deepEqual(r2, r1);
  assert.equal(h.requests.length, 1);

  // Late running frame must not revert stopping -> running.
  const late = h.service.observeAgentStatus({ streamId: 'str_1', resolvedSessionId: 's1' }, childEvent({ status: 'running' }));
  assert.equal(late.status, 'stopping');

  // Disconnect on a second child marks uncertain and NEVER calls cancelChatStream.
  const e2 = h.service.observeAgentStatus({ streamId: 'str_1', resolvedSessionId: 's1' }, childEvent({ attemptId: 'att_2', childTaskId: 'batch_1:task:2' }));
  h.sidecarClient.connected = false;
  const disc = await h.service.stopHelper({ sessionId: 's1', controlRef: e2.controlRef, actionId: 'act_disc' });
  assert.equal(disc.status, 'unknown');
  assert.equal(h.cancelCalls(), 0);
  const live = h.service.listLive({ sessionId: 's1' }).bindings.find((b) => b.attemptId === 'att_2');
  assert.equal(live.uncertain, true);

  // Project root change invalidates live binding.
  h.sidecarClient.connected = true;
  h.projects.set('p1', { id: 'p1', root_id: 'r_NEW', root_path: 'G:/proj1-new' });
  const changed = await h.service.stopHelper({ sessionId: 's1', controlRef: e2.controlRef, actionId: 'act_chg' });
  assert.equal(changed.reason, 'authority_changed');
});

test('sendMessage validates bounds, attachments, route, queue cap, idempotency, receipts and report normalization', async (t) => {
  const h = makeHarness();
  t.after(() => h.service.dispose());

  let seq = 0;
  h.setReply(async () => ({ ok: true, status: 'queued', sequence: ++seq }));

  const unbound = h.service.observeAgentStatus({ streamId: 'str_1', resolvedSessionId: 's1' }, childEvent({
    attemptId: 'att_u', status: 'queued', routeBound: false,
  }));
  assert.equal(unbound.canMessage, false);
  const refUnbound = await h.service.sendMessage({ sessionId: 's1', controlRef: unbound.controlRef, actionId: 'm0', text: 'hi' });
  assert.equal(refUnbound.reason, 'route_unbound');

  const bound = h.service.observeAgentStatus({ streamId: 'str_1', resolvedSessionId: 's1' }, childEvent({
    attemptId: 'att_b', status: 'queued', routeBound: true,
  }));
  assert.equal(bound.canMessage, true);

  // Unknown key (attachment), empty, oversized (>4 KiB), route mismatch.
  assert.equal((await h.service.sendMessage({ sessionId: 's1', controlRef: bound.controlRef, actionId: 'm_a', text: 'hi', attachments: [] })).reason, 'invalid_params');
  assert.equal((await h.service.sendMessage({ sessionId: 's1', controlRef: bound.controlRef, actionId: 'm_e', text: '   ' })).reason, 'empty_message');
  assert.equal((await h.service.sendMessage({ sessionId: 's1', controlRef: bound.controlRef, actionId: 'm_big', text: 'x'.repeat(4097) })).reason, 'message_too_large');
  assert.equal((await h.service.sendMessage({ sessionId: 's1', controlRef: bound.controlRef, actionId: 'm_r', text: 'hi', expectedModel: 'other' })).reason, 'route_mismatch');

  // Fill 8 messages; duplicate #8 returns cached queued; #9 is refused queue_full.
  for (let i = 1; i <= 8; i += 1) {
    const res = await h.service.sendMessage({ sessionId: 's1', controlRef: bound.controlRef, actionId: `m_${i}`, text: `msg ${i}` });
    assert.equal(res.ok, true);
  }
  const dup8 = await h.service.sendMessage({ sessionId: 's1', controlRef: bound.controlRef, actionId: 'm_8', text: 'msg 8' });
  assert.equal(dup8.ok, true);
  const ninth = await h.service.sendMessage({ sessionId: 's1', controlRef: bound.controlRef, actionId: 'm_9', text: 'msg 9' });
  assert.equal(ninth.reason, 'queue_full');

  // Ack message 1 included, enrich tool result, normalize persisted report.
  h.service.observeMessageStatus({ resolvedSessionId: 's1' }, { attempt_id: 'att_b', action_ids: ['m_1'], status: 'included', iteration: 1 });
  const meta = {
    subagent_batch_report: {
      batch_id: 'b1', status: 'partial',
      tasks: [{
        task_id: 't1', status: 'cancelled', terminal_reason: 'owner_stopped', summary: 'Stopped by user.',
        attempt_id: 'att_b', evidence: [], tools_used: [], uncertainties: [],
      }],
    },
  };
  h.service.enrichToolResultMetadata({ resolvedSessionId: 's1' }, meta);
  const normalized = normalizeSubagentBatchReport(meta.subagent_batch_report);
  assert.equal(normalized.tasks[0].terminal_reason, 'owner_stopped');
  assert.equal(normalized.tasks[0].messages[0].status, 'included');
  assert.equal(normalized.tasks.length, 1);

  // delegate-active-turn-children keeps stopping against late running frame.
  let rows = applyDelegateChildEvent([], childEvent({ status: 'running' }), 100);
  rows = applyDelegateChildEvent(rows, childEvent({ status: 'stopping' }), 200);
  assert.equal(rows[0].status, 'stopping');
  assert.equal(applyDelegateChildEvent(rows, childEvent({ status: 'running' }), 300), null);
});

test('concurrent owner messages hold their place under the cap while delivering; a duplicate in flight is one message', async (t) => {
  const h = makeHarness();
  t.after(() => h.service.dispose());
  const gates = [];
  let seq = 0;
  h.setReply(() => new Promise((resolve) => { gates.push(() => resolve({ ok: true, status: 'queued', sequence: ++seq })); }));
  const bound = h.service.observeAgentStatus({ streamId: 'str_1', resolvedSessionId: 's1' }, childEvent({ attemptId: 'att_c', routeBound: true }));
  const send = (id, text = `msg ${id}`) => h.service.sendMessage({ sessionId: 's1', controlRef: bound.controlRef, actionId: id, text });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  for (let i = 1; i <= 7; i += 1) {
    const pending = send(`m_${i}`);
    await flush();
    gates.shift()();
    assert.equal((await pending).status, 'queued');
  }
  // Two sends start before either is delivered: one place is left, so the second is refused at once.
  const eighth = send('m_8');
  const ninth = send('m_9');
  const eighthAgain = send('m_8'); // the same action while it is in flight answers with that delivery
  const conflict = send('m_8', 'different text');
  assert.equal((await ninth).reason, 'queue_full');
  assert.equal((await conflict).reason, 'action_id_conflict');
  await flush();
  assert.equal(gates.length, 1, 'only one delivery reached the sidecar');
  gates.shift()();
  assert.equal((await eighth).status, 'queued');
  assert.deepEqual(await eighthAgain, await eighth);
  assert.equal((await send('m_10')).reason, 'queue_full');
  assert.equal(h.requests.filter((r) => r.params?.action === 'message').length, 8);
  // A refused delivery gives its place back.
  const h2 = makeHarness();
  t.after(() => h2.service.dispose());
  h2.setReply(async () => ({ ok: false, status: 'not_delivered', reason: 'helper_busy' }));
  const b2 = h2.service.observeAgentStatus({ streamId: 'str_1', resolvedSessionId: 's1' }, childEvent({ attemptId: 'att_d', routeBound: true }));
  const sends = Array.from({ length: 9 }, (_v, i) => h2.service.sendMessage({ sessionId: 's1', controlRef: b2.controlRef, actionId: `r_${i}`, text: 'x' }));
  const results = await Promise.all(sends);
  assert.equal(results.filter((r) => r.reason === 'queue_full').length, 1, 'nine at once: eight in flight, one refused');
  h2.setReply(async () => ({ ok: true, status: 'queued' }));
  assert.equal((await h2.service.sendMessage({ sessionId: 's1', controlRef: b2.controlRef, actionId: 'r_after', text: 'x' })).status, 'queued');
});

test('row 257 1D: an owner message to a unified helper goes to its session as mail, and a background hand-off keeps it queued', async (t) => {
  const h = makeHarness();
  t.after(() => h.service.dispose());
  const prepared = [];
  let running = true;
  const WORK_9 = `childwork_${'9'.repeat(64)}`;
  const work = { session_id: 'helper_s', input: { kind: 'child_chat',
    request: { runtimeHelper: { tool_call_id: 'call_1', parent_session_id: 's1', parent_request_id: 'str_1', ordinal: 1 } } } };
  h.backendService.sessionRuntime = { store: { get: (id) => (id === WORK_9 ? work : null) },
    hasSessionWork: (id) => id === 'helper_s' && running };
  const helperSummary = { id: 'helper_s', session_type: 'helper', helper_meta: { parent_session_id: 's1', helper_id: WORK_9 } };
  h.backendService.sessionStore.peekSessionSummary = (id) => (id === 'helper_s' ? helperSummary : null);
  h.backendService.sessionStore.listHelperSummaries = () => [helperSummary];
  h.backendService.chatMessages = {
    prepare: async (req) => { prepared.push(req); return { ok: true, operation_id: `op_${prepared.length}` }; },
    send: async () => ({ ok: true, operation: { state: 'delivered' } }),
    onMailChanged: () => () => {},
  };
  const ctx = { streamId: 'str_1', resolvedSessionId: 's1' };
  // As the sidecar sends it: a placeholder helper id first, the runtime child id after the spawn.
  const bound = h.service.observeAgentStatus(ctx, childEvent({ attemptId: 'att_u', helperId: 'hlp_placeholder' }));
  h.service.observeAgentStatus(ctx, childEvent({ attemptId: 'att_u', helperId: WORK_9 }));
  const sent = await h.service.sendMessage({ sessionId: 's1', controlRef: bound.controlRef, actionId: 'm_1', text: 'Look at the tests.' });
  assert.deepEqual([sent.ok, sent.status], [true, 'queued']);
  assert.equal(h.requests.length, 0, 'nothing went to the sidecar queue the helper never reads');
  assert.deepEqual(Object.keys(prepared[0]).sort(), ['body', 'destination_session_id', 'gesture_id', 'schema_version', 'source_session_id']);
  assert.deepEqual([prepared[0].source_session_id, prepared[0].destination_session_id, prepared[0].body], ['s1', 'helper_s', 'Look at the tests.']);
  // The parent's wait hands the helper off to the background: its mail can still be read.
  h.service.observeAgentStatus(ctx, childEvent({ attemptId: 'att_u', helperId: WORK_9, status: 'background', childTerminal: true }));
  assert.equal(h.service.listMessages({ sessionId: 's1', attemptId: 'att_u' }).messages[0].status, 'queued');
  // Row 257 1F: a helper still queued for a lane carries the placeholder id; it is found by its call and task.
  const queued = h.service.observeAgentStatus(ctx, childEvent({ attemptId: 'att_q', helperId: 'hlp_queued' }));
  const early = await h.service.sendMessage({ sessionId: 's1', controlRef: queued.controlRef, actionId: 'm_q', text: 'Early note.' });
  assert.deepEqual([early.ok, early.status, prepared.at(-1).destination_session_id, h.requests.length], [true, 'queued', 'helper_s', 0]);
  // An in-process helper (no runtime work: another task of the call) keeps the sidecar path.
  const legacy = h.service.observeAgentStatus(ctx, childEvent({ attemptId: 'att_l', helperId: 'hlp_1',
    childTaskId: 'batch_1:task:2', childAgentId: 'research@str_1:call_1:2' }));
  h.setReply(async () => ({ ok: true, status: 'queued', sequence: 1 }));
  await h.service.sendMessage({ sessionId: 's1', controlRef: legacy.controlRef, actionId: 'm_2', text: 'hi' });
  assert.deepEqual(h.requests.map((request) => request.params.action), ['message']);
  // Row 257 1F: a unified helper whose session cannot be proved is refused; it never falls back to the queue.
  const orphan = h.service.observeAgentStatus(ctx, childEvent({ attemptId: 'att_o', helperId: `childwork_${'c'.repeat(64)}` }));
  const refused = await h.service.sendMessage({ sessionId: 's1', controlRef: orphan.controlRef, actionId: 'm_3', text: 'hi' });
  assert.deepEqual([refused.ok, refused.status, h.requests.length], [false, 'not_delivered', 1]);
  running = false;
  assert.equal(typeof h.service.noteHelperEnded, 'function');
  // A final receipt never moves back to queued, whatever reports it next.
  const status = (value) => h.service.observeMessageStatus({}, { session_id: 's1', attempt_id: 'att_u', status: value, action_ids: ['m_1'] });
  status('not_delivered');
  status('queued');
  assert.equal(h.service.listMessages({ sessionId: 's1', attemptId: 'att_u' }).messages[0].status, 'not_delivered');
});

test('row 257 1D: a helper message first reported as delivery_unknown turns queued once it lands in the helper\'s inbox', async (t) => {
  const { emptyMail, iso, makeInbox, makeOutbox } = require('./helpers/session-mail-fixtures');
  const h = makeHarness();
  t.after(() => h.service.dispose());
  const work = { session_id: 'helper_s', input: { kind: 'child_chat',
    request: { runtimeHelper: { tool_call_id: 'call_1', parent_session_id: 's1' } } } };
  const WORK_K = `childwork_${'7'.repeat(64)}`;
  h.backendService.sessionRuntime = { store: { get: (id) => (id === WORK_K ? work : null) }, hasSessionWork: () => true };
  h.backendService.sessionStore.peekSessionSummary = (id) => (id === 'helper_s'
    ? { id, session_type: 'helper', helper_meta: { parent_session_id: 's1' } } : null);
  const op = makeOutbox(1, { state: 'pending', send_requested_at: iso(), authorization_id: '00000000-0000-4000-8000-000000000007' });
  let listener = null;
  h.backendService.chatMessages = {
    prepare: async () => ({ ok: true, operation_id: op.operation_id }),
    send: async () => ({ ok: true, operation: { state: 'pending' } }),
    onMailChanged: (fn) => { listener = fn; return () => {}; },
  };
  const ctx = { streamId: 'str_1', resolvedSessionId: 's1' };
  const bound = h.service.observeAgentStatus(ctx, childEvent({ attemptId: 'att_k', helperId: WORK_K }));
  const sent = await h.service.sendMessage({ sessionId: 's1', controlRef: bound.controlRef, actionId: 'm_k', text: 'Note.' });
  assert.equal(sent.status, 'delivery_unknown');
  // The retried write lands: the parent's outbox says delivered and the helper's inbox holds it, unread.
  const delivered = { ...op, state: 'delivered', delivered_at: iso(), destination_receipt_id: '00000000-0000-4000-8000-000000000008' };
  h.sessions.set('s1', { ...h.sessions.get('s1'), session_mail: emptyMail({ outbox: [delivered] }) });
  h.sessions.set('helper_s', { id: 'helper_s', session_mail: emptyMail({ next_receive_sequence: 2, inbox: [makeInbox(1)] }) });
  listener('helper_s');
  assert.equal(h.service.listMessages({ sessionId: 's1', attemptId: 'att_k' }).messages[0].status, 'queued');
});

test('Audit A5 & A8: immutable stream authority rejects late notifications and stop kill switch gates queued & running', async (t) => {
  const h = makeHarness();
  t.after(() => h.service.dispose());

  // Audit A5: start stream under R1, switch project root to R2 + invalidateProject -> late events rejected.
  const e1 = h.service.observeAgentStatus({ streamId: 'str_1', resolvedSessionId: 's1' }, childEvent({ attemptId: 'att_a5' }));
  assert.ok(e1.controlRef.startsWith('scref_'));
  h.projects.set('p1', { id: 'p1', root_id: 'r2', root_path: 'G:/proj2' });
  h.service.invalidateProject('p1', 'project_root_changed');
  const late = h.service.observeAgentStatus({ streamId: 'str_1', resolvedSessionId: 's1' }, childEvent({ attemptId: 'att_a5_late' }));
  assert.equal(late.canStop, false);
  assert.equal(late.controlRef, undefined);
  assert.equal(h.service.listLive({ sessionId: 's1' }).bindings.length, 0);
  assert.equal(h.service.observeMessageStatus({ streamId: 'str_1', resolvedSessionId: 's1' }, {
    attempt_id: 'att_a5', action_ids: ['m1'], status: 'included', iteration: 1,
  }), false);

  // Audit A8: disabling subagent_stop blocks both queued and running stops at the service boundary.
  const hOff = makeHarness({ flags: { subagent_stop: false, subagent_message: true } });
  t.after(() => hOff.service.dispose());
  const q = hOff.service.observeAgentStatus({ streamId: 'str_1', resolvedSessionId: 's1' }, childEvent({
    attemptId: 'att_q', status: 'queued',
  }));
  const r = hOff.service.observeAgentStatus({ streamId: 'str_1', resolvedSessionId: 's1' }, childEvent({
    attemptId: 'att_r', childTaskId: 'batch_1:task:2', status: 'running',
  }));
  assert.equal(q.canStop, false);
  assert.equal(r.canStop, false);
  assert.equal((await hOff.service.stopHelper({ sessionId: 's1', controlRef: q.controlRef, actionId: 'aq' })).reason, 'capability_disabled');
  assert.equal((await hOff.service.stopHelper({ sessionId: 's1', controlRef: r.controlRef, actionId: 'ar' })).reason, 'capability_disabled');
  assert.equal(hOff.requests.length, 0);
});

test('Review H1, H2, M3: pre-progress root change rejects binding/terminal, overflow downgrades included->not_delivered, uncertain clears on retry', async (t) => {
  const h = makeHarness();
  t.after(() => h.service.dispose());

  // H1: registerStream at turn start under R1, switch root to R2 BEFORE first agent.progress -> late events rejected.
  const startAuth = h.service.registerStream('str_1', 's1');
  assert.equal(startAuth.rootId, 'r1');
  h.projects.set('p1', { id: 'p1', root_id: 'r2', root_path: 'G:/proj2' });
  h.service.invalidateProject('p1', 'project_root_changed');
  const firstAfterDrift = h.service.observeAgentStatus({ streamId: 'str_1', resolvedSessionId: 's1', subagentStartAuthority: startAuth }, childEvent({ attemptId: 'att_pre' }));
  assert.equal(firstAfterDrift.canStop, false);
  assert.equal(h.service.listLive({ sessionId: 's1' }).bindings.length, 0);
  const eventsBefore = h.events.length;
  h.service.observeAgentStatus({ streamId: 'str_1', resolvedSessionId: 's1', subagentStartAuthority: startAuth }, childEvent({ attemptId: 'att_pre', childTerminal: true, status: 'completed' }));
  assert.equal(h.events.slice(eventsBefore).some((ev) => ev.kind === 'settled'), false);

  // H2 + M3: stream str_2 under current R2 -> sendMessage transport unknown sets+broadcasts uncertain, retry clears uncertain, overflow downgrades included->not_delivered.
  h.service.registerStream('str_2', 's1');
  const live = h.service.observeAgentStatus({ streamId: 'str_2', resolvedSessionId: 's1' }, childEvent({ streamId: 'str_2', attemptId: 'att_ov' }));
  h.sidecarClient.connected = false;
  const evBeforeUnknown = h.events.length;
  const uRes = await h.service.sendMessage({ sessionId: 's1', controlRef: live.controlRef, actionId: 'm_ov', text: 'check retry' });
  assert.equal(uRes.status, 'delivery_unknown');
  assert.ok(h.events.slice(evBeforeUnknown).some((ev) => ev.kind === 'updated' && ev.binding?.uncertain === true));

  h.sidecarClient.connected = true;
  h.setReply(async () => ({ ok: true, status: 'queued', sequence: 1 }));
  const evBeforeRetry = h.events.length;
  const okRes = await h.service.sendMessage({ sessionId: 's1', controlRef: live.controlRef, actionId: 'm_ov', text: 'check retry' });
  assert.equal(okRes.status, 'queued');
  assert.ok(h.events.slice(evBeforeRetry).some((ev) => ev.kind === 'updated' && ev.binding?.uncertain === false));

  assert.equal(h.service.observeMessageStatus({ streamId: 'str_2', resolvedSessionId: 's1' }, { attempt_id: 'att_ov', action_ids: ['m_ov'], status: 'included', iteration: 1 }), true);
  assert.equal(h.service.listMessages({ sessionId: 's1', attemptId: 'att_ov' }).messages[0].status, 'included');
  assert.equal(h.service.observeMessageStatus({ streamId: 'str_2', resolvedSessionId: 's1' }, { attempt_id: 'att_ov', action_ids: ['m_ov'], status: 'not_delivered', reason: 'truncated_from_prompt', iteration: 1 }), true);
  const finalMsg = h.service.listMessages({ sessionId: 's1', attemptId: 'att_ov' }).messages[0];
  assert.equal(finalMsg.status, 'not_delivered');
  assert.equal(finalMsg.reason, 'truncated_from_prompt');
});

// Row 257: the owner stops the helper a chat waits behind, by the helper's own session id.
function stopHelperHarness(options = {}) {
  const h = makeHarness(options);
  const sessions = new Map([
    ['helper_live', { id: 'helper_live', session_type: 'helper', helper_meta: { schema_version: 1 } }],
    ['helper_done', { id: 'helper_done', session_type: 'helper', helper_meta: { schema_version: 1 } }],
    ['chat_a', { id: 'chat_a', title: 'A chat' }],
  ]);
  const work = new Map([
    ['helper_live', [{ work_id: 'work_old', status: 'completed' }, { work_id: 'work_live', status: 'running' }]],
    ['helper_done', [{ work_id: 'work_x', status: 'cancelled' }]],
    ['chat_a', [{ work_id: 'work_chat', status: 'running' }]],
  ]);
  const cancels = [];
  const logs = [];
  const state = { cancelError: null, cancelResult: { status: 'requested' } };
  h.backendService.sessionStore.peekSessionSummary = (id) => sessions.get(id) || null;
  h.backendService.sessionRuntime = {
    store: { listSummaries: ({ sessionId }) => ({ items: work.get(sessionId) || [], next_cursor: null }) },
    cancel(workId, opts) {
      cancels.push([workId, opts]);
      if (state.cancelError) throw state.cancelError;
      return state.cancelResult;
    },
  };
  const service = createSubagentControlService({ backendService: h.backendService, log: (...args) => logs.push(args) });
  return { ...h, service, cancels, logs, state };
}

test('row 257: stop-helper answers a closed result for invalid requests and a disabled flag', async (t) => {
  const h = stopHelperHarness();
  t.after(() => h.service.dispose());
  const invalid = { ok: false, reason: 'invalid_request' };
  for (const raw of [undefined, null, 'helper_live', [], {}, { helperSessionId: '' }, { helperSessionId: 7 },
    { helperSessionId: 'x'.repeat(257) }, { helperSessionId: 'helper_live', workId: 'work_live' },
    { helperSessionId: 'helper_live', reason: 'owner_stopped' }]) {
    assert.deepEqual(await h.service.stopHelperSession(raw), invalid, JSON.stringify(raw));
  }
  assert.deepEqual(h.cancels, []);
  const off = stopHelperHarness({ flags: { subagent_stop: false } });
  t.after(() => off.service.dispose());
  assert.deepEqual(await off.service.stopHelperSession({ helperSessionId: 'helper_live' }), { ok: false, reason: 'disabled' });
  assert.deepEqual(off.cancels, []);
});

test('row 257: stop-helper cannot tell an unknown id, an ordinary chat and a finished helper apart', async (t) => {
  const h = stopHelperHarness();
  t.after(() => h.service.dispose());
  const answers = [];
  for (const id of ['helper_unknown', 'chat_a', 'helper_done']) {
    answers.push(await h.service.stopHelperSession({ helperSessionId: id }));
  }
  for (const answer of answers) assert.deepEqual(answer, { ok: false, reason: 'not_found' });
  assert.deepEqual(h.cancels, []);
});

test('row 257: stop-helper cancels the live work of a helper session once, as the owner', async (t) => {
  const h = stopHelperHarness();
  t.after(() => h.service.dispose());
  assert.deepEqual(await h.service.stopHelperSession({ helperSessionId: 'helper_live' }), { ok: true, status: 'stopping' });
  assert.deepEqual(h.cancels, [['work_live', { reason: 'owner_stopped' }]]);
  assert.equal(h.cancelCalls(), 0, 'it never falls back to cancelling a chat stream');
  // The work went away between the lookup and the cancel: the button must not stay "stopping".
  h.state.cancelResult = { status: 'rejected', reason: 'work_not_found' };
  assert.deepEqual(await h.service.stopHelperSession({ helperSessionId: 'helper_live' }), { ok: false, reason: 'not_found' });
});

test('row 257: stop-helper answers unavailable when the cancel throws and logs only the work id and a code', async (t) => {
  const h = stopHelperHarness();
  t.after(() => h.service.dispose());
  h.state.cancelError = Object.assign(new Error('secret helper text'), { code: 'runtime_store_busy' });
  assert.deepEqual(await h.service.stopHelperSession({ helperSessionId: 'helper_live' }), { ok: false, reason: 'unavailable' });
  const warns = h.logs.filter((entry) => entry[0] === 'WARN');
  assert.equal(warns.length, 1);
  assert.deepEqual(warns[0][2], { workId: 'work_live', code: 'runtime_store_busy' });
  assert.equal(JSON.stringify(h.logs).includes('secret helper text'), false);
});

test('row 257: the stop-helper channel is descriptor-backed, sender-gated, and reaches only the helper-session action', async (t) => {
  const { JENNY_SHELL_BRIDGE_DESCRIPTORS } = require('../services/ipc-contract');
  const { registerSubagentControlIpc } = require('../services/main/subagent-control-ipc');
  assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS['subagentControl.stopHelper'],
    { kind: 'invoke', channel: 'subagent-control:stop-helper' });
  const h = stopHelperHarness();
  t.after(() => h.service.dispose());
  const handlers = new Map();
  let allow = false;
  registerSubagentControlIpc({ handle: (channel, fn) => handlers.set(channel, fn) }, {
    backendService: { subagentControl: h.service }, authorization: { authorize: () => allow },
  });
  const invoke = handlers.get('subagent-control:stop-helper');
  assert.equal((await invoke({ sender: {} }, { helperSessionId: 'helper_live' })).ok, false);
  assert.deepEqual(h.cancels, [], 'an untrusted sender reaches nothing');
  allow = true;
  assert.deepEqual(await invoke({ sender: {} }, { helperSessionId: 'helper_live' }), { ok: true, status: 'stopping' });
  assert.deepEqual(h.cancels, [['work_live', { reason: 'owner_stopped' }]]);
});

test('a wait behind a helper is announced after 400 ms with the helper named; any other wait keeps 3000 ms', () => {
  assert.equal(MODEL_WAIT_HELPER_NOTICE_MS, 400);
  const told = [];
  let nowMs = 0;
  let wait = { blockingSessionId: 'helper_1', heldForFirst: false, firstSetBy: '', holderKind: 'helper', holderTitle: 'Read the logs' };
  const clock = createModelWaitClock({
    suspend: () => () => {}, setTimer: () => ({ unref() {} }), clearTimer: () => {},
    now: () => nowMs, describe: () => wait, announce: (value) => told.push(value),
  });
  const admit = { kind: 'inference', phase: 'admit' };
  const held = { status: 'waiting', reason: 'lane_capacity' };
  clock.note(admit, held);
  nowMs = 399;
  clock.note(admit, held);
  assert.deepEqual(told, []);
  nowMs = 400;
  clock.note(admit, held);
  assert.deepEqual(told, [wait]);
  clock.note(admit, held);
  assert.equal(told.length, 1, 'the same wait is announced once');
  clock.note(admit, { status: 'granted' });
  assert.deepEqual(told.at(-1), null);

  // An ordinary blocker stays silent until 3000 ms.
  told.length = 0;
  nowMs = 10_000;
  wait = { blockingSessionId: 'chat_a', heldForFirst: false, firstSetBy: '', holderKind: '', holderTitle: '' };
  clock.note(admit, held);
  nowMs = 12_999;
  clock.note(admit, held);
  assert.deepEqual(told, []);
  nowMs = 13_000;
  clock.note(admit, held);
  assert.deepEqual(told, [wait]);
});

test('the model wait notice names a helper blocker by its stored title, cleaned and capped', () => {
  const summaries = new Map();
  const service = { emit: () => {}, sessionRuntime: { lanes: { firstSession: () => null } },
    sessionStore: { peekSessionSummary: (id) => { if (id === 'broken') throw new Error('store gone'); return summaries.get(id) || null; } } };
  const runtime = { getEventBase: () => ({}) };
  const wait = { blocking_session_id: 'helper_1', held_for_first: false };
  const notice = createModelWaitNotice(service, runtime, { inferenceWait: () => wait });
  summaries.set('helper_1', { id: 'helper_1', session_type: 'helper', helper_meta: { schema_version: 1 }, title: '  Check\u0007 the\u202e logs\u200b\n ' });
  assert.deepEqual(notice.describe(), { blockingSessionId: 'helper_1', heldForFirst: false, firstSetBy: '',
    holderKind: 'helper', holderTitle: 'Check the logs' });
  summaries.set('helper_1', { id: 'helper_1', session_type: 'helper', helper_meta: { schema_version: 1 }, title: '\u{1F600}'.repeat(200) });
  assert.equal(Array.from(notice.describe().holderTitle).length, 80);
  summaries.set('helper_1', { id: 'helper_1', session_type: 'helper', helper_meta: { schema_version: 1 } });
  assert.equal(notice.describe().holderKind, 'helper');
  assert.equal(notice.describe().holderTitle, '');
  // An ordinary chat, an unknown id and a lookup that throws all read as an ordinary blocker.
  summaries.set('chat_a', { id: 'chat_a', title: 'Fix the login flow' });
  for (const id of ['chat_a', 'unknown', 'broken']) {
    wait.blocking_session_id = id;
    assert.deepEqual(notice.describe(), { blockingSessionId: id, heldForFirst: false, firstSetBy: '',
      holderKind: '', holderTitle: '' }, id);
  }
});
