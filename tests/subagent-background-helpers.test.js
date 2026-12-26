'use strict';

// new-test-file: row 257 checkpoint 1E, a new module (a chat's background helpers: list, bulk Stop, promote,
// owner-stop record, held-wake notice, project-change cancel); subagent-control-service.test.js is at 535 lines.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { BackendService } = require('../services/backend/backend-service');
const { ShellConfigService } = require('../services/shell-config-service');
const { createFakeSafeStorage } = require('./helpers/fake-safe-storage');
const { cleanupTrackedResources, trackDirectory } = require('./helpers/resource-cleanup');
const { createSubagentControlService } = require('../services/backend/subagent-control-service');
const { buildRequestedSubagentControlCapabilities } = require('../services/backend/subagent-control-capabilities');
const { JENNY_SHELL_BRIDGE_DESCRIPTORS } = require('../services/ipc-contract');
const { registerSubagentControlIpc } = require('../services/main/subagent-control-ipc');
const { beginRuntimeInferenceInitialization, completeRuntimeInferenceInitialization } = require('../services/session-runtime/inference-protocol');

const helperMeta = (parent) => ({ schema_version: 1, helper_id: 'w', parent_session_id: parent, root_run_id: 'r', depth: 1 });

// Chats `chat_a` and `chat_b`, and helper sessions with their runtime work.
function setup({ flags = {}, hostMode = 'desktop', extra = {} } = {}) {
  const sessions = new Map([
    ['chat_a', { id: 'chat_a', project_id: 'p1', root_id: 'r1', root_path: 'G:/proj1', title: 'A' }],
    ['chat_b', { id: 'chat_b', project_id: 'p2', root_id: 'r2', root_path: 'G:/proj2', title: 'B' }],
  ]);
  const work = new Map(); // helper session id -> [{ work_id, status }]
  const records = new Map(); // work id -> record
  const cancels = [];
  const addHelper = (id, parent, { title = `Helper ${id}`, project = 'p1', status = 'running', cancelRequested = false, foreground = false } = {}) => {
    sessions.set(id, { id, session_type: 'helper', title, project_id: project, helper_meta: helperMeta(parent), updated_at: `2026-12-20T10:00:${String(sessions.size).padStart(2, '0')}Z` });
    if (status) {
      work.set(id, [{ work_id: `work_${id}`, status }]);
      records.set(`work_${id}`, { work_id: `work_${id}`, status, ...(foreground ? { foreground: true } : {}),
        ...(cancelRequested ? { control_request: { kind: 'cancel', reason: 'owner_stopped' } } : {}) });
    }
  };
  const state = { cancelResult: () => ({ status: 'requested' }) };
  const events = [];
  const sidecarClient = { process: { pid: 1 }, connected: true, async request() { return { ok: true, status: 'stopping' }; } };
  const tok = beginRuntimeInferenceInitialization(sidecarClient);
  completeRuntimeInferenceInitialization(sidecarClient, tok, {
    runtime_inference_admission_version: 1, subagent_control_version: 1,
    subagent_control_capabilities: { schema_version: 1, stop: true, message: true },
  }, { requestedSubagentControl: buildRequestedSubagentControlCapabilities(flags) });
  const detached = [];
  const backendService = {
    hostMode, featureFlags: flags, sidecarClient, activeStreams: new Map([['str_1', {}]]),
    sessionStore: {
      getSession: (id) => sessions.get(id) || null,
      peekSessionSummary: (id) => sessions.get(id) || null,
      listHelperSummaries: () => [...sessions.values()].filter((row) => row.session_type === 'helper').reverse(),
    },
    projectStore: { getProject: (id) => (id === 'p1' ? { id, root_id: 'r1', root_path: 'G:/proj1' } : { id, root_id: 'r2', root_path: 'G:/proj2' }) },
    sessionRuntime: {
      store: { listSummaries: ({ sessionId }) => ({ items: work.get(sessionId) || [], next_cursor: null }), get: (id) => records.get(id) || null },
      cancel: (workId, options) => { cancels.push([workId, options]); return state.cancelResult(workId); },
      children: { detach: (id) => { detached.push(id); return { status: 'detached', changed: true }; },
        isDetached: (record) => record?.foreground !== true },
    },
    ...extra,
  };
  let clock = 1_000_000;
  const service = createSubagentControlService({ backendService, emit: (event) => events.push(event), now: () => clock });
  return { service, backendService, sessions, work, records, cancels, addHelper, state, events, detached,
    advance: (ms) => { clock += ms; } };
}

