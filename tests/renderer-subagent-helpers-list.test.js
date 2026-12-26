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

// --- Row 257 2B: the projection, the D18 A markup, the runtime reads and the per-row Stop outcomes -----------------

const list = require('../renderer/chat/renderer-subagent-helpers-list');
const monitorView = require('../renderer/chat/renderer-subagent-monitor-view');
const { createSubagentRail } = require('../renderer/features/renderer-subagent-rail');

const WORK = (digit) => `childwork_${String(digit).repeat(64)}`;
const NOW = 10_000_000;
const msg = (o = {}) => ({
  id: `helper:${o.delegationKey || 'c1'}:${o.childKey || 't1'}`, delegationKey: 'c1', childKey: 't1', toolCallId: o.delegationKey || 'c1', ordinal: 1,
  label: 'Survey', live: false, failed: false, status: 'completed', statusLabel: 'Completed', summary: '', attemptId: '', helperId: '',
  startedAtMs: 1000, endedAtMs: 61_000, model: '', terminalReason: '', ...o,
});
const runtime = (o = {}) => ({
  helperSessionId: 'hs1', workId: '', title: 'Runtime helper', state: 'running', background: false, model: null, provider: null,
  effort: null, startedAt: 1000, endedAt: null, lastStep: null, terminalReason: '', toolCallId: '', ordinal: 0, ...o,
});
const ids = (rows) => rows.map((row) => row.id);
const tickAsync = () => new Promise((resolve) => setImmediate(resolve));

test('projection: attempts of one helper collapse into one row, oldest attempt first, the latest attempt shows', () => {
  const rows = [
    msg({ id: 'helper:c1:b', childKey: 'b', helperId: WORK('a'), attemptId: 'att2', startedAtMs: 5000, status: 'failed', failed: true, statusLabel: 'Failed' }),
    msg({ id: 'helper:c1:a', childKey: 'a', helperId: WORK('a'), attemptId: 'att1', startedAtMs: 1000 }),
  ];
  const out = list.projectHelpers({ messageRows: rows, runtimeRows: [], now: NOW });
  assert.equal(out.finished.length, 1);
  const row = out.finished[0];
  assert.deepEqual(row.attempts.map((a) => [a.attemptId, a.status, a.startedAt]), [['att1', 'completed', 1000], ['att2', 'failed', 5000]]);
  assert.equal(row.id, 'helper:c1:b', 'the latest attempt opens');
  assert.equal(row.key, 'c1:b');
  const same = list.projectHelpers({ messageRows: [msg({ id: 'helper:c1:x', childKey: 'x', attemptId: 'p1' }), msg({ id: 'helper:c1:y', childKey: 'y', attemptId: 'p2', startedAtMs: 2000 })], runtimeRows: [] });
  assert.equal(same.finished.length, 1, 'the same toolCallId and ordinal across attempts is one helper');
  assert.equal(same.finished[0].attempts.length, 2);
});

test('projection: a runtime-only row (a reloaded chat, an owner launch) is a row, keyed by its helper session', () => {
  const out = list.projectHelpers({ messageRows: [], runtimeRows: [runtime({ helperSessionId: 'hsX', title: 'Owner launched', state: 'running', background: true })], now: NOW });
  assert.equal(out.working.length, 1);
  const row = out.working[0];
  assert.deepEqual([row.key, row.id, row.helperSessionId, row.delegationKey, row.childKey, row.background, row.live], ['hsX', 'session:hsX', 'hsX', '', '', true, true]);
  assert.equal(row.title, 'Owner launched');
});

test('projection: a message row matches a runtime row by work id, or by toolCallId and ordinal for a placeholder id; no match stays alone', () => {
  const rows = [
    msg({ id: 'helper:c1:t1', childKey: 't1', helperId: WORK('b'), ordinal: 1 }),
    msg({ id: 'helper:c2:t2', delegationKey: 'c2', childKey: 't2', toolCallId: 'c2', ordinal: 2, helperId: 'hlp_placeholder' }),
    msg({ id: 'helper:c3:t3', delegationKey: 'c3', childKey: 't3', toolCallId: 'c3', ordinal: 1, helperId: '' }),
  ];
  const rt = [
    runtime({ helperSessionId: 'hsB', workId: WORK('b'), state: 'completed', endedAt: 9000 }),
    runtime({ helperSessionId: 'hsC', workId: WORK('c'), toolCallId: 'c2', ordinal: 2, state: 'running' }),
  ];
  const out = list.projectHelpers({ messageRows: rows, runtimeRows: rt, now: NOW });
  const all = [...out.needsYou, ...out.working, ...out.finished];
  assert.equal(all.length, 3, 'three helpers, none doubled');
  const byId = Object.fromEntries(all.map((row) => [row.id, row]));
  assert.equal(byId['helper:c1:t1'].helperSessionId, 'hsB');
  assert.equal(byId['helper:c2:t2'].helperSessionId, 'hsC');
  assert.deepEqual(out.working.map((row) => row.id), ['helper:c2:t2'], 'the runtime says running, so it works');
  assert.equal(byId['helper:c3:t3'].helperSessionId, '', 'no runtime match');
  assert.equal(byId['helper:c3:t3'].key, 'c3:t3');
});

