'use strict';

/* Top chrome, one row (area 1): the health signal in the title bar's right
 * cluster. Badge at the caption role (never under the 12px floor), the
 * accessible name carries every visible segment, the Auto chip is its own
 * button, and the popover's facts carry CPU / GPU / VRAM with a "Show load in
 * title bar" switch. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const {
  buildPillMarkup,
  buildPopoverMarkup,
} = require('../renderer/shell/renderer-health-pill-markup-utils');
const { createHealthPillController, combineHealthSignal } = require('../renderer/shell/renderer-health-pill-utils');
const { nameSignal } = require('../renderer/shell/renderer-health-pill-gpu');
const { initToggleHandlers } = require('../renderer/inventory/toggle-switch');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

function fragment(html) {
  const doc = new JSDOM('<!doctype html><body></body>').window.document;
  const host = doc.createElement('div');
  host.innerHTML = html;
  return host;
}

const READY = { tone: 'success', label: 'Ready', segments: [{ tone: 'neutral', label: 'Remote · 2 devices' }] };
const STATS = {
  cpuPercent: 21.4,
  ramPercent: 40.2,
  arch: 'x64',
  platform: 'win32',
  gpuMemory: { available: true, usedMb: 13926, totalMb: 16282, utilAvailable: true, utilPercent: 93.2 },
};
const SNAPSHOT = { runtime: { engine: 'llama-server', model: 'qwen3.8-27b', model_loaded: true, lifecycle: { available: true, state: 'ready' } } };

test('error badge renders at the caption role exactly, 14px tall', () => {
  const css = loadCascade();
  const badge = '.workbench-health-pill-error-badge';
  assertDeclares(css, badge, { 'font-size': 'var(--font-size-caption)', height: '14px', 'line-height': '14px' }, { at: null });
  const scaled = css.rulesFor(badge, { at: null }).flatMap((rule) => rule.declarations).filter(([, value]) => /calc\(/.test(value));
  assert.deepEqual(scaled, [], 'no calc() scaling of the role token');
});

test('the accessible name carries every visible segment, the remote one included', () => {
  const host = fragment(buildPillMarkup(READY, {
    unseenErrorCount: 1, engine: 'llama-server', model: 'qwen3.8-27b',
  }));
  const pill = host.querySelector('#workbenchHealthPillButton');
  assert.equal(pill.getAttribute('aria-label'), 'Ready · llama-server · qwen3.8-27b · 1 recent error · Remote · 2 devices');
  assert.equal(pill.getAttribute('title'), pill.getAttribute('aria-label'));
  const remote = pill.querySelector('.workbench-health-pill-label[data-health-tone="neutral"]');
  assert.equal(remote?.textContent, 'Remote · 2 devices', 'the remote segment is visible in the pill');

  const loading = fragment(buildPillMarkup({ tone: 'pending', label: 'Loading qwen · 0:14', statusLabel: 'Loading qwen' }, {}));
  assert.equal(loading.querySelector('#workbenchHealthPillButton').getAttribute('aria-label'), 'Loading qwen',
    'the still status label, never the ticking clock');
});

test('the Auto chip is its own button beside the dot, named "Run mode: Auto"', () => {
  const host = fragment(buildPillMarkup(READY, { runMode: 'auto' }));
  const pill = host.querySelector('#workbenchHealthPillButton');
  const chip = host.querySelector('button.workbench-health-pill-mode');
  assert.ok(chip, 'a button');
  assert.equal(pill.contains(chip), false, 'not nested in the health button');
  assert.equal(chip.previousElementSibling, pill);
  assert.equal(chip.getAttribute('aria-label'), 'Run mode: Auto');
  assert.equal(chip.textContent, 'Auto');
  assert.equal(chip.dataset.healthPillAction, 'open-run-mode');
  assert.doesNotMatch(pill.getAttribute('aria-label'), /Auto/, 'the dot names health only');

  const paused = fragment(buildPillMarkup(READY, { runMode: 'auto', pauseState: 'paused' }));
  assert.equal(paused.querySelector('button.workbench-health-pill-mode').getAttribute('aria-label'), 'Run mode: Auto · Paused');
  assert.equal(fragment(buildPillMarkup(READY, { runMode: 'ask' })).querySelector('.workbench-health-pill-mode'), null);
});

test('popover facts carry CPU, GPU and VRAM when telemetry is available', () => {
  const state = { toneLabel: READY, error: '' };
  const host = fragment(buildPopoverMarkup(state, SNAPSHOT, { systemStats: STATS }));
  const load = host.querySelector('.workbench-health-popover-facts [data-health-fact="load"]');
  assert.ok(load, 'a load fact');
  assert.equal(load.textContent, 'CPU 21% · GPU 93% · VRAM 13.6 / 15.9 GB');

  const noGpu = fragment(buildPopoverMarkup(state, SNAPSHOT, { systemStats: { ...STATS, gpuMemory: { available: false } } }));
  assert.equal(noGpu.querySelector('[data-health-fact="load"]').textContent, 'CPU 21% · RAM 40%');

  const none = fragment(buildPopoverMarkup(state, SNAPSHOT, {}));
  assert.equal(none.querySelector('[data-health-fact="load"]'), null, 'no stats yet: no fabricated zeros');
});

test('popover links and the title-bar read-out switch', () => {
  const state = { toneLabel: READY, error: '' };
  const off = fragment(buildPopoverMarkup(state, SNAPSHOT, { systemStats: STATS, titlebarLoad: false }));
  const links = [...off.querySelectorAll('nav.workbench-health-popover-nav [data-health-pill-action]')]
    .map((node) => [node.dataset.healthPillAction, node.textContent]);
  assert.deepEqual(links, [
    ['open-models', 'Models'],
    ['open-runtime-health', 'Diagnostics'],
    ['open-logs', 'Logs'],
  ]);
  assert.equal(off.querySelector('[data-health-pill-action="toggle-titlebar-load"]'), null, 'the old toggle button is gone');
  const switchOf = (host) => host.querySelector('.workbench-health-popover-pref [role="switch"]');
  assert.equal(switchOf(off).getAttribute('aria-checked'), 'false');
  assert.equal(off.querySelector('.workbench-health-popover-pref').textContent, 'Show load in title bar');
  const on = fragment(buildPopoverMarkup(state, SNAPSHOT, { systemStats: STATS, titlebarLoad: true }));
  assert.equal(switchOf(on).getAttribute('aria-checked'), 'true');
  assert.equal(on.querySelector('.workbench-health-popover-pref').textContent, 'Show load in title bar', 'one label, whatever the state');
});

test('popover copy renders through the translator: actions, status and the pluralized issue count', (t) => {
  const MARKUP_MODULE = require.resolve('../renderer/shell/renderer-health-pill-markup-utils');
  const previous = globalThis.jennyI18n;
  globalThis.jennyI18n = { t: (key) => `«${key}»`, tn: (key, count) => `«${key}:${count}»` };
  delete require.cache[MARKUP_MODULE];
  t.after(() => {
    globalThis.jennyI18n = previous;
    delete require.cache[MARKUP_MODULE];
    require(MARKUP_MODULE);
  });
  const translated = require(MARKUP_MODULE);
  const state = { toneLabel: READY, error: '' };
  const host = fragment(translated.buildPopoverMarkup(state, SNAPSHOT, { systemStats: STATS, titlebarLoad: false }));
  const labels = [...host.querySelectorAll('.workbench-health-popover-nav [data-health-pill-action], .workbench-health-popover-pref .inv-toggle-label')].map((node) => node.textContent);
  assert.equal(labels.length, 4);
  for (const label of labels) assert.match(label, /^«[\w.]+»$/, `link or switch label "${label}" is translated`);
  assert.equal(host.querySelector('.workbench-health-popover-nav').getAttribute('aria-label'), '«healthPill.popover.navLabel»');
  const failed = fragment(translated.buildPopoverMarkup({ toneLabel: READY, error: 'boom' }, SNAPSHOT, {}));
  assert.equal(failed.querySelector('.workbench-health-popover-status span:last-child').textContent, '«healthPill.error»');
  const pending = fragment(translated.buildPopoverMarkup(state, null, {}));
  assert.equal(pending.querySelector('.workbench-health-popover-empty').textContent, '«healthPill.popover.loading»');
  const issues = translated.formatRecentIssues({ logs: { available: true, recent_issues: [{}, {}] } });
  assert.equal(issues.html, '«healthPill.recentIssueCount:2»');
});

function createControllerHarness(t) {
  const dom = new JSDOM('<!doctype html><body><div class="titlebar-status"><div id="metricList" hidden></div><div id="slot"></div></div><div class="composer" data-toolbar-compact><div class="composer-settings-group"><div id="composerRunModeSlot"><button type="button" aria-pressed="false">Ask</button><button type="button" aria-pressed="true">Auto</button></div></div><button type="button" class="composer-settings-summary">Settings</button></div></body>', { pretendToBeVisual: true });
  const { window } = dom;
  const slot = window.document.getElementById('slot');
  const statsListeners = new Set();
  const watches = [];
  const previousRunModeControl = globalThis.rendererRunModeControl;
  globalThis.rendererRunModeControl = { currentRunMode: () => 'auto' };
  window.jennyShell = {
    diagnostics: { getJennyStatus: async () => SNAPSHOT },
    system: {
      getStats: async () => STATS,
      onStats(listener) { statsListeners.add(listener); return () => statsListeners.delete(listener); },
      setStatsWatch: async (payload) => { watches.push(payload); return { watched: payload.watched }; },
    },
  };
  const views = [];
  // The compact composer's settings pill: the real one flips data-settings-open.
  const harness = { summaryClicks: 0 };
  const composer = window.document.querySelector('.composer');
  window.document.querySelector('.composer-settings-summary').addEventListener('click', () => {
    harness.summaryClicks += 1;
    composer.toggleAttribute('data-settings-open');
  });
  const controller = createHealthPillController({
    window,
    document: window.document,
    slot,
    setActiveView: (view) => views.push(view),
  });
  t.after(() => {
    controller.dispose();
    if (previousRunModeControl === undefined) delete globalThis.rendererRunModeControl;
    else globalThis.rendererRunModeControl = previousRunModeControl;
    window.close();
  });
  return { window, slot, controller, views, statsListeners, watches, get summaryClicks() { return harness.summaryClicks; } };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test('the chip opens the run-mode setting (the composer switcher), not the health dialog', async (t) => {
  const h = createControllerHarness(t);
  await h.controller.refresh?.();
  const chip = h.slot.querySelector('button.workbench-health-pill-mode');
  assert.ok(chip, 'auto mode shows the chip');
  chip.click();
  await settle();
  assert.equal(h.controller.isPopoverOpen(), false, 'the health dialog stays closed');
  assert.deepEqual(h.views, ['chat']);
  assert.equal(h.summaryClicks, 1, 'a compact composer opens its settings group first');
  assert.equal(h.window.document.activeElement, h.window.document.querySelector('#composerRunModeSlot [aria-pressed="true"]'));
  chip.click();
  await settle();
  assert.equal(h.summaryClicks, 1, 'an open group is not toggled shut again');
});

test('in split view the chip focuses the switcher in the focused pane, not in pane 0', async (t) => {
  const pane0 = '<div class="chat-pane" id="chatPane0" data-pane-id="0" data-pane-focused="false"><div class="composer"><div id="composerRunModeSlot"><button type="button" aria-pressed="true">Auto</button></div></div></div>';
  const pane1 = '<div class="chat-pane" data-pane-id="1" data-pane-focused="true"><div class="composer" data-toolbar-compact><div class="composer-settings-group"><div data-chat-node="composerRunModeSlot"><button type="button" aria-pressed="false">Ask</button><button type="button" aria-pressed="true" id="paneOneAuto">Auto</button></div></div><button type="button" class="composer-settings-summary">Settings</button></div></div>';
  const dom = new JSDOM(`<!doctype html><body><div id="slot"></div><section id="chatView">${pane0}${pane1}</section></body>`, { pretendToBeVisual: true });
  const { window } = dom;
  const previousRunModeControl = globalThis.rendererRunModeControl;
  globalThis.rendererRunModeControl = { currentRunMode: () => 'auto' };
  window.jennyShell = { diagnostics: { getJennyStatus: async () => SNAPSHOT } };
  let paneOneSummaryClicks = 0;
  const paneOneComposer = window.document.querySelector('[data-pane-id="1"] .composer');
  paneOneComposer.querySelector('.composer-settings-summary').addEventListener('click', () => {
    paneOneSummaryClicks += 1;
    paneOneComposer.toggleAttribute('data-settings-open');
  });
  const controller = createHealthPillController({ window, document: window.document, slot: window.document.getElementById('slot'), setActiveView: () => {} });
  t.after(() => {
    controller.dispose();
    if (previousRunModeControl === undefined) delete globalThis.rendererRunModeControl;
    else globalThis.rendererRunModeControl = previousRunModeControl;
    window.close();
  });
  await controller.refresh?.();
  window.document.querySelector('#slot button.workbench-health-pill-mode').click();
  await settle();
  assert.equal(window.document.activeElement?.id, 'paneOneAuto', 'the pressed segment in the focused pane');
  assert.equal(paneOneSummaryClicks, 1, 'the compact settings group in the focused pane opens');
});

test('the popover reads machine load only while open, in its fold, and the switch asks Settings to flip the read-out', async (t) => {
  const h = createControllerHarness(t);
  await h.controller.refresh?.();
  assert.equal(h.statsListeners.size, 0, 'no stats subscription while closed');
  h.slot.querySelector('#workbenchHealthPillButton').click();
  await settle();
  assert.equal(h.statsListeners.size, 1);
  assert.deepEqual(h.watches, [{ source: 'popover', watched: true }], 'opening declares the popover a stats watcher');
  const popover = h.window.document.getElementById('workbenchHealthPopover');
  const system = () => [...popover.querySelectorAll('.workbench-health-popover-grid dt')].find((dt) => dt.textContent === 'System').nextElementSibling.textContent;
  const push = (stats) => { for (const listener of h.statsListeners) listener(stats); };
  push({ ...STATS, cpuPercent: 64 });
  popover.querySelector('.workbench-health-popover-tech').open = true;
  await settle();
  assert.equal(system(), 'CPU 64% · GPU 93% · RAM 40%', 'opening the fold shows the current load');
  push({ ...STATS, cpuPercent: 12 });
  assert.match(system(), /^CPU 12%/, 'live while the fold is open');

  const metricList = h.window.document.getElementById('metricList');
  const requests = [];
  h.window.document.addEventListener('jenny:titlebar-load-toggle', (event) => {
    requests.push(event.detail);
    metricList.hidden = !event.detail.enabled; // Settings flips the read-out synchronously
  });
  initToggleHandlers(h.window.document); // the inventory barrel installs this once in the app
  const toggle = popover.querySelector('[data-inv-toggle="health-titlebar-load"]');
  assert.equal(toggle.getAttribute('aria-checked'), 'false');
  toggle.click();
  assert.deepEqual(requests, [{ enabled: true }], 'the read-out is hidden, so the switch shows it');
  assert.equal(h.controller.isPopoverOpen(), true, 'the switch keeps the popover open');
  assert.equal(popover.querySelector('[data-inv-toggle="health-titlebar-load"]'), toggle, 'patched in place');
  assert.equal(toggle.getAttribute('aria-checked'), 'true');
  toggle.click();
  assert.deepEqual(requests.at(-1), { enabled: false });
  assert.equal(toggle.getAttribute('aria-checked'), 'false', 'the switch follows the record Settings keeps');

  h.slot.querySelector('#workbenchHealthPillButton').click();
  assert.equal(h.controller.isPopoverOpen(), false);
  assert.equal(h.statsListeners.size, 0, 'closing drops the subscription');
  assert.deepEqual(h.watches.at(-1), { source: 'popover', watched: false }, 'and releases the watch');
});

test('a switch request Settings never applies is undone at the next refresh', async (t) => {
  const h = createControllerHarness(t);
  await h.controller.refresh?.();
  h.slot.querySelector('#workbenchHealthPillButton').click();
  await settle();
  initToggleHandlers(h.window.document);
  const toggle = h.window.document.querySelector('[data-inv-toggle="health-titlebar-load"]');
  toggle.click();
  assert.equal(toggle.getAttribute('aria-checked'), 'true', 'the switch moves at once');
  for (const listener of h.statsListeners) listener({ ...STATS, cpuPercent: 30 });
  assert.equal(toggle.getAttribute('aria-checked'), 'false', 'the read-out never changed, so the switch follows it back');
});

test('the control names the model beside the dot, with the hint in its tooltip', () => {
  const named = fragment(buildPillMarkup({ tone: 'success', label: 'Ready', words: 'qwen3:14b', segments: [] }, { engine: 'ollama', model: 'qwen3:14b' }));
  const pill = named.querySelector('#workbenchHealthPillButton');
  assert.ok(pill.classList.contains('workbench-health-pill--named'));
  assert.equal(pill.querySelector('.workbench-health-pill-label').textContent, 'qwen3:14b', 'a healthy dot carries the name');
  assert.equal(pill.title, 'qwen3:14b. Click for the engine and graphics memory.');
  assert.equal(pill.getAttribute('aria-label'), 'qwen3:14b');
  const plain = fragment(buildPillMarkup(READY, {})).querySelector('#workbenchHealthPillButton');
  assert.equal(plain.classList.contains('workbench-health-pill--named'), false, 'no words: the old control');
  assert.equal(plain.querySelector('.workbench-health-pill-label[data-health-tone]'), plain.querySelector('.workbench-health-pill-label'));
});

test('warnings and errors keep priority over the model name', () => {
  const snapshot = { runtime: { engine: 'ollama', model: 'qwen3:14b', model_loaded: true, lifecycle: { available: true, state: 'ready', model_state: 'ready' } } };
  const named = nameSignal(combineHealthSignal(snapshot, {}), snapshot);
  assert.equal(named.words, 'qwen3:14b');
  for (const tone of ['warning', 'danger']) {
    const signal = nameSignal(combineHealthSignal(snapshot, { deriveRuntimeHealthState: () => ({ tone, summary: 'x' }) }), snapshot);
    assert.equal(signal.words, undefined, `${tone} derived state owns the words`);
    assert.equal(signal.label, tone === 'warning' ? 'Degraded' : 'Blocked');
  }
  const other = { runtime: { ...snapshot.runtime, lifecycle: { available: true, state: 'starting' } } };
  assert.equal(nameSignal(combineHealthSignal(other, {}), other).words, undefined, 'starting, stopped and the like keep their words');
});

test('the named control and the engine popover lift the approved rules', () => {
  const css = loadCascade();
  assertDeclares(css, '.workbench-health-pill--named .workbench-health-pill-label', { 'max-inline-size': '22ch' }, { at: null });
  assertDeclares(css, '.workbench-health-popover--engine', { width: '360px' }, { at: null });
  assertDeclares(css, '.workbench-health-popover-tech > summary', { cursor: 'pointer' }, { at: null });
});

test('a state word is marked so it never clips; a model name may', () => {
  const pill = (signal) => fragment(buildPillMarkup({ segments: [], ...signal }, {})).querySelector('#workbenchHealthPillButton');
  const marked = (signal) => pill(signal).classList.contains('workbench-health-pill--state');
  assert.equal(marked({ tone: 'danger', label: 'Model failed', words: 'Model failed', kind: 'failed' }), true);
  assert.equal(marked({ tone: 'muted', label: 'Ready', words: 'No model loaded', kind: 'idle' }), true);
  assert.equal(marked({ tone: 'pending', label: 'Starting' }), true);
  assert.equal(marked({ tone: 'success', label: 'Ready', words: 'qwen3:14b', kind: 'loaded' }), false);
  assert.equal(marked({ tone: 'pending', label: 'Loading qwen 0:14', words: 'Loading qwen 0:14', kind: 'loading', loading: true }), false);
});
