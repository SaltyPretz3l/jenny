'use strict';

/* Row 59 checkpoint 6 (renderer): the Performance section's pure model and markup. Every metric state,
   stale never shown as live, finished turns labelled as averages, the engine named when a metric is
   unavailable, the host scope line. */

const test = require('node:test');
const assert = require('node:assert/strict');
const perf = require('../renderer/chat/renderer-session-rail-performance.js');
const { SECTION_KEYS } = require('../renderer/chat/renderer-session-rail-model.js');
const fx = require('./helpers/performance-snapshot-fixture.js');

const view = (overrides = {}, ageMs = 0) => perf.buildPerformanceView({ snapshot: fx.snapshot(overrides), ageMs });
const row = (v, key) => v.rows.find((entry) => entry.key === key);

test('the section is not a summary section and the rows come in the 2x2 grid order', () => {
  assert.equal(SECTION_KEYS.includes('performance'), false);
  const v = view();
  assert.deepEqual(v.rows.map((entry) => entry.label), ['Writing', 'First token', 'Prompt reading', 'Cached']);
  assert.equal(v.title, 'Performance');
});

test('available: live rates, first token and cache reuse read as values', () => {
  const v = view();
  assert.equal(row(v, 'writing').text, '182 tok/s');
  assert.equal(row(v, 'writing').state, 'available');
  assert.equal(row(v, 'prompt_reading').text, '8.8k tok/s');
  assert.equal(row(v, 'first_token').text, '640 ms');
  assert.equal(row(v, 'cache').text, '60%');
  assert.equal(v.header, '182 tok/s');
  assert.equal(v.live, true);
});

test('formatters: rate tiers, durations and bytes', () => {
  assert.equal(perf.formatRate(7.26), '7.3 tok/s');
  assert.equal(perf.formatRate(124.18), '124 tok/s');
  assert.equal(perf.formatRate(10_000), '10.0k tok/s');
  assert.equal(perf.formatRate(null), '');
  assert.equal(perf.formatDuration(999), '999 ms');
  assert.equal(perf.formatDuration(1500), '1.5 s');
  assert.equal(perf.formatGigabytes(7.2 * fx.GiB), '7.2 GB');
  assert.equal(perf.formatPercent(0.604), '60%');
  assert.equal(perf.formatPercent(null), '');
});

test('warming reads "Measuring…"', () => {
  const v = view({ inference: fx.inference({ live_decode: fx.metric(null, 'warming', null), live_prefill: fx.metric(null, 'warming', null) }) });
  assert.equal(row(v, 'writing').text, 'Measuring…');
  assert.equal(row(v, 'writing').tone, 'muted');
  assert.equal(v.header, 'Measuring…');
  assert.equal(v.live, true);
});

test('stale keeps its value labelled "stale" and is never a live reading', () => {
  const v = view({ inference: fx.inference({ live_decode: fx.metric(180, 'stale', 900), live_prefill: fx.metric(null, 'stale', 900) }) });
  assert.equal(row(v, 'writing').text, '180 tok/s');
  assert.equal(row(v, 'writing').meta, 'stale');
  assert.equal(row(v, 'writing').state, 'stale');
  assert.equal(row(v, 'writing').tone, 'muted');
  assert.equal(row(v, 'prompt_reading').text, '');
  assert.equal(row(v, 'prompt_reading').meta, 'stale');
  assert.equal(v.header, 'stale');
});

test('an "available" reading older than the freshness window is aged to stale locally', () => {
  const fresh = view({}, perf.LOCAL_STALE_MS);
  assert.equal(row(fresh, 'writing').state, 'available');
  const aged = view({}, perf.LOCAL_STALE_MS + 1);
  assert.equal(row(aged, 'writing').state, 'stale');
  assert.equal(row(aged, 'writing').meta, 'stale');
  assert.equal(row(aged, 'writing').text, '182 tok/s');
  assert.equal(aged.header, 'stale');
  assert.equal(row(aged, 'cache').state, 'available', 'a cache proportion is a cumulative fact, not a live rate');
});

