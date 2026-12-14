'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  assignRenderMessageIds,
  applyViewModelEnrichments,
} = require('../renderer/chat/renderer-stream-rehydrate');

test('assignRenderMessageIds assigns direct owners and attaches non-owner rows to next then previous owner', () => {
  const rows = [
    { kind: 'reasoning_phase', primary_message_id: 'r1' },
    { kind: 'assistant_text', primary_message_id: 'a1' },
    { kind: 'reasoning_phase', primary_message_id: 'r2' },
    { kind: 'assistant_text', primary_message_id: 'a2' },
    { kind: 'reasoning_phase', primary_message_id: 'r3' },
  ];
  const result = assignRenderMessageIds(rows);
  assert.equal(result, rows);
  // Leading non-owner adopts the next direct owner (a1)
  assert.equal(rows[0].render_message_id, 'a1');
  assert.equal(rows[1].render_message_id, 'a1');
  // Middle non-owner adopts the next direct owner (a2)
  assert.equal(rows[2].render_message_id, 'a2');
  assert.equal(rows[3].render_message_id, 'a2');
  // Trailing non-owner falls back to previous direct owner (a2)
  assert.equal(rows[4].render_message_id, 'a2');
});

test('assignRenderMessageIds falls back to row primary_message_id when no direct owner exists', () => {
  const rows = [
    { kind: 'reasoning_phase', primary_message_id: 'r1' },
    { kind: 'reasoning_phase', primary_message_id: 'r2' },
  ];
  assignRenderMessageIds(rows);
  assert.equal(rows[0].render_message_id, 'r1');
  assert.equal(rows[1].render_message_id, 'r2');
});

test('applyViewModelEnrichments stamps raw_terminal and updates tool/approval states without clobbering resolved approvals', () => {
  const rows = [
    { kind: 'tool_call', tool_call_id: 'c1', payload: { state: 'awaiting_approval' } },
    { kind: 'approval_gap', tool_call_id: 'c1', payload: { state: 'pending' } },
    { kind: 'approval_gap', tool_call_id: 'c2', payload: { state: 'resolved' } },
    { kind: 'tool_result', tool_call_id: 'c1', payload: { raw_terminal: 'existing' } },
  ];
  const viewModel = {
    toolCalls: [
      { toolCallId: 'c1', state: 'interrupted', rawTerminal: 'aborted_by_error' },
      { toolCallId: 'c2', state: 'interrupted', rawTerminal: 'aborted_by_error' },
    ],
  };
  applyViewModelEnrichments(rows, viewModel);
  assert.equal(rows[0].payload.state, 'interrupted');
  assert.equal(rows[0].payload.raw_terminal, 'aborted_by_error');
  assert.equal(rows[1].payload.state, 'interrupted');
  // Already-resolved approval_gap must not be overwritten to interrupted
  assert.equal(rows[2].payload.state, 'resolved');
  // Existing raw_terminal must not be overwritten
  assert.equal(rows[3].payload.raw_terminal, 'existing');
});
