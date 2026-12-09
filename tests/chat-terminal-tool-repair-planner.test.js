'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  drainPendingApprovalWaiters,
  planTerminalToolRepairs,
  settleCopiedPendingApprovals,
} = require('../services/backend/chat-terminal-tool-repair-planner');

function toolUse(overrides = {}) {
  return {
    id: 'tool_use_1',
    role: 'assistant',
    kind: 'tool_use',
    tool_call: {
      call_id: 'call_1',
      tool_name: 'shell',
      parent_stream_id: 'stream_1',
      status: 'running',
      approval_state: 'auto',
      ...overrides,
    },
  };
}

test('terminal tool repair planning is pure and terminalizes running and pending rows', () => {
  const messages = [
    toolUse(),
    {
      ...toolUse({ call_id: 'call_2', status: 'pending_approval', approval_state: 'pending' }),
      id: 'tool_use_2',
    },
  ];
  const before = structuredClone(messages);
  const result = planTerminalToolRepairs(messages, 'stream_1', {
    model: 'local-model',
    terminalState: 'cancelled',
  });
  assert.equal(result.ok, true);
  assert.equal(result.repairs.length, 2);
  assert.equal(result.repairs[0].patch.tool_call.status, 'cancelled');
  assert.equal(result.repairs[1].patch.tool_call.approval_state, 'cancelled');
  assert.deepEqual(messages, before);
});

test('terminal tool repair planning fails closed on malformed or ambiguous active rows', () => {
  assert.equal(planTerminalToolRepairs([
    toolUse({ call_id: '' }),
  ], 'stream_1').reason, 'malformed_nonterminal_tool_row');
  assert.equal(planTerminalToolRepairs([
    toolUse(),
    { ...toolUse(), id: 'tool_use_2' },
  ], 'stream_1').reason, 'ambiguous_nonterminal_tool_row');
});

test('terminal tool repair planning preserves an authoritative existing tool result', () => {
  const result = planTerminalToolRepairs([
    toolUse(),
    {
      id: 'tool_result_1',
      role: 'tool',
      kind: 'tool_result',
      tool_result: {
        call_id: 'call_1',
        parent_stream_id: 'stream_1',
        output_text: 'authoritative output',
      },
    },
  ], 'stream_1', { terminalState: 'complete' });
  assert.equal(result.ok, true);
  assert.equal(result.repairs.length, 1);
  assert.equal(result.repairs[0].synthesizeResult, false);
  assert.equal(result.repairs[0].patch.tool_call.status, 'complete');
});

test('pending approval waiter drain is stream-scoped', () => {
  const resolved = [];
  const service = {
    pendingToolApprovals: new Map([
      ['call_1', { streamId: 'stream_1', resolve: (...args) => resolved.push(args) }],
      ['call_2', { streamId: 'stream_2', resolve: (...args) => resolved.push(args) }],
    ]),
  };
  assert.equal(drainPendingApprovalWaiters(service, 'stream_1', 'denied'), 1);
  assert.deepEqual(resolved, [[false, 'denied']]);
  assert.deepEqual([...service.pendingToolApprovals.keys()], ['call_2']);
});

test('pending approval waiter drain isolates a throwing waiter and logs the failure', () => {
  const resolved = [];
  const logs = [];
  const service = {
    pendingToolApprovals: new Map([
      ['call_bad', { streamId: 'stream_1', resolve: () => { throw new Error('poison'); } }],
      ['call_good', { streamId: 'stream_1', resolve: (...args) => resolved.push(args) }],
    ]),
    _emitServiceLog: (...args) => logs.push(args),
  };
  assert.equal(drainPendingApprovalWaiters(service, 'stream_1', 'cancelled'), 2);
  assert.deepEqual(resolved, [[false, 'cancelled']]);
  assert.equal(service.pendingToolApprovals.size, 0);
  assert.equal(logs[0][0], 'WARN');
  assert.equal(logs[0][1], 'lifecycle.approval_waiter_drain_failed');
});

function planEndOfTurnRepair(isUserStop, toolExecutor) {
  const { settleUnfinishedToolRows } = require('../services/backend/chat-stream-managed-runtime-failure');
  const {
    buildInterruptedToolRepairPlan, normalizeTerminalMutations,
  } = require('../services/backend/chat-stream-terminal-tool-repairs');
  const ctx = {
    latestToolContext: {},
    unfinishedToolsSettled: false,
    isUserStop: () => isUserStop,
    service: {
      sessionStore: { getSessionMessages: () => [toolUse()] },
      terminalCoordinator: { settle() {} },
      toolExecutor,
    },
    resolvedSessionId: 'session_1',
    streamId: 'stream_1',
    model: 'test-model',
    diagnosticToolNamesByCallId: new Map(),
    diagnosticToolEvents: [],
    transcriptCollector: { noteToolStep() {} },
  };
  assert.equal(settleUnfinishedToolRows(ctx, 'terminal_cancelled'), 1);
  const [repair] = ctx.unfinishedToolRepairs;
  const identity = { streamId: 'stream_1', turnId: 'turn_1' };
  const normalized = normalizeTerminalMutations([], [repair], identity, 'now');
  assert.equal(normalized.ok, true);
  return { repair, built: buildInterruptedToolRepairPlan(repair, identity, 'now'), persisted: normalized.repairTurnEvents[0] };
}

