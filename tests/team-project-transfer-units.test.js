'use strict';

// new-test-file: the transfer modules against a fake host (row 123 slice 3-9 fix list), no team host: the download's
// manifest bounds and path rules, links on the way, a hash mismatch and a cancel with no partial file left, the
// folder check, the upload plan's caps and stopping walk, the first failure kept, the busy slot claimed before the
// dialog, the abort reaching a part in flight, the progress throttle and checked reason words.
// tests/team-project-transfer.test.js runs the same modules against the real host's part routes.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createProjectTransfers } = require('../services/team/project-transfer');
const { LIMITS, progressPusher } = require('../services/team/transfer-common');
const { MAX_MANIFEST_PAGES, folderRefusal, runDownload } = require('../services/team/transfer-download');
const { planUpload, runUpload, walkFolder } = require('../services/team/transfer-upload');

const MIB = 1024 * 1024;
const P = 'project_aaaaaaaaaaaa';
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const turn = () => new Promise((resolve) => setImmediate(resolve));

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync.native(dir);
}

function tree(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      out.push(entry.isSymbolicLink() ? `${next}@` : next);
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(path.join(dir, entry.name), next);
    }
  };
  walk(root, '');
  return out.sort();
}

function junction(t, at) {
  const outside = tempDir(t, 'jenny-units-outside-');
  try { fs.symlinkSync(outside, at, 'junction'); return outside; } catch { return null; }
}

// A fake host: `pages` (manifest answers in order, or a function of params), `parts[index]` (the file bytes per entry
// index, or a function of { index, n, signal }), `commands` (other command answers).
function fakeHost({ pages = [], parts = {}, commands = {}, partSize = 4 * MIB } = {}) {
  const sent = [];
  let page = 0;
  const session = {
    async getPart(client, { index, n, signal }) {
      sent.push(['getPart', index, n]);
      const source = parts[index];
      if (typeof source === 'function') return source({ index, n, signal });
      return { ok: true, bytes: source.subarray(n * partSize, Math.min(source.length, (n + 1) * partSize)) };
    },
    async putPart(client, { index, n, bytes, signal }) {
      sent.push(['putPart', index, n]);
      const handler = commands.putPart;
      if (handler) return handler({ index, n, bytes, signal });
      return { ok: true, index, received: n * partSize + bytes.length };
    },
  };
  return {
    sent,
    manager: {
      borrow: () => ({ online: true, link: { client: { client_id: 'c' }, session }, ensureClient: async () => null }),
      command: async (operation, params) => {
        sent.push([operation, params]);
        if (operation === 'team.project.download.manifest') {
          const answer = typeof pages === 'function' ? pages(params) : pages[page++];
          return answer ?? { ok: false, error: { code: 'CMP-HOST-0005', reason: 'team_not_found' } };
        }
        const answer = commands[operation];
        return typeof answer === 'function' ? answer(params) : answer ?? { ok: true };
      },
    },
  };
}

const entryOf = (index, relative, bytes) => ({ index, path: relative, size: bytes.length, sha256: sha(bytes) });
const manifest = (entries, extra = {}) => ({ ok: true, manifest_id: 'manifest_1', part_size: 4 * MIB, total_files: entries.length,
  total_bytes: entries.reduce((sum, entry) => sum + entry.size, 0), skipped: 0, capped: false, entries, next_cursor: null, ...extra });
const deps = (manager, folder, extra = {}) => ({ manager, projectId: P, folder, signal: new AbortController().signal,
  progress: () => {}, waitReconnect: async () => {}, stopped: () => false, ...extra });
const reasonOf = async (promise) => { try { await promise; return 'resolved'; } catch (error) { return error.reason ?? error.message; } };

test('download: unsafe names and fold collisions are skipped and counted; nothing lands outside the folder', async (t) => {
  const folder = tempDir(t, 'jenny-units-dest-');
  const good = Buffer.from('good');
  const names = ['../escape.txt', '/abs.txt', 'C:/drive.txt', 'con.txt', 'trail.', 'a.txt:stream', 'Same.txt', 'same.txt',
    'ok.txt'];
  const parts = Object.fromEntries(names.map((name, index) => [index, good]));
  const host = fakeHost({ pages: [manifest(names.map((name, index) => entryOf(index, name, good)))], parts });
  const parent = path.dirname(folder);
  const done = await runDownload(deps(host.manager, folder));
  assert.deepEqual([done.files, done.skipped], [2, 7], JSON.stringify(done));
  assert.deepEqual(tree(folder), ['Same.txt', 'ok.txt']);
  // The escaping names, looked for where each would land (the temp parent is shared with other test files).
  for (const landed of [path.join(parent, 'escape.txt'), path.resolve('/abs.txt'), 'C:/drive.txt']) {
    assert.equal(fs.existsSync(landed), false, `nothing written at ${landed}`);
  }
});

