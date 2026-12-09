'use strict';

// new-test-file: the row 210 state table would take renderer-health-pill-gpu.test.js past 600 lines

/* Row 210 C6 / C8 (markup): describeEngine() view model and the popover's named regions, state by state, with the
   exact copy of spec section 3. The controller's patching, busy state machine and switch event are tested elsewhere. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const gpuModule = require('../renderer/shell/renderer-health-pill-gpu.js');
const markup = require('../renderer/shell/renderer-health-pill-markup-utils.js');
const patch = require('../renderer/shell/renderer-health-pill-popover-patch.js');
const { combineHealthSignal } = require('../renderer/shell/renderer-health-pill-utils.js');

const doc = new JSDOM('<!doctype html><body></body>').window.document;
const READING = { gpuMemory: { available: true, usedMb: 6451, totalMb: 24576 } };
const FACTS = { defaultModel: 'qwen3:14b', card: 'NVIDIA GeForce RTX 4090', fits: [{ modelId: 'gemma3:27b', vramRequiredMb: 21709 }], teams: {} };
const CLOUD = { engine: 'chatgpt', model: 'gpt-x', model_loaded: false, local_runtime: { model: { residency: 'remote', configured: true, loaded: null } } };
const TEAM = { engine: 'openai-compatible', model: 'team/team_alpha1/qwen3:8b', model_loaded: true };

function build(runtime = {}, { reading = READING, facts = FACTS, extras = {} } = {}) {
  const snapshot = { runtime: { engine: 'ollama', model: 'qwen3:14b', model_loaded: true, ...runtime, lifecycle: { available: true, state: 'ready', model_state: 'ready', ...runtime.lifecycle } } };
  const signal = gpuModule.nameSignal(combineHealthSignal(snapshot, { now: 12_000 }), snapshot);
  const engine = gpuModule.describeEngine({ signal, snapshot, reading, facts });
  return { snapshot, signal, engine, state: { error: '', toneLabel: signal }, extras: { engine, ...extras } };
}
function popover(runtime, options) {
  const b = build(runtime, options);
  const host = doc.createElement('div');
  host.innerHTML = markup.buildPopoverMarkup(b.state, b.snapshot, b.extras);
  return host.firstElementChild;
}
function fromHtml(html) {
  const host = doc.createElement('div');
  host.innerHTML = html;
  return host.firstElementChild;
}
const txt = (pop, selector) => { const node = pop.querySelector(selector); return node ? node.textContent : null; };
const header = (pop) => ({
  name: txt(pop, '.workbench-health-popover-name'),
  badge: txt(pop, '.workbench-health-popover-badge'),
  meta: txt(pop, '.workbench-health-popover-meta'),
  hint: txt(pop, '.workbench-health-popover-hint'),
});
const badgeTone = (pop) => [...pop.querySelector('.workbench-health-popover-badge').classList].find((c) => /^inv-badge--(pending|success|muted|danger|warning)$/.test(c)) || null;
const buttons = (pop) => [...pop.querySelectorAll('.workbench-health-popover-model-actions button')];
const labels = (pop) => buttons(pop).map((b) => [b.textContent, b.dataset.healthPillAction]);
const legendOf = (pop) => [...pop.querySelectorAll('.mm-legend > span')].map((node) => node.textContent);

const sizeAndTone = (b) => ({ small: b.classList.contains('btn--sm'), primary: b.classList.contains('btn--primary') });

// Section 3 table: [title, runtime, options, header, buttons [label, action, primary], load-button title].
const TABLE = [
  ['loading, with a last load', { model_loaded: false, lifecycle: { model_state: 'model_loading', model_acquisition: { requested_model: 'gemma3:27b', stage: 'model_loading', last_load_ms: 41_000 } } }, {},
    { name: 'gemma3:27b', badge: 'Loading 0:00', meta: 'Ollama · usually about 0:41', hint: null }, 'pending', []],
  ['loading, no last load', { model_loaded: false, lifecycle: { model_state: 'model_loading', model_acquisition: { requested_model: 'gemma3:27b', stage: 'model_loading' } } }, {},
    { name: 'gemma3:27b', badge: 'Loading 0:00', meta: 'Ollama', hint: null }, 'pending', []],
  ['loaded, not the default', {}, { facts: { ...FACTS, defaultModel: 'gemma3:27b' } },
    { name: 'qwen3:14b', badge: 'Loaded', meta: 'Ollama · default is gemma3:27b', hint: 'New chats use it while it stays loaded.' }, 'success',
    [['Unload', 'unload-model', false], ['Load default', 'load-default', false]], 'Load gemma3:27b'],
  ['loaded, the default', {}, {},
    { name: 'qwen3:14b', badge: 'Loaded', meta: 'Ollama · your default', hint: null }, 'success', [['Unload', 'unload-model', false]]],
  ['loaded, no default known', {}, { facts: { ...FACTS, defaultModel: '' } },
    { name: 'qwen3:14b', badge: 'Loaded', meta: 'Ollama', hint: null }, 'success', [['Unload', 'unload-model', false]]],
  ['idle, with a default', { model: '', model_loaded: false }, {},
    { name: 'No model loaded', badge: 'Idle', meta: 'Your next message loads qwen3:14b', hint: null }, 'muted', [['Load default', 'load-default', true]], 'Load qwen3:14b'],
  ['idle, no default', { model: '', model_loaded: false }, { facts: { ...FACTS, defaultModel: '' } },
    { name: 'No model loaded', badge: 'Idle', meta: 'Your next message loads your default model', hint: null }, 'muted', []],
  ['failed, for memory', { model_loaded: false, lifecycle: { model_state: 'model_unavailable', model_acquisition: { requested_model: 'gemma3:27b', stage: 'unavailable', status: 'out of memory' } } }, {},
    { name: 'gemma3:27b', badge: 'Failed', meta: 'Needs about 21.2 GB · 17.7 GB is free', hint: null }, 'danger',
    [['Load default instead', 'load-default', true], ['Retry', 'retry-model', false]], 'Load qwen3:14b'],
  ['failed, any other reason', { model_loaded: false, lifecycle: { model_state: 'model_unavailable', model_acquisition: { requested_model: 'gemma3:27b', stage: 'unavailable', status: 'Could not start the server. See the log.' } } }, { facts: { ...FACTS, fits: [] } },
    { name: 'gemma3:27b', badge: 'Failed', meta: 'Could not start the server', hint: null }, 'danger',
    [['Load default instead', 'load-default', true], ['Retry', 'retry-model', false]], 'Load qwen3:14b'],
  ['failed, no reason', { model_loaded: false, lifecycle: { model_state: 'model_unavailable', model_acquisition: { requested_model: 'gemma3:27b', stage: 'unavailable' } } }, { facts: { ...FACTS, fits: [] } },
    { name: 'gemma3:27b', badge: 'Failed', meta: 'Nothing is loaded now.', hint: null }, 'danger',
    [['Load default instead', 'load-default', true], ['Retry', 'retry-model', false]], 'Load qwen3:14b'],
  ['cloud', CLOUD, {},
    { name: 'gpt-x', badge: 'Cloud', meta: 'ChatGPT · default is qwen3:14b', hint: 'Messages in chats that picked it leave this PC.' }, null, [['Load default', 'load-default', false]], 'Load qwen3:14b'],
  ['team', TEAM, { facts: { ...FACTS, teams: { team_alpha1: 'Alpha crew' } } },
    { name: 'qwen3:8b', badge: 'Team', meta: 'On Alpha crew · shared GPU', hint: 'The team’s host and the person whose hardware responds can read your prompts and replies.' }, null, [['Load default', 'load-default', false]], 'Load qwen3:14b'],
];

for (const [title, runtime, options, expected, tone, buttonRows, loadTitle] of TABLE) {
  test('state table: ' + title, () => {
    const pop = popover(runtime, options);
    assert.deepEqual(header(pop), expected);
    if (tone) assert.equal(badgeTone(pop), 'inv-badge--' + tone);
    else assert.equal([...pop.querySelector('.workbench-health-popover-badge').classList].filter((c) => /^inv-badge--(?!sm)/.test(c)).length, 0, 'the default tone carries no modifier');
    const row = buttons(pop);
    assert.deepEqual(row.map((b) => [b.textContent, b.dataset.healthPillAction, b.classList.contains('btn--primary')]), buttonRows);
    row.forEach((b) => assert.equal(sizeAndTone(b).small, true, b.textContent + ' is a small button'));
    const load = row.find((b) => b.dataset.healthPillAction === 'load-default');
    if (load) assert.equal(load.getAttribute('title'), loadTitle);
    assert.equal(Boolean(pop.querySelector('.workbench-health-popover-hint')), expected.hint !== null, 'the hint line is there only when there is one');
    assert.equal(pop.querySelector('.workbench-health-popover-name').classList.contains('workbench-health-popover-name--idle'), /^idle/.test(title));
    assert.doesNotMatch(pop.outerHTML, /<em/);
  });
}

test('the popover tone follows the signal and the loading bar sits in .mm--loading', () => {
  assert.equal(popover({}).dataset.healthTone, 'success');
  assert.equal(popover({ model: '', model_loaded: false }).dataset.healthTone, 'muted');
  const pop = popover(TABLE[0][1]);
  assert.equal(pop.dataset.healthTone, 'pending');
  assert.ok(pop.querySelector('.mm.mm--loading > .mm-bar'));
  assert.equal(pop.getAttribute('aria-label'), 'Engine and graphics memory');
  assert.ok(pop.classList.contains('workbench-health-popover--engine'));
});

test('a managed llama-server is "llama-server" in the header and "llama-server (openai-compatible)" in the fold', () => {
  const runtime = { engine: 'openai-compatible', model: 'gemma4:12b', model_loaded: true, llama_server: { state: 'ready', alias: 'gemma4:12b', port: 8033, acceleration_mode: 'mtp' } };
  const pop = popover(runtime, { facts: { ...FACTS, defaultModel: 'gemma4:12b' } });
  assert.equal(txt(pop, '.workbench-health-popover-meta'), 'llama-server · your default');
  const grid = pop.querySelector('details.workbench-health-popover-tech dl.workbench-health-popover-grid');
  assert.match(grid.textContent, /llama-server \(openai-compatible\)/);
  assert.equal(pop.querySelector('.workbench-health-popover-region[data-health-region="tech"] summary').textContent, 'Technical details');
  assert.equal(pop.querySelector('details.workbench-health-popover-tech').hasAttribute('open'), false);
});

test('no popover, engine or generic, carries an <em>', () => {
  const crashed = { engine: 'openai-compatible', model: 'gemma4:12b', model_loaded: false, llama_server: { state: 'crashed', alias: 'gemma4:12b', port: 8033 } };
  const failing = { model_loaded: false, lifecycle: { model_state: 'model_unavailable', model_acquisition: { requested_model: 'x', stage: 'unavailable', status: 'boom' } } };
  for (const runtime of [{}, CLOUD, TEAM, crashed, failing]) assert.doesNotMatch(popover(runtime).outerHTML, /<em/);
  const generic = markup.buildPopoverMarkup(GENERIC_STATE, genericSnapshot(crashed), { runMode: 'auto' });
  assert.doesNotMatch(generic, /<em/);
});

const issues = (n) => Array.from({ length: n }, () => ({ message: 'x' }));
test('the nav badge reads 25+ at the limit, and the grid count opens the logs', () => {
  const run = (n) => {
    const b = build();
    b.snapshot.logs = { available: true, recent_issues: issues(n) };
    const host = doc.createElement('div');
    host.innerHTML = markup.buildPopoverMarkup(b.state, b.snapshot, { ...b.extras, recentLogLimit: 25 });
    return host.firstElementChild;
  };
  const atLimit = run(25);
  assert.equal(atLimit.querySelector('nav .inv-badge--warning.workbench-health-popover-issues-count').textContent, '25+');
  const grid = atLimit.querySelector('.workbench-health-popover-grid [data-health-pill-action="open-logs"]');
  assert.match(grid.textContent, /25\+ recent issues/);
  assert.equal(run(3).querySelector('nav .workbench-health-popover-issues-count').textContent, '3');
  assert.equal(popover({}).querySelector('nav .workbench-health-popover-issues-count'), null, 'no logs, no count');
  assert.deepEqual([...atLimit.querySelectorAll('nav button')].map((n) => n.textContent), ['Models', 'Diagnostics', 'Logs']);
  assert.equal(atLimit.querySelector('nav').getAttribute('aria-label'), 'Open');
});

test('the memory section: title, Live, the short card with its full name, the bar and the unchanged legend', () => {
  const pop = popover({});
  const section = pop.querySelector('section.workbench-health-popover-memory[data-engine-gpu]');
  assert.equal(section.getAttribute('aria-label'), 'Graphics memory');
  assert.equal(section.querySelector('.workbench-health-popover-memory-title').firstChild.textContent, 'Graphics memory');
  const live = section.querySelector('.workbench-health-popover-live');
  assert.deepEqual([live.textContent, live.getAttribute('title')], ['Live', 'Updates every 2 seconds']);
  const card = section.querySelector('.workbench-health-popover-memory-card');
  assert.deepEqual([card.textContent, card.getAttribute('title')], ['RTX 4090 · 24 GB', 'NVIDIA GeForce RTX 4090']);
  assert.ok(section.querySelector('.mm:not(.mm--loading) > .mm-bar'));
  assert.equal(section.querySelector('.mm-bar').getAttribute('aria-label'), 'GPU memory: 6.3 GB in use of 24 GB');
  assert.deepEqual(legendOf(pop), ['6.3 GB in use · measured', '17.7 GB free']);
  assert.deepEqual(legendOf(popover(TABLE[7][1], TABLE[7][2])), ['gemma3:27b would use about 21.2 GB · 3.5 GB more than is free', '17.7 GB free']);
  assert.equal(popover(CLOUD).querySelectorAll('.mm-legend > span').length, 2);
  const noCard = popover({}, { facts: { ...FACTS, card: '' } });
  assert.equal(txt(noCard, '.workbench-health-popover-memory-card'), '24 GB');
  assert.equal(noCard.querySelector('.workbench-health-popover-memory-card').getAttribute('title'), '');
});

test('the memory section with no reading: the one unknown line, no bar, no legend, no card', () => {
  for (const reading of [{ gpuMemory: { available: false } }, null]) {
    const pop = popover({}, { reading });
    assert.equal(txt(pop, '.workbench-health-popover-memory .workbench-health-popover-gpu-state'), 'GPU memory can’t be confirmed right now');
    assert.equal(pop.querySelector('.mm-bar'), null);
    assert.equal(pop.querySelector('.mm-legend'), null);
    assert.equal(pop.querySelector('.workbench-health-popover-memory-card'), null);
    assert.equal(header(pop).meta, 'Ollama · your default', 'the header is unaffected');
  }
});

test('the short card names drop the vendor words and the marks', () => {
  const card = (name) => txt(popover({}, { facts: { ...FACTS, card: name } }), '.workbench-health-popover-memory-card');
  assert.equal(card('NVIDIA GeForce RTX 5090'), 'RTX 5090 · 24 GB');
  assert.equal(card('AMD Radeon RX 7900 XTX'), 'RX 7900 XTX · 24 GB');
  assert.equal(card('Intel(R) Arc(TM) A770 Graphics'), 'Arc A770 Graphics · 24 GB');
  assert.equal(card('NVIDIA'), 'NVIDIA · 24 GB', 'a name that would become empty stays whole');
});

test('busy: Unload runs with a spinner and "Unloading…", the others are disabled, the badge says Unloading', () => {
  const pop = popover({}, { facts: { ...FACTS, defaultModel: 'gemma3:27b' }, extras: { busy: 'unload-model' } });
  const [unload, load] = buttons(pop);
  assert.equal(unload.getAttribute('aria-busy'), 'true');
  assert.ok(unload.querySelector('.inv-spinner--sm'));
  assert.equal(unload.textContent, 'Unloading…');
  assert.equal(load.disabled, true);
  assert.equal(load.hasAttribute('aria-busy'), false);
  assert.equal(unload.disabled, false);
  assert.equal(txt(pop, '.workbench-health-popover-badge'), 'Unloading');
  assert.equal(badgeTone(pop), 'inv-badge--pending');
  assert.equal(pop.dataset.healthTone, 'pending');
  const words = { 'load-default': ['Starting', 'Starting…'], 'retry-model': ['Retrying', 'Retrying…'] };
  const failed = TABLE[7];
  for (const [action, [word, label]] of Object.entries(words)) {
    const p = popover(failed[1], { ...failed[2], extras: { busy: action } });
    assert.equal(txt(p, '.workbench-health-popover-badge'), word);
    assert.equal(p.querySelector('[data-health-pill-action="' + action + '"]').textContent, label);
  }
  const idle = popover({}, { extras: { busy: 'retry-model' } });
  assert.equal(txt(idle, '.workbench-health-popover-badge'), 'Loaded', 'a busy action that is not in the row changes nothing');
  assert.equal(buttons(idle).some((b) => b.disabled), false);
});

test('busy: a crashed managed server restarting', () => {
  const crashed = { engine: 'openai-compatible', model: 'gemma4:12b', model_loaded: false, llama_server: { state: 'crashed', alias: 'gemma4:12b', port: 8033 } };
  const idle = popover(crashed, { extras: {} });
  assert.deepEqual(labels(idle), [['Load default', 'load-default'], ['Restart llama-server', 'restart-llama-server']]);
  const pop = popover(crashed, { extras: { busy: 'restart-llama-server' } });
  const restart = pop.querySelector('[data-health-pill-action="restart-llama-server"]');
  assert.equal(restart.textContent, 'Restarting…');
  assert.equal(restart.getAttribute('aria-busy'), 'true');
  assert.equal(pop.querySelector('[data-health-pill-action="load-default"]').disabled, true);
  assert.equal(txt(pop, '.workbench-health-popover-badge'), 'Restarting');
});

test('the team popover: formatted name, the team, the notice as a visible hint, no Unload, no raw id outside the fold', () => {
  const pop = popover(TEAM, { facts: { ...FACTS, teams: { team_alpha1: 'Alpha crew' } } });
  assert.equal(txt(pop, '.workbench-health-popover-name'), 'qwen3:8b');
  assert.equal(txt(pop, '.workbench-health-popover-meta'), 'On Alpha crew · shared GPU');
  const hint = pop.querySelector('.workbench-health-popover-hint');
  assert.match(hint.textContent, /^The team’s host and the person whose hardware responds can read your prompts and replies\./);
  assert.equal(hint.closest('details'), null);
  assert.equal(pop.querySelector('[data-health-pill-action="unload-model"]'), null);
  assert.match(pop.textContent, /team\/team_alpha1/, 'the raw id stays in the fold');
  pop.querySelector('details.workbench-health-popover-tech').remove();
  assert.doesNotMatch(pop.textContent, /team\/team_alpha1/);
  assert.equal(txt(popover(TEAM), '.workbench-health-popover-meta'), 'On Unnamed team · shared GPU');
  const cloud = popover(CLOUD);
  assert.equal(cloud.querySelector('.workbench-health-popover-hint').textContent, 'Messages in chats that picked it leave this PC.');
  assert.equal(cloud.querySelector('.workbench-health-popover-hint').closest('details'), null);
});

const GENERIC_STATE = { error: '', toneLabel: { tone: 'warning', label: 'Degraded', summary: 'Something needs a look.' } };
const genericSnapshot = (runtime) => ({ runtime: { lifecycle: { available: true, state: 'ready', model_state: 'unavailable' }, ...runtime } });
test('the generic popover: status line, summary, facts, small Retry and restart buttons, links and the switch', () => {
  const crashed = { engine: 'openai-compatible', model: 'gemma4:12b', model_loaded: false, llama_server: { state: 'crashed', alias: 'gemma4:12b', port: 8033 } };
  const pop = fromHtml(markup.buildPopoverMarkup(GENERIC_STATE, genericSnapshot(crashed), { runMode: 'ask', titlebarLoad: true }));
  assert.equal(pop.getAttribute('aria-label'), 'Runtime health');
  assert.equal(pop.className, 'workbench-health-popover');
  assert.equal(pop.dataset.healthTone, 'warning');
  assert.equal(txt(pop, '.workbench-health-popover-status'), 'Degraded');
  assert.equal(txt(pop, '.workbench-health-popover-summary'), 'Something needs a look.');
  assert.ok(pop.querySelector('.workbench-health-popover-facts .workbench-health-popover-fact'));
  assert.equal(pop.querySelector('.workbench-health-popover-memory'), null);
  assert.equal(pop.querySelector('details'), null);
  const row = buttons(pop);
  assert.deepEqual(row.map((b) => [b.textContent, b.dataset.healthPillAction]), [['Retry', 'retry-model'], ['Restart llama-server', 'restart-llama-server']]);
  row.forEach((b) => assert.ok(b.classList.contains('btn--sm') && !b.classList.contains('btn--primary')));
  assert.deepEqual([...pop.querySelectorAll('nav button')].map((b) => b.textContent), ['Models', 'Diagnostics', 'Logs']);
  assert.equal(pop.querySelector('.workbench-health-popover-pref [role="switch"]').getAttribute('aria-checked'), 'true');
  const noSummary = fromHtml(markup.buildPopoverMarkup({ error: '', toneLabel: { tone: 'success', label: 'Ready' } }, { runtime: { lifecycle: { available: true, state: 'ready' } } }, {}));
  assert.equal(noSummary.querySelector('.workbench-health-popover-summary'), null);
  assert.equal(noSummary.querySelector('[data-health-pill-action="retry-model"]'), null);
  const busy = fromHtml(markup.buildPopoverMarkup(GENERIC_STATE, genericSnapshot(crashed), { busy: 'retry-model' }));
  assert.equal(busy.querySelector('[data-health-pill-action="retry-model"]').textContent, 'Retrying…');
  assert.equal(busy.querySelector('[data-health-pill-action="restart-llama-server"]').disabled, true);
  assert.equal(busy.dataset.healthTone, 'warning', 'the generic head keeps its tone');
});

test('the error and loading-status popovers are a head and one line', () => {
  const failed = fromHtml(markup.buildPopoverMarkup({ error: 'boom <b>', toneLabel: GENERIC_STATE.toneLabel }, null, {}));
  assert.equal(failed.dataset.healthTone, 'danger');
  assert.equal(txt(failed, '.workbench-health-popover-status'), 'Error');
  assert.equal(txt(failed, '.workbench-health-popover-empty'), 'boom <b>');
  assert.equal(failed.querySelector('nav'), null);
  const pending = fromHtml(markup.buildPopoverMarkup(GENERIC_STATE, null, {}));
  assert.equal(pending.dataset.healthTone, 'pending');
  assert.equal(txt(pending, '.workbench-health-popover-status'), 'Loading status…');
  assert.equal(txt(pending, '.workbench-health-popover-empty'), 'Loading');
  assert.equal(pending.querySelector('nav'), null);
  assert.equal(pending.querySelector('.workbench-health-popover-pref'), null);
});

test('every region wrapper is there in order, and buildPopoverRegions() is what buildPopoverMarkup() renders', () => {
  const b = build({});
  const view = markup.buildPopoverRegions(b.state, b.snapshot, b.extras);
  assert.deepEqual(Object.keys(view).sort(), ['ariaLabel', 'className', 'regions', 'tone']);
  const html = markup.buildPopoverMarkup(b.state, b.snapshot, b.extras);
  assert.equal(html, patch.buildPopoverShell(view));
  const pop = fromHtml(html);
  assert.deepEqual([...pop.querySelectorAll(':scope > [data-health-region]')].map((n) => n.dataset.healthRegion), [...patch.REGIONS]);
  const filled = (name) => pop.querySelector('[data-health-region="' + name + '"]').innerHTML !== '';
  assert.deepEqual(['head', 'hint', 'actions', 'memory', 'facts', 'warning', 'errors', 'nav', 'pref', 'tech'].map(filled),
    [true, false, true, true, false, false, false, true, true, true], 'an engine popover with no hint, no warning and no errors');
  const generic = fromHtml(markup.buildPopoverMarkup(GENERIC_STATE, genericSnapshot({}), {}));
  assert.equal(generic.querySelector('[data-health-region="facts"]').innerHTML !== '', true);
  assert.equal(generic.querySelector('[data-health-region="tech"]').innerHTML, '');
  const withExtras = fromHtml(markup.buildPopoverMarkup(b.state, b.snapshot, { ...b.extras, gpuSection: '<div data-health-gpu>warn</div>', recentErrors: [{ code: 'E', title: 'boom', severity: 'danger', at: 1 }] }));
  assert.equal(txt(withExtras, '[data-health-region="warning"]'), 'warn');
  assert.equal(withExtras.querySelector('[data-health-region="errors"] .workbench-health-popover-errors-head button').dataset.healthPillAction, 'clear-errors');
});

test('the title-bar switch: role, state, label, class and id', () => {
  const sw = (titlebarLoad) => popover({}, { extras: { titlebarLoad } }).querySelector('.workbench-health-popover-pref');
  const on = sw(true);
  const track = on.querySelector('button[role="switch"]');
  assert.equal(track.getAttribute('role'), 'switch');
  assert.equal(track.getAttribute('aria-checked'), 'true');
  assert.equal(track.dataset.invToggle, 'health-titlebar-load');
  assert.equal(on.textContent, 'Show load in title bar');
  assert.ok(on.classList.contains('inv-toggle'));
  assert.equal(sw(false).querySelector('[role="switch"]').getAttribute('aria-checked'), 'false');
  assert.equal(sw(undefined).querySelector('[role="switch"]').getAttribute('aria-checked'), 'false');
});

test('describeEngine: null when the control is not named, else the view model', () => {
  assert.equal(gpuModule.describeEngine({ signal: null, snapshot: {}, reading: null, facts: {} }), null);
  assert.equal(gpuModule.describeEngine({ signal: { tone: 'success' }, snapshot: {}, reading: null, facts: {} }), null);
  const b = build({}, { facts: { ...FACTS, defaultModel: 'gemma3:27b' } });
  assert.deepEqual(Object.keys(b.engine).sort(), ['actions', 'badge', 'clock', 'hint', 'idle', 'kind', 'memory', 'meta', 'name']);
  assert.deepEqual(b.engine.badge, { tone: 'success', text: 'Loaded' });
  assert.deepEqual(b.engine.actions.map((a) => [a.label, a.action, a.primary === true, a.title]),
    [['Unload', 'unload-model', false, undefined], ['Load default', 'load-default', false, 'Load gemma3:27b']]);
  assert.deepEqual(Object.keys(b.engine.memory).sort(), ['barHtml', 'card', 'cardTitle', 'legendHtml', 'size', 'unknown']);
  assert.equal(b.engine.memory.size, '24 GB');
  assert.equal(build(TABLE[0][1]).engine.clock, '0:00');
  assert.equal(b.engine.clock, '');
});
