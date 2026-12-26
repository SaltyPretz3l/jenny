'use strict';
// new-test-file: the Background tasks panel is a new surface

/* Row 138: the Background tasks panel (renderer-background-tasks-panel.js and -render.js) and its global API
   (renderer-shell-artifact-rails.js), in jsdom with fake bridges and fake timers. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const rr = require('../renderer/features/renderer-background-tasks-panel-render.js');
const owner = require('../renderer/features/renderer-background-tasks-panel.js');
const { createShellArtifactRails } = require('../renderer/shell/renderer-shell-artifact-rails.js');

const NOW = 1_800_000_000_000;
const flush = async (n = 4) => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const job = (jobId, state, extra = {}) => ({ jobId, sessionId: 's1', command: `cmd ${jobId}`, state, exitCode: null, stopRequested: false,
  startedAtMs: NOW - 72_000, endedAtMs: 0, progress: null, ...extra });
const chat = (sessionId, state, extra = {}) => ({ source_kind: 'linked_chat_turn', operation_id: `op_${sessionId}`, session_id: sessionId, state,
  title: `Chat ${sessionId}`, started_at: new Date(NOW - 30_000).toISOString(), finished_at: null, ...extra });
const JOBS = [
  job('aaaaaaaaaaaa', 'running', { startedAtMs: NOW - 72_000 }),
  job('bbbbbbbbbbbb', 'killing', { startedAtMs: NOW - 10_000 }),
  job('cccccccccccc', 'running', { startedAtMs: NOW - 5_000, progress: { percent: 54.6 } }),
  job('dddddddddddd', 'completed', { exitCode: 0, startedAtMs: NOW - 64_000, endedAtMs: NOW - 60_000 }),
  job('eeeeeeeeeeee', 'failed', { exitCode: 1, startedAtMs: NOW - 39_000, endedAtMs: NOW - 30_000 }),
  job('ffffffffffff', 'failed', { exitCode: 15, stopRequested: true, startedAtMs: NOW - 99_000, endedAtMs: NOW - 90_000 }),
  job('999999999999', 'running', { sessionId: 'other' }),
];
const parse = (html) => new JSDOM(`<body>${html}</body>`).window.document;
const facts = (doc) => [...doc.querySelectorAll('[data-bgt-open]')].map((row) => [row.getAttribute('data-bgt-open'), row.querySelector('.session-rail-meta').textContent]);

test('render: running first, the fold, finished newest first, each fact and dot', () => {
  const tasks = rr.buildTasks({ jobs: JOBS, sessionId: 's1', items: [chat('kid1', 'running'), chat('kid2', 'completed', { finished_at: new Date(NOW - 1000).toISOString() })] });
  const doc = parse(rr.listHtml({ tasks, filter: 'all', foldOpen: true, clearable: true }));
  assert.deepEqual(facts(doc), [
    ['job:cccccccccccc', '54%'], ['job:bbbbbbbbbbbb', 'Stopping'], ['chat:kid1', 'Running'], ['job:aaaaaaaaaaaa', ''],
    ['chat:kid2', 'Finished'], ['job:eeeeeeeeeeee', 'Exit 1 · 0:09'], ['job:dddddddddddd', 'Exit 0 · 0:04'], ['job:ffffffffffff', 'Stopped'],
  ]);
  assert.equal(doc.querySelector('[data-bgt-open="job:aaaaaaaaaaaa"] [data-bgt-started-at]').getAttribute('data-bgt-started-at'), String(NOW - 72_000), 'elapsed is a span the tick fills');
  assert.equal(doc.querySelector('.session-rail-divider-text').textContent, 'Running', 'the Running heading leads the list');
  assert.equal(doc.querySelector('.background-tasks-fold .session-rail-divider-text').textContent, 'Finished');
  assert.equal(doc.querySelector('.background-tasks-group-count').textContent, '4');
  const list = doc.querySelector('.background-tasks-list');
  assert.ok([...list.children].indexOf(doc.querySelector('.background-tasks-fold')) === 5, 'the fold sits between running and finished');
  const dot = (id) => doc.querySelector(`[data-bgt-open="${id}"] .status-dot`)?.className || '';
  assert.match(dot('job:aaaaaaaaaaaa'), /status-dot--active session-rail-dot-pulse/);
  assert.match(dot('job:bbbbbbbbbbbb'), /status-dot--active session-rail-dot-pulse/, 'stopping still breathes');
  assert.match(dot('job:eeeeeeeeeeee'), /status-dot--error/);
  assert.equal(dot('job:ffffffffffff'), '', 'a job the person stopped is not an error');
  assert.equal(dot('job:dddddddddddd'), '');
  assert.equal(doc.querySelectorAll('[data-bgt-stop]').length, 3, 'Stop on running commands only, never on a linked chat row');
  assert.equal(doc.querySelector('[data-bgt-stop="job:bbbbbbbbbbbb"]').disabled, true);
  assert.equal(doc.querySelector('[data-bgt-stop="job:bbbbbbbbbbbb"]').getAttribute('aria-label'), 'Stop background job: cmd bbbbbbbbbbbb', 'a disabled Stop keeps its name');
  assert.equal(doc.querySelector('[data-bgt-open="job:9999"]'), null);
  assert.equal(rr.formatClock(4000), '0:04');
  assert.equal(rr.formatClock(3_723_000), '1:02:03');
});

test('render: runs that stopped with Jenny lead what is over, each with Start again and one Clear', () => {
  const stopped = (id, extra) => job(id, 'failed', { stopRequested: true, interrupted: true, endedAtMs: NOW - 1000, ...extra });
  const tasks = rr.buildTasks({ jobs: [...JOBS, stopped('111111111111'), stopped('222222222222', { commandCut: true })], sessionId: 's1' });
  const doc = parse(rr.listHtml({ tasks, filter: 'all', foldOpen: true, clearable: true, openId: 'job:111111111111' }));
  assert.deepEqual([...doc.querySelectorAll('.background-tasks-fold .session-rail-divider-text')].map((el) => el.textContent), ['Stopped when Jenny closed', 'Finished']);
  assert.equal(doc.querySelector('.background-tasks-group-count').textContent, '3', 'they are not counted twice');
  assert.equal(doc.querySelectorAll('[data-bgt-clear]').length, 1);
  assert.deepEqual([...doc.querySelectorAll('[data-bgt-start-again]')].map((el) => [el.dataset.bgtStartAgain, el.disabled]), [['job:111111111111', false], ['job:222222222222', true]]);
  assert.equal(doc.querySelector('[data-bgt-task="job:111111111111"] [data-bgt-status]').textContent, 'Stopped when Jenny closed');
  const only = parse(rr.listHtml({ tasks: tasks.filter((task) => task.interrupted), filter: 'all', foldOpen: true, clearable: true }));
  assert.equal(only.querySelectorAll('[data-bgt-clear]').length, 1);
  assert.equal(rr.startAgainMessage({ text: 'echo ```hi```' }), 'Start this command in the background again. It stopped when Jenny closed.\n\n````\necho ```hi```\n````');
});

test('render: the filters, their empty states, Clear only with a finished command and the method', () => {
  const tasks = rr.buildTasks({ jobs: JOBS, sessionId: 's1', items: [chat('kid1', 'running')] });
  const commands = parse(rr.listHtml({ tasks, filter: 'commands', foldOpen: true, clearable: true }));
  assert.equal(commands.querySelector('[data-bgt-open^="chat:"]'), null);
  assert.equal(commands.querySelector('[aria-checked="true"]').textContent, 'Commands');
  const servers = parse(rr.listHtml({ tasks, filter: 'servers', foldOpen: true, clearable: true }));
  assert.deepEqual(facts(servers).map(([id]) => id), [], 'a linked chat shows under All only');
  assert.equal(servers.querySelector('[data-bgt-clear]'), null);
  assert.ok(commands.querySelector('[data-bgt-clear]'));
  assert.equal(parse(rr.listHtml({ tasks, filter: 'all', foldOpen: true, clearable: false })).querySelector('[data-bgt-clear]'), null, 'no method, no Clear');
  const folded = parse(rr.listHtml({ tasks, filter: 'all', foldOpen: false, clearable: true }));
  assert.equal(folded.querySelector('[data-bgt-fold]').getAttribute('aria-expanded'), 'false');
  assert.equal(folded.querySelector('[data-bgt-open="job:dddddddddddd"]'), null);
  for (const [filter, words] of [['all', 'Nothing has run in this chat yet. Servers and commands Jenny starts show up here.'], ['commands', 'No background commands yet. A command Jenny runs in the background shows up here.'], ['servers', 'No servers are running. A server Jenny starts, such as a dev server, shows up here.']]) {
    const doc = parse(`<div id="r">${rr.listHtml({ tasks: [], filter, foldOpen: true, clearable: true })}</div>`);
    const root = doc.getElementById('r');
    assert.equal(root.children.length, 3, `${filter}: the toolbar, one sentence and the quiet status region`);
    assert.equal(root.querySelector('.background-tasks-empty').textContent, words);
  }
});

test('render: untrusted command and chat text stays text, in the list and the open row (the chat page is in renderer-linked-chat-page.test.js)', () => {
  const tasks = rr.buildTasks({ sessionId: 's1', jobs: [job('aaaaaaaaaaaa', 'running', { command: '<img src=x onerror=alert(1)>' })], items: [chat('kid', 'running', { title: '<b>bold</b>' })] });
  const list = parse(rr.listHtml({ tasks, filter: 'all', foldOpen: true, clearable: true }));
  assert.equal(list.querySelector('img'), null);
  assert.equal(list.querySelector('b'), null);
  assert.ok(list.body.textContent.includes('<img src=x onerror=alert(1)>'));
  const byKind = (kind) => tasks.find((task) => task.kind === kind);
  const open = parse(rr.listHtml({ tasks, filter: 'all', foldOpen: true, openId: byKind('command').id }));
  assert.equal(open.querySelector('img, b, script'), null);
  assert.equal(open.querySelector('.background-tasks-command').textContent, '$ <img src=x onerror=alert(1)>');
  assert.equal(open.querySelector('[data-bgt-output]').textContent, '', 'the list markup never holds output');
});

function harness(options = {}) {
  const dom = new JSDOM('<body><button id="opener">More</button><div id="artifactReviewPanel" class="artifact-review-panel"><div data-artifact-panel-title-slot></div><div id="host"></div></div></body>', { pretendToBeVisual: true });
  const win = dom.window;
  const doc = win.document;
  const panelEl = doc.getElementById('artifactReviewPanel');
  const host = doc.getElementById('host');
  const state = { currentSessionId: 's1', ui: { artifactReview: { mode: 'artifact', enabled: false } } };
  let seq = 0;
  const timeouts = new Map();
  const intervals = new Map();
  const calls = { kill: [], read: [], clear: [], summary: [], stop: [], open: [], claim: [], renders: 0 };
  let jobsPush = null;
  let summaryPush = null;
  let jobsNow = (options.jobs || JOBS).slice();
  const reads = options.reads || (() => ({ ok: true, state: 'running', live: true, text: 'line 1', truncated: false, fullOutputPath: '' }));
  win.jennyShell = {
    backgroundJobs: {
      getState: async () => ({ jobs: jobsNow }),
      onChanged: (fn) => { jobsPush = fn; return () => { jobsPush = null; }; },
      kill: async (jobId) => { calls.kill.push(jobId); return options.kill ? options.kill(jobId) : { ok: true }; },
      readOutput: (jobId) => { calls.read.push(jobId); return Promise.resolve(reads(jobId, calls.read.length)); },
      ...(options.noClear ? {} : { clearFinished: async (sessionId) => { calls.clear.push(sessionId); jobsNow = jobsNow.filter((entry) => entry.state === 'running' || entry.state === 'killing'); return { ok: true, cleared: 3 }; } }),
    },
    chatWorkspace: {
      getSummary: async (request) => { calls.summary.push(request.session_id); return { ok: true, summary: { session_id: request.session_id, background_tasks: { state: 'available', data: { items: options.items || [] } } } }; },
      onChanged: (fn) => { summaryPush = fn; return () => { summaryPush = null; }; },
    },
    clipboard: { writeText: async (text) => { calls.copied = text; } },
  };
  const surface = { previewContent: host };
  let panel = null;
  const deps = {
    state, windowRef: win, dom: { artifactReviewPanel: panelEl },
    openArtifactRail: (mode) => Object.assign(state.ui.artifactReview, { mode, enabled: true }),
    renderArtifactReviewPanel: () => {
      calls.renders += 1;
      if (state.ui.artifactReview.mode !== 'background_tasks' || !state.ui.artifactReview.enabled) return;
      panel.renderRailContent(surface);
      panelEl.querySelector('[data-artifact-panel-title-slot]').innerHTML = panel.titleHtml() || 'Background tasks';
    },
    toggleArtifactReview: () => { state.ui.artifactReview.enabled = false; },
    claimOwner: (id) => calls.claim.push(id),
    getPanelSessionId: () => state.currentSessionId,
    openSession: (id) => calls.open.push(id),
    stopSession: options.stopSession || (async (id) => { calls.stop.push(id); return true; }),
    setTimeoutImpl: (fn, ms) => { seq += 1; timeouts.set(seq, { fn, ms }); return seq; },
    clearTimeoutImpl: (id) => timeouts.delete(id),
    setIntervalImpl: (fn, ms) => { seq += 1; intervals.set(seq, { fn, ms }); return seq; },
    clearIntervalImpl: (id) => intervals.delete(id),
    now: () => options.now?.() ?? NOW,
  };
  panel = owner.createBackgroundTasksPanel(deps);
  panel.bind();
  const $ = (selector) => panelEl.querySelector(selector);
  return {
    win, doc, panelEl, host, state, calls, panel, $,
    push: (jobs) => { jobsNow = jobs; jobsPush?.({ jobs }); },
    summaryPush: (event) => summaryPush?.(event),
    pendingPolls: () => [...timeouts.values()].filter((entry) => entry.ms === 1500).length,
    runPolls: () => { for (const [id, entry] of [...timeouts]) if (entry.ms === 1500) { timeouts.delete(id); entry.fn(); } },
    runTimeouts: (ms) => { for (const [id, entry] of [...timeouts]) if (entry.ms === ms) { timeouts.delete(id); entry.fn(); } },
    tick: () => { for (const entry of intervals.values()) entry.fn(); },
    intervals,
    close: () => { panel.dispose(); win.close(); },
  };
}

test('owner: opens on a task id; an unknown id lands on the list; Escape closes the row and returns focus to it', async () => {
  const h = harness();
  assert.equal(await h.panel.open({ sessionId: 's1', taskId: 'job:dddddddddddd', opener: h.doc.getElementById('opener') }), true);
  assert.deepEqual(h.calls.claim, ['s1']);
  assert.equal(h.state.ui.artifactReview.mode, 'background_tasks');
  assert.equal(h.$('[data-bgt-open="job:dddddddddddd"]').getAttribute('aria-expanded'), 'true');
  assert.equal(h.$('[data-bgt-open-area="job:dddddddddddd"] .background-tasks-command').textContent, '$ cmd dddddddddddd');
  assert.equal(h.$('[data-bgt-back]'), null, 'a command has no page to go back from');
  assert.equal(h.doc.activeElement, h.$('[data-bgt-open="job:dddddddddddd"]'));
  const escape = new h.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  h.$('[data-bgt-output]').dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(h.$('[data-bgt-open-area]'), null);
  assert.equal(h.doc.activeElement, h.$('[data-bgt-open="job:dddddddddddd"]'));

  assert.equal(await h.panel.open({ sessionId: 's1', taskId: 'job:nope' }), true);
  assert.equal(h.$('[data-bgt-open-area]'), null, 'an unknown task lands on the list');
  assert.ok(h.$('.background-tasks-list'));
  h.close();
});

test('owner: Stop kills and a refusal re-enables it with the title; Clear calls clearFinished with the session', async () => {
  const h = harness({ kill: () => ({ ok: false, reason: 'not_running' }) });
  await h.panel.open({ sessionId: 's1' });
  const stop = h.$('[data-bgt-stop="job:aaaaaaaaaaaa"]');
  stop.click();
  assert.equal(stop.disabled, true);
  await flush();
  assert.deepEqual(h.calls.kill, ['aaaaaaaaaaaa']);
  assert.equal(stop.disabled, false);
  assert.equal(stop.title, 'Could not stop the background job.');
  h.$('[data-bgt-clear]').click();
  await flush();
  assert.deepEqual(h.calls.clear, ['s1']);
  assert.equal(h.$('[data-bgt-open="job:dddddddddddd"]'), null, 'cleared rows leave');
  assert.equal(h.$('[data-bgt-clear]'), null);
  h.close();
  const old = harness({ noClear: true });
  await old.panel.open({ sessionId: 's1' });
  assert.equal(old.$('[data-bgt-clear]'), null, 'an older main process without clearFinished shows no Clear');
  old.close();
});

test('owner: a push re-renders the list and keeps focus on the same row; a vanished open row closes', async () => {
  const h = harness();
  await h.panel.open({ sessionId: 's1' });
  h.$('[data-bgt-open="job:dddddddddddd"]').focus();
  h.push(JOBS.concat(job('777777777777', 'running', { startedAtMs: NOW })));
  assert.ok(h.$('[data-bgt-open="job:777777777777"]'), 'the new job is listed');
  assert.equal(h.doc.activeElement, h.$('[data-bgt-open="job:dddddddddddd"]'), 'focus stays on the row');
  h.$('[data-bgt-fold]').click();
  assert.equal(h.$('[data-bgt-open="job:dddddddddddd"]'), null);
  h.push(JOBS.slice());
  assert.equal(h.$('[data-bgt-fold]').getAttribute('aria-expanded'), 'false', 'the fold survives a re-render');
  h.$('[data-bgt-fold]').click();
  h.$('[data-bgt-open="job:dddddddddddd"]').click();
  assert.ok(h.$('[data-bgt-open-area]'));
  h.push(JOBS.filter((entry) => entry.jobId !== 'dddddddddddd'));
  assert.equal(h.$('[data-bgt-open-area]'), null, 'cleared under the reader: the row and its box are gone');
  assert.ok(h.$('.background-tasks-list'));
  h.close();
});

test('linked chats: a live chat row is not a hover-Stop row; a chat switch during a summary read asks again for the new chat', async () => {
  const tasks = rr.buildTasks({ sessionId: 's1', jobs: [job('aaaaaaaaaaaa', 'running')], items: [chat('kid1', 'running')] });
  const doc = parse(rr.listHtml({ tasks, filter: 'all', foldOpen: true, clearable: true }));
  assert.equal(doc.querySelector('[data-bgt-task="chat:kid1"]').getAttribute('data-job-state'), 'done', 'its state word is never hidden for a Stop it does not have');
  assert.equal(doc.querySelector('[data-bgt-task="job:aaaaaaaaaaaa"]').getAttribute('data-job-state'), 'running');
  const h = harness();
  await h.panel.open({ sessionId: 's1' });
  h.summaryPush({ session_id: 's1' });
  h.runTimeouts(120); // the read for s1 is now in flight
  h.state.currentSessionId = 's2';
  h.panel.renderRailContent({ previewContent: h.host });
  await flush();
  assert.equal(h.calls.summary.at(-1), 's2', 'the answer for the old chat is dropped and the new chat is read');
  h.close();
});

test('tick: elapsed text updates in place and the list markup is not rebuilt', async () => {
  let now = NOW;
  const h = harness({ now: () => now });
  await h.panel.open({ sessionId: 's1' });
  const row = h.$('[data-bgt-open="job:aaaaaaaaaaaa"]');
  const clock = row.querySelector('[data-bgt-started-at]');
  assert.equal(clock.textContent, '1:12');
  row.focus();
  now += 2000;
  h.tick();
  assert.equal(clock.textContent, '1:14');
  assert.equal(h.$('[data-bgt-open="job:aaaaaaaaaaaa"]'), row, 'the same row element');
  assert.equal(h.doc.activeElement, row);
  h.panel.close();
  h.tick();
  assert.equal(h.intervals.size, 0, 'a closed panel stops ticking');
  h.close();
});

test('linked chat: Stop only while running, a failed stop re-enables with the title, Open chat opens the child', async () => {
  let ok = false;
  const stops = [];
  const items = [chat('kid1', 'running'), chat('kid2', 'completed', { finished_at: new Date(NOW).toISOString() })];
  const h = harness({ items, stopSession: async (id) => { stops.push(id); return ok; } });
  await h.panel.open({ sessionId: 's1', taskId: 'chat:kid1' });
  assert.equal(h.$('.subagent-detail-title').textContent, 'Chat kid1');
  assert.match(h.$('[data-bgt-status]').textContent, /^Running · 0:30/);
  const stop = h.$('[data-bgt-stop="chat:kid1"]');
  stop.click();
  await flush();
  assert.deepEqual(stops, ['kid1']);
  assert.equal(stop.disabled, false);
  assert.equal(stop.title, 'Could not stop this chat.');
  h.$('[data-bgt-open-chat]').click();
  assert.deepEqual(h.calls.open, ['kid1']);
  h.$('[data-bgt-back]').click();
  h.$('[data-bgt-open="chat:kid2"]').click();
  assert.equal(h.$('[data-bgt-stop]'), null, 'no Stop once it finished');
  assert.match(h.$('[data-bgt-status]').textContent, /^Finished · 0:30/);
  assert.equal(h.$('[data-bgt-output]'), null, 'no output block and no step list');
  h.close();
});

test('stopSession: the renderer stop first, then the turn the main process knows; nothing found is false', async () => {
  const calls = [];
  const chatApi = (turn, cancel = { ok: true }) => ({ getActiveTurnState: async (id) => { calls.push(['turn', id]); return turn; }, cancelStream: async (id) => { calls.push(['cancel', id]); return cancel; } });
  const viaRenderer = owner.createStopSession({ stopSessionStream: async (id) => { calls.push(['renderer', id]); return { streamId: 'st1' }; }, getChat: () => chatApi(null) });
  assert.equal(await viaRenderer('kid'), true);
  assert.deepEqual(calls, [['renderer', 'kid']]);
  calls.length = 0;
  const viaTurn = owner.createStopSession({ stopSessionStream: async () => null, getChat: () => chatApi({ stream_id: 'st9', session_id: 'kid' }) });
  assert.equal(await viaTurn('kid'), true);
  assert.deepEqual(calls, [['turn', 'kid'], ['cancel', 'st9']]);
  calls.length = 0;
  assert.equal(await owner.createStopSession({ stopSessionStream: async () => null, getChat: () => chatApi(null) })('kid'), false);
  assert.equal(await owner.createStopSession({ getChat: () => chatApi({ stream_id: 'st9' }, { ok: false }) })('kid'), false, 'a refused cancel is not a stop');
});

test('global API: loads the panel lazily, open, toggle, close and isOpen per mode, removed on dispose', async () => {
  const h = harness();
  h.panel.dispose(); // the rails build their own
  const win = h.win;
  const state = h.state;
  const loaded = [];
  win.scriptLoaderUtils = { ensureScript: async ({ src }) => {
    loaded.push(src);
    if (src.endsWith('-render.js')) win.rendererBackgroundTasksPanelRender = rr;
    else if (src.endsWith('-output.js')) win.rendererBackgroundTasksOutput = require('../renderer/features/renderer-background-tasks-output.js');
    else if (src.endsWith('-session-detail.js')) win.rendererSubagentSessionDetail = require('../renderer/chat/renderer-subagent-session-detail.js');
    else if (src.endsWith('-linked-chat-page.js')) win.rendererLinkedChatPage = require('../renderer/features/renderer-linked-chat-page.js');
    else if (src.endsWith('-run-timeline-view.js')) win.rendererRunTimelineView = require('../renderer/features/renderer-run-timeline-view.js');
    else win.rendererBackgroundTasksPanelOwner = owner;
    return true;
  } };
  const surface = { previewContent: h.host };
  let built = null;
  const controller = {
    openArtifactRail: (mode) => Object.assign(state.ui.artifactReview, { mode, enabled: true }),
    renderArtifactReviewPanel: () => { if (state.ui.artifactReview.mode === 'background_tasks') built.renderBackgroundTasksSurface(surface); },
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
  assert.equal(typeof api.open, 'function', 'published before the panel scripts load');
  assert.equal(api.isOpen(), false);
  const opener = win.document.getElementById('opener');
  assert.equal(await api.open({ sessionId: 's1', opener }), true);
  assert.deepEqual([...new Set(loaded)], ['renderer/features/renderer-background-tasks-panel-render.js', 'renderer/features/renderer-background-tasks-output.js', 'renderer/chat/renderer-subagent-session-detail.js', 'renderer/features/renderer-linked-chat-page.js', 'renderer/features/renderer-run-timeline-view.js', 'renderer/features/renderer-background-tasks-panel.js']);
  assert.equal(api.isOpen(), true);
  assert.ok(h.$('.background-tasks-list'));
  state.ui.artifactReview.mode = 'tasks';
  assert.equal(api.isOpen(), false, 'another mode is not this panel');
  assert.equal(await api.toggle({ sessionId: 's1', opener }), true, 'toggle opens from another mode');
  opener.blur();
  assert.equal(await api.toggle({ sessionId: 's1', opener }), false, 'toggle closes when showing');
  assert.equal(api.isOpen(), false);
  assert.equal(win.document.activeElement, opener, 'close hands focus back to the opener');
  assert.equal(api.close(), false, 'closing a closed panel does nothing');
  assert.equal(await api.open({ sessionId: 's1', taskId: 'job:aaaaaaaaaaaa' }), true);
  assert.ok(h.$('[data-bgt-open-area="job:aaaaaaaaaaaa"]'), 'a command opens in its row');
  assert.ok(api.titleHtml().includes('>Runs<'));
  for (const fn of cleanups.reverse()) fn();
  assert.equal(win.rendererBackgroundTasksPanel, undefined, 'removed on dispose');
  win.close();
});

/* Row 176: servers in the Background tasks panel (the Servers filter, a serving job's page) and the Browser panel seam. */
const serving = (jobId, extra = {}) => job(jobId, 'running', { serving: { url: 'http://localhost:5173', host: 'localhost', port: 5173, sinceMs: NOW - 125_000 }, ...extra });

