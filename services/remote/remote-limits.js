'use strict';

// Every bound Desktop Remote Control (row 229) enforces, in one place.
// The port range and the webhook address cap are defined once, in the config
// normalizer (which may load at boot; this file may not).
const { DEFAULT_PORT, MIN_PORT, MAX_PORT, WEBHOOK_URL_MAX_LENGTH } = require('../shell-config-remote-control');

const KIB = 1024;
const MIB = 1024 * KIB;

const REMOTE_LIMITS = Object.freeze({
  API_PREFIX: '/api/remote/v1',
  DEFAULT_PORT,
  MIN_PORT,
  MAX_PORT,

  MAX_DEVICES: 5,
  MAX_ORIGIN_SESSIONS_PER_DEVICE: 4,
  DEVICE_LABEL_MAX: 48,
  SESSION_TTL_MS: 30 * 24 * 60 * 60 * 1000,
  // Each touch rewrites the secure store's file, so it is not done per request.
  SESSION_TOUCH_INTERVAL_MS: 10 * 60 * 1000,

  PAIRING_TTL_MS: 3 * 60 * 1000,
  // Wrong proofs from one client address before that address is refused for
  // the rest of the window, and wrong proofs from all addresses together
  // before the window closes for everyone. The code has 32^8 = 2^40 values, so
  // 20 guesses a window succeed with probability about 2^-35.7 (T15).
  PAIRING_MAX_FAILURES: 5,
  PAIRING_MAX_FAILURES_TOTAL: 20,
  PAIRING_CODE_LENGTH: 8,
  PAIRING_RATE_PER_MINUTE: 10,
  // Every per-minute limit below is a sliding window of this length.
  RATE_WINDOW_MS: 60 * 1000,
  RATE_TABLE_MAX: 256,

  COMMAND_BODY_MAX_BYTES: 256 * KIB,
  COMMAND_RATE_PER_MINUTE: 240,
  REQUEST_ID_MAX: 64,
  IDEMPOTENCY_ENTRIES: 256,
  IDEMPOTENCY_TTL_MS: 10 * 60 * 1000,

  MAX_STREAMS: 8,
  MAX_STREAMS_PER_DEVICE: 2,
  HEARTBEAT_MS: 20 * 1000,
  TAIL_COALESCE_MS: 50,
  REPLAY_MAX_BYTES: 2 * MIB,
  REPLAY_MAX_AGE_MS: 120 * 1000,

  LIST_LIMIT_MAX: 50,
  PROMPT_MAX_BYTES: 128 * KIB,
  ATTACHMENTS_PER_SEND: 8,
  GUIDANCE_MAX_BYTES: 2 * KIB,
  PLAN_FEEDBACK_MAX_BYTES: 2 * KIB,
  ANSWER_MAX_BYTES: 4 * KIB,
  ANSWERS_PER_BATCH: 8,

  STEER_MAX_BYTES: 32 * KIB,
  STEER_MAX_IMAGES: 4,

  UPLOAD_IMAGE_MAX_BYTES: 12 * MIB,
  UPLOAD_AUDIO_MAX_BYTES: 20 * MIB,
  UPLOAD_FILE_MAX_BYTES: 8 * MIB,
  UPLOAD_NAME_MAX: 120,
  UPLOAD_RATE_PER_MINUTE: 30,
  // Waiting (not yet taken) uploads of all devices together, held in memory.
  UPLOAD_PENDING_MAX_BYTES: 64 * MIB,
  ASSETS_PER_DEVICE: 16,
  ASSET_TTL_MS: 30 * 60 * 1000,

  DIFF_MAX_BYTES: 64 * KIB,
  DIFF_MAX_LINES: 800,
  DIFF_INPUT_MAX_BYTES: 512 * KIB,

  PUSH_ENDPOINT_MAX: 1024,
  PUSH_TIMEOUT_MS: 5 * 1000,
  PUSH_APPROVAL_DELAY_MS: 5 * 1000,
  PUSH_LONG_RUN_MS: 15 * 1000,
  WEBHOOK_URL_MAX: WEBHOOK_URL_MAX_LENGTH,

  TAILSCALE_TIMEOUT_MS: 3 * 1000,
  // While running, Funnel is looked for again this often (it may be switched on later).
  TAILSCALE_RECHECK_MS: 5 * 60 * 1000,
  TAILSCALE_OUTPUT_MAX_BYTES: 512 * KIB,
});

// A sliding-window rate limit per key: at most `max` admitted hits in any
// `windowMs`, so a burst cannot straddle two fixed windows and double the
// budget. A refused hit is not recorded, so a caller that keeps pushing is
// admitted again as soon as its oldest hit leaves the window. The table is
// bounded: when it is full and every row is still live, `onFull: 'refuse'`
// refuses a new key and `onFull: 'evict'` drops the least recently used one.
function createSlidingWindowLimiter({
  now = Date.now,
  max,
  windowMs = REMOTE_LIMITS.RATE_WINDOW_MS,
  maxKeys = REMOTE_LIMITS.RATE_TABLE_MAX,
  onFull = 'refuse',
} = {}) {
  if (!Number.isInteger(max) || max < 1) throw new TypeError('rate limit needs a positive max');
  const rows = new Map(); // key -> ascending hit times inside the window

  function trim(hits, at) {
    let drop = 0;
    while (drop < hits.length && hits[drop] <= at - windowMs) drop += 1;
    if (drop) hits.splice(0, drop);
    return hits;
  }

  function sweep(at) {
    for (const [key, hits] of rows) {
      if (trim(hits, at).length === 0) rows.delete(key);
    }
  }

  // -> true when the hit is admitted (and counted), false when it is over the limit.
  function hit(key) {
    const at = now();
    let hits = rows.get(key);
    if (!hits) {
      if (rows.size >= maxKeys) {
        sweep(at);
        if (rows.size >= maxKeys) {
          if (onFull === 'refuse') return false;
          rows.delete(rows.keys().next().value);
        }
      }
      hits = [];
    } else {
      trim(hits, at);
      // Most recently used last, so eviction takes the idlest row.
      rows.delete(key);
    }
    rows.set(key, hits);
    if (hits.length >= max) return false;
    hits.push(at);
    return true;
  }

  return Object.freeze({ hit, size: () => rows.size });
}

module.exports = { REMOTE_LIMITS, KIB, MIB, createSlidingWindowLimiter };
