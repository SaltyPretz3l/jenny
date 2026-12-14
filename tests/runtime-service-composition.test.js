'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createPreWindowCoreServices } = require('../services/main/runtime-service-composition');
const { createPostWindowRuntimeServices } = require('../services/main/runtime-service-composition-post-window');
const {
  createStatsWatchCadence,
  STATS_WATCHED_INTERVAL_MS,
  STATS_IDLE_INTERVAL_MS,
} = require('../services/main/stats-watch-cadence');

// main.js runs the two phases apart (the second at navigation commit); these tests run them back to back.
function createRuntimeServicesWithDeps(deps) {
  const core = createPreWindowCoreServices(deps);
  return createPostWindowRuntimeServices({ ...deps, core });
}

// Build a self-contained dependency bundle for the composition root. Every
// callback records its invocations so the test can assert on real delegation
// (not just "it didn't throw"). The caller is responsible for cleaning up the
// temp userData dir and stopping any timers via the returned `cleanup`.
function buildDeps({
  systemArch = '',
  platform = process.platform,
  appLocale,
  initialShellConfig,
} = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-rsc-test-'));
  if (initialShellConfig) {
    fs.writeFileSync(
      path.join(tmpDir, 'shell-config.json'),
      JSON.stringify(initialShellConfig),
      'utf8'
    );
  }
  const calls = {
    coreLoggingReady: [],
    gpuMemoryReset: [],
    bridgeEvents: [],
    gpuMemorySamples: [],
    gpuRefreshes: [],
  };
  const screen = {
    on() {},
    removeListener() {},
    getAllDisplays: () => [],
    getPrimaryDisplay: () => ({
      workArea: { x: 0, y: 0, width: 1600, height: 900 },
      bounds: { x: 0, y: 0, width: 1600, height: 900 },
    }),
  };
  const deps = {
    app: {
      getPath: () => tmpDir,
      ...(appLocale === undefined ? {} : { getLocale: () => appLocale }),
    },
    BrowserWindow: class {
      constructor() {}
    },
    nativeImage: {},
    powerMonitor: { on() {}, removeListener() {} },
    screen,
    shell: { openPath: async () => {}, showItemInFolder: () => {} },
    processRef: { ...process, env: { ...process.env }, platform, resourcesPath: '' },
    rootDir: process.cwd(),
    systemArch,
    onCoreLoggingReady: (arg) => {
      calls.coreLoggingReady.push(arg);
    },
    onGpuMemoryReset: (sample) => {
      calls.gpuMemoryReset.push(sample);
    },
    sendBridgeEvent: (event, payload) => {
      calls.bridgeEvents.push([event, payload]);
    },
    log: () => {},
    getCurrentSystemStatsPayload: () => ({ cpu: 0 }),
    refreshGpuMemorySample: async (options) => {
      calls.gpuRefreshes.push(options || {});
      return null;
    },
    createUnavailableGpuMemorySample: (opts) => {
      const sample = { src: opts };
      calls.gpuMemorySamples.push(sample);
      return sample;
    },
  };
  return { deps, calls, tmpDir };
}

