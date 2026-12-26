'use strict';

// Row 257: a chat whose only turn has ended, with the owner's subagent control service on its backend, and the
// owner-launch steps the 2G and Wave 3 tests share.
const assert = require('node:assert/strict');
const { waitFor } = require('./session-runtime-chat-adapter-harness');
const { fixture } = require('./session-runtime-children-fixture');
const { createSubagentControlService } = require('../../services/backend/subagent-control-service');
const { buildRequestedSubagentControlCapabilities } = require('../../services/backend/subagent-control-capabilities');
const { beginRuntimeInferenceInitialization, completeRuntimeInferenceInitialization } = require('../../services/session-runtime/inference-protocol');
const { createChatMessagingService } = require('../../services/chat-messaging-wiring');
const { createWakePolicy } = require('../../services/wake-policy');

const tick = () => new Promise(resolve => setImmediate(resolve));

// A chat whose only turn has ended, with the owner's control service on its backend. `messaging` composes the real
// mail service (reports, delivery, wakes) instead of a recording convertReport.
async function idleChat(t, { messaging = false, project = null } = {}) {
  const h = await fixture(t, { turn: true, project });
  h.starts[0].complete();
  await waitFor(() => h.runtime.store.get(h.started.work_id).status === 'completed', () => JSON.stringify(h.logs));
  h.converted = [];
  h.wakes = [];
  h.coalesced = [];
  if (messaging) {
    h.service.wakePolicy = createWakePolicy({ schedule: fn => { h.coalesced.push(fn); return {}; } });
    h.runtime.submitApplicationTurn = async (request, options) => {
      h.wakes.push({ request, options });
      return { ok: true, created: true, acceptance: 'accepted', work_id: `work_wake_${h.wakes.length}`, turn_id: `turn_wake_${h.wakes.length}` };
    };
    h.service.chatMessages = createChatMessagingService({ backendService: h.service, scheduleReconcile: false,
      log: (...args) => h.logs.push(args) });
    t.after(() => h.service.chatMessages.dispose());
  } else {
    h.service.chatMessages = { convertReport: async request => { h.converted.push(request); return { ok: true }; }, notify() {} };
  }
  h.service.sidecarClient = { process: { pid: 1 }, connected: true, async request() { return { ok: true }; } };
  const token = beginRuntimeInferenceInitialization(h.service.sidecarClient);
  completeRuntimeInferenceInitialization(h.service.sidecarClient, token, { runtime_inference_admission_version: 1,
    subagent_control_version: 1, subagent_control_capabilities: { schema_version: 1, stop: true, message: true } },
  { requestedSubagentControl: buildRequestedSubagentControlCapabilities(h.service.featureFlags) });
  h.events = [];
  h.control = createSubagentControlService({ emit: event => h.events.push(event), backendService: h.service, log: (...args) => h.logs.push(args) });
  h.service.subagentControl = h.control;
  t.after(() => h.control.dispose());
  return h;
}
const launchArgs = (h, patch = {}) => ({ sessionId: h.sessionId, launchId: 'launch_0001', task: 'Survey the modules',
  mode: 'read', ...patch });
const startOf = (h, sessionId) => h.starts.find(entry => entry.request.sessionId === sessionId);
function inference(entry, operationId, phase = 'admit') {
  const gateway = entry.request.runtimeOperationGateway.inference;
  const base = { schema_version: 1, api_version: '2026-10-15', kind: 'inference', operation_id: operationId,
    request_id: gateway.requestId, session_id: entry.request.sessionId, authority_revision: gateway.authorityRevision };
  return gateway.handle(phase === 'admit' ? { ...base, phase, engine_type: 'mock' } : { ...base, phase: 'settle',
    status: 'succeeded', cleanup: 'confirmed', consumption: 'unknown', charge_consumption: true });
}
function reply(h, work, content) {
  h.service.sessionStore.appendMessage(work.session_id, { id: `reply_${work.work_id}`, role: 'assistant', kind: 'message',
    turn_id: work.turn_id, content, timestamp: new Date().toISOString() });
}
async function launchRunning(h, patch = {}) {
  const answer = await h.control.launchHelper(launchArgs(h, patch));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  await waitFor(() => startOf(h, answer.helperSessionId), () => JSON.stringify(h.logs));
  return { answer, work: h.runtime.store.get(answer.workId), entry: startOf(h, answer.helperSessionId) };
}

const spawnParams = (patch = {}) => ({ action: 'spawn', call_id: 'delegate_1', ordinal: 1, count: 1, task: 'Read the project', ...patch });
// Spawns a helper of `entry` (default the chat's turn) and waits for its turn; its first model call is over.
let spawns = 0;
async function spawnHelper(h, entry = h.starts[0], patch = {}) {
  const answer = await h.batch(spawnParams(patch), entry);
  assert.equal(answer.status, 'ok', JSON.stringify([answer, h.logs.slice(-3)]));
  const receipt = answer.helper_batch;
  await waitFor(() => startOf(h, receipt.session_id), () => JSON.stringify(h.logs));
  const started = startOf(h, receipt.session_id);
  const operation = `spawned_${spawns += 1}`;
  assert.equal(inference(started, operation).status, 'granted');
  inference(started, operation, 'settle');
  return { ...receipt, id: receipt.child_work_id, entry: started };
}

module.exports = { tick, idleChat, launchArgs, startOf, inference, reply, launchRunning, spawnHelper, spawnParams };
