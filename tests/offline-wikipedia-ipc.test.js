'use strict';

// Offline Wikipedia S3 (row 288): enriched service state, installer progress relay,
// bridge event wiring, and closed trusted-sender IPC handlers.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { OfflineWikipediaService } = require('../services/offline-wikipedia-service');
const { registerOfflineWikipediaIpc } = require('../services/main/offline-wikipedia-ipc-registration');
const { startOfflineWikipedia } = require('../services/main/offline-wikipedia-wiring');

function fakeService({ enabled = false, zimPath = '', localOnly = false, installed = false, supported = true } = {}) {
  const settings = { enabled, zimPath };
  let isLocal = localOnly;
  let status = { state: 'stopped', lastError: '', baseUrl: '', facts: null };
  const installer = Object.assign(new EventEmitter(), {
    supported,
    cancelled: 0,
    reconcile: async () => {},
    checkProgram: async () => (installed ? { ok: true, binaryPath: 'C:\\kiwix\\kiwix-serve.exe' } : { ok: false, reason: 'not_installed' }),
    getPlan: () => ({
      supported,
      installed,
      version: '4.0.0',
      archiveUrl: 'https://download.kiwix.org/release/kiwix-tools/kiwix-tools_win-x86_64-4.0.0.zip',
      archiveBytes: 18350233,
      extractedBytes: 45210952,
      sha256: 'abc',
      manualUrl: 'https://download.kiwix.org/release/kiwix-tools/',
      source: 'download.kiwix.org',
      license: 'GPL-3.0-or-later',
      active: null,
    }),
    install: async (opts) => {
      if (opts?.confirmed !== true) return { ok: false, code: 'opt_in_required' };
      if (isLocal) {
        installer.emit('progress', { phase: 'failed', downloadedBytes: 0, totalBytes: 18350233, code: 'local_only' });
        return { ok: false, code: 'local_only' };
      }
      installed = true;
      installer.emit('progress', { phase: 'downloading', downloadedBytes: 5_000_000, totalBytes: 18350233 });
      installer.emit('progress', { phase: 'completed', downloadedBytes: 18350233, totalBytes: 18350233, code: '' });
      return { ok: true };
    },
    cancel: () => { installer.cancelled += 1; },
  });
  const manager = {
    getStatus: () => status,
    ensureRunning: async () => {
      status = {
        state: 'ready',
        lastError: '',
        baseUrl: 'http://127.0.0.1:8036',
        facts: { book: 'wikipedia_en_all_nopic_2026-06', edition: 'Wikipedia, June 2026', wikiHost: 'en.wikipedia.org' },
      };
    },
    stop: async () => {
      status = { state: 'stopped', lastError: '', baseUrl: '', facts: null };
    },
    stopSync: () => {
      status = { state: 'stopped', lastError: '', baseUrl: '', facts: null };
    },
    whileStopped: async (fn) => fn(),
  };
  const service = new OfflineWikipediaService({
    manager,
    installer,
    getSettings: () => ({ ...settings }),
    isLocalOnly: () => isLocal,
    refreshSidecarConfig: async () => {},
    inspectFile: async (p) => ({ ok: true, path: p }),
  });
  return {
    service,
    installer,
    settings,
    setLocalOnly: (value) => { isLocal = Boolean(value); },
  };
}

function makeIpcHarness({ service = null, settings, dialogResult = { canceled: true, filePaths: [] }, inspectFile } = {}) {
  const handlers = new Map();
  const ipcMain = {
    handle(channel, fn) { handlers.set(channel, fn); },
    removeHandler(channel) { handlers.delete(channel); },
  };
  const configService = {
    updateWikipediaSettings(patch) { Object.assign(settings, patch); },
  };
  registerOfflineWikipediaIpc(ipcMain, {
    backendService: { offlineWikipedia: service, configService },
    authorization: { authorize: () => true },
    dialogImpl: { showOpenDialog: async () => dialogResult },
    getMainWindow: () => null,
    inspectFile: inspectFile || (async (p) => ({ ok: true, path: p })),
  });
  const invoke = (channel, payload) => {
    const fn = handlers.get(channel);
    assert.ok(fn, `handler ${channel} registered`);
    return fn({}, payload);
  };
  return { handlers, invoke };
}

