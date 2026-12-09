'use strict';

// new-test-file: renderer-health-pill-facts.js is a new module (row 210 C7); this is its surface's test.
// The Technical details grid and the friendly engine name, parsed from the markup the module returns.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const facts = require('../renderer/shell/renderer-health-pill-facts');

const MODEL = 'gemma4:12b';

function parse(markup) {
  return new JSDOM('<!doctype html><body>' + markup + '</body>').window.document;
}

function rows(markup) {
  const doc = parse(markup);
  const map = {};
  Array.from(doc.querySelectorAll('dl > dt')).forEach((dt) => { map[dt.textContent] = dt.nextElementSibling; });
  return map;
}

function runtime(overrides = {}) {
  return {
    engine: 'openai-compatible', model: MODEL, model_loaded: true,
    lifecycle: { available: true, state: 'ready', phase: 'ready', pid: 41872, startup_ms: 2310 },
    ...overrides,
  };
}

function llamaFacet(overrides = {}) {
  return {
    kind: 'llama-server', state: 'ready', alias: MODEL, port: 8081, acceleration_mode: 'cuda',
    runtime_label: 'build 10683', last_error: '', stopped_by: '', watchdog_watts: 0, ...overrides,
  };
}

function grid(rt, extras, rest = {}) {
  return facts.buildTechGrid({ runtime: rt, ...rest }, extras);
}

test('a loaded model on the managed llama-server: friendly name, wire name, server detail and Model row', () => {
  const managed = runtime({ managed_server: llamaFacet() });
  assert.equal(facts.friendlyEngineName(managed), 'llama-server');
  const engine = rows(grid(managed)).Engine;
  assert.equal(engine.textContent, 'llama-server (openai-compatible) · :8081 · cuda · build 10683');
  const spans = Array.from(engine.querySelectorAll('.workbench-health-popover-nowrap'), (node) => node.textContent);
  assert.deepEqual(spans, ['llama-server', '(openai-compatible)']);
  assert.equal(rows(grid(managed)).Model.textContent, MODEL + ' · loaded');

  const legacy = runtime({ llama_server: llamaFacet() });
  assert.equal(facts.friendlyEngineName(legacy), 'llama-server');
  assert.equal(rows(grid(legacy)).Engine.innerHTML, engine.innerHTML, 'the legacy llama_server facet reads the same');
});

const LOADING = {
  model_state: 'model_loading', state: 'model_loading', phase: 'model_loading', available: true, pid: 41872,
  model_acquisition: { requested_model: 'qwen3.8-27b', stage: 'model_loading', last_load_ms: 39000 },
};

test('a model loading says loading with the clock and the last load, never "no model" or "unloaded"', () => {
  const starting = runtime({
    model: '', model_loaded: false, lifecycle: LOADING, managed_server: llamaFacet({ state: 'starting', alias: 'qwen3.8-27b', port: 0 }),
  });
  const html = grid(starting, { loadClock: '0:20' });
  const map = rows(html);
  assert.equal(map.Model.textContent, 'qwen3.8-27b · loading 0:20 · last 0:39');
  assert.equal(map.Engine.textContent, 'llama-server (openai-compatible) · starting');
  assert.doesNotMatch(html, /no model|unloaded/);
  assert.equal(rows(grid(starting, {})).Model.textContent, 'qwen3.8-27b · loading 0:00 · last 0:39', 'no clock yet');
  const firstLoad = runtime({ lifecycle: { ...LOADING, model_acquisition: { requested_model: 'm', stage: 'loading' } } });
  assert.equal(rows(grid(firstLoad, { loadClock: '1:05' })).Model.textContent, 'm · loading 1:05');
  const unavailable = runtime({ model_loaded: false, lifecycle: { available: true, model_state: 'unavailable', model_acquisition: { stage: 'unavailable' } } });
  assert.equal(rows(grid(unavailable)).Model.textContent, MODEL + ' · unavailable');
  assert.equal(rows(grid(runtime({ model_loaded: false }))).Model.textContent, 'none loaded');
});

