'use strict';

// new-test-file: services/hf-gguf-download.js and its IPC handlers are a new surface (row 205 C4).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createHfGgufDownloadService } = require('../services/hf-gguf-download');
const { registerHfGgufIpcHandlers } = require('../services/main/hf-gguf-ipc-handlers');

const FOLDER = 'unsloth-Qwen4-35B-A3B-GGUF-UD-Q4_K_XL';
const REPO = 'unsloth/Qwen4-35B-A3B-GGUF';
const SHARD1 = 'Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf';
const SHARD2 = 'Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf';
// The digest of the bytes the stub downloader writes (n bytes of 0x01), so a placed file checks out on resume.
const SHA = (n) => crypto.createHash('sha256').update(Buffer.alloc(n, 1)).digest('hex');

function record({ sha2 = SHA(50) } = {}) {
  return {
    repo: REPO,
    versions: [
      { id: 'Q2_K', files: [{ path: 'Qwen4-35B-A3B-Q2_K.gguf', name: 'Qwen4-35B-A3B-Q2_K.gguf', bytes: 40, sha256: SHA(40) }] },
      {
        id: 'UD-Q4_K_XL',
        files: [
          { path: `UD-Q4_K_XL/${SHARD1}`, name: SHARD1, bytes: 100, sha256: SHA(100) },
          { path: `UD-Q4_K_XL/${SHARD2}`, name: SHARD2, bytes: 50, sha256: sha2 },
          { path: 'mmproj-F16.gguf', name: 'mmproj-F16.gguf', bytes: 10, sha256: SHA(10) },
        ],
      },
    ],
  };
}

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-hf-dl-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'models');
}

// Writes the rest of the file into the partial, as the real downloader would, and reports progress.
function writingDownload(calls, { mismatch = '', hangOn = '' } = {}) {
  return async (options) => {
    calls.push(options);
    const name = path.basename(options.partialPath).replace(/\.jenny-partial$/, '');
    let have = 0;
    try { have = fs.statSync(options.partialPath).size; } catch (_error) { /* new */ }
    if (name === hangOn) {
      fs.writeFileSync(options.partialPath, Buffer.alloc(Math.min(options.bytes, have + 7), 1));
      options.onProgress?.({ receivedBytes: have + 7, totalBytes: options.bytes });
      await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }));
      return { ok: false, reason: 'cancelled' };
    }
    options.beforeOpen?.();
    fs.appendFileSync(options.partialPath, Buffer.alloc(options.bytes - have, 1));
    options.onProgress?.({ receivedBytes: options.bytes, totalBytes: options.bytes });
    if (name === mismatch) {
      fs.unlinkSync(options.partialPath);
      return { ok: false, reason: 'sha256_mismatch' };
    }
    return { ok: true, partialPath: options.partialPath, resumed: have > 0 };
  };
}

function service(t, overrides = {}) {
  const modelsRoot = overrides.modelsRoot || fixture(t);
  const calls = { download: [], list: 0, save: [] };
  let kept = overrides.listing === undefined ? record() : overrides.listing;
  const lister = {
    listing: () => kept,
    list: async () => { calls.list += 1; kept = overrides.afterList || kept; return kept ? { ok: true } : { ok: false, reason: 'not_found' }; },
  };
  const svc = createHfGgufDownloadService({
    lister,
    getModelsRoot: () => modelsRoot,
    download: overrides.download || writingDownload(calls.download, overrides.downloadOptions),
    statfsImpl: overrides.statfsImpl || (async () => ({ bavail: 1e12, bsize: 1 })),
    isLocalOnly: overrides.isLocalOnly || (() => false),
    isSavedName: overrides.isSavedName || (() => false),
    isLibraryFull: overrides.isLibraryFull || (() => false),
    ...(overrides.isOllamaName ? { isOllamaName: overrides.isOllamaName, ollamaCheckMs: overrides.ollamaCheckMs } : {}),
    ...(overrides.fsImpl ? { fsImpl: overrides.fsImpl } : {}),
    ...(overrides.retryDelaysMs ? { retryDelaysMs: overrides.retryDelaysMs } : {}),
    ...(overrides.logger ? { logger: overrides.logger } : {}),
    saveModel: overrides.saveModel || (async (entry) => { calls.save.push(entry); return { ok: true, modelTag: entry.tag }; }),
  });
  // `staging` is where the files gather (the scan skips it); `dir` is the folder's name once all are verified.
  return { svc, calls, modelsRoot, dir: path.join(modelsRoot, FOLDER), staging: path.join(modelsRoot, `.jenny-hf-${FOLDER}`) };
}

