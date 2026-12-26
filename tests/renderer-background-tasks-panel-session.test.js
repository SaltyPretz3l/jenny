'use strict';
// new-test-file: tests/renderer-background-tasks-panel.test.js is at its line cap

/* Row 206 wave 3 (C22): the two reads the Session column takes from the Background tasks page: finishedCount() (its
   "{count} finished" row) and stopRun(id) (a linked chat's Stop in the column), which stops a task the way the page's
   own Stop does. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const rr = require('../renderer/features/renderer-background-tasks-panel-render.js');
const owner = require('../renderer/features/renderer-background-tasks-panel.js');
const { createShellArtifactRails } = require('../renderer/shell/renderer-shell-artifact-rails.js');

const NOW = 1_800_000_000_000;
const flush = async (n = 4) => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const job = (jobId, state, extra = {}) => ({ jobId, sessionId: 's1', command: `cmd ${jobId}`, state, exitCode: 0, stopRequested: false,
  startedAtMs: NOW - 72_000, endedAtMs: state === 'running' ? 0 : NOW - 60_000, progress: null, ...extra });
const JOBS = [job('aaaaaaaaaaaa', 'running'), job('dddddddddddd', 'completed'), job('eeeeeeeeeeee', 'failed', { exitCode: 1 })];
const ITEMS = [
  { source_kind: 'linked_chat_turn', session_id: 'child_1', state: 'running', title: 'Fix the flaky test', started_at: '2026-12-01T10:00:00.000Z' },
  { source_kind: 'linked_chat_turn', session_id: 'child_2', state: 'completed', title: 'Done earlier', started_at: '2026-12-01T09:00:00.000Z', finished_at: '2026-12-01T09:05:00.000Z' },
  { source_kind: 'workspace_test', operation_id: 'op_1', state: 'running' },
];

function harness({ kill = { ok: true }, stopped = true } = {}) {
  const dom = new JSDOM('<body><div id="artifactReviewPanel" class="artifact-review-panel"><div id="host"></div></div></body>', { pretendToBeVisual: true });
  const win = dom.window;
  const panelEl = win.document.getElementById('artifactReviewPanel');
  const state = { currentSessionId: 's1', ui: { artifactReview: { mode: 'artifact', enabled: false } } };
  const calls = { kill: [], stop: [] };
  win.jennyShell = {
    backgroundJobs: { getState: async () => ({ jobs: JOBS }), onChanged: () => () => {}, kill: async (jobId) => { calls.kill.push(jobId); return kill; } },
    chatWorkspace: { getSummary: async (request) => ({ ok: true, summary: { session_id: request.session_id, background_tasks: { state: 'available', data: { items: ITEMS } } } }) },
  };
  const surface = { previewContent: win.document.getElementById('host') };
  let panel = null;
  panel = owner.createBackgroundTasksPanel({
    state, windowRef: win, dom: { artifactReviewPanel: panelEl },
    openArtifactRail: (mode) => Object.assign(state.ui.artifactReview, { mode, enabled: true }),
    renderArtifactReviewPanel: () => { if (state.ui.artifactReview.enabled) panel.renderRailContent(surface); },
    toggleArtifactReview: () => { state.ui.artifactReview.enabled = false; },
    claimOwner: () => {}, getPanelSessionId: () => state.currentSessionId, openSession: () => {},
    stopSession: async (sessionId) => { calls.stop.push(sessionId); return stopped; },
    setTimeoutImpl: () => 0, clearTimeoutImpl: () => {}, setIntervalImpl: () => 0, clearIntervalImpl: () => {}, now: () => NOW,
  });
  panel.bind();
  return { win, panel, calls, panelEl, state, surface, close: () => { panel.dispose(); win.close(); } };
}

test('finishedCount(): the tasks the page lists that are not live (a finished command, a failed one, a finished chat)', async () => {
  const h = harness();
  await h.panel.open({ sessionId: 's1' });
  assert.equal(h.panel.finishedCount(), 3);
  assert.equal(h.panel.runningCount(), 3, 'the running command, the running linked chat and the test run');
  h.close();
});

test('a linked chat the owner stopped reads Stopped, one that ended reads Finished', () => {
  const render = require('../renderer/features/renderer-background-tasks-panel-render');
  const word = (state) => render.detailOf(render.buildTasks({ items: [{ source_kind: 'linked_chat_turn', session_id: 'c', state, title: 'T' }] })[0]);
  assert.deepEqual([word('cancelled'), word('completed'), word('failed'), word('running')], ['Stopped', 'Finished', 'Failed', 'Running']);
});

test('stopRun(id): a linked chat stops through stopSession, a command through the jobs bridge, an unknown id is false', async () => {
  const h = harness();
  await h.panel.open({ sessionId: 's1' });
  assert.equal(await h.panel.stopRun('chat:child_1'), true);
  assert.deepEqual(h.calls.stop, ['child_1']);
  assert.equal(await h.panel.stopRun('job:aaaaaaaaaaaa'), true);
  assert.deepEqual(h.calls.kill, ['aaaaaaaaaaaa']);
  assert.equal(await h.panel.stopRun('chat:nobody'), false);
  assert.equal(await h.panel.stopRun('test:op_1'), false, 'a test run has no stop here');
  assert.deepEqual([h.calls.stop.length, h.calls.kill.length], [1, 1], 'nothing else was asked');
  h.close();
});

test('stopRun(id): a refused stop resolves false; the page’s own Stop keeps its behaviour and its failure title', async () => {
  const h = harness({ kill: { ok: false }, stopped: false });
  await h.panel.open({ sessionId: 's1', taskId: 'chat:child_1' });
  assert.equal(await h.panel.stopRun('chat:child_1'), false);
  assert.equal(await h.panel.stopRun('job:aaaaaaaaaaaa'), false);
  const stop = h.panelEl.querySelector('[data-bgt-stop="chat:child_1"]');
  assert.ok(stop, 'the chat’s page draws its Stop');
  stop.click();
  assert.equal(stop.disabled, true);
  await flush();
  assert.equal(stop.disabled, false);
  assert.equal(stop.title, 'Could not stop this chat.');
  h.close();
});

test('the always-present API of the app answers the count and a Stop only for the chat its list shows (two panes)', async () => {
  const h = harness();
  h.panel.dispose(); // the rails build their own
  const { win, state } = h;
  win.scriptLoaderUtils = { ensureScript: async ({ src }) => {
    if (src.endsWith('-render.js')) win.rendererBackgroundTasksPanelRender = rr; else win.rendererBackgroundTasksPanelOwner = owner;
    return true;
  } };
  let built = null;
  const controller = {
    openArtifactRail: (mode) => Object.assign(state.ui.artifactReview, { mode, enabled: true }),
    renderArtifactReviewPanel: () => { if (state.ui.artifactReview.mode === 'background_tasks') built.renderBackgroundTasksSurface(h.surface); },
    toggleArtifactReview: () => { state.ui.artifactReview.enabled = false; },
  };
  const cleanups = [];
  built = createShellArtifactRails({
    state, windowRef: win, escapeHtml: (value) => String(value), callbacks: {}, codeReviewRailDeps: {}, registerCleanup: (fn) => cleanups.push(fn),
    sidePanel: { claim: () => true, getSessionId: () => state.currentSessionId }, appendClientLog: () => {}, showToastMessage: () => {},
    renderAll: () => {}, setActiveView: () => {}, getSurface: () => controller, ensureArtifactSurface: () => controller,
    resolveArtifactReviewPanelEl: () => h.panelEl,
  });
  const api = win.rendererBackgroundTasksPanel;
  assert.equal(api.finishedCount('s1'), null, 'not loaded: no answer, so Session draws no count');
  assert.equal(await api.stopRun('job:aaaaaaaaaaaa', { sessionId: 's1' }), false);
  assert.equal(await api.open({ sessionId: 's1' }), true);
  await flush();
  assert.equal(api.finishedCount('s1'), 3);
  assert.equal(api.finishedCount('s2'), null, 'the list shows another chat');
  assert.equal(await api.stopRun('job:aaaaaaaaaaaa', { sessionId: 's2' }), false);
  assert.deepEqual(h.calls.kill, [], 'a Stop for another chat reaches nothing');
  assert.equal(await api.stopRun('job:aaaaaaaaaaaa', { sessionId: 's1' }), true);
  assert.deepEqual(h.calls.kill, ['aaaaaaaaaaaa']);
  for (const fn of cleanups.reverse()) fn();
  win.close();
});
