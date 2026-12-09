'use strict';

/* chatWorkspace.getFileRange (row 206, C29): the read behind "N unchanged
 * lines" on the Changes page. The closed request, membership in the scope's
 * changed-file list, real-path containment (traversal, a junction, a file
 * link), the file checks (regular, not binary, the size caps) and the stale
 * answer for a file that moved on. The changed-file list is a fake; the root is
 * a real temp directory, so every path check runs against the file system. */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const { CHATWS_ERROR_CODES } = require('../services/backend/error-codes');
const { ChatWorkspaceService } = require('../services/chat-workspace-service');
const { validateFileRangeRequest, MAX_RANGE_FILE_BYTES, MAX_RANGE_LINES } = require('../services/chat-workspace-contract');
const lines = require('../services/workspace-file-lines');
const { resolveContained } = require('../services/workspace-git-change-summary');
const { SESSION, authorityOf, fakeStore, fakeViewStore, makeClock } = require('./helpers/chat-workspace-fixtures');
const { cleanupTrackedResources, createTrackedTempDir } = require('./helpers/resource-cleanup');
const { fileSymlinkSkip, linkDirectory } = require('./helpers/platform-skips');

const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const ZERO = '0'.repeat(64);

function listing(scope, paths) {
  return {
    state: 'available', reason: null, sampled_at: '2026-12-04T12:00:00.000Z',
    data: { scope, files: paths.map((p) => ({ path: p, orig_path: null, change: 'modified', binary: false, additions: 1, deletions: 0 })) },
  };
}

// A service over a real root whose two changed-file lists the test names.
function make(root, { working = [], branch = [], branchResult = null, authority = {} } = {}) {
  const logs = [];
  const calls = { working: 0, branch: 0 };
  const service = new ChatWorkspaceService({
    viewStore: fakeViewStore(),
    getStore: () => fakeStore(),
    captureAuthority: () => authorityOf({ root_path: root, ...authority }),
    resolveGitService: () => ({ marker: 'git' }),
    changeSummary: { async listChanges() { calls.working += 1; return listing('working_tree', working); } },
    branchCompare: { async listBranchChanges() { calls.branch += 1; return branchResult || listing('branch', branch); } },
    log: (level, event, details) => logs.push([level, event, details]),
    now: makeClock().now,
    notifierOptions: { intervalMs: 0 },
  });
  return { service, logs, calls };
}

async function put(root, name, content) {
  const full = path.join(root, ...name.split('/'));
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content);
  return sha(Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'));
}

const req = (extra = {}) => ({
  schema_version: 1, session_id: SESSION, path: 'a.txt', scope: 'working_tree', start_line: 1, line_count: 10, fingerprint: ZERO, ...extra,
});

test('the request is closed: every key is required, the scope and the caps are checked, and nothing else is accepted', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-file-range-');
  const { service, calls } = make(root, { working: ['a.txt'] });
  const bad = [
    null, [], {}, req({ extra: 1 }), req({ root: root }), req({ ref: 'HEAD' }), req({ schema_version: 2 }),
    req({ session_id: '../x' }), req({ path: '' }), req({ path: 'a\0b' }), req({ path: 'x'.repeat(2000) }),
    req({ scope: 'everything' }), req({ scope: 'this_chat' }), req({ scope: undefined }),
    req({ start_line: 0 }), req({ start_line: 1.5 }), req({ start_line: '1' }), req({ start_line: MAX_RANGE_FILE_BYTES + 1 }),
    req({ line_count: 0 }), req({ line_count: MAX_RANGE_LINES + 1 }), req({ line_count: Infinity }),
    req({ fingerprint: '' }), req({ fingerprint: 'ABC' }), req({ fingerprint: ZERO.toUpperCase().replace(/0/gu, 'A') }), req({ fingerprint: null }),
  ];
  for (const key of ['schema_version', 'session_id', 'path', 'scope', 'start_line', 'line_count', 'fingerprint']) {
    const missing = req();
    delete missing[key];
    bad.push(missing);
  }
  for (const payload of bad) {
    assert.deepEqual(await service.getFileRange(payload), {
      schema_version: 1, ok: false, error_code: CHATWS_ERROR_CODES.INVALID_REQUEST, reason: 'invalid_request', retryable: false, current_revision: null,
    }, JSON.stringify(payload));
  }
  assert.deepEqual(calls, { working: 0, branch: 0 }, 'a refused request reads nothing');
  assert.equal(MAX_RANGE_LINES, lines.MAX_RANGE_LINES, 'the validator and the reader hold one cap');
  assert.deepEqual(validateFileRangeRequest(req({ line_count: 400 })).value, {
    session_id: SESSION, path: 'a.txt', scope: 'working_tree', start_line: 1, line_count: 400, fingerprint: ZERO, after_hash: null, hash_kind: null,
  });
  // A file at the size cap can hold one line per byte, so a gap near its end must still be askable.
  assert.equal(validateFileRangeRequest(req({ start_line: MAX_RANGE_FILE_BYTES })).ok, true);
  assert.equal(lines.MAX_FILE_BYTES, MAX_RANGE_FILE_BYTES, 'the validator and the reader hold one size cap');
});

