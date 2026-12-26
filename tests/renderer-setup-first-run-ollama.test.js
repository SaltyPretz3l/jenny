'use strict';

// new-test-file: the first-run sheet's Ollama row (row 191 C5) is a new surface; it shares the
// Ollama setup model with the engine gate but has its own states, markup and route contract.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createRoute } = require('../renderer/features/setup-scenes/first-run-route-ollama');

const GB = 1024 * 1024 * 1024;
const PLAN = {
  available: true,
  url: 'https://example.test/OllamaSetup.exe',
  sizeBytes: 1.2 * GB,
  sha256: 'abc',
  manualFallbackUrl: 'https://ollama.com/download/windows',
};
const RUNNING = { installed: true, running: true, version: '0.30.10', versionSupported: true };
const HARDWARE_12GB = { gpu: { type: 'cuda', name: 'Test GPU', vramMb: 12288 } };
const RECOMMENDATIONS = [
  { modelId: 'qwen3:8b', pullTag: 'qwen3:8b', displayName: 'Qwen3 8B', recommended: true, fitsInVram: true, vramRequiredMb: 8000, downloadSizeMb: 5325 },
  { modelId: 'llama3.2:3b', pullTag: 'llama3.2:3b', displayName: 'Llama 3.2 3B', recommended: false, fitsInVram: true, vramRequiredMb: 3000, downloadSizeMb: 2048 },
  { modelId: 'qwen3:32b', pullTag: 'qwen3:32b', displayName: 'Qwen3 32B', recommended: false, fitsInVram: false, vramRequiredMb: 24000, downloadSizeMb: 20480 },
];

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