test('OfflineWikipediaService getState exposes settings, localOnly, plan, and relays installer progress until disposed', async (t) => {
  const { service, installer, setLocalOnly } = fakeService({ enabled: true, zimPath: 'G:\\Wikipedia\\en.zim', installed: false });
  t.after(() => service.dispose());

  const events = [];
  service.on('changed', (state) => events.push(state));

  const initial = service.getState();
  assert.equal(initial.enabled, true);
  assert.equal(initial.zimPath, 'G:\\Wikipedia\\en.zim');
  assert.equal(initial.localOnly, false);
  assert.equal(initial.plan.version, '4.0.0');
  assert.equal(initial.plan.installed, false);

  installer.emit('progress', { phase: 'downloading', downloadedBytes: 4_000_000, totalBytes: 18350233 });
  assert.equal(events.length, 1);

  installer.emit('progress', { phase: 'failed', downloadedBytes: 0, totalBytes: 18350233, code: 'download_failed' });
  assert.equal(service.getState().lastInstallCode, 'download_failed');

  setLocalOnly(true);
  service.notifyChanged();
  assert.equal(service.getState().localOnly, true);

  service.dispose();
  const countBefore = events.length;
  installer.emit('progress', { phase: 'downloading', downloadedBytes: 1, totalBytes: 18350233 });
  assert.equal(events.length, countBefore, 'disposed service stops forwarding installer progress');
});

test('offlineWikipedia IPC returns available: false when flag is off and rejects unexpected payloads', async () => {
  const { invoke } = makeIpcHarness({ service: null, settings: { enabled: false, zimPath: '' } });

  const state = await invoke('offline-wikipedia:get-state');
  assert.deepEqual(state, { ok: true, available: false });

  const badGet = await invoke('offline-wikipedia:get-state', { extra: 1 });
  assert.equal(badGet.ok, false);
  assert.equal(badGet.reason, 'unexpected_payload');

  const unavail = await invoke('offline-wikipedia:set-enabled', { enabled: true });
  assert.equal(unavail.ok, false);
  assert.equal(unavail.reason, 'offline_wikipedia_unavailable');
});

