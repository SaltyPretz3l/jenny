'use strict';

/* Row 59 checkpoint 6 (renderer): the rail controller with a fake window.jennyShell.performance bridge.
   The Performance section appears after the last section only while the counter is on, is never one of
   the persisted sections, follows its own session, reads nothing while the rail is not shown (row 195),
   and releases everything on dispose. */

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { flush, docked } = require('./helpers/session-rail-fixture.js');
const fx = require('./helpers/performance-snapshot-fixture.js');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');
const perf = require('../renderer/chat/renderer-session-rail-performance.js');
const rails = require('../renderer/chat/renderer-session-rail.js');

const sections = (f) => [...f.doc.querySelectorAll('[data-section]')].map((node) => node.dataset.section);
const writingState = (f) => f.section('performance').querySelector('[data-row-key="writing"]').dataset.state;

test('counter on: the Performance section is appended after the last section, folded to its headline number, with the 2x2 grid and the GPU line', async () => {
  const bridge = fx.createPerformanceBridge();
  const f = await docked({ performance: bridge });
  assert.equal(sections(f).at(-1), 'performance', 'appended after every other section');
  assert.equal(sections(f).filter((key) => key === 'performance').length, 1);
  assert.deepEqual(bridge.snapshotCalls, [{ schema_version: 1, session_id: 'sess_a' }]);
  const section = f.section('performance');
  assert.equal(section.hidden, false);
  assert.equal(section.querySelector('[data-rail-performance-head]').getAttribute('aria-expanded'), 'false');
  assert.equal(section.querySelector('.session-rail-section-title').textContent, 'Performance');
  assert.equal(section.querySelector('[data-rail-perf-value]').textContent, '182 tok/s');
  assert.deepEqual([...section.querySelectorAll('.session-rail-perf-label')].map((node) => node.textContent), ['Writing', 'First token', 'Prompt reading', 'Cached']);
  assert.equal(section.querySelector('.session-rail-perf-grid').children.length, 4);
  assert.equal(section.querySelector('[data-gpu-cue="line"]').textContent, 'GPU: 24.8 / 32.0 GB used');
  assert.equal(f.rail().querySelector('.session-rail-tray').lastElementChild, section, 'last in the tray');
  f.api.dispose();
});

test('the section is not persisted: opening it writes nothing and leaves the summary disclosures alone', async () => {
  const bridge = fx.createPerformanceBridge();
  const f = await docked({ performance: bridge });
  const head = f.section('performance').querySelector('[data-rail-performance-head]');
  head.click();
  await flush();
  assert.equal(head.getAttribute('aria-expanded'), 'true');
  assert.equal(f.bridge.setViewCalls.length, 0, 'no workspace-view write');
  head.click();
  assert.equal(head.getAttribute('aria-expanded'), 'false');
  f.api.dispose();
});

test('counter off: the section is not in the DOM at all', async () => {
  const bridge = fx.createPerformanceBridge({ settings: fx.settings({ show_counter: false }) });
  const f = await docked({ performance: bridge });
  assert.equal(sections(f).includes('performance'), false);
  f.api.dispose();
});

test('no performance bridge: nothing renders and nothing throws', async () => {
  const f = await docked();
  assert.equal(sections(f).includes('performance'), false);
  f.api.dispose();
});

test('a settings invalidation shows and hides the section', async () => {
  const bridge = fx.createPerformanceBridge({ settings: fx.settings({ show_counter: false }) });
  const f = await docked({ performance: bridge });
  bridge.current = fx.snapshot({ settings: fx.settings({ show_counter: true }) });
  bridge.emit({ session_id: null, terminal: false, scope: 'settings' });
  await flush();
  assert.equal(sections(f).includes('performance'), true);
  bridge.current = fx.snapshot({ settings: fx.settings({ show_counter: false }) });
  bridge.emit({ session_id: null, terminal: false, scope: 'settings' });
  await flush();
  assert.equal(sections(f).includes('performance'), false);
  f.api.dispose();
});