test('Local only refuses before any request or listing', async (t) => {
  const { svc, calls } = service(t, { isLocalOnly: () => true, listing: null });
  assert.deepEqual(await svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' }), { ok: false, reason: 'local_only' });
  assert.equal(calls.list, 0);
  assert.equal(calls.download.length, 0);
  assert.equal((await svc.status()).state, 'idle');
});

test('an unknown repo or version is refused; a missing listing is fetched first', async (t) => {
  const { svc, calls } = service(t);
  assert.deepEqual(await svc.start({ repo: 'not a repo', versionId: 'Q2_K' }), { ok: false, reason: 'invalid_repo' });
  assert.deepEqual(await svc.start({ repo: REPO, versionId: '../x' }), { ok: false, reason: 'unknown_version' });
  assert.deepEqual(await svc.start({ repo: REPO, versionId: 'Q9_9' }), { ok: false, reason: 'unknown_version' });
  const fresh = service(t, { listing: null, afterList: record() });
  assert.equal((await fresh.svc.start({ repo: REPO, versionId: 'Q2_K' })).ok, true);
  await fresh.svc.whenIdle();
  assert.equal(fresh.calls.list, 1);
  const gone = service(t, { listing: null });
  assert.deepEqual(await gone.svc.start({ repo: REPO, versionId: 'Q2_K' }), { ok: false, reason: 'not_found' });
  assert.equal(calls.download.length, 0);
});

test('success downloads every file pinned to the listing, places it, and saves the model once', async (t) => {
  const { svc, calls, dir, staging, modelsRoot } = service(t);
  const started = await svc.start({
    repo: `https://hf.co/${REPO}`, versionId: 'UD-Q4_K_XL',
    url: 'https://evil.example/x.gguf', path: 'C:\\Windows\\x.gguf', sha256: 'f'.repeat(64), name: '../../x.gguf',
  });
  assert.deepEqual(started, { ok: true });
  await svc.whenIdle();
  assert.deepEqual(calls.download.map((call) => [call.url, path.relative(modelsRoot, call.partialPath), call.bytes, call.sha256]), [
    [`https://huggingface.co/${REPO}/resolve/main/UD-Q4_K_XL/${SHARD1}`, path.join(path.basename(staging), `${SHARD1}.jenny-partial`), 100, SHA(100)],
    [`https://huggingface.co/${REPO}/resolve/main/UD-Q4_K_XL/${SHARD2}`, path.join(path.basename(staging), `${SHARD2}.jenny-partial`), 50, SHA(50)],
    [`https://huggingface.co/${REPO}/resolve/main/mmproj-F16.gguf`, path.join(path.basename(staging), 'mmproj-F16.gguf.jenny-partial'), 10, SHA(10)],
  ]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf',
    'Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf', 'mmproj-F16.gguf'].sort());
  assert.equal(calls.save.length, 1);
  assert.equal(calls.save[0].modelPath, path.join(dir, SHARD1));
  assert.equal(calls.save[0].dir, dir);
  assert.equal(fs.existsSync(staging), false, 'the staging folder became the model folder');
  assert.equal(calls.save[0].tag, 'qwen4-35b-a3b-ud-q4_k_xl');
  assert.deepEqual(await svc.status(), {
    ok: true, state: 'done', repo: REPO, versionId: 'UD-Q4_K_XL', receivedBytes: 160, totalBytes: 160,
    reason: '', modelTag: 'qwen4-35b-a3b-ud-q4_k_xl',
  });
});

