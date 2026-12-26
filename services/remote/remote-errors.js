'use strict';

// Desktop Remote Control (row 229) error codes. This file is a canonical
// CMP-* source for scripts/checks/check_error_codes.py, next to
// services/backend/error-codes.js (which is at its line ceiling).
//
// The numbers start at 0101: CMP-REMOTE-0001..0012 belonged to the plugin-based
// Remote Control removed on 2026-10-02 and are retired, never reused
// (docs/operations/error-codes.md, changelog).
const REMOTE_ERROR_CODES = Object.freeze({
  UNAUTHORIZED: 'CMP-REMOTE-0101',
  NOT_REACHABLE: 'CMP-REMOTE-0102',
  NOT_FOUND: 'CMP-REMOTE-0103',
  STALE_APPROVAL: 'CMP-REMOTE-0104',
  SESSION_BUSY: 'CMP-REMOTE-0105',
  RATE_LIMITED: 'CMP-REMOTE-0106',
  PAYLOAD_TOO_LARGE: 'CMP-REMOTE-0107',
  FORCE_LOCAL: 'CMP-REMOTE-0108',
  DESKTOP_ONLY: 'CMP-REMOTE-0109',
  RESYNC_REQUIRED: 'CMP-REMOTE-0110',
  INVALID_REQUEST: 'CMP-REMOTE-0111',
  PAIRING_CLOSED: 'CMP-REMOTE-0112',
  DEVICE_LIMIT: 'CMP-REMOTE-0113',
  TEAM_UNAVAILABLE: 'CMP-REMOTE-0114',
  CHECK_NEEDED: 'CMP-REMOTE-0115',
});

// One row per code: the stable reason word on the wire and the HTTP status.
const REMOTE_ERRORS = Object.freeze({
  unauthorized: Object.freeze({ code: REMOTE_ERROR_CODES.UNAUTHORIZED, status: 401 }),
  not_reachable: Object.freeze({ code: REMOTE_ERROR_CODES.NOT_REACHABLE, status: 503 }),
  not_found: Object.freeze({ code: REMOTE_ERROR_CODES.NOT_FOUND, status: 404 }),
  stale_approval: Object.freeze({ code: REMOTE_ERROR_CODES.STALE_APPROVAL, status: 409 }),
  session_busy: Object.freeze({ code: REMOTE_ERROR_CODES.SESSION_BUSY, status: 409 }),
  rate_limited: Object.freeze({ code: REMOTE_ERROR_CODES.RATE_LIMITED, status: 429 }),
  payload_too_large: Object.freeze({ code: REMOTE_ERROR_CODES.PAYLOAD_TOO_LARGE, status: 413 }),
  force_local: Object.freeze({ code: REMOTE_ERROR_CODES.FORCE_LOCAL, status: 503 }),
  desktop_only: Object.freeze({ code: REMOTE_ERROR_CODES.DESKTOP_ONLY, status: 403 }),
  resync_required: Object.freeze({ code: REMOTE_ERROR_CODES.RESYNC_REQUIRED, status: 410 }),
  invalid_request: Object.freeze({ code: REMOTE_ERROR_CODES.INVALID_REQUEST, status: 400 }),
  pairing_closed: Object.freeze({ code: REMOTE_ERROR_CODES.PAIRING_CLOSED, status: 403 }),
  device_limit: Object.freeze({ code: REMOTE_ERROR_CODES.DEVICE_LIMIT, status: 409 }),
  team_unavailable: Object.freeze({ code: REMOTE_ERROR_CODES.TEAM_UNAVAILABLE, status: 503 }),
  // Full control (row 277): the phone runs its passkey check and sends the same command again.
  check_needed: Object.freeze({ code: REMOTE_ERROR_CODES.CHECK_NEEDED, status: 403 }),
});

const DETAIL_RE = /^[a-z][a-z0-9_]{0,47}$/;

// A refusal that is safe to serialize to a paired device: a code, a reason
// word and an optional bounded detail word. Never a message built from data.
class RemoteError extends Error {
  constructor(reason, detail) {
    const row = REMOTE_ERRORS[reason] || REMOTE_ERRORS.invalid_request;
    const safeReason = REMOTE_ERRORS[reason] ? reason : 'invalid_request';
    super(safeReason);
    this.name = 'RemoteError';
    this.reason = safeReason;
    this.code = row.code;
    this.status = row.status;
    this.detail = typeof detail === 'string' && DETAIL_RE.test(detail) ? detail : null;
  }
}

function remoteError(reason, detail) {
  return new RemoteError(reason, detail);
}

function isRemoteError(err) {
  return err instanceof RemoteError;
}

// The wire body of a refusal. An error that is not a RemoteError is reported
// as not_reachable with no detail, so nothing internal leaks.
function toWireError(err) {
  const safe = isRemoteError(err) ? err : new RemoteError('not_reachable');
  const body = { ok: false, error_code: safe.code, reason: safe.reason };
  if (safe.detail) body.detail = safe.detail;
  return { status: safe.status, body };
}

module.exports = {
  REMOTE_ERROR_CODES,
  REMOTE_ERRORS,
  RemoteError,
  remoteError,
  isRemoteError,
  toWireError,
};
