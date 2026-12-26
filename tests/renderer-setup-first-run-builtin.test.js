// new-test-file: a new surface (row 191 C6, the built-in engine row of the first-run sheet).
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createRoute } = require('../renderer/features/setup-scenes/first-run-route-builtin');

const GB = 1024 * 1024 * 1024;
const LOCAL_ONLY_LINE = 'Local only is on, so Jenny downloads nothing. Turn it off in Settings to download.';
const DISK_FILE = 'C:\\models\\Qwen3-8B-Q4_K_M.gguf';

function settle() {
  return new Promise((resolve) => setImmediate(() => setImmediate(() => setImmediate(resolve))));
}

function pick(overrides = {}) {
  return {
    id: 'qwen3-8b', label: 'Qwen3 8B', hfAddress: 'unsloth/Qwen3-8B-GGUF', versionId: 'Q4_K_M',
    downloadBytes: 5 * GB, fit: 'fits', vramBytes: 12 * GB, ...overrides,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createHarness(options = {}) {
  const calls = [];
  const order = [];
  const timers = [];
  let changes = 0;
  let status = options.status || { ok: true, state: 'idle' };
  const offer = options.offer === undefined ? { ok: true, available: true, pick: pick(), reason: '' } : options.offer;
  const llamaServer = {
    chooseGguf: async (payload) => { calls.push(['chooseGguf', payload]); return options.chosen === undefined ? { ok: true, picked: false, path: '' } : options.chosen; },
    planGgufImport: async (payload) => { calls.push(['planGgufImport', payload]); if (options.planGate) await options.planGate.promise; return options.plan === undefined ? { ok: true, file: 'Qwen3-8B-Q4_K_M.gguf', sizeBytes: 5 * GB, fit: { needMb: 6000 } } : options.plan; },
    listHfGgufRepo: async (payload) => {
      calls.push(['listHfGgufRepo', payload]);
      return options.listing || { ok: true, versions: [{ id: 'Q4_K_M', downloadBytes: 5 * GB }] };
    },
    startHfGgufDownload: async (payload) => {
      calls.push(['startHfGgufDownload', payload]);
      if (options.start) return options.start;
      status = { ok: true, state: 'running', repo: payload.repo, versionId: payload.versionId, receivedBytes: 0, totalBytes: 5 * GB };
      return { ok: true };
    },
    hfGgufDownloadStatus: async () => { calls.push(['hfGgufDownloadStatus']); return status; },
    cancelHfGgufDownload: async () => { calls.push(['cancelHfGgufDownload']); return { ok: true }; },
  };
  const engines = {
    updateSettings: async (patch) => {
      calls.push(['updateSettings', patch]);
      if (options.updateSettings) return options.updateSettings(patch);
      const perModel = patch.managed.perModel;
      return { localEngines: { openaiCompatible: { managed: { perModel } } } };
    },
  };
  const windowRef = {
    jennyShell: {
      llamaServer,
      engines,
      models: { list: async () => (typeof options.modelList === 'function' ? options.modelList() : options.modelList || { data: [{ id: 'llama3.2:3b', engine_type: 'ollama', available: true }] }) },
    },
    setInterval: (fn) => { timers.push({ fn, active: true }); return timers.length; },
    clearInterval: (id) => { if (timers[id - 1]) timers[id - 1].active = false; },
  };
  const deps = {
    windowRef,
    state: {},
    shellState: options.shellState || {},
    setupService: {
      getBuiltinOffer: async () => {
        calls.push(['getBuiltinOffer']);
        if (options.offerGate) await options.offerGate.promise;
        if (offer instanceof Error) throw offer;
        return offer;
      },
    },
    persistPreferredModel: async (tag) => {
      order.push(['persist', tag]);
      if (options.persistError) throw options.persistError;
      return { ok: true };
    },
    markStep: async (name, stepStatus) => { order.push(['markStep', name, stepStatus]); },
    appendClientLog: () => {},
    onChange: () => { changes += 1; },
    isLocalOnly: () => options.localOnly === true,
    escapeHtml: (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
  };
  const route = createRoute(deps);
  return {
    route,
    calls,
    order,
    timers,
    changes: () => changes,
    setStatus(next) { status = next; },
    async tick() {
      timers.filter((timer) => timer.active).forEach((timer) => timer.fn());
      await settle();
    },
    async mount() { route.mount(); await settle(); },
    called(name) { return calls.filter((call) => call[0] === name); },
  };
}

function parse(html) {
  const { document } = new JSDOM(`<!doctype html><body><div id="root">${html}</div></body>`).window;
  return document.getElementById('root');
}

function detailOf(harness) { return parse(harness.route.view().detailHtml); }
function badgeText(harness) { return parse(harness.route.view().badgeHtml).textContent.replace(/\s+/g, ' ').trim(); }
function textOf(harness) { return detailOf(harness).textContent.replace(/\s+/g, ' ').trim(); }
function buttons(harness) {
  return Array.from(detailOf(harness).querySelectorAll('button')).map((button) => ({
    action: button.getAttribute('data-action'),
    label: button.textContent.trim(),
    primary: button.classList.contains('btn--primary'),
    disabled: button.disabled,
    title: button.getAttribute('title') || '',
  }));
}
function button(harness, action) { return buttons(harness).find((entry) => entry.action === action); }

test('the route identifies itself with its two strings', () => {
  const harness = createHarness();
  assert.equal(harness.route.id, 'builtin');
  assert.equal(harness.route.title(), 'Jenny\'s built-in engine');
  assert.equal(harness.route.description(), 'Jenny runs one model file herself. Nothing else to install.');
});

test('the row is unknown, with a checking badge, until the offer answers', async () => {
  const gate = deferred();
  const harness = createHarness({ offerGate: gate });
  await harness.mount();
  assert.equal(harness.route.presence(), 'unknown');
  assert.match(badgeText(harness), /Checking…/);
  assert.ok(parse(harness.route.view().badgeHtml).querySelector('.inv-spinner'));
  assert.equal(harness.route.view().ready, false);
  gate.resolve({ ok: true, available: true, pick: pick(), reason: '' });
  await settle();
  assert.equal(harness.route.presence(), 'absent');
  assert.ok(harness.changes() > 0);
});

test('first view: one recommended download that fits, with the file button beside it', async () => {
  const harness = createHarness();
  await harness.mount();
  const view = harness.route.view();
  assert.equal(harness.route.presence(), 'absent');
  assert.equal(view.badgeHtml, '');
  assert.equal(view.ready, false);
  assert.equal(view.reason, 'Download the model or choose a file to start.');
  assert.equal(textOf(harness).startsWith('Recommended for this computer: Qwen3 8B, a 5 GB download that fits your 12 GB graphics card.'), true);
  assert.equal(detailOf(harness).querySelector('strong').textContent, 'Qwen3 8B');
  assert.deepEqual(buttons(harness).map((entry) => [entry.action, entry.label, entry.primary, entry.disabled]), [
    ['builtin.download', 'Download Qwen3 8B', true, false],
    ['builtin.chooseFile', 'Use a file I already have…', false, false],
    ['builtin.scanExternal', 'Scan LM Studio & Hugging Face', false, false],
  ]);
});

test('first view with an unknown or small graphics card uses the two softer sentences', async () => {
  const unknown = createHarness({ offer: { ok: true, available: true, pick: pick({ label: 'Llama 3.2 3B', downloadBytes: 2 * GB, fit: 'unknown_card', vramBytes: 0 }), reason: '' } });
  await unknown.mount();
  assert.match(textOf(unknown), /^Jenny could not read this computer's graphics card, so she suggests a small model that runs almost anywhere: Llama 3\.2 3B, a 2 GB download\./);
  const small = createHarness({ offer: { ok: true, available: true, pick: pick({ label: 'Llama 3.2 3B', downloadBytes: 2 * GB, fit: 'small_card', vramBytes: 4 * GB }), reason: '' } });
  await small.mount();
  assert.match(textOf(small), /^This computer's graphics card has 4 GB of memory, too little for the model Jenny usually suggests\. Llama 3\.2 3B \(a 2 GB download\) fits\. Its answers are simpler\./);
});

test('a build without the engine program is unavailable, with its reason and nothing to open', async () => {
  const harness = createHarness({ offer: { ok: true, available: false, pick: null, reason: 'no_binary' } });
  await harness.mount();
  const view = harness.route.view();
  assert.equal(harness.route.presence(), 'unavailable');
  assert.equal(view.unavailableReason, 'This build of Jenny has no built-in engine. Use Ollama or a server.');
  assert.equal(badgeText(harness), 'Not available');
  assert.equal(view.detailHtml, '');
  assert.equal(view.glyph, 'muted');
  assert.equal(view.ready, false);
});

test('an offer that fails offers only the file button, with no recommendation sentence', async () => {
  for (const offer of [{ ok: false, reason: 'failed' }, new Error('boom')]) {
    const harness = createHarness({ offer });
    await harness.mount();
    assert.equal(harness.route.presence(), 'absent');
    assert.doesNotMatch(textOf(harness), /Recommended|graphics card/);
    assert.deepEqual(buttons(harness).map((entry) => [entry.action, entry.label, entry.primary]), [
      ['builtin.chooseFile', 'Use a file I already have…', true],
      ['builtin.scanExternal', 'Scan LM Studio & Hugging Face', false],
    ]);
    assert.equal(harness.route.view().reason, 'Choose a model file to start.');
  }
});

test('Local only greys the download with its sentence and keeps the file button', async () => {
  const harness = createHarness({ localOnly: true });
  await harness.mount();
  assert.match(textOf(harness), new RegExp(LOCAL_ONLY_LINE.replace(/[.]/g, '\\.')));
  const download = button(harness, 'builtin.download');
  assert.equal(download.disabled, true);
  assert.equal(download.title, 'Local only is on, so Jenny downloads nothing.');
  assert.equal(button(harness, 'builtin.chooseFile').disabled, false);
  assert.equal(harness.route.view().reason, 'Choose a model file to start.');
  assert.equal(await harness.route.handleAction('builtin.download', null, {}), true);
  assert.equal(harness.called('startHfGgufDownload').length, 0);
});

test('Download lists the repo, starts the pinned version, and shows progress from the poll', async () => {
  const harness = createHarness();
  await harness.mount();
  assert.equal(harness.route.handleAction('builtin.download', null, {}), true);
  await settle();
  assert.deepEqual(harness.called('listHfGgufRepo')[0][1], { repo: 'unsloth/Qwen3-8B-GGUF' });
  assert.deepEqual(harness.called('startHfGgufDownload')[0][1], { repo: 'unsloth/Qwen3-8B-GGUF', versionId: 'Q4_K_M' });
  let view = harness.route.view();
  assert.equal(badgeText(harness), 'Downloading');
  assert.equal(view.ready, false);
  assert.equal(view.reason, 'Starts when the download finishes. It keeps going if you set up later.');
  assert.equal(view.glyph, 'pending');
  assert.deepEqual(buttons(harness).map((entry) => [entry.action, entry.label, entry.primary]), [['builtin.cancel', 'Cancel download', false]]);
  assert.ok(detailOf(harness).querySelector('.inv-progress[role="progressbar"]'));
  assert.equal(detailOf(harness).querySelector('.first-run-progress-text').textContent, 'Qwen3 8B · 0 KB of 5 GB');
  harness.setStatus({ ok: true, state: 'running', repo: 'unsloth/Qwen3-8B-GGUF', versionId: 'Q4_K_M', receivedBytes: 2 * GB, totalBytes: 5 * GB });
  await harness.tick();
  assert.equal(detailOf(harness).querySelector('.first-run-progress-text').textContent, 'Qwen3 8B · 2 GB of 5 GB');
  assert.equal(detailOf(harness).querySelector('.inv-progress').getAttribute('aria-valuenow'), '40');
});

test('a download that finishes in the sheet turns the row ready and commits the saved tag', async () => {
  const harness = createHarness();
  await harness.mount();
  harness.route.handleAction('builtin.download', null, {});
  await settle();
  harness.setStatus({ ok: true, state: 'done', repo: 'unsloth/Qwen3-8B-GGUF', versionId: 'Q4_K_M', modelTag: 'qwen3-8b-q4_k_m' });
  await harness.tick();
  const view = harness.route.view();
  assert.equal(harness.route.presence(), 'ready');
  assert.equal(view.ready, true);
  assert.equal(view.startTarget, 'qwen3-8b-q4_k_m');
  assert.equal(view.glyph, 'success');
  assert.equal(badgeText(harness), 'Ready');
  assert.equal(harness.timers.filter((timer) => timer.active).length, 0);
  await harness.route.commit();
  assert.deepEqual(harness.order, [['persist', 'qwen3-8b-q4_k_m'], ['markStep', 'localModel', 'done']]);
});

test('a failed download says so and Try again starts it once more', async () => {
  const harness = createHarness();
  await harness.mount();
  harness.route.handleAction('builtin.download', null, {});
  await settle();
  harness.setStatus({ ok: true, state: 'failed', repo: 'unsloth/Qwen3-8B-GGUF', versionId: 'Q4_K_M', reason: 'network' });
  await harness.tick();
  const view = harness.route.view();
  assert.equal(badgeText(harness), 'Download stopped');
  assert.equal(view.glyph, 'warning');
  assert.equal(view.reason, 'Try the download again, or pick another option.');
  const problem = detailOf(harness).querySelector('.first-run-problem');
  assert.equal(problem.getAttribute('role'), 'alert');
  assert.equal(problem.textContent, 'The download of Qwen3 8B stopped. Check your internet connection, then try again.');
  assert.deepEqual(buttons(harness).map((entry) => [entry.action, entry.label, entry.primary]), [
    ['builtin.download', 'Try again', true],
    ['builtin.chooseFile', 'Use a file I already have…', false],
  ]);
  harness.setStatus({ ok: true, state: 'idle' });
  harness.route.handleAction('builtin.download', null, {});
  await settle();
  assert.equal(harness.called('startHfGgufDownload').length, 2);
  assert.equal(badgeText(harness), 'Downloading');
});

test('a start the main process refuses for Local only greys the download', async () => {
  const harness = createHarness({ start: { ok: false, reason: 'local_only' } });
  await harness.mount();
  harness.route.handleAction('builtin.download', null, {});
  await settle();
  assert.equal(button(harness, 'builtin.download').disabled, true);
  assert.match(textOf(harness), /Local only is on, so Jenny downloads nothing\. Turn it off in Settings to download\./);
  assert.equal(button(harness, 'builtin.chooseFile').disabled, false);
});

test('a refused start or a missing version shows Download stopped', async () => {
  const refused = createHarness({ start: { ok: false, reason: 'no_space' } });
  await refused.mount();
  refused.route.handleAction('builtin.download', null, {});
  await settle();
  assert.equal(badgeText(refused), 'Download stopped');
  const missing = createHarness({ listing: { ok: true, versions: [{ id: 'Q8_0', downloadBytes: GB }] } });
  await missing.mount();
  missing.route.handleAction('builtin.download', null, {});
  await settle();
  assert.equal(badgeText(missing), 'Download stopped');
  assert.equal(missing.called('startHfGgufDownload').length, 0);
});

test('Cancel download asks main to cancel and returns to the first view', async () => {
  const harness = createHarness();
  await harness.mount();
  harness.route.handleAction('builtin.download', null, {});
  await settle();
  assert.equal(harness.route.handleAction('builtin.cancel', null, {}), true);
  await settle();
  assert.equal(harness.called('cancelHfGgufDownload').length, 1);
  harness.setStatus({ ok: true, state: 'cancelled', repo: 'unsloth/Qwen3-8B-GGUF', versionId: 'Q4_K_M' });
  await harness.tick();
  assert.equal(badgeText(harness), '');
  assert.equal(button(harness, 'builtin.download').label, 'Download Qwen3 8B');
});

test('a download already running at mount shows as Downloading', async () => {
  const harness = createHarness({
    status: { ok: true, state: 'running', repo: 'unsloth/Qwen3-8B-GGUF', versionId: 'Q4_K_M', receivedBytes: GB, totalBytes: 5 * GB },
  });
  await harness.mount();
  assert.equal(badgeText(harness), 'Downloading');
  assert.equal(detailOf(harness).querySelector('.first-run-progress-text').textContent, 'Qwen3 8B · 1 GB of 5 GB');
  assert.equal(harness.timers.filter((timer) => timer.active).length, 1);
  assert.equal(harness.called('startHfGgufDownload').length, 0);
});

test('dispose stops polling and never cancels the download', async () => {
  const harness = createHarness();
  await harness.mount();
  harness.route.handleAction('builtin.download', null, {});
  await settle();
  assert.equal(harness.timers.filter((timer) => timer.active).length, 1);
  harness.route.dispose();
  assert.equal(harness.timers.filter((timer) => timer.active).length, 0);
  await harness.tick();
  assert.equal(harness.called('cancelHfGgufDownload').length, 0);
});

test('a model file already in Jenny\'s engine makes the row ready at once', async () => {
  const harness = createHarness({
    modelList: { data: [{ id: 'llama3.2:3b', engine_type: 'ollama', available: true }, { id: 'my-model', engine_type: 'openai-compatible', managed: 'llama-server', available: true, size: 4 * GB }] },
  });
  await harness.mount();
  assert.equal(harness.route.presence(), 'ready');
  assert.equal(harness.route.view().ready, true);
  assert.equal(harness.route.view().startTarget, 'my-model');
  await harness.route.commit();
  assert.deepEqual(harness.order, [['persist', 'my-model'], ['markStep', 'localModel', 'done']]);
});

test('choosing a file ends Ready with its size and fit and the stays-where-it-is note', async () => {
  const harness = createHarness({ chosen: { ok: true, picked: true, path: DISK_FILE, dir: 'C:\\models' } });
  await harness.mount();
  harness.route.handleAction('builtin.chooseFile', null, {});
  await settle();
  const view = harness.route.view();
  assert.equal(harness.route.presence(), 'ready');
  assert.equal(view.ready, true);
  assert.equal(view.glyph, 'success');
  assert.equal(badgeText(harness), 'Ready');
  assert.equal(view.startTarget, 'qwen3-8b-q4_k_m');
  assert.equal(view.reason, '');
  const model = detailOf(harness).querySelector('.first-run-model');
  assert.equal(model.querySelector('.first-run-model-copy > span:first-child').textContent, 'Qwen3-8B-Q4_K_M.gguf');
  assert.equal(model.querySelector('.first-run-model-meta').textContent, '5 GB \u00b7 fits your 12 GB graphics card');
  assert.match(textOf(harness), /Jenny uses the file where it is\. If you move or delete the file, Jenny can't run it\./);
  assert.deepEqual(buttons(harness).map((entry) => [entry.action, entry.label, entry.primary]), [['builtin.chooseFile', 'Choose another file', false]]);
  assert.deepEqual(harness.called('planGgufImport')[0][1], { path: DISK_FILE });
  const saved = harness.called('updateSettings')[0][1].managed;
  assert.equal(saved.enabled, true);
  assert.deepEqual(saved.perModel['qwen3-8b-q4-k-m'], {
    engine: 'llama-server', tag: 'qwen3-8b-q4_k_m', modelPath: DISK_FILE, mtp: { mode: 'off' },
  });
  await harness.route.commit();
  assert.deepEqual(harness.order, [['persist', 'qwen3-8b-q4_k_m'], ['markStep', 'localModel', 'done']]);
});

test('while the file is being checked the row says so and offers no buttons', async () => {
  const planGate = deferred();
  const harness = createHarness({ chosen: { ok: true, picked: true, path: DISK_FILE, dir: 'C:\\models' }, planGate });
  await harness.mount();
  harness.route.handleAction('builtin.chooseFile', null, {});
  await settle();
  const view = harness.route.view();
  assert.equal(badgeText(harness), 'Checking\u2026');
  assert.ok(parse(view.badgeHtml).querySelector('.inv-spinner'));
  assert.equal(textOf(harness), 'Checking Qwen3-8B-Q4_K_M.gguf\u2026');
  assert.equal(buttons(harness).length, 0);
  assert.equal(view.ready, false);
  assert.equal(view.reason, 'Checking the file.');
  planGate.resolve();
  await settle();
  assert.equal(harness.route.view().ready, true);
});

test('a file the card cannot hold shows Will be slow and still lets the chat start', async () => {
  const harness = createHarness({
    chosen: { ok: true, picked: true, path: 'C:\\models\\Mistral-Large-Q5_K_M.gguf', dir: 'C:\\models' },
    plan: { ok: true, file: 'Mistral-Large-Q5_K_M.gguf', sizeBytes: 18.4 * GB, fit: { needMb: 20000 } },
  });
  await harness.mount();
  harness.route.handleAction('builtin.chooseFile', null, {});
  await settle();
  const view = harness.route.view();
  assert.equal(badgeText(harness), 'Will be slow');
  assert.equal(view.ready, true);
  assert.equal(harness.route.presence(), 'ready');
  assert.equal(view.startTarget, 'mistral-large-q5_k_m');
  assert.equal(textOf(harness).startsWith('Mistral-Large-Q5_K_M.gguf (18.4 GB) is too large for your graphics card. It will still run, but part of it sits in ordinary memory, so replies will be slow.'), true);
  assert.deepEqual(buttons(harness).map((entry) => [entry.action, entry.label]), [['builtin.chooseFile', 'Choose another file']]);
});

test('a file with no fit data shows its size alone', async () => {
  const harness = createHarness({
    chosen: { ok: true, picked: true, path: DISK_FILE, dir: 'C:\\models' },
    plan: { ok: true, file: 'Qwen3-8B-Q4_K_M.gguf', sizeBytes: 5 * GB },
  });
  await harness.mount();
  harness.route.handleAction('builtin.chooseFile', null, {});
  await settle();
  assert.equal(detailOf(harness).querySelector('.first-run-model-meta').textContent, '5 GB');
  assert.equal(harness.route.view().ready, true);
});

test('a vision projector is refused with the helper-file sentence', async () => {
  const harness = createHarness({ chosen: { ok: true, picked: true, path: 'C:\\models\\mmproj-Qwen3-8B.gguf', dir: 'C:\\models' } });
  await harness.mount();
  harness.route.handleAction('builtin.chooseFile', null, {});
  await settle();
  const view = harness.route.view();
  assert.equal(view.ready, false);
  assert.equal(view.glyph, 'warning');
  assert.equal(view.reason, 'Choose a model file to start.');
  assert.equal(badgeText(harness), 'Not a model');
  const problem = detailOf(harness).querySelector('.first-run-problem');
  assert.equal(problem.getAttribute('role'), 'alert');
  assert.equal(problem.textContent, 'Jenny cannot run mmproj-Qwen3-8B.gguf. It is a helper file that goes with a model, not the model itself. Choose the model\'s own .gguf file.');
  assert.deepEqual(buttons(harness).map((entry) => [entry.action, entry.label, entry.primary]), [['builtin.chooseFile', 'Choose another file', true]]);
  assert.equal(harness.called('updateSettings').length, 0);
});

test('any other refusal uses the generic not-a-model sentence', async () => {
  const notGguf = createHarness({ chosen: { ok: false, reason: 'not_gguf' } });
  await notGguf.mount();
  notGguf.route.handleAction('builtin.chooseFile', null, {});
  await settle();
  assert.equal(badgeText(notGguf), 'Not a model');
  assert.equal(detailOf(notGguf).querySelector('.first-run-problem').textContent, 'Jenny cannot run that file. It is not a model file she can read. Choose a .gguf model file.');
  const taken = createHarness({
    chosen: { ok: true, picked: true, path: 'C:\\models\\qwen3-8b.gguf', dir: 'C:\\models' },
    modelList: { data: [{ id: 'qwen3:8b', engine_type: 'ollama', available: true }] },
  });
  await taken.mount();
  taken.route.handleAction('builtin.chooseFile', null, {});
  await settle();
  assert.equal(detailOf(taken).querySelector('.first-run-problem').textContent, 'Jenny cannot run qwen3-8b.gguf. It is not a model file she can read. Choose a .gguf model file.');
  assert.equal(taken.called('updateSettings').length, 0);
});

test('cancelling the file dialog changes nothing', async () => {
  const harness = createHarness({ chosen: { ok: true, picked: false, path: '' } });
  await harness.mount();
  const before = harness.route.view().detailHtml;
  harness.route.handleAction('builtin.chooseFile', null, {});
  await settle();
  assert.equal(harness.route.view().detailHtml, before);
  assert.equal(harness.called('planGgufImport').length, 0);
  assert.equal(harness.called('updateSettings').length, 0);
});

test('a file Jenny could not save is said plainly and is not ready', async () => {
  const harness = createHarness({
    chosen: { ok: true, picked: true, path: DISK_FILE, dir: 'C:\\models' },
    updateSettings: async () => ({ localEngines: { openaiCompatible: { managed: { perModel: {} } } } }),
  });
  await harness.mount();
  harness.route.handleAction('builtin.chooseFile', null, {});
  await settle();
  assert.equal(harness.route.view().ready, false);
  assert.equal(badgeText(harness), 'Could not add');
  assert.equal(detailOf(harness).querySelector('.first-run-problem').textContent, 'Jenny could not add Qwen3-8B-Q4_K_M.gguf. Try again, or choose another file.');
});

test('commit rejects when the row is not ready, and when saving the model fails', async () => {
  const idle = createHarness();
  await idle.mount();
  await assert.rejects(() => idle.route.commit());
  assert.deepEqual(idle.order, []);
  const failing = createHarness({
    chosen: { ok: true, picked: true, path: DISK_FILE, dir: 'C:\\models' },
    persistError: new Error('disk full'),
  });
  await failing.mount();
  failing.route.handleAction('builtin.chooseFile', null, {});
  await settle();
  await assert.rejects(() => failing.route.commit(), /disk full/);
  assert.deepEqual(failing.order, [['persist', 'qwen3-8b-q4_k_m']]);
});

test('handleAction ignores other rows\' actions, and handleInput has nothing to take', async () => {
  const harness = createHarness();
  await harness.mount();
  assert.equal(harness.route.handleAction('ollama.install', null, {}), false);
  assert.equal(harness.route.handleAction('server.check', null, {}), false);
  assert.equal(harness.route.handleInput({ target: {} }), false);
});

test('an offer read before the engine was ready is read again once, when it is', async () => {
  const shellState = { backend: { phase: 'sidecar_spawned' } };
  const h = createHarness({ shellState });
  await h.mount();
  assert.equal(h.called('getBuiltinOffer').length, 1);
  h.route.refresh();
  await settle();
  assert.equal(h.called('getBuiltinOffer').length, 1, 'still starting: nothing new to read');
  shellState.backend = { phase: 'ready' };
  h.route.refresh();
  await settle();
  assert.equal(h.called('getBuiltinOffer').length, 2, 'ready: the card memory and model list are read again');
  h.route.refresh();
  await settle();
  assert.equal(h.called('getBuiltinOffer').length, 2, 'only once');
});


test('refusal reasons surface exact space needed/free and duplicate/integrity messages', () => {
  const helpers = require('../renderer/features/setup-scenes/first-run-route-builtin-helpers');
  const fmt = (b) => (b ? `${Math.round(b / (1024 * 1024 * 1024))} GB` : '');
  const noSpace = helpers.refusalMessage({ reason: 'no_space', needBytes: 10 * GB, freeBytes: 4 * GB }, 'Gemma 4', fmt);
  assert.match(noSpace, /10 GB/);
  assert.match(noSpace, /4 GB/);
  const dup = helpers.refusalMessage({ reason: 'exists' }, 'Gemma 4', fmt);
  assert.match(dup, /already in your library/i);
  const integrity = helpers.refusalMessage({ reason: 'sha256_mismatch' }, 'Gemma 4', fmt);
  assert.match(integrity, /verification/i);
});

test('first-run model ranking prefers strongest fitting chat model and excludes embeddings', () => {
  const ranking = require('../renderer/features/setup-scenes/first-run-model-ranking');
  const ranked = ranking.rankInstalledModels([
    { tag: 'nomic-embed-text:latest', sizeBytes: 1 * GB },
    { tag: 'gemma4-e4b-it:latest', sizeBytes: 6 * GB, fitState: 'fits' },
    { tag: 'qwen4-35b-a3b:q4', sizeBytes: 20 * GB, fitState: 'fits' },
    { tag: 'huge-70b:q4', sizeBytes: 45 * GB, fitState: 'over' },
  ], 32 * 1024);
  assert.equal(ranked[0].tag, 'qwen4-35b-a3b:q4');
  assert.equal(ranked[0]._firstRunRecommended, true);
  const embed = ranked.find((r) => r.tag === 'nomic-embed-text:latest');
  assert.equal(embed._chatUsable, false);
});

const engineModel = (id, gb) => ({ id, managed: 'llama-server', available: true, size: gb * GB });

test('a download that failed while the sheet was closed shows its reason, keeps the installed model ready, and retries itself', async () => {
  const harness = createHarness({
    status: { ok: true, state: 'failed', repo: 'org/Other-GGUF', versionId: 'Q8_0', reason: 'save_failed', totalBytes: 5 * GB },
    listing: { ok: true, versions: [{ id: 'Q8_0', downloadBytes: 5 * GB }] },
    modelList: { data: [engineModel('my-model', 4)] },
  });
  await harness.mount();
  assert.equal(badgeText(harness), 'Download stopped');
  assert.match(textOf(harness), /could not add it to your library/);
  assert.equal(harness.route.view().startTarget, 'my-model', 'the model already here can still start the chat');
  harness.route.handleAction('builtin.download', null, {});
  await settle();
  assert.deepEqual(harness.called('startHfGgufDownload').at(-1)[1], { repo: 'org/Other-GGUF', versionId: 'Q8_0' });
});

test('installed models are ranked again once the offer brings the card memory, and helper models never count', async () => {
  const offerGate = deferred();
  const harness = createHarness({ offerGate, offer: { ok: true, available: true, pick: pick({ vramBytes: 24 * GB }) }, modelList: { data: [engineModel('qwen3-8b', 5), engineModel('gemma-4-27b', 17), engineModel('nomic-embed-text', 1)] } });
  await harness.mount();
  assert.equal(harness.route.view().startTarget, 'qwen3-8b', 'unknown card: the moderate model');
  offerGate.resolve();
  await settle();
  assert.equal(harness.route.view().startTarget, 'gemma-4-27b', '24 GB card');
  const onlyHelper = createHarness({ modelList: { data: [engineModel('nomic-embed-text', 1)] } });
  await onlyHelper.mount();
  assert.equal(onlyHelper.route.presence(), 'absent');
});

test('a model list that cannot be read is unknown, offers the download, and is read again', async () => {
  let failing = true;
  const harness = createHarness({ modelList: () => { if (failing) throw new Error('down'); return { data: [engineModel('my-model', 4)] }; } });
  await harness.mount();
  assert.equal(harness.route.presence(), 'unknown');
  assert.equal(button(harness, 'builtin.download').disabled, false);
  failing = false;
  harness.route.refresh();
  await settle();
  assert.equal(harness.route.presence(), 'ready');
});
