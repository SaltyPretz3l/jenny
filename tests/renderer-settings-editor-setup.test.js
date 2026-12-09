'use strict';
// new-test-file: new surface, the Settings > Editor group "Tools on this PC" (renderer-settings-editor-setup.js); the section test file is near its line budget.

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');

const editorSection = require('../renderer/shell/renderer-settings-editor-section');
const setupGroup = require('../renderer/shell/renderer-settings-editor-setup');
const toolHints = require('../renderer/features/renderer-ide-tool-hints');
const ideState = require('../renderer/features/renderer-ide-state');
const { withGlobalsAsync, makeContainer, flush, listen } = require('./helpers/settings-editor-section-harness');

const IDS = ['pyright', 'debugpy', 'docker', 'devcontainer', 'node', 'clangd', 'rust-analyzer', 'typescript', 'lldb-dap', 'gdb', 'cmake', 'ninja', 'compiler', 'helper'];
const NEEDS_NODE = new Set(['pyright', 'devcontainer', 'typescript']);
const hints = (id) => toolHints.toolHint(id, 'win32');
const GROUP = '[data-editor-group="setup"]';
const ROW = (id) => `[data-tool="${id}"]`;

function tool(id, extra) {
  return { id, kind: 'k', found: false, where: '', version: '', source: '', needs: NEEDS_NODE.has(id) ? 'node' : '', uses: false, ...extra };
}
// A describe() answer: every tool missing unless `over` says otherwise.
function answer(over, project) {
  return { ok: true, enabled: true, project: project || { open: true, name: 'weather-api' }, tools: IDS.map((id) => tool(id, over && over[id])) };
}
const read = (raw) => setupGroup.readData(raw);

// Section bound over fakes: workspaceSetup.describe, the clipboard and the preference IPC.
async function mount({ describe, noApi, platform = 'win32' } = {}) {
  const { dom, container } = makeContainer();
  globalThis.window = dom.window;
  const written = [];
  let calls = 0;
  const shell = { platform, workspaceIde: { async getState() { return {}; }, async updateSettings(patch) { return { updated: true, ...patch }; } } };
  if (!noApi) shell.workspaceSetup = { describe() { calls += 1; return Promise.resolve().then(() => (typeof describe === 'function' ? describe(calls) : describe)); } };
  dom.window.jennyShell = shell;
  Object.defineProperty(dom.window.navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { written.push(text); } } });
  const state = { ui: { ide: ideState.createIdeUiState() } };
  const render = () => editorSection.renderEditorSection({ container, ide: state.ui.ide });
  render();
  editorSection.bindEditorSection({ container, state, renderSettings: render, registerListener: listen });
  await flush();
  return { dom, container, written, calls: () => calls, group: () => container.querySelector(GROUP) };
}

test('summaryView: the four lines, the singular, and the pending line', () => {
  const text = (html) => html.replace(/<[^>]+>/g, '');
  const amber = setupGroup.summaryView(read(answer({ pyright: { uses: true }, debugpy: { uses: true }, docker: { uses: true, found: true } })));
  assert.equal(text(amber), 'weather-api can use 2 tools that are not on this PC: pyright, debugpy.');
  assert.match(amber, /<p class="setup-summary" aria-live="polite">/);
  assert.match(amber, /<span class="status-dot status-dot--warn" aria-hidden="true"><\/span>/);
  const one = setupGroup.summaryView(read(answer({ pyright: { uses: true } })));
  assert.equal(text(one), 'weather-api can use 1 tool that is not on this PC: pyright.');
  const green = setupGroup.summaryView(read(answer({ pyright: { uses: true, found: true } })));
  assert.equal(text(green), 'weather-api has everything it can use.');
  assert.match(green, /status-dot--ok/);
  const noProject = setupGroup.summaryView(read(answer({ node: { found: true }, helper: { found: true } }, { open: false, name: '' })));
  assert.equal(text(noProject), 'No project is open, so this lists everything. 2 of 14 found.');
  assert.match(noProject, /status-dot--muted/);
  const pending = setupGroup.summaryView(null);
  assert.equal(text(pending), 'Looking for tools on this PC…');
  assert.match(pending, /status-dot--pending/);
  assert.equal(text(setupGroup.summaryView(Object.assign(read(answer()), { checking: true }))), 'Looking for tools on this PC…');
});