function makeContext(t, options) {
  const { deps, calls, tmpDir } = buildDeps(options);
  const services = createRuntimeServicesWithDeps(deps);
  t.after(() => {
    try {
      if (services.systemStats && typeof services.systemStats.stop === 'function') {
        services.systemStats.stop();
      }
    } catch {
      // best-effort timer shutdown
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  });
  return { services, calls };
}

test('canonical log append broadcasts exactly one diagnostics entry', async (t) => {
  const { services, calls } = makeContext(t);
  const before = calls.bridgeEvents.length;
  const entry = services.logStore.append({ level: 'INFO', event: 'electron.test', message: 'one entry' });
  await services.processLogWriter.flush();
  assert.deepEqual(calls.bridgeEvents.slice(before), [['diagnostics.logs.onEntry', entry]]);
});

test('onGpuMemoryReset is invoked exactly once during composition', (t) => {
  const { calls } = makeContext(t);
  assert.equal(calls.gpuMemoryReset.length, 1);
});

test('non-arm path resets gpu memory with the unavailable sample (no source tag)', (t) => {
  const { calls } = makeContext(t);
  // GPU telemetry is supported, so createUnavailableGpuMemorySample() is called
  // with NO argument -> { src: undefined }. The reset receives that
  // exact object.
  assert.equal(calls.gpuMemorySamples.length, 1);
  assert.deepEqual(calls.gpuMemoryReset[0], { src: undefined });
  assert.equal(calls.gpuMemoryReset[0], calls.gpuMemorySamples[0]);
});

test('darwin arm64 initial sample does not use arm_fallback', (t) => {
  const { calls } = makeContext(t, { systemArch: 'arm64', platform: 'darwin' });
  assert.deepEqual(calls.gpuMemoryReset[0], { src: undefined });
});

test('win32 arm64 initial sample uses arm_fallback', (t) => {
  const { calls } = makeContext(t, { systemArch: 'arm64', platform: 'win32' });
  assert.deepEqual(calls.gpuMemoryReset[0], { src: { source: 'arm_fallback' } });
});

test('onCoreLoggingReady is invoked exactly once with logStore + processLogWriter', (t) => {
  const { calls } = makeContext(t);
  assert.equal(calls.coreLoggingReady.length, 1);
  const published = calls.coreLoggingReady[0];
  assert.ok(published && typeof published === 'object');
  assert.ok(published.logStore, 'logStore must be published to the caller');
  assert.ok(published.processLogWriter, 'processLogWriter must be published');
});

test('published core logging objects are the same instances returned in the bundle', (t) => {
  const { services, calls } = makeContext(t);
  const published = calls.coreLoggingReady[0];
  // The factory must hand the caller the SAME logStore/processLogWriter it
  // exposes in the returned bundle -- not fresh copies.
  assert.equal(published.logStore, services.logStore);
  assert.equal(published.processLogWriter, services.processLogWriter);
});

test('desktop notifier is composed onto systemStats and exposed in the bundle', (t) => {
  const { services } = makeContext(t);
  const notifier = services.systemStats.desktopNotifier;
  assert.equal(typeof notifier?.notify, 'function');
  assert.equal(typeof notifier?.stop, 'function');
  assert.equal(services.desktopNotifier, notifier);
  // Under plain node there is no Electron ipcMain/Notification: start() and a
  // notify call must stay inert instead of throwing.
  assert.equal(notifier.notify({ category: 'replies', key: 'k', title: 'Reply ready' }), false);
  assert.doesNotThrow(() => notifier.stop());
});

test('returned bundle exposes the documented service keys with object values', (t) => {
  const { services } = makeContext(t);
  const representative = [
    'toolExecutor',
    'shellConfigService',
    'i18nMain',
    'updateService',
    'setupService',
    'skillsService',
    'systemStats',
    'worktreeService',
    'windowStateService',
    'workspaceIdeSnapshotStore',
  ];
  for (const key of representative) {
    assert.equal(
      typeof services[key],
      'object',
      `expected services.${key} to be an object`
    );
    assert.ok(services[key], `expected services.${key} to be non-null`);
  }
  // usageHistory is documented as object-or-null; construction succeeds here
  // so it must be a real object, never undefined.
  assert.notEqual(typeof services.usageHistory, 'undefined');
  assert.ok(services.usageHistory);
  // Function members of the public surface must be wired too.
  assert.equal(typeof services.buildEffectiveFeatureFlags, 'function');
  assert.equal(typeof services.refreshElectronToolRegistry, 'function');
});

test('fresh install maps a non-English app locale into shell config', (t) => {
  const { services } = makeContext(t, { appLocale: 'ja-JP' });

  assert.equal(services.shellConfigService.getUiLanguage(), 'ja');
  assert.equal(services.i18nMain.locale(), 'ja');
});

test('existing install does not replace the configured UI language from the app locale', (t) => {
  const { services } = makeContext(t, {
    appLocale: 'ja-JP',
    initialShellConfig: { version: 52 },
  });

  assert.equal(services.shellConfigService.getUiLanguage(), 'en');
  assert.equal(services.i18nMain.locale(), 'en');
});

test('fresh install leaves English as the UI language for an English app locale', (t) => {
  const { services } = makeContext(t, { appLocale: 'en-US' });

  assert.equal(services.shellConfigService.getUiLanguage(), 'en');
  assert.equal(services.i18nMain.locale(), 'en');
});

test('updateService "changed" event delegates to sendBridgeEvent("updates.onChanged")', (t) => {
  const { services, calls } = makeContext(t);
  const before = calls.bridgeEvents.length;
  services.updateService.emit('changed', { v: 1 });
  const emitted = calls.bridgeEvents.slice(before);
  assert.deepEqual(emitted, [['updates.onChanged', { v: 1 }]]);
});

test('setupService "model-pull-progress" delegates to sendBridgeEvent("setup.onModelPullProgress")', (t) => {
  const { services, calls } = makeContext(t);
  const before = calls.bridgeEvents.length;
  services.setupService.emit('model-pull-progress', { p: 2 });
  const emitted = calls.bridgeEvents.slice(before);
  assert.deepEqual(emitted, [['setup.onModelPullProgress', { p: 2 }]]);
});

test('ollamaInstallService "install-progress" delegates to sendBridgeEvent("setup.onOllamaInstallProgress")', (t) => {
  const { services, calls } = makeContext(t);
  const before = calls.bridgeEvents.length;
  services.ollamaInstallService.emit('install-progress', { pct: 42 });
  const emitted = calls.bridgeEvents.slice(before);
  assert.deepEqual(emitted, [['setup.onOllamaInstallProgress', { pct: 42 }]]);
});

// W7a-S5: a persisted *_inspect deny pruned by ToolPermissionStore at
// construction must flow into shell config as tools.richFiles=false (the
// per-type denial is inexpressible after the read_file fold; disabling the
// folded capability is the honest non-widening fallback).
test('a pruned *_inspect deny turns the rich-files toggle off in shell config', (t) => {
  const { deps, tmpDir } = buildDeps();
  fs.writeFileSync(
    path.join(tmpDir, 'tool-permissions.json'),
    JSON.stringify({
      version: 1,
      legacy_policies: { image_inspect: 'deny' },
      rules: [],
    }),
    'utf8'
  );
  const services = createRuntimeServicesWithDeps(deps);
  t.after(() => {
    try { services.systemStats?.stop?.(); } catch { /* best-effort */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  });
  assert.equal(services.shellConfigService.getState().tools.richFiles, false);
});

test('without an *_inspect deny the rich-files toggle keeps its default', (t) => {
  const { deps, tmpDir } = buildDeps();
  fs.writeFileSync(
    path.join(tmpDir, 'tool-permissions.json'),
    JSON.stringify({
      version: 1,
      legacy_policies: { browser_eval: 'deny', read_file: 'auto' },
      rules: [],
    }),
    'utf8'
  );
  const services = createRuntimeServicesWithDeps(deps);
  t.after(() => {
    try { services.systemStats?.stop?.(); } catch { /* best-effort */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  });
  assert.equal(services.shellConfigService.getState().tools.richFiles, true);
});

test('a corrupt permission file logs the deny-all fallback through the composition logger', (t) => {
  const { deps, tmpDir } = buildDeps();
  const logged = [];
  deps.log = (level, event, details) => logged.push({ level, event, details });
  fs.writeFileSync(path.join(tmpDir, 'tool-permissions.json'), '{not json', 'utf8');
  const services = createRuntimeServicesWithDeps(deps);
  t.after(() => {
    try { services.systemStats?.stop?.(); } catch { /* best-effort */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  });
  const entry = logged.find((candidate) => candidate.event === 'permission_store.read_only');
  assert.equal(entry?.level, 'WARN');
  assert.equal(entry.details.reason, 'unreadable_or_corrupt');
});

// Top chrome (area 1, 2026-09-29): nothing on screen, nothing sampled.
test('the stats monitor pauses while the window is hidden or minimised and resumes with a fresh tick', (t) => {
  const { services, calls } = makeContext(t);
  const stats = services.systemStats;
  const pause = stats.visibilityPause;
  assert.ok(pause && typeof pause.setVisible === 'function');
  const ticks = () => calls.bridgeEvents.filter(([event]) => event === 'system.onStats').length;

  stats.start();
  assert.ok(stats.timer, 'running');
  pause.setVisible(false);
  assert.equal(stats.timer, null, 'paused while hidden or minimised');
  stats.start();
  assert.equal(stats.timer, null, 'a start while hidden stays paused');

  const before = ticks();
  pause.setVisible(true);
  assert.ok(stats.timer, 'resumed on show / restore');
  assert.equal(ticks(), before + 1, 'one immediate tick so the read-out catches up');
  pause.setVisible(true);
  assert.equal(ticks(), before + 1, 'an unchanged visibility is a no-op');

  stats.stop();
  pause.setVisible(false);
  assert.equal(services.skillsService._windowVisible, false, 'the skills folder poll follows the same signal');
  pause.setVisible(true);
  assert.equal(stats.timer, null, 'a show after stop never restarts a stopped monitor');
  assert.equal(services.skillsService._windowVisible, true);
});

test('the CPU/RAM tick runs at 2 s only while a renderer watcher shows the numbers, else 15 s', (t) => {
  const { services, calls } = makeContext(t);
  const stats = services.systemStats;
  const cadence = stats.watchCadence;
  const ticks = () => calls.bridgeEvents.filter(([event]) => event === 'system.onStats').length;
  assert.equal(stats.intervalMs, STATS_IDLE_INTERVAL_MS, 'idle at boot: the read-out is off by default');

  stats.start();
  const idleTimer = stats.timer;
  const before = ticks();
  assert.equal(cadence.setWatched('titlebar', true), true);
  assert.equal(stats.intervalMs, STATS_WATCHED_INTERVAL_MS);
  assert.notEqual(stats.timer, idleTimer, 'the running timer is re-armed at the new rate');
  assert.equal(ticks(), before + 1, 'one immediate tick so the watcher does not wait out the idle interval');

  cadence.setWatched('popover', true);
  cadence.setWatched('titlebar', false);
  assert.equal(stats.intervalMs, STATS_WATCHED_INTERVAL_MS, 'the popover still watches');
  assert.equal(ticks(), before + 1, 'no extra tick while already watched');
  cadence.setWatched('popover', false);
  assert.equal(stats.intervalMs, STATS_IDLE_INTERVAL_MS, 'last watcher gone: slow again');
  assert.equal(cadence.setWatched('', true), false, 'an unnamed source is ignored');

  stats.stop();
  stats.visibilityPause.setVisible(false);
  const reads = calls.gpuRefreshes.length;
  cadence.setWatched('titlebar', true);
  assert.equal(stats.timer, null, 'a watcher never restarts a stopped or hidden monitor');
  assert.equal(ticks(), before + 1, 'and emits nothing while it is not running');
  assert.equal(calls.gpuRefreshes.length, reads, 'nor reads the card');
});

// Row 194 C12 (owner decision 2026-11-23): the card is read only while someone looks or a local model writes.
test('no watcher, no generation: the tick never reads the graphics card', (t) => {
  const { services, calls } = makeContext(t);
  const stats = services.systemStats;
  stats.start();
  const ticks = () => calls.bridgeEvents.filter(([event]) => event === 'system.onStats').length;
  const before = ticks();
  stats.emit('stats', stats.sample());
  stats.emit('stats', stats.sample());
  assert.equal(ticks(), before + 2, 'CPU and RAM still reach the title bar on the slow tick');
  assert.deepEqual(calls.gpuRefreshes, [], 'the card is not read');
});

test('a watcher arrives: one read at once, then the tick reads while watched and stops when the last leaves', (t) => {
  const { services, calls } = makeContext(t);
  const stats = services.systemStats;
  const cadence = stats.watchCadence;
  stats.start();
  cadence.setWatched('popover', true);
  assert.deepEqual(calls.gpuRefreshes, [{ force: true }], 'one forced read when the first watcher arrives');
  cadence.setWatched('titlebar', true);
  assert.equal(calls.gpuRefreshes.length, 1, 'a second watcher adds no read');
  stats.emit('stats', stats.sample());
  assert.deepEqual(calls.gpuRefreshes[1], {}, 'the watched tick takes the throttled read');
  cadence.setWatched('popover', false);
  cadence.setWatched('titlebar', false);
  stats.emit('stats', stats.sample());
  assert.equal(calls.gpuRefreshes.length, 2, 'last watcher gone: no more reads');
});

test('a local generation starts: one read at once; it ends, a cloud engine and a stopped chat read nothing', (t) => {
  const { EventEmitter } = require('events');
  const { deps, calls, tmpDir } = buildDeps();
  const backend = Object.assign(new EventEmitter(), { activeStreams: new Map(), currentEngineType: 'openai-compatible' });
  const services = createRuntimeServicesWithDeps({ ...deps, getBackendService: () => backend });
  const stats = services.systemStats;
  t.after(() => { stats.stop(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  stats.start();
  stats.emit('stats', stats.sample()); // the first tick finds the backend and listens to its chat stream
  assert.deepEqual(calls.gpuRefreshes, []);

  backend.activeStreams.set('s1', {});
  backend.emit('chat-stream', { type: 'started' });
  assert.deepEqual(calls.gpuRefreshes, [{ force: true }], 'one forced read when generation starts');
  backend.emit('chat-stream', { type: 'delta' });
  assert.equal(calls.gpuRefreshes.length, 1, 'later events of the same generation add none');
  stats.emit('stats', stats.sample());
  assert.equal(calls.gpuRefreshes.length, 2, 'the slow tick reads the card while it writes');

  backend.activeStreams.delete('s1');
  backend.emit('chat-stream', { type: 'done' });
  stats.emit('stats', stats.sample());
  assert.equal(calls.gpuRefreshes.length, 2, 'generation ended: no more reads');

  backend.currentEngineType = 'api-provider';
  backend.activeStreams.set('s2', {});
  backend.emit('chat-stream', { type: 'started' });
  stats.emit('stats', stats.sample());
  assert.equal(calls.gpuRefreshes.length, 2, 'a cloud generation does not wake the card');
  backend.activeStreams.set('s3', { engineType: 'openai-compatible' });
  backend.emit('chat-stream', { type: 'started' });
  assert.equal(calls.gpuRefreshes.length, 3, 'a Default chat on a local engine wakes the card under a cloud engine');
  backend.activeStreams.delete('s3');
  backend.emit('chat-stream', { type: 'done' });
});

test('createStatsWatchCadence re-times a bare monitor without a pause wrapper', () => {
  const emitted = [];
  const monitor = { intervalMs: 2000, timer: null, setIntervalMs(ms) { this.intervalMs = ms; }, emit: (...a) => emitted.push(a), sample: () => ({ cpuPercent: 1 }) };
  const cadence = createStatsWatchCadence(monitor, { watchedMs: 2000, idleMs: 15000 });
  assert.equal(monitor.intervalMs, 15000);
  monitor.timer = {};
  cadence.setWatched('titlebar', true);
  assert.equal(monitor.intervalMs, 2000);
  assert.deepEqual(emitted, [['stats', { cpuPercent: 1 }, { resume: true }]]);
  assert.deepEqual(cadence.sources(), ['titlebar']);
  assert.equal(cadence.isWanted(), true);
  cadence.setWatched('titlebar', false);
  assert.equal(cadence.isWanted(), false);
  cadence.setGenerating(true);
  assert.equal(cadence.isWanted(), true, 'a local generation wants the card without a watcher');
  assert.equal(monitor.intervalMs, 15000, 'but keeps the slow CPU/RAM interval');
});

// Row 100 P2: the session directory reads `waiting_for` from the session runtime's wait notices,
// not from the runtime application service that its `runtime` getter returns.
test('the session directory reaches the session runtime wait notices for waiting_for', (t) => {
  const { deps, tmpDir } = buildDeps();
  const work = { work_id: 'w1', session_id: 'b', status: 'paused', updated_at: '2026-11-02T10:00:00.000Z' };
  const chat = (id, extra = {}) => ({ id, project_id: 'p', title: `Chat ${id}`, session_type: 'chat', updated_at: work.updated_at, ...extra });
  const backend = {
    sessionStore: { listSessionRecords: () => [chat('a', { session_role: 'primary' }), chat('b'), chat('c')] },
    runtimeApplicationService: { getSnapshot: () => ({ ok: true, work: [work], next_cursor: null }) },
    sessionRuntime: { waitNotices: { waitFor: (id) => (id === 'w1' ? { what: 'tests', holder: 'chat', session_id: 'c',
      command: 'npm test', pid: 7, count: 1, since: work.updated_at } : null) } },
    featureFlags: {},
  };
  const services = createRuntimeServicesWithDeps({ ...deps, getBackendService: () => backend });
  t.after(() => { services.systemStats?.stop?.(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const directory = services.toolExecutor._sessionDirectoryService();
  const row = directory.list({ callerSessionId: 'a', scope: 'all' }).rows.find((entry) => entry.session_id === 'b');
  assert.equal(row.status, 'queued');
  assert.deepEqual([row.waiting_for?.holder, row.waiting_for?.title], ['chat', 'Chat c']);
});

test('the usage history prices an API-provider turn from the configured instance and the bundled catalog', (t) => {
  const { services } = makeContext(t, {
    initialShellConfig: {
      apiProviders: {
        instances: [{
          id: 'anth',
          presetId: 'anthropic-api',
          label: 'Anthropic',
          models: [{ id: 'claude-sonnet-5-5', enabled: true }],
        }],
      },
    },
  });
  const turn = (model, streamId) => services.usageHistory.recordTurnUsage('session-a', {
    input_tokens: 1000,
    output_tokens: 100,
    total_tokens: 1100,
    provider: 'api-provider',
    model,
    cost_source: 'unavailable',
    cost_usd: null,
  }, { streamId });
  turn('api-provider/anth/claude-sonnet-5-5', 'priced');
  turn('api-provider/missing/claude-sonnet-5-5', 'unknown-instance');
  const rows = new Map(services.usageHistory.getSnapshot().recent_turns.map((row) => [row.stream_id, row]));
  assert.equal(rows.get('priced').cost_source, 'estimated');
  assert.ok(rows.get('priced').cost_usd > 0);
  assert.equal(rows.get('unknown-instance').cost_source, 'unavailable');
  assert.equal(rows.get('unknown-instance').cost_usd, null);
});

// Row 236 W1.3: only the pre-window core's modules load with the composition module.
test('requiring the composition module loads no post-window service module', () => {
  const { execFileSync } = require('child_process');
  const root = path.resolve(__dirname, '..');
  // attachment-asset-store is left out: shell-config-service (a core module) reaches it through attachment-service.
  const phase2 = [
    'artifact-workspace-service', 'automation-service', 'browser-session-service',
    'usage-history-service', 'mcp-discovery-service', 'personality-workspace-service', 'setup-service',
    'ollama-install-service', 'rea-install-service', 'system-stats', 'update-service', 'github-release-client',
    'workspace-ide-snapshot-store', 'workspace-presentation-service', 'worktree-service',
    'worktree-registry-service', 'skills-service', 'knowledge-service', 'tools/index', 'feature-settings-service',
    'backend/api-provider-spend', 'main/desktop-notifier', 'main/reminder-notifier', 'main/unattended-guard',
    'main/stats-watch-cadence',
  ].map((name) => `services/${name}.js`);
  const script = `require(${JSON.stringify(path.join(root, 'services/main/runtime-service-composition.js'))});`
    + 'console.log(JSON.stringify(Object.keys(require.cache)));';
  const loaded = new Set(JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: root, encoding: 'utf8' }))
    .map((file) => path.relative(root, file).split(path.sep).join('/')));
  assert.deepEqual(phase2.filter((file) => loaded.has(file)), []);
  assert.ok(loaded.has('services/process-log-writer.js'), 'the pre-window core modules do load');
});

const OLD_COMPOSITION_KEYS = [
  'attachmentAssetStore', 'artifactService', 'automationService', 'browserSessionService', 'buildEffectiveFeatureFlags',
  'i18nMain', 'usageHistory', 'knowledgeService', 'logStore', 'mcpDiscoveryService', 'personalityWorkspace',
  'processLogWriter', 'refreshElectronToolRegistry', 'ollamaInstallService', 'reaInstallService', 'setupService',
  'shellConfigService', 'skillsService', 'systemStats', 'reminderNotifier', 'desktopNotifier', 'unattendedGuard',
  'toolExecutor', 'toolPermissionStore', 'updateService', 'windowStateDisplayUnsubscribe', 'windowStateService',
  'workspaceIdeSnapshotStore', 'workspacePresentationService', 'worktreeService',
];

test('the pre-window core builds six services and the post-window factory returns every key the single factory did', (t) => {
  const { deps, tmpDir } = buildDeps();
  const core = createPreWindowCoreServices(deps);
  assert.deepEqual(Object.keys(core).sort(), [
    'i18nMain', 'logStore', 'processLogWriter', 'shellConfigService', 'windowStateDisplayUnsubscribe',
    'windowStateService', 'windowVisibility',
  ], 'the core is the six services plus the window-state display unsubscribe handle');
  const services = createPostWindowRuntimeServices({ ...deps, core });
  t.after(() => {
    try { services.systemStats?.stop?.(); } catch { /* best-effort */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  });
  for (const key of OLD_COMPOSITION_KEYS) assert.ok(key in services, `the post-window bundle keeps ${key}`);
  for (const key of Object.keys(core)) assert.equal(services[key], core[key], `${key} is the core instance, not a copy`);
});

test('the post-window factory fails fast, with a clear message, when the core was not built first', () => {
  assert.throws(() => createPostWindowRuntimeServices({}), /run createPreWindowCoreServices first/);
  assert.throws(() => createPostWindowRuntimeServices({ core: { shellConfigService: {} } }), /pre-window core services/);
});

test('the visibility hook built before the window drives the services built after it', (t) => {
  const { deps, tmpDir } = buildDeps();
  const core = createPreWindowCoreServices(deps);
  core.windowVisibility.setVisible(false); // hidden before the post-window services exist
  const services = createPostWindowRuntimeServices({ ...deps, core });
  t.after(() => {
    try { services.systemStats?.stop?.(); } catch { /* best-effort */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  });
  assert.equal(services.skillsService._windowVisible, false, 'a window hidden at construction starts the skills watchers paused');
  services.systemStats.start();
  assert.equal(services.systemStats.timer, null, 'and the stats monitor paused');

  core.windowVisibility.setVisible(true);
  assert.ok(services.systemStats.timer, 'a show restarts the monitor');
  assert.equal(services.skillsService._windowVisible, true);
  assert.equal(core.windowVisibility.isVisible(), true);
});

test('the update service reaches the window exit guard that is registered after composition', (t) => {
  const calls = [];
  let guard = null;
  const { deps, tmpDir } = buildDeps();
  const core = createPreWindowCoreServices(deps);
  const services = createPostWindowRuntimeServices({ ...deps, core, getWindowExitGuard: () => guard });
  t.after(() => {
    try { services.systemStats?.stop?.(); } catch { /* best-effort */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  });
  assert.doesNotThrow(() => services.updateService.authorizeQuit(), 'no guard yet: a no-op');
  guard = { authorizeNextQuit: () => calls.push('authorize'), revokeQuitAuthorization: () => calls.push('revoke') };
  services.updateService.authorizeQuit();
  services.updateService.revokeQuitAuthorization();
  assert.deepEqual(calls, ['authorize', 'revoke']);
});