test('a failed or stopped server names itself in the danger span; the watchdog names its watts', () => {
  const failed = rows(grid(runtime({ model_loaded: false, managed_server: llamaFacet({ state: 'stopped', last_error: 'cudaMalloc failed: out of memory' }) }))).Engine;
  assert.equal(failed.querySelector('.workbench-health-popover-danger').textContent.trim(), '· failed to start: cudaMalloc failed: out of memory');
  assert.equal(failed.textContent, 'llama-server (openai-compatible) · failed to start: cudaMalloc failed: out of memory');
  const crashed = rows(grid(runtime({ managed_server: llamaFacet({ state: 'crashed' }) }))).Engine;
  assert.equal(crashed.querySelector('.workbench-health-popover-danger').textContent.trim(), '· stopped unexpectedly');

  const ninfer = runtime({ managed_server: llamaFacet({ kind: 'ninfer', state: 'crashed', stopped_by: 'watchdog', watchdog_watts: 512 }) });
  assert.equal(facts.friendlyEngineName(ninfer), 'NInfer');
  const watchdog = rows(grid(ninfer));
  assert.equal(watchdog.Engine.textContent, 'NInfer (openai-compatible) · stopped by the power watchdog (512 W)');
  assert.ok(watchdog.Engine.querySelector('.workbench-health-popover-danger'));
  assert.equal(watchdog.Model.textContent, 'none loaded', 'a crashed NInfer holds no model');
  const strata = runtime({ managed_server: llamaFacet({ kind: 'strata', state: 'ready', port: 8035, acceleration_mode: 'off', runtime_label: '0.1.67' }) });
  assert.equal(rows(grid(strata)).Engine.textContent, 'Strata (openai-compatible) · :8035');

  const idle = rows(grid(runtime({ model_loaded: false, managed_server: llamaFacet({ state: 'stopped' }) }))).Engine;
  assert.equal(idle.textContent, 'llama-server (openai-compatible) · stopped');
  assert.equal(idle.querySelector('.workbench-health-popover-danger'), null);
  assert.equal(rows(grid(runtime({ managed_server: llamaFacet({ state: 'stopping' }) }))).Engine.textContent, 'llama-server (openai-compatible) · stopping');
});

test('friendlyEngineName: the other engines, the alias rule, and the raw wire name otherwise', () => {
  assert.equal(facts.friendlyEngineName({ engine: 'ollama', model: 'qwen3:8b' }), 'Ollama');
  assert.equal(facts.friendlyEngineName({ engine: 'chatgpt', model: 'gpt-6' }), 'ChatGPT');
  assert.equal(facts.friendlyEngineName({ engine: 'codex-cli', model: 'gpt-6' }), 'Codex CLI');
  assert.equal(facts.friendlyEngineName({ engine: 'strange' }), 'strange');
  assert.equal(facts.friendlyEngineName(null), '');
  // An idle llama-server facet that names another model does not rename the engine; one that names this model does.
  const idleOther = runtime({ managed_server: llamaFacet({ state: 'stopped', alias: 'other' }) });
  assert.equal(facts.friendlyEngineName(idleOther), 'openai-compatible');
  const idleSame = runtime({ model: 'Gemma4:12b:latest', managed_server: llamaFacet({ state: 'stopped', alias: MODEL }) });
  assert.equal(facts.friendlyEngineName(idleSame), 'llama-server');
  assert.equal(rows(grid(idleOther)).Engine.textContent, 'openai-compatible', 'no friendly name: the wire name once, no server detail');
  // A ready llama-server for another model still names the engine; NInfer for another model does not.
  assert.equal(facts.friendlyEngineName(runtime({ model: 'other', managed_server: llamaFacet() })), 'llama-server');
  assert.equal(facts.friendlyEngineName(runtime({ model: 'other', managed_server: llamaFacet({ kind: 'ninfer' }) })), 'openai-compatible');
  // A cloud model on the openai-compatible engine (an API key) is not the llama-server that happens to be running.
  const remote = runtime({ model: 'gpt-x', managed_server: llamaFacet(), local_runtime: { model: { residency: 'remote', configured: true } } });
  assert.equal(facts.friendlyEngineName(remote), 'openai-compatible');
});

