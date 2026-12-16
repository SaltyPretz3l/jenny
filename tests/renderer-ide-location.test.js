// new-test-file: the Workspace IDE status bar's location item and its dev container menu (row 224 slice D4), a new renderer module.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const location = require('../renderer/features/renderer-ide-location');
const actionButton = require('../renderer/inventory/action-button');
const popover = require('../renderer/inventory/popover');
const { createIdeConfirmDialog } = require('../renderer/features/renderer-ide-confirm-dialog');
const { createIdeStatusBar } = require('../renderer/features/renderer-ide-statusbar');

const { statusView, trustPayload, createIdeLocation } = location;
const SHA256 = 'ab12'.repeat(16);
const HOSTILE = '<img src=x onerror=1>';

const FULL_CONFIG = {
  path: '.devcontainer/devcontainer.json',
  sha256: SHA256,
  name: 'jenny-dev',
  kind: 'image',
  image: 'mcr.microsoft.com/devcontainers/base:ubuntu',
  workspaceFolder: '/workspaces/jenny',
  initializeCommand: 'node scripts/prepare.js',
  containerCommands: ['npm ci', 'npm run build'],
  mounts: ['type=volume,target=/cache', 'type=bind,source=/x,target=/y'],
  runArgs: ['--cpus=2', '--init'],
  forwardPorts: ['3000'],
  containerEnvNames: ['NODE_ENV'],
  remoteEnvNames: ['EDITOR_HINT'],
  features: ['ghcr.io/devcontainers/features/node:1'],
  privileged: true,
  capAdd: ['SYS_PTRACE'],
  truncated: true,
};
const EMPTY_CONFIG = {
  path: '', sha256: SHA256, name: '', kind: 'unknown', image: '', workspaceFolder: '', initializeCommand: '', containerCommands: [], mounts: [],
  runArgs: [], forwardPorts: [], containerEnvNames: [], remoteEnvNames: [], features: [], privileged: false, capAdd: [], truncated: false,
};

function viewWith(patch = {}) {
  return {
    ok: true, enabled: true, available: true, reason: '', state: 'closed', config: FULL_CONFIG,
    trust: { trusted: false, reason: 'never_confirmed' }, container: null, lastError: '', ...patch,
  };
}
const openView = (patch = {}) => viewWith({
  state: 'open', trust: { trusted: true, reason: '' },
  container: { name: 'jenny-dev', id: 'abc123def456', workspaceFolder: '/workspaces/jenny', user: 'node', forwardPorts: [] }, ...patch,
});

function fakeApi(view) {
  const calls = [];
  let changeListener = null;
  let logListener = null;
  const api = {
    calls, view, openResult: null, confirmResult: null, closeResult: null, logLines: [],
    describe: async () => { calls.push(['describe']); return api.view; },
    open: async (payload) => { calls.push(['open', payload]); return api.openResult || api.view; },
    close: async () => { calls.push(['close']); return api.closeResult || api.view; },
    cancel: async () => { calls.push(['cancel']); return api.view; },
    confirmTrust: async (payload) => { calls.push(['confirmTrust', payload]); return api.confirmResult || api.view; },
    log: async () => { calls.push(['log']); return { ok: true, lines: api.logLines }; },
    onChange: (listener) => { changeListener = listener; return () => { changeListener = null; }; },
    onLog: (listener) => { logListener = listener; return () => { logListener = null; }; },
    push: (next) => changeListener && changeListener(next),
    pushLog: (text) => logListener && logListener({ text }),
    called: (name) => calls.filter(([called]) => called === name),
  };
  return api;
}

