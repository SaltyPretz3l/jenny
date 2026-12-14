'use strict';

// new-test-file: the Changes page's one header row (row 206 C27, the footer C30) is a new surface, and the
// page's own test files sit at their line ceiling (renderer-changes-working-tree 573, renderer-code-review-rail 600).

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createChangesWorkingTree } = require('../renderer/features/renderer-changes-working-tree');
const { createCodeReviewRail } = require('../renderer/features/renderer-code-review-rail');
const changesViewModule = require('../renderer/features/renderer-changes-view');
const workingTreeModule = require('../renderer/features/renderer-changes-working-tree');
const contextMenu = require('../renderer/inventory/context-menu');

const settle = () => new Promise((resolve) => setImmediate(resolve));
const flush = async () => { for (let pass = 0; pass < 6; pass += 1) await settle(); };

const DIFF = ['--- a/src/a.js', '+++ b/src/a.js', '@@ -1,1 +1,2 @@', ' keep', '+added'].join('\n');
const FILES = [
  { path: 'src/a.js', orig_path: null, change: 'modified', binary: false, additions: 9, deletions: 2 },
  { path: 'src/b.js', orig_path: null, change: 'added', binary: false, additions: 3, deletions: 1 },
];

function envelope(state, data, reason = null) {
  return { schema_version: 1, ok: true, state, reason, sampled_at: '2026-12-04T12:00:00Z', data };
}

function listing(files, extra = {}) {
  return envelope('available', {
    workspace_id: 'ws1', scope: 'working_tree', ref: 'main', head: 'abc1234', branch: 'main', files,
    file_count: files.length, additions: 12, deletions: 3, truncated: false, ...extra,
  });
}

const BRANCH = envelope('available', {
  workspace_id: 'ws1', scope: 'branch', ref: 'main', head: 'abc1234', branch: 'main', files: FILES, file_count: 2,
  additions: 40, deletions: 7, truncated: false, base_ref: 'origin/main', merge_base: 'def5678', commit_count: 3,
});