test('one job at a time; cancel reports cancelled and keeps the partial, and a second start resumes it', async (t) => {
  const { svc, calls, dir, staging } = service(t, { downloadOptions: { hangOn: SHARD2 } });
  assert.deepEqual(await svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' }), { ok: true });
  while (calls.download.length < 2) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await svc.start({ repo: REPO, versionId: 'Q2_K' }), { ok: false, reason: 'busy' });
  const running = await svc.status();
  assert.equal(running.state, 'running');
  assert.equal(running.totalBytes, 160);
  assert.equal(running.receivedBytes, 107);
  assert.deepEqual(svc.cancel(), { ok: true });
  await svc.whenIdle();
  assert.equal((await svc.status()).state, 'cancelled');
  assert.equal(fs.statSync(path.join(staging, `${SHARD2}.jenny-partial`)).size, 7, 'the partial is kept');
  assert.equal(fs.existsSync(dir), false, 'a half-downloaded model has no folder the Library scan would list');
  assert.deepEqual(svc.cancel(), { ok: true }, 'cancel with nothing running');

  const resumed = service(t, { modelsRoot: path.dirname(dir) });
  assert.deepEqual(await resumed.svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' }), { ok: true });
  const first = await resumed.svc.status();
  assert.equal(first.receivedBytes >= 107, true, 'bytes already on disk count from the start');
  await resumed.svc.whenIdle();
  // The finished first shard is not fetched again; the partial second shard continues.
  assert.deepEqual(resumed.calls.download.map((call) => path.basename(call.partialPath)), [`${SHARD2}.jenny-partial`, 'mmproj-F16.gguf.jenny-partial']);
  assert.equal(fs.statSync(path.join(dir, SHARD2)).size, 50);
  assert.equal((await resumed.svc.status()).state, 'done');
  assert.equal(resumed.calls.save.length, 1);
});

test('a checksum mismatch fails the job and the file is gone', async (t) => {
  const { svc, calls, staging: dir } = service(t, { downloadOptions: { mismatch: SHARD2 } });
  await svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' });
  await svc.whenIdle();
  const status = await svc.status();
  assert.equal(status.state, 'failed');
  assert.equal(status.reason, 'sha256_mismatch');
  assert.equal(fs.existsSync(path.join(dir, `${SHARD2}.jenny-partial`)), false);
  assert.equal(fs.existsSync(path.join(dir, SHARD2)), false);
  assert.equal(calls.save.length, 0);
});

// A downloader that fails `failures` times with `reason` on the named file (leaving 7 more bytes in its partial,
// as a stalled transfer does), then behaves like writingDownload.
function stallingDownload(calls, { reason, failures, on = SHARD1 }) {
  const inner = writingDownload(calls);
  let left = failures;
  return async (options) => {
    if (path.basename(options.partialPath) !== `${on}.jenny-partial` || left <= 0) return inner(options);
    left -= 1;
    calls.push(options);
    let have = 0;
    try { have = fs.statSync(options.partialPath).size; } catch (_error) { /* new */ }
    fs.writeFileSync(options.partialPath, Buffer.alloc(have + 7, 1));
    options.onProgress?.({ receivedBytes: have + 7, totalBytes: options.bytes });
    return { ok: false, reason };
  };
}

const FAST = [0, 0];
const attemptsOn = (calls, name) => calls.filter((call) => path.basename(call.partialPath) === `${name}.jenny-partial`).length;

test('a stalled file is retried and resumes from its kept partial, so the job finishes', async (t) => {
  const calls = { download: [] };
  const lines = [];
  const logger = (level, event, fields) => lines.push([level, event, fields]);
  const { svc, dir, calls: seen } = service(t, {
    download: stallingDownload(calls.download, { reason: 'download_inactivity', failures: 1 }), retryDelaysMs: FAST, logger,
  });
  assert.deepEqual(await svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' }), { ok: true });
  await svc.whenIdle();
  assert.equal((await svc.status()).state, 'done');
  assert.equal(attemptsOn(calls.download, SHARD1), 2, 'one stall, one retry');
  assert.equal(attemptsOn(calls.download, SHARD2), 1, 'the next file is not retried');
  assert.equal(fs.statSync(path.join(dir, SHARD1)).size, 100);
  assert.equal(seen.save.length, 1);
  assert.deepEqual(lines.filter(([, event]) => event === 'hf_gguf_download.retry').map(([, , fields]) => fields),
    [{ reason: 'download_inactivity', attempt: 1 }]);
});

test('a stalled file that never recovers fails after three attempts with the original reason', async (t) => {
  const calls = { download: [] };
  const { svc } = service(t, {
    download: stallingDownload(calls.download, { reason: 'response_timeout', failures: 9 }), retryDelaysMs: FAST,
  });
  await svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' });
  await svc.whenIdle();
  const status = await svc.status();
  assert.equal(status.state, 'failed');
  assert.equal(status.reason, 'response_timeout');
  assert.equal(attemptsOn(calls.download, SHARD1), 3);
  assert.equal(attemptsOn(calls.download, SHARD2), 0);
});

test('a dropped connection (download_failed) is retried too', async (t) => {
  const calls = { download: [] };
  const { svc } = service(t, {
    download: stallingDownload(calls.download, { reason: 'download_failed', failures: 2, on: SHARD2 }), retryDelaysMs: FAST,
  });
  await svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' });
  await svc.whenIdle();
  assert.equal((await svc.status()).state, 'done');
  assert.equal(attemptsOn(calls.download, SHARD2), 3);
});

test('a permanent refusal is never retried', async (t) => {
  for (const reason of ['hf_gated', 'not_found', 'sha256_mismatch', 'insufficient_space', 'size_mismatch', 'partial_rejected']) {
    const calls = { download: [] };
    const { svc } = service(t, { download: stallingDownload(calls.download, { reason, failures: 9 }), retryDelaysMs: FAST });
    await svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' });
    await svc.whenIdle();
    const status = await svc.status();
    assert.equal(status.state, 'failed', reason);
    assert.equal(status.reason, reason);
    assert.equal(attemptsOn(calls.download, SHARD1), 1, `${reason} is tried once`);
  }
});

test('a cancel is never retried and a cancel during the backoff wait ends the job at once', async (t) => {
  const calls = { download: [] };
  const cancelled = service(t, { download: stallingDownload(calls.download, { reason: 'cancelled', failures: 9 }), retryDelaysMs: FAST });
  await cancelled.svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' });
  await cancelled.svc.whenIdle();
  assert.equal((await cancelled.svc.status()).state, 'cancelled');
  assert.equal(attemptsOn(calls.download, SHARD1), 1);

  const waiting = { download: [] };
  const { svc, staging } = service(t, {
    download: stallingDownload(waiting.download, { reason: 'download_inactivity', failures: 9 }), retryDelaysMs: [600_000, 600_000],
  });
  await svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' });
  while (waiting.download.length < 1) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve)); // the job is now in its backoff wait
  assert.deepEqual(svc.cancel(), { ok: true });
  await svc.whenIdle();
  assert.equal((await svc.status()).state, 'cancelled');
  assert.equal(attemptsOn(waiting.download, SHARD1), 1, 'no attempt after the cancel');
  assert.equal(fs.statSync(path.join(staging, `${SHARD1}.jenny-partial`)).size, 7, 'the partial is kept');
});