function makeRoute(t, options = {}) {
  const dom = new JSDOM('<!doctype html><div id="host"></div>');
  const calls = { install: [], cancelInstall: [], pull: [], cancelPull: [], persist: [], markStep: [], opened: [], changes: 0 };
  const hooks = { install: null, pull: null };
  const models = options.models || [];
  dom.window.jennyShell = {
    models: { list: async () => ({ data: models }), listOllamaTags: async () => ({ data: [] }) },
    offline: {
      getDiagnostics: async () => ({
        hardwareProfile: options.hardware === undefined ? HARDWARE_12GB : options.hardware,
        modelRecommendations: options.recommendations || RECOMMENDATIONS,
        modelFitEstimates: [],
        memory: {},
      }),
    },
    backend: { onStatus: () => () => {} },
    ...(options.shell || {}),
  };
  const setupService = {
    detectOllama: async () => ({ ...RUNNING }),
    getOllamaInstallPlan: async () => ({ ...PLAN }),
    subscribeOllamaInstallProgress(callback) { hooks.install = callback; return () => { hooks.install = null; }; },
    subscribePullProgress(callback) { hooks.pull = callback; return () => { hooks.pull = null; }; },
    async installOllama(args) { calls.install.push(args); return new Promise(() => {}); },
    async cancelOllamaInstall(args) { calls.cancelInstall.push(args); return { cancelled: true }; },
    async startOllamaPull(args) { calls.pull.push(args); return { requestId: args.requestId, status: 'running' }; },
    async cancelOllamaPull(args) { calls.cancelPull.push(args); return { cancelled: true }; },
    ...(options.setupService || {}),
  };
  const shellState = { modelPulls: {} };
  const localOnly = { on: Boolean(options.localOnly) };
  const route = createRoute({
    state: {},
    shellState,
    windowRef: dom.window,
    documentRef: dom.window.document,
    setupService,
    appendClientLog() {},
    persistPreferredModel: async (tag) => { calls.persist.push(tag); if (options.persistFails) throw new Error('persist failed'); },
    markStep: async (id, status) => { calls.markStep.push([id, status]); },
    openExternal: options.noOpenExternal ? undefined : (url) => calls.opened.push(url),
    isLocalOnly: () => localOnly.on,
    escapeHtml: (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    onChange: () => { calls.changes += 1; },
  });
  route.mount();
  t.after(() => {
    route.dispose();
    dom.window.close();
  });
  const h = { dom, route, calls, hooks, localOnly, shellState, setupService };
  h.parts = () => {
    const view = route.view();
    const el = dom.window.document.createElement('div');
    el.innerHTML = `<div class="badge">${view.badgeHtml}</div><div class="detail">${view.detailHtml}</div>`;
    return { view, el, text: el.textContent, badge: el.querySelector('.badge').textContent.trim() };
  };
  h.button = (action) => h.parts().el.querySelector(`[data-action="${action}"]`);
  h.buttonLabels = () => [...h.parts().el.querySelectorAll('button')].map((b) => b.textContent.trim());
  h.ready = async (presence) => { await waitFor(() => route.presence() === presence, `presence ${presence}`); await settle(); return h; };
  return h;
}

function withModels(extra = {}) {
  return {
    models: [
      { id: 'qwen3:8b', size: 5.2 * GB, engine_type: 'ollama' },
      { id: 'llama3.2:3b', size: 2 * GB, engine_type: 'ollama' },
    ],
    ...extra,
  };
}

test('checking: spinner badge, the engine-starting sentence, no buttons, presence unknown', async (t) => {
  const h = makeRoute(t, { setupService: { detectOllama: () => new Promise(() => {}) } });
  const { view, el, badge, text } = h.parts();
  assert.equal(h.route.presence(), 'unknown');
  assert.ok(el.querySelector('.inv-spinner'));
  assert.match(badge, /Checking…/);
  assert.match(text, /Jenny's engine is still starting\. This takes a few seconds; the list fills in on its own\./);
  assert.equal(el.querySelectorAll('button').length, 0);
  assert.equal(view.ready, false);
  assert.equal(view.reason, 'Waiting for Jenny\'s engine to finish starting.');
  assert.equal(h.route.id, 'ollama');
  assert.equal(h.route.title(), 'Ollama on this computer');
  assert.equal(h.route.description(), 'The usual choice. Jenny finds it and its models for you.');
});

test('has models: count badge, one radio line per model, recommended preselected, start target follows the pick', async (t) => {
  const h = await makeRoute(t, withModels()).ready('ready');
  const { view, el, badge } = h.parts();
  assert.equal(badge, '2 models found');
  assert.ok(el.querySelector('.inv-badge--success'));
  const lines = [...el.querySelectorAll('.first-run-model')];
  assert.equal(lines.length, 2);
  assert.match(lines[0].textContent, /qwen3:8b/);
  assert.match(lines[0].textContent, /5\.2 GB · fits your 12 GB graphics card · recommended/);
  assert.doesNotMatch(lines[1].textContent, /recommended/);
  assert.match(lines[1].textContent, /2 GB/);
  assert.equal(lines[0].querySelector('input[type="radio"]').checked, true);
  assert.equal(view.ready, true);
  assert.equal(view.glyph, 'success');
  assert.equal(view.startTarget, 'qwen3:8b');
  assert.equal(el.querySelectorAll('button').length, 0);

  h.route.handleInput({ target: { name: 'firstRunModel', value: 'llama3.2:3b', type: 'radio', checked: true } });
  assert.equal(h.route.view().startTarget, 'llama3.2:3b');
  assert.ok(h.calls.changes > 0, 'a picked value asks the sheet to re-render');
  assert.equal(h.parts().el.querySelector('input[value="llama3.2:3b"]').checked, true, 'the pick survives a re-render');
});

test('a single model reads "1 model found"', async (t) => {
  const h = await makeRoute(t, { models: [{ id: 'qwen3:8b', size: GB, engine_type: 'ollama' }] }).ready('ready');
  assert.equal(h.parts().badge, '1 model found');
});

test('no models: warning badge, recommendation sentence, Download is primary, See other models follows', async (t) => {
  const h = await makeRoute(t).ready('present');
  const { view, el, badge, text } = h.parts();
  assert.equal(badge, 'No models yet');
  assert.ok(el.querySelector('.inv-badge--warning'));
  assert.match(text, /Recommended for this computer: qwen3:8b, a 5\.2 GB download that fits your 12 GB graphics card\./);
  assert.equal(el.querySelector('strong').textContent, 'qwen3:8b');
  assert.deepEqual(h.buttonLabels(), ['Download qwen3:8b', 'See other models']);
  assert.ok(h.button('ollama.download').classList.contains('btn--primary'));
  assert.ok(!h.button('ollama.more').classList.contains('btn--primary'));
  assert.equal(view.ready, false);
  assert.equal(view.reason, 'Download a model to start.');
  assert.equal(view.glyph, 'pending');
});

test('no models, graphics card unknown: the small-model sentence', async (t) => {
  const h = await makeRoute(t, { hardware: null }).ready('present');
  assert.match(h.parts().text, /Jenny could not read this computer's graphics card, so she suggests a small model that runs almost anywhere: llama3\.2:3b, a 2 GB download\./);
  assert.deepEqual(h.buttonLabels(), ['Download llama3.2:3b', 'See other models']);
});

test('no models, small graphics card: the too-little-memory sentence', async (t) => {
  const small = { gpu: { type: 'cuda', name: 'Small GPU', vramMb: 4096 } };
  const recommendations = [{ ...RECOMMENDATIONS[1], recommended: true }];
  const h = await makeRoute(t, { hardware: small, recommendations }).ready('present');
  assert.match(h.parts().text, /This computer's graphics card has 4 GB of memory, too little for the model Jenny usually suggests\. llama3\.2:3b \(a 2 GB download\) fits\. Its answers are simpler\./);
});

test('See other models expands in place; Download follows the selected line', async (t) => {
  const h = await makeRoute(t).ready('present');
  assert.equal(h.route.handleAction('ollama.more', null, null), true);
  const lines = [...h.parts().el.querySelectorAll('.first-run-model')];
  assert.equal(lines.length, 3);
  assert.match(lines[1].textContent, /llama3\.2:3b/);
  assert.match(lines[1].textContent, /2 GB/);
  h.route.handleInput({ target: { name: 'firstRunDownload', value: 'llama3.2:3b', type: 'radio', checked: true } });
  assert.deepEqual(h.buttonLabels(), ['Download llama3.2:3b']);
  h.route.handleAction('ollama.download', null, null);
  await settle();
  assert.equal(h.calls.pull.length, 1);
  assert.equal(h.calls.pull[0].model, 'llama3.2:3b');
});

test('downloading: pending badge, progress bar and line, Cancel download; dispose cancels nothing', async (t) => {
  const h = await makeRoute(t).ready('present');
  h.route.handleAction('ollama.download', null, null);
  await waitFor(() => h.calls.pull.length === 1, 'pull start');
  h.hooks.pull({ requestId: h.calls.pull[0].requestId, status: 'running', percent: 37, bytes: 1.9 * GB, totalBytes: 5.2 * GB });
  const { view, el, badge } = h.parts();
  assert.equal(badge, 'Downloading');
  assert.ok(el.querySelector('.inv-badge--pending'));
  assert.ok(el.querySelector('.inv-progress[role="progressbar"]'));
  assert.equal(el.querySelector('.first-run-progress-text').textContent, 'qwen3:8b · 37% of 5.2 GB');
  assert.deepEqual(h.buttonLabels(), ['Cancel download']);
  assert.equal(h.route.presence(), 'present');
  assert.equal(view.reason, 'Starts when the download finishes. It keeps going if you set up later.');
  assert.equal(h.shellState.modelPulls['qwen3:8b'].status, 'running', 'Chat reads the pull from the shell state');

  h.route.dispose();
  assert.equal(h.calls.cancelPull.length, 0);
  h.hooks.pull({ requestId: h.calls.pull[0].requestId, status: 'running', percent: 80, bytes: 4 * GB, totalBytes: 5.2 * GB });
  assert.equal(h.shellState.modelPulls['qwen3:8b'].percent, 80, 'a running download keeps reporting after the sheet closes');
  assert.equal(h.calls.cancelPull.length, 0);
});

test('Cancel download cancels the running pull', async (t) => {
  const h = await makeRoute(t).ready('present');
  h.route.handleAction('ollama.download', null, null);
  await waitFor(() => h.calls.pull.length === 1, 'pull start');
  h.route.handleAction('ollama.cancelDownload', null, null);
  await waitFor(() => h.calls.cancelPull.length === 1, 'cancel');
  assert.equal(h.calls.cancelPull[0].model, 'qwen3:8b');
  await waitFor(() => h.parts().badge === 'No models yet', 'back to no models');
});

test('a finished download turns the row ready with that model picked', async (t) => {
  const models = [];
  const h = makeRoute(t, { models, shell: {} });
  await h.ready('present');
  h.route.handleAction('ollama.download', null, null);
  await waitFor(() => h.calls.pull.length === 1, 'pull start');
  models.push({ id: 'qwen3:8b', size: 5.2 * GB, engine_type: 'ollama' });
  h.hooks.pull({ requestId: h.calls.pull[0].requestId, status: 'completed' });
  await waitFor(() => h.route.presence() === 'ready', 'ready after download');
  assert.equal(h.route.view().startTarget, 'qwen3:8b');
  assert.equal(h.route.view().ready, true);
});

test('download failed: danger badge, plain sentence, Try again (same model) is primary, See other models', async (t) => {
  const h = await makeRoute(t).ready('present');
  h.route.handleAction('ollama.download', null, null);
  await waitFor(() => h.calls.pull.length === 1, 'pull start');
  h.hooks.pull({ requestId: h.calls.pull[0].requestId, status: 'failed', error: 'ECONNRESET at C:\\secret\\path' });
  const { view, el, badge, text } = h.parts();
  assert.equal(badge, 'Download stopped');
  assert.ok(el.querySelector('.inv-badge--danger'));
  assert.match(text, /The download of qwen3:8b stopped\. Check your internet connection, then try again\./);
  assert.doesNotMatch(text, /ECONNRESET|secret/);
  assert.ok(el.querySelector('.first-run-problem[role="alert"]'));
  assert.deepEqual(h.buttonLabels(), ['Try again', 'See other models']);
  assert.ok(h.button('ollama.download').classList.contains('btn--primary'));
  assert.equal(view.glyph, 'warning');
  assert.equal(view.reason, 'Try the download again, or pick another option.');
  h.route.handleAction('ollama.download', null, null);
  await waitFor(() => h.calls.pull.length === 2, 'second pull');
  assert.equal(h.calls.pull[1].model, 'qwen3:8b');
  h.hooks.pull({ requestId: h.calls.pull[1].requestId, status: 'failed', error: 'write C:\\secret: no space left on device' });
  assert.match(h.parts().text, /Not enough free space to download qwen3:8b\./);
  assert.doesNotMatch(h.parts().text, /secret/);
});

test('not installed: muted badge, sentence with the size, a tick box gating Install, presence absent', async (t) => {
  const h = await makeRoute(t, { setupService: { detectOllama: async () => ({ installed: false, running: false, version: '' }) } }).ready('absent');
  const { view, el, badge, text } = h.parts();
  assert.equal(badge, 'Not installed');
  assert.ok(el.querySelector('.inv-badge--muted'));
  assert.match(text, /Ollama is the program that runs models on your computer\. Jenny can install it for you \(about 1\.2 GB\), or you can install it yourself and come back\./);
  assert.match(el.querySelector('.inv-checkbox').textContent, /Download and install Ollama from ollama\.com/);
  assert.deepEqual(h.buttonLabels(), ['Install Ollama', 'I installed it, check again']);
  const install = h.button('ollama.install');
  assert.equal(install.disabled, true);
  assert.equal(install.title, 'Tick the box above to allow the download.');
  assert.ok(install.classList.contains('btn--primary'));
  assert.equal(view.reason, 'Install Ollama, or pick another option.');

  h.route.handleAction('ollama.install', null, null);
  await settle();
  assert.equal(h.calls.install.length, 0, 'an unticked install does nothing');

  h.route.handleInput({ target: { id: 'first-run-ollama-optin', type: 'checkbox', checked: true } });
  assert.equal(h.button('ollama.install').disabled, false);
  h.route.handleAction('ollama.install', null, null);
  await waitFor(() => h.calls.install.length === 1, 'install');
  assert.equal(h.calls.install[0].confirmed, true);
});

test('installing: pending badge, progress bar with the installer line, Cancel; dispose cancels nothing', async (t) => {
  const h = await makeRoute(t, { setupService: { detectOllama: async () => ({ installed: false, running: false, version: '' }) } }).ready('absent');
  h.route.handleInput({ target: { id: 'first-run-ollama-optin', type: 'checkbox', checked: true } });
  h.route.handleAction('ollama.install', null, null);
  await waitFor(() => h.calls.install.length === 1, 'install');
  h.hooks.install({ requestId: h.calls.install[0].requestId, percent: 42, status: 'running', summary: 'Downloading Ollama… 42%' });
  const { view, el, badge, text } = h.parts();
  assert.equal(badge, 'Installing');
  assert.equal(h.route.presence(), 'present');
  assert.ok(el.querySelector('.inv-progress'));
  assert.match(text, /Downloading Ollama… 42%/);
  assert.deepEqual(h.buttonLabels(), ['Cancel']);
  assert.equal(view.reason, 'Installing Ollama. Next you pick a model.');

  h.route.dispose();
  assert.equal(h.calls.cancelInstall.length, 0);
});

test('cancel failed: the sentence and Retry cancel', async (t) => {
  const h = await makeRoute(t, {
    setupService: {
      detectOllama: async () => ({ installed: false, running: false, version: '' }),
      cancelOllamaInstall: async () => ({ cancelled: false, code: 'termination_failed' }),
    },
  }).ready('absent');
  h.route.handleInput({ target: { id: 'first-run-ollama-optin', type: 'checkbox', checked: true } });
  h.route.handleAction('ollama.install', null, null);
  await waitFor(() => h.calls.install.length === 1, 'install');
  h.route.handleAction('ollama.cancel', null, null);
  await waitFor(() => h.buttonLabels().includes('Retry cancel'), 'retry cancel');
  assert.match(h.parts().text, /Cancel failed\. Try again, or wait for the install to finish\./);
  assert.equal(h.parts().badge, 'Installing');
});

test('install failed: danger badge, sentence, Try again installs at once without a second tick', async (t) => {
  let installs = 0;
  const h = await makeRoute(t, {
    setupService: {
      detectOllama: async () => ({ installed: false, running: false, version: '' }),
      installOllama: async (args) => {
        installs += 1;
        h.calls.install.push(args);
        return { status: 'failed', summary: 'Disk is full at C:\\Users\\x\\AppData', code: 'disk_full', manualFallbackUrl: 'https://ollama.com/download/windows' };
      },
    },
  }).ready('absent');
  h.route.handleInput({ target: { id: 'first-run-ollama-optin', type: 'checkbox', checked: true } });
  h.route.handleAction('ollama.install', null, null);
  await waitFor(() => h.parts().badge === 'Install failed', 'install failed');
  const { view, el, text } = h.parts();
  assert.ok(el.querySelector('.inv-badge--danger'));
  assert.match(text, /Ollama install did not complete\./);
  assert.doesNotMatch(text, /Disk is full|AppData/, 'no raw installer text reaches the page');
  assert.deepEqual(h.buttonLabels(), ['Try again', 'Install it yourself from ollama.com', 'I installed it, check again']);
  assert.ok(h.button('ollama.installAgain').classList.contains('btn--primary'));
  assert.equal(h.button('ollama.installAgain').disabled, false);
  assert.equal(view.reason, 'Install Ollama, or pick another option.');
  assert.equal(h.route.presence(), 'absent');

  h.route.handleAction('ollama.installAgain', null, null);
  await waitFor(() => installs === 2, 'second install');
  assert.equal(installs, 2, 'one click starts exactly one more install');
  assert.equal(h.calls.install[1].confirmed, true);
});

test('Install it yourself opens the manual download link', async (t) => {
  const h = await makeRoute(t, {
    setupService: {
      detectOllama: async () => ({ installed: false, running: false, version: '' }),
      installOllama: async () => ({ status: 'failed' }),
    },
  }).ready('absent');
  h.route.handleInput({ target: { id: 'first-run-ollama-optin', type: 'checkbox', checked: true } });
  h.route.handleAction('ollama.install', null, null);
  await waitFor(() => h.parts().badge === 'Install failed', 'install failed');
  assert.equal(h.route.handleAction('ollama.openManual', null, null), true);
  assert.deepEqual(h.calls.opened, ['https://ollama.com/download/windows']);
});

test('not running: warning badge, sentence, Check again is primary and re-detects', async (t) => {
  let detects = 0;
  const h = await makeRoute(t, {
    setupService: { detectOllama: async () => { detects += 1; return { installed: true, running: false, version: '0.30.10' }; } },
  }).ready('present');
  const { view, el, badge, text } = h.parts();
  assert.equal(badge, 'Not running');
  assert.ok(el.querySelector('.inv-badge--warning'));
  assert.match(text, /Ollama is installed but not running\. Start Ollama, then check again\./);
  assert.deepEqual(h.buttonLabels(), ['Start Ollama', 'Check again']);
  assert.ok(h.button('ollama.startOllama').classList.contains('btn--primary'));
  assert.equal(view.reason, 'Start Ollama, or pick another option.');
  h.route.handleAction('ollama.recheck', null, null);
  await waitFor(() => detects === 2, 're-detect');
});

test('too old: needs-an-update badge, version sentence, update tick box gating Update Ollama', async (t) => {
  const h = await makeRoute(t, {
    setupService: { detectOllama: async () => ({ installed: true, running: true, version: '0.28.1', minimumVersion: '0.30.10', upgradeRequired: true }) },
  }).ready('present');
  const { view, badge, text, el } = h.parts();
  assert.equal(badge, 'Needs an update');
  assert.match(text, /Ollama 0\.28\.1 is too old\. Jenny needs version 0\.30\.10 or newer\./);
  assert.match(el.querySelector('.inv-checkbox').textContent, /Download and update Ollama from ollama\.com \(1\.2 GB\)/);
  assert.deepEqual(h.buttonLabels(), ['Update Ollama']);
  assert.equal(h.button('ollama.install').disabled, true);
  assert.equal(h.button('ollama.install').title, 'Tick the box above to allow the download.');
  assert.equal(view.reason, 'Update Ollama, or pick another option.');
  h.route.handleInput({ target: { id: 'first-run-ollama-optin', type: 'checkbox', checked: true } });
  assert.equal(h.button('ollama.install').disabled, false);
});

test('no installer for this computer: muted badge, sentence, Open ollama.com/download and Check again', async (t) => {
  const h = await makeRoute(t, {
    setupService: {
      detectOllama: async () => ({ installed: false, running: false, version: '' }),
      getOllamaInstallPlan: async () => ({ available: false, manualFallbackUrl: '' }),
    },
  }).ready('absent');
  const { view, badge, text } = h.parts();
  assert.equal(badge, 'Not installed');
  assert.match(text, /Jenny has no installer for this computer\. Install Ollama from ollama\.com\/download, then check again\./);
  assert.deepEqual(h.buttonLabels(), ['Open ollama.com/download', 'Check again']);
  assert.equal(view.reason, 'Install Ollama, or pick another option.');
  h.route.handleAction('ollama.openManual', null, null);
  assert.deepEqual(h.calls.opened, ['https://ollama.com/download']);
});

test('Linux older Ollama holding the port: the existing daemon help, Install off with its tooltip', async (t) => {
  const daemon = { kind: 'systemd-user', version: '0.20.0', program: '/usr/bin/ollama', confidence: 'confirmed', remedy: { stopCommand: 'systemctl --user stop ollama' } };
  const h = await makeRoute(t, {
    setupService: {
      detectOllama: async () => ({ installed: true, running: true, version: '0.20.0', minimumVersion: '0.30.10', upgradeRequired: true, daemon, port: { state: 'occupied' } }),
      getOllamaInstallPlan: async () => ({ ...PLAN, format: 'tar.zst', installDir: '/home/x/.local/share/jenny/ollama' }),
    },
  }).ready('present');
  const { view, badge, text, el } = h.parts();
  assert.equal(badge, 'Needs an update');
  assert.match(text, /An older Ollama is already running on this computer, so Jenny cannot install her own until it is stopped\./);
  assert.match(text, /Port 11434 is still in use/);
  assert.ok(el.querySelector('.setup-hw-daemon-command'), 'the stop command from ollama-daemon-view.js');
  const install = h.button('ollama.install');
  assert.equal(install.disabled, true);
  assert.equal(install.title, 'Turns on when port 11434 is free and the box is ticked.');
  assert.equal(view.reason, 'Update or stop the older Ollama, or pick another option.');
  assert.equal(h.route.presence(), 'present');
});

test('Install it yourself falls back to window.open in a new tab when no openExternal is wired', async (t) => {
  const h = await makeRoute(t, {
    noOpenExternal: true,
    setupService: { getOllamaInstallPlan: async () => ({ available: false, manualFallbackUrl: 'https://ollama.com/download/linux' }), detectOllama: async () => ({ installed: false, running: false, version: '' }) },
  }).ready('absent');
  const opened = [];
  h.dom.window.open = (url, target) => { opened.push({ url, target }); };
  assert.equal(h.route.handleAction('ollama.openManual', null, null), true);
  assert.deepEqual(opened, [{ url: 'https://ollama.com/download/linux', target: '_blank' }]);
});

test('an older daemon with markup in its program name is escaped, and Stop it for me sends the daemon identity', async (t) => {
  const daemon = { kind: 'process', confidence: 'confirmed', sameUser: true, pid: 123, startTime: '987', version: '0.12.3', program: '<script>bad</script>', remedy: {} };
  const stopped = [];
  const h = await makeRoute(t, {
    setupService: {
      detectOllama: async () => ({ installed: true, running: true, version: '0.12.3', minimumVersion: '0.30.10', upgradeRequired: true, daemon, port: { state: 'occupied', port: 11434 } }),
    },
    shell: { ollamaDaemon: { stopUserProcess: async (payload) => { stopped.push(payload); return { stopped: false }; } } },
  }).ready('present');
  const { el } = h.parts();
  assert.equal(el.querySelector('script'), null, 'the program text never becomes markup');
  assert.match(el.textContent, /<script>bad<\/script>/);

  assert.equal(h.route.handleAction('stopUserDaemon', null, null), true);
  await waitFor(() => stopped.length === 1, 'stop request');
  assert.deepEqual(stopped, [{ pid: 123, startTime: '987', program: '<script>bad</script>' }]);
});

test('check failed: "Could not check", never "Not detected"; presence is unknown', async (t) => {
  const h = makeRoute(t, { setupService: { detectOllama: async () => { throw new Error('bridge down'); } } });
  await waitFor(() => h.parts().badge === 'Could not check', 'check failed');
  const { view, el, badge, text } = h.parts();
  assert.ok(el.querySelector('.inv-badge--warning'));
  assert.equal(h.route.presence(), 'unknown');
  assert.match(text, /Jenny could not check for Ollama\./);
  assert.doesNotMatch(`${badge} ${text}`, /Not detected/i);
  assert.doesNotMatch(text, /bridge down/);
  assert.deepEqual(h.buttonLabels(), ['Check again']);
  assert.ok(h.button('ollama.recheck').classList.contains('btn--primary'));
  assert.equal(view.reason, 'Check again, or pick another option.');
  assert.equal(view.glyph, 'warning');
});

test('version unverified keeps the gate words; the Windows tray warning keeps its three buttons', async (t) => {
  const quit = [];
  const h = await makeRoute(t, {
    setupService: { detectOllama: async () => ({ installed: true, running: true, version: '0.30.10', versionSupported: false }) },
    shell: {
      ollamaTray: {
        status: async () => ({ ok: true, supported: true, detected: true }),
        quitTrayApp: async () => { quit.push('quit'); },
        disableStartupShortcut: async () => {},
        restartEngine: async () => {},
      },
    },
  }).ready('present');
  const { text } = h.parts();
  assert.match(text, /Jenny could not verify the running Ollama version\. Restart or upgrade Ollama, then re-check\./);
  assert.match(text, /The Ollama tray app or Startup shortcut can interrupt Jenny’s managed engine\./);
  assert.deepEqual(h.buttonLabels(), ['Check again', 'Quit tray app', 'Disable Startup shortcut', 'Restart Jenny engine']);
  h.route.handleAction('ollama.quitTrayApp', null, null);
  await waitFor(() => quit.length === 1, 'tray remediation');
});

test('Local only: Install, Update and Download are off with the sentence; Check again stays on', async (t) => {
  const sentence = 'Local only is on, so Jenny downloads nothing. Turn it off in Settings to download.';

  const missing = await makeRoute(t, {
    localOnly: true,
    setupService: { detectOllama: async () => ({ installed: false, running: false, version: '' }) },
  }).ready('absent');
  missing.route.handleInput({ target: { id: 'first-run-ollama-optin', type: 'checkbox', checked: true } });
  assert.ok([...missing.parts().el.querySelectorAll('.setup-scene-note')].some((n) => n.textContent === sentence));
  assert.equal(missing.button('ollama.install').disabled, true);
  assert.equal(missing.button('ollama.install').title, sentence);
  missing.route.handleAction('ollama.install', null, null);
  await settle();
  assert.equal(missing.calls.install.length, 0);
  assert.equal(missing.button('ollama.recheck').disabled, false);

  const old = await makeRoute(t, {
    localOnly: true,
    setupService: { detectOllama: async () => ({ installed: true, running: true, version: '0.1.0', minimumVersion: '0.30.10', upgradeRequired: true }) },
  }).ready('present');
  old.route.handleInput({ target: { id: 'first-run-ollama-optin', type: 'checkbox', checked: true } });
  assert.equal(old.button('ollama.install').disabled, true);
  assert.equal(old.button('ollama.install').title, sentence);

  const none = await makeRoute(t, { localOnly: true }).ready('present');
  assert.ok(none.parts().text.includes(sentence));
  assert.equal(none.button('ollama.download').disabled, true);
  assert.equal(none.button('ollama.download').title, sentence);
  none.route.handleAction('ollama.download', null, null);
  await settle();
  assert.equal(none.calls.pull.length, 0);
});

test('commit saves the picked model, then marks the step done; a failed save rejects', async (t) => {
  const h = await makeRoute(t, withModels()).ready('ready');
  h.route.handleInput({ target: { name: 'firstRunModel', value: 'llama3.2:3b', type: 'radio', checked: true } });
  await h.route.commit();
  assert.deepEqual(h.calls.persist, ['llama3.2:3b']);
  assert.deepEqual(h.calls.markStep, [['localModel', 'done']]);

  const failing = await makeRoute(t, withModels({ persistFails: true })).ready('ready');
  await assert.rejects(() => failing.route.commit(), /persist failed/);
  assert.deepEqual(failing.calls.markStep, [], 'the step is not marked done when the model did not save');
});

test('presence: absent for not installed, present for installed states, unknown for a failed check', async (t) => {
  const states = [
    ['absent', { installed: false, running: false }],
    ['present', { installed: true, running: false, version: '0.30.10' }],
    ['present', { installed: true, running: true, version: '0.30.10', versionSupported: false }],
  ];
  for (const [expected, detected] of states) {
    const h = await makeRoute(t, { setupService: { detectOllama: async () => detected } }).ready(expected);
    assert.equal(h.route.presence(), expected);
  }
});

test('model names are escaped in the row markup', async (t) => {
  const models = [{ id: '<img src=x onerror=alert(1)>:latest', size: GB, engine_type: 'ollama' }];
  const h = await makeRoute(t, { models }).ready('ready');
  const { el } = h.parts();
  assert.equal(el.querySelector('img'), null);
  assert.match(el.textContent, /<img src=x onerror=alert\(1\)>/);
});
