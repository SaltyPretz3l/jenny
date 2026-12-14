'use strict';

// new-test-file: model-level coverage moved off the retired Ollama gate (row 191 C9)

const test = require('node:test');
const assert = require('node:assert/strict');

const { createModel } = require('../renderer/features/setup-scenes/ollama-setup-model');

const NOT_INSTALLED = { installed: false, running: false, version: '' };
const RUNNING = { installed: true, running: true, version: '0.30.10', versionSupported: true };
const EXE_PLAN = { available: true, url: 'https://example.test/OllamaSetup.exe', sha256: 'abc' };

function settle() {
  return new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
}

async function waitFor(check, label, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeModel(t, options = {}) {
  const logs = [];
  const changes = [];
  const setupService = {
    detectOllama: async () => ({ ...NOT_INSTALLED }),
    getOllamaInstallPlan: async () => ({ available: false, manualFallbackUrl: 'https://ollama.com/download' }),
    ...(options.setupService || {}),
  };
  const model = createModel({
    setupService,
    windowRef: options.windowRef || {},
    appendClientLog: (level, event, data) => logs.push({ level, event, data }),
    onChange: (kind) => changes.push(kind || 'view'),
  });
  model.start();
  t.after(() => model.dispose());
  return { model, view: model.view, logs, changes, setupService };
}

// Start an install the way the first-run row does: opt in, then install. Not awaited when the
// stubbed installOllama never settles.
function startInstall(h) {
  h.model.setOptIn(true);
  return h.model.install();
}

test('install supplies a requestId, adopts the bridge id, filters foreign progress, and cancels the same id', async (t) => {
  let progress = null;
  let installArgs = null;
  let cancelArgs = null;
  const h = makeModel(t, {
    setupService: {
      getOllamaInstallPlan: async () => ({ ...EXE_PLAN, sizeBytes: 900 * 1024 * 1024, manualFallbackUrl: 'https://ollama.com/download/windows' }),
      subscribeOllamaInstallProgress(callback) { progress = callback; return () => { progress = null; }; },
      async installOllama(args) {
        installArgs = args;
        return { requestId: 'bridge-install-id', status: 'running' };
      },
      async cancelOllamaInstall(args) {
        cancelArgs = args;
        return { cancelled: true, requestId: args.requestId };
      },
    },
  });
  await h.model.detect();
  assert.equal(h.view.phase, 'missingInstallable');

  await startInstall(h);

  assert.ok(installArgs && typeof installArgs.requestId === 'string' && installArgs.requestId.length > 0);
  assert.equal(installArgs.confirmed, true);
  assert.notEqual(installArgs.requestId, 'bridge-install-id');
  assert.equal(h.view.installRequestId, 'bridge-install-id', 'the bridge id replaces the locally generated one');
  assert.equal(typeof progress, 'function');

  progress({ requestId: installArgs.requestId, percent: 99, status: 'cancelled', summary: 'Foreign.' });
  assert.equal(h.view.phase, 'installing', 'progress for the superseded id is ignored');
  assert.equal(h.view.failure, null);
  assert.equal(h.view.progressPercent, 0);
  progress({ requestId: 'bridge-install-id', percent: 20, status: 'running', summary: 'Downloading Ollama…' });
  assert.equal(h.view.progressPercent, 20);
  assert.equal(h.view.progressLabel, 'Downloading Ollama…');
  assert.equal(h.changes.at(-1), 'progress', 'a progress tick asks only for a progress repaint');

  await h.model.cancelInstall();
  assert.deepEqual(cancelArgs, { requestId: 'bridge-install-id' });
  assert.equal(h.view.installRequestId, '');
  assert.equal(progress, null, 'a cancelled install drops its progress subscription');
});

test('the install plan keeps the Linux archive facts (format, install directory, checksum) the row words from', async (t) => {
  const h = makeModel(t, {
    setupService: {
      getOllamaInstallPlan: async () => ({
        available: true,
        url: 'https://example.test/ollama-linux-amd64.tar.zst',
        sizeBytes: 1433825108,
        sha256: 'abc123',
        format: 'tar.zst',
        installDir: '/home/tester/.local/share/jenny/ollama',
        manualFallbackUrl: 'https://ollama.com/download/linux',
      }),
    },
  });
  await h.model.detect();

  assert.equal(h.view.phase, 'missingInstallable');
  assert.equal(h.view.installPlan.url, 'https://example.test/ollama-linux-amd64.tar.zst');
  assert.equal(h.view.installPlan.format, 'tar.zst');
  assert.equal(h.view.installPlan.installDir, '/home/tester/.local/share/jenny/ollama');
  assert.equal(h.view.installPlan.sha256, 'abc123');
  assert.equal(h.view.installPlan.sizeBytes, 1433825108);
});

test('the install plan keeps the Windows installer facts, with no install directory', async (t) => {
  const h = makeModel(t, {
    setupService: {
      getOllamaInstallPlan: async () => ({
        available: true,
        url: 'https://example.test/OllamaSetup.exe',
        sizeBytes: 900 * 1024 * 1024,
        sha256: 'abc123',
        format: 'exe',
        installDir: '',
        manualFallbackUrl: 'https://ollama.com/download/windows',
      }),
    },
  });
  await h.model.detect();

  assert.equal(h.view.phase, 'missingInstallable');
  assert.equal(h.view.installPlan.url, 'https://example.test/OllamaSetup.exe');
  assert.equal(h.view.installPlan.format, 'exe');
  assert.equal(h.view.installPlan.installDir, '');
  assert.equal(h.view.installPlan.manualFallbackUrl, 'https://ollama.com/download/windows');
});

test('detection maps each reported state to one phase', async (t) => {
  const cases = [
    ['stopped', { installed: true, running: false, version: '0.30.10' }, { available: false }],
    ['running', { installed: true, running: true, version: '0.40.3', versionSupported: true }, { available: false }],
    ['upgradeRequired', { installed: true, running: true, version: '0.1.0', minimumVersion: '0.30.10', upgradeRequired: true }, EXE_PLAN],
    ['unverified', { installed: true, running: true, version: '0.30.10', versionSupported: false }, { available: false }],
    ['missingInstallable', NOT_INSTALLED, EXE_PLAN],
    ['missingManual', NOT_INSTALLED, { available: false, manualFallbackUrl: 'https://ollama.com/download/windows' }],
  ];
  for (const [phase, detected, plan] of cases) {
    const h = makeModel(t, { setupService: { detectOllama: async () => detected, getOllamaInstallPlan: async () => plan } });
    await h.model.detect();
    assert.equal(h.view.phase, phase, `detected ${JSON.stringify(detected)} should read as ${phase}`);
    assert.equal(h.view.ollama.version, detected.version);
  }
});

test('an install is refused until the explicit opt-in is set, and an upgrade needs it too', async (t) => {
  let installs = 0;
  const h = makeModel(t, {
    setupService: {
      detectOllama: async () => ({ installed: true, running: true, version: '0.1.0', minimumVersion: '0.30.10', upgradeRequired: true }),
      getOllamaInstallPlan: async () => ({ ...EXE_PLAN, sizeBytes: 200 * 1024 * 1024 }),
      installOllama: async () => { installs += 1; return { status: 'running' }; },
    },
  });
  await h.model.detect();
  assert.equal(h.view.phase, 'upgradeRequired');

  await h.model.install();
  assert.equal(installs, 0, 'no opt-in, no install');
  assert.equal(h.view.phase, 'upgradeRequired');

  h.model.setOptIn(true);
  assert.equal(h.view.optInInstall, true);
  await h.model.install();
  assert.equal(installs, 1);
});

test('install completion re-detects running Ollama without attempting a model pull', async (t) => {
  let detectCalls = 0;
  let progress = null;
  let installArgs = null;
  let pullCalls = 0;
  const h = makeModel(t, {
    setupService: {
      async detectOllama() {
        detectCalls += 1;
        return detectCalls === 1 ? { ...NOT_INSTALLED } : { ...RUNNING };
      },
      getOllamaInstallPlan: async () => ({ ...EXE_PLAN }),
      subscribeOllamaInstallProgress(callback) { progress = callback; return () => { progress = null; }; },
      installOllama(args) { installArgs = args; return new Promise(() => {}); },
      startOllamaPull() { pullCalls += 1; },
    },
  });
  await h.model.detect();

  void startInstall(h);
  await settle();
  progress({ requestId: installArgs.requestId, percent: 100, status: 'completed', summary: 'Installed.' });
  await waitFor(() => h.view.phase === 'running', 'running state after install');

  assert.equal(detectCalls, 2);
  assert.equal(h.view.ollama.version, '0.30.10');
  assert.equal(h.view.installRequestId, '');
  assert.equal(pullCalls, 0, 'the Ollama setup model must never pull a model');
});

test('install failure keeps its summary and manual fallback URL as raw facts', async (t) => {
  const h = makeModel(t, {
    setupService: {
      getOllamaInstallPlan: async () => ({ ...EXE_PLAN }),
      installOllama: async () => ({
        status: 'failed',
        summary: 'Ollama installed, but verification failed.',
        manualFallbackUrl: 'https://ollama.com/download/windows',
      }),
    },
  });
  await h.model.detect();
  await startInstall(h);

  assert.equal(h.view.phase, 'error');
  assert.deepEqual(h.view.failure, {
    kind: 'install',
    thrown: false,
    summary: 'Ollama installed, but verification failed.',
    error: '',
    code: '',
    manualFallbackUrl: 'https://ollama.com/download/windows',
  });
  assert.equal(h.view.installRequestId, '');
});

test('install failure with an empty summary keeps the error detail bounded to 240 characters (B5)', async (t) => {
  const h = makeModel(t, {
    setupService: {
      getOllamaInstallPlan: async () => ({ ...EXE_PLAN }),
      installOllama: async () => ({
        status: 'failed',
        code: 'request_failed',
        error: `disk full ${'x'.repeat(400)}`,
        manualFallbackUrl: 'https://ollama.com/download/windows',
      }),
    },
  });
  await h.model.detect();
  await startInstall(h);

  assert.equal(h.view.phase, 'error');
  assert.equal(h.view.failure.summary, '');
  assert.equal(h.view.failure.code, 'request_failed');
  assert.equal(h.view.failure.error.length, 240);
  assert.match(h.view.failure.error, /^disk full x/);
  assert.equal(h.view.failure.manualFallbackUrl, 'https://ollama.com/download/windows');
});

test('structured cancel failure keeps the install in progress and records the failure code', async (t) => {
  const h = makeModel(t, {
    setupService: {
      getOllamaInstallPlan: async () => ({ ...EXE_PLAN }),
      installOllama: () => new Promise(() => {}),
      cancelOllamaInstall: async () => ({ cancelled: false, code: 'termination_failed' }),
    },
  });
  await h.model.detect();
  void startInstall(h);
  await settle();
  const requestId = h.view.installRequestId;

  await h.model.cancelInstall();

  assert.equal(h.view.phase, 'installing');
  assert.equal(h.view.cancelFailed, true);
  assert.equal(h.view.cancelFailureCode, 'termination_failed');
  assert.equal(h.view.installRequestId, requestId, 'the install keeps its id so Retry cancel targets the same one');
});

test('a cancel refused after publish records already_published and leaves the install in progress', async (t) => {
  const h = makeModel(t, {
    setupService: {
      getOllamaInstallPlan: async () => ({ ...EXE_PLAN, format: 'tar.zst', installDir: '/home/user/.local/share/jenny/ollama' }),
      installOllama: () => new Promise(() => {}),
      cancelOllamaInstall: async () => ({ cancelled: false, code: 'already_published' }),
    },
  });
  await h.model.detect();
  void startInstall(h);
  await settle();

  await h.model.cancelInstall();

  assert.equal(h.view.phase, 'installing');
  assert.equal(h.view.cancelFailed, true);
  assert.equal(h.view.cancelFailureCode, 'already_published');
});

test('structured cancel success re-detects the current stopped state', async (t) => {
  let detectCalls = 0;
  const h = makeModel(t, {
    setupService: {
      async detectOllama() {
        detectCalls += 1;
        return detectCalls === 1 ? { ...NOT_INSTALLED } : { installed: true, running: false, version: '0.30.10' };
      },
      getOllamaInstallPlan: async () => ({ ...EXE_PLAN }),
      installOllama: () => new Promise(() => {}),
      cancelOllamaInstall: async () => ({ cancelled: true }),
    },
  });
  await h.model.detect();
  void startInstall(h);
  await settle();

  await h.model.cancelInstall();

  assert.equal(detectCalls, 2);
  assert.equal(h.view.phase, 'stopped');
  assert.equal(h.view.cancelFailed, false);
  assert.equal(h.view.cancelFailureCode, '');
  assert.equal(h.view.installRequestId, '');
});

test('a tray remediation runs its bridge method and re-detects; a failed one logs and does not', async (t) => {
  let detectCalls = 0;
  const calls = [];
  const tray = {
    status: async () => ({ ok: true, supported: true, detected: true, trayProcesses: ['ollama tray'], startupShortcuts: [] }),
    quitTrayApp: async () => { calls.push('quitTrayApp'); },
    disableStartupShortcut: async () => { calls.push('disableStartupShortcut'); },
    restartEngine: async () => { calls.push('restartEngine'); throw new Error('engine busy'); },
  };
  const h = makeModel(t, {
    windowRef: { jennyShell: { ollamaTray: tray } },
    setupService: {
      detectOllama: async () => { detectCalls += 1; return { installed: true, running: true, version: '0.30.10' }; },
    },
  });
  await h.model.detect();
  assert.equal(h.view.trayStatus.detected, true, 'the tray status is kept for the row to word');
  assert.equal(detectCalls, 1);

  await h.model.remediateTray('quitTrayApp');
  await waitFor(() => detectCalls === 2, 're-detect after quitting the tray app');
  await h.model.remediateTray('disableStartupShortcut');
  await waitFor(() => detectCalls === 3, 're-detect after disabling the startup shortcut');
  assert.deepEqual(calls, ['quitTrayApp', 'disableStartupShortcut']);

  await h.model.remediateTray('restartEngine');
  await settle();
  assert.deepEqual(calls, ['quitTrayApp', 'disableStartupShortcut', 'restartEngine']);
  assert.equal(detectCalls, 3, 'a failed remediation does not re-detect');
  assert.deepEqual(h.logs.map((entry) => [entry.event, entry.data.action]), [['setup.ollama_tray_remediation_failed', 'restartEngine']]);

  await h.model.remediateTray('notABridgeMethod');
  assert.equal(detectCalls, 3, 'an unknown method does nothing');
});

test('overlapping re-detects discard the superseded first result', async (t) => {
  let resolveFirst;
  const firstDetection = new Promise((resolve) => { resolveFirst = resolve; });
  let detectCalls = 0;
  const h = makeModel(t, {
    setupService: {
      detectOllama() {
        detectCalls += 1;
        return detectCalls === 1 ? firstDetection : Promise.resolve({ installed: true, running: true, version: '0.30.10' });
      },
    },
  });
  const first = h.model.detect();
  await Promise.resolve();

  await h.model.detect();
  assert.equal(h.view.phase, 'running');
  resolveFirst({ ...NOT_INSTALLED });
  await first;
  await settle();

  assert.equal(detectCalls, 2);
  assert.equal(h.view.phase, 'running', 'the late first result does not overwrite the second');
  assert.equal(h.view.ollama.installed, true);
});

test('dispose during detection suppresses the pending continuation and any later change', async (t) => {
  let resolveDetection;
  const detection = new Promise((resolve) => { resolveDetection = resolve; });
  const h = makeModel(t, { setupService: { detectOllama: () => detection } });
  const pending = h.model.detect();
  await Promise.resolve();
  const changesAtDispose = h.changes.length;
  assert.equal(h.view.phase, 'checking');
  h.model.dispose();

  resolveDetection({ installed: true, running: true, version: 'late' });
  await pending;
  await settle();

  assert.equal(h.view.phase, 'checking');
  assert.equal(h.view.ollama.version, '');
  assert.equal(h.changes.length, changesAtDispose, 'no change is announced after dispose');
});
