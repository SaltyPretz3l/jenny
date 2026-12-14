'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const {
  buildSettingsSearchIndex,
  searchSettingsIndex,
  searchSettingsSectionIds,
  buildSettingsSearchBoxMarkup,
  createSettingsSearchController,
} = require('../renderer/shell/renderer-settings-search.js');
const { createSettingsNavController } = require('../renderer/shell/renderer-settings-nav-utils.js');
const registry = require('../renderer/shell/renderer-settings-section-registry.js');
const fieldCopy = require('../renderer/shell/renderer-settings-field-copy.js');
const searchInputDomId = 'settingsSearchInput';
const searchResultsDomId = 'settingsSearchResults';
const searchStatusDomId = 'settingsSearchStatus';

// ── Pure index / matching logic ───────────────────────────────────────────

test('buildSettingsSearchIndex includes every registry section and every search projection entry', () => {
  const index = buildSettingsSearchIndex();
  const sectionIds = registry.getSettingsSections().map((section) => section.id);
  const sectionEntries = index.filter((entry) => entry.kind === 'section');
  assert.equal(sectionEntries.length, sectionIds.length);

  const fieldEntries = index.filter((entry) => entry.kind === 'field');
  const projection = fieldCopy.listSettingsSearchEntries();
  assert.equal(fieldEntries.length, projection.length);
  assert.ok(fieldEntries.length > fieldCopy.listSettingsFieldCopyEntries().length, 'descriptor-only entries (Advanced, Runtime limits) join the index');
  for (const sectionId of ['advanced', 'notifications']) {
    assert.ok(fieldEntries.some((entry) => entry.sectionId === sectionId), `${sectionId}: at least one searchable field`);
  }
  assert.ok(searchSettingsIndex(index, 'tool calls per turn').some((hit) => hit.id === 'advancedTuningField-maxToolsPerTurn'));
  assert.ok(searchSettingsIndex(index, 'programs').some((hit) => hit.id === 'runtime_limit_resources_native_processes'));
});

test('a search hit opens the rare fold and flashes the enclosing stacked row', () => {
  const app = buildNavDom();
  const { window } = app.dom;
  const documentRef = window.document;
  window.requestAnimationFrame = cb => { cb(); return 0; };
  documentRef.querySelector('.settings-nav-header').insertAdjacentHTML('beforeend', buildSettingsSearchBoxMarkup());
  documentRef.body.insertAdjacentHTML('beforeend', '<section class="settings-card" data-settings-section="advanced"><details><summary>Rarely needed</summary><div class="settings-field" data-settings-field="limitsRow-inlinePayload"><span data-limits-line="advancedTuningField-maxInlinePayloadBytes"><input id="advancedTuningField-maxInlinePayloadBytes"></span></div></details></section>');
  const activated = [];
  const controller = createSettingsSearchController({ documentRef, settingsNav: documentRef.querySelector('.settings-nav'), navigateToSection: id => activated.push(id) });
  controller.bind();
  controller.runQuery('inline payload cap');
  documentRef.getElementById(searchInputDomId).dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.deepEqual(activated, ['advanced']);
  assert.equal(documentRef.querySelector('details').open, true);
  assert.equal(documentRef.querySelector('[data-settings-field="limitsRow-inlinePayload"]').getAttribute('data-search-hit'), 'true');
  assert.equal(documentRef.getElementById('advancedTuningField-maxInlinePayloadBytes').hasAttribute('data-search-hit'), false);
  controller.dispose(); app.dispose();
});

test('merged Skills section routes search hits to its Extensions host', () => {
  const index = buildSettingsSearchIndex();
  const skillsSectionEntry = index.find((entry) => entry.kind === 'section' && entry.rawSectionId === 'skills');
  assert.ok(skillsSectionEntry, 'skills section entry present');
  assert.equal(skillsSectionEntry.sectionId, 'extensions');
  assert.equal(index.some((entry) => entry.rawSectionId === 'tips'), false);
  assert.equal(index.some((entry) => entry.rawSectionId === 'proactive'), false);
});

