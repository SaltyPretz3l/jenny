'use strict';

// new-test-file: covers the 2026-12-11 This chat Changes panel spec (inline diffs, multi-edit switcher,
// live header counts/tools, scroll/focus preservation, memoization, Shift+F10 menu, and unified fileDiffView
// rendering); tests/renderer-code-review-rail.test.js sits at its 600-line ceiling.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const actionButton = require('../renderer/inventory/action-button');
const fileDiffView = require('../renderer/chat/renderer-file-diff-view');
const { buildChangesHistory, summarizeHistoryTotals } = require('../renderer/features/renderer-changes-history-model');
const { buildAppliedHistory } = require('../renderer/features/renderer-suggested-changes-model');
const { createChatLines } = require('../renderer/features/renderer-changes-chat-lines');
const { createChangesView } = require('../renderer/features/renderer-changes-view');
const { createChangesWorkingTree } = require('../renderer/features/renderer-changes-working-tree');
const { escapeHtml } = require('../shared/string-utils');

const HASH_A = `sha256:${'aa'.repeat(32)}`;
const HASH_B = `sha256:${'bb'.repeat(32)}`;
const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r)); };

function makeChange(overrides = {}) {
  return {
    changeId: overrides.changeId || `c-${overrides.path || 'src/a.js'}`,
    turnId: 't1',
    toolCallId: 'call_1',
    toolName: 'edit_file',
    path: 'src/a.js',
    fileKey: `ws:${overrides.path || 'src/a.js'}`,
    status: 'modified',
    additions: 2,
    deletions: 1,
    callOutcome: 'succeeded',
    scripted: false,
    sensitive: false,
    afterHash: HASH_A,
    hashKind: 'diff_input_text',
    hunks: [{ oldStart: 2, oldLines: 2, newStart: 2, newLines: 3, lines: [' keep', '-old', '+new', '+extra'] }],
    ...overrides,
  };
}

test('C1: history model keeps all edits per turn+file, sums line counts, and buildAppliedHistory carries afterHash', () => {
  const e1 = makeChange({ changeId: 'c1', additions: 3, deletions: 1, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 3, lines: ['-a', '+b', '+c', '+d'] }] });
  const e2 = makeChange({ changeId: 'c2', toolName: 'run_command', scripted: true, additions: 4, deletions: 2 });
  const history = buildChangesHistory({ changes: [e1, e2], notices: [] }, [{ turnId: 't1', user: { content: 'Tighten budget' }, toolCalls: [] }]);
  assert.equal(history.turns.length, 1);
  const file = history.turns[0].files[0];
  assert.equal(file.edits.length, 2);
  assert.equal(file.edits[0].changeId, 'c1');
  assert.equal(file.edits[1].changeId, 'c2');
  assert.equal(file.additions, 7);
  assert.equal(file.deletions, 3);
  assert.deepEqual(summarizeHistoryTotals(history.turns), { fileCount: 1, additions: 7, deletions: 3 });

  const applied = buildAppliedHistory({
    entries: [{
      id: 's1', status: 'applied', kind: 'modify', path: 'src/x.js', title: 'Clamp window',
      applied: {
        change_set_id: 'cs-1', at: '2026-12-11T10:00:00Z', before_hash: 'sha256:00', after_hash: HASH_B, hash_kind: 'raw_bytes',
        diff: { additions: 5, deletions: 2, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ['-x', '+y', '+z'] }] },
      },
    }],
  }, { workspaceId: 'ws' });
  assert.equal(applied.changes[0].afterHash, HASH_B);
  assert.equal(applied.changes[0].hashKind, 'raw_bytes');
  assert.equal(applied.changes[0].additions, 5);
  assert.equal(applied.turns[0].files[0].edits.length, 1);
  assert.equal(applied.turns[0].files[0].additions, 5);
});

