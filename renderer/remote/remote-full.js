'use strict';

// Full control on the phone (row 277): the two secrets this page holds, the passkey, and what the PC says this
// phone's Full control is. The screens are views/full-view.js; the PC decides everything (remote-full-control.js).
//
// The phone key is made at set-up and says this page is the one the owner confirmed. The check token is the hour a
// passed check stays open. They are the only secrets the page stores, they travel in a header and never in a cookie
// or an address, and both go when the phone is signed out. The passkey itself never leaves the phone.
const { defaultStorage } = require('./remote-state');

const PHONE_KEY = 'jenny.remote.phoneKey';
const CHECK_TOKEN = 'jenny.remote.checkToken';
const PHONE_KEY_HEADER = 'x-jenny-full';
const CHECK_HEADER = 'x-jenny-check';
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const PASSKEY_TIMEOUT_MS = 60 * 1000;

function toBytes(text) {
  const padded = String(text).replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(String(text).length / 4) * 4, '=');
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

function toText(buffer) {
  let raw = '';
  for (const byte of new Uint8Array(buffer)) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Read from storage each time: a second open page of this phone may have made or cleared them. What storage refuses is
// held in memory instead, so such a phone works until the page closes.
function createFullKeys({ storage } = {}) {
  const store = storage === undefined ? defaultStorage() : storage;
  const held = new Map();

  function read(key) {
    let value = held.get(key);
    try { value ??= store?.getItem(key); } catch { /* as if there were none */ }
    return SECRET_RE.test(String(value || '')) ? value : '';
  }

  function write(key, value) {
    held.delete(key);
    try {
      if (value) store.setItem(key, value); else store.removeItem(key);
    } catch { held.set(key, value); }
  }

  return Object.freeze({
    headers() {
      const phoneKey = read(PHONE_KEY);
      const checkToken = read(CHECK_TOKEN);
      return { ...(phoneKey ? { [PHONE_KEY_HEADER]: phoneKey } : {}), ...(checkToken ? { [CHECK_HEADER]: checkToken } : {}) };
    },
    setPhoneKey(value) { write(PHONE_KEY, value); write(CHECK_TOKEN, ''); },
    setCheckToken: (value) => write(CHECK_TOKEN, value),
    clear() { for (const key of [PHONE_KEY, CHECK_TOKEN]) if (read(key)) write(key, ''); },
  });
}

// A passkey that was not made or used. `cancelled` also covers a prompt that timed out: browsers do not say which.
class PasskeyError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'PasskeyError';
    this.reason = reason;
  }
}

async function ask(run) {
  let credential;
  try {
    credential = await run();
  } catch (error) {
    throw new PasskeyError(error && (error.name === 'NotAllowedError' || error.name === 'AbortError') ? 'cancelled' : 'unavailable');
  }
  if (!credential) throw new PasskeyError('cancelled');
  return credential;
}

async function makePasskey(credentials, options) {
  const made = await ask(() => credentials.create({
    publicKey: {
      challenge: toBytes(options.challenge),
      rp: { id: options.rp_id, name: 'Jenny' },
      user: { id: toBytes(options.user_id), name: options.user_name, displayName: options.user_name },
      pubKeyCredParams: options.algorithms.map((alg) => ({ type: 'public-key', alg })),
      authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' },
      attestation: 'none',
      timeout: PASSKEY_TIMEOUT_MS,
    },
  }));
  const { response } = made;
  const publicKey = typeof response.getPublicKey === 'function' ? response.getPublicKey() : null;
  if (!publicKey) throw new PasskeyError('unavailable');
  return {
    credential_id: toText(made.rawId),
    client_data: toText(response.clientDataJSON),
    authenticator_data: toText(response.getAuthenticatorData()),
    public_key: toText(publicKey),
    algorithm: response.getPublicKeyAlgorithm(),
  };
}

