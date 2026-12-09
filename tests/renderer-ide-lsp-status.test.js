// new-test-file: the Workspace IDE language-server status item, menu and question (row 224 C2), a new renderer module.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const lspStatus = require('../renderer/features/renderer-ide-lsp-status');
const actionButton = require('../renderer/inventory/action-button');
const popover = require('../renderer/inventory/popover');
const { createIdeConfirmDialog } = require('../renderer/features/renderer-ide-confirm-dialog');
const { createIdeStatusBar } = require('../renderer/features/renderer-ide-statusbar');

const { createIdeLspStatus, statusView, questionPayload } = lspStatus;
const HOSTILE = '<img src=x onerror=1>';

const server = (language, patch = {}) => ({
  language,
  state: 'ready',
  reason: '',
  found: true,
  code: '',
  label: { cpp: 'clangd', python: 'pyright', typescript: 'TypeScript 7.0', rust: 'rust-analyzer' }[language],
  version: { cpp: '23.1.0', python: '1.1.414', typescript: '7.0.2', rust: '' }[language],
  source: 'project',
  pullsDiagnostics: false,
  ...patch,
});

function describeWith(patch = {}, perLanguage = {}) {
  return {
    ok: true,
    enabled: true,
    trusted: true,
    languages: ['cpp', 'python', 'typescript', 'rust'].map((language) => server(language, perLanguage[language] || {})),
    ...patch,
  };
}

const view = (languageId, patch, perLanguage) => {
  const description = describeWith(patch, perLanguage);
  const byLanguage = Object.fromEntries(description.languages.map((entry) => [entry.language, entry]));
  return statusView({ enabled: description.enabled, trusted: description.trusted, byLanguage }, languageId);
};

test('every row of the state table gives its dot, words and title', () => {
  const py = (patch, top) => view('python', top, { python: patch });
  assert.deepEqual(py({}, { trusted: false }), {
    text: 'Python: waiting for you', tone: 'pending', disabled: false,
    title: 'Language tools are not allowed in this project yet. Click to see what would run.',
  });
  assert.deepEqual(py({ state: 'starting' }), { text: 'Python: starting…', tone: 'active', title: 'Starting pyright', disabled: false });
  assert.deepEqual(py({}), { text: 'Python · pyright', tone: 'ok', title: 'Ready. Click for every server in this project.', disabled: false });
  assert.deepEqual(py({ state: 'stopped', reason: 'idle' }), { text: 'Python · pyright', tone: 'muted', title: 'Resting. It starts again when you edit.', disabled: false });
  assert.deepEqual(py({ state: 'stopped', reason: 'crashed' }), { text: 'Python: restarting', tone: 'warn', title: 'pyright stopped unexpectedly. Trying again.', disabled: false });
  assert.deepEqual(py({ state: 'starting', reason: 'restarting' }), { text: 'Python: restarting', tone: 'warn', title: 'pyright stopped unexpectedly. Trying again.', disabled: false });
  assert.deepEqual(py({ state: 'off', reason: 'memory' }), { text: 'Python: stopped', tone: 'warn', title: 'pyright used more than 4 GB and was stopped. Click to restart it.', disabled: false });
  assert.deepEqual(py({ state: 'off', reason: 'crash_limit' }), { text: 'Python: stopped', tone: 'error', title: 'pyright stopped three times. Click to restart it.', disabled: false });
  assert.deepEqual(py({ state: 'off', reason: 'start_failed' }), { text: 'Python: stopped', tone: 'error', title: 'pyright did not start. Click for details.', disabled: false });
  assert.deepEqual(view('cpp', {}, { cpp: { found: false, code: 'not_found', label: '', state: 'off', reason: 'not_found' } }),
    { text: 'C++: no server', tone: 'muted', title: 'No clangd found on this PC or in the project environment.', disabled: false });
  assert.deepEqual(view('javascript', {}), { text: 'JavaScript · TypeScript 7.0', tone: 'ok', title: 'This project’s TypeScript server checks this file.', disabled: false });
  assert.deepEqual(view('typescript', {}, { typescript: { found: false, code: 'not_found', label: '' } }),
    { text: 'TypeScript · built-in', tone: 'muted', title: 'The editor’s built-in checker. It sees open files only.', disabled: false });
  assert.deepEqual(view('python', { enabled: false }),
    { text: 'Language tools: off', tone: 'muted', title: 'Turned off (JENNY_ENABLE_IDE_LSP=0)', disabled: true });
});

