'use strict';

/* services/workspace-file-lines.js - bounded, read-only line reads of one
 * working-tree file for the Changes page (row 206, C29): the line counts and
 * the fingerprint a diff response carries, and a range of the file's lines.
 *
 * Callers own authority: they pass a path `resolveContained` already proved to
 * be inside the bound root. This module adds the file checks: a regular file
 * that is not a link, at most MAX_FILE_BYTES, with no NUL byte in the part git
 * sniffs, and, once it is open, still the file at that contained path. It never
 * writes, never returns a path and never throws: a failure is
 * `{ ok: false, reason }` with a stable reason.
 *
 * Lines are counted and cut on the bytes, never by splitting the whole text,
 * and at most MAX_CONCURRENT_READS whole-file reads run at once, so a large
 * file costs one buffer on the main process, not an array of its lines.
 */

const crypto = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const fsPromises = require('node:fs/promises');

const {
  AFTER_HASH_KINDS,
  AFTER_HASH_PATTERN,
  FINGERPRINT_PATTERN,
  MAX_RANGE_FILE_BYTES: MAX_FILE_BYTES,
  MAX_RANGE_LINES,
} = require('./chat-workspace-contract');
const { normalizeDiffInputText, sha256Text } = require('./tools/structured-diff');

const MAX_RANGE_BYTES = 256 * 1024;
const BINARY_SNIFF_BYTES = 8000;
const MAX_CONCURRENT_READS = 2;
const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u;

// First BINARY_SNIFF_BYTES decide binary (a NUL byte), the git heuristic.
function looksBinary(buffer) {
  const limit = Math.min(buffer.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i += 1) if (buffer[i] === 0) return true;
  return false;
}

// Lines as a diff numbers them: a final newline ends the last line, it does not start another.
function countLines(bytes) {
  if (!bytes.length) return 0;
  let count = 0;
  for (let at = bytes.indexOf(NEWLINE); at !== -1; at = bytes.indexOf(NEWLINE, at + 1)) count += 1;
  return bytes[bytes.length - 1] === NEWLINE ? count : count + 1;
}

// A small gate over whole-file reads: callers queue rather than stack buffers.
let readsRunning = 0;
const readsWaiting = [];
async function withReadSlot(task) {
  if (readsRunning >= MAX_CONCURRENT_READS) await new Promise((resolve) => readsWaiting.push(resolve));
  readsRunning += 1;
  try {
    return await task();
  } finally {
    readsRunning -= 1;
    readsWaiting.shift()?.();
  }
}

/* After `open`, the handle must still be the file at the contained path: no
 * component of `resolved.real` became a link since it was resolved, and the
 * file there now is the one the handle holds (same device and file id). This
 * closes a swap of a folder for a junction, or of the file for a link, between
 * the checks and the open. -> boolean */
async function stillContained(handle, resolved, fs) {
  const [held, real, there] = await Promise.all([
    handle.stat({ bigint: true }),
    fs.realpath(resolved.real),
    fs.lstat(resolved.real, { bigint: true }),
  ]);
  return real === resolved.real && there.isFile() && held.dev === there.dev && held.ino === there.ino;
}

/* The whole file, read through one handle. `resolved.target` is the path as the
 * changed list names it under the root: a link there is refused even when its
 * target is inside the root, because Git diffs the link, not the file behind it.
 * -> { ok:true, bytes } | { ok:false, reason } */
async function readWhole(resolved, { fs = fsPromises } = {}) {
  if (!resolved || resolved.ok !== true || resolved.exists !== true || typeof resolved.target !== 'string') {
    return { ok: false, reason: 'file_unreadable' };
  }
  return withReadSlot(async () => {
    let handle;
    try {
      if ((await fs.lstat(resolved.target)).isSymbolicLink()) return { ok: false, reason: 'not_a_regular_file' };
      if (!(await fs.lstat(resolved.real)).isFile()) return { ok: false, reason: 'not_a_regular_file' };
      handle = await fs.open(resolved.real, 'r');
      if (!(await stillContained(handle, resolved, fs))) return { ok: false, reason: 'not_a_regular_file' };
      const stat = await handle.stat();
      if (!stat.isFile()) return { ok: false, reason: 'not_a_regular_file' };
      if (stat.size > MAX_FILE_BYTES) return { ok: false, reason: 'file_too_large' };
      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > stat.size) return { ok: false, reason: 'file_changed' }; // it grew while it was read
      const bytes = buffer.subarray(0, length);
      return looksBinary(bytes) ? { ok: false, reason: 'file_binary' } : { ok: true, bytes };
    } catch {
      return { ok: false, reason: 'file_unreadable' };
    } finally {
      await handle?.close().catch(() => {});
    }
  });
}

function fingerprintOf(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/* Row 206 C39: is the file the version the chat last wrote? `diff_input_text` hashes the UTF-8
 * text with CRLF and CR made LF. The file tools may or may not keep a leading byte order mark in
 * the text they hash, so both forms match (as change-pictures-service.js checks them). Text that is
 * not UTF-8 is not that version. Without a CR the hash is of the bytes themselves, with no decode. */
function matchesAfterHash(bytes, afterHash, hashKind) {
  if (hashKind === 'raw_bytes') return `sha256:${fingerprintOf(bytes)}` === afterHash;
  if (!isUtf8(bytes)) return false;
  const mark = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  if (!bytes.includes(13)) {
    return `sha256:${fingerprintOf(bytes)}` === afterHash
      || (mark > 0 && `sha256:${fingerprintOf(bytes.subarray(mark))}` === afterHash);
  }
  const text = normalizeDiffInputText(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes));
  return sha256Text(text) === afterHash || (mark > 0 && sha256Text(text.slice(1)) === afterHash);
}

