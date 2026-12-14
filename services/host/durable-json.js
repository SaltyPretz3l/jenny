'use strict';

const {
  readDurableBytes,
  readDurableJson,
  renameDurable,
  writeAtomicSync,
} = require('../shared/durable-fs');

// The one form an fs error takes in a log line (review sweeps, second run, X1-F02): its code when that is a short
// upper-case word (ENOENT, EPERM), else a fixed word; never the Error, its message, its syscall or its path. A thrown
// error keeps its Error `cause` (the cleanup failure below); a caller that logs one logs `errorCode(cause)`.
const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,31}$/u;
function errorCode(error) {
  const code = typeof error === 'string' ? error : error?.code;
  return typeof code === 'string' && ERROR_CODE.test(code) ? code : 'error_uncoded';
}

const readBytes = (filePath, options) => readDurableBytes(filePath, options);
const readJson = (filePath, options) => readDurableJson(filePath, options);

function writeJson(filePath, value) { writeAtomicSync(filePath, JSON.stringify(value)); }
function writeText(filePath, value) {
  if (typeof value !== 'string') throw new TypeError('text_required');
  writeAtomicSync(filePath, value);
}
// Bytes into a folder that already exists: never makes a folder.
function writeBytes(filePath, bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('bytes_required');
  writeAtomicSync(filePath, bytes, { makeDirectory: false });
}

// A log field for a failure's cause or code: null, a fixed lower-case token, or an fs code word.
const logCode = (value) => (value === undefined || value === null ? null
  : typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(value) ? value : errorCode(value));

module.exports = { errorCode, logCode, readBytes, readJson, writeBytes, writeJson, writeText, renameDurable };
