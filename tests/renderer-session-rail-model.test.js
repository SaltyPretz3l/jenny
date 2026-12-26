'use strict';

/* Row 59 checkpoint 2, slice S3, row 195 and row 206 wave 3: the session rail's pure model (words, data states,
   disclosure defaults, the flat column's sections in order). No DOM. */

const test = require('node:test');
const assert = require('node:assert/strict');
const model = require('../renderer/chat/renderer-session-rail-model.js');
const render = require('../renderer/chat/renderer-session-rail-render.js');

const SID = 'sess_one';
const jtPlain = (k, d, p) => (p ? d.replace(/\{(\w+)\}/g, (m, n) => p[n]) : d);

function wrapper(data, state = 'available', extra = {}) {
  return { state, sampled_at: state === 'checking' ? null : '2026-10-15T10:00:00.000Z', reason: null, data, ...extra };
}

const COMPLETE = { counts: { active: 0, waiting: 0, failed: 0, completed: 0 }, coverage: 'complete', unsupported_sources: [], items: [] };

function summary(overrides = {}) {
  return {
    session_id: SID,
    session_incarnation: 'inc_1',
    revision: 3,
    environment: wrapper({
      project_id: 'p1', project_name: 'jenny', workspace_id: 'w1', display_path: 'D:\\Work\\jenny',
      branch: 'main', worktree_id: null, execution_environment: 'local', run_mode: 'auto',
    }),
    context: wrapper({ turn_id: null, used_tokens: 20480, capacity_tokens: 32000, available_tokens: 11520, measurement: 'actual', scope: 'request' }),
    outputs: wrapper({ items: [{ artifact_id: 'art_1', display_name: 'context_probe.py', kind: 'code', availability: 'available' }], total_count: 1, next_cursor: null }),
    changes: wrapper({ workspace_id: 'w1', scope: 'working_tree', file_count: 6, additions: 412, deletions: 37, ref: 'main', head: 'abc1234' }),
    background_tasks: wrapper({ scope: 'session_and_direct_children', ...COMPLETE }),
    ...overrides,
  };
}

const withTasks = (data, state = 'available') => summary({ background_tasks: wrapper({ scope: 'session_and_direct_children', ...COMPLETE, ...data }, state) });
const build = (extra = {}) => model.buildRailViewModel({ summary: summary(), sessionId: SID, workspaceView: null, ...extra });
const byKey = (vm, key) => vm.sections.find((section) => section.key === key);
const keysOf = (vm) => vm.sections.map((section) => section.key);

const ROWS = [
  { id: 'job:aaaaaaaaaaaa', kind: 'server', label: 'npm run dev', detail: 'localhost:5173', startedAt: 1000, canStop: true },
  { id: 'job:bbbbbbbbbbbb', kind: 'command', label: 'npm test', detail: '', startedAt: 2000, canStop: true },
];

test('Session (row 206 C18): Environment, Context, Outputs, Changes, Background tasks, then the checklist', () => {
  const vm = build({ getRunningRows: () => ROWS, getChecklist: () => [{ text: 'a', state: 'now' }] });
  assert.deepEqual(keysOf(vm), ['this_chat', 'context', 'outputs', 'changes', 'running_now', 'checklist']);
  assert.equal(vm.sections[0].title, 'Environment');
});

test('Background tasks: rows from getRunningRows, the head counts the running rows with the active dot; no All runs row', () => {
  const vm = build({ getRunningRows: () => ROWS });
  assert.deepEqual(keysOf(vm), ['this_chat', 'context', 'outputs', 'changes', 'running_now']);
  const running = byKey(vm, 'running_now');
  assert.equal(running.title, 'Background tasks');
  assert.equal(running.valueText, '2');
  assert.deepEqual(running.dot, { tone: 'active', pulse: true });
  assert.equal(running.open, true);
  assert.equal(running.rows.some((row) => row.allRuns || /All runs/.test(row.text)), false, 'the All runs row is gone');
});

test('Background tasks: absent when nothing runs and nothing finished; "{count} finished" alone keeps it, with no dot', () => {
  const standing = ['this_chat', 'context', 'outputs', 'changes'];
  assert.deepEqual(keysOf(build()), standing);
  assert.deepEqual(keysOf(build({ getRunningRows: () => [] })), standing);
  assert.deepEqual(keysOf(build({ getRunningRows: () => { throw new Error('boom'); } })), standing, 'a reader that throws is no rows');
  assert.deepEqual(keysOf(build({ summary: withTasks({ items: [{ source_kind: 'background_job', operation_id: 'job:a', job_id: 'aaaaaaaaaaaa', command: 'npm test', state: 'completed' }] }) })), standing);
  for (const count of [null, 0, undefined, -1]) assert.deepEqual(keysOf(build({ getRunningRows: () => [], getFinishedCount: () => count })), standing, `no row for ${count}`);
  const finished = byKey(build({ getRunningRows: () => [], getFinishedCount: () => 2 }), 'running_now');
  assert.deepEqual([finished.valueText, finished.dot, finished.runningCount], ['0', null, 0]);
  assert.deepEqual(finished.rows.map((row) => [row.text, row.allRuns, row.chevron, row.surface]), [['2 finished', true, true, 'background_tasks']]);
  assert.equal(byKey(build({ getRunningRows: () => ROWS, getFinishedCount: () => 3 }), 'running_now').rows.at(-1).text, '3 finished', 'last, under the running rows');
});