test('the memory limit in the title follows the language', () => {
  const title = (languageId, language) => view(languageId, {}, { [language]: { state: 'off', reason: 'memory' } }).title;
  assert.match(title('c', 'cpp'), /^clangd used more than 2 GB/);
  assert.match(title('typescriptreact', 'typescript'), /^TypeScript 7\.0 used more than 2 GB/);
  assert.match(title('rust', 'rust'), /^rust-analyzer used more than 3 GB/);
});

test('the language word follows the Monaco id, and another language shows no item', () => {
  assert.equal(view('c', {}).text, 'C · clangd');
  assert.equal(view('cpp', {}).text, 'C++ · clangd');
  assert.equal(view('typescript', {}).text, 'TypeScript · TypeScript 7.0');
  assert.equal(view('javascriptreact', {}).text, 'JavaScript · TypeScript 7.0');
  assert.equal(view('rust', {}).text, 'Rust · rust-analyzer');
  assert.equal(view('markdown', {}), null);
  assert.equal(view('json', {}), null);
  assert.equal(statusView(null, 'python'), null);
});

// ---- the controller ----

function fakeApi(description) {
  const calls = [];
  let listener = null;
  const api = {
    calls,
    description,
    confirmResult: null,
    forgetResult: null,
    restartResult: null,
    describe: async () => { calls.push(['describe']); return api.description; },
    confirm: async () => { calls.push(['confirm']); return api.confirmResult || api.description; },
    forget: async () => { calls.push(['forget']); return api.forgetResult || api.description; },
    restart: async (payload) => { calls.push(['restart', payload]); return api.restartResult || api.description; },
    onEvent: (next) => { listener = next; return () => { listener = null; }; },
    push: (event) => listener && listener(event),
    called: (name) => calls.filter(([called]) => called === name),
  };
  return api;
}

