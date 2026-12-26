'use strict';

/* services/chat-workspace-contract.js - wire shapes for the chatWorkspace.*
 * bridge (row 59 checkpoint 2). Closed request schemas, the common
 * `{schema_version:1, ok, ...}` response envelope and the stable reason enum.
 * Pure: no I/O, no logging. Unknown keys, malformed ids and nonfinite numbers
 * fail closed; `reason` is always a stable token, never exception prose.
 */

const { CHATWS_ERROR_CODES } = require('./backend/error-codes');
const { isPlainObject } = require('./value-utils');

const SCHEMA_VERSION = 1;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const WORKTREE_ID_PATTERN = /^(?:main|primary|wt_[A-Za-z0-9_-]{1,64}|git_[a-f0-9]{8,64})$/u;
const MAX_CHANGE_PATH_CHARS = 1024;
const REASON_PATTERN = /^[a-z][a-z0-9_]{0,63}$/u;
const CHANGE_SCOPES = Object.freeze(['working_tree', 'branch']);
// getFileRange caps, shared with the reader (workspace-file-lines.js).
const MAX_RANGE_LINES = 400; // lines in one call
const MAX_RANGE_FILE_BYTES = 16 * 1024 * 1024; // a larger file is refused
// Every line takes at least one byte, so no readable file has more lines than bytes.
const MAX_RANGE_START_LINE = MAX_RANGE_FILE_BYTES;
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/u;
// Row 206 C39 (D20 A): the chat's own record of a file it wrote, the form the ledger keeps.
const AFTER_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const AFTER_HASH_KINDS = Object.freeze(['diff_input_text', 'raw_bytes']);
const SECTION_STATES = Object.freeze(['checking', 'available', 'stale', 'unavailable', 'not_applicable']);

// reason -> [error code, retryable]. Anything unlisted degrades to UNAVAILABLE.
const REASON_CLASSES = Object.freeze({
  invalid_request: [CHATWS_ERROR_CODES.INVALID_REQUEST, false],
  invalid_patch: [CHATWS_ERROR_CODES.INVALID_REQUEST, false],
  not_found: [CHATWS_ERROR_CODES.NOT_FOUND, false],
  revision_conflict: [CHATWS_ERROR_CODES.REVISION_CONFLICT, true],
  io_failed: [CHATWS_ERROR_CODES.IO_FAILED, true],
  path_not_changed: [CHATWS_ERROR_CODES.PATH_REFUSED, false],
  path_outside_workspace: [CHATWS_ERROR_CODES.PATH_REFUSED, false],
  unavailable: [CHATWS_ERROR_CODES.UNAVAILABLE, false],
  git_failed: [CHATWS_ERROR_CODES.UNAVAILABLE, true],
  root_changed: [CHATWS_ERROR_CODES.UNAVAILABLE, true],
  file_unreadable: [CHATWS_ERROR_CODES.UNAVAILABLE, true],
  // getFileRange: the file moved on since its diff was read (read the diff again), or is not one this read serves.
  file_changed: [CHATWS_ERROR_CODES.UNAVAILABLE, true],
  not_a_regular_file: [CHATWS_ERROR_CODES.PATH_REFUSED, false],
  file_binary: [CHATWS_ERROR_CODES.PATH_REFUSED, false],
  file_too_large: [CHATWS_ERROR_CODES.PATH_REFUSED, false],
  range_too_large: [CHATWS_ERROR_CODES.PATH_REFUSED, false],
  // getLinkedChatDetail: the chat is not a direct child of the session (or does not exist): one answer for both.
  not_linked: [CHATWS_ERROR_CODES.NOT_FOUND, false],
  // getInstructionFile / writeInstructionFile: the folder has no such file, or the path was refused;
  // the write's text is over what Jenny reads (the renderer keeps Save greyed past it).
  file_missing: [CHATWS_ERROR_CODES.NOT_FOUND, false],
  file_refused: [CHATWS_ERROR_CODES.PATH_REFUSED, false],
  text_too_large: [CHATWS_ERROR_CODES.INVALID_REQUEST, false],
  // Row 237 Slice 3: per-chat worktree listing and idle-session switching.
  session_busy: [CHATWS_ERROR_CODES.UNAVAILABLE, true],
  hosted_unsupported: [CHATWS_ERROR_CODES.UNAVAILABLE, false],
  sandbox_unsupported: [CHATWS_ERROR_CODES.UNAVAILABLE, false],
  no_workspace: [CHATWS_ERROR_CODES.UNAVAILABLE, false],
  not_a_git_repository: [CHATWS_ERROR_CODES.UNAVAILABLE, false],
  worktree_not_found: [CHATWS_ERROR_CODES.NOT_FOUND, false],
  worktree_missing: [CHATWS_ERROR_CODES.NOT_FOUND, false],
  worktree_stale: [CHATWS_ERROR_CODES.NOT_FOUND, false],
  session_worktree_missing: [CHATWS_ERROR_CODES.NOT_FOUND, false],
  worktree_invalid_link: [CHATWS_ERROR_CODES.PATH_REFUSED, false],
  path_policy_rejected: [CHATWS_ERROR_CODES.PATH_REFUSED, false],
  worktree_bare: [CHATWS_ERROR_CODES.INVALID_REQUEST, false],
  ambiguous_worktree: [CHATWS_ERROR_CODES.INVALID_REQUEST, false],
  git_list_failed: [CHATWS_ERROR_CODES.UNAVAILABLE, true],
  // deleteHelperWorktree: a chat or a helper still works in the copy; it changed since the menu was read;
  // it could not be read, so nothing was touched; its changes went but its folder did not.
  copy_in_use: [CHATWS_ERROR_CODES.UNAVAILABLE, false],
  copy_changed: [CHATWS_ERROR_CODES.UNAVAILABLE, true],
  copy_not_deleted: [CHATWS_ERROR_CODES.UNAVAILABLE, true],
  copy_half_deleted: [CHATWS_ERROR_CODES.UNAVAILABLE, true],
});