test('Background tasks: a server shows its address and Up, a command its name, a helper its label; each led by its type icon', () => {
  const rows = byKey(build({ getRunningRows: () => [...ROWS, { id: 'chat:h1', kind: 'helper', label: 'Helper: summarise', startedAt: 3000, canStop: false }] }), 'running_now').rows;
  const [server, command, helper] = rows;
  assert.deepEqual([server.kind, server.icon, server.text, server.addr, server.metaPrefix, server.startedAtMs, server.runId, server.canStop], ['server', 'server', 'localhost:5173', true, 'Up', 1000, 'job:aaaaaaaaaaaa', true]);
  assert.equal(server.title, 'npm run dev on localhost:5173');
  assert.deepEqual([command.kind, command.icon, command.text, command.jobId, command.startedAtMs, command.dot], ['job', 'command', 'npm test', 'bbbbbbbbbbbb', 2000, undefined]);
  assert.deepEqual([helper.kind, helper.icon, helper.text, helper.meta, helper.runId, helper.surface, helper.runStop], ['task', 'helper', 'Helper: summarise', '', 'chat:h1', 'background_tasks', undefined]);
  assert.equal(rows.length, 3, 'three runs, no All runs link');
});

test('Background tasks: a Stop that does not apply is disabled with the reason, and the same id is listed once', () => {
  const rows = byKey(build({ getRunningRows: () => [{ id: 'job:x', kind: 'command', label: 'a', canStop: false }, { id: 'job:x', kind: 'command', label: 'dup', canStop: true }, { id: 'task:t', kind: 'test', label: 'Workspace tests', canStop: true }] }), 'running_now').rows;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].canStop, false);
  assert.equal(rows[0].stopTitle, 'This run cannot be stopped from here.');
  const html = render.bodyHtml({ rows });
  assert.match(html, /session-rail-job-stop[^>]*disabled|disabled[^>]*session-rail-job-stop/);
  assert.match(html, /data-rail-run="job:x"/);
  assert.equal((html.match(/session-rail-job-stop/g) || []).length, 1, 'the test run draws no Stop');
});

test('Background tasks without getRunningRows: the summary\u2019s serving jobs, commands, tests and linked chats, in the same shape', () => {
  const summaryWith = withTasks({
    counts: { active: 4, waiting: 0, failed: 0, completed: 1 },
    items: [
      { source_kind: 'background_job', operation_id: 'job:bbbbbbbbbbbb', job_id: 'bbbbbbbbbbbb', command: 'npm test', state: 'running', started_at_ms: 2000 },
      { source_kind: 'background_job', operation_id: 'job:aaaaaaaaaaaa', job_id: 'aaaaaaaaaaaa', command: 'npm run dev', state: 'running', started_at_ms: 1000, serving_url: 'http://localhost:5173', serving_port: 5173, serving_since_ms: 1500 },
      { source_kind: 'workspace_test', operation_id: 'op_1', state: 'running' },
      { source_kind: 'linked_chat_turn', operation_id: 'w1', session_id: 'sess_child', state: 'running', title: 'Fix the flaky test' },
      { source_kind: 'background_job', operation_id: 'job:cccccccccccc', job_id: 'cccccccccccc', command: 'done', state: 'completed' },
    ],
  });
  const running = byKey(build({ summary: summaryWith }), 'running_now');
  assert.equal(running.valueText, '4');
  assert.deepEqual(running.rows.map((row) => [row.kind, row.runId, row.text]), [
    ['server', 'job:aaaaaaaaaaaa', 'localhost:5173'], ['job', 'job:bbbbbbbbbbbb', 'npm test'],
    ['task', 'task:op_1', 'Workspace tests'], ['task', 'chat:sess_child', 'Fix the flaky test'],
  ]);
  assert.equal(running.rows[3].sessionRef, 'sess_child');
});