test('a Stop during a browser wait tells the model the step was waiting on the user', () => {
  const asked = [];
  const waited = { browserUse: { waitedOnUser: (sessionId, callId) => { asked.push([sessionId, callId]); return true; } } };
  const stopped = planEndOfTurnRepair(true, waited);
  assert.deepEqual(asked, [['session_1', 'call_1']]);
  assert.match(stopped.built.resultMessage.content, /^Tool execution stopped by the user before it finished\. /);
  assert.match(stopped.built.resultMessage.content, /waiting for the user to hand the browser back, so it may not have finished/);
  assert.equal(stopped.persisted.payload.output_text, stopped.built.resultMessage.content);

  const failed = planEndOfTurnRepair(false, waited);
  assert.match(failed.built.resultMessage.content, /^System error: tool execution interrupted/, 'only a Stop gets the note');
});

test('a Stop on any other tool keeps the plain message', () => {
  const notWaited = { browserUse: { waitedOnUser: () => false } };
  assert.equal(planEndOfTurnRepair(true, notWaited).built.resultMessage.content, 'Tool execution stopped by the user before it finished.');
  assert.equal(planEndOfTurnRepair(true, undefined).built.resultMessage.content, 'Tool execution stopped by the user before it finished.');
});

test('a user Stop plans its running tools as cancelled and repairs them as stopped (F3)', () => {
  const { statusForToolResult } = require('../renderer/chat/tool-call-utils');
  const plan = (isUserStop) => planEndOfTurnRepair(isUserStop);

  const stopped = plan(true);
  assert.equal(stopped.repair.patch.tool_call.status, 'cancelled');
  assert.equal(stopped.built.resultMessage.content, 'Tool execution stopped by the user before it finished.');
  assert.equal(stopped.built.resultMessage.tool_result.approval_state, 'cancelled');
  // The event that is persisted (and that trace mode's result row reads).
  assert.equal(stopped.persisted.status, 'cancelled');
  assert.equal(statusForToolResult(stopped.persisted.payload), 'cancelled');
  assert.equal(statusForToolResult(stopped.built.resultMessage.tool_result), 'cancelled');

  const failed = plan(false);
  assert.equal(failed.repair.patch.tool_call.status, 'interrupted');
  assert.match(failed.built.resultMessage.content, /^System error: tool execution interrupted/);
  assert.equal(failed.persisted.status, 'error');
});

// Row 186 audit F3: a copied chat has no turn behind it, so a request still pending in it is recorded as
// cancelled. Call ids repeat across turns (local engines count from call_1), so a result only answers the
// call of its own stream.
test('a copied chat settles approvals still pending, and only those', () => {
  const waiting = { ...toolUse({ status: 'pending_approval', approval_state: 'pending' }), id: 'waiting' };
  const stale = { ...toolUse({ status: 'pending_approval', approval_state: 'pending', parent_stream_id: 'stream_2' }), id: 'stale' };
  const messages = [
    { id: 'user_1', role: 'user', content: 'Hello' },
    waiting,
    stale,
    { id: 'result_2', role: 'assistant', kind: 'tool_result', tool_result: { call_id: 'call_1', parent_stream_id: 'stream_2' } },
    { ...toolUse({ call_id: 'call_3' }), id: 'running' },
    { ...toolUse({ call_id: 'call_4', status: 'complete', approval_state: 'approved' }), id: 'done' },
  ];
  const before = structuredClone(messages);
  const settled = settleCopiedPendingApprovals(messages);
  assert.deepEqual(messages, before, 'the source list is not changed');
  assert.deepEqual(settled.map((message) => [message.id, message.tool_call?.status, message.tool_call?.approval_state]), [
    ['user_1', undefined, undefined],
    ['waiting', 'cancelled', 'cancelled'],
    ['stale', 'pending_approval', 'pending'],
    ['result_2', undefined, undefined],
    ['running', 'running', 'auto'],
    ['done', 'complete', 'approved'],
  ]);
  assert.equal(settled[1].tool_call.tool_name, 'shell');
  assert.deepEqual(settleCopiedPendingApprovals(null), []);
});
