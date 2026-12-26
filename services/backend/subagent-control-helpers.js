'use strict';

// Validation, authority, redaction, and LRU helpers for subagent-control-service.js (row 257).

const crypto = require('node:crypto');
const { redactSecretLikeText } = require('./tool-loop-input-sanitization');
const { isRecord } = require('../value-utils');

const MAX_MESSAGES_PER_ATTEMPT = 8;
const MAX_MESSAGE_BYTES = 4 * 1024;
const MAX_RECEIPT_EXCERPT_CHARS = 240;
const MAX_RECEIPT_ATTEMPTS = 64;
const MAX_ACTION_CACHE = 256;
const MAX_ID_CHARS = 128;

const STOP_KEYS = new Set(['sessionId', 'controlRef', 'actionId']);
const HELPER_STOP_KEYS = new Set(['helperSessionId']);
const MESSAGE_KEYS = new Set([
  'sessionId', 'controlRef', 'actionId', 'text', 'expectedProvider', 'expectedModel',
]);
const LIST_LIVE_KEYS = new Set(['sessionId']);
const LIST_MESSAGES_KEYS = new Set(['sessionId', 'attemptId']);
const RECEIPT_STATUS_SET = new Set(['included', 'not_delivered', 'delivery_unknown']);
// eslint-disable-next-line no-control-regex -- reject control chars in identifiers.
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function hasClosedKeys(value, allowed) {
  return isRecord(value) && Object.keys(value).every((key) => allowed.has(key));
}

function cleanId(value, max = MAX_ID_CHARS) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.length > max || CONTROL_CHAR_RE.test(trimmed)) return '';
  return trimmed;
}

function digestOf(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

function newControlRef() {
  return `scref_${crypto.randomBytes(18).toString('base64url')}`;
}

function sanitizeExcerpt(text) {
  const redacted = redactSecretLikeText(String(text || ''))
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex -- strip control chars except newline/tab.
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
    .trim();
  const chars = Array.from(redacted);
  return {
    excerpt: chars.slice(0, MAX_RECEIPT_EXCERPT_CHARS).join(''),
    truncated: chars.length > MAX_RECEIPT_EXCERPT_CHARS,
  };
}

function cloneReceipts(list) {
  return Array.isArray(list) ? list.map(({ counted: _c, ...entry }) => ({ ...entry })) : [];
}

function setLru(map, key, value, limit) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value);
}

function captureSessionAuthority(backendService, sessionId) {
  const session = backendService?.sessionStore?.getSession?.(sessionId);
  if (!session || typeof session !== 'object') return null;
  const projectId = String(session.project_id || '').trim();
  let rootId = String(session.root_id || '').trim();
  let rootPath = String(session.root_path || '').trim();
  if (typeof backendService?.projectAuthority?.captureSession === 'function') {
    try {
      const captured = backendService.projectAuthority.captureSession(sessionId);
      if (captured && typeof captured === 'object') {
        const cProj = String(captured.project_id || projectId || '').trim();
        return { projectId: cProj, rootId: String(captured.root_id || '').trim(), rootPath: String(captured.root_path || '').trim() };
      }
      if (projectId) return null;
    } catch { if (projectId) return null; }
  }
  if (projectId) {
    let project = backendService?.projectStore?.getProject?.(projectId)
      || backendService?.projectStore?.get?.(projectId)
      || backendService?.projectApplicationService?.getProject?.(projectId)
      || backendService?.projectApplicationService?.get?.(projectId)
      || null;
    if (!project && typeof backendService?.projectAuthority?.captureProject === 'function') {
      try { project = backendService.projectAuthority.captureProject(projectId); } catch { return null; }
    }
    if (!project) return null;
    rootId = String(project.root_id || rootId || '').trim();
    rootPath = String(project.root_path || rootPath || '').trim();
  }
  return { projectId, rootId, rootPath };
}

function authorityMatches(captured, current) {
  if (!captured || !current) return false;
  return captured.projectId === current.projectId
    && captured.rootId === current.rootId
    && captured.rootPath === current.rootPath;
}

function validateMessagePayload(raw) {
  if (!hasClosedKeys(raw, MESSAGE_KEYS)) return { reason: 'invalid_params' };
  const sessionId = cleanId(raw.sessionId, 256);
  const controlRef = cleanId(raw.controlRef);
  const actionId = cleanId(raw.actionId);
  const text = typeof raw.text === 'string' ? raw.text : null;
  if (!sessionId || !controlRef || !actionId || text === null) return { reason: 'invalid_params' };
  if ((raw.expectedProvider !== undefined && typeof raw.expectedProvider !== 'string')
    || (raw.expectedModel !== undefined && typeof raw.expectedModel !== 'string')) {
    return { reason: 'invalid_params' };
  }
  if (!text.trim()) return { reason: 'empty_message' };
  if (Buffer.byteLength(text, 'utf8') > MAX_MESSAGE_BYTES) return { reason: 'message_too_large' };
  return {
    sessionId,
    controlRef,
    actionId,
    text,
    expectedProvider: typeof raw.expectedProvider === 'string' ? raw.expectedProvider.trim() : '',
    expectedModel: typeof raw.expectedModel === 'string' ? raw.expectedModel.trim() : '',
  };
}

function mirrorStoppingToActiveTurn(backendService, binding) {
  try {
    const store = backendService?.sessionStore;
    const active = store?.getActiveTurn?.(binding.sessionId);
    if (!active || !Array.isArray(active.delegate_children) || typeof store?.touchActiveTurn !== 'function') return;
    const next = active.delegate_children.map((row) => (
      row && row.attempt_id === binding.attemptId && !row.child_terminal
        ? { ...row, status: 'stopping', updated_at_ms: Date.now() }
        : row
    ));
    store.touchActiveTurn(
      binding.sessionId,
      { request_id: binding.turnId, stream_id: binding.streamId },
      { delegate_children: next }
    );
  } catch { /* best effort mirror */ }
}

module.exports = {
  HELPER_STOP_KEYS,
  LIST_LIVE_KEYS,
  LIST_MESSAGES_KEYS,
  MAX_ACTION_CACHE,
  MAX_MESSAGES_PER_ATTEMPT,
  MAX_MESSAGE_BYTES,
  MAX_RECEIPT_ATTEMPTS,
  MESSAGE_KEYS,
  RECEIPT_STATUS_SET,
  STOP_KEYS,
  authorityMatches,
  captureSessionAuthority,
  cleanId,
  cloneReceipts,
  digestOf,
  hasClosedKeys,
  mirrorStoppingToActiveTurn,
  newControlRef,
  sanitizeExcerpt,
  setLru,
  validateMessagePayload,
};
