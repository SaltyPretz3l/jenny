// Session and message record normalization for ElectronSessionStore. Pure
// functions over a raw record; the store and its split-layout backend call
// these on every read and write.
const {
  normalizeConversationMode,
  normalizeInteractiveRoundCount,
  normalizeInteractiveSequenceState,
  normalizePendingQuestionBatch,
  normalizePendingPlanProposal,
  normalizePlanMode,
  normalizeMessageFields,
  normalizeSkillInvocationMetadata,
} = require('./message-normalization');
const { bookmarkFields } = require('./session-bookmarks');
const { normalizeContextPreferences } = require('./context-preferences');
const {
  normalizeActiveTurn,
  normalizePreferredModel,
  normalizeReasoningEffort,
  normalizeSessionProjectId,
  normalizeComposerDraft, normalizeSessionStartDate, normalizeSessionWorktreePath,
  normalizeToolCategoryOverrides, normalizeToolConnectionOverrides,
  teamConversationFields,
} = require('./session-normalizers');
const { normalizeRunMode } = require('./session-preferences-patch');
const { normalizeCompactionSnapshot } = require('./session-compaction-snapshot');
const { normalizeSessionContextUsage } = require('./session-context-usage');
const { normalizeAndSortTurnEvents } = require('./session-turn-events');
const {
  createOfficialImagePluginSession,
  enforcePluginOperationMetadataBudget,
  normalizeHelperPaths,
  normalizeHelperWriteState,
  normalizeHelperMeta,
  normalizePluginSession,
  normalizePromotedFrom,
  normalizeSessionType,
} = require('./session-type');
const {
  normalizeBranchOrigin,
  normalizeDiagnosticMetadata,
  normalizeLinkedSessionIds, normalizeLinkedTaskId,
} = require('./session-store-migrations');
const { previewOfLast } = require('./session-message-store-helpers');
const { preserveRuntimeContinuations } = require('./runtime-continuation-records');
const { normalizeFailureRetryReasoningSnapshots } = require('./session-failure-retry-reasoning');
const { normalizeSuggestedChanges } = require('./suggested-changes-store');
const { normalizeCoordinationFields } = require('./session-coordination-records');
const { normalizeSessionRole } = require('./primary-session');

function nowIso() {
  return new Date().toISOString();
}

// An ISO-8601 UTC stamp as nowIso() writes it.
function isIsoStamp(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/u.test(value) && Number.isFinite(Date.parse(value));
}

function clipTitle(value) {
  const normalized = String(value || '').replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return 'New Chat';
  }
  return normalized.length > 80 ? `${normalized.slice(0, 77).trim()}...` : normalized;
}

// Non-enumerable sentinel stamped on every normalizeMessage output recording the
// fallback model it was normalized under: normalizeSession identity-skips a message
// whose fallbackModel is unchanged (O(touched messages) per chunk commit). Never
// serialized, spread or visible to deepEqual.
const NORMALIZED_MESSAGE_MODEL = Symbol('normalizedMessageModel');

function normalizeMessage(input, fallbackModel = '') {
  const normalizedFields = normalizeMessageFields(input, fallbackModel);
  if (!normalizedFields) {
    return null;
  }
  const normalized = {
    ...normalizedFields,
    finalizedAt: input.finalizedAt == null ? null : String(input.finalizedAt),
    interactive_round_recap: input.interactive_round_recap || null,
    skill_invocation: normalizeSkillInvocationMetadata(input.skill_invocation),
  };
  Object.defineProperty(normalized, NORMALIZED_MESSAGE_MODEL, {
    value: String(fallbackModel || ''),
    enumerable: false,
    writable: false,
    configurable: true,
  });
  return normalized;
}