test('searchSettingsIndex is a case-insensitive substring match over label + description + section label', () => {
  const index = buildSettingsSearchIndex();

  const byLabel = searchSettingsIndex(index, 'USE MEMORY IN THIS CHAT');
  assert.ok(byLabel.some((hit) => hit.id === 'contextIncludeMemoryToggle'));

  const byDescription = searchSettingsIndex(index, 'wait after you stop typing');
  assert.ok(byDescription.some((hit) => hit.id === 'editorAutoSaveDelayInput'));

  const bySectionLabel = searchSettingsIndex(index, 'usage');
  assert.ok(bySectionLabel.some((hit) => hit.kind === 'section' && hit.sectionId === 'usage'));

  // The Model library folded into Models (2026-09-21): its old name and the
  // things people do there keep resolving to the Models card via keywords.
  for (const query of ['model library', 'library', 'gguf']) {
    assert.ok(
      searchSettingsIndex(index, query).some((hit) => hit.kind === 'section' && hit.sectionId === 'models'),
      `"${query}" must reach the Models section`
    );
  }
});

test('searchSettingsIndex exposes the local profile editor and retires sign-out search', () => {
  const index = buildSettingsSearchIndex();

  const byKeyword = searchSettingsIndex(index, 'display name');
  assert.ok(byKeyword.some((hit) => hit.id === 'saveLocalProfileButton'));
  assert.equal(searchSettingsIndex(index, 'logout').some((hit) => hit.id === 'settingsLogoutButton'), false);
  assert.equal(fieldCopy.SETTINGS_FIELD_COPY.settingsLogoutButton, undefined);
});

test('field-copy index has entries for the profile (General since row 133) and editor sections', () => {
  const index = buildSettingsSearchIndex();
  const fieldEntries = index.filter((entry) => entry.kind === 'field');

  assert.equal(fieldEntries.find((entry) => entry.id === 'saveLocalProfileButton')?.sectionId, 'general', 'the profile name moved to General');
  assert.ok(index.some((entry) => entry.kind === 'section' && entry.sectionId === 'account'), 'Data & privacy stays a search hit');

  const editorFields = fieldEntries.filter((entry) => entry.sectionId === 'editor');
  assert.ok(editorFields.length >= 1, 'editor section has at least one searchable field');
  assert.equal(fieldEntries.some((entry) => entry.sectionId === 'harness'), false);
});

test('startup model loading field copy resolves to Models', () => {
  assert.equal(fieldCopy.getSettingsFieldCopy('modelStartupLoadToggle')?.sectionId, 'models');
});

test('searchSettingsIndex orders field hits before section hits and returns [] for empty query', () => {
  const index = buildSettingsSearchIndex();
  const hits = searchSettingsIndex(index, 'tools');
  assert.ok(hits.length > 1);
  const firstSectionIndex = hits.findIndex((hit) => hit.kind === 'section');
  const lastFieldIndex = hits.map((hit) => hit.kind).lastIndexOf('field');
  if (firstSectionIndex !== -1 && lastFieldIndex !== -1) {
    assert.ok(lastFieldIndex < firstSectionIndex, 'field hits precede section hits');
  }
  assert.deepEqual(searchSettingsIndex(index, ''), []);
  assert.deepEqual(searchSettingsIndex(index, '   '), []);
  assert.deepEqual(searchSettingsIndex(index, 'no-such-setting-xyz'), []);
});

