'use strict';
// new-test-file: row 236 closeout moved the Tune drawer and the background-effect previews to first-use loads.
// The Tune drawer opens through a stand-in that loads the `modelTuning` group first; the Settings preview
// waits for the `surfaceEffects` group and then renders the latest request.
// The effect manager waits for the same group when an effect activates before its factory has loaded.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererApp } = require('./helpers/renderer-shell-harness');
const { makeFakeController, makeManager, findLog } = require('./helpers/surface-effect-router-harness.js');

function fakeManifest(groups) {
  const requests = [];
  const pending = new Map();
  return {
    requests,
    release(name, ok = true) { pending.get(name)[ok ? 'resolve' : 'reject'](ok || new Error('load failed')); },
    manifest: {
      sharedLoader: () => ({
        ensureGroup(name) {
          requests.push(name);
          return new Promise((resolve, reject) => { pending.set(name, { resolve: () => resolve(groups[name]()), reject }); });
        },
      }),
    },
  };
}

test('the Tune drawer stand-in loads its scripts on the first open and builds the drawer once', async (t) => {
  const app = await loadRendererApp();
  t.after(() => app.dispose());
  const { window } = app;
  const opened = [];
  let built = 0;
  const drawerModule = {
    createModelTuningDrawerController() {
      built += 1;
      return { open: async (...args) => { opened.push(args); return true; }, close() {}, dispose() {} };
    },
  };
  delete window.rendererModelTuningDrawer;
  const fake = fakeManifest({ modelTuning: () => { window.rendererModelTuningDrawer = drawerModule; return true; } });
  window.rendererFeatureScriptManifest = fake.manifest;
  const stand = window.rendererModelTuningDrawerController;

  const first = stand.open('qwen3:8b', null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fake.requests, ['modelTuning']);
  assert.equal(built, 0, 'nothing is built before the scripts ran');
  fake.release('modelTuning');
  assert.equal(await first, true);
  assert.equal(await stand.open('gemma3:4b', null), true);
  assert.equal(built, 1);
  assert.deepEqual(opened.map(([id]) => id), ['qwen3:8b', 'gemma3:4b']);
  assert.deepEqual(fake.requests, ['modelTuning'], 'a loaded drawer requests nothing more');
});

test('a failed Tune drawer load leaves the drawer closed, and dispose during a load wins', async (t) => {
  const app = await loadRendererApp();
  t.after(() => app.dispose());
  const { window } = app;
  delete window.rendererModelTuningDrawer;
  const fake = fakeManifest({ modelTuning: () => true });
  window.rendererFeatureScriptManifest = fake.manifest;
  const stand = window.rendererModelTuningDrawerController;
  const failed = stand.open('qwen3:8b', null);
  await new Promise((resolve) => setImmediate(resolve));
  fake.release('modelTuning', false);
  assert.equal(await failed, false);

  let built = 0;
  const pending = stand.open('qwen3:8b', null);
  await new Promise((resolve) => setImmediate(resolve));
  window.rendererModelTuningDrawer = { createModelTuningDrawerController() { built += 1; return { open: async () => true }; } };
  stand.dispose();
  fake.release('modelTuning');
  assert.equal(await pending, false);
  assert.equal(built, 0);
});

test('the Settings preview waits for the effect scripts and renders the latest request', async () => {
  const lazy = require('../renderer/shell/renderer-settings-lazy-renderers');
  const renders = [];
  let disposed = 0;
  const windowRef = {};
  const fake = fakeManifest({
    surfaceEffects: () => {
      globalThis.rendererSurfaceEffectPreview = {
        createSurfaceEffectPreview: () => ({ render: (o) => renders.push(o.effectId), dispose: () => { disposed += 1; } }),
      };
      return true;
    },
  });
  windowRef.rendererFeatureScriptManifest = fake.manifest;
  const previous = globalThis.rendererSurfaceEffectPreview;
  // The module falls back to require() when the global is missing; hide the real module for this test.
  const Module = require('node:module');
  const realLoad = Module._load;
  Module._load = function load(request, ...rest) {
    if (/renderer-surface-effect-preview$/.test(request) && !globalThis.rendererSurfaceEffectPreview) return null;
    return realLoad.call(this, request, ...rest);
  };
  try {
    delete globalThis.rendererSurfaceEffectPreview;
    const host = {};
    assert.equal(lazy.renderSurfaceEffectPreview({ host, effectId: 'reactive-grid', visible: true, windowRef }), null);
    assert.equal(lazy.renderSurfaceEffectPreview({ host, effectId: 'aurora-ridge', visible: true, windowRef }), null);
    assert.deepEqual(fake.requests, ['surfaceEffects'], 'one load for both renders');
    fake.release('surfaceEffects');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(renders, ['aurora-ridge'], 'only the latest request renders');

    lazy.disposeSurfaceEffectPreview();
    assert.equal(disposed, 1);
  } finally {
    Module._load = realLoad;
    globalThis.rendererSurfaceEffectPreview = previous;
    lazy.disposeSurfaceEffectPreview();
  }
});

