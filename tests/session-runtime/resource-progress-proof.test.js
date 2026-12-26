"use strict";
const assert = require('node:assert/strict');
const test = require('node:test');
const { createHash } = require('node:crypto');
const { proveResourcePrefix } = require('../../services/backend/runtime-resource-proof');
const work = { session_id: 'session_1', turn_id: 'turn_1', attempt: { stream_id: 'stream_1' } };
const pendingCalls = [{ call_id: 'pending_1', tool_id: 'read_file', arguments: { path: 'two.txt' } }];
function fixture() {
  return { work, pendingCalls, position: { tool_calls_consumed: 2 }, completedRefs: [{ call_id: 'done_1', tool_id: 'read_file', success: true,
    result_sha256: createHash('sha256').update('one').digest('hex') }], events: [
    { event_id: 'stream_1:1', turn_id: 'turn_1', kind: 'tool_executing', tool_call_id: 'done_1',
      payload: { canonical_seq: 1, tool_name: 'read_file', canonical_event_type: 'tool_execution_started' } },
    { event_id: 'stream_1:2', turn_id: 'turn_1', kind: 'tool_result', tool_call_id: 'done_1',
      payload: { canonical_seq: 2, tool_name: 'read_file', success: true, tool_output_summary: 'one' } },
    { event_id: 'stream_1:3', turn_id: 'turn_1', kind: 'tool_use', tool_call_id: 'pending_1',
      payload: { canonical_seq: 3, tool_name: 'read_file', canonical_event_type: 'tool_call_requested', tool_input: { path: 'two.txt' } } },
  ] };
}
test('resource prefix proves only completed results and the exact unstarted suffix', () => {
  assert.deepEqual(proveResourcePrefix(fixture()), { valid: true, emittedCount: 1 });
  for (const mutate of [
    input => { input.position.tool_calls_consumed = 1; },
    input => { input.events[2].kind = 'tool_executing'; },
    input => { input.events[2].kind = 'approval_requested'; },
    input => { input.events[2].payload.tool_input.path = 'changed'; },
    input => { input.events[1].payload.tool_output_summary = 'changed'; },
    input => { input.events[1].payload.success = false; },
    input => { input.events[1].payload.metadata = { workspace_change_set: {} }; },
    input => { input.events[1].event_id = 'foreign:2'; },
    input => { input.completedRefs = []; },
    input => { input.events.push({ ...input.events[1], event_id: 'stream_1:4' }); },
    input => { input.events[0].tool_call_id = 'uncertain'; },
  ]) { const input = structuredClone(fixture()); mutate(input); assert.throws(() => proveResourcePrefix(input)); }
});

test('resource predecessor consumes only an ordered prefix before executing a later call', () => {
  const { assertPredecessorWaitOrder } = require('../../services/session-runtime/continuation-predecessor');
  const previous = { kind: 'before_tool_dispatch', position: { ordered_call_ids: ['a', 'b'] }, completed_effect_refs: [] };
  const next = ids => ({ position: { ordered_call_ids: ids }, source_attempt: { stream_id: 'new' },
    completed_effect_refs: ['a', 'b'].filter(id => !ids.includes(id)).map(call_id => ({ call_id })) });
  const event = (id, kind, seq) => ({ event_id: `new:${seq}`, kind, tool_call_id: id });
  assert.doesNotThrow(() => assertPredecessorWaitOrder(previous, next(['a', 'b']), []));
  assert.doesNotThrow(() => assertPredecessorWaitOrder(previous, next(['b']), [event('a', 'tool_executing', 1), event('a', 'tool_result', 2)]));
  assert.throws(() => assertPredecessorWaitOrder(previous, next(['a']), [event('b', 'tool_result', 1)]));
  assert.throws(() => assertPredecessorWaitOrder(previous, next([]), [event('a', 'tool_executing', 1), event('b', 'tool_executing', 2), event('a', 'tool_result', 3), event('b', 'tool_result', 4)]));
  const unstarted = next(['a', 'b']); unstarted.completed_effect_refs.push({ call_id: 'new_call' });
  assert.throws(() => assertPredecessorWaitOrder(previous, unstarted, [event('new_call', 'tool_result', 1)]));
});

test('decision progress refuses missing prior pending outcomes, reordered calls and replenished budgets', () => {
  const { assertDecisionProgress } = require('../../services/backend/runtime-decision-proof');
  const savedCalls = ['approved', 'dropped'].map(call_id => ({ call_id, tool_id: 'read_file' }));
  const position = { tool_call_limit: 20, tool_calls_consumed: 3, current_iteration: 2,
    completed_iterations: 2, remaining_iterations: 6, active_budget_ms_remaining: 5000 };
  const previous = { kind: 'before_decision_wait', position, completed_effect_refs: [] };
  const current = { prior_effect_count: 0, position: { ...position, tool_calls_consumed: 4 },
    completed_effect_refs: savedCalls.map(call => ({ ...call, success: call.call_id === 'approved' })) };
  const next = [{ call_id: 'next_1', tool_id: 'read_file' }];
  assert.doesNotThrow(() => assertDecisionProgress(previous, current, savedCalls, next));
  assert.throws(() => assertDecisionProgress(previous, { ...current, completed_effect_refs: current.completed_effect_refs.slice(0, 1) }, savedCalls, next), /pending_progress/);
  for (const patch of [{ tool_call_limit: 21 }, { tool_calls_consumed: 3 },
    { remaining_iterations: 7 }, { active_budget_ms_remaining: 5001 }]) {
    assert.throws(() => assertDecisionProgress(previous, { ...current, position: { ...current.position, ...patch } }, savedCalls, next));
  }
  assert.throws(() => assertDecisionProgress(previous, { ...current, completed_effect_refs: [] }, savedCalls, [...savedCalls].reverse()), /pending_order/);
});

test('completed effect refs accept a ceiling-sized turn and refuse one event more', () => {
  const { completedEffectRefs } = require('../../services/session-runtime/continuation-effect-refs');
  const { MAX_CONTINUATION_TURN_EVENTS } = require('../../services/session-runtime/continuation-events');
  const reasoning = { kind: 'reasoning_phase', payload: { text: 'r' } };
  assert.deepEqual(completedEffectRefs(Array(MAX_CONTINUATION_TURN_EVENTS).fill(reasoning)), []);
  assert.throws(() => completedEffectRefs(Array(MAX_CONTINUATION_TURN_EVENTS + 1).fill(reasoning)),
    /runtime_continuation_effects_unproven/);
});