test('invalidations: this session and host-wide events refetch; another session does not; one request in flight', async () => {
  const bridge = fx.createPerformanceBridge();
  const f = await docked({ performance: bridge });
  const base = bridge.snapshotCalls.length;
  bridge.emit({ session_id: 'sess_other', terminal: false, scope: 'inference' });
  await flush();
  assert.equal(bridge.snapshotCalls.length, base, 'another session’s metrics are never fetched for this rail');
  bridge.emit({ session_id: 'sess_a', terminal: false, scope: 'inference' });
  await flush();
  assert.equal(bridge.snapshotCalls.length, base + 1);
  bridge.emit({ session_id: null, terminal: false, scope: 'gpu' });
  await flush();
  assert.equal(bridge.snapshotCalls.length, base + 2, 'a host-wide GPU change refreshes the scope line');

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  bridge.respondSnapshot = async () => { await gate; return bridge.current; };
  bridge.emit({ session_id: 'sess_a', terminal: false, scope: 'inference' });
  bridge.emit({ session_id: 'sess_a', terminal: false, scope: 'inference' });
  bridge.emit({ session_id: 'sess_a', terminal: true, scope: 'inference' });
  await flush();
  assert.equal(bridge.snapshotCalls.length, base + 3, 'the burst waits behind the request in flight');
  release();
  await flush(12);
  assert.equal(bridge.snapshotCalls.length, base + 4, 'exactly one follow-up');
  f.api.dispose();
});

test('counter off: only a settings change refetches (no polling for a section nobody sees)', async () => {
  const bridge = fx.createPerformanceBridge({ settings: fx.settings({ show_counter: false, gpu_warnings_enabled: false }) });
  const f = await docked({ performance: bridge });
  const base = bridge.snapshotCalls.length;
  bridge.emit({ session_id: 'sess_a', terminal: false, scope: 'inference' });
  bridge.emit({ session_id: null, terminal: false, scope: 'gpu' });
  await flush();
  assert.equal(bridge.snapshotCalls.length, base);
  bridge.emit({ session_id: null, terminal: false, scope: 'settings' });
  await flush();
  assert.equal(bridge.snapshotCalls.length, base + 1);
  f.api.dispose();
});

test('a session change clears the old reading and asks for the new session', async () => {
  const bridge = fx.createPerformanceBridge();
  const f = await docked({ performance: bridge });
  assert.equal(writingState(f), 'available');
  bridge.respondSnapshot = (request) => (request.session_id === 'sess_b'
    ? fx.snapshot({ inference: fx.inference({ live_decode: fx.metric(null, 'warming', null) }) })
    : bridge.current);
  f.changeSession('sess_b');
  await flush();
  assert.deepEqual(bridge.snapshotCalls.at(-1), { schema_version: 1, session_id: 'sess_b' });
  assert.equal(writingState(f), 'warming', 'the old session\'s rate is gone');
  f.api.dispose();
});

test('a reading never freezes as live: the safety refetch surfaces the service’s stale answer', async () => {
  const bridge = fx.createPerformanceBridge();
  const f = await docked({ performance: bridge });
  const timers = [];
  f.window.setTimeout = (callback, delay) => { timers.push({ callback, delay }); return timers.length; };
  f.window.clearTimeout = () => {};
  bridge.emit({ session_id: 'sess_a', terminal: false, scope: 'inference' });
  await flush();
  const safety = timers.find((timer) => timer.delay === perf.SAFETY_REFETCH_MS);
  assert.ok(safety, 'a refetch is scheduled while a live rate is on display');
  const calls = bridge.snapshotCalls.length;
  bridge.current = fx.snapshot({ inference: fx.inference({ live_decode: fx.metric(182.4, 'stale', 1000) }) });
  safety.callback();
  await flush();
  assert.equal(bridge.snapshotCalls.length, calls + 1);
  assert.equal(writingState(f), 'stale', 'the stale rate is not on display as live');
  f.api.dispose();
});