function mount(t, description, extra = {}) {
  const dom = new JSDOM(
    '<!doctype html><body><div id="shell"><div id="stage"></div><div id="bar"><button data-ide-status-action="lsp" aria-haspopup="dialog">lsp</button></div></div></body>',
    { pretendToBeVisual: true },
  );
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const api = fakeApi(description);
  const dialogCalls = [];
  const dialogAnswers = [];
  const errors = [];
  const settings = [];
  let renders = 0;
  const ctx = { languageId: 'python' };
  const lsp = createIdeLspStatus({
    getDom: () => ({ ideShell: doc.getElementById('shell'), ideStatusBar: doc.getElementById('bar') }),
    getApi: () => api,
    getConfirmDialog: () => ({
      accept: (payload) => { dialogCalls.push(payload); return Promise.resolve(dialogAnswers.length ? dialogAnswers.shift() : false); },
    }),
    popover,
    actionButton,
    getActiveLanguageId: () => ctx.languageId,
    openServerSettings: () => settings.push('open'),
    requestStatusRender: () => { renders += 1; },
    showError: (message) => errors.push(message),
    ...extra,
  });
  t.after(() => lsp.dispose());
  return { doc, api, lsp, ctx, dialogCalls, dialogAnswers, errors, settings, renders: () => renders };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
const itemOf = (doc) => doc.querySelector('[data-ide-status-action="lsp"]');
const menuOf = (doc) => doc.querySelector('.ide-lsp-menu');
const rowsOf = (doc) => [...menuOf(doc).querySelectorAll('.ide-lsp-row')].map((row) => row.dataset.ideLspLanguage);

test('nothing shows until main has described the project; a status event re-renders the item', async (t) => {
  const { lsp, api, renders } = mount(t, describeWith());
  assert.equal(lsp.getStatus(), null);
  lsp.start();
  await flush();
  assert.equal(lsp.getStatus().text, 'Python · pyright');
  const before = renders();
  api.push({ type: 'status', language: 'python', state: 'off', reason: 'memory' });
  assert.deepEqual([lsp.getStatus().tone, lsp.getStatus().text], ['warn', 'Python: stopped']);
  assert.ok(renders() > before);
  api.push({ type: 'status', language: 'python', state: 'stopped', reason: 'idle' });
  assert.equal(lsp.getStatus().tone, 'muted');
  api.push({ type: 'diagnostics', language: 'python' });
  api.push({ type: 'status', language: 'unknown', state: 'ready', reason: '' });
  assert.equal(lsp.getStatus().tone, 'muted');
});

test('a file in a language that was not described asks main once', async (t) => {
  const { lsp, api, ctx } = mount(t, describeWith());
  ctx.languageId = 'markdown';
  lsp.start();
  await flush();
  assert.equal(lsp.getStatus(), null);
  assert.equal(api.called('describe').length, 1, 'no server language: nothing more to ask');
  api.description = { ok: true, enabled: true, trusted: true, languages: [server('python')] };
  await lsp.refresh();
  ctx.languageId = 'rust';
  assert.equal(lsp.getStatus(), null, 'rust is missing from the description');
  await flush();
  assert.equal(api.called('describe').length, 3, 'asked once for rust');
  assert.equal(lsp.getStatus(), null);
  await flush();
  assert.equal(api.called('describe').length, 3, 'and not again');
});

test('the question opens on a click only while untrusted and something is found, never on its own', async (t) => {
  const { lsp, doc, api, dialogCalls, renders } = mount(t, describeWith({ trusted: false }));
  lsp.start();
  await flush();
  api.push({ type: 'status', language: 'python', state: 'stopped', reason: 'needs_trust' });
  await flush();
  assert.deepEqual(dialogCalls, [], 'start, describe and status events never ask');
  assert.ok(renders() > 0);
  lsp.openMenu(itemOf(doc));
  await flush();
  assert.equal(dialogCalls.length, 1);
  assert.equal(menuOf(doc), null, 'the question replaces the menu');

  // Trusted: the menu. Untrusted with nothing found: the menu too.
  api.description = describeWith({ trusted: true });
  await lsp.refresh();
  lsp.openMenu(itemOf(doc));
  assert.equal(dialogCalls.length, 1);
  assert.equal(menuOf(doc).hidden, false);
});

test('untrusted with nothing found opens the menu, not the question', async (t) => {
  const none = { found: false, code: 'not_found', label: '', source: '' };
  const { lsp, doc, dialogCalls } = mount(t, describeWith({ trusted: false }, { cpp: none, python: none, typescript: none, rust: none }));
  lsp.start();
  await flush();
  lsp.openMenu(itemOf(doc));
  assert.deepEqual(dialogCalls, []);
  assert.equal(menuOf(doc).hidden, false);
  assert.equal(menuOf(doc).querySelector('[data-ide-lsp-action="forget"]').disabled, true, 'greyed: nothing is allowed yet');
});

test('the question has the spec words, and one point per kind of source', () => {
  const state = {
    trusted: false,
    byLanguage: {
      cpp: server('cpp', { source: 'custom', label: 'clangd.exe' }),
      python: server('python'),
      typescript: server('typescript'),
      rust: server('rust', { source: 'path', version: '' }),
    },
  };
  const payload = questionPayload(state);
  assert.equal(payload.title, 'Let language tools run in this project?');
  assert.equal(payload.message, 'They give you errors as you type, hover, go to definition and rename. To do that they read every file in this project, and some run its code.');
  assert.deepEqual(payload.points, [
    'C and C++: the program you set, clangd.exe',
    'Python: pyright 1.1.414, this project’s own copy in node_modules',
    'TypeScript and JavaScript: TypeScript 7.0.2’s server, this project’s own copy',
    'Rust: rust-analyzer from your PATH. It builds the project’s build scripts and macros, in target\\rust-analyzer',
  ]);
  assert.equal(payload.footnote, 'This covers the whole project and any debugger you start in it. It is not asked again when the project updates these tools. Forget it from the language menu.');
  assert.deepEqual([payload.noLabel, payload.yesLabel], ['Not now', 'Allow']);

  const other = questionPayload({
    trusted: false,
    byLanguage: {
      cpp: server('cpp', { found: false, code: 'not_found', source: '' }),
      python: server('python', { source: 'path' }),
      typescript: server('typescript', { label: 'typescript-language-server', version: '5.0.0' }),
      rust: server('rust', { found: false, code: 'node_not_found', source: '' }),
    },
  });
  assert.equal(other.points[0], 'C and C++: no clangd found, so nothing runs for these');
  assert.equal(other.points[1], 'Python: pyright from your PATH');
  assert.equal(other.points[2], 'TypeScript and JavaScript: typescript-language-server 5.0.0, this project’s own copy in node_modules');
  assert.equal(other.points[3], 'Rust: rust-analyzer was found but Node.js was not, so nothing runs for these');
  const missing = (language, code) => questionPayload({ trusted: false, byLanguage: { [language]: server(language, { found: false, code, source: '' }) } }).points[0];
  assert.equal(missing('python', 'not_found'), 'Python: no pyright found, so nothing runs for these');
  assert.equal(missing('typescript', 'not_found'), 'TypeScript and JavaScript: no TypeScript server found, so nothing runs for these');
  assert.equal(missing('rust', 'not_found'), 'Rust: no rust-analyzer found, so nothing runs for these');
  assert.equal(missing('rust', 'disabled'), undefined);
});

test('Allow calls confirm and adopts the answer; Not now changes nothing', async (t) => {
  const { lsp, api, dialogAnswers, errors } = mount(t, describeWith({ trusted: false }));
  lsp.start();
  await flush();
  assert.equal(lsp.getStatus().text, 'Python: waiting for you');

  dialogAnswers.push(false);
  assert.equal(await lsp.openQuestion(), false);
  assert.deepEqual(api.called('confirm'), []);
  assert.equal(lsp.getStatus().text, 'Python: waiting for you');

  api.confirmResult = describeWith({ trusted: true }, { python: { state: 'starting' } });
  dialogAnswers.push(true);
  assert.equal(await lsp.openQuestion(), true);
  assert.equal(api.called('confirm').length, 1);
  assert.equal(lsp.getStatus().text, 'Python: starting…');
  assert.deepEqual(errors, []);
});

test('onConfirmed runs once after Allow is recorded, never after Not now or a refusal', async (t) => {
  let confirmed = 0;
  const { lsp, api, dialogAnswers } = mount(t, describeWith({ trusted: false }), { onConfirmed: () => { confirmed += 1; } });
  lsp.start();
  await flush();
  dialogAnswers.push(false);
  await lsp.openQuestion();
  api.confirmResult = { ok: false, code: 'no_root' };
  dialogAnswers.push(true);
  await lsp.openQuestion();
  assert.equal(confirmed, 0);
  api.confirmResult = describeWith({ trusted: true });
  dialogAnswers.push(true);
  assert.equal(await lsp.openQuestion(), true);
  assert.equal(confirmed, 1);
});

test('a refused Allow shows why and keeps the old description', async (t) => {
  const { lsp, api, dialogAnswers, errors } = mount(t, describeWith({ trusted: false }));
  lsp.start();
  await flush();
  api.confirmResult = { ok: false, code: 'no_root' };
  dialogAnswers.push(true);
  assert.equal(await lsp.openQuestion(), false);
  assert.deepEqual(errors, ['Open a project folder first.']);
  assert.equal(lsp.getStatus().text, 'Python: waiting for you');
});

test('the real confirm dialog shows a hostile label as text', async (t) => {
  const dom = new JSDOM('<!doctype html><body><div id="stage"></div></body>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const dialog = createIdeConfirmDialog({
    document: doc,
    actionButton,
    helpOverlayFactory: () => ({
      open(config) { doc.getElementById('stage').insertAdjacentHTML('beforeend', `<div id="prompt">${config.bodyHtml}</div>`); },
      close() { doc.getElementById('prompt')?.remove(); },
    }),
  });
  const api = fakeApi(describeWith({ trusted: false }, { python: { label: HOSTILE, version: '"><b>1</b>' } }));
  const lsp = createIdeLspStatus({ getApi: () => api, getConfirmDialog: () => dialog, popover, actionButton, getActiveLanguageId: () => 'python' });
  t.after(() => lsp.dispose());
  lsp.start();
  await flush();
  const asked = lsp.openQuestion();
  await flush();
  const prompt = doc.getElementById('prompt');
  assert.equal(prompt.querySelector('img'), null);
  assert.equal(prompt.querySelector('b'), null);
  assert.ok(prompt.textContent.includes(HOSTILE));
  doc.querySelector('[data-ide-confirm-action="no"]').click();
  assert.equal(await asked, false);
});