test('C2: renderDiff always renders unified fileDiffView markup with zero raw @@ headers and independent multi-file gap clicks', async () => {
  const rangeCalls = [];
  const lines = createChatLines({
    getBridge: () => ({
      getFileRange: async (req) => {
        rangeCalls.push(req);
        if (req.line_count === 1) return { ok: true, start_line: 1, lines: ['x'], total_lines: 20, after_hash: req.after_hash };
        return { ok: true, start_line: req.start_line, lines: Array.from({ length: req.line_count }, (_, i) => `ctx ${req.start_line + i}`), total_lines: 20, after_hash: req.after_hash };
      },
    }),
    getSessionId: () => 's1',
    escapeHtml,
    actionButton,
    fileDiffView,
    codeHighlight: null,
  });
  const cA = makeChange({ path: 'src/a.js', fileKey: 'ws:src/a.js', afterHash: HASH_A, hunks: [{ oldStart: 5, oldLines: 1, newStart: 5, newLines: 1, lines: ['-a', '+A'] }] });
  const cB = makeChange({ path: 'src/b.js', fileKey: 'ws:src/b.js', afterHash: HASH_B, hunks: [{ oldStart: 8, oldLines: 1, newStart: 8, newLines: 1, lines: ['-b', '+B'] }] });
  const history = { turns: [{ turnId: 't1', files: [{ path: 'src/a.js' }, { path: 'src/b.js' }] }] };

  const probingHtml = lines.renderDiff(cA, history);
  assert.doesNotMatch(probingHtml, /diff-hunk-header|@@/, 'no legacy @@ headers while probing');
  const earlierHtml = lines.renderDiff(cA, history, { isEarlierEdit: true });
  assert.doesNotMatch(earlierHtml, /diff-hunk-header|@@/);

  lines.renderDiff(cB, history);
  await settle();
  const readyA = lines.renderDiff(cA, history);
  const readyB = lines.renderDiff(cB, history);
  const dom = new JSDOM(`<!doctype html><body><div class="file-diff" data-diff-id="tc:t1::ws:src/a.js">${readyA}</div><div class="file-diff" data-diff-id="tc:t1::ws:src/b.js">${readyB}</div></body>`);
  const gapInA = dom.window.document.querySelector('[data-diff-id="tc:t1::ws:src/a.js"] button[data-changes-gap="1-4"]');
  assert.ok(gapInA);
  assert.equal(lines.handleClick(gapInA), true);
  await settle();
  assert.equal(rangeCalls[rangeCalls.length - 1].path, 'src/a.js', 'clicking gap in A reads A even after B rendered last');
});

test('C3/C4/C6: multi-edit switcher, filter + Escape, scroll/focus preservation, disabled Undo with reason, memoization, and Shift+F10', async () => {
  const dom = new JSDOM('<!doctype html><body><div id="mount"></div></body>', { url: 'http://localhost/' });
  const { document } = dom.window;
  const mountEl = document.getElementById('mount');
  const turns = [{ turnId: 't1', user: { content: 'Tighten budget cap' }, toolCalls: [] }];
  const e1 = makeChange({ changeId: 'c1', hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-FIRST_OLD', '+FIRST_NEW'] }] });
  const e2 = makeChange({ changeId: 'c2', hunks: [{ oldStart: 5, oldLines: 1, newStart: 5, newLines: 1, lines: ['-SECOND_OLD', '+SECOND_NEW'] }] });
  const other = makeChange({ changeId: 'c3', path: 'src/other.js', fileKey: 'ws:src/other.js' });
  let ledgerBuilds = 0;
  let headerStates = [];
  const view = createChangesView({
    host: 'panel',
    getSessionId: () => 's1',
    getTurnViewModels: () => turns,
    buildLedger: () => { ledgerBuilds += 1; return { changes: [e1, e2, other], notices: [] }; },
    renderDiffBody: (c, opts) => `<div class="mock-diff" data-earlier="${Boolean(opts?.isEarlierEdit)}">${c.hunks[0].lines.join(' ')}</div>`,
    openInWorkspace: () => {},
    openInGit: () => {},
    onHeaderStateChange: (s) => headerStates.push(s),
    actionButton,
    fileDiffView,
  });
  view.mount(mountEl);
  assert.equal(ledgerBuilds, 1);
  // Memoization: calling mount on same element with unchanged turns skips ledger rebuild.
  view.mount(mountEl);
  assert.equal(ledgerBuilds, 1, 'unchanged streaming render skips ledger rebuild');

  // Header summary counts and disabled Undo… with reason.
  assert.deepEqual(headerStates.at(-1), { fileCount: 2, additions: 6, deletions: 3, filterOpen: false, allExpanded: false });
  const undoBtn = mountEl.querySelector('.changes-history-undo-btn');
  assert.equal(undoBtn.textContent, 'Undo…');
  assert.equal(undoBtn.disabled, true);
  assert.equal(undoBtn.getAttribute('aria-disabled'), 'true');
  assert.equal(undoBtn.getAttribute('title'), 'No undo record for this turn.');

  // Multi-edit switcher defaults to Edit 2 (latest) and switches to Edit 1 in place while preserving scrollTop.
  const scroller = mountEl.querySelector('.changes-view-scroll');
  scroller.scrollTop = 180;
  assert.match(mountEl.querySelector('.mock-diff').textContent, /SECOND_NEW/);
  const edit1Btn = mountEl.querySelector('[data-changes-edit-step="t1::ws:src/a.js"][data-changes-edit-index="0"]');
  edit1Btn.focus();
  edit1Btn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.match(mountEl.querySelector('.mock-diff').textContent, /FIRST_NEW/);
  assert.equal(mountEl.querySelector('.mock-diff').getAttribute('data-earlier'), 'true');
  assert.equal(mountEl.querySelector('.changes-view-scroll').scrollTop, 180, 'scrollTop preserved across redraw');
  assert.equal(document.activeElement.getAttribute('data-changes-edit-index'), '0', 'focus stays on clicked edit pill');

  // Filter files + Escape clears then closes.
  view.toggleFilter();
  const input = mountEl.querySelector('[data-changes-tc-filter-input]');
  assert.ok(input);
  input.value = 'other';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(mountEl.querySelectorAll('.file-diff').length, 1);
  input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(input.value, '');
  assert.equal(mountEl.querySelectorAll('.file-diff').length, 2);
  input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(mountEl.querySelector('[data-changes-tc-filter-input]'), null);

  // Expand all / Collapse all toggles every visible file.
  view.toggleExpandAll();
  assert.equal(mountEl.querySelectorAll('.file-diff[data-expanded="true"]').length, 2);
  assert.equal(view.getHeaderState().allExpanded, true);
  view.toggleExpandAll();
  assert.equal(mountEl.querySelectorAll('.file-diff[data-expanded="true"]').length, 0);

  // Shift+F10 on a focused inline file row opens the file path menu.
  const shown = [];
  dom.window.inventoryContextMenu = { show: (opts) => shown.push(opts) };
  dom.window.rendererIdePathMenu = require('../renderer/features/renderer-ide-path-menu');
  dom.window.rendererPanelCodeActions = require('../renderer/features/renderer-panel-code-actions');
  const firstToggle = mountEl.querySelector('[data-file-diff-toggle]');
  firstToggle.focus();
  const ev = new dom.window.KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true });
  firstToggle.dispatchEvent(ev);
  assert.equal(ev.defaultPrevented, true);
  assert.equal(shown.length, 1);

  // "?" popover mounts outside any <ul role="listbox">.
  firstToggle.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '?', bubbles: true, cancelable: true }));
  const pop = mountEl.querySelector('.changes-popover');
  assert.ok(pop);
  assert.equal(pop.closest('ul'), null, 'popover is never a child of <ul>');

  view.dispose();
});

