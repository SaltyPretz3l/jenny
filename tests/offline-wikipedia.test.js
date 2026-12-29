'use strict';

// Offline Wikipedia (row 288 S1): off means nothing is built or started, the settings drive the server, a
// missing file keeps its path, the sidecar hears only of a ready server, and the pinned install is all or nothing.

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const assert = require('node:assert/strict');

const manifest = require('../config/kiwix-install-manifest.json');
const { KiwixInstaller } = require('../services/kiwix-install');
const { inspectKiwixProgram } = require('../services/kiwix-program-check');
const { inspectZimFile } = require('../services/kiwix-zim-file');
const { startOfflineWikipedia } = require('../services/main/offline-wikipedia-wiring');
const { buildFeatureFlags } = require('../services/feature-flags');
const { normalizeWikipedia } = require('../services/shell-config-wikipedia');
const { cleanupTrackedResources, createTrackedTempDir } = require('./helpers/resource-cleanup');

test.afterEach(cleanupTrackedResources);

const FACTS = { book: 'wikipedia_en_all_nopic_2026-06', edition: '2026-06-17', wikiHost: 'en.wikipedia.org' };
const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });
// The temp folder's real, long name: the file check refuses any other spelling as a link.
const tempDir = () => fs.realpathSync.native(createTrackedTempDir('jenny-wiki-'));

function writeZim(filePath, magic = 0x044d495a) {
  const bytes = Buffer.alloc(8);
  bytes.writeUInt32LE(magic, 0);
  fs.writeFileSync(filePath, bytes);
  return filePath;
}

// ---- settings and the file ----

test('the settings are off by default and keep only a switch and a path', () => {
  assert.deepEqual(normalizeWikipedia(undefined), { enabled: false, zimPath: '' });
  assert.deepEqual(normalizeWikipedia({ enabled: 'yes', zimPath: 7, port: 1 }), { enabled: false, zimPath: '' });
  assert.deepEqual(normalizeWikipedia({ enabled: true, zimPath: ' G:\\W\\a.zim ' }), { enabled: true, zimPath: 'G:\\W\\a.zim' });
});

test('only a plain local .zim file with the ZIM mark is accepted', async () => {
  const dir = tempDir();
  const options = { homeDir: path.join(dir, 'home') };
  const good = writeZim(path.join(dir, 'w.zim'));
  assert.deepEqual(await inspectZimFile(good, options), { ok: true, path: good });
  const reason = async (file) => (await inspectZimFile(file, options)).reason;
  assert.equal(await reason(writeZim(path.join(dir, 'fake.zim'), 1)), 'not_zim');
  assert.equal(await reason(writeZim(path.join(dir, 'w.txt'))), 'not_zim');
  assert.equal(await reason(path.join(dir, 'gone.zim')), 'not_found');
  assert.equal(await reason('w.zim'), 'not_absolute');
  for (const name of ['wikipédia.zim', '--library.zim', 'wiki (1).zim']) assert.equal(await reason(path.join(dir, name)), 'name_unsupported');
  if (process.platform === 'win32') {
    assert.equal(await reason('\\\\server\\share\\w.zim'), 'network_or_device_path');
    assert.equal(await reason('\\\\?\\C:\\w.zim'), 'network_or_device_path');
  }
  fs.mkdirSync(path.join(dir, 'real'));
  writeZim(path.join(dir, 'real', 'w.zim'));
  fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'), 'junction');
  assert.equal(await reason(path.join(dir, 'link', 'w.zim')), 'link_in_path');
});

// ---- the service and its wiring ----

function fakeManager(run) {
  const status = { state: 'stopped', lastError: '', facts: null, baseUrl: '' };
  return ({ onStateChange }) => {
    run.set = (next) => { Object.assign(status, next); onStateChange(); };
    return {
      getStatus: () => status,
      ensureRunning: async (spec) => { run.calls.push(['start', spec.zimPath]); run.set({ state: 'ready', facts: FACTS, baseUrl: 'http://127.0.0.1:8036' }); },
      stop: async () => { run.calls.push(['stop']); run.set({ state: 'stopped', facts: null, baseUrl: '' }); },
      stopSync: () => { run.calls.push(['kill']); },
      whileStopped: async (task) => { run.calls.push(['swap']); run.set({ state: 'stopped', facts: null, baseUrl: '' }); return task(); },
    };
  };
}