// Row 206 C39 (D20 A): This chat's form, the chat's own after-hash in place of the fingerprint.
const byHash = (extra = {}) => {
  const request = req({ after_hash: `sha256:${ZERO}`, hash_kind: 'diff_input_text', ...extra });
  delete request.fingerprint;
  return request;
};

test('C39: the chat’s after-hash stands in for the fingerprint: the version it wrote opens, any other answers file_changed', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-file-range-');
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const raw = Buffer.concat([bom, Buffer.from('one\r\ntwo\r\nthree\r\n', 'utf8')]);
  const rawSha = await put(root, 'a.txt', raw);
  await put(root, 'latin.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  await put(root, 'unlisted.txt', 'one\ntwo\nthree\n');
  const written = `sha256:${sha(Buffer.from('one\ntwo\nthree\n', 'utf8'))}`; // the sidecar's hash: no mark, LF ends
  const { service, logs } = make(root, { working: ['a.txt', 'latin.txt'] });

  const opened = await service.getFileRange(byHash({ after_hash: written, line_count: 2 }));
  assert.deepEqual(opened, {
    schema_version: 1, ok: true, path: 'a.txt', scope: 'working_tree', start_line: 1, lines: ['one', 'two'], total_lines: 3, after_hash: written,
  }, 'line 1 starts after the byte order mark, and no fingerprint is echoed');
  const exact = await service.getFileRange(byHash({ after_hash: `sha256:${rawSha}`, hash_kind: 'raw_bytes', start_line: 3 }));
  assert.deepEqual([exact.ok, exact.lines], [true, ['three']]);
  const kept = `sha256:${sha(Buffer.from('\ufeffone\ntwo\nthree\n', 'utf8'))}`; // a tool that kept the mark in its text
  assert.equal((await service.getFileRange(byHash({ after_hash: kept }))).ok, true, 'the mark kept or dropped, both match');
  await put(root, 'lf.txt', Buffer.concat([bom, Buffer.from('one\ntwo\n', 'utf8')]));
  const { service: lfService } = make(root, { working: ['lf.txt'] });
  // Lines are numbered as the sidecar numbers the chat's version: lone CR, form feed and U+2028 end a line.
  const odd = 'a\rb\fc\u2028d\ne\n';
  await put(root, 'odd.txt', odd);
  const { service: oddService } = make(root, { working: ['odd.txt'] });
  const oddHash = `sha256:${sha(Buffer.from('a\nb\fc\u2028d\ne\n', 'utf8'))}`;
  const oddRead = await oddService.getFileRange(byHash({ path: 'odd.txt', after_hash: oddHash, start_line: 2, line_count: 4 }));
  assert.deepEqual([oddRead.lines, oddRead.total_lines], [['b', 'c', 'd', 'e'], 5]);
  for (const text of ['one\ntwo\n', '\ufeffone\ntwo\n']) {
    const hash = `sha256:${sha(Buffer.from(text, 'utf8'))}`;
    assert.equal((await lfService.getFileRange(byHash({ path: 'lf.txt', after_hash: hash }))).total_lines, 2, 'no CR: the bytes are hashed as they are');
  }

  assert.equal((await service.getFileRange(byHash())).reason, 'file_changed', 'another version of the file');
  assert.equal((await service.getFileRange(byHash({ hash_kind: 'raw_bytes', after_hash: written }))).reason, 'file_changed', 'the text hash is not the raw one');
  assert.equal((await service.getFileRange(byHash({ path: 'latin.txt', after_hash: `sha256:${sha(Buffer.from('café\n'))}` }))).reason, 'file_changed', 'bytes that are not UTF-8');
  assert.equal((await service.getFileRange(byHash({ path: 'unlisted.txt', after_hash: written }))).reason, 'path_not_changed', 'a matching hash does not admit a file outside the list');

  for (const bad of [byHash({ after_hash: written.toUpperCase() }), byHash({ after_hash: ZERO }), byHash({ hash_kind: 'sha1' }),
    byHash({ hash_kind: undefined }), { ...byHash(), fingerprint: ZERO }, byHash({ scope: 'this_chat' })]) {
    assert.equal((await service.getFileRange(bad)).reason, 'invalid_request', JSON.stringify(bad));
  }
  assert.deepEqual(validateFileRangeRequest(byHash({ after_hash: written })).value, {
    session_id: SESSION, path: 'a.txt', scope: 'working_tree', start_line: 1, line_count: 10, fingerprint: null, after_hash: written, hash_kind: 'diff_input_text',
  });
  assert.equal(logs.filter(([, event]) => event === 'chat_workspace.file_range_refused').length, 1, 'only the unlisted path is a logged refusal');
});