function normalizeSession(sessionId, input = {}, { reuseTaggedMessages = false } = {}) {
  const fallbackModel = String(input.last_model_used || '');
  const composerDraft = normalizeComposerDraft(input.composer_draft);
  const normalizedMessages = Array.isArray(input.messages)
    ? input.messages
        .map((message) => (
          // Identity-skip messages already normalized under the same fallback
          // model. Only enabled on the cache-bound mutation path;
          // getSession() keeps reuseTaggedMessages=false so external callers
          // still receive fresh, mutation-isolated message objects.
          reuseTaggedMessages
          && message
          && typeof message === 'object'
          && message[NORMALIZED_MESSAGE_MODEL] === fallbackModel
            ? message
            : normalizeMessage(message, fallbackModel)
        ))
        .filter(Boolean)
    : [];
  const messageList = enforcePluginOperationMetadataBudget(normalizedMessages);
  const requestedTurnEventLogVersion = Number(input.turn_event_log_version || 0);
  const normalizedTurnEventLogVersion = Number.isInteger(requestedTurnEventLogVersion) && requestedTurnEventLogVersion >= 0
    ? requestedTurnEventLogVersion
    : 0;
  const {
    turnEvents,
    maxSeq: maxPersistedTurnEventSeq,
  } = normalizeAndSortTurnEvents(input.turn_events);
  const createdAt = String(input.created_at || nowIso());
  // Schema v18 persists chat or plugin ownership. Legacy image sessions are
  // adopted into the official provider binding during normalization/migration.
  const rawSessionType = String(input.session_type || '').trim().toLowerCase();
  const sessionType = normalizeSessionType(input.session_type);
  const pluginSession = sessionType === 'plugin'
    ? (normalizePluginSession(input.plugin_session)
      || (rawSessionType === 'image' ? createOfficialImagePluginSession(input.image_config) : null))
    : null;
  // Row 257 2F: a chat that was a helper keeps its origin breadcrumb; an invalid one is dropped, never thrown.
  const helperWriteState = sessionType === 'helper' ? normalizeHelperWriteState(input.helper_write_state) : null;
  const helperPaths = sessionType === 'chat' ? normalizeHelperPaths(input.helper_paths) : null;
  const promotedFrom = sessionType === 'chat' ? normalizePromotedFrom(input.promoted_from) : null;
  return {
    id: sessionId,
    ...(input.general_scratch_enabled === true ? { general_scratch_enabled: true } : {}),
    project_id: normalizeSessionProjectId(input.project_id, { legacyFallback: false }),
    title: clipTitle(input.title),
    session_type: sessionType,
    plugin_session: pluginSession,
    // Row 257: only a helper row carries the key. A bad meta keeps the row a helper (hidden), never a chat.
    ...(sessionType === 'helper' ? { helper_meta: normalizeHelperMeta(input.helper_meta) } : {}),
    // Row 257 Wave 3: a helper whose transcript was cleared to its compact report (only pruneHelperTranscript writes it).
    ...(sessionType === 'helper' && isIsoStamp(input.helper_pruned_at) ? { helper_pruned_at: input.helper_pruned_at } : {}),
    // Row 257 Wave 4: what became of a writing helper's edits (only setHelperWriteState writes it).
    ...(helperWriteState ? { helper_write_state: helperWriteState } : {}),
    ...(helperPaths ? { helper_paths: helperPaths } : {}),
    ...(promotedFrom ? { promoted_from: promotedFrom } : {}),
    ...normalizeDiagnosticMetadata(input),
    created_at: createdAt,
    updated_at: String(input.updated_at || nowIso()),
    message_count: Math.max(Number(input.message_count || messageList.length || 0), 0),
    last_message_preview: String(input.last_message_preview || previewOfLast(messageList) || ''),
    last_model_used: String(input.last_model_used || ''),
    session_start_date: normalizeSessionStartDate(input.session_start_date, createdAt),
    preferred_model: normalizePreferredModel(input.preferred_model),
    reasoning_effort: normalizeReasoningEffort(input.reasoning_effort),
    conversation_mode: normalizeConversationMode(input.conversation_mode),
    pending_question_batch: normalizePendingQuestionBatch(input.pending_question_batch),
    pending_plan_proposal: normalizePendingPlanProposal(input.pending_plan_proposal),
    interactive_sequence_state: normalizeInteractiveSequenceState(input.interactive_sequence_state),
    interactive_round_count: normalizeInteractiveRoundCount(input.interactive_round_count),
    plan_mode: normalizePlanMode(input.plan_mode),
    run_mode: normalizeRunMode(input.run_mode, { planModeFallback: normalizePlanMode(input.plan_mode) === true }),
    pre_plan_run_mode: input.pre_plan_run_mode === 'auto' || input.pre_plan_run_mode === 'ask' ? input.pre_plan_run_mode : '',
    lockdown: input.lockdown === true,
    session_role: normalizeSessionRole(input.session_role),
    pinned: input.pinned === true,
    ...bookmarkFields(input.bookmarks, Array.isArray(input.messages) ? messageList : null),
    archived_at: input.archived_at ? String(input.archived_at) : null,
    context_preferences: normalizeContextPreferences(input.context_preferences),
    tool_category_overrides: normalizeToolCategoryOverrides(input.tool_category_overrides),
    tool_connection_overrides: normalizeToolConnectionOverrides(input.tool_connection_overrides),
    session_incarnation: String(input.session_incarnation || '').trim(),
    turn_generation: Number.isSafeInteger(Number(input.turn_generation))
      && Number(input.turn_generation) >= 0
      ? Number(input.turn_generation)
      : 0,
    active_turn: normalizeActiveTurn(input.active_turn),
    runtime_continuations: preserveRuntimeContinuations(input.runtime_continuations),
    suggested_changes: normalizeSuggestedChanges(input.suggested_changes),
    ...normalizeCoordinationFields(input),
    failure_retry_reasoning_snapshots: normalizeFailureRetryReasoningSnapshots(input.failure_retry_reasoning_snapshots),
    compaction_snapshot: normalizeCompactionSnapshot(input.compaction_snapshot),
    context_usage: normalizeSessionContextUsage(input.context_usage),
    branch_origin: normalizeBranchOrigin(input.branch_origin || input.branchOrigin),
    linked_session_ids: normalizeLinkedSessionIds(
      input.linked_session_ids || input.linkedSessionIds,
      sessionId
    ),
    linked_task_id: normalizeLinkedTaskId(input.linked_task_id),
    ...(normalizeSessionWorktreePath(input.worktree_path) ? { worktree_path: normalizeSessionWorktreePath(input.worktree_path) } : {}),
    ...(composerDraft ? { composer_draft: composerDraft } : {}), ...teamConversationFields(input),
    messages: messageList,
    message_seq_counter: Number(input.message_seq_counter || 0),
    turn_event_log_version: normalizedTurnEventLogVersion,
    turn_event_seq_counter: Math.max(
      Number(input.turn_event_seq_counter || 0),
      maxPersistedTurnEventSeq + 1,
      0
    ),
    turn_events: turnEvents,
  };
}

module.exports = {
  clipTitle,
  normalizeMessage,
  normalizeSession,
  nowIso,
};
