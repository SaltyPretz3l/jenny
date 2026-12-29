'use strict';

// Every bound Desktop Remote Control (row 229) enforces, in one place.
// The port range and the webhook address cap are defined once, in the config
// normalizer (which may load at boot; this file may not).
const { DEFAULT_PORT, MIN_PORT, MAX_PORT, WEBHOOK_URL_MAX_LENGTH } = require('../shell-config-remote-control');
const { createRateLimiter } = require('../host/http-primitives');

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

  // Room for a file of FILE_EDIT_MAX_BYTES whose every character JSON has to escape.
  COMMAND_BODY_MAX_BYTES: 448 * KIB,
  // A terminal asks after every key and every piece of output.
  COMMAND_RATE_PER_MINUTE: 600,
  REQUEST_ID_MAX: 64,
  IDEMPOTENCY_ENTRIES: 256,
  IDEMPOTENCY_TTL_MS: 10 * 60 * 1000,

  MAX_STREAMS: 8,
  MAX_STREAMS_PER_DEVICE: 2,
  HEARTBEAT_MS: 20 * 1000,
  TAIL_COALESCE_MS: 50,
  REPLAY_MAX_BYTES: 2 * MIB,
  REPLAY_MAX_AGE_MS: 120 * 1000,

  // Full control (row 277): how long the PC waits for a phone to make its passkey and for the owner to compare the
  // code, how long one challenge lives, and how long a passed check is remembered (owner, 2026-12-24).
  FULL_ENROLL_TTL_MS: 3 * 60 * 1000,
  FULL_CHALLENGE_TTL_MS: 60 * 1000,
  FULL_CHECK_TTL_MS: 60 * 60 * 1000,
  // The same full command from the same phone is written to the log once in this time.
  FULL_LOG_REPEAT_MS: 60 * 1000,
  FULL_LOG_READ_REPEAT_MS: 60 * 60 * 1000,

  // A port another program holds is tried again this often. The port is never changed: the phones know it.
  PORT_RETRY_MS: 30 * 1000,

  // Show all (row 277): how much of a long card one part carries, and how many cards the PC remembers having sent.
  APPROVAL_TEXT_PART_CHARS: 12 * KIB,
  APPROVAL_TEXT_CARDS: 64,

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

  SEARCH_QUERY_MIN: 2,
  SEARCH_QUERY_MAX: 200,
  SEARCH_NAMES_MAX: 20,
  SEARCH_HITS_MAX: 20,
  // Bookmarks of all chats together in one list.
  BOOKMARKS_MAX: 200,

  // Read-only project files: a request's path, one folder's entries, one find, one file and the changed list.
  FILE_PATH_MAX: 1024,
  FILE_LIST_MAX: 500,
  FILE_FIND_MAX: 100,
  FILE_READ_MAX_BYTES: 256 * KIB,
  FILE_READ_MAX_LINES: 5000,
  FILE_CHANGES_MAX: 200,
  FILE_CHANGE_EDITS_MAX: 20,
  // Of all a file's stored edits together, so a phone can draw them.
  FILE_CHANGE_EDITS_CHARS: 128 * KIB,

  // Changing project files (row 277). A file's whole text fits one command body beside its JSON escapes.
  FILE_EDIT_MAX_BYTES: 200 * KIB,
  FILE_SEARCH_MAX: 200,
  FILE_SEARCH_BUDGET_MS: 8 * 1000,
  // One file carried to or from a phone, held in memory on its way.
  FILE_CARRY_MAX_BYTES: 32 * MIB,
  FILE_CARRY_TTL_MS: 2 * 60 * 1000,

  // One terminal a phone (row 277): the output it keeps, what one answer carries, how long an ask waits for more, how
  // long it lives with nobody asking, and how often that and the hour are looked at.
  TERMINAL_TEXT_MAX: 256 * KIB,
  TERMINAL_READ_MAX: 64 * KIB,
  // The least time between two answers to a read, so output that never stops cannot use up COMMAND_RATE_PER_MINUTE.
  TERMINAL_GAP_MS: 150,
  TERMINAL_WAIT_MS: 15 * 1000,
  TERMINAL_IDLE_MS: 10 * 60 * 1000,
  TERMINAL_TICK_MS: 10 * 1000,
  TERMINAL_WRITE_MAX: 16 * KIB,

  PUSH_ENDPOINT_MAX: 1024,
  PUSH_TIMEOUT_MS: 5 * 1000,
  PUSH_APPROVAL_DELAY_MS: 5 * 1000,
  PUSH_LONG_RUN_MS: 15 * 1000,
  WEBHOOK_URL_MAX: WEBHOOK_URL_MAX_LENGTH,

  TAILSCALE_TIMEOUT_MS: 3 * 1000,
  // While running, Funnel is looked for again this often (it may be switched on later) ...
  TAILSCALE_RECHECK_MS: 30 * 1000,
  // ... and when a request arrives, but never more often than this, so requests cannot be used to spam probes.
  TAILSCALE_MIN_PROBE_MS: 10 * 1000,
  TAILSCALE_OUTPUT_MAX_BYTES: 512 * KIB,
});

// A sliding-window rate limit per key backed by services/host/http-primitives.js.
function createSlidingWindowLimiter({
  now = Date.now,
  max,
  windowMs = REMOTE_LIMITS.RATE_WINDOW_MS,
  maxKeys = REMOTE_LIMITS.RATE_TABLE_MAX,
  onFull = 'refuse',
} = {}) {
  if (!Number.isInteger(max) || max < 1) throw new TypeError('rate limit needs a positive max');
  const limiter = createRateLimiter({
    mode: 'sliding',
    limit: max,
    windowMs,
    maxKeys,
    onFull,
    now,
  });
  return Object.freeze({ hit: limiter.hit, size: limiter.size });
}

module.exports = { REMOTE_LIMITS, KIB, MIB, createSlidingWindowLimiter };
