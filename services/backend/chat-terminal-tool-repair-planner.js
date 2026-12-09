'use strict';

const { normalizeId } = require('../shared/normalize');

const TERMINAL_TOOL_STATUSES = new Set([
  'cancelled', 'complete', 'completed', 'denied', 'error', 'failed', 'interrupted',
]);

function normalizeStatus(value) {
  const status = normalizeId(value)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s.-]+/g, '_')
    .toLowerCase();
  if (status === 'completed') return 'complete';
  if (status === 'failed') return 'error';
  return status;
}

function completedToolCallIds(messages, streamId) {
  const completed = new Set();
  for (const message of messages) {
    if (normalizeId(message?.kind) !== 'tool_result') continue;
    const result = message?.tool_result || {};
    if (normalizeId(result.parent_stream_id) !== streamId) continue;
    const callId = normalizeId(result.call_id);
    if (callId) completed.add(callId);
  }
  return completed;
}

function planTerminalToolRepairs(messages, streamId, {
  model = '',
  terminalState = 'interrupted',
} = {}) {
  if (!Array.isArray(messages) || !normalizeId(streamId)) {
    return { ok: false, reason: 'invalid_tool_repair_input', repairs: [] };
  }
  const normalizedStreamId = normalizeId(streamId);
  const normalizedTerminalState = normalizeStatus(terminalState);
  const repairState = TERMINAL_TOOL_STATUSES.has(normalizedTerminalState)
    ? normalizedTerminalState
    : 'interrupted';
  const completed = completedToolCallIds(messages, normalizedStreamId);
  const seenCallIds = new Set();
  const seenMessageIds = new Set();
  const repairs = [];
  for (const message of messages) {
    if (normalizeId(message?.kind) !== 'tool_use') continue;
    const toolCall = message?.tool_call || {};
    if (normalizeId(toolCall.parent_stream_id) !== normalizedStreamId) continue;
    const status = normalizeStatus(toolCall.status);
    const approvalState = normalizeStatus(toolCall.approval_state);
    if (
      TERMINAL_TOOL_STATUSES.has(status)
      || (status !== 'running' && status !== 'pending_approval' && approvalState !== 'pending')
    ) {
      continue;
    }
    const messageId = normalizeId(message.id);
    const callId = normalizeId(toolCall.call_id);
    if (!messageId || !callId) {
      return { ok: false, reason: 'malformed_nonterminal_tool_row', repairs: [] };
    }
    if (seenMessageIds.has(messageId) || seenCallIds.has(callId)) {
      return { ok: false, reason: 'ambiguous_nonterminal_tool_row', repairs: [] };
    }
    seenMessageIds.add(messageId);
    seenCallIds.add(callId);
    repairs.push({
      messageId,
      callId,
      model: normalizeId(model),
      ...(completed.has(callId) ? { synthesizeResult: false } : {}),
      patch: {
        tool_call: {
          ...toolCall,
          call_id: callId,
          status: repairState,
          ...(status === 'pending_approval' || approvalState === 'pending'
            ? { approval_state: repairState }
            : {}),
        },
      },
    });
  }
  return { ok: true, reason: null, repairs };
}

// A copy of a chat (a branch, an import rebuilt from its messages) has no turn behind it, so an approval
// still pending in it can never be answered: the copy records it as cancelled instead of drawing a card
// (row 186 audit F3). A result for the same call of the same stream means the row is only stale.
function settleCopiedPendingApprovals(messages) {
  const source = Array.isArray(messages) ? messages : [];
  const keyOf = (record) => `${normalizeId(record?.parent_stream_id)}
${normalizeId(record?.call_id)}`;
  const answered = new Set(source.filter((message) => normalizeId(message?.kind) === 'tool_result')
    .map((message) => keyOf(message.tool_result)));
  return source.map((message) => {
    const toolCall = normalizeId(message?.kind) === 'tool_use' ? message.tool_call : null;
    if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) return message;
    const pending = normalizeStatus(toolCall.status) === 'pending_approval'
      || normalizeStatus(toolCall.approval_state) === 'pending';
    if (!pending || answered.has(keyOf(toolCall))) return message;
    return { ...message, tool_call: { ...toolCall, status: 'cancelled', approval_state: 'cancelled' } };
  });
}

function drainPendingApprovalWaiters(service, streamId, terminalState = 'cancelled') {
  const pending = service?.pendingToolApprovals;
  const normalizedStreamId = normalizeId(streamId);
  if (!(pending instanceof Map) || !normalizedStreamId) return 0;
  let drained = 0;
  for (const [callId, waiter] of [...pending.entries()]) {
    if (normalizeId(waiter?.streamId) !== normalizedStreamId) continue;
    try {
      waiter.resolve?.(false, normalizeId(terminalState) || 'cancelled');
    } catch (error) {
      service?._emitServiceLog?.('WARN', 'lifecycle.approval_waiter_drain_failed', {
        streamId: normalizedStreamId,
        callId: normalizeId(callId),
        error: String(error?.message || error || 'unknown_error'),
      });
    } finally {
      pending.delete(callId);
      drained += 1;
    }
  }
  return drained;
}

module.exports = {
  drainPendingApprovalWaiters,
  planTerminalToolRepairs,
  settleCopiedPendingApprovals,
};
