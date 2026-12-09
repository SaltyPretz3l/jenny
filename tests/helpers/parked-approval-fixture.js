'use strict';

// The fake backend the stored-approval tests drive (row 186): a runtime whose turns pause and end on demand, a
// service with a real ParkedDecisionStore in a temp folder, and the steps the cases share.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { waitForToolApproval } = require('../../services/backend/chat-stream-tool-handling');
const { ParkedDecisionStore } = require('../../services/session-runtime/parked-decisions');
const { visibleInputDigest } = require('../../services/backend/parked-approval-gate');

const DAY = 24 * 60 * 60 * 1000;
const SESSION = 'session_1';
const STREAM = 'stream_1';
const WORK = 'work_1';
const TURN = 'turn_1';
const INPUT = { path: 'notes/summary.md', content: 'Three lines.' };
const settle = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); };

function createRuntime() {
  const works = new Map();
  const checkpoints = new Map();
  const runtime = {
    works, checkpoints, pauses: [], cancels: [],
    scheduler: { active: new Map() },
    store: { get: id => (works.has(id) ? structuredClone(works.get(id)) : null) },
    checkpointStore: { read(ref) { if (!checkpoints.has(ref.checkpoint_id)) throw new Error('checkpoint_missing'); return checkpoints.get(ref.checkpoint_id); } },
    onPause: () => ({ status: 'rejected' }),
    onCancel: () => ({ status: 'requested', cleanup_confirmed: false }),
    pause(workId, options) { runtime.pauses.push({ workId, ...options }); return runtime.onPause(workId, options); },
    cancel(workId, options) { runtime.cancels.push({ workId, ...options }); return runtime.onCancel(workId, options); },
    run(workId = WORK, { streamId = STREAM, sessionId = SESSION, request = {} } = {}) {
      works.set(workId, { work_id: workId, session_id: sessionId, turn_id: TURN, project_id: 'project_1', status: 'running',
        revision: 1, attempt: { stream_id: streamId }, checkpoint_ref: null, input: { request }, transition: null });
      runtime.scheduler.active.set(workId, { attempt: { stream_id: streamId } });
    },
    pauseOn(workId, checkpointId, { callId = 'call_1', decisionId = 'decision_1', toolId = 'write_file', kind = 'before_decision_wait',
      firstCallId = callId, firstToolId = toolId } = {}) {
      const work = works.get(workId);
      Object.assign(work, { status: 'paused', revision: work.revision + 1, checkpoint_ref: { checkpoint_id: checkpointId } });
      runtime.scheduler.active.delete(workId);
      checkpoints.set(checkpointId, { kind, decision: { kind: 'approval', decision_id: decisionId, call_id: callId, execution_started: false },
        pending_call: { call_id: firstCallId, tool_id: firstToolId, effective_args_sha256: 'e'.repeat(64), frozen_input_ref: 'ref' } });
    },
    end(workId, status, reason = 'producer_settled') {
      const work = works.get(workId);
      Object.assign(work, { status, revision: work.revision + 1, transition: { from: 'paused', to: status, reason } });
      runtime.scheduler.active.delete(workId);
    },
  };
  return runtime;
}