test('the menu lists the active language first, then the fixed order, with words and a Restart for a stopped server', async (t) => {
  const { lsp, doc, ctx, api } = mount(t, describeWith({}, {
    python: { state: 'off', reason: 'memory' },
    rust: { state: 'stopped', reason: 'idle', version: '' },
    cpp: { found: false, code: 'not_found', label: '', source: '' },
  }));
  ctx.languageId = 'rust';
  lsp.start();
  await flush();
  lsp.openMenu(itemOf(doc));
  const menu = menuOf(doc);
  assert.equal(menu.hidden, false);
  assert.equal(menu.getAttribute('aria-label'), 'Language servers');
  assert.equal(menu.querySelector('.ide-picker-name').textContent, 'Language servers');
  assert.equal(menu.querySelector('.ide-picker-path').textContent, 'this project');
  assert.deepEqual(rowsOf(doc), ['rust', 'cpp', 'python', 'typescript']);
  const rowText = (language) => menu.querySelector(`.ide-lsp-row[data-ide-lsp-language="${language}"]`);
  assert.equal(rowText('rust').querySelector('.ide-lsp-row-state').textContent, 'rust-analyzer · resting: starts when you open a Rust file');
  assert.equal(rowText('rust').querySelector('.status-dot--muted') !== null, true);
  assert.equal(rowText('python').querySelector('.ide-lsp-row-state').textContent, 'pyright · stopped: used more than 4 GB');
  assert.ok(rowText('python').querySelector('.status-dot--warn'));
  assert.equal(rowText('python').querySelector('[data-ide-lsp-action="restart"]').textContent, 'Restart');
  assert.equal(rowText('typescript').querySelector('.ide-lsp-row-state').textContent, 'TypeScript 7.0 · ready');
  assert.equal(rowText('typescript').querySelector('[data-ide-lsp-action="restart"]'), null);
  assert.equal(rowText('cpp').querySelector('.ide-lsp-row-state').textContent, 'no server found');
  assert.ok(rowText('cpp').classList.contains('ide-lsp-row--off'));
  assert.equal(rowText('cpp').querySelector('.ide-lsp-row-why').textContent,
    'Looked on your PATH and in the project environment. Install LLVM (it includes clangd), or set its path.');
  assert.deepEqual([...menu.querySelectorAll('.ide-confirm-actions button')].map((b) => b.textContent), ['Forget permission', 'Server paths…']);
  assert.equal(api.called('describe').length, 2, 'it refreshes when it opens');
});

