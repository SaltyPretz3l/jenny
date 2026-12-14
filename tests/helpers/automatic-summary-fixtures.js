'use strict';

// Shared fixtures for the automatic-summary tests (split out when the test file reached its line cap, 2026-12-12).
const { handleNotification } = require('../../services/backend/chat-stream-managed-runtime-notifications');
const { fingerprintCompactionPrefix } = require('../../services/backend/session-compaction-snapshot');
const { makeCtx, makeHandleToolNotification } = require('./managed-runtime-notification-harness');
const { buildAutomaticCompactionSendContext } = require('../../services/backend/managed-sidecar-chat-helpers');

// A session's first turn: no history before the current request, so the send
// context is built from an empty canonical prefix (the real builder, not a stub).
function firstTurnCtx() {
  const history = [
    { id: 'u1', role: 'user', content: 'first question' },
    {
      id: 'a1', role: 'assistant', kind: 'tool_use', content: '',
      tool_call: { call_id: 'c1', tool_name: 'read_file', input: { path: 'a.txt' } },
    },
    {
      id: 't1', role: 'tool', kind: 'tool_result', content: 'read a.txt',
      tool_result: { call_id: 'c1', tool_name: 'read_file', output_text: 'a output' },
    },
    {
      id: 'a2', role: 'assistant', kind: 'tool_use', content: '',
      tool_call: { call_id: 'c2', tool_name: 'read_file', input: { path: 'b.txt' } },
    },
    {
      id: 't2', role: 'tool', kind: 'tool_result', content: 'read b.txt',
      tool_result: { call_id: 'c2', tool_name: 'read_file', output_text: 'b output' },
    },
    { id: 'f1', role: 'assistant', content: 'final answer' },
  ];
  const persisted = [];
  const ctx = makeCtx({
    automaticCompactionContext: buildAutomaticCompactionSendContext({
      featureFlags: { context_compaction: true },
      frameOutcome: { historyScopeFallback: null },
      canonicalSessionMessages: [],
      userMessageId: 'u1',
    }),
  });
  ctx.service.sessionStore = {
    getSessionMessages: () => history.map((message) => ({ ...message })),
    setCompactionSnapshot: (_sessionId, snapshot) => {
      persisted.push(snapshot);
      return true;
    },
  };
  return { ctx, history, persisted };
}

function automaticSummaryCtx(historyOverride = null) {
  const history = historyOverride || [
    { id: 'u1', role: 'user', content: 'old question' },
    {
      id: 'a1', role: 'assistant', kind: 'tool_use', content: '',
      tool_call: { call_id: 'c1', tool_name: 'read_file', input: { path: 'notes.txt' } },
    },
    {
      id: 't1', role: 'tool', kind: 'tool_result', content: 'read notes.txt',
      tool_result: { call_id: 'c1', tool_name: 'read_file', output_text: 'old tool output' },
    },
    { id: 'u2', role: 'user', content: 'current question' },
    {
      id: 'a2', role: 'assistant', kind: 'tool_use', content: '',
      tool_call: { call_id: 'c2', tool_name: 'read_file', input: { path: 'next.txt' } },
    },
    {
      id: 't2', role: 'tool', kind: 'tool_result', content: 'read next.txt',
      tool_result: { call_id: 'c2', tool_name: 'read_file', output_text: 'next tool output' },
    },
    {
      id: 'a3', role: 'assistant', kind: 'tool_use', content: '',
      tool_call: { call_id: 'c3', tool_name: 'read_file', input: { path: 'last.txt' } },
    },
    {
      id: 't3', role: 'tool', kind: 'tool_result', content: 'read last.txt',
      tool_result: { call_id: 'c3', tool_name: 'read_file', output_text: 'last tool output' },
    },
    { id: 'f1', role: 'assistant', content: 'final answer' },
  ];
  const persisted = [];
  const ctx = makeCtx({
    automaticCompactionContext: {
      eligible: true,
      boundaryMessageId: 't1',
      boundaryMessageCount: 3,
      boundaryFingerprint: fingerprintCompactionPrefix(history.slice(0, 3)),
      currentUserMessageId: 'u2',
    },
  });
  ctx.service.sessionStore = {
    getSessionMessages: () => history.map((message) => ({ ...message })),
    setCompactionSnapshot: (_sessionId, snapshot) => {
      persisted.push(snapshot);
      return true;
    },
  };
  return { ctx, history, persisted };
}

function createdSummaryParams(overrides = {}) {
  return {
    strategy: 'full',
    phase: 'preflight',
    summary_status: 'created',
    input_complete: true,
    tokens_before: 5000,
    tokens_after: 1000,
    summary_message: {
      role: 'system',
      content: '## Compacted Conversation Summary\nDerived conversation data.\n\nSummary.',
    },
    ...overrides,
  };
}

function toolLoopSummaryParams(overrides = {}) {
  return createdSummaryParams({
    phase: 'tool_loop',
    input_complete: false,
    covered_through_tool_call_id: 'c2',
    ...overrides,
  });
}

function dispatch(ctx, method, params) {
  handleNotification(ctx, { method, params }, {
    toolContext: {}, handleToolNotification: makeHandleToolNotification(ctx),
  });
}

module.exports = { automaticSummaryCtx, createdSummaryParams, dispatch, firstTurnCtx, toolLoopSummaryParams };