test('summaryView escapes and caps the project name', () => {
  const hostile = setupGroup.summaryView(read(answer({ pyright: { uses: true } }, { open: true, name: '<img src=x onerror=1>' })));
  assert.equal(hostile.includes('<img'), false);
  assert.ok(hostile.includes('&lt;img'));
  const long = setupGroup.summaryView(read(answer({ pyright: { uses: true } }, { open: true, name: 'p'.repeat(200) })));
  assert.ok(long.includes('p'.repeat(80)) && !long.includes('p'.repeat(81)));
});

test('rowView: found, missing and checking states', () => {
  const data = read(answer({ pyright: { uses: true, found: true, where: 'C:\\npm\\pyright', version: '1.1.390' }, debugpy: { uses: true } }));
  const found = setupGroup.rowView(data.tools[0], data, hints);
  assert.match(found, /class="settings-field settings-field--row setup-row"/);
  assert.match(found, /data-tool="pyright" data-status="found" data-relevant="true"/);
  assert.match(found, /status-dot--ok/);
  assert.match(found, /<span class="setup-row-for">Python errors, hover and go to definition<\/span>/);
  assert.match(found, /<p class="settings-field-help setup-row-where" title="C:\\npm\\pyright · 1\.1\.390">C:\\npm\\pyright · 1\.1\.390<\/p>/);
  assert.equal(found.includes('setup-command'), false);

  const missing = setupGroup.rowView(data.tools[1], data, hints);
  assert.match(missing, /data-status="missing"/);
  assert.match(missing, /status-dot--warn/);
  assert.match(missing, /<p class="settings-field-help">Not found\. Install it into this project’s Python\.<\/p>/);
  assert.match(missing, /<div class="setup-command"><code>python -m pip install debugpy<\/code><button[^>]*data-action="setup-copy"[^>]*data-setup-copy="debugpy"[^>]*>Copy<\/button><\/div>/);

  const checking = setupGroup.rowView(data.tools[1], Object.assign({}, data, { checking: true }), hints);
  assert.match(checking, /data-status="checking"/);
  assert.match(checking, /status-dot--pending/);
  assert.match(checking, /<p class="settings-field-help">Checking…<\/p>/);
  assert.equal(checking.includes('Not found'), false);
  assert.equal(checking.includes('setup-command'), false);
});

test('rowView: a missing tool the project does not use is grey and marked not relevant; gdb and the helper show a note and no command', () => {
  const data = read(answer({ pyright: { uses: true } }));
  const clangd = setupGroup.rowView(data.tools.find((t) => t.id === 'clangd'), data, hints);
  assert.match(clangd, /data-relevant="false"/);
  assert.match(clangd, /status-dot--muted/);
  const gdb = setupGroup.rowView(data.tools.find((t) => t.id === 'gdb'), data, hints);
  assert.equal(gdb.includes('setup-command'), false);
  assert.ok(gdb.includes('Install gdb 14 or later with your toolchain (MSYS2 or WSL), or use lldb-dap.'));
  const helper = setupGroup.rowView(data.tools.find((t) => t.id === 'helper'), data, hints);
  assert.equal(helper.includes('setup-command'), false);
  assert.ok(helper.includes('It ships with Jenny. Reinstall Jenny to put it back.'));
  // With no project every row is relevant.
  const none = read(answer({}, { open: false, name: '' }));
  assert.match(setupGroup.rowView(none.tools.find((t) => t.id === 'clangd'), none, hints), /data-relevant="true"/);
});

test('rowView: "Needs Node.js" only when Node.js is missing', () => {
  const without = read(answer({ pyright: { uses: true } }));
  const needs = 'Needs Node.js, which is also missing.';
  assert.ok(setupGroup.rowView(without.tools[0], without, hints).includes('Not found. ' + needs));
  const withNode = read(answer({ pyright: { uses: true }, node: { found: true, where: 'C:\\node.exe' } }));
  assert.equal(setupGroup.rowView(withNode.tools[0], withNode, hints).includes('Needs Node.js'), false);
  // A tool that does not need Node.js never says it.
  assert.equal(setupGroup.rowView(without.tools[1], without, hints).includes('Needs Node.js'), false);
});