test('searchSettingsSectionIds returns distinct, host-resolved section ids', () => {
  const index = buildSettingsSearchIndex();
  // 'quick capture' is the retained Home entry, on General since row 133; the contextual-tips control is gone (checkpoint 1, D2).
  const ids = searchSettingsSectionIds(index, 'quick capture');
  assert.ok(ids.includes('general'));
  assert.ok(!ids.includes('home'), 'a merged page resolves to its host');
  assert.ok(!ids.includes('tips'), 'retired Settings section must not appear');
  assert.ok(!ids.includes('proactive'), 'retired Settings section must not appear');
  assert.equal(new Set(ids).size, ids.length, 'ids are distinct');
});

// ── DOM wiring ─────────────────────────────────────────────────────────────

function buildNavDom() {
  const dom = new JSDOM(`
    <!doctype html>
    <html>
      <body>
        <nav class="settings-nav">
          <div class="settings-nav-header"></div>
          <div class="settings-nav-scroll">
            <button class="settings-nav-item" data-settings-section="models" role="tab" tabindex="0" aria-selected="true">Models</button>
            <button class="settings-nav-item" data-settings-section="chat" role="tab" tabindex="-1" aria-selected="false">Chat</button>
            <button class="settings-nav-item" data-settings-section="tools" role="tab" tabindex="-1" aria-selected="false">Tools</button>
            <button class="settings-nav-item" data-settings-section="account" role="tab" tabindex="-1" aria-selected="false">Account</button>
          </div>
        </nav>
        <div class="settings-content-scroll">
          <section class="settings-card" data-settings-section="models"></section>
          <section class="settings-card" data-settings-section="chat">
            <div data-settings-field="contextIncludeMemoryToggle"></div>
          </section>
          <section class="settings-card" data-settings-section="tools"></section>
          <section class="settings-card" data-settings-section="account"></section>
        </div>
      </body>
    </html>
  `, { pretendToBeVisual: true, url: 'http://localhost/' });

  const app = {
    dom,
    dispose() {
      dom.window.close();
    },
  };
  return app;
}

test('createSettingsSearchController renders results and filters the nav rail', (t) => {
  const app = buildNavDom();
  t.after(() => app.dispose());
  const { window } = app.dom;
  const documentRef = window.document;
  const header = documentRef.querySelector('.settings-nav-header');
  header.insertAdjacentHTML('beforeend', buildSettingsSearchBoxMarkup());

  const settingsNav = documentRef.querySelector('.settings-nav');
  const activated = [];
  const controller = createSettingsSearchController({
    documentRef,
    settingsNav,
    navigateToSection: (sectionId) => activated.push(sectionId),
  });
  controller.bind();

  const input = documentRef.getElementById(searchInputDomId);
  const results = documentRef.getElementById(searchResultsDomId);
  assert.ok(input);
  assert.ok(results);
  const searchField = input.closest('.settings-search-input');
  assert.ok(searchField?.classList.contains('rail-search-field'), 'Settings consumes the shared rail search visual contract');
  assert.ok(input.classList.contains('inv-text-field-control'), 'the inventory text-field control contract remains intact');
  assert.equal(results.hidden, true);
  assert.equal(input.getAttribute('role'), 'combobox');
  assert.equal(input.getAttribute('aria-autocomplete'), 'list');
  assert.equal(input.getAttribute('aria-controls'), searchResultsDomId);
  assert.equal(input.getAttribute('aria-describedby'), searchStatusDomId);
  assert.equal(input.getAttribute('aria-expanded'), 'false');

  controller.runQuery('use memory in this chat');
  assert.equal(results.hidden, false);
  assert.equal(input.getAttribute('aria-expanded'), 'true');
  const hits = controller.getActiveHits();
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].id, 'contextIncludeMemoryToggle');

  const contextItem = settingsNav.querySelector('[data-settings-section="chat"]');
  const modelsItem = settingsNav.querySelector('[data-settings-section="models"]');
  assert.equal(contextItem.classList.contains('settings-nav-item-search-hidden'), false);
  assert.equal(modelsItem.classList.contains('settings-nav-item-search-hidden'), true);

  controller.runQuery('');
  assert.equal(results.hidden, true);
  assert.equal(input.getAttribute('aria-expanded'), 'false');
  assert.equal(modelsItem.classList.contains('settings-nav-item-search-hidden'), false);

  controller.dispose();
});