test('download: a junction as the picked folder or as a parent made mid-download refuses; nothing goes through it', async (t) => {
  const base = tempDir(t, 'jenny-units-base-');
  const picked = path.join(base, 'picked');
  const outside = junction(t, picked);
  if (!outside) { t.skip('this platform made no junction or link'); return; }
  assert.equal(await folderRefusal(picked), 'team_download_folder_invalid');
  // A folder that is real, then a parent swapped for a link before the file under it is written.
  const folder = tempDir(t, 'jenny-units-dest-');
  const bytes = Buffer.from('x');
  let swapped = null;
  const host = fakeHost({ pages: [manifest([entryOf(0, 'a.txt', bytes), entryOf(1, 'sub/b.txt', bytes)])], parts: {
    0: () => { swapped = junction(t, path.join(folder, 'sub')); return { ok: true, bytes }; },
    1: bytes } });
  assert.equal(await reasonOf(runDownload(deps(host.manager, folder))), 'team_download_write_failed');
  assert.ok(swapped);
  assert.deepEqual(fs.readdirSync(swapped), [], 'nothing written through the link');
  assert.deepEqual(tree(folder), ['a.txt', 'sub@']);
});

test('download: a hash mismatch of the same length leaves no partial file and nothing under the final name', async (t) => {
  const folder = tempDir(t, 'jenny-units-dest-');
  const listed = Buffer.from('the real bytes');
  const served = Buffer.from('the fake bytes');
  assert.equal(listed.length, served.length);
  const host = fakeHost({ pages: [manifest([entryOf(0, 'dir/file.txt', listed)])], parts: { 0: served } });
  assert.equal(await reasonOf(runDownload(deps(host.manager, folder))), 'team_download_changed');
  assert.deepEqual(tree(folder), ['dir'], 'no partial and no final file');
});

test('download: a cancel mid-file ends the part in flight and leaves no partial file', async (t) => {
  const folder = tempDir(t, 'jenny-units-dest-');
  const bytes = crypto.randomBytes(5 * MIB);
  const controller = new AbortController();
  let waiting = false;
  const host = fakeHost({ pages: [manifest([entryOf(0, 'big.bin', bytes)])], parts: { 0: ({ n, signal }) => {
    if (n === 0) return { ok: true, bytes: bytes.subarray(0, 4 * MIB) };
    waiting = true;
    // As the http client does: the abort ends the request at once.
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  } } });
  const running = reasonOf(runDownload(deps(host.manager, folder, { signal: controller.signal })));
  while (!waiting) await turn();
  assert.equal(fs.readdirSync(folder).filter((name) => name.endsWith('.partial')).length, 1, 'a partial while it runs');
  controller.abort();
  assert.equal(await running, 'aborted');
  assert.deepEqual(tree(folder), []);
});

test('download: the manifest must advance within its own bounds (fix 4)', async (t) => {
  const folder = tempDir(t, 'jenny-units-dest-');
  const one = Buffer.from('1');
  const entries = (from, count) => Array.from({ length: count }, (_, i) => entryOf(from + i, `f${from + i}.txt`, one));
  const cases = {
    'a repeating cursor': (params) => manifest(entries(0, 1), { total_files: 5, next_cursor: 1 }),
    'a first cursor of 0': () => manifest([], { total_files: 5, next_cursor: 0 }),
    'more entries than the total': () => manifest(entries(0, 3), { total_files: 2 }),
    'a total that changes between pages': (params) => manifest(entries(params.cursor ?? 0, 1),
      { total_files: params.cursor ? 9 : 5, next_cursor: params.cursor ? null : 1 }),
    'another manifest id on a later page': (params) => manifest(entries(params.cursor ?? 0, 1),
      { total_files: 5, manifest_id: params.cursor ? 'manifest_2' : 'manifest_1', next_cursor: params.cursor ? null : 1 }),
    'too many pages': (params) => manifest([], { total_files: 10_000, next_cursor: (params.cursor ?? 0) + 1 }),
  };
  for (const [label, pages] of Object.entries(cases)) {
    const host = fakeHost({ pages });
    assert.equal(await reasonOf(runDownload(deps(host.manager, folder))), 'team_answer_invalid', label);
    assert.ok(host.sent.filter(([op]) => op === 'team.project.download.manifest').length <= MAX_MANIFEST_PAGES, label);
  }
  assert.deepEqual(tree(folder), []);
});

