'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createModelLibraryRuntimeActions,
} = require('../renderer/shell/model-library/model-library-runtime-actions');

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

function harness(t, model) {
  const loads = [];
  const statuses = [];
  const windowRef = {
    setTimeout,
    clearTimeout,
    jennyShell: {
      models: {
        load: async (payload) => {
          loads.push(payload);
          return { status: 'ok' };
        },
      },
      offline: {
        updateSettings: async (payload) => payload,
      },
    },
  };
  const actions = createModelLibraryRuntimeActions({
    windowRef,
    state: { offline: {} },
    findModel: () => model,
    activeModel: () => '',
    refresh: async () => null,
    refreshModelPickers: async () => null,
    render: () => {},
    setStatusMessage: (message) => statuses.push(message),
    showToastMessage: () => {},
    appendClientLog: () => {},
  });
  t.after(() => actions.dispose());
  return { actions, loads, statuses };
}

test('Use starts a selected llama-server model through openai-compatible', async (t) => {
  const h = harness(t, {
    key: 'gemma4:12b',
    tag: 'gemma4:12b',
    engineType: 'ollama',
    selectedEngine: 'llama-server',
  });

  h.actions.handleUse('gemma4:12b');
  assert.equal(h.statuses[0], 'Starting llama-server for "gemma4:12b"…');
  await flush();

  assert.deepEqual(h.loads, [{ model: 'gemma4:12b', engine_type: 'openai-compatible' }]);
});

test('Use sends an explicit Ollama hint for an available selected Ollama engine', async (t) => {
  const h = harness(t, {
    key: 'gemma4:12b',
    tag: 'gemma4:12b',
    engineType: 'openai-compatible',
    selectedEngine: 'ollama',
    engines: { ollama: { available: true } },
  });

  h.actions.handleUse('gemma4:12b');
  await flush();

  assert.deepEqual(h.loads, [{ model: 'gemma4:12b', engine_type: 'ollama' }]);
});

test('Use preserves the legacy engineType payload when selectedEngine is absent', async (t) => {
  const h = harness(t, {
    key: 'hosted:model',
    tag: 'hosted:model',
    engineType: 'plugin_host',
  });

  h.actions.handleUse('hosted:model');
  await flush();

  assert.deepEqual(h.loads, [{ model: 'hosted:model', engine_type: 'plugin_host' }]);
});

// ELC-07: the 120 s / 40 s thresholds are soft notices. The controls stay
// locked while the backend call is still running; only a long hard backstop
// gives up on a call that never settles.
const LOAD_SOFT_MS = 120000;
const LOAD_HARD_MS = 1200000;
const UNLOAD_SOFT_MS = 40000;
const UNLOAD_HARD_MS = 120000;

function createClock() {
  let now = 0;
  let nextTimerId = 1;
  const timers = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    pending: () => timers.size,
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let dueId = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (dueId === null || timer.at < timers.get(dueId).at)) dueId = id;
        }
        if (dueId === null) break;
        const timer = timers.get(dueId);
        timers.delete(dueId);
        now = timer.at;
        timer.fn();
      }
      now = target;
    },
  };
}

function deferred() {
  const d = {};
  d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; });
  return d;
}

function clockHarness(t) {
  const clock = createClock();
  const loadCalls = [];
  const unloadCalls = [];
  const pending = [];
  const statuses = [];
  const toasts = [];
  const logs = [];
  const counts = { refresh: 0, pickers: 0, render: 0 };
  const call = (list) => {
    list.push(1);
    const d = deferred();
    pending.push(d);
    return d.promise;
  };
  const windowRef = {
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    jennyShell: {
      models: {
        load: () => call(loadCalls),
        unload: () => call(unloadCalls),
      },
      offline: { updateSettings: async (payload) => payload },
    },
  };
  const actions = createModelLibraryRuntimeActions({
    windowRef,
    state: { offline: {} },
    findModel: () => null,
    activeModel: () => 'model-a',
    refresh: async () => { counts.refresh += 1; },
    refreshModelPickers: async () => { counts.pickers += 1; },
    render: () => { counts.render += 1; },
    setStatusMessage: (message) => statuses.push(message),
    showToastMessage: (message) => toasts.push(message),
    appendClientLog: (level, event) => logs.push(event),
  });
  t.after(() => actions.dispose());
  return { actions, clock, loadCalls, unloadCalls, pending, statuses, toasts, logs, counts };
}

const STILL_SWITCHING = 'Still switching models.';