async function wired({ flag = true, wikipedia = { enabled: true, zimPath: 'G:\\W\\w.zim' }, installed = true, installerOptions = {} } = {}) {
  const run = { calls: [], refreshes: [], userDataPath: tempDir(), file: { ok: true, path: 'G:\\W\\w.zim' }, program: { ok: true } };
  const configService = Object.assign(new EventEmitter(), { state: { wikipedia }, getState() { return this.state; } });
  run.change = (next) => { configService.state = { wikipedia: next }; configService.emit('changed', configService.state); return settle(); };
  if (installed) {
    const current = path.join(run.userDataPath, 'kiwix', 'current');
    fs.mkdirSync(current, { recursive: true });
    fs.writeFileSync(path.join(current, manifest.executable), 'x');
    fs.writeFileSync(path.join(current, 'jenny-install.json'), JSON.stringify({ version: manifest.version, sha256: manifest.sha256 }));
  }
  run.service = {
    featureFlags: { offline_wikipedia: flag }, configService, options: { userDataPath: run.userDataPath },
    refreshManagedConfig: async (reason) => { run.refreshes.push(reason); },
  };
  run.wikipedia = startOfflineWikipedia({
    service: run.service, createManager: fakeManager(run), inspectFile: async () => run.file,
    installerOptions: { platform: 'win32', arch: 'x64', inspectProgram: async () => run.program, ...installerOptions },
  });
  await settle();
  return run;
}

test('the kill switch builds nothing and beats a stored override', async () => {
  const run = await wired({ flag: false });
  assert.deepEqual([run.wikipedia, run.service.offlineWikipedia, run.calls], [null, undefined, []]);
  assert.equal(buildFeatureFlags({}).offline_wikipedia, true, 'default ON once Settings section landed (S3)');
  assert.equal(buildFeatureFlags({ JENNY_ENABLE_OFFLINE_WIKIPEDIA: '0' }, { offline_wikipedia: true }).offline_wikipedia, false);
});

test('with the switch off nothing starts and the sidecar is not told anything', async () => {
  const run = await wired({ wikipedia: {} });
  assert.deepEqual([run.calls, run.refreshes], [[['stop']], []]);
  assert.deepEqual(run.wikipedia.getSidecarConfig(), {});
});

test('the sidecar hears once when the server is ready and once when it is gone', async () => {
  const run = await wired();
  assert.deepEqual(run.calls, [['start', 'G:\\W\\w.zim']]);
  assert.deepEqual(run.wikipedia.getSidecarConfig(), {
    tools_wikipedia_enabled: true,
    wikipedia: { base_url: 'http://127.0.0.1:8036', book: FACTS.book, edition: FACTS.edition, wiki_host: FACTS.wikiHost },
  });
  assert.deepEqual(run.refreshes, ['kiwix_state_changed']);
  await run.change({ enabled: false, zimPath: 'G:\\W\\w.zim' });
  assert.deepEqual([run.calls.at(-1), run.refreshes.length, run.wikipedia.getSidecarConfig()], [['stop'], 2, {}]);
  run.set({ state: 'crashed' });
  await settle();
  assert.equal(run.refreshes.length, 2);
});

test('a refresh that failed is tried again on the next report', async () => {
  const run = await wired({ wikipedia: {} });
  let failures = 1;
  run.service.refreshManagedConfig = async (reason) => { if (failures) { failures -= 1; throw new Error('x'); } run.refreshes.push(reason); };
  await run.change({ enabled: true, zimPath: 'G:\\W\\w.zim' });
  assert.deepEqual(run.refreshes, []);
  run.set({});
  await settle();
  assert.deepEqual(run.refreshes, ['kiwix_state_changed']);
});

test('other settings changes do not touch the server', async () => {
  const run = await wired();
  await run.change({ enabled: true, zimPath: 'G:\\W\\w.zim' });
  assert.equal(run.calls.length, 1);
});

