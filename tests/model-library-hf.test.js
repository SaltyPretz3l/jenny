'use strict';

// new-test-file: renderer/shell/model-library/model-library-hf.js is a new surface (row 205 C5/C6: a pasted Hugging Face address lists the repo's versions and downloads one).
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const hf = require('../renderer/shell/model-library/model-library-hf.js');

const GB = 1024 * 1024 * 1024;
const REPO = 'unsloth/Qwen4-35B-A3B-GGUF';

function version(id, download, card, ram, needMb, fitsUpTo, fitsAtReference) {
  return { id, downloadBytes: Math.round(download * GB), cardBytes: Math.round(card * GB), ramBytes: Math.round(ram * GB), needMb, fitsUpTo, fitsAtReference };
}

function listing(overrides = {}) {
  return {
    ok: true,
    repo: REPO,
    hasProjector: true,
    trainedContext: 1048576,
    referenceContext: 262144,
    budgetMb: 32563,
    versions: [
      version('UD-Q2_K_XL', 14, 14, 0, 18000, 262144, true),
      version('UD-Q3_K_XL', 18, 18, 0, 22000, 262144, true),
      version('UD-Q4_K_XL', 34.6, 23, 10.7, 30720, 262144, true),
      version('UD-Q5_K_S', 39.3, 24.1, 14.3, 31846, 262144, true),
      version('UD-Q5_K_M', 40.4, 25.2, 14.3, 32973, 131072, false),
      version('UD-Q5_K_XL', 41.1, 25.9, 14.3, 33690, 131072, false),
      version('UD-Q6_K_XL', 49.5, 28.4, 20.3, 36250, 32768, false),
      version('UD-Q8_K_XL', 58.9, 37.8, 20.3, 45875, 0, false),
    ],
    ...overrides,
  };
}

function dom(items) {
  return JSDOM.fragment(`<div>${items.map((item) => item.html).join('')}</div>`).firstElementChild;
}

function rowIds(root) {
  return [...root.querySelectorAll('.mlib-hf-quant')].map((row) => row.dataset.hfVersion);
}

function clock() {
  let next = 0;
  const timeouts = new Map();
  const intervals = new Map();
  return {
    timeouts,
    intervals,
    impls: {
      setTimeoutImpl: (fn, ms) => { timeouts.set(++next, { fn, ms }); return next; },
      clearTimeoutImpl: (id) => timeouts.delete(id),
      setIntervalImpl: (fn, ms) => { intervals.set(++next, { fn, ms }); return next; },
      clearIntervalImpl: (id) => intervals.delete(id),
    },
    runTimeouts() { for (const [id, entry] of [...timeouts]) { timeouts.delete(id); entry.fn(); } },
    poll() { for (const entry of [...intervals.values()]) entry.fn(); },
  };
}