test('Background tasks without getRunningRows: the Live tab program is one running row named by its title', () => {
  const live = { source_kind: 'live_run', operation_id: 'live:p1', session_id: SID, project_id: 'p1', state: 'running', run_state: 'running', title: 'game.exe' };
  const closed = { ...live, operation_id: 'live:p2', project_id: 'p2', state: 'completed', run_state: 'closed' };
  const unnamed = { ...live, operation_id: 'live:p3', project_id: 'p3', title: '' };
  const running = byKey(build({ summary: withTasks({ counts: { active: 2, waiting: 0, failed: 0, completed: 1 }, items: [live, closed, unnamed] }) }), 'running_now');
  assert.deepEqual(running.rows.slice(0, 2).map((row) => [row.kind, row.runId, row.text, row.meta]), [
    ['task', 'live:p1', 'game.exe', 'Running'], ['task', 'live:p3', 'Live tab program', 'Running'],
  ]);
  assert.equal(running.rows.length, 2, 'the finished run is not a running row');
});

test('Background tasks without getRunningRows: a live run says its state in words (kind live), the plain running state still reads Running', () => {
  const live = { source_kind: 'live_run', operation_id: 'live:p1', session_id: SID, project_id: 'p1', state: 'running', title: 'game.exe' };
  const items = [['p1', 'building'], ['p2', 'starting'], ['p3', 'stopping'], ['p4', 'minimized'], ['p5', 'running']].map(([project, runState]) => ({ ...live, operation_id: `live:${project}`, project_id: project, run_state: runState }));
  const running = byKey(build({ summary: withTasks({ counts: { active: 5, waiting: 0, failed: 0, completed: 0 }, items }) }), 'running_now');
  assert.deepEqual(running.rows.slice(0, 5).map((row) => row.meta), ['Building', 'Starting', 'Stopping', 'Minimized', 'Running']);
  assert.equal(model.liveStateWord('ended_early', 3, 'finished', jtPlain), 'Ended early · exit 3');
  assert.equal(model.liveStateWord('', null, 'running', jtPlain), 'Running', 'no run state: the task phase word');
});

test('Background tasks from the Runs list: the Live tab program shows its state words, not a bare Running', () => {
  const rows = [{ id: 'live:p1', kind: 'live', label: 'game.exe', detail: 'Building', startedAt: 1, canStop: false }];
  const running = byKey(build({ getRunningRows: () => rows }), 'running_now');
  assert.deepEqual([running.rows[0].kind, running.rows[0].text, running.rows[0].meta, running.rows[0].title], ['task', 'game.exe', 'Building', 'game.exe (Building)']);
  assert.equal(running.rows[0].resourceRef, 'live:p1', 'correctness review 6: the row names its own run, so it opens the Live tab, not the list');
});

test('Background tasks: the chat\u2019s open browser page is one more row that closes itself', () => {
  const vm = build({ browser: { open: true, url: 'https://example.com/docs', title: 'Example docs' } });
  const running = byKey(vm, 'running_now');
  assert.equal(running.valueText, '1');
  const [page] = running.rows;
  assert.deepEqual([page.kind, page.serverKind, page.text, page.meta, page.surface, page.stopLabel], ['server', 'browser', 'Example docs', 'Browser', 'browser', 'Close']);
  assert.equal(keysOf(build({ browser: { open: true, url: '', title: 'x' } })).includes('running_now'), false);
});

test('rail markup: server and command rows carry the run, a stop control and a ticking clock; a page title is escaped', () => {
  const rows = byKey(build({ getRunningRows: () => ROWS, browser: { open: true, url: 'https://example.com/"><b>', title: '<img src=x onerror=alert(1)>' } }), 'running_now').rows;
  const html = render.bodyHtml({ rows });
  assert.equal(html.includes('<img'), false);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /data-rail-server-stop="browser"/);
  assert.match(html, /data-rail-server-stop="job:aaaaaaaaaaaa"/);
  assert.match(html, /data-rail-job-stop="bbbbbbbbbbbb"/);
  assert.match(html, /Up \u00b7 <span data-rail-started-at="1000">/);
  assert.match(html, /data-rail-run="job:aaaaaaaaaaaa"/);
  assert.equal((html.match(/session-rail-ellip--addr/g) || []).length, 1, 'only the server address is mono');
  assert.equal(html.includes('session-rail-dot-pulse'), false, 'a type icon, not the running dot, leads a row');
});

