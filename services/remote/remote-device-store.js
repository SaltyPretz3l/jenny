'use strict';

// Paired devices for Desktop Remote Control (row 229), kept only in the secure
// store under `remote_control:v2:record`. The retired v1 key
// `remote_control:record` is purged at startup by SecureStore and is never
// read or written here.
//
// A device has one session per origin (a cookie belongs to one origin), and
// counts once against the cap of five. Only the SHA-256 of a session token is
// stored; the CSRF token is derived from the session token and stored nowhere.
const crypto = require('node:crypto');
const { requireReadySecureStore } = require('../backend/secure-store-gate');
const { hmacCsrf, timingSafeHexEqual, timingSafeStringEqual } = require('../host/http-primitives');
const { REMOTE_LIMITS } = require('./remote-limits');
const { remoteError } = require('./remote-errors');
const { cleanLabel } = require('./remote-contracts');
const { TRANSPORTS } = require('./remote-policy');
const { isUsableKey } = require('./remote-passkey');

const RECORD_KEY = 'remote_control:v2:record';
const RECORD_SCHEMA = 1;
const CSRF_CONTEXT = 'jenny-remote-csrf-v1';
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const DEVICE_ID_RE = /^rdev_[a-f0-9]{24}$/;
const ORIGIN_RE = /^https?:\/\/[A-Za-z0-9.-]{1,253}(?::\d{1,5})?$/;
const PUSH_KEY_RE = /^[A-Za-z0-9_-]{16,96}$/;
const CREDENTIAL_ID_RE = /^[A-Za-z0-9_-]{1,1364}$/;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

const hashesEqual = timingSafeHexEqual;

function csrfTokenFor(sessionToken) {
  return hmacCsrf(sessionToken, CSRF_CONTEXT);
}

function csrfMatches(sessionToken, presented) {
  if (typeof presented !== 'string' || !TOKEN_RE.test(presented)) return false;
  return timingSafeStringEqual(csrfTokenFor(sessionToken), presented);
}