test('a changed file inside the root returns the asked lines; a range past the end returns what is there', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-file-range-');
  const text = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  const fingerprint = await put(root, 'src/a.txt', text);
  const crlf = await put(root, 'crlf.txt', 'one\r\ntwo\r\nthree');
  const { service, logs } = make(root, { working: ['src/a.txt', 'crlf.txt'] });
  const some = await service.getFileRange(req({ path: 'src/a.txt', start_line: 5, line_count: 3, fingerprint }));
  assert.deepEqual(some, {
    schema_version: 1, ok: true, path: 'src/a.txt', scope: 'working_tree', start_line: 5,
    lines: ['line 5', 'line 6', 'line 7'], total_lines: 30, fingerprint,
  });
  const tail = await service.getFileRange(req({ path: 'src/a.txt', start_line: 29, line_count: 400, fingerprint }));
  assert.deepEqual([tail.lines, tail.total_lines], [['line 29', 'line 30'], 30]);
  const past = await service.getFileRange(req({ path: 'src/a.txt', start_line: 31, line_count: 5, fingerprint }));
  assert.deepEqual([past.ok, past.lines], [true, []]);
  const windows = await service.getFileRange(req({ path: 'crlf.txt', start_line: 1, line_count: 5, fingerprint: crlf }));
  assert.deepEqual([windows.lines, windows.total_lines], [['one', 'two', 'three'], 3], 'a carriage return is not part of a line; no final newline still ends the last line');
  assert.deepEqual(logs, []);
});

test('a file that moved on since its diff answers the stale reason, never lines', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-file-range-');
  const fingerprint = await put(root, 'a.txt', 'one\ntwo\n');
  const { service } = make(root, { working: ['a.txt'] });
  assert.equal((await service.getFileRange(req({ fingerprint }))).ok, true);
  await put(root, 'a.txt', 'one\nTWO\n');
  const stale = await service.getFileRange(req({ fingerprint }));
  assert.deepEqual([stale.ok, stale.reason, stale.retryable, stale.error_code, Object.hasOwn(stale, 'lines')],
    [false, 'file_changed', true, CHATWS_ERROR_CODES.UNAVAILABLE, false]);
  await fs.rm(path.join(root, 'a.txt'));
  assert.equal((await service.getFileRange(req({ fingerprint }))).reason, 'file_unreadable', 'a deleted file has no lines to open');
});