test('rowView: the project prefix, the helper text and the plain "Found."', () => {
  const data = read(answer({
    debugpy: { uses: true, found: true, source: 'project', where: '.venv', version: '1.8.9' },
    typescript: { found: true, source: 'project' },
    cmake: { found: true },
    helper: { found: true, where: 'C:\\Jenny\\helper.exe' },
  }));
  const at = (id) => setupGroup.rowView(data.tools.find((t) => t.id === id), data, hints);
  assert.ok(at('debugpy').includes('>In this project: .venv · 1.8.9</p>'));
  assert.ok(at('typescript').includes('>Found.</p>'));
  assert.ok(at('cmake').includes('>Found.</p>'));
  assert.ok(at('helper').includes('>Part of Jenny</p>'));
  assert.equal(at('helper').includes('helper.exe'), false);
});

test('rowView escapes a hostile where and caps long strings', () => {
  const data = read(answer({ node: { found: true, where: '<img src=x onerror=1>' + 'w'.repeat(400), version: 'v'.repeat(100) } }));
  const html = setupGroup.rowView(data.tools.find((t) => t.id === 'node'), data, hints);
  assert.equal(html.includes('<img'), false);
  assert.ok(html.includes('&lt;img'));
  assert.equal(html.includes('w'.repeat(260)), false, 'where is capped at 260 characters in all');
  assert.equal(html.includes('v'.repeat(41)), false, 'version is capped at 40');
  assert.ok(html.includes('v'.repeat(40)));
});

test('readData keeps only known tools and drops a hostile answer', () => {
  assert.equal(read(null), null);
  assert.equal(read({ ok: false, code: 'x' }), null);
  assert.equal(read({ ok: true, enabled: false, project: { open: true, name: 'a' }, tools: [] }), null);
  const data = read({ ok: true, enabled: true, project: { open: true, name: 'a' }, tools: [tool('node'), { id: '<b>', found: true }, null, tool('node')] });
  assert.deepEqual(data.tools.map((t) => t.id), ['node']);
});

test('the group is first in the card and lists the rows under "This project uses" and a closed "Other tools" fold', async () => {
  await withGlobalsAsync(async () => {
    const found = { node: { found: true, where: 'C:\\node.exe' }, helper: { found: true } };
    const { container, group } = await mount({ describe: answer({ pyright: { uses: true }, debugpy: { uses: true }, ...found }) });
    assert.equal(container.firstElementChild, group(), 'the setup group is the first block of the card');
    assert.equal(group().querySelector('.settings-group-heading').textContent, 'Tools on this PC');
    assert.equal(group().querySelector('#settingsEditorSetupHeading').getAttribute('tabindex'), '-1');
    assert.equal(group().getAttribute('aria-labelledby'), 'settingsEditorSetupHeading');
    assert.equal(group().querySelector('.settings-group-copy').textContent,
      'What the Workspace can use for code, debugging, builds and containers. Jenny finds these on your PC and never downloads one: to add a tool, run its command in a terminal, then press Check again.');
    assert.equal(group().querySelector('.setup-summary').textContent, 'weather-api can use 2 tools that are not on this PC: pyright, debugpy.');
    assert.equal(group().querySelector('h5.setup-subheading').textContent, 'This project uses');
    const mine = [...group().querySelectorAll('.setup-list > .setup-row')].map((row) => row.getAttribute('data-tool'));
    assert.deepEqual(mine, ['pyright', 'debugpy']);
    const fold = group().querySelector('details.settings-fold.setup-other');
    assert.equal(fold.open, false);
    assert.equal(fold.querySelector('summary').firstChild.textContent.trim(), 'Other tools');
    assert.equal(fold.querySelector('.settings-fold-count').textContent, '12 · 10 not found');
    assert.equal(fold.querySelectorAll('.setup-row').length, 12);
    assert.equal(group().querySelector('.settings-actions [data-action="setup-recheck"]').textContent, 'Check again');
  });
});

test('the fold count drops "not found" when nothing in it is missing, and its open state survives a repaint', async () => {
  await withGlobalsAsync(async () => {
    const over = {};
    IDS.forEach((id) => { over[id] = { found: true, uses: id === 'pyright' }; });
    const { container, dom, group } = await mount({ describe: answer(over) });
    assert.equal(group().querySelector('.settings-fold-count').textContent, '13');
    group().querySelector('details.setup-other').open = true;
    editorSection.renderEditorSection({ container, ide: ideState.createIdeUiState() });
    assert.equal(group().querySelector('details.setup-other').open, true);
    assert.ok(dom.window);
  });
});

