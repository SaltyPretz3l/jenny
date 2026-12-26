// new-test-file: a new surface (row 270), a long reply's timeline page in Runs.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { describeRun, listRuns } = require('../renderer/features/renderer-run-timeline-view');
const { buildRunLineMarkup } = require('../renderer/chat/renderer-turn-elapsed-clock');
const owner = require('../renderer/features/renderer-background-tasks-panel');
const escapeHtml = require('../shared/string-utils').escapeHtml;

const BASE = Date.parse('2026-12-16T14:00:00.000Z');
const iso = (seconds) => new Date(BASE + seconds * 1000).toISOString();
let made = 0;
const event = (kind, start, end, extra = {}) => {
  made += 1;
  return { kind, turn_id: 'turn-1', started_at: iso(start), completed_at: iso(end), primary_message_id: `m${made}`, payload: {}, ...extra };
};
const think = (start, end) => event('reasoning_phase', start, end);
const say = (at, text = `Words at ${at}`, extra = {}) => event('assistant_text_segment', at, at, { payload: { text }, ...extra });
function call(name, start, end, { wait = null, input = {}, id = `call-${made}`, state = 'approved', message = `tool-${id}` } = {}) {
  const extra = { tool_call_id: id, primary_message_id: message, payload: { tool_name: name, input } };
  return [event('tool_use', start, start, extra),
    ...(wait ? [event('approval_requested', wait[0], wait[0], extra), event('approval_resolved', wait[0], wait[1], { ...extra, payload: { tool_name: name, approval_state: state } })] : []),
    event('tool_result', end, end, extra)];
}
const ask = (content, turn) => event('user_prompt', -5, -5, { turn_id: turn, payload: { content } });

// The shapes of three real replies: times and tool names only, the words are made up.
const PLAN = [think(0, 54), ...call('delegate', 54, 646, { id: 'help' }), say(646), think(646, 819), say(820), think(820, 988), say(989), think(989, 1156),
  ...call('ask_user', 1156, 1208), think(1208, 1266), ...call('exit_plan_mode', 1266, 1866, { wait: [1266, 1866], state: 'timeout' })];
const REVIEW = [think(0, 16), ...call('delegate', 16, 316), think(316, 322), ...call('delegate', 322, 718), think(718, 871), ...call('run_command', 871, 890, { input: { command: 'npm run\n lint' } }), think(890, 900)];
const BUILD = [think(0, 80), ...call('check_background_job', 80, 136), think(136, 1330), think(1367, 2037), ...call('check_background_job', 2037, 2306), think(2306, 2525),
  ...[136, 243, 349, 529, 635, 853, 1036, 1151, 1268, 1369, 1471, 1592, 1721, 1845, 1947, 2306, 2419].map((at) => say(at))];

test('long stretches of Jenny are split where Jenny wrote, and the rows still add up', () => {
  const [plan, review, build] = [PLAN, REVIEW, BUILD].map((events) => describeRun(events));
  assert.deepEqual([plan, review, build].map((run) => run.rows.length), [8, 7, 21]);
  for (const run of [plan, review, build]) {
    assert.equal(run.rows.reduce((sum, row) => sum + row.end - row.start, 0), run.total);
    for (const row of run.rows) assert.ok(row.name && row.ids.length, 'every row has a name and somewhere to go');
  }
  assert.ok(Math.max(...build.rows.map((row) => row.end - row.start)) < build.total / 2);
  assert.equal(build.rows[3].name, 'Words at 243');
  // Three minutes or less stays whole, and so does a long stretch without words.
  assert.equal(describeRun([think(0, 180), say(90)]).rows.length, 1);
  assert.deepEqual(describeRun([think(0, 900)]).rows.map((row) => row.name), ['Jenny was thinking']);
});