test('projection: groups, order and the live background helper', () => {
  const rt = [
    runtime({ helperSessionId: 'q', state: 'queued', startedAt: 2000 }),
    runtime({ helperSessionId: 'r', state: 'running', startedAt: 3000, background: true }),
    runtime({ helperSessionId: 's', state: 'stopping', startedAt: 1000 }),
    runtime({ helperSessionId: 'n', state: 'needs_attention', startedAt: 500 }),
    runtime({ helperSessionId: 'f1', state: 'completed', startedAt: 100, endedAt: 4000, partial: true }),
    runtime({ helperSessionId: 'f2', state: 'failed', startedAt: 100, endedAt: 8000 }),
    runtime({ helperSessionId: 'f3', state: 'cancelled', startedAt: 100, endedAt: 6000, terminalReason: 'owner_stopped' }),
    runtime({ helperSessionId: 'f4', state: 'interrupted', startedAt: 100, endedAt: 5000 }),
  ];
  const out = list.projectHelpers({ messageRows: [], runtimeRows: rt, now: NOW });
  const paused = list.projectHelpers({ runtimeRows: [{ helperSessionId: 'p', background: true, state: 'restart_paused' }] });
  assert.equal(paused.needsYou[0].live, true);
  assert.equal(paused.needsYou[0].statusLabel, 'Interrupted');
  assert.deepEqual(out.needsYou.map((row) => row.helperSessionId), ['n']);
  assert.deepEqual(out.working.map((row) => row.helperSessionId), ['r', 'q', 's'], 'newest start first');
  assert.deepEqual(out.finished.map((row) => row.helperSessionId), ['f2', 'f3', 'f4', 'f1'], 'newest end first');
  assert.deepEqual(out.finished.map((row) => row.statusLabel), ['Failed', 'Stopped', 'Interrupted', 'Partly done']);
  assert.equal(out.finished[0].live, false);
  const waiting = list.projectHelpers({ messageRows: [msg({ status: 'waiting_approval', live: true })], runtimeRows: [] });
  assert.equal(waiting.needsYou.length, 1, 'a message child waiting on the owner');
});

test('projection: a promoted helper is a receipt in Finished with its chat id', () => {
  const out = list.projectHelpers({ messageRows: [], runtimeRows: [runtime({ helperSessionId: 'hp', state: 'promoted', promotedChatId: 'chat_9', endedAt: 5000 })] });
  assert.equal(out.finished.length, 1);
  assert.deepEqual([out.finished[0].promotedChatId, out.finished[0].live], ['chat_9', false]);
});

const CHAIN = [
  runtime({ helperSessionId: 'hs1', workId: WORK('a'), helperId: WORK('a'), attempt: 1, state: 'completed', startedAt: 1000, endedAt: 2000, title: 'Reader' }),
  runtime({ helperSessionId: 'hs2', workId: WORK('b'), helperId: WORK('a'), attempt: 2, attemptMode: 'exact', state: 'failed', startedAt: 3000, endedAt: 4000, title: 'Reader' }),
  runtime({ helperSessionId: 'hs3', workId: WORK('c'), helperId: WORK('a'), attempt: 3, attemptMode: 'fresh', state: 'completed', startedAt: 5000, endedAt: 6000, title: 'Reader' }),
];