async function usePasskey(credentials, options) {
  const used = await ask(() => credentials.get({
    publicKey: {
      challenge: toBytes(options.challenge),
      rpId: options.rp_id,
      allowCredentials: [{ type: 'public-key', id: toBytes(options.credential_id) }],
      userVerification: 'required',
      timeout: PASSKEY_TIMEOUT_MS,
    },
  }));
  return {
    credential_id: toText(used.rawId),
    client_data: toText(used.response.clientDataJSON),
    authenticator_data: toText(used.response.authenticatorData),
    signature: toText(used.response.signature),
  };
}

// The PC says how long something lasts, since the two clocks may differ. Counted from before the question was sent, so
// it is never over here later than there.
const untilOf = (asked, ms) => (ms > 0 ? asked + ms : 0);

// What the PC last said is in `state.full`: { state, setup, setup_ends_in_ms, code, checked_until }, or null before it
// was asked. `checked_until` is on this phone's clock.
function createFullControl({ transport, state, keys, credentials = null }) {
  let asked = 0;
  // While this page's set-up answer is on its way it has no key yet, so what the PC would say of it is wrong (JB-484).
  let answering = false;

  async function refresh() {
    if (answering) return null;
    asked += 1;
    const mine = asked;
    const session = state.get().session;
    const at = Date.now();
    try {
      const { checked_for_ms: left, ...said } = await transport.command('full.status', {});
      const full = { ...said, checked_until: untilOf(at, left) };
      if (mine === asked && state.get().session === session) state.set({ full });
      return full;
    } catch {
      return null;
    }
  }

  // The question of a passkey, with the end of it on this phone's clock.
  async function question(ask) {
    const at = Date.now();
    const { expires_in_ms: left, ...options } = await ask();
    return { ...options, expires_at: untilOf(at, left) };
  }

  // A set-up that closed or was answered meanwhile is read again, so its screen says so.
  async function setupCommand(operation, params) {
    try {
      return await transport.command(operation, params);
    } catch (error) {
      if (error && error.reason === 'pairing_closed') void refresh();
      throw error;
    }
  }

  // The answer carries the code to compare and this phone's key, which the PC gives only once.
  async function answerSetup(options) {
    const passkey = await makePasskey(credentials, options);
    answering = true;
    // An earlier read still on its way says nothing about this page any more.
    asked += 1;
    try {
      const answer = await transport.command('full.enroll', passkey);
      keys.setPhoneKey(answer.phone_key);
      // Kept from the answer itself: the read below may fail.
      state.set({ full: { ...(state.get().full || {}), setup: 'confirm_on_pc', code: answer.code } });
    } finally {
      // Also after a refusal: what was skipped meanwhile is read now.
      answering = false;
      await refresh();
    }
  }

  async function passCheck(options) {
    const used = await usePasskey(credentials, options);
    const at = Date.now();
    const answer = await transport.command('full.check', used);
    keys.setCheckToken(answer.check_token);
    // A read still on its way was asked before the check. A passed check also says Full control is on (JB-523).
    asked += 1;
    state.set({ full: { ...(state.get().full || {}), state: 'on', checked_until: untilOf(at, answer.checked_for_ms) } });
  }

  function openUntil() {
    const { full } = state.get();
    return full && full.state === 'on' && full.checked_until > Date.now() ? full.checked_until : 0;
  }

  return Object.freeze({
    refresh,
    // Asked before the tap: a browser lets a passkey prompt follow a tap only at once.
    setupOptions: () => question(() => setupCommand('full.enroll_options', {})),
    answerSetup,
    checkOptions: () => question(() => transport.command('full.check_options', {})),
    passCheck,
    // Until when risky actions are open on this phone, or 0.
    openUntil,
    supported: () => Boolean(credentials && typeof credentials.create === 'function' && typeof credentials.get === 'function'),
  });
}

module.exports = {
  createFullKeys, createFullControl, PasskeyError, toBytes, PHONE_KEY, CHECK_TOKEN,
};