test('only a path in the scope’s own changed-file list is read: traversal, an unlisted file and the other scope’s file are refused', async (t) => {
  t.after(cleanupTrackedResources);
  const base = createTrackedTempDir('jenny-file-range-');
  const root = path.join(base, 'root');
  const inWorking = await put(root, 'a.txt', 'a\n');
  const inBranch = await put(root, 'b.txt', 'b\n');
  const secret = await put(base, 'secret.txt', 'outside\n');
  const unlisted = await put(root, 'unlisted.txt', 'not changed\n');
  const { service, logs } = make(root, { working: ['a.txt'], branch: ['b.txt'] });
  const refused = async (extra, reason) => {
    const result = await service.getFileRange(req(extra));
    assert.deepEqual([result.ok, result.reason, result.error_code], [false, reason, CHATWS_ERROR_CODES.PATH_REFUSED], JSON.stringify(extra));
  };
  await refused({ path: '../secret.txt', fingerprint: secret }, 'path_not_changed');
  await refused({ path: path.join(base, 'secret.txt'), fingerprint: secret }, 'path_not_changed');
  await refused({ path: 'unlisted.txt', fingerprint: unlisted }, 'path_not_changed');
  await refused({ path: 'b.txt', fingerprint: inBranch }, 'path_not_changed');
  await refused({ path: 'a.txt', scope: 'branch', fingerprint: inWorking }, 'path_not_changed');
  assert.equal((await service.getFileRange(req({ path: 'b.txt', scope: 'branch', fingerprint: inBranch }))).ok, true);
  assert.equal((await service.getFileRange(req({ fingerprint: inWorking }))).ok, true);
  assert.equal(logs.length, 5);
  assert.equal(logs.every(([level, event]) => level === 'WARN' && event === 'chat_workspace.file_range_refused'), true);
  assert.equal(/secret|unlisted|b\.txt/u.test(JSON.stringify(logs)), false, 'a refusal logs its reason, never the path');

  // A changed-file list that names a path outside the root (as a lying or confused source might) is still contained.
  const lying = make(root, { working: ['../secret.txt'] });
  const escaped = await lying.service.getFileRange(req({ path: '../secret.txt', fingerprint: secret }));
  assert.deepEqual([escaped.ok, escaped.reason], [false, 'path_outside_workspace']);

  const none = make(root, { branchResult: { state: 'not_applicable', reason: 'on_base_branch', sampled_at: null, data: null } });
  assert.equal((await none.service.getFileRange(req({ scope: 'branch', fingerprint: inWorking }))).reason, 'path_not_changed', 'no comparison, no member');
  const down = make(root, { branchResult: { state: 'unavailable', reason: 'git_failed', sampled_at: null, data: null } });
  assert.equal((await down.service.getFileRange(req({ scope: 'branch', fingerprint: inWorking }))).reason, 'unavailable');
});

test('a junction or a file link that leaves the root is refused before any read, and a link inside it is not followed', async (t) => {
  t.after(cleanupTrackedResources);
  const base = createTrackedTempDir('jenny-file-range-');
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  const secret = await put(outside, 'secret.txt', 'one\ntwo\n');
  const real = await put(root, 'real.txt', 'inside\n');
  linkDirectory(outside, path.join(root, 'jdir'));
  const listed = ['jdir/secret.txt', 'real.txt'];
  // File symlinks need Developer Mode or an elevated token on Windows; the junction always runs.
  const fileLinks = !fileSymlinkSkip();
  if (fileLinks) {
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(root, 'out-link.txt'), 'file');
    await fs.symlink(path.join(root, 'real.txt'), path.join(root, 'in-link.txt'), 'file');
    listed.push('out-link.txt', 'in-link.txt');
  }
  const { service } = make(root, { working: listed });
  const through = await service.getFileRange(req({ path: 'jdir/secret.txt', fingerprint: secret }));
  assert.deepEqual([through.ok, through.reason, through.error_code], [false, 'path_outside_workspace', CHATWS_ERROR_CODES.PATH_REFUSED]);
  if (fileLinks) {
    const out = await service.getFileRange(req({ path: 'out-link.txt', fingerprint: secret }));
    assert.deepEqual([out.ok, out.reason], [false, 'path_outside_workspace']);
    const inside = await service.getFileRange(req({ path: 'in-link.txt', fingerprint: real }));
    assert.deepEqual([inside.ok, inside.reason], [false, 'not_a_regular_file'], 'Git diffs the link, so the file behind it is not this file');
  }
  assert.equal((await service.getFileRange(req({ path: 'real.txt', fingerprint: real }))).ok, true);

  // The reader itself opens nothing for a path that failed containment or is a link.
  let opens = 0;
  const watchingFs = new Proxy(fs, { get(target, prop) { if (prop === 'open' || prop === 'readFile') opens += 1; return target[prop]; } });
  const escaped = await resolveContained(root, 'jdir/secret.txt');
  assert.equal((await lines.readLineRange(escaped, { startLine: 1, lineCount: 1, fingerprint: secret, fs: watchingFs })).reason, 'file_unreadable');
  if (fileLinks) {
    const link = await resolveContained(root, 'in-link.txt');
    assert.equal((await lines.readLineRange(link, { startLine: 1, lineCount: 1, fingerprint: real, fs: watchingFs })).reason, 'not_a_regular_file');
  }
  assert.equal(opens, 0);
});

