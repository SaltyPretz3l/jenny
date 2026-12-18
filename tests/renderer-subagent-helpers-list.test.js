'use strict';
// new-test-file: tests/renderer-subagent-rail.test.js is at its 600-line cap; covers the dedicated Helpers right-rail list surface.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const artifactsUtils = require('../renderer/features/renderer-artifacts-utils');
const sidePanelOwner = require('../renderer/chat/renderer-side-panel-owner');
const { createShellArtifactBridge } = require('../renderer/shell/renderer-shell-artifact-bridge');
const { createSubagentMonitorController } = require('../renderer/chat/renderer-subagent-monitor-controller');
const { createPanelHostStub } = require('./helpers/artifact-panel-host-stub');

const STORAGE_KEY = 'jenny.artifactReview.v1';

const PAGE_HTML = '<div id="workspace"><div id="chatView">'
  + '<div class="chat-pane" id="chatPane0" data-pane-id="0"><div class="chat-thread-stage" id="stage0">'
  + '<aside id="subagentInspector" data-chat-node="subagentInspector" hidden aria-hidden="true"></aside></div></div>'
  + '<aside class="artifact-review-panel" id="artifactReviewPanel" aria-label="Artifact review">'
  + '<button id="artifactReviewCollapseButton" type="button">Collapse</button>'
  + '<div class="artifact-review-scroll"><div id="artifactReviewDetailEmpty"></div>'
  + '<div class="artifact-review-detail-panel hidden" id="artifactReviewDetailPanel">'
  + '<div class="artifact-preview-content hidden" id="artifactReviewPreviewContent"></div>'
  + '</div></div></aside></div></div>';

const TASKS = [
  { task_id: 'task-1', label: 'Survey renderer', status: 'completed', summary: 'Renderer summary.', budget: { elapsed_ms: 41_000 } },
  { task_id: 'task-2', label: 'Survey sidecar', status: 'completed', summary: 'Sidecar summary.', budget: { elapsed_ms: 12_000 } },
];

function setup(t, messages = {}) {
  const dom = new JSDOM('<!doctype html><html><body>' + PAGE_HTML + '</body></html>', { url: 'https://jenny.local/chat', pretendToBeVisual: true });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  t.after(() => {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  });
  const doc = dom.window.document;
  const state = {
    ui: { activeView: 'chat', artifactReview: {} },
    artifacts: { filter: 'all', selectedArtifactId: '', selectedSessionId: '', autoOpenedSessionIds: [], deletedArtifactIds: [] },
    messagesBySession: new Map(Object.entries(messages)),
    sessions: [{ id: 'session-a', title: 'A' }, { id: 'session-b', title: 'B' }],
    currentSessionId: 'session-a',
    panes: { panes: [{ paneId: 0, sessionId: 'session-a' }] },
    features: { featureFlags: {} },
  };
  const byId = (id) => doc.getElementById(id);
  const bridge = createShellArtifactBridge({
    state,
    windowRef: dom.window,
    dom: { artifactReviewPanel: byId('artifactReviewPanel'), chatView: byId('chatView'), workspace: byId('workspace') },
    lazyDom: {
      getArtifactsDom: () => ({
        artifactReviewPanel: byId('artifactReviewPanel'),
        artifactReviewCollapseButton: byId('artifactReviewCollapseButton'),
        artifactReviewDetailEmpty: byId('artifactReviewDetailEmpty'),
        artifactReviewDetailPanel: byId('artifactReviewDetailPanel'),
        artifactReviewPreviewContent: byId('artifactReviewPreviewContent'),
      }),
    },
    artifactsUtils,
    sidePanelOwner,
    registerCleanup: (fn) => t.after(fn),
    constants: { ARTIFACT_REVIEW_STORAGE_KEY: STORAGE_KEY },
    callbacks: {
      getActiveSession: () => ({ id: state.currentSessionId }),
      setActiveView: (view) => { state.ui.activeView = view; },
      getChatLayoutHost: () => createPanelHostStub(),
    },
  });
  bridge.ensureArtifactSurface();
  const controller = createSubagentMonitorController({
    state,
    windowRef: dom.window,
    documentRef: doc,
    inspector: byId('subagentInspector'),
    getSessionId: () => state.currentSessionId,
    getMessages: (id) => state.messagesBySession.get(id) || [],
  });
  controller.bind();
  t.after(() => controller.dispose());
  dom.window.rendererSubagentMonitors = new Map([[0, controller]]);
  const panel = byId('artifactReviewPanel');
  return { dom, doc, state, bridge, panel, helpers: dom.window.rendererSubagentHelpers, shell: () => panel.querySelector('.subagent-monitor-shell') };
}

test('Helpers right-rail list: renders rows, folds Finished, drills in, returns via Back and Escape, and switches chats cleanly', (t) => {
  const msgs = [{ tool_result: { call_id: 'call-a', metadata: { subagent_batch_report: { status: 'completed', tasks: TASKS } } } }];
  const r = setup(t, { 'session-a': msgs, 'session-b': [] });
  assert.ok(r.helpers, 'window.rendererSubagentHelpers published');
  assert.equal(r.bridge.openRailMode('subagents'), true);
  assert.equal(r.shell().getAttribute('data-subagent-page'), 'list');
  assert.equal(r.panel.querySelectorAll('[data-subagent-list-open]').length, 2);

  // Fold Finished and reopen it.
  r.panel.querySelector('[data-subagent-list-fold]').click();
  assert.equal(r.panel.querySelectorAll('[data-subagent-list-open]').length, 0);
  r.panel.querySelector('[data-subagent-list-fold]').click();
  assert.equal(r.panel.querySelectorAll('[data-subagent-list-open]').length, 2);

  // Click a row -> drills in with Helpers back control -> Back returns to list and focuses the row.
  r.panel.querySelector('[data-subagent-list-open="helper:call-a:task-2"]').click();
  assert.equal(r.state.ui.subagentMonitor.origin, 'helpers');
  assert.equal(r.shell().getAttribute('data-subagent-page'), 'detail');
  const back = r.shell().querySelector('[data-subagent-helpers-back]');
  assert.equal(back.textContent.trim(), 'Helpers');
  assert.equal(back.getAttribute('aria-label'), 'Back to Helpers');
  back.click();
  assert.equal(r.state.ui.subagentMonitor, null);
  assert.equal(r.shell().getAttribute('data-subagent-page'), 'list');
  assert.equal(r.doc.activeElement, r.panel.querySelector('[data-subagent-list-open="helper:call-a:task-2"]'));

  // Escape from a Helpers-list drill-in returns to the Helpers list.
  r.panel.querySelector('[data-subagent-list-open="helper:call-a:task-1"]').click();
  assert.equal(r.shell().getAttribute('data-subagent-page'), 'detail');
  r.panel.querySelector('.subagent-monitor-body').dispatchEvent(new r.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(r.state.ui.subagentMonitor, null);
  assert.equal(r.shell().getAttribute('data-subagent-page'), 'list');

  // Switching chats while drilled in stays on the Helpers panel and shows the new chat's empty list.
  r.panel.querySelector('[data-subagent-list-open="helper:call-a:task-1"]').click();
  r.state.currentSessionId = 'session-b';
  r.dom.window.rendererSubagentRailHost.handleLayoutSync('subagents', true);
  r.bridge.ensureArtifactSurface().renderArtifactReviewPanel();
  assert.equal(r.state.ui.artifactReview.mode, 'subagents');
  assert.equal(r.shell().getAttribute('data-subagent-page'), 'list');
  assert.match(r.shell().textContent, /No helpers yet/);
});
