'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const manifest = require('../renderer/shell/renderer-ide-script-manifest');
const { createIdeRootService } = require('../renderer/shell/renderer-shell-ide-root-service');
const { loadRendererApp, waitForUi } = require('./helpers/renderer-shell-harness');

function fakeGroup({ fail = '', hold = false } = {}) {
  const requests = [];
  const cleanups = [];
  const logs = [];
  let builds = 0;
  let release;
  let failure = fail;
  const gate = hold ? new Promise((resolve) => { release = resolve; }) : Promise.resolve();
  const windowRef = {
    rendererIdeScriptManifest: manifest,
    scriptLoaderUtils: {
      ensureScript({ src, isReady }) {
        requests.push(src);
        return gate.then(() => {
          if (src === failure) return false;
          const name = manifest.find(([entry]) => entry === src)[1];
          windowRef[name] = {};
          return isReady();
        });
      },
    },
  };
  const service = createIdeRootService({
    windowRef,
    state: { ui: { activeView: 'ide', ide: { openTabs: [] } } },
    registerCleanup: (fn) => cleanups.push(fn),
    getIdeControllerUtils: () => ({ createIdeController() { builds += 1; return {}; } }),
    callbacks: { appendClientLog: (...args) => logs.push(args) },
  });
  return { service, requests, cleanups, logs, release, get builds() { return builds; }, retry() { failure = ''; } };
}

test('chat boot evaluates no lazy IDE module and requests none', async (t) => {
  const { window, dispose } = await loadRendererApp();
  t.after(dispose);
  // Row 190: the Chat room's workbench loads at boot (manifest.chatWorkbench); the IDE files it shares are not lazy there.
  const atBoot = new Set(manifest.chatWorkbench.map(([src]) => src));
  for (const [src, name] of manifest) {
    if (!atBoot.has(src)) assert.equal(window[name], undefined, `chat boot evaluated ${src}`);
  }
  assert.deepEqual(window.scriptLoaderUtils.requests.filter((src) => !atBoot.has(src) && manifest.some(([entry]) => entry === src)), []);
});

test('opening Workspace loads one ordered group and renders the IDE', async (t) => {
  const { window, dispose } = await loadRendererApp();
  t.after(dispose);
  const requests = [];
  const load = window.scriptLoaderUtils.ensureScript;
  window.scriptLoaderUtils.ensureScript = (options) => { requests.push(options.src); return load.call(window.scriptLoaderUtils, options); };
  window.document.querySelector('[data-tab-id="ide"]').click();
  window.document.querySelector('[data-tab-id="ide"]').click();
  await waitForUi(window, 100);
  assert.deepEqual(requests.filter((src) => manifest.some(([entry]) => entry === src)), manifest.map(([src]) => src));
  assert.ok(window.document.querySelector('#ideWorkbench [data-wb-tab="explorer"]'), 'IDE rendered after loading');
});

test('concurrent triggers share one flight and inject the entire group before awaiting', async () => {
  const h = fakeGroup({ hold: true });
  const first = h.service.ensureIdeLoaded();
  const second = h.service.ensureIdeLoaded();
  assert.equal(first, second);
  assert.deepEqual(h.requests, manifest.map(([src]) => src));
  const controller = h.service.ensureIdeController();
  assert.equal(h.builds, 0);
  h.release();
  assert.equal(await first, true);
  assert.ok(await controller);
  assert.ok(h.service.ensureIdeController());
  assert.equal(h.builds, 1);
});

test('a failed script logs its src, builds nothing, and the next trigger retries', async () => {
  const src = manifest[0][0];
  const h = fakeGroup({ fail: src });
  assert.equal(await h.service.ensureIdeLoaded(), false);
  assert.equal(h.builds, 0);
  assert.ok(h.logs.some(([level, event, details]) => level === 'WARN' && event === 'workspace.ide_load_failed' && details.src === src));
  h.retry();
  assert.equal(await h.service.ensureIdeLoaded(), true);
  assert.ok(h.service.ensureIdeController());
  assert.equal(h.builds, 1);
});

test('disposal during loading settles false and constructs no controller', async () => {
  const h = fakeGroup({ hold: true });
  const loaded = h.service.ensureIdeLoaded();
  h.cleanups.forEach((fn) => fn());
  h.release();
  assert.equal(await loaded, false);
  assert.equal(h.service.ensureIdeController(), null);
  assert.equal(h.builds, 0);
});

test('persisted Workspace launch renders before notifyBootViewReady', async (t) => {
  let ready = false;
  const { window, dispose } = await loadRendererApp({
    persistedActiveView: 'ide',
    beforeRendererBoot(win) {
      const create = win.rendererLifecycleUtils.createLifecycleController;
      win.rendererLifecycleUtils.createLifecycleController = (deps) => {
        const notify = deps.callbacks.notifyBootViewReady;
        deps.callbacks.notifyBootViewReady = (...args) => {
          assert.ok(win.document.querySelector('#ideWorkbench [data-wb-tab="explorer"]'), 'IDE painted before ready');
          ready = true;
          return notify(...args);
        };
        return create(deps);
      };
    },
  });
  t.after(dispose);
  assert.equal(ready, true);
  assert.equal(window.__rendererState.ui.activeView, 'ide');
});