test('download folder: a real empty directory at its own real path, read one entry at a time (fix 7)', async (t) => {
  const folder = tempDir(t, 'jenny-units-dest-');
  assert.equal(await folderRefusal(folder), null);
  fs.writeFileSync(path.join(folder, 'one'), '');
  assert.equal(await folderRefusal(folder), 'team_download_folder_not_empty');
  assert.equal(await folderRefusal(path.join(folder, 'one')), 'team_download_folder_invalid');
  assert.equal(await folderRefusal(path.join(folder, 'missing')), 'team_download_folder_invalid');
  // Picked, then swapped for a file before the first write: refused, nothing written.
  const swap = tempDir(t, 'jenny-units-swap-');
  const target = path.join(swap, 'dest');
  fs.mkdirSync(target);
  const host = fakeHost({ pages: [manifest([entryOf(0, 'a.txt', Buffer.from('a'))])], parts: { 0: Buffer.from('a') } });
  const runner = deps(host.manager, target, { progress: (fields) => {
    if (fields.state === 'running' && fs.existsSync(target) && fs.statSync(target).isDirectory()) {
      fs.rmSync(target, { recursive: true });
      fs.writeFileSync(target, 'not a folder');
    }
  } });
  assert.equal(await reasonOf(runDownload(runner)), 'team_download_folder_invalid');
});

test('reason words from the host are checked before they reach a push or a log (fix 3)', async (t) => {
  const folder = tempDir(t, 'jenny-units-dest-');
  const odd = 'a long host reason with spaces <marker> '.repeat(4);
  const refuse = { ok: false, error: { code: 'CMP-HOST-0003', reason: odd } };
  assert.equal(await reasonOf(runDownload(deps(fakeHost({ pages: [refuse] }).manager, folder))), 'team_unavailable');
  const bytes = Buffer.from('x');
  const partRefused = fakeHost({ pages: [manifest([entryOf(0, 'a.txt', bytes)])], parts: { 0: () => refuse } });
  assert.equal(await reasonOf(runDownload(deps(partRefused.manager, folder))), 'team_unavailable');
  const source = tempDir(t, 'jenny-units-src-');
  fs.writeFileSync(path.join(source, 'a.txt'), 'a');
  const plan = await planUpload(source);
  const begin = fakeHost({ commands: { 'team.project.upload.begin': refuse } });
  assert.equal(await reasonOf(runUpload({ manager: begin.manager, projectId: P, plan, signal: new AbortController().signal,
    progress: () => {}, waitReconnect: async () => {}, stopped: () => false })), 'team_unavailable');
});

test('upload plan: exactly 2,000 files and exactly 64 MiB are accepted; the walk stops at the first file past the cap', async () => {
  let calls = 0;
  const walkOf = (count, size) => async (root, { onFile }) => {
    for (let i = 0; i < count; i += 1) {
      calls += 1;
      if (onFile(`f${i}.bin`, path.join(root, `f${i}.bin`), size) === false) break;
    }
    return { links: 0, unreadable: 0, truncated: false };
  };
  const root = path.resolve('picked');
  assert.equal((await planUpload(root, { walk: walkOf(LIMITS.beginFiles, 1) })).ok, true, 'exactly 2,000 files');
  assert.equal((await planUpload(root, { walk: walkOf(1, LIMITS.maxFileBytes) })).ok, true, 'exactly 64 MiB');
  assert.equal((await planUpload(root, { walk: walkOf(1, LIMITS.maxFileBytes + 1) })).reason, 'team_upload_size_limit');
  calls = 0;
  assert.equal((await planUpload(root, { walk: walkOf(10_000, 1) })).reason, 'team_upload_file_limit');
  assert.equal(calls, LIMITS.beginFiles + 1, 'nothing walked past the first file over the cap');
});