test('offlineWikipedia IPC validates setEnabled, install, chooseFile, retry, and cancel', async (t) => {
  const { service, installer, settings } = fakeService({ enabled: false, zimPath: 'G:\\Wikipedia\\old.zim', installed: true });
  t.after(() => service.dispose());

  let dialogResult = { canceled: false, filePaths: ['G:\\Wikipedia\\bad.txt'] };
  let inspectImpl = async (p) => (p.endsWith('.zim') ? { ok: true, path: p } : { ok: false, reason: 'not_zim' });
  const handlers = new Map();
  registerOfflineWikipediaIpc(
    { handle: (ch, fn) => handlers.set(ch, fn), removeHandler: () => {} },
    {
      backendService: {
        offlineWikipedia: service,
        configService: { updateWikipediaSettings: (patch) => Object.assign(settings, patch) },
      },
      authorization: { authorize: () => true },
      dialogImpl: { showOpenDialog: async () => dialogResult },
      inspectFile: (p) => inspectImpl(p),
    },
  );
  const invoke = (ch, payload) => handlers.get(ch)({}, payload);

  // Invalid setEnabled payload refused
  const badToggle = await invoke('offline-wikipedia:set-enabled', { enabled: 'yes' });
  assert.equal(badToggle.ok, false);
  assert.equal(badToggle.reason, 'invalid_payload');
  assert.equal(settings.enabled, false);

  const extraKey = await invoke('offline-wikipedia:set-enabled', { enabled: true, extra: 1 });
  assert.equal(extraKey.ok, false);
  assert.equal(extraKey.reason, 'invalid_payload');

  // Valid setEnabled syncs service to ready
  const toggled = await invoke('offline-wikipedia:set-enabled', { enabled: true });
  assert.equal(toggled.ok, true);
  assert.equal(toggled.enabled, true);
  assert.equal(toggled.state, 'ready');
  assert.equal(toggled.edition, 'Wikipedia, June 2026');

  // chooseFile refuses invalid file WITHOUT overwriting existing saved zimPath
  const badFile = await invoke('offline-wikipedia:choose-file');
  assert.equal(badFile.ok, false);
  assert.equal(badFile.reason, 'file_not_zim');
  assert.equal(settings.zimPath, 'G:\\Wikipedia\\old.zim');

  // chooseFile cancel keeps current path
  dialogResult = { canceled: true, filePaths: [] };
  const canceled = await invoke('offline-wikipedia:choose-file');
  assert.equal(canceled.ok, true);
  assert.equal(canceled.cancelled, true);
  assert.equal(settings.zimPath, 'G:\\Wikipedia\\old.zim');

  // chooseFile with valid .zim updates saved path and syncs
  dialogResult = { canceled: false, filePaths: ['G:\\Wikipedia\\wikipedia_en_all_nopic_2026-06.zim'] };
  const picked = await invoke('offline-wikipedia:choose-file');
  assert.equal(picked.ok, true);
  assert.equal(picked.zimPath, 'G:\\Wikipedia\\wikipedia_en_all_nopic_2026-06.zim');

  // install requires exact { confirmed: true } and starts non-blocking so Cancel works
  const unconfirmed = await invoke('offline-wikipedia:install', {});
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.reason, 'opt_in_required');

  const installed = await invoke('offline-wikipedia:install', { confirmed: true });
  assert.equal(installed.ok, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.getState().plan.installed, true);

  // retry & cancel succeed
  const retried = await invoke('offline-wikipedia:retry');
  assert.equal(retried.ok, true);

  const cancelledInstall = await invoke('offline-wikipedia:cancel');
  assert.equal(cancelledInstall.ok, true);
  assert.equal(installer.cancelled, 1);
});

test('startOfflineWikipedia pushes offlineWikipedia.onChanged on state and localOnly changes', async (t) => {
  const configEmitter = new EventEmitter();
  let configState = { wikipedia: { enabled: false, zimPath: '' }, offlineIntelligence: { mode: 'hybrid' } };
  configEmitter.getState = () => configState;

  const pushed = [];
  const serviceStub = {
    featureFlags: { offline_wikipedia: true },
    configService: configEmitter,
    options: { userDataPath: require('node:os').tmpdir() },
    refreshManagedConfig: async () => {},
  };

  const wiki = startOfflineWikipedia({
    service: serviceStub,
    sendBridgeEvent: (channel, payload) => pushed.push([channel, payload]),
    createManager: () => ({
      getStatus: () => ({ state: 'stopped', lastError: '', baseUrl: '', facts: null }),
      ensureRunning: async () => {},
      stop: async () => {},
      stopSync: () => {},
      whileStopped: async (fn) => fn(),
    }),
    installerOptions: { platform: 'win32', arch: 'x64' },
  });
  t.after(() => wiki?.dispose());

  await new Promise((resolve) => setImmediate(resolve));
  const initialCount = pushed.length;

  configState = { wikipedia: { enabled: false, zimPath: '' }, offlineIntelligence: { mode: 'local_only' } };
  configEmitter.emit('changed', configState);
  assert.ok(pushed.length > initialCount, 'toggling localOnly emits offlineWikipedia.onChanged');
  assert.equal(pushed.at(-1)[0], 'offlineWikipedia.onChanged');
  assert.equal(pushed.at(-1)[1].localOnly, true);

  // Disposing detaches the configService listener
  const countAfterDispose = pushed.length;
  wiki.dispose();
  configState = { wikipedia: { enabled: false, zimPath: '' }, offlineIntelligence: { mode: 'hybrid' } };
  configEmitter.emit('changed', configState);
  assert.equal(pushed.length, countAfterDispose);
});
