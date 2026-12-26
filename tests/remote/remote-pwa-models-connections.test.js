'use strict';

// The phone's screens for models and connections (row 277, Wave 3).
// new-test-file: two new screens with their own fake PC; no earlier test file covers them.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { jt } = require('../../renderer/remote/remote-i18n');
const { createModelsView } = require('../../renderer/remote/views/models-view');
const { createConnectionsView } = require('../../renderer/remote/views/connections-view');

const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const refuse = (reason, detail) => () => { throw Object.assign(new Error(reason), { reason, detail }); };
const clone = (value) => JSON.parse(JSON.stringify(value));

// A command that waits for the test to answer it.
function held() {
  const handle = {};
  handle.answer = () => new Promise((resolve, reject) => { handle.resolve = resolve; handle.reject = reject; });
  return handle;
}

function rig(t, createView, handlers) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const calls = [];
  const transport = {
    async command(operation, params) {
      calls.push({ operation, params });
      return handlers[operation] ? clone(await handlers[operation](params)) : {};
    },
  };
  const view = createView({ transport, nav: {}, jt, state: {} });
  view.mount(doc.getElementById('host'));
  t.after(() => view.unmount());
  const sheets = () => [...doc.querySelectorAll('[data-role="sheet"]')];
  const top = () => sheets().at(-1);
  const q = (selector) => doc.querySelector(selector);
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const key = (name) => q(`[data-key="${name}"]`);
  const tap = async (name) => { key(name).click(); await settle(); };
  const type = async (selector, value) => {
    const node = q(selector);
    node.value = value;
    node.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await settle();
  };
  const tick = async () => { t.mock.timers.tick(3000); await settle(); };
  const sent = (operation) => calls.filter((call) => call.operation === operation).map((call) => call.params);
  return { doc, q, all, key, tap, type, tick, sent, sheets, top };
}

const MODELS = {
  current: 'qwen',
  default_model: 'gemma',
  models: [
    { id: 'qwen', label: 'Qwen 3', available: true },
    { id: 'gemma', label: 'Gemma 4', available: true },
    { id: 'gone', label: '<img src=x onerror=1>', available: false },
  ],
  job: { action: '', model: '', state: '', reason: '' },
  pulls: [],
  hf_download: null,
  can_download_hf: true,
};

async function models(t, data = {}, handlers = {}) {
  const pc = { data: { ...MODELS, ...data } };
  const page = rig(t, createModelsView, { 'models.status': () => pc.data, ...handlers });
  await settle();
  return { ...page, pc };
}

test('models: the one in use, every model with its marks, and hostile names as text', async (t) => {
  const page = await models(t);
  assert.match(page.doc.body.textContent, /In use.*Qwen 3/);
  assert.equal(page.key('model:qwen').getAttribute('aria-current'), 'true');
  assert.match(page.key('model:qwen').textContent, /In use/);
  assert.match(page.key('model:gemma').textContent, /Gemma 4.*Default for new chats/);
  assert.equal(page.key('model:gone').hasAttribute('data-off'), true);
  assert.match(page.key('model:gone').textContent, /<img src=x onerror=1>/);
  assert.equal(page.doc.querySelector('img'), null);
  assert.equal(page.key('unload').disabled, false);
  assert.equal(page.q('#rp-model-search').closest('[hidden]') !== null, true, 'three models need no search');
  await page.tick();
  assert.equal(page.sent('models.status').length, 1, 'nothing is going on');
});

test('models: nothing loaded greys Unload, and an ended job says why in one line', async (t) => {
  const words = {
    busy: 'Jenny is busy with a reply. Try again when it ends.',
    needs_key: 'That model needs a key, which you add on your PC.',
    failed: 'It did not work. Your PC may know more.',
  };
  const page = await models(t, { current: '', job: { action: 'load', model: 'qwen', state: 'failed', reason: 'busy' } });
  assert.match(page.doc.body.textContent, /No model is loaded/);
  assert.equal(page.key('unload').disabled, true);
  for (const [reason, text] of Object.entries(words)) {
    page.pc.data = { ...page.pc.data, job: { action: 'load', model: 'qwen', state: 'failed', reason }, default_model: reason };
    page.key('restart').click();
    page.key('restart-go').click();
    await settle();
    assert.ok(page.doc.body.textContent.includes(text), reason);
  }
});