test('Jenny\u2019s checklist: from getChecklist, the fraction head, the meter, and streaming-aware step states; absent without steps', () => {
  const steps = [{ text: 'Load the ledger', state: 'done' }, { text: 'Compare to plan', state: 'now' }, { text: 'Chart FX', state: 'todo' }, { text: '', state: 'todo' }];
  const vm = build({ getChecklist: () => steps, hub: { streaming: true } });
  assert.deepEqual(keysOf(vm), ['this_chat', 'context', 'outputs', 'changes', 'checklist']);
  const list = byKey(vm, 'checklist');
  assert.equal(list.title, "Jenny's checklist");
  assert.equal(list.valueText, '1/3');
  assert.equal(list.valueAria, '1 of 3 done');
  // The visible fraction is aria-hidden; the sr-only sentence is the one assistive tech reads (no double announcement).
  const headHtml = render.valueHtml(list);
  assert.match(headHtml, /class="[^"]*session-checklist-count[^"]*" aria-hidden="true"/);
  assert.match(headHtml, /<span class="sr-only">1 of 3 done<\/span>/);
  assert.deepEqual(list.checklistMeter, { pct: 33, allDone: false });
  assert.equal(list.streaming, true);
  assert.equal(list.open, true);
  assert.deepEqual(list.rows.map((row) => [row.kind, row.text, row.state, row.stateLabel]), [
    ['checklist_step', 'Load the ledger', 'done', 'Completed'],
    ['checklist_step', 'Compare to plan', 'now', 'In progress'],
    ['checklist_step', 'Chart FX', 'todo', 'Not started'],
  ]);
  assert.equal(list.rows.some((row) => row.meta || row.dot), false, 'no Done/Now meta column, no running dot');
  // F1: an in-progress step of an idle chat reads paused, never a pulsing "Now".
  const idle = byKey(build({ getChecklist: () => steps }), 'checklist');
  assert.deepEqual(idle.rows.map((row) => row.state), ['done', 'paused', 'todo']);
  assert.equal(idle.streaming, false);
  assert.equal(idle.rows[1].stateLabel, 'Paused');
  // All done: the meter reports 100% and the all-done flag.
  const doneVm = build({ getChecklist: () => [{ text: 'a', state: 'done' }, { text: 'b', state: 'done' }] });
  assert.deepEqual(byKey(doneVm, 'checklist').checklistMeter, { pct: 100, allDone: true });
  assert.equal(byKey(doneVm, 'checklist').valueText, '2/2');
  assert.equal(keysOf(build({ getChecklist: () => [] })).includes('checklist'), false);
  assert.equal(keysOf(build()).includes('checklist'), false, 'no reader, no section');
});

test('no summary: Environment and Context are checking, in words, never a number; the injected sections need no summary', () => {
  const vm = model.buildRailViewModel({ summary: null, sessionId: SID, status: 'checking' });
  assert.deepEqual(keysOf(vm), ['this_chat', 'context']);
  for (const section of vm.sections) {
    assert.equal(section.state, 'checking');
    assert.equal(section.valueText, 'Checking\u2026');
    assert.deepEqual(section.rows, []);
    assert.doesNotMatch(section.valueText, /\d/);
  }
  assert.deepEqual(keysOf(model.buildRailViewModel({ summary: null, sessionId: SID, getRunningRows: () => ROWS })), ['this_chat', 'context', 'running_now']);
});

test('a failed fetch reads unavailable; another session\u2019s summary is never shown', () => {
  const failed = model.buildRailViewModel({ summary: null, sessionId: SID, status: 'unavailable' });
  assert.ok(failed.sections.every((section) => section.valueText === 'Unavailable' && section.state === 'unavailable'));
  const other = model.buildRailViewModel({ summary: summary({ session_id: 'sess_two' }), sessionId: SID, status: 'checking' });
  assert.ok(other.sections.every((section) => section.state === 'checking'), 'a switch clears to checking');
  assert.equal(JSON.stringify(other).includes('jenny'), false, 'none of the other session\u2019s values leak');
  assert.equal(model.buildRailViewModel({ summary: summary(), sessionId: '', status: 'checking' }).sections[0].state, 'checking', 'no session, no facts');
});

const envRow = (vm, key) => byKey(vm, 'this_chat').rows.find((row) => row.key === key);

test('Environment (C19): the project with its host word and gear, folder, branch, Instructions, Memory, Run mode; open by default', () => {
  const env = byKey(build({ hub: { seams: { settings: true } } }), 'this_chat');
  assert.deepEqual([env.title, env.valueText, env.open, env.badge], ['Environment', '', true, undefined], 'open: no head value, and no badge');
  assert.deepEqual(env.rows.map((row) => [row.kind, row.key]), [['project', 'project'], ['folder', 'path'], ['branch', 'branch'], ['link', 'context'], ['runmode', 'runmode']]);
  const [project, folder] = env.rows;
  assert.deepEqual([project.text, project.host, project.gearLabel, project.gearOff], ['jenny', 'Local', 'Project settings', '']);
  assert.match(project.hostTitle, /this computer/);
  assert.equal(project.ariaLabel, 'Project: jenny', 'the word Project is only in its accessible name');
  assert.deepEqual([folder.name, folder.text, folder.copyPath], ['jenny', 'D:\\Work\\jenny', 'D:\\Work\\jenny']);
  assert.equal(envRow(build(), 'project').gearOff, 'Settings is not available here.', 'no openSettings port: the gear is off with its reason');
  assert.equal(envRow(build(), 'runmode').value, 'auto', 'the summary\u2019s run mode is the segmented value');
  const bare = model.buildSection('this_chat', wrapper({ project_name: null, display_path: null, branch: null, worktree_id: 'wt_1', execution_environment: 'sandbox', run_mode: 'plan' }), jtPlain);
  assert.deepEqual([bare.rows[0].text, bare.rows[0].host], ['No project', 'Sandbox'], 'no binding is words, not a blank');
  assert.deepEqual(bare.rows.map((row) => row.key), ['project', 'context', 'runmode']);
  assert.equal(model.buildSection('this_chat', wrapper({ project_name: 'p', branch: 'feat', worktree_id: 'wt_1', execution_environment: 'hosted' }), jtPlain).rows.find((row) => row.key === 'branch').meta, 'worktree');
  assert.equal(model.buildSection('this_chat', wrapper({ project_name: 'p', execution_environment: null }), jtPlain).rows[0].host, '', 'no execution word, no host word');
  const armed = envRow(build({ fullAuto: true }), 'runmode');
  assert.deepEqual([armed.fullAuto, armed.pillText, armed.value], [true, 'Full auto', ''], 'an armed full auto is the pill, no segment pressed');
  assert.equal(envRow(build({ hub: { runMode: 'plan' } }), 'runmode').value, 'plan', 'the live run mode wins over the summary\u2019s');
  const modes = (runMode) => envRow(build({ hub: { runMode } }), 'runmode').options.map((option) => option.label);
  assert.deepEqual(modes('propose'), ['Ask', 'Auto', 'Plan', 'Propose'], 'Propose only while the chat is in it');
  assert.deepEqual(modes('ask'), ['Ask', 'Auto', 'Plan']);
});