test('list returns only that chat\'s live helpers, newest first, with their states and clean titles', () => {
  const h = setup();
  h.addHelper('h_done', 'chat_a', { status: 'completed' });
  h.addHelper('h_run', 'chat_a', { title: 'Read\u0007 the \u202elogs' });
  h.addHelper('h_queued', 'chat_a', { status: 'pending' });
  h.addHelper('h_other', 'chat_b');
  h.addHelper('h_stopping', 'chat_a', { cancelRequested: true });
  h.addHelper('h_none', 'chat_a', { status: null });
  assert.deepEqual(h.service.listBackground({ sessionId: 'chat_a' }), { ok: true, helpers: [
    { helperSessionId: 'h_stopping', title: 'Helper h_stopping', state: 'stopping', callKey: '' },
    { helperSessionId: 'h_queued', title: 'Helper h_queued', state: 'queued', callKey: '' },
    { helperSessionId: 'h_run', title: 'Read the logs', state: 'running', callKey: '' },
  ] });
  assert.deepEqual(h.service.listBackground({ sessionId: 'chat_b' }).helpers.map((row) => row.helperSessionId), ['h_other']);
  assert.deepEqual(h.service.listBackground({ sessionId: 'chat_none' }), { ok: true, helpers: [] });
});

test('list and bulk Stop leave a foreground helper to its parent\'s turn: only background helpers are listed or stopped', () => {
  const h = setup();
  h.addHelper('h_fg', 'chat_a', { foreground: true });
  h.addHelper('h_bg', 'chat_a');
  assert.deepEqual(h.service.listBackground({ sessionId: 'chat_a' }).helpers.map((row) => row.helperSessionId), ['h_bg']);
  assert.deepEqual(h.service.stopBackground({ sessionId: 'chat_a', helperSessionIds: ['h_fg', 'h_bg'] }), { ok: true, outcomes: [
    { helperSessionId: 'h_fg', outcome: 'refused', reason: 'not_background' },
    { helperSessionId: 'h_bg', outcome: 'stopping' },
  ] });
  assert.deepEqual(h.cancels, [['work_h_bg', { reason: 'owner_stopped' }]], 'the foreground helper was not cancelled');
  assert.equal(h.service.wasOwnerStopped('h_fg'), false);
  // A record the runtime cannot read is not shown as a background helper either.
  h.backendService.sessionRuntime.store.get = () => { throw new Error('store unavailable'); };
  assert.deepEqual(h.service.listBackground({ sessionId: 'chat_a' }).helpers, []);
});

test('list is bounded at 64 helpers and clips a title to 80 code points', () => {
  const h = setup();
  for (let n = 0; n < 70; n += 1) h.addHelper(`h_${n}`, 'chat_a', { title: n === 69 ? '\u{1F600}'.repeat(120) : 'T' });
  const { helpers } = h.service.listBackground({ sessionId: 'chat_a' });
  assert.equal(helpers.length, 64);
  assert.equal(helpers[0].helperSessionId, 'h_69');
  assert.equal(Array.from(helpers[0].title).length, 80);
});

test('list and stop refuse a closed-schema violation', () => {
  const h = setup();
  for (const raw of [undefined, null, 'chat_a', {}, { sessionId: '' }, { sessionId: 7 }, { sessionId: 'chat_a', extra: 1 }, { sessionId: ' chat_a' }]) {
    assert.deepEqual(h.service.listBackground(raw), { ok: false, reason: 'invalid' }, JSON.stringify(raw));
  }
  const ids = (n) => Array.from({ length: n }, (_v, i) => `h_${i}`);
  for (const raw of [undefined, {}, { sessionId: 'chat_a' }, { sessionId: 'chat_a', helperSessionIds: [] }, { sessionId: 'chat_a', helperSessionIds: 'h_1' },
    { sessionId: 'chat_a', helperSessionIds: ids(65) }, { sessionId: 'chat_a', helperSessionIds: ['h_1', 'h_1'] },
    { sessionId: 'chat_a', helperSessionIds: ['h_1', 7] }, { sessionId: 'chat_a', helperSessionIds: ['h_1', ''] },
    { sessionId: 'chat_a', helperSessionIds: ['h_1'], extra: true }, { sessionId: '', helperSessionIds: ['h_1'] }]) {
    assert.deepEqual(h.service.stopBackground(raw), { ok: false, reason: 'invalid' }, JSON.stringify(raw));
  }
  assert.deepEqual(h.cancels, []);
});

