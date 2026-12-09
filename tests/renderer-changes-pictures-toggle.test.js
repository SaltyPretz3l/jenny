'use strict';

// new-test-file: the Pictures toggle in the Changes panel is a new surface, and
// tests/renderer-code-review-rail.test.js sits at 589 lines (the 600-line ratchet).
// Row 206: the toggle is a checkbox row under the page header's More, no longer a button in the panel header.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createCodeReviewRail } = require('../renderer/features/renderer-code-review-rail');
const changesViewModule = require('../renderer/features/renderer-changes-view');
const workingTreeModule = require('../renderer/features/renderer-changes-working-tree');
const contextMenu = require('../renderer/inventory/context-menu');

const HIDDEN_KEY = 'jenny.changesPictures.hidden.v1';
const HIDDEN_ATTR = 'data-change-pictures-hidden';
const LISTING = {
  schema_version: 1, ok: true, state: 'available', reason: null, sampled_at: null,
  data: { workspace_id: 'ws1', branch: 'main', files: [{ path: 'a.js', change: 'modified', binary: false, additions: 1, deletions: 0 }], file_count: 1, additions: 1, deletions: 0 },
};

const settle = () => new Promise((resolve) => setImmediate(resolve));

function mountChanges(t, { flags = {}, prepare } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><aside id="artifactReviewPanel"><div class="artifact-panel-header"><div class="artifact-panel-header-actions"><button id="artifactReviewCollapseButton"></button></div></div><div class="artifact-review-detail-panel"></div><div class="context-empty-state"></div></aside></body></html>', { url: 'https://jenny.test/' });
  t.after(() => { contextMenu.hide({ restoreFocus: false }); dom.window.close(); });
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
    getChatWorkspace: () => ({ listChanges: async (request) => (request.scope === 'branch' ? { ok: false } : LISTING), getChangeDiff: async () => ({ ok: false }), onChanged: () => () => {} }),
    getWorkingTreeModule: () => workingTreeModule,
    setArtifactRailMode: (mode) => { state.ui.artifactReview.mode = mode; },
    renderArtifactReviewPanel: () => { if (state.ui.artifactReview.mode === 'code_review') render(); },
  });
  rail.bind();
  t.after(() => rail.dispose());
  // The Pictures row of a freshly opened More menu (null when it is left out); the menu stays open for a click.
  const toggle = () => {
    contextMenu.hide({ restoreFocus: false });
    detailPanel.querySelector('[data-changes-more]').click();
    return Array.from(document.querySelectorAll('.inv-context-menu-item')).find((item) => item.textContent === 'Pictures') || null;
  };
  return { window: dom.window, root: document.documentElement, panel, state, rail, render, toggle, detailPanel };
}

async function openChanges(h) {
  h.rail.openWorkingTree({ ownerSessionId: 'sess_1', opener: null });
  for (let pass = 0; pass < 4; pass += 1) await settle();
}

test('More carries a Pictures row that flips the stored preference at once', async (t) => {
  const h = mountChanges(t);
  await openChanges(h);
  assert.equal(h.panel.querySelector('.artifact-panel-header [data-changes-pictures-toggle]'), null, 'no button in the panel header');
  const row = h.toggle();
  assert.ok(row, 'the row is offered');
  assert.equal(row.getAttribute('role'), 'menuitemcheckbox');
  assert.equal(row.getAttribute('aria-checked'), 'true', 'pictures are shown by default');
  assert.equal(h.root.hasAttribute(HIDDEN_ATTR), false);
  row.click();
  assert.equal(h.window.localStorage.getItem(HIDDEN_KEY), '1');
  assert.equal(h.root.hasAttribute(HIDDEN_ATTR), true, 'the panel repaints with the pictures hidden');
  assert.equal(h.toggle().getAttribute('aria-checked'), 'false');
  h.toggle().click();
  assert.equal(h.window.localStorage.getItem(HIDDEN_KEY), null);
  assert.equal(h.root.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(h.toggle().getAttribute('aria-checked'), 'true');
});

test('a stored hide preference applies when Changes opens and shows the row unticked', async (t) => {
  const h = mountChanges(t, { prepare: (win) => win.localStorage.setItem(HIDDEN_KEY, '1') });
  await openChanges(h);
  assert.equal(h.root.hasAttribute(HIDDEN_ATTR), true);
  assert.equal(h.toggle().getAttribute('aria-checked'), 'false');
});

test('with the feature flag off the row is left out, and it leaves when the flag turns off', async (t) => {
  const off = mountChanges(t, { flags: { change_pictures: false } });
  await openChanges(off);
  assert.equal(off.toggle(), null);
  const on = mountChanges(t);
  await openChanges(on);
  assert.ok(on.toggle());
  on.state.features.featureFlags.change_pictures = false;
  on.render();
  assert.equal(on.toggle(), null);
});

test('storage that throws does not break the toggle', async (t) => {
  const h = mountChanges(t, { prepare: (win) => Object.defineProperty(win, 'localStorage', { configurable: true, get() { throw new Error('denied'); } }) });
  await openChanges(h);
  h.toggle().click();
  assert.equal(h.root.hasAttribute(HIDDEN_ATTR), true, 'the view follows the click without storage');
  assert.equal(h.toggle().getAttribute('aria-checked'), 'false');
});
