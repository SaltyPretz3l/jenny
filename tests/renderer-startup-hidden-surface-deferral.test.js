/* UIUX-024: hidden-until-activated surfaces must not force their vendor
 * runtime bytes into the eager renderer boot path. This locks in the xterm.js
 * / addon-fit.js deferral (the Workspace IDE bottom-panel terminal is
 * explicit-start-only and invisible from the default Chat view) so a future
 * regression that re-adds a synchronous <script> tag for a hidden surface's
 * vendor runtime is caught immediately, rather than silently growing the
 * eager 534-script / 8.39 MB boot payload the audit measured. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');

function readIndexHtml() {
  return fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
}

/* Every <script src> of index.html in document order, with whether it is
 * `defer`red, so we can distinguish eager from lazy loads. */
function extractScriptTags(html) {
  const dom = new JSDOM(html);
  const tags = [...dom.window.document.querySelectorAll('script[src]')]
    .map((node) => ({ src: node.getAttribute('src'), deferred: node.hasAttribute('defer') }));
  dom.window.close();
  return tags;
}

test('index.html never eagerly (non-defer, unconditional) loads the xterm vendor runtime', () => {
  const html = readIndexHtml();
  const tags = extractScriptTags(html);

  const xtermTags = tags.filter((tag) => tag.src.includes('@xterm/xterm/lib/xterm.js')
    || tag.src.includes('@xterm/addon-fit/lib/addon-fit.js'));

  assert.deepEqual(
    xtermTags,
    [],
    'xterm.js and addon-fit.js (~478 KB + 1.5 KB) must not appear as production <script src> ' +
    'tags at all — the Workspace IDE terminal is explicit-start-only and loads them lazily ' +
    'via renderer/features/renderer-ide-xterm-loader.js (ensureXtermRuntime), never as a boot-time tag.'
  );
});

test('renderer-ide-xterm-loader.js is present and precedes the pty terminal panel controller', () => {
  const html = readIndexHtml();
  const tags = extractScriptTags(html);
  const loaderIndex = tags.findIndex((tag) => tag.src === 'renderer/features/renderer-ide-xterm-loader.js');
  const scripts = require('../renderer/shell/renderer-ide-script-manifest');
  const panelIndex = scripts.findIndex(([src]) => src === 'renderer/features/renderer-ide-pty-terminal-panel.js');

  assert.notEqual(loaderIndex, -1, 'index.html should load renderer/features/renderer-ide-xterm-loader.js');
  assert.notEqual(panelIndex, -1, 'IDE manifest should load renderer/features/renderer-ide-pty-terminal-panel.js');
  assert.ok(
    !tags.some((tag) => tag.src === scripts[panelIndex][0]),
    'the xterm loader must load before the terminal panel controller that resolves it'
  );
});

test('script-loader-utils.js and renderer-ide-xterm-loader.js form a real, CommonJS-free dependency closure in production order (generated-closure gate, mirrors the File Map parity precedent)', () => {
  const html = readIndexHtml();
  const tags = extractScriptTags(html);
  const dependency = 'renderer/shared/script-loader-utils.js';
  const consumer = 'renderer/features/renderer-ide-xterm-loader.js';
  const dependencyIndex = tags.findIndex((tag) => tag.src === dependency);
  const consumerIndex = tags.findIndex((tag) => tag.src === consumer);

  assert.notEqual(dependencyIndex, -1, `index.html should load ${dependency}`);
  assert.notEqual(consumerIndex, -1, `index.html should load ${consumer}`);
  assert.ok(dependencyIndex < consumerIndex, `${dependency} must load before ${consumer}`);

  // No jsdom, no `require` fallback: a bare vm.createContext proves the UMD
  // registration (`root.scriptLoaderUtils = factory()` /
  // `root.rendererIdeXtermLoader = factory()`) actually resolves in this
  // order with nothing but a browser-shaped global — the same sandboxed
  // closure check the File Map layout/prefs pair uses (UIUX-023).
  const browserContext = vm.createContext({});
  for (const src of [dependency, consumer]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, src), 'utf8'), browserContext, { filename: src });
  }
  assert.equal(typeof browserContext.scriptLoaderUtils?.ensureScript, 'function');
  assert.equal(typeof browserContext.rendererIdeXtermLoader?.ensureXtermRuntime, 'function');
  assert.equal(typeof browserContext.rendererIdeXtermLoader?.isXtermRuntimeReady, 'function');
});

test('the pty terminal panel only awaits the xterm loader when a real (non-injected) terminal factory is in play', async () => {
  const { createIdePtyTerminalPanel } = require('../renderer/features/renderer-ide-pty-terminal-panel');
  assert.equal(typeof createIdePtyTerminalPanel, 'function');
  // The panel resolves the lazy loader through the browser global the boot script registers (the same name the
  // renderer manifest uses): a recording loader that reports the vendor runtime absent and then fails to load it.
  const calls = [];
  const spawns = [];
  const previous = globalThis.rendererIdeXtermLoader;
  globalThis.rendererIdeXtermLoader = {
    isXtermRuntimeReady: () => { calls.push('isReady'); return false; },
    ensureXtermRuntime: () => { calls.push('ensure'); return Promise.resolve(false); },
  };
  try {
    const baseDeps = {
      getWorkspacePtyApi: () => ({ spawn: async (dims) => { spawns.push(dims); return { ok: true, sessionId: 'pty-1' }; }, onData: () => () => {}, onExit: () => () => {} }),
      markStartupAudit: () => {},
    };
    const real = createIdePtyTerminalPanel(baseDeps);
    assert.equal(await real.startSession(), false, 'a failed runtime load fails the start');
    assert.ok(calls.includes('ensure'), 'a real terminal factory has the panel load the xterm runtime through the lazy loader first');
    assert.deepEqual(spawns, [], 'and nothing is spawned while the runtime is missing');
    real.dispose?.();

    calls.length = 0;
    const injected = createIdePtyTerminalPanel({ ...baseDeps, createTerminal: () => ({}), createFitAddon: () => ({}) });
    await injected.startSession().catch(() => {});
    assert.equal(calls.includes('ensure'), false, 'an injected terminal factory never touches the vendor loader');
    injected.dispose?.();
  } finally {
    if (previous === undefined) delete globalThis.rendererIdeXtermLoader; else globalThis.rendererIdeXtermLoader = previous;
  }
});