test('bulk Stop answers each helper on its own: stopping, stopped, already finished, and refused', () => {
  const h = setup();
  h.addHelper('h_run', 'chat_a');
  h.addHelper('h_fast', 'chat_a');
  h.addHelper('h_done', 'chat_a', { status: 'completed' });
  h.addHelper('h_gone', 'chat_a');
  h.addHelper('h_other', 'chat_b');
  h.state.cancelResult = (workId) => (workId === 'work_h_fast' ? { status: 'cancelled' }
    : workId === 'work_h_gone' ? { status: 'rejected', reason: 'work_not_found' } : { status: 'requested' });
  const answer = h.service.stopBackground({ sessionId: 'chat_a', helperSessionIds: ['h_run', 'h_fast', 'h_done', 'h_gone', 'h_other', 'chat_a', 'h_unknown'] });
  assert.deepEqual(answer, { ok: true, outcomes: [
    { helperSessionId: 'h_run', outcome: 'stopping' },
    { helperSessionId: 'h_fast', outcome: 'stopped' },
    { helperSessionId: 'h_done', outcome: 'already_finished' },
    { helperSessionId: 'h_gone', outcome: 'refused', reason: 'work_not_found' },
    { helperSessionId: 'h_other', outcome: 'refused', reason: 'not_found' },
    { helperSessionId: 'chat_a', outcome: 'refused', reason: 'not_found' },
    { helperSessionId: 'h_unknown', outcome: 'refused', reason: 'not_found' },
  ] });
  assert.deepEqual(h.cancels, [['work_h_run', { reason: 'owner_stopped' }], ['work_h_fast', { reason: 'owner_stopped' }],
    ['work_h_gone', { reason: 'owner_stopped' }]], 'only live helpers of the chat were cancelled, each as the owner');
  assert.deepEqual(['h_run', 'h_fast', 'h_done', 'h_other', 'h_unknown'].map((id) => h.service.wasOwnerStopped(id)), [true, true, false, false, false]);
});

test('bulk Stop with the stop capability off refuses every id as disabled and touches nothing', () => {
  const h = setup({ flags: { subagent_stop: false } });
  h.addHelper('h_run', 'chat_a');
  assert.deepEqual(h.service.stopBackground({ sessionId: 'chat_a', helperSessionIds: ['h_run', 'h_missing'] }), { ok: true, outcomes: [
    { helperSessionId: 'h_run', outcome: 'refused', reason: 'disabled' },
    { helperSessionId: 'h_missing', outcome: 'refused', reason: 'disabled' },
  ] });
  assert.deepEqual(h.cancels, [], 'no cancel call');
  assert.equal(h.service.wasOwnerStopped('h_run'), false);
});

test('a cancel that throws refuses that helper with a code only, and the others still stop', () => {
  const logs = [];
  const h = setup();
  h.addHelper('h_bad', 'chat_a');
  h.addHelper('h_ok', 'chat_a');
  const real = h.backendService.sessionRuntime.cancel;
  h.backendService.sessionRuntime.cancel = (workId, options) => {
    if (workId === 'work_h_bad') throw Object.assign(new Error('secret helper text'), { code: 'runtime_store_busy' });
    return real(workId, options);
  };
  const service = createSubagentControlService({ backendService: h.backendService, log: (...args) => logs.push(args) });
  assert.deepEqual(service.stopBackground({ sessionId: 'chat_a', helperSessionIds: ['h_bad', 'h_ok'] }).outcomes, [
    { helperSessionId: 'h_bad', outcome: 'refused', reason: 'unavailable' }, { helperSessionId: 'h_ok', outcome: 'stopping' }]);
  assert.deepEqual(logs, [['WARN', 'subagent.background_stop_failed', { helperSessionId: 'h_bad', code: 'runtime_store_busy' }]]);
  assert.equal(JSON.stringify(logs).includes('secret'), false);
});