test('a failed refresh keeps the last reading demoted to stale, never live', async () => {
  const bridge = fx.createPerformanceBridge();
  const f = await docked({ performance: bridge });
  assert.equal(f.section('performance').querySelector('[data-row-key="writing"]').dataset.state, 'available');
  bridge.respondSnapshot = () => { throw new Error('offline'); };
  bridge.emit({ session_id: 'sess_a', terminal: false, scope: 'inference' });
  await flush();
  const writing = f.section('performance').querySelector('[data-row-key="writing"]');
  assert.equal(writing.dataset.state, 'stale');
  assert.match(writing.textContent, /182 tok\/s.*stale/);
  f.api.dispose();
});

test('dispose releases the bridge subscription and the section; later events do nothing', async () => {
  const bridge = fx.createPerformanceBridge();
  const f = await docked({ performance: bridge });
  assert.equal(bridge.listenerCount(), 1);
  const calls = bridge.snapshotCalls.length;
  f.api.dispose();
  assert.equal(bridge.listenerCount(), 0);
  bridge.emit({ session_id: 'sess_a', terminal: false, scope: 'settings' });
  await flush();
  assert.equal(bridge.snapshotCalls.length, calls);
  assert.equal(f.doc.querySelector('[data-section="performance"]'), null);
});

test('the stylesheet lays the numbers out two across, is imported, and uses tokens only', () => {
  assertDeclares(loadCascade(), '.session-rail-perf-grid', { 'grid-template-columns': 'repeat(2, minmax(0, 1fr))' });
  // "Uses tokens only" is about this one sheet, so these checks keep its file scope.
  const sheet = loadCascade({ sheets: ['styles/chat-session-rail-performance.css'] });
  const declared = sheet.rules.flatMap((rule) => rule.declarations);
  assert.ok(declared.length > 0, 'the stylesheet parsed');
  assert.deepEqual(
    declared.filter(([prop]) => /^(?:margin|padding|border)-(?:left|right)$/.test(prop) || ['left', 'right', 'width', 'height'].includes(prop)),
    [],
    'logical properties only'
  );
  assert.ok(require('../renderer/shared/stylesheet-manifest').SHEET_ORDER.includes('styles/chat-session-rail-performance.css'), 'the sheet is in the cascade');
  assert.deepEqual(
    declared.filter(([prop, value]) => prop.startsWith('--') || /#[0-9a-f]{3,8}\b|rgba?\(/i.test(value)),
    [],
    'tokens only: no literal colours and no new custom properties'
  );
  assert.deepEqual(sheet.rules.filter((rule) => /#[0-9a-f]{3,8}\b/i.test(rule.selector)), [], 'no hex-like selector either');
});

test('the performance stylesheet is plain text', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'styles', 'chat-session-rail-performance.css'), 'utf8');
  // eslint-disable-next-line no-control-regex
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(css), false, 'no control bytes in the stylesheet');
});

test('a closed tab costs nothing: hidden, the section reads nothing and its safety timer stops; shown again, it reads once', async (t) => {
  let shown = false;
  rails.configure({ isShown: () => shown });
  t.after(() => rails.configure({ isShown: null }));
  const bridge = fx.createPerformanceBridge();
  const f = await docked({ performance: bridge });
  t.after(() => { f.api.dispose(); f.window.close(); });
  const timers = new Map();
  let nextId = 0;
  f.window.setTimeout = (callback, delay) => { nextId += 1; timers.set(nextId, { callback, delay }); return nextId; };
  f.window.clearTimeout = (id) => { timers.delete(id); };
  assert.equal(bridge.snapshotCalls.length, 0, 'not shown at mount: no read');
  bridge.emit({ session_id: 'sess_a', terminal: false, scope: 'inference' });
  bridge.emit({ session_id: null, scope: 'settings' });
  await flush();
  assert.equal(bridge.snapshotCalls.length, 0, 'events do no read while hidden');
  shown = true;
  rails.syncHosts();
  await flush();
  assert.equal(bridge.snapshotCalls.length, 1, 'one read when it shows');
  assert.ok([...timers.values()].some((timer) => timer.delay === perf.SAFETY_REFETCH_MS), 'a live rate is on display, so the safety timer runs');
  shown = false;
  rails.syncHosts();
  assert.equal([...timers.values()].some((timer) => timer.delay === perf.SAFETY_REFETCH_MS), false, 'hiding stops the safety timer');
  bridge.emit({ session_id: 'sess_a', terminal: false, scope: 'inference' });
  await flush();
  assert.equal(bridge.snapshotCalls.length, 1);
});