test('projection (3D): the attempts of a followed-up helper are one row, the newest, with the earlier ones under it', () => {
  const rt = [...CHAIN].reverse().concat([
    runtime({ helperSessionId: 'hsX', workId: WORK('x'), helperId: WORK('x'), attempt: 1, state: 'completed', startedAt: 100, endedAt: 9000 }),
    runtime({ helperSessionId: 'hsP', workId: WORK('p'), helperId: WORK('p'), attempt: 1, state: 'promoted', promotedChatId: 'chat_9', endedAt: 8000 }),
    runtime({ helperSessionId: 'hsO', state: 'completed', startedAt: 50, endedAt: 7000 }),
  ]);
  const out = list.projectHelpers({ messageRows: [msg({ id: 'helper:c1:t1', helperId: WORK('a'), startedAtMs: 1000, endedAtMs: 2000 })], runtimeRows: rt, now: NOW });
  assert.equal(out.finished.length, 4, 'one row for the chain, one each for the others');
  assert.deepEqual(out.finished.map((row) => row.helperSessionId), ['hsX', 'hsP', 'hsO', 'hs3'], 'ordered by the newest attempt of each');
  const row = out.finished.find((entry) => entry.helperSessionId === 'hs3');
  assert.deepEqual([row.attempt, row.chainId, row.id], [3, WORK('a'), 'session:hs3']);
  assert.deepEqual(row.earlier.map((prior) => [prior.id, prior.attempt, prior.statusLabel]), [['session:hs2', 2, 'Failed'], ['helper:c1:t1', 0, 'Completed']], 'newest first, an attempt with its message row keeps it');
  assert.deepEqual(out.finished.filter((entry) => entry !== row).map((entry) => entry.earlier.length), [0, 0, 0], 'a promoted row and one with no helperId stay their own');
  assert.equal(list.projectHelpers({ runtimeRows: [runtime({ helperSessionId: 'solo', helperId: WORK('s'), attempt: 1, state: 'completed' })] }).finished[0].attempt, 0, 'a first attempt carries no number');
});

test('markup (3D): the newest attempt says Attempt n and Earlier attempts opens a sub-row per attempt; an earlier one that is selected stays open', () => {
  const closed = new JSDOM(`<body>${list.renderHelpersList([], { runtimeRows: CHAIN, now: NOW })}</body>`).window.document;
  assert.equal(closed.querySelectorAll('[data-subagent-list-open]').length, 1, 'one row for the helper');
  assert.match(closed.querySelector('.helpers-row-meta').textContent, /^Completed · Attempt 3/);
  const toggle = closed.querySelector('[data-subagent-list-earlier]');
  assert.equal(toggle.textContent, 'Earlier attempts (2)');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(closed.querySelector('.helpers-earlier-row'), null);
  const open = new JSDOM(`<body>${list.renderHelpersList([], { runtimeRows: CHAIN, earlierOpen: new Set([WORK('a')]), now: NOW })}</body>`).window.document;
  assert.equal(open.querySelector('[data-subagent-list-earlier]').getAttribute('aria-expanded'), 'true');
  const sub = [...open.querySelectorAll('.helpers-earlier-row')];
  assert.deepEqual(sub.map((el) => el.querySelector('.helpers-row-title').textContent), ['Attempt 2', 'Attempt 1']);
  assert.match(sub[0].querySelector('.helpers-row-meta').textContent, /^Failed/);
  assert.deepEqual(sub.map((el) => el.querySelector('[data-subagent-list-open]').getAttribute('data-subagent-list-open')), ['session:hs2', 'session:hs1']);
  const picked = new JSDOM(`<body>${list.renderHelpersList([], { runtimeRows: CHAIN, selectedId: 'session:hs1', now: NOW })}</body>`).window.document;
  assert.equal(picked.querySelectorAll('.helpers-earlier-row').length, 2, 'the selected earlier attempt keeps its list open');
  assert.equal(picked.querySelector('[data-subagent-list-open="session:hs1"]').getAttribute('aria-current'), 'true');
  const hostile = new JSDOM(`<body>${list.renderHelpersList([], { runtimeRows: [{ ...CHAIN[0], state: 'failed', title: '<img src=x>' }, CHAIN[1]], earlierOpen: new Set([WORK('a')]), now: NOW })}</body>`).window.document;
  assert.equal(hostile.querySelector('img'), null, 'a title is text');
});