function pageHarness(options = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="changes-detail-page"><div id="root"></div></div></body>');
  const { document } = dom.window;
  const calls = { scope: [], view: [] };
  const view = { wrap: false, pictures: true, ...(options.view || {}) };
  const page = createChangesWorkingTree({
    getBridge: () => ({
      listChanges: async (request) => {
        if (request.scope === 'branch') return options.branch ? options.branch() : envelope('not_applicable', null, 'no_base');
        return options.listChanges ? options.listChanges() : listing(FILES);
      },
      getChangeDiff: async (request) => ({ schema_version: 1, ok: true, path: request.path, change: 'modified', binary: false, truncated: false, diff: DIFF }),
      onChanged: () => () => {},
    }),
    getSessionId: () => 'sess_owner',
    onScopeChange: (scope) => calls.scope.push(scope),
    getViewOptions: () => ({ ...view }),
    setViewOption: (name, on) => { calls.view.push([name, on]); view[name] = on; },
    contextMenu,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  const root = document.getElementById('root');
  page.mount(root);
  const click = (el) => el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  const scopeButton = () => root.querySelector('[data-changes-scope-menu]');
  const moreButton = () => root.querySelector('[data-changes-more]');
  const menuItems = () => Array.from(document.querySelectorAll('.inv-context-menu .inv-context-menu-item'));
  return { dom, document, root, page, calls, view, click, scopeButton, moreButton, menuItems };
}

const tool = (h, attr) => h.root.querySelector(`[${attr}]`);

test.afterEach(() => contextMenu.hide({ restoreFocus: false }));

test('one header row: branch, the scope menu, counts, Filter, Expand all and More, with nothing that writes to Git', async () => {
  const h = pageHarness();
  await flush();
  const scopeEl = h.root.querySelector('.changes-wt-scope');
  assert.equal(scopeEl.children.length, 1, 'one row, no second summary row');
  const row = scopeEl.firstElementChild;
  assert.ok(row.classList.contains('changes-scope'));
  assert.equal(h.root.querySelector('.changes-wt-summary-row'), null);
  assert.equal(h.root.querySelector('.inv-segmented'), null, 'the segmented switch left the page');
  assert.equal(row.querySelector('.changes-scope-branch-text').textContent, 'main');
  assert.equal(row.querySelector('.changes-scope-branch-text').getAttribute('dir'), 'auto');
  assert.match(row.querySelector('.changes-scope-branch').textContent, /^main\s*→$/);
  const scope = h.scopeButton();
  assert.equal(scope.textContent.trim(), 'working tree', 'lower case after a branch name');
  assert.equal(scope.getAttribute('aria-haspopup'), 'menu');
  assert.equal(scope.getAttribute('aria-expanded'), 'false');
  assert.equal(scope.getAttribute('aria-label'), 'Changes scope: Working tree');
  assert.equal(scope.getAttribute('title'), 'Uncommitted in this folder', 'the old summary sentence moved to the hover');
  assert.equal(row.querySelector('.changes-wt-summary-counts').textContent, '2 files +12 −3');
  const filter = tool(h, 'data-changes-wt-filter-toggle');
  const expand = tool(h, 'data-changes-wt-expand-all');
  assert.equal(filter.disabled, false);
  assert.equal(expand.disabled, false);
  assert.equal(h.moreButton().getAttribute('aria-haspopup'), 'menu');
  assert.equal(h.moreButton().getAttribute('aria-label'), 'More');
  // Start to end: branch, scope, counts, then the three tools.
  const order = Array.from(row.querySelectorAll('.changes-scope-branch, [data-changes-scope-menu], .changes-wt-summary-counts, [data-changes-wt-filter-toggle], [data-changes-wt-expand-all], [data-changes-more]'));
  assert.deepEqual(order.map((el) => el.className.split(' ')[0]), ['changes-scope-branch', 'changes-scope-menu', 'changes-wt-summary-counts', 'changes-scope-tool', 'changes-scope-tool', 'changes-scope-tool']);
  assert.equal(order[5].hasAttribute('data-changes-more'), true);
  for (const button of row.querySelectorAll('button')) {
    assert.doesNotMatch(`${button.textContent} ${button.getAttribute('aria-label') || ''} ${button.getAttribute('title') || ''}`, /\b(stage|commit|discard|revert|restore)\b/i);
  }
  // Without a branch name the scope reads capitalised and nothing precedes it.
  const bare = pageHarness({ listChanges: () => listing(FILES, { branch: '' }) });
  await flush();
  assert.equal(bare.root.querySelector('.changes-scope-branch'), null);
  assert.equal(bare.scopeButton().textContent.trim(), 'Working tree');
});

test('the scope menu lists today\'s choices as radio rows; picking one runs the scope change and focus comes back', async () => {
  const h = pageHarness({ branch: () => BRANCH });
  await flush();
  h.scopeButton().focus();
  h.click(h.scopeButton());
  assert.equal(h.scopeButton().getAttribute('aria-expanded'), 'true');
  const items = h.menuItems();
  assert.deepEqual(items.map((item) => item.textContent), ['Working tree', 'This chat', 'Whole branch']);
  assert.deepEqual(items.map((item) => item.getAttribute('role')), ['menuitemradio', 'menuitemradio', 'menuitemradio']);
  assert.deepEqual(items.map((item) => item.getAttribute('aria-checked')), ['true', 'false', 'false']);
  h.click(items[1]);
  assert.equal(h.page.getScope(), 'this_chat');
  assert.deepEqual(h.calls.scope, ['this_chat']);
  assert.equal(h.menuItems().length, 0, 'the menu closed');
  assert.equal(h.document.activeElement, h.scopeButton(), 'focus is back on the scope button');
  assert.equal(h.scopeButton().getAttribute('aria-expanded'), 'false');
  assert.equal(h.scopeButton().textContent.trim(), 'this chat');
  assert.equal(h.scopeButton().getAttribute('title'), 'What this chat changed');
  // The button toggles its menu; Whole branch is offered only while a branch listing answers.
  h.click(h.scopeButton());
  assert.equal(h.menuItems().length, 3);
  h.click(h.scopeButton());
  assert.equal(h.menuItems().length, 0);
  const none = pageHarness();
  await flush();
  none.click(none.scopeButton());
  assert.deepEqual(none.menuItems().map((item) => item.textContent), ['Working tree', 'This chat']);
});

test('checking, empty, unavailable, not a repository and This chat keep the scope menu and More; Filter and Expand all are greyed with a reason', async () => {
  const held = pageHarness({ listChanges: () => new Promise(() => {}) });
  const states = [
    ['checking', held, 'Nothing to filter yet.', 'Nothing to expand yet.'],
    ['empty', pageHarness({ listChanges: () => listing([]) }), 'Nothing to filter yet.', 'Nothing to expand yet.'],
    ['unavailable', pageHarness({ listChanges: () => ({ schema_version: 1, ok: false, reason: 'unavailable' }) }), 'Nothing to filter yet.', 'Nothing to expand yet.'],
    ['not a repository', pageHarness({ listChanges: () => envelope('not_applicable', null, 'not_a_git_repository') }), 'Nothing to filter yet.', 'Nothing to expand yet.'],
  ];
  await flush();
  const thisChat = pageHarness();
  await flush();
  thisChat.page.setScope('this_chat');
  states.push(['This chat (empty)', thisChat, 'Nothing to filter yet.', 'Nothing to expand yet.']);
  for (const [name, h, filterWhy, expandWhy] of states) {
    const filter = tool(h, 'data-changes-wt-filter-toggle');
    const expand = tool(h, 'data-changes-wt-expand-all');
    for (const [button, why] of [[filter, filterWhy], [expand, expandWhy]]) {
      assert.ok(button, `${name}: still drawn`);
      assert.equal(button.disabled, true, `${name}: disabled`);
      assert.equal(button.getAttribute('aria-disabled'), 'true', `${name}: aria-disabled`);
      assert.equal(button.getAttribute('title'), why, `${name}: the reason`);
    }
    assert.equal(h.root.querySelector('.changes-wt-summary-counts'), null, `${name}: no counts`);
    assert.ok(h.scopeButton(), `${name}: the scope menu stays`);
    assert.ok(h.moreButton(), `${name}: More stays`);
    h.click(filter);
    assert.equal(h.root.querySelector('[data-changes-wt-filter-input]'), null, `${name}: a disabled Filter does nothing`);
    h.click(h.scopeButton());
    assert.ok(h.menuItems().length >= 2, `${name}: the scope menu opens`);
    contextMenu.hide({ restoreFocus: false });
  }
});

test('a repaint that changes nothing keeps the row and an open menu', async () => {
  const h = pageHarness();
  await flush();
  h.click(h.scopeButton());
  const button = h.scopeButton();
  const menu = h.document.querySelector('.inv-context-menu');
  assert.ok(menu);
  h.page.mount(h.root);
  h.page.setScope('working_tree');
  assert.equal(h.scopeButton(), button, 'the row was not rebuilt');
  assert.equal(h.document.querySelector('.inv-context-menu'), menu, 'the menu is still open');
  assert.equal(button.getAttribute('aria-expanded'), 'true');
});

test('More holds Wrap long lines and Pictures as checkbox rows with their ticks', async () => {
  const h = pageHarness({ view: { wrap: false, pictures: true } });
  await flush();
  h.moreButton().focus();
  h.click(h.moreButton());
  assert.equal(h.moreButton().getAttribute('aria-expanded'), 'true');
  let items = h.menuItems();
  assert.deepEqual(items.map((item) => item.textContent), ['Wrap long lines', 'Pictures']);
  assert.deepEqual(items.map((item) => item.getAttribute('role')), ['menuitemcheckbox', 'menuitemcheckbox']);
  assert.deepEqual(items.map((item) => item.getAttribute('aria-checked')), ['false', 'true']);
  h.click(items[0]);
  assert.deepEqual(h.calls.view, [['wrap', true]]);
  assert.equal(h.document.activeElement, h.moreButton(), 'focus is back on More');
  h.click(h.moreButton());
  items = h.menuItems();
  assert.deepEqual(items.map((item) => item.getAttribute('aria-checked')), ['true', 'true']);
  h.click(items[1]);
  assert.deepEqual(h.calls.view, [['wrap', true], ['pictures', false]]);
  // The pictures feature flag off: the row is left out.
  const off = pageHarness({ view: { pictures: null } });
  await flush();
  off.click(off.moreButton());
  assert.deepEqual(off.menuItems().map((item) => item.textContent), ['Wrap long lines']);
});

test('the footer says the page is read-only and keeps Open in Git', async () => {
  const h = pageHarness();
  await flush();
  const foot = h.root.querySelector('.changes-wt-foot');
  assert.equal(foot.querySelector('.changes-wt-foot-note').textContent, 'Read-only here. Staging, commit and discard stay in Workspace › Git.');
  assert.ok(foot.querySelector('[data-changes-wt-open-git]'));
});

// More's two view preferences: Wrap is the side panel's own diff wrap (its hidden header button is the writer),
// Pictures is the rail's per-device flag on the root (row 122's key).
function railHarness(t, { flags = {}, prepare } = {}) {
  const saved = globalThis.inventoryActionButton;
  globalThis.inventoryActionButton = require('../renderer/inventory/action-button.js');
  const dom = new JSDOM('<!doctype html><html><body><aside id="artifactReviewPanel"><div class="artifact-panel-header"><div class="artifact-panel-header-actions"><button id="artifactReviewCollapseButton"></button></div></div><div class="artifact-review-detail-panel"></div><div class="context-empty-state"></div></aside></body></html>', { url: 'https://jenny.test/' });
  t.after(() => { globalThis.inventoryActionButton = saved; contextMenu.hide({ restoreFocus: false }); dom.window.close(); });
  prepare?.(dom.window);
  const { document } = dom.window;
  const panel = document.getElementById('artifactReviewPanel');
  const detailPanel = panel.querySelector('.artifact-review-detail-panel');
  const state = { ui: { artifactReview: { mode: 'artifact' } }, features: { featureFlags: flags } };
  const render = () => rail.renderRailContent({ key: 'split', detailPanel, detailEmpty: panel.querySelector('.context-empty-state') });
  const rail = createCodeReviewRail({
    state,
    dom: { artifactReviewPanel: panel },
    loadChangesView: async () => changesViewModule,
    buildJennyChangeLedgerFromTurnViewModels: () => ({ changes: [], notices: [] }),
    getTurnViewModelsForActiveSession: () => [],
    getActiveSessionId: () => 'sess_1',
    getWorkspaceId: () => 'default',
    getChatWorkspace: () => ({
      listChanges: async (request) => (request.scope === 'branch' ? envelope('not_applicable', null, 'no_base') : listing(FILES)),
      getChangeDiff: async (request) => ({ ok: true, path: request.path, binary: false, truncated: false, diff: DIFF }),
      onChanged: () => () => {},
    }),
    getWorkingTreeModule: () => workingTreeModule,
    setArtifactRailMode: (mode) => { state.ui.artifactReview.mode = mode; },
    renderArtifactReviewPanel: () => { if (state.ui.artifactReview.mode === 'code_review') render(); },
  });
  rail.bind();
  t.after(() => rail.dispose());
  // The panel's own Wrap (renderer-artifact-panel-v2-render.js), as its owner flips it: the class is the state.
  const wrapButton = document.createElement('button');
  wrapButton.setAttribute('data-artifact-panel-wrap', '');
  wrapButton.addEventListener('click', () => panel.classList.toggle('artifact-panel-nowrap'));
  panel.querySelector('.artifact-panel-header-actions').append(wrapButton);
  const pageEl = () => detailPanel.querySelector('.changes-detail-page');
  const pick = (label) => {
    pageEl().querySelector('[data-changes-more]').click();
    Array.from(document.querySelectorAll('.inv-context-menu-item')).find((item) => item.textContent === label).click();
  };
  const ticks = () => {
    pageEl().querySelector('[data-changes-more]').click();
    const out = Array.from(document.querySelectorAll('.inv-context-menu-item')).map((item) => [item.textContent, item.getAttribute('aria-checked')]);
    contextMenu.hide({ restoreFocus: false });
    return out;
  };
  return { window: dom.window, root: document.documentElement, panel, rail, render, pageEl, pick, ticks };
}

async function openPage(h) {
  h.rail.openWorkingTree({ ownerSessionId: 'sess_1', opener: null });
  await flush();
}

test('Wrap long lines is the side panel’s own diff wrap: ticked by default, and a pick flips the panel’s state', async (t) => {
  const h = railHarness(t);
  await openPage(h);
  assert.deepEqual(h.ticks(), [['Wrap long lines', 'true'], ['Pictures', 'true']], 'wrapped by default, as before this row');
  h.pick('Wrap long lines');
  assert.equal(h.panel.classList.contains('artifact-panel-nowrap'), true, 'the panel’s own writer was used');
  assert.deepEqual(h.ticks()[0], ['Wrap long lines', 'false']);
  h.pick('Wrap long lines');
  assert.equal(h.panel.classList.contains('artifact-panel-nowrap'), false);
  assert.equal(h.window.localStorage.getItem('jenny.changesWrap.v1'), null, 'no second preference is stored');
  assert.equal(h.pageEl().hasAttribute('data-changes-wrap'), false);
  // A choice saved earlier (the panel applies it as its class) shows as the tick when the page opens.
  const stored = railHarness(t);
  stored.panel.classList.add('artifact-panel-nowrap');
  await openPage(stored);
  assert.deepEqual(stored.ticks()[0], ['Wrap long lines', 'false']);
});

test('a storage failure leaves Pictures working for the session', async (t) => {
  const h = railHarness(t, { prepare: (win) => Object.defineProperty(win, 'localStorage', { configurable: true, get() { throw new Error('denied'); } }) });
  await openPage(h);
  h.pick('Pictures');
  assert.equal(h.root.hasAttribute('data-change-pictures-hidden'), true);
  assert.deepEqual(h.ticks(), [['Wrap long lines', 'true'], ['Pictures', 'false']]);
});

test('the side panel header keeps no Pictures button of its own', async (t) => {
  const h = railHarness(t);
  await openPage(h);
  assert.equal(h.panel.querySelector('.artifact-panel-header [data-changes-pictures-toggle]'), null);
  assert.ok(h.panel.querySelector('#artifactReviewCollapseButton'), 'the panel\'s own close control is left in place');
});

test('a redraw reuses a file body whose diff, opened lines and gap states are unchanged', () => {
  const { createWorkingTreeRender } = require('../renderer/features/renderer-changes-working-tree-render');
  let builds = 0;
  const fileDiffView = {
    buildFileDiffBodyMarkup: () => { builds += 1; return `<div class="body">${builds}</div>`; },
    buildFileDiffMarkup: (options) => `<div class="file">${options.bodyHtml || ''}</div>`,
  };
  const render = createWorkingTreeRender({ fileDiffView, codeHighlight: {}, actionButton: () => '<button type="button"></button>' });
  const diff = { state: 'ready', hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [' keep', '+added'] }] };
  const opened = [{ start: 3, lines: ['x'] }];
  const file = (extra) => ({ path: 'src/a.js', change: 'modified', additions: 1, deletions: 0, expanded: true, diff, ...extra });
  const gaps = (states, ranges = opened) => ({ oldLineCount: 9, newLineCount: 10, opened: ranges, states });
  const first = render.buildRowHtml(file({ gaps: gaps({}) }));
  assert.equal(render.buildRowHtml(file({ gaps: gaps({}) })), first, 'same diff, same opened lines, same states');
  assert.equal(builds, 1);
  render.buildRowHtml(file({ gaps: gaps({ '4-10': 'busy' }) }));
  assert.equal(builds, 2, 'a gap state change draws the body again');
  render.buildRowHtml(file({ gaps: gaps({ '4-10': 'busy' }, [{ start: 3, lines: ['x', 'y'] }]) }));
  assert.equal(builds, 3, 'newly opened lines draw the body again');
  render.buildRowHtml(file({ gaps: gaps({ '4-10': 'busy' }, [{ start: 3, lines: ['x', 'y'] }]), diff: { ...diff } }));
  assert.equal(builds, 4, 'a reloaded diff draws the body again');
  render.buildRowHtml(file({ gaps: gaps({}), reviewFindings: [{ line: 1, index: 0 }] }));
  render.buildRowHtml(file({ gaps: gaps({}), reviewFindings: [{ line: 1, index: 0 }] }));
  assert.equal(builds, 6, 'review comments are never served from the cache');
});