function createService(t, { clock = { at: Date.now() } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-parked-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const messages = [];
  const events = [];
  const runtime = createRuntime();
  const service = {
    messages, events, emitted: [], changed: [], logs: [], resumes: [], clock, runtime,
    summary: { run_mode: 'ask', plan_mode: false },
    sessionStore: {
      getSessionMessages: () => messages,
      appendMessage(_sessionId, message) { messages.push(message); },
      updateMessage(_sessionId, messageId, patch) {
        const index = messages.findIndex(message => message.id === messageId);
        if (index !== -1) messages[index] = { ...messages[index], ...patch };
      },
      getSessionSummary: () => service.summary,
      getSessionTurnEvents: () => events,
      appendTurnEvents(_sessionId, list) { events.push(...list); return { ok: true, appended: list.length }; },
    },
    emit(_event, payload) { service.emitted.push(payload); },
    pendingToolApprovals: new Map(),
    currentModel: 'test-model',
    featureFlags: {},
    parkedDecisions: new ParkedDecisionStore(dir, { now: () => clock.at }),
    sessionRuntime: runtime,
    onResume: () => ({ ok: true }),
    runtimeApplicationService: { resume(payload) { service.resumes.push(payload); return service.onResume(payload); } },
    onParkedApprovalsChanged(ids) { service.changed.push(ids); },
    _emitServiceLog(level, event, details) { service.logs.push({ level, event, details }); },
  };
  return service;
}

// A record as the answer path leaves it: stored, confirmed on its checkpoint, optionally allowed.
function storeRecord(service, { callId = 'call_1', toolName = 'write_file', input = INPUT, workId = WORK, sessionId = SESSION,
  status = 'parked', checkpointId = 'cp_1' } = {}) {
  const store = service.parkedDecisions;
  const begun = store.begin({ trigger: 'timeout', session_id: sessionId, project_id: null, work_id: workId, turn_id: TURN,
    call_id: callId, tool_name: toolName, policy_decision_id: '', decision_id: 'decision_1',
    visible_input_sha256: visibleInputDigest(input), preview: 'write notes/summary.md', origin: { application_turn: '', label: '' } });
  if (status === 'parking') return begun;
  store.confirm(begun.parked_id, { checkpoint_id: checkpointId, effective_args_sha256: 'e'.repeat(64) });
  return status === 'approved' ? store.approve(begun.parked_id) : store.get(begun.parked_id);
}

function ask(service, { callId = 'call_1', toolName = 'write_file', input = INPUT, controller = new AbortController(), decision = false } = {}) {
  const turnEvents = [];
  const params = { tool_call_id: callId, tool_name: toolName, tool_input: input,
    ...(decision ? { runtime_decision: { kind: 'approval', decision_id: 'decision_1', call_id: callId, execution_started: false } } : {}) };
  let settledWith;
  const promise = waitForToolApproval(service, STREAM, SESSION, `req-${callId}`, params, controller,
    { turnId: TURN, noteEvent(event) { turnEvents.push(event); return event; } }, { binding_id: 'binding_1' });
  promise.then((value) => { settledWith = value; });
  return { promise, turnEvents, controller, settled: () => settledWith };
}

// A controller whose pause is on offer, and a runtime whose pause suspends the card and checkpoints at once.
function offerPause(service, { checkpointId = 'cp_1', toolId = 'write_file' } = {}) {
  const controller = new AbortController();
  controller._runtimeDecisionControl = { offer(decision, suspend) { controller.offered = { decision, suspend }; return () => {}; } };
  service.runtime.onPause = (workId) => {
    if (controller.offered.suspend({ paused: true }) !== true) return { status: 'rejected' };
    service.runtime.pauseOn(workId, checkpointId, { callId: controller.offered.decision.call_id, toolId });
    return { status: 'requested' };
  };
  return controller;
}

const cardShown = service => service.emitted.some(event => event.type === 'tool_approval_needed');
const resolvedEvent = turnEvents => turnEvents.find(event => event.type === 'tool_approval_resolved');

function seedAskedRow(service, callId = 'call_1') {
  service.messages.push({ id: `tool-use-${callId}`, kind: 'tool_use', role: 'assistant', turn_id: TURN,
    tool_call: { call_id: callId, tool_name: 'write_file', status: 'pending_approval', approval_state: 'pending', input: INPUT } });
  service.events.push({ event_id: `${STREAM}:approval:requested:${callId}`, event_seq: 4, turn_id: TURN, kind: 'approval_requested',
    status: 'approval_pending', tool_call_id: callId, payload: { approval_id: `approval-${callId}`, approval_state: 'pending', tool_name: 'write_file' } });
}

module.exports = {
  DAY, SESSION, STREAM, WORK, TURN, INPUT, settle, createService, storeRecord, ask, offerPause, cardShown,
  resolvedEvent, seedAskedRow,
};