test('a finished turn shows the terminal averages, labelled as averages', () => {
  const finished = fx.observation({ phase: 'finished', terminal_decode_tps: 124.18, terminal_prefill_tps: 5200 });
  const v = view({ inference: fx.inference({ observation: finished, live_decode: fx.metric(180, 'stale', 900), live_prefill: fx.metric(8000, 'stale', 900) }) });
  assert.equal(row(v, 'writing').text, '124 tok/s');
  assert.equal(row(v, 'writing').meta, 'average');
  assert.equal(row(v, 'writing').state, 'average');
  assert.equal(row(v, 'prompt_reading').text, '5.2k tok/s');
  assert.equal(row(v, 'prompt_reading').meta, 'average');
  assert.equal(v.live, false);
});

test('a finished turn without a terminal average never relabels a live number as one', () => {
  const finished = fx.observation({ phase: 'cancelled', terminal_decode_tps: null });
  const v = view({ inference: fx.inference({ observation: finished, live_decode: fx.metric(180, 'stale', 900) }) });
  assert.equal(row(v, 'writing').meta, 'stale');
  assert.notEqual(row(v, 'writing').state, 'average');
});

test('unavailable names the engine; an unknown engine says "this engine"', () => {
  const unavailable = { live_decode: fx.metric(null, 'unavailable', null), live_prefill: fx.metric(null, 'unavailable', null), cache_fraction: fx.metric(null, 'unavailable', null) };
  const ollama = view({ inference: fx.inference({ observation: fx.observation({ provider_kind: 'ollama', phase: 'decode', time_to_first_generated_token_ms: null }), ...unavailable }) });
  assert.equal(row(ollama, 'writing').text, 'not reported by Ollama');
  assert.equal(row(ollama, 'prompt_reading').text, 'not reported by Ollama');
  assert.equal(row(ollama, 'cache').text, 'not reported by Ollama');
  assert.equal(row(ollama, 'first_token').text, 'not reported by Ollama');
  const llama = view({ inference: fx.inference({ observation: fx.observation({ provider_kind: 'llama-server' }), ...unavailable }) });
  assert.equal(row(llama, 'writing').text, 'not reported by llama-server');
  const unknown = view({ inference: fx.inference({ observation: null, ...unavailable }) });
  assert.equal(row(unknown, 'writing').text, 'not reported by this engine');
});

test('not_applicable is a dash; available_next_request is a short hint', () => {
  const v = view({ inference: fx.inference({ live_prefill: fx.metric(null, 'not_applicable', 1000), live_decode: fx.metric(null, 'available_next_request', null) }) });
  assert.equal(row(v, 'prompt_reading').text, '—');
  assert.equal(row(v, 'prompt_reading').state, 'not_applicable');
  assert.equal(row(v, 'writing').text, 'from the next request');
  assert.equal(row(v, 'writing').state, 'available_next_request');
});

test('idle (no request yet) is one quiet line, never four rows of dashes', () => {
  const v = view({ inference: null });
  assert.equal(v.rows.length, 0);
  assert.equal(v.header, '');
  assert.equal(v.live, false);
  const html = perf.bodyHtml(v);
  assert.match(html, /Speed and cache numbers show after your next reply\./);
  assert.doesNotMatch(html, /—/);
  assert.doesNotMatch(html, /session-rail-perf-row/);
});

test('first token: measuring while the request has not produced output yet', () => {
  const waiting = view({ inference: fx.inference({ observation: fx.observation({ phase: 'prefill', time_to_first_generated_token_ms: null }), live_decode: fx.metric(null, 'warming', null) }) });
  assert.equal(row(waiting, 'first_token').text, 'Measuring…');
  const slow = view({ inference: fx.inference({ observation: fx.observation({ time_to_first_generated_token_ms: 2400 }) }) });
  assert.equal(row(slow, 'first_token').text, '2.4 s');
});

test('the counter off: the view is disabled and offers nothing', () => {
  const v = view({ settings: fx.settings({ show_counter: false }) });
  assert.equal(v.enabled, false);
  assert.equal(v.live, false);
  assert.equal(perf.buildPerformanceView({ snapshot: null }).enabled, false);
});

const GB = fx.GiB;
const warn = (state, extra = {}) => fx.warning({ warning_id: fx.UUID_A, state, last_confirmed_state: state, evidence_codes: ['low_headroom_latched'], ...extra });
const spilled = (shared = 8.9 * GB) => ({ managed_process: { pid: 1, created_at: '1', basename: 'ninfer.exe', dedicated_bytes: 28 * GB, shared_bytes: shared } });
const cue = (gpuOverrides, { settings = {}, titlebarLoadOn = false, nowMs = 5000 } = {}) => perf.buildPerformanceView({
  snapshot: fx.snapshot({ settings: fx.settings(settings), gpu: fx.gpu(gpuOverrides) }), titlebarLoadOn, nowMs,
});
const ADAPTER = { adapter: { ...fx.gpu().adapter, dedicated_total_bytes: 31.8 * GB, dedicated_used_bytes: 29.7 * GB, dedicated_free_bytes: 2.1 * GB } };