test('Use stays locked past the soft threshold and refuses a second action', async (t) => {
  const h = clockHarness(t);
  h.actions.handleUse('model-a');
  h.clock.advance(LOAD_SOFT_MS);
  await flush();

  assert.equal(h.actions.activationState().status, 'running');
  assert.equal(h.statuses[h.statuses.length - 1], STILL_SWITCHING);
  const statusCount = h.statuses.length;
  h.actions.handleUse('model-b');
  h.actions.handleUnload('model-a');
  assert.equal(h.loadCalls.length, 1);
  assert.equal(h.unloadCalls.length, 0);
  assert.equal(h.statuses.length, statusCount + 2);
  assert.equal(h.statuses[h.statuses.length - 1], STILL_SWITCHING);
  assert.equal(h.clock.pending(), 1, 'only the hard backstop remains armed');
});

test('a load that succeeds after the soft notice runs the full success continuation', async (t) => {
  const h = clockHarness(t);
  h.actions.handleUse('model-a');
  h.clock.advance(LOAD_SOFT_MS);
  await flush();
  h.pending[0].resolve({ status: 'ok' });
  await flush();

  assert.equal(h.actions.activationState().status, 'idle');
  assert.deepEqual(h.toasts, ['Loaded "model-a"']);
  assert.ok(h.logs.includes('models.loaded'));
  assert.equal(h.counts.refresh, 1);
  assert.equal(h.statuses[h.statuses.length - 1], 'Loaded model-a.');
  assert.equal(h.clock.pending(), 0);
});

test('a load a newer request replaced is a silent no-op: no toast, no failure, controls unlock', async (t) => {
  const h = clockHarness(t);
  h.actions.handleUse('model-a');
  await flush();
  h.pending[0].resolve({ status: 'superseded', superseded: true, model: 'model-b' });
  await flush();

  assert.equal(h.actions.activationState().status, 'idle');
  assert.equal(h.actions.activationState().message, '');
  assert.deepEqual(h.toasts, []);
  assert.ok(!h.logs.includes('models.loaded'));
  assert.ok(!h.logs.includes('model_library.activate_failed'));
  assert.equal(h.counts.refresh, 1, 'the library re-reads what is loaded now');
  assert.equal(h.statuses[h.statuses.length - 1], '');
});

test('a load that fails after the soft notice runs the failure path', async (t) => {
  const h = clockHarness(t);
  h.actions.handleUse('model-a');
  h.clock.advance(LOAD_SOFT_MS);
  await flush();
  h.pending[0].reject(new Error('engine exploded'));
  await flush();

  assert.equal(h.actions.activationState().status, 'idle');
  assert.equal(h.actions.activationState().message, 'engine exploded');
  // JB-298: the failed attempt keeps its start, so the view can tell an older stored failure from this one.
  assert.ok(Number.isFinite(Date.parse(h.actions.activationState().startedAt)));
  assert.ok(h.logs.includes('model_library.activate_failed'));
  assert.deepEqual(h.toasts, []);
  assert.equal(h.clock.pending(), 0);
});

test('the hard backstop gives up on a load that never settles and unlocks', async (t) => {
  const h = clockHarness(t);
  h.actions.handleUse('model-a');
  h.clock.advance(LOAD_SOFT_MS);
  await flush();
  h.clock.advance(LOAD_HARD_MS - LOAD_SOFT_MS);
  await flush();

  const state = h.actions.activationState();
  assert.equal(state.status, 'idle');
  assert.equal(state.message, 'The load request timed out. Model state will be re-checked.');
  assert.ok(h.logs.includes('model_library.activate_failed'));
  assert.equal(h.clock.pending(), 0);
  h.pending[0].resolve({ status: 'ok' });
  await flush();
  assert.deepEqual(h.toasts, []);
});

test('dispose clears both load timers', async (t) => {
  const h = clockHarness(t);
  h.actions.handleUse('model-a');
  assert.equal(h.clock.pending(), 2);
  h.actions.dispose();
  assert.equal(h.clock.pending(), 0);
  const statusCount = h.statuses.length;
  h.clock.advance(LOAD_HARD_MS);
  await flush();
  assert.equal(h.statuses.length, statusCount);
});

test('Unload stays locked past the soft threshold and refuses a second action', async (t) => {
  const h = clockHarness(t);
  h.actions.handleUnload('model-a');
  h.clock.advance(UNLOAD_SOFT_MS);
  await flush();

  assert.equal(h.actions.activationState().status, 'running');
  assert.equal(h.statuses[h.statuses.length - 1], STILL_SWITCHING);
  h.actions.handleUnload('model-a');
  h.actions.handleUse('model-b');
  assert.equal(h.unloadCalls.length, 1);
  assert.equal(h.loadCalls.length, 0);
  assert.equal(h.statuses[h.statuses.length - 1], STILL_SWITCHING);
  assert.equal(h.clock.pending(), 1);
});

