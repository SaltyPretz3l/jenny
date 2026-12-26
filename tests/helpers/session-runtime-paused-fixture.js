'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { stableJson } = require('../../services/session-runtime/contracts');
const { buildAdmittedContinuationContext } = require('../../services/session-runtime/continuation-context');
const { encodeContinuation } = require('../../services/session-runtime/continuation-contracts');
const { createManagedContinuationBoundary } = require('../../services/backend/runtime-continuation-managed');
const { persistRuntimeContinuationPrefix } = require('../../services/backend/runtime-continuation-prefix');

function hash(value) { return createHash('sha256').update(stableJson(value)).digest('hex'); }
function bytes(value) { return Buffer.from(stableJson(value)).toString('base64'); }

// What a pause before `call_id` saves for the started turn `h.starts[entryIndex]`.
function boundaryFor(h, entryIndex, { callId, toolId, args }) {
  const work = h.runtime.store.get(h.started.work_id);
  const { request } = h.starts[entryIndex];
  const inference = request.runtimeOperationGateway.inference;
  if (inference.snapshot().reserved) {
    // Model the generation that produced the call: its admission consumes the
    // reserved lane, and settlement must precede the pause.
    const binding = { api_version: '2026-10-15', schema_version: 1, kind: 'inference',
      operation_id: 'paused_fixture_generation', request_id: work.attempt.stream_id,
      session_id: work.session_id, authority_revision: work.attempt.authority_revision };
    assert.equal(inference.handle({ ...binding, phase: 'admit', engine_type: request.runtimeRoute.engine_type,
      maxima: { inference_requests: 1, input_tokens: 32, output_tokens: 32 } }).status, 'granted');
    assert.equal(inference.handle({ ...binding, phase: 'settle', status: 'succeeded',
      cleanup: 'confirmed', consumption: 'unknown', charge_consumption: true }).status, 'settled');
  }
  const context = buildAdmittedContinuationContext({ work, attempt: work.attempt, route: request.runtimeRoute,
    executionContext: h.service.sessionExecutionAuthority.toExecutionContext(request.runtimeExecutionAuthority) });
  const frozen = { call_id: callId, tool_name: toolId, visible_tool_arguments: args,
    effective_tool_arguments: args, injected_arg_keys: [], effective_args_fingerprint: hash(args),
    execution_context_payload: { session_id: work.session_id, logical_turn_id: work.turn_id,
      authority_revision: work.attempt.authority_revision, project_id: work.project_id,
      root_id: work.authority.root_id, root_revision: work.authority.root_revision } };
  const calls = [{ call_id: callId, tool_id: toolId, arguments: args,
    idempotency_key: '', coerced: false, malformed_arguments: false, argument_repairs: [] }];
  return { work, request, context, frozen, calls,
    historySelector: { schema_version: 1, history_scope: 'session', compaction_ref: null,
      canonical_cutoff: { boundary_message_count: 0, boundary_message_id: null, sha256: hash([]) } },
    material: { tool_calls: calls, tool_batch_bytes: bytes({ calls }), tool_batch_sha256: hash({ calls }),
      frozen_input: frozen, frozen_input_bytes: bytes(frozen), frozen_input_sha256: hash(frozen) },
    collector: events => ({ canonicalPrimary: true, sessionId: work.session_id, turnId: work.turn_id,
      attemptId: work.attempt.stream_id, capturedEvents: events, flushJournalEvents() {} }),
    assertCurrent: () => { request.runtimeAssertCurrent(); return true; } };
}

// The person pauses the started turn before its first tool call; returns the checkpoint reference.
async function pauseTurn(h, entryIndex = 0) {
  const paused = h.runtime.pause(h.started.work_id, { expectedRevision: h.runtime.store.get(h.started.work_id).revision });
  assert.equal(paused.status, 'requested', JSON.stringify(paused));
  const f = boundaryFor(h, entryIndex, { callId: 'read_1', toolId: 'read_file', args: { path: 'fixture.txt' } });
  const boundary = createManagedContinuationBoundary({ context: f.context, collector: f.collector([]),
    checkpointStore: h.runtime.checkpointStore, conversationStore: h.runtime.conversationStore,
    getCurrentWork: () => h.runtime.store.get(f.work.work_id), assertCurrent: f.assertCurrent, assertProtocol: () => true,
    gateway: f.request.runtimeOperationGateway, historySelector: f.historySelector });
  const reply = await boundary.handleOperation({ api_version: '2026-10-15', schema_version: 1, kind: 'continuation',
    phase: 'pause_probe', request_id: f.work.attempt.stream_id, session_id: f.work.session_id,
    authority_revision: f.work.attempt.authority_revision, operation_id: 'read_1', continuation_context: f.context,
    ...f.material,
    position: { completed_iterations: 1, current_iteration: 1, remaining_iterations: 7,
      tool_call_limit: 20, tool_calls_consumed: 1, active_budget_ms_remaining: 5000, ordered_call_ids: ['read_1'] },
    eligibility: { pending_call_index: 0, prior_outcome_count: 0, emitted_tool_execution_count: 0,
      preview_count: 0, approval_pending: false, mutation_started: false } });
  assert.equal(reply.status, 'checkpointed', JSON.stringify(reply));
  h.starts[entryIndex].settle(boundary.settlePause({ status: 'paused', request_id: f.work.attempt.stream_id,
    checkpoint_ref: reply.checkpoint_ref }, { actorRegistry: h.service.sessionTurnActors,
    lease: f.request.turnLease, pendingToolApprovals: new Map(), pendingUserQuestions: new Map() }));
  return reply.checkpoint_ref;
}