test('an owner Stop is recorded by both stop paths, and the record is bounded', async () => {
  const h = setup();
  h.addHelper('h_one', 'chat_a');
  h.addHelper('h_two', 'chat_a');
  assert.equal(h.service.wasOwnerStopped('h_one'), false);
  assert.deepEqual(await h.service.stopHelperSession({ helperSessionId: 'h_one' }), { ok: true, status: 'stopping' });
  assert.equal(h.service.wasOwnerStopped('h_one'), true);
  h.service.stopBackground({ sessionId: 'chat_a', helperSessionIds: ['h_two'] });
  assert.equal(h.service.wasOwnerStopped('h_two'), true);
  for (let n = 0; n < 300; n += 1) h.addHelper(`b_${n}`, 'chat_a');
  h.service.stopBackground({ sessionId: 'chat_a', helperSessionIds: Array.from({ length: 64 }, (_v, n) => `b_${n}`) });
  for (let batch = 1; batch < 5; batch += 1) {
    h.service.stopBackground({ sessionId: 'chat_a', helperSessionIds: Array.from({ length: 64 }, (_v, n) => `b_${batch * 64 + n}`).filter((id) => Number(id.slice(2)) < 300) });
  }
  assert.equal(h.service.wasOwnerStopped('h_one'), false, 'the oldest record was dropped');
  assert.equal(h.service.wasOwnerStopped('b_299'), true);
});

test('an owner stop the runtime recorded counts as one for the wake, with no Stop through this service', () => {
  const h = setup();
  h.addHelper('h_cancelling', 'chat_a', { cancelRequested: true });
  h.addHelper('h_ended', 'chat_a', { status: 'cancelled' });
  h.records.get('work_h_ended').transition = { reason: 'owner_stopped' };
  h.addHelper('h_parent', 'chat_a', { status: 'cancelled' });
  h.records.get('work_h_parent').transition = { reason: 'parent_cancelled' };
  assert.deepEqual(['h_cancelling', 'h_ended', 'h_parent', 'h_none'].map((id) => h.service.wasOwnerStopped(id)),
    [true, true, false, false]);
  assert.equal(h.service.wasOwnerStopped(null), false);
  const reads = [];
  const get = h.backendService.sessionRuntime.store.get;
  h.backendService.sessionRuntime.store.get = (id) => { reads.push(id); return get(id); };
  h.addHelper('h_done', 'chat_a', { status: 'completed' });
  assert.equal(h.service.wasOwnerStopped('h_done'), false);
  assert.deepEqual(reads, [], 'a helper that completed costs no record read');
});

test('a Stop the runtime refuses leaves no owner-stop record, so the helper\'s report still wakes', async () => {
  const h = setup({ flags: { subagent_stop: true } });
  h.addHelper('h_late', 'chat_a');
  h.state.cancelResult = () => ({ status: 'rejected', reason: 'terminal' });
  const result = await h.service.stopBackground({ sessionId: 'chat_a', helperSessionIds: ['h_late'] });
  assert.deepEqual(result.outcomes, [{ helperSessionId: 'h_late', outcome: 'refused', reason: 'terminal' }]);
  assert.equal(h.service.wasOwnerStopped('h_late'), false);
  h.state.cancelResult = () => { throw Object.assign(new Error('x'), { code: 'io' }); };
  assert.equal((await h.service.stopHelperSession({ helperSessionId: 'h_late' })).reason, 'unavailable');
  assert.equal(h.service.wasOwnerStopped('h_late'), false, 'a throwing cancel stopped nothing either');
  h.state.cancelResult = () => ({ status: 'requested' });
  assert.equal((await h.service.stopHelperSession({ helperSessionId: 'h_late' })).ok, true);
  assert.equal(h.service.wasOwnerStopped('h_late'), true);
});