function stableReason(reason) {
  const token = typeof reason === 'string' ? reason : '';
  return REASON_PATTERN.test(token) ? token : 'unavailable';
}

function revisionOrNull(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Failure envelope. `retryable` follows the reason class unless the owner of
// the failure states it (an I/O failure reported by the persistence layer).
function fail(reason, { currentRevision = null, retryable = null } = {}) {
  const token = stableReason(reason);
  const [code, defaultRetryable] = REASON_CLASSES[token] || [CHATWS_ERROR_CODES.UNAVAILABLE, false];
  return {
    schema_version: SCHEMA_VERSION,
    ok: false,
    error_code: code,
    reason: token,
    retryable: typeof retryable === 'boolean' ? retryable : defaultRetryable,
    current_revision: revisionOrNull(currentRevision),
  };
}

function succeed(payload) {
  return { schema_version: SCHEMA_VERSION, ok: true, ...payload };
}

function hasExactKeys(value, required, optional = []) {
  const keys = Object.keys(value);
  if (!required.every((key) => Object.hasOwn(value, key))) return false;
  const allowed = new Set([...required, ...optional]);
  return keys.every((key) => allowed.has(key));
}

function validSessionId(value) {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value);
}

function validChangePath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_CHANGE_PATH_CHARS
    && !value.includes('\0');
}

// Each validator returns `{ ok: true, value }` (a fresh plain object) or
// `{ ok: false, reason: 'invalid_request' }`.
function validateSessionRequest(raw) {
  if (!isPlainObject(raw) || !hasExactKeys(raw, ['schema_version', 'session_id'])
    || raw.schema_version !== SCHEMA_VERSION || !validSessionId(raw.session_id)) {
    return { ok: false, reason: 'invalid_request' };
  }
  return { ok: true, value: { session_id: raw.session_id } };
}

function validateSelectWorktreeRequest(raw) {
  if (!isPlainObject(raw) || !hasExactKeys(raw, ['schema_version', 'session_id', 'worktree_id'])
    || raw.schema_version !== SCHEMA_VERSION || !validSessionId(raw.session_id)
    || typeof raw.worktree_id !== 'string' || !WORKTREE_ID_PATTERN.test(raw.worktree_id)) {
    return { ok: false, reason: 'invalid_request' };
  }
  return { ok: true, value: { session_id: raw.session_id, worktree_id: raw.worktree_id } };
}

// `files`: the count the owner was shown when they confirmed (null: something in it, but no count).
function validateDeleteHelperWorktreeRequest(raw) {
  if (!isPlainObject(raw) || !hasExactKeys(raw, ['schema_version', 'session_id', 'worktree_id', 'digest'])
    || typeof raw.digest !== 'string' || !/^[0-9a-f]{64}$/u.test(raw.digest)) return { ok: false, reason: 'invalid_request' };
  const { digest, ...rest } = raw;
  const checked = validateSelectWorktreeRequest(rest);
  return checked.ok ? { ok: true, value: { ...checked.value, digest } } : checked;
}

function validScope(raw) {
  return !Object.hasOwn(raw, 'scope') || CHANGE_SCOPES.includes(raw.scope);
}

// listChanges: the session request plus an optional change scope (default working_tree).
function validateListChangesRequest(raw) {
  if (!isPlainObject(raw) || !hasExactKeys(raw, ['schema_version', 'session_id'], ['scope'])
    || raw.schema_version !== SCHEMA_VERSION || !validSessionId(raw.session_id) || !validScope(raw)) {
    return { ok: false, reason: 'invalid_request' };
  }
  return { ok: true, value: { session_id: raw.session_id, scope: raw.scope || 'working_tree' } };
}