test('in the page, where require is Monaco\'s AMD loader once the IDE opened, the preview still waits for its group (gate 2026-12-12)', () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shell', 'renderer-settings-lazy-renderers.js'), 'utf8');
  const requests = [];
  const sandbox = {
    // AMD require throws on a CommonJS-style call for a module it has not defined.
    require: (name) => { throw new Error(`Monaco AMD: unknown module ${name}`); },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'renderer-settings-lazy-renderers.js' });
  const lazy = sandbox.rendererSettingsLazyRenderers;
  const windowRef = { rendererFeatureScriptManifest: { sharedLoader: () => ({ ensureGroup: (name) => { requests.push(name); return new Promise(() => {}); } }) } };
  assert.equal(lazy.renderSurfaceEffectPreview({ host: {}, effectId: 'aurora-ridge', visible: true, windowRef }), null);
  assert.deepEqual(requests, ['surfaceEffects'], 'the group loads instead of the page throwing');
});

// ── first-use load of the effect scripts (row 236 closeout) ─────────────────

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('a missing factory waits for the effect scripts, then the activation resumes', async () => {
  const loaded = {};
  const load = deferred();
  let loads = 0;
  const controller = makeFakeController();
  const { manager, raf, logs } = makeManager({
    factories: (effectId) => loaded[effectId],
    callbacks: { ensureFactories: () => { loads += 1; return load.promise; } },
  });
  manager.activateSurfaceEffect('grid');
  manager.activateSurfaceEffect('grid');
  await settle();
  assert.equal(loads, 1, 'one load for both activations');
  assert.equal(raf.size, 0, 'nothing binds before the scripts ran');
  loaded.grid = () => controller;
  load.resolve(true);
  await settle();
  raf.flush();
  assert.equal(manager.getStatus().activeEffectId, 'grid');
  assert.equal(controller.calls.bind.length, 1);
  assert.equal(findLog(logs, (e) => e.event === 'surface_effect.failed'), undefined);
});

test('a newer activation during the load wins, and a failed load logs once', async () => {
  const load = deferred();
  const { manager, raf, logs } = makeManager({
    factories: () => undefined,
    callbacks: { ensureFactories: () => load.promise },
  });
  manager.activateSurfaceEffect('grid');
  manager.activateSurfaceEffect('none');
  load.resolve(true);
  await settle();
  raf.flush();
  assert.equal(manager.getStatus().activeEffectId, 'none', 'the superseded activation does not resume');
  assert.equal(findLog(logs, (e) => e.event === 'surface_effect.failed'), undefined);

  const failing = makeManager({
    factories: () => undefined,
    callbacks: { ensureFactories: () => Promise.reject(new Error('scripts missing')) },
  });
  failing.manager.activateSurfaceEffect('grid');
  await settle();
  const warn = findLog(failing.logs, (e) => e.event === 'surface_effect.failed');
  assert.equal(warn.payload.stage, 'factory');
  assert.equal(warn.payload.message, 'scripts missing');
  assert.equal(failing.logs.entries.filter((e) => e.event === 'surface_effect.failed').length, 1);
});

test('an id the loaded scripts do not define is still an unknown effect', async () => {
  const { manager, logs } = makeManager({
    factories: () => undefined,
    callbacks: { ensureFactories: () => Promise.resolve(true) },
  });
  manager.activateSurfaceEffect('doodle-field');
  await settle();
  const warn = findLog(logs, (e) => e.event === 'surface_effect.failed');
  assert.equal(warn.payload.message, 'unknown surface effect id');
});
