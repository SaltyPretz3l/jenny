'use strict';

const { StringDecoder } = require('node:string_decoder');
const { validId } = require('./contracts');
const { fail } = require('./lineage-contracts');
const { resolveChildLineage } = require('./runtime-work-authority');
const { getTrustedExecutionBinding } = require('../backend/session-execution-authority');
const { RUNTIME_ERROR_CODES, TOOL_ERROR_CODES } = require('../backend/error-codes');
const { helperReport } = require('../backend/session-report-records');
const { helperFailure } = require('../backend/helper-failure');

const CHILD_RESULT_MAX_BYTES = 32768;
const CHILD_ERROR_FAMILIES = Object.freeze({
  capacity: ['lineage_descendant_capacity', 'lineage_root_capacity', 'runtime_child_chat_capacity', 'runtime_child_publication_capacity',
    'budget_exhausted', 'budget_root_capacity', 'pending_capacity'],
  invalid: ['runtime_child_arguments_invalid', 'lineage_spawn_conflict', 'lineage_parent_invalid'],
  policy: ['runtime_child_capability_required', 'runtime_child_parent_not_current', 'runtime_child_root_grant_required', 'runtime_child_result_unavailable',
    'lineage_root_cancelled', 'lineage_restored_authority_required', 'runtime_child_session_changed'],
});

// The public reason and CMP code of a child operation failure; `extra` widens a family
// for one caller. Anything unlisted is redacted.
function classifyRuntimeChildError(error, extra = {}) {
  const reason = error?.code;
  const family = ['capacity', 'invalid', 'policy'].find(name => CHILD_ERROR_FAMILIES[name].includes(reason)
    || extra[name]?.includes(reason));
  const code = { capacity: RUNTIME_ERROR_CODES.RESOURCE_EXCEEDED, invalid: RUNTIME_ERROR_CODES.INVALID_REQUEST,
    policy: TOOL_ERROR_CODES.POLICY_DENIED }[family] || TOOL_ERROR_CODES.EXECUTION_FAILED;
  return { reason: family ? reason : 'runtime_child_operation_failed', code };
}

// What a helper_batch wait reads: the helper's own report (not every answer row) in the same byte budget, whether it
// is partly done, and for a failed one why, in plain words (never the saved error text).
function helperOutcome(messages, child) {
  const report = helperReport(messages, child.turn_id);
  const bytes = Buffer.from(report.text);
  const truncated = bytes.length > CHILD_RESULT_MAX_BYTES;
  const failure = child.status === 'failed' ? helperFailure(messages, child.turn_id) : null;
  return { result: truncated ? new StringDecoder('utf8').write(bytes.subarray(0, CHILD_RESULT_MAX_BYTES)) : report.text,
    truncated, partial: child.status === 'completed' && report.partial,
    failure: failure && { code: failure.code, message: failure.message } };
}

// Proves the child belongs to this parent turn; `options.stop` also reads its result as `helperOutcome`.
function readRuntimeChildResult({ runtime, work }, childWorkId, options = {}) {
  if (!validId(childWorkId)) fail('runtime_child_arguments_invalid');
  const child = runtime.store.get(childWorkId);
  const { child: proof } = resolveChildLineage(runtime, child);
  if (proof.parent_work_id !== work.work_id || proof.parent_turn_id !== work.turn_id) fail('runtime_child_result_unavailable');
  const terminal = ['completed', 'failed', 'cancelled'].includes(child.status)
    && !runtime.scheduler.active.has(child.work_id) && !runtime.scheduler.cancellationFences.has(child.work_id);
  if (!terminal) return { child_work_id: child.work_id, status: 'pending' };
  const session = runtime.conversationStore.getSession(child.session_id);
  if (session?.session_incarnation !== proof.session_incarnation) fail('runtime_child_session_changed');
  return { child_work_id: child.work_id, session_id: child.session_id, turn_id: child.turn_id, status: child.status,
    ...(options.stop ? helperOutcome(session.messages, child) : {}) };
}
// What the sidecar needs of a specialist's record: who it is, what it was told, and what it may use.
function specialistWire({ schema_version, ref, name, instructions, tools, hidden_skills, max_turns, memory }) {
  return { schema_version, ref, name, instructions, tools, hidden_skills, max_turns, memory };
}

function applyRuntimeChildSendFields(params, binding, gateway, continuationSend, budgetRequired) {
  Object.assign(params, continuationSend?.fields, { ...(budgetRequired ? { inference_budget_required: true } : {}),
    ...(budgetRequired && getTrustedExecutionBinding(binding)?.readOnly ? { runtime_child_read_only: true } : {}),
    // Row 257 1B: a turn that may parent helpers offers helper_batch; a helper's own request names its parent call.
    ...(gateway?.children?.batch && params.execution_context ? { runtime_helpers_enabled: true,
      // Row 257 1F: also tells the sidecar that a delegate task's `background` may run in the background.
      ...(gateway.children.background === true ? { runtime_helpers_background: true } : {}),
      // Row 257 Wave 3: a delegate task's `resume` may continue a helper of this chat exactly.
      ...(gateway.children.resume === true ? { runtime_helpers_resume: true } : {}),
      // Row 257 Wave 4: a delegate task's `mode: write` may run as a writing helper.
      ...(gateway.children.write === true ? { runtime_helpers_write: true } : {}),
      // Row 257 Wave 6: a delegate task's `fork` may start a helper with a copy of the chat.
      ...(gateway.children.fork === true ? { runtime_helpers_fork: true } : {}),
      // Row 257 Wave 5: the approved specialists a delegate task may name.
      ...(gateway.children.specialists?.length ? { runtime_helpers_specialists: gateway.children.specialists } : {}) } : {}),
    ...(gateway?.helper && params.execution_context ? { runtime_helper: gateway.helper } : {}),
    // Wave 4: where a writing helper writes; absent on a reading helper.
    ...(gateway?.helperWrite && params.execution_context ? { runtime_helper_write: gateway.helperWrite } : {}),
    // Wave 6: its transcript starts with a copy of the chat.
    ...(gateway?.helperFork && params.execution_context ? { runtime_helper_fork: true } : {}),
    // Wave 6: it may message the other helpers of its run.
    ...(gateway?.helperPeers && params.execution_context ? { runtime_helper_peers: true } : {}),
    // Row 286: a helper that only reads may search and read the web.
    ...(gateway?.helperWeb && params.execution_context ? { runtime_helper_web: true } : {}),
    // Wave 5: the specialist this helper runs as.
    ...(gateway?.helperSpecialist && params.execution_context ? { runtime_helper_specialist: specialistWire(gateway.helperSpecialist) } : {}) });
  // A helper starts no helper (owner, 2026-12-22), nor does a child of an approved run. Said here and not in the child's stored
  // tool preferences: its grant fingerprints those, so a child published before this could no longer be resumed.
  // A run that only reads is marked the same way, but it has children of its own.
  if (params.runtime_helper || (params.runtime_child_read_only && !gateway?.children)) {
    params.tool_preferences = { ...params.tool_preferences,
      disabled_tools: [...new Set([...(params.tool_preferences?.disabled_tools || []), 'delegate'])].sort() };
  }
}

module.exports = { readRuntimeChildResult, applyRuntimeChildSendFields, classifyRuntimeChildError };
