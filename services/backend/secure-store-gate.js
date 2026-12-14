'use strict';

// Canonical safeStorage readiness gate for every credential store (Row 235 W2.2).
// Always fails closed: a missing store, missing required methods, an unready
// status, or the unprotected `basic_text` backend is refused with `makeError(cause)`.
// Callers supply their own error factory (preserving TeamError / RemoteError and
// domain-specific reason words) and keep their own key namespaces. Nothing here logs.

const BASIC_TEXT_BACKEND = 'basic_text';

// SecureStore.getStatus().cause values produced on Linux when the OS keyring is
// absent or locked. Callers map these to user-facing reason words if needed.
const KEYRING_CAUSES = Object.freeze(new Set(['keyring_missing', 'keyring_locked']));

function keyringCause(status) {
  return KEYRING_CAUSES.has(status?.cause) ? status.cause : undefined;
}

/**
 * Returns the live safeStorage-backed store when it is ready and protected;
 * throws `makeError(cause)` otherwise, where `cause` is `'keyring_missing'` or
 * `'keyring_locked'` when `store.getStatus().cause` reports a Linux keyring
 * failure, else `undefined`.
 */
function requireReadySecureStore(getSecureStore, makeError, { requireDelete = true } = {}) {
  let store;
  try {
    store = getSecureStore();
  } catch {
    store = null;
  }
  if (
    !store
    || typeof store.get !== 'function'
    || typeof store.set !== 'function'
    || (requireDelete && typeof store.delete !== 'function')
    || typeof store.getStatus !== 'function'
  ) {
    throw makeError();
  }
  let status;
  try {
    status = store.getStatus();
  } catch {
    status = null;
  }
  if (!status || status.ready !== true || status.storageBackend === BASIC_TEXT_BACKEND) {
    throw makeError(keyringCause(status));
  }
  return store;
}

module.exports = {
  BASIC_TEXT_BACKEND,
  KEYRING_CAUSES,
  keyringCause,
  requireReadySecureStore,
};
