'use strict';

// Headless loopback server, realistic mobile test fixtures, device presets, and
// Playwright browser launcher for `npm run test:remote:mobile`.
// Safe for autonomous agents: binds 127.0.0.1 only, opens zero visible windows,
// never launches Electron, and disposes every socket and temp dir in `finally`.

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const { buildRemotePwa } = require('../build-remote-pwa');
const { createRemoteControlService } = require('../../services/remote/remote-control-service');
const { loadRemoteStaticAssets } = require('../../services/remote/remote-static');
const { normalizeRemoteControl } = require('../../services/shell-config-remote-control');
const { createE2eBackend } = require('../../tests/helpers/remote-e2e-backend');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_SCREENSHOTS_DIR = path.join(REPO_ROOT, 'artifacts', 'remote-mobile');

const IOS_SAFARI_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const IPAD_SAFARI_UA = 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

const DEVICE_PROFILES = Object.freeze({
  iphone: Object.freeze({
    name: 'iphone',
    viewport: Object.freeze({ width: 393, height: 852 }),
    keyboardHeight: 492,
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent: IOS_SAFARI_UA,
    splitLayout: false,
  }),
  'iphone-se': Object.freeze({
    name: 'iphone-se',
    viewport: Object.freeze({ width: 375, height: 667 }),
    keyboardHeight: 380,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: IOS_SAFARI_UA,
    splitLayout: false,
  }),
  ipad: Object.freeze({
    name: 'ipad',
    viewport: Object.freeze({ width: 768, height: 1024 }),
    keyboardHeight: 680,
    deviceScaleFactor: 2,
    isMobile: false,
    hasTouch: true,
    userAgent: IPAD_SAFARI_UA,
    splitLayout: true,
  }),
});

const AUDIT_MARKDOWN = [
  '## Mobile layout audit',
  '',
  'Everything in `renderer/remote/` now keeps inputs at **16px or larger** so iOS WebKit never zooms the viewport on focus.',
  '',
  '| Surface | Target | Status | Notes |',
  '| --- | --- | --- | --- |',
  '| Composer pill | `44px` controls | Passing | Centered baseline, zero right-edge clip |',
  '| Keyboard pin | `visualViewport` | Passing | Header stays anchored at top |',
  '| Approval tray | `>= 44px` tap | Passing | Desktop-only caption visible inline |',
  '',
  '```js',
  'const inputSize = "max(16px, var(--rp-prose-size))";',
  'root.style.setProperty("--rp-vtop", `${Math.max(0, Math.round(vv.offsetTop))}px`);',
  '```',
].join('\n');