test('C5: shared header shows This chat counts and enables Filter & Expand all when files exist', async () => {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>');
  const { document } = dom.window;
  const toolCalls = [];
  const state = { fileCount: 3, additions: 22, deletions: 7, filterOpen: false, allExpanded: false };
  const wt = createChangesWorkingTree({
    getBridge: () => ({
      listChanges: async (req) => (req.scope === 'branch'
        ? { schema_version: 1, ok: true, state: 'not_applicable' }
        : { schema_version: 1, ok: true, state: 'available', data: { workspace_id: 'w', branch: 'main', files: [], file_count: 0, additions: 0, deletions: 0 } }),
      onChanged: () => () => {},
    }),
    getSessionId: () => 's1',
    getThisChatState: () => ({ ...state }),
    onThisChatTool: (kind) => { toolCalls.push(kind); if (kind === 'filter') state.filterOpen = !state.filterOpen; if (kind === 'expand') state.allExpanded = !state.allExpanded; },
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  const root = document.getElementById('root');
  wt.mount(root);
  wt.setScope('this_chat');
  await settle();
  assert.equal(root.querySelector('.changes-wt-summary-counts').textContent, '3 files +22 −7');
  const filterBtn = root.querySelector('[data-changes-wt-filter-toggle]');
  const expandBtn = root.querySelector('[data-changes-wt-expand-all]');
  assert.equal(filterBtn.disabled, false);
  assert.equal(expandBtn.disabled, false);
  filterBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  root.querySelector('[data-changes-wt-expand-all]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(toolCalls, ['filter', 'expand']);
  assert.equal(root.querySelector('[data-changes-wt-filter-toggle]').getAttribute('aria-pressed'), 'true');
  assert.equal(root.querySelector('[data-changes-wt-expand-all]').getAttribute('aria-label'), 'Collapse all');
  wt.dispose();
});

test('review fixes: tooltip, edit-bar listitem, popover cleanup, binary truncation, >40 expand cap, and Escape focus return', () => {
  const dom = new JSDOM('<!doctype html><body><div class="changes-detail-page"><button data-changes-wt-filter-toggle>Filter</button><div id="mount"></div></div></body>');
  const { document } = dom.window;
  const manyChanges = [];
  for (let i = 0; i < 42; i += 1) {
    manyChanges.push(makeChange({ changeId: `m${i}`, path: `src/f${i}.js`, fileKey: `src/f${i}.js`, turnId: 't1', additions: 1, deletions: 0 }));
  }
  manyChanges.push({
    changeId: 'bin1', path: 'assets/logo.png', fileKey: 'assets/logo.png', turnId: 't1',
    toolName: 'write_file', additions: 0, deletions: 0, hunks: [], truncated: true, truncationReason: 'binary',
  });
  const turns = [{ id: 't1', userText: 'Bulk update' }];
  const view = createChangesView({
    host: 'panel',
    getTurnViewModels: () => turns,
    buildLedger: () => ({ changes: manyChanges, notices: [] }),
    getSessionId: () => 's-big',
    getWorkspaceId: () => 'w1',
    actionButton,
    fileDiffView,
    renderDiffBody: (change) => fileDiffView.buildFileDiffBodyMarkup({ hunks: change.hunks }),
  });
  const mountEl = document.getElementById('mount');
  view.mount(mountEl);

  // Hover tooltip carries full path + writer attribution.
  const firstToggle = mountEl.querySelector('[data-file-diff-toggle]');
  assert.match(firstToggle.getAttribute('title'), /^src\/f0\.js · Changed by /);

  // Binary/truncated file renders truncation label instead of +0 −0.
  const binRow = mountEl.querySelector('.file-diff[data-diff-id="tc:t1::assets/logo.png"]');
  assert.ok(binRow);
  assert.equal(binRow.querySelector('.file-diff-truncated')?.textContent, 'binary file');
  assert.equal(binRow.querySelector('.file-diff-counts'), null);

  // Expand all with > 40 files caps at 40, flips allExpanded to true, and collapses all on next toggle.
  view.toggleExpandAll();
  assert.equal(view.getHeaderState().allExpanded, true);
  assert.equal(mountEl.querySelectorAll('.file-diff[data-expanded="true"]').length, 40);
  view.toggleExpandAll();
  assert.equal(view.getHeaderState().allExpanded, false);
  assert.equal(mountEl.querySelectorAll('.file-diff[data-expanded="true"]').length, 0);

  // Popover sets and cleans up aria-describedby on Escape.
  const activeToggle = mountEl.querySelector('[data-file-diff-toggle]');
  activeToggle.focus();
  activeToggle.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '?', bubbles: true, cancelable: true }));
  assert.equal(activeToggle.getAttribute('aria-describedby'), 'changes-popover');
  activeToggle.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(activeToggle.getAttribute('aria-describedby'), null);

  // Escape on empty filter returns focus to the shared Filter toggle button.
  view.toggleFilter();
  const input = mountEl.querySelector('[data-changes-tc-filter-input]');
  input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(document.activeElement, document.querySelector('[data-changes-wt-filter-toggle]'));

  view.dispose();
});

