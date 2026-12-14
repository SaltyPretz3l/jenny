'use strict';

/* services/chat-workspace-instruction-files.js - the instruction files Jenny
 * reads from a chat's folder (row 206, C36): `agentj.md`, the three `BOOTSTRAP`
 * files and `AGENTS.md` (the fallback Jenny reads, under the agentj.md cap, when
 * the folder has no agentj.md). The Instructions dialog shows their text and may
 * rewrite `agentj.md` (D18 B); nothing else is written.
 *
 * The caller names a file by a closed word, never by a path, and passes the
 * session's bound root. A read returns at most what the sidecar reads
 * (`sidecar/ai/context/builder_shared.py`: 8192 bytes of `agentj.md` and of
 * `AGENTS.md`, 24 KiB of each `BOOTSTRAP` file) and follows the sidecar reader's path rules
 * (`sidecar/ai/context/context_io.py`), because Node cannot refuse a link at
 * open on Windows:
 *   - the root is taken by its real path (as the sidecar resolves it), and no
 *     step from there to the file may be a link or junction;
 *   - the file's real path must be inside the root's real path;
 *   - it must be a regular file;
 *   - the opened file must be the one that was checked, before and after the read.
 * A write applies the same checks again, refuses when the file no longer has the
 * fingerprint the read returned, and replaces the file through a temporary file
 * in the same folder and a rename. Nothing here logs, and nothing returns a path.
 * A failure is `{ ok:false, reason }`.
 */

const crypto = require('node:crypto');
const fsPromises = require('node:fs/promises');
const nodeFs = require('node:fs');
const nodePath = require('node:path');
const { FINGERPRINT_PATTERN } = require('./chat-workspace-contract');

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const writeQueues = new Map(); // `${root}\n${word}` -> the tail of that file's writes in this process

const MAX_AGENTJ_BYTES = 8192;
const MAX_BOOTSTRAP_FILE_BYTES = 24 * 1024;

// word -> where the file is under the root, the name the dialog shows, and the bytes Jenny reads.
const INSTRUCTION_FILES = Object.freeze({
  agentj: Object.freeze({ segments: Object.freeze(['agentj.md']), name: 'agentj.md', maxBytes: MAX_AGENTJ_BYTES }),
  bootstrap_identity: Object.freeze({ segments: Object.freeze(['BOOTSTRAP', 'IDENTITY.md']), name: 'BOOTSTRAP/IDENTITY.md', maxBytes: MAX_BOOTSTRAP_FILE_BYTES }),
  bootstrap_soul: Object.freeze({ segments: Object.freeze(['BOOTSTRAP', 'SOUL.md']), name: 'BOOTSTRAP/SOUL.md', maxBytes: MAX_BOOTSTRAP_FILE_BYTES }),
  bootstrap_user: Object.freeze({ segments: Object.freeze(['BOOTSTRAP', 'USER.md']), name: 'BOOTSTRAP/USER.md', maxBytes: MAX_BOOTSTRAP_FILE_BYTES }),
  // Read-only: the fallback Jenny reads when the folder has no agentj.md, under the same cap.
  agents_md: Object.freeze({ segments: Object.freeze(['AGENTS.md']), name: 'AGENTS.md', maxBytes: MAX_AGENTJ_BYTES }),
});
const INSTRUCTION_FILE_WORDS = Object.freeze(Object.keys(INSTRUCTION_FILES));
// The one file the dialog may write (D18 B).
const WRITABLE_FILE_WORDS = Object.freeze(['agentj']);

const refused = Object.freeze({ ok: false, reason: 'file_refused' });
const missing = Object.freeze({ ok: false, reason: 'file_missing' });
const noWorkspace = Object.freeze({ ok: false, reason: 'no_workspace' });

function isMissing(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

function isInside(rootReal, candidate, path) {
  const relative = path.relative(rootReal, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function fingerprintOf(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// The longest prefix of `bytes` that is whole UTF-8, as text; null when the bytes are not UTF-8.
// `cut` allows an incomplete character at the very end (the read stopped inside it).
function decodeUtf8(bytes, cut) {
  for (let drop = 0; drop <= (cut ? 3 : 0) && drop <= bytes.length; drop += 1) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytes.length - drop));
    } catch { /* try a shorter tail */ }
  }
  return null;
}

