'use strict';

/* The instruction-file reader behind the Instructions dialog (row 206, C36):
 * the four files named by a closed word, the caps Jenny's own reader uses, and
 * the path rules (no link or junction at any step, the real path inside the
 * root, a regular file, the opened file is the checked one). Real temp
 * directories, so every check runs against the file system. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

const {
  INSTRUCTION_FILE_WORDS,
  MAX_AGENTJ_BYTES,
  MAX_BOOTSTRAP_FILE_BYTES,
  readInstructionFile,
  writeInstructionFile,
} = require('../services/chat-workspace-instruction-files');
const { cleanupTrackedResources, createTrackedTempDir } = require('./helpers/resource-cleanup');
const { fileSymlinkSkip, linkDirectory } = require('./helpers/platform-skips');

async function put(root, name, content) {
  const full = path.join(root, ...name.split('/'));
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content);
  return full;
}

test('the files are read by their word, with the name, the size and the edit time, and never a path', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-instruction-files-');
  await put(root, 'agentj.md', 'Be brief.\r\nUse metric units.\r\n');
  await put(root, 'BOOTSTRAP/IDENTITY.md', 'identity');
  await put(root, 'BOOTSTRAP/SOUL.md', 'soul');
  await put(root, 'BOOTSTRAP/USER.md', 'user');
  assert.deepEqual(INSTRUCTION_FILE_WORDS, ['agentj', 'bootstrap_identity', 'bootstrap_soul', 'bootstrap_user', 'agents_md']);
  const agentj = await readInstructionFile(root, 'agentj');
  assert.deepEqual({ ...agentj, modified_at: null }, {
    ok: true, file: 'agentj', name: 'agentj.md', text: 'Be brief.\nUse metric units.\n', truncated: false,
    size_bytes: 30, max_bytes: MAX_AGENTJ_BYTES, modified_at: null,
    fingerprint: createHash('sha256').update('Be brief.\r\nUse metric units.\r\n').digest('hex'),
  });
  assert.ok(Math.abs(Date.parse(agentj.modified_at) - Date.now()) < 60_000);
  const names = [];
  for (const word of INSTRUCTION_FILE_WORDS.slice(1, 4)) {
    const result = await readInstructionFile(root, word);
    assert.deepEqual([result.ok, result.max_bytes, result.truncated], [true, MAX_BOOTSTRAP_FILE_BYTES, false], word);
    names.push([result.name, result.text]);
  }
  assert.deepEqual(names, [['BOOTSTRAP/IDENTITY.md', 'identity'], ['BOOTSTRAP/SOUL.md', 'soul'], ['BOOTSTRAP/USER.md', 'user']]);
  assert.equal(JSON.stringify(agentj).includes(path.basename(root)), false, 'no part of the folder path is returned');
});

test('a read stops at what Jenny reads: 8192 bytes of agentj.md and 24 KiB of a BOOTSTRAP file, cut on a whole character', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-instruction-files-');
  assert.deepEqual([MAX_AGENTJ_BYTES, MAX_BOOTSTRAP_FILE_BYTES], [8192, 24 * 1024], 'the sidecar caps in builder_shared.py');
  await put(root, 'agentj.md', 'a'.repeat(MAX_AGENTJ_BYTES));
  const exact = await readInstructionFile(root, 'agentj');
  assert.deepEqual([exact.truncated, exact.text.length, exact.size_bytes], [false, MAX_AGENTJ_BYTES, MAX_AGENTJ_BYTES]);
  await put(root, 'agentj.md', 'a'.repeat(MAX_AGENTJ_BYTES + 500));
  const over = await readInstructionFile(root, 'agentj');
  assert.deepEqual([over.truncated, over.text.length, over.size_bytes], [true, MAX_AGENTJ_BYTES, MAX_AGENTJ_BYTES + 500]);
  assert.equal(over.fingerprint, null, 'a cut file has no fingerprint: the dialog does not write it');
  assert.match(exact.fingerprint, /^[0-9a-f]{64}$/u);
  // A three-byte character straddles the cap: the partial bytes are dropped, not shown as a broken character.
  await put(root, 'agentj.md', `${'a'.repeat(MAX_AGENTJ_BYTES - 1)}€ tail`);
  const straddle = await readInstructionFile(root, 'agentj');
  assert.deepEqual([straddle.ok, straddle.truncated, straddle.text], [true, true, 'a'.repeat(MAX_AGENTJ_BYTES - 1)]);
  await put(root, 'BOOTSTRAP/SOUL.md', 's'.repeat(MAX_BOOTSTRAP_FILE_BYTES + 1));
  const soul = await readInstructionFile(root, 'bootstrap_soul');
  assert.deepEqual([soul.truncated, soul.text.length], [true, MAX_BOOTSTRAP_FILE_BYTES]);
});

test('no folder, a missing file, an unknown word, a folder in the file’s place and bytes that are not text answer closed reasons', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-instruction-files-');
  const reason = async (...args) => (await readInstructionFile(...args)).reason;
  assert.equal(await reason(null, 'agentj'), 'no_workspace');
  assert.equal(await reason('', 'agentj'), 'no_workspace');
  assert.equal(await reason(path.join(root, 'gone'), 'agentj'), 'no_workspace');
  assert.equal(await reason(root, 'agentj'), 'file_missing');
  assert.equal(await reason(root, 'bootstrap_user'), 'file_missing', 'no BOOTSTRAP folder');
  for (const word of ['', 'AGENTJ', 'agentj.md', '../agentj', 'constructor', '__proto__', null, 7]) {
    assert.equal(await reason(root, word), 'file_refused', String(word));
  }
  await fs.mkdir(path.join(root, 'agentj.md'));
  assert.equal(await reason(root, 'agentj'), 'file_refused');
  await put(root, 'BOOTSTRAP/USER.md', Buffer.from([0x66, 0xff, 0xfe, 0x67]));
  assert.equal(await reason(root, 'bootstrap_user'), 'file_refused');
  // A file where the BOOTSTRAP folder should be.
  const flat = createTrackedTempDir('jenny-instruction-files-');
  await put(flat, 'BOOTSTRAP', 'not a folder');
  assert.equal(await reason(flat, 'bootstrap_soul'), 'file_refused');
});

test('a link or junction at any step is refused, whether it leaves the folder or stays inside it', async (t) => {
  t.after(cleanupTrackedResources);
  const base = createTrackedTempDir('jenny-instruction-files-');
  const outside = path.join(base, 'outside');
  await put(outside, 'IDENTITY.md', 'not this folder’s');
  await put(outside, 'agentj.md', 'outside instructions');

  // BOOTSTRAP is a junction that leaves the folder.
  const leaves = path.join(base, 'leaves');
  await fs.mkdir(leaves);
  linkDirectory(outside, path.join(leaves, 'BOOTSTRAP'));
  assert.deepEqual(await readInstructionFile(leaves, 'bootstrap_identity'), { ok: false, reason: 'file_refused' });

  // BOOTSTRAP is a junction to a folder inside the root: still a link on the way, still refused.
  const stays = path.join(base, 'stays');
  await put(stays, 'real/IDENTITY.md', 'inside');
  linkDirectory(path.join(stays, 'real'), path.join(stays, 'BOOTSTRAP'));
  assert.deepEqual(await readInstructionFile(stays, 'bootstrap_identity'), { ok: false, reason: 'file_refused' });

  // The root itself is a junction: Jenny's own reader takes the root by its real path, and so does this one.
  const linkedRoot = path.join(base, 'linked-root');
  linkDirectory(outside, linkedRoot);
  assert.equal((await readInstructionFile(linkedRoot, 'agentj')).text, 'outside instructions');
  assert.equal((await readInstructionFile(outside, 'agentj')).text, 'outside instructions', 'the same folder by its own path reads');

  // File symlinks need Developer Mode or an elevated token on Windows; the junctions above always run.
  if (!fileSymlinkSkip()) {
    const viaFile = path.join(base, 'via-file');
    await put(viaFile, 'notes.md', 'inside notes');
    await fs.symlink(path.join(outside, 'agentj.md'), path.join(viaFile, 'agentj.md'), 'file');
    assert.deepEqual(await readInstructionFile(viaFile, 'agentj'), { ok: false, reason: 'file_refused' });
    await fs.rm(path.join(viaFile, 'agentj.md'));
    await fs.symlink(path.join(viaFile, 'notes.md'), path.join(viaFile, 'agentj.md'), 'file');
    assert.deepEqual(await readInstructionFile(viaFile, 'agentj'), { ok: false, reason: 'file_refused' });
  }
});

test('a file swapped between the check and the open is refused', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-instruction-files-');
  await put(root, 'agentj.md', 'checked');
  const other = await put(root, 'other.md', 'swapped in');
  // The open lands on a different file than the one the checks saw.
  const swappingFs = new Proxy(fs, {
    get(target, prop) {
      if (prop === 'open') return () => target.open(other, 'r');
      return target[prop];
    },
  });
  assert.deepEqual(await readInstructionFile(root, 'agentj', { fs: swappingFs }), { ok: false, reason: 'file_refused' });
  assert.equal((await readInstructionFile(root, 'agentj')).text, 'checked');
});

// ---- the write (D18 B): agentj.md only, against the fingerprint the read returned ----

async function leftovers(root) {
  return (await fs.readdir(root)).filter((name) => name.endsWith('.tmp'));
}

test('a write replaces agentj.md when its fingerprint matches, returns the new one, and leaves no temporary file', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-instruction-files-');
  await put(root, 'agentj.md', 'Be brief.\n');
  const read = await readInstructionFile(root, 'agentj');
  const written = await writeInstructionFile(root, 'agentj', { text: 'Be brief.\nAnswer in metric.\n', fingerprint: read.fingerprint });
  assert.deepEqual({ ...written, modified_at: null }, {
    ok: true, file: 'agentj', name: 'agentj.md', size_bytes: 28, max_bytes: MAX_AGENTJ_BYTES, modified_at: null,
    fingerprint: createHash('sha256').update('Be brief.\nAnswer in metric.\n').digest('hex'), created: false,
  });
  const again = await readInstructionFile(root, 'agentj');
  assert.deepEqual([again.text, again.fingerprint], ['Be brief.\nAnswer in metric.\n', written.fingerprint]);
  assert.deepEqual(await leftovers(root), []);
  // The old fingerprint no longer matches: a second save from the same read is refused, the file kept.
  assert.deepEqual(await writeInstructionFile(root, 'agentj', { text: 'other', fingerprint: read.fingerprint }), { ok: false, reason: 'file_changed' });
  assert.equal((await readInstructionFile(root, 'agentj')).text, 'Be brief.\nAnswer in metric.\n');
});

test('a file with CRLF line ends keeps them; a missing file is created only with no fingerprint', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-instruction-files-');
  await put(root, 'agentj.md', 'one\r\ntwo\r\n');
  const read = await readInstructionFile(root, 'agentj');
  assert.equal(read.text, 'one\ntwo\n');
  assert.equal((await writeInstructionFile(root, 'agentj', { text: 'one\ntwo\nthree\n', fingerprint: read.fingerprint })).ok, true);
  assert.equal(await fs.readFile(path.join(root, 'agentj.md'), 'utf8'), 'one\r\ntwo\r\nthree\r\n');

  const empty = createTrackedTempDir('jenny-instruction-files-');
  assert.deepEqual(await writeInstructionFile(empty, 'agentj', { text: 'x', fingerprint: 'a'.repeat(64) }), { ok: false, reason: 'file_changed' });
  const created = await writeInstructionFile(empty, 'agentj', { text: 'New rules.\n' });
  assert.deepEqual([created.ok, created.created, created.size_bytes], [true, true, 11]);
  assert.equal(await fs.readFile(path.join(empty, 'agentj.md'), 'utf8'), 'New rules.\n');
  // Created since: a create with no fingerprint is now refused.
  assert.deepEqual(await writeInstructionFile(empty, 'agentj', { text: 'y', fingerprint: null }), { ok: false, reason: 'file_changed' });
});

test('a file with a byte order mark keeps it, and two saves from one read give one save and one file_changed', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-instruction-files-');
  await put(root, 'agentj.md', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('Be brief.\n')]));
  const read = await readInstructionFile(root, 'agentj');
  assert.equal(read.text, 'Be brief.\n', 'the mark is not part of the text');
  const [first, second] = await Promise.all([
    writeInstructionFile(root, 'agentj', { text: 'First.\n', fingerprint: read.fingerprint }),
    writeInstructionFile(root, 'agentj', { text: 'Second.\n', fingerprint: read.fingerprint }),
  ]);
  assert.equal(first.ok, true);
  assert.deepEqual(second, { ok: false, reason: 'file_changed' });
  const bytes = await fs.readFile(path.join(root, 'agentj.md'));
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(bytes.subarray(3).toString('utf8'), 'First.\n');
  assert.equal(first.fingerprint, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(first.size_bytes, bytes.length);
});

test('a write refuses another file word, bad text, text over 8192 bytes, a cut file and no folder, and changes nothing', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-instruction-files-');
  await put(root, 'BOOTSTRAP/SOUL.md', 'soul');
  for (const word of ['bootstrap_soul', 'bootstrap_identity', 'bootstrap_user', 'agentj.md', '../agentj', '__proto__', null]) {
    assert.deepEqual(await writeInstructionFile(root, word, { text: 'x' }), { ok: false, reason: 'file_refused' }, String(word));
  }
  assert.equal(await fs.readFile(path.join(root, 'BOOTSTRAP', 'SOUL.md'), 'utf8'), 'soul');
  for (const bad of [{ text: 7 }, { text: '\uD800' }, { text: 'x', fingerprint: 'nope' }, { text: 'x', fingerprint: 5 }]) {
    assert.deepEqual(await writeInstructionFile(root, 'agentj', bad), { ok: false, reason: 'invalid_request' });
  }
  assert.deepEqual(await writeInstructionFile(root, 'agentj', { text: 'a'.repeat(MAX_AGENTJ_BYTES + 1) }), { ok: false, reason: 'text_too_large' });
  assert.deepEqual(await writeInstructionFile(root, 'agentj', { text: '€'.repeat(2731) }), { ok: false, reason: 'text_too_large' }, 'counted in bytes');
  assert.equal((await writeInstructionFile(root, 'agentj', { text: 'a'.repeat(MAX_AGENTJ_BYTES) })).ok, true, 'exactly the cap is accepted');
  // CRLF growth past the cap is refused too.
  await put(root, 'agentj.md', 'x\r\n');
  const crlf = await readInstructionFile(root, 'agentj');
  assert.deepEqual(await writeInstructionFile(root, 'agentj', { text: 'a\n'.repeat(3000), fingerprint: crlf.fingerprint }), { ok: false, reason: 'text_too_large' });
  // A file longer than Jenny reads has no fingerprint, so no write can match it.
  await put(root, 'agentj.md', 'b'.repeat(MAX_AGENTJ_BYTES + 1));
  assert.deepEqual(await writeInstructionFile(root, 'agentj', { text: 'short', fingerprint: null }), { ok: false, reason: 'file_changed' });
  assert.equal((await fs.stat(path.join(root, 'agentj.md'))).size, MAX_AGENTJ_BYTES + 1);
  assert.deepEqual(await writeInstructionFile(null, 'agentj', { text: 'x' }), { ok: false, reason: 'no_workspace' });
  assert.deepEqual(await writeInstructionFile(path.join(root, 'gone'), 'agentj', { text: 'x' }), { ok: false, reason: 'no_workspace' });
  assert.deepEqual(await leftovers(root), []);
});

test('a write refuses a link in place of agentj.md and a folder there, and writes nothing outside the root', async (t) => {
  t.after(cleanupTrackedResources);
  const base = createTrackedTempDir('jenny-instruction-files-');
  const outside = path.join(base, 'outside');
  await put(outside, 'agentj.md', 'outside');
  const dirRoot = path.join(base, 'dir-root');
  await fs.mkdir(path.join(dirRoot, 'agentj.md'), { recursive: true });
  assert.deepEqual(await writeInstructionFile(dirRoot, 'agentj', { text: 'x' }), { ok: false, reason: 'file_refused' });
  // agentj.md is a junction to a folder outside.
  const junctioned = path.join(base, 'junctioned');
  await fs.mkdir(junctioned);
  linkDirectory(outside, path.join(junctioned, 'agentj.md'));
  assert.deepEqual(await writeInstructionFile(junctioned, 'agentj', { text: 'x' }), { ok: false, reason: 'file_refused' });
  assert.equal(await fs.readFile(path.join(outside, 'agentj.md'), 'utf8'), 'outside');
  if (!fileSymlinkSkip()) {
    const linked = path.join(base, 'linked');
    await fs.mkdir(linked);
    await fs.symlink(path.join(outside, 'agentj.md'), path.join(linked, 'agentj.md'), 'file');
    const fingerprint = createHash('sha256').update('outside').digest('hex');
    assert.deepEqual(await writeInstructionFile(linked, 'agentj', { text: 'x', fingerprint }), { ok: false, reason: 'file_refused' });
    assert.equal(await fs.readFile(path.join(outside, 'agentj.md'), 'utf8'), 'outside');
  }
  // A root reached through a junction is written by its real path, as Jenny reads it.
  const viaJunction = path.join(base, 'via-junction');
  linkDirectory(outside, viaJunction);
  const read = await readInstructionFile(viaJunction, 'agentj');
  assert.equal((await writeInstructionFile(viaJunction, 'agentj', { text: 'through', fingerprint: read.fingerprint })).ok, true);
  assert.equal(await fs.readFile(path.join(outside, 'agentj.md'), 'utf8'), 'through');
  assert.deepEqual(await leftovers(outside), []);
});

test('a file changed while the new text is written is refused before the rename, and the temporary file is removed', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-instruction-files-');
  await put(root, 'agentj.md', 'first');
  const read = await readInstructionFile(root, 'agentj');
  // Someone else saves the file while the temporary file is being written.
  const racingFs = new Proxy(fs, {
    get(target, prop) {
      if (prop !== 'open') return target[prop];
      return async (file, flags, mode) => {
        const handle = await target.open(file, flags, mode);
        if (flags === 'wx') await target.writeFile(path.join(root, 'agentj.md'), 'someone else');
        return handle;
      };
    },
  });
  assert.deepEqual(await writeInstructionFile(root, 'agentj', { text: 'mine', fingerprint: read.fingerprint }, { fs: racingFs }), { ok: false, reason: 'file_changed' });
  assert.equal(await fs.readFile(path.join(root, 'agentj.md'), 'utf8'), 'someone else');
  assert.deepEqual(await leftovers(root), []);
  // A rename that fails is io_failed, and the temporary file is removed.
  const failingFs = new Proxy(fs, { get: (target, prop) => (prop === 'rename' ? async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } : target[prop]) });
  const fresh = await readInstructionFile(root, 'agentj');
  assert.deepEqual(await writeInstructionFile(root, 'agentj', { text: 'mine', fingerprint: fresh.fingerprint }, { fs: failingFs }), { ok: false, reason: 'io_failed' });
  assert.deepEqual(await leftovers(root), []);
});

// ---- the bridge methods (chat-workspace-instructions.js): closed requests, the bound root, no text in a log ----

const instructions = require('../services/chat-workspace-instructions');

function fakeService(root, { known = true } = {}) {
  const logs = [];
  return {
    logs,
    _readSession: () => (known ? { ok: true } : { ok: false, reason: 'not_found' }),
    _authority: () => ({ ok: true, authority: { root_path: root } }),
    _log: (level, event, fields) => logs.push([level, event, fields]),
  };
}

test('the read and write requests are closed: a path, a BOOTSTRAP write, an unknown key or a bad fingerprint is refused', () => {
  const base = { schema_version: 1, session_id: 'sess_a' };
  assert.equal(instructions.validateInstructionFileRequest({ ...base, file: 'bootstrap_soul' }).ok, true);
  for (const bad of [{ ...base, file: 'agentj.md' }, { ...base, file: 'agentj', path: 'x' }, { ...base, file: 'agentj', schema_version: 2 }, { file: 'agentj' }]) {
    assert.deepEqual(instructions.validateInstructionFileRequest(bad), { ok: false, reason: 'invalid_request' });
  }
  const write = { ...base, file: 'agentj', text: 'x' };
  assert.deepEqual(instructions.validateInstructionFileWriteRequest(write).value.fingerprint, null);
  assert.equal(instructions.validateInstructionFileWriteRequest({ ...write, fingerprint: 'a'.repeat(64) }).ok, true);
  for (const bad of [{ ...write, file: 'bootstrap_user' }, { ...write, fingerprint: 'A'.repeat(64) }, { ...write, root: 'C:/' }, { ...write, text: null }]) {
    assert.deepEqual(instructions.validateInstructionFileWriteRequest(bad), { ok: false, reason: 'invalid_request' });
  }
  assert.deepEqual(instructions.validateInstructionFileWriteRequest({ ...write, text: 'a'.repeat(MAX_AGENTJ_BYTES + 1) }), { ok: false, reason: 'text_too_large' });
});

test('the methods read and write the session’s bound root only, answer closed envelopes, and never log file text', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-instruction-files-');
  await put(root, 'agentj.md', 'SECRET-RULES');
  const service = fakeService(root);
  const read = await instructions.getInstructionFile(service, { schema_version: 1, session_id: 'sess_a', file: 'agentj' });
  assert.deepEqual([read.ok, read.schema_version, read.text, read.name, read.session_id], [true, 1, 'SECRET-RULES', 'agentj.md', 'sess_a']);
  const saved = await instructions.writeInstructionFile(service, {
    schema_version: 1, session_id: 'sess_a', file: 'agentj', text: 'NEW-SECRET', fingerprint: read.fingerprint,
  });
  assert.deepEqual([saved.ok, saved.created, saved.size_bytes], [true, false, 10]);
  const stale = await instructions.writeInstructionFile(service, {
    schema_version: 1, session_id: 'sess_a', file: 'agentj', text: 'LOST-SECRET', fingerprint: read.fingerprint,
  });
  assert.deepEqual([stale.ok, stale.reason, stale.error_code, stale.retryable], [false, 'file_changed', 'CMP-CHATWS-0004', true]);
  const missingFile = await instructions.getInstructionFile(service, { schema_version: 1, session_id: 'sess_a', file: 'bootstrap_user' });
  assert.deepEqual([missingFile.reason, missingFile.error_code], ['file_missing', 'CMP-CHATWS-0002']);
  const noFolder = await instructions.getInstructionFile({ ...fakeService(null), _authority: () => ({ ok: true, authority: { root_path: null } }) },
    { schema_version: 1, session_id: 'sess_a', file: 'agentj' });
  assert.equal(noFolder.reason, 'no_workspace');
  const unknown = await instructions.getInstructionFile(fakeService(root, { known: false }), { schema_version: 1, session_id: 'sess_a', file: 'agentj' });
  assert.equal(unknown.reason, 'not_found');
  const logged = JSON.stringify(service.logs);
  assert.equal(/SECRET/u.test(logged), false, 'no file text in a log');
  assert.equal(logged.includes(path.basename(root)), false, 'no path in a log');
  assert.deepEqual(service.logs, [['INFO', 'chat_workspace.instruction_file_written', { created: false }]]);
});

// ---- AGENTS.md: the read-only fallback Jenny reads when the folder has no agentj.md ----

test('AGENTS.md is read by its word under the same 8192-byte cap, and is never written', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-instruction-files-');
  await put(root, 'AGENTS.md', 'Run the tests.\r\nBe brief.\r\n');
  const read = await readInstructionFile(root, 'agents_md');
  assert.deepEqual({ ...read, modified_at: null }, {
    ok: true, file: 'agents_md', name: 'AGENTS.md', text: 'Run the tests.\nBe brief.\n', truncated: false,
    size_bytes: 27, max_bytes: MAX_AGENTJ_BYTES, modified_at: null,
    fingerprint: createHash('sha256').update('Run the tests.\r\nBe brief.\r\n').digest('hex'),
  });
  await put(root, 'AGENTS.md', 'a'.repeat(MAX_AGENTJ_BYTES + 10));
  const over = await readInstructionFile(root, 'agents_md');
  assert.deepEqual([over.truncated, over.text.length, over.fingerprint], [true, MAX_AGENTJ_BYTES, null]);
  assert.deepEqual(await writeInstructionFile(root, 'agents_md', { text: 'x', fingerprint: null }), { ok: false, reason: 'file_refused' });
  assert.equal((await fs.stat(path.join(root, 'AGENTS.md'))).size, MAX_AGENTJ_BYTES + 10, 'the file is untouched');
  const bare = createTrackedTempDir('jenny-instruction-files-');
  assert.deepEqual(await readInstructionFile(bare, 'agents_md'), { ok: false, reason: 'file_missing' });
  assert.deepEqual(await writeInstructionFile(bare, 'agents_md', { text: 'x', fingerprint: null }), { ok: false, reason: 'file_refused' });
  assert.deepEqual(await fs.readdir(bare), [], 'a refused write creates nothing');
});

test('an AGENTS.md that is a junction, a symlink or a folder is refused like agentj.md', async (t) => {
  t.after(cleanupTrackedResources);
  const base = createTrackedTempDir('jenny-instruction-files-');
  const outside = path.join(base, 'outside');
  await put(outside, 'AGENTS.md', 'outside instructions');
  const junctioned = path.join(base, 'junctioned');
  await fs.mkdir(junctioned);
  linkDirectory(outside, path.join(junctioned, 'AGENTS.md'));
  assert.deepEqual(await readInstructionFile(junctioned, 'agents_md'), { ok: false, reason: 'file_refused' });
  const folder = path.join(base, 'folder');
  await fs.mkdir(path.join(folder, 'AGENTS.md'), { recursive: true });
  assert.deepEqual(await readInstructionFile(folder, 'agents_md'), { ok: false, reason: 'file_refused' });
  if (!fileSymlinkSkip()) {
    const linked = path.join(base, 'linked');
    await fs.mkdir(linked);
    await fs.symlink(path.join(outside, 'AGENTS.md'), path.join(linked, 'AGENTS.md'), 'file');
    assert.deepEqual(await readInstructionFile(linked, 'agents_md'), { ok: false, reason: 'file_refused' });
  }
});
