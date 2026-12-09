'use strict';

// The one door every Remote Control (row 229) command goes through. Nothing
// reaches a handler before the admission check, the per-device rate limit,
// the closed envelope, the authority policy and the params schema have all
// passed, in that order: a desktop-only family answers desktop_only even with
// garbage params, so a phone learns "Continue on desktop" and nothing more.
//
// chat.send and sessions.create are idempotent on (device, request_id): a
// phone that lost its connection retries with the same id and gets the same
// answer instead of a second turn or a second chat.
const { REMOTE_LIMITS, createSlidingWindowLimiter } = require('./remote-limits');
const { remoteError, isRemoteError } = require('./remote-errors');
const realContracts = require('./remote-contracts');
const realPolicy = require('./remote-policy');

const { isPlainObject } = realContracts;

// Devices are capped at five; a few spare rows cover a revoked device's last calls.
const RATE_TABLE_MAX = REMOTE_LIMITS.MAX_DEVICES * 4;
const IDEMPOTENT_OPERATIONS = new Set(['chat.send', 'sessions.create']);

// Key order must not make the same params look different on a retry.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function createRemoteCommandRouter({
  handlers,
  now = Date.now,
  isAdmitted = () => null,
  // Test seams only: the closed table and the policy are the real modules in the app.
  contracts = realContracts,
  policy = realPolicy,
} = {}) {
  if (!handlers || typeof handlers !== 'object') throw new TypeError('remote command router needs handlers');
  const table = Object.freeze({ ...handlers });
  const rates = createSlidingWindowLimiter({
    now, max: REMOTE_LIMITS.COMMAND_RATE_PER_MINUTE, maxKeys: RATE_TABLE_MAX, onFull: 'evict',
  });
  const replies = new Map();

  function checkRate(deviceId) {
    if (!rates.hit(deviceId)) throw remoteError('rate_limited');
  }

  function dropExpiredReplies(at) {
    for (const [key, entry] of replies) {
      if (entry.expiresAt > at) break;
      replies.delete(key);
    }
  }

  async function runHandler(actor, operation, params, requestId) {
    let data;
    try {
      data = await table[operation](actor, params, { requestId });
    } catch (err) {
      if (isRemoteError(err)) throw err;
      throw remoteError('not_reachable', 'backend');
    }
    return isPlainObject(data) ? data : {};
  }

  function runOnce(actor, operation, params, requestId) {
    const at = now();
    dropExpiredReplies(at);
    const key = `${actor.device_id}\n${requestId}`;
    const fingerprint = `${operation}\n${canonical(params)}`;
    const existing = replies.get(key);
    if (existing && existing.expiresAt > at) {
      if (existing.fingerprint !== fingerprint) throw remoteError('invalid_request', 'request_id_reused');
      return existing.promise;
    }
    if (existing) replies.delete(key);
    const entry = { fingerprint, expiresAt: at + REMOTE_LIMITS.IDEMPOTENCY_TTL_MS, promise: null };
    entry.promise = runHandler(actor, operation, params, requestId).catch((err) => {
      // A failure is not an answer worth replaying: the retry runs again.
      if (replies.get(key) === entry) replies.delete(key);
      throw err;
    });
    replies.set(key, entry);
    while (replies.size > REMOTE_LIMITS.IDEMPOTENCY_ENTRIES) {
      replies.delete(replies.keys().next().value);
    }
    return entry.promise;
  }

  async function dispatch(actor, body) {
    const refused = isAdmitted();
    if (refused) throw remoteError(refused);
    if (!actor || typeof actor.device_id !== 'string') throw remoteError('unauthorized');
    checkRate(actor.device_id);
    const { requestId, operation, params } = contracts.parseEnvelope(body);
    policy.assertOperationAllowed(actor, operation);
    contracts.validateParams(operation, params);
    policy.assertParamsAllowed(operation, params);
    if (typeof table[operation] !== 'function') {
      if (operation.startsWith('team.')) throw remoteError('team_unavailable');
      throw remoteError('not_reachable', 'not_available');
    }
    const data = IDEMPOTENT_OPERATIONS.has(operation)
      ? await runOnce(actor, operation, params, requestId)
      : await runHandler(actor, operation, params, requestId);
    return { ok: true, request_id: requestId, data };
  }

  function operations() {
    return Object.keys(table).filter((name) => typeof table[name] === 'function').sort();
  }

  return Object.freeze({ dispatch, operations });
}

module.exports = { createRemoteCommandRouter };