test('a missing file is shown as a problem, keeps its path and starts on retry', async () => {
  const run = await wired({ wikipedia: { enabled: false, zimPath: 'G:\\W\\w.zim' } });
  run.file = { ok: false, reason: 'not_found' };
  await run.change({ enabled: true, zimPath: 'G:\\W\\w.zim' });
  assert.equal(run.wikipedia.getState().problem, 'file_not_found');
  assert.equal(run.service.configService.state.wikipedia.zimPath, 'G:\\W\\w.zim');
  run.file = { ok: true, path: 'G:\\W\\w.zim' };
  const retried = await run.wikipedia.retry();
  assert.deepEqual(
    { state: retried.state, problem: retried.problem, edition: retried.edition, wikiHost: retried.wikiHost, enabled: retried.enabled, zimPath: retried.zimPath },
    { state: 'ready', problem: '', edition: FACTS.edition, wikiHost: FACTS.wikiHost, enabled: true, zimPath: 'G:\\W\\w.zim' },
  );
});

test('no file and no program each say so', async () => {
  assert.equal((await wired({ wikipedia: { enabled: true, zimPath: '' } })).wikipedia.getState().problem, 'file_not_chosen');
  assert.equal((await wired({ installed: false })).wikipedia.getState().problem, 'not_installed');
});

test('a program that changed or cannot run is not started, and says so', async () => {
  const run = await wired({ wikipedia: { enabled: false, zimPath: 'G:\\W\\w.zim' } });
  for (const reason of ['not_installed', 'kiwix_runtime_missing']) {
    run.program = { ok: false, reason };
    await run.change({ enabled: true, zimPath: `G:\\W\\${reason}.zim` });
    assert.equal(run.wikipedia.getState().problem, reason);
    assert.equal(run.wikipedia.getState().plan.installed, reason !== 'not_installed', 'setup is offered when it can help');
  }
  assert.equal(run.calls.some(([call]) => call === 'start'), false);
});

test('a normal quit waits for the stop and later changes start nothing', async () => {
  const run = await wired();
  await run.wikipedia.shutdown();
  await run.change({ enabled: true, zimPath: 'G:\\W\\other.zim' });
  assert.deepEqual(run.calls.slice(1), [['stop']]);
});

test('an emergency quit ends the server at once and later changes start nothing', async () => {
  const run = await wired();
  run.wikipedia.dispose();
  await run.change({ enabled: true, zimPath: 'G:\\W\\other.zim' });
  assert.deepEqual(run.calls.slice(1), [['kill']]);
});

test('a server that becomes ready while a model loads still reaches the sidecar', async () => {
  const { refreshManagedConfig } = require('../services/backend/managed-sidecar-lifecycle');
  const run = await wired({ wikipedia: {} });
  const logs = [];
  Object.assign(run.service, {
    sidecarClient: {}, sidecarManager: { process: {} }, _bootModelLoadPending: true, _emitServiceLog: (_level, event) => logs.push(event),
  });
  run.service.refreshManagedConfig = (reason) => refreshManagedConfig(run.service, reason);
  await run.change({ enabled: true, zimPath: 'G:\\W\\w.zim' });
  assert.equal(run.service._deferredConfigRefreshWhileLoading?.reason, 'kiwix_state_changed');
  assert.deepEqual(logs, ['sidecar.config_refresh_deferred']);
});

// ---- the installer ----