test('Environment: one Instructions and memory row (row 211 D5): both counts, Off for a chat with memory off, one side alone, links by seam', () => {
  const row = (extra) => envRow(build(extra), 'context');
  const hub = (counts, memory, seams) => ({ hub: { counts, memory, seams: seams || {} } });
  assert.equal(row({}).text, 'Instructions and memory');
  assert.deepEqual([row(hub({ instructions: 3, memory: 5 }, true)).meta, row(hub({ instructions: 3, memory: 5 }, true)).title], ['3 · 5', 'Instruction sources: 3 · Memories: 5']);
  assert.deepEqual([row(hub({ instructions: 3, memory: 5 }, false)).meta, row(hub({ instructions: 3, memory: 5 }, false)).title], ['3 · Off', 'Instruction sources: 3 · Memory is off for this chat']);
  assert.deepEqual([row(hub({ instructions: 3 }, null)).meta, row(hub({ memory: 0 }, true)).meta, row(hub({}, true)).meta, row({}).meta], ['3', '0', '', ''], 'a side that is not known is left out');
  const linked = row(hub({}, true, { settings: true, dialogs: true }));
  assert.deepEqual([linked.openSettings, linked.openDialog], ['context', 'instructions'], 'the dialog opens on Instructions; Settings is the fallback');
  assert.deepEqual([row({}).openSettings, row({}).openDialog], [undefined, undefined], 'no seam: a plain row');
});

test('Environment: folded, the head reads "{project} · {branch} · {run mode}" (the parts that exist); open, nothing', () => {
  const folded = build({ workspaceView: { disclosures: { environment: false } } });
  assert.equal(byKey(folded, 'this_chat').valueText, 'jenny · main · Auto');
  assert.equal(byKey(build({ overrides: { this_chat: false }, fullAuto: true }), 'this_chat').valueText, 'jenny · main · Full auto');
  const bare = build({ summary: summary({ environment: wrapper({ project_name: null, branch: null, execution_environment: 'local', run_mode: 'plan' }) }), overrides: { this_chat: false } });
  assert.equal(byKey(bare, 'this_chat').valueText, 'Plan');
  assert.equal(byKey(build(), 'this_chat').valueText, '', 'open: no value');
});

test('Environment: the controls carry their reasons; a seam that is missing or a hosted chat disables, never hides', () => {
  const rows = (hub, env = {}) => model.buildSection('this_chat', wrapper({ project_name: 'p', execution_environment: 'local', ...env }), jtPlain, { hub }).rows;
  const ready = { seams: { move: true, runMode: true, compact: true } };
  const pair = (list) => [list[0], list.at(-1)]; // the project row and Run mode, the last row
  assert.deepEqual(pair(rows(ready)).map((row) => row.disabled), [false, false]);
  const missing = rows({ seams: {} });
  assert.deepEqual(pair(missing).map((row) => [row.disabled, row.reason]), [[true, 'Moving chats is not available here.'], [true, 'Changing the run mode is not available here.']]);
  assert.equal(rows({ ...ready, streaming: true })[0].reason, 'Wait for this chat to finish first.');
  assert.equal(rows({ ...ready, streaming: true }).at(-1).disabled, false, 'a streaming turn does not lock the run mode');
  const hosted = rows(ready, { execution_environment: 'hosted' });
  assert.deepEqual(pair(hosted).map((row) => [row.disabled, row.reason]), [[true, 'Not available on a hosted chat.'], [true, 'Not available on a hosted chat.']]);
});