test('an unload that succeeds after the soft notice runs the full success continuation', async (t) => {
  const h = clockHarness(t);
  h.actions.handleUnload('model-a');
  h.clock.advance(UNLOAD_SOFT_MS);
  await flush();
  h.pending[0].resolve({ status: 'ok' });
  await flush();

  assert.equal(h.actions.activationState().status, 'idle');
  assert.deepEqual(h.toasts, ['Unloaded "model-a"']);
  assert.ok(h.logs.includes('models.unloaded'));
  assert.equal(h.counts.refresh, 1);
  assert.equal(h.clock.pending(), 0);
});

test('an unload that fails after the soft notice runs the failure path', async (t) => {
  const h = clockHarness(t);
  h.actions.handleUnload('model-a');
  h.clock.advance(UNLOAD_SOFT_MS);
  await flush();
  h.pending[0].reject(new Error('evict failed'));
  await flush();

  assert.equal(h.actions.activationState().status, 'idle');
  assert.equal(h.actions.activationState().message, 'evict failed');
  assert.ok(h.logs.includes('model_library.unload_failed'));
  assert.deepEqual(h.toasts, []);
  assert.equal(h.clock.pending(), 0);
});

test('the hard backstop gives up on an unload that never settles and unlocks', async (t) => {
  const h = clockHarness(t);
  h.actions.handleUnload('model-a');
  h.clock.advance(UNLOAD_SOFT_MS);
  await flush();
  h.clock.advance(UNLOAD_HARD_MS - UNLOAD_SOFT_MS);
  await flush();

  const state = h.actions.activationState();
  assert.equal(state.status, 'idle');
  assert.equal(state.message, 'The unload request timed out. Model state will be re-checked.');
  assert.ok(h.logs.includes('model_library.unload_failed'));
  assert.equal(h.clock.pending(), 0);
});

test('dispose clears both unload timers', async (t) => {
  const h = clockHarness(t);
  h.actions.handleUnload('model-a');
  assert.equal(h.clock.pending(), 2);
  h.actions.dispose();
  assert.equal(h.clock.pending(), 0);
});

test('Use on an NInfer row says the switch stops llama-server first (C7) and loads through openai-compatible', async (t) => {
  const h = harness(t, {
    key: 'qwen3.8-27b-nvfp4',
    tag: 'qwen3.8-27b-nvfp4',
    displayName: 'Qwen3.8 27B',
    engineType: 'openai-compatible',
    selectedEngine: 'ninfer',
    engines: { ollama: { available: false }, llamaServer: { available: false } },
  });
  h.actions.handleUse('qwen3.8-27b-nvfp4');
  assert.equal(h.statuses[0], 'Switching to Qwen3.8 27B on NInfer… llama-server stops first so the GPU is free.');
  await flush();
  assert.deepEqual(h.loads, [{ model: 'qwen3.8-27b-nvfp4', engine_type: 'openai-compatible' }]);
});

// Row 194 C1/C2: Load only loads; Set as default is its own action and never takes a cloud model.
function defaultHarness(t, model, offline = {}) {
  const saved = [];
  const statuses = [];
  const state = { offline };
  const actions = createModelLibraryRuntimeActions({
    windowRef: { setTimeout, clearTimeout, jennyShell: {
      models: { load: async () => ({ status: 'ok' }) },
      offline: { updateSettings: async (payload) => { saved.push(payload); return payload; } },
    } },
    state, findModel: (id) => (model && (id === model.tag || id === model.key) ? model : null), activeModel: () => '',
    refresh: async () => null, refreshModelPickers: async () => null, render: () => {},
    setStatusMessage: (message) => statuses.push(message), showToastMessage: () => {}, appendClientLog: () => {},
  });
  t.after(() => actions.dispose());
  return { actions, saved, statuses, state };
}

test('a load leaves the default alone and says only that it loaded (owner 2026-12-04)', async (t) => {
  const h = defaultHarness(t, { tag: 'model-a', key: 'model-a', displayName: 'Model A', engineType: 'ollama' }, { preferredLocalModel: 'model-b' });
  h.actions.handleUse('model-a');
  await flush();
  assert.deepEqual(h.saved, [], 'no default is written by a load');
  assert.equal(h.statuses[h.statuses.length - 1], 'Loaded Model A.', 'a Default chat runs on the loaded model: no default caveat');
});