test('UIUX-038: a nonblank query with zero matches announces no-results and filters the nav to nothing', (t) => {
  const app = buildNavDom();
  t.after(() => app.dispose());
  const { window } = app.dom;
  const documentRef = window.document;
  const header = documentRef.querySelector('.settings-nav-header');
  header.insertAdjacentHTML('beforeend', buildSettingsSearchBoxMarkup());

  const settingsNav = documentRef.querySelector('.settings-nav');
  const controller = createSettingsSearchController({
    documentRef,
    settingsNav,
    navigateToSection: () => {},
  });
  controller.bind();

  const status = documentRef.getElementById(searchStatusDomId);
  assert.ok(status, 'status region exists in the search box markup');
  assert.equal(status.getAttribute('role'), 'status');
  assert.equal(status.getAttribute('aria-live'), 'polite');
  assert.equal(status.textContent, '', 'nothing announced before any query runs');

  controller.runQuery('zzz-definitely-not-a-real-setting-zzz');

  const results = documentRef.getElementById(searchResultsDomId);
  assert.equal(results.hidden, true, 'the (empty) results listbox stays hidden');
  assert.equal(controller.getActiveHits().length, 0);
  assert.match(status.textContent, /no settings match/i, 'the miss is announced via the status region');

  // The nav rail must filter to NOTHING for a real zero-hit query -- not
  // silently restore the full, unfiltered nav (the UIUX-038 defect).
  for (const item of settingsNav.querySelectorAll('[data-settings-section]')) {
    assert.equal(item.classList.contains('settings-nav-item-search-hidden'), true,
      `"${item.getAttribute('data-settings-section')}" must be hidden -- the query matched nothing`);
  }

  // A real match afterwards clears the no-results announcement and restores
  // that section's nav visibility.
  controller.runQuery('use memory in this chat');
  assert.equal(status.textContent, '', 'a real match clears the no-results announcement');
  const contextItem = settingsNav.querySelector('[data-settings-section="chat"]');
  assert.equal(contextItem.classList.contains('settings-nav-item-search-hidden'), false);

  // Clearing the query (not just a miss) also clears the announcement and
  // restores the full nav.
  controller.runQuery('');
  assert.equal(status.textContent, '', 'a cleared query has nothing to announce');
  const modelsItem = settingsNav.querySelector('[data-settings-section="models"]');
  assert.equal(modelsItem.classList.contains('settings-nav-item-search-hidden'), false);

  controller.dispose();
});

test('activating a result navigates to the host section and flashes the hit row', (t) => {
  const app = buildNavDom();
  t.after(() => app.dispose());
  const { window } = app.dom;
  const documentRef = window.document;
  window.requestAnimationFrame = (cb) => { cb(); return 0; };
  const header = documentRef.querySelector('.settings-nav-header');
  header.insertAdjacentHTML('beforeend', buildSettingsSearchBoxMarkup());

  const settingsNav = documentRef.querySelector('.settings-nav');
  const activated = [];
  const controller = createSettingsSearchController({
    documentRef,
    settingsNav,
    navigateToSection: (sectionId) => activated.push(sectionId),
  });
  controller.bind();

  controller.runQuery('use memory in this chat');
  const input = documentRef.getElementById(searchInputDomId);
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

  assert.deepEqual(activated, ['chat']);
  const toggleWrapper = documentRef.querySelector('[data-settings-field="contextIncludeMemoryToggle"]');
  assert.equal(toggleWrapper.getAttribute('data-search-hit'), 'true');

  controller.dispose();
});