test('names say who or what took the time', () => {
  const plan = describeRun(PLAN, [{ delegationKey: 'help', childKey: 'c1', label: 'verify **six** findings', status: 'failed', statusLabel: 'Failed' }]).rows;
  assert.deepEqual([plan[1].name, plan[1].sub], ['Helper: verify six findings', 'Failed']);
  assert.equal(plan[5].name, 'Asked you a question');
  assert.deepEqual([plan[7].name, plan[7].sub], ['Waited for you to approve the plan', 'No answer in 10m 0s, so the reply stopped']);
  const review = describeRun(REVIEW, [1, 2].map((n) => ({ toolCallId: REVIEW[1].tool_call_id, childKey: `c${n}`, label: 'look', status: 'completed', statusLabel: 'Completed' }))).rows;
  assert.deepEqual([review[1].name, review[1].sub, review[3].name], ['2 helpers: look', '', 'Helper']);
  assert.deepEqual([review[5].name, review[5].sub], ['Ran a command', 'npm run lint']);
  assert.deepEqual([describeRun(BUILD).rows[1].name, describeRun(BUILD).rows[11].name], ['Waited for a background command', 'Nothing recorded']);
  const approval = describeRun([think(0, 10), ...call('run_command', 10, 100, { wait: [10, 70] }), ...call('read_file', 101, 102), ...call('read_file', 103, 104), ...call('grep_search', 105, 106)]).rows;
  assert.equal(approval[1].name, 'Waited for your approval');
  assert.deepEqual([approval[3].name, approval[3].sub], ['Jenny worked', '1 search, 2 files read']);
  const long = describeRun([say(0, `## See [the notes](https://x.test) ${'a'.repeat(200)}`), think(0, 70)]).rows[0].name;
  assert.match(long, /^See the notes a+…$/);
  assert.ok(Array.from(long).length <= 91);
});

function harness({ events, helpers = null, flag = true, messages = [], openHelper = null } = {}) {
  const dom = new JSDOM('<body><button id="opener">line</button><div id="panel"><div id="title"></div><div id="host"></div></div><div id="chat"></div></body>', { pretendToBeVisual: true });
  const win = dom.window;
  const $ = (selector) => win.document.querySelector(selector);
  const $$ = (selector) => [...win.document.querySelectorAll(selector)];
  const state = { currentSessionId: 's1', features: { featureFlags: { run_timeline: flag } }, ui: { artifactReview: {} }, turnEventsBySession: new Map([['s1', { turnEvents: events }]]) };
  const scrolled = [], opened = [];
  $('#chat').innerHTML = `<article class="chat-entry" data-message-id="entry">${messages.map((id) => `<div class="chat-row" data-source-message-id="${id}"></div>`).join('')}</article>`;
  let panel = null;
  win.jennyShell = {};
  panel = owner.createBackgroundTasksPanel({
    state, windowRef: win, dom: { artifactReviewPanel: $('#panel') },
    openArtifactRail: (mode) => Object.assign(state.ui.artifactReview, { mode, enabled: true }),
    renderArtifactReviewPanel: () => { panel.renderRailContent({ previewContent: $('#host') }); $('#title').innerHTML = panel.titleHtml(); },
    toggleArtifactReview: () => { state.ui.artifactReview.enabled = false; },
    getMessages: () => helpers || [],
    openHelper: openHelper || ((target) => { opened.push(target); return true; }),
    getChatTarget: () => ({ chatTimeline: $('#chat'), scrollMessageIntoView: (id) => { scrolled.push(id); return messages.includes(id); } }),
  });
  panel.bind();
  const click = (node) => node.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  return { win, $, $$, state, panel, scrolled, opened, click, active: () => win.document.activeElement, close: () => { panel.dispose(); win.close(); } };
}
const inTurn = (turn, events) => events.map((entry) => ({ ...entry, turn_id: turn }));

test('Runs lists replies of a minute or more under All, newest first, five at a time', async () => {
  const minute = (n, seconds) => [ask(`\n<b>Task ${n}</b>\nmore`, `t${n}`), ...inTurn(`t${n}`, [think(0, seconds)])];
  const h = harness({ events: [...minute(0, 59), ...[1, 2, 3, 4, 5, 6].flatMap((n) => minute(n, 59 + n))] });
  await h.panel.open({ sessionId: 's1' });
  const names = () => h.$$('.background-tasks-list .session-rail-ellip').map((node) => node.textContent);
  assert.equal(h.$('#title').textContent, 'Runs');
  assert.equal(h.$('.session-rail-divider-text').textContent, 'Replies');
  assert.equal(h.$('.background-tasks-list b'), null, 'the message is text');
  assert.deepEqual(names(), [6, 5, 4, 3, 2].map((n) => `<b>Task ${n}</b>`.replace(/>/g, '')), 'marks are dropped, 59 seconds is not listed');
  assert.equal(h.$('.session-rail-meta').textContent, '1m 5s');
  assert.deepEqual([h.panel.runningCount(), h.panel.finishedCount()], [0, 0], 'a reply is not a run');
  h.click(h.$('[data-bgt-more-replies]'));
  assert.equal(names().length, 6);
  assert.equal(h.active().getAttribute('data-bgt-open'), 'reply:t1');
  h.click(h.$('[data-value="commands"]'));
  assert.equal(h.$('[data-bgt-open^="reply:"]'), null);
  h.close();

  const line = harness({ events: [1, 2, 3, 4, 5, 6].flatMap((n) => minute(n, 59 + n)) });
  await line.panel.open({ sessionId: 's1', filter: 'commands' });
  await line.panel.open({ sessionId: 's1', taskId: 'reply:t1' }); // the line under the oldest reply
  line.click(line.$('[data-bgt-back]'));
  assert.equal(line.active().getAttribute('data-bgt-open'), 'reply:t1', 'Back finds its row past the first five');
  line.close();

  const short = harness({ events: minute(0, 59) });
  await short.panel.open({ sessionId: 's1' });
  assert.match(short.$('.background-tasks-empty').textContent, /replies that take over a minute/);
  short.close();
  const off = harness({ events: minute(1, 90), flag: false });
  await off.panel.open({ sessionId: 's1' });
  assert.equal(off.$('#title').textContent, 'Background tasks');
  assert.match(off.$('.background-tasks-empty').textContent, /^Nothing has run in this chat yet/);
  assert.equal(await off.panel.open({ sessionId: 's1', taskId: 'reply:t1' }) && off.$('.run-timeline'), null);
  off.close();
});

