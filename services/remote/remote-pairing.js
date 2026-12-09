'use strict';

// The pairing window for Desktop Remote Control (row 229). One window at a
// time, open for three minutes, held in memory only: the token and the code
// are never stored and never logged.
//
// - The QR carries a 256-bit token in the URL fragment; the fallback is an
//   8-character code (32 symbols, 40 bits) typed by hand.
// - A correct proof burns the window before the device is created, so one
//   window pairs at most one device.
// - Wrong proofs are counted per client address (R5.2): an address with five
//   is refused for the rest of the window while the window stays open for the
//   others; a higher total across all addresses still closes it for everyone
//   (T15). The HTTP server names the address: the socket's, or Tailscale
//   Serve's forwarded client on the loopback listener. A Serve that sends none
//   leaves every request on 127.0.0.1, which is one address (today's
//   behaviour). The 10-a-minute attempt limit is applied on Direct LAN only.
const crypto = require('node:crypto');
const { REMOTE_LIMITS, createSlidingWindowLimiter } = require('./remote-limits');
const { remoteError } = require('./remote-errors');
const { TRANSPORTS } = require('./remote-policy');

// 32 symbols, no 0/O or 1/I: the code is read off a screen and typed on a phone.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ADDRESS_KEY_MAX = 64;

function addressKey(address) {
  return String(address || 'unknown').slice(0, ADDRESS_KEY_MAX);
}

function digest(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest();
}

function makeCode(randomBytes) {
  // Rejection sampling keeps every symbol equally likely.
  const limit = 256 - (256 % CODE_ALPHABET.length);
  let code = '';
  while (code.length < REMOTE_LIMITS.PAIRING_CODE_LENGTH) {
    for (const byte of randomBytes(16)) {
      if (byte < limit && code.length < REMOTE_LIMITS.PAIRING_CODE_LENGTH) {
        code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
      }
    }
  }
  return code;
}

function createPairingService({ deviceStore, now = Date.now, randomBytes = crypto.randomBytes, onEvent } = {}) {
  if (!deviceStore || typeof deviceStore.addSession !== 'function') {
    throw new TypeError('remote pairing needs a device store');
  }
  let current = null;
  // A full table refuses new addresses rather than forgetting old ones.
  const attempts = createSlidingWindowLimiter({
    now, max: REMOTE_LIMITS.PAIRING_RATE_PER_MINUTE, onFull: 'refuse',
  });

  function emit(event) {
    if (typeof onEvent !== 'function') return;
    try { onEvent(event); } catch { /* a listener never breaks pairing */ }
  }

  function closeWindow(reason) {
    if (!current) return false;
    current = null;
    emit({ type: 'pairing_closed', reason });
    return true;
  }

  function live() {
    if (current && now() >= current.expiresAt) closeWindow('expired');
    return current;
  }

  // Opens a window for one origin. `forDeviceId` adds that origin to a device
  // that is already paired instead of creating a new one.
  function open({ origin, transport, forDeviceId = null } = {}) {
    if (typeof origin !== 'string' || !origin || !TRANSPORTS.includes(transport)) {
      throw remoteError('invalid_request', 'bad_origin');
    }
    if (forDeviceId && !deviceStore.hasDevice(forDeviceId)) throw remoteError('not_found');
    if (!forDeviceId && deviceStore.count() >= REMOTE_LIMITS.MAX_DEVICES) throw remoteError('device_limit');
    closeWindow('replaced');
    const token = randomBytes(32).toString('base64url');
    const code = makeCode(randomBytes);
    const openedAt = now();
    current = {
      tokenDigest: digest(token),
      codeDigest: digest(code),
      origin,
      transport,
      forDeviceId,
      expiresAt: openedAt + REMOTE_LIMITS.PAIRING_TTL_MS,
      failures: 0,
      // Wrong proofs per client address; at most PAIRING_MAX_FAILURES_TOTAL rows.
      failuresByAddress: new Map(),
    };
    emit({ type: 'pairing_opened', origin, expires_at: current.expiresAt });
    // Returned once, for the desktop screen only.
    return { token, code, origin, transport, expires_at: current.expiresAt };
  }

  function status() {
    const window = live();
    if (!window) return { open: false };
    return {
      open: true,
      origin: window.origin,
      transport: window.transport,
      expires_at: window.expiresAt,
      // Left to the address that has failed most; no caller is named here.
      attempts_left: REMOTE_LIMITS.PAIRING_MAX_FAILURES - Math.max(0, ...window.failuresByAddress.values()),
    };
  }

  function fail(window, key) {
    window.failures += 1;
    window.failuresByAddress.set(key, (window.failuresByAddress.get(key) || 0) + 1);
    if (window.failures >= REMOTE_LIMITS.PAIRING_MAX_FAILURES_TOTAL) closeWindow('too_many_failures');
    return remoteError('pairing_closed', 'bad_proof');
  }

  // Exchanges a proof for a device session. `request` is a parsed pair request
  // ({ token, code, deviceLabel }); `origin` and `transport` are what the
  // server saw, never what the client claims.
  function redeem(request, { origin, transport, remoteAddress } = {}) {
    const key = addressKey(remoteAddress);
    if (transport === 'lan_http' && !attempts.hit(key)) throw remoteError('rate_limited');
    const window = live();
    if (!window) throw remoteError('pairing_closed');
    // This address has used its wrong proofs: refused even with the right one.
    if ((window.failuresByAddress.get(key) || 0) >= REMOTE_LIMITS.PAIRING_MAX_FAILURES) throw remoteError('rate_limited');
    if (origin !== window.origin || transport !== window.transport) throw fail(window, key);
    const presented = request?.token ? digest(request.token) : digest(String(request?.code || ''));
    const expected = request?.token ? window.tokenDigest : window.codeDigest;
    if (!crypto.timingSafeEqual(presented, expected)) throw fail(window, key);

    // Burn first: whatever happens next, this proof never works again.
    current = null;
    let paired;
    try {
      paired = deviceStore.addSession({
        label: request.deviceLabel, origin, transport, forDeviceId: window.forDeviceId,
      });
    } catch (err) {
      emit({ type: 'pairing_closed', reason: 'failed' });
      throw err;
    }
    emit({ type: 'pairing_closed', reason: 'paired' });
    emit({ type: 'device_paired', device: paired.device, origin, transport });
    return paired;
  }

  return Object.freeze({
    open,
    close: () => closeWindow('cancelled'),
    status,
    redeem,
  });
}

module.exports = { CODE_ALPHABET, createPairingService };