function parseCliArgs(argv = process.argv.slice(2)) {
  const options = {
    engine: 'all',
    devices: ['iphone', 'iphone-se'],
    screenshotsDir: DEFAULT_SCREENSHOTS_DIR,
    build: true,
    requireWebkit: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--no-build') {
      options.build = false;
    } else if (arg === '--no-screenshots') {
      options.screenshotsDir = '';
    } else if (arg === '--require-webkit') {
      options.requireWebkit = true;
    } else if (arg.startsWith('--engine=')) {
      options.engine = arg.slice('--engine='.length).trim().toLowerCase();
    } else if (arg === '--engine' && argv[i + 1]) {
      options.engine = String(argv[++i]).trim().toLowerCase();
    } else if (arg.startsWith('--devices=')) {
      options.devices = arg.slice('--devices='.length).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    } else if (arg === '--devices' && argv[i + 1]) {
      options.devices = String(argv[++i]).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    } else if (arg.startsWith('--screenshots=')) {
      options.screenshotsDir = path.resolve(arg.slice('--screenshots='.length).trim());
    } else if (arg === '--screenshots' && argv[i + 1]) {
      options.screenshotsDir = path.resolve(String(argv[++i]).trim());
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (!['all', 'chromium', 'webkit'].includes(options.engine)) {
    throw new Error(`Invalid --engine "${options.engine}" (expected all, chromium, or webkit).`);
  }
  if (!options.devices.length) throw new Error('At least one device profile is required.');
  for (const name of options.devices) {
    if (!Object.hasOwn(DEVICE_PROFILES, name)) {
      throw new Error(`Unknown device "${name}" (expected: ${Object.keys(DEVICE_PROFILES).join(', ')}).`);
    }
  }
  return options;
}

function memorySecureStore() {
  const values = new Map();
  return {
    getStatus: () => ({ ready: true, storageBackend: 'dpapi' }),
    get: (key) => values.get(key) || '',
    set: (key, value) => { values.set(key, String(value)); },
    delete: (key) => { values.delete(key); },
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function launchMobileBrowser(playwright, engineName) {
  if (engineName === 'webkit') {
    if (!playwright.webkit) throw new Error('playwright-core webkit engine is unavailable.');
    try {
      const browser = await playwright.webkit.launch({ headless: true });
      return { browser, engine: 'webkit', label: 'Playwright WebKit (Safari/iOS engine)' };
    } catch (error) {
      const err = new Error(`WebKit binary not ready (${error.message}). Install once with: npx playwright-core install webkit`);
      err.code = 'WEBKIT_MISSING';
      throw err;
    }
  }
  const attempts = [
    { label: 'Playwright Chromium', options: { headless: true } },
    { label: 'Microsoft Edge (headless)', options: { headless: true, channel: 'msedge' } },
    { label: 'Google Chrome (headless)', options: { headless: true, channel: 'chrome' } },
  ];
  let lastError = null;
  for (const attempt of attempts) {
    try {
      const browser = await playwright.chromium.launch(attempt.options);
      return { browser, engine: 'chromium', label: attempt.label };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('No headless Chromium, Edge, or Chrome binary found.');
}

async function seedMobileSessions(fixture) {
  const auditId = await fixture.createSession('Release audit');
  fixture.seedMessages(auditId, [
    ['user', 'Can you review the phone composer layout and table wrapping?'],
    ['assistant', AUDIT_MARKDOWN],
  ]);
  const ts = new Date().toISOString();
  fixture.backend.sessionStore.appendMessage(auditId, {
    id: 'tu_ns_mobile',
    role: 'assistant',
    kind: 'tool_use',
    content: '',
    timestamp: ts,
    tool_call: { call_id: 'call_ns_mobile', tool_name: 'suggest_next_step', status: 'completed', summary: 'Next step' },
  });
  fixture.backend.sessionStore.appendMessage(auditId, {
    id: 'tr_ns_mobile',
    role: 'tool',
    kind: 'tool_result',
    content: '',
    timestamp: ts,
    tool_result: {
      call_id: 'call_ns_mobile',
      tool_name: 'suggest_next_step',
      is_error: false,
      metadata: {
        result_kind: 'next_step',
        schema_version: 1,
        recap: 'Composer focus-zoom and alignment fixes are in place.',
        question: 'Ready to verify on mobile viewports?',
        actions: [
          { label: 'Run mobile check', message: 'Run the mobile viewport verification.' },
          { label: 'Review screenshots', message: 'Show the captured mobile screenshots.' },
        ],
      },
    },
  });

  const liveId = await fixture.createSession('Streaming & approval');
  fixture.seedMessages(liveId, [
    ['user', 'Earlier check-in'],
    ['assistant', 'Ready whenever you are — send a message to test live streaming and approvals.'],
  ]);

  const desktopOnlyId = await fixture.createSession('Desktop-only check', {
    tool_category_overrides: { browser_use: true },
  });
  fixture.seedMessages(desktopOnlyId, [
    ['user', 'Update the browser check file'],
  ]);
  await fixture.backend.startChatStream({ sessionId: desktopOnlyId, prompt: 'Write browser check notes' });
  const desktopOnlyApproval = fixture.requestApproval(desktopOnlyId, {
    toolName: 'write_file',
    callId: 'call_desktop_only_1',
    input: { file_path: 'browser-notes.txt', content: 'requires desktop approval' },
  });
  // Suppress unhandled rejection when the test harness disposes at exit.
  desktopOnlyApproval.catch(() => {});

  return { auditId, liveId, desktopOnlyId, desktopOnlyApproval };
}

async function startRemoteMobileServer({ root = REPO_ROOT, build = true } = {}) {
  const staticDir = path.join(root, 'build', 'remote');
  if (build || !fs.existsSync(path.join(staticDir, 'index.html'))) {
    buildRemotePwa({ root });
  }
  const cleanups = [];
  const t = { after(fn) { cleanups.push(fn); } };
  const dispose = async () => {
    while (cleanups.length) {
      const fn = cleanups.pop();
      try { await fn(); } catch { /* best-effort teardown */ }
    }
  };
  try {
    const fixture = await createE2eBackend(t);
    const sessions = await seedMobileSessions(fixture);
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    const config = { remoteControl: normalizeRemoteControl({}) };
    const shell = new EventEmitter();
    shell.getState = () => config;
    shell.updateRemoteControlSettings = (patch) => {
      config.remoteControl = normalizeRemoteControl({ ...config.remoteControl, ...patch });
      shell.emit('remote-control-changed', config.remoteControl);
    };
    const secureStore = memorySecureStore();
    const service = createRemoteControlService({
      backendService: fixture.backend,
      shellConfigService: shell,
      getSecureStore: () => secureStore,
      readOfflineMode: () => 'disabled',
      staticDir,
      detect: async () => ({
        installed: true,
        running: true,
        dns_name: '127.0.0.1',
        serve: { active: true, https_origin: origin },
        funnel: false,
        command: '',
        reason: '',
      }),
      listLan: async () => [],
      loadStatic: ({ dir }) => loadRemoteStaticAssets({ dir }),
    });
    t.after(() => service.dispose());
    const started = await service.handle('updateSettings', { enabled: true, port });
    if (!started.ok) throw new Error(`Remote Control server failed to start: ${JSON.stringify(started)}`);
    return {
      fixture,
      service,
      sessions,
      port,
      origin,
      async openPairUrl() {
        const opened = await service.handle('openPairing', { origin });
        if (!opened.ok || !opened.pairing?.url) throw new Error(`Pairing failed: ${JSON.stringify(opened)}`);
        return opened.pairing.url;
      },
      async resetDevices() {
        await service.handle('forgetAll', {});
      },
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

module.exports = {
  REPO_ROOT,
  DEFAULT_SCREENSHOTS_DIR,
  DEVICE_PROFILES,
  parseCliArgs,
  launchMobileBrowser,
  startRemoteMobileServer,
};