test('markup: two lines, no prefix, the whole title in the attribute, and every part of line two optional', () => {
  assert.match(list.renderHelpersList([], { runtimeRows: [runtime({ helperSessionId: 'hs9', toolCallId: 'c9', model: 'api-provider/anthropic-api/claude-haiku-5-5' })], now: NOW }), /(· |>)claude-haiku-5-5/);
  const rows = [msg({ id: 'helper:c1:t1', label: 'Trace settings saves\nsecond line', status: 'running', live: true, statusLabel: 'Running', summary: 'Working on it.', startedAtMs: NOW - 95_000, model: 'Qwen' })];
  const html = list.renderHelpersList(rows, { runtimeRows: [runtime({ helperSessionId: 'hs1', lastStep: { tool: 'read_file', summary: 'Read settings.js' }, toolCallId: 'c1', ordinal: 1, model: 'Qwen', startedAt: NOW - 95_000 })], now: NOW });
  const doc = new JSDOM(`<body>${html}</body>`).window.document;
  const row = doc.querySelector('[data-subagent-helper-row]');
  assert.equal(row.querySelector('[data-subagent-list-open]').getAttribute('title'), 'Trace settings saves');
  assert.equal(row.querySelector('.helpers-row-title').textContent, 'Trace settings saves');
  assert.equal(row.querySelector('.helpers-row-meta').textContent, 'Running · Read settings.js · Qwen · 01:30');
  assert.doesNotMatch(row.textContent, /Helper:/);
  assert.equal(row.querySelectorAll('.helpers-row-title, .helpers-row-meta').length, 2);
  const bare = new JSDOM(`<body>${list.renderHelpersList([msg({ status: 'completed', startedAtMs: 0, endedAtMs: 0 })])}</body>`).window.document;
  assert.equal(bare.querySelector('.helpers-row-meta').textContent, 'Completed', 'empty parts are omitted');
  assert.match(list.renderHelpersList([], { runtimeRows: [runtime({ lastStep: { tool: 'git_diff', summary: 'git_diff' } })], now: NOW }), />Running · Git Diff</, 'a step is named as the tool rows name it');
});

test('markup: a second attempt says so, and a background helper says Background and gets a Stop', () => {
  const rows = [msg({ helperId: WORK('a'), attemptId: 'a1', startedAtMs: 1000 }), msg({ id: 'helper:c1:t2', childKey: 't2', helperId: WORK('a'), attemptId: 'a2', startedAtMs: 2000 })];
  const doc = new JSDOM(`<body>${list.renderHelpersList(rows, { now: NOW })}</body>`).window.document;
  assert.match(doc.querySelector('.helpers-row-meta').textContent, /^Completed · Attempt 2/);
  const bg = new JSDOM(`<body>${list.renderHelpersList([], { runtimeRows: [runtime({ helperSessionId: 'hsBG', title: 'Scan <b>repo</b>', background: true })], now: NOW })}</body>`).window.document;
  assert.match(bg.querySelector('.helpers-row-meta').textContent, /^Running · Background/);
  const stop = bg.querySelector('[data-subagent-background-stop="hsBG"]');
  assert.ok(stop, 'a Stop for the background helper');
  assert.match(stop.getAttribute('aria-label'), /Scan <b>repo<\/b>/);
  assert.equal(bg.querySelector('b'), null, 'a title is text, never markup');
  const fg = new JSDOM(`<body>${list.renderHelpersList([msg({ live: true, status: 'running' })], { now: NOW })}</body>`).window.document;
  assert.equal(fg.querySelector('[data-subagent-background-stop]'), null, 'a foreground helper has no row Stop');
});

test('markup: group headings with counts, and a hairline class on every group after the first', () => {
  const rt = [
    runtime({ helperSessionId: 'n', state: 'needs_attention' }), runtime({ helperSessionId: 'w1', state: 'running' }),
    runtime({ helperSessionId: 'w2', state: 'queued' }), runtime({ helperSessionId: 'f1', state: 'completed', endedAt: 5000 }),
  ];
  const doc = new JSDOM(`<body>${list.renderHelpersList([], { runtimeRows: rt, now: NOW })}</body>`).window.document;
  const groups = [...doc.querySelectorAll('[data-helpers-group]')];
  assert.deepEqual(groups.map((g) => g.getAttribute('data-helpers-group')), ['needs', 'working', 'finished']);
  assert.deepEqual(groups.map((g) => g.classList.contains('helpers-group--rule')), [false, true, true]);
  const heading = (g) => g.querySelector('.background-tasks-group, .background-tasks-fold').textContent.trim();
  assert.deepEqual(groups.map(heading), ['Needs you', 'Working2', 'Finished1'], 'the count follows the name');
  const only = new JSDOM(`<body>${list.renderHelpersList([], { runtimeRows: [rt[1]], now: NOW })}</body>`).window.document;
  assert.deepEqual([...only.querySelectorAll('[data-helpers-group]')].map((g) => g.classList.contains('helpers-group--rule')), [false], 'the first group has no rule');
  assert.equal(only.querySelector('.helpers-row').closest('.background-tasks-list') !== null, true);
});

