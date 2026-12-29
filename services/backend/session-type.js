'use strict';

const {
  PLUGIN_SESSION_LIMITS,
} = require('../plugin-session-budgets');

const CHAT_SESSION_TYPE = 'chat';
const PLUGIN_SESSION_TYPE = 'plugin';
const LEGACY_IMAGE_SESSION_TYPE = 'image';
// Row 257: a helper is spawned work, not the owner's own conversation. The type is the durable
// access marker every list, search, Remote Control and messaging reader checks (isHelperSession).
const HELPER_SESSION_TYPE = 'helper';
const HELPER_META_SCHEMA_VERSION = 1;
const HELPER_META_MAX_DEPTH = 8;
const HELPER_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const CHILD_WORK_ID_RE = /^childwork_[0-9a-f]{64}$/u; // a runtime helper's work id

const PLUGIN_SESSION_SCHEMA_VERSION = 1;
const PLUGIN_SESSION_STATE_MAX_BYTES = PLUGIN_SESSION_LIMITS.state_bytes;
const PLUGIN_OPERATION_METADATA_MAX_BYTES = PLUGIN_SESSION_LIMITS.message_operation_metadata_bytes;
const PLUGIN_OPERATION_SESSION_MAX_BYTES = PLUGIN_SESSION_LIMITS.session_operation_metadata_bytes;

const OFFICIAL_IMAGE_PROVIDER = Object.freeze({
  schema_version: PLUGIN_SESSION_SCHEMA_VERSION,
  publisher_id: 'jenny-official',
  plugin_id: 'local-image-generation',
  provider_contribution_id: 'local_image_generation',
  view_contribution_id: 'image_workspace',
  provider_name: 'Local image generation',
  icon_token: 'image',
  plugin_version_at_creation: '1.0.0',
  state_schema_version: 1,
});

const IMAGE_STEPS_MIN = 1;
const IMAGE_STEPS_MAX = 100;
const IMAGE_RESOLUTION_PATTERN = /^[1-9][0-9]{1,4}x[1-9][0-9]{1,4}$/;
const IDENTIFIER_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;
const OPERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const SEMVER_PATTERN = /^[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}(?:-[0-9A-Za-z.-]{1,32})?(?:\+[0-9A-Za-z.-]{1,32})?$/;
const ACTIVE_OPERATION_STATUSES = new Set([
  'accepted', 'running', 'cancelling', 'cleanup_pending',
]);
const TERMINAL_OPERATION_STATUSES = new Set([
  'succeeded', 'failed', 'cancelled', 'interrupted', 'rejected', 'timeout',
]);

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function jsonBytes(value) {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8'); } catch (_error) { return Infinity; }
}

function cloneBoundedJsonObject(value, maxBytes) {
  const source = plainObject(value);
  if (!source || jsonBytes(source) > maxBytes) return null;
  try { return JSON.parse(JSON.stringify(source)); } catch (_error) { return null; }
}

function boundedIdentifier(value, pattern = IDENTIFIER_PATTERN) {
  const token = String(value || '').trim();
  return pattern.test(token) ? token : '';
}