test('activating a result with no data-inv-toggle/id falls back to [data-settings-field]', (t) => {
  const app = buildNavDom();
  t.after(() => app.dispose());
  const { window } = app.dom;
  const documentRef = window.document;
  window.requestAnimationFrame = (cb) => { cb(); return 0; };
  const header = documentRef.querySelector('.settings-nav-header');
  header.insertAdjacentHTML('beforeend', buildSettingsSearchBoxMarkup());

  const settingsNav = documentRef.querySelector('.settings-nav');
  const activated = [];
  const controller = createSettingsSearchController({
    documentRef,
    settingsNav,
    navigateToSection: (sectionId) => activated.push(sectionId),
  });
  controller.bind();

  controller.runQuery('use memory in this chat');
  const hits = controller.getActiveHits();
  assert.ok(hits.some((hit) => hit.id === 'contextIncludeMemoryToggle'));

  const input = documentRef.getElementById(searchInputDomId);
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

  assert.deepEqual(activated, ['chat']);
  const target = documentRef.querySelector('[data-settings-field="contextIncludeMemoryToggle"]');
  assert.equal(target.getAttribute('data-search-hit'), 'true');

  controller.dispose();
});

test('Escape clears the query and restores the full nav rail', (t) => {
  const app = buildNavDom();
  t.after(() => app.dispose());
  const { window } = app.dom;
  const documentRef = window.document;
  const header = documentRef.querySelector('.settings-nav-header');
  header.insertAdjacentHTML('beforeend', buildSettingsSearchBoxMarkup());

  const settingsNav = documentRef.querySelector('.settings-nav');
  const controller = createSettingsSearchController({
    documentRef,
    settingsNav,
    navigateToSection: () => {},
  });
  controller.bind();

  controller.runQuery('use memory in this chat');
  const input = documentRef.getElementById(searchInputDomId);
  input.value = 'use memory in this chat';
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

  assert.equal(input.value, '');
  const results = documentRef.getElementById(searchResultsDomId);
  assert.equal(results.hidden, true);
  const modelsItem = settingsNav.querySelector('[data-settings-section="models"]');
  assert.equal(modelsItem.classList.contains('settings-nav-item-search-hidden'), false);

  controller.dispose();
});

test('ArrowDown/ArrowUp move the active result without changing section yet', (t) => {
  const app = buildNavDom();
  t.after(() => app.dispose());
  const { window } = app.dom;
  const documentRef = window.document;
  const header = documentRef.querySelector('.settings-nav-header');
  header.insertAdjacentHTML('beforeend', buildSettingsSearchBoxMarkup());

  const settingsNav = documentRef.querySelector('.settings-nav');
  const activated = [];
  const controller = createSettingsSearchController({
    documentRef,
    settingsNav,
    navigateToSection: (sectionId) => activated.push(sectionId),
  });
  controller.bind();

  controller.runQuery('personality');
  const before = controller.getActiveHits();
  assert.ok(before.length > 1, 'need at least two hits to exercise arrow nav');

  const input = documentRef.getElementById(searchInputDomId);
  // jsdom has no scrollIntoView; record which row asks to be brought into view.
  const scrolled = [];
  window.Element.prototype.scrollIntoView = function scrollIntoView(options) {
    scrolled.push([this.getAttribute('data-search-result-index'), options && options.block]);
  };
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  const results = documentRef.getElementById(searchResultsDomId);
  const activeItem = results.querySelector('.settings-search-result.active');
  assert.ok(activeItem);
  assert.equal(activeItem.getAttribute('data-search-result-index'), '1');
  assert.deepEqual(scrolled.at(-1), ['1', 'nearest'], 'a long result list keeps the highlight in view');
  assert.equal(activated.length, 0, 'arrow keys must not activate a section');

  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
  const activeAfterUp = results.querySelector('.settings-search-result.active');
  assert.equal(activeAfterUp.getAttribute('data-search-result-index'), '0');

  controller.dispose();
});

// ── Queued flash for lazy sections ──────────────────────────────────────────