test('Environment says nothing about coverage for any input: no "Some sources" note, however partial the summary', () => {
  const notes = (vm) => byKey(vm, 'this_chat').rows.filter((row) => row.kind === 'note');
  for (const data of [{}, { coverage: 'partial', unsupported_sources: ['linked_chat_turn'] }, { failed_sources: ['workspace_test'] }]) {
    assert.deepEqual(notes(build({ summary: withTasks(data) })), []);
    assert.equal(JSON.stringify(build({ summary: withTasks(data) })).includes('Some sources'), false);
  }
});

test('Context (row 206): "64%" of the whole window with a small bar, collapsed by default (2026-12-14 spec); one body row for the Context table', () => {
  const ctx = byKey(build(), 'context');
  assert.equal(ctx.valueText, '64%');
  assert.deepEqual(ctx.meter, { pct: 64, tone: '' });
  assert.equal(ctx.dot, null);
  assert.equal(ctx.open, false, 'Context defaults to collapsed so the checklist sits in view');
  assert.equal(ctx.defaultOpen, false);
  assert.deepEqual(ctx.rows.map((row) => [row.kind, row.usedText, row.amountText, row.summarize.label]), [['context', '64% used', '20.5k / 32k', 'Compact now']]);
  const tone = (used) => model.buildSection('context', wrapper({ used_tokens: used, capacity_tokens: 1000, measurement: 'actual', scope: 'request' }), jtPlain).meter.tone;
  assert.deepEqual([tone(744), tone(745), tone(750), tone(944), tone(945), tone(950)], ['', 'warn', 'warn', 'warn', 'danger', 'danger'],
    'amber when the head reads 75% and red when it reads 95% of the window');
  assert.equal(model.CONTEXT_WARNING_RATIO, require('../renderer/chat/renderer-context-usage-utils.js').CONTEXT_WARNING_RATIO, 'one constant, shared with the ring');
  assert.equal(model.CONTEXT_WARNING_RATIO, 0.75);
});

test('Context: a next-send estimate is a percent of the window, not of the auto-compact point; the draft rides apart', () => {
  const estimate = { used_tokens: 15000, capacity_tokens: 32768, compact_at_tokens: 24600, available_tokens: null, measurement: 'estimated', scope: 'next_send', breakdown: { system_prompt: 1000, messages: 14000 }, auto_compact_ratio: 0.75 };
  const ctx = model.buildSection('context', wrapper(estimate), jtPlain);
  assert.equal(ctx.valueText, '46%');
  const [row] = ctx.rows;
  assert.equal(row.amountText, 'about 15k / 32.8k', 'an estimate says about');
  assert.deepEqual([row.projection.capacity, row.projection.compactAt, row.projection.ratio], [32768, 24600, 0.75]);
  assert.equal(row.ui, null, 'no table state without the controller');
  const hub = { contextTable: { open: ['skills'] } };
  assert.deepEqual(model.buildSection('context', wrapper(estimate), jtPlain, { hub }).rows[0].ui, { open: ['skills'] });
});

test('Context: while a reply runs, the head, the bar and the table follow the ring\'s live count', () => {
  const estimate = { used_tokens: 15000, capacity_tokens: 30000, compact_at_tokens: 24600, scope: 'next_send', breakdown: { messages: 15000 },
    breakdown_detail: { version: 1, categories: [{ key: 'messages', tokens: 15000 }] }, auto_compact_ratio: 0.85 };
  const at = (liveTokens, streaming = true) => model.buildSection('context', wrapper(estimate), jtPlain, { hub: { streaming, contextTable: { liveTokens } } });
  assert.deepEqual([at(21000).valueText, at(21000).rows[0].amountText], ['70%', 'about 21k / 30k']);
  assert.equal(at(21000).rows[0].projection.draft, 6000, 'the growth reads as Since last update, so the rows still add up');
  assert.deepEqual([at(14600).valueText, at(14600).rows[0].projection.detail !== null], ['49%', true], 'the ring\'s own count; an estimate a little high is not a compaction');
  const typing = model.buildSection('context', wrapper({ ...estimate, used_tokens: 16000, draft_tokens: 1000 }), jtPlain, { hub: { streaming: true, contextTable: { liveTokens: 15300 } } }).rows[0].projection;
  assert.deepEqual([typing.used, typing.draft, typing.detail !== null], [15300, 300, true], 'the text being typed is not in the running request');
  assert.deepEqual([at(9000).valueText, at(9000).rows[0].projection.detail], ['30%', null], 'compacted mid-turn: no old categories');
  assert.equal(at(21000, false).valueText, '50%', 'a live count left over from an ended reply is not used');
  assert.equal(at(null).valueText, '50%');
});