/* ---- Row 204 (D7): the controller on its own, with an active warning, Dismiss and the rail icon's cue ---- */
const { JSDOM } = require('jsdom');

function mountPerformance(t, bridge, options = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="tray"></div></body></html>');
  const { window } = dom;
  const timers = new Map();
  let nextId = 0;
  window.setTimeout = (callback, delay) => { nextId += 1; timers.set(nextId, { callback, delay }); return nextId; };
  window.clearTimeout = (id) => { timers.delete(id); };
  const controller = perf.createRailPerformance({ win: window, doc: window.document, bridge, getSessionId: () => 'sess_a', idPrefix: 'test', now: () => 5000, ...options });
  controller.attach(window.document.getElementById('tray'));
  t.after(() => { controller.dispose(); window.close(); });
  return { controller, window, doc: window.document, timers, host: controller.elements.host };
}

const SPILL = { ...fx.gpu().adapter, dedicated_total_bytes: 31.8 * fx.GiB, dedicated_used_bytes: 29.7 * fx.GiB, dedicated_free_bytes: 2.1 * fx.GiB };
const spillGpu = (warning = fx.warning()) => fx.gpu({ adapter: SPILL, managed_process: { pid: 1, created_at: '1', basename: 'ninfer.exe', dedicated_bytes: 28 * fx.GiB, shared_bytes: 8.9 * fx.GiB }, warning });
const activeWarning = () => fx.warning({ warning_id: fx.UUID_A, state: 'possible_spill', last_confirmed_state: 'possible_spill' });

test('an active warning with the counter off still shows, with Dismiss calling the bridge once for the current warning', async (t) => {
  const bridge = fx.createPerformanceBridge({ settings: fx.settings({ show_counter: false }), gpu: spillGpu(activeWarning()) });
  const m = mountPerformance(t, bridge);
  await flush();
  assert.equal(m.host.hidden, false);
  assert.equal(m.host.querySelector('.session-rail-perf-alert-text').textContent, 'Spilling into shared memory. Replies may slow down.');
  assert.equal(m.host.querySelector('.session-rail-perf-grid'), null, 'no turn numbers without the counter');
  assert.equal(m.controller.attention(), 'warn');
  // Dismissing: the service answers with the warning dismissed; the alert (and so the section) goes.
  bridge.respondDismiss = () => ({ ok: true, gpu: spillGpu(fx.warning({ ...activeWarning(), dismissed_until: 999999 })) });
  m.host.querySelector('[data-rail-performance-dismiss]').click();
  await flush();
  assert.deepEqual(bridge.dismissCalls, [{ schema_version: 1, session_id: null, warning_id: fx.UUID_A }]);
  assert.equal(m.host.parentNode, null, 'the section left the tray');
  assert.equal(m.controller.attention(), '');
});

test('with the counter on, a dismissed warning falls back to the shared-memory line and still reads attention', async (t) => {
  const bridge = fx.createPerformanceBridge({ gpu: spillGpu(activeWarning()) });
  const m = mountPerformance(t, bridge);
  await flush();
  assert.equal(m.host.querySelector('[data-gpu-cue="warning"]') !== null, true);
  bridge.respondDismiss = () => ({ ok: true, gpu: spillGpu(fx.warning({ ...activeWarning(), dismissed_until: 999999 })) });
  m.host.querySelector('[data-rail-performance-dismiss]').click();
  await flush();
  assert.equal(m.host.querySelector('[data-gpu-cue="warning"]'), null);
  assert.equal(m.host.querySelector('[data-gpu-cue="spill"] .session-rail-perf-note-text').textContent, 'Using 8.9 GB of shared memory. Replies may be slower.');
  assert.equal(m.controller.attention(), 'warn');
});