function validateSetViewRequest(raw) {
  if (!isPlainObject(raw)
    || !hasExactKeys(raw, ['schema_version', 'session_id', 'expected_revision', 'patch'])
    || raw.schema_version !== SCHEMA_VERSION || !validSessionId(raw.session_id)
    || !Number.isSafeInteger(raw.expected_revision) || raw.expected_revision < 0
    || !isPlainObject(raw.patch)) {
    return { ok: false, reason: 'invalid_request' };
  }
  return {
    ok: true,
    value: { session_id: raw.session_id, expected_revision: raw.expected_revision, patch: raw.patch },
  };
}

function validateChangeDiffRequest(raw) {
  if (!isPlainObject(raw) || !hasExactKeys(raw, ['schema_version', 'session_id', 'path'], ['scope'])
    || raw.schema_version !== SCHEMA_VERSION || !validSessionId(raw.session_id)
    || !validChangePath(raw.path) || !validScope(raw)) {
    return { ok: false, reason: 'invalid_request' };
  }
  return { ok: true, value: { session_id: raw.session_id, path: raw.path, scope: raw.scope || 'working_tree' } };
}

// getFileRange: every key required, the scope included, so a request names exactly one file version and range.
/* Two closed forms: the diff's `fingerprint` (the raw bytes), or (row 206 C39, This chat) the chat's
 * `after_hash` with its `hash_kind`, in place of the fingerprint. Either way the path must be in the
 * scope's changed-file list; neither form names a ref or a root. */
function validateFileRangeRequest(raw) {
  const byHash = isPlainObject(raw) && Object.hasOwn(raw, 'after_hash');
  const keys = ['schema_version', 'session_id', 'path', 'scope', 'start_line', 'line_count',
    ...(byHash ? ['after_hash', 'hash_kind'] : ['fingerprint'])];
  const stamp = byHash
    ? typeof raw.after_hash === 'string' && AFTER_HASH_PATTERN.test(raw.after_hash) && AFTER_HASH_KINDS.includes(raw.hash_kind)
    : typeof raw?.fingerprint === 'string' && FINGERPRINT_PATTERN.test(raw.fingerprint);
  if (!isPlainObject(raw) || !hasExactKeys(raw, keys)
    || raw.schema_version !== SCHEMA_VERSION || !validSessionId(raw.session_id)
    || !validChangePath(raw.path) || !CHANGE_SCOPES.includes(raw.scope)
    || !Number.isSafeInteger(raw.start_line) || raw.start_line < 1 || raw.start_line > MAX_RANGE_START_LINE
    || !Number.isSafeInteger(raw.line_count) || raw.line_count < 1 || raw.line_count > MAX_RANGE_LINES
    || !stamp) {
    return { ok: false, reason: 'invalid_request' };
  }
  return {
    ok: true,
    value: {
      session_id: raw.session_id, path: raw.path, scope: raw.scope,
      start_line: raw.start_line, line_count: raw.line_count,
      fingerprint: byHash ? null : raw.fingerprint,
      after_hash: byHash ? raw.after_hash : null,
      hash_kind: byHash ? raw.hash_kind : null,
    },
  };
}

// Section wrapper: `{state, sampled_at, reason, data}`. Checking/unavailable/
// not_applicable carry null data; a nonnull `reason` explains a non-available
// state or a degraded available one.
function section(state, { sampledAt = null, reason = null, data = null } = {}) {
  if (!SECTION_STATES.includes(state)) throw new TypeError(`Unknown section state: ${state}`);
  const keepData = state === 'available' || state === 'stale';
  return {
    state,
    sampled_at: sampledAt,
    reason: reason == null ? null : stableReason(reason),
    data: keepData ? data : null,
  };
}

// Nonnegative safe integer or null: unknown is never zero.
function countOrNull(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

module.exports = {
  AFTER_HASH_KINDS,
  AFTER_HASH_PATTERN,
  CHANGE_SCOPES,
  FINGERPRINT_PATTERN,
  MAX_CHANGE_PATH_CHARS,
  MAX_RANGE_FILE_BYTES,
  MAX_RANGE_LINES,
  SCHEMA_VERSION,
  SECTION_STATES,
  WORKTREE_ID_PATTERN,
  countOrNull,
  fail,
  hasExactKeys,
  isPlainObject,
  section,
  stableReason,
  succeed,
  validateChangeDiffRequest,
  validateFileRangeRequest,
  validateListChangesRequest,
  validateDeleteHelperWorktreeRequest,
  validateSelectWorktreeRequest,
  validateSessionRequest,
  validateSetViewRequest,
  validSessionId,
};