function installerRun({ version = '4.0.0', sha256 = manifest.sha256, current = '', ...options } = {}) {
  const run = { userDataPath: tempDir(), steps: [], phases: [], root: '' };
  run.root = path.join(run.userDataPath, 'kiwix');
  run.current = () => { try { return fs.readFileSync(path.join(run.root, 'current', manifest.executable), 'utf8'); } catch { return ''; } };
  if (current) {
    fs.mkdirSync(path.join(run.root, 'current'), { recursive: true });
    fs.writeFileSync(path.join(run.root, 'current', manifest.executable), current);
  }
  run.installer = new KiwixInstaller({
    manifest, userDataPath: run.userDataPath, platform: 'win32', arch: 'x64', env: { JENNY_X: '1', PATH: 'p' },
    whileStopped: async (task) => { run.steps.push('stopped'); return task(); },
    downloadImpl: async ({ url, destPath, expectedBytes, onProgress }) => {
      run.steps.push(['download', url, expectedBytes]);
      fs.writeFileSync(destPath, 'zip');
      onProgress({ downloadedBytes: expectedBytes });
      return sha256;
    },
    extractImpl: async ({ destDir, budget }) => {
      run.steps.push(['unpack', budget.remaining]);
      fs.writeFileSync(path.join(destDir, manifest.executable), 'new program');
    },
    spawnImpl: async (file, args, spawnOptions) => {
      run.steps.push(['version', args, spawnOptions.env.JENNY_X]);
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      setImmediate(() => { child.stdout.emit('data', `kiwix-tools ${version}\n\nlibkiwix 15.0.0\n`); child.emit('close', 0); });
      return child;
    },
    ...options,
  });
  run.installer.on('progress', ({ phase }) => { if (run.phases.at(-1) !== phase) run.phases.push(phase); });
  run.install = () => run.installer.install({ confirmed: true });
  return run;
}

test('an install downloads the pinned archive, checks it, asks its version, then swaps with the server down', async () => {
  const run = installerRun({ current: 'old program' });
  assert.equal(run.installer.getBinaryPath(), '', 'a program without Jenny\'s receipt is not used');
  assert.deepEqual(await run.install(), { ok: true });
  assert.deepEqual(run.steps, [['download', manifest.archiveUrl, manifest.archiveBytes], ['unpack', manifest.extractedBytes], ['version', ['--version'], undefined], 'stopped']);
  assert.equal(run.current(), 'new program');
  assert.equal(run.installer.getBinaryPath(), path.join(run.root, 'current', 'kiwix-serve.exe'));
  assert.deepEqual(fs.readdirSync(run.root), ['current'], 'nothing is left behind');
  assert.deepEqual(run.phases, ['downloading', 'checking', 'publishing', 'completed']);
});

for (const [name, options, code] of [
  ['a wrong fingerprint', { sha256: '0'.repeat(64) }, 'integrity_mismatch'],
  ['an unsafe archive', { extractImpl: async () => { throw Object.assign(new Error('x'), { reason: 'unsafe_entry' }); } }, 'unpack_failed'],
  ['another version', { version: '3.7.0' }, 'install_invalid'],
  ['a failed download', { downloadImpl: async () => { throw new Error('x'); } }, 'download_failed'],
  ['a server that will not stop', { whileStopped: async () => { throw new Error('x'); } }, 'install_failed'],
]) {
  test(`${name} keeps the installed program`, async () => {
    const run = installerRun({ current: 'old program', ...options });
    assert.deepEqual(await run.install(), { ok: false, code });
    assert.equal(run.current(), 'old program');
    assert.deepEqual(fs.readdirSync(run.root), ['current']);
  });
}

test('a swap that fails half-way puts the old program back', async () => {
  const rename = async (from, to) => {
    if (from.endsWith('files')) throw Object.assign(new Error('x'), { code: 'EPERM' });
    return fs.promises.rename(from, to);
  };
  const run = installerRun({ current: 'old program', fsImpl: { ...fs, promises: { ...fs.promises, rename } } });
  assert.deepEqual(await run.install(), { ok: false, code: 'publish_failed' });
  assert.equal(run.current(), 'old program');
});

test('nothing is contacted without a yes, on another platform, or while Local only is on', async () => {
  const run = installerRun({ isLocalOnly: () => true });
  assert.deepEqual(await run.installer.install({}), { ok: false, code: 'opt_in_required' });
  assert.deepEqual(await run.install(), { ok: false, code: 'local_only' });
  const linux = installerRun({ platform: 'linux' });
  assert.deepEqual(await linux.install(), { ok: false, code: 'unsupported_platform' });
  assert.deepEqual([run.steps, linux.steps, linux.installer.getPlan().supported], [[], [], false]);
});