test('a stale warning id re-reads the snapshot instead of showing an error', async (t) => {
  const bridge = fx.createPerformanceBridge({ gpu: spillGpu(activeWarning()) });
  const m = mountPerformance(t, bridge);
  await flush();
  const reads = bridge.snapshotCalls.length;
  bridge.respondDismiss = () => ({ ok: false, reason: 'stale_warning' });
  bridge.current = fx.snapshot({ gpu: spillGpu() });
  m.host.querySelector('[data-rail-performance-dismiss]').click();
  await flush();
  assert.equal(bridge.snapshotCalls.length, reads + 1);
  assert.equal(m.host.querySelector('[data-gpu-cue="warning"]'), null);
});

test('the title bar load on tucks the healthy numbers in a closed disclosure the reader can open; it stays open on refresh', async (t) => {
  const bridge = fx.createPerformanceBridge({ gpu: spillGpu() });
  bridge.current = fx.snapshot({ gpu: fx.gpu({ adapter: SPILL }) });
  const m = mountPerformance(t, bridge, { isTitlebarLoadOn: () => true });
  await flush();
  const details = () => m.host.querySelector('[data-rail-perf-details="hardware"]');
  assert.equal(details().open, false);
  assert.equal(m.host.querySelector('[data-gpu-cue="line"]'), null, 'no raw line');
  details().open = true;
  details().dispatchEvent(new m.window.Event('toggle'));
  bridge.current = fx.snapshot({ gpu: fx.gpu({ adapter: { ...SPILL, dedicated_used_bytes: 30 * fx.GiB }, sequence: 9 }) });
  bridge.emit({ session_id: null, terminal: false, scope: 'gpu' });
  await flush();
  assert.equal(details().open, true, 'the reader opened it: a refresh keeps it open');
  assert.match(details().textContent, /Adapter: 30\.0 \/ 31\.8 GB used\./);
});

test('no turn data: one quiet line in the grid\'s place, and the head shows no rate', async (t) => {
  const bridge = fx.createPerformanceBridge({ inference: null, gpu: fx.gpu({ adapter: SPILL }) });
  bridge.current = fx.snapshot({ inference: null });
  const m = mountPerformance(t, bridge);
  await flush();
  assert.equal(m.host.querySelector('.session-rail-perf-quiet').textContent, 'Speed and cache numbers show after your next reply.');
  assert.equal(m.host.querySelectorAll('.session-rail-perf-cell').length, 0);
  assert.equal(m.host.querySelector('[data-rail-perf-value]').textContent, '');
});

test('hidden means idle: no read, no timer and the last cue stays readable; showing again reads once', async (t) => {
  const bridge = fx.createPerformanceBridge({ gpu: spillGpu(activeWarning()) });
  const m = mountPerformance(t, bridge, { shown: false });
  await flush();
  assert.equal(bridge.snapshotCalls.length, 0);
  assert.equal(m.timers.size, 0);
  assert.equal(m.controller.attention(), '', 'nothing read yet');
  m.controller.setVisible(true);
  await flush();
  assert.equal(bridge.snapshotCalls.length, 1);
  assert.equal(m.controller.attention(), 'warn');
  m.controller.setVisible(false);
  assert.equal(m.timers.size, 0, 'hiding clears the safety timer');
  bridge.emit({ session_id: 'sess_a', terminal: false, scope: 'inference' });
  bridge.emit({ session_id: null, terminal: false, scope: 'gpu' });
  await flush();
  assert.equal(bridge.snapshotCalls.length, 1, 'no read while hidden');
  assert.equal(m.controller.attention(), 'warn', 'attention is a pure read of the last answer');
});

test('with the counter off and warnings on, a GPU change refetches; an inference change still does not', async (t) => {
  const bridge = fx.createPerformanceBridge({ settings: fx.settings({ show_counter: false }) });
  const m = mountPerformance(t, bridge);
  await flush();
  const base = bridge.snapshotCalls.length;
  bridge.emit({ session_id: 'sess_a', terminal: false, scope: 'inference' });
  await flush();
  assert.equal(bridge.snapshotCalls.length, base);
  bridge.current = fx.snapshot({ settings: fx.settings({ show_counter: false }), gpu: spillGpu(activeWarning()) });
  bridge.emit({ session_id: null, terminal: false, scope: 'gpu' });
  await flush();
  assert.equal(bridge.snapshotCalls.length, base + 1);
  assert.equal(m.host.hidden, false);
  assert.equal(m.controller.attention(), 'warn');
});