test('no fold and no sub-heading with no project, or when no tool is used', async () => {
  await withGlobalsAsync(async () => {
    const noProject = await mount({ describe: answer({}, { open: false, name: '' }) });
    assert.equal(noProject.group().querySelector('.setup-subheading'), null);
    assert.equal(noProject.group().querySelector('details'), null);
    assert.equal(noProject.group().querySelectorAll('.setup-row').length, 14);
    assert.equal(noProject.group().querySelector('.setup-summary').textContent, 'No project is open, so this lists everything. 0 of 14 found.');
    const nothingUsed = await mount({ describe: answer() });
    assert.equal(nothingUsed.group().querySelector('.setup-subheading'), null);
    assert.equal(nothingUsed.group().querySelector('details'), null);
    assert.equal(nothingUsed.group().querySelectorAll('.setup-row').length, 14);
  });
});

test('the first paint is the pending summary with no rows', async () => {
  await withGlobalsAsync(async () => {
    const { dom, container } = makeContainer();
    globalThis.window = dom.window;
    dom.window.jennyShell = { workspaceSetup: { describe: () => new Promise(() => {}) } };
    editorSection.renderEditorSection({ container, ide: {} });
    const group = container.querySelector(GROUP);
    assert.equal(group.querySelector('.setup-summary').textContent, 'Looking for tools on this PC…');
    assert.equal(group.querySelectorAll('.setup-row').length, 0);
  });
});

test('the group is absent when the API is missing, rejects, answers not ok, or is switched off', async () => {
  await withGlobalsAsync(async () => {
    const cases = [
      { noApi: true },
      { describe: () => { throw new Error('boom'); } },
      { describe: { ok: false, code: 'unavailable' } },
      { describe: { ok: true, enabled: false, project: { open: true, name: 'a' }, tools: [] } },
    ];
    for (const item of cases) {
      const { container } = await mount(item);
      assert.equal(container.querySelector(GROUP), null, JSON.stringify(Object.keys(item)));
      assert.ok(container.querySelector('[data-editor-group="general"]'), 'the rest of the card still renders');
    }
  });
});

test('Copy writes the exact command and the label returns after 1.5 seconds', async () => {
  await withGlobalsAsync(async () => {
    const { container, written, calls } = await mount({ describe: answer({ pyright: { uses: true } }) });
    assert.equal(calls(), 1);
    const button = container.querySelector('[data-setup-copy="pyright"]');
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      button.click();
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      assert.deepEqual(written, ['npm install -g pyright']);
      assert.equal(button.textContent, 'Copied');
      mock.timers.tick(1499);
      assert.equal(button.textContent, 'Copied');
      mock.timers.tick(1);
      assert.equal(button.textContent, 'Copy');
    } finally {
      mock.timers.reset();
    }
  });
});