test('Ollama and a cloud engine: names, wire name and the provider tag', () => {
  const ollama = runtime({ engine: 'ollama', model: 'qwen3:8b' });
  assert.equal(rows(grid(ollama)).Engine.textContent, 'Ollama (ollama)');
  assert.equal(rows(grid(ollama)).Model.textContent, 'qwen3:8b · loaded');
  const cloud = runtime({ engine: 'chatgpt', model: 'gpt-6', model_loaded: false });
  assert.equal(facts.friendlyEngineName(cloud), 'ChatGPT');
  assert.equal(rows(grid(cloud)).Engine.textContent, 'ChatGPT (chatgpt)');
  assert.equal(rows(grid(cloud)).Model.textContent, 'gpt-6 · Configured (cloud)');
  assert.equal(rows(grid(runtime({ engine: 'codex-cli', model: 'gpt-6' }))).Model.textContent, 'gpt-6 · Configured (CLI)');
  assert.equal(rows(grid(runtime({ engine: 'chatgpt', model: '' }))).Model.textContent, 'no model · Not configured');
  assert.equal(rows(grid({})).Engine.textContent, 'no engine');
});

test('Logs: a link at the limit, a count below it, slow operations, and nothing to report', () => {
  const many = (n) => ({ available: true, recent_issues: Array.from({ length: n }, (_, index) => ({ id: index })) });
  const atLimit = rows(grid(runtime(), { recentLogLimit: 25 }, { logs: many(25) })).Logs;
  const link = atLimit.querySelector('button.workbench-health-popover-issues');
  assert.equal(link.getAttribute('data-health-pill-action'), 'open-logs');
  assert.equal(link.textContent, '25+ recent issues');
  assert.equal(atLimit.textContent, '25+ recent issues');

  const some = rows(grid(runtime(), { recentLogLimit: 25 }, { logs: many(3), slow_operations: { available: true, items: [{}, {}] } })).Logs;
  assert.equal(some.textContent, '3 recent issues · 2 slow ops');
  assert.equal(some.querySelector('.workbench-health-popover-issues').textContent, '3 recent issues');
  assert.equal(rows(grid(runtime(), {}, { logs: many(1) })).Logs.textContent, '1 recent issue');
  assert.equal(rows(grid(runtime(), {}, { slow_operations: { available: true, items: [{}] } })).Logs.textContent, '1 slow op');
  assert.equal(rows(grid(runtime(), { recentLogLimit: 25 })).Logs.textContent, 'no warnings or slow operations');
  assert.equal(rows(grid(runtime(), {}, { logs: { available: false, recent_issues: [{}] } })).Logs.textContent, 'no warnings or slow operations');
});

test('System, Sidecar, Run mode and Download rows, each only when it has a value', () => {
  const stats = { cpuPercent: 4, ramPercent: 41, gpuMemory: { available: true, utilAvailable: true, utilPercent: 38, usedMb: 9000, totalMb: 32000 } };
  const map = rows(grid(runtime(), { systemStats: stats }));
  assert.equal(map.System.textContent, 'CPU 4% · GPU 38% · RAM 41%');
  assert.equal(map.Sidecar.textContent, 'ready · pid 41872 · started in 2.31 s');
  assert.equal(map['Run mode'], undefined, 'Ask mode has no row');
  assert.equal(map.Download, undefined);
  assert.equal(rows(grid(runtime(), {})).System, undefined, 'no stats, no row');
  const arm = rows(grid(runtime(), { systemStats: { ...stats, arch: 'arm64', platform: 'win32' } })).System;
  assert.equal(arm.textContent, 'CPU 4% · RAM 41%', 'the ARM rule drops the GPU figure');
  const noUtil = rows(grid(runtime(), { systemStats: { ...stats, gpuMemory: { available: true, utilAvailable: false } } })).System;
  assert.equal(noUtil.textContent, 'CPU 4% · RAM 41%');
  assert.equal(rows(grid(runtime({ lifecycle: { available: true, phase: 'unknown', state: 'starting' } }))).Sidecar.textContent, 'starting');
  assert.equal(rows(grid(runtime({ lifecycle: { available: false, phase: 'ready' } }))).Sidecar, undefined);

  const auto = rows(grid(runtime(), { runMode: 'auto', pauseState: 'none' }))['Run mode'];
  assert.equal(auto.textContent, 'Auto · tools run without asking');
  assert.equal(auto.className, '');
  const requested = rows(grid(runtime(), { runMode: 'auto', pauseState: 'requested' }))['Run mode'];
  assert.equal(requested.textContent, 'Auto · Pause requested');
  assert.equal(requested.className, 'workbench-health-popover-row-value-warning');
  const paused = rows(grid(runtime(), { runMode: 'auto', pauseState: 'paused' }))['Run mode'];
  assert.equal(paused.textContent, 'Auto · Paused');
  assert.equal(paused.className, 'workbench-health-popover-row-value-danger');
  assert.equal(rows(grid(runtime(), { runMode: 'ask', pauseState: 'paused' }))['Run mode'], undefined);

  const acquiring = (extra) => runtime({ lifecycle: { available: true, phase: 'acquiring', model_acquisition: { requested_model: 'big:70b', stage: 'acquiring', percent: 42.4, ...extra } } });
  assert.equal(rows(grid(acquiring({ completed_bytes: 4.2e9, total_bytes: 10e9 }))).Download.textContent, 'big:70b · 42% · 4.2 GB / 10 GB');
  assert.equal(rows(grid(acquiring({ completed_bytes: 4.2e9 }))).Download.textContent, 'big:70b · 42% · 4.2 GB');
  assert.equal(rows(grid(acquiring({}))).Download.textContent, 'big:70b · 42%');
  const order = Array.from(parse(grid(acquiring({}), { runMode: 'auto', systemStats: stats })).querySelectorAll('dt'), (node) => node.textContent);
  assert.deepEqual(order, ['Run mode', 'Engine', 'Model', 'Download', 'Sidecar', 'System', 'Logs']);
});

