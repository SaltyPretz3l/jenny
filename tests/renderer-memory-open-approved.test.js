// new-test-file: opening Settings > Memory on one approved memory is a new entry; no existing test file drives openMemoryHub or the page renderer's focus
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const actionButton = require('../renderer/inventory/action-button');
const { createMemoryActionController } = require('../renderer/features/renderer-memory-actions-utils');
const { createMemorySettingsRenderer } = require('../renderer/features/renderer-memory-settings-utils');

function row(id, projectId, extra = {}) {
  return {
    id, session_id: '', project_id: projectId, title: `Title ${id}`, lesson_text: `Text ${id}`, lesson_kind: 'preference', origin: 'user',
    always_on: false, status: 'active', scope_session_id: '', created_at: `2026-03-${10 + id}T12:00:00.000Z`, updated_at: `2026-03-${10 + id}T12:00:00.000Z`, ...extra,
  };
}

function managerState(memories) {
  return {
    sessions: [],
    memoryManager: {
      memories, scopeTab: 'project_general', scopeTabChosen: true, filter: 'all', searchQuery: '', approvedVisibleLimit: 200,
      pendingCandidates: [], pendingActionById: new Map(), pendingReviewActionByKey: new Map(), archivedByScope: new Map(), operationsByScope: new Map(),
      projects: [{ id: 'project_general', name: 'General' }, { id: 'project_garden', name: 'Garden' }],
    },
  };
}

test('openMemoryHub with an approved target resets the page choices, opens Settings and marks the list fresh after a read', async () => {
  const state = managerState([]);
  state.memoryManager.filter = 'fact';
  state.memoryManager.searchQuery = 'zzz';
  const opened = [];
  let renders = 0;
  const controller = createMemoryActionController({
    state,
    callbacks: { openSettingsSection: (...args) => opened.push(args) },
    helpers: { renderMemorySurfaces: () => { renders += 1; }, refreshApprovedMemories: async () => ({ memories: [] }) },
  });
  controller.openMemoryHub({ approvedTarget: { id: '5' } });
  const target = state.memoryManager.approvedTarget;
  assert.deepEqual(target, { id: 5, listFresh: false, applied: false, focused: false });
  assert.equal(state.memoryManager.scopeTabChosen, false);
  assert.equal(state.memoryManager.filter, 'all');
  assert.equal(state.memoryManager.searchQuery, '');
  assert.deepEqual(opened, [['memories', { refresh: true, source: 'memory' }]]);
  assert.equal(target.listFresh, false, 'not settled before the read answers');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(target.listFresh, true);
  assert.equal(renders, 1);

  controller.openMemoryHub({});
  assert.equal(state.memoryManager.approvedTarget, null, 'a plain open carries no approved target');
  controller.openMemoryHub({ approvedTarget: { id: 'x' } });
  assert.equal(state.memoryManager.approvedTarget, null, 'an unusable id is no target');
});

function pageRenderer(t, memories) {
  const previous = globalThis.inventoryActionButton;
  globalThis.inventoryActionButton = actionButton;
  t.after(() => { if (previous === undefined) delete globalThis.inventoryActionButton; else globalThis.inventoryActionButton = previous; });
  const dom = new JSDOM('<!DOCTYPE html><body><section id="memorySettingsSection" class="settings-section-active"><div id="approvedMemoryList"></div></section></body>');
  const { document } = dom.window;
  const state = managerState(memories);
  const hub = { memorySection: document.getElementById('memorySettingsSection'), approvedMemoryList: document.getElementById('approvedMemoryList') };
  const renderer = createMemorySettingsRenderer({
    state, escapeHtml: (value) => String(value), getDom: () => hub, getFieldValue: (entry, key) => entry[key], hasDraftChanges: () => false,
    searchText: () => '', sortPending: (list) => list, buildPendingKey: (a, b) => `${a}:${b}`, getKindLabel: (kind) => kind,
  });
  return { state, document, renderer, hub };
}

test('the page opens on the tab that lists the approved target and focuses its row', (t) => {
  const { state, document, renderer, hub } = pageRenderer(t, [row(1, 'project_general'), row(2, 'project_garden'), row(3, 'project_garden', { scope_session_id: 'chat-1' })]);
  state.memoryManager.scopeTabChosen = false;
  state.memoryManager.approvedTarget = { id: 3, listFresh: false, applied: false, focused: false };
  renderer.renderMemoryPage();
  assert.equal(state.memoryManager.scopeTab, 'project_garden');
  assert.equal(state.memoryManager.scopeTabChosen, true);
  assert.deepEqual([...hub.approvedMemoryList.querySelectorAll('article[data-memory-id]')].map((node) => node.dataset.memoryId), ['2', '3'], 'the project tab lists its own rows');
  const active = document.activeElement;
  assert.ok(active.classList.contains('memory-more'), 'the row control has the focus');
  assert.equal(active.closest('article[data-memory-id]').dataset.memoryId, '3');

  active.blur();
  renderer.renderMemoryPage();
  assert.notEqual(document.activeElement, active, 'the focus is taken once, not on every render');
});

test('an approved target that is no longer listed leaves the default tab and clears itself once the read is fresh', (t) => {
  const { state, document, renderer } = pageRenderer(t, [row(1, 'project_general'), row(2, 'project_garden')]);
  state.memoryManager.scopeTabChosen = false;
  state.memoryManager.approvedTarget = { id: 99, listFresh: false, applied: false, focused: false };
  renderer.renderMemoryPage();
  assert.ok(state.memoryManager.approvedTarget, 'a stale list does not settle it yet');
  state.memoryManager.approvedTarget.listFresh = true;
  renderer.renderMemoryPage();
  assert.equal(state.memoryManager.approvedTarget, null);
  assert.equal(state.memoryManager.scopeTab, 'project_general', 'the default tab, no error');
  assert.equal(document.activeElement, document.body);
});
