'use strict';

/* Stage-surface controller — the single owner of editor-stage visibility
 * (renderer/features/renderer-ide-stage-surface-controller.js). Covers the
 * four-way mutual exclusivity (including the exploded view, handoff §B.1),
 * the editor-activation reset + its one-shot bootstrap suppression
 * (handoff §C.2), and the sync() fan-out contract to the map/exploded stage
 * siblings. Pure factory tests with hand-rolled stubs. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');
const ideState = require('../renderer/features/renderer-ide-state');
const {
  createIdeStageSurfaceController,
} = require('../renderer/features/renderer-ide-stage-surface-controller');

function makeHarness({ windowRef } = {}) {
  const dom = new JSDOM(`
    <div id="main">
      <nav id="breadcrumbs"></nav>
      <div id="editorHost"><button id="editorFocus">Editor</button></div>
      <textarea id="editorFallback"></textarea>
      <div id="emptyState"></div>
      <div id="previewHost" class="hidden"></div>
    </div>
  `);
  const previewHost = dom.window.document.getElementById('previewHost');
  const main = dom.window.document.getElementById('main');
  const editorHost = dom.window.document.getElementById('editorHost');
  const editorFallback = dom.window.document.getElementById('editorFallback');
  const emptyState = dom.window.document.getElementById('emptyState');
  const ide = ideState.createIdeUiState();
  const calls = { persist: 0, render: 0, map: [], explode: [], previewSync: [], logs: [] };
  const controller = createIdeStageSurfaceController({
    getDom: () => ({
      ideMain: main,
      ideEditorHost: editorHost,
      ideEditorFallback: editorFallback,
      ideEmptyState: emptyState,
      idePreviewHost: previewHost,
    }),
    getIde: () => ide,
    ideStateUtils: ideState,
    schedulePersist: () => { calls.persist += 1; },
    requestRender: () => { calls.render += 1; },
    appendClientLog: (level, event, meta) => calls.logs.push({ level, event, meta }),
    windowRef: windowRef || dom.window,
    mapController: { syncVisibility: (key) => calls.map.push(key) },
    explodeController: { syncVisibility: (path) => calls.explode.push(path) },
    getPreviewStage: () => ({ sync: (active) => calls.previewSync.push(active) }),
  });
  return {
    ide,
    calls,
    controller,
    previewHost,
    main,
    editorHost,
    editorFallback,
    emptyState,
    dom,
  };
}

test('default surface is editor; sync hides every overlay host', (t) => {
  const h = makeHarness();
  t.after(() => h.controller.dispose());
  assert.equal(h.controller.getEffectiveSurface(), 'editor');
  assert.equal(h.controller.sync(), 'editor');
  assert.equal(h.previewHost.classList.contains('hidden'), true);
  assert.deepEqual(h.calls.map, [''], 'map fed the empty key (inactive)');
  assert.deepEqual(h.calls.explode, [''], 'no active tab → empty cluster path');
  assert.deepEqual(h.calls.previewSync, [false]);
  assert.equal(h.main.dataset.stageSurface, 'editor');
  assert.equal(h.editorHost.hasAttribute('inert'), false);
  assert.equal(h.editorHost.getAttribute('aria-hidden'), 'false');
});

test('activate stores the surface, persists once, renders, and drives exclusivity through sync', (t) => {
  const h = makeHarness();
  t.after(() => h.controller.dispose());
  assert.equal(h.controller.activate('file_map'), 'file_map');
  assert.equal(h.ide.activeStageSurface, 'file_map');
  assert.equal(h.calls.persist, 1);
  assert.equal(h.calls.render, 1);
  h.controller.sync();
  assert.equal(h.calls.map.at(-1), ideState.MAP_TAB_ID, 'map gets the synthetic active key');
  assert.equal(h.calls.explode.at(-1), '', 'exploded is forced hidden while the map is on stage');
  assert.equal(h.previewHost.classList.contains('hidden'), true, 'preview host stays hidden');

  assert.equal(h.controller.activate('preview'), 'preview');
  h.controller.sync();
  assert.equal(h.previewHost.classList.contains('hidden'), false, 'preview host reveals');
  assert.equal(h.calls.map.at(-1), '', 'map hides when preview takes the stage');
  assert.equal(h.calls.previewSync.at(-1), true);
  assert.equal(h.main.dataset.stageSurface, 'preview');
  for (const layer of [h.editorHost, h.editorFallback, h.emptyState]) {
    assert.equal(layer.hasAttribute('inert'), true, 'mounted editor layer is inert under Preview');
    assert.equal(layer.getAttribute('aria-hidden'), 'true');
  }

  // Re-activating the same surface re-renders but does not re-persist.
  const persistBefore = h.calls.persist;
  h.controller.activate('preview');
  assert.equal(h.calls.persist, persistBefore, 'same-surface activation skips the persist');
});

test('non-editor stages release focus from the mounted editor cluster and restore it on return', (t) => {
  const h = makeHarness();
  t.after(() => h.controller.dispose());
  const focusTarget = h.dom.window.document.getElementById('editorFocus');
  focusTarget.focus();
  assert.equal(h.dom.window.document.activeElement, focusTarget);

  h.controller.activate('preview');
  h.controller.sync();
  assert.notEqual(h.dom.window.document.activeElement, focusTarget);

  h.controller.activate('editor');
  h.controller.sync();
  assert.equal(h.editorHost.hasAttribute('inert'), false);
  assert.equal(h.editorHost.getAttribute('aria-hidden'), 'false');
});

test('stage CSS hides mounted editor layers and Preview breadcrumbs through the surface marker', () => {
  const css = loadCascade();
  assertDeclares(css, '.ide-main[data-stage-surface]:not([data-stage-surface="editor"]) .ide-editor-host', { visibility: 'hidden' });
  assertDeclares(css, '.ide-main[data-stage-surface="preview"] > .ide-breadcrumbs', { display: 'none' });
});

test('unknown targets are rejected with a WARN and never stored', (t) => {
  const h = makeHarness();
  t.after(() => h.controller.dispose());
  assert.equal(h.controller.activate('bogus'), 'editor', 'unknown surface → rejected');
  assert.equal(h.ide.activeStageSurface, 'editor');
  assert.equal(h.calls.logs.at(-1)?.event, 'ide_stage.activate_rejected');
});

test('exploded derives from the active tab viewMode and excludes the other surfaces', (t) => {
  const h = makeHarness();
  t.after(() => h.controller.dispose());
  ideState.openTab(h.ide, 'src/app.ts');
  ideState.setTabViewMode(h.ide, 'src/app.ts', 'exploded');
  assert.equal(h.controller.getEffectiveSurface(), 'exploded');
  h.controller.sync();
  assert.equal(h.calls.explode.at(-1), 'src/app.ts', 'exploded gets the cluster path');
  assert.equal(h.calls.map.at(-1), '', 'map hidden while exploded is on stage');
  assert.equal(h.previewHost.classList.contains('hidden'), true);

  // Preview wins over an exploded-eligible tab when explicitly activated…
  h.controller.activate('preview');
  h.controller.sync();
  assert.equal(h.controller.getEffectiveSurface(), 'preview');
  assert.equal(h.calls.explode.at(-1), '', 'exploded forced hidden under preview (no stacking)');

  // …and returning to the editor cluster restores the tab's own mode.
  h.controller.activate('editor');
  assert.equal(h.controller.getEffectiveSurface(), 'exploded');

  // A non-TS/JS active tab can never derive exploded.
  ideState.openTab(h.ide, 'docs/readme.md');
  assert.equal(h.controller.getEffectiveSurface(), 'editor');
});

test('noteEditorActivation resets preview/file_map to the editor cluster; suppression spans one restore open', async (t) => {
  const h = makeHarness();
  t.after(() => h.controller.dispose());
  h.controller.activate('file_map');
  h.controller.noteEditorActivation();
  assert.equal(h.ide.activeStageSurface, 'editor', 'document activation pulls the stage back');

  h.controller.activate('preview');
  const result = await h.controller.suppressActivationResetDuring(async () => {
    h.controller.noteEditorActivation();
    h.controller.noteEditorActivation(); // the lifecycle hook and the window event both fire per open
    return true;
  });
  assert.equal(result, true, 'the guarded open result passes through');
  assert.equal(h.ide.activeStageSurface, 'preview', 'suppressed for the whole restore open');
  h.controller.noteEditorActivation();
  assert.equal(h.ide.activeStageSurface, 'editor', 'the suppression does not persist');
});

test('a failed restore open lifts the suppression so the next real activation still resets', async (t) => {
  const h = makeHarness();
  t.after(() => h.controller.dispose());
  h.controller.activate('preview');
  await assert.rejects(h.controller.suppressActivationResetDuring(async () => { throw new Error('open failed'); }));
  assert.equal(await h.controller.suppressActivationResetDuring(() => false), false, 'a refused open settles too');
  h.controller.noteEditorActivation();
  assert.equal(h.ide.activeStageSurface, 'editor');
});

test('the ide:active-file-changed window event drives the reset (diff/ghost-edit channel)', (t) => {
  const h = makeHarness();
  t.after(() => h.controller.dispose());
  h.controller.bindEvents();
  h.controller.activate('file_map');
  h.dom.window.dispatchEvent(new h.dom.window.CustomEvent('ide:active-file-changed', {
    detail: { path: 'src/app.ts' },
  }));
  assert.equal(h.ide.activeStageSurface, 'editor');
  // After dispose the listener is gone.
  h.controller.activate('file_map');
  h.controller.dispose();
  h.dom.window.dispatchEvent(new h.dom.window.CustomEvent('ide:active-file-changed', {
    detail: { path: 'src/app.ts' },
  }));
  assert.equal(h.ide.activeStageSurface, 'file_map', 'disposed controller no longer listens');
});

test('toggle: re-toggling the active surface returns to the editor; toggling an inactive surface activates it', (t) => {
  const h = makeHarness();
  t.after(() => h.controller.dispose());
  assert.equal(h.controller.activate('preview'), 'preview');
  assert.equal(h.controller.toggle('preview'), 'editor', 'toggling the already-active surface returns to editor');
  assert.equal(h.ide.activeStageSurface, 'editor');

  assert.equal(h.controller.toggle('file_map'), 'file_map', 'toggling an inactive surface activates it');
  assert.equal(h.ide.activeStageSurface, 'file_map');

  assert.equal(h.controller.toggle('file_map'), 'editor', 'toggling it again returns to editor');
});

test('toggle after dispose returns the effective surface without mutating state', (t) => {
  const h = makeHarness();
  h.controller.activate('preview');
  h.controller.dispose();
  assert.equal(h.controller.toggle('preview'), 'preview', 'disposed controller reports the frozen effective surface');
  assert.equal(h.ide.activeStageSurface, 'preview', 'no further mutation after dispose');
});

test('sync degrades cleanly when sibling controllers and the preview host are absent', () => {
  const ide = ideState.createIdeUiState();
  const controller = createIdeStageSurfaceController({
    getDom: () => ({}),
    getIde: () => ide,
    ideStateUtils: ideState,
  });
  assert.equal(controller.sync(), 'editor');
  controller.dispose();
});