test('Set as default writes the default and says so; a cloud model is refused before any save', async (t) => {
  const h = defaultHarness(t, { tag: 'model-a', key: 'model-a', displayName: 'Model A', engineType: 'ollama' });
  await h.actions.handleSetDefault('model-a');
  assert.deepEqual(h.saved, [{ preferredLocalModel: 'model-a' }]);
  assert.equal(h.state.offline.preferredLocalModel, 'model-a');
  assert.equal(h.statuses[h.statuses.length - 1], 'New chats now use Model A.');
  globalThis.rendererComposerModelPickerUtils = require('../renderer/chat/renderer-composer-model-picker-utils');
  t.after(() => { delete globalThis.rendererComposerModelPickerUtils; });
  const other = defaultHarness(t, { tag: 'model-a', key: 'model-a', displayName: 'Model A', engineType: 'ollama' });
  other.state.status = { model: 'model-b', engine: 'ollama' };
  await other.actions.handleSetDefault('model-a');
  assert.equal(other.statuses[other.statuses.length - 1], 'Model A is now your default. New chats use model-b while it stays loaded.',
    'owner 2026-12-04: another loaded local model carries Default chats');
  const cloudLoaded = defaultHarness(t, { tag: 'model-a', key: 'model-a', displayName: 'Model A', engineType: 'ollama' });
  cloudLoaded.state.status = { model: 'gpt-6', engine: 'chatgpt' };
  await cloudLoaded.actions.handleSetDefault('model-a');
  assert.equal(cloudLoaded.statuses[cloudLoaded.statuses.length - 1], 'New chats now use Model A.', 'a loaded cloud model does not carry Default chats');
  const cloud = defaultHarness(t, { tag: 'api-provider/openrouter/x', key: 'x', engineType: 'api-provider' });
  cloud.actions.handleSetDefault('api-provider/openrouter/x');
  assert.deepEqual(cloud.saved, []);
  assert.equal(cloud.statuses[0], 'The default is always a model on this PC.');
});

// P3/D7: a Use used to read models.list twice in sequence (the picker refresh, then the
// library refresh). The picker's list is now handed to the library read: one list per action.
function sharedListHarness(t, { pickerCommits = true } = {}) {
  const { createModelLibrarySource } = require('../renderer/shell/model-library/model-library-sources');
  const listCalls = [];
  const state = { offline: {}, modelList: { data: [] } };
  const windowRef = {
    setTimeout,
    clearTimeout,
    jennyShell: {
      models: {
        load: async () => ({ status: 'ok' }),
        list: async () => { listCalls.push('list'); return { data: [{ id: 'fresh:1b', size: 1, engine_type: 'ollama' }] }; },
        listOllamaTags: async () => ({ data: [] }),
      },
      offline: { updateSettings: async (payload) => payload, getDiagnostics: async () => ({}) },
    },
  };
  const source = createModelLibrarySource({ windowRef });
  const loaded = [];
  const actions = createModelLibraryRuntimeActions({
    windowRef,
    state,
    findModel: () => ({ key: 'fresh:1b', tag: 'fresh:1b', engineType: 'ollama' }),
    activeModel: () => '',
    refresh: () => source.load({ force: true }).then((result) => { loaded.push(result); return result; }),
    refreshModelPickers: async () => {
      const list = await windowRef.jennyShell.models.list();
      if (pickerCommits) state.modelList = list;
    },
    render: () => {},
    setStatusMessage: () => {},
    showToastMessage: () => {},
    appendClientLog: () => {},
  });
  t.after(() => actions.dispose());
  return { actions, listCalls, loaded, windowRef };
}

test('a Use reads models.list once and the library renders the list the picker fetched', async (t) => {
  const h = sharedListHarness(t);
  h.actions.handleUse('fresh:1b');
  await flush();

  assert.equal(h.listCalls.length, 1, 'one models.list for the picker and the library together');
  assert.equal(h.loaded.length, 1);
  assert.deepEqual(h.loaded[0].installed.map((entry) => entry.id), ['fresh:1b']);
});

test('a picker refresh that committed no new list leaves the library to read its own', async (t) => {
  const h = sharedListHarness(t, { pickerCommits: false });
  h.actions.handleUse('fresh:1b');
  await flush();

  assert.equal(h.listCalls.length, 2);
  assert.deepEqual(h.loaded[0].installed.map((entry) => entry.id), ['fresh:1b']);
});

test('a handed-off list older than 500 ms is ignored and consumed only once', async (t) => {
  const { createModelLibrarySource } = require('../renderer/shell/model-library/model-library-sources');
  const h = sharedListHarness(t);
  const source = createModelLibrarySource({ windowRef: h.windowRef });
  h.windowRef.__jennyModelListHandoff = { list: { data: [{ id: 'stale:1b' }] }, at: Date.now() - 501 };
  const stale = await source.load({ force: true });
  assert.deepEqual(stale.installed.map((entry) => entry.id), ['fresh:1b']);
  assert.equal(h.windowRef.__jennyModelListHandoff, undefined, 'taken even when stale');

  h.windowRef.__jennyModelListHandoff = { list: { data: [{ id: 'handed:1b' }] }, at: Date.now() };
  const first = await source.load({ force: true });
  const second = await source.load({ force: true });
  assert.deepEqual(first.installed.map((entry) => entry.id), ['handed:1b']);
  assert.deepEqual(second.installed.map((entry) => entry.id), ['fresh:1b']);
});