test('a completed line probe adds gap controls without replacing the file list or edit selector', async () => {
  const dom = new JSDOM('<main></main>');
  const root = dom.window.document.querySelector('main');
  const changes = [makeChange({ changeId: 'before' }), makeChange({ changeId: 'after' })];
  const lines = createChatLines({
    getBridge: () => ({ getFileRange: async () => ({ ok: true, total_lines: 20, lines: ['x'] }) }),
    getSessionId: () => 's1', escapeHtml, actionButton, fileDiffView,
    onProbe: item => view.refreshDiff(item),
  });
  const view = createChangesView({
    host: 'panel', getSessionId: () => 's1', getTurnViewModels: () => [{ turnId: 't1' }],
    buildLedger: () => ({ changes, notices: [] }), actionButton, fileDiffView,
    renderDiffBody: (item, options) => lines.renderDiff(item, view.getHistory(), options),
  });
  view.mount(root);
  const toggle = root.querySelector('[data-file-diff-toggle]');
  const edits = root.querySelector('.changes-edit-bar');
  assert.ok(toggle && edits);
  assert.equal(root.querySelector('[data-changes-gap]'), null);
  await settle();
  assert.ok(root.querySelector('[data-changes-gap]'));
  assert.equal(root.querySelector('[data-file-diff-toggle]'), toggle);
  assert.equal(root.querySelector('.changes-edit-bar'), edits);
  view.dispose();
  dom.window.close();
});