test('Servers filter: lists only serving jobs, by address in mono; empty it says nothing is serving', async () => {
  const h = harness({ jobs: [serving('aaaaaaaaaaaa'), job('bbbbbbbbbbbb', 'running'), serving('cccccccccccc', { state: 'completed', endedAtMs: NOW - 1000 })] });
  await h.panel.open({ sessionId: 's1' });
  assert.deepEqual([...h.panelEl.querySelectorAll('[data-value]')].map((node) => node.getAttribute('data-value')), ['all', 'servers', 'commands']);
  assert.equal(h.$('[data-value="servers"]').textContent, 'Servers');
  const row = h.$('[data-bgt-open="job:aaaaaaaaaaaa"]');
  assert.equal(row.querySelector('.session-rail-ellip').textContent, 'localhost:5173');
  assert.ok(row.querySelector('.session-rail-ellip--addr'));
  assert.equal(row.title, 'cmd aaaaaaaaaaaa on localhost:5173');
  assert.equal(h.$('[data-bgt-open="job:bbbbbbbbbbbb"] .session-rail-ellip').textContent, 'cmd bbbbbbbbbbbb', 'a plain command keeps its command text');
  h.$('[data-value="servers"]').click();
  assert.deepEqual([...h.panelEl.querySelectorAll('[data-bgt-open]')].map((node) => node.getAttribute('data-bgt-open')), ['job:aaaaaaaaaaaa'],
    'a stopped server is no longer serving');
  h.push([job('bbbbbbbbbbbb', 'running')]);
  assert.equal(h.$('.background-tasks-empty').textContent, 'No servers are running. A server Jenny starts, such as a dev server, shows up here.');
  h.close();
});