test('not enough space is refused before the first byte with both figures, counting partial bytes', async (t) => {
  const modelsRoot = fixture(t);
  const dir = path.join(modelsRoot, `.jenny-hf-${FOLDER}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SHARD1}.jenny-partial`), Buffer.alloc(60));
  const { svc, calls } = service(t, { modelsRoot, statfsImpl: async () => ({ bavail: 1000, bsize: 1 }) });
  assert.deepEqual(await svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' }), { ok: false, reason: 'no_space', needBytes: 100, freeBytes: 1000 });
  assert.equal(calls.download.length, 0);
  const fresh = service(t, { statfsImpl: async () => ({ bavail: 1000, bsize: 1 }) });
  assert.equal((await fresh.svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' })).needBytes, 160);
  assert.equal(fs.existsSync(fresh.staging), false, 'a refusal leaves no empty folder behind');
});

test('a saved model with the target name, or a file with no published checksum, is refused', async (t) => {
  const taken = service(t, { isSavedName: (tag) => tag === 'qwen4-35b-a3b-ud-q4_k_xl' });
  assert.deepEqual(await taken.svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' }), { ok: false, reason: 'exists' });
  const unpinned = service(t, { listing: record({ sha2: '' }) });
  assert.deepEqual(await unpinned.svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' }), { ok: false, reason: 'no_checksum' });
  assert.equal(taken.calls.download.length + unpinned.calls.download.length, 0);
});

test('a full Library and a folder that already has the name are refused before the first byte', async (t) => {
  const full = service(t, { isLibraryFull: () => true });
  assert.deepEqual(await full.svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' }), { ok: false, reason: 'library_full' });
  const there = service(t);
  fs.mkdirSync(there.dir, { recursive: true });
  assert.deepEqual(await there.svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' }), { ok: false, reason: 'exists' });
  assert.equal(full.calls.download.length + there.calls.download.length, 0);
});

test('Local only turned on while a download runs stops it before the next file', async (t) => {
  let localOnly = false;
  const { svc, calls, dir } = service(t, { isLocalOnly: () => localOnly });
  const download = calls.download;
  const push = download.push.bind(download);
  download.push = (call) => { localOnly = true; return push(call); }; // the first file's request flips it
  assert.deepEqual(await svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' }), { ok: true });
  await svc.whenIdle();
  const status = await svc.status();
  assert.deepEqual([status.state, status.reason], ['failed', 'local_only']);
  assert.equal(download.length, 1, 'no further file is requested');
  assert.equal(fs.existsSync(dir), false);
});

test('a models folder that is a link is refused', async (t) => {
  const modelsRoot = fixture(t);
  const elsewhere = path.join(path.dirname(modelsRoot), 'elsewhere');
  fs.mkdirSync(modelsRoot, { recursive: true });
  fs.mkdirSync(elsewhere);
  try {
    fs.symlinkSync(elsewhere, path.join(modelsRoot, `.jenny-hf-${FOLDER}`), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`cannot create a link here: ${error.code}`);
    return;
  }
  const { svc, calls } = service(t, { modelsRoot });
  assert.deepEqual(await svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' }), { ok: false, reason: 'folder_rejected' });
  assert.equal(calls.download.length, 0);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test('a failed save fails the job and keeps the files', async (t) => {
  const { svc, dir } = service(t, { saveModel: async () => ({ ok: false, reason: 'exists' }) });
  await svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' });
  await svc.whenIdle();
  assert.deepEqual([(await svc.status()).state, (await svc.status()).reason], ['failed', 'exists']);
  assert.equal(fs.existsSync(path.join(dir, SHARD1)), true);
});

test('IPC handlers: the four channels, payload clean-up, authorization and thrown errors', async () => {
  const handlers = new Map();
  const ipcMainLike = { handle: (channel, handler) => handlers.set(channel, handler) };
  const seen = [];
  registerHfGgufIpcHandlers(ipcMainLike, {
    lister: { list: async (repo) => { seen.push(['list', repo]); return { ok: true, repo }; } },
    service: {
      start: async (payload) => { seen.push(['start', payload]); return { ok: true }; },
      status: () => ({ ok: true, state: 'idle' }),
      cancel: () => { throw Object.assign(new Error('x'), { reason: 'boom' }); },
    },
    authorization: { authorize: (event) => event?.trusted === true },
  });
  assert.deepEqual([...handlers.keys()].sort(), [
    'llama-server:cancel-hf-gguf-download',
    'llama-server:choose-download-destination',
    'llama-server:get-download-destination',
    'llama-server:hf-gguf-download-status',
    'llama-server:list-hf-gguf-repo',
    'llama-server:scan-external-model-locations',
    'llama-server:set-download-destination',
    'llama-server:start-hf-gguf-download',
  ]);
  const call = (channel, payload) => handlers.get(channel)({ trusted: true }, payload);
  assert.equal((await handlers.get('llama-server:list-hf-gguf-repo')({ trusted: false }, { repo: REPO })).ok, false);
  assert.deepEqual(await call('llama-server:list-hf-gguf-repo', { repo: `hf.co/${REPO}`, extra: 1 }), { ok: true, repo: REPO });
  assert.deepEqual(await call('llama-server:list-hf-gguf-repo', { repo: 'x'.repeat(400) }), { ok: false, reason: 'invalid_repo' });
  assert.deepEqual(await call('llama-server:list-hf-gguf-repo', null), { ok: false, reason: 'invalid_repo' });
  await call('llama-server:start-hf-gguf-download', { repo: REPO, versionId: 'Q4_K_M', url: 'https://x', path: 'C:\\x', sha256: 'f' });
  await call('llama-server:start-hf-gguf-download', { repo: 7, versionId: ['x'] });
  assert.deepEqual(seen.slice(1), [['start', { repo: REPO, versionId: 'Q4_K_M' }], ['start', { repo: '', versionId: '' }]]);
  assert.deepEqual(await call('llama-server:hf-gguf-download-status'), { ok: true, state: 'idle' });
  assert.deepEqual(await call('llama-server:cancel-hf-gguf-download'), { ok: false, reason: 'boom' });
  const bare = new Map();
  registerHfGgufIpcHandlers({ handle: (channel, handler) => bare.set(channel, handler) }, { authorization: { authorize: () => true } });
  assert.deepEqual(await bare.get('llama-server:hf-gguf-download-status')({}), { ok: false, reason: 'unavailable' });
});

test('production wiring saves the finished model as the entry "Add GGUF file" writes, and stops a job on quit', async (t) => {
  const { registerHfGguf } = require('../services/main/hf-gguf-ipc-handlers');
  const userDataPath = path.dirname(fixture(t));
  const dir = path.join(userDataPath, 'models', FOLDER);
  fs.mkdirSync(dir, { recursive: true });
  const modelPath = path.join(dir, SHARD1);
  fs.writeFileSync(modelPath, Buffer.alloc(100, 1));
  let managed = { perModel: {}, libraryRoots: [] };
  let mode = 'auto';
  const shellConfigService = {
    getState: () => ({ offlineIntelligence: { mode } }),
    getLocalEngines: () => ({ openaiCompatible: { managed } }),
    updateManagedLlamaServer: (patch) => { managed = { ...managed, ...patch, perModel: { ...managed.perModel, ...patch.perModel } }; },
  };
  const handlers = new Map();
  const tasks = [];
  const wired = registerHfGguf({ handle: (channel, handler) => handlers.set(channel, handler) }, {
    userDataPath, repoRoot: userDataPath, shellConfigService, authorization: { authorize: () => true },
    registerShutdownTask: (task) => tasks.push(task),
  });
  assert.equal(handlers.size, 8);
  assert.equal(tasks.length, 1);
  mode = 'local_only';
  assert.deepEqual(await handlers.get('llama-server:list-hf-gguf-repo')({}, { repo: REPO }), { ok: false, reason: 'local_only' });
  assert.deepEqual(await handlers.get('llama-server:start-hf-gguf-download')({}, { repo: REPO, versionId: 'Q2_K' }),
    { ok: false, reason: 'local_only' });
  const { createSaveModel } = require('../services/main/hf-gguf-ipc-handlers');
  const save = createSaveModel({ shellConfigService, userDataPath, repoRoot: userDataPath });
  assert.deepEqual(await save({ modelPath, dir, tag: 'qwen4-35b-a3b-ud-q4_k_xl' }), { ok: true, modelTag: 'qwen4-35b-a3b-ud-q4_k_xl' });
  const entry = Object.values(managed.perModel)[0];
  assert.deepEqual({ engine: entry.engine, tag: entry.tag, modelPath: entry.modelPath, mtp: entry.mtp },
    { engine: 'llama-server', tag: 'qwen4-35b-a3b-ud-q4_k_xl', modelPath, mtp: { mode: 'off' } });
  assert.equal(managed.enabled, true);
  assert.deepEqual(await save({ modelPath, dir, tag: 'qwen4-35b-a3b-ud-q4_k_xl' }), { ok: false, reason: 'exists' });
  assert.deepEqual(await save({ modelPath: path.join(os.tmpdir(), 'nowhere.gguf'), dir, tag: 'other' }), { ok: false, reason: 'missing' });
  assert.equal(await tasks[0](), null, 'quit with nothing running settles at once');
  assert.equal(typeof wired.service.status, 'function');
  assert.equal(registerHfGguf({ handle() { throw new Error('nothing registers'); } }, { authorization: { authorize: () => true },}), null);
});

// Row 216 phase 2: main passes the storage root as `userDataPath`; a model only counts as inside Jenny's models
// folder when it sits in that root's `models`, so the save step follows the root and not the profile folder.
test('the save step recognises the models folder of the root it was given', async (t) => {
  const { createSaveModel } = require('../services/main/hf-gguf-ipc-handlers');
  const storageRoot = path.dirname(fixture(t));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-hf-profile-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const dir = path.join(storageRoot, 'models', FOLDER);
  fs.mkdirSync(dir, { recursive: true });
  const modelPath = path.join(dir, SHARD1);
  fs.writeFileSync(modelPath, Buffer.alloc(100, 1));
  let managed = { perModel: {}, libraryRoots: [] };
  const shellConfigService = {
    getLocalEngines: () => ({ openaiCompatible: { managed } }),
    updateManagedLlamaServer: (patch) => { managed = { ...managed, ...patch, perModel: { ...managed.perModel, ...patch.perModel } }; },
  };
  const tag = 'qwen4-35b-a3b-ud-q4_k_xl';
  assert.deepEqual(await createSaveModel({ shellConfigService, userDataPath: profile, repoRoot: profile })({ modelPath, dir, tag }),
    { ok: false, reason: 'save_failed' }, 'the profile folder is not where this model lives');
  assert.deepEqual(await createSaveModel({ shellConfigService, userDataPath: storageRoot, repoRoot: profile })({ modelPath, dir, tag }),
    { ok: true, modelTag: tag });
});

test('a name an Ollama model already answers to is refused before any request or folder', async (t) => {
  const asked = [];
  const taken = service(t, { isOllamaName: (tag) => { asked.push(tag); return tag === 'qwen4-35b-a3b-ud-q4_k_xl'; } });
  assert.deepEqual(await taken.svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' }), { ok: false, reason: 'exists' });
  assert.deepEqual(asked, ['qwen4-35b-a3b-ud-q4_k_xl']);
  assert.equal(taken.calls.download.length, 0);
  assert.equal(fs.existsSync(taken.staging), false);
  const later = service(t, { isOllamaName: async () => true });
  assert.deepEqual(await later.svc.start({ repo: REPO, versionId: 'Q2_K' }), { ok: false, reason: 'exists' }, 'an async answer works too');
  const free = service(t, { isOllamaName: async () => false });
  assert.equal((await free.svc.start({ repo: REPO, versionId: 'Q2_K' })).ok, true);
  await free.svc.whenIdle();
});

test('an Ollama check that is slow or throws neither blocks nor refuses the download', async (t) => {
  const started = Date.now();
  const slow = service(t, { isOllamaName: () => new Promise(() => {}), ollamaCheckMs: 30 });
  assert.deepEqual(await slow.svc.start({ repo: REPO, versionId: 'Q2_K' }), { ok: true });
  assert.ok(Date.now() - started < 3000);
  await slow.svc.whenIdle();
  assert.equal((await slow.svc.status()).state, 'done');
  for (const isOllamaName of [() => { throw new Error('daemon down'); }, async () => { throw new Error('daemon down'); }]) {
    const broken = service(t, { isOllamaName });
    assert.deepEqual(await broken.svc.start({ repo: REPO, versionId: 'Q2_K' }), { ok: true });
    await broken.svc.whenIdle();
    assert.equal((await broken.svc.status()).state, 'done');
  }
});

// Starts the two-shard version, cancels it while the second shard hangs, and returns the models folder.
async function interrupted(t) {
  const first = service(t, { downloadOptions: { hangOn: SHARD2 } });
  assert.deepEqual(await first.svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' }), { ok: true });
  while (first.calls.download.length < 2) await new Promise((resolve) => setImmediate(resolve));
  first.svc.cancel();
  await first.svc.whenIdle();
  return first;
}

function countingFs(reads) {
  return { ...fs, createReadStream: (file, options) => { reads.push(path.basename(file)); return fs.createReadStream(file, options); } };
}

test('a file placed by an earlier attempt is trusted by its marker and hashed without one', async (t) => {
  const first = await interrupted(t);
  const marker = path.join(first.staging, `${SHARD1}.jenny-verified`);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), { sha256: SHA(100), bytes: 100 });
  const reads = [];
  const again = service(t, { modelsRoot: first.modelsRoot, fsImpl: countingFs(reads) });
  assert.deepEqual(await again.svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' }), { ok: true });
  await again.svc.whenIdle();
  assert.equal((await again.svc.status()).state, 'done');
  assert.deepEqual(reads, [], 'the placed shard is not read again');
  assert.deepEqual(again.calls.download.map((call) => path.basename(call.partialPath)), [`${SHARD2}.jenny-partial`, 'mmproj-F16.gguf.jenny-partial']);
  assert.deepEqual(fs.readdirSync(again.dir).sort(), [SHARD1, SHARD2, 'mmproj-F16.gguf'].sort(), 'no marker file in the finished folder');
  assert.equal(fs.existsSync(again.staging), false);
});

test('a missing, wrong or unreadable marker means the placed file is hashed; a wrong file is still refused', async (t) => {
  for (const damage of ['missing', 'wrong_sha', 'wrong_size', 'garbage']) {
    const first = await interrupted(t);
    const marker = path.join(first.staging, `${SHARD1}.jenny-verified`);
    if (damage === 'missing') fs.unlinkSync(marker);
    if (damage === 'wrong_sha') fs.writeFileSync(marker, JSON.stringify({ sha256: SHA(99), bytes: 100 }));
    if (damage === 'wrong_size') fs.writeFileSync(marker, JSON.stringify({ sha256: SHA(100), bytes: 99 }));
    if (damage === 'garbage') fs.writeFileSync(marker, '{not json');
    const reads = [];
    const again = service(t, { modelsRoot: first.modelsRoot, fsImpl: countingFs(reads) });
    assert.deepEqual(await again.svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' }), { ok: true }, damage);
    await again.svc.whenIdle();
    assert.equal((await again.svc.status()).state, 'done', damage);
    assert.deepEqual(reads, [SHARD1], damage);
    assert.deepEqual(fs.readdirSync(again.dir).sort(), [SHARD1, SHARD2, 'mmproj-F16.gguf'].sort(), damage);
  }
  // Without a marker, a file that is not the pinned one is still refused.
  const first = await interrupted(t);
  fs.unlinkSync(path.join(first.staging, `${SHARD1}.jenny-verified`));
  fs.writeFileSync(path.join(first.staging, SHARD1), Buffer.alloc(100, 2));
  const again = service(t, { modelsRoot: first.modelsRoot });
  await again.svc.start({ repo: REPO, versionId: 'UD-Q4_K_XL' });
  await again.svc.whenIdle();
  const status = await again.svc.status();
  assert.deepEqual([status.state, status.reason], ['failed', 'name_taken']);
});

test('a download from a listing that carries a commit asks for that commit; one without asks for main', async (t) => {
  const commit = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  const { svc, calls } = service(t, { listing: { ...record(), revision: commit } });
  await svc.start({ repo: REPO, versionId: 'Q2_K' });
  await svc.whenIdle();
  assert.equal(calls.download[0].url, `https://huggingface.co/${REPO}/resolve/${commit}/Qwen4-35B-A3B-Q2_K.gguf`);
  const odd = service(t, { listing: { ...record(), revision: '../main' } });
  await odd.svc.start({ repo: REPO, versionId: 'Q2_K' });
  await odd.svc.whenIdle();
  assert.equal(odd.calls.download[0].url, `https://huggingface.co/${REPO}/resolve/main/Qwen4-35B-A3B-Q2_K.gguf`);
});

test('the Ollama name check compares the way the Add GGUF flow does, and a failing source is not taken', async () => {
  const { createOllamaNameCheck } = require('../services/main/hf-gguf-ipc-handlers');
  const check = createOllamaNameCheck({ getOllamaTags: async () => ['qwen3:8b', 'mistral:latest', 'hf.co/o/r:Q4_K_M'] });
  assert.equal(await check('qwen3-8b'), true, 'the same perModel key');
  assert.equal(await check('mistral'), true, 'the same card');
  assert.equal(await check('qwen4-35b-a3b-ud-q4_k_xl'), false);
  assert.equal(await createOllamaNameCheck({ getOllamaTags: async () => { throw new Error('down'); } })('mistral'), false);
  assert.equal(await createOllamaNameCheck({})('mistral'), false, 'no source wired: nothing is taken');
});

test('the download folder: an unusable choice refuses instead of saving elsewhere, and a running job keeps its folder', async (t) => {
  const { registerHfGguf } = require('../services/main/hf-gguf-ipc-handlers');
  const userDataPath = path.dirname(fixture(t));
  const blocked = path.join(userDataPath, 'a-file');
  fs.writeFileSync(blocked, 'x');
  const storage = { modelsDownloadDir: blocked };
  const handlers = new Map();
  let dialogs = 0;
  const wired = registerHfGguf({ handle: (channel, handler) => handlers.set(channel, handler) }, {
    userDataPath, repoRoot: userDataPath, authorization: { authorize: () => true },
    getModelsRoot: () => path.join(userDataPath, 'models'), // the scan's own fallback
    dialogImpl: { showOpenDialog: async () => { dialogs += 1; return { canceled: true }; } },
    shellConfigService: {
      getState: () => ({ storage }), getLocalEngines: () => ({}),
      setModelsDownloadDir: (dir) => { storage.modelsDownloadDir = dir; },
    },
  });
  wired.lister.listing = () => record();
  assert.deepEqual(await wired.service.start({ repo: REPO, versionId: 'Q2_K' }), { ok: false, reason: 'folder_rejected' });
  assert.equal(fs.existsSync(path.join(userDataPath, 'models')), false);
  assert.equal((await handlers.get('llama-server:get-download-destination')({}, {})).destination, blocked);

  wired.service.status = () => ({ ok: true, state: 'running' });
  assert.deepEqual(await handlers.get('llama-server:choose-download-destination')({}, {}), { ok: false, reason: 'busy' });
  assert.equal(dialogs, 0);
  assert.equal(storage.modelsDownloadDir, blocked);
});