// What an older Jenny left on disk for a run waiting in the retired `session_wait` on `child`.
function pauseInRetiredWait(h, child) {
  const args = { child_work_id: child.child_work_id };
  const f = boundaryFor(h, 0, { callId: 'wait_1', toolId: 'session_wait', args });
  const stream = f.work.attempt.stream_id;
  const events = ['tool_use', 'tool_executing', 'tool_result'].map((kind, index) => ({
    event_id: `${stream}:canonical:${index + 1}`, turn_id: f.work.turn_id, kind,
    status: ['pending', 'running', 'completed'][index], tool_call_id: 'spawn_1',
    primary_message_id: `${kind}_${f.work.turn_id}_spawn_1`, source_message_ids: [],
    payload: { canonical_seq: index + 1,
      canonical_event_type: ['tool_call_requested', 'tool_execution_started', 'tool_execution_completed'][index],
      tool_name: 'session_spawn', tool_input: { task: 'Read the project' },
      ...(index === 2 ? { success: true, tool_output_summary: JSON.stringify(child) } : {}) } }));
  const { checkpointStore, conversationStore } = h.runtime;
  const prefix = persistRuntimeContinuationPrefix({ collector: f.collector(events), conversationStore,
    sessionId: f.work.session_id, turnId: f.work.turn_id, streamId: stream,
    assertCurrent: f.assertCurrent, validateDecision: () => true });
  const checkpointId = `checkpoint_${hash({ stream, wait: 'wait_1' })}`;
  const candidate = conversationStore.preparePendingContinuation(f.work.session_id, { checkpoint_id: checkpointId,
    source_attempt: f.context.source_attempt, stream_id: stream, through_seq: prefix.through_seq,
    projection_event_ids: prefix.projection_event_ids, history_selector: f.historySelector, ...f.material }, f.work);
  const { body } = encodeContinuation({ schema_version: 1, kind: 'before_dependency_wait',
    completed_spawn_refs: [{ call_id: 'spawn_1', child_work_id: child.child_work_id, result_sha256: hash(child) }],
    identity: { checkpoint_id: checkpointId, work_id: f.work.work_id, turn_id: f.work.turn_id,
      request_id: stream, trace_id: null, session_id: f.work.session_id },
    source_attempt: f.context.source_attempt, authority: f.context.authority, route: f.context.route,
    canonical_refs: candidate.canonicalRefs,
    position: { completed_iterations: 2, current_iteration: 2, remaining_iterations: 6,
      tool_call_limit: 20, tool_calls_consumed: 2, active_budget_ms_remaining: 5000, ordered_call_ids: ['wait_1'] },
    pending_call: { call_id: 'wait_1', tool_id: 'session_wait',
      effective_args_sha256: f.frozen.effective_args_fingerprint, frozen_input_ref: candidate.frozenInputRef },
    wait: { kind: 'dependency', operation_id: 'wait_1', resource_class: null, dependency_id: child.child_work_id },
    eligibility: { pending_call_index: 0, prior_outcome_count: 1, emitted_tool_execution_count: 1,
      preview_count: 0, approval_pending: false, mutation_started: false } });
  const reference = checkpointStore.begin(body, f.work, { canonicalBytes: candidate.encodedArtifactBytes });
  assert.equal(conversationStore.publishPendingContinuation(candidate, { durable: true }).durable, true);
  checkpointStore.commit(reference, f.work);
  const release = h.service.sessionTurnActors.pauseForCheckpoint(f.request.turnLease, { settleJournal: () => true });
  assert.equal(release.released, true);
  h.starts[0].settle({ status: 'paused', producerSettled: true, canonicalSettled: true,
    checkpointSettled: true, checkpointRef: reference });
  return reference;
}

module.exports = { pauseTurn, pauseInRetiredWait };
