'use strict';

/**
 * The pairing code (row 218, the team pairing spec "The code" and "Keys"). Pure apart from
 * the randomness and the asynchronous scrypt run.
 *
 * 15 decimal digits: 14 of payload and a Damm check digit. Payload V = P + 1024 * R, where P is the low
 * 10 bits of the host's IPv4 address on the local network (public on that network, counts for nothing)
 * and R is uniform in [0, R_LIMIT): 1024 * R_LIMIT is exactly 10^14, so the 14 digits carry no bias.
 * The code is a password for ten minutes: it is never logged, stored or returned beyond the owner's screen.
 */

const crypto = require('node:crypto');
const { keyPairFromSeed } = require('../ids');

const CODE_DIGITS = 15;
const PAYLOAD_DIGITS = 14;
const PLACE_LIMIT = 1024;
const R_LIMIT = 97_656_250_000; // 10^14 / 1024
const PAIR_ALPN = 'jenny-team-pair/1';
const PAIR_PORT = 41701;
const SALT_PREFIX = 'jenny-team-pair/1|';
const PATTERN_PREFIX = 'jenny-team-pair-pattern/1|';
const SCRYPT = Object.freeze({ N: 2 ** 18, r: 8, p: 1, maxmem: 300 * 1024 * 1024 });

// Damm's quasigroup of order 10: catches every single-digit error and every swap of neighbours.
const DAMM = [
  [0, 3, 1, 7, 5, 9, 8, 6, 4, 2], [7, 0, 9, 2, 1, 5, 4, 8, 6, 3], [4, 2, 0, 6, 8, 7, 1, 3, 5, 9],
  [1, 7, 5, 0, 9, 8, 3, 4, 2, 6], [6, 1, 2, 3, 0, 4, 5, 9, 7, 8], [3, 6, 7, 4, 2, 0, 9, 5, 8, 1],
  [5, 8, 6, 9, 7, 2, 0, 1, 3, 4], [8, 9, 4, 5, 3, 6, 2, 0, 1, 7], [9, 4, 3, 8, 6, 1, 7, 2, 0, 5],
  [2, 5, 8, 1, 4, 3, 6, 7, 9, 0],
];

function damm(digits) {
  let interim = 0;
  for (const ch of digits) interim = DAMM[interim][ch.charCodeAt(0) - 48];
  return interim;
}

/** Parses dotted-quad IPv4 text to its 32-bit value, or null. */
function ipv4Value(text) {
  if (typeof text !== 'string') return null;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(text);
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  if (parts.some((part, i) => part > 255 || (match[i + 1].length > 1 && match[i + 1][0] === '0'))) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function ipv4Text(value) {
  return [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join('.');
}

/** The host's place on its network: the low 10 bits of its address. */
function placeOf(hostIp) {
  const value = ipv4Value(hostIp);
  if (value === null) throw new TypeError('hostIp must be IPv4 text');
  return value % PLACE_LIMIT;
}

/** Makes a code for the host at `hostIp`. `randomInt` is crypto.randomInt unless a test passes its own. */
function makeCode(hostIp, { randomInt = crypto.randomInt } = {}) {
  const place = placeOf(hostIp);
  const random = randomInt(0, R_LIMIT);
  if (!Number.isSafeInteger(random) || random < 0 || random >= R_LIMIT) throw new RangeError('random out of range');
  const payload = String(place + PLACE_LIMIT * random).padStart(PAYLOAD_DIGITS, '0');
  return `${payload}${damm(payload)}`;
}

/**
 * Reads typed text as a code: spaces and dashes are ignored. Answers `{ ok: true, payload, place }` or
 * `{ ok: false, reason: 'team_pair_code_invalid' }` (wrong length, a non-digit, or the check digit).
 */
function parseCode(text) {
  const digits = typeof text === 'string' ? text.replace(/[\s-]/gu, '') : '';
  if (!/^\d+$/u.test(digits) || digits.length !== CODE_DIGITS || damm(digits) !== 0) {
    return { ok: false, reason: 'team_pair_code_invalid' };
  }
  const payload = digits.slice(0, PAYLOAD_DIGITS);
  return { ok: true, payload, place: Number(payload) % PLACE_LIMIT };
}

/** Five groups of three, as the code is shown and read aloud. */
function formatCode(code) {
  return String(code).replace(/(\d{3})(?=\d)/gu, '$1 ');
}

function scryptAsync(password, salt, length) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, length, SCRYPT, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

/**
 * Derives the two pairing key pairs from the payload and the host's full address (the salt). Answers
 * `{ hostSeed, joinerSeed, hostPublicKey, joinerPublicKey }`: the seeds are fresh 32-byte Buffers the
 * caller zeroes once the bridge's start line is built; the public keys are base64url text.
 */
async function deriveKeys(payload, hostIp, { scrypt = scryptAsync } = {}) {
  if (typeof payload !== 'string' || !/^\d{14}$/u.test(payload)) throw new TypeError('payload must be 14 digits');
  if (ipv4Value(hostIp) === null) throw new TypeError('hostIp must be IPv4 text');
  const output = await scrypt(Buffer.from(payload, 'ascii'), Buffer.from(`${SALT_PREFIX}${hostIp}`, 'ascii'), 64);
  try {
    const hostSeed = Buffer.from(output.subarray(0, 32));
    const joinerSeed = Buffer.from(output.subarray(32, 64));
    return {
      hostSeed,
      joinerSeed,
      hostPublicKey: keyPairFromSeed(hostSeed).publicKey,
      joinerPublicKey: keyPairFromSeed(joinerSeed).publicKey,
    };
  } finally {
    output.fill(0);
  }
}

/**
 * The 16-cell pattern both screens show while a code is open (pick D1 A). Made from the host-side
 * public key, never from the digits: anyone who reaches the pairing port can read that key, so the
 * pattern tells nobody anything they could not learn there. Each cell is 0 to 15.
 */
function patternOf(hostPublicKey) {
  const digest = crypto.createHash('sha256').update(`${PATTERN_PREFIX}${hostPublicKey}`, 'utf8').digest();
  return Array.from(digest.subarray(0, 16), (byte) => byte & 15);
}

module.exports = {
  CODE_DIGITS,
  PAIR_ALPN,
  PAIR_PORT,
  R_LIMIT,
  SCRYPT,
  deriveKeys,
  formatCode,
  ipv4Text,
  ipv4Value,
  makeCode,
  parseCode,
  patternOf,
  placeOf,
};