test('markup: Finished shows the six newest, Show more / Show fewer, and a selected older row stays visible', () => {
  const rt = Array.from({ length: 9 }, (_v, i) => runtime({ helperSessionId: `f${i}`, title: `Done ${i}`, state: 'completed', endedAt: 9000 - i * 100 }));
  const open = (options) => new JSDOM(`<body>${list.renderHelpersList([], { runtimeRows: rt, now: NOW, ...options })}</body>`).window.document;
  let doc = open({});
  assert.equal(doc.querySelectorAll('[data-subagent-list-open]').length, 6);
  assert.equal(doc.querySelector('[data-subagent-list-more]').textContent.trim(), 'Show 3 more helpers');
  doc = open({ selectedId: 'session:f8' });
  assert.equal(doc.querySelectorAll('[data-subagent-list-open]').length, 7, 'the selected older row is shown in addition');
  assert.ok(doc.querySelector('[data-subagent-list-open="session:f8"]'));
  assert.equal(doc.querySelector('[data-subagent-list-more]').textContent.trim(), 'Show 2 more helpers', 'it leaves the hidden count');
  doc = open({ showAll: true });
  assert.equal(doc.querySelectorAll('[data-subagent-list-open]').length, 9);
  assert.equal(doc.querySelector('[data-subagent-list-more]').textContent.trim(), 'Show fewer');
  doc = open({ foldOpen: false });
  assert.equal(doc.querySelectorAll('[data-subagent-list-open]').length, 0, 'the fold hides the rows and the button');
  assert.equal(doc.querySelector('[data-subagent-list-more]'), null);
  const few = new JSDOM(`<body>${list.renderHelpersList([], { runtimeRows: rt.slice(0, 6), now: NOW })}</body>`).window.document;
  assert.equal(few.querySelector('[data-subagent-list-more]'), null, 'six or fewer: no button');
});

test('markup: a promoted helper is a receipt that opens its chat and shows no controls', () => {
  const doc = new JSDOM(`<body>${list.renderHelpersList([], { runtimeRows: [runtime({ helperSessionId: 'hp', title: 'Audit', state: 'promoted', promotedChatId: 'chat_9', endedAt: 5000 })], now: NOW })}</body>`).window.document;
  const row = doc.querySelector('[data-subagent-helper-row]');
  assert.equal(row.querySelector('.helpers-row-title').textContent, 'Audit');
  assert.equal(row.querySelector('.helpers-row-meta').textContent, 'Opened as a chat');
  assert.equal(row.querySelector('[data-subagent-list-chat]').getAttribute('data-subagent-list-chat'), 'chat_9');
  assert.equal(row.querySelector('[data-subagent-list-open], [data-subagent-background-stop]'), null);
});

test('the Runs signal row names the helper plainly', () => {
  const data = monitorView.helperRowData({ id: 'helper:c1:t1', label: 'Trace settings saves', childKey: 't1', statusLabel: 'Running', startedAtMs: 5 });
  assert.equal(data.label, 'Trace settings saves');
  assert.equal(monitorView.helperRowData({ id: 'x', label: '  ', childKey: 'kid' }).label, 'kid');
});

// ---- The controller: reads, outcomes, and the rail's list page ------------------------------------------------------

function bridgeRig(t, { helpers = [], stopAnswer, confirm = async () => true } = {}) {
  const dom = new JSDOM('<body><div id="host"></div></body>');
  t.after(() => dom.window.close());
  const document = dom.window.document;
  const calls = { list: [], stop: [] };
  const listeners = new Set();
  const control = {
    helpers,
    async listHelpers(request) { calls.list.push(request); return { ok: true, helpers: control.helpers }; },
    async stopBackground(request) { calls.stop.push(request); return typeof stopAnswer === 'function' ? stopAnswer(request) : stopAnswer; },
    onChanged(handler) { listeners.add(handler); return () => listeners.delete(handler); },
  };
  const timers = new Map();
  let nextTimer = 1;
  const windowRef = { jennyShell: { subagentControl: control }, document,
    setTimeout: (fn) => { const id = nextTimer++; timers.set(id, fn); return id; }, clearTimeout: (id) => { timers.delete(id); } };
  let changes = 0;
  const ctl = list.createHelpersList({ windowRef, documentRef: document, getSessionId: () => 'chat_1', onChange: () => { changes += 1; }, confirm });
  t.after(() => ctl.dispose());
  const flush = () => { const due = [...timers.values()]; timers.clear(); due.forEach((fn) => fn()); };
  const host = document.getElementById('host');
  const paint = () => ctl.paint(host, { sid: 'chat_1', messageRows: [], foldOpen: true, write: (el, html) => { el.innerHTML = html; } });
  return { ctl, control, calls, listeners, timers, flush, host, paint, document, changes: () => changes, dom };
}

const bg = (id, title, state = 'running') => runtime({ helperSessionId: id, title, state, background: true });

