'use strict';

/* W4 editor chrome: bottom status bar (Ln/Col, wrap toggle, EOL, language,
 * dirty dot) and the breadcrumb STRIP rendering (the navigable click behavior
 * lives in renderer-ide-breadcrumbs.test.js). Runs on the shared jsdom harness's
 * fallback-textarea editor path. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const {
  createHarness,
  settle,
} = require('./helpers/renderer-ide-harness');
const { createIdeStatusBar } = require('../renderer/features/renderer-ide-statusbar');

test('status bar and breadcrumbs render for the active file', async (t) => {
  const harness = createHarness({
    bridgeOptions: { files: { 'src/deep/util.js': 'const x = 1;\nconst y = 2;' } },
  });
  t.after(() => harness.dispose());
  await harness.controller.activateIde();
  await settle();
  const statusBar = harness.getDom().ideStatusBar;
  const breadcrumbs = harness.getDom().ideBreadcrumbs;
  assert.equal(statusBar.classList.contains('hidden'), true, 'hidden with no open tab');
  assert.equal(breadcrumbs.classList.contains('hidden'), true);

  await harness.controller.openFile('src/deep/util.js');
  await settle();
  assert.equal(statusBar.classList.contains('hidden'), false);
  // jsdom leaves the textarea caret at the buffer end after value assignment.
  assert.match(statusBar.textContent, /Ln 2, Col 13/);
  assert.match(statusBar.textContent, /Wrap: Off/);
  assert.match(statusBar.textContent, /Spaces: 2/);
  assert.match(statusBar.textContent, /LF/);
  assert.match(statusBar.textContent, /plaintext/);

  const crumbLabels = [...breadcrumbs.querySelectorAll('.ide-crumb')]
    .map((crumb) => crumb.textContent);
  assert.deepEqual(crumbLabels, ['src', 'deep', 'util.js']);
  // Ancestors are interactive; the leaf is a plain span.
  assert.equal(breadcrumbs.querySelectorAll('[data-ide-crumb-path]').length, 2);
  assert.ok(breadcrumbs.querySelector('.ide-crumb--leaf'));
});

test('wrap toggle flips persisted wordWrap and the label', async (t) => {
  const harness = createHarness({ bridgeOptions: { files: { 'a.txt': 'hi' } } });
  t.after(() => harness.dispose());
  await harness.controller.activateIde();
  await harness.controller.openFile('a.txt');
  await settle();
  const statusBar = harness.getDom().ideStatusBar;
  statusBar.querySelector('[data-ide-status-action="toggle-wrap"]').click();
  await settle();
  assert.equal(harness.state.ui.ide.wordWrap, 'on');
  assert.match(statusBar.textContent, /Wrap: On/);
  assert.equal(harness.bridge.calls.updateSettings.at(-1).wordWrap, 'on');
});

test('row 261: under prose the wrap label says what the current file does', (t) => {
  for (const [language, label] of [['markdown', 'Wrap: On'], ['javascript', 'Wrap: Off']]) {
    const { doc, bar } = mountStatusBar({ getActiveLanguageId: () => language }, { activeTabPath: 'a', wordWrap: 'prose' });
    t.after(() => doc.defaultView.close());
    assert.equal(bar.querySelector('[data-ide-status-action="toggle-wrap"]').textContent, label, language);
  }
});

test('the leaf crumb is a button that opens its symbol outline (data-ide-crumb-leaf)', async (t) => {
  const harness = createHarness({
    bridgeOptions: { files: { 'src/deep/util.js': 'const x = 1;\n' } },
  });
  t.after(() => harness.dispose());
  await harness.controller.activateIde();
  await harness.controller.openFile('src/deep/util.js');
  await settle();
  const breadcrumbs = harness.getDom().ideBreadcrumbs;
  // Ancestors carry data-ide-crumb-path; the leaf now carries data-ide-crumb-leaf
  // with the FULL file path (so the nav module can target the active file).
  assert.equal(breadcrumbs.querySelectorAll('[data-ide-crumb-path]').length, 2);
  const leaf = breadcrumbs.querySelector('[data-ide-crumb-leaf]');
  assert.ok(leaf, 'leaf is an interactive crumb');
  assert.equal(leaf.dataset.ideCrumbLeaf, 'src/deep/util.js');
  assert.ok(leaf.classList.contains('ide-crumb--leaf'));
  assert.equal(leaf.getAttribute('aria-haspopup'), 'listbox');
});

test('dirty edits show the status dot and update Ln/Col after typing', async (t) => {
  const harness = createHarness({ bridgeOptions: { files: { 'a.txt': 'one\ntwo' } } });
  t.after(() => harness.dispose());
  await harness.controller.activateIde();
  await harness.controller.openFile('a.txt');
  await settle();
  const textarea = harness.getDom().ideEditorFallback;
  textarea.value = 'one\ntwo\nthree';
  textarea.selectionStart = textarea.value.length;
  textarea.selectionEnd = textarea.value.length;
  textarea.dispatchEvent(new harness.dom.window.Event('input', { bubbles: true }));
  await settle();
  const statusBar = harness.getDom().ideStatusBar;
  assert.ok(statusBar.querySelector('.ide-statusbar-dirty'), 'dirty dot shown');
  assert.match(statusBar.textContent, /Ln 3, Col 6/);
});

test('the bottom-panel toggle is always present and reflects + flips the open state', async (t) => {
  const harness = createHarness({ bridgeOptions: { files: { 'a.txt': 'hi' } } });
  t.after(() => harness.dispose());
  await harness.controller.activateIde();
  await harness.controller.openFile('a.txt');
  await settle();
  const statusBar = harness.getDom().ideStatusBar;
  const toggle = statusBar.querySelector('[data-ide-status-action="toggle-panel"]');
  assert.ok(toggle, 'panel toggle renders even with no diagnostics');
  assert.ok(toggle.querySelector('svg'), 'inline panel glyph is present (CSP-safe)');
  assert.equal(harness.state.ui.ide.bottomPanelOpen, false);
  assert.equal(toggle.classList.contains('ide-statusbar-action--active'), false, 'inactive while collapsed');

  // Clicking opens the panel; the statusbar re-renders so the pressed state tracks it.
  toggle.click();
  await settle();
  assert.equal(harness.state.ui.ide.bottomPanelOpen, true, 'toggle opens the bottom panel');
  const toggleOpen = harness.getDom().ideStatusBar.querySelector('[data-ide-status-action="toggle-panel"]');
  assert.equal(toggleOpen.classList.contains('ide-statusbar-action--active'), true, 'active while open');

  toggleOpen.click();
  await settle();
  assert.equal(harness.state.ui.ide.bottomPanelOpen, false, 'toggle collapses it again');
});

test('the status bar has no inline-suggestions control (removed 2026-10-01)', async (t) => {
  const harness = createHarness({ bridgeOptions: { files: { 'a.txt': 'hi' } } });
  t.after(() => harness.dispose());
  // A leftover flag value from an old profile must not bring the control back.
  harness.state.features = { featureFlags: { workspace_inline_suggest: true } };
  await harness.controller.activateIde();
  await harness.controller.openFile('a.txt');
  await settle();
  const statusBar = harness.getDom().ideStatusBar;
  assert.ok(statusBar.querySelector('[data-ide-status-action="go-to-line"]'), 'the status bar rendered');
  assert.equal(statusBar.querySelector('[data-ide-status-action="toggle-inline-suggest"]'), null);
  assert.equal(statusBar.querySelector('[data-ide-status-action="inline-suggest-menu"]'), null);
});

test('status bar shows the git branch + dirty count from the store and opens the branch switcher', async (t) => {
  const harness = createHarness({
    bridgeOptions: {
      files: { 'a.txt': 'hi' },
      git: { branch: 'feature/x', files: [{ path: 'a.txt', worktree: 'M', state: 'modified' }] },
    },
  });
  t.after(() => harness.dispose());
  await harness.controller.activateIde();
  await harness.controller.openFile('a.txt');
  await settle(250); // let the debounced git status refresh land

  const seg = harness.getDom().ideStatusBar.querySelector('.ide-statusbar-branch');
  assert.ok(seg, 'branch chip renders from the git store');
  assert.match(seg.textContent, /feature\/x/);
  assert.match(seg.textContent, /●1/, 'live dirty count');
  assert.ok(seg.querySelector('svg'), 'inline branch glyph is present (CSP-safe)');
  assert.equal(seg, harness.getDom().ideStatusBar.firstChild, 'branch is the left-most segment');

  // Clicking the chip opens the branch switcher Quick-pick over the editor stage.
  seg.click();
  await settle();
  const picker = harness.getDom().ideEditorStage.querySelector('[data-ide-branch-picker]');
  assert.ok(picker, 'branch switcher overlay opens');
  assert.equal(picker.classList.contains('hidden'), false, 'switcher is visible');
});

test('status bar hides the branch chip when the workspace is not a git repo', async (t) => {
  const harness = createHarness({ bridgeOptions: { files: { 'a.txt': 'hi' } } }); // no git -> available:false
  t.after(() => harness.dispose());
  await harness.controller.activateIde();
  await harness.controller.openFile('a.txt');
  await settle(250);
  assert.equal(harness.getDom().ideStatusBar.querySelector('.ide-statusbar-branch'), null);
});

test('status bar explains when large-file policy overrides the minimap preference', () => {
  const dom = new JSDOM('<!doctype html><body><div id="sb"></div></body>');
  const prevWindow = globalThis.window;
  globalThis.window = dom.window;
  try {
    const statusBar = createIdeStatusBar({
      getDom: () => ({ ideStatusBar: dom.window.document.getElementById('sb'), ideBreadcrumbs: null }),
      getIde: () => ({ activeTabPath: 'large.js', wordWrap: 'off' }),
      callbacks: {
        getDocumentKind: () => 'file',
        isLargeFile: () => true,
      },
    });
    statusBar.render();
    const note = dom.window.document.querySelector('.ide-statusbar-effective-note');
    assert.equal(note.textContent, 'Minimap: Off (large file)');
    assert.match(note.title, /protect editor performance/);
  } finally {
    globalThis.window = prevWindow;
  }
});

test('W7b the status strip follows a focused editor group while the breadcrumbs stay on the primary file', () => {
  const dom = new JSDOM('<!doctype html><body><div id="sb"></div><div id="bc"></div></body>');
  const prevWindow = globalThis.window;
  globalThis.window = dom.window;
  try {
    const doc = dom.window.document;
    let statusPath = 'group.py';
    const statusBar = createIdeStatusBar({
      getDom: () => ({ ideStatusBar: doc.getElementById('sb'), ideBreadcrumbs: doc.getElementById('bc') }),
      getIde: () => ({ activeTabPath: 'src/primary.js', wordWrap: 'off' }),
      callbacks: {
        getStatusPath: () => statusPath,
        getDocumentKind: (path) => (path.endsWith('.png') ? 'image' : 'file'),
        isLargeFile: (path) => path === 'group.py',
      },
    });
    statusBar.render();
    assert.ok(doc.querySelector('.ide-statusbar-effective-note'), 'the strip reads the group file (large)');
    assert.match(doc.getElementById('bc').textContent, /primary\.js/);
    assert.doesNotMatch(doc.getElementById('bc').textContent, /group\.py/);
    statusPath = 'shot.png';
    statusBar.render();
    assert.equal(doc.getElementById('sb').classList.contains('hidden'), true, 'an image in the focused group hides the strip');
    statusPath = '';
    statusBar.render();
    assert.equal(doc.getElementById('sb').classList.contains('hidden'), false);
    assert.equal(doc.querySelector('.ide-statusbar-effective-note'), null, 'back on the primary file');
  } finally {
    globalThis.window = prevWindow;
  }
});

test('the run indicator is one control that opens the Run view and offers no second Stop', () => {
  const dom = new JSDOM('<!doctype html><body><div id="sb"></div></body>');
  const prevWindow = globalThis.window;
  globalThis.window = dom.window;
  try {
    const doc = dom.window.document;
    let running = true;
    let opened = 0;
    const ide = { activeTabPath: 'a.js', wordWrap: 'off' };
    const statusBar = createIdeStatusBar({
      getDom: () => ({ ideStatusBar: doc.getElementById('sb'), ideBreadcrumbs: null }),
      getIde: () => ide,
      callbacks: {
        getCursorInfo: () => ({ lineNumber: 1, column: 1, selectedChars: 0 }),
        getActiveLanguageId: () => 'javascript',
        getRunning: () => running,
        onOpenRun: () => { opened += 1; },
        getDocumentKind: () => 'file',
        isDiffTab: () => false,
      },
    });
    statusBar.bindEvents();
    statusBar.render();
    const chip = doc.getElementById('sb').querySelector('.ide-statusbar-run');
    assert.ok(chip, 'run chip rendered while a task is running');
    assert.match(chip.textContent, /Running/);
    assert.equal(doc.getElementById('sb').querySelector('[data-ide-status-action="kill-run"]'), null, 'no kill button on the statusbar');
    assert.equal(doc.getElementById('sb').querySelector('.ide-statusbar-run-kill'), null, 'no nested stop control');
    const open = doc.getElementById('sb').querySelector('[data-ide-status-action="open-run"]');
    assert.ok(open, 'run chip is one clickable control');
    assert.equal(open, chip, 'the chip itself is the control');
    assert.equal(open.getAttribute('title'), 'Show the running task');
    assert.equal(open.getAttribute('aria-label'), 'Show the running task');
    assert.ok(open.querySelector('svg'), 'uses an inline (CSP-safe) glyph');
    open.click();
    assert.equal(opened, 1, 'clicking the chip fires onOpenRun');
    // Once the task ends the chip disappears.
    running = false;
    statusBar.render();
    assert.equal(doc.getElementById('sb').querySelector('.ide-statusbar-run'), null, 'chip hidden when idle');
  } finally {
    globalThis.window = prevWindow;
  }
});

// ── Row 82 slice S: language / indentation / encoding chips ─────────────────

function mountStatusBar(callbacks, ide = { activeTabPath: 'a.js', wordWrap: 'off' }) {
  const dom = new JSDOM('<!doctype html><body><div id="sb"></div></body>');
  const doc = dom.window.document;
  const statusBar = createIdeStatusBar({
    getDom: () => ({ ideStatusBar: doc.getElementById('sb'), ideBreadcrumbs: null }),
    getIde: () => ide,
    callbacks: {
      getCursorInfo: () => ({ lineNumber: 1, column: 1, selectedChars: 0 }),
      getActiveLanguageId: () => 'javascript',
      getDocumentKind: () => 'file',
      isDiffTab: () => false,
      ...callbacks,
    },
  });
  statusBar.bindEvents();
  statusBar.render();
  return { doc, bar: doc.getElementById('sb'), statusBar };
}

test('the language chip is a button that opens the language picker anchored on itself', () => {
  const picked = [];
  const { bar } = mountStatusBar({ onPickLanguage: (chip) => picked.push(chip) });
  const chip = bar.querySelector('[data-ide-status-action="language"]');
  assert.ok(chip, 'the language chip carries data-ide-status-action="language"');
  assert.equal(chip.tagName, 'BUTTON', 'keyboard reachable like the EOL chip');
  assert.equal(chip.textContent, 'javascript');
  assert.equal(chip.getAttribute('title'), 'Select Language Mode');
  chip.click();
  assert.deepEqual(picked, [chip], 'the click hands the chip over as the picker anchor');
});

test('the indentation chip reads Spaces: N or Tab Size: N and opens the indentation picker', () => {
  const opened = [];
  let info = { insertSpaces: true, tabSize: 2, source: 'default' };
  const { bar, statusBar } = mountStatusBar({
    getIndentInfo: () => info,
    onPickIndentation: (chip) => opened.push(chip),
  });
  const chip = () => bar.querySelector('[data-ide-status-action="indentation"]');
  assert.equal(chip().textContent, 'Spaces: 2');
  assert.equal(bar.querySelector('[data-ide-status-action="tab-size"]'), null, 'the old tab-size action is gone');
  info = { insertSpaces: false, tabSize: 4, source: 'file' };
  statusBar.render();
  assert.equal(chip().textContent, 'Tab Size: 4');
  assert.equal(chip().tagName, 'BUTTON');
  chip().click();
  assert.deepEqual(opened, [chip()]);
});

test('the indentation chip falls back to the tab-size opener and getTabSize on an older wiring', () => {
  const opened = [];
  const { bar } = mountStatusBar({ getTabSize: () => 8, onPickTabSize: (chip) => opened.push(chip) });
  const chip = bar.querySelector('[data-ide-status-action="indentation"]');
  assert.equal(chip.textContent, 'Spaces: 8');
  chip.click();
  assert.deepEqual(opened, [chip]);
});

test('the encoding chip reads UTF-8 or UTF-8 with BOM and opens the read-only info', () => {
  const opened = [];
  let encoding = { encoding: 'utf-8', bom: false };
  const { bar, statusBar } = mountStatusBar({
    getEncodingInfo: () => encoding,
    onPickEncoding: (chip) => opened.push(chip),
  });
  const chip = () => bar.querySelector('[data-ide-status-action="encoding"]');
  assert.equal(chip().textContent, 'UTF-8');
  encoding = { encoding: 'utf-8', bom: true };
  statusBar.render();
  assert.equal(chip().textContent, 'UTF-8 with BOM');
  assert.equal(chip().tagName, 'BUTTON');
  chip().click();
  assert.deepEqual(opened, [chip()]);
});

test('the right-hand chips keep the VS Code order: indentation, encoding, EOL, language', () => {
  const { bar } = mountStatusBar({});
  const order = [...bar.querySelectorAll('[data-ide-status-action]')].map((el) => el.dataset.ideStatusAction);
  assert.deepEqual(order.filter((a) => ['indentation', 'encoding', 'eol', 'language'].includes(a)), ['indentation', 'encoding', 'eol', 'language']);
});

// ── Row 224 slice A4: the project-environment item ───────────────────────────

test('the environment item sits right after the branch and opens its card from itself', () => {
  const opened = [];
  const { bar } = mountStatusBar({
    getBranch: () => 'main',
    getEnvironment: () => ({ state: 'ready', tone: 'ok', text: '.env · 6 variables', title: 'Project environment', disabled: false }),
    onOpenEnvironment: (chip) => opened.push(chip),
  });
  const actions = [...bar.querySelectorAll('[data-ide-status-action]')].map((el) => el.dataset.ideStatusAction);
  assert.deepEqual(actions.slice(0, 2), ['switch-branch', 'environment']);
  const item = bar.querySelector('[data-ide-status-action="environment"]');
  assert.equal(item.tagName, 'BUTTON');
  assert.equal(item.textContent, '.env · 6 variables');
  assert.ok(item.querySelector('.status-dot.status-dot--ok'));
  assert.equal(item.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(item.hasAttribute('aria-description'), false);
  item.click();
  assert.deepEqual(opened, [item]);
});

test('the environment item shows each tone as its status dot', () => {
  for (const tone of ['active', 'warn', 'error', 'muted']) {
    const { bar } = mountStatusBar({ getEnvironment: () => ({ state: 'x', tone, text: 'Environment', title: 't', disabled: false }) });
    assert.ok(bar.querySelector(`[data-ide-status-action="environment"] .status-dot--${tone}`), tone);
  }
});

test('there is no environment item until something supplies one', () => {
  const { bar } = mountStatusBar({});
  assert.equal(bar.querySelector('[data-ide-status-action="environment"]'), null);
});

test('with the feature off the item stays, greyed, with the reason as its title', () => {
  const { bar } = mountStatusBar({
    getEnvironment: () => ({ state: 'disabled', tone: 'muted', text: 'No environment', title: 'Project environments are switched off', disabled: true }),
  });
  const item = bar.querySelector('[data-ide-status-action="environment"]');
  assert.equal(item.getAttribute('aria-description'), item.getAttribute('title'));
  assert.equal(item.title, 'Project environments are switched off');
  assert.ok(item.classList.contains('ide-statusbar-env--off'));
});

test('a hostile item text is escaped, and attachEnvironment wires the item after construction', () => {
  const { bar, statusBar } = mountStatusBar({});
  const opened = [];
  statusBar.attachEnvironment({
    getStatus: () => ({ state: 'ready', tone: 'ok', text: '<img src=x onerror=1>.env · 1 variable', title: '"><b>x</b>', disabled: false }),
    onOpen: (chip) => opened.push(chip),
  });
  assert.equal(bar.querySelector('img'), null);
  assert.equal(bar.querySelector('b'), null);
  const item = bar.querySelector('[data-ide-status-action="environment"]');
  assert.ok(item.textContent.includes('<img src=x onerror=1>.env'));
  item.click();
  assert.equal(opened.length, 1);
});

// ── Row 224 slice B5: the target item ─────────────────────────────────────────

test('the target item sits right after the environment item and opens the picker from itself', () => {
  const { bar, statusBar } = mountStatusBar({
    getBranch: () => 'main',
    getEnvironment: () => ({ state: 'ready', tone: 'ok', text: '.env · 6 variables', title: 'Project environment', disabled: false }),
  });
  const opened = [];
  statusBar.attachTargets({
    getStatus: () => ({ text: 'Target: demo', tone: 'active', title: 'Active target: demo', disabled: false }),
    onOpen: (chip) => opened.push(chip),
  });
  const actions = [...bar.querySelectorAll('[data-ide-status-action]')].map((el) => el.dataset.ideStatusAction);
  assert.deepEqual(actions.slice(0, 3), ['switch-branch', 'environment', 'targets']);
  const item = bar.querySelector('[data-ide-status-action="targets"]');
  assert.equal(item.tagName, 'BUTTON');
  assert.ok(item.classList.contains('ide-statusbar-target'));
  assert.ok(item.classList.contains('ide-statusbar-action'));
  assert.equal(item.textContent, 'Target: demo');
  assert.ok(item.querySelector('.status-dot.status-dot--active'));
  assert.equal(item.getAttribute('title'), 'Active target: demo');
  assert.equal(item.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(item.hasAttribute('aria-description'), false);
  item.click();
  assert.deepEqual(opened, [item]);
});

test('with targets switched off the item stays, greyed, and reads its reason out', () => {
  const { bar, statusBar } = mountStatusBar({});
  assert.equal(bar.querySelector('[data-ide-status-action="targets"]'), null, 'no item until something supplies one');
  statusBar.attachTargets({
    getStatus: () => ({ text: 'Target: none', tone: 'muted', title: 'Project targets are switched off.', disabled: true }),
    onOpen: () => {},
  });
  const item = bar.querySelector('[data-ide-status-action="targets"]');
  assert.equal(item.getAttribute('aria-description'), 'Project targets are switched off.');
  assert.ok(item.classList.contains('ide-statusbar-target--off'));
  assert.ok(item.querySelector('.status-dot--muted'));
});

// ── Row 224 C2: the language-server item ──────────────────────────────────────

test('the language-server item sits right before the language segment and routes its click', () => {
  const { bar, statusBar } = mountStatusBar({ getBranch: () => 'main' });
  assert.equal(bar.querySelector('[data-ide-status-action="lsp"]'), null, 'no item until something supplies one');
  const opened = [];
  statusBar.attachLsp({
    getStatus: () => ({ text: 'Python · pyright', tone: 'ok', title: 'Ready.', disabled: false }),
    onOpen: (chip) => opened.push(chip),
  });
  const actions = [...bar.querySelectorAll('[data-ide-status-action]')].map((el) => el.dataset.ideStatusAction);
  assert.equal(actions.indexOf('lsp'), actions.indexOf('language') - 1);
  const item = bar.querySelector('[data-ide-status-action="lsp"]');
  assert.equal(item.tagName, 'BUTTON');
  assert.ok(item.classList.contains('ide-statusbar-lsp'));
  assert.equal(item.classList.contains('ide-statusbar-lsp--off'), false);
  assert.equal(item.textContent, 'Python · pyright');
  assert.ok(item.querySelector('.status-dot.status-dot--ok'));
  assert.equal(item.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(item.hasAttribute('aria-description'), false);
  item.click();
  assert.deepEqual(opened, [item]);
});

test('no language-server item for a null status, and a switched-off one stays greyed with its reason', () => {
  const { bar, statusBar } = mountStatusBar({});
  let status = null;
  statusBar.attachLsp({ getStatus: () => status, onOpen: () => {} });
  assert.equal(bar.querySelector('[data-ide-status-action="lsp"]'), null);
  status = { text: '<img src=x onerror=1>Language tools: off', tone: 'muted', title: 'Turned off (JENNY_ENABLE_IDE_LSP=0)', disabled: true };
  statusBar.render();
  const item = bar.querySelector('[data-ide-status-action="lsp"]');
  assert.equal(bar.querySelector('img'), null);
  assert.equal(item.getAttribute('aria-description'), 'Turned off (JENNY_ENABLE_IDE_LSP=0)');
  assert.ok(item.classList.contains('ide-statusbar-lsp--off'));
  assert.ok(item.querySelector('.status-dot--muted'));
});

test('C6: the debug item shows only while paused, after the target item, escaped, and opens the debugger', () => {
  const { bar, statusBar } = mountStatusBar({ getBranch: () => 'main' });
  let status = null;
  const opened = [];
  statusBar.attachTargets({ getStatus: () => ({ text: 'app', tone: 'ok', title: 't', disabled: false }), onOpen: () => {} });
  statusBar.attachDebug({ getStatus: () => status, onOpen: (chip) => opened.push(chip) });
  assert.equal(bar.querySelector('[data-ide-status-action="debug"]'), null);
  status = { text: 'Paused at <b>app.py</b>:7', title: 'Paused at src/app.py:7 (open the debugger)' };
  statusBar.render();
  const item = bar.querySelector('[data-ide-status-action="debug"]');
  assert.equal(item.tagName, 'BUTTON');
  assert.equal(bar.querySelector('b'), null);
  assert.equal(item.textContent, 'Paused at <b>app.py</b>:7');
  assert.ok(item.querySelector('.status-dot--warn'));
  const actions = [...bar.querySelectorAll('[data-ide-status-action]')].map((el) => el.dataset.ideStatusAction);
  assert.equal(actions.indexOf('debug'), actions.indexOf('targets') + 1);
  item.click();
  assert.deepEqual(opened, [item]);
});

test('the setup item follows the location item, shows only for a view, and its click runs the open handler', () => {
  const { bar, statusBar } = mountStatusBar({ getBranch: () => 'main' });
  let status = null;
  const opened = [];
  let disposed = 0;
  statusBar.attachLocation({ getStatus: () => ({ text: 'This PC', title: 'Where this project runs' }), onOpen: () => {} });
  statusBar.attachSetup({ getStatus: () => status, onOpen: (chip) => opened.push(chip), dispose: () => { disposed += 1; } });
  assert.equal(bar.querySelector('[data-ide-status-action="setup"]'), null);
  status = { text: 'Setup: <b>2</b> missing', title: 'Tools this project can use that are not on this PC', count: 2 };
  statusBar.render();
  const item = bar.querySelector('[data-ide-status-action="setup"]');
  assert.equal(item.tagName, 'BUTTON');
  assert.ok(item.classList.contains('ide-statusbar-setup'));
  assert.equal(item.textContent, 'Setup: <b>2</b> missing');
  assert.equal(bar.querySelector('b'), null);
  assert.ok(item.querySelector('.status-dot.status-dot--warn'));
  assert.equal(item.getAttribute('title'), 'Tools this project can use that are not on this PC');
  const actions = [...bar.querySelectorAll('[data-ide-status-action]')].map((el) => el.dataset.ideStatusAction);
  assert.equal(actions.indexOf('setup'), actions.indexOf('location') + 1);
  item.click();
  assert.deepEqual(opened, [item]);
  statusBar.dispose();
  assert.equal(disposed, 1);
});

test('a status bar that does not fit hides its least important items whole, and brings them back', (t) => {
  const dom = new JSDOM('<!doctype html><body><div id="bar"></div></body>');
  t.after(() => dom.window.close());
  const observers = [];
  dom.window.ResizeObserver = class {
    constructor(callback) { observers.push(callback); }
    observe() {}
    disconnect() {}
  };
  const bar = dom.window.document.getElementById('bar');
  let width = 2000;
  // jsdom has no layout: every item still shown is 100px wide.
  const shown = () => [...bar.children].filter((el) => !el.hidden && !el.classList.contains('ide-statusbar-spacer'));
  Object.defineProperty(bar, 'clientWidth', { get: () => width });
  Object.defineProperty(bar, 'scrollWidth', { get: () => Math.max(width, shown().length * 100) });
  const statusBar = createIdeStatusBar({
    getDom: () => ({ ideStatusBar: bar }),
    getIde: () => ({ activeTabPath: 'a.js', wordWrap: 'off' }),
    callbacks: { getBranch: () => 'main', getFollowJenny: () => true },
  });
  t.after(() => statusBar.dispose());
  const actions = () => shown().map((el) => el.dataset.ideStatusAction);
  statusBar.render();
  const whole = actions();
  assert.equal(whole.length, 9);

  width = 450;
  observers.forEach((callback) => callback());
  assert.deepEqual(actions(), ['switch-branch', 'toggle-follow', 'go-to-line', 'toggle-panel'], 'the file settings give way first');

  width = 150;
  observers.forEach((callback) => callback());
  assert.deepEqual(actions(), ['toggle-panel']);

  width = 2000;
  observers.forEach((callback) => callback());
  assert.deepEqual(actions(), whole);

  width = 450;
  observers.forEach((callback) => callback());
  statusBar.render();
  assert.ok(shown().length * 100 <= width, 'an unchanged repaint keeps the fit');
});
