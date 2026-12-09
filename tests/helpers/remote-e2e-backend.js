'use strict';

// A real BackendService (real session store, real approval and cancel paths,
// real mid-turn steer gate) for the Remote Control end-to-end suite. Only the
// model turn is replaced: `startChatStream` registers a live stream the way a
// managed turn does and then waits for the test to emit its events.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { BackendService } = require('../../services/backend/backend-service');
const { SidecarClient } = require('../../services/backend/sidecar-client');
const { assertSessionAdmissible } = require('../../services/backend/chat-stream-admission');
const { attachMidTurnMail } = require('../../services/backend/session-mail-mid-turn');
const { attachUserSteer, releaseUserSteers } = require('../../services/backend/user-steer-mid-turn');
const { waitForToolApproval } = require('../../services/backend/chat-stream-tool-handling');
const { createFakeSafeStorage } = require('./fake-safe-storage');

const STEER_ACK = Object.freeze({
  schema_version: 1, producer_tools: [], context_kinds: ['session_message'], session_messages: true,
  mid_turn_mail: true, mid_turn_steer: true,
});
const MODELS = Object.freeze([
  { id: 'mock-v1', label: 'Mock one', available: true, engine_type: 'openai-compatible', provider: 'local' },
  { id: 'mock-off', label: 'Mock off', available: false, engine_type: 'openai-compatible', provider: 'local' },
  { id: 'team/remote-model', label: 'Team model', available: true, engine_type: 'team', provider: 'team' },
]);

// Wraps a method so the test can count calls without changing what it does.
function spyOn(target, name, calls) {
  const original = target[name];
  target[name] = function spied(...args) {
    calls.push(args);
    return original.apply(this, args);
  };
}

async function createE2eBackend(t) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-remote-e2e-'));
  const backend = new BackendService({
    userDataPath,
    repoRoot: process.cwd(),
    pythonExecutable: process.execPath,
    safeStorage: createFakeSafeStorage(),
    defaultModel: 'mock-v1',
  });
  const calls = { start: [], approve: [], deny: [], cancel: [], preferences: [], steerSent: [] };
  const turns = new Map(); // sessionId -> { streamId, turnId, ctx }
  let counter = 0;

  // The sidecar link a steer needs: negotiated for real, the notice recorded.
  const client = new SidecarClient();
  client.process = {};
  client.request = async () => ({
    runtime_inference_admission_version: 1, chat_workspace_version: 1, chat_workspace_capabilities: STEER_ACK,
  });
  await client.initialize();
  client.notifyUserSteerArrived = (params) => { calls.steerSent.push(params); return true; };
  backend.sidecarClient = client;

  backend.listModels = async () => ({ object: 'list', data: MODELS.map((model) => ({ ...model })) });
  spyOn(backend, 'approveToolCall', calls.approve);
  spyOn(backend, 'denyToolCall', calls.deny);
  spyOn(backend, 'cancelChatStream', calls.cancel);
  spyOn(backend, 'setSessionPreferences', calls.preferences);

  function emit(sessionId, event) {
    const turn = turns.get(sessionId);
    backend.emit('chat-stream', { sessionId, streamId: turn?.streamId, turnId: turn?.turnId, ...event });
  }

  function settle(sessionId, streamId, type) {
    const turn = turns.get(sessionId);
    if (!turn || turn.streamId !== streamId) return;
    turns.delete(sessionId);
    releaseUserSteers(turn.ctx, 'terminal');
    backend.sessionStore.clearActiveTurn(sessionId, { stream_id: streamId, turn_id: turn.turnId });
    backend.activeStreams.delete(streamId);
    backend.emit('chat-stream', { type, sessionId, streamId, turnId: turn.turnId, content: type === 'complete' ? 'done' : '' });
  }

  // What the managed turn does at its start: validate the payload shape the
  // phone's adapter built, claim the chat, register the live stream.
  backend.startChatStream = async (payload) => {
    calls.start.push(payload);
    const sessionId = String(payload.sessionId || '');
    assertSessionAdmissible(backend, { sessionId, store: backend.sessionStore });
    counter += 1;
    const streamId = `stream_e2e_${counter}`;
    const turnId = `turn_e2e_${counter}`;
    const userMessageId = `user_e2e_${counter}`;
    const now = new Date().toISOString();
    const controller = new AbortController();
    backend.activeStreams.set(streamId, controller);
    backend.sessionStore.appendMessage(sessionId, {
      id: userMessageId, role: 'user', content: payload.prompt, turn_id: turnId, timestamp: now,
    });
    backend.sessionStore.setActiveTurn(sessionId, {
      request_id: streamId, stream_id: streamId, turn_id: turnId, user_message_id: userMessageId,
      started_at: now, last_event_at: now, status: 'streaming',
    });
    const ctx = { service: backend, resolvedSessionId: sessionId, streamId, turnId };
    attachMidTurnMail(ctx);
    attachUserSteer(ctx);
    turns.set(sessionId, { streamId, turnId, ctx });
    // A cancel aborts the controller; the real turn then ends with an error event.
    controller.signal.addEventListener('abort', () => settle(sessionId, streamId, 'error'), { once: true });
    emit(sessionId, { type: 'started' });
    return { streamId, sessionId, identity: { sessionId, streamId, turnId, userMessageId } };
  };

  function createSession(title, extra = {}) {
    return backend.createSession({ title }).then(async (created) => {
      const id = created.data.id;
      if (Object.keys(extra).length) await backend.setSessionPreferences(id, extra);
      calls.preferences.length = 0;
      return id;
    });
  }

  function seedMessages(sessionId, rows) {
    rows.forEach(([role, content], index) => {
      backend.sessionStore.appendMessage(sessionId, {
        id: `seed_${sessionId}_${index}`, role, content, timestamp: new Date(Date.UTC(2026, 11, 9, 10, index)).toISOString(),
      });
    });
  }

  // A real approval card, the way a tool call the owner must answer creates it.
  function requestApproval(sessionId, { toolName = 'write_file', callId = 'call_e2e_1', input = { file_path: 'notes.txt', content: 'hello' } } = {}) {
    const turn = turns.get(sessionId);
    const controller = backend.activeStreams.get(turn.streamId);
    return waitForToolApproval(backend, turn.streamId, sessionId, turn.streamId, {
      tool_name: toolName, tool_call_id: callId, tool_input: input, reason: '',
    }, controller);
  }

  t.after(() => {
    try { backend.dispose(); } catch { /* already down */ }
    fs.rmSync(userDataPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  return Object.freeze({
    backend,
    calls,
    emit,
    settle,
    createSession,
    seedMessages,
    requestApproval,
    streamOf: (sessionId) => turns.get(sessionId)?.streamId || '',
  });
}

module.exports = { createE2eBackend };