test('the list reads on open, once per burst of control events, and never while it is not shown', async (t) => {
  const r = bridgeRig(t, { helpers: [bg('h1', 'A')] });
  r.ctl.attach('chat_1');
  await tickAsync();
  assert.deepEqual(r.calls.list, [{ sessionId: 'chat_1' }], 'one read on open');
  assert.ok(r.changes() >= 1, 'the rail is asked to repaint when the rows arrive');
  r.ctl.attach('chat_1');
  await tickAsync();
  assert.equal(r.calls.list.length, 1, 'a repaint does not read again');
  for (const kind of ['settled', 'messages', 'helper_finished', 'updated']) for (const l of r.listeners) l({ kind, sessionId: 'chat_1' });
  assert.equal(r.timers.size, 1, 'one pending read for the burst');
  r.flush();
  await tickAsync();
  assert.equal(r.calls.list.length, 2, 'the burst costs one read');
  for (const l of r.listeners) l({ kind: 'updated', binding: { sessionId: 'chat_other' } });
  assert.equal(r.timers.size, 0, 'another chat changed: nothing is scheduled');
  for (const l of r.listeners) l({ kind: 'updated', sessionId: 'chat_1' });
  r.ctl.detach();
  assert.equal(r.timers.size, 0, 'hiding the list drops the pending read');
  assert.equal(r.listeners.size, 0, 'and stops listening');
  await tickAsync();
  assert.equal(r.calls.list.length, 2, 'no read while the list is not shown');
  r.ctl.attach('chat_1');
  await tickAsync();
  assert.equal(r.calls.list.length, 3, 'the next open reads again');
});

test('Earlier attempts toggles per helper, survives a repaint, and every earlier attempt can be found by its row id', async (t) => {
  const r = bridgeRig(t, { helpers: CHAIN });
  r.ctl.attach('chat_1');
  await tickAsync();
  r.paint();
  const toggle = () => r.host.querySelector('[data-subagent-list-earlier]');
  const flip = () => { const handled = r.ctl.handleClick({ target: toggle(), preventDefault() {} }); r.paint(); return handled; };
  const shown = () => r.host.querySelectorAll('.helpers-earlier-row').length;
  assert.equal(shown(), 0);
  assert.equal(flip(), true);
  assert.deepEqual([shown(), toggle().getAttribute('aria-expanded')], [2, 'true']);
  r.paint();
  assert.equal(shown(), 2, 'a repaint keeps it open');
  assert.equal(r.ctl.find('session:hs1').helperSessionId, 'hs1');
  assert.equal(r.ctl.find('session:hs3').helperSessionId, 'hs3');
  flip();
  assert.equal(shown(), 0);
  // While an earlier attempt is the one shown its list opens, and the toggle still closes it (live run, 2026-12-21).
  r.ctl.select('session:hs1');
  r.paint();
  assert.equal(toggle().getAttribute('aria-expanded'), 'true');
  flip();
  assert.deepEqual([shown(), toggle().getAttribute('aria-expanded')], [0, 'false']);
  flip();
  assert.equal(shown(), 2);
});

test('a mixed bulk Stop leaves each row its own outcome: Stopped, Already finished, Not stopped with the reason', async (t) => {
  const answer = { ok: true, outcomes: [
    { helperSessionId: 'h1', outcome: 'stopped' }, { helperSessionId: 'h2', outcome: 'already_finished' }, { helperSessionId: 'h3', outcome: 'refused', reason: 'disabled' },
  ] };
  const r = bridgeRig(t, { helpers: [bg('h1', 'One'), bg('h2', 'Two'), bg('h3', 'Three')], stopAnswer: answer });
  r.ctl.attach('chat_1');
  await tickAsync();
  r.paint();
  assert.ok(r.host.querySelector('[data-subagent-background-stop-all]'), 'bulk Stop sits in the Working heading with two or more');
  r.control.helpers = [runtime({ helperSessionId: 'h1', title: 'One', state: 'cancelled', terminalReason: 'owner_stopped', background: true, endedAt: 9000 }),
    runtime({ helperSessionId: 'h2', title: 'Two', state: 'completed', background: true, endedAt: 9000 }), bg('h3', 'Three')];
  const handled = r.ctl.handleClick({ target: r.host.querySelector('[data-subagent-background-stop-all]'), preventDefault() {} });
  assert.equal(handled, true);
  await tickAsync(); await tickAsync(); await tickAsync();
  assert.deepEqual(r.calls.stop, [{ sessionId: 'chat_1', helperSessionIds: ['h1', 'h2', 'h3'] }], 'exactly the displayed background set');
  r.paint();
  const meta = (id) => r.host.querySelector(`[data-subagent-helper-row="session:${id}"] .helpers-row-meta`).textContent;
  assert.match(meta('h1'), /^Stopped/);
  assert.match(meta('h2'), /^Already finished/);
  assert.match(meta('h3'), /^Not stopped: stopping is turned off/);
  assert.equal(r.host.querySelector('[data-subagent-list-announce]').textContent, '1 stopped, 1 already finished, 1 not stopped: stopping is turned off.', 'the summary is announced only');
  assert.equal(r.host.querySelector('.helpers-summary'), null, 'no visible summary paragraph');
  // The next read without a helper live drops its outcome.
  r.control.helpers = [];
  r.ctl.attach('chat_1'); r.ctl.detach(); r.ctl.attach('chat_1');
  await tickAsync();
  r.paint();
  assert.equal(r.host.querySelector('.helpers-row-meta'), null);
});