test('Local only turned on during the download stops it', async () => {
  let localOnly = false;
  const run = installerRun({
    isLocalOnly: () => localOnly,
    downloadImpl: async ({ abortController, onProgress }) => {
      localOnly = true;
      onProgress({ downloadedBytes: 1 });
      assert.equal(abortController.signal.aborted, true);
      throw Object.assign(new Error('x'), { code: 'cancelled' });
    },
  });
  assert.deepEqual(await run.install(), { ok: false, code: 'local_only' });
});

test('JB-646: Local only stops a download that has gone quiet, and a setting that cannot be read starts none', async () => {
  let aborted;
  const run = await wired({
    installed: false,
    installerOptions: { downloadImpl: ({ abortController }) => new Promise((_resolve, reject) => {
      abortController.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
    }) },
  });
  const installing = run.wikipedia.install({ confirmed: true });
  await settle();
  Object.assign(run.service.configService.state, { offlineIntelligence: { mode: 'local_only' } });
  run.service.configService.emit('changed', run.service.configService.state);
  assert.equal(aborted, true, 'at once');
  assert.deepEqual(await installing, { ok: false, code: 'local_only' });
  const { localOnlyReader } = require('../services/ollama-local-only-gate');
  assert.equal(localOnlyReader(() => null)(), true, 'no settings service yet');
  const unreadable = installerRun({ isLocalOnly: () => { throw new Error('x'); } });
  assert.deepEqual([await unreadable.install(), unreadable.steps], [{ ok: false, code: 'local_only' }, []]);
});