test('Context: Compact now says why it is off: busy, no seam, already running, too short; nothing says Summariz', () => {
  const off = (hub) => model.buildSection('context', wrapper({ used_tokens: 100, capacity_tokens: 1000, measurement: 'actual', scope: 'request' }), jtPlain, { hub }).rows[0].summarize;
  const ready = { seams: { compact: true }, messageCount: 4 };
  assert.deepEqual([off(ready).disabled, off(ready).reason], [false, '']);
  assert.equal(off({ ...ready, streaming: true }).reason, 'Wait for Jenny to finish');
  assert.equal(off({ seams: {} }).reason, 'Compacting is not available here.');
  assert.deepEqual([off({ ...ready, compactPending: true }).reason, off({ ...ready, compactPending: true }).label], ['Compacting…', 'Compacting…']);
  assert.equal(off({ ...ready, messageCount: 0 }).reason, 'This chat is too short to compact.');
  const every = [ready, { ...ready, streaming: true }, { seams: {} }, { ...ready, compactPending: true }, { ...ready, messageCount: 0 }].map((hub) => JSON.stringify(off(hub))).join('');
  assert.equal(/Summariz/i.test(every), false, 'the action and its reasons never say Summarize');
  assert.equal(off({ ...ready, messageCount: null }).disabled, false, 'an unknown count does not block');
});

test('Context: unknown is never a percentage or zero; nothing used yet reads in one voice', () => {
  const noCapacity = model.buildSection('context', wrapper({ used_tokens: 18400, capacity_tokens: null, available_tokens: null, measurement: 'estimated', scope: 'request' }), jtPlain);
  assert.equal(noCapacity.valueText, '18.4k tokens');
  assert.equal(noCapacity.meter, null, 'no window, no percent and no bar');
  assert.deepEqual(noCapacity.rows.map((row) => [row.key, row.usedText, row.amountText]), [['context', '', 'about 18.4k']]);
  const nothing = model.buildSection('context', wrapper({ used_tokens: null, capacity_tokens: null, available_tokens: null, measurement: 'actual', scope: 'request' }), jtPlain);
  assert.equal(nothing.valueText, 'Unknown');
  assert.deepEqual(nothing.rows, [], 'no reading, no bar and no Summarize');
  const zeroCapacity = model.buildSection('context', wrapper({ used_tokens: 5, capacity_tokens: 0, available_tokens: null, measurement: 'actual', scope: 'request' }), jtPlain);
  assert.doesNotMatch(zeroCapacity.valueText, /%|Infinity|NaN/);
  const fresh = model.buildSection('context', wrapper({ used_tokens: 0, capacity_tokens: 32000, available_tokens: 32000, measurement: 'actual', scope: 'request' }), jtPlain);
  assert.deepEqual(fresh.rows.map((row) => [row.key, row.text]), [['empty', 'Nothing used yet. It fills as you and Jenny talk.']], 'one quiet line: no bar, no Summarize');
});

test('an unavailable or not-applicable section is a word', () => {
  assert.equal(model.buildSection('this_chat', { state: 'unavailable', reason: 'feature_disabled', sampled_at: null, data: null }, jtPlain).valueText, 'Unavailable');
  assert.equal(model.buildSection('this_chat', { state: 'not_applicable', reason: 'x', sampled_at: null, data: null }, jtPlain).valueText, 'Not applicable');
});

test('stale data keeps its value with the muted word and no live dot', () => {
  const vm = build({ summary: summary({ context: wrapper({ used_tokens: 26000, capacity_tokens: 32000, available_tokens: 6000, measurement: 'actual', scope: 'request' }, 'stale') }) });
  const ctx = byKey(vm, 'context');
  assert.equal(ctx.state, 'stale');
  assert.equal(ctx.valueText, '81% \u00b7 stale');
  assert.equal(ctx.meter.tone, '', 'a stale reading is never an alert');
});

test('disclosures: persisted values win under the service keys; defaults apply only where null; overrides win for an unconfirmed toggle', () => {
  const rows = () => ROWS;
  const defaults = build({ getRunningRows: rows, getChecklist: () => [{ text: 'a', state: 'todo' }] });
  assert.deepEqual(defaults.sections.map((section) => [section.key, section.open]), [['this_chat', true], ['context', false], ['outputs', true], ['changes', true], ['running_now', true], ['checklist', true]]);
  assert.deepEqual(model.PERSIST_KEY, { this_chat: 'environment', context: 'context', outputs: 'outputs', running_now: 'background_tasks' });
  const persisted = build({ getRunningRows: rows, workspaceView: { disclosures: { environment: false, context: true, outputs: false, background_tasks: false } } });
  assert.deepEqual(persisted.sections.map((section) => section.open), [false, true, false, true, false]);
  const override = build({ workspaceView: { disclosures: { context: true } }, overrides: { context: false, this_chat: false } });
  assert.equal(byKey(override, 'context').open, false);
  assert.equal(byKey(override, 'this_chat').open, false);
  const junk = build({ workspaceView: { disclosures: { context: 'yes', environment: 1 } } });
  assert.equal(byKey(junk, 'context').open, false, 'non-boolean persisted values are ignored, the collapsed default stands');
  assert.equal(byKey(junk, 'this_chat').open, true);
  assert.equal(model.isDisclosureOpen(defaults, 'running_now'), true);
});

