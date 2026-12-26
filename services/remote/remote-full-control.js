'use strict';

// Full control for one paired phone (row 277): the set-up the owner opens on the PC, the passkey check, and the hour
// a passed check is remembered.
//
// Set-up, in this order, or nothing is stored:
//   1. The owner opens it on the PC for one named phone (`open`); it closes by itself after three minutes.
//   2. That phone makes a passkey (`full.enroll`). The first answer that verifies is kept and later ones are
//      refused, so whoever answers second gets no code.
//   3. Both screens show the same short code, made from that key, and the owner confirms it on the PC (`confirm`).
//
// A stolen session cookie is, to the PC, the same phone. So the answer to `full.enroll` also carries a random phone
// key: the page that made the passkey holds it in its own storage, only its hash is kept here, and the code is shown
// again only against it. If a stolen session answers first, the owner's own phone therefore has no code to compare.
// The same key goes with every full command, so a cookie alone never runs one, also where no check is asked.
//
// A check hands the phone a random token bound to the phone, its session epoch and the address. Only its hash is
// held, in memory, so a restart, a stop, Force local, a revoke or a sign-out ends the hour. Both travel in a
// header and never in a cookie: a cookie also reaches the owner's other apps on other ports of the same name.
const crypto = require('node:crypto');
const { sha256Hex } = require('./remote-device-store');
const { REMOTE_LIMITS } = require('./remote-limits');
const { remoteError } = require('./remote-errors');
const { ALGORITHMS, siteOf, verifyRegistration, verifyAssertion } = require('./remote-passkey');
const { timingSafeHexEqual, timingSafeStringEqual } = require('../host/http-primitives');

// No 0, 1, I, L, O or U: the code is compared by eye on two screens.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 6;
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;

const secretMatches = (hash, secret) => typeof secret === 'string' && SECRET_RE.test(secret) && timingSafeHexEqual(hash, sha256Hex(secret));

function codeFor(challenge, credential) {
  const digest = crypto.createHash('sha256').update(`${challenge}\n${credential.credentialId}\n${credential.publicKey}`, 'utf8').digest();
  let value = digest.readBigUInt64BE(0);
  let code = '';
  for (let at = 0; at < CODE_LENGTH; at += 1) {
    code += CODE_ALPHABET[Number(value % BigInt(CODE_ALPHABET.length))];
    value /= BigInt(CODE_ALPHABET.length);
  }
  return code;
}

