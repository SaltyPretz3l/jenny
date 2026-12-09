// new-test-file: the Workspace IDE project-environment UI (row 224 slice A4), a new renderer module.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const environment = require('../renderer/features/renderer-ide-environment');
const actionButton = require('../renderer/inventory/action-button');
const popover = require('../renderer/inventory/popover');
const { createIdeConfirmDialog } = require('../renderer/features/renderer-ide-confirm-dialog');
const { createIdeStatusBar } = require('../renderer/features/renderer-ide-statusbar');

const { statusView, cardMarkup, trustPayload, createIdeEnvironment } = environment;
const SENTINEL = 'S3CRET-VALUE';
const HOSTILE = '<img src=x onerror=1>.env';
const FINGERPRINT = '6e54d7a0c1be';
const SHA256 = FINGERPRINT + '0'.repeat(52);
const NO_SETTING = { kind: 'none', path: '', shell: '', args: [] };

const entry = (name, agentHidden = false) => ({ name, agentHidden });
const dotenvSetting = (path = '.env') => ({ kind: 'dotenv', path, shell: '', args: [] });
const scriptSetting = (path = 'tools/dev-env.ps1') => ({ kind: 'script', path, shell: 'powershell', args: ['-Arch', 'x64'] });

function describeWith(patch = {}) {
  return {
    ok: true,
    enabled: true,
    state: 'ready',
    setting: dotenvSetting(),
    capturedAt: 1_000_000,
    names: [entry('DATABASE_URL', true), entry('APP_ENV'), entry('PORT')],
    warnings: [],
    script: null,
    code: '',
    ...patch,
  };
}

const offDescription = () => describeWith({ state: 'off', setting: NO_SETTING, names: [] });

const scriptDescription = (state = 'needs_confirm', patch = {}) => describeWith({
  state,
  setting: scriptSetting(),
  names: [],
  script: { trusted: false, reason: 'never_confirmed', fingerprint: FINGERPRINT, sha256: SHA256, lines: 38 },
  ...patch,
});

function parse(html) {
  const dom = new JSDOM(`<!doctype html><body><div id="root">${html}</div></body>`);
  return dom.window.document.getElementById('root');
}

test('each state gives the status item its words and dot', () => {
  const view = (patch) => statusView(describeWith(patch));
  assert.deepEqual(view({ names: [entry('A'), entry('B'), entry('C'), entry('D'), entry('E'), entry('F')] }), {
    state: 'ready',
    tone: 'ok',
    text: '.env · 6 variables',
    title: 'Project environment: applied to the terminal, Run tasks, tests and Jenny’s commands',
    disabled: false,
  });
  assert.equal(view({ names: [entry('A')] }).text, '.env · 1 variable');
  assert.deepEqual([view({ state: 'loading' }).tone, view({ state: 'loading' }).text], ['active', 'Environment: loading…']);
  const waiting = statusView(scriptDescription('needs_confirm'));
  assert.deepEqual([waiting.tone, waiting.text], ['warn', 'Environment: waiting for you']);
  const again = statusView(scriptDescription('changed'));
  assert.deepEqual([again.tone, again.text], ['warn', 'Environment: confirm again']);
  assert.match(again.title, /dev-env\.ps1 changed since you confirmed it/);
  const off = statusView(offDescription());
  assert.deepEqual([off.tone, off.text, off.disabled], ['muted', 'No environment', false]);
  const failed = view({ state: 'failed', code: 'not_found' });
  assert.deepEqual([failed.tone, failed.text], ['error', 'Environment: failed']);
  assert.equal(failed.title, 'The file is no longer in the project.');
  assert.match(view({ state: 'failed', code: 'weird_code' }).title, /weird_code/);
  const disabled = view({ state: 'disabled', enabled: false });
  assert.deepEqual([disabled.tone, disabled.disabled], ['muted', true]);
  assert.match(disabled.title, /switched off/);
});

test('there is no item until main has described a project folder', () => {
  assert.equal(statusView(null), null);
  assert.equal(statusView({ ok: false, code: 'no_root' }), null);
});

test('the card lists names only, marks the ones kept from Jenny’s commands, and offers the three actions', () => {
  const root = parse(cardMarkup(describeWith({
    names: [entry('DATABASE_URL', true), entry('NODE_OPTIONS', true), entry('APP_ENV')],
  }), { now: 1_000_000 + 2 * 60_000 }));
  assert.match(root.querySelector('.ide-env-card-head').textContent, /\.env · captured 2 min ago/);
  const names = [...root.querySelectorAll('.ide-env-name')];
  assert.deepEqual(names.map((n) => n.textContent), ['DATABASE_URL', 'NODE_OPTIONS', 'APP_ENV']);
  assert.deepEqual(names.map((n) => n.classList.contains('ide-env-name--held')), [true, true, false]);
  assert.match(names[0].title, /kept from Jenny’s commands/);
  assert.match(names[2].title, /values are never shown/);
  assert.match(root.querySelector('.ide-chip-note').textContent, /Applied to the terminal, Run tasks and tests\..*without the 2 marked/);
  assert.deepEqual([...root.querySelectorAll('[data-ide-env-action]')].map((b) => b.dataset.ideEnvAction), ['change', 'turn-off', 'recapture']);
  assert.equal(root.querySelector('.ide-env-names--scroll'), null);
});