async function settle() {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function controllerHarness(t, bridgeOverrides = {}) {
  const calls = [];
  const time = clock();
  const announced = [];
  const finished = [];
  let renders = 0;
  let statusAnswer = { ok: true, state: 'idle', repo: '', versionId: '', receivedBytes: 0, totalBytes: 0, reason: '', modelTag: '' };
  const bridge = {
    async listHfGgufRepo(...args) { calls.push(['list', ...args]); return listing(); },
    async startHfGgufDownload(...args) { calls.push(['start', ...args]); return { ok: true }; },
    async hfGgufDownloadStatus(...args) { calls.push(['status', ...args]); return statusAnswer; },
    async cancelHfGgufDownload(...args) { calls.push(['cancel', ...args]); return { ok: true }; },
    ...bridgeOverrides,
  };
  const ctl = hf.createHfController({
    bridge: () => bridge,
    render: () => { renders += 1; },
    announce: (message) => announced.push(message),
    finished: (detail) => finished.push(detail),
    ...time.impls,
  });
  t.after(() => ctl.dispose());
  return {
    ctl, calls, time, announced, finished, bridge,
    renders: () => renders,
    setStatus(next) { statusAnswer = { ok: true, repo: REPO, versionId: 'UD-Q4_K_XL', receivedBytes: 0, totalBytes: 0, reason: '', modelTag: '', ...next }; },
    rows(text) { return ctl.rowsFor(text)(text); },
  };
}

test('parseHfAddress accepts hf.co, huggingface.co and bare owner/repo, and leaves anything with a colon to Ollama', () => {
  const accepted = {
    'hf.co/unsloth/Qwen4-35B-A3B-GGUF': REPO,
    'huggingface.co/unsloth/Qwen4-35B-A3B-GGUF': REPO,
    'https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF': REPO,
    'https://hf.co/unsloth/Qwen4-35B-A3B-GGUF/': REPO,
    'http://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/tree/main': REPO,
    'hf.co/unsloth/Qwen4-35B-A3B-GGUF/tree/main/': REPO,
    'unsloth/Qwen4-35B-A3B-GGUF': REPO,
    '  bartowski/gemma-4.5_it  ': 'bartowski/gemma-4.5_it',
  };
  for (const [text, repo] of Object.entries(accepted)) assert.equal(hf.parseHfAddress(text), repo, text);
  const rejected = [
    'hf.co/unsloth/Qwen4-GGUF:Q4_K_M', 'qwen3:8b', 'unsloth/Qwen4:latest', 'a/b c', 'qwen3', '', null,
    'a/b/c', 'hf.co/unsloth', 'https://example.com/a/b', 'https://unsloth/Qwen4', 'huggingface.co/a/b/blob/main/x.gguf',
    '../etc', 'a/..', './b', 'a/b?x=1', 'a/b#top', 'a\\b', 'own%2Fer/repo',
  ];
  for (const text of rejected) assert.equal(hf.parseHfAddress(text), '', String(text));
});

test('best fit is the largest version that fits at the reference context; none when nothing fits or the card is unknown', () => {
  assert.equal(hf.bestFitVersion(listing()).id, 'UD-Q5_K_S');
  assert.deepEqual(hf.orderedVersions(listing()).map((v) => v.id),
    ['UD-Q5_K_S', 'UD-Q2_K_XL', 'UD-Q3_K_XL', 'UD-Q4_K_XL', 'UD-Q5_K_M', 'UD-Q5_K_XL', 'UD-Q6_K_XL', 'UD-Q8_K_XL']);
  const none = listing({ versions: listing().versions.map((v) => ({ ...v, fitsAtReference: false })) });
  assert.equal(hf.bestFitVersion(none), null);
  assert.deepEqual(hf.orderedVersions(none).map((v) => v.id).slice(0, 2), ['UD-Q2_K_XL', 'UD-Q3_K_XL'], 'received order when nothing fits');
  assert.equal(hf.bestFitVersion(listing({ budgetMb: 0 })), null, 'an unknown card flags nothing');

  const root = dom(hf.buildHfItems(listing(), {}));
  const flagged = [...root.querySelectorAll('.mrow-flag')];
  assert.deepEqual(flagged.map((flag) => flag.textContent), ['Best fit at 256K']);
  assert.equal(flagged[0].closest('.mlib-hf-quant').dataset.hfVersion, 'UD-Q5_K_S');
  assert.equal(root.querySelectorAll('.btn--primary').length, 1);
  assert.ok(root.querySelector('[data-hf-version="UD-Q5_K_S"] .btn--primary'));
  for (const variant of [none, listing({ budgetMb: 0 })]) {
    const plain = dom(hf.buildHfItems(variant, {}));
    assert.equal(plain.querySelector('.mrow-flag'), null);
    assert.equal(plain.querySelectorAll('.btn--primary').length, 0);
  }
});

test('the list shows six rows, then "Show all"; a downloading row is always shown', () => {
  const root = dom(hf.buildHfItems(listing(), {}));
  assert.deepEqual(rowIds(root), ['UD-Q5_K_S', 'UD-Q2_K_XL', 'UD-Q3_K_XL', 'UD-Q4_K_XL', 'UD-Q5_K_M', 'UD-Q5_K_XL']);
  const more = root.querySelector('[data-hf-action="show-all"]');
  assert.equal(more.textContent, 'Show all 8 versions');
  assert.ok(more.classList.contains('settings-row-link'));
  assert.ok(more.closest('.mp-more'));
  const all = dom(hf.buildHfItems(listing(), { showAll: true }));
  assert.equal(rowIds(all).length, 8);
  assert.equal(all.querySelector('[data-hf-action="show-all"]'), null);
  const running = dom(hf.buildHfItems(listing(), { download: { state: 'running', repo: REPO, versionId: 'UD-Q8_K_XL', receivedBytes: GB, totalBytes: 2 * GB } }));
  assert.deepEqual(rowIds(running).slice(-1), ['UD-Q8_K_XL']);
  assert.equal(rowIds(running).length, 7);
  const six = listing({ versions: listing().versions.slice(0, 6) });
  assert.equal(dom(hf.buildHfItems(six, {})).querySelector('[data-hf-action="show-all"]'), null, 'six or fewer need no line');
});

test('the separator, the column heading context and the closing line follow the listing', () => {
  const root = dom(hf.buildHfItems(listing(), {}));
  const sep = root.querySelector('.mrow-sep.mlib-hf-head');
  assert.equal(sep.textContent, `${REPO} on Hugging Face · 8 versions · the vision file comes with each · Pull through Ollama instead`);
  assert.ok(sep.querySelector('[data-hf-action="ollama"].settings-row-link'));
  assert.doesNotMatch(dom(hf.buildHfItems(listing({ hasProjector: false }), {})).querySelector('.mrow-sep').textContent, /vision file/);
  assert.equal(root.querySelector('.mlib-hf-foot').textContent,
    'Sizes are worked out for a 256K context on this card and are estimates. Files go to Jenny’s models folder and run on llama-server.');
  assert.equal(root.lastElementChild.classList.contains('mlib-hf-foot'), true);
  const escaped = dom(hf.buildHfItems(listing({ repo: 'a/<b>' }), {}));
  assert.equal(escaped.querySelector('.mrow-sep b'), null, 'a remote name is escaped');
});

test('the meta line names the download, the card and system-memory parts and the context it fits', () => {
  const byId = Object.fromEntries(listing().versions.map((v) => [v.id, v]));
  assert.equal(hf.versionMeta(byId['UD-Q4_K_XL'], listing()), '34.6 GB download · 23 GB on the card, 10.7 GB in system memory · fits up to 256K context');
  assert.equal(hf.versionMeta(byId['UD-Q2_K_XL'], listing()), '14 GB download · 14 GB on the card · fits up to 256K context');
  assert.equal(hf.versionMeta(byId['UD-Q6_K_XL'], listing()), '49.5 GB download · 28.4 GB on the card, 20.3 GB in system memory · fits up to 32K context');
  assert.equal(hf.versionMeta(byId['UD-Q8_K_XL'], listing()), '58.9 GB download · 37.8 GB on the card, 20.3 GB in system memory · does not fit this card');
  assert.equal(hf.versionMeta(byId['UD-Q4_K_XL'], listing({ budgetMb: 0 })), '34.6 GB download · 23 GB on the card, 10.7 GB in system memory', 'no card, no fit part');

  const root = dom(hf.buildHfItems(listing(), {}));
  const over = root.querySelector('[data-hf-version="UD-Q5_K_M"] .mrow-fit');
  assert.ok(over.querySelector('.mrow-fit-bar--over'), 'a need above the budget is over');
  assert.equal(root.querySelector('[data-hf-version="UD-Q5_K_S"] .mrow-fit-bar--over'), null);
  assert.equal(root.querySelector('[data-hf-version="UD-Q5_K_S"] .mrow-fit-num').textContent, '~31.1 GB');
  const unknown = dom(hf.buildHfItems(listing({ budgetMb: 0 }), {}));
  assert.equal(unknown.querySelector('.mrow-fit-bar'), null);
  assert.ok(unknown.querySelector('.mrow-fit-num--none'), 'an unknown card shows the existing unknown presentation');
});

test('download failures read as one quiet line', () => {
  assert.equal(hf.failureText({ reason: 'no_space', needBytes: 40 * GB, freeBytes: 12.5 * GB }), 'Needs 40 GB free; 12.5 GB is free.');
  assert.equal(hf.failureText({ reason: 'no_space', needBytes: 40 * GB, freeBytes: 12.5 * GB, drive: 'D:' }), 'Needs 40 GB free on D:; 12.5 GB is free.');
  assert.equal(hf.failureText({ reason: 'exists' }), 'A model with this name is already in your Library.');
  assert.equal(hf.failureText({ reason: 'name_taken' }), 'A model with this name is already in your Library.');
  assert.equal(hf.failureText({ reason: 'sha256_mismatch' }), 'The download did not match its published checksum and was deleted. Try again.');
  assert.equal(hf.failureText({ reason: 'local_only' }), 'Local only is on, so Jenny downloads nothing.');
  for (const reason of ['network', 'busy', 'cancelled', '', undefined, 'x'.repeat(500)]) {
    assert.equal(hf.failureText({ reason }), 'The download stopped. Press Download to continue from where it left off.', String(reason));
  }
});

test('a pasted address keeps the pull row with a throbber until the listing arrives, then draws the list; it asks once per repo', async (t) => {
  const h = controllerHarness(t);
  const text = `https://huggingface.co/${REPO}/`;
  const waiting = dom(h.rows(text));
  assert.ok(waiting.querySelector('.mrow--pull'), 'the pull row stays');
  assert.ok(waiting.querySelector('.mrow--pull .mrow-fit .inv-spinner'), 'with the throbber in its fit column');
  const lists = () => h.calls.filter((call) => call[0] === 'list');
  assert.equal(lists().length, 0, 'debounced');
  assert.equal([...h.time.timeouts.values()][0].ms, 400);
  h.time.runTimeouts();
  await settle();
  assert.deepEqual(lists(), [['list', { repo: REPO }]], 'only the repo, never the pasted URL');
  assert.ok(h.renders() > 0);
  const listed = dom(h.rows(text));
  assert.equal(listed.querySelector('.mrow--pull'), null);
  assert.equal(rowIds(listed).length, 6);
  assert.equal(h.ctl.headingContext(), '256K');
  assert.equal(h.ctl.listed(text), true);
  h.rows('qwen3:8b');
  h.rows(REPO);
  assert.equal(h.time.timeouts.size, 0, 'a cached repo asks nothing');
  assert.equal(h.calls.filter((call) => call[0] === 'list').length, 1);
  const tag = dom(h.rows('hf.co/unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M'));
  assert.ok(tag.querySelector('.mrow--pull'), 'text with a colon is an Ollama tag');
  assert.equal(h.ctl.listed('hf.co/unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M'), false);
});

test('each lookup reason maps to its presentation', async (t) => {
  const expectations = {
    not_gguf: { pull: true, line: null },
    not_found: { pull: true, line: null },
    invalid_repo: { pull: true, line: null },
    unavailable: { pull: true, line: null },
    network: { pull: true, line: 'Could not read this repo’s file list from Hugging Face.' },
    too_large: { pull: true, line: 'Could not read this repo’s file list from Hugging Face.' },
    gated: { pull: true, line: 'This repo needs a Hugging Face sign-in, which Jenny does not use. Download the file yourself and use Add GGUF file…' },
    local_only: { pull: false, line: null, localOnly: true },
  };
  for (const [reason, expected] of Object.entries(expectations)) {
    const h = controllerHarness(t, { async listHfGgufRepo() { return { ok: false, reason }; } });
    h.rows(REPO);
    h.time.runTimeouts();
    await settle();
    const root = dom(h.rows(REPO));
    assert.equal(Boolean(root.querySelector('[data-model-library-section-action="pull-tag"]')), expected.pull, reason);
    assert.equal(root.querySelector('.inv-spinner'), null, `${reason}: the throbber goes`);
    assert.equal(root.querySelector('.mlib-hf-note')?.textContent || null, expected.line, reason);
    assert.equal(h.ctl.listed(REPO), false, reason);
    if (expected.localOnly) {
      assert.match(root.querySelector('.mrow').textContent, /Local only is on, so Jenny downloads nothing\./);
      assert.equal(root.querySelector('button'), null, 'no button under Local only');
    }
  }
});

test('a stale listing answer is dropped when the text has changed', async (t) => {
  let answer;
  const h = controllerHarness(t, { listHfGgufRepo: (...args) => { h.calls.push(['list', ...args]); return new Promise((resolve) => { answer = resolve; }); } });
  h.rows(REPO);
  h.time.runTimeouts();
  await settle();
  h.rows('other/repo');
  answer(listing());
  await settle();
  assert.ok(dom(h.rows('other/repo')).querySelector('.mrow--pull'), 'the answer for the old text is not drawn');
  h.rows(REPO);
  assert.equal(h.time.timeouts.size, 1, 'and not cached: the old text asks again');
  const cleared = controllerHarness(t);
  cleared.rows(REPO);
  cleared.ctl.rowsFor('');
  assert.equal(cleared.time.timeouts.size, 0, 'clearing the text cancels the pending lookup');
});

test('Pull through Ollama instead swaps the list for the pull row until the text changes', async (t) => {
  const h = controllerHarness(t);
  h.rows(REPO);
  h.time.runTimeouts();
  await settle();
  const root = dom(h.rows(REPO));
  assert.equal(h.ctl.handleClick(root.querySelector('[data-hf-action="ollama"]')), true);
  assert.ok(dom(h.rows(REPO)).querySelector('.mrow--pull'));
  assert.equal(h.ctl.listed(REPO), false);
  h.rows('');
  assert.equal(rowIds(dom(h.rows(REPO))).length, 6, 'a new text shows the list again');
  assert.equal(h.ctl.handleClick(dom(h.rows(REPO)).querySelector('[data-hf-action="show-all"]')), true);
  assert.equal(rowIds(dom(h.rows(REPO))).length, 8);
});

test('Download runs one version: progress and Cancel on its row, siblings disabled with a reason, done refreshes', async (t) => {
  const h = controllerHarness(t);
  h.rows(REPO);
  h.time.runTimeouts();
  await settle();
  const button = dom(h.rows(REPO)).querySelector('[data-hf-version="UD-Q4_K_XL"] [data-hf-action="download"]');
  assert.equal(button.getAttribute('aria-label'), 'Download UD-Q4_K_XL');
  assert.equal(h.ctl.handleClick(button), true);
  await settle();
  assert.deepEqual(h.calls.find((call) => call[0] === 'start'), ['start', { repo: REPO, versionId: 'UD-Q4_K_XL' }], 'only the repo and the version id');
  assert.equal(h.time.intervals.size, 1, 'polls while running');
  assert.equal([...h.time.intervals.values()][0].ms, 1000);

  h.setStatus({ state: 'running', receivedBytes: 12.8 * GB, totalBytes: 34.6 * GB });
  h.time.poll();
  await settle();
  const running = dom(h.rows(REPO));
  const row = running.querySelector('[data-hf-version="UD-Q4_K_XL"]');
  const bar = row.querySelector('.model-card-pull-state [role="progressbar"]');
  assert.equal(bar.getAttribute('aria-label'), 'Download progress for UD-Q4_K_XL');
  assert.equal(bar.getAttribute('aria-valuenow'), '37');
  assert.equal(row.querySelector('.inv-progress-text').textContent, '12.8 GB of 34.6 GB');
  assert.ok(row.querySelector('[data-hf-action="cancel"]'));
  assert.equal(row.querySelector('[data-hf-action="download"]'), null);
  const siblings = [...running.querySelectorAll('[data-hf-action="download"]')];
  assert.ok(siblings.length > 0);
  for (const sibling of siblings) {
    assert.equal(sibling.disabled, true);
    assert.equal(sibling.title, 'Another download is running.');
  }

  h.setStatus({ state: 'done', receivedBytes: 34.6 * GB, totalBytes: 34.6 * GB, modelTag: 'qwen4-35b-a3b-ud-q4_k_xl' });
  h.time.poll();
  await settle();
  assert.equal(h.time.intervals.size, 0, 'polling stops');
  assert.deepEqual(h.finished, [{ repo: REPO, modelTag: 'qwen4-35b-a3b-ud-q4_k_xl' }]);
  assert.match(h.announced[h.announced.length - 1], /^Downloaded qwen4-35b-a3b-ud-q4_k_xl\.$/);
  assert.equal(dom(h.rows(REPO)).querySelector('[data-hf-action="download"][disabled]'), null);
});

test('a failed or cancelled download returns to Download with one line under its row', async (t) => {
  for (const [state, reason, line] of [
    ['failed', 'sha256_mismatch', 'The download did not match its published checksum and was deleted. Try again.'],
    ['cancelled', '', 'The download stopped. Press Download to continue from where it left off.'],
  ]) {
    const h = controllerHarness(t);
    h.rows(REPO);
    h.time.runTimeouts();
    await settle();
    h.ctl.handleClick(dom(h.rows(REPO)).querySelector('[data-hf-version="UD-Q4_K_XL"] [data-hf-action="download"]'));
    await settle();
    if (state === 'cancelled') {
      h.setStatus({ state: 'running', receivedBytes: GB, totalBytes: 34.6 * GB });
      h.time.poll();
      await settle();
      assert.equal(h.ctl.handleClick(dom(h.rows(REPO)).querySelector('[data-hf-action="cancel"]')), true);
      await settle();
      assert.deepEqual(h.calls.find((call) => call[0] === 'cancel'), ['cancel']);
    }
    h.setStatus({ state, reason });
    h.time.poll();
    await settle();
    const row = dom(h.rows(REPO)).querySelector('[data-hf-version="UD-Q4_K_XL"]');
    assert.equal(row.querySelector('.model-card-note').textContent, line, state);
    assert.equal(row.querySelector('[data-hf-action="download"]').disabled, false, state);
    assert.equal(h.time.intervals.size, 0, state);
    assert.equal(h.finished.length, 0, state);
  }
});

test('a refused start shows its reason; the Library opening asks the status once and shows a running download', async (t) => {
  const refused = controllerHarness(t, { async startHfGgufDownload() { return { ok: false, reason: 'no_space', needBytes: 40 * GB, freeBytes: 2 * GB }; } });
  refused.rows(REPO);
  refused.time.runTimeouts();
  await settle();
  refused.ctl.handleClick(dom(refused.rows(REPO)).querySelector('[data-hf-version="UD-Q4_K_XL"] [data-hf-action="download"]'));
  await settle();
  assert.equal(dom(refused.rows(REPO)).querySelector('[data-hf-version="UD-Q4_K_XL"] .model-card-note').textContent, 'Needs 40 GB free; 2 GB is free.');
  assert.equal(refused.time.intervals.size, 0);

  const statuses = [];
  const opening = controllerHarness(t, { async hfGgufDownloadStatus() { statuses.push(1); return { ok: true, state: 'running', repo: REPO, versionId: 'UD-Q8_K_XL', receivedBytes: GB, totalBytes: 58.9 * GB, reason: '', modelTag: '' }; } });
  await settle();
  assert.equal(statuses.length, 1, 'one status call on opening');
  assert.equal(opening.time.intervals.size, 1, 'a running download keeps polling');
  opening.rows(REPO);
  opening.time.runTimeouts();
  await settle();
  const root = dom(opening.rows(REPO));
  assert.ok(root.querySelector('[data-hf-version="UD-Q8_K_XL"] [role="progressbar"]'), 'its row is shown though past the cut');
  opening.ctl.dispose();
  assert.equal(opening.time.intervals.size, 0, 'teardown stops polling');
});

test('untrusted listing fields are tolerated and bounded', async (t) => {
  const h = controllerHarness(t, { async listHfGgufRepo() {
    return { ok: true, repo: REPO, hasProjector: 'yes', referenceContext: 'x', budgetMb: -1, versions: [null, 7, { id: '<img src=x>' }, { id: 'Q4_K_M', downloadBytes: 'big', needMb: Number.NaN }, ...Array.from({ length: 40 }, (_, i) => ({ id: `Q${i}`, downloadBytes: i + 1 }))] };
  } });
  h.rows(REPO);
  h.time.runTimeouts();
  await settle();
  const root = dom(h.ctl.rowsFor(REPO)(REPO));
  assert.equal(root.querySelector('img'), null);
  assert.ok(root.querySelector('.mlib-hf-head'));
  assert.match(root.querySelector('.mrow-sep').textContent, / · 32 versions · Pull through Ollama instead$/, 'at most 32, no vision part for a non-boolean');
});

test('Cancel pressed before main has the job is sent once it does, and an idle status in between changes nothing', async (t) => {
  let answerStart;
  const h = controllerHarness(t, { startHfGgufDownload() { h.calls.push(['start']); return new Promise((resolve) => { answerStart = resolve; }); } });
  h.rows(REPO);
  h.time.runTimeouts();
  await settle();
  h.ctl.handleClick(dom(h.rows(REPO)).querySelector('[data-hf-version="UD-Q4_K_XL"] [data-hf-action="download"]'));
  await settle();
  h.ctl.handleClick(dom(h.rows(REPO)).querySelector('[data-hf-action="cancel"]'));
  await settle();
  assert.equal(h.calls.some((call) => call[0] === 'cancel'), false, 'main has no job to cancel yet');
  assert.ok(dom(h.rows(REPO)).querySelector('[data-hf-version="UD-Q4_K_XL"] [role="progressbar"]'), 'still shown as starting');
  answerStart({ ok: true });
  await settle();
  assert.equal(h.calls.filter((call) => call[0] === 'cancel').length, 1, 'the cancel is sent once the job exists');
});

test('a repo typed in another casing still shows its running download, and only pull-row text is looked up', async (t) => {
  const h = controllerHarness(t);
  const typed = REPO.toUpperCase();
  h.ctl.rowsFor(typed); // the Library showed no pull row for this text (its rows function was never called)
  h.time.runTimeouts();
  await settle();
  assert.equal(h.calls.some((call) => call[0] === 'list'), false, 'nothing is asked of Hugging Face');
  h.rows(typed);
  h.time.runTimeouts();
  await settle();
  assert.equal(h.calls.filter((call) => call[0] === 'list').length, 1);
  h.ctl.handleClick(dom(h.rows(typed)).querySelector('[data-hf-version="UD-Q4_K_XL"] [data-hf-action="download"]'));
  await settle();
  h.setStatus({ state: 'running', repo: REPO, receivedBytes: GB, totalBytes: 34.6 * GB });
  h.time.poll();
  await settle();
  const before = h.renders();
  assert.ok(dom(h.rows(typed)).querySelector('[data-hf-version="UD-Q4_K_XL"] [role="progressbar"]'), 'main reports its own casing of the repo');
  h.time.poll();
  await settle();
  assert.equal(h.renders(), before, 'a tick that moved nothing repaints nothing');
  assert.match(hf.failureText({ reason: 'library_full' }), /Remove one/);
  assert.match(hf.failureText({ reason: 'no_checksum' }), /Add GGUF file/);
});