function nonnegativeInteger(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function normalizeSessionType(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (normalized === PLUGIN_SESSION_TYPE || normalized === LEGACY_IMAGE_SESSION_TYPE) {
    return PLUGIN_SESSION_TYPE;
  }
  if (normalized === HELPER_SESSION_TYPE) return HELPER_SESSION_TYPE;
  return CHAT_SESSION_TYPE;
}

function readSessionType(session) {
  if (typeof session === 'string') return normalizeSessionType(session);
  return normalizeSessionType(plainObject(session)?.session_type);
}

function isHelperSession(session) {
  return readSessionType(session) === HELPER_SESSION_TYPE;
}

// Row 257 2F: the non-authoritative origin of a chat that was a helper, or null when it does not validate.
function normalizePromotedFrom(value) {
  const source = plainObject(value);
  const at = String(source?.promoted_at || '');
  if (!source || !HELPER_ID_PATTERN.test(String(source.helper_id || ''))
    || !HELPER_ID_PATTERN.test(String(source.origin_session_id || ''))
    || at.length > 40 || !Number.isFinite(Date.parse(at))) return null;
  return { helper_id: source.helper_id, origin_session_id: source.origin_session_id, promoted_at: at };
}

// Row 257 2F (D16): a helper the owner opened as a full chat. It keeps its old child_chat runtime work, but every check
// that hides runtime children (memory, the conversation index, recap, conversations_*, toasts) treats it as a chat.
// Only the store's promoteHelperToChat writes the breadcrumb; no generic patch can.
function isPromotedChat(session) {
  return readSessionType(session) === CHAT_SESSION_TYPE && normalizePromotedFrom(session?.promoted_from) !== null;
}

// Bounded helper lineage kept on the session record. Returns null for anything malformed: a
// helper row with null meta stays a helper (hidden, never resumable), it never becomes a chat.
function normalizeHelperMeta(value) {
  const source = plainObject(value);
  if (!source || Number(source.schema_version) !== HELPER_META_SCHEMA_VERSION) return null;
  const id = name => (typeof source[name] === 'string' && HELPER_ID_PATTERN.test(source[name]) ? source[name] : '');
  const helperId = id('helper_id');
  const parentSessionId = id('parent_session_id');
  const rootRunId = id('root_run_id');
  const depth = Number(source.depth);
  if (!helperId || !parentSessionId || !rootRunId
    || !Number.isSafeInteger(depth) || depth < 1 || depth > HELPER_META_MAX_DEPTH) return null;
  const optionalId = name => {
    if (source[name] === null || source[name] === undefined) return null;
    return id(name) || undefined;
  };
  const specialistRef = optionalId('specialist_ref');
  if (specialistRef === undefined) return null;
  const promoted = source.promoted_from === null || source.promoted_from === undefined
    ? null : normalizePromotedFrom(source.promoted_from);
  if (source.promoted_from !== null && source.promoted_from !== undefined && !promoted) return null;
  const hasAttempt = source.attempt !== null && source.attempt !== undefined;
  const attempt = hasAttempt ? normalizeHelperAttempt(source.attempt) : null;
  if (hasAttempt && !attempt) return null;
  const hasWrite = source.write !== null && source.write !== undefined;
  const write = hasWrite ? normalizeHelperWrite(source.write) : null;
  if (hasWrite && !write) return null;
  const hasFork = source.fork !== null && source.fork !== undefined;
  const fork = hasFork ? normalizeHelperFork(source.fork) : null;
  if (hasFork && !fork) return null;
  return {
    schema_version: HELPER_META_SCHEMA_VERSION,
    helper_id: helperId,
    parent_session_id: parentSessionId,
    root_run_id: rootRunId,
    depth,
    specialist_ref: specialistRef,
    promoted_from: promoted,
    ...(attempt ? { attempt } : {}),
    ...(write ? { write } : {}),
    ...(fork ? { fork } : {}),
  };
}

// Row 257 Wave 6: a helper that started with a copy of the chat. Its first `rows` messages are that copy; `omitted`
// earlier ones did not fit. `rows` is 0 once retention removed the copy.
function normalizeHelperFork(value) {
  const { rows, omitted } = plainObject(value) || {};
  return Number.isSafeInteger(rows) && rows >= 0 && rows <= 4096 && Number.isSafeInteger(omitted) && omitted >= 0
    ? { rows, omitted } : null;
}

// Row 257 Wave 3: a continuation is a new helper session whose history is a copy of an earlier attempt's. `helper_id`
// is the chain's first work id (the logical helper), `number` counts attempts from 1, `source_session_id` is the
// attempt it continued and `mode` how ('exact', 'changed' or 'fresh'). Optional: a first attempt carries none, and an
// older build drops the field and lists the attempt as a helper of its own. `task_chars` (from the first Start fresh on):
// how much of the attempt's first prompt is the helper's own task, the rest being that follow-up.
const HELPER_ATTEMPT_MODES = new Set(['exact', 'changed', 'fresh']);
const HELPER_MAX_ATTEMPTS = 64;
function normalizeHelperAttempt(value) {
  const source = plainObject(value);
  const number = Number(source?.number);
  if (!source || !HELPER_ID_PATTERN.test(String(source.helper_id || '')) || !HELPER_ID_PATTERN.test(String(source.source_session_id || ''))
    || !Number.isSafeInteger(number) || number < 2 || number > HELPER_MAX_ATTEMPTS || !HELPER_ATTEMPT_MODES.has(source.mode)) return null;
  const taskChars = Number.isSafeInteger(source.task_chars) && source.task_chars > 0 ? source.task_chars : null;
  return { helper_id: source.helper_id, number, source_session_id: source.source_session_id, mode: source.mode,
    ...(taskChars ? { task_chars: taskChars } : {}) };
}

// Row 257 Wave 4: where a writing helper writes, fixed at creation. Only the app issues it: a worktree of its own, or
// the project folder itself ('shared', D8). Optional: a helper without it only reads.
const HELPER_BRANCH_NAME_RE = /^jenny-helper\/[a-z0-9][a-z0-9-]{0,63}$/u;
function normalizeHelperWrite(value) {
  const source = plainObject(value);
  if (source?.kind === 'shared') return { kind: 'shared' };
  if (source?.kind !== 'worktree' || !HELPER_ID_PATTERN.test(String(source.worktree_id || ''))
    || !HELPER_BRANCH_NAME_RE.test(String(source.branch || '')) || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(String(source.base_commit || ''))) return null;
  return { kind: 'worktree', worktree_id: source.worktree_id, branch: source.branch, base_commit: source.base_commit,
    parent_dirty: source.parent_dirty === true, ...(source.commands === true ? { commands: true } : {}) }; // row 286: absent on an older helper
}

// The project files a merge wrote, as git names them. A list that lost an entry says so: it is then no full answer.
const HELPER_MAX_MERGED_PATHS = 500; // the merge's own limit
const isSafeMergedPath = (value) => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !value.includes('\0')
  && !/^(?:[a-z]:|[\\/])/iu.test(value) && value.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
function normalizeMergedPaths(source) {
  if (!Array.isArray(source.paths)) return {};
  const safe = source.paths.filter(isSafeMergedPath);
  const cut = source.paths_cut === true || safe.length < source.paths.length || safe.length > HELPER_MAX_MERGED_PATHS;
  return { paths: safe.slice(0, HELPER_MAX_MERGED_PATHS), ...(cut ? { paths_cut: true } : {}) };
}

// On a chat: the project files its deleted helpers had written (only addHelperPaths writes it), so Changes still counts them.
function normalizeHelperPaths(value) {
  const source = plainObject(value);
  const kept = source ? normalizeMergedPaths(source) : {};
  return kept.paths?.length || kept.paths_cut ? kept : null;
}

// What became of a writing helper's edits (helper-worktree-service.js names the states). `confirmed_at`: the owner
// allowed this helper to edit the project folder itself.
const HELPER_WRITE_OUTCOMES = new Set(['unchanged', 'merged', 'kept', 'discarded', 'taken_over', 'missing']);
function normalizeHelperWriteState(value) {
  const source = plainObject(value);
  if (!source) return null;
  const stamp = String(source.confirmed_at || '');
  const confirmedAt = stamp.length <= 40 && Number.isFinite(Date.parse(stamp)) ? stamp : null;
  const files = Number.isSafeInteger(source.files) && source.files >= 0 ? source.files : null;
  const outcome = HELPER_WRITE_OUTCOMES.has(source.outcome) ? source.outcome : null;
  return confirmedAt || files !== null || outcome
    ? { confirmed_at: confirmedAt, files, outcome, ...(outcome === 'merged' ? normalizeMergedPaths(source) : {}) } : null;
}

function normalizeImageConfig(value) {
  const source = plainObject(value);
  if (!source) return null;
  const modelId = String(source.model_id ?? source.modelId ?? '').trim();
  const resolution = String(source.resolution ?? '').trim().toLowerCase();
  const steps = Number(source.steps);
  if (!modelId || !IMAGE_RESOLUTION_PATTERN.test(resolution)
    || !Number.isSafeInteger(steps) || steps < IMAGE_STEPS_MIN || steps > IMAGE_STEPS_MAX) {
    return null;
  }
  return { model_id: modelId.slice(0, 200), resolution, steps };
}

function normalizeSessionImageConfig(sessionType, value) {
  const rawType = String(typeof sessionType === 'string'
    ? sessionType : sessionType?.session_type || '').trim().toLowerCase();
  return rawType === LEGACY_IMAGE_SESSION_TYPE ? normalizeImageConfig(value) : null;
}

function normalizeActivePluginOperation(value) {
  const source = plainObject(value);
  if (!source) return null;
  const operationId = boundedIdentifier(source.operation_id || source.operationId,
    OPERATION_ID_PATTERN);
  const actionId = boundedIdentifier(source.action_id || source.actionId);
  const attempt = Number(source.attempt);
  const status = String(source.status || '').trim().toLowerCase();
  const startedAt = String(source.started_at || source.startedAt || '').trim();
  if (!operationId || !actionId || !Number.isSafeInteger(attempt) || attempt < 1
    || !ACTIVE_OPERATION_STATUSES.has(status) || !startedAt) return null;
  const normalized = {
    operation_id: operationId,
    attempt,
    action_id: actionId,
    status,
    started_at: startedAt.slice(0, 40),
    frame_sequence: nonnegativeInteger(source.frame_sequence || source.frameSequence),
  };
  const assistantMessageId = boundedIdentifier(
    source.assistant_message_id || source.assistantMessageId, OPERATION_ID_PATTERN
  );
  if (assistantMessageId) normalized.assistant_message_id = assistantMessageId;
  return jsonBytes(normalized) <= PLUGIN_OPERATION_METADATA_MAX_BYTES ? normalized : null;
}

function normalizePluginSession(value) {
  const source = plainObject(value);
  if (!source || Number(source.schema_version) !== PLUGIN_SESSION_SCHEMA_VERSION) return null;
  const identity = {
    schema_version: PLUGIN_SESSION_SCHEMA_VERSION,
    publisher_id: boundedIdentifier(source.publisher_id, /^[a-z][a-z0-9-]{0,63}$/),
    plugin_id: boundedIdentifier(source.plugin_id),
    provider_contribution_id: boundedIdentifier(source.provider_contribution_id),
    view_contribution_id: boundedIdentifier(source.view_contribution_id),
    provider_name: String(source.provider_name || '').trim().slice(0, 120),
    icon_token: boundedIdentifier(source.icon_token),
    plugin_version_at_creation: String(source.plugin_version_at_creation || '').trim(),
  };
  if (!identity.publisher_id || !identity.plugin_id || !identity.provider_contribution_id
    || !identity.view_contribution_id || !identity.provider_name || !identity.icon_token
    || !SEMVER_PATTERN.test(identity.plugin_version_at_creation)) return null;
  const stateSchemaVersion = Number(source.state_schema_version);
  const stateRevision = Number(source.state_revision);
  const state = cloneBoundedJsonObject(source.state, PLUGIN_SESSION_STATE_MAX_BYTES);
  if (!Number.isSafeInteger(stateSchemaVersion) || stateSchemaVersion < 1
    || !Number.isSafeInteger(stateRevision) || stateRevision < 0 || !state) return null;
  return {
    ...identity,
    state_schema_version: stateSchemaVersion,
    state_revision: stateRevision,
    state,
    active_operation: normalizeActivePluginOperation(source.active_operation),
  };
}

function createOfficialImagePluginSession(imageConfig = null) {
  return normalizePluginSession({
    ...OFFICIAL_IMAGE_PROVIDER,
    state_revision: 0,
    state: normalizeImageConfig(imageConfig) || {},
    active_operation: null,
  });
}

function normalizePluginOperationMetadata(value) {
  const source = plainObject(value);
  if (!source) return null;
  const operationId = boundedIdentifier(source.operation_id || source.operationId,
    OPERATION_ID_PATTERN);
  const actionId = boundedIdentifier(source.action_id || source.actionId);
  const attempt = Math.max(1, nonnegativeInteger(source.attempt, 1));
  const status = String(source.status || '').trim().toLowerCase();
  if (!operationId || !actionId || !TERMINAL_OPERATION_STATUSES.has(status)) return null;
  const normalized = { operation_id: operationId, attempt, action_id: actionId, status };
  const reasonCode = boundedIdentifier(source.reason_code || source.error_code);
  if (reasonCode) normalized.reason_code = reasonCode;
  return jsonBytes(normalized) <= PLUGIN_OPERATION_METADATA_MAX_BYTES ? normalized : null;
}

function pluginOperationBytes(message) {
  return message?.plugin_operation ? jsonBytes(message.plugin_operation) : 0;
}

function enforcePluginOperationMetadataBudget(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let total = list.reduce((sum, message) => sum + pluginOperationBytes(message), 0);
  if (total <= PLUGIN_OPERATION_SESSION_MAX_BYTES) return list;
  const next = [...list];
  for (let index = 0; index < next.length && total > PLUGIN_OPERATION_SESSION_MAX_BYTES; index += 1) {
    const message = next[index];
    if (!message?.plugin_operation
      || !TERMINAL_OPERATION_STATUSES.has(message.plugin_operation.status)) continue;
    total -= pluginOperationBytes(message);
    const { plugin_operation: _stripped, ...retained } = message;
    next[index] = retained;
  }
  return next;
}

function sessionAllowsChatSend(session) {
  return readSessionType(session) === CHAT_SESSION_TYPE;
}

// Row 257 Wave 3: a helper summary's attempt chain `{ helperId, number }` (a first attempt is its own chain), or null.
function attemptOf(summary) {
  const meta = summary?.helper_meta;
  if (!meta) return null;
  if (meta.attempt) return { helperId: meta.attempt.helper_id, number: meta.attempt.number };
  return CHILD_WORK_ID_RE.test(meta.helper_id || '') ? { helperId: meta.helper_id, number: 1 } : null;
}

module.exports = {
  HELPER_WRITE_OUTCOMES,
  CHAT_SESSION_TYPE,
  CHILD_WORK_ID_RE,
  attemptOf,
  HELPER_MAX_ATTEMPTS,
  HELPER_META_SCHEMA_VERSION,
  HELPER_SESSION_TYPE,
  IMAGE_RESOLUTION_PATTERN,
  IMAGE_STEPS_MAX,
  IMAGE_STEPS_MIN,
  LEGACY_IMAGE_SESSION_TYPE,
  OFFICIAL_IMAGE_PROVIDER,
  PLUGIN_OPERATION_METADATA_MAX_BYTES,
  PLUGIN_OPERATION_SESSION_MAX_BYTES,
  PLUGIN_SESSION_SCHEMA_VERSION,
  PLUGIN_SESSION_STATE_MAX_BYTES,
  PLUGIN_SESSION_TYPE,
  cloneBoundedJsonObject,
  createOfficialImagePluginSession,
  enforcePluginOperationMetadataBudget,
  isHelperSession,
  normalizeHelperPaths,
  isPromotedChat,
  jsonBytes,
  normalizeActivePluginOperation,
  normalizeHelperMeta,
  normalizeHelperWriteState,
  normalizeImageConfig,
  normalizePluginOperationMetadata,
  normalizePluginSession,
  normalizePromotedFrom,
  normalizeSessionImageConfig,
  normalizeSessionType,
  readSessionType,
  sessionAllowsChatSend,
};