test('activating a hit whose section refresh is pending flashes only after the refresh settles', async (t) => {
  const app = buildNavDom();
  t.after(() => app.dispose());
  const { window } = app.dom;
  const documentRef = window.document;
  window.requestAnimationFrame = (cb) => { cb(); return 0; };
  const header = documentRef.querySelector('.settings-nav-header');
  header.insertAdjacentHTML('beforeend', buildSettingsSearchBoxMarkup());

  const settingsNav = documentRef.querySelector('.settings-nav');
  const activated = [];
  let resolveRefresh;
  const pending = new Promise((resolve) => { resolveRefresh = resolve; });
  const controller = createSettingsSearchController({
    documentRef,
    settingsNav,
    navigateToSection: (sectionId) => activated.push(sectionId),
    getSectionRefreshPromise: (sectionId) => (sectionId === 'chat' ? pending : null),
  });
  controller.bind();

  controller.runQuery('use memory in this chat');
  const input = documentRef.getElementById(searchInputDomId);
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

  assert.deepEqual(activated, ['chat']);
  const toggleWrapper = documentRef.querySelector('[data-settings-field="contextIncludeMemoryToggle"]');
  assert.equal(toggleWrapper.getAttribute('data-search-hit'), null, 'must not flash while the section refresh is still pending');

  resolveRefresh();
  await pending;
  assert.equal(toggleWrapper.getAttribute('data-search-hit'), 'true', 'flashes once the pending refresh settles');

  controller.dispose();
});

test('activating a hit into an already-ready section still flashes on the single-rAF path (no getSectionRefreshPromise pending value)', (t) => {
  const app = buildNavDom();
  t.after(() => app.dispose());
  const { window } = app.dom;
  const documentRef = window.document;
  let rafCalls = 0;
  window.requestAnimationFrame = (cb) => { rafCalls += 1; cb(); return rafCalls; };
  const header = documentRef.querySelector('.settings-nav-header');
  header.insertAdjacentHTML('beforeend', buildSettingsSearchBoxMarkup());

  const settingsNav = documentRef.querySelector('.settings-nav');
  const activated = [];
  const controller = createSettingsSearchController({
    documentRef,
    settingsNav,
    navigateToSection: (sectionId) => activated.push(sectionId),
    // Accessor present, but returns null for every section — mirrors an
    // already-initialized (non-lazy or already-refreshed) host section.
    getSectionRefreshPromise: () => null,
  });
  controller.bind();

  controller.runQuery('use memory in this chat');
  const input = documentRef.getElementById(searchInputDomId);
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

  assert.deepEqual(activated, ['chat']);
  const toggleWrapper = documentRef.querySelector('[data-settings-field="contextIncludeMemoryToggle"]');
  assert.equal(toggleWrapper.getAttribute('data-search-hit'), 'true', 'flashes immediately on the rAF path');
  assert.equal(rafCalls, 1, 'exactly one rAF hop — no double-flash');

  controller.dispose();
});

test('activateHit falls back to the single-rAF path when getSectionRefreshPromise is absent from deps', (t) => {
  const app = buildNavDom();
  t.after(() => app.dispose());
  const { window } = app.dom;
  const documentRef = window.document;
  window.requestAnimationFrame = (cb) => { cb(); return 0; };
  const header = documentRef.querySelector('.settings-nav-header');
  header.insertAdjacentHTML('beforeend', buildSettingsSearchBoxMarkup());

  const settingsNav = documentRef.querySelector('.settings-nav');
  const activated = [];
  const controller = createSettingsSearchController({
    documentRef,
    settingsNav,
    navigateToSection: (sectionId) => activated.push(sectionId),
    // No getSectionRefreshPromise at all — older-deps compatibility path.
  });
  controller.bind();

  controller.runQuery('use memory in this chat');
  const input = documentRef.getElementById(searchInputDomId);
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

  assert.deepEqual(activated, ['chat']);
  const toggleWrapper = documentRef.querySelector('[data-settings-field="contextIncludeMemoryToggle"]');
  assert.equal(toggleWrapper.getAttribute('data-search-hit'), 'true');

  controller.dispose();
});