test('more than twelve names scroll', () => {
  const names = Array.from({ length: 13 }, (_, i) => entry(`VAR_${i}`));
  assert.ok(parse(cardMarkup(describeWith({ names }))).querySelector('.ide-env-names--scroll'));
});

test('the card’s main action follows the state', () => {
  const actionsOf = (description) => [...parse(cardMarkup(description)).querySelectorAll('[data-ide-env-action]')].map((b) => b.dataset.ideEnvAction);
  assert.deepEqual(actionsOf(scriptDescription('needs_confirm')), ['change', 'open', 'turn-off', 'review']);
  assert.deepEqual(actionsOf(scriptDescription('changed')), ['change', 'open', 'turn-off', 'review']);
  assert.deepEqual(actionsOf(offDescription()), ['change']);
  assert.deepEqual(actionsOf(describeWith({ state: 'disabled', names: [] })), []);
  const review = parse(cardMarkup(scriptDescription())).querySelector('[data-ide-env-action="review"]');
  assert.equal(review.textContent, 'Review and run');
  assert.ok(review.classList.contains('btn--primary'));
  assert.equal(cardMarkup(null), '');
});

test('no value appears in any markup built from a description', () => {
  // Main never sends one; this pins that nothing here invents one from a name.
  const description = describeWith({ names: [entry('API_KEY', true)], values: { API_KEY: SENTINEL } });
  const everything = [cardMarkup(description), JSON.stringify(statusView(description)), JSON.stringify(trustPayload(scriptDescription()))].join('\n');
  assert.equal(everything.includes(SENTINEL), false);
});

test('a hostile file name is escaped in the card and in the item', () => {
  const description = describeWith({ setting: dotenvSetting(HOSTILE) });
  const root = parse(cardMarkup(description));
  assert.equal(root.querySelector('img'), null);
  assert.ok(root.querySelector('.ide-env-card-head').textContent.includes(HOSTILE));
  const dom = new JSDOM('<!doctype html><body><div id="sb"></div></body>');
  const bar = createIdeStatusBar({
    getDom: () => ({ ideStatusBar: dom.window.document.getElementById('sb') }),
    getIde: () => ({ activeTabPath: 'a.js' }),
    callbacks: { getDocumentKind: () => 'file', getEnvironment: () => statusView(description) },
  });
  bar.render();
  const item = dom.window.document.querySelector('[data-ide-status-action="environment"]');
  assert.equal(dom.window.document.querySelector('#sb img'), null);
  assert.ok(item.textContent.includes(HOSTILE));
});

test('the trust prompt names the file, the shell, the arguments and the fingerprint', () => {
  const payload = trustPayload(scriptDescription('needs_confirm'));
  assert.equal(payload.title, 'Run tools/dev-env.ps1?');
  assert.deepEqual(payload.points, [
    'File: tools/dev-env.ps1 (38 lines)',
    'Shell: Windows PowerShell',
    'Arguments: -Arch x64',
    'Fingerprint: 6e54 d7a0 c1be',
  ]);
  assert.equal(payload.footnote, 'This covers this file as it is now. If it changes, Jenny asks again. Files it loads are not checked.');
  assert.deepEqual([payload.noLabel, payload.yesLabel], ['Not now', 'Run it']);
  assert.equal(payload.sha256, SHA256);
  assert.match(trustPayload(scriptDescription('changed')).title, /changed/);
  const bare = trustPayload(scriptDescription('needs_confirm', { setting: { kind: 'script', path: 'run.sh', shell: 'auto', args: [] } }));
  assert.equal(bare.points[2], 'Arguments: none');
  assert.equal(trustPayload(describeWith()), null, 'a .env file asks nothing');
});

// ---- the controller: card, prompt, file list ----

// A bridge stand-in that records its calls; `description` is what main would answer.
function fakeApi(description) {
  const calls = [];
  let listener = null;
  const api = {
    calls,
    description,
    setResult: null,
    confirmResult: null,
    files: [{ path: '.env', kind: 'dotenv' }, { path: 'tools/dev-env.ps1', kind: 'script' }],
    describe: async () => { calls.push(['describe']); return api.description; },
    set: async (payload) => { calls.push(['set', payload]); return api.setResult || api.description; },
    confirmScript: async (payload) => { calls.push(['confirmScript', payload]); return api.confirmResult || api.description; },
    recapture: async () => { calls.push(['recapture']); return api.description; },
    turnOff: async () => { calls.push(['turnOff']); return api.description; },
    candidates: async () => { calls.push(['candidates']); return { ok: true, files: api.files }; },
    onChange: (next) => { listener = next; return () => { listener = null; }; },
    push: (next) => listener && listener(next),
    called: (name) => calls.filter(([called]) => called === name),
  };
  return api;
}

