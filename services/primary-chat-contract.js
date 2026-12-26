'use strict';

/* services/primary-chat-contract.js - wire shapes for the primaryChat.* bridge
 * (row 76). Closed request schemas (exact key sets, `schema_version: 1`), the
 * common `{schema_version:1, ok, ...}` envelope and the stable reason enum.
 * Pure: no I/O, no logging. Unknown keys, malformed ids and out-of-range numbers
 * fail closed; `reason` is always a stable token, never exception prose, and no
 * envelope carries chat titles, message text or paths on a failure.
 */

const { PRIMARY_ERROR_CODES: CODES } = require('./backend/error-codes');
const { CHANGE_ID } = require('./primary-settings-contract');
const {
  MODEL_PIN_MAX_CHARS, PRIMARY_ACTION_RULE_SHAPES, PRIMARY_CHAT_LIMITS, isRuleId, normalizeRuleTarget,
} = require('./shell-config-primary-chat');
const { isPlainObject } = require('./value-utils');

const SCHEMA_VERSION = 1;
const ACTIVITY_DEFAULT_LIMIT = 60;
const ACTIVITY_MAX_LIMIT = 200;
const PROJECT_ID_MAX = 128;
const MAX_CHILDREN_MAX = PRIMARY_CHAT_LIMITS.max_children_per_turn_max;
const RUN_MODES = Object.freeze(['ask', 'auto', 'plan', 'propose']);
const PERMISSION_ID_PATTERN = /^lp_[0-9a-f]{32}$/u;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

// reason -> [error code, retryable]. Anything unlisted degrades to UNAVAILABLE.
const REASON_CLASSES = Object.freeze({
  invalid_request: [CODES.INVALID_REQUEST, false],
  unknown_project: [CODES.UNKNOWN_PROJECT, false],
  unavailable: [CODES.UNAVAILABLE, true],
  disabled: [CODES.DISABLED, false],
  not_found: [CODES.NOT_FOUND, false],
  session_busy: [CODES.BUSY, true],
  capacity: [CODES.CAPACITY, false],
  copy_failed: [CODES.COPY_FAILED, false],
  already_undone: [CODES.ALREADY_UNDONE, false],
  changed_since: [CODES.CHANGED_SINCE, false],
  apply_failed: [CODES.APPLY_FAILED, true],
});

function fail(reason, { retryable = null } = {}) {
  const token = typeof reason === 'string' && Object.hasOwn(REASON_CLASSES, reason) ? reason : 'unavailable';
  const [code, defaultRetryable] = REASON_CLASSES[token];
  return {
    schema_version: SCHEMA_VERSION,
    ok: false,
    code,
    reason: token,
    retryable: typeof retryable === 'boolean' ? retryable : defaultRetryable,
  };
}

function succeed(payload) {
  return { schema_version: SCHEMA_VERSION, ok: true, ...payload };
}

const INVALID = Object.freeze({ ok: false, reason: 'invalid_request' });
const ok = (value) => ({ ok: true, value });

// A closed request: a plain object, `schema_version` 1, and only the listed keys.
function closed(raw, optional = []) {
  if (!isPlainObject(raw) || raw.schema_version !== SCHEMA_VERSION) return false;
  const allowed = new Set(['schema_version', ...optional]);
  return Object.keys(raw).every((key) => allowed.has(key));
}

const hasControlChar = (text) => [...text].some((char) => char.codePointAt(0) < 0x20 || char.codePointAt(0) === 0x7f);
const has = (raw, key) => Object.hasOwn(raw, key);

function validateEmptyRequest(raw) {
  return closed(raw) ? ok({}) : INVALID;
}

function validateActivityRequest(raw) {
  if (!closed(raw, ['limit', 'before'])) return INVALID;
  let limit = ACTIVITY_DEFAULT_LIMIT;
  if (has(raw, 'limit')) {
    if (!Number.isSafeInteger(raw.limit) || raw.limit < 1 || raw.limit > ACTIVITY_MAX_LIMIT) return INVALID;
    limit = raw.limit;
  }
  let before = null;
  if (has(raw, 'before') && raw.before !== null) {
    if (typeof raw.before !== 'string' || !ISO_PATTERN.test(raw.before) || Number.isNaN(Date.parse(raw.before))) return INVALID;
    before = raw.before;
  }
  return ok({ limit, before });
}

function validProjectId(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= PROJECT_ID_MAX && !hasControlChar(value);
}

function validRunModes(value) {
  return Array.isArray(value) && value.length >= 1 && value.every((mode) => RUN_MODES.includes(mode))
    && new Set(value).size === value.length;
}

function validateGrantLaunchRequest(raw) {
  if (!closed(raw, ['project_id', 'run_modes', 'max_children_per_turn']) || !has(raw, 'project_id')
    || !validProjectId(raw.project_id)) return INVALID;
  let runModes = null;
  if (has(raw, 'run_modes') && raw.run_modes !== null) {
    if (!validRunModes(raw.run_modes)) return INVALID;
    runModes = [...raw.run_modes];
  }
  let maxChildren = 1;
  if (has(raw, 'max_children_per_turn')) {
    if (!Number.isSafeInteger(raw.max_children_per_turn) || raw.max_children_per_turn < 1
      || raw.max_children_per_turn > MAX_CHILDREN_MAX) return INVALID;
    maxChildren = raw.max_children_per_turn;
  }
  return ok({ project_id: raw.project_id, run_modes: runModes, max_children_per_turn: maxChildren });
}