test('browser seam: published with the rails, false until the Browser panel has loaded, then opens it; removed on dispose', async () => {
  const h = harness();
  h.panel.dispose();
  const win = h.win;
  const opens = [];
  const cleanups = [];
  win.scriptLoaderUtils = { ensureScript: async () => true };
  Object.assign(win, { rendererBrowserUsePlacement: {}, rendererBrowserUseStatus: {}, rendererBrowserUseBar: {} });
  win.rendererBrowserUsePanel = { connectBrowserUsePanel: () => ({ sync() {}, open: (options) => { opens.push(options); return true; } }) };
  createShellArtifactRails({
    state: h.state, windowRef: win, escapeHtml: (value) => String(value), callbacks: {}, codeReviewRailDeps: {}, registerCleanup: (fn) => cleanups.push(fn),
    sidePanel: { claim: () => true, getSessionId: () => 's1' }, appendClientLog: () => {}, showToastMessage: () => {},
    renderAll: () => {}, setActiveView: () => {}, getSurface: () => null, ensureArtifactSurface: () => null, resolveArtifactReviewPanelEl: () => h.panelEl,
  });
  assert.equal(typeof win.rendererOpenBrowserUsePanel, 'function');
  assert.equal(win.rendererOpenBrowserUsePanel(), false, 'nothing loaded yet: nothing opens');
  win.rendererSyncBrowserUse({ sessionId: 's1', enabled: true });
  await flush();
  assert.equal(win.rendererOpenBrowserUsePanel(), true);
  assert.equal(opens.length, 1);
  for (const fn of cleanups.reverse()) fn();
  assert.equal(win.rendererOpenBrowserUsePanel, undefined, 'removed on dispose');
  win.close();
});