// Owner, 2026-12-08: a sensitive name inside the picked folder is left out and named, no longer a refusal of the whole upload.
test('E69: the upload plan leaves out a sensitive folder or file and names it; only a picked sensitive folder is refused', async (t) => {
  const source = tempDir(t, 'jenny-units-src-');
  fs.mkdirSync(path.join(source, 'src', '.Git', 'objects'), { recursive: true });
  for (const name of ['a.txt', '.gitignore', 'src/.Git/config', 'src/.Git/objects/x', 'src/.env', 'src/b.txt']) fs.writeFileSync(path.join(source, ...name.split('/')), name);
  const kept = await planUpload(source);
  assert.deepEqual(kept.ok && kept.files.map((file) => file.path), ['.gitignore', 'a.txt', 'src/b.txt'], 'the rest travels, other dot names too');
  assert.deepEqual(kept.leftOut, ['.Git', '.env']);
  const entered = [];
  await walkFolder(source, { onFile: (relative) => { entered.push(relative.split(path.sep).join('/')); return true; }, skipDir: (name) => name === '.Git' });
  assert.deepEqual(entered.filter((p) => p.includes('.Git')), [], 'a skipped folder is never entered');
  const picked = path.join(tempDir(t, 'jenny-units-src-'), '.vscode');
  fs.mkdirSync(picked);
  fs.writeFileSync(path.join(picked, 'tasks.json'), '{}');
  assert.deepEqual(await planUpload(picked), { ok: false, reason: 'team_project_path_invalid', name: '.vscode' });
  // A large .git is never counted against the file cap, and a folder holding nothing else has no files to upload.
  const walk = async (root, { onFile }) => {
    for (let i = 0; i < 10_000; i += 1) onFile(path.join('.jenny', `f${i}`), path.join(root, '.jenny', `f${i}`), 1);
    return { links: 0, unreadable: 0, truncated: false };
  };
  assert.deepEqual(await planUpload(path.resolve('picked'), { walk }), { ok: false, reason: 'team_upload_empty' });
});

test('E69: a download never writes a sensitive entry a hand-made manifest lists; it is skipped and counted', async (t) => {
  const folder = tempDir(t, 'jenny-units-dest-');
  const bytes = Buffer.from('x');
  const names = ['.git/config', '.GIT/HEAD', 'sub/.Env', '.jenny/notes.json', 'a/.github/workflows/ci.yml', '.gitignore', 'ok.txt'];
  const parts = Object.fromEntries(names.map((name, index) => [index, bytes]));
  const host = fakeHost({ pages: [manifest(names.map((name, index) => entryOf(index, name, bytes)))], parts });
  const done = await runDownload(deps(host.manager, folder));
  assert.deepEqual([done.files, done.skipped], [2, 5], JSON.stringify(done));
  assert.deepEqual(tree(folder), ['.gitignore', 'ok.txt']);
  assert.deepEqual(host.sent.filter((call) => call[0] === 'getPart').map((call) => call[1]).sort(), [5, 6], 'no part read for a skipped entry');
});

test('walkFolder: links counted, never entered; onFile answering false stops it at once', async (t) => {
  const root = tempDir(t, 'jenny-units-walk-');
  fs.mkdirSync(path.join(root, 'sub'));
  for (const name of ['a.txt', 'b.txt', 'sub/c.txt']) fs.writeFileSync(path.join(root, name), name);
  const linked = junction(t, path.join(root, 'link')) !== null;
  const seen = [];
  const totals = await walkFolder(root, { onFile: (relative) => { seen.push(relative.split(path.sep).join('/')); } });
  assert.deepEqual(seen.sort(), ['a.txt', 'b.txt', 'sub/c.txt']);
  await t.test('the link is counted', (st) => {
    if (!linked) { st.skip('no junction or link could be made on this platform'); return; }
    assert.equal(totals.links, 1);
  });
  const stopped = [];
  await walkFolder(root, { onFile: (relative) => { stopped.push(relative); return false; } });
  assert.equal(stopped.length, 1);
});