function validateRevokeLaunchRequest(raw) {
  if (!closed(raw, ['permission_id']) || !has(raw, 'permission_id')
    || typeof raw.permission_id !== 'string' || !PERMISSION_ID_PATTERN.test(raw.permission_id)) return INVALID;
  return ok({ permission_id: raw.permission_id });
}

// Row 87: `{schema_version: 1, action, target, effect, run_modes?}`. The action offers only the effects and targets in
// PRIMARY_ACTION_RULE_SHAPES, so a launch allow (a row 76 permission, not a rule) is invalid here.
function validateAddRuleRequest(raw) {
  if (!closed(raw, ['action', 'target', 'effect', 'run_modes']) || !has(raw, 'action') || !has(raw, 'target') || !has(raw, 'effect')
    || typeof raw.action !== 'string' || !Object.hasOwn(PRIMARY_ACTION_RULE_SHAPES, raw.action)) return INVALID;
  const shape = PRIMARY_ACTION_RULE_SHAPES[raw.action];
  if (typeof raw.effect !== 'string' || !shape.effects.includes(raw.effect)) return INVALID;
  const target = normalizeRuleTarget(raw.action, raw.target); // exact keys, a bounded id, never '*'
  if (!target) return INVALID;
  let runModes = null;
  if (has(raw, 'run_modes') && raw.run_modes !== null) {
    if (!validRunModes(raw.run_modes)) return INVALID;
    runModes = [...raw.run_modes];
  }
  return ok({ action: raw.action, target, effect: raw.effect, run_modes: runModes });
}

function validateRevokeRuleRequest(raw) {
  if (!closed(raw, ['rule_id']) || !has(raw, 'rule_id') || !isRuleId(raw.rule_id)) return INVALID;
  return ok({ rule_id: raw.rule_id });
}

// Model pins: `{ schema_version: 1, model?, check_model? }`, at least one key, each a string of at most 200 characters ('' clears).
function validateSetModelsRequest(raw) {
  if (!closed(raw, ['model', 'check_model'])) return INVALID;
  const keys = ['model', 'check_model'].filter((key) => has(raw, key));
  if (!keys.length || !keys.every((key) => typeof raw[key] === 'string' && raw[key].length <= MODEL_PIN_MAX_CHARS)) return INVALID;
  return ok(Object.fromEntries(keys.map((key) => [key, raw[key]])));
}

// Row 144: `{ schema_version: 1, reminder_id }` for Run anyway / Skip on a held scheduled check.
function validateHeldCheckRequest(raw) {
  if (!closed(raw, ['reminder_id'])) return INVALID;
  const id = raw.reminder_id;
  return typeof id === 'string' && id.length >= 1 && id.length <= 128 && !hasControlChar(id) ? ok({ reminder_id: id }) : INVALID;
}

function validateResetRequest(raw) {
  if (!closed(raw, ['forget', 'keep_copy', 'memory_opt_out'])) return INVALID;
  const flag = (key, fallback) => (has(raw, key) ? raw[key] : fallback);
  const forget = flag('forget', false);
  const keepCopy = flag('keep_copy', true);
  const optOut = flag('memory_opt_out', false);
  if ([forget, keepCopy, optOut].some((value) => typeof value !== 'boolean')) return INVALID;
  return ok({ forget, keep_copy: keepCopy, memory_opt_out: optOut });
}

// Row 88: `{ schema_version: 1, change_id: 'sc_<32 hex>' }`.
function validateUndoSettingChangeRequest(raw) {
  if (!closed(raw, ['change_id']) || typeof raw.change_id !== 'string' || !CHANGE_ID.test(raw.change_id)) return INVALID;
  return ok({ change_id: raw.change_id });
}

// Row 94: the `sessions.onChanged` invalidation `{ session_ids, reason }`, bounded; null when there is nothing to invalidate.
// Row 277 G12: projects can change with no chat to name.
function sessionsChangedPayload(event) {
  const ids = Array.isArray(event && event.session_ids)
    ? event.session_ids.filter((id) => typeof id === 'string' && id.length >= 1 && id.length <= 128).slice(0, 20) : [];
  if (!ids.length && event?.projects_changed !== true) return null;
  // Row 94 P2: a project made or removed by the Jenny chat also tells the project switcher to re-read.
  // Row 229 R1.5: `messages_changed` says a turn started outside this window stored rows; an open chat re-reads them.
  return { session_ids: ids, reason: 'primary_chat_manage', ...(event.projects_changed === true ? { projects_changed: true } : {}),
    ...(event.messages_changed === true ? { messages_changed: true } : {}),
    // Row 277 G8: the messages waiting in these chats changed; the strip above the composer reads them again.
    ...(event.queue_changed === true ? { queue_changed: true } : {}) };
}

// Row 94: the same request shape for Activity's Undo of a Jenny-made chat change.
function validateUndoChatChangeRequest(raw) {
  return validateUndoSettingChangeRequest(raw);
}

module.exports = {
  SCHEMA_VERSION,
  RUN_MODES,
  REASON_CLASSES,
  fail,
  succeed,
  validateEmptyRequest,
  validateActivityRequest,
  validateGrantLaunchRequest,
  validateRevokeLaunchRequest,
  validateAddRuleRequest,
  validateRevokeRuleRequest,
  validateResetRequest,
  validateSetModelsRequest,
  validateHeldCheckRequest,
  validateUndoSettingChangeRequest,
  validateUndoChatChangeRequest,
  sessionsChangedPayload,
};