test('the grid has no <em>, escapes every dynamic string and keeps the other fact lines slant-free', () => {
  const hostile = '<b>x</b>&"\'';
  const rt = runtime({
    model: hostile, managed_server: llamaFacet({ state: 'stopped', alias: hostile, last_error: '<img src=x onerror=1>' }),
    lifecycle: { available: true, phase: '<i>p</i>', model_acquisition: { requested_model: hostile, stage: 'acquiring', percent: 5 } },
  });
  const html = grid(rt, { runMode: 'auto' }, { logs: { available: true, recent_issues: [{}] } });
  assert.doesNotMatch(html, /<em|<b>|<img|<i>/);
  const map = rows(html);
  assert.equal(map.Model.textContent, hostile + ' · loaded');
  assert.equal(map.Download.textContent, hostile + ' · 5%');
  assert.equal(map.Sidecar.textContent, '<i>p</i>');
  assert.ok(map.Engine.textContent.includes('failed to start: <img src=x onerror=1>'));
  assert.equal(parse(html).querySelectorAll('em, b, img, i').length, 0);

  // The generic popover's fact lines keep their wording without the slant.
  const generic = facts.buildFactsBody({ runtime: runtime({ managed_server: llamaFacet() }) });
  assert.doesNotMatch(generic, /<em/);
  assert.equal(facts.formatEngineModel({ runtime: runtime() }).html, 'openai-compatible · ' + MODEL + ' · loaded');
  assert.equal(facts.formatManagedServer({ runtime: runtime({ managed_server: llamaFacet() }) }).html,
    'llama-server · serving gemma4:12b on :8081 · cuda · build 10683');
});

test('the generic facts body carries the Phones row only while a live watcher returns one (row 229 C7)', () => {
  const body = () => facts.buildFactsBody({ runtime: runtime() }, { runMode: 'ask' });
  const row = '<div class="workbench-health-popover-row" data-remote-phones="true"><span>Phones</span></div>';
  try {
    assert.doesNotMatch(body(), /data-remote-phones/);
    globalThis.rendererRemoteWatchLive = { rowHtml: () => '' };
    assert.doesNotMatch(body(), /data-remote-phones/, 'an off watcher draws nothing');
    globalThis.rendererRemoteWatchLive = { rowHtml: () => row };
    assert.equal(parse(body()).querySelectorAll('[data-remote-phones]').length, 1);
    globalThis.rendererRemoteWatchLive = { rowHtml: () => { throw new Error('boom'); } };
    assert.doesNotMatch(body(), /data-remote-phones/, 'a throwing watcher draws nothing');
  } finally {
    delete globalThis.rendererRemoteWatchLive;
  }
  assert.equal(facts.buildRemoteRegion(), '');
});
