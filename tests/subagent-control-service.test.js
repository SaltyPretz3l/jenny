'use strict';

// Section A & B backend tests: capability negotiation, opaque live binding broker,
// authority checks, reused IDs, colliding clipped prefixes, disconnect (no cancelChatStream),
// write helper refusal, message validation/idempotency/receipts (row 257).

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSubagentControlService } = require('../services/backend/subagent-control-service');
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
