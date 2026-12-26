'use strict';

// new-test-file: row 187 W2 is a new surface (per-model memory split and "Using the GPU now"); the existing
// renderer-session-rail-performance.test.js is at 489 lines and these cases would take it past the 600-line guidance.

/* Row 187 W2 (renderer): the rail Performance section's two GPU read-outs, shown only while the counter is on.
   One line per loaded model that opens to a weights / context / other split, and "Using the GPU now": the
   programs that keep the GPU busy, busiest first. Pure view and markup first, then the controller. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { flush } = require('./helpers/session-rail-fixture.js');
const fx = require('./helpers/performance-snapshot-fixture.js');
const perf = require('../renderer/chat/renderer-session-rail-performance.js');

const GiB = fx.GiB;
const QWEN = 'Qwen4-35B-A3B';

const availableSplit = (overrides = {}) => ({
  model_name: QWEN, engine: 'llama-server', pid: 4242, total_bytes: 28.1 * GiB, available: true,
  weights_bytes: 21.2 * GiB, context_bytes: 6.0 * GiB, other_bytes: 0.9 * GiB,
  basis: { block_count: 48, embedding_length: 4096, head_count: 32, head_count_kv: 4, gpu_layers: 49, context_tokens: 65536 },
  ...overrides,
});
const unavailableSplit = (reason, overrides = {}) => ({
  model_name: QWEN, engine: 'llama-server', pid: 4242, total_bytes: 28.1 * GiB, available: false, reason, missing_key: null, ...overrides,
});
const proc = (basename, percent, type, overrides = {}) => ({
  pid: 100, created_at: '1', basename, dedicated_bytes: 0.6 * GiB, shared_bytes: 0, engine_percent: percent, engine_type: type, ...overrides,
});
const managed = (percent = 91.4, overrides = {}) => proc('llama-server.exe', percent, 'Compute_0', { pid: 4242, dedicated_bytes: 28.1 * GiB, ...overrides });

const snap = (overrides = {}) => fx.snapshot({ model_memory_split: [availableSplit()], ...overrides });
const build = (overrides = {}, options = {}) => perf.buildPerformanceView({ snapshot: snap(overrides), ...options });
const html = (view, options) => perf.bodyHtml(view, options);
const body = (markup) => new JSDOM(`<!doctype html><body>${markup}</body>`).window.document.body;
const text = (node) => node.textContent.replace(/\s+/g, ' ').trim();
const useRows = (root) => [...root.querySelectorAll('.session-rail-perf-use-row')].map((row) => ({
  name: row.querySelector('.session-rail-perf-use-name').textContent,
  share: row.querySelector('.session-rail-perf-use-share').textContent,
  title: row.getAttribute('title'),
}));

// ── Read-out 1: the model lines ────────────────────────────────────────────────
test('one available model: a closed line with its name and measured total, opening to weights / context / other', () => {
  const root = body(html(build()));
  const details = root.querySelectorAll('details.session-rail-perf-model');
  assert.equal(details.length, 1);
  assert.equal(details[0].getAttribute('data-rail-perf-details'), `model:4242:${QWEN}`);
  assert.equal(details[0].hasAttribute('open'), false, 'closed by default');
  assert.equal(details[0].querySelector('summary .session-rail-perf-model-name').textContent, QWEN);
  assert.equal(details[0].querySelector('summary .session-rail-perf-model-total').textContent, '28.1 GB');
  const rows = [...details[0].querySelectorAll('.session-rail-perf-split-row')];
  assert.deepEqual(rows.map((r) => [r.children[0].textContent, r.children[1].textContent]), [
    ['Weights', '21.2 GB'],
    ['Context · 64K tokens', '6.0 GB'],
    ['Other', '0.9 GB'],
  ]);
  assert.deepEqual(rows.map((r) => r.getAttribute('title')), [
    'The model itself. Fixed while it is loaded.',
    'Grows with the context size set for this model.',
    'The rest of the measured total: the engine\'s working space.',
  ]);
});

test('context tokens under 1024 are shown as the plain number', () => {
  const root = body(html(build({ model_memory_split: [availableSplit({ basis: { context_tokens: 512 } })] })));
  assert.match(root.querySelector('.session-rail-perf-split-row:nth-child(2)').textContent, /Context · 512 tokens/);
});

test('a null other_bytes reads "not available" on Other, never 0', () => {
  const v = build({ model_memory_split: [availableSplit({ other_bytes: null })] });
  const root = body(html(v));
  const other = [...root.querySelectorAll('.session-rail-perf-split-row')].at(-1);
  assert.equal(other.children[1].textContent, 'not available');
  assert.doesNotMatch(text(other), /0\.0 GB/);
});

test('a bad weights or context field reads "not available" on its own row, never 0', () => {
  const root = body(html(build({ model_memory_split: [availableSplit({ weights_bytes: -4, context_bytes: 'x' })] })));
  const values = [...root.querySelectorAll('.session-rail-perf-split-value')].map((n) => n.textContent);
  assert.deepEqual(values, ['not available', 'not available', '0.9 GB']);
});

test('a draft or a vision model on the card has a row of its own; without one there is no row', () => {
  const labels = (split) => [...body(html(build({ model_memory_split: [availableSplit(split)] }))).querySelectorAll('.session-rail-perf-split-value')].map((n) => n.textContent);
  assert.deepEqual(labels({ draft_bytes: 1.5 * GiB, vision_bytes: 1.1 * GiB }), ['21.2 GB', '6.0 GB', '1.5 GB', '1.1 GB', '0.9 GB']);
  assert.deepEqual(labels({}), ['21.2 GB', '6.0 GB', '0.9 GB']);
});

test('a null total_bytes reads "not available" in the summary', () => {
  const root = body(html(build({ model_memory_split: [availableSplit({ total_bytes: null })] })));
  assert.equal(root.querySelector('summary .session-rail-perf-model-total').textContent, 'not available');
});

test('an entry with no name is "Local model"', () => {
  const root = body(html(build({ model_memory_split: [availableSplit({ model_name: '' })] })));
  assert.equal(root.querySelector('.session-rail-perf-model-name').textContent, 'Local model');
});

test('each unavailable reason has its own sentence', () => {
  const sentence = (reason) => text(body(html(build({ model_memory_split: [unavailableSplit(reason)] }))).querySelector('.session-rail-perf-split-na'));
  assert.equal(sentence('not_gguf'), 'Split not available: this engine\'s model file is not GGUF.');
  assert.equal(sentence('missing_key'), 'Split not available: this model\'s file leaves out a value Jenny needs to work it out.');
  assert.equal(sentence('placement_unknown'), 'Split not available: Jenny can\'t tell how this model\'s layers are placed on the GPU.');
  assert.equal(sentence('bad_input'), 'Split not available for this model.');
  assert.equal(sentence('something_new'), 'Split not available for this model.');
  const root = body(html(build({ model_memory_split: [unavailableSplit('missing_key')] })));
  assert.equal(root.querySelector('.session-rail-perf-split'), null, 'no split rows when it is not available');
  assert.equal(root.querySelector('p.session-rail-perf-detail-line.session-rail-perf-split-na') !== null, true);
});

test('empty, absent and non-array model_memory_split render no model markup', () => {
  for (const value of [[], undefined, null, 'x', {}]) {
    const v = build({ model_memory_split: value });
    assert.deepEqual(v.models, []);
    assert.doesNotMatch(html(v), /session-rail-perf-model|data-gpu-cue="models"/);
  }
  assert.doesNotMatch(html(perf.buildPerformanceView({ snapshot: fx.snapshot() })), /session-rail-perf-model/, 'an older main process sends no field');
});

test('a malformed entry is skipped or reads as not available, and never throws', () => {
  const v = build({ model_memory_split: [null, 7, 'x', availableSplit({ basis: null }), unavailableSplit(null)] });
  assert.doesNotThrow(() => html(v));
  const root = body(html(v));
  assert.equal(root.querySelectorAll('details.session-rail-perf-model').length, 2);
});

test('two entries make two lines', () => {
  const root = body(html(build({ model_memory_split: [availableSplit(), availableSplit({ model_name: 'Gemma 4 E4B', pid: 7, total_bytes: 4.3 * GiB })] })));
  assert.deepEqual([...root.querySelectorAll('.session-rail-perf-model-name')].map((n) => n.textContent), [QWEN, 'Gemma 4 E4B']);
  assert.deepEqual([...root.querySelectorAll('details.session-rail-perf-model')].map((n) => n.getAttribute('data-rail-perf-details')), [`model:4242:${QWEN}`, 'model:7:Gemma 4 E4B'], 'keyed by process and name: same-named models never share an open state');
});

test('the quiet GPU line carries the model lines inside its own note, after its text', () => {
  const root = body(html(build()));
  const note = root.querySelector('[data-gpu-cue="line"]');
  assert.equal(note.querySelector(':scope > p.session-rail-perf-note-text') !== null, true);
  assert.equal(note.querySelector(':scope > details.session-rail-perf-model') !== null, true);
  assert.equal(note.firstElementChild.tagName, 'P');
  assert.equal(root.querySelector('[data-gpu-cue="models"]'), null);
});

test('with the title bar load on (hardware cue) the model lines get their own note after the cue', () => {
  const v = build({}, { titlebarLoadOn: true });
  assert.equal(v.gpu.kind, 'hardware');
  const root = body(html(v));
  const cues = [...root.querySelectorAll('[data-gpu-cue]')].map((n) => n.getAttribute('data-gpu-cue'));
  assert.deepEqual(cues.slice(0, 2), ['hardware', 'models']);
  assert.equal(root.querySelector('[data-gpu-cue="models"]').classList.contains('session-rail-perf-note'), true);
  assert.equal(root.querySelector('[data-gpu-cue="models"] details.session-rail-perf-model') !== null, true);
  assert.equal(root.querySelector('[data-gpu-cue="hardware"] .session-rail-perf-model'), null);
});

test('a spill cue also leaves the model lines in their own note', () => {
  const gpu = fx.gpu({ managed_process: managed(5, { shared_bytes: 2 * GiB }) });
  const root = body(html(build({ gpu })));
  assert.deepEqual([...root.querySelectorAll('[data-gpu-cue]')].map((n) => n.getAttribute('data-gpu-cue')).slice(0, 2), ['spill', 'models']);
});

test('counter off: none of the new markup, even with data', () => {
  const warning = fx.warning({ warning_id: fx.UUID_A, state: 'possible_spill', last_confirmed_state: 'possible_spill' });
  const gpu = fx.gpu({ managed_process: managed(90), external_processes: [proc('chrome.exe', 40, 'VideoDecode')], warning });
  const v = build({ settings: fx.settings({ show_counter: false }), gpu });
  assert.equal(v.gpu.kind, 'warning');
  assert.deepEqual(v.models, []);
  assert.equal(v.use, null);
  assert.doesNotMatch(html(v), /session-rail-perf-model|session-rail-perf-use|data-gpu-cue="(?:models|use)"/);
});

test('a hostile model name and basename come out escaped', () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const gpu = fx.gpu({ managed_process: null, external_processes: [proc(hostile, 50, hostile)] });
  const markup = html(build({ model_memory_split: [availableSplit({ model_name: hostile })], gpu }));
  assert.doesNotMatch(markup, /<img/);
  const root = body(markup);
  assert.equal(root.querySelector('img'), null);
  assert.equal(root.querySelector('.session-rail-perf-model-name').textContent, hostile);
  assert.equal(root.querySelector('.session-rail-perf-use-name').textContent, hostile);
});

// ── Read-out 2: Using the GPU now ──────────────────────────────────────────────
const useOf = (gpuOverrides, splits = [availableSplit()], extra = {}) => {
  const gpu = fx.gpu(gpuOverrides);
  return body(html(build({ model_memory_split: splits, gpu, ...extra }))).querySelector('[data-gpu-cue="use"]');
};

test('busiest first; a row that rounds to 0 is left out; a 100.0 reading shows 100%', () => {
  const use = useOf({
    managed_process: managed(91.4),
    external_processes: [proc('dwm.exe', 2.1, '3D'), proc('chrome.exe', 100, 'VideoDecode', { pid: 5 }), proc('explorer.exe', 0.4, '3D'), proc('Discord.exe', 0, null)],
  });
  assert.equal(use.classList.contains('session-rail-perf-note') && use.classList.contains('session-rail-perf-use'), true);
  assert.equal(use.querySelector('.session-rail-perf-use-title').textContent, 'Using the GPU now');
  assert.deepEqual(useRows(use).map((r) => [r.name, r.share]), [['chrome.exe', '100%'], ['Jenny (Qwen4-35B-A3B)', '91%'], ['dwm.exe', '2%']]);
});

test('a reading above 100 is capped at 100%', () => {
  const use = useOf({ managed_process: null, external_processes: [proc('odd.exe', 140.2, '3D')] });
  assert.equal(useRows(use)[0].share, '100%');
});

test('the use block comes after the model lines', () => {
  const root = body(html(build()));
  const cues = [...root.querySelectorAll('[data-gpu-cue]')].map((n) => n.getAttribute('data-gpu-cue'));
  assert.equal(cues.at(-1), 'use');
  const note = root.querySelector('[data-gpu-cue="line"]');
  assert.equal(note.nextElementSibling.getAttribute('data-gpu-cue'), 'use');
});

test('every engine_percent null reads "Using the GPU now: not available"', () => {
  const use = useOf({ managed_process: managed(null, { engine_type: null }), external_processes: [proc('chrome.exe', null, null)] });
  assert.equal(text(use), 'Using the GPU now: not available');
  assert.equal(use.querySelector('p.session-rail-perf-note-text') !== null, true);
});

test('no rows at all reads not available; so does an unavailable collector and a missing gpu', () => {
  assert.equal(text(useOf({ managed_process: null, external_processes: [] })), 'Using the GPU now: not available');
  assert.equal(text(useOf({ state: 'unavailable', managed_process: managed(50), external_processes: [proc('x.exe', 50, '3D')] })), 'Using the GPU now: not available');
  const noGpu = body(html(build({ gpu: null }))).querySelector('[data-gpu-cue="use"]');
  assert.equal(text(noGpu), 'Using the GPU now: not available');
});

test('a bad percent (negative, a string) is not a reading', () => {
  assert.equal(text(useOf({ managed_process: managed(-3), external_processes: [proc('x.exe', '40', '3D')] })), 'Using the GPU now: not available');
});

test('readings that all round below 1% say nothing is using the GPU', () => {
  const use = useOf({ managed_process: managed(0.3), external_processes: [proc('dwm.exe', 0.4, '3D'), proc('chrome.exe', 0, null)] });
  assert.equal(text(use), 'Nothing is using the GPU right now.');
  assert.equal(use.querySelector('.session-rail-perf-use-row'), null);
});

test('Jenny\'s engine is named for the loaded model: by managed_process, by pid match, or plain "Jenny" with no entry', () => {
  const split2 = [availableSplit(), availableSplit({ model_name: 'Gemma 4 E4B', pid: 7 })];
  const use = useOf({
    managed_process: managed(50),
    external_processes: [proc('llama-server.exe', 30, 'Compute_0', { pid: 7 }), proc('chrome.exe', 10, 'VideoDecode', { pid: 9 })],
  }, split2);
  assert.deepEqual(useRows(use).map((r) => r.name), ['Jenny (Qwen4-35B-A3B)', 'Jenny (Gemma 4 E4B)', 'chrome.exe']);
  const orphan = useOf({ managed_process: managed(50, { pid: 999 }), external_processes: [] }, split2);
  assert.equal(useRows(orphan)[0].name, 'Jenny (Qwen4-35B-A3B)', 'the managed row with no pid match takes the first entry');
  const none = useOf({ managed_process: managed(50), external_processes: [] }, []);
  assert.equal(useRows(none)[0].name, 'Jenny');
  const unknown = useOf({ managed_process: null, external_processes: [proc('', 50, '3D')] }, []);
  assert.equal(useRows(unknown)[0].name, 'Unknown program');
});

test('the row tip names the program, what it mostly does and what it holds', () => {
  const use = useOf({
    managed_process: managed(60),
    external_processes: [proc('chrome.exe', 20, 'VideoDecode', { dedicated_bytes: 0.6 * GiB }), proc('obs.exe', 10, 'VideoEncode'), proc('copy.exe', 9, 'Copy'),
      proc('dwm.exe', 8, '3D'), proc('odd.exe', 7, 'Weird'), proc('quiet.exe', 5, null, { dedicated_bytes: null })],
  });
  const tips = Object.fromEntries(useRows(use).map((r) => [r.name === 'Jenny (Qwen4-35B-A3B)' ? 'jenny' : r.name, r.title]));
  assert.equal(tips['chrome.exe'], 'chrome.exe · mostly video playback · holds 0.6 GB');
  assert.equal(tips['obs.exe'], 'obs.exe · mostly video recording · holds 0.6 GB');
  assert.equal(tips['copy.exe'], 'copy.exe · mostly copying memory · holds 0.6 GB');
  assert.equal(tips['dwm.exe'], 'dwm.exe · mostly 3D and display · holds 0.6 GB');
  assert.equal(tips['odd.exe'], 'odd.exe · mostly Weird · holds 0.6 GB');
  assert.equal(tips['quiet.exe'], 'quiet.exe', 'no kind and no size: just the program');
  assert.equal(tips.jenny, 'llama-server.exe · mostly compute · holds 28.1 GB', 'Jenny\'s rows use the basename in the tip');
});

test('a stale sample is old news: not available; a partial one still counts', () => {
  assert.equal(text(useOf({ state: 'stale', reason: 'sample_expired', managed_process: managed(91), external_processes: [] })), 'Using the GPU now: not available');
  assert.deepEqual(useRows(useOf({ state: 'partial', managed_process: managed(91), external_processes: [] })).map((r) => r.share), ['91%']);
  assert.equal(perf.buildPerformanceView({ snapshot: null }).use, null);
});

test('"Nothing is using the GPU" only when every listed program has a reading', () => {
  const use = useOf({ managed_process: managed(null), external_processes: [proc('dwm.exe', 0, '3D'), proc('chrome.exe', 0.2, null)] });
  assert.equal(text(use), 'Using the GPU now: not available', 'Jenny\'s own engine has no reading: no claim of nothing');
});

test('the context label keeps one decimal where the size is not a whole K', () => {
  const label = (tokens) => body(html(build({ model_memory_split: [availableSplit({ basis: { context_tokens: tokens } })] })))
    .querySelectorAll('.session-rail-perf-split-row')[1].children[0].textContent;
  assert.equal(label(100000), 'Context · 97.7K tokens');
  assert.equal(label(1536), 'Context · 1.5K tokens');
  assert.equal(label(512), 'Context · 512 tokens');
});

// ── The controller ─────────────────────────────────────────────────────────────
function mountPerformance(t, bridge, options = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="tray"></div></body></html>');
  const { window } = dom;
  window.setTimeout = () => 1;
  window.clearTimeout = () => {};
  const controller = perf.createRailPerformance({ win: window, doc: window.document, bridge, getSessionId: () => 'sess_a', idPrefix: 'test', now: () => 5000, ...options });
  controller.attach(window.document.getElementById('tray'));
  t.after(() => { controller.dispose(); window.close(); });
  return { controller, window, host: controller.elements.host };
}

const modelDetails = (m) => m.host.querySelector(`[data-rail-perf-details="model:4242:${QWEN}"]`);

test('the controller renders the model line and the use block from the bridge snapshot', async (t) => {
  const bridge = fx.createPerformanceBridge({ gpu: fx.gpu({ managed_process: managed(88) }), model_memory_split: [availableSplit()] });
  const m = mountPerformance(t, bridge);
  await flush();
  assert.equal(modelDetails(m).querySelector('.session-rail-perf-model-total').textContent, '28.1 GB');
  assert.deepEqual(useRows(m.host).map((r) => [r.name, r.share]), [['Jenny (Qwen4-35B-A3B)', '88%']]);
  assert.equal(m.controller.getView().models.length, 1);
});

test('an opened model line stays open across a refetch that changes the GPU use; an unchanged refetch leaves the DOM alone', async (t) => {
  const bridge = fx.createPerformanceBridge({ gpu: fx.gpu({ managed_process: managed(88) }), model_memory_split: [availableSplit()] });
  const m = mountPerformance(t, bridge);
  await flush();
  assert.equal(modelDetails(m).open, false);
  modelDetails(m).open = true;
  modelDetails(m).dispatchEvent(new m.window.Event('toggle'));
  bridge.emit({ session_id: 'sess_a', terminal: false, scope: 'inference' });
  await flush();
  assert.equal(modelDetails(m).open, true, 'the first render after the toggle writes the open state into the markup');
  const before = modelDetails(m);
  const turnBefore = m.host.querySelector('[data-rail-perf-body]').firstElementChild;
  assert.equal(turnBefore.hasAttribute('data-rail-perf-gpu'), false, 'the turn\'s figures come first');
  bridge.emit({ session_id: 'sess_a', terminal: false, scope: 'inference' });
  await flush();
  assert.equal(modelDetails(m), before, 'identical markup: no repaint');
  modelDetails(m).querySelector('summary').focus();
  bridge.current = snap({ gpu: fx.gpu({ managed_process: managed(42) }) });
  bridge.emit({ session_id: null, terminal: false, scope: 'gpu' });
  await flush();
  assert.notEqual(modelDetails(m), before, 'the GPU use changed: the GPU side repainted');
  assert.equal(m.host.querySelector('[data-rail-perf-body]').firstElementChild, turnBefore, '...and only the GPU side: the turn\'s figures are the same nodes');
  assert.equal(m.window.document.activeElement, modelDetails(m).querySelector('summary'), 'a focused model line keeps its focus');
  assert.equal(modelDetails(m).open, true, 'the reader opened it: a repaint keeps it open');
  assert.equal(useRows(m.host)[0].share, '42%');
});

test('a changed model split repaints the line', async (t) => {
  const bridge = fx.createPerformanceBridge({ model_memory_split: [availableSplit()] });
  const m = mountPerformance(t, bridge);
  await flush();
  bridge.current = snap({ model_memory_split: [availableSplit({ total_bytes: 29 * GiB })] });
  bridge.emit({ session_id: 'sess_a', terminal: false, scope: 'inference' });
  await flush();
  assert.equal(modelDetails(m).querySelector('.session-rail-perf-model-total').textContent, '29.0 GB');
});

test('a failed refresh keeps the last model_memory_split', async (t) => {
  const bridge = fx.createPerformanceBridge({ model_memory_split: [availableSplit()] });
  const m = mountPerformance(t, bridge);
  await flush();
  bridge.respondSnapshot = () => { throw new Error('offline'); };
  bridge.emit({ session_id: 'sess_a', terminal: false, scope: 'inference' });
  await flush();
  assert.equal(modelDetails(m).querySelector('.session-rail-perf-model-total').textContent, '28.1 GB');
});

test('a main process that sends no model_memory_split shows no model line and still shows the use block', async (t) => {
  const bridge = fx.createPerformanceBridge({ gpu: fx.gpu({ managed_process: managed(70) }) });
  const m = mountPerformance(t, bridge);
  await flush();
  assert.equal(m.host.querySelector('.session-rail-perf-model'), null);
  assert.deepEqual(useRows(m.host).map((r) => r.name), ['Jenny']);
});