// Row 236 W3.3b: the five core IDE monoliths were split into sibling scripts. They run as browser globals
// (no CommonJS), so every new script must resolve from the manifest order alone.
const SPLIT_SCRIPTS = [
  ['renderer/features/renderer-ide-tree-context-menu.js', 'rendererIdeTreeContextMenu', 'createIdeTreeContextMenu'],
  ['renderer/features/renderer-ide-tree-listing.js', 'rendererIdeTreeListing', 'createIdeTreeListing'],
  ['renderer/features/renderer-ide-tree-events.js', 'rendererIdeTreeEvents', 'createIdeTreeEvents'],
  ['renderer/features/renderer-ide-search-panel-markup.js', 'rendererIdeSearchPanelMarkup', 'createIdeSearchPanelMarkup'],
  ['renderer/features/renderer-ide-search-panel-paint.js', 'rendererIdeSearchPanelPaint', 'createIdeSearchPanelPaint'],
  ['renderer/features/renderer-ide-search-panel-events.js', 'rendererIdeSearchPanelEvents', 'createIdeSearchPanelEvents'],
  ['renderer/features/renderer-ide-diff-text.js', 'rendererIdeDiffText', 'buildHunksSummaryText'],
  ['renderer/features/renderer-ide-diff-toolbar-markup.js', 'rendererIdeDiffToolbarMarkup', 'createIdeDiffToolbarMarkup'],
  ['renderer/features/renderer-ide-diff-safe-write.js', 'rendererIdeDiffSafeWrite', 'createIdeDiffSafeWrite'],
  ['renderer/features/renderer-ide-diff-review-writes.js', 'rendererIdeDiffReviewWrites', 'createIdeDiffReviewWrites'],
  ['renderer/features/renderer-ide-replace-regex-evaluators.js', 'rendererIdeReplaceRegexEvaluators', 'createIdeReplaceRegexEvaluators'],
  ['renderer/features/renderer-ide-replace-regex-find.js', 'rendererIdeReplaceRegexFind', 'createIdeReplaceRegexFind'],
  ['renderer/features/renderer-ide-replace-file-pipeline.js', 'rendererIdeReplaceFilePipeline', 'createIdeReplaceFilePipeline'],
  // Row 236 W3.4: the File Map controller and the exploded graph utils.
  ['renderer/features/renderer-ide-map-controller-mount.js', 'rendererIdeMapControllerMount', 'buildMapParts'],
  ['renderer/features/renderer-ide-map-controller-search.js', 'rendererIdeMapControllerSearch', 'createMapSearch'],
  ['renderer/features/renderer-ide-map-controller-watchers.js', 'rendererIdeMapControllerWatchers', 'createMapWatchers'],
  ['renderer/features/renderer-ide-map-controller-graph.js', 'rendererIdeMapControllerGraph', 'createMapGraphSession'],
  ['renderer/features/renderer-ide-exploded-graph-utils-classify.js', 'rendererIdeExplodedGraphUtilsClassify', 'classifyInitializer'],
  ['renderer/features/renderer-ide-exploded-graph-utils-scan.js', 'rendererIdeExplodedGraphUtilsScan', 'scanImports'],
];

test('split core IDE scripts register in the manifest before their reader and resolve without CommonJS', () => {
  const order = manifest.map(([src]) => src);
  const readers = {
    'renderer/features/renderer-ide-tree.js': ['rendererIdeTree', 'createIdeTree'],
    'renderer/features/renderer-ide-search-panel.js': ['rendererIdeSearchPanel', 'createIdeSearchPanel'],
    'renderer/features/renderer-ide-diff-controller.js': ['rendererIdeDiffController', 'createIdeDiffController'],
    'renderer/features/renderer-ide-replace-controller.js': ['rendererIdeReplaceController', 'createIdeReplaceController'],
    'renderer/features/renderer-ide-map-controller.js': ['rendererIdeMapController', 'createIdeMapController'],
    'renderer/features/renderer-ide-exploded-graph-utils.js': ['rendererIdeExplodedGraphUtils', 'finalizeGraph'],
  };
  const family = /renderer-ide-(tree|search|replace|diff|hunk-apply|suggestion-diff)|renderer-ide-search-filters|renderer-ide-map-(controller|event-ownership|scan-coordinator)|renderer-ide-exploded-graph-utils/;
  const slice = order.filter((src) => family.test(src));
  for (const [src, name] of SPLIT_SCRIPTS) {
    assert.ok(order.includes(src), `${src} must be listed in the IDE manifest`);
    assert.ok(manifest.some(([entry, global]) => entry === src && global === name), `${src} must be registered as ${name}`);
  }
  for (const reader of Object.keys(readers)) {
    const readerAt = order.indexOf(reader);
    // A reader resolves its split parts when it loads or builds, so each part loads first.
    for (const [src] of SPLIT_SCRIPTS.filter(([part]) => part.startsWith(reader.replace(/\.js$/, '-')))) {
      assert.ok(order.indexOf(src) < readerAt, `${src} must load before ${reader}`);
    }
  }
  const context = vm.createContext({ console, setTimeout, clearTimeout });
  const root = path.resolve(__dirname, '..');
  const boot = ['shared/string-utils.js', 'renderer/features/renderer-ide-state-normalizers.js',
    'renderer/features/renderer-ide-state-layout.js', 'renderer/features/renderer-ide-state.js'];
  for (const src of [...boot, ...slice]) {
    vm.runInContext(fs.readFileSync(path.join(root, src), 'utf8'), context, { filename: src });
  }
  assert.equal(typeof context.require, 'undefined');
  for (const [src, name, exported] of SPLIT_SCRIPTS) {
    assert.equal(typeof context[name]?.[exported], 'function', `${src} must expose ${name}.${exported}`);
  }
  for (const [reader, [name, exported]] of Object.entries(readers)) {
    assert.equal(typeof context[name]?.[exported], 'function', `${reader} must expose ${name}.${exported}`);
    assert.doesNotThrow(() => context[name][exported]({}), `${reader} must construct from globals alone`);
  }
});