// -> { ok:true, rootReal } | no_workspace | file_refused. The root by its real path, as the sidecar takes it.
async function realRoot(root, fs, path) {
  if (typeof root !== 'string' || root === '') return noWorkspace;
  let rootReal;
  try {
    rootReal = await fs.realpath(path.resolve(root));
    if (!(await fs.lstat(rootReal)).isDirectory()) return refused;
  } catch (error) {
    return isMissing(error) ? noWorkspace : refused;
  }
  return { ok: true, rootReal };
}

/* -> { ok:true, step, real, checked } | file_missing | file_refused.
 * Every step below the real root is checked with lstat: a link or junction, a
 * file where a folder belongs or a folder where the file belongs is refused. */
async function checkedFilePath(rootReal, spec, fs, path) {
  let step = rootReal;
  let checked;
  for (let index = 0; index < spec.segments.length; index += 1) {
    step = path.join(step, spec.segments[index]);
    try {
      checked = await fs.lstat(step, { bigint: true });
    } catch (error) {
      return isMissing(error) ? missing : refused;
    }
    if (checked.isSymbolicLink()) return refused;
    const last = index === spec.segments.length - 1;
    if (last ? !checked.isFile() : !checked.isDirectory()) return refused;
  }
  const real = await fs.realpath(step);
  if (!isInside(rootReal, real, path)) return refused;
  return { ok: true, step, real, checked };
}

/* Opens the checked file, reads up to maxBytes + 1 and confirms it is still the
 * same file afterwards. -> { ok:true, bytes, truncated, opened } | file_refused */
