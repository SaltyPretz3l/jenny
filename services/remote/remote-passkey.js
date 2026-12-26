'use strict';

// Verifies the two WebAuthn answers Full control needs (row 277): the new passkey a phone makes, and a later check
// with it. Pure and synchronous, on Node's own crypto.
//
// No attestation is asked for: what vouches for a new key is the owner comparing a code on both screens
// (remote-full-control.js). Every answer must name the exact origin and site, answer the exact challenge, and carry
// the user-verified flag, so a tap without Face ID, a fingerprint or the phone's PIN is refused. The signature
// counter is not used: passkeys that sync between an owner's devices always report zero.
const crypto = require('node:crypto');
const { remoteError } = require('./remote-errors');
const { timingSafeStringEqual } = require('../host/http-primitives');

const ES256 = -7;
const RS256 = -257;
const ALGORITHMS = Object.freeze([ES256, RS256]);
const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED = 0x40;
const RSA_MIN_BITS = 2048;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const CREDENTIAL_ID_MAX_BYTES = 1023;

// Never `unauthorized`: that word signs the phone out, and a failed check only fails the check.
const refuse = (detail) => remoteError('invalid_request', detail);

function decode(value, detail) {
  if (typeof value !== 'string' || !B64URL_RE.test(value)) throw refuse(detail);
  const bytes = Buffer.from(value, 'base64url');
  // One spelling per value, so an id compares as text.
  if (bytes.length === 0 || bytes.toString('base64url') !== value) throw refuse(detail);
  return bytes;
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest();
}

// The site a passkey belongs to: the host without its port.
function siteOf(origin) {
  return new URL(origin).hostname;
}

function checkClientData(encoded, { type, challenge, origin }) {
  const bytes = decode(encoded, 'passkey_client_data');
  let data;
  try { data = JSON.parse(bytes.toString('utf8')); } catch { throw refuse('passkey_client_data'); }
  if (!data || typeof data !== 'object' || data.type !== type) throw refuse('passkey_client_data');
  if (typeof data.challenge !== 'string' || !timingSafeStringEqual(challenge, data.challenge)) throw refuse('passkey_challenge');
  if (data.origin !== origin || data.crossOrigin === true) throw refuse('passkey_origin');
  return bytes;
}

function checkAuthenticatorData(encoded, origin) {
  const bytes = decode(encoded, 'passkey_data');
  if (bytes.length < 37) throw refuse('passkey_data');
  if (!crypto.timingSafeEqual(bytes.subarray(0, 32), sha256(Buffer.from(siteOf(origin), 'utf8')))) throw refuse('passkey_origin');
  const flags = bytes[32];
  if ((flags & FLAG_USER_PRESENT) === 0 || (flags & FLAG_USER_VERIFIED) === 0) throw refuse('passkey_not_verified');
  return { bytes, flags };
}

// The stored key (SPKI, base64url) as a key object, only of a kind and size this file verifies.
function readPublicKey(encoded, algorithm) {
  let key;
  try {
    key = crypto.createPublicKey({ key: decode(encoded, 'passkey_key'), format: 'der', type: 'spki' });
  } catch {
    throw refuse('passkey_key');
  }
  const details = key.asymmetricKeyDetails || {};
  const known = (algorithm === ES256 && key.asymmetricKeyType === 'ec' && details.namedCurve === 'prime256v1')
    || (algorithm === RS256 && key.asymmetricKeyType === 'rsa' && details.modulusLength >= RSA_MIN_BITS);
  if (!known) throw refuse('passkey_key');
  return key;
}

function isUsableKey(encoded, algorithm) {
  try { readPublicKey(encoded, algorithm); return true; } catch { return false; }
}

// A new passkey: { credentialId, publicKey, algorithm }, or a refusal.
function verifyRegistration(answer, { challenge, origin }) {
  checkClientData(answer.client_data, { type: 'webauthn.create', challenge, origin });
  const { bytes, flags } = checkAuthenticatorData(answer.authenticator_data, origin);
  const id = decode(answer.credential_id, 'passkey_credential');
  // rpIdHash 32, flags 1, counter 4, aaguid 16, id length 2, id.
  if ((flags & FLAG_ATTESTED) === 0 || bytes.length < 55) throw refuse('passkey_credential');
  const length = bytes.readUInt16BE(53);
  if (length > CREDENTIAL_ID_MAX_BYTES || !bytes.subarray(55, 55 + length).equals(id)) throw refuse('passkey_credential');
  readPublicKey(answer.public_key, answer.algorithm);
  return { credentialId: answer.credential_id, publicKey: answer.public_key, algorithm: answer.algorithm };
}

// A check with the stored passkey. Returns true, or throws a refusal.
function verifyAssertion(answer, { challenge, origin, credential }) {
  if (!timingSafeStringEqual(credential.credentialId, String(answer.credential_id || ''))) throw refuse('passkey_credential');
  const clientData = checkClientData(answer.client_data, { type: 'webauthn.get', challenge, origin });
  const { bytes } = checkAuthenticatorData(answer.authenticator_data, origin);
  const signature = decode(answer.signature, 'passkey_signature');
  const key = readPublicKey(credential.publicKey, credential.algorithm);
  let valid;
  try { valid = crypto.verify('sha256', Buffer.concat([bytes, sha256(clientData)]), key, signature); } catch { valid = false; }
  if (!valid) throw refuse('passkey_signature');
  return true;
}

module.exports = { ALGORITHMS, siteOf, isUsableKey, verifyRegistration, verifyAssertion };
