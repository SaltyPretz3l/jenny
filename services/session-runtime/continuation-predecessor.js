'use strict';
const { createHash } = require('node:crypto');
const { stableJson, normalizeCheckpointRef } = require('./contracts');
const { completedEffectRefs } = require('./continuation-effect-refs');
function fail() { throw new Error('runtime_continuation_predecessor_invalid'); }
function eventStream(event) {
  return event.payload?.parent_stream_id || String(event.event_id || '').split(':')[0];
}
// A resumed queue wait runs its removed calls first and in their saved order.
function assertPredecessorWaitOrder(previous, current, events) {
  if (previous.kind !== 'before_tool_dispatch') return;
  const old = previous.position.ordered_call_ids;
  const retained = old.filter(id => current.position.ordered_call_ids.includes(id));
  const removed = old.filter(id => !retained.includes(id));
  const added = current.completed_effect_refs.slice((previous.completed_effect_refs || []).length);
  if (stableJson(old.slice(0, removed.length)) !== stableJson(removed)
    || stableJson(added.slice(0, removed.length).map(ref => ref.call_id)) !== stableJson(removed)
    || (retained.length && added.length !== removed.length)) fail();
  let cursor = 0;
  for (const event of events) {
    if (cursor === removed.length) break;
    if (eventStream(event) !== current.source_attempt.stream_id
      || !['tool_executing', 'tool_result'].includes(event.kind)) continue;
    if (event.tool_call_id !== removed[cursor]) fail();
    if (event.kind === 'tool_result') cursor++;
  }
  if (cursor !== removed.length) fail();
}
function readContinuationPredecessor(runtime, work, reference, visited = new Set()) {
  const ref = normalizeCheckpointRef(reference);
  if (!ref || visited.size >= 20 || visited.has(ref.checkpoint_id)
    || ref.source_attempt.stream_id === work.attempt.stream_id
    || ref.source_attempt.attempt_id === work.attempt.attempt_id) fail();
  visited.add(ref.checkpoint_id);
  const source = { ...work, attempt: ref.source_attempt, checkpoint_ref: ref };
  const checkpoint = runtime.checkpointStore.readHistorical(ref, source);
  const digest = value => createHash('sha256').update(stableJson(value)).digest('hex');
  if (!['before_decision_wait', 'before_tool_dispatch'].includes(checkpoint.kind)
    || checkpoint.authority.sha256 !== digest(work.authority) || checkpoint.route.sha256 !== digest(work.input.route)
    || checkpoint.canonical_refs.request_ref.sha256 !== work.submission_hash) fail();
  const payload = runtime.conversationStore.resolvePendingContinuation(checkpoint, source,
    { includePayload: true, historical: true });
  if (!payload.valid || !Array.isArray(payload.turnEvents)) fail();
  if (checkpoint.quota_state) require('./quota-state').assertQuotaCoverage(
    checkpoint.quota_state, payload.toolBatch.calls, require('./quota-state').quotaEffects(payload.turnEvents));
  const previous = checkpoint.prior_checkpoint_ref
    ? readContinuationPredecessor(runtime, source, checkpoint.prior_checkpoint_ref, visited) : null;
  const inherited = new Set((previous?.payload.turnEvents || []).map(event => event.event_id));
  const events = payload.turnEvents.filter(event => !inherited.has(event.event_id));
  // Late imports keep existing proof entrypoints callable without a startup cycle.
  const { assertDecisionProgress, proveDecisionPrefix } = require('../backend/runtime-decision-proof');
  if (previous) {
    assertDecisionProgress({ ...previous.checkpoint,
      completed_effect_refs: previous.checkpoint.completed_effect_refs || completedEffectRefs(previous.payload.turnEvents) },
    checkpoint, previous.payload.toolBatch.calls, payload.toolBatch.calls, previous.payload, payload);
    assertPredecessorWaitOrder(previous.checkpoint, checkpoint, events);
  }
  if (checkpoint.mutation_ref && runtime.mutationJournalProof?.verify({ work: source,
    reference: checkpoint.mutation_ref, decision: checkpoint.decision,
    completedRefs: checkpoint.completed_effect_refs, historical: true })?.valid !== true) fail();
  if (checkpoint.kind === 'before_tool_dispatch') {
    require('../backend/runtime-resource-proof').proveResourcePrefix({ work: source,
      position: checkpoint.position, completedRefs: checkpoint.completed_effect_refs || [], pendingCalls: payload.toolBatch.calls,
      events, priorEvents: previous?.payload.turnEvents || [] });
  } else {
    proveDecisionPrefix({ work: source, decision: checkpoint.decision, completedRefs: checkpoint.completed_effect_refs,
      pendingCalls: payload.toolBatch.calls, events, priorEvents: previous?.payload.turnEvents || [] });
  }
  return { checkpoint, payload, reference: ref };
}
module.exports = { readContinuationPredecessor, assertPredecessorWaitOrder };
