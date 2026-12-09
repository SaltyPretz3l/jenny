'use strict';

const { CONFIG_ERROR_CODES } = require('./backend/error-codes');
const { isTransientReadError, sleepAsync: defaultSleep } = require('./backend/file-read-retry');
const { safeEmitLog } = require('./backend/session-store-logging');

// shell-config.json can be held open by an outside program (antivirus, search
// indexer, backup/sync) for 13 s to 90 s+. Saves are written by rename, so a
// lock fails them with EBUSY. Waits here are timers between bounded sync
// attempts (each at most ~230 ms), so the main thread never blocks longer.
const PERSIST_FAILED_MESSAGE = 'Settings could not be saved. Another program may be using the settings file; try again in a moment.';
// A user-initiated save: ~7.75 s of waiting, then the friendly error is shown.
const USER_SAVE_RETRY_DELAYS_MS = Object.freeze([250, 500, 1000, 2000, 4000]);
// The exit flush: ~1.75 s of waiting plus up to four bounded sync attempts, inside
// a 15 s shutdown budget the session stores' own async retries also draw on.
const EXIT_FLUSH_RETRY_DELAYS_MS = Object.freeze([250, 500, 1000]);
// After a save ran out of retries, saves queued behind it within this window try
// once: N quick toggles under one lock must not wait N x ~8 s for the same answer.
const LOCKED_FAST_FAIL_MS = 10_000;
let userSaveExhaustedAt = -Infinity;

// What callers and the UI see instead of the raw fs error (path and errno text).
function buildPersistenceError(rawError) {
  return Object.assign(new Error(PERSIST_FAILED_MESSAGE), {
    code: CONFIG_ERROR_CODES.PERSISTENCE,
    reason: 'config_write_failed',
    transient: isTransientReadError(rawError),
    cause: rawError,
  });
}

function isTransientPersistenceError(error) {
  return error?.code === CONFIG_ERROR_CODES.PERSISTENCE && error.transient === true;
}

// Runs `mutate` (a sync ShellConfigService mutator that returns a value); a
// transient persistence failure is retried after each delay, re-running the
// mutator against the current state. Anything else throws at once.
async function commitWithRetry(mutate, { delaysMs = USER_SAVE_RETRY_DELAYS_MS, sleep = defaultSleep, now = Date.now } = {}) {
  const delays = now() - userSaveExhaustedAt < LOCKED_FAST_FAIL_MS ? [] : delaysMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const value = mutate();
      userSaveExhaustedAt = -Infinity;
      return value;
    } catch (error) {
      if (!isTransientPersistenceError(error)) throw error;
      if (attempt >= delays.length) {
        userSaveExhaustedAt = now();
        throw error;
      }
      await sleep(delays[attempt]);
    }
  }
}

// Exit flush for pending workspace state: every attempt bypasses the sync
// cooldown, waits on timers between attempts, and never rejects. A final
// failure leaves the state dirty and logged; no later path saves it (as before).
async function flushPendingWorkspaceWriteAsync(service, { delaysMs = EXIT_FLUSH_RETRY_DELAYS_MS, sleep = defaultSleep, signal = null } = {}) {
  if (!service._workspaceWriteTimer && !service._workspaceWriteDirty) {
    return service.getWorkspaceState();
  }
  service._clearPendingWorkspaceTimer();
  service._workspaceWriteRevision += 1;
  service._workspaceWriteRetryCount = 0;
  for (let attempt = 0; service._workspaceWriteDirty; attempt += 1) {
    try {
      if (!service._persistState(service.state, 'shell_config.workspace_write_failed', { ignoreCooldown: true })) {
        service._workspaceWriteDirty = true;
        break;
      }
    } catch (error) {
      service._workspaceWriteDirty = true;
      // Past the shutdown budget (aborted), stop retrying: the emergency path takes over.
      if (attempt < delaysMs.length && isTransientPersistenceError(error) && !signal?.aborted) {
        await sleep(delaysMs[attempt]);
        if (!signal?.aborted) continue;
      }
      safeEmitLog(service._logger, 'WARN', 'shell_config.workspace_flush_failed', {
        attempts: attempt + 1,
        errorCode: error?.cause?.code ?? error?.code ?? null,
      });
      break;
    }
  }
  return service.getWorkspaceState();
}

module.exports = {
  EXIT_FLUSH_RETRY_DELAYS_MS,
  PERSIST_FAILED_MESSAGE,
  USER_SAVE_RETRY_DELAYS_MS,
  buildPersistenceError,
  commitWithRetry,
  flushPendingWorkspaceWriteAsync,
};