test('adapter usage: one used / total reading, retiring "free of total"', () => {
  assert.equal(perf.formatAdapterUsage(ADAPTER.adapter), '29.7 / 31.8 GB');
  assert.equal(perf.formatAdapterUsage({ ...ADAPTER.adapter, memory: { used_bytes: 29.4 * GB, total_bytes: 31.8 * GB } }), '29.4 / 31.8 GB', 'the shared main-process reading wins');
  assert.equal(perf.formatAdapterUsage({ dedicated_total_bytes: 32 * GB, dedicated_used_bytes: null, dedicated_free_bytes: 2 * GB }), '30.0 / 32.0 GB', 'no used figure: total minus free');
  assert.equal(perf.formatAdapterUsage(null), '');
  assert.equal(perf.formatAdapterUsage({ dedicated_total_bytes: null, dedicated_used_bytes: 1 }), '');
});

test('GPU cue (a): an active calibrated warning is an amber alert with a plain reason, details and a dismiss id', () => {
  const reasons = { possible_spill: 'Spilling into shared memory. Replies may slow down.', possible_contention: 'Another app is using video memory.', low_headroom: 'Video memory is nearly full.' };
  for (const [state, text] of Object.entries(reasons)) {
    const v = cue({ ...ADAPTER, ...spilled(), warning: warn(state) });
    assert.equal(v.gpu.kind, 'warning');
    assert.equal(v.gpu.text, text);
    assert.equal(v.gpu.warningId, fx.UUID_A);
    assert.deepEqual(v.gpu.lines, ['Adapter: 29.7 / 31.8 GB used.', 'Engine: 28.0 GB video memory + 8.9 GB shared.']);
    assert.equal(v.attention, 'warn');
  }
  const html = perf.bodyHtml(cue({ ...ADAPTER, ...spilled(), warning: warn('possible_spill') }));
  assert.match(html, /session-rail-perf-alert/);
  assert.match(html, /data-rail-performance-dismiss="true"/);
  assert.match(html, /<details[^>]*data-rail-perf-details="warning"/);
  assert.doesNotMatch(html, /<details[^>]* open/, 'details start closed');
});

test('GPU cue (a): titlebar load on or off does not change an active warning', () => {
  const on = cue({ ...ADAPTER, warning: warn('low_headroom') }, { titlebarLoadOn: true });
  const off = cue({ ...ADAPTER, warning: warn('low_headroom') }, { titlebarLoadOn: false });
  assert.equal(on.gpu.kind, 'warning');
  assert.deepEqual(on.gpu, off.gpu);
});

test('GPU cue (a): dismissed, disabled, unknown or clear warnings are not an alert', () => {
  assert.notEqual(cue({ ...ADAPTER, warning: warn('possible_spill', { dismissed_until: 9000 }) }).gpu.kind, 'warning', 'dismissed until later');
  assert.equal(cue({ ...ADAPTER, warning: warn('possible_spill', { dismissed_until: 4000 }) }).gpu.kind, 'warning', 'a lapsed dismissal alerts again');
  assert.notEqual(cue({ ...ADAPTER, warning: warn('possible_spill') }, { settings: { gpu_warnings_enabled: false } }).gpu.kind, 'warning');
  assert.notEqual(cue({ ...ADAPTER, warning: warn('unknown', { last_confirmed_state: 'possible_spill' }) }).gpu.kind, 'warning');
  assert.notEqual(cue({ ...ADAPTER, warning: fx.warning({ state: 'clear' }) }).gpu.kind, 'warning');
});