test('models: a running job has Jenny beside it, greys what would be refused and is read every 3 seconds', async (t) => {
  const page = await models(t, { job: { action: 'load', model: 'gemma', state: 'running', reason: '' } });
  assert.match(page.q('[data-role="job"]').textContent, /Loading Gemma 4…/);
  assert.ok(page.q('[data-role="job"] .rp-sprite'));
  assert.equal(page.key('unload').disabled, true);
  assert.equal(page.key('restart').disabled, true);
  await page.tap('model:qwen');
  assert.equal(page.key('model-load').disabled, true);
  for (const [action, text] of [['unload', 'Unloading…'], ['restart', 'Restarting…']]) {
    page.pc.data = { ...page.pc.data, job: { action, model: '', state: 'running', reason: '' } };
    await page.tick();
    assert.equal(page.q('[data-role="job"]').textContent, text);
  }
  page.pc.data = { ...page.pc.data, job: { action: '', model: '', state: 'done', reason: '' } };
  const row = page.key('model-load');
  await page.tick();
  assert.equal(page.key('model-load'), row, 'the open sheet is changed, not rebuilt');
  assert.equal(row.disabled, false);
  const read = page.sent('models.status').length;
  await page.tick();
  assert.equal(page.sent('models.status').length, read);
});

test('a page nobody sees asks nothing, a silent PC is asked less often, and its line goes when it answers', async (t) => {
  let answer = () => ({ ...MODELS, job: { action: 'load', model: 'gemma', state: 'running', reason: '' } });
  const page = await models(t, {}, { 'models.status': () => answer() });
  const reads = () => page.sent('models.status').length;
  const look = async (state) => {
    Object.defineProperty(page.doc, 'visibilityState', { configurable: true, value: state });
    page.doc.dispatchEvent(new page.doc.defaultView.Event('visibilitychange'));
    await settle();
  };
  await look('hidden');
  await page.tick();
  const unseen = reads();
  for (let i = 0; i < 5; i += 1) await page.tick();
  assert.equal(reads(), unseen);
  await look('visible');
  assert.equal(reads(), unseen + 1, 'read at once');
  const good = answer;
  answer = refuse('not_reachable', 'backend');
  await page.tick();
  const line = () => page.q('[role="status"]').textContent;
  assert.notEqual(line(), '');
  const failed = reads();
  await page.tick();
  assert.equal(reads(), failed, 'the next try waits longer');
  answer = good;
  await page.tick();
  assert.equal(reads(), failed + 1);
  assert.equal(line(), '');
});