test('the list reads the open runtime work once when the runtime offers it', async () => {
  const h = setup();
  h.addHelper('h_run', 'chat_a');
  h.addHelper('h_done', 'chat_a', { status: 'completed' });
  let perSession = 0;
  const store = h.backendService.sessionRuntime.store;
  const listSummaries = store.listSummaries;
  store.listSummaries = (args) => { perSession += 1; return listSummaries(args); };
  store.listRunSummaries = () => ({ items: [{ work_id: 'work_h_run', session_id: 'h_run', status: 'running' }], truncated: false });
  const listed = await h.service.listBackground({ sessionId: 'chat_a' });
  assert.deepEqual(listed.helpers.map((row) => row.helperSessionId), ['h_run']);
  assert.equal(perSession, 0, 'no per-helper read');
  store.listRunSummaries = () => ({ items: [], truncated: true });
  assert.deepEqual((await h.service.listBackground({ sessionId: 'chat_a' })).helpers.map((row) => row.helperSessionId), ['h_run']);
  assert.ok(perSession > 0, 'more open work than one page: each helper is read on its own');
});

test('a Stop sent through the delegate call is remembered, so a spawn still in flight can be ended', async () => {
  const stopped = setup();
  const ctx = { streamId: 'str_1', resolvedSessionId: 'chat_a', turnId: 't1' };
  const event = { type: 'agent_status', streamId: 'str_1', sessionId: 'chat_a', status: 'running', toolCallId: 'call_1',
    childTaskId: 'batch_1:task:2', childAgentId: 'agent_1', attemptId: 'att_1', helperId: 'hlp_1', childMode: 'read', routeBound: true };
  const { controlRef } = stopped.service.observeAgentStatus(ctx, event);
  const key = (ordinal) => ({ parentRequestId: 'str_1', callId: 'call_1', ordinal });
  assert.equal(stopped.service.wasHelperCallStopped(key(2)), false);
  const answer = await stopped.service.stopHelper({ sessionId: 'chat_a', controlRef, actionId: 'act_1' });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(stopped.service.wasHelperCallStopped(key(2)), true);
  assert.equal(stopped.service.wasHelperCallStopped(key(1)), false, 'a sibling task of the same call is not stopped');
  assert.equal(stopped.service.wasHelperCallStopped({ ...key(2), callId: 'call_2' }), false);
  // A Stop the sidecar refused leaves nothing behind.
  const refused = setup();
  const second = refused.service.observeAgentStatus(ctx, event);
  refused.backendService.sidecarClient.request = async () => ({ ok: false, status: 'already_settled' });
  await refused.service.stopHelper({ sessionId: 'chat_a', controlRef: second.controlRef, actionId: 'act_2' });
  assert.equal(refused.service.wasHelperCallStopped(key(2)), false);
});

test('promote detaches a unified helper through the runtime, found by its call and task while its id is the placeholder', () => {
  const h = setup({ flags: { subagent_unified_runtime: true, subagent_background: true } });
  const WORK = `childwork_${'a'.repeat(64)}`;
  h.addHelper('h_run', 'chat_a');
  h.addHelper('h_unproved', 'chat_a'); // helper_meta.helper_id 'w' names no runtime work: never matched
  h.backendService.sessionStore.peekSessionSummary('h_run').helper_meta.helper_id = WORK;
  h.backendService.sessionRuntime.store.get = (id) => (id === WORK ? { work_id: id, session_id: 'h_run',
    input: { request: { runtimeHelper: { tool_call_id: 'call_1', parent_session_id: 'chat_a', parent_request_id: 'str_1', ordinal: 2 } } } } : null);
  const ctx = { streamId: 'str_1', resolvedSessionId: 'chat_a', turnId: 't1' };
  const event = (patch) => ({ type: 'agent_status', streamId: 'str_1', sessionId: 'chat_a', status: 'running', toolCallId: 'call_1',
    childTaskId: 'batch_1:task:1', childAgentId: 'agent_1', attemptId: 'att_1', childMode: 'read', routeBound: true, ...patch });
  // An in-process helper (task 1 has no helper session) cannot move.
  const placeholder = h.service.observeAgentStatus(ctx, event({ helperId: 'hlp_1' }));
  assert.deepEqual(h.service.promote({ sessionId: 'chat_a', controlRef: placeholder.controlRef }), { ok: false, status: 'rejected', reason: 'unavailable' });
  const queued = h.service.observeAgentStatus(ctx, event({ helperId: 'hlp_2', attemptId: 'att_q', childTaskId: 'batch_1:task:2' }));
  assert.deepEqual(h.service.promote({ sessionId: 'chat_a', controlRef: queued.controlRef }), { ok: true, status: 'detached' });
  const real = h.service.observeAgentStatus(ctx, event({ helperId: WORK, attemptId: 'att_2', childTaskId: 'batch_1:task:2' }));
  assert.deepEqual(h.service.promote({ sessionId: 'chat_a', controlRef: real.controlRef }), { ok: true, status: 'detached' });
  assert.deepEqual(h.detached, [WORK, WORK]);
  for (const raw of [undefined, {}, { sessionId: 'chat_a' }, { sessionId: 'chat_a', controlRef: real.controlRef, extra: 1 }]) {
    assert.deepEqual(h.service.promote(raw), { ok: false, status: 'rejected', reason: 'invalid' }, JSON.stringify(raw));
  }
  assert.equal(h.service.promote({ sessionId: 'chat_a', controlRef: 'scref_unknown' }).reason, 'stale_or_unknown_target');
  assert.equal(h.service.promote({ sessionId: 'chat_b', controlRef: real.controlRef }).reason, 'session_mismatch');
  // The runtime's own refusal comes through with its reason; a helper of another delegate call is not this one's.
  h.backendService.sessionRuntime.children.detach = () => ({ status: 'rejected', reason: 'already_settled' });
  assert.deepEqual(h.service.promote({ sessionId: 'chat_a', controlRef: real.controlRef }), { ok: false, status: 'rejected', reason: 'already_settled' });
  const foreign = h.service.observeAgentStatus(ctx, event({ helperId: WORK, attemptId: 'att_3', toolCallId: 'call_other', childTaskId: 'batch_1:task:3' }));
  assert.equal(h.service.promote({ sessionId: 'chat_a', controlRef: foreign.controlRef }).reason, 'unavailable');
});