// ── Nav-controller integration ─────────────────────────────────────────────

test('createSettingsNavController wires the search input', (t) => {
  const app = buildNavDom();
  t.after(() => app.dispose());
  const { window } = app.dom;
  const documentRef = window.document;
  global.window = window;
  global.document = documentRef;
  global.localStorage = window.localStorage;
  t.after(() => {
    delete global.window;
    delete global.document;
    delete global.localStorage;
  });

  const header = documentRef.querySelector('.settings-nav-header');
  header.insertAdjacentHTML('beforeend', buildSettingsSearchBoxMarkup());
  const settingsNav = documentRef.querySelector('.settings-nav');
  const settingsContentScroll = documentRef.querySelector('.settings-content-scroll');
  const input = documentRef.getElementById(searchInputDomId);
  const results = documentRef.getElementById(searchResultsDomId);
  assert.ok(input && results, 'search markup present');

  // Typing filters the nav and populates the results list.
  const state = { ui: { activeSettingsSection: 'models' } };
  const controller = createSettingsNavController({ state, settingsNav, settingsContentScroll });
  controller.bind();
  input.value = 'use memory in this chat';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(results.hidden, false, 'results list opens for a matching query');
  assert.ok(results.children.length >= 1, 'at least one result row rendered');
  assert.equal(
    results.querySelector('.settings-search-result-label').textContent,
    'Use memory in this chat'
  );
  controller.dispose();
});

test('a section hit on a page folded into another lands on its group, not on its hidden anchor card', (t) => {
  const app = buildNavDom();
  t.after(() => app.dispose());
  const { window } = app.dom;
  const documentRef = window.document;
  window.requestAnimationFrame = (cb) => { cb(); return 0; };
  documentRef.querySelector('.settings-nav-header').insertAdjacentHTML('beforeend', buildSettingsSearchBoxMarkup());
  documentRef.querySelector('.settings-card[data-settings-section="account"]').insertAdjacentHTML('beforeend',
    '<div class="settings-group" data-settings-merged-section="dataPrivacy"></div>');
  documentRef.querySelector('.settings-content-scroll').insertAdjacentHTML('beforeend',
    '<section class="settings-card" data-settings-section="dataPrivacy" hidden></section>');
  const activated = [];
  const controller = createSettingsSearchController({
    documentRef,
    settingsNav: documentRef.querySelector('.settings-nav'),
    navigateToSection: (sectionId) => activated.push(sectionId),
  });
  controller.bind();

  controller.runQuery('data & privacy');
  // Row 133: "Data & privacy" is also the label of the visible host page now, so the folded page's hit is not the first one.
  const pick = controller.getActiveHits().findIndex((hit) => hit.rawSectionId === 'dataPrivacy');
  assert.ok(pick > 0);
  const input = documentRef.getElementById(searchInputDomId);
  for (let step = 0; step < pick; step += 1) input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

  assert.deepEqual(activated, ['account']);
  assert.equal(documentRef.querySelector('[data-settings-merged-section="dataPrivacy"]').getAttribute('data-search-hit'), 'true');
  assert.equal(documentRef.querySelector('.settings-card[data-settings-section="dataPrivacy"]').hasAttribute('data-search-hit'), false);
  controller.dispose();
});

test('searchSettingsIndex finds Knowledge folders under Tools when searching for knowledge', () => {
  const hits = searchSettingsIndex(buildSettingsSearchIndex(), 'knowledge');
  const folderHit = hits.find((hit) => hit.id === 'knowledgeFoldersGroup');
  assert.ok(folderHit, 'Knowledge folders appears in Settings search');
  assert.equal(folderHit.sectionId, 'tools');
});