test('models: a model sheet loads or sets the default, once, and stays open on a refusal', async (t) => {
  const load = held();
  let preferred = refuse('invalid_request', 'not_a_local_model');
  const page = await models(t, {}, { 'models.load': () => load.answer(), 'models.set_default': () => preferred() });
  await page.tap('model:gemma');
  assert.match(page.top().textContent, /Gemma 4/);
  assert.equal(page.key('model-default').disabled, true);
  assert.match(page.key('model-default').textContent, /Already the default\./);
  await page.tap('model-load');
  await page.tap('model-load');
  assert.deepEqual(page.sent('models.load'), [{ model: 'gemma' }]);
  load.resolve({ job: {} });
  await settle();
  assert.equal(page.sheets().length, 0);

  await page.tap('model:qwen');
  await page.tap('model-default');
  assert.deepEqual(page.sent('models.set_default'), [{ model: 'qwen' }]);
  assert.match(page.top().textContent, /Only a model on your PC can be the default\./);
  preferred = refuse('session_busy', 'engine_busy');
  await page.tap('model-default');
  assert.match(page.top().textContent, /Jenny's engine is busy\. Try again in a moment\./);
  preferred = () => ({ default_model: 'qwen' });
  await page.tap('model-default');
  assert.equal(page.sheets().length, 0);

  await page.tap('model:gone');
  assert.equal(page.key('model-load').disabled, true);
  assert.equal(page.key('model-default').disabled, true);
  assert.match(page.top().textContent, /Not available right now\./);
});

test('models: Unload is sent once, and Restart asks first', async (t) => {
  const unload = held();
  const page = await models(t, {}, { 'models.unload': () => unload.answer(), 'models.restart_engine': () => ({ job: {} }) });
  await page.tap('unload');
  await page.tap('unload');
  assert.deepEqual(page.sent('models.unload'), [{}]);
  unload.reject(Object.assign(new Error('session_busy'), { reason: 'session_busy', detail: 'engine_busy' }));
  await settle();
  assert.match(page.doc.body.textContent, /Jenny's engine is busy/);
  await page.tap('restart');
  assert.match(page.top().textContent, /Restart the engine\?.*A reply that is running stops\./);
  await page.tap('restart-cancel');
  assert.equal(page.sheets().length, 0);
  assert.deepEqual(page.sent('models.restart_engine'), []);
  await page.tap('restart');
  await page.tap('restart-go');
  assert.deepEqual(page.sent('models.restart_engine'), [{}]);
  assert.equal(page.sheets().length, 0);
});

test('models: more than twelve get a search that keeps its text and focus over a new read', async (t) => {
  const many = Array.from({ length: 13 }, (_, at) => ({ id: `m${at}`, label: `Model ${at}`, available: true }));
  const page = await models(t, { models: many, job: { action: 'load', model: 'm1', state: 'running', reason: '' } });
  const search = page.q('#rp-model-search');
  assert.equal(search.closest('[hidden]'), null);
  search.focus();
  await page.type('#rp-model-search', 'model 1');
  assert.deepEqual(page.all('[data-key^="model:"]').map((row) => row.getAttribute('data-key')), ['model:m1', 'model:m10', 'model:m11', 'model:m12']);
  page.pc.data = { ...page.pc.data, default_model: 'm10' };
  await page.tick();
  assert.equal(page.q('#rp-model-search'), search);
  assert.equal(search.value, 'model 1');
  assert.equal(page.doc.activeElement, search);
  assert.match(page.key('model:m10').textContent, /Default for new chats/);
  await page.type('#rp-model-search', 'zzz');
  assert.match(page.doc.body.textContent, /No model matches\./);
});

test('models: downloads say how far they are, can be cancelled, and are read until they end', async (t) => {
  const hf = { repo: 'owner/<b>repo</b>', version_id: 'q4', state: 'running', reason: '', percent: 46, received_bytes: 4.2 * 1024 ** 3, total_bytes: 9.1 * 1024 ** 3 };
  const page = await models(t, {
    hf_download: hf, pulls: [{ model: 'qwen3:8b', state: 'verifying', percent: 12, reason: '' }, { model: 'old:1b', state: 'completed', percent: 100, reason: '' }],
  }, { 'models.hf_cancel': () => ({ cancelled: true }), 'models.download_cancel': refuse('invalid_request', 'not_running') });
  assert.match(page.q('[data-download="hf"]').textContent, /owner\/<b>repo<\/b>46% · 4\.2 of 9\.1 GB/);
  assert.match(page.q('[data-download="pull:qwen3:8b"]').textContent, /12%/);
  assert.match(page.q('[data-download="pull:old:1b"]').textContent, /Done/);
  assert.equal(page.key('cancel:pull:old:1b'), null);
  await page.tap('cancel:hf');
  assert.deepEqual(page.sent('models.hf_cancel'), [{}]);
  await page.tap('cancel:pull:qwen3:8b');
  assert.deepEqual(page.sent('models.download_cancel'), [{ model: 'qwen3:8b' }]);
  assert.match(page.doc.body.textContent, /It had already finished\./);
  page.pc.data = { ...page.pc.data, pulls: [], hf_download: { ...hf, state: 'failed', reason: 'no_space' } };
  await page.tick();
  assert.match(page.q('[data-download="hf"]').textContent, /There is not enough space on your PC\./);
  assert.equal(page.key('cancel:hf'), null);
  const read = page.sent('models.status').length;
  await page.tick();
  assert.equal(page.sent('models.status').length, read);
});

test('Get a model: an Ollama name, kept in the open sheet on a refusal', async (t) => {
  let answer = refuse('invalid_request', 'local_only');
  const page = await models(t, {}, { 'models.download': () => answer() });
  await page.tap('get-model');
  assert.match(page.top().textContent, /Get a model.*From Ollama.*From Hugging Face/);
  assert.equal(page.key('ollama-download').disabled, true);
  await page.type('#rp-ollama-name', ' qwen3:8b ');
  await page.tap('ollama-download');
  assert.deepEqual(page.sent('models.download'), [{ model: 'qwen3:8b' }]);
  assert.match(page.top().textContent, /Force local is on, so nothing can be downloaded\./);
  assert.equal(page.q('#rp-ollama-name').value, ' qwen3:8b ');
  answer = () => ({ started: true });
  await page.tap('ollama-download');
  assert.equal(page.sheets().length, 0);
});

test('Get a model: Hugging Face versions say whether they fit, and tapping one starts it', async (t) => {
  let found = refuse('not_reachable', 'download');
  const start = held();
  const page = await models(t, {}, { 'models.hf_versions': () => found(), 'models.hf_download': () => start.answer() });
  await page.tap('get-model');
  await page.type('#rp-hf-repo', 'https://huggingface.co/owner/name');
  await page.tap('hf-find');
  assert.match(page.top().textContent, /The site did not answer\./);
  found = () => ({
    repo: 'owner/name',
    versions: [
      { version_id: 'Q4', bytes: 4.9 * 1024 ** 3, fits: true },
      { version_id: 'Q8', bytes: 9 * 1024 ** 3, fits: false },
      { version_id: '<i>F16</i>', bytes: 20 * 1024 ** 3, fits: null },
    ],
  });
  await page.tap('hf-find');
  assert.deepEqual(page.sent('models.hf_versions').at(-1), { repo: 'https://huggingface.co/owner/name' });
  assert.deepEqual(page.all('[data-key^="version:"]').map((row) => row.textContent), [
    'Q44.9 GB · Fits your card', 'Q89.0 GB · Larger than your card', '<i>F16</i>20.0 GB',
  ]);
  await page.tap('version:Q4');
  await page.tap('version:Q4');
  assert.deepEqual(page.sent('models.hf_download'), [{ repo: 'owner/name', version_id: 'Q4' }]);
  start.resolve({ started: true });
  await settle();
  assert.equal(page.sheets().length, 0);
});

test('Get a model: Hugging Face is greyed with a reason when the PC cannot', async (t) => {
  const page = await models(t, { can_download_hf: false });
  await page.tap('get-model');
  await page.type('#rp-ollama-name', 'qwen3:8b');
  assert.equal(page.key('hf-find').disabled, true);
  assert.equal(page.q('#rp-hf-repo').disabled, true);
  assert.match(page.top().textContent, /Your PC cannot download from Hugging Face right now\./);
});

test('models: a first read that fails offers Try again, and the page is drawn once it answers', async (t) => {
  let answer = refuse('network');
  const page = rig(t, createModelsView, { 'models.status': () => answer() });
  await settle();
  assert.match(page.doc.body.textContent, /Could not reach your PC\./);
  assert.equal(page.key('get-model'), null);
  answer = () => MODELS;
  page.q('[data-action="retry-run"]').click();
  await settle();
  assert.ok(page.key('get-model'));
  assert.ok(page.key('model:qwen'));
});

const BUILTIN = { name: 'jenny', transport: 'stdio', state: 'running', on: true, approved: true, builtin: true, tools: 3, target: '', needs_key: false, has_key: false, test: null };
const PROGRAM = { name: 'files', transport: 'stdio', state: 'configured', on: false, approved: false, builtin: false, tools: 0, target: 'npx', needs_key: false, has_key: false, test: null };
const WEB = { name: '<b>web</b>', transport: 'sse', state: 'failed', on: true, approved: true, builtin: false, tools: 1, target: 'https://example.test/sse', needs_key: true, has_key: false, test: null };
const DIGEST = 'a'.repeat(64);
const TOOLS_DIGEST = 'b'.repeat(64);

async function connections(t, rows = [BUILTIN, PROGRAM, WEB], handlers = {}, extra = {}) {
  const pc = { data: { read_only: false, connections: rows, ...extra } };
  const page = rig(t, createConnectionsView, { 'connections.list': () => pc.data, ...handlers });
  await settle();
  const change = (name, patch) => {
    pc.data = { ...pc.data, connections: pc.data.connections.map((row) => (row.name === name ? { ...row, ...patch } : row)) };
  };
  const use = () => page.top().querySelector('[role="switch"]');
  return { ...page, pc, change, use };
}

test('connections: a card of them with their state, the built-in one with nothing to open', async (t) => {
  const off = { ...PROGRAM, name: 'off', approved: true };
  const page = await connections(t, [BUILTIN, PROGRAM, WEB, off]);
  const values = page.all('.rp-card .rp-set__v').map((node) => node.textContent);
  assert.deepEqual(values, ['On', 'Not approved yet', 'Not working', 'Off', '']);
  assert.equal(page.key('conn:jenny'), null);
  assert.match(page.doc.body.textContent, /<b>web<\/b>/);
  assert.equal(page.doc.querySelector('b'), null);
  await page.tap('conn:<b>web</b>');
  assert.match(page.top().textContent, /Connects to https:\/\/example\.test\/sse/);
  assert.match(page.top().textContent, /It needs a key\. Finish on your PC, under Settings, Connections\./);
  assert.equal(page.key('conn-test').disabled, true);
});

test('connections: a program shows its whole command first, then the tools, approve and the switch', async (t) => {
  const command = [`npx -y "@scope/server" --root "C:\\\\a folder" ${'x'.repeat(600)} <script>1</script>`, 'ready --now'];
  const enable = held();
  let pc;
  const page = await connections(t, undefined, {
    'connections.test': (params) => {
      if (params.digest !== DIGEST) return { state: 'confirm', digest: DIGEST, command, variables: ['API_URL', 'HOME'] };
      pc.change('files', { test: { state: 'running', reason: '', tools: [], tools_digest: '' } });
      return { state: 'running' };
    },
    'connections.approve': () => { pc.change('files', { approved: true, test: null }); return { saved: true, applied: true }; },
    'connections.set_enabled': () => enable.answer(),
  });
  pc = page;
  await page.tap('conn:files');
  assert.match(page.top().textContent, /Runs a program on your PC/);
  assert.equal(page.use().disabled, true);
  assert.match(page.top().textContent, /Test and approve it first\./);
  await page.tap('conn-test');
  assert.deepEqual(page.sent('connections.test'), [{ name: 'files' }]);
  assert.equal(page.sheets().length, 2);
  assert.match(page.top().textContent, /Run this on your PC\?/);
  assert.deepEqual([...page.top().querySelectorAll('.rp-code .rp-line')].map((line) => line.textContent), command);
  assert.match(page.top().textContent, /Uses API_URL, HOME.*It runs with your permissions on your PC\./);
  assert.equal(page.doc.querySelector('script'), null);
  await page.tap('run-cancel');
  assert.equal(page.sheets().length, 1);
  await page.tap('conn-test');
  await page.tap('run-command');
  assert.deepEqual(page.sent('connections.test').at(-1), { name: 'files', digest: DIGEST });
  assert.equal(page.sheets().length, 1);
  assert.equal(page.key('conn-test').disabled, true);
  assert.match(page.key('conn-test').textContent, /Testing…/);

  const sheet = page.top();
  page.change('files', { test: { state: 'done', reason: '', tools: ['read_file', '<em>x</em>'], tools_digest: TOOLS_DIGEST } });
  await page.tick();
  assert.equal(page.top(), sheet);
  assert.deepEqual([...sheet.querySelectorAll('li')].map((item) => item.textContent), ['read_file', '<em>x</em>']);
  assert.match(page.key('conn-approve').textContent, /Approve these 2 tools/);
  await page.tap('conn-approve');
  assert.deepEqual(page.sent('connections.approve'), [{ name: 'files', tools_digest: TOOLS_DIGEST }]);
  assert.equal(page.key('conn-approve'), null);
  assert.equal(page.use().disabled, false);

  page.use().click();
  page.use().click();
  await settle();
  assert.deepEqual(page.sent('connections.set_enabled'), [{ name: 'files', on: true }]);
  assert.equal(page.use().getAttribute('aria-checked'), 'false', 'it has not moved before the PC answers');
  page.change('files', { on: true });
  enable.resolve({ saved: true, applied: false });
  await settle();
  assert.equal(page.use().getAttribute('aria-checked'), 'true');
  assert.match(page.top().textContent, /Saved\. It takes effect when Jenny restarts\./);
});

test('connections: a failed test says why, a refusal stays in the sheet, and Remove asks once', async (t) => {
  let removed = refuse('not_reachable', 'backend');
  const failed = { ...PROGRAM, test: { state: 'failed', reason: 'sidecar_unavailable', tools: [], tools_digest: '' } };
  const page = await connections(t, [failed], { 'connections.remove': () => removed() });
  await page.tap('conn:files');
  assert.match(page.top().textContent, /Jenny's engine is not running\./);
  await page.tap('conn-remove');
  assert.match(page.top().textContent, /Remove files\?/);
  await page.tap('remove-keep');
  assert.deepEqual(page.sent('connections.remove'), []);
  await page.tap('conn-remove');
  await page.tap('remove-go');
  assert.match(page.top().textContent, /Your PC could not do that/);
  assert.equal(page.sheets().length, 2);
  removed = () => { page.pc.data = { ...page.pc.data, connections: [] }; return { saved: true, applied: true }; };
  await page.tap('remove-go');
  assert.deepEqual(page.sent('connections.remove').at(-1), { name: 'files' });
  assert.equal(page.sheets().length, 0);
});

test('connections: a web address or a program is added, then its own sheet opens', async (t) => {
  let answer = refuse('invalid_request', 'duplicate_server_identity');
  const page = await connections(t, [BUILTIN], {
    'connections.add': (params) => {
      const result = answer();
      page.pc.data = { ...page.pc.data, connections: [BUILTIN, { ...PROGRAM, name: params.name, transport: params.transport, target: params.url || params.command }] };
      return result;
    },
  });
  await page.tap('add-connection');
  assert.match(page.top().textContent, /Never type a key here\. Keys are added on your PC\./);
  assert.equal(page.key('add-save').disabled, true);
  await page.type('#rp-conn-name', ' search ');
  await page.type('#rp-conn-url', 'https://example.test/sse');
  page.top().querySelector('[role="switch"]').click();
  await page.tap('add-save');
  assert.deepEqual(page.sent('connections.add'), [{ name: 'search', transport: 'sse', url: 'https://example.test/sse', needs_key: true }]);
  assert.match(page.top().textContent, /There is already one with that name\./);
  assert.equal(page.q('#rp-conn-name').value, ' search ');
  for (const [detail, words] of [
    ['plaintext_secret', 'That looks like a key. Add keys on your PC.'],
    ['invalid_name', 'Your PC did not accept that. Check what you typed.'],
    ['', 'Your PC did not accept that. Check what you typed.'],
  ]) {
    answer = refuse('invalid_request', detail);
    await page.tap('add-save');
    assert.ok(page.top().textContent.includes(words), detail);
  }
  answer = () => ({ saved: true, applied: true });
  await page.tap('add-save');
  assert.equal(page.sheets().length, 1);
  assert.match(page.top().textContent, /search.*Connects to https:\/\/example\.test\/sse/);
  page.top().querySelector('[data-action="sheet-close"]').click();

  await page.tap('add-connection');
  await page.tap('add-program');
  await page.type('#rp-conn-name', 'tools');
  await page.type('#rp-conn-command', 'npx');
  await page.type('#rp-conn-args', '-y\n  @scope/server  \n\n--root=C:\\a folder\n');
  await page.tap('add-save');
  assert.deepEqual(page.sent('connections.add').at(-1), { name: 'tools', transport: 'stdio', command: 'npx', args: ['-y', '@scope/server', '--root=C:\\a folder'] });
  assert.match(page.top().textContent, /Runs a program on your PC/);
});

test('connections: a configuration the PC cannot write greys every change', async (t) => {
  const page = await connections(t, [{ ...PROGRAM, approved: true }], {}, { read_only: true });
  assert.equal(page.key('add-connection').disabled, true);
  await page.tap('conn:files');
  assert.equal(page.use().disabled, true);
  assert.equal(page.key('conn-remove').disabled, true);
  assert.match(page.top().textContent, /Connections can only be changed on your PC right now\./);
});