test('promote needs both the unified runtime and the background switch, and the control says so', () => {
  for (const flags of [{ subagent_unified_runtime: false, subagent_background: true }, { subagent_unified_runtime: true, subagent_background: false }]) {
    const h = setup({ flags });
    const ctx = { streamId: 'str_1', resolvedSessionId: 'chat_a' };
    const bound = h.service.observeAgentStatus(ctx, { type: 'agent_status', streamId: 'str_1', sessionId: 'chat_a', status: 'running',
      toolCallId: 'call_1', childTaskId: 'b:task:1', childAgentId: 'a', attemptId: 'att_1', helperId: `childwork_${'b'.repeat(64)}`, childMode: 'read' });
    assert.deepEqual(h.service.promote({ sessionId: 'chat_a', controlRef: bound.controlRef }), { ok: false, status: 'rejected', reason: 'disabled' }, JSON.stringify(flags));
    assert.equal(h.service.listLive({ sessionId: 'chat_a' }).bindings[0].canPromote, false, JSON.stringify(flags));
    assert.deepEqual(h.detached, []);
  }
  const on = setup({ flags: { subagent_unified_runtime: true, subagent_background: true } });
  on.service.observeAgentStatus({ streamId: 'str_1', resolvedSessionId: 'chat_a' }, { type: 'agent_status', streamId: 'str_1', sessionId: 'chat_a',
    status: 'running', toolCallId: 'call_1', childTaskId: 'b:task:1', childAgentId: 'a', attemptId: 'att_1', helperId: 'hlp_1', childMode: 'read' });
  assert.equal(on.service.listLive({ sessionId: 'chat_a' }).bindings[0].canPromote, true);
});

test('a hosted host refuses every new method and cancels nothing', () => {
  const h = setup({ hostMode: 'server' });
  h.addHelper('h_run', 'chat_a');
  const disabled = { ok: false, reason: 'disabled' };
  assert.deepEqual(h.service.listBackground({ sessionId: 'chat_a' }), disabled);
  assert.deepEqual(h.service.stopBackground({ sessionId: 'chat_a', helperSessionIds: ['h_run'] }), disabled);
  assert.deepEqual(h.service.promote({ sessionId: 'chat_a', controlRef: 'scref_x' }), disabled);
  assert.deepEqual(h.service.markNotified({ sessionId: 'chat_a', attemptId: 'att_1' }), disabled);
  assert.deepEqual(h.service.dismissNotice({ sessionId: 'chat_a', attemptId: 'att_1' }), disabled);
  assert.equal(h.service.noteWakeHeld({ sessionId: 'chat_a', reason: 'rate_limited', count: 1 }), false);
  assert.equal(h.service.cancelProjectHelpers('p1', 'project_root_changed'), 0);
  assert.deepEqual([h.cancels, h.events], [[], []]);
});