test('Copy uses the macOS command on a Mac and a failed write leaves the label alone', async () => {
  await withGlobalsAsync(async () => {
    const { container, written, dom } = await mount({ describe: answer({ node: { uses: true } }), platform: 'darwin' });
    const button = container.querySelector('[data-setup-copy="node"]');
    button.click();
    await flush();
    assert.deepEqual(written, ['brew install node']);
    await flush();
    Object.defineProperty(dom.window.navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied'); } } });
    const again = container.querySelector('[data-setup-copy="cmake"]');
    again.click();
    await flush();
    assert.equal(again.textContent, 'Copy');
  });
});

test('Check again shows the checking state, asks again, keeps the keyboard on the button, and a failed ask keeps the list', async () => {
  await withGlobalsAsync(async () => {
    const waiting = [];
    const { container, group, calls } = await mount({
      describe: (n) => (n === 1 ? answer({ pyright: { uses: true } }) : new Promise((resolve) => { waiting.push(resolve); })),
    });
    const button = () => group().querySelector('[data-action="setup-recheck"]');
    assert.equal(button().getAttribute('aria-busy') === 'true', false);
    button().focus();
    button().click();
    await flush();
    assert.equal(calls(), 2);
    // Busy, never disabled: the repaint puts focus back on the button, and a second press asks nothing.
    assert.equal(button().disabled, false);
    assert.equal(button().getAttribute('aria-busy'), 'true');
    assert.equal(container.ownerDocument.activeElement, button());
    button().click();
    await flush();
    assert.equal(calls(), 2);
    assert.equal(button().textContent, 'Checking…');
    assert.equal(group().querySelector('.setup-row').getAttribute('data-status'), 'checking');
    assert.equal(group().querySelector('.setup-summary').textContent, 'Looking for tools on this PC…');
    // A repaint while the check runs does not ask again, and the answer lands on the next paint.
    editorSection.renderEditorSection({ container, ide: ideState.createIdeUiState() });
    assert.equal(calls(), 2);
    waiting[0](answer({ pyright: { uses: true, found: true, where: 'first' } }));
    await flush();
    assert.equal(button().getAttribute('aria-busy') === 'true', false);
    assert.equal(button().textContent, 'Check again');
    assert.equal(container.ownerDocument.activeElement, button());
    assert.ok(group().querySelector(ROW('pyright')).textContent.includes('first'));
    // A failed ask keeps the list it had, with the button to try again.
    button().click();
    await flush();
    waiting[1]({ ok: false, code: 'unavailable' });
    await flush();
    assert.ok(group().querySelector(ROW('pyright')).textContent.includes('first'));
    assert.equal(button().textContent, 'Check again');
  });
});

test('a repaint reuses the answer until the project changes (invalidate), then asks once more', async () => {
  await withGlobalsAsync(async () => {
    const { container, calls } = await mount({ describe: answer({ pyright: { uses: true } }) });
    editorSection.renderEditorSection({ container, ide: ideState.createIdeUiState() });
    await flush();
    assert.equal(calls(), 1);
    setupGroup.invalidate();
    editorSection.renderEditorSection({ container, ide: ideState.createIdeUiState() });
    await flush();
    assert.equal(calls(), 2);
    editorSection.renderEditorSection({ container, ide: ideState.createIdeUiState() });
    await flush();
    assert.equal(calls(), 2);
  });
});

test('a stale answer from an older call is ignored', async () => {
  await withGlobalsAsync(async () => {
    const pending = [];
    const { group } = await mount({
      describe: (n) => (n === 1 ? new Promise((resolve) => { pending.push(resolve); }) : n === 2 ? answer({ pyright: { uses: true, found: true, where: 'newer' } }) : null),
    });
    assert.equal(group().querySelectorAll('.setup-row').length, 0, 'first answer not in yet');
    group().querySelector('[data-action="setup-recheck"]').click();
    await flush();
    assert.ok(group().querySelector(ROW('pyright')).textContent.includes('newer'));
    pending[0](answer({ pyright: { uses: true, found: true, where: 'OLDER-ANSWER' } }));
    await flush();
    assert.ok(group().querySelector(ROW('pyright')).textContent.includes('newer'));
    assert.equal(group().textContent.includes('OLDER-ANSWER'), false);
  });
});

test('requestFocus scrolls the group into view and focuses its heading on the next mount', async () => {
  await withGlobalsAsync(async () => {
    const { dom, container } = makeContainer();
    globalThis.window = dom.window;
    dom.window.jennyShell = { workspaceSetup: { describe: async () => answer({ pyright: { uses: true } }) } };
    const scrolled = [];
    dom.window.HTMLElement.prototype.scrollIntoView = function scrollIntoView(options) { scrolled.push([this.id, options]); };
    setupGroup.requestFocus();
    editorSection.renderEditorSection({ container, ide: {} });
    await flush();
    // Once on the first paint and once more after the first answer repaints the group.
    assert.deepEqual(scrolled, [['settingsEditorSetupHeading', { block: 'start' }], ['settingsEditorSetupHeading', { block: 'start' }]]);
    assert.equal(dom.window.document.activeElement.id, 'settingsEditorSetupHeading');
    // It is a one-off: a later repaint leaves focus where it is.
    scrolled.length = 0;
    editorSection.renderEditorSection({ container, ide: {} });
    await flush();
    assert.deepEqual(scrolled, []);
  });
});