// External review of e52ad957c: the Session icon's warning dot follows the reading as it arrives, and Dismiss is an
// inventory button with the shared button classes (a plain one had no styles at all).
test('onAttention hears a warning come and go, once per change; Dismiss is a ghost button', async (t) => {
  const heard = [];
  const bridge = fx.createPerformanceBridge({ settings: fx.settings({ show_counter: false }), gpu: spillGpu(activeWarning()) });
  const m = mountPerformance(t, bridge, { onAttention: (value) => heard.push(value), actionButton: require('../renderer/inventory/action-button.js') });
  await flush();
  assert.deepEqual(heard, ['warn']);
  m.controller.refresh();
  await flush();
  assert.deepEqual(heard, ['warn'], 'the same reading again says nothing');
  const dismiss = m.host.querySelector('[data-rail-performance-dismiss]');
  assert.deepEqual([...dismiss.classList], ['btn', 'btn--ghost', 'btn--sm', 'session-rail-perf-dismiss']);
  bridge.respondDismiss = () => ({ ok: true, gpu: spillGpu(fx.warning({ ...activeWarning(), dismissed_until: 999999 })) });
  dismiss.click();
  await flush();
  assert.deepEqual(heard, ['warn', '']);
});

/* ---- Row 206 (C23): Performance starts folded and opens only for a calibrated warning or the reader ---- */
const headOf = (m) => m.host.querySelector('[data-rail-performance-head]');
const expandedOf = (m) => headOf(m).getAttribute('aria-expanded');

test('with no warning the section starts folded and shows only its headline number', async (t) => {
  const bridge = fx.createPerformanceBridge();
  const m = mountPerformance(t, bridge);
  await flush();
  assert.equal(expandedOf(m), 'false');
  assert.equal(m.host.querySelector('[data-rail-perf-value]').textContent, '182 tok/s');
});

const warnNow = async (bridge, gpu) => {
  bridge.current = fx.snapshot({ gpu });
  bridge.emit({ session_id: null, terminal: false, scope: 'gpu' });
  await flush();
};

test('a calibrated warning active on the first render opens the section; clearing it folds it again', async (t) => {
  const bridge = fx.createPerformanceBridge({ gpu: spillGpu(activeWarning()) });
  const m = mountPerformance(t, bridge);
  await flush();
  assert.equal(expandedOf(m), 'true');
  await warnNow(bridge, spillGpu());
  assert.equal(expandedOf(m), 'false');
});

test('a warning that arrives after the first render opens the section, and folding on its clearing needs no click', async (t) => {
  const bridge = fx.createPerformanceBridge();
  const m = mountPerformance(t, bridge);
  await flush();
  assert.equal(expandedOf(m), 'false');
  await warnNow(bridge, spillGpu(activeWarning()));
  assert.equal(expandedOf(m), 'true');
  await warnNow(bridge, spillGpu());
  assert.equal(expandedOf(m), 'false');
});

test('a spill cue without a calibrated warning leaves the section folded', async (t) => {
  const bridge = fx.createPerformanceBridge({ gpu: spillGpu() });
  const m = mountPerformance(t, bridge);
  await flush();
  assert.equal(m.host.querySelector('[data-gpu-cue="spill"]') !== null, true);
  assert.equal(expandedOf(m), 'false');
});

test('a section the reader opened stays open after the warning clears, until they fold it', async (t) => {
  const bridge = fx.createPerformanceBridge();
  const m = mountPerformance(t, bridge);
  await flush();
  headOf(m).click();
  assert.equal(expandedOf(m), 'true');
  await warnNow(bridge, spillGpu(activeWarning()));
  assert.equal(expandedOf(m), 'true');
  await warnNow(bridge, spillGpu());
  assert.equal(expandedOf(m), 'true', 'the reader open holds');
  headOf(m).click();
  assert.equal(expandedOf(m), 'false');
});