test('the menu words for the other states, the install hints and the TypeScript built-in checker', async (t) => {
  const words = {};
  const hints = {};
  const none = (code) => ({ found: false, code, label: '', source: '' });
  const { lsp, doc, api } = mount(t, describeWith({}, {
    cpp: { state: 'off', reason: 'crash_limit' },
    python: none('not_found'),
    typescript: none('not_found'),
    rust: none('not_found'),
  }));
  lsp.start();
  await flush();
  lsp.openMenu(itemOf(doc));
  for (const row of menuOf(doc).querySelectorAll('.ide-lsp-row')) {
    words[row.dataset.ideLspLanguage] = row.querySelector('.ide-lsp-row-state').textContent;
    hints[row.dataset.ideLspLanguage] = row.querySelector('.ide-lsp-row-why')?.textContent || null;
  }
  assert.equal(words.cpp, 'clangd · stopped three times');
  assert.equal(words.typescript, 'built-in checker');
  assert.equal(hints.typescript, null);
  assert.ok(menuOf(doc).querySelector('[data-ide-lsp-language="typescript"] .status-dot--muted'));
  assert.equal(hints.python, 'Looked on your PATH and in the project environment. Install pyright (npm install -g pyright, or pip install pyright), or set its path.');
  assert.equal(hints.rust, 'Looked on your PATH and in the project environment. Run rustup component add rust-analyzer, or set its path.');

  api.description = describeWith({}, {
    python: { found: false, code: 'node_not_found', label: 'pyright', source: '' },
    cpp: { state: 'off', reason: 'start_failed' },
  });
  await lsp.refresh();
  const py = menuOf(doc).querySelector('[data-ide-lsp-language="python"]');
  assert.equal(py.querySelector('.ide-lsp-row-why').textContent, 'pyright was found but Node.js was not. Install Node.js or set its path.');
  assert.equal(menuOf(doc).querySelector('[data-ide-lsp-language="cpp"] .ide-lsp-row-state').textContent, 'clangd · stopped: did not start');
});

