'use strict';
// new-test-file: tests/renderer-background-tasks-panel.test.js is at its 600-line ceiling

/* Row 206 wave 6 (C31): the Background tasks pane. A header with its running count, Running and Finished groups, and a
   command or server row that opens in place, its output patched into the open box. jsdom, fake bridges, fake timers. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const rr = require('../renderer/features/renderer-background-tasks-panel-render.js');
const owner = require('../renderer/features/renderer-background-tasks-panel.js');

const NOW = 1_800_000_000_000;
const POLL = 1500;
const flush = async (n = 4) => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const job = (jobId, state, extra = {}) => ({ jobId, sessionId: 's1', command: `cmd ${jobId}`, state, exitCode: null, stopRequested: false,
  startedAtMs: NOW - 72_000, endedAtMs: 0, progress: null, ...extra });
const server = (jobId, extra = {}) => job(jobId, 'running', { serving: { url: 'http://localhost:5173', host: 'localhost', port: 5173, sinceMs: NOW - 5_000 }, ...extra });
const done = (jobId, extra = {}) => job(jobId, 'completed', { exitCode: 0, startedAtMs: NOW - 64_000, endedAtMs: NOW - 56_000, ...extra });
const chatItem = (sessionId, state, extra = {}) => ({ source_kind: 'linked_chat_turn', operation_id: `op_${sessionId}`, session_id: sessionId, state,
  title: `Chat ${sessionId}`, started_at: new Date(NOW - 30_000).toISOString(), finished_at: null, ...extra });
const JOBS = [job('aaaaaaaaaaaa', 'running'), job('bbbbbbbbbbbb', 'running', { startedAtMs: NOW - 9_000 }), done('dddddddddddd'), job('eeeeeeeeeeee', 'failed', { exitCode: 1, endedAtMs: NOW - 30_000 })];

function harness({ jobs = JOBS, items = [], reads } = {}) {
  const dom = new JSDOM('<body><button id="opener">More</button><div id="artifactReviewPanel" class="artifact-review-panel"><div data-artifact-panel-title-slot></div><div id="host"></div></div></body>', { pretendToBeVisual: true });
  const win = dom.window;
  const doc = win.document;
  const panelEl = doc.getElementById('artifactReviewPanel');
  const state = { currentSessionId: 's1', ui: { artifactReview: { mode: 'artifact', enabled: false } } };
  const calls = { read: [], open: [], copied: [], full: [] };
  let seq = 0;
  let current = jobs;
  let jobsPush = null;
  const timeouts = new Map();
  const intervals = new Map();
  const answer = reads || (() => ({ ok: true, live: true, text: 'line 1', truncated: false, fullOutputPath: '' }));
  win.jennyShell = {
    backgroundJobs: {
      getState: async () => ({ jobs: current }),
      onChanged: (fn) => { jobsPush = fn; return () => {}; },
      kill: async () => ({ ok: true }),
      clearFinished: async () => ({ ok: true, jobIds: [] }),
      readOutput: (jobId) => { calls.read.push(jobId); return Promise.resolve(answer(jobId, calls.read.length)); },
    },
    chatWorkspace: { getSummary: async (request) => ({ ok: true, summary: { session_id: request.session_id, background_tasks: { state: 'available', data: { items } } } }) },
    clipboard: { writeText: async (text) => { calls.copied.push(text); } },
  };
  win.addEventListener('ide:open-file-at-line', (event) => calls.full.push(event.detail.path));
  const surface = { previewContent: doc.getElementById('host') };
  let panel = null;
  panel = owner.createBackgroundTasksPanel({
    state, windowRef: win, dom: { artifactReviewPanel: panelEl },
    openArtifactRail: (mode) => Object.assign(state.ui.artifactReview, { mode, enabled: true }),
    renderArtifactReviewPanel: () => {
      if (state.ui.artifactReview.mode !== 'background_tasks' || !state.ui.artifactReview.enabled) return;
      panel.renderRailContent(surface);
      panelEl.querySelector('[data-artifact-panel-title-slot]').innerHTML = panel.titleHtml();
    },
    toggleArtifactReview: () => { state.ui.artifactReview.enabled = false; },
    claimOwner: () => {}, getPanelSessionId: () => state.currentSessionId, openSession: (id) => calls.open.push(id),
    stopSession: async () => true,
    setTimeoutImpl: (fn, ms) => { seq += 1; timeouts.set(seq, { fn, ms }); return seq; }, clearTimeoutImpl: (id) => timeouts.delete(id),
    setIntervalImpl: (fn, ms) => { seq += 1; intervals.set(seq, { fn, ms }); return seq; }, clearIntervalImpl: (id) => intervals.delete(id),
    now: () => NOW,
  });
  panel.bind();
  const $ = (selector) => panelEl.querySelector(selector);
  return {
    win, doc, panelEl, panel, calls, state, $,
    row: (id) => $(`[data-bgt-task="${id}"]`),
    push: (next) => { current = next; jobsPush?.({ jobs: next }); },
    pendingPolls: () => [...timeouts.values()].filter((entry) => entry.ms === POLL).length,
    runPolls: () => { for (const [id, entry] of [...timeouts]) if (entry.ms === POLL) { timeouts.delete(id); entry.fn(); } },
    title: () => panelEl.querySelector('[data-artifact-panel-title-slot]').textContent,
    close: () => { panel.dispose(); win.close(); },
  };
}

const reads2 = (jobId, n) => ({ ok: true, live: true, text: `line 1${n > 1 ? '\nline 2' : ''}`, truncated: false, fullOutputPath: '' });
const press = (h, id) => h.$(`[data-bgt-open="${id}"]`).click();
const words = (node) => node.textContent.replace(/\s+/g, ' ').trim();

test('header: the pane name, and "N running" only while something runs; the count follows a push', async () => {
  const h = harness();
  await h.panel.open({ sessionId: 's1' });
  assert.equal(h.title(), 'Background tasks2 running');
  assert.equal(h.panelEl.querySelector('.background-tasks-running').textContent, '2 running');
  h.push([done('dddddddddddd')]);
  assert.equal(h.title(), 'Background tasks', 'nothing runs: no count');
  h.push(JOBS);
  assert.equal(h.title(), 'Background tasks2 running');
  assert.match(rr.headerHtml(1), />1 running</);
  assert.equal(rr.headerHtml(0).includes('running'), false);
  h.close();
});

test('groups: a Running heading above the running rows, a Finished row with its count and Clear; no running task, no heading', async () => {
  const h = harness();
  await h.panel.open({ sessionId: 's1' });
  const list = h.$('.background-tasks-list');
  assert.equal(list.children[0].className, 'background-tasks-group');
  assert.equal(words(list.children[0]), 'Running');
  const fold = h.$('.background-tasks-fold');
  assert.equal(fold.querySelector('.session-rail-divider-text').textContent, 'Finished');
  assert.equal(fold.querySelector('.background-tasks-group-count').textContent, '2');
  assert.equal(fold.querySelector('[data-bgt-fold]').getAttribute('aria-expanded'), 'true');
  assert.ok(fold.querySelector('[data-bgt-clear]'));
  assert.deepEqual([...list.children].map((node) => node.getAttribute('data-bgt-task') || node.className), ['background-tasks-group', 'job:bbbbbbbbbbbb', 'job:aaaaaaaaaaaa', 'background-tasks-fold', 'job:eeeeeeeeeeee', 'job:dddddddddddd']);
  h.push([done('dddddddddddd')]);
  assert.equal(h.$('.background-tasks-group'), null, 'no Running heading');
  assert.ok(h.$('.background-tasks-fold [data-bgt-clear]'));
  h.$('[data-bgt-fold]').click();
  assert.equal(h.$('[data-bgt-open="job:dddddddddddd"]'), null, 'the fold still folds');
  h.close();
});

test('a live command row opens in place: "$ " and the command, the output box, Live with its clock, the foot', async () => {
  const h = harness({ reads: reads2 });
  await h.panel.open({ sessionId: 's1' });
  const button = h.$('[data-bgt-open="job:aaaaaaaaaaaa"]');
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  assert.equal(h.$('[data-bgt-open-area]'), null);
  button.click();
  await flush();
  const row = h.row('job:aaaaaaaaaaaa');
  assert.equal(h.$('[data-bgt-detail]'), null, 'no separate page');
  assert.ok(h.$('.background-tasks-list'), 'the list stays');
  assert.equal(row.querySelector('[data-bgt-open]').getAttribute('aria-expanded'), 'true');
  assert.equal(row.querySelector('.background-tasks-command').textContent, '$ cmd aaaaaaaaaaaa');
  assert.equal(row.querySelector('.background-tasks-command [aria-hidden="true"]').textContent, '$ ');
  assert.equal(row.querySelector('.background-tasks-output pre[data-bgt-output]').textContent, 'line 1');
  assert.equal(words(row.querySelector('[data-bgt-status]')), 'Live · 1:12');
  assert.equal(row.querySelector('[data-bgt-facts]'), null, 'a plain command has no Address or Port');
  assert.deepEqual([...row.querySelectorAll('[data-bgt-foot] .background-tasks-link')].map((node) => node.textContent), ['Copy command', 'Copy output']);
  assert.equal(row.querySelector('[data-bgt-foot] .background-tasks-live').textContent, 'Following output');
  press(h, 'job:aaaaaaaaaaaa');
  assert.equal(h.$('[data-bgt-open-area]'), null, 'pressing it again closes it');
  assert.equal(h.$('[data-bgt-open="job:aaaaaaaaaaaa"]').getAttribute('aria-expanded'), 'false');
  assert.equal(h.pendingPolls(), 0, 'and stops its reads');
  h.close();
});

test('the list markup never holds the output: it is empty in the markup and filled by script', () => {
  const tasks = rr.buildTasks({ jobs: JOBS, sessionId: 's1' });
  const html = rr.listHtml({ tasks, filter: 'all', foldOpen: true, openId: 'job:aaaaaaaaaaaa' });
  const doc = new JSDOM(`<body>${html}</body>`).window.document;
  assert.equal(doc.querySelector('[data-bgt-output]').textContent, '');
  assert.equal(doc.querySelectorAll('[data-bgt-open-area]').length, 1);
  assert.equal(doc.querySelector('[data-bgt-open="job:bbbbbbbbbbbb"]').getAttribute('aria-expanded'), 'false');
  assert.equal(doc.querySelector('[data-bgt-open-area] .background-tasks-command').textContent, '$ cmd aaaaaaaaaaaa');
  assert.equal(rr.listHtml({ tasks: rr.buildTasks({ jobs: [job('x1', 'running', { command: '<img src=x onerror=alert(1)>' })], sessionId: 's1' }), filter: 'all', foldOpen: true, openId: 'job:x1' }).includes('<img'), false);
});

test('a server row opens the same way and keeps Address, Port, Open in browser and Copy address', async () => {
  const h = harness({ jobs: [server('aaaaaaaaaaaa')], reads: () => ({ ok: true, live: true, text: 'ready', fullOutputPath: 'G:/w/.jenny/tool-results/aaaaaaaaaaaa/output.txt' }) });
  const opened = [];
  h.win.open = (...args) => { opened.push(args); return null; };
  await h.panel.open({ sessionId: 's1', taskId: 'job:aaaaaaaaaaaa' });
  await flush();
  assert.deepEqual([...h.$('[data-bgt-facts]').children].map((node) => node.textContent), ['Address', 'http://localhost:5173', 'Port', '5173, this PC only']);
  assert.equal(words(h.$('[data-bgt-status]')), 'Up · 0:05', 'a running server keeps its Up words; a plain command reads Live');
  assert.deepEqual([...h.$('[data-bgt-foot]').querySelectorAll('.background-tasks-link')].map((node) => node.textContent),
    ['Open in browser', 'Copy address', 'Copy command', 'Copy output', 'Open full output']);
  h.$('[data-bgt-open-address]').click();
  assert.deepEqual(opened, [['http://localhost:5173/', '_blank', 'noopener,noreferrer']]);
  h.$('[data-bgt-copy-address]').click();
  h.$('[data-bgt-copy-command]').click();
  h.$('[data-bgt-copy-output]').click();
  await flush();
  assert.deepEqual(h.calls.copied, ['http://localhost:5173', 'cmd aaaaaaaaaaaa', 'ready'], 'Copy command leaves the "$ " out');
  h.$('[data-bgt-open-full]').click();
  assert.deepEqual(h.calls.full, ['G:/w/.jenny/tool-results/aaaaaaaaaaaa/output.txt']);
  h.close();
});

test('a server address that is not this PC has no Open in browser; a hostile one is text', async () => {
  for (const url of ['http://192.168.1.4:5173', 'file:///C:/secrets.txt', 'javascript:alert(1)', 'not a url']) {
    const h = harness({ jobs: [server('aaaaaaaaaaaa', { serving: { url, host: 'x', port: 5173, sinceMs: NOW } })] });
    const opened = [];
    h.win.open = (...args) => { opened.push(args); return null; };
    await h.panel.open({ sessionId: 's1', taskId: 'job:aaaaaaaaaaaa' });
    assert.equal(h.$('[data-bgt-open-address]'), null, url);
    assert.ok(h.$('[data-bgt-copy-address]'), 'copying is still offered');
    h.$('[data-bgt-foot]').dispatchEvent(new h.win.MouseEvent('click', { bubbles: true }));
    assert.deepEqual(opened, [], url);
    h.close();
  }
  const hostile = harness({ jobs: [server('aaaaaaaaaaaa', { serving: { url: 'http://localhost:1/"><img src=x onerror=alert(1)>', port: 1, sinceMs: NOW } })] });
  await hostile.panel.open({ sessionId: 's1', taskId: 'job:aaaaaaaaaaaa' });
  assert.equal(hostile.$('[data-bgt-facts] img, [data-bgt-foot] img'), null);
  assert.ok(hostile.$('[data-bgt-facts]').textContent.includes('<img src=x onerror=alert(1)>'));
  hostile.close();
});

test('a read patches the open box in place: the same pre, the list outside the row untouched', async () => {
  const h = harness({ reads: reads2 });
  await h.panel.open({ sessionId: 's1', taskId: 'job:aaaaaaaaaaaa' });
  await flush();
  const pre = h.$('[data-bgt-output]');
  const list = h.$('.background-tasks-list');
  const other = h.row('job:bbbbbbbbbbbb');
  const toolbar = h.$('.background-tasks-toolbar');
  const status = h.$('[data-bgt-status]');
  assert.equal(pre.textContent, 'line 1');
  const node = pre.firstChild;
  h.runPolls();
  await flush();
  assert.equal(h.calls.read.length, 2);
  assert.equal(pre.textContent, 'line 1\nline 2');
  assert.equal(h.$('[data-bgt-output]'), pre, 'the same pre element');
  assert.equal(h.$('.background-tasks-list'), list);
  assert.equal(h.row('job:bbbbbbbbbbbb'), other, 'a row outside the open one was not rebuilt');
  assert.equal(h.$('.background-tasks-toolbar'), toolbar);
  assert.equal(h.$('[data-bgt-status]'), status);
  h.runPolls();
  await flush();
  assert.equal(pre.firstChild !== node, true, 'a changed text is written');
  const unchanged = pre.firstChild;
  h.runPolls();
  await flush();
  assert.equal(pre.firstChild, unchanged, 'unchanged text keeps its text node');
  h.close();
});

test('following keeps the box at the bottom; scrolling up stops it and offers Jump to latest, which resumes', async () => {
  let text = 'a';
  const h = harness({ reads: () => ({ ok: true, live: true, text, truncated: text.length > 2, fullOutputPath: '' }) });
  await h.panel.open({ sessionId: 's1', taskId: 'job:aaaaaaaaaaaa' });
  await flush();
  const pre = h.$('[data-bgt-output]');
  Object.defineProperties(pre, { scrollHeight: { value: 900, configurable: true }, clientHeight: { value: 100, configurable: true } });
  text = 'abc';
  h.runPolls();
  await flush();
  assert.equal(pre.scrollTop, 900, 'following: pulled to the bottom');
  assert.equal(h.$('[data-bgt-truncated]').hidden, false);
  pre.scrollTop = 200;
  pre.dispatchEvent(new h.win.Event('scroll'));
  assert.equal(h.$('[data-bgt-jump]').textContent, 'Jump to latest');
  text = 'abcd';
  h.runPolls();
  await flush();
  assert.equal(pre.textContent, 'abcd');
  assert.equal(pre.scrollTop, 200, 'scrolled up: the reader keeps their place');
  h.$('[data-bgt-jump]').click();
  assert.equal(pre.scrollTop, 900);
  assert.equal(h.$('.background-tasks-live').textContent, 'Following output');
  h.close();
});

test('a list rebuild refills the new box from the held output and restores its scroll; an unchanged list is not rebuilt', async () => {
  const h = harness({ reads: reads2 });
  await h.panel.open({ sessionId: 's1', taskId: 'job:aaaaaaaaaaaa' });
  await flush();
  const pre = h.$('[data-bgt-output]');
  Object.defineProperties(pre, { scrollHeight: { value: 900, configurable: true }, clientHeight: { value: 100, configurable: true } });
  pre.scrollTop = 120;
  pre.dispatchEvent(new h.win.Event('scroll'));
  h.push(JOBS.slice());
  assert.equal(h.$('[data-bgt-output]'), pre, 'the same list markup is skipped');
  h.push(JOBS.map((entry) => (entry.jobId === 'bbbbbbbbbbbb' ? { ...entry, progress: { percent: 40 } } : entry)));
  const next = h.$('[data-bgt-output]');
  assert.notEqual(next, pre, 'another row changed: the list was rebuilt');
  assert.equal(next.textContent, 'line 1', 'the box is refilled from the held output');
  assert.equal(next.isConnected, true);
  assert.ok(h.$('[data-bgt-jump]'), 'and the foot still offers Jump to latest');
  assert.equal(h.$('[data-bgt-open="job:aaaaaaaaaaaa"]').getAttribute('aria-expanded'), 'true', 'the row stays open');
  h.close();
});

test('a finished command opens with its Exit line, is read once, and is not polled; a failed one shows its exit code', async () => {
  const h = harness({ reads: () => ({ ok: true, live: false, text: 'done', fullOutputPath: '' }) });
  await h.panel.open({ sessionId: 's1' });
  press(h, 'job:dddddddddddd');
  await flush();
  assert.equal(words(h.$('[data-bgt-status]')), 'Exit 0 · 0:08');
  assert.equal(h.$('[data-bgt-output]').textContent, 'done');
  assert.equal(h.$('.background-tasks-live'), null, 'no Following output once it ended');
  assert.equal(h.calls.read.length, 1);
  assert.equal(h.pendingPolls(), 0);
  press(h, 'job:eeeeeeeeeeee');
  assert.equal(words(h.$('[data-bgt-status]')), 'Exit 1 · 0:42');
  h.close();
});

test('one row is open at a time: opening another closes the first and reads the second', async () => {
  const h = harness({ reads: reads2 });
  await h.panel.open({ sessionId: 's1' });
  press(h, 'job:aaaaaaaaaaaa');
  await flush();
  press(h, 'job:bbbbbbbbbbbb');
  await flush();
  assert.equal(h.panelEl.querySelectorAll('[data-bgt-open-area]').length, 1);
  assert.equal(h.$('[data-bgt-open="job:aaaaaaaaaaaa"]').getAttribute('aria-expanded'), 'false');
  assert.equal(h.$('[data-bgt-open-area]').getAttribute('data-bgt-open-area'), 'job:bbbbbbbbbbbb');
  assert.deepEqual(h.calls.read, ['aaaaaaaaaaaa', 'bbbbbbbbbbbb']);
  h.close();
});

test('Escape inside the open row closes it and puts focus on its row button; Escape elsewhere does nothing', async () => {
  const h = harness({ reads: reads2 });
  await h.panel.open({ sessionId: 's1' });
  const outside = new h.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  h.$('[data-bgt-open="job:bbbbbbbbbbbb"]').dispatchEvent(outside);
  assert.equal(outside.defaultPrevented, false);
  press(h, 'job:aaaaaaaaaaaa');
  await flush();
  h.$('[data-bgt-output]').focus();
  const escape = new h.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  h.$('[data-bgt-output]').dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(h.$('[data-bgt-open-area]'), null);
  assert.equal(h.doc.activeElement, h.$('[data-bgt-open="job:aaaaaaaaaaaa"]'));
  h.close();
});

test('openRun(id) opens the pane with that command row open in place and its button focused', async () => {
  const h = harness({ reads: reads2 });
  assert.equal(await h.panel.openRun('job:bbbbbbbbbbbb', { sessionId: 's1' }), true);
  await flush();
  assert.equal(h.$('[data-bgt-open="job:bbbbbbbbbbbb"]').getAttribute('aria-expanded'), 'true');
  assert.equal(h.$('[data-bgt-open-area]').getAttribute('data-bgt-open-area'), 'job:bbbbbbbbbbbb');
  assert.equal(h.$('[data-bgt-detail]'), null);
  assert.equal(h.doc.activeElement, h.$('[data-bgt-open="job:bbbbbbbbbbbb"]'));
  assert.equal(h.$('[data-bgt-output]').textContent, 'line 1');
  await h.panel.open({ sessionId: 's1', focusTaskId: 'job:eeeeeeeeeeee' });
  h.$('[data-value="helpers"]').click();
  await h.panel.openRun('job:dddddddddddd', { sessionId: 's1' });
  assert.equal(h.$('[aria-checked="true"]').textContent, 'All', 'a filter that hides the row is dropped');
  assert.equal(h.$('[data-bgt-open-area]').getAttribute('data-bgt-open-area'), 'job:dddddddddddd');
  h.close();
});

test('a linked chat row still opens its own page, with Back and its name in the header', async () => {
  const h = harness({ items: [chatItem('kid1', 'running')] });
  await h.panel.open({ sessionId: 's1' });
  assert.equal(h.$('[data-bgt-open="chat:kid1"]').getAttribute('aria-expanded'), null, 'only commands expand');
  press(h, 'chat:kid1');
  assert.ok(h.$('[data-bgt-detail="chat:kid1"]'));
  assert.equal(h.$('[data-bgt-open-area]'), null);
  assert.ok(h.panel.titleHtml().includes('data-bgt-back'));
  assert.equal(h.$('[data-bgt-output]'), null);
  h.$('[data-bgt-back]').click();
  assert.ok(h.$('.background-tasks-list'));
  assert.equal(h.title(), 'Background tasks3 running');
  h.close();
});

test('a command that settles in its open row gets one last read, a final Exit line, and moves to Finished', async () => {
  let text = 'working';
  const h = harness({ reads: () => ({ ok: true, live: true, text }) });
  await h.panel.open({ sessionId: 's1', taskId: 'job:aaaaaaaaaaaa' });
  await flush();
  const reads = h.calls.read.length;
  text = 'all done';
  h.push(JOBS.map((entry) => (entry.jobId === 'aaaaaaaaaaaa' ? { ...entry, state: 'completed', exitCode: 0, endedAtMs: NOW } : entry)));
  await flush();
  assert.equal(h.calls.read.length, reads + 1, 'the final read on settle');
  assert.equal(h.pendingPolls(), 0);
  assert.equal(words(h.$('[data-bgt-status]')), 'Exit 0 · 1:12');
  assert.equal(h.$('[data-bgt-announce]').textContent, 'Exit 0 · 1:12', 'the finish is said once');
  assert.equal(h.$('[data-bgt-output]').textContent, 'all done');
  assert.equal(h.$('.background-tasks-live'), null);
  h.close();
});

test('live output: polls only while the open command runs and shows, one read at a time, stops on close, switch and dispose', async () => {
  let release = null;
  const h = harness({ reads: (jobId, n) => (n === 2 ? new Promise((resolve) => { release = () => resolve({ ok: true, text: 'two', live: true }); }) : { ok: true, text: `read ${n}`, live: true }) });
  await h.panel.open({ sessionId: 's1', taskId: 'job:aaaaaaaaaaaa', opener: h.doc.getElementById('opener') });
  await flush();
  assert.equal(h.calls.read.length, 1, 'one read on open');
  assert.equal(h.$('[data-bgt-output]').textContent, 'read 1');
  assert.equal(h.pendingPolls(), 1);
  h.runPolls();
  assert.equal(h.calls.read.length, 2);
  assert.equal(h.pendingPolls(), 0, 'no timer while a read is in flight');
  h.panel.refresh();
  assert.equal(h.pendingPolls(), 0, 'and no second read');
  release();
  await flush();
  assert.equal(h.pendingPolls(), 1);
  Object.defineProperty(h.doc, 'visibilityState', { value: 'hidden', configurable: true });
  h.doc.dispatchEvent(new h.win.Event('visibilitychange'));
  assert.equal(h.pendingPolls(), 0, 'a hidden document stops polling');
  Object.defineProperty(h.doc, 'visibilityState', { value: 'visible', configurable: true });
  h.doc.dispatchEvent(new h.win.Event('visibilitychange'));
  assert.equal(h.pendingPolls(), 1);
  press(h, 'job:aaaaaaaaaaaa');
  assert.equal(h.pendingPolls(), 0, 'closing the row stops it');
  press(h, 'job:aaaaaaaaaaaa');
  await flush();
  assert.equal(h.pendingPolls(), 1);
  h.panel.close();
  assert.equal(h.pendingPolls(), 0, 'closing the pane stops it');
  assert.equal(h.doc.activeElement, h.doc.getElementById('opener'));
  await h.panel.open({ sessionId: 's1', taskId: 'job:aaaaaaaaaaaa' });
  await flush();
  h.state.currentSessionId = 's2';
  h.panel.renderRailContent({ previewContent: h.doc.getElementById('host') });
  assert.equal(h.pendingPolls(), 0, 'a chat switch stops it');
  assert.equal(h.$('[data-bgt-open-area]'), null, 'and closes the row');
  h.state.currentSessionId = 's1';
  h.panel.renderRailContent({ previewContent: h.doc.getElementById('host') });
  press(h, 'job:aaaaaaaaaaaa');
  await flush();
  const before = h.calls.read.length;
  h.panel.dispose();
  h.runPolls();
  await flush();
  assert.equal(h.calls.read.length, before, 'no read after dispose()');
  h.win.close();
});

test('live output: the empty and failed words; a stale or failed read keeps the tail; a late answer for another row does not strand the open one', async () => {
  const empty = harness({ reads: () => ({ ok: true, live: true, text: '' }) });
  await empty.panel.open({ sessionId: 's1', taskId: 'job:aaaaaaaaaaaa' });
  await flush();
  assert.equal(empty.$('[data-bgt-output]').textContent, 'No output yet.');
  press(empty, 'job:dddddddddddd');
  await flush();
  assert.equal(empty.$('[data-bgt-output]').textContent, 'No output.');
  empty.close();
  const failed = harness({ reads: () => ({ ok: false, reason: 'gone' }) });
  await failed.panel.open({ sessionId: 's1', taskId: 'job:dddddddddddd' });
  await flush();
  assert.equal(failed.$('[data-bgt-output]').textContent, "That job's output isn't available any more.");
  failed.close();

  const answers = [{ ok: true, live: true, text: 'tail' }, { ok: true, live: true, text: '', stale: true }, { ok: false }];
  const keep = harness({ reads: (jobId, n) => answers[n - 1] });
  await keep.panel.open({ sessionId: 's1', taskId: 'job:aaaaaaaaaaaa' });
  await flush();
  keep.runPolls();
  await flush();
  assert.equal(keep.$('[data-bgt-output]').textContent, 'tail', 'no usable live file this time: the tail stays');
  keep.runPolls();
  await flush();
  assert.equal(keep.$('[data-bgt-output]').textContent, 'tail', 'a failed read does not replace a tail already shown');
  keep.close();

  let release = null;
  const late = harness({ reads: (jobId, n) => (n === 1 ? new Promise((resolve) => { release = () => resolve({ ok: true, live: true, text: 'A' }); }) : { ok: true, live: true, text: `for ${jobId}` }) });
  await late.panel.open({ sessionId: 's1', taskId: 'job:aaaaaaaaaaaa' });
  press(late, 'job:bbbbbbbbbbbb');
  release();
  await flush();
  assert.deepEqual(late.calls.read, ['aaaaaaaaaaaa', 'bbbbbbbbbbbb'], 'the row opened meanwhile gets its own read');
  assert.equal(late.$('[data-bgt-output]').textContent, 'for bbbbbbbbbbbb');
  assert.equal(late.pendingPolls(), 1, 'and its polling');
  late.close();
});

test('C38: folding Finished closes an open finished row and keeps it; opening Finished reopens it and reads it again', async () => {
  const h = harness();
  await h.panel.open({ sessionId: 's1' });
  press(h, 'job:dddddddddddd');
  await flush();
  assert.ok(h.row('job:dddddddddddd').querySelector('[data-bgt-output]'));
  const reads = h.calls.read.length;
  h.$('[data-bgt-fold]').click();
  assert.equal(h.$('[data-bgt-output]'), null, 'the fold closes the row');
  h.$('[data-bgt-fold]').click();
  await flush();
  assert.ok(h.row('job:dddddddddddd').querySelector('[data-bgt-output]'), 'and opening it reopens the row');
  assert.equal(h.calls.read.length, reads + 1, 'with a new read of its output');

  // A row opened while Finished is folded wins: nothing is reopened over it.
  h.$('[data-bgt-fold]').click();
  press(h, 'job:aaaaaaaaaaaa');
  h.$('[data-bgt-fold]').click();
  await flush();
  assert.ok(h.row('job:aaaaaaaaaaaa').querySelector('[data-bgt-output]'));
  assert.equal(h.row('job:dddddddddddd').querySelector('[data-bgt-output]'), null);
  h.close();
});

test('C38: Close and a session switch forget the row the fold kept, and a task that left the list is not reopened', async () => {
  const h = harness();
  await h.panel.open({ sessionId: 's1' });
  press(h, 'job:dddddddddddd');
  await flush();
  h.$('[data-bgt-fold]').click();
  h.panel.close();
  await h.panel.open({ sessionId: 's1' });
  h.$('[data-bgt-fold]').click();
  await flush();
  assert.equal(h.$('[data-bgt-output]'), null, 'Close forgot it');

  press(h, 'job:dddddddddddd');
  await flush();
  h.$('[data-bgt-fold]').click();
  h.state.currentSessionId = 's2';
  await h.panel.open({ sessionId: 's2' });
  h.state.currentSessionId = 's1';
  await h.panel.open({ sessionId: 's1' });
  h.$('[data-bgt-fold]').click();
  await flush();
  assert.equal(h.$('[data-bgt-output]'), null, 'a session switch forgot it');

  press(h, 'job:dddddddddddd');
  await flush();
  h.$('[data-bgt-fold]').click();
  h.push(JOBS.filter((entry) => entry.jobId !== 'dddddddddddd'));
  h.$('[data-bgt-fold]').click();
  await flush();
  assert.equal(h.$('[data-bgt-output]'), null, 'a cleared task is not reopened');
  h.close();
});