test('a single Stop says Stopping… only until the backend answers, and an unnamed answer reads as Not stopped', async (t) => {
  let release;
  const r = bridgeRig(t, { helpers: [bg('h1', 'One')], stopAnswer: () => new Promise((resolve) => { release = resolve; }) });
  r.ctl.attach('chat_1');
  await tickAsync();
  r.paint();
  r.ctl.handleClick({ target: r.host.querySelector('[data-subagent-background-stop="h1"]'), preventDefault() {} });
  await tickAsync();
  r.paint();
  assert.equal(r.host.querySelector('[data-subagent-background-stop="h1"]').disabled, true, 'busy: no second Stop');
  assert.doesNotMatch(r.host.querySelector('.helpers-row-meta').textContent, /^Stopped/, 'never Stopped before the backend said so');
  release({ ok: false, reason: 'unavailable', outcomes: [] });
  await tickAsync(); await tickAsync(); await tickAsync();
  r.paint();
  assert.match(r.host.querySelector('.helpers-row-meta').textContent, /^Not stopped: could not be stopped/);
});

function railRig(t, { helpers = [], messages = [], onSignalsChanged } = {}) {
  const r = bridgeRig(t, { helpers });
  const state = { ui: { artifactReview: { enabled: true, mode: 'subagents' } }, currentSessionId: 'chat_1', messagesBySession: new Map([['chat_1', messages]]) };
  const panel = r.document.createElement('div');
  r.document.body.append(panel);
  const opened = [];
  const chats = [];
  const windowRef = r.dom.window;
  windowRef.jennyShell = { subagentControl: r.control };
  const rail = createSubagentRail({
    state, windowRef, onSignalsChanged, dom: { artifactReviewPanel: panel }, getPanelSessionId: () => 'chat_1', getMessages: () => messages,
    openHelper: (target) => { opened.push(target); return true; }, openSession: (id) => chats.push(id),
  });
  t.after(() => rail.dispose());
  rail.bind();
  const surface = { previewContent: panel };
  return { ...r, rail, panel, surface, opened, chats, state };
}

test('an asynchronous Stop gives way to the settled row and updates the rail count on the same paint', async t => {
  const counts = [];
  const r = railRig(t, { helpers: [bg('h1', 'Survey')], onSignalsChanged: () => counts.push(r.rail.runningCount('chat_1')) });
  r.control.stopBackground = async () => {
    r.control.helpers = [{ ...bg('h1', 'Survey', 'cancelled'), terminalReason: 'owner_stopped' }];
    return { ok: true, outcomes: [{ helperSessionId: 'h1', outcome: 'stopping' }] };
  };
  r.rail.renderSubagentsSurface(r.surface);
  await tickAsync();
  r.panel.querySelector('[data-subagent-background-stop]').click();
  await tickAsync(); await tickAsync();
  assert.match(r.panel.querySelector('.helpers-row-meta').textContent, /^Stopped/);
  assert.ok(counts.includes(1));
  assert.equal(counts.at(-1), 0);
});

test('the rail paints the list from the runtime reads; a runtime-only row opens through the helper-session route', async (t) => {
  const r = railRig(t, { helpers: [runtime({ helperSessionId: 'hsR', title: 'Owner launched', state: 'running' })] });
  assert.equal(r.rail.renderSubagentsSurface(r.surface), true);
  await tickAsync(); await tickAsync();
  r.rail.refreshHelpers();
  const row = r.panel.querySelector('[data-subagent-list-open="session:hsR"]');
  assert.ok(row, 'the runtime-only row is in the list');
  row.click();
  assert.deepEqual(r.opened, [{ sessionId: 'chat_1', helperSessionId: 'hsR', origin: 'helpers', opener: r.panel }]);
  assert.equal(r.calls.list.length, 1, 'one read for the open and the repaint');
  assert.deepEqual(r.rail.runningRows('chat_1').map((entry) => [entry.id, entry.label]), [['session:hsR', 'Owner launched']], 'the Session tab counts it');
  assert.equal(r.rail.runningCount('chat_1'), 1);
});

