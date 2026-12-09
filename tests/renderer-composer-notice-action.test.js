'use strict';

// new-test-file: renderer-activity-prefs-utils.test.js is at the line cap; this is the composer notice's optional action.
const test = require('node:test');
const assert = require('node:assert/strict');

const { createActivityPrefsController } = require('../renderer/shell/renderer-activity-prefs-utils.js');

const ACTIVITY_SCOPE = { composerRunMode: 'composer.runMode', composerPreferredModel: 'composer.preferredModel', composerReasoningEffort: 'composer.reasoningEffort', composerPlanMode: 'composer.planMode' };

function makeController(_overrides, { state, composerStatusNotice }) {
  const noop = () => {};
  const controller = createActivityPrefsController({
    state,
    constants: { ACTIVITY_SCOPE },
    dom: { composerStatusNotice },
    callbacks: {
      getCurrentRuntimePreferences: () => ({}), getActiveSession: () => ({ id: 'sess-1' }), patchSessionSummary: noop,
      syncRuntimeDraftFromActiveSession: noop, beginActivity: noop, resolveActivity: noop, failActivity: noop,
      getActivitySnapshot: () => null, getMostRecentActivity: () => null, applyActivityAttributes: noop,
      setComposerStatusNotice: noop, clearComposerStatusNotice: noop, renderComposerState: noop, renderSettings: noop,
      renderPersonalityEditor: noop, renderBackendBanner: noop, renderSessions: noop, setSessionPreferences: () => ({ persisted: true }),
    },
  });
  return { controller };
}

function withPaneVisibility(t) {
  const previous = global.rendererPaneVisibilityUtils;
  global.rendererPaneVisibilityUtils = require('../renderer/chat/renderer-pane-visibility-utils.js');
  t.after(() => { global.rendererPaneVisibilityUtils = previous; });
}

function jsdomNoticeHost() {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<div id="host" class="hidden"></div>');
  return dom.window.document.getElementById('host');
}

function withNoticeInventory(t) {
  const previous = global.inventory;
  global.inventory = {
    statusRow: require('../renderer/inventory/status-row.js'),
    actionButton: require('../renderer/inventory/action-button.js'),
  };
  t.after(() => { global.inventory = previous; });
}

test('a notice without an action renders only the status row (no button, no extra class)', (t) => {
  withNoticeInventory(t);
  const host = jsdomNoticeHost();
  const state = {
    currentSessionId: 'sess-1', runtimeDraft: {},
    ui: { activeView: 'chat', composerStatusNotice: 'Large paste added.', composerStatusNoticeOwner: 'composer:paste-size',
      composerStatusNoticeTone: 'warning', composerStatusNoticeAction: null },
  };
  const { controller } = makeController({}, { state, composerStatusNotice: host });
  controller.renderComposerStatusNotice();
  assert.equal(host.querySelector('button'), null);
  assert.equal(host.classList.contains('composer-status-notice--action'), false);
  assert.equal(host.children.length, 1);
  assert.match(host.innerHTML, /Large paste added\./);
});

test('a notice with an action shows a link button in pane 0 and in a pane host, and a click runs its callback', (t) => {
  withNoticeInventory(t);
  const status = require('../renderer/chat/renderer-composer-v2-status');
  const clicks = [];
  const unregister = status.registerComposerNoticeAction('credit-low-console', () => clicks.push('console'));
  t.after(unregister);
  const host = jsdomNoticeHost();
  const paneHost = jsdomNoticeHost();
  const state = {
    currentSessionId: 'sess-1', runtimeDraft: {},
    ui: { activeView: 'chat', composerStatusNotice: 'About $3.62 left.', composerStatusNoticeOwner: 'credit:low',
      composerStatusNoticeTone: 'warning', composerStatusNoticeSessionId: 'sess-2',
      composerStatusNoticeAction: { label: 'Open Console', actionId: 'credit-low-console' } },
  };
  const { controller } = makeController({}, { state, composerStatusNotice: host });
  controller.renderComposerStatusNotice({ node: paneHost, sessionId: 'sess-2' });
  state.ui.composerStatusNoticeSessionId = '';
  controller.renderComposerStatusNotice();

  for (const node of [host, paneHost]) {
    const button = node.querySelector('button.cloud-models-link');
    assert.ok(button, 'the action button follows the status row');
    assert.equal(button.textContent, 'Open Console');
    assert.equal(node.firstElementChild.classList.contains('inv-status-row'), true);
    button.click();
  }
  assert.deepEqual(clicks, ['console', 'console']);
  // Rendering again must not stack a second listener on the same host.
  controller.renderComposerStatusNotice();
  host.querySelector('button').click();
  assert.equal(clicks.length, 3);
});

test('a pane host repaints when only the action changes', (t) => {
  withNoticeInventory(t);
  const paneHost = jsdomNoticeHost();
  const state = {
    currentSessionId: 'sess-1', runtimeDraft: {},
    panes: { panes: [{ paneId: 0, sessionId: 'sess-1' }, { paneId: 1, sessionId: 'sess-2' }], focusedPaneId: 0 },
    ui: { activeView: 'chat', composerStatusNotice: 'Same text.', composerStatusNoticeOwner: 'credit:low',
      composerStatusNoticeTone: 'warning', composerStatusNoticeSessionId: 'sess-2', composerStatusNoticeAction: null },
  };
  withPaneVisibility(t);
  const { controller } = makeController({}, { state, composerStatusNotice: jsdomNoticeHost() });
  controller.renderComposerStatusNotice({ node: paneHost, sessionId: 'sess-2' });
  assert.equal(paneHost.querySelector('button'), null);
  state.ui.composerStatusNoticeAction = { label: 'Open Console', actionId: 'credit-low-console' };
  controller.renderComposerStatusNotice({ node: paneHost, sessionId: 'sess-2' });
  assert.ok(paneHost.querySelector('button'));
});