test('a held wake shows one notice per chat per minute, only for a known reason, with a large count clamped', () => {
  const h = setup();
  const held = (patch = {}) => h.service.noteWakeHeld({ sessionId: 'chat_a', reason: 'rate_limited', count: 3, ...patch });
  assert.equal(held(), true);
  assert.deepEqual(h.events, [{ kind: 'wake_held', sessionId: 'chat_a', reason: 'rate_limited', count: 3 }]);
  h.advance(59_999);
  assert.equal(held({ reason: 'budget_exhausted' }), false, 'still inside the minute');
  assert.equal(held({ sessionId: 'chat_b' }), true, 'another chat has its own minute');
  h.advance(1);
  assert.equal(held({ reason: 'budget_exhausted', count: 64 }), true);
  assert.deepEqual(h.events.map((event) => [event.sessionId, event.reason, event.count]),
    [['chat_a', 'rate_limited', 3], ['chat_b', 'rate_limited', 3], ['chat_a', 'budget_exhausted', 64]]);
  h.advance(60_000);
  for (const bad of [{ reason: 'paused' }, { reason: undefined }, { count: 0 }, { count: 1.5 }, { count: '3' }, { sessionId: '' }]) {
    assert.equal(held(bad), false, JSON.stringify(bad));
  }
  assert.equal(h.service.noteWakeHeld(), false);
  assert.equal(h.events.length, 3);
  assert.equal(held({ count: 200 }), true, 'a burst larger than 64 still gets its notice');
  assert.equal(h.events.at(-1).count, 64);
});

test('a deleted project\'s helpers are cancelled by the ids the delete names, wherever they moved', () => {
  const h = setup();
  h.addHelper('h_moved', 'chat_a', { project: 'general' });
  h.addHelper('h_kept', 'chat_a', { project: 'general' });
  assert.equal(h.service.cancelProjectHelpers('p1', 'project_deleted', ['h_moved', 'bad id!']), 1);
  assert.deepEqual(h.cancels, [['work_h_moved', { reason: 'project_deleted' }]]);
  assert.equal(h.service.cancelProjectHelpers('p1', 'project_deleted', []), 0, 'an empty list names no helper');
});

test('a project change cancels the live work of that project\'s helpers only', () => {
  const h = setup();
  h.addHelper('h_a', 'chat_a', { project: 'p1' });
  h.addHelper('h_a_done', 'chat_a', { project: 'p1', status: 'completed' });
  h.addHelper('h_b', 'chat_b', { project: 'p2' });
  assert.equal(h.service.cancelProjectHelpers('p1', 'project_root_changed'), 1);
  assert.deepEqual(h.cancels, [['work_h_a', { reason: 'project_root_changed' }]]);
  h.state.cancelResult = () => ({ status: 'rejected', reason: 'work_not_found' });
  assert.equal(h.service.cancelProjectHelpers('p2', 'project_deleted'), 0, 'a refused cancel is not counted');
  assert.equal(h.service.cancelProjectHelpers('', 'project_deleted'), 0);
  h.state.cancelResult = () => ({ status: 'requested' });
  assert.equal(h.service.cancelProjectHelpers('p1', 'Not A Reason'), 1, 'an odd reason falls back to a plain one');
  assert.equal(h.cancels.at(-1)[1].reason, 'project_changed');
  assert.equal(h.service.wasOwnerStopped('h_a'), false, 'a project change is not an owner Stop');
});

test('notice marks reach the notice table and answer for an unknown attempt', () => {
  const h = setup();
  assert.deepEqual(h.service.markNotified({ sessionId: 'chat_a', attemptId: 'att_none' }), { ok: false, reason: 'not_found' });
  assert.deepEqual(h.service.dismissNotice({ sessionId: 'chat_a', attemptId: 'att_none' }), { ok: false, reason: 'not_found' });
  for (const raw of [undefined, {}, { attemptId: 'a' }, { sessionId: 'chat_a' }, { sessionId: 'chat_a', attemptId: '' },
    { sessionId: 4, attemptId: 'a' }, { sessionId: 'chat_a', attemptId: 'a', extra: 1 }]) {
    assert.deepEqual(h.service.markNotified(raw), { ok: false, reason: 'invalid' }, JSON.stringify(raw));
    assert.deepEqual(h.service.dismissNotice(raw), { ok: false, reason: 'invalid' }, JSON.stringify(raw));
  }
});

