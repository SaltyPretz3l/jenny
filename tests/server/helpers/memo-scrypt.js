'use strict';

// Test-only: scrypt is a pure function of its inputs, so `require('./helpers/memo-scrypt').stubForFile()` answers a
// repeat of the same (password, salt, length, cost) from the first answer for the rest of that test file (root
// before/after hooks put the real functions back). The first call of each input is the real scrypt. A backup file read
// by ten cases with the same password and the same salt pays its 0.4 s derivation once. A new salt (a new export, a
// flipped salt byte) or a different password is a different input and pays in full.

const crypto = require('node:crypto');
const test = require('node:test');

const real = { scrypt: crypto.scrypt, scryptSync: crypto.scryptSync };
const answers = new Map();

const bytesOf = (value) => {
  if (Buffer.isBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return Buffer.from(String(value), 'utf8');
};

// Null when the call carries an option this stand-in does not know: that call goes to the real function.
function keyOf(password, salt, keylen, options) {
  const known = ['N', 'r', 'p', 'cost', 'blockSize', 'parallelization', 'maxmem'];
  const given = options ?? {};
  if (Object.keys(given).some((name) => !known.includes(name))) return null;
  const costs = known.map((name) => given[name] ?? '').join(',');
  return `${bytesOf(password).toString('hex')}|${bytesOf(salt).toString('hex')}|${keylen}|${costs}`;
}

function memoScrypt(password, salt, keylen, ...rest) {
  const callback = rest.pop();
  const options = rest[0];
  const key = typeof callback === 'function' ? keyOf(password, salt, keylen, options) : null;
  if (key === null) return real.scrypt.call(crypto, password, salt, keylen, ...rest, callback);
  if (answers.has(key)) {
    const hit = Buffer.from(answers.get(key));
    process.nextTick(callback, null, hit);
    return undefined;
  }
  return real.scrypt.call(crypto, password, salt, keylen, ...rest, (error, derived) => {
    if (!error) answers.set(key, Buffer.from(derived));
    callback(error, derived);
  });
}

function memoScryptSync(password, salt, keylen, options) {
  const key = keyOf(password, salt, keylen, options);
  if (key === null) return real.scryptSync.call(crypto, password, salt, keylen, options);
  if (!answers.has(key)) answers.set(key, Buffer.from(real.scryptSync.call(crypto, password, salt, keylen, options)));
  return Buffer.from(answers.get(key));
}

function stubForFile() {
  test.before(() => { crypto.scrypt = memoScrypt; crypto.scryptSync = memoScryptSync; });
  test.after(() => { Object.assign(crypto, real); answers.clear(); });
}

module.exports = { stubForFile };