test('formatTokens: compact, never invents a number', () => {
  assert.equal(model.formatTokens(0), '0');
  assert.equal(model.formatTokens(742), '742');
  assert.equal(model.formatTokens(1000), '1k');
  assert.equal(model.formatTokens(18400), '18.4k');
  assert.equal(model.formatTokens(131072), '131k');
  assert.equal(model.formatTokens(2500000), '2.5M');
  for (const bad of [null, -5, 1.5, '12']) assert.equal(model.formatTokens(bad), '');
});

test('copy resolves through the supplied translator with parameters', () => {
  const seen = [];
  const jt = (key, fallback, params) => { seen.push(key); return `[${key}]${params ? JSON.stringify(params) : ''}`; };
  const vm = model.buildRailViewModel({ summary: summary(), sessionId: SID, jt, getRunningRows: () => ROWS, getChecklist: () => [{ text: 'a', state: 'done' }] });
  const stray = [...new Set(seen)].filter((key) => !/^(sessionRail\.|chat\.sessionRail\.|chat\.backgroundJobs\.|composer\.runMode\.)/.test(key));
  assert.deepEqual(stray, []);
  assert.match(byKey(vm, 'context').rows[0].usedText, /chat\.sessionRail\.context\.used/);
  assert.match(byKey(vm, 'checklist').valueText, /sessionRail\.checklistFraction/);
  assert.match(byKey(vm, 'checklist').valueAria, /sessionRail\.checklistDone/);
});

test('Outputs and Changes (C21): drawn only when available or stale with something in them; another chat\u2019s never', () => {
  const keys = (overrides) => keysOf(build({ summary: summary(overrides) }));
  assert.deepEqual(keys({}), ['this_chat', 'context', 'outputs', 'changes']);
  assert.deepEqual(keys({ outputs: wrapper({ items: [], total_count: 0, next_cursor: null }), changes: wrapper({ scope: 'working_tree', file_count: 0, additions: 0, deletions: 0 }) }), ['this_chat', 'context'], 'empty: not drawn');
  for (const state of ['checking', 'unavailable', 'not_applicable']) {
    assert.deepEqual(keys({ outputs: wrapper(summary().outputs.data, state), changes: wrapper(summary().changes.data, state) }), ['this_chat', 'context'], `${state}: not drawn`);
  }
  assert.deepEqual(keys({ outputs: undefined, changes: null }), ['this_chat', 'context'], 'missing: not drawn');
  assert.deepEqual(keys({ changes: wrapper({ scope: 'working_tree', file_count: 1, additions: 0, deletions: 0 }) }).includes('changes'), true, 'one file is enough');
  const outputs = byKey(build(), 'outputs');
  assert.deepEqual([outputs.title, outputs.valueText, outputs.open], ['Outputs', '1', true]);
  assert.deepEqual(outputs.rows.map((row) => [row.text, row.meta, row.surface, row.resourceRef]), [['context_probe.py', 'Code', 'outputs', 'art_1']]);
  const changes = byKey(build(), 'changes');
  assert.deepEqual([changes.title, changes.flat, changes.rows[0].additions, changes.rows[0].deletions, changes.rows[0].surface], ['Changes', true, '+412', '\u221237', 'changes']);
  const stale = byKey(build({ summary: summary({ changes: wrapper(summary().changes.data, 'stale') }) }), 'changes');
  assert.deepEqual([stale.rows[0].additions, stale.rows[0].staleWord], ['+412', 'stale'], 'a stale row keeps its counts with the stale word');
  const other = model.buildRailViewModel({ summary: summary({ session_id: 'sess_two' }), sessionId: SID });
  assert.deepEqual(keysOf(other), ['this_chat', 'context']);
});

test('attentionOf: warn from 75% of the window (amber or red), pulse while something runs, else null', () => {
  const hot = { used_tokens: 24000, capacity_tokens: 32000, measurement: 'actual', scope: 'request' };
  assert.deepEqual(model.attentionOf(build({ summary: summary({ context: wrapper(hot) }) })), { tone: 'warn' });
  assert.deepEqual(model.attentionOf(build({ summary: summary({ context: wrapper(hot) }), getRunningRows: () => ROWS })), { tone: 'warn' });
  assert.deepEqual(model.attentionOf(build({ getRunningRows: () => ROWS })), { pulse: true });
  assert.equal(model.attentionOf(build({ getRunningRows: () => [], getFinishedCount: () => 4 })), null, 'finished work alone does not pulse');
  assert.equal(model.attentionOf(build()), null);
  assert.equal(model.attentionOf(null), null);
});
