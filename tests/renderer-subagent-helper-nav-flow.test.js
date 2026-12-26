'use strict';
// new-test-file: the first integrated path of the helper navigator (row 257 2D) runs on the real shell bridge, rail and list, which the unit file avoids.

/* The navigation spec's first integrated path on the REAL shell bridge, rail, Helpers list and pane controller in jsdom: open the Helpers
 * list with two live peers, open A, type a draft and scroll, select B in one action, send to B (only B takes the receipt), A finishes
 * and moves to Finished, return to A, the overlay, Escape one step at a time, and Back to the list. Plus the inline card's batch scope and
 * the helper that leaves the list. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const artifactsUtils = require('../renderer/features/renderer-artifacts-utils');
const sidePanelOwner = require('../renderer/chat/renderer-side-panel-owner');
const { createShellArtifactBridge } = require('../renderer/shell/renderer-shell-artifact-bridge');
const { createSubagentMonitorController } = require('../renderer/chat/renderer-subagent-monitor-controller');
const sessionDetail = require('../renderer/chat/renderer-subagent-session-detail');
const controls = require('../renderer/chat/renderer-subagent-controls');
const helpersList = require('../renderer/chat/renderer-subagent-helpers-list');
const helperNav = require('../renderer/chat/renderer-subagent-helper-nav');
const { createPanelHostStub } = require('./helpers/artifact-panel-host-stub');

const flush = async (n = 14) => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const STORAGE_KEY = 'jenny.artifactReview.v1';
const PAGE_HTML = '<div id="workspace"><div id="chatView">'
  + '<div class="chat-pane" id="chatPane0" data-pane-id="0"><div class="chat-thread-stage" id="stage0"><div class="chat-thread-shell">'
  + '<button id="card" data-subagent-open="call-1" aria-expanded="false" aria-controls="subagentInspector">Open</button></div>'
  + '<aside id="subagentInspector" data-chat-node="subagentInspector" hidden aria-hidden="true"></aside></div></div>'
  + '<aside class="artifact-review-panel" id="artifactReviewPanel" aria-label="Artifact review"><button id="artifactReviewCollapseButton" type="button">Collapse</button>'
  + '<div class="artifact-review-scroll"><div id="artifactReviewDetailEmpty"></div><div class="artifact-review-detail-panel hidden" id="artifactReviewDetailPanel">'
  + '<div class="artifact-preview-content hidden" id="artifactReviewPreviewContent"></div></div></div></aside></div></div>';

function helper(id, extra = {}) {
  return {
    helperSessionId: `hs-${id}`, workId: `work-${id}`, title: `Helper ${id.toUpperCase()}`, state: 'running', background: true, model: 'glimmer', provider: 'local', effort: 'low',
    startedAt: 1_000 + id.charCodeAt(0), endedAt: null, lastStep: null, terminalReason: '', toolCallId: `call-${id}`, ordinal: 1, prompt: { text: 'Read a.js.', truncated: false },
    steps: [{ tool_name: 'read_file', summary: 'a.js', status: 'completed' }], stepCount: 1, answer: null, answerTruncated: false, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }, ...extra,
  };
}

async function setup(t, { ids = ['a', 'b'], messages = [] } = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>${PAGE_HTML}</body></html>`, { url: 'https://jenny.local/chat', pretendToBeVisual: true });
  const win = dom.window;
  const doc = win.document;
  const [prevWin, prevDoc] = [globalThis.window, globalThis.document];
  globalThis.window = win;
  globalThis.document = doc;
  t.after(() => {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  });
  Object.defineProperty(win.Element.prototype, 'scrollHeight', { configurable: true, get: () => 1000 });
  Object.defineProperty(win.Element.prototype, 'clientHeight', { configurable: true, get: () => 300 });
  const sessions = new Map(ids.map((id) => [id, helper(id)]));
  const calls = { message: [] };
  const listeners = new Set();
  const timers = new Map();
  let nextTimer = 1;
  win.jennyShell = { subagentControl: {
    listHelpers: async () => ({ ok: true, helpers: [...sessions.values()] }),
    getHelperDetail: async (request) => { const found = [...sessions.values()].find((entry) => entry.helperSessionId === request.helperSessionId); return found ? { ok: true, helper: found } : { ok: false, reason: 'not_found' }; },
    messageHelper: async (request) => { calls.message.push(request); return { ok: true, status: 'queued', actionId: request.actionId }; },
    stopBackground: async () => ({ ok: true, outcomes: [] }),
    onChanged: (handler) => { listeners.add(handler); return () => listeners.delete(handler); },
  } };
  Object.assign(win, { rendererSubagentSessionDetail: sessionDetail, rendererSubagentControls: controls, rendererSubagentHelpersList: helpersList, rendererSubagentHelperNav: helperNav });
  win.setTimeout = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
  win.clearTimeout = (id) => { timers.delete(id); };
  const observers = [];
  win.ResizeObserver = class { constructor(cb) { this.cb = cb; this.target = null; this.off = false; observers.push(this); } observe(el) { this.target = el; } unobserve() {} disconnect() { this.off = true; } };
  const state = {
    ui: { activeView: 'chat', artifactReview: {} },
    artifacts: { filter: 'all', selectedArtifactId: '', selectedSessionId: '', autoOpenedSessionIds: [], deletedArtifactIds: [] },
    messagesBySession: new Map([['session-a', messages]]),
    sessions: [{ id: 'session-a', title: 'A' }], currentSessionId: 'session-a', panes: { panes: [{ paneId: 0, sessionId: 'session-a' }] }, features: { featureFlags: {} },
  };
  const byId = (id) => doc.getElementById(id);
  const bridge = createShellArtifactBridge({
    state, windowRef: win,
    dom: { artifactReviewPanel: byId('artifactReviewPanel'), chatView: byId('chatView'), workspace: byId('workspace') },
    lazyDom: { getArtifactsDom: () => ({ artifactReviewPanel: byId('artifactReviewPanel'), artifactReviewCollapseButton: byId('artifactReviewCollapseButton'), artifactReviewDetailEmpty: byId('artifactReviewDetailEmpty'),
      artifactReviewDetailPanel: byId('artifactReviewDetailPanel'), artifactReviewPreviewContent: byId('artifactReviewPreviewContent') }) },
    artifactsUtils, sidePanelOwner, registerCleanup: (fn) => t.after(fn), constants: { ARTIFACT_REVIEW_STORAGE_KEY: STORAGE_KEY },
    callbacks: { getActiveSession: () => ({ id: state.currentSessionId }), setActiveView: (view) => { state.ui.activeView = view; }, getChatLayoutHost: () => createPanelHostStub() },
  });
  bridge.ensureArtifactSurface();
  const controller = createSubagentMonitorController({ state, windowRef: win, documentRef: doc, inspector: byId('subagentInspector'), getSessionId: () => state.currentSessionId,
    ownsTrigger: () => true, getMessages: (id) => state.messagesBySession.get(id) || [] });
  controller.bind();
  t.after(() => { controller.dispose(); controls.dispose(); });
  win.rendererSubagentMonitors = new Map([[0, controller]]);
  const panel = byId('artifactReviewPanel');
  const rig = {
    win, doc, panel, bridge, controller, sessions, calls, state, observers,
    emit: (event) => listeners.forEach((fn) => fn(event)),
    runTimer(ms) { const hit = [...timers.entries()].find(([, entry]) => entry.ms === ms); if (!hit) return false; timers.delete(hit[0]); hit[1].fn(); return true; },
    resize(width) { for (const entry of observers.filter((o) => !o.off)) entry.cb([{ target: entry.target, contentRect: { width } }]); },
    page: () => panel.querySelector('.subagent-monitor-shell')?.getAttribute('data-subagent-page'),
    row: (id) => panel.querySelector(`[data-subagent-nav-row="session:hs-${id}"]`),
    toggle: () => panel.querySelector('[data-subagent-nav-toggle]'),
    nav: () => panel.querySelector('nav[data-subagent-nav]'),
    title: () => panel.querySelector('.subagent-detail-title')?.textContent,
    field: () => panel.querySelector('textarea[data-subagent-message]'),
    body: () => panel.querySelector('.subagent-monitor-body'),
    type(text) { const field = rig.field(); field.value = text; field.dispatchEvent(new win.Event('input', { bubbles: true })); },
    key(target, key) { const event = new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }); target.dispatchEvent(event); return event; },
    async finish(id) { Object.assign(rig.sessions.get(id), { state: 'completed', endedAt: 9_000, background: false, answer: `Answer ${id}` }); rig.emit({ kind: 'helper_finished', sessionId: 'session-a' }); rig.runTimer(200); await flush(); },
  };
  return rig;
}

test('first integrated path: two live peers, open A, draft, select B, send to B only, A finishes, return to A, overlay, Escape in order, Back to the list', async (t) => {
  const r = await setup(t);
  assert.equal(r.bridge.openRailMode('subagents'), true);
  await flush();
  assert.equal(r.page(), 'list');
  r.panel.querySelector('[data-subagent-list-open="session:hs-a"]').click();
  await flush();
  assert.equal(r.page(), 'detail');
  assert.equal(r.title(), 'Helper A');
  r.resize(900); // the drawer enlarged (Maximize): wide
  assert.ok(r.nav(), 'the navigator is beside the detail');
  assert.equal(r.panel.querySelector('[data-subagent-helpers-back]').textContent.trim(), 'Helpers', 'the existing Back to the list is still the header\'s');

  r.type('check a.js too');
  r.body().scrollTop = 120; // scrolled up from the bottom
  r.row('b').click();
  await flush();
  assert.equal(r.title(), 'Helper B', 'one action switches helpers');
  assert.equal(r.field().value, '', 'A\'s draft is not B\'s');
  r.type('use grep');
  r.panel.querySelector('[data-subagent-message-send]').click();
  await flush();
  assert.deepEqual(r.calls.message.map((m) => [m.helperSessionId, m.text]), [['hs-b', 'use grep']], 'only B receives the guidance');
  assert.equal(controls.getDraft('work-b'), '', 'B\'s draft is spent');
  assert.equal(controls.getDraft('work-a'), 'check a.js too', 'A\'s is not');
  r.emit({ kind: 'messages', attemptId: 'work-b', messages: [{ action_id: 'x1', sender: 'user', status: 'queued', excerpt: 'use grep' }] });
  assert.equal(controls.getMessages('work-b').length, 1, 'the receipt is B\'s');
  assert.equal(controls.getMessages('work-a').length, 0, 'and not A\'s');

  await r.finish('a');
  assert.equal(r.title(), 'Helper B', 'A finishing does not move the selection');
  assert.equal(r.row('a').closest('[data-subagent-nav-group]').getAttribute('data-subagent-nav-group'), 'finished', 'A moved to Finished');
  assert.deepEqual([...r.nav().querySelectorAll('[aria-current="true"]')].map((el) => el.getAttribute('data-subagent-nav-row')), ['session:hs-b']);
  r.row('a').click();
  await flush();
  assert.equal(r.title(), 'Helper A');
  assert.equal(r.body().scrollTop, 120, 'the reading position is back');
  assert.equal(controls.getDraft('work-a'), 'check a.js too', 'A\'s unsent draft is kept in memory for this attempt');
  assert.equal(r.panel.querySelector('.subagent-answer')?.textContent.includes('Answer a'), true, 'A\'s answer shows');

  r.resize(500); // the drawer restored to compact
  r.toggle().click();
  assert.ok(r.nav(), 'the compact picker opens');
  r.win.document.getElementById('chatView').setAttribute('data-maximized', 'true');
  assert.equal(r.key(r.row('a'), 'Escape').defaultPrevented, true);
  assert.equal(r.nav(), null, 'Escape 1: the overlay closes first');
  assert.equal(r.page(), 'detail');
  assert.equal(r.key(r.toggle(), 'Escape').defaultPrevented, false, 'Escape 2: a maximized drawer is the drawer\'s to restore, the page stays');
  assert.equal(r.page(), 'detail');
  r.win.document.getElementById('chatView').removeAttribute('data-maximized');
  assert.equal(r.key(r.toggle(), 'Escape').defaultPrevented, true);
  assert.equal(r.page(), 'list', 'Escape 3: the existing Back, to the Helpers list');
  assert.ok(r.panel.querySelector('[data-subagent-list-open="session:hs-b"]'), 'the list shows the same helpers');
  assert.equal(r.observers.filter((o) => !o.off).length, 0, 'nothing is observed on the list');
});

test('the helper the owner was reading leaves the chat\'s list: back to the list, with the reason said once', async (t) => {
  const r = await setup(t, { ids: ['a', 'b', 'c'] });
  r.bridge.openRailMode('subagents');
  await flush();
  r.panel.querySelector('[data-subagent-list-open="session:hs-b"]').click();
  await flush();
  r.resize(900);
  assert.equal(r.title(), 'Helper B');
  r.sessions.delete('b');
  r.emit({ kind: 'helper_gone', sessionId: 'session-a' });
  r.runTimer(200);
  await flush();
  assert.equal(r.page(), 'list', 'returned to the scoped list');
  assert.equal(r.doc.getElementById('subagentNavAnnounce').textContent, 'That helper is no longer available.', 'said in the page\'s polite live region (the list repaints)');
  assert.equal(r.panel.querySelector('[data-subagent-list-open="session:hs-b"]'), null);
});

test('an inline card starts inside its batch; "All helpers in this chat" widens on purpose; the chat\'s other helper opens from there', async (t) => {
  const messages = [{ tool_result: { call_id: 'call-1', metadata: { subagent_batch_report: { status: 'completed', tasks: [
    { task_id: 'x', label: 'Survey renderer', status: 'completed', summary: 'Renderer done.' },
    { task_id: 'y', label: 'Survey sidecar', status: 'completed', summary: 'Sidecar done.' },
  ] } } } }, { tool_result: { call_id: 'call-2', metadata: { subagent_batch_report: { status: 'completed', tasks: [
    { task_id: 'w', label: 'Survey tests', status: 'completed', summary: 'Tests done.' },
  ] } } } }];
  const r = await setup(t, { ids: ['z'], messages });
  r.doc.getElementById('card').click(); // the inline card opens the monitor on its batch
  await flush();
  assert.equal(r.page(), 'tree');
  r.panel.querySelector('[data-subagent-select="x"]').click();
  await flush();
  r.resize(900);
  const rowIds = () => [...r.nav().querySelectorAll('[data-subagent-nav-row]')].map((el) => el.getAttribute('data-subagent-nav-row'));
  assert.equal(r.nav().getAttribute('aria-label'), 'Helpers in this batch');
  assert.equal(rowIds().length, 2, 'the batch only');
  assert.ok(r.nav().querySelector('[data-subagent-nav-widen]'));
  r.nav().querySelector('[data-subagent-nav-row="helper:call-1:y"]').click();
  await flush();
  assert.equal(r.title(), 'Survey sidecar', 'a helper of the same batch opens in one action');
  assert.equal(r.page(), 'detail');
  r.nav().querySelector('[data-subagent-nav-widen]').click();
  assert.equal(r.nav().getAttribute('aria-label'), 'Helpers in this chat');
  assert.equal(rowIds().length, 4, 'widened: the chat\'s other batch and runtime helper are there');
  assert.equal(r.nav().querySelector('[data-subagent-nav-widen]'), null);
  assert.match(r.nav().querySelector('[data-subagent-nav-row="helper:call-2:w"]').getAttribute('title'), /Batch 2/, 'batches are told apart on hover');
  r.row('z').click();
  await flush();
  assert.equal(r.title(), 'Helper Z', 'it opens on its own session');
  r.nav().querySelector('[data-subagent-nav-row="helper:call-1:x"]').click();
  await flush();
  assert.equal(r.title(), 'Survey renderer', 'and a delegation helper again, with the batch\'s own page state');
  assert.equal(r.panel.querySelector('[data-subagent-panel-back]')?.textContent.trim(), 'Back', 'the card\'s own Back stays the header\'s');
});

test('an inline card whose batch holds one helper still offers "All helpers in this chat" when the chat holds more; no navigator until then', async (t) => {
  const batch = (callId, id) => ({ tool_result: { call_id: callId, metadata: { subagent_batch_report: { status: 'completed', tasks: [{ task_id: id, label: `Survey ${id}`, status: 'completed', summary: `${id} done.` }] } } } });
  const r = await setup(t, { ids: [], messages: [batch('call-1', 'x'), batch('call-2', 'w')] });
  r.doc.getElementById('card').click();
  await flush();
  if (r.page() === 'tree') { r.panel.querySelector('[data-subagent-select="x"]').click(); await flush(); }
  r.resize(900);
  assert.equal(r.page(), 'detail');
  assert.equal(r.nav(), null, 'one helper in scope: no navigator');
  assert.equal(r.toggle(), null, 'and no toggle');
  const widen = r.panel.querySelector('[data-subagent-nav-widen]');
  assert.ok(widen, 'the way to the whole chat is offered');
  assert.equal(widen.textContent.trim(), 'All helpers in this chat');
  widen.click();
  await flush();
  r.resize(900); // the observer starts with the navigator and reports the host's width, as the real one does on observe
  assert.equal(r.nav().getAttribute('aria-label'), 'Helpers in this chat');
  assert.equal(r.nav().querySelectorAll('[data-subagent-nav-row]').length, 2);
  assert.equal(r.panel.querySelector('[data-subagent-nav-widen]'), null, 'the control is spent once the scope is the chat');
  r.nav().querySelector('[data-subagent-nav-row="helper:call-2:w"]').click();
  await flush();
  assert.equal(r.title(), 'Survey w', 'the chat\'s other helper opens from there');
});

test('a hidden Helpers panel reads no helper detail, and showing it again catches up at once', async (t) => {
  const r = await setup(t);
  let reads = 0;
  const read = r.win.jennyShell.subagentControl.getHelperDetail;
  r.win.jennyShell.subagentControl.getHelperDetail = (request) => { reads += 1; return read(request); };
  assert.equal(r.bridge.openRailMode('subagents'), true);
  await flush();
  r.panel.querySelector('[data-subagent-list-open="session:hs-a"]').click();
  await flush();
  const opened = reads;
  assert.ok(opened >= 1, 'the open helper is read');
  assert.equal(r.runTimer(1500), true, 'a live helper is polled');
  await flush();
  assert.equal(reads, opened + 1);
  const rail = r.win.rendererSubagentRailHost;
  rail.handleLayoutSync('subagents', false); // another view took the drawer, or it closed
  r.runTimer(1500);
  await flush();
  assert.equal(reads, opened + 1, 'nothing is read while the panel is hidden');
  assert.equal(rail.isShown(), false);
  rail.handleLayoutSync('subagents', true);
  await flush();
  assert.equal(reads, opened + 2, 'shown again: one read now, not at the next tick');
});