test('the line opens the page; the strip mirrors the rows; Back and Escape return to the reply', async () => {
  const h = harness({ events: [ask('Plan <i>it</i>', 'turn-1'), ...PLAN, ...call('run_command', 1870, 1920, { input: { command: '<img src=x>' } })] });
  await h.panel.open({ sessionId: 's1', taskId: 'reply:turn-1' });
  const rows = h.$$('[data-bgt-step]'), segments = h.$$('[data-bgt-seg]');
  assert.equal(rows.length, segments.length);
  assert.ok(h.$('.run-timeline-strip').getAttribute('aria-hidden') === 'true' && !segments.some((node) => node.matches('button, [tabindex]')), 'the strip is for the pointer only');
  assert.equal(h.$('.run-timeline img'), null);
  assert.equal(h.$('#title i'), null);
  assert.ok(h.active().hasAttribute('data-bgt-back'));
  assert.match(h.$('.run-timeline-key').textContent, /Helpers 9m 52s.*Waiting for you 10m 52s/);
  rows[1].focus();
  assert.deepEqual(segments.map((node) => node.hasAttribute('data-lit')).indexOf(true), 1, 'a focused row lights its part');
  h.panel.refresh();
  assert.equal(h.active(), rows[1], 'an update that changes nothing leaves the page alone');
  h.click(h.$('[data-bgt-back]'));
  assert.equal(h.active().getAttribute('data-bgt-open'), 'reply:turn-1');
  h.click(h.active());
  h.$$('[data-bgt-step]')[0].dispatchEvent(new h.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(h.active().getAttribute('data-bgt-open'), 'reply:turn-1');
  h.click(h.active());
  h.state.turnEventsBySession.delete('s1'); // an edit dropped the times
  h.panel.refresh();
  assert.equal(h.$('.run-timeline'), null, 'back on the list');
  h.close();
});

test('a row moves the chat to its first message that shows, a folded step to its group; a missing one says so', async () => {
  const events = [say(0, 'First words', { primary_message_id: 'gone' }), event('reasoning_phase', 0, 60, { primary_message_id: 'words' }), ...call('run_command', 60, 120, { message: 'folded' }), ...call('ask_user', 120, 200, { message: 'lost' })];
  const h = harness({ events, messages: ['words', 'folded'] });
  const [words, folded] = h.$$('.chat-row');
  folded.style.display = 'none';
  folded.setAttribute('data-run-id', 'g1');
  words.insertAdjacentHTML('afterend', '<div class="chat-row" data-row-kind="tool_run" data-run-id="g1"></div>');
  await h.panel.open({ sessionId: 's1', taskId: 'reply:turn-1' });
  const marked = () => h.$$('.chat-citation-target-highlight');
  const rows = h.$$('[data-bgt-step]');
  h.click(rows[0]);
  assert.deepEqual(marked(), [words]);
  assert.equal(h.active(), rows[0], 'focus stays on the row');
  assert.equal(rows[0].getAttribute('aria-current'), 'true');
  h.click(h.$$('[data-bgt-seg]')[1]);
  assert.deepEqual(marked().map((node) => node.getAttribute('data-row-kind')), ['tool_run'], 'one mark at a time');
  assert.equal(h.active(), rows[1], 'a segment does what its row does');
  h.click(rows[2]);
  assert.equal(h.$('[data-bgt-run-note]').textContent, 'That part of the chat is no longer here.');
  assert.equal(rows[2].getAttribute('aria-current'), 'true');
  h.click(rows[0]);
  assert.equal(h.$('[data-bgt-run-note]').textContent, '');
  // The default view folds finished steps under the reply's steps heading, and a lone step has no group.
  folded.removeAttribute('data-run-id');
  words.insertAdjacentHTML('beforebegin', '<div class="chat-row" data-row-kind="work_ledger"></div>');
  h.click(rows[1]);
  assert.deepEqual(marked().map((node) => node.getAttribute('data-row-kind')), ['work_ledger']);
  h.close();
});

test('a helper row opens the helper and its Back returns to that row', async (t) => {
  const view = require('../renderer/chat/renderer-subagent-monitor-view');
  t.mock.method(view, 'helperRuns', () => [{ id: 'h1', delegationKey: 'help', childKey: 'c1', label: 'check', status: 'completed' }]);
  const h = harness({ events: PLAN });
  await h.panel.open({ sessionId: 's1', taskId: 'reply:turn-1' });
  h.click(h.$$('[data-bgt-step]')[1]);
  assert.deepEqual(h.opened.map(({ sessionId, key, childKey, origin }) => [sessionId, key, childKey, origin]), [['s1', 'help', 'c1', 'runs']]);
  assert.deepEqual(h.scrolled, []);
  h.state.ui.artifactReview.mode = 'subagents'; // the helper's page took the panel over
  await h.panel.open({ sessionId: 's1', focusTaskId: 'h1' });
  assert.equal(h.active().getAttribute('data-bgt-step'), '1');
  h.close();
  const gone = harness({ events: PLAN, openHelper: () => false });
  await gone.panel.open({ sessionId: 's1', taskId: 'reply:turn-1' });
  gone.click(gone.$$('[data-bgt-step]')[1]);
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(gone.$('[data-bgt-run-note]').textContent, 'Details unavailable.');
  gone.close();
});

test('over forty stretches, the shortest wait behind one button', async (t) => {
  const events = Array.from({ length: 25 }, (_, n) => [think(n * 100, n * 100 + 40 + n), ...call('ask_user', n * 100 + 40 + n, n * 100 + 100)]).flat();
  const h = harness({ events });
  await h.panel.open({ sessionId: 's1', taskId: 'reply:turn-1' });
  const total = h.$$('[data-bgt-seg]').length;
  assert.ok(total > 40);
  assert.equal(h.$$('[data-bgt-step]').length, 40);
  h.click(h.$('[data-bgt-shorter]'));
  assert.equal(h.$$('[data-bgt-step]').length, total);
  h.close();

  const view = require('../renderer/chat/renderer-subagent-monitor-view');
  t.mock.method(view, 'helperRuns', () => [{ id: 'h1', delegationKey: 'help', childKey: 'c1', label: 'check', status: 'completed' }]);
  const back = harness({ events: [...events, ...call('delegate', 2500, 2506, { id: 'help' })] });
  await back.panel.open({ sessionId: 's1', taskId: 'reply:turn-1' });
  const helper = back.$$('[data-bgt-seg]').length - 1;
  assert.equal(back.$(`[data-bgt-step="${helper}"]`), null, 'too short to be drawn');
  back.click(back.$(`[data-bgt-seg="${helper}"]`));
  await back.panel.open({ sessionId: 's1', focusTaskId: 'h1' });
  assert.equal(back.active().getAttribute('data-bgt-step'), String(helper));
  back.close();
});

test('the line is a button only where Runs can open', (t) => {
  const state = { turnEventsBySession: new Map([['s1', { turnEvents: PLAN }]]) };
  assert.match(buildRunLineMarkup(state, 's1', 'turn-1', escapeHtml), /^<p /);
  globalThis.rendererBackgroundTasksPanel = { open() {} };
  globalThis.inventoryActionButton = require('../renderer/inventory/action-button');
  t.after(() => { delete globalThis.rendererBackgroundTasksPanel; delete globalThis.inventoryActionButton; });
  const button = new JSDOM(buildRunLineMarkup(state, 's1', 'turn-1', escapeHtml)).window.document.querySelector('button.run-timeline-worked');
  assert.deepEqual([button.dataset.runTimeline, button.textContent.trim()], ['turn-1', 'Worked for 20m 14s · waited 10m 52s for you']);
  assert.equal(listRuns(state, 's1')[0].name, 'Reply', 'a reply without its question still has a name');
});

test('a stretch under a second gets no row', () => {
  const run = describeRun([think(0, 0.2), ...call('run_command', 0.2, 600.2, { wait: [0.2, 600.2] })]);
  assert.deepEqual(run.rows.map((row) => row.kind), ['you']);
});