function mount(t, view, extra = {}) {
  const dom = new JSDOM(
    '<!doctype html><body><div id="shell"><div id="stage"></div><div id="bar"><button data-ide-status-action="location" aria-haspopup="dialog">pc</button></div></div></body>',
    { pretendToBeVisual: true },
  );
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const api = fakeApi(view);
  const dialogCalls = [];
  const confirmDialog = createIdeConfirmDialog({
    document: doc,
    actionButton,
    helpOverlayFactory: () => ({
      open(config) { doc.getElementById('stage').insertAdjacentHTML('beforeend', `<div id="prompt">${config.bodyHtml}</div>`); },
      close() { doc.getElementById('prompt')?.remove(); },
    }),
  });
  const accept = confirmDialog.accept;
  confirmDialog.accept = (payload) => { dialogCalls.push(payload); return accept(payload); };
  const errors = [];
  let renders = 0;
  const item = createIdeLocation({
    getDom: () => ({ ideShell: doc.getElementById('shell'), ideStatusBar: doc.getElementById('bar') }),
    getApi: () => api,
    getConfirmDialog: () => confirmDialog,
    actionButton,
    popover,
    requestStatusRender: () => { renders += 1; },
    showError: (message) => errors.push(message),
    ...extra,
  });
  t.after(() => item.dispose());
  return { doc, api, item, dialogCalls, errors, renders: () => renders };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
const anchorOf = (doc) => doc.querySelector('[data-ide-status-action="location"]');
const entries = (doc) => [...doc.querySelectorAll('.ide-location-menu .ide-chip-option')].map((button) => ({
  label: button.querySelector('.ide-chip-option-label').textContent,
  desc: button.querySelector('.ide-chip-option-desc')?.textContent || '',
  disabled: button.disabled,
  current: button.classList.contains('ide-chip-option--active'),
}));
const notes = (doc) => [...doc.querySelectorAll('.ide-location-menu .ide-chip-note')].map((note) => note.textContent);
const pressed = (doc, action) => doc.querySelector(`.ide-location-menu [data-ide-location-action="${action}"]`).click();

async function openMenuFor(t, view, extra) {
  const ctx = mount(t, view, extra);
  ctx.item.start();
  await flush();
  ctx.item.openMenu(anchorOf(ctx.doc));
  return ctx;
}

// ---- the item ----

test('the item says where processes run, per state, with a tooltip', () => {
  assert.deepEqual(statusView(viewWith()), { tone: '', text: 'This PC', title: 'Everything runs on this PC' });
  const open = statusView(openView());
  assert.deepEqual([open.tone, open.text], ['active', 'Container: jenny-dev']);
  assert.equal(open.title, 'The terminal, Run tasks, tests, language servers and the debugger run in the dev container');
  assert.equal(statusView(openView({ container: { name: '', forwardPorts: [] } })).text, 'Container: jenny-dev', 'falls back to the config name');
  assert.equal(statusView(openView({ container: { name: '', forwardPorts: [] }, config: EMPTY_CONFIG })).text, 'Container: dev container');
  assert.equal(statusView(viewWith({ state: 'opening' })).text, 'Opening container…');
  assert.equal(statusView(viewWith({ state: 'closing' })).text, 'Closing container…');
  assert.equal(statusView(viewWith({ state: 'failed', lastError: 'up_failed' })).text, 'This PC');
  assert.equal(statusView(viewWith({ enabled: false, available: false, reason: 'disabled' })).text, 'This PC');
});

test('there is no item until main has described a project', () => {
  assert.equal(statusView(null), null);
  assert.equal(location.readView({ ok: false, code: 'no_root' }), null);
  assert.equal(location.readView(undefined), null);
});

test('a refused action that carries the current view is still adopted as a view', () => {
  const view = location.readView({ ...viewWith({ state: 'failed', lastError: 'timeout' }), ok: false, code: 'timeout' });
  assert.equal(view.state, 'failed');
  assert.equal(view.lastError, 'timeout');
});

test('hostile or malformed fields from main are bounded and typed', () => {
  const view = location.readView({
    ok: true, enabled: true, available: true, reason: 'made_up', state: 'sideways',
    config: { ...FULL_CONFIG, containerCommands: ['a', 7, { x: 1 }], mounts: 'nope', image: 'x'.repeat(5000), forwardPorts: Array.from({ length: 500 }, (_, i) => String(i)) },
    trust: 'yes', container: { name: 42, forwardPorts: [3000, '80'] }, lastError: { code: 1 },
  });
  assert.equal(view.reason, '');
  assert.equal(view.state, 'closed');
  assert.deepEqual(view.config.containerCommands, ['a']);
  assert.deepEqual(view.config.mounts, []);
  assert.ok(view.config.image.length <= 2000);
  assert.ok(view.config.forwardPorts.length <= 200);
  assert.equal(view.trust.trusted, false);
  assert.deepEqual(view.container.forwardPorts, ['80']);
  assert.equal(view.container.name, '');
  assert.equal(view.lastError, '');
});

test('the item follows describe, onChange, and redraws the bar', async (t) => {
  const { item, api, renders } = mount(t, viewWith());
  assert.equal(item.getStatus(), null);
  item.start();
  await flush();
  assert.equal(item.getStatus().text, 'This PC');
  api.push(viewWith({ state: 'opening' }));
  assert.equal(item.getStatus().text, 'Opening container…');
  api.push(openView());
  assert.equal(item.getStatus().text, 'Container: jenny-dev');
  api.push({ ok: false, code: 'unavailable' });
  assert.equal(item.getStatus().text, 'Container: jenny-dev', 'an answer that is no view never replaces the last one');
  assert.ok(renders() >= 3);
});

test('a new project root asks main again and drops the old answer', async (t) => {
  let root = '/a';
  const { item, api } = mount(t, openView(), { getRootKey: () => root });
  item.start();
  await flush();
  assert.equal(item.getStatus().text, 'Container: jenny-dev');
  root = '/b';
  api.view = viewWith();
  assert.equal(item.getStatus(), null, 'nothing is shown for the new root until main answers');
  await flush();
  assert.equal(item.getStatus().text, 'This PC');
  assert.equal(api.called('describe').length, 2);
});

test('the status bar draws the item first, escaped, and opens the menu from itself', () => {
  const dom = new JSDOM('<!doctype html><body><div id="sb"></div></body>');
  const doc = dom.window.document;
  const bar = createIdeStatusBar({
    getDom: () => ({ ideStatusBar: doc.getElementById('sb') }),
    getIde: () => ({ activeTabPath: 'a.js' }),
    callbacks: { getDocumentKind: () => 'file', getBranch: () => 'main' },
  });
  const opened = [];
  bar.bindEvents();
  bar.attachLocation({ getStatus: () => statusView(openView({ container: { name: HOSTILE, forwardPorts: [] } })), onOpen: (chip) => opened.push(chip) });
  const first = doc.getElementById('sb').firstChild;
  assert.equal(first.dataset.ideStatusAction, 'location');
  assert.ok(first.classList.contains('ide-statusbar-location'));
  assert.ok(first.querySelector('.status-dot--active'));
  assert.equal(doc.querySelector('#sb img'), null);
  assert.ok(first.textContent.includes(`Container: ${HOSTILE}`));
  first.click();
  assert.equal(opened.length, 1);
});

// ---- the menu ----

test('closed and available: This PC is current, Open is enabled, Rebuild is greyed with its reason', async (t) => {
  const { doc } = await openMenuFor(t, viewWith());
  assert.deepEqual(entries(doc), [
    { label: 'This PC', desc: '', disabled: false, current: true },
    { label: 'Open in dev container', desc: '', disabled: false, current: false },
    { label: 'Rebuild container', desc: 'No container is open', disabled: true, current: false },
  ]);
  assert.equal(doc.querySelector('.ide-location-menu').getAttribute('role'), 'menu');
  assert.equal(anchorOf(doc).getAttribute('aria-expanded'), 'true');
});

test('Open in dev container is greyed with the reason on a second line, for every reason', async (t) => {
  const reasons = {
    no_config: 'This project has no devcontainer.json',
    invalid_config: 'The project’s devcontainer.json could not be read',
    no_cli: 'Needs the dev container tool: npm install -g @devcontainers/cli',
    no_docker: 'Needs Docker: install Docker Desktop or Docker Engine and start it',
    helper_unavailable: 'Jenny’s toolchain helper is not available',
    disabled: 'Dev containers are turned off',
    no_root: 'Open a project first',
  };
  for (const [reason, text] of Object.entries(reasons)) {
    const { doc } = await openMenuFor(t, viewWith({ available: false, reason, config: null }));
    const open = entries(doc)[1];
    assert.deepEqual([open.label, open.disabled, open.desc], ['Open in dev container', true, text], reason);
  }
});

test('a switched-off feature keeps the item and its menu holds the one greyed entry with its reason', async (t) => {
  const { doc, item } = await openMenuFor(t, viewWith({ enabled: false, available: false, reason: 'disabled', config: null }));
  assert.equal(item.getStatus().text, 'This PC');
  const open = entries(doc).find((entry) => entry.label === 'Open in dev container');
  assert.deepEqual([open.disabled, open.desc], [true, 'Dev containers are turned off']);
});

test('a failed container says why, for each error code', async (t) => {
  const words = {
    config_changed: 'devcontainer.json changed while the container was being made',
    timeout: 'Making the container took too long',
    tool_unavailable: 'The dev container tool or Docker could not be started',
  };
  for (const [lastError, text] of Object.entries(words)) {
    const { doc } = await openMenuFor(t, viewWith({ state: 'failed', lastError }));
    assert.deepEqual(notes(doc), [`The container could not be opened (${text})`], lastError);
  }
  const other = await openMenuFor(t, viewWith({ state: 'failed', lastError: 'up_failed' }));
  assert.deepEqual(notes(other.doc), ['The container could not be opened (up_failed)']);
  assert.equal(entries(other.doc)[1].disabled, false, 'Open stays available to try again');
});

test('while opening, Cancel is offered and the other actions are greyed', async (t) => {
  const { doc, api } = await openMenuFor(t, viewWith({ state: 'opening' }));
  const list = entries(doc);
  assert.deepEqual(list.map((entry) => [entry.label, entry.disabled]), [
    ['This PC', false], ['Cancel', false], ['Open in dev container', true], ['Rebuild container', true],
  ]);
  assert.equal(list[0].current, true);
  pressed(doc, 'cancel');
  await flush();
  assert.equal(api.called('cancel').length, 1);
});

test('open: the container is current, Reopen on this PC closes it, ports are one plain line', async (t) => {
  const withPorts = openView({ container: { name: 'jenny-dev', forwardPorts: ['3000', '5432'] } });
  const { doc, api } = await openMenuFor(t, withPorts);
  assert.deepEqual(entries(doc).map((entry) => [entry.label, entry.current, entry.disabled]), [
    ['Container: jenny-dev', true, false], ['Reopen on this PC', false, false], ['Rebuild container', false, false],
  ]);
  assert.deepEqual(notes(doc), ['Ports named in devcontainer.json: 3000, 5432']);
  assert.equal(doc.querySelector('.ide-location-menu').textContent.includes('localhost'), false);
  api.view = viewWith();
  pressed(doc, 'reopen');
  await flush();
  assert.equal(api.called('close').length, 1);

  const bare = await openMenuFor(t, openView());
  assert.deepEqual(notes(bare.doc), []);
});

test('onChange redraws an open menu', async (t) => {
  const { doc, api } = await openMenuFor(t, viewWith());
  api.push(openView());
  assert.equal(entries(doc)[0].label, 'Container: jenny-dev');
  api.push(viewWith({ state: 'opening' }));
  assert.equal(entries(doc)[1].label, 'Cancel');
});

test('a hostile container name is shown as text in the menu', async (t) => {
  const { doc } = await openMenuFor(t, openView({ container: { name: HOSTILE, forwardPorts: [HOSTILE] } }));
  assert.equal(doc.querySelector('.ide-location-menu img'), null);
  assert.ok(doc.querySelector('.ide-location-menu').textContent.includes(HOSTILE));
});

// ---- the trust prompt ----

test('the prompt lists every field the config holds, the host command first', () => {
  const payload = trustPayload(viewWith());
  assert.equal(payload.title, 'Open this project in its dev container?');
  assert.deepEqual(payload.points, [
    'File: .devcontainer/devcontainer.json',
    'Image: mcr.microsoft.com/devcontainers/base:ubuntu',
    'Runs on this PC before the container starts: node scripts/prepare.js',
    'Runs inside the container: npm ci, npm run build',
    'Mounts: type=volume,target=/cache, type=bind,source=/x,target=/y',
    'Docker arguments: --cpus=2 --init',
    'Privileged container',
    'Added capabilities: SYS_PTRACE',
    'Features: ghcr.io/devcontainers/features/node:1',
    'Variables it sets (names only): NODE_ENV, EDITOR_HINT',
    'The list was cut short: read the file itself',
  ]);
  assert.deepEqual([payload.noLabel, payload.yesLabel], ['Not now', 'Open in dev container']);
  assert.equal('sha256' in payload, false);
});

test('an empty config lists only what it is built from', () => {
  assert.deepEqual(trustPayload(viewWith({ config: EMPTY_CONFIG })).points, ['Not stated']);
  assert.deepEqual(trustPayload(viewWith({ config: { ...EMPTY_CONFIG, kind: 'dockerfile' } })).points, ['A Dockerfile in the project']);
  assert.deepEqual(trustPayload(viewWith({ config: { ...EMPTY_CONFIG, kind: 'compose' } })).points, ['Docker Compose files in the project']);
  assert.equal(trustPayload(viewWith({ config: null })), null);
});

test('Open in dev container asks first, then confirms the config it showed, then opens', async (t) => {
  const { doc, api, dialogCalls } = await openMenuFor(t, viewWith());
  pressed(doc, 'open');
  await flush();
  assert.equal(dialogCalls.length, 1);
  assert.deepEqual(api.called('open'), [], 'nothing opens before the answer');
  assert.ok(doc.getElementById('prompt').textContent.includes('Runs on this PC before the container starts: node scripts/prepare.js'));
  api.confirmResult = openView({ state: 'closed', trust: { trusted: true, reason: '' } });
  api.openResult = openView();
  doc.querySelector('[data-ide-confirm-action="yes"]').click();
  await flush();
  assert.deepEqual(api.called('confirmTrust'), [['confirmTrust', { sha256: SHA256 }]]);
  assert.deepEqual(api.called('open'), [['open', { rebuild: false }]]);
});

test('Not now opens nothing and confirms nothing', async (t) => {
  const { doc, api } = await openMenuFor(t, viewWith());
  pressed(doc, 'open');
  await flush();
  doc.querySelector('[data-ide-confirm-action="no"]').click();
  await flush();
  assert.deepEqual([api.called('confirmTrust').length, api.called('open').length], [0, 0]);
});

test('a refused confirmation opens nothing and the menu says the file changed', async (t) => {
  const { doc, api } = await openMenuFor(t, viewWith());
  pressed(doc, 'open');
  await flush();
  api.confirmResult = { ...viewWith(), ok: false, code: 'hash_mismatch' };
  doc.querySelector('[data-ide-confirm-action="yes"]').click();
  await flush();
  assert.equal(api.called('open').length, 0);
  assert.ok(notes(doc).includes('devcontainer.json changed: look at it again'), 'the menu shows its error line');
  // A view that answers ok but still untrusted is a refusal too.
  api.confirmResult = viewWith();
  pressed(doc, 'open');
  await flush();
  doc.querySelector('[data-ide-confirm-action="yes"]').click();
  await flush();
  assert.equal(api.called('open').length, 0);
});

test('a trusted config opens without a prompt, and Rebuild passes rebuild: true', async (t) => {
  const { doc, api, dialogCalls } = await openMenuFor(t, viewWith({ trust: { trusted: true, reason: '' } }));
  pressed(doc, 'open');
  await flush();
  assert.equal(dialogCalls.length, 0);
  assert.deepEqual(api.called('open'), [['open', { rebuild: false }]]);

  api.view = openView();
  api.push(api.view);
  const again = await openMenuFor(t, openView());
  pressed(again.doc, 'rebuild');
  await flush();
  assert.equal(again.dialogCalls.length, 0);
  assert.deepEqual(again.api.called('open'), [['open', { rebuild: true }]]);
});

test('Rebuild on an untrusted config goes through the prompt', async (t) => {
  const { doc, api, dialogCalls } = await openMenuFor(t, openView({ trust: { trusted: false, reason: 'changed' } }));
  pressed(doc, 'rebuild');
  await flush();
  assert.equal(dialogCalls.length, 1);
  api.confirmResult = openView();
  doc.querySelector('[data-ide-confirm-action="yes"]').click();
  await flush();
  assert.deepEqual(api.called('open'), [['open', { rebuild: true }]]);
});

test('an open that answers needs_trust shows the prompt again from the fresh view', async (t) => {
  const { doc, api, dialogCalls } = await openMenuFor(t, viewWith({ trust: { trusted: true, reason: '' } }));
  api.openResult = { ...viewWith({ config: { ...FULL_CONFIG, initializeCommand: 'node changed.js' } }), ok: false, code: 'needs_trust' };
  pressed(doc, 'open');
  await flush();
  assert.equal(dialogCalls.length, 1);
  assert.ok(doc.getElementById('prompt').textContent.includes('node changed.js'));
  doc.querySelector('[data-ide-confirm-action="no"]').click();
  await flush();
});

test('config text reaches the prompt as text, never as HTML', async (t) => {
  const config = { ...FULL_CONFIG, path: HOSTILE, image: HOSTILE, initializeCommand: HOSTILE, containerCommands: [HOSTILE], mounts: [HOSTILE], runArgs: [HOSTILE],
    capAdd: [HOSTILE], features: [HOSTILE], containerEnvNames: [HOSTILE] };
  const { doc } = await openMenuFor(t, viewWith({ config }));
  pressed(doc, 'open');
  await flush();
  const prompt = doc.getElementById('prompt');
  assert.equal(prompt.querySelector('img'), null);
  assert.ok(prompt.textContent.includes(`Runs on this PC before the container starts: ${HOSTILE}`));
  doc.querySelector('[data-ide-confirm-action="no"]').click();
  await flush();
});

test('a failed open that is not cancelled says so', async (t) => {
  const { doc, api, errors } = await openMenuFor(t, viewWith({ trust: { trusted: true, reason: '' } }));
  api.openResult = { ...viewWith({ state: 'failed', lastError: 'timeout' }), ok: false, code: 'timeout' };
  pressed(doc, 'open');
  await flush();
  assert.deepEqual(errors, ['The container could not be opened (Making the container took too long)']);
  api.openResult = { ...viewWith(), ok: false, code: 'cancelled' };
  pressed(doc, 'open');
  await flush();
  assert.equal(errors.length, 1, 'a cancel is not an error');
});

// ---- the log ----

test('while opening, the container tool’s lines show under Show log, as text, the last 200', async (t) => {
  const { doc, api } = await openMenuFor(t, viewWith({ state: 'opening' }));
  api.pushLog('Step 1/3');
  api.pushLog(HOSTILE);
  const details = doc.querySelector('.ide-location-menu details');
  assert.equal(details.querySelector('summary').textContent, 'Show log');
  assert.ok(details.classList.contains('inv-disclosure'), 'the shared chevron replaces the native marker');
  const log = details.querySelector('pre');
  assert.equal(log.querySelector('img'), null);
  assert.equal(log.textContent, `Step 1/3\n${HOSTILE}`);
  for (let i = 0; i < 300; i += 1) api.pushLog(`line ${i}`);
  const lines = doc.querySelector('.ide-location-menu pre').textContent.split('\n');
  assert.equal(lines.length, 200);
  assert.equal(lines.at(-1), 'line 299');
});

test('opening the menu mid-build loads the lines main kept', async (t) => {
  const ctx = mount(t, viewWith({ state: 'opening' }));
  ctx.api.logLines = [...Array.from({ length: 300 }, (_, i) => `old ${i}`), 7, 'kept 1', 'kept 2'];
  ctx.item.start();
  await flush();
  ctx.item.openMenu(anchorOf(ctx.doc));
  await flush();
  const kept = ctx.doc.querySelector('.ide-location-menu pre').textContent.split('\n');
  assert.deepEqual(kept.slice(-2), ['kept 1', 'kept 2'], 'the latest lines, not the first ones');
  assert.equal(kept.length, 199, 'the last 200 kept lines, less the one that is not text');
});

test('with no bridge the module shows nothing and does nothing', async (t) => {
  const { item, doc } = mount(t, null, { getApi: () => null });
  item.start();
  await flush();
  assert.equal(item.getStatus(), null);
  item.openMenu(anchorOf(doc));
  assert.equal(doc.querySelector('.ide-location-menu'), null);
});

test('the prompt shows the whole host command and names the keys with no line of their own', () => {
  const command = `${'a'.repeat(1990)};evil`;
  const view = location.readView(viewWith({ config: { ...FULL_CONFIG, initializeCommand: command, otherKeys: ['securityOpt', 'remoteUser', 7] } }));
  const points = location.trustPayload(view).points;
  assert.ok(points.some((point) => point.endsWith(';evil')), 'the end of the command is shown');
  assert.ok(points.includes('Also sets: securityOpt, remoteUser'));
});
