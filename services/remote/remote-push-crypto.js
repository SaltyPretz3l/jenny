'use strict';

// Web Push cryptography for Desktop Remote Control (row 229), on node:crypto
// only: the VAPID JWT (RFC 8292) and the aes128gcm payload encryption
// (RFC 8188 as profiled by RFC 8291). Pure functions, no I/O.
const crypto = require('node:crypto');

const CURVE = 'prime256v1';
const POINT_BYTES = 65;
const SCALAR_BYTES = 32;
const AUTH_BYTES = 16;
const SALT_BYTES = 16;
const RECORD_SIZE = 4096;
const PAYLOAD_MAX_BYTES = 3000;
const VAPID_MAX_TTL_SECONDS = 24 * 3600;
const KEY_INFO_PREFIX = Buffer.from('WebPush: info\0', 'latin1');
const CEK_INFO = Buffer.from('Content-Encoding: aes128gcm\0', 'latin1');
const NONCE_INFO = Buffer.from('Content-Encoding: nonce\0', 'latin1');

function toBuffer(value, what) {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'string' && /^[A-Za-z0-9_-]*$/.test(value)) return Buffer.from(value, 'base64url');
  throw new TypeError(`${what} must be a buffer or base64url text`);
}

function assertPoint(point, what) {
  if (point.length !== POINT_BYTES || point[0] !== 0x04) {
    throw new TypeError(`${what} must be an uncompressed P-256 point`);
  }
}

function padScalar(scalar) {
  return scalar.length >= SCALAR_BYTES ? scalar : Buffer.concat([Buffer.alloc(SCALAR_BYTES - scalar.length), scalar]);
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

// HKDF-Expand for one block (up to 32 bytes), which is all this profile needs.
function expand(prk, info, length) {
  return hmac(prk, Buffer.concat([info, Buffer.from([1])])).subarray(0, length);
}

function generateVapidKeys() {
  const ecdh = crypto.createECDH(CURVE);
  ecdh.generateKeys();
  return {
    publicKey: ecdh.getPublicKey().toString('base64url'),
    privateKey: padScalar(ecdh.getPrivateKey()).toString('base64url'),
  };
}

function vapidPrivateKeyObject(publicKey, privateKey) {
  const point = toBuffer(publicKey, 'publicKey');
  const scalar = toBuffer(privateKey, 'privateKey');
  assertPoint(point, 'publicKey');
  if (scalar.length !== SCALAR_BYTES) throw new TypeError('privateKey must be 32 bytes');
  return crypto.createPrivateKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33, 65).toString('base64url'),
      d: scalar.toString('base64url'),
    },
  });
}

function vapidAuthorization({
  endpoint, subject, publicKey, privateKey, now = Date.now, ttlSeconds = 12 * 3600,
} = {}) {
  const aud = new URL(String(endpoint)).origin;
  const ttl = Math.min(Math.max(Math.floor(Number(ttlSeconds)) || 0, 1), VAPID_MAX_TTL_SECONDS);
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const claims = Buffer.from(JSON.stringify({
    aud, exp: Math.floor(now() / 1000) + ttl, sub: String(subject),
  })).toString('base64url');
  const signingInput = `${header}.${claims}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'ascii'), {
    key: vapidPrivateKeyObject(publicKey, privateKey),
    dsaEncoding: 'ieee-p1363',
  });
  return `vapid t=${signingInput}.${signature.toString('base64url')}, k=${toBuffer(publicKey, 'publicKey').toString('base64url')}`;
}

// A subscription's keys as buffers, or a TypeError: the point must be on the
// curve (the ECDH import refuses one that is not) and auth must be 16 bytes.
function parseSubscriptionKeys({ p256dh, auth }) {
  const uaPublic = toBuffer(p256dh, 'p256dh');
  const authSecret = toBuffer(auth, 'auth');
  assertPoint(uaPublic, 'p256dh');
  if (authSecret.length !== AUTH_BYTES) throw new TypeError('auth must be 16 bytes');
  try {
    const probe = crypto.createECDH(CURVE);
    probe.generateKeys();
    probe.computeSecret(uaPublic);
  } catch {
    throw new TypeError('p256dh is not a point on the curve');
  }
  return { uaPublic, authSecret };
}

// RFC 8291 section 3.3 and 3.4: every intermediate is returned so a test can
// check each against the RFC's listed values.
function deriveKeys({ ecdhSecret, auth, uaPublic, asPublic, salt }) {
  const prkKey = hmac(auth, ecdhSecret);
  const keyInfo = Buffer.concat([KEY_INFO_PREFIX, uaPublic, asPublic]);
  const ikm = expand(prkKey, keyInfo, 32);
  const prk = hmac(salt, ikm);
  return {
    prkKey,
    ikm,
    prk,
    cek: expand(prk, CEK_INFO, 16),
    nonce: expand(prk, NONCE_INFO, 12),
  };
}

function localEcdh(localKeyPair) {
  const ecdh = crypto.createECDH(CURVE);
  if (!localKeyPair) {
    ecdh.generateKeys();
    return ecdh;
  }
  ecdh.setPrivateKey(toBuffer(localKeyPair.privateKey, 'localKeyPair.privateKey'));
  if (localKeyPair.publicKey !== undefined
    && !ecdh.getPublicKey().equals(toBuffer(localKeyPair.publicKey, 'localKeyPair.publicKey'))) {
    throw new TypeError('localKeyPair does not match');
  }
  return ecdh;
}

function encryptPayload({ payload, p256dh, auth, salt, localKeyPair } = {}) {
  if (!Buffer.isBuffer(payload)) throw new TypeError('payload must be a buffer');
  if (payload.length > PAYLOAD_MAX_BYTES) throw new RangeError('payload is too large');
  const { uaPublic, authSecret } = parseSubscriptionKeys({ p256dh, auth });
  const saltBytes = salt === undefined ? crypto.randomBytes(SALT_BYTES) : toBuffer(salt, 'salt');
  if (saltBytes.length !== SALT_BYTES) throw new TypeError('salt must be 16 bytes');
  const ecdh = localEcdh(localKeyPair);
  const asPublic = ecdh.getPublicKey();
  const keys = deriveKeys({
    ecdhSecret: ecdh.computeSecret(uaPublic),
    auth: authSecret,
    uaPublic,
    asPublic,
    salt: saltBytes,
  });
  const cipher = crypto.createCipheriv('aes-128-gcm', keys.cek, keys.nonce);
  // 0x02 marks the last (and only) record.
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final()]);
  const header = Buffer.alloc(SALT_BYTES + 5);
  saltBytes.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, SALT_BYTES);
  header[SALT_BYTES + 4] = asPublic.length;
  return Buffer.concat([header, asPublic, body, cipher.getAuthTag()]);
}

module.exports = {
  PAYLOAD_MAX_BYTES,
  deriveKeys,
  encryptPayload,
  generateVapidKeys,
  parseSubscriptionKeys,
  vapidAuthorization,
};