test('GPU cue (b): shared memory of 1 GB or more with no warning is a quiet amber line with the same details', () => {
  const v = cue({ ...ADAPTER, ...spilled() });
  assert.equal(v.gpu.kind, 'spill');
  assert.equal(v.gpu.text, 'Using 8.9 GB of shared memory. Replies may be slower.');
  assert.deepEqual(v.gpu.lines, ['Adapter: 29.7 / 31.8 GB used.', 'Engine: 28.0 GB video memory + 8.9 GB shared.']);
  assert.equal(v.attention, 'warn');
  assert.equal(cue({ ...ADAPTER, ...spilled(GB) }).gpu.kind, 'spill', 'exactly 1 GiB counts');
  assert.notEqual(cue({ ...ADAPTER, ...spilled(GB - 1) }).gpu.kind, 'spill');
  assert.notEqual(cue({ ...ADAPTER, ...spilled(), state: 'stale' }).gpu.kind, 'spill', 'a stale reading is never claimed as current');
  assert.equal(cue({ ...ADAPTER, ...spilled() }, { titlebarLoadOn: true }).gpu.kind, 'spill', 'the cue shows whether or not the title bar has the load');
});

test('GPU cue (c): healthy is one quiet line, or only a closed disclosure while the title bar shows the load', () => {
  const quiet = cue(ADAPTER, { titlebarLoadOn: false });
  assert.equal(quiet.gpu.kind, 'line');
  assert.equal(quiet.gpu.text, 'GPU: 29.7 / 31.8 GB used');
  assert.equal(quiet.attention, '');
  const tucked = cue(ADAPTER, { titlebarLoadOn: true });
  assert.equal(tucked.gpu.kind, 'hardware');
  assert.equal(tucked.gpu.text, '');
  const html = perf.bodyHtml(tucked);
  assert.match(html, /<summary>Hardware memory<\/summary>/);
  assert.doesNotMatch(html, /<details[^>]* open/);
  assert.doesNotMatch(html.replace(/<details.*<\/details>/s, ''), /GB/, 'no raw memory line outside the disclosure');
  assert.equal(cue({ ...ADAPTER, state: 'unavailable', adapter: null, managed_process: null }, { titlebarLoadOn: false }).gpu.text, 'GPU: not reported');
  assert.equal(cue({ state: 'unavailable', adapter: null, managed_process: null }, { titlebarLoadOn: true }).gpu.kind, 'none');
});

test('counter off: the view is shown for an active warning only, with no turn numbers', () => {
  const off = { show_counter: false };
  const quiet = cue({ ...ADAPTER, ...spilled() }, { settings: off });
  assert.equal(quiet.enabled, false, 'the spill cue and the healthy line need the counter');
  assert.equal(quiet.attention, '');
  const alert = cue({ ...ADAPTER, warning: warn('possible_spill') }, { settings: off });
  assert.equal(alert.enabled, true);
  assert.equal(alert.rows.length, 0);
  const html = perf.bodyHtml(alert);
  assert.match(html, /session-rail-perf-alert/);
  assert.doesNotMatch(html, /session-rail-perf-grid|session-rail-perf-quiet/);
  assert.equal(cue({ ...ADAPTER, warning: warn('possible_spill') }, { settings: { ...off, gpu_warnings_enabled: false } }).enabled, false);
});

test('a finished turn heads the section with the average; a live one with the rate; none with nothing', () => {
  const finished = fx.observation({ phase: 'finished', terminal_decode_tps: 124.18, terminal_prefill_tps: 5200 });
  assert.equal(view({ inference: fx.inference({ observation: finished }) }).header, '124 tok/s avg');
  assert.equal(view().header, '182 tok/s');
  assert.equal(view({ inference: null }).header, '');
});

test('markup: cells carry data-state, the GPU note follows the grid, values are escaped', () => {
  const html = perf.bodyHtml(perf.buildPerformanceView({ snapshot: fx.snapshot({
    gpu: fx.gpu({ managed_process: { pid: 1, created_at: '1', basename: '<img src=x onerror=1>', dedicated_bytes: fx.GiB, shared_bytes: 0 } }),
  }) }));
  assert.match(html, /data-row-key="writing" data-state="available"/);
  assert.match(html, /^<div class="session-rail-perf-grid"/);
  assert.ok(html.indexOf('data-gpu-cue') > html.lastIndexOf('data-row-key="cache"'));
  assert.doesNotMatch(html, /<img/);
  const stale = perf.bodyHtml(view({ inference: fx.inference({ live_decode: fx.metric(180, 'stale', 900) }) }));
  assert.match(stale, /data-state="stale"[^>]*>.*session-rail-perf-meta">stale</s);
});