test('the new channels are descriptor-backed, sender-gated, and reach the control service by name', async () => {
  const channels = { 'subagentControl.listBackground': 'subagent-control:list-background',
    'subagentControl.stopBackground': 'subagent-control:stop-background', 'subagentControl.promote': 'subagent-control:promote',
    'subagentControl.markNotified': 'subagent-control:mark-notified', 'subagentControl.dismissNotice': 'subagent-control:dismiss-notice' };
  for (const [name, channel] of Object.entries(channels)) {
    assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS[name], { kind: 'invoke', channel }, name);
  }
  const h = setup();
  h.addHelper('h_run', 'chat_a');
  const handlers = new Map();
  let allow = false;
  registerSubagentControlIpc({ handle: (channel, fn) => handlers.set(channel, fn) }, {
    backendService: { subagentControl: h.service }, authorization: { authorize: () => allow } });
  assert.equal((await handlers.get('subagent-control:list-background')({ sender: {} }, { sessionId: 'chat_a' })).ok, false, 'an untrusted sender reaches nothing');
  allow = true;
  assert.deepEqual((await handlers.get('subagent-control:list-background')({ sender: {} }, { sessionId: 'chat_a' })).helpers.map((row) => row.helperSessionId), ['h_run']);
  const stop = await handlers.get('subagent-control:stop-background')({ sender: {} }, { sessionId: 'chat_a', helperSessionIds: ['h_run'] });
  assert.deepEqual(stop.outcomes, [{ helperSessionId: 'h_run', outcome: 'stopping' }]);
  assert.deepEqual(await handlers.get('subagent-control:promote')({ sender: {} }, {}), { ok: false, status: 'rejected', reason: 'invalid' });
  assert.deepEqual(await handlers.get('subagent-control:mark-notified')({ sender: {} }, { sessionId: 'chat_a', attemptId: 'none' }), { ok: false, reason: 'not_found' });
  assert.deepEqual(await handlers.get('subagent-control:dismiss-notice')({ sender: {} }, null), { ok: false, reason: 'invalid' });
});

test.afterEach(async () => { await cleanupTrackedResources(); });

// The production wiring (application-execution-composition.js): a root change and a project delete both end
// the project's helper work, next to the existing invalidation.
test('a project root change and a project delete both ask the control service to cancel the project\'s helpers', async () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-project-helpers-'));
  trackDirectory(userDataPath);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-project-helpers-root-'));
  trackDirectory(folder);
  const backend = new BackendService({ userDataPath, safeStorage: createFakeSafeStorage(), configService: new ShellConfigService({ userDataPath }) });
  try {
    const calls = [];
    backend.subagentControl = {
      invalidateProject: (id, reason) => calls.push(['invalidate', id, reason]), invalidateSession() {},
      cancelProjectHelpers: (id, reason) => calls.push(['cancel', id, reason]),
    };
    const application = backend.projectApplicationService;
    const created = application.createProject({ name: 'Helpers' });
    assert.equal(created.ok, true, JSON.stringify(created));
    const projectId = created.project.id;
    const bound = application.bindProjectRoot({ project_id: projectId, root_path: folder, expected_root_revision: 0 });
    assert.equal(bound.ok, true, JSON.stringify(bound));
    assert.deepEqual(calls, [['invalidate', projectId, 'project_root_changed'], ['cancel', projectId, 'project_root_changed']]);
    calls.length = 0;
    backend.sidecarClient = { connected: true, dispose() {}, request: async () => ({ moved: 0, merged: 0, pending_moved: 0 }) };
    const deleted = await application.deleteProject({ project_id: projectId });
    assert.equal(deleted.ok, true, JSON.stringify(deleted));
    assert.deepEqual(calls, [['invalidate', projectId, 'project_deleted'], ['cancel', projectId, 'project_deleted']]);
  } finally {
    backend.dispose();
  }
});