function createRemoteFullControl({
  deviceStore, onChange = () => {}, record = () => {}, now = Date.now, randomBytes = crypto.randomBytes,
  // Runs once the answer being made has been handed back.
  defer = setImmediate, setTimer = setTimeout,
} = {}) {
  if (!deviceStore) throw new TypeError('full control needs the device store');
  // { deviceId, challenge, expiresAt, origin, candidate, code } or null. One at a time. `candidate` holds the key's hash.
  let enrolment = null;
  const challenges = new Map(); // device id -> { value, epoch, origin, expiresAt }
  const grants = new Map(); // device id -> { hash, epoch, origin, expiresAt }

  const noted = new Map(); // device id and command -> when it was last logged

  // What a phone turned on that must not outlive it: { deviceId, end } by name.
  const held = new Map();
  // Device id -> the chats it used the browser or this PC in. Those switches outlive a stop, Force local and the phone
  // itself, so only the PC's button empties this (JB-578).
  const pcChats = new Map();

  const newSecret = () => randomBytes(32).toString('base64url');

  function currentEnrolment() {
    if (enrolment && enrolment.expiresAt <= now()) enrolment = null;
    return enrolment;
  }

  // Its own set-up, on the address it began on (the passkey belongs to that one address).
  function enrolmentOf(actor, origin) {
    const open = currentEnrolment();
    if (!open || open.deviceId !== actor.device_id) throw remoteError('pairing_closed', 'full_not_open');
    if (actor.secure_context !== true) throw remoteError('desktop_only', 'full_needs_https');
    if (open.origin && open.origin !== origin) throw remoteError('pairing_closed', 'full_other_address');
    if (open.candidate) throw remoteError('pairing_closed', 'full_already_answered');
    return open;
  }

  const credentialOf = (deviceId) => deviceStore.fullControl(deviceId);

  // 'on' | 'off' | 'needs_https' | 'other_address' | 'no_key': what this phone's Full control is on this address.
  // 'no_key' is a session without the key made at set-up: page storage that was cleared, or not the owner's page.
  function stateFor(actor, { origin, phoneKey } = {}) {
    const credential = credentialOf(actor.device_id);
    if (!credential) return 'off';
    if (actor.secure_context !== true) return 'needs_https';
    if (credential.origin !== origin) return 'other_address';
    return secretMatches(credential.keyHash, phoneKey) ? 'on' : 'no_key';
  }

  function liveGrant(actor, { origin, checkToken } = {}) {
    const grant = grants.get(actor.device_id);
    if (!grant) return null;
    if (grant.expiresAt <= now() || grant.epoch !== actor.session_epoch) {
      grants.delete(actor.device_id);
      return null;
    }
    return grant.origin === origin && secretMatches(grant.hash, checkToken) ? grant : null;
  }

  const isChecked = (actor, context) => liveGrant(actor, context) !== null;
  // Whether the hour still runs for this phone, whichever of its checks began it: for what goes on between its commands.
  const holdsCheck = (actor) => {
    const grant = grants.get(actor.device_id);
    return Boolean(grant && grant.expiresAt > now() && grant.epoch === actor.session_epoch);
  };

  async function status(actor, _params, context = {}) {
    const open = currentEnrolment();
    const mine = open && open.deviceId === actor.device_id ? open : null;
    // 'other_address' is a page that cannot answer: plain Wi-Fi, or not the address the set-up went on with.
    const here = mine && actor.secure_context === true && (!mine.origin || mine.origin === context.origin);
    const grant = liveGrant(actor, context);
    let setup = 'none';
    if (mine) setup = here ? (mine.candidate ? 'confirm_on_pc' : 'ready') : 'other_address';
    return {
      state: stateFor(actor, context),
      setup,
      // Time left here and in every answer below, not a time of day: the phone's clock may differ.
      ...(mine ? { setup_ends_in_ms: mine.expiresAt - now() } : {}),
      // Again after a reload, only to the page that made the passkey. `confirm_on_pc` without a code means someone
      // else answered: the phone tells the owner to cancel on the PC.
      ...(setup === 'confirm_on_pc' && secretMatches(mine.candidate.keyHash, context.phoneKey) ? { code: mine.code } : {}),
      checked_for_ms: grant ? grant.expiresAt - now() : 0,
    };
  }

  async function enrollOptions(actor, _params, { origin } = {}) {
    const open = enrolmentOf(actor, origin);
    open.origin = origin;
    return {
      challenge: open.challenge,
      rp_id: siteOf(origin),
      // An opaque handle; the passkey list on the phone shows the names below.
      user_id: Buffer.from(actor.device_id, 'utf8').toString('base64url'),
      user_name: actor.label,
      algorithms: [...ALGORITHMS],
      expires_in_ms: open.expiresAt - now(),
    };
  }

  async function enroll(actor, params, { origin } = {}) {
    const open = enrolmentOf(actor, origin);
    if (!open.origin) throw remoteError('invalid_request', 'passkey_challenge');
    const credential = verifyRegistration(params, { challenge: open.challenge, origin });
    const phoneKey = newSecret();
    open.candidate = { ...credential, origin, keyHash: sha256Hex(phoneKey) };
    open.code = codeFor(open.challenge, credential);
    // JB-484: after the reply, never before it: the event would send the phone asking while it has no key yet.
    defer(onChange);
    return { code: open.code, phone_key: phoneKey };
  }

  async function checkOptions(actor, _params, { origin } = {}) {
    const credential = credentialOf(actor.device_id);
    if (!credential) throw remoteError('desktop_only', 'full_off');
    const challenge = {
      value: newSecret(), epoch: actor.session_epoch, origin, expiresAt: now() + REMOTE_LIMITS.FULL_CHALLENGE_TTL_MS,
    };
    challenges.set(actor.device_id, challenge);
    return { challenge: challenge.value, rp_id: siteOf(origin), credential_id: credential.credentialId, expires_in_ms: REMOTE_LIMITS.FULL_CHALLENGE_TTL_MS };
  }

  async function check(actor, params, { origin } = {}) {
    // Used once, whatever comes of it.
    const challenge = challenges.get(actor.device_id);
    challenges.delete(actor.device_id);
    if (!challenge || challenge.expiresAt <= now() || challenge.epoch !== actor.session_epoch || challenge.origin !== origin) {
      throw remoteError('invalid_request', 'passkey_challenge');
    }
    const credential = credentialOf(actor.device_id);
    if (!credential) throw remoteError('desktop_only', 'full_off');
    try {
      verifyAssertion(params, { challenge: challenge.value, origin, credential });
    } catch (err) {
      noteOnce(actor, 'check_failed');
      throw err;
    }
    const token = newSecret();
    const expiresAt = now() + REMOTE_LIMITS.FULL_CHECK_TTL_MS;
    grants.set(actor.device_id, { hash: sha256Hex(token), epoch: actor.session_epoch, origin, expiresAt });
    record({ action: 'check_passed', deviceId: actor.device_id, label: actor.label });
    return { check_token: token, checked_for_ms: REMOTE_LIMITS.FULL_CHECK_TTL_MS };
  }

  // A burst of the same action is one line, so nobody can push the earlier lines out of the log.
  function noteOnce(actor, action, repeatMs = REMOTE_LIMITS.FULL_LOG_REPEAT_MS) {
    const key = `${actor.device_id} ${action}`;
    if (now() - (noted.get(key) ?? -Infinity) < repeatMs) return;
    noted.set(key, now());
    record({ action, deviceId: actor.device_id, label: actor.label });
  }

  // Before the command runs, so one that never finished is in the log too.
  const noteUse = (actor, operation, { read = false } = {}) => noteOnce(actor, operation.replaceAll('.', '_'), read ? REMOTE_LIMITS.FULL_LOG_READ_REPEAT_MS : undefined);

  // Written each time, unlike the rest: the PC's notice is raised from this line. Held so that it never outlives the
  // phone: its removal, the loss of Full control, or any end of Remote Control ends it. Returns how to let go of it.
  function hold(actor, name, action, end) {
    record({ action, deviceId: actor.device_id, label: actor.label });
    const item = { deviceId: actor.device_id, end };
    held.set(name, item);
    return () => { if (held.get(name) === item) held.delete(name); };
  }

  // Full Auto is one switch, whichever phone turned it on last; a terminal belongs to its phone. It ends with the hour,
  // as the terminal does: a phone that is not asked again must not leave Jenny running unasked (JB-552).
  function armedFullAuto(actor, end) {
    const letGo = hold(actor, 'full_auto', 'full_auto_arm', end);
    endWithHour('full_auto', held.get('full_auto'));
    return letGo;
  }

  // Asked again when the hour it knew is over: another check meanwhile began a new one.
  function endWithHour(name, item) {
    if (held.get(name) !== item) return;
    const left = (grants.get(item.deviceId)?.expiresAt ?? 0) - now();
    if (left <= 0) { endHeld(name); return; }
    setTimer(() => endWithHour(name, item), left)?.unref?.();
  }
  const terminalOf = (deviceId) => `terminal ${deviceId}`;
  const openedTerminal = (actor, end) => hold(actor, terminalOf(actor.device_id), 'terminal_open', end);

  function endHeld(name) {
    const item = held.get(name);
    held.delete(name);
    try { item?.end(); } catch { /* what it ends fails closed by itself */ }
  }

  function endAllHeld(deviceId = null) {
    for (const [name, item] of [...held]) if (deviceId === null || item.deviceId === deviceId) endHeld(name);
  }

  // The PC's buttons.
  const endTerminal = (deviceId) => endHeld(terminalOf(deviceId));
  function usedPcIn(actor, sessionId) {
    if (!pcChats.has(actor.device_id)) pcChats.set(actor.device_id, new Set());
    pcChats.get(actor.device_id).add(sessionId);
  }
  function takePcChats(deviceId) {
    const chats = [...(pcChats.get(deviceId) || [])];
    pcChats.delete(deviceId);
    return chats;
  }

  function forgetDevice(deviceId) {
    endAllHeld(deviceId);
    challenges.delete(deviceId);
    grants.delete(deviceId);
    if (enrolment?.deviceId === deviceId) enrolment = null;
  }

  // The PC's side; only the Settings page reaches these (remote-control-service.js).
  function labelOf(deviceId) {
    const device = deviceStore.listDevices().find((entry) => entry.device_id === deviceId);
    if (!device) throw remoteError('not_found');
    return device.label;
  }

  function open(deviceId) {
    labelOf(deviceId);
    enrolment = {
      deviceId, challenge: newSecret(), expiresAt: now() + REMOTE_LIMITS.FULL_ENROLL_TTL_MS, origin: '', candidate: null, code: '',
    };
  }

  // `code` is the one the owner was looking at, so a set-up that changed meanwhile cannot be confirmed by accident.
  function confirm(deviceId, code) {
    const current = currentEnrolment();
    if (!current || current.deviceId !== deviceId || !current.candidate) throw remoteError('pairing_closed', 'full_not_open');
    if (!timingSafeStringEqual(current.code, code)) throw remoteError('invalid_request', 'full_code_changed');
    const label = labelOf(deviceId);
    // The store first: a failed write leaves the set-up open and the phone without Full control.
    if (!deviceStore.setFullControl(deviceId, { ...current.candidate, confirmedAt: now() })) throw remoteError('not_found');
    forgetDevice(deviceId);
    record({ action: 'full_control_on', deviceId, label });
  }

  function cancel() {
    enrolment = null;
  }

  function remove(deviceId) {
    const label = labelOf(deviceId);
    forgetDevice(deviceId);
    // A write that fails is reported, and the store holds the removal until one succeeds.
    deviceStore.setFullControl(deviceId, null);
    record({ action: 'full_control_off', deviceId, label });
  }

  // Every hour, challenge and open set-up ends: a stop, Force local, quit, or Forget All.
  function clear() {
    endAllHeld();
    enrolment = null;
    challenges.clear();
    grants.clear();
    noted.clear();
  }

  // What the Settings page sees. No key, challenge or token is in it.
  function view() {
    const current = currentEnrolment();
    return {
      setup: current ? {
        device_id: current.deviceId, step: current.candidate ? 'confirm' : 'waiting', code: current.code, expires_at: current.expiresAt,
      } : null,
    };
  }

  const handlers = Object.freeze({
    'full.status': status,
    'full.enroll_options': enrollOptions,
    'full.enroll': enroll,
    'full.check_options': checkOptions,
    'full.check': check,
  });

  return Object.freeze({ handlers, stateFor, isChecked, noteUse, holdsCheck, armedFullAuto, openedTerminal, endTerminal, usedPcIn, takePcChats, open, confirm, cancel, remove, forgetDevice, clear, view });
}

module.exports = { createRemoteFullControl };