async function readCheckedFile(found, maxBytes, fs) {
  let handle;
  try {
    handle = await fs.open(found.real, nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NOFOLLOW || 0));
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameFile(opened, found.checked)) return refused;
    const buffer = Buffer.alloc(maxBytes + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    // Still the same file after the read (a swap during the read is refused).
    const after = await fs.lstat(found.step, { bigint: true });
    if (after.isSymbolicLink() || !sameFile(after, opened) || await fs.realpath(found.step) !== found.real) return refused;
    const truncated = used > maxBytes;
    return { ok: true, bytes: buffer.subarray(0, Math.min(used, maxBytes)), truncated, opened };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/* -> { ok:true, file, name, text, truncated, size_bytes, max_bytes, modified_at, fingerprint }
 *  | { ok:false, reason: 'no_workspace' | 'file_missing' | 'file_refused' }
 * `fingerprint` is the SHA-256 of the whole file, null when the file is longer
 * than Jenny reads (such a file is not written from the dialog). */
async function readInstructionFile(root, word, { fs = fsPromises, path = nodePath } = {}) {
  const spec = Object.hasOwn(INSTRUCTION_FILES, word) ? INSTRUCTION_FILES[word] : null;
  if (!spec) return refused;
  try {
    const rooted = await realRoot(root, fs, path);
    if (!rooted.ok) return rooted;
    const found = await checkedFilePath(rooted.rootReal, spec, fs, path);
    if (!found.ok) return found;
    const read = await readCheckedFile(found, spec.maxBytes, fs);
    if (!read.ok) return read;
    const text = decodeUtf8(read.bytes, read.truncated);
    if (text === null) return refused;
    return {
      ok: true,
      file: word,
      name: spec.name,
      text: text.replace(/\r\n?/gu, '\n'),
      truncated: read.truncated,
      size_bytes: Number(read.opened.size),
      max_bytes: spec.maxBytes,
      modified_at: new Date(Number(read.opened.mtimeMs)).toISOString(),
      fingerprint: read.truncated ? null : fingerprintOf(read.bytes),
    };
  } catch (error) {
    return isMissing(error) ? missing : refused;
  }
}

// -> { ok:true, exists:false } | { ok:true, exists:true, found, fingerprint|null, crlf, bom, mode } | file_refused
async function currentFile(rootReal, spec, fs, path) {
  const found = await checkedFilePath(rootReal, spec, fs, path);
  if (!found.ok) return found.reason === 'file_missing' ? { ok: true, exists: false, found: null } : found;
  const read = await readCheckedFile(found, spec.maxBytes, fs);
  if (!read.ok) return read;
  return {
    ok: true,
    exists: true,
    found,
    fingerprint: read.truncated ? null : fingerprintOf(read.bytes),
    crlf: read.bytes.includes('\r\n'),
    bom: read.bytes.subarray(0, 3).equals(UTF8_BOM),
    mode: Number(read.opened.mode) & 0o777,
  };
}

function matches(current, fingerprint) {
  return current.exists ? Boolean(fingerprint) && current.fingerprint === fingerprint : fingerprint === null;
}

function unchanged(before, again) {
  if (again.exists !== before.exists) return false;
  return !again.exists || (sameFile(again.found.checked, before.found.checked) && again.fingerprint === before.fingerprint);
}

/* Rewrites (or creates) `agentj.md` in the root. `fingerprint` is the one the
 * read returned, or null to create a file that is not there.
 * -> { ok:true, file, name, size_bytes, max_bytes, modified_at, fingerprint, created }
 *  | { ok:false, reason: 'invalid_request' | 'text_too_large' | 'no_workspace' | 'file_refused' | 'file_changed' | 'io_failed' }
 * The file keeps CRLF line ends when it had any, and its UTF-8 byte order mark. Nothing is
 * written when a check fails, and the temporary file is removed on any failure. Writes to one
 * file run one at a time in this process, so two windows saving with the same fingerprint get
 * one save and one file_changed, never a lost update. */
function writeInstructionFile(root, word, request = {}, deps = {}) {
  const key = `${nodePath.resolve(String(root || ''))}\n${word}`;
  const run = (writeQueues.get(key) || Promise.resolve()).then(() => writeOnce(root, word, request, deps));
  const tail = run.catch(() => {});
  writeQueues.set(key, tail);
  void tail.then(() => { if (writeQueues.get(key) === tail) writeQueues.delete(key); });
  return run;
}

async function writeOnce(root, word, { text, fingerprint = null } = {}, { fs = fsPromises, path = nodePath, randomBytes = crypto.randomBytes } = {}) {
  if (!WRITABLE_FILE_WORDS.includes(word)) return refused;
  if (typeof text !== 'string' || !text.isWellFormed() || (fingerprint !== null && !FINGERPRINT_PATTERN.test(String(fingerprint)))) {
    return { ok: false, reason: 'invalid_request' };
  }
  const spec = INSTRUCTION_FILES[word];
  const lf = text.replace(/\r\n?/gu, '\n');
  if (Buffer.byteLength(lf, 'utf8') > spec.maxBytes) return { ok: false, reason: 'text_too_large' };
  let temp = null;
  try {
    const rooted = await realRoot(root, fs, path);
    if (!rooted.ok) return rooted;
    const before = await currentFile(rooted.rootReal, spec, fs, path);
    if (!before.ok) return before;
    if (!matches(before, fingerprint)) return { ok: false, reason: 'file_changed' };
    const body = Buffer.from(before.exists && before.crlf ? lf.replace(/\n/gu, '\r\n') : lf, 'utf8');
    const bytes = before.exists && before.bom ? Buffer.concat([UTF8_BOM, body]) : body;
    if (bytes.length > spec.maxBytes) return { ok: false, reason: 'text_too_large' };
    const target = path.join(rooted.rootReal, ...spec.segments);
    // `wx`: a new file, never an existing file or link of that name.
    temp = path.join(rooted.rootReal, `.${spec.segments.at(-1)}.${randomBytes(8).toString('hex')}.tmp`);
    const handle = await fs.open(temp, 'wx', (before.exists && before.mode) || 0o644);
    try {
      let written = 0;
      while (written < bytes.length) {
        const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, written);
        written += bytesWritten;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    // The checks again just before the rename: the file is still the one that was read.
    const again = await currentFile(rooted.rootReal, spec, fs, path);
    if (!again.ok) return again;
    if (!unchanged(before, again)) return { ok: false, reason: 'file_changed' };
    await fs.rename(temp, target);
    temp = null;
    const after = await fs.lstat(target, { bigint: true });
    return {
      ok: true,
      file: word,
      name: spec.name,
      size_bytes: bytes.length,
      max_bytes: spec.maxBytes,
      modified_at: new Date(Number(after.mtimeMs)).toISOString(),
      fingerprint: fingerprintOf(bytes),
      created: !before.exists,
    };
  } catch {
    return { ok: false, reason: 'io_failed' };
  } finally {
    // The temporary file was made new with `wx`: unlink removes that entry and never follows a link.
    if (temp) await fs.unlink(temp).catch(() => {});
  }
}

module.exports = {
  INSTRUCTION_FILES,
  INSTRUCTION_FILE_WORDS,
  MAX_AGENTJ_BYTES,
  MAX_BOOTSTRAP_FILE_BYTES,
  WRITABLE_FILE_WORDS,
  readInstructionFile,
  writeInstructionFile,
};