function isTime(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function cleanSession(input) {
  if (!input || typeof input !== 'object') return null;
  if (!ORIGIN_RE.test(String(input.origin || '')) || !HASH_RE.test(String(input.token_hash || ''))) return null;
  if (!TRANSPORTS.includes(input.transport)) return null;
  if (!isTime(input.created_at) || !isTime(input.last_seen_at) || !isTime(input.expires_at)) return null;
  return {
    origin: input.origin,
    token_hash: input.token_hash,
    transport: input.transport,
    created_at: input.created_at,
    last_seen_at: input.last_seen_at,
    expires_at: input.expires_at,
  };
}

function cleanPush(input) {
  if (!input || typeof input !== 'object') return null;
  const endpoint = String(input.endpoint || '');
  if (!endpoint.startsWith('https://') || endpoint.length > REMOTE_LIMITS.PUSH_ENDPOINT_MAX) return null;
  if (!PUSH_KEY_RE.test(String(input.p256dh || '')) || !PUSH_KEY_RE.test(String(input.auth || ''))) return null;
  return { endpoint, p256dh: input.p256dh, auth: input.auth };
}

// Full control (row 277): the passkey the owner confirmed on the PC, or null. Anything that does not read as a whole,
// usable key on an HTTPS address is null, so a damaged record means a standard phone. The field is additive: an
// older Jenny drops it, and the phone is standard there too.
function cleanFullControl(input) {
  if (!input || typeof input !== 'object') return null;
  const origin = String(input.origin || '');
  if (!ORIGIN_RE.test(origin) || !origin.startsWith('https://')) return null;
  if (!CREDENTIAL_ID_RE.test(String(input.credential_id || '')) || !isTime(input.confirmed_at)) return null;
  if (!isUsableKey(input.public_key, input.algorithm) || !/^[a-f0-9]{64}$/.test(String(input.key_hash || ''))) return null;
  return {
    credential_id: input.credential_id, public_key: input.public_key, algorithm: input.algorithm, key_hash: input.key_hash, origin, confirmed_at: input.confirmed_at,
  };
}

function cleanDevice(input) {
  if (!input || typeof input !== 'object' || !DEVICE_ID_RE.test(String(input.device_id || ''))) return null;
  const label = cleanLabel(input.label || '');
  if (!label || !isTime(input.created_at)) return null;
  const sessions = [];
  const origins = new Set();
  for (const raw of Array.isArray(input.sessions) ? input.sessions : []) {
    const session = cleanSession(raw);
    if (!session || origins.has(session.origin)) continue;
    if (sessions.length >= REMOTE_LIMITS.MAX_ORIGIN_SESSIONS_PER_DEVICE) break;
    origins.add(session.origin);
    sessions.push(session);
  }
  return {
    device_id: input.device_id,
    label,
    created_at: input.created_at,
    last_seen_at: isTime(input.last_seen_at) ? input.last_seen_at : input.created_at,
    sessions,
    push: cleanPush(input.push),
    full_control: cleanFullControl(input.full_control),
  };
}

// A stored record that does not parse or has another schema reads as empty:
// every device must pair again, which is the safe direction.
function parseRecord(text) {
  if (typeof text !== 'string' || !text) return { schema: RECORD_SCHEMA, devices: [] };
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  if (!parsed || parsed.schema !== RECORD_SCHEMA || !Array.isArray(parsed.devices)) {
    return { schema: RECORD_SCHEMA, devices: [] };
  }
  const devices = [];
  const seen = new Set();
  for (const raw of parsed.devices) {
    const device = cleanDevice(raw);
    if (!device || seen.has(device.device_id)) continue;
    if (devices.length >= REMOTE_LIMITS.MAX_DEVICES) break;
    seen.add(device.device_id);
    devices.push(device);
  }
  return { schema: RECORD_SCHEMA, devices };
}

function publicDevice(device, now) {
  return {
    device_id: device.device_id,
    label: device.label,
    created_at: device.created_at,
    last_seen_at: device.last_seen_at,
    push: Boolean(device.push),
    // Whether, and for which address; the key itself is never projected.
    full_control: device.full_control ? { origin: device.full_control.origin, confirmed_at: device.full_control.confirmed_at } : null,
    sessions: device.sessions
      .filter((session) => session.expires_at > now)
      .map((session) => ({ origin: session.origin, transport: session.transport, last_seen_at: session.last_seen_at })),
  };
}

// The secure store when it is ready and protected, or a refusal. The one gate
// for every Remote Control secret (devices, push keys, the webhook token): a
// missing store, one that is not ready, and the unprotected `basic_text`
// backend are all refused via the shared safeStorage readiness gate.
function readyRemoteStore(getSecureStore) {
  return requireReadySecureStore(getSecureStore, () => remoteError('not_reachable', 'secure_store'));
}

function createRemoteDeviceStore({ getSecureStore, now = Date.now, randomBytes = crypto.randomBytes } = {}) {
  if (typeof getSecureStore !== 'function') throw new TypeError('remote device store needs getSecureStore');
  let cached = null;
  // Bumped per device on revoke or sign-out, and for everyone on forget-all:
  // a stream or request that holds an older epoch is no longer admitted.
  const epochs = new Map();
  let generation = 1;
  const listeners = new Set();
  // JB-011: a revoke or Forget All whose write failed still holds here, until a
  // write succeeds. Every read filters by them, so the old cookie stays refused.
  // While any of these is held nothing is cached, so every later load tries the write again (JB-478).
  const revokedPending = new Set();
  // The same for Full control the owner took away: the phone stays paired, without it.
  const standardPending = new Set();
  // JB-479: the same for one address's sign-out, as `device\norigin`. A sign-in there again is only kept by a write,
  // which clears these first, so it is never caught by one.
  const signedOutPending = new Set();
  // A Forget All whose delete failed and whose devices could not be read either: every device
  // stored now is held as forgotten until a write succeeds.
  let forgetEveryStored = false;

  const readyStore = () => readyRemoteStore(getSecureStore);

  function pending() {
    return revokedPending.size > 0 || standardPending.size > 0 || signedOutPending.size > 0 || forgetEveryStored;
  }

  function clearPending() {
    revokedPending.clear();
    standardPending.clear();
    signedOutPending.clear();
    forgetEveryStored = false;
  }

  // The device without its signed-out addresses; null when that leaves none.
  function withoutSignedOut(device) {
    const sessions = device.sessions.filter((session) => !signedOutPending.has(`${device.device_id}\n${session.origin}`));
    if (sessions.length === device.sessions.length) return device;
    return sessions.length > 0 ? { ...device, sessions } : null;
  }

  // A device paired after a failed Forget All is kept: the hold names devices, not a time (JB-033).
  function withoutPending(record) {
    const devices = forgetEveryStored ? [] : record.devices.filter((device) => !revokedPending.has(device.device_id));
    return {
      schema: RECORD_SCHEMA,
      devices: devices.map(withoutSignedOut).filter(Boolean)
        .map((device) => (standardPending.has(device.device_id) ? { ...device, full_control: null } : device)),
    };
  }

  function load() {
    if (cached) return cached;
    const store = readyStore();
    let text;
    try { text = store.get(RECORD_KEY); } catch { throw remoteError('not_reachable', 'secure_store'); }
    const record = withoutPending(parseRecord(text));
    if (!pending()) {
      cached = record;
      return cached;
    }
    // Try to make a failed removal stick now. A failure answers with the filtered record and caches nothing.
    try { save(record); } catch { return record; }
    return record;
  }

  function save(record) {
    const store = readyStore();
    try {
      if (record.devices.length === 0) store.delete(RECORD_KEY);
      else store.set(RECORD_KEY, JSON.stringify(record));
    } catch {
      cached = null;
      throw remoteError('not_reachable', 'secure_store');
    }
    // Every record saved came through load(), which filtered the pending removals: they are on disk now.
    clearPending();
    cached = record;
  }

  function epochOf(deviceId) {
    return `${generation}.${epochs.get(deviceId) || 0}`;
  }

  function bumpEpoch(deviceId) {
    epochs.set(deviceId, (epochs.get(deviceId) || 0) + 1);
  }

  function emit(event) {
    for (const listener of [...listeners]) {
      try { listener(event); } catch { /* a listener never breaks the store */ }
    }
  }

  function listDevices() {
    const at = now();
    return load().devices.map((device) => publicDevice(device, at));
  }

  // Creates a device, or adds an origin to `forDeviceId`. Returns the session
  // token once; it is never stored or returned again.
  function addSession({ label, origin, transport, forDeviceId = null }) {
    if (!ORIGIN_RE.test(String(origin || '')) || !TRANSPORTS.includes(transport)) {
      throw remoteError('invalid_request', 'bad_origin');
    }
    const record = load();
    const at = now();
    const devices = record.devices.map((device) => ({ ...device, sessions: [...device.sessions] }));
    let device = forDeviceId ? devices.find((entry) => entry.device_id === forDeviceId) : null;
    if (forDeviceId && !device) throw remoteError('pairing_closed', 'device_gone');
    if (!device) {
      if (devices.length >= REMOTE_LIMITS.MAX_DEVICES) throw remoteError('device_limit');
      const clean = cleanLabel(label || '');
      if (!clean) throw remoteError('invalid_request', 'bad_pair_request');
      device = {
        device_id: `rdev_${randomBytes(12).toString('hex')}`,
        label: clean, created_at: at, last_seen_at: at, sessions: [], push: null, full_control: null,
      };
      devices.push(device);
    }
    const token = randomBytes(32).toString('base64url');
    const session = {
      origin, token_hash: sha256Hex(token), transport,
      created_at: at, last_seen_at: at, expires_at: at + REMOTE_LIMITS.SESSION_TTL_MS,
    };
    // Expired sessions are dead weight: they must not hold a slot against the per-device cap.
    const others = device.sessions.filter((entry) => entry.origin !== origin && entry.expires_at > at);
    if (others.length >= REMOTE_LIMITS.MAX_ORIGIN_SESSIONS_PER_DEVICE) {
      throw remoteError('device_limit', 'origin_limit');
    }
    // JB-010: pairing this origin again ends the old session there; requests in flight on it are refused.
    const replaced = device.sessions.some((entry) => entry.origin === origin);
    if (replaced) bumpEpoch(device.device_id);
    device.sessions = [...others, session];
    device.last_seen_at = at;
    save({ schema: RECORD_SCHEMA, devices });
    if (replaced) emit({ type: 'replaced', device_id: device.device_id, origin });
    emit({ type: 'paired', device_id: device.device_id });
    return { device: publicDevice(device, at), token, csrfToken: csrfTokenFor(token), epoch: epochOf(device.device_id) };
  }

  // The device and session a cookie token belongs to on that origin, or null.
  // A valid session rolls forward 30 days; the write is at most once per SESSION_TOUCH_INTERVAL_MS.
  function authenticate(token, origin) {
    if (typeof token !== 'string' || !TOKEN_RE.test(token) || typeof origin !== 'string') return null;
    const record = load();
    const at = now();
    const hash = sha256Hex(token);
    let found = null;
    for (const device of record.devices) {
      for (const session of device.sessions) {
        // No early exit: every stored hash is compared in constant time.
        if (hashesEqual(session.token_hash, hash) && session.origin === origin && session.expires_at > at) {
          found = { device, session };
        }
      }
    }
    if (!found) return null;
    if (at - found.session.last_seen_at >= REMOTE_LIMITS.SESSION_TOUCH_INTERVAL_MS) {
      found.session.last_seen_at = at;
      found.session.expires_at = at + REMOTE_LIMITS.SESSION_TTL_MS;
      found.device.last_seen_at = at;
      // A failed write (a locked file) must not sign the phone out: the session
      // is valid, only its last-seen time goes unrecorded until the next touch.
      try { save(record); } catch { /* recorded on a later request */ }
    }
    return {
      deviceId: found.device.device_id,
      label: found.device.label,
      transport: found.session.transport,
      origin: found.session.origin,
      epoch: epochOf(found.device.device_id),
      csrfToken: csrfTokenFor(token),
    };
  }

  function isEpochCurrent(deviceId, epoch) {
    return typeof epoch === 'string' && epoch === epochOf(deviceId)
      && load().devices.some((device) => device.device_id === deviceId);
  }

  function mutateDevice(deviceId, change) {
    const record = load();
    const index = record.devices.findIndex((device) => device.device_id === deviceId);
    if (index < 0) return false;
    const devices = [...record.devices];
    const next = change({ ...devices[index], sessions: [...devices[index].sessions] });
    if (next) devices[index] = next; else devices.splice(index, 1);
    save({ schema: RECORD_SCHEMA, devices });
    return true;
  }

  function revokeDevice(deviceId) {
    // The epoch moves first, so a request racing the write is already refused.
    bumpEpoch(deviceId);
    let removed;
    try {
      removed = mutateDevice(deviceId, () => null);
    } catch (err) {
      // The write failed, so the device is still on disk; it stays revoked in
      // memory, its open streams and requests in flight are cut all the same,
      // and the owner sees the error.
      revokedPending.add(deviceId);
      cached = null;
      emit({ type: 'revoked', device_id: deviceId });
      throw err;
    }
    if (removed) emit({ type: 'revoked', device_id: deviceId });
    return removed;
  }

  // The owner's rename from the Settings page (never from a phone). The label is cleaned like the one pairing
  // takes; false when the phone is not paired. A failed write throws and leaves the old name.
  function renameDevice(deviceId, label) {
    const clean = typeof label === 'string' ? cleanLabel(label) : '';
    if (!clean) throw remoteError('invalid_request', 'bad_label');
    const renamed = mutateDevice(deviceId, (device) => ({ ...device, label: clean }));
    if (renamed) emit({ type: 'renamed', device_id: deviceId });
    return renamed;
  }

  // Ends one origin's session; the device stays paired on its other origins
  // (only that origin's connections are cut) and is removed when none is left.
  function signOut(deviceId, origin) {
    bumpEpoch(deviceId);
    let kept = false;
    const ended = () => (kept ? { type: 'signed_out', device_id: deviceId, origin } : { type: 'revoked', device_id: deviceId });
    let changed;
    try {
      changed = mutateDevice(deviceId, (device) => {
        const sessions = device.sessions.filter((session) => session.origin !== origin);
        kept = sessions.length > 0;
        return kept ? { ...device, sessions } : null;
      });
    } catch (err) {
      // JB-479: like a revoke. A record that could not even be read counts as the last address.
      signedOutPending.add(`${deviceId}\n${origin}`);
      cached = null;
      emit(ended());
      throw err;
    }
    if (changed) emit(ended());
    return changed;
  }

  function forgetAll() {
    let known = null;
    try { known = load().devices.map((device) => device.device_id); } catch { /* unreadable: hold every stored device */ }
    generation += 1;
    epochs.clear();
    cached = null;
    try {
      readyStore().delete(RECORD_KEY);
    } catch {
      // Not forgotten on disk: every device paired until now stays forgotten in
      // memory, and every open stream and request in flight is cut.
      if (known) known.forEach((deviceId) => revokedPending.add(deviceId));
      else forgetEveryStored = true;
      emit({ type: 'forgot_all' });
      throw remoteError('not_reachable', 'secure_store');
    }
    clearPending();
    cached = { schema: RECORD_SCHEMA, devices: [] };
    emit({ type: 'forgot_all' });
  }

  function setPushSubscription(deviceId, subscription) {
    const push = subscription === null ? null : cleanPush(subscription);
    if (subscription !== null && !push) throw remoteError('invalid_request', 'bad_push_subscription');
    return mutateDevice(deviceId, (device) => ({ ...device, push }));
  }

  // The passkey a phone's checks are verified against, or null for a standard phone. Main process only.
  function fullControl(deviceId) {
    const stored = load().devices.find((device) => device.device_id === deviceId)?.full_control;
    return stored ? {
      credentialId: stored.credential_id, publicKey: stored.public_key, algorithm: stored.algorithm, keyHash: stored.key_hash, origin: stored.origin,
    } : null;
  }

  // Set only after the owner confirmed the code on the PC; null takes Full control away. False when the phone is not paired.
  function setFullControl(deviceId, credential) {
    const next = credential === null ? null : cleanFullControl({
      credential_id: credential.credentialId, public_key: credential.publicKey, algorithm: credential.algorithm,
      key_hash: credential.keyHash, origin: credential.origin, confirmed_at: credential.confirmedAt,
    });
    if (credential !== null && !next) throw remoteError('invalid_request', 'passkey_key');
    const removed = () => emit({ type: 'full_control_removed', device_id: deviceId });
    let changed;
    try {
      changed = mutateDevice(deviceId, (device) => ({ ...device, full_control: next }));
    } catch (err) {
      // Taken away all the same, as a revoke is: it must not come back with the next read or a restart that could write.
      if (next === null) { standardPending.add(deviceId); cached = null; removed(); }
      throw err;
    }
    if (changed && next === null) removed();
    return changed;
  }

  // Endpoint and keys for the push sender only; never projected to a device or the renderer.
  function listPushSubscriptions() {
    return load().devices.filter((device) => device.push)
      .map((device) => ({ device_id: device.device_id, ...device.push }));
  }

  function onChange(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return Object.freeze({
    listDevices,
    addSession,
    authenticate,
    isEpochCurrent,
    revokeDevice,
    renameDevice,
    signOut,
    forgetAll,
    setPushSubscription,
    fullControl,
    setFullControl,
    listPushSubscriptions,
    onChange,
    count: () => load().devices.length,
    hasDevice: (deviceId) => load().devices.some((device) => device.device_id === deviceId),
    // Drops the in-memory copy, for a Force local hold or a stop.
    forgetCache: () => { cached = null; },
  });
}

module.exports = { readyRemoteStore,
  RECORD_KEY,
  RECORD_SCHEMA,
  createRemoteDeviceStore,
  csrfTokenFor,
  sha256Hex,
  csrfMatches,
  parseRecord,
};