function mount(t, description, extra = {}) {
  const dom = new JSDOM(
    '<!doctype html><body><div id="shell"><div id="stage"></div><div id="bar"><button data-ide-status-action="environment" aria-haspopup="dialog">env</button></div></div></body>',
    { pretendToBeVisual: true },
  );
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const api = fakeApi(description);
  const dialogCalls = [];
  const confirmDialog = createIdeConfirmDialog({
    document: doc,
    actionButton,
    helpOverlayFactory: () => ({
      // The real overlay is a modal; this one just puts the body in the page so its buttons can be clicked.
      open(config) { doc.getElementById('stage').insertAdjacentHTML('beforeend', `<div id="prompt">${config.bodyHtml}</div>`); },
      close() { doc.getElementById('prompt')?.remove(); },
    }),
  });
  const accept = confirmDialog.accept;
  confirmDialog.accept = (payload) => { dialogCalls.push(payload); return accept(payload); };
  const errors = [];
  const opened = [];
  let renders = 0;
  const env = createIdeEnvironment({
    getDom: () => ({ ideShell: doc.getElementById('shell'), ideEditorStage: doc.getElementById('stage'), ideStatusBar: doc.getElementById('bar') }),
    getApi: () => api,
    getConfirmDialog: () => confirmDialog,
    actionButton,
    popover,
    onOpenFile: (path) => opened.push(path),
    requestStatusRender: () => { renders += 1; },
    showError: (message) => errors.push(message),
    ...extra,
  });
  t.after(() => env.dispose());
  return { doc, api, env, dialogCalls, errors, opened, renders: () => renders };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
const itemOf = (doc) => doc.querySelector('[data-ide-status-action="environment"]');

test('start reads the description, follows main’s pushes, and a refusal never replaces it', async (t) => {
  const { env, api, renders } = mount(t, describeWith());
  assert.equal(env.getStatus(), null, 'nothing is shown before main answers');
  env.start();
  await flush();
  assert.equal(env.getStatus().text, '.env · 3 variables');
  api.push(describeWith({ state: 'loading' }));
  assert.equal(env.getStatus().text, 'Environment: loading…');
  api.push({ ok: false, code: 'unavailable' });
  assert.equal(env.getStatus().text, 'Environment: loading…');
  assert.ok(renders() >= 2);
});

test('the card opens from the item, offers Recapture, and Escape closes it and returns focus to the item', async (t) => {
  const { env, doc, api } = mount(t, describeWith());
  env.start();
  await flush();
  env.openCard(itemOf(doc));
  const card = doc.querySelector('.ide-env-card');
  assert.equal(card.hidden, false);
  assert.equal(itemOf(doc).getAttribute('aria-expanded'), 'true');
  card.querySelector('[data-ide-env-action="recapture"]').click();
  await flush();
  assert.equal(api.called('recapture').length, 1);
  card.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(card.hidden, true);
  assert.equal(doc.activeElement, itemOf(doc));
});

test('a click outside closes the card', async (t) => {
  const { env, doc } = mount(t, describeWith());
  env.start();
  await flush();
  env.openCard(itemOf(doc));
  const card = doc.querySelector('.ide-env-card');
  doc.getElementById('stage').click();
  assert.equal(card.hidden, true);
});

test('with the feature off the item cannot open a card', async (t) => {
  const { env, doc } = mount(t, describeWith({ state: 'disabled', enabled: false, names: [] }));
  env.start();
  await flush();
  env.openCard(itemOf(doc));
  assert.equal(doc.querySelector('.ide-env-card'), null);
});

test('Turn off asks main and the open card follows the answer', async (t) => {
  const { env, doc, api } = mount(t, describeWith());
  env.start();
  await flush();
  env.openCard(itemOf(doc));
  api.description = offDescription();
  doc.querySelector('[data-ide-env-action="turn-off"]').click();
  await flush();
  assert.equal(env.getStatus().text, 'No environment');
  assert.deepEqual([...doc.querySelectorAll('.ide-env-card [data-ide-env-action]')].map((b) => b.dataset.ideEnvAction), ['change']);
});

test('"Run it" confirms the fingerprint the prompt showed; "Not now" confirms nothing', async (t) => {
  const { env, doc, api, dialogCalls } = mount(t, scriptDescription());
  env.start();
  await flush();
  const declined = env.reviewAndRun();
  await flush();
  assert.equal(dialogCalls.length, 1);
  assert.equal('sha256' in dialogCalls[0], false, 'the hash is not a dialog field');
  assert.ok(doc.getElementById('prompt').textContent.includes('Fingerprint: 6e54 d7a0 c1be'));
  doc.querySelector('[data-ide-confirm-action="no"]').click();
  await declined;
  assert.deepEqual(api.called('confirmScript'), []);

  api.confirmResult = describeWith({ state: 'ready', setting: scriptSetting(), names: [entry('A')] });
  const accepted = env.reviewAndRun();
  await flush();
  doc.querySelector('[data-ide-confirm-action="yes"]').click();
  await accepted;
  assert.deepEqual(api.called('confirmScript'), [['confirmScript', { sha256: SHA256 }]]);
  assert.equal(env.getStatus().text, 'dev-env.ps1 · 1 variable');
});

test('a script that changed while the prompt was open is refused and the item asks again', async (t) => {
  const { env, doc, api, errors } = mount(t, scriptDescription());
  env.start();
  await flush();
  const answer = env.reviewAndRun();
  await flush();
  api.confirmResult = { ok: false, code: 'changed' };
  api.description = scriptDescription('changed');
  doc.querySelector('[data-ide-confirm-action="yes"]').click();
  await answer;
  await flush();
  assert.match(errors[0], /changed while you were looking/);
  assert.equal(env.getStatus().text, 'Environment: confirm again');
});

test('the prompt shows a hostile file name as text', async (t) => {
  const { env, doc } = mount(t, scriptDescription('needs_confirm', { setting: scriptSetting('<img src=x onerror=1>.ps1') }));
  env.start();
  await flush();
  const answer = env.reviewAndRun();
  await flush();
  assert.equal(doc.querySelector('#prompt img'), null);
  assert.ok(doc.getElementById('prompt').textContent.includes('<img src=x onerror=1>.ps1'));
  doc.querySelector('[data-ide-confirm-action="no"]').click();
  await answer;
});

test('Change file lists the candidates and "No environment"; a .env pick is set at once', async (t) => {
  const { env, doc, api } = mount(t, offDescription());
  env.start();
  await flush();
  await env.openFilePicker();
  await flush();
  const rows = [...doc.querySelectorAll('[data-ide-env-pick-index]')];
  assert.deepEqual(rows.map((row) => row.querySelector('.ide-picker-name').textContent), ['No environment', '.env', 'tools/dev-env.ps1']);
  api.setResult = describeWith();
  rows[1].click();
  await flush();
  assert.deepEqual(api.called('set'), [['set', { kind: 'dotenv', path: '.env' }]]);
  assert.equal(env.getStatus().text, '.env · 3 variables');
});

test('picking a setup script goes to the prompt, and nothing is confirmed until "Run it"', async (t) => {
  const { env, doc, api, dialogCalls } = mount(t, offDescription());
  env.start();
  await flush();
  await env.openFilePicker();
  await flush();
  api.setResult = scriptDescription('needs_confirm');
  doc.querySelectorAll('[data-ide-env-pick-index]')[2].click();
  await flush();
  assert.deepEqual(api.called('set'), [['set', { kind: 'script', path: 'tools/dev-env.ps1', shell: 'auto', args: [] }]]);
  assert.equal(dialogCalls.length, 1, 'the prompt opens');
  assert.deepEqual(api.called('confirmScript'), []);
  doc.querySelector('[data-ide-confirm-action="no"]').click();
});

test('"No environment" in the list turns it off; a refused pick says why', async (t) => {
  const { env, doc, api, errors } = mount(t, describeWith());
  env.start();
  await flush();
  await env.openFilePicker();
  await flush();
  api.description = offDescription();
  doc.querySelectorAll('[data-ide-env-pick-index]')[0].click();
  await flush();
  assert.equal(api.called('turnOff').length, 1);
  assert.equal(env.getStatus().text, 'No environment');

  await env.openFilePicker();
  await flush();
  api.setResult = { ok: false, code: 'outside_root' };
  doc.querySelectorAll('[data-ide-env-pick-index]')[1].click();
  await flush();
  assert.equal(errors.at(-1), 'The file is outside the project folder.');
});

test('Open file in the card opens the script in the editor', async (t) => {
  const { env, doc, opened } = mount(t, scriptDescription());
  env.start();
  await flush();
  env.openCard(itemOf(doc));
  doc.querySelector('[data-ide-env-action="open"]').click();
  assert.deepEqual(opened, ['tools/dev-env.ps1']);
});

test('with no bridge the module shows nothing and does nothing', async (t) => {
  const { env } = mount(t, null, { getApi: () => null });
  env.start();
  await flush();
  assert.equal(env.getStatus(), null);
});