test('upload: the first failure is kept and stops the other file before its next part; the folder is unchanged (fix 10)', async (t) => {
  const source = tempDir(t, 'jenny-units-src-');
  fs.writeFileSync(path.join(source, 'a.bin'), crypto.randomBytes(9 * MIB));
  fs.writeFileSync(path.join(source, 'b.bin'), crypto.randomBytes(9 * MIB));
  const before = tree(source).map((name) => [name, fs.statSync(path.join(source, name)).mtimeMs, sha(fs.readFileSync(path.join(source, name)))]);
  const plan = await planUpload(source);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const host = fakeHost({ commands: {
    'team.project.upload.begin': { ok: true, upload_id: 'upload_1', part_size: 4 * MIB },
    putPart: async ({ index, n, bytes }) => {
      if (index === 0 && n === 0) return { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_upload_hash_mismatch' } };
      if (index === 1 && n === 0) { await held; throw new Error('link lost'); } // a later lost link
      return { ok: true, index, received: n * 4 * MIB + bytes.length };
    } } });
  const running = reasonOf(runUpload({ manager: host.manager, projectId: P, plan, signal: new AbortController().signal,
    progress: () => {}, waitReconnect: async () => {}, stopped: () => false }));
  // The other file's part is in flight when the hard failure lands; the lost link comes after it.
  while (!['0', '1'].every((want) => host.sent.some(([op, index]) => op === 'putPart' && String(index) === want))) await turn();
  for (let i = 0; i < 20; i += 1) await turn();
  release();
  assert.equal(await running, 'team_upload_hash_mismatch', 'the hard failure, not a resume wait');
  assert.equal(host.sent.filter(([op, index]) => op === 'putPart' && index === 1).length, 1, 'no further part of the other file');
  assert.deepEqual(tree(source).map((name) => [name, fs.statSync(path.join(source, name)).mtimeMs, sha(fs.readFileSync(path.join(source, name)))]),
    before, 'the member\'s folder is unchanged after a failed upload');
});

function transfers(t, host, { picks = [], ...options } = {}) {
  const pushes = [];
  let dialogs = 0;
  const one = createProjectTransfers({ manager: host.manager, teamId: 'team_a', online: () => true,
    push: (payload) => pushes.push(payload), pickFolder: async () => { dialogs += 1; await turn(); return picks.shift() ?? null; },
    ...options });
  t.after(() => one.stop());
  return { one, pushes, dialogs: () => dialogs };
}

test('two quick calls open one dialog: the slot is claimed first; a second download is busy (fix 17)', async (t) => {
  const folder = tempDir(t, 'jenny-units-dest-');
  const host = fakeHost({ pages: [manifest([])] });
  const { one, dialogs } = transfers(t, host, { picks: [folder] });
  const [first, second] = await Promise.all([one.call('downloadProject', { project_id: P }),
    one.call('downloadProject', { project_id: P })]);
  assert.deepEqual(second, { ok: false, error: { code: 'invalid_request', reason: 'team_transfer_busy' } });
  assert.deepEqual(first, { ok: true, started: true });
  assert.equal(dialogs(), 1);
  await one.settled();
  // The slot is free again once the download ended; a cancelled dialog frees it too.
  assert.deepEqual(await one.call('downloadProject', { project_id: P }), { ok: true, started: false });
  assert.equal(one.resources().transfers, 0);
});

test('cancel ends the part in flight at once, not after its timeout (fix 18)', async (t) => {
  const folder = tempDir(t, 'jenny-units-dest-');
  const bytes = Buffer.from('slow');
  let signalSeen = null;
  const host = fakeHost({ pages: [manifest([entryOf(0, 'a.txt', bytes)])], parts: { 0: ({ signal }) => {
    signalSeen = signal;
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  } } });
  const { one, pushes } = transfers(t, host, { picks: [folder] });
  assert.equal((await one.call('downloadProject', { project_id: P })).started, true);
  while (!signalSeen) await turn();
  const started = Date.now();
  assert.deepEqual(await one.call('downloadCancel', { project_id: P }), { ok: true });
  assert.ok(Date.now() - started < 1_000, 'within one part, not a 60 s timeout');
  assert.equal(signalSeen.aborted, true);
  assert.equal(pushes.at(-1).state, 'cancelled');
  assert.deepEqual(tree(folder), []);
});

test('progress pushes at most twice a second; every state change goes at once', () => {
  let now = 0;
  const pushes = [];
  const progress = progressPusher((payload) => pushes.push(payload), () => now, { direction: 'upload' });
  for (let i = 0; i < 10; i += 1) { progress({ state: 'running', bytes_done: i }); now += 100; }
  assert.equal(pushes.length, 2, 'two in one second');
  progress({ state: 'done' }, true);
  progress({ state: 'failed' }, true);
  assert.deepEqual(pushes.slice(-2).map((p) => p.state), ['done', 'failed']);
});

test('E69: the call refuses a sensitive folder with the host word and the name, so the UI can name it', async (t) => {
  const picked = path.join(tempDir(t, 'jenny-units-src-'), '.vscode');
  fs.mkdirSync(picked);
  fs.writeFileSync(path.join(picked, 'tasks.json'), '{}');
  const { one } = transfers(t, fakeHost(), { picks: [picked] });
  assert.deepEqual(await one.call('uploadFolder', { project_id: P }),
    { ok: false, error: { code: 'invalid_request', reason: 'team_project_path_invalid', name: '.vscode' } });
});

test('download: a file over the 64 MiB limit is an explicit per-file error; the others still land', async (t) => {
  const folder = tempDir(t, 'jenny-units-dest-');
  const small = Buffer.from('small');
  const big = { index: 0, path: 'big.bin', size: LIMITS.maxFileBytes + 1, sha256: sha(Buffer.from('x')) };
  const host = fakeHost({ pages: [manifest([big, entryOf(1, 'ok.txt', small)])], parts: { 1: small } });
  const done = await runDownload(deps(host.manager, folder));
  assert.deepEqual([done.files, done.skipped], [1, 0], JSON.stringify(done));
  assert.deepEqual(done.failed, [{ path: 'big.bin', reason: 'team_download_file_too_large' }]);
  assert.deepEqual(tree(folder), ['ok.txt']);
  assert.deepEqual(host.sent.filter((call) => call[0] === 'getPart').map((call) => call[1]), [1], 'no part read for it');
});

// Row 225: the import's plan and its split into uploads (services/team/transfer-import.js).
test('row 225: the import plan reads the folder both ways, with Git or the fixed list, and says why a choice cannot go', async (t) => {
  const { planImport, partsOf } = require('../services/team/transfer-import');
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-import-plan-')), 'site');
  t.after(() => fs.rmSync(path.dirname(root), { recursive: true, force: true }));
  for (const dir of ['src', 'node_modules/pkg', 'dist', '.git', 'logs']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  const write = (name, text) => fs.writeFileSync(path.join(root, ...name.split('/')), text);
  write('src/a.js', 'aa'); write('README.md', 'r'); write('node_modules/pkg/i.js', 'iii'); write('dist/out.js', 'oooo');
  write('logs/run.log', 'lllll'); write('.git/config', 'x'); write('.env', 'SECRET');
  const names = (choice) => choice.files.map((file) => file.path);

  // A name Git lists behind a folder that is now a link is not taken: the folder is only read where it really is.
  const outside = path.join(path.dirname(root), 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'not ours');
  fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
  assert.deepEqual(names((await planImport(root, { git: async () => ['linked/secret.txt', 'src/a.js'] })).on), ['src/a.js']);
  fs.rmSync(path.join(root, 'linked'), { recursive: false, force: true });

  // Git answers: the choice is Git's list (an ignored logs folder goes too), less the sensitive names and what is gone.
  const withGit = await planImport(root, { git: async () => ['src/a.js', 'README.md', '.env', 'gone.txt'] });
  assert.deepEqual([withGit.ok, withGit.folderName, withGit.git, withGit.leftOut], [true, 'site', true, ['.env', '.git']]);
  assert.deepEqual([names(withGit.on), withGit.on.count, withGit.on.bytes, withGit.on.reason], [['README.md', 'src/a.js'], 2, 3, null]);
  assert.deepEqual(names(withGit.off), ['README.md', 'dist/out.js', 'logs/run.log', 'node_modules/pkg/i.js', 'src/a.js']);
  assert.equal(withGit.off.bytes, 15);

  // Owner D2: with Git the dependency and build folders still go, even when no .gitignore names them (gate 2026-12-12).
  write('src/build.js', 'b');
  const gitNoIgnore = await planImport(root, { git: async () => ['src/a.js', 'node_modules/pkg/i.js', 'dist/out.js', 'src/build.js'] });
  assert.deepEqual(names(gitNoIgnore.on), ['src/a.js', 'src/build.js'], 'a file named like a folder on the list stays');
  assert.deepEqual(names(gitNoIgnore.off).includes('node_modules/pkg/i.js'), true, 'off still copies everything');
  fs.rmSync(path.join(root, 'src', 'build.js'));

  // No Git: dependency and build folders are left out by name; anything else stays.
  const noGit = await planImport(root, { git: async () => null });
  assert.deepEqual([noGit.git, names(noGit.on)], [false, ['README.md', 'logs/run.log', 'src/a.js']]);

  // A choice over the project's size says so and keeps the other.
  const small = await planImport(root, { git: async () => ['src/a.js'], caps: { files: 3, bytes: 1024 } });
  assert.deepEqual([small.on.reason, small.off.reason], [null, 'team_import_file_limit']);
  assert.equal((await planImport(root, { git: async () => null, caps: { files: 100, bytes: 4 } })).on.reason, 'team_import_size_limit');
  assert.equal((await planImport(root, { git: async () => [] })).on.reason, 'team_upload_empty');
  assert.deepEqual(await planImport(path.join(root, '.git')), { ok: false, reason: 'team_project_path_invalid', name: '.git' });

  // Row 273: the choice less some top folders: its counts, and the reason worked out again for what is left.
  const { chosen, partFacts } = require('../services/team/transfer-import');
  assert.deepEqual(partFacts(withGit.off).parts.map((p) => [p.name, p.files, p.bytes]), [['dist', 1, 4], ['logs', 1, 5], ['node_modules', 1, 3], ['src', 1, 2], ['', 1, 1]]);
  const less = chosen(small.off, ['node_modules', 'dist'], { files: 3, bytes: 1024 });
  assert.deepEqual([names(less), less.count, less.bytes, less.reason], [['README.md', 'logs/run.log', 'src/a.js'], 3, 8, null]);
  assert.equal(chosen(withGit.on, ['src', '']).reason, 'team_upload_empty');
  assert.deepEqual(names(chosen(withGit.on, ['SRC'])), ['README.md'], 'a folder renamed only in case is still left out');
  // A folder too big for the project does not cost the others their files, whichever is read first.
  const files = (dir, n) => Array.from({ length: n }, (_, i) => [`${dir}/${i}.txt`, `/x/${dir}/${i}.txt`, 1]);
  const walk = async (_root, { onFile }) => { for (const file of [...files('data', 12), ...files('src', 2)]) onFile(...file); return { truncated: false, links: 0, unreadable: 0 }; };
  const crowd = (await planImport(root, { git: async () => null, walk, caps: { files: 5, bytes: 1024 } })).on;
  assert.deepEqual([chosen(crowd, [], { files: 5, bytes: 1024 }).reason, chosen(crowd, ['data'], { files: 5, bytes: 1024 }).reason, names(chosen(crowd, ['data'])).length], ['team_import_file_limit', null, 2]);
  // Past 100 folders the rest is one line; the top files keep their tick, and so does what the other choice lists.
  const lots = (prefix, n) => Array.from({ length: n }, (_, i) => [`${prefix}${String(i).padStart(3, '0')}`, { count: 1, bytes: 1, reason: null }]);
  const kept = { parts: new Map([...lots('z', 60), ['', { count: 1, bytes: 1, reason: null }]]) };
  const all = partFacts({ parts: new Map([...kept.parts, ...lots('a', 90)]) }, kept);
  assert.deepEqual([all.parts.length, all.parts.at(-1).name, all.more.parts, all.parts.filter((p) => p.name.startsWith('z')).length], [101, '', 50, 60]);
  assert.equal(chosen({ ...withGit.on, truncated: true }, ['src']).reason, 'team_import_file_limit', 'a folder that was not read to its end never goes in part');
  assert.equal(chosen({ ...withGit.on, files: withGit.on.files.slice(1) }).reason, 'team_import_file_limit', 'nor a list that was cut short');
  const oneBig = { ...withGit.on, parts: new Map([['src', { count: 1, bytes: 2, reason: 'team_upload_size_limit' }], ['', { count: 1, bytes: 1, reason: null }]]) };
  assert.deepEqual([chosen(oneBig).reason, chosen(oneBig, ['src']).reason], ['team_upload_size_limit', null], 'unticking the folder with the file that cannot go frees the rest');

  // The split: 2,000 files, 512 MiB and the begin's body each end a part; order is kept.
  const many = Array.from({ length: 4500 }, (_unused, index) => ({ path: `f${index}`, size: 1 }));
  assert.deepEqual(partsOf(many).map((part) => [part.files.length, part.bytes]), [[2000, 2000], [2000, 2000], [500, 500]]);
  const big = [{ path: 'a', size: 300 * 1024 * 1024 }, { path: 'b', size: 300 * 1024 * 1024 }, { path: 'c', size: 1 }];
  assert.deepEqual(partsOf(big).map((part) => part.files.map((file) => file.path)), [['a'], ['b', 'c']]);
  const long = Array.from({ length: 1900 }, (_unused, index) => ({ path: `${'d'.repeat(500)}/${index}`, size: 0 }));
  assert.ok(partsOf(long).length >= 2 && partsOf(long).every((part) => part.files.reduce((sum, file) => sum + file.path.length + 110, 0) <= 900 * 1024));
  assert.deepEqual(partsOf([]), []);
});

// JB-376: the folder comes from anyone, and `core.fsmonitor` names a command that `git ls-files` would run.
test('listing a folder with Git never runs a command its own config names', async () => {
  const { gitKept } = require('../services/team/transfer-import');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-import-git-'));
  try {
    const git = (...args) => require('node:child_process').execFileSync('git', ['-C', root, ...args], { windowsHide: true, stdio: 'pipe' });
    git('init', '-q');
    fs.writeFileSync(path.join(root, 'a.txt'), 'a');
    git('add', 'a.txt');
    git('config', 'core.fsmonitor', `echo ran > "${path.join(root, '.git', 'ran').replace(/\\/g, '/')}"; false`);
    assert.deepEqual(await gitKept(root), ['a.txt']);
    assert.equal(fs.existsSync(path.join(root, '.git', 'ran')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

// Row 225 wave 4: a project that carries `.github` imports it; `.vscode` and the three fixed names stay out and are named.
test('planImport: a carried name is a folder like any other; the rest of the sensitive list is still left out', async (t) => {
  const { planImport } = require('../services/team/transfer-import');
  const { carriedKeys } = require('../server/team/path-segments');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-carry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const site = path.join(root, 'site');
  for (const [name, text] of [['.github/workflows/ci.yml', 'ci'], ['.vscode/settings.json', '{}'], ['.git/config', 'x'], ['.env', 's'], ['a.txt', 'a']]) {
    fs.mkdirSync(path.dirname(path.join(site, name)), { recursive: true });
    fs.writeFileSync(path.join(site, name), text);
  }
  const names = (choice) => choice.files.map((file) => file.path).sort();
  const plain = await planImport(site, { git: async () => null });
  assert.deepEqual(names(plain.off), ['a.txt']);
  assert.deepEqual([...plain.leftOut].sort(), ['.env', '.git', '.github', '.vscode']);
  const carrying = await planImport(site, { git: async () => null, carried: carriedKeys(['.github']) });
  assert.deepEqual(names(carrying.off), ['.github/workflows/ci.yml', 'a.txt']);
  assert.deepEqual(names(carrying.on), ['.github/workflows/ci.yml', 'a.txt']);
  assert.deepEqual([...carrying.leftOut].sort(), ['.env', '.git', '.vscode']);
  // Only the two carriable names can be carried, whatever a set holds.
  const forged = await planImport(site, { git: async () => null, carried: new Set(['.git', '.env', '.github']) });
  assert.deepEqual(names(forged.off), ['.github/workflows/ci.yml', 'a.txt']);
});

// Review: an import that stops after a part landed says so, so the folder is still remembered and Update sends the rest.
test('runImport: a stop after a part landed is marked on the error; a stop before any part is not', async () => {
  const { runImport } = require('../services/team/transfer-import');
  const { TransferEnd } = require('../services/team/transfer-common');
  const files = Array.from({ length: 2001 }, (_, index) => ({ path: `f${index}`, size: 1 }));
  const run = (failAt) => {
    let calls = 0;
    const merges = [];
    return runImport({ folderName: 'site', files, bytes: files.length, progress: () => {}, signal: new AbortController().signal,
      upload: async ({ plan }) => { merges.push(plan.merge); calls += 1; if (calls === failAt) throw new TransferEnd('team_not_connected'); },
    }).then(() => ({ merges }), (error) => ({ merges, error }));
  };
  const second = await run(2);
  assert.deepEqual([second.merges, second.error.landed, second.error.placed], [[false, true], true, { files: 2000, bytes: 2000 }]);
  assert.equal((await run(1)).error.landed, undefined);
  assert.deepEqual((await run(0)).merges, [false, true]);
});