/* The chat's version numbers its lines as the sidecar does (Python's str.splitlines on the normalized
 * text): CR and CRLF are already LF, and VT, FF, FS, GS, RS, NEL and the Unicode line and paragraph
 * separators end a line too; a final line end does not start another. A leading byte order mark is
 * encoding, not text. */
// eslint-disable-next-line no-control-regex -- FS, GS and RS are line ends to str.splitlines.
const SIDECAR_LINE_END = /\n|[\v\f\x1c-\x1e\x85\u2028\u2029]/u;
function chatVersionLines(bytes) {
  const text = normalizeDiffInputText(new TextDecoder('utf-8').decode(bytes));
  if (!text) return [];
  const lines = text.split(SIDECAR_LINE_END);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// Lines the hunks of a unified diff take from the old and the new file. Null when the text has no hunk.
function hunkTotals(diff) {
  let oldLines = 0;
  let newLines = 0;
  let hunks = 0;
  for (const line of String(diff || '').split('\n')) {
    if (!line.startsWith('@@')) continue;
    const match = HUNK_HEADER.exec(line);
    if (!match) continue;
    hunks += 1;
    oldLines += match[1] === undefined ? 1 : Number(match[1]);
    newLines += match[2] === undefined ? 1 : Number(match[2]);
  }
  return hunks ? { oldLines, newLines } : null;
}

const NO_HUNKS = Object.freeze({ oldLines: 0, newLines: 0 });
const UNKNOWN_FACTS = Object.freeze({ old_line_count: null, new_line_count: null, fingerprint: null });

/* A diff result with the two line counts and the new file's fingerprint added
 * (the working-tree file in both scopes). All three are null when any is
 * unknown: a failed, binary or cut diff, or a file that is missing, too large,
 * a link or not a regular file. A diff with no hunk (a rename, a mode change)
 * leaves the two files the same length. */
async function withFileFacts(result, resolved, options = {}) {
  if (!result || result.ok !== true) return result;
  const unknown = { ...result, ...UNKNOWN_FACTS };
  if (result.binary === true || result.truncated === true) return unknown;
  const totals = hunkTotals(result.diff) || NO_HUNKS;
  const read = await readWhole(resolved, options);
  if (!read.ok) return unknown;
  const newCount = countLines(read.bytes);
  const oldCount = newCount - totals.newLines + totals.oldLines;
  if (oldCount < 0) return unknown; // the file moved on since the diff was read
  return { ...result, old_line_count: oldCount, new_line_count: newCount, fingerprint: fingerprintOf(read.bytes) };
}

/* `lineCount` lines from 1-based `startLine`, only while the file still has the
 * fingerprint the diff carried, or (row 206 C39) is still the chat's `afterHash`
 * version. A range past the end returns the lines there are; a range over the
 * byte cap returns the lines that fit (at least one). Only the bytes of the
 * range itself are decoded.
 * -> { ok:true, start_line, lines, total_lines } | { ok:false, reason } */
async function readLineRange(resolved, { startLine, lineCount, fingerprint, afterHash, hashKind, fs = fsPromises } = {}) {
  const byHash = afterHash != null;
  const stamped = byHash
    ? AFTER_HASH_PATTERN.test(String(afterHash)) && AFTER_HASH_KINDS.includes(hashKind)
    : FINGERPRINT_PATTERN.test(String(fingerprint || ''));
  if (!Number.isSafeInteger(startLine) || startLine < 1 || !Number.isSafeInteger(lineCount)
    || lineCount < 1 || lineCount > MAX_RANGE_LINES || !stamped) {
    return { ok: false, reason: 'invalid_request' };
  }
  const read = await readWhole(resolved, { fs });
  if (!read.ok) return read;
  const { bytes } = read;
  if (byHash ? !matchesAfterHash(bytes, afterHash, hashKind) : fingerprintOf(bytes) !== fingerprint) {
    return { ok: false, reason: 'file_changed' };
  }
  if (byHash) return chatVersionRange(chatVersionLines(bytes), startLine, lineCount);
  let at = 0;
  for (let skipped = 1; skipped < startLine && at < bytes.length; skipped += 1) {
    const newline = bytes.indexOf(NEWLINE, at);
    at = newline === -1 ? bytes.length : newline + 1;
  }
  const lines = [];
  let used = 0;
  while (at < bytes.length && lines.length < lineCount) {
    const newline = bytes.indexOf(NEWLINE, at);
    const end = newline === -1 ? bytes.length : newline;
    const cut = end > at && bytes[end - 1] === CARRIAGE_RETURN ? end - 1 : end;
    const line = bytes.toString('utf8', at, cut);
    used += Buffer.byteLength(line, 'utf8') + 1;
    if (used > MAX_RANGE_BYTES) {
      if (!lines.length) return { ok: false, reason: 'range_too_large' };
      break;
    }
    lines.push(line);
    at = end + 1;
  }
  return { ok: true, start_line: startLine, lines, total_lines: countLines(bytes) };
}

// The asked lines of the chat's version, within the same byte cap as a Git range.
function chatVersionRange(all, startLine, lineCount) {
  const lines = [];
  let used = 0;
  for (let index = startLine - 1; index < all.length && lines.length < lineCount; index += 1) {
    used += Buffer.byteLength(all[index], 'utf8') + 1;
    if (used > MAX_RANGE_BYTES) {
      if (!lines.length) return { ok: false, reason: 'range_too_large' };
      break;
    }
    lines.push(all[index]);
  }
  return { ok: true, start_line: startLine, lines, total_lines: all.length };
}

module.exports = {
  MAX_FILE_BYTES,
  MAX_RANGE_BYTES,
  MAX_RANGE_LINES,
  countLines,
  hunkTotals,
  looksBinary,
  readLineRange,
  stillContained,
  withFileFacts,
};
