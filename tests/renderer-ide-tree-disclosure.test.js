'use strict';

// new-test-file: renderer-ide-tree.test.js is already past the 600-line cap, so the Explorer
// disclosure markup (row 250) gets its own small file beside renderer-ide-tree-header-project.test.js.
//
// Explorer rows draw the shared inventory chevron instead of a text triangle: an expanded directory
// carries one `.inv-disclosure-chevron.is-open` (tree items nest, so the row's aria-expanded cannot
// turn it), a collapsed one the same chevron closed, a file or symlink none. Every row keeps the
// `.ide-tree-twisty` slot so names stay aligned.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createIdeTree } = require('../renderer/features/renderer-ide-tree');
const ideStateUtils = require('../renderer/features/renderer-ide-state');
const { buildIdeDom, settle } = require('./helpers/ide-tree-harness');

async function paintTree() {
  const { getDom } = buildIdeDom();
  const ide = ideStateUtils.createIdeUiState();
  ide.expandedDirs.add('src');
  const listings = {
    '': [
      { name: 'src', relPath: 'src', kind: 'directory' },
      { name: 'lib', relPath: 'lib', kind: 'directory' },
      { name: 'a.js', relPath: 'a.js', kind: 'file' },
      { name: 'link', relPath: 'link', kind: 'symlink' },
    ],
    src: [{ name: 'b.js', relPath: 'src/b.js', kind: 'file' }],
  };
  const tree = createIdeTree({
    getDom,
    getIde: () => ide,
    getMountEl: () => getDom().ideRailPanel,
    isActivePanel: () => true,
    getWorkspaceFsApi: () => ({
      async listDirectory(payload) { return { entries: listings[payload.path || ''] || [] }; },
    }),
  });
  tree.bindEvents();
  tree.refreshRoot();
  await settle();
  return getDom().ideRailPanel;
}

const slot = (panel, path) => panel.querySelector(`[data-ide-tree-path="${path}"] .ide-tree-twisty`);

test('an expanded directory row draws one open shared chevron, a collapsed one a closed chevron', async () => {
  const panel = await paintTree();
  const open = slot(panel, 'src').querySelectorAll('.inv-disclosure-chevron');
  assert.equal(open.length, 1);
  assert.ok(open[0].classList.contains('is-open'));
  assert.equal(open[0].getAttribute('aria-hidden'), 'true');
  const closed = slot(panel, 'lib').querySelectorAll('.inv-disclosure-chevron');
  assert.equal(closed.length, 1);
  assert.ok(!closed[0].classList.contains('is-open'));
  assert.doesNotMatch(panel.textContent, /[▸▾]/, 'no text triangle is left in the tree');
});

test('file rows keep the empty alignment slot and symlinks keep their arrow, neither with a chevron', async () => {
  const panel = await paintTree();
  const file = slot(panel, 'a.js');
  assert.ok(file, 'a file keeps the slot so names align');
  assert.equal(file.textContent, '');
  assert.equal(file.querySelector('.inv-disclosure-chevron'), null);
  const link = slot(panel, 'link');
  assert.equal(link.textContent, '↗');
  assert.equal(link.querySelector('.inv-disclosure-chevron'), null);
  assert.equal(panel.querySelectorAll('.inv-disclosure-chevron').length, 2, 'only the two directories carry one');
});

test('the Explorer slot is a 16px box and the shared chevron is the only RTL mirror', () => {
  const { loadCascade, assertDeclares } = require('./helpers/css-cascade');
  const css = loadCascade({ sheets: ['styles/foundation.css', 'styles/ide-view.css', 'renderer/inventory/inventory-disclosure.css'] });
  assertDeclares(css, '.ide-tree-twisty', { width: '16px', flex: 'none' });
  // Nothing mirrors the slot itself (the old text-twisty mirror is gone), so the chevron is mirrored exactly once.
  assert.equal(css.rulesMatching((rule) => /ide-tree-twisty/.test(rule.selector) && rule.declarations.some(([prop]) => prop === 'transform')).length, 0);
  assertDeclares(css, '.inv-disclosure-chevron:where(:dir(rtl))', { transform: 'scaleX(-1)' });
});
