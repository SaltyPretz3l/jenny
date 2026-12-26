'use strict';

/* Row 59 checkpoint 6 (renderer): GPU-memory evidence in the health pill popover. Tones, evidence,
   the external process named by basename only (escaped), "Hide for 10 minutes" calling dismissWarning with
   the CURRENT warning_id (a stale id re-reads instead of failing), one calm toast per warning episode, and
   the pill following the warning. No remediation anywhere. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const gpuModule = require('../renderer/shell/renderer-health-pill-gpu.js');
const { buildPopoverMarkup } = require('../renderer/shell/renderer-health-pill-markup-utils.js');
const { createHealthPillController } = require('../renderer/shell/renderer-health-pill-utils.js');
const { deriveRuntimeHealthState } = require('../renderer/shell/renderer-runtime-health-utils.js');
const fx = require('./helpers/performance-snapshot-fixture.js');

const flush = async (rounds = 8) => { for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const NOW = 1_000_000;

const lowGpu = (overrides = {}, warning = {}) => fx.gpu({
  adapter: { ...fx.gpu().adapter, dedicated_free_bytes: 0.6 * fx.GiB },
  warning: fx.warning({ warning_id: fx.UUID_A, state: 'low_headroom', since: 900_000, evidence_codes: ['low_headroom_latched'], last_confirmed_state: 'low_headroom', ...warning }),
  ...overrides,
});
const contentionGpu = (rows) => lowGpu({ external_processes: rows }, { state: 'possible_contention', evidence_codes: ['low_headroom_latched', 'external_dedicated_allocation'], last_confirmed_state: 'possible_contention' });
const spillGpu = () => lowGpu({}, { state: 'possible_spill', evidence_codes: ['low_headroom_latched', 'managed_shared_above_baseline'], last_confirmed_state: 'possible_spill' });
const proc = (basename, gib, pid = 7) => ({ pid, created_at: '1', basename, dedicated_bytes: gib * fx.GiB, shared_bytes: 0 });

test('tones: low headroom and possible contention are warning, possible spill is danger', () => {
  const settings = fx.settings();
  assert.equal(gpuModule.describeGpu(lowGpu(), settings, NOW).tone, 'warning');
  assert.equal(gpuModule.describeGpu(contentionGpu([proc('ollama.exe', 6)]), settings, NOW).tone, 'warning');
  assert.equal(gpuModule.describeGpu(spillGpu(), settings, NOW).tone, 'danger');
});

test('state lines say "possible" and never claim a cause', () => {
  const settings = fx.settings();
  assert.equal(gpuModule.describeGpu(lowGpu(), settings, NOW).stateLine, 'GPU memory headroom is low');
  assert.equal(gpuModule.describeGpu(contentionGpu([proc('ollama.exe', 6)]), settings, NOW).stateLine, 'Possible GPU memory contention');
  assert.equal(gpuModule.describeGpu(spillGpu(), settings, NOW).stateLine, 'Possible spill into shared GPU memory');
  assert.match(gpuModule.describeGpu(spillGpu(), settings, NOW).caveat, /not a proven cause/);
});

test('nothing to say: clear, warnings off, dismissed, or unknown with nothing confirmed', () => {
  assert.equal(gpuModule.describeGpu(fx.gpu(), fx.settings(), NOW), null, 'clear');
  assert.equal(gpuModule.describeGpu(lowGpu(), fx.settings({ gpu_warnings_enabled: false }), NOW), null, 'warnings off');
  assert.equal(gpuModule.describeGpu(lowGpu({}, { dismissed_until: NOW + 60_000 }), fx.settings(), NOW), null, 'dismissed');
  assert.notEqual(gpuModule.describeGpu(lowGpu({}, { dismissed_until: NOW - 1 }), fx.settings(), NOW), null, 'a lapsed dismissal shows again');
  assert.equal(gpuModule.describeGpu(fx.gpu({ warning: fx.warning({ state: 'unknown' }) }), fx.settings(), NOW), null, 'unknown, nothing confirmed');
  assert.equal(gpuModule.describeGpu(fx.gpu({ warning: fx.warning({ state: 'unknown', last_confirmed_state: 'clear' }) }), fx.settings(), NOW), null, 'unknown after clear');
  assert.equal(gpuModule.describeGpu(null, fx.settings(), NOW), null);
});

test('unknown keeps the last confirmed state, muted, with no actionable id and no evidence guesses', () => {
  const view = gpuModule.describeGpu(lowGpu({ state: 'stale' }, { state: 'unknown', evidence_codes: [], last_confirmed_state: 'possible_spill' }), fx.settings(), NOW);
  assert.equal(view.tone, 'muted');
  assert.equal(view.state, 'unknown');
  assert.equal(view.stateLine, 'GPU memory can\u2019t be confirmed right now');
  assert.deepEqual(view.evidence, ['Last confirmed: Possible spill into shared GPU memory']);
});

test('evidence lines: free/total, the engine\u2019s shared use, and the named external process', () => {
  const settings = fx.settings();
  assert.deepEqual(gpuModule.describeGpu(lowGpu(), settings, NOW).evidence, ['Free GPU memory: 0.6 GB of 32.0 GB']);
  assert.deepEqual(gpuModule.describeGpu(spillGpu(), settings, NOW).evidence, [
    'Free GPU memory: 0.6 GB of 32.0 GB',
    'The local engine holds 0.2 GB of shared GPU memory, above its usual level.',
  ]);
  const view = gpuModule.describeGpu(contentionGpu([proc('ollama.exe', 6.4), proc('tiny.exe', 0.1), proc('browser.exe', 1.0)]), settings, NOW);
  assert.deepEqual(view.evidence, [
    'Free GPU memory: 0.6 GB of 32.0 GB',
    'Another process, ollama.exe, holds 6.4 GB of GPU memory.',
    'Another process, browser.exe, holds 1.0 GB of GPU memory.',
  ], 'only rows at or above the 256 MiB threshold, largest first, at most two');
  const partial = gpuModule.describeGpu(lowGpu({ state: 'partial' }), settings, NOW);
  assert.ok(partial.evidence.includes('Some processes may not be listed.'));
  const stale = gpuModule.describeGpu(lowGpu({ state: 'stale' }), settings, NOW);
  assert.ok(stale.evidence.includes('This reading is out of date.'));
});

test('an external process is shown by basename only and escaped in the markup', () => {
  assert.equal(gpuModule.safeBasename('C:\\Program Files\\Evil\\ollama.exe'), 'ollama.exe');
  assert.equal(gpuModule.safeBasename('/usr/bin/evil\u0007name'), 'evilname');
  assert.equal(gpuModule.safeBasename(null), '');
  const view = gpuModule.describeGpu(contentionGpu([proc('C:\\tools\\<img src=x onerror=alert(1)>.exe', 3)]), fx.settings(), NOW);
  assert.ok(view.evidence.some((line) => line.includes('<img src=x onerror=alert(1)>.exe')), 'the model-visible text is the basename');
  assert.ok(!view.evidence.some((line) => line.includes('tools')), 'no path reaches the view');
  const html = gpuModule.buildGpuSection(view);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;\.exe/);
});

test('the section offers "Hide for 10 minutes" and no remediation', () => {
  const html = gpuModule.buildGpuSection(gpuModule.describeGpu(spillGpu(), fx.settings(), NOW));
  const doc = new JSDOM(`<body>${html}</body>`).window.document;
  const actions = [...doc.querySelectorAll('[data-health-pill-action]')];
  assert.deepEqual(actions.map((node) => [node.dataset.healthPillAction, node.textContent.trim()]), [['hide-gpu-warning', 'Hide for 10 minutes']]);
  assert.doesNotMatch(doc.body.textContent, /\b(restart|stop|kill|unload|close the|end task|terminate)\b/i);
  assert.equal(doc.querySelector('[data-health-gpu]').dataset.gpuTone, 'danger');
  assert.equal(gpuModule.buildGpuSection(null), '');
  const muted = gpuModule.buildGpuSection(gpuModule.describeGpu(lowGpu({}, { state: 'unknown', evidence_codes: [] }), fx.settings(), NOW));
  assert.match(muted, /data-gpu-tone="muted"/);
});

test('the popover markup places the section in its own region and is byte-identical without one', () => {
  const state = { error: '', toneLabel: { tone: 'success', label: 'Ready' } };
  const snapshot = { runtime: { lifecycle: { available: true, state: 'ready', phase: 'ready' }, provider_capability_profiles: [], recent_tool_observations: [] } };
  const plain = buildPopoverMarkup(state, snapshot, {});
  assert.equal(buildPopoverMarkup(state, snapshot, { gpuSection: '' }), plain);
  const section = gpuModule.buildGpuSection(gpuModule.describeGpu(lowGpu(), fx.settings(), NOW));
  const withGpu = buildPopoverMarkup(state, snapshot, { gpuSection: section, recentErrors: [{ code: 'E', title: 'boom', severity: 'danger', at: 1, seen: false, key: 'k' }] });
  const at = (needle) => withGpu.indexOf(needle);
  assert.ok(at('data-health-region="warning"') < at('workbench-health-popover-gpu"'), 'the section sits in the warning region');
  assert.ok(at('workbench-health-popover-gpu"') < at('workbench-health-popover-errors"'), 'ahead of Recent errors');
  assert.ok(at('workbench-health-popover-errors"') < at('workbench-health-popover-nav'), 'and the links');
});

function feedWith(initial, extra = {}) {
  const bridge = fx.createPerformanceBridge(initial);
  const toasts = [];
  const opened = [];
  let changes = 0;
  const feed = gpuModule.createGpuFeed({
    window: { jennyShell: { performance: bridge } }, now: () => NOW,
    showToastMessage: (message, options) => toasts.push({ message, options }),
    openPopover: () => opened.push(1), onChange: () => { changes += 1; }, ...extra,
  });
  return { bridge, feed, toasts, opened, changes: () => changes };
}

test('absent bridge: no feed at all', () => {
  assert.equal(gpuModule.createGpuFeed({ window: { jennyShell: {} } }), null);
  assert.equal(gpuModule.createGpuFeed({ window: {} }), null);
});

test('one calm toast per warning episode: dedupeKey is the warning_id, the action opens the popover', async () => {
  const { bridge, feed, toasts, opened } = feedWith({ gpu: lowGpu() });
  feed.start();
  await flush();
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].message, 'GPU memory headroom is low');
  assert.equal(toasts[0].options.dedupeKey, fx.UUID_A);
  assert.equal(toasts[0].options.tone, 'warning');
  assert.equal(toasts[0].options.sticky, undefined, 'not sticky: calm');
  assert.equal(toasts[0].options.actions.length, 1);
  toasts[0].options.actions[0].onClick();
  assert.equal(opened.length, 1, 'the action opens the health pill popover');

  bridge.emit({ session_id: null, terminal: false, scope: 'gpu' });
  bridge.emit({ session_id: null, terminal: false, scope: 'gpu' });
  await flush();
  assert.equal(toasts.length, 1, 'the same episode never toasts again');

  bridge.current = fx.snapshot({ gpu: spillGpu() });
  bridge.emit({ session_id: null, terminal: false, scope: 'gpu' });
  await flush();
  assert.equal(toasts.length, 1, 'a worsening within the same warning_id is still the same episode');

  bridge.current = fx.snapshot({ gpu: lowGpu({}, { warning_id: fx.UUID_B }) });
  bridge.emit({ session_id: null, terminal: false, scope: 'gpu' });
  await flush();
  assert.equal(toasts.length, 2, 'a new episode toasts once');
  assert.equal(toasts[1].options.dedupeKey, fx.UUID_B);
  feed.dispose();
});

test('no toast for clear, unknown, dismissed, or warnings turned off', async () => {
  for (const initial of [
    { gpu: fx.gpu() },
    { gpu: lowGpu({}, { state: 'unknown', evidence_codes: [] }) },
    { gpu: lowGpu({}, { dismissed_until: Date.now() + 600_000 }) },
    { gpu: lowGpu(), settings: fx.settings({ gpu_warnings_enabled: false }) },
  ]) {
    const { feed, toasts } = feedWith(initial, { now: () => Date.now() });
    feed.start();
    await flush();
    assert.equal(toasts.length, 0);
    feed.dispose();
  }
});

test('warnings do not depend on the Performance section: they show with the counter off', async () => {
  const { feed, toasts } = feedWith({ gpu: lowGpu(), settings: fx.settings({ show_counter: false }) });
  feed.start();
  await flush();
  assert.equal(toasts.length, 1);
  assert.notEqual(feed.sectionHtml(), '');
  feed.dispose();
});

test('Hide for 10 minutes calls dismissWarning with the current warning_id; the section follows the answer', async () => {
  const { bridge, feed } = feedWith({ gpu: lowGpu() });
  feed.start();
  await flush();
  assert.equal(feed.view().warningId, fx.UUID_A);
  bridge.respondDismiss = () => ({ ok: true, gpu: lowGpu({}, { dismissed_until: Date.now() + 600_000 }) });
  const result = await feed.dismiss();
  assert.equal(result, true);
  assert.deepEqual(bridge.dismissCalls, [{ schema_version: 1, session_id: gpuModule.HOST_SESSION_ID, warning_id: fx.UUID_A }]);
  assert.equal(feed.view(), null);
  assert.equal(feed.sectionHtml(), '');
  feed.dispose();
});

test('a stale warning id is not an error to show: the snapshot is re-read and the section follows it', async () => {
  const { bridge, feed } = feedWith({ gpu: lowGpu() });
  feed.start();
  await flush();
  const before = bridge.snapshotCalls.length;
  bridge.current = fx.snapshot({ gpu: fx.gpu() });
  bridge.respondDismiss = () => ({ ok: false, code: 'CMP-PERFORMANCE-0004', reason: 'stale_warning' });
  assert.equal(await feed.dismiss(), false);
  await flush();
  assert.equal(bridge.snapshotCalls.length, before + 1);
  assert.equal(feed.view(), null, 'the ended episode is gone');
  bridge.respondDismiss = () => { throw new Error('bridge died'); };
  assert.equal(await feed.dismiss(), false, 'nothing to dismiss and nothing thrown');
  feed.dispose();
});

test('dismiss with a thrown bridge error is handled', async () => {
  const { bridge, feed } = feedWith({ gpu: lowGpu() });
  feed.start();
  await flush();
  bridge.respondDismiss = () => { throw new Error('bridge died'); };
  assert.equal(await feed.dismiss(), false);
  feed.dispose();
});

test('the pill\u2019s tone follows an active warning only while it would otherwise read healthy', async () => {
  const { feed } = feedWith({ gpu: spillGpu() });
  feed.start();
  await flush();
  const ready = { tone: 'success', label: 'Ready', summary: '', segments: [] };
  const adjusted = feed.adjustSignal(ready);
  assert.equal(adjusted.tone, 'danger');
  assert.equal(adjusted.label, 'GPU memory');
  assert.equal(adjusted.summary, 'Possible spill into shared GPU memory');
  const loading = { tone: 'pending', label: 'Loading', summary: '' };
  assert.equal(feed.adjustSignal(loading), loading);
  const danger = { tone: 'danger', label: 'Error', summary: '' };
  assert.equal(feed.adjustSignal(danger), danger);
  feed.dispose();
  const unknown = feedWith({ gpu: lowGpu({}, { state: 'unknown', evidence_codes: [], last_confirmed_state: 'possible_spill' }) });
  unknown.feed.start();
  await flush();
  assert.equal(unknown.feed.adjustSignal(ready), ready, 'unknown does not repaint the pill');
  unknown.feed.dispose();
});

test('dispose releases the subscription', async () => {
  const { bridge, feed } = feedWith({ gpu: lowGpu() });
  feed.start();
  await flush();
  assert.equal(bridge.listenerCount(), 1);
  feed.dispose();
  assert.equal(bridge.listenerCount(), 0);
});

// ── the real pill controller ──────────────────────────────────────────────
function pillHarness(bridge) {
  const dom = new JSDOM('<!doctype html><body><div id="slot"></div></body>');
  const { window } = dom;
  const toasts = [];
  window.jennyShell = {
    diagnostics: { getJennyStatus: async () => ({ runtime: { lifecycle: { available: true, state: 'ready', phase: 'ready' }, provider_capability_profiles: [], recent_tool_observations: [] } }) },
    ...(bridge ? { performance: bridge } : {}),
  };
  globalThis.rendererHealthPillGpu = gpuModule;
  const controller = createHealthPillController({
    window, document: window.document, slot: window.document.getElementById('slot'), deriveRuntimeHealthState,
    setActiveView() {}, setActiveSettingsSection() {}, showToastMessage: (message, options) => toasts.push({ message, options }),
  });
  return { window, controller, toasts, slot: window.document.getElementById('slot') };
}

test('the real pill: the popover carries the GPU section, Hide calls dismissWarning, the popover stays open', async (t) => {
  t.after(() => { delete globalThis.rendererHealthPillGpu; });
  const bridge = fx.createPerformanceBridge({ gpu: contentionGpu([proc('ollama.exe', 6.4)]) });
  const { window, controller, toasts, slot } = pillHarness(bridge);
  t.after(() => controller.dispose());
  await controller.refresh({ silent: true });
  await flush();
  assert.equal(toasts.length, 1, 'one toast for the episode');
  const pill = slot.querySelector('button');
  assert.match(slot.innerHTML, /data-health-tone="warning"/, 'the pill follows the warning tone');
  pill.click();
  const doc = window.document;
  const section = doc.querySelector('.workbench-health-popover [data-health-gpu]');
  assert.ok(section, 'the popover has the GPU section');
  assert.match(section.textContent, /Possible GPU memory contention/);
  assert.match(section.textContent, /Another process, ollama\.exe, holds 6\.4 GB of GPU memory\./);

  bridge.respondDismiss = () => ({ ok: true, gpu: lowGpu({}, { state: 'possible_contention', dismissed_until: Date.now() + 600_000 }) });
  doc.querySelector('[data-health-pill-action="hide-gpu-warning"]').click();
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(bridge.dismissCalls)), [{ schema_version: 1, session_id: gpuModule.HOST_SESSION_ID, warning_id: fx.UUID_A }]);
  assert.equal(controller.isPopoverOpen(), true, 'hiding the warning does not close the popover');
  assert.equal(doc.querySelector('[data-health-gpu]'), null, 'the section is gone once hidden');
  assert.doesNotMatch(slot.innerHTML, /data-health-tone="warning"/, 'and the pill is calm again');
});

test('the real pill: a GPU invalidation repaints the open popover (the signature includes the GPU fields)', async (t) => {
  t.after(() => { delete globalThis.rendererHealthPillGpu; });
  const bridge = fx.createPerformanceBridge({ gpu: fx.gpu() });
  const { window, controller } = pillHarness(bridge);
  t.after(() => controller.dispose());
  await controller.refresh({ silent: true });
  await flush();
  window.document.querySelector('button').click();
  assert.equal(window.document.querySelector('[data-health-gpu]'), null);
  bridge.current = fx.snapshot({ gpu: spillGpu() });
  bridge.emit({ session_id: null, terminal: false, scope: 'gpu' });
  await flush();
  const section = window.document.querySelector('[data-health-gpu]');
  assert.ok(section);
  assert.equal(section.dataset.gpuTone, 'danger');
  bridge.current = fx.snapshot({ gpu: fx.gpu() });
  bridge.emit({ session_id: null, terminal: false, scope: 'gpu' });
  await flush();
  assert.equal(window.document.querySelector('[data-health-gpu]'), null);
});

test('the real pill without the bridge is exactly as before', async (t) => {
  t.after(() => { delete globalThis.rendererHealthPillGpu; });
  const { window, controller } = pillHarness(null);
  t.after(() => controller.dispose());
  await controller.refresh({ silent: true });
  window.document.querySelector('button').click();
  assert.equal(window.document.querySelector('[data-health-gpu]'), null);
  assert.equal(controller.getState().tone, 'success');
});

// ── Row 194: the engine popover (state tests: tests/renderer-health-pill-popover-states.test.js) and its controller wiring ──
const { combineHealthSignal } = require('../renderer/shell/renderer-health-pill-utils.js');

const legendOf = (pop) => [...pop.querySelectorAll('.mm-legend > span')].map((node) => node.textContent);

function engineHarness(t, { diagnostics, loaded = true, lifecycle = 'ready' } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="slot"></div></body>', { pretendToBeVisual: true });
  const { window } = dom;
  const calls = { diagnostics: 0, refresh: 0, getStats: 0, load: [], unload: 0, watches: [], toasts: [] };
  const box = { diagnostics, lifecycle, loaded, t: 1_000_000, unload: null };
  const listeners = new Set();
  window.jennyShell = {
    diagnostics: { getJennyStatus: async () => ({ runtime: { engine: 'ollama', model: 'qwen3:14b', model_loaded: box.loaded, lifecycle: { available: true, state: box.lifecycle, model_state: 'ready' } } }) },
    offline: { getDiagnostics: async () => { calls.diagnostics += 1; return box.diagnostics || { preferredLocalModel: 'gemma3:27b', hardwareProfile: { gpu: { name: 'RTX 4090' } }, modelFitEstimates: [] }; } },
    system: {
      getStats: async () => { calls.getStats += 1; return { cpuPercent: 1, ramPercent: 2, gpuMemory: { available: true, usedMb: 6451, totalMb: 24576 } }; },
      refreshStats: async () => { calls.refresh += 1; return { cpuPercent: 1, ramPercent: 2, gpuMemory: { available: true, usedMb: 7475, totalMb: 24576 } }; },
      onStats: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
      setStatsWatch: async (payload) => { calls.watches.push(payload); return { watched: payload.watched }; },
    },
    models: { load: async (id) => { calls.load.push(id); return {}; }, unload: () => { calls.unload += 1; return box.unload ? box.unload() : Promise.resolve({}); } },
  };
  globalThis.rendererHealthPillGpu = gpuModule;
  const controller = createHealthPillController({ window, document: window.document, slot: window.document.getElementById('slot'), now: () => box.t, showToastMessage: (message) => calls.toasts.push(message) });
  t.after(() => { controller.dispose(); window.close(); delete globalThis.rendererHealthPillGpu; });
  return { window, controller, calls, box, push: (reading) => listeners.forEach((listener) => listener(reading)) };
}

test('cloud popover unloads only the owned llama-server and refuses stale or failed stops', async t => {
  const h = engineHarness(t);
  const shell = h.window.jennyShell;
  const server = { state: 'ready', alias: 'local-gguf', reused: false };
  const runtime = { engine: 'chatgpt', model: 'cloud-model', lifecycle: { available: true, state: 'ready' } };
  shell.diagnostics.getJennyStatus = async () => ({ runtime: { ...runtime, llama_server: { ...server } } });
  let stops = 0;
  shell.llamaServer = {
    getStatus: async () => ({ ok: true, ...server }),
    stop: async () => {
      if (++stops === 1) return { ok: false, reason: 'busy' };
      server.state = 'stopped';
      return { ok: true, ...server };
    },
  };
  await h.controller.refresh({ silent: true });
  const doc = h.window.document;
  doc.querySelector('#workbenchHealthPillButton').click();
  await flush();
  const unload = () => doc.querySelector('[data-health-pill-action="unload-llama"]');
  assert.match(unload().title, /local-gguf/);
  for (const target of [runtime, server]) {
    const prior = { ...target };
    Object.assign(target, target === runtime ? { engine: 'llama-server' } : { reused: true });
    unload().click();
    await flush(16);
    assert.equal(stops, 0);
    assert.equal(unload(), null);
    Object.assign(target, prior);
    await h.controller.refresh({ silent: true });
  }
  unload().click();
  await flush(16);
  assert.equal(stops, 1);
  assert.equal(h.calls.toasts.at(-1), 'Could not unload the model.');
  unload().click();
  await flush(16);
  assert.equal(stops, 2);
  assert.equal(h.calls.unload, 0);
  assert.equal(unload(), null);
  assert.equal(doc.querySelector('.workbench-health-popover-name').textContent, 'cloud-model');
  assert.equal(doc.querySelector('.workbench-health-popover-badge').textContent, 'Cloud');
});

test('the real pill: opening reads the default and the card name once, shows the block, and registers as a watcher', async (t) => {
  const h = engineHarness(t);
  await h.controller.refresh({ silent: true });
  assert.equal(h.calls.diagnostics, 0, 'nothing is read while the popover is closed');
  h.window.document.querySelector('#workbenchHealthPillButton').click();
  await flush();
  const pop = h.window.document.getElementById('workbenchHealthPopover');
  assert.equal(h.calls.diagnostics, 1);
  assert.deepEqual(h.calls.watches, [{ source: 'popover', watched: true }]);
  assert.equal(pop.getAttribute('aria-label'), 'Engine and graphics memory');
  assert.equal(pop.querySelector('.workbench-health-popover-memory-card').textContent, 'RTX 4090 · 24 GB');
  assert.equal(pop.querySelector('.workbench-health-popover-meta').textContent, 'Ollama · default is gemma3:27b');
  assert.equal(pop.querySelector('.workbench-health-popover-hint').textContent, 'New chats use it while it stays loaded.');
  assert.equal(h.calls.refresh, 1, 'opening reads the card once: nothing read it while idle, so a pushed reading could be old');
  assert.equal(h.calls.getStats, 0, 'one forced read, no second one');
  assert.deepEqual(legendOf(pop), ['7.3 GB in use · measured', '16.7 GB free']);
  const gpuReading = (gpuMemory) => ({ cpuPercent: 1, ramPercent: 2, gpuMemory: { available: true, usedMb: 7475, totalMb: 24576, ...gpuMemory } });
  const bar = pop.querySelector('.mm-bar');
  h.push(gpuReading({ usedMb: 12_288 }));
  assert.deepEqual(legendOf(pop), ['12 GB in use · measured', '12 GB free'], 'the 2 s push moves the open popover');
  assert.equal(h.window.document.getElementById('workbenchHealthPopover'), pop, 'patched in place, never rebuilt');
  assert.equal(pop.querySelector('.mm-bar'), bar, 'the bar moves in place');
  h.push(gpuReading({ adapterMemory: { used_bytes: 3 * 1024 ** 3, total_bytes: 8 * 1024 ** 3 } }));
  const shared = h.window.document.getElementById('workbenchHealthPopover');
  assert.deepEqual(legendOf(shared), ['3 GB in use · measured', '5 GB free'], 'the shared adapter reading wins over usedMb / totalMb');
  assert.equal(shared.querySelector('.mm-bar').getAttribute('aria-label'), 'GPU memory: 3 GB in use of 8 GB');
  assert.equal(shared.querySelector('.workbench-health-popover-memory-card').textContent, 'RTX 4090 · 8 GB');
});

test('Unload keeps the popover open, its button busy and focused, until the runtime moves (D4 A)', async (t) => {
  const h = engineHarness(t);
  await h.controller.refresh({ silent: true });
  const doc = h.window.document;
  doc.querySelector('#workbenchHealthPillButton').click();
  await flush();
  assert.equal(doc.querySelector('[data-health-pill-action="recheck-gpu"]'), null, 'no Recheck: the reading is live');
  assert.doesNotMatch(doc.getElementById('workbenchHealthPopover').textContent, /Read when you opened this/);
  assert.equal(h.calls.refresh, 1, 'nothing reads the card again');
  let finish;
  h.box.unload = () => new Promise((resolve) => { finish = resolve; });
  const unload = doc.querySelector('[data-health-pill-action="unload-model"]');
  unload.focus();
  unload.click();
  await flush();
  assert.equal(h.calls.unload, 1);
  assert.equal(h.controller.isPopoverOpen(), true, 'an engine action keeps the popover open');
  assert.equal(doc.querySelector('[data-health-pill-action="unload-model"]'), unload, 'the same button, patched in place');
  assert.equal(doc.activeElement, unload, 'and it keeps focus');
  assert.equal(unload.getAttribute('aria-busy'), 'true');
  assert.equal(unload.textContent, 'Unloading…');
  assert.equal(doc.querySelector('[data-health-pill-action="load-default"]').disabled, true, 'the other buttons wait');
  assert.equal(doc.querySelector('.workbench-health-popover-badge').textContent, 'Unloading');
  unload.click();
  await flush();
  assert.equal(h.calls.unload, 1, 'one engine action at a time');
  h.box.loaded = false;
  await h.controller.refresh({ silent: true });
  await flush();
  assert.equal(doc.querySelector('.workbench-health-popover-badge').textContent, 'Idle', 'the runtime moved: the busy state ends');
  assert.equal(doc.querySelector('[aria-busy]'), null);
  assert.equal(doc.activeElement, doc.querySelector('[data-health-pill-action="load-default"]'), 'focus lands on the button in its place');
  finish({});
  await flush();
  assert.equal(h.calls.toasts.length, 0);
});

test('a failed engine action gives the buttons back with a toast; one that changed nothing ends at the next read; links close', async (t) => {
  const h = engineHarness(t);
  await h.controller.refresh({ silent: true });
  const doc = h.window.document;
  doc.querySelector('#workbenchHealthPillButton').click();
  await flush();
  h.box.unload = () => Promise.reject(new Error('busy'));
  doc.querySelector('[data-health-pill-action="unload-model"]').click();
  await flush();
  assert.deepEqual(h.calls.toasts, ['Could not unload the model.']);
  assert.equal(doc.querySelector('[aria-busy]'), null, 'the failure ends the busy state');
  assert.equal(doc.querySelector('[data-health-pill-action="load-default"]').disabled, false);
  h.box.unload = null;
  doc.querySelector('[data-health-pill-action="unload-model"]').click();
  await flush(16);
  assert.equal(h.calls.unload, 2);
  assert.equal(doc.querySelector('[aria-busy]'), null, 'settled with the runtime unchanged: the read after it ends the busy state');
  doc.querySelector('[data-health-pill-action="load-default"]').click();
  await flush();
  assert.deepEqual(h.calls.load, ['gemma3:27b']);
  assert.equal(h.controller.isPopoverOpen(), true);
  doc.querySelector('[data-health-pill-action="open-models"]').click();
  assert.equal(h.controller.isPopoverOpen(), false, 'a link navigates and closes the popover');
});

test('a processor-only push skips a closed Technical details; opening it shows the current load', async (t) => {
  const h = engineHarness(t);
  await h.controller.refresh({ silent: true });
  const doc = h.window.document;
  doc.querySelector('#workbenchHealthPillButton').click();
  await flush();
  const markupUtils = require('../renderer/shell/renderer-health-pill-markup-utils.js');
  const original = markupUtils.buildPopoverRegions;
  let builds = 0;
  markupUtils.buildPopoverRegions = (...args) => { builds += 1; return original(...args); };
  t.after(() => { markupUtils.buildPopoverRegions = original; });
  const reading = (cpuPercent) => ({ cpuPercent, ramPercent: 2, gpuMemory: { available: true, usedMb: 7475, totalMb: 24576 } });
  h.push(reading(55));
  assert.equal(builds, 0, 'nothing on screen changed: no rebuild');
  const fold = doc.querySelector('.workbench-health-popover-tech');
  fold.open = true;
  await new Promise((resolve) => setTimeout(resolve, 5)); // the toggle event is a queued task
  assert.equal(builds, 1);
  assert.match(fold.textContent, /CPU 55%/);
  h.push(reading(9));
  assert.match(doc.querySelector('.workbench-health-popover-tech').textContent, /CPU 9%/, 'an open fold stays live');
  assert.equal(doc.querySelector('.workbench-health-popover-tech'), fold, 'and stays open in place');
});

test('the card name fills in when the sidecar becomes ready, and facts survive close for five minutes', async (t) => {
  const noCard = { preferredLocalModel: 'gemma3:27b', hardwareProfile: null, modelFitEstimates: [] };
  const h = engineHarness(t, { diagnostics: noCard, lifecycle: 'starting' });
  await h.controller.refresh({ silent: true });
  const pill = () => h.window.document.querySelector('#workbenchHealthPillButton');
  const card = () => h.window.document.querySelector('.workbench-health-popover-memory-card');
  pill().click();
  await flush();
  assert.equal(h.calls.diagnostics, 1);
  assert.equal(card().textContent, '24 GB', 'no card name yet: the size alone');
  h.box.lifecycle = 'ready';
  h.box.diagnostics = null; // the default fixture: RTX 4090
  await h.controller.refresh({ silent: true });
  await flush();
  assert.equal(h.calls.diagnostics, 2, 'becoming ready re-reads once');
  assert.equal(card().textContent, 'RTX 4090 · 24 GB');
  await h.controller.refresh({ silent: true });
  await flush();
  assert.equal(h.calls.diagnostics, 2, 'staying ready reads nothing');
  pill().click();
  pill().click();
  await flush();
  assert.equal(h.calls.diagnostics, 2, 'reopened inside five minutes with a card known: nothing read');
  pill().click();
  h.box.t += 5 * 60 * 1000 + 1;
  pill().click();
  await flush();
  assert.equal(h.calls.diagnostics, 3, 'older facts are read again');
});

test('busy ends on a status read begun after the call settled, never an older one; a call that never answers ends at 60 s', async () => {
  let seq = 0;
  let clock = 0;
  let hang = false;
  const window = { jennyShell: { models: { unload: () => (hang ? new Promise(() => {}) : Promise.resolve({})) } } };
  const facts = gpuModule.createEngineFacts({ window, now: () => clock, fetchSeq: () => seq, onChange() {}, toast() {}, refresh() {} });
  const snap = { runtime: { engine: 'ollama', model: 'qwen3:14b', model_loaded: true, lifecycle: { state: 'ready', model_state: 'ready' } } };
  facts.noteSnapshot(snap, ++seq);
  const begunBefore = ++seq; // the click-time read, still in flight when the call settles
  assert.equal(facts.run('unload-model'), true);
  assert.equal(facts.run('open-models'), false, 'not an engine action');
  await flush();
  facts.noteSnapshot(snap, begunBefore);
  assert.equal(facts.pending(), 'unload-model', 'a read begun before the call settled keeps the buttons busy');
  facts.noteSnapshot(snap, ++seq);
  assert.equal(facts.pending(), null, 'the next read ends it, runtime unchanged');
  hang = true;
  facts.run('unload-model');
  facts.noteSnapshot(snap, ++seq);
  assert.equal(facts.pending(), 'unload-model');
  clock += 60_001;
  facts.noteSnapshot(snap, ++seq);
  assert.equal(facts.pending(), null, 'a hung bridge call gives the buttons back');
});

// Row 201 C1 / OD-1: a team model is on a teammate's GPU: its formatted name, the team, and no Unload.
const TEAM_RUNTIME = { engine: 'openai-compatible', model: 'team/team_alpha1/qwen3:8b', model_loaded: true };

test('the title-bar words for a team model are its formatted name', () => {
  const signalOf = (runtime) => { const snapshot = { runtime: { ...runtime, lifecycle: { available: true, state: 'ready', model_state: 'ready' } } }; return gpuModule.nameSignal(combineHealthSignal(snapshot, { now: 12_000 }), snapshot); };
  assert.deepEqual([signalOf(TEAM_RUNTIME).words, signalOf(TEAM_RUNTIME).kind], ['qwen3:8b', 'team']);
  // An API model is named as its provider names it, not by Jenny's routing id.
  assert.equal(signalOf({ engine: 'api-provider', model: 'api-provider/anthropic-api/claude-haiku-5-5', model_loaded: true }).words, 'Anthropic API · claude-haiku-5-5');
});

test('row 201: facts ask for team names only after the pill named a team model, so a Team-off PC builds no Team service', async () => {
  let asked = 0;
  const window = { jennyShell: { offline: { getDiagnostics: async () => ({ preferredLocalModel: 'qwen3:8b' }) },
    system: { refreshStats: async () => null },
    team: { status: async () => { asked += 1; return { teams: [{ team_id: 'team_a', team_name: 'Alpha' }] }; } } } };
  const facts = gpuModule.createEngineFacts({ window, onChange: () => {} });
  const ready = { plain: true, lifecycleState: 'ready' };
  gpuModule.nameSignal(ready, { runtime: { model: 'qwen3:8b', model_loaded: true } });
  await facts.load();
  assert.equal(asked, 0, 'a local model: no team call');
  gpuModule.nameSignal(ready, { runtime: { model: 'team/team_a/qwen3:8b' } });
  await facts.load();
  assert.equal(asked, 1);
  assert.deepEqual(facts.facts().teams, { team_a: 'Alpha' });
});