test('JB-650: a mirror without HTTPS is not used; the archive then comes from Kiwix itself, by HTTPS or not at all', async () => {
  const { downloadPinnedFile } = require('../services/pinned-download');
  const ask = async (originAnswers) => {
    const asked = [];
    const run = installerRun({
      downloadImpl: downloadPinnedFile,
      fetchImpl: async (url) => {
        asked.push(url);
        const from = url === manifest.originUrl ? originAnswers : 'http://mirror.example/k.zip';
        return { ok: true, status: 200, url: from, headers: new Headers(), body: null };
      },
    });
    return [await run.install(), asked];
  };
  assert.match(manifest.originUrl, /^https:\/\/[a-z.]+\.kiwix\.org\//);
  const both = [manifest.archiveUrl, manifest.originUrl];
  assert.deepEqual(await ask('http://mirror.example/k.zip'), [{ ok: false, code: 'download_failed' }, both]);
  assert.deepEqual((await ask(manifest.originUrl))[1], both);
});

test('JB-648, JB-643: only the pinned files, in a real folder and with the runtime in Windows, may start', async () => {
  const root = tempDir();
  const folder = path.join(root, 'kiwix', 'current');
  const windows = path.join(root, 'Windows');
  const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const hash = (text) => require('node:crypto').createHash('sha256').update(text).digest('hex');
  const small = { files: { 'kiwix-serve.exe': hash('serve'), 'icuuc74.dll': hash('icu') }, systemLibraries: ['msvcp140.dll'] };
  const look = (at = folder) => inspectKiwixProgram(at, { manifest: small, env: { SystemRoot: windows } });
  const whole = () => {
    fs.rmSync(folder, { recursive: true, force: true });
    put(path.join(folder, 'kiwix-serve.exe'), 'serve');
    put(path.join(folder, 'icuuc74.dll'), 'icu');
    put(path.join(folder, 'jenny-install.json'), '{}');
  };
  whole();
  assert.deepEqual(await look(), { ok: false, reason: 'kiwix_runtime_missing' });
  put(path.join(windows, 'System32', 'msvcp140.dll'), 'x');
  assert.deepEqual(await look(), { ok: true });
  for (const [name, change] of Object.entries({
    'a changed library': () => put(path.join(folder, 'icuuc74.dll'), 'other'),
    'one more library': () => put(path.join(folder, 'version.dll'), 'x'),
    'a missing library': () => fs.rmSync(path.join(folder, 'icuuc74.dll')),
  })) {
    whole();
    change();
    assert.deepEqual(await look(), { ok: false, reason: 'not_installed' }, name);
  }
  whole();
  fs.symlinkSync(folder, path.join(root, 'link'), 'junction');
  assert.deepEqual(await look(path.join(root, 'link')), { ok: false, reason: 'not_installed' });
});

test('an install cut off in the middle is put right at the next start', async () => {
  const run = installerRun();
  fs.mkdirSync(path.join(run.root, 'previous-1'), { recursive: true });
  fs.writeFileSync(path.join(run.root, 'previous-1', manifest.executable), 'old program');
  fs.mkdirSync(path.join(run.root, 'staging-1', 'files'), { recursive: true });
  await run.installer.reconcile();
  assert.equal(run.current(), 'old program');
  assert.deepEqual(fs.readdirSync(run.root), ['current']);
});

// ---- S2 tool policy, lockdown, hosted boundary, and source metadata ----

test('hosted policy denies Wikipedia, while offline lockdown and Force local allow both tools', () => {
  const { buildManagedSidecarConfig } = require('../services/backend/managed-sidecar-config');
  const {
    forceLocalDeniedTools,
    isToolAvailableDuringSessionLockdown,
  } = require('../services/backend/session-lockdown-gate');
  const hostedConfig = buildManagedSidecarConfig({
    hostMode: 'server',
    currentEngineType: 'ollama',
    currentModel: 'qwen',
    options: { userDataPath: tempDir(), hostExecutionPolicyVersion: 1 },
    offlineWikipedia: {
      getSidecarConfig: () => ({
        tools_wikipedia_enabled: true,
        wikipedia: { base_url: 'http://127.0.0.1:8036', book: FACTS.book, edition: FACTS.edition, wiki_host: FACTS.wikiHost },
      }),
    },
  });
  assert.equal(hostedConfig.tools_wikipedia_enabled, false);
  assert.equal(hostedConfig.wikipedia, undefined);
  const forceLocalService = {
    currentEngineType: 'ollama',
    currentModel: 'qwen',
    configService: { getState: () => ({ offlineIntelligence: { forceLocal: true } }) },
    options: { userDataPath: tempDir() },
    offlineWikipedia: {
      getSidecarConfig: () => ({
        tools_wikipedia_enabled: true,
        wikipedia: { base_url: 'http://127.0.0.1:8036', book: FACTS.book, edition: FACTS.edition, wiki_host: FACTS.wikiHost },
      }),
    },
  };
  const forceLocalConfig = buildManagedSidecarConfig(forceLocalService);
  assert.equal(forceLocalConfig.tools_wikipedia_enabled, true);
  assert.equal(forceLocalConfig.tools_web_enabled, false);
  const deniedByForceLocal = forceLocalDeniedTools(forceLocalService);
  assert.equal(deniedByForceLocal.includes('wiki_search'), false);
  assert.equal(deniedByForceLocal.includes('wiki_read'), false);
  assert.equal(isToolAvailableDuringSessionLockdown('wiki_search', true), true);
  assert.equal(isToolAvailableDuringSessionLockdown('wiki_read', true), true);
});

test('source metadata preserves wikipedia sourceType and dedupes search and read to one chip', () => {
  const { normalizeSourceCitations } = require('../services/backend/tool-result-source-metadata');
  const payload = {
    output_text: JSON.stringify({
      sources: [
        {
          url: 'https://en.wikipedia.org/wiki/United_States',
          title: 'United States',
          snippet: 'The United States of America...',
          source_type: 'wikipedia',
        },
        {
          url: 'https://en.wikipedia.org/wiki/United_States',
          title: 'United States',
          snippet: 'Duplicate URL from read',
          source_type: 'wikipedia',
        },
      ],
      citations: [
        { id: 'web:3', url: 'https://en.wikipedia.org/wiki/United_States', title: 'United States' },
        { id: 'web:4', url: 'https://en.wikipedia.org/wiki/United_States', title: 'United States' },
      ],
      citation_offset: 2,
    }),
  };
  const normalized = normalizeSourceCitations(payload);
  assert.ok(normalized);
  assert.equal(normalized.refs.length, 1);
  assert.equal(normalized.refs[0].sourceType, 'wikipedia');
  assert.equal(normalized.refs[0].n, 3);
  assert.deepEqual(normalized.refs[0].alsoN, [4]);
});