test('Restart asks main for that language and the open menu follows the answer', async (t) => {
  const { lsp, doc, api, errors } = mount(t, describeWith({}, { python: { state: 'off', reason: 'memory' } }));
  lsp.start();
  await flush();
  lsp.openMenu(itemOf(doc));
  await flush();
  api.description = describeWith();
  menuOf(doc).querySelector('[data-ide-lsp-action="restart"]').click();
  await flush();
  assert.deepEqual(api.called('restart'), [['restart', { language: 'python' }]]);
  assert.equal(menuOf(doc).querySelector('[data-ide-lsp-action="restart"]'), null);
  assert.equal(lsp.getStatus().text, 'Python · pyright');
  assert.deepEqual(errors, []);

  api.restartResult = { ok: false, code: 'unavailable' };
  api.description = describeWith({}, { python: { state: 'off', reason: 'memory' } });
  await lsp.refresh();
  menuOf(doc).querySelector('[data-ide-lsp-action="restart"]').click();
  await flush();
  assert.deepEqual(errors, ['Language tools are not available right now.']);
});

test('Forget permission asks main and closes the menu; Server paths opens Settings', async (t) => {
  const { lsp, doc, api, settings } = mount(t, describeWith());
  lsp.start();
  await flush();
  lsp.openMenu(itemOf(doc));
  api.forgetResult = describeWith({ trusted: false });
  menuOf(doc).querySelector('[data-ide-lsp-action="forget"]').click();
  await flush();
  assert.equal(api.called('forget').length, 1);
  assert.equal(menuOf(doc).hidden, true);
  assert.equal(lsp.getStatus().text, 'Python: waiting for you');

  api.description = describeWith();
  await lsp.refresh();
  lsp.openMenu(itemOf(doc));
  menuOf(doc).querySelector('[data-ide-lsp-action="paths"]').click();
  assert.deepEqual(settings, ['open']);
  assert.equal(menuOf(doc).hidden, true);
});