test('a fold made during a warning holds for that warning only; the next warning opens the section again', async (t) => {
  const bridge = fx.createPerformanceBridge({ gpu: spillGpu(activeWarning()) });
  const m = mountPerformance(t, bridge);
  await flush();
  assert.equal(expandedOf(m), 'true');
  headOf(m).click();
  assert.equal(expandedOf(m), 'false');
  bridge.emit({ session_id: 'sess_a', terminal: false, scope: 'inference' });
  await flush();
  assert.equal(expandedOf(m), 'false', 'a refresh in the same warning keeps the fold');
  await warnNow(bridge, spillGpu());
  assert.equal(expandedOf(m), 'false');
  await warnNow(bridge, spillGpu(activeWarning()));
  assert.equal(expandedOf(m), 'true', 'a new warning opens it again');
});

test('the details disclosures keep their own state while the section folds and opens', async (t) => {
  const bridge = fx.createPerformanceBridge({ gpu: spillGpu(activeWarning()) });
  const m = mountPerformance(t, bridge);
  await flush();
  const details = () => m.host.querySelector('[data-rail-perf-details="warning"]');
  details().open = true;
  details().dispatchEvent(new m.window.Event('toggle'));
  headOf(m).click();
  headOf(m).click();
  bridge.emit({ session_id: 'sess_a', terminal: false, scope: 'inference' });
  await flush();
  assert.equal(details().open, true);
});

test('metric updates patch grid cells in place without tearing down the grid or GPU details node', async (t) => {
  const bridge = fx.createPerformanceBridge({
    inference: fx.inference({ observation: fx.observation({ phase: 'finished', terminal_decode_tps: 100, terminal_prefill_tps: 2000, time_to_first_generated_token_ms: 400 }) }),
  });
  const m = mountPerformance(t, bridge);
  await flush();
  const grid = m.host.querySelector('.session-rail-perf-grid');
  const writingCell = m.host.querySelector('[data-row-key="writing"]');
  const gpuNote = m.host.querySelector('[data-gpu-cue]');
  bridge.current = fx.snapshot({
    inference: fx.inference({ observation: fx.observation({ phase: 'finished', terminal_decode_tps: 72, terminal_prefill_tps: 3500, time_to_first_generated_token_ms: 320 }) }),
  });
  bridge.emit({ session_id: 'sess_a', terminal: true, scope: 'inference' });
  await flush();
  assert.equal(m.host.querySelector('.session-rail-perf-grid'), grid, 'grid DOM node preserved');
  assert.equal(m.host.querySelector('[data-row-key="writing"]'), writingCell, 'cell DOM node preserved');
  assert.equal(m.host.querySelector('[data-gpu-cue]'), gpuNote, 'GPU cue DOM node preserved');
  assert.equal(writingCell.querySelector('.session-rail-perf-number').textContent, '72 tok/s');
  assert.equal(m.host.querySelector('[data-rail-perf-value]').textContent, '72 tok/s avg');
});

test('the cached share keeps the last value this chat had when a settled turn stops reporting it', async (t) => {
  const bridge = fx.createPerformanceBridge({ inference: fx.inference({ cache_fraction: fx.metric(0.99) }) });
  const f = await docked({ performance: bridge });
  t.after(() => f.api.dispose());
  const cached = () => f.section('performance').querySelector('[data-row-key="cache"] .session-rail-perf-value').textContent;
  const unreported = () => fx.snapshot({ inference: fx.inference({ cache_fraction: fx.metric(null, 'unavailable', null) }) });
  const refetch = async () => { bridge.emit({ session_id: 'sess_a', terminal: true, scope: 'inference' }); await flush(); };
  await refetch();
  assert.equal(cached(), '99%');
  bridge.current = unreported();
  await refetch();
  assert.equal(cached(), '99%');

  bridge.respondSnapshot = () => unreported();
  f.changeSession('sess_b');
  await flush();
  assert.match(cached(), /^not reported by /, 'another chat never borrows it');
  f.changeSession('sess_a');
  await flush();
  assert.equal(cached(), '99%');
});
