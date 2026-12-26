// new-test-file: a new surface (the first-run sheet's server row, row 191 C7); no existing test file covers it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createRoute } = require('../renderer/features/setup-scenes/first-run-route-server');

const URL_ID = 'firstRunServerUrl';
const TYPE_ID = 'firstRunServerType';

const SENTENCES = {
  notReached: (address) => `Jenny could not reach ${address}. Check the address and that the server is running, then try again.`,
  publicAddress: 'Use an address on this computer or your home network.',
  loading: 'The server is still loading its model. Wait for it to finish, then check again.',
  timeout: (address) => `${address} took too long to answer. Check that the server is running, then try again.`,
  noModels: 'Jenny reached the server, but it has no models yet. Add a model on the server, then check again.',
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeHarness({
  validate = async () => ({ ok: false, code: 'request_failed', message: 'raw boom text', models: [] }),
  save = async () => ({ result: { ok: true }, snapshot: { marker: 'snap' } }),
  persist = async () => ({ ok: true }),
  state = {},
  shellState = {},
} = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const calls = { validate: [], save: [], persist: [], snapshots: [], changes: 0, order: [] };
  const route = createRoute({
    state,
    shellState,
    documentRef: dom.window.document,
    windowRef: dom.window,
    setupService: {
      validateEndpoint: async (payload) => { calls.validate.push(payload); return validate(payload); },
      saveEndpoint: async (payload) => { calls.save.push(payload); calls.order.push('save'); return save(payload); },
    },
    persistPreferredModel: async (tag) => { calls.persist.push(tag); calls.order.push('persist'); return persist(tag); },
    applySnapshot: (snapshot) => calls.snapshots.push(snapshot),
    appendClientLog: () => {},
    onChange: () => { calls.changes += 1; },
    isLocalOnly: () => false,
    escapeHtml: require('../shared/string-utils').escapeHtml,
  });
  route.mount();
  const host = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(host);
  function render() {
    const v = route.view();
    host.innerHTML = v.detailHtml;
    return v;
  }
  function type(id, value) {
    const el = host.querySelector(`#${id}`);
    el.value = value;
    route.handleInput({ target: el, type: id === TYPE_ID ? 'change' : 'input' });
  }
  return { route, host, calls, render, type, dom };
}

function pageText(view) {
  return `${view.detailHtml} ${view.badgeHtml}`;
}

const RAW_CODES = [
  'request_failed', 'http_error', 'malformed_catalog', 'catalog_too_large', 'non_local_endpoint',
  'invalid_url', 'model_loading', 'request_timeout', 'empty_catalog', 'some_unknown_code',
  'bridge_unavailable',
];

test('first view: two fields, one primary Check connection, no badge, not ready', () => {
  const h = makeHarness();
  const view = h.render();
  assert.equal(h.route.id, 'server');
  assert.equal(h.route.title(), 'A server on your network');
  assert.equal(h.route.description(), 'Point Jenny at a model server on this computer or your home network.');
  assert.equal(view.badgeHtml, '');
  assert.equal(view.ready, false);
  assert.equal(view.reason, 'Check the connection to start.');
  assert.equal(h.route.presence(), 'absent');
  assert.ok(h.host.querySelector('.first-run-fields #' + URL_ID));
  assert.ok(h.host.querySelector('.first-run-fields #' + TYPE_ID));
  assert.equal(h.host.querySelector('#' + URL_ID).getAttribute('placeholder'), 'http://127.0.0.1:11434');
  assert.match(view.detailHtml, /An address on this computer or your home network\./);
  const primary = h.host.querySelectorAll('.first-run-actions .btn--primary');
  assert.equal(primary.length, 1);
  assert.equal(primary[0].getAttribute('data-action'), 'server.check');
  assert.equal(primary[0].textContent, 'Check connection');
  const options = Array.from(h.host.querySelectorAll('#' + TYPE_ID + ' option')).map((o) => [o.value, o.textContent]);
  assert.deepEqual(options, [['ollama', 'Ollama'], ['vllm', 'vLLM'], ['openai-compatible', 'OpenAI-compatible']]);
});

test('checking: spinner badge, fields and button disabled with the tooltip', async () => {
  const gate = deferred();
  const h = makeHarness({ validate: () => gate.promise });
  h.render();
  h.type(URL_ID, 'http://192.168.1.20:11434');
  const pending = h.route.handleAction('server.check', null, {});
  assert.equal(h.route.presence(), 'absent');
  const view = h.render();
  assert.match(view.badgeHtml, /inv-spinner/);
  assert.match(view.badgeHtml, /Checking…/);
  assert.equal(view.reason, 'Checking the server.');
  assert.equal(view.ready, false);
  assert.equal(h.host.querySelector('#' + URL_ID).disabled, true);
  assert.equal(h.host.querySelector('#' + TYPE_ID).disabled, true);
  const button = h.host.querySelector('[data-action="server.check"]');
  assert.equal(button.disabled, true);
  assert.equal(button.getAttribute('title'), 'Checking the server.');
  assert.deepEqual(h.calls.validate, [{ engineType: 'ollama', apiUrl: 'http://192.168.1.20:11434' }]);
  gate.resolve({ ok: false, code: 'request_failed', message: 'x', models: [] });
  await pending;
});

test('connected with three models: first preselected, picking another changes startTarget', async () => {
  const h = makeHarness({
    validate: async () => ({
      ok: true,
      code: 'ok',
      models: [
        { id: 'qwen3:14b', sizeBytes: 9.3 * 1024 * 1024 * 1024 },
        { id: 'gemma3:12b', sizeBytes: 8.1 * 1024 * 1024 * 1024 },
        { id: 'custom-no-size', sizeBytes: null },
      ],
    }),
  });
  h.render();
  h.type(URL_ID, 'http://192.168.1.20:11434');
  await h.route.handleAction('server.check', null, {});
  const view = h.render();
  assert.match(view.badgeHtml, /Connected/);
  assert.equal(view.glyph, 'success');
  assert.equal(view.ready, true);
  assert.equal(h.route.presence(), 'ready');
  assert.equal(view.startTarget, 'qwen3:14b on 192.168.1.20');
  assert.ok(view.detailHtml.includes('Connected to 192.168.1.20. Pick the model to start with:'));
  const radios = Array.from(h.host.querySelectorAll('.first-run-model input[type="radio"]'));
  assert.deepEqual(radios.map((r) => r.value), ['qwen3:14b', 'gemma3:12b', 'custom-no-size']);
  assert.deepEqual(radios.map((r) => r.checked), [true, false, false]);
  const metas = Array.from(h.host.querySelectorAll('.first-run-model')).map((l) => {
    const meta = l.querySelector('.first-run-model-meta');
    return meta ? meta.textContent : null;
  });
  assert.deepEqual(metas, ['9.3 GB', '8.1 GB', null]);
  assert.equal(h.host.querySelector('[data-action="server.change"]').textContent, 'Change address');
  assert.equal(h.host.querySelector('#' + URL_ID), null);

  const before = h.calls.changes;
  h.route.handleInput({ target: radios[1], type: 'change' });
  assert.ok(h.calls.changes > before, 'a pick asks the sheet to re-render');
  const after = h.render();
  assert.equal(after.startTarget, 'gemma3:12b on 192.168.1.20');
  assert.equal(h.host.querySelector('.first-run-model input:checked').value, 'gemma3:12b');
});

test('change address returns to the fields with the typed values kept', async () => {
  const h = makeHarness({ validate: async () => ({ ok: true, models: [{ id: 'm1', sizeBytes: null }] }) });
  h.render();
  h.type(TYPE_ID, 'vllm');
  h.type(URL_ID, 'http://10.0.0.5:8000/v1');
  await h.route.handleAction('server.check', null, {});
  assert.equal(h.route.handleAction('server.change', null, {}), true);
  const view = h.render();
  assert.equal(view.ready, false);
  assert.equal(h.host.querySelector('#' + URL_ID).value, 'http://10.0.0.5:8000/v1');
  assert.equal(h.host.querySelector('#' + TYPE_ID).value, 'vllm');
});

test('a success with no models array is treated as No models', async () => {
  const h = makeHarness({ validate: async () => ({ ok: true, code: 'ok' }) });
  h.render();
  await h.route.handleAction('server.check', null, {});
  const view = h.render();
  assert.equal(view.ready, false);
  assert.equal(view.reason, 'The server needs a model before Jenny can start.');
  assert.match(view.badgeHtml, /No models/);
  assert.match(view.badgeHtml, /inv-badge--warning/);
  assert.ok(view.detailHtml.includes(SENTENCES.noModels));
});

test('every failure code maps to its plain sentence, badge and a primary Check again', async () => {
  const address = 'http://192.168.1.20:11434';
  const cases = [
    { code: 'request_failed', sentence: SENTENCES.notReached(address), badge: 'Not reached', tone: 'danger' },
    { code: 'http_error', sentence: SENTENCES.notReached(address), badge: 'Not reached', tone: 'danger' },
    { code: 'malformed_catalog', sentence: SENTENCES.notReached(address), badge: 'Not reached', tone: 'danger' },
    { code: 'catalog_too_large', sentence: SENTENCES.notReached(address), badge: 'Not reached', tone: 'danger' },
    { code: 'non_local_endpoint', sentence: SENTENCES.publicAddress, badge: 'Not reached', tone: 'danger' },
    { code: 'ollama_address', sentence: 'Jenny can use Ollama only at http://127.0.0.1:11434.', badge: 'Not reached', tone: 'danger' },
    { code: 'this_computer_only', sentence: 'This server type works only on this computer.', badge: 'Not reached', tone: 'danger' },
    { code: 'invalid_url', sentence: SENTENCES.publicAddress, badge: 'Not reached', tone: 'danger' },
    { code: 'model_loading', sentence: SENTENCES.loading, badge: 'Not reached', tone: 'warning' },
    { code: 'request_timeout', sentence: SENTENCES.timeout(address), badge: 'Not reached', tone: 'danger' },
    { code: 'empty_catalog', sentence: SENTENCES.noModels, badge: 'No models', tone: 'warning' },
    { code: 'totally_unknown', sentence: SENTENCES.notReached(address), badge: 'Not reached', tone: 'danger' },
  ];
  for (const c of cases) {
    const h = makeHarness({ validate: async () => ({ ok: false, code: c.code, message: 'RAW ERROR TEXT', models: [] }) });
    h.render();
    h.type(URL_ID, address);
    await h.route.handleAction('server.check', null, {});
    const view = h.render();
    assert.ok(view.detailHtml.includes(c.sentence), `${c.code}: sentence`);
    assert.match(view.badgeHtml, new RegExp(c.badge), `${c.code}: badge text`);
    assert.match(view.badgeHtml, new RegExp(`inv-badge--${c.tone}`), `${c.code}: badge tone`);
    assert.equal(view.ready, false, `${c.code}: not ready`);
    const check = h.host.querySelector('[data-action="server.check"]');
    assert.equal(check.textContent, 'Check again', `${c.code}: button`);
    assert.ok(check.classList.contains('btn--primary'), `${c.code}: primary`);
    assert.equal(h.host.querySelectorAll('.btn--primary').length, 1, `${c.code}: one primary`);
    assert.equal(h.host.querySelector('#' + URL_ID).disabled, false, `${c.code}: fields stay editable`);
    assert.equal(h.host.querySelector('#' + URL_ID).value, address, `${c.code}: address kept`);
    if (c.code !== 'empty_catalog' && c.code !== 'model_loading' && c.code !== 'non_local_endpoint' && c.code !== 'invalid_url') {
      assert.equal(h.host.querySelector('.first-run-problem').getAttribute('role'), 'alert', `${c.code}: alert role`);
    }
  }
});

test('footer reasons follow the footer table for each failure', async () => {
  const reasons = {
    request_failed: 'Jenny could not reach the server.',
    empty_catalog: 'The server needs a model before Jenny can start.',
  };
  for (const [code, reason] of Object.entries(reasons)) {
    const h = makeHarness({ validate: async () => ({ ok: false, code, models: [] }) });
    h.render();
    await h.route.handleAction('server.check', null, {});
    assert.equal(h.route.view().reason, reason, code);
  }
});

test('no raw code and no raw error text reaches the page for any code', async () => {
  for (const code of RAW_CODES) {
    const h = makeHarness({
      validate: async () => ({ ok: false, code, message: 'ECONNREFUSED 10.0.0.9 secret-raw-text', errorCode: 'CMP-SETUP-0099', models: [] }),
    });
    h.render();
    await h.route.handleAction('server.check', null, {});
    const view = h.route.view();
    const text = pageText(view);
    for (const raw of RAW_CODES) assert.ok(!text.includes(raw), `${code}: leaked ${raw}`);
    assert.ok(!text.includes('secret-raw-text'), `${code}: leaked raw message`);
    assert.ok(!text.includes('ECONNREFUSED'), `${code}: leaked raw message`);
    assert.ok(!text.includes('CMP-SETUP'), `${code}: leaked error code`);
  }
});

test('a thrown check is shown as not reached, never the exception text', async () => {
  const h = makeHarness({ validate: async () => { throw new Error('socket exploded 0xDEAD'); } });
  h.render();
  await h.route.handleAction('server.check', null, {});
  const view = h.route.view();
  assert.match(view.badgeHtml, /Not reached/);
  assert.ok(!pageText(view).includes('0xDEAD'));
  assert.ok(view.detailHtml.includes('Jenny could not reach'));
});

test('a stale answer after the address changed is ignored', async () => {
  const gate = deferred();
  const h = makeHarness({ validate: () => gate.promise });
  h.render();
  h.type(URL_ID, 'http://192.168.1.20:11434');
  const pending = h.route.handleAction('server.check', null, {});
  h.route.handleInput({ target: Object.assign(h.dom.window.document.createElement('input'), { id: URL_ID, value: 'http://192.168.1.99:11434' }), type: 'input' });
  gate.resolve({ ok: true, models: [{ id: 'old-model', sizeBytes: 1 }] });
  await pending;
  const view = h.render();
  assert.equal(view.ready, false);
  assert.equal(view.badgeHtml, '');
  assert.ok(!view.detailHtml.includes('old-model'));
  assert.equal(h.host.querySelector('#' + URL_ID).value, 'http://192.168.1.99:11434');
});

test('an answer after dispose is ignored', async () => {
  const gate = deferred();
  const h = makeHarness({ validate: () => gate.promise });
  h.render();
  const pending = h.route.handleAction('server.check', null, {});
  const changesBefore = h.calls.changes;
  h.route.dispose();
  gate.resolve({ ok: true, models: [{ id: 'm', sizeBytes: 1 }] });
  await pending;
  assert.equal(h.calls.changes, changesBefore);
  assert.equal(h.route.view().ready, false);
});

test('a typed address survives a re-render, and typing does not ask for a re-render', () => {
  const h = makeHarness();
  h.render();
  const before = h.calls.changes;
  h.type(URL_ID, 'http://nas.local:8033/v1');
  h.type(TYPE_ID, 'openai-compatible');
  assert.equal(h.calls.changes, before, 'typing keeps the field focused');
  h.render();
  assert.equal(h.host.querySelector('#' + URL_ID).value, 'http://nas.local:8033/v1');
  assert.equal(h.host.querySelector('#' + TYPE_ID).value, 'openai-compatible');
});

test('the address is escaped in the failure sentence', async () => {
  const h = makeHarness({ validate: async () => ({ ok: false, code: 'request_failed' }) });
  h.render();
  h.type(URL_ID, 'http://x.local/<img src=x onerror=1>');
  await h.route.handleAction('server.check', null, {});
  const view = h.route.view();
  assert.ok(!view.detailHtml.includes('<img src=x'));
});

test('presence is ready at mount when a saved endpoint exists and its model is set', () => {
  const ready = makeHarness({
    state: { readiness: { endpoint: { ready: true, engineType: 'vllm' } } },
    shellState: { offline: { preferredLocalModel: 'qwen3:14b' } },
  });
  assert.equal(ready.route.presence(), 'ready');
  const view = ready.render();
  assert.equal(view.ready, true);
  assert.equal(view.glyph, 'success');
  assert.match(view.startTarget, /^qwen3:14b/);
  assert.equal(ready.host.querySelector('#' + TYPE_ID).value, 'vllm');
  assert.equal(ready.host.querySelector('#' + URL_ID).value, 'http://127.0.0.1:8000/v1');

  const noModel = makeHarness({ state: { readiness: { endpoint: { ready: true, engineType: 'ollama' } } } });
  assert.equal(noModel.route.presence(), 'absent');
});

test('commit saves the endpoint, then the picked model, and applies the snapshot', async () => {
  const h = makeHarness({
    validate: async () => ({ ok: true, models: [{ id: 'qwen3:14b', sizeBytes: 1 }, { id: 'gemma3:12b', sizeBytes: 2 }] }),
  });
  h.render();
  h.type(URL_ID, 'http://192.168.1.20:11434');
  await h.route.handleAction('server.check', null, {});
  h.render();
  h.route.handleInput({ target: h.host.querySelectorAll('.first-run-model input')[1], type: 'change' });
  await h.route.commit();
  assert.deepEqual(h.calls.save, [{ engineType: 'ollama', apiUrl: 'http://192.168.1.20:11434' }]);
  assert.deepEqual(h.calls.persist, ['gemma3:12b']);
  assert.deepEqual(h.calls.order, ['save', 'persist']);
  assert.deepEqual(h.calls.snapshots, [{ marker: 'snap' }]);
});

test('commit rejects when saveEndpoint is not ok and never persists a model', async () => {
  const h = makeHarness({
    validate: async () => ({ ok: true, models: [{ id: 'm1', sizeBytes: 1 }] }),
    save: async () => ({ result: { ok: false, code: 'persistence_failed' }, snapshot: null }),
  });
  h.render();
  await h.route.handleAction('server.check', null, {});
  await assert.rejects(() => h.route.commit());
  assert.deepEqual(h.calls.persist, []);
});

test('commit rejects when persisting the model throws', async () => {
  const h = makeHarness({
    validate: async () => ({ ok: true, models: [{ id: 'm1', sizeBytes: 1 }] }),
    persist: async () => { throw new Error('disk full'); },
  });
  h.render();
  await h.route.handleAction('server.check', null, {});
  await assert.rejects(() => h.route.commit(), /disk full/);
});

test('commit for an already-saved endpoint persists only the model', async () => {
  const h = makeHarness({
    state: { readiness: { endpoint: { ready: true, engineType: 'ollama' } } },
    shellState: { offline: { preferredLocalModel: 'qwen3:8b' } },
  });
  await h.route.commit();
  assert.deepEqual(h.calls.save, []);
  assert.deepEqual(h.calls.persist, ['qwen3:8b']);
});

test('unknown actions are not handled; mount and dispose are safe to repeat', () => {
  const h = makeHarness();
  assert.equal(h.route.handleAction('ollama.install', null, {}), false);
  h.route.dispose();
  h.route.dispose();
  assert.equal(h.route.presence(), 'absent');
});