test('a directory, a binary file, a file over the size cap and a range over the byte cap are refused or cut', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-file-range-');
  await fs.mkdir(path.join(root, 'dir'));
  const binary = await put(root, 'blob.bin', Buffer.from([1, 2, 0, 3]));
  const big = path.join(root, 'big.txt');
  await fs.writeFile(big, 'x\n');
  await fs.truncate(big, lines.MAX_FILE_BYTES + 1);
  const wide = await put(root, 'wide.txt', `${'a'.repeat(100 * 1024)}\n${'b'.repeat(100 * 1024)}\n${'c'.repeat(100 * 1024)}\n`);
  const huge = await put(root, 'huge-line.txt', `${'z'.repeat(lines.MAX_RANGE_BYTES)}\nshort\n`);
  const { service } = make(root, { working: ['dir', 'blob.bin', 'big.txt', 'wide.txt', 'huge-line.txt'] });
  const reason = async (extra) => {
    const result = await service.getFileRange(req(extra));
    return [result.ok, result.reason, result.error_code];
  };
  assert.deepEqual(await reason({ path: 'dir' }), [false, 'not_a_regular_file', CHATWS_ERROR_CODES.PATH_REFUSED]);
  assert.deepEqual(await reason({ path: 'blob.bin', fingerprint: binary }), [false, 'file_binary', CHATWS_ERROR_CODES.PATH_REFUSED]);
  assert.deepEqual(await reason({ path: 'big.txt' }), [false, 'file_too_large', CHATWS_ERROR_CODES.PATH_REFUSED]);
  assert.deepEqual(await reason({ path: 'huge-line.txt', fingerprint: huge }), [false, 'range_too_large', CHATWS_ERROR_CODES.PATH_REFUSED]);
  const second = await service.getFileRange(req({ path: 'huge-line.txt', start_line: 2, fingerprint: huge }));
  assert.deepEqual(second.lines, ['short']);
  const cut = await service.getFileRange(req({ path: 'wide.txt', line_count: 3, fingerprint: wide }));
  assert.deepEqual([cut.ok, cut.lines.length, cut.total_lines], [true, 2, 3], 'the lines that fit in one call; the page asks again for the rest');
});

test('an unknown chat and a chat with no folder answer their own reasons', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-file-range-');
  const fingerprint = await put(root, 'a.txt', 'a\n');
  const { service } = make(root, { working: ['a.txt'] });
  const unknown = await service.getFileRange(req({ session_id: 'sess_missing', fingerprint }));
  assert.deepEqual([unknown.reason, unknown.error_code], ['not_found', CHATWS_ERROR_CODES.NOT_FOUND]);
  const rootless = make(root, { working: ['a.txt'], authority: { root_path: null, root_id: null } });
  assert.equal((await rootless.service.getFileRange(req({ fingerprint }))).reason, 'no_workspace');
});

test('the line helpers: a final newline ends the last line, and hunk headers give the two sides’ line totals', () => {
  for (const [text, count] of [['', 0], ['a', 1], ['a\n', 1], ['a\n\n', 2], ['\n', 1], ['a\r\nb', 2]]) {
    assert.equal(lines.countLines(Buffer.from(text, 'utf8')), count, JSON.stringify(text));
  }
  assert.deepEqual(lines.hunkTotals('diff --git a/x b/x\n@@ -1,3 +1,4 @@\n a\n@@ -10 +11,0 @@\n-b\n@@ -20,0 +20 @@ fn()\n+c\n'), { oldLines: 4, newLines: 5 });
  assert.equal(lines.hunkTotals('diff --git a/x b/x\nsimilarity index 100%\n'), null);
});

test('an open handle must still be the file at the contained path: a swapped file is refused', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-file-range-');
  await put(root, 'a.txt', 'a\n');
  await put(root, 'b.txt', 'b\n');
  const a = await resolveContained(root, 'a.txt');
  const b = await resolveContained(root, 'b.txt');
  const handle = await fs.open(b.real, 'r');
  try {
    assert.equal(await lines.stillContained(handle, b, fs), true);
    assert.equal(await lines.stillContained(handle, a, fs), false, 'the handle holds another file than the path names');
  } finally {
    await handle.close();
  }
});

test('the reads are gated: many range calls at once all answer, with the same lines', async (t) => {
  t.after(cleanupTrackedResources);
  const root = createTrackedTempDir('jenny-file-range-');
  const text = Array.from({ length: 2000 }, (_, i) => `row ${i + 1}`).join('\n');
  const fingerprint = await put(root, 'many.txt', text);
  const resolved = await resolveContained(root, 'many.txt');
  const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => lines.readLineRange(resolved, {
    startLine: 1 + i * 250, lineCount: 2, fingerprint,
  })));
  answers.forEach((answer, i) => {
    assert.deepEqual(answer, { ok: true, start_line: 1 + i * 250, lines: [`row ${1 + i * 250}`, `row ${2 + i * 250}`], total_lines: 2000 });
  });
});