test('the rail list: Show more keeps focus on the same control, a promoted receipt opens its chat, leaving the panel stops reads', async (t) => {
  const rt = Array.from({ length: 8 }, (_v, i) => runtime({ helperSessionId: `f${i}`, title: `Done ${i}`, state: 'completed', endedAt: 9000 - i }));
  rt.push(runtime({ helperSessionId: 'hp', title: 'Audit', state: 'promoted', promotedChatId: 'chat_9', endedAt: 1 }));
  const r = railRig(t, { helpers: rt });
  r.rail.renderSubagentsSurface(r.surface);
  await tickAsync(); await tickAsync();
  r.rail.refreshHelpers();
  const more = r.panel.querySelector('[data-subagent-list-more]');
  more.focus();
  more.click();
  assert.equal(r.panel.querySelectorAll('[data-subagent-list-open], [data-subagent-list-chat]').length, 9, 'every helper shows');
  assert.equal(r.document.activeElement.hasAttribute('data-subagent-list-more'), true, 'focus stays on the Show fewer control');
  r.panel.querySelector('[data-subagent-list-chat]').click();
  assert.deepEqual(r.chats, ['chat_9']);
  assert.equal(r.listeners.size, 1);
  r.rail.handleLayoutSync('artifacts', true);
  assert.equal(r.listeners.size, 0, 'another panel mode: no reads for a hidden list');
});

test('the elapsed clock ticks only while the list shows a live row, and stops when it is hidden', async (t) => {
  const idle = bridgeRig(t, { helpers: [runtime({ helperSessionId: 'f1', state: 'completed', endedAt: 5000 })] });
  idle.ctl.attach('chat_1');
  await tickAsync();
  idle.paint();
  assert.equal(idle.timers.size, 0, 'nothing live: no clock');
  const r = bridgeRig(t, { helpers: [runtime({ helperSessionId: 'w1', state: 'running' })] });
  r.ctl.attach('chat_1');
  await tickAsync();
  const before = r.changes();
  r.paint();
  assert.equal(r.timers.size, 1, 'a live row arms one clock');
  r.flush();
  assert.equal(r.changes(), before + 1, 'a tick asks for a repaint');
  assert.equal(r.timers.size, 1, 'and arms the next one');
  r.ctl.detach();
  assert.equal(r.timers.size, 0, 'hidden: the clock stops');
});

test('row 257 2H: New helper in the rail opens the launch page, Start opens the helper, Cancel returns focus to New helper, and a flag greys the button', async (t) => {
  const r = railRig(t);
  const requests = [];
  r.control.launchHelper = async (request) => { requests.push(request); return { ok: true, helperSessionId: 'hsNew', workId: WORK(1) }; };
  r.rail.renderSubagentsSurface(r.surface);
  await tickAsync(); await tickAsync();
  r.rail.refreshHelpers();
  const open = () => r.panel.querySelector('[data-subagent-launch-open]');
  assert.equal(open().getAttribute('aria-disabled'), null);
  open().click();
  assert.equal(r.panel.querySelector('.subagent-monitor-shell').getAttribute('data-subagent-page'), 'launch');
  assert.equal(r.document.activeElement.id, 'subagentLaunchTask');
  r.panel.querySelector('[data-subagent-launch-cancel]').click();
  assert.equal(r.panel.querySelector('.subagent-monitor-shell').getAttribute('data-subagent-page'), 'list');
  assert.equal(r.document.activeElement, open(), 'focus is back on New helper');
  open().click();
  const task = r.panel.querySelector('#subagentLaunchTask');
  task.value = 'Check the build';
  r.panel.querySelector('[data-subagent-launch-start]').click();
  await tickAsync();
  assert.deepEqual(requests.map(({ launchId, ...rest }) => rest), [{ sessionId: 'chat_1', task: 'Check the build', mode: 'read' }]);
  assert.deepEqual(r.opened, [{ sessionId: 'chat_1', helperSessionId: 'hsNew', origin: 'helpers', opener: r.panel }]);

  r.state.features = { featureFlags: { subagent_background: false } };
  r.rail.refreshHelpers();
  assert.equal(r.panel.querySelector('.subagent-monitor-shell').getAttribute('data-subagent-page'), 'list');
  assert.equal(open().getAttribute('aria-disabled'), 'true');
  assert.equal(open().getAttribute('title'), 'Background helpers are turned off.');
  open().click();
  assert.equal(r.panel.querySelector('.subagent-monitor-shell').getAttribute('data-subagent-page'), 'list', 'a greyed button opens nothing');
});