test('Escape closes the menu and returns focus to the item, and a second click closes it too', async (t) => {
  const { lsp, doc } = mount(t, describeWith());
  lsp.start();
  await flush();
  lsp.openMenu(itemOf(doc));
  const menu = menuOf(doc);
  assert.equal(itemOf(doc).getAttribute('aria-expanded'), 'true');
  menu.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(menu.hidden, true);
  assert.equal(doc.activeElement, itemOf(doc));
  lsp.openMenu(itemOf(doc));
  assert.equal(menu.hidden, false);
  lsp.openMenu(itemOf(doc));
  assert.equal(menu.hidden, true);
});

test('with the feature off the item does nothing, and server strings never become markup', async (t) => {
  const off = mount(t, describeWith({ enabled: false }));
  off.lsp.start();
  await flush();
  off.lsp.openMenu(itemOf(off.doc));
  assert.equal(menuOf(off.doc), null);
  assert.deepEqual(off.dialogCalls, []);

  const hostile = mount(t, describeWith({}, { python: { label: HOSTILE, state: 'off', reason: 'memory' }, rust: { found: false, code: 'node_not_found', label: HOSTILE, source: '' } }));
  hostile.lsp.start();
  await flush();
  hostile.lsp.openMenu(itemOf(hostile.doc));
  assert.equal(menuOf(hostile.doc).querySelector('img'), null);
  assert.ok(menuOf(hostile.doc).textContent.includes(HOSTILE));
});

test('a missing or failing bridge leaves the item hidden', async (t) => {
  const { lsp } = mount(t, null, { getApi: () => null });
  lsp.start();
  await flush();
  assert.equal(lsp.getStatus(), null);
  const broken = mount(t, null, { getApi: () => ({ describe: async () => { throw new Error('gone'); } }) });
  broken.lsp.start();
  await flush();
  assert.equal(broken.lsp.getStatus(), null);
});

// ---- the status bar ----

test('the item the module feeds the status bar sits before the language segment and opens from the click', async (t) => {
  const dom = new JSDOM('<!doctype html><body><div id="shell"><div id="sb"></div></div></body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const statusBar = createIdeStatusBar({
    getDom: () => ({ ideStatusBar: doc.getElementById('sb'), ideBreadcrumbs: null, ideShell: doc.getElementById('shell') }),
    getIde: () => ({ activeTabPath: 'a.py', wordWrap: 'off' }),
    callbacks: {
      getCursorInfo: () => ({ lineNumber: 1, column: 1, selectedChars: 0 }),
      getActiveLanguageId: () => 'python',
      getDocumentKind: () => 'file',
      isDiffTab: () => false,
    },
  });
  statusBar.bindEvents();
  const api = fakeApi(describeWith());
  const lsp = createIdeLspStatus({
    getDom: () => ({ ideShell: doc.getElementById('shell'), ideStatusBar: doc.getElementById('sb') }),
    getApi: () => api,
    popover,
    actionButton,
    getActiveLanguageId: () => 'python',
    requestStatusRender: () => statusBar.render(),
  });
  t.after(() => lsp.dispose());
  statusBar.attachLsp({ getStatus: () => lsp.getStatus(), onOpen: (chip) => lsp.openMenu(chip) });
  const bar = doc.getElementById('sb');
  assert.equal(bar.querySelector('[data-ide-status-action="lsp"]'), null, 'no item before main answers');
  lsp.start();
  await flush();
  const item = bar.querySelector('[data-ide-status-action="lsp"]');
  assert.equal(item.textContent, 'Python · pyright');
  const actions = [...bar.querySelectorAll('[data-ide-status-action]')].map((el) => el.dataset.ideStatusAction);
  assert.equal(actions.indexOf('lsp'), actions.indexOf('language') - 1);
  item.click();
  const menu = doc.querySelector('.ide-lsp-menu');
  assert.equal(menu.hidden, false);
  // A status event redraws the item; the open menu and the live item follow.
  api.push({ type: 'status', language: 'python', state: 'off', reason: 'crash_limit' });
  assert.equal(bar.querySelector('[data-ide-status-action="lsp"]').textContent, 'Python: stopped');
  assert.ok(menu.querySelector('[data-ide-lsp-action="restart"]'));
});