test('large timeline reveals paint the requested header first and supersede unfinished rows', async () => {
  const changes = Array.from({ length: 50 }, (_, i) => makeChange({ path: `file${i}.js` }));
  changes.push(makeChange({ turnId: 't2', path: 'new.js' }));
  let builds = 0;
  const painted = [];
  const dom = new JSDOM('<aside><div></div></aside>');
  const { document } = dom.window;
  const detailPanel = document.querySelector('aside > div');
  const rail = require('../renderer/features/renderer-code-review-rail').createCodeReviewRail({
    state: { ui: { artifactReview: {} } },
    dom: { artifactReviewPanel: document.querySelector('aside') },
    loadChangesView: async () => ({ createChangesView }),
    getTurnViewModelsForActiveSession: () => [{ turnId: 't1' }, { turnId: 't2' }],
    getActiveSessionId: () => 's1',
    renderArtifactReviewPanel: () => rail.renderRailContent({ detailPanel }),
    buildJennyChangeLedgerFromTurnViewModels: () => { builds++; return { changes, notices: [] }; },
    renderDiffBody: item => { painted.push(item.path); return item.path; },
  });
  const frames = new Map();
  const win = dom.window;
  win.requestAnimationFrame = fn => { frames.set(fn, fn); return fn; };
  win.cancelAnimationFrame = id => frames.delete(id);
  function tick() {
    const callbacks = [...frames.values()];
    frames.clear();
    callbacks.forEach(fn => fn());
  }
  rail.openCodeReviewTarget({ scope: 'turn', turnId: 't2' });
  await settle();
  tick();
  rail.openCodeReviewTarget({ scope: 'file', turnId: 't1', fileKey: 'ws:file25.js' });
  await settle();
  assert.equal(builds, 2);
  const toggle = document.activeElement;
  assert.equal(toggle.dataset.diffId, 'tc:t1::ws:file25.js');
  assert.ok(detailPanel.querySelector('.changes-diff-loading'));
  assert.equal(detailPanel.querySelectorAll('.changes-row-loading').length, 50);
  tick();
  assert.deepEqual(painted, []);
  tick();
  assert.deepEqual(painted, ['file25.js']);
  for (let i = 0; i < 55 && frames.size; i++) tick();
  assert.equal(detailPanel.querySelectorAll('.file-diff').length, 51);
  assert.equal(detailPanel.querySelector('.changes-row-loading'), null);
  assert.equal(document.activeElement, toggle);
  assert.deepEqual(painted, ['file25.js', 'new.js']);
  rail.openCodeReviewTarget({ scope: 'turn', turnId: 't1' });
  await settle();
  rail.dispose();
  assert.equal(frames.size, 0);
  win.close();
});

test('inline panel rows apply plain-code mode for created files and omit Open in Workspace for deleted files', () => {
  const dom = new JSDOM('<!doctype html><body><div id="mount"></div></body>');
  const mountEl = dom.window.document.getElementById('mount');
  const created = makeChange({
    changeId: 'c-new', path: 'src/fresh.js', fileKey: 'ws:src/fresh.js', status: 'created',
    hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, lines: ['+export const x = 1;', '+export const y = 2;'] }],
  });
  const deleted = makeChange({
    changeId: 'c-del', path: 'src/removed.js', fileKey: 'ws:src/removed.js', status: 'deleted',
    additions: 0, deletions: 1, hunks: [{ oldStart: 1, oldLines: 1, newStart: 0, newLines: 0, lines: ['-old();'] }],
  });
  const view = createChangesView({
    host: 'panel',
    getTurnViewModels: () => [{ id: 't1', userText: 'Add and remove' }],
    buildLedger: () => ({ changes: [created, deleted], notices: [] }),
    renderDiffBody: (item) => fileDiffView.buildFileDiffBodyMarkup({ hunks: item.hunks, path: item.path, status: item.status, lineNumbers: 'both' }),
    openInWorkspace: () => {},
  });
  view.mount(mountEl);
  view.toggleExpandAll();
  const createdRow = mountEl.querySelector('.file-diff[data-diff-id="tc:t1::ws:src/fresh.js"]');
  assert.ok(createdRow.querySelector('.file-diff-body--new-file'), 'confirmed created file uses plain-code body');
  assert.ok(createdRow.querySelector('[data-changes-open-workspace]'), 'created file still offers Open in Workspace');
  const deletedRow = mountEl.querySelector('.file-diff[data-diff-id="tc:t1::ws:src/removed.js"]');
  assert.equal(deletedRow.querySelector('[data-changes-open-workspace]'), null, 'deleted file omits invalid Open in Workspace even with changeId');
  view.dispose();
});
