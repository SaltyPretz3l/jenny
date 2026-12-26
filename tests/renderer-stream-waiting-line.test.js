'use strict';

// Dogfood HB-034 F5 (Direction A): a reply that paused by itself behind another
// chat's command says so on its live activity row instead of "Still at it…".
// The line lives in renderer-stream-waiting-line.js; the row hosts it.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const {
  createStreamActivityRow,
  ACTIVITY_COPY,
  ACTIVITY_COPY_LONG,
} = require('../renderer/chat/renderer-stream-activity-row');

function makeHarness(t, { overrides = {} } = {}) {
  const dom = new JSDOM('<div id="chatTimeline"><article class="chat-entry assistant pending">'
    + '<div class="chat-message-content"><div class="chat-row">hi</div></div></article></div>');
  const timeline = dom.window.document.getElementById('chatTimeline');
  const flags = { live: true, visible: true, blocking: false };
  const clock = { nowMs: 0 };
  const row = createStreamActivityRow({
    getChatTimeline: () => timeline,
    isStreamLive: () => flags.live,
    isSessionVisible: () => flags.visible,
    hasBlockingToolState: () => flags.blocking,
    now: () => clock.nowMs,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
    pickCopyIndex: () => 0,
    ...overrides,
  });
  t.after(() => {
    row.dispose();
    dom.window.close();
  });
  return { timeline, flags, clock, row };
}

const findRow = (timeline) => timeline.querySelector('.turn-activity-row');

function noteEvent(row, type, extra = {}) {
  row.noteStreamEvent({ type, streamId: 'stream-1', sessionId: 'session-1', ...extra });
}

function makeWaitHarness(t, overrides = {}) {
  const calls = { opened: [], restarted: [] };
  const titles = { 'session-a': 'G5 fix attempt 4' };
  const harness = makeHarness(t, { overrides: {
    getSessionTitle: (sessionId) => titles[sessionId] || '',
    onOpenChat: (sessionId) => calls.opened.push(sessionId),
    onRestartEngine: (sessionId) => calls.restarted.push(sessionId),
    ...overrides,
  } });
  return { ...harness, calls, titles };
}

function noteWaiting(row, extra = {}) {
  noteEvent(row, 'runtime_waiting', { workId: 'work-1', waitState: 'waiting', resourceClass: 'filesystem',
    blockingSessionId: 'session-a', ...extra });
}

const rowText = (timeline) => findRow(timeline).querySelector('.turn-activity-label').textContent.replace(/\\s+/g, ' ').trim();

test('a waiting reply names the chat in the way, at once, and never says still at it', (t) => {
  const { timeline, clock, row, calls } = makeWaitHarness(t);
  noteEvent(row, 'delta');
  clock.nowMs = 200;
  noteWaiting(row);
  const node = findRow(timeline);
  assert.ok(node, 'no silence threshold: the wait is known, not guessed');
  assert.equal(node.getAttribute('data-turn-activity-kind'), 'waiting');
  assert.equal(rowText(timeline), 'Waiting for "G5 fix attempt 4" to finish a command in this folder. Continues on its own.');

  const link = node.querySelector('.turn-activity-wait-link');
  assert.equal(link.tagName, 'BUTTON');
  assert.equal(link.textContent, 'G5 fix attempt 4');
  link.click();
  assert.deepEqual(calls.opened, ['session-a']);

  // Long past the generic escalation: the line does not degrade, and it keeps one node.
  clock.nowMs = 200 + 5 * 60 * 1000;
  row.tick();
  assert.equal(findRow(timeline), node);
  assert.equal(node.querySelector('.turn-activity-wait-link'), link, 'an unchanged wait is not rebuilt on a tick');
  assert.ok(!rowText(timeline).includes(ACTIVITY_COPY_LONG));
  const elapsed = node.querySelector('.turn-activity-elapsed');
  assert.equal(elapsed.textContent, '5:00');
  assert.equal(elapsed.getAttribute('data-elapsed-started-at'), '200');
  assert.equal(row.isWaitingStream('stream-1'), true);
  assert.equal(row.isWaitingWork('work-1'), true);
});

test('a waiting line survives a tool row that still reads running', (t) => {
  const { timeline, flags, row } = makeWaitHarness(t);
  flags.blocking = true;
  noteWaiting(row);
  assert.ok(findRow(timeline), 'the tool that waits has not started; its row must not hide why');
});

test('a wait without a known chat falls back to plain words and no link', (t) => {
  const { timeline, row } = makeWaitHarness(t);
  noteWaiting(row, { blockingSessionId: 'session-unknown' });
  assert.equal(rowText(timeline), 'Waiting for another chat to finish a command in this folder. Continues on its own.');
  assert.equal(findRow(timeline).querySelector('.turn-activity-wait-link'), null);

  noteWaiting(row, { blockingSessionId: '', resourceClass: 'tests' });
  assert.equal(rowText(timeline), 'Waiting for other work to finish. Continues on its own.');
});

test('a wait behind a stopped command that never confirmed reads as stuck and offers the restart', (t) => {
  const { timeline, row, calls } = makeWaitHarness(t);
  noteWaiting(row);
  noteWaiting(row, { waitState: 'stuck', blockingSessionId: '' });
  const node = findRow(timeline);
  assert.equal(node.getAttribute('data-turn-activity-kind'), 'waiting-stuck');
  assert.ok(rowText(timeline).startsWith('Waiting on a stopped command that never confirmed it ended.'));
  assert.ok(!rowText(timeline).includes('Continues on its own'));
  const restart = node.querySelector('.turn-activity-wait-action');
  assert.equal(restart.textContent.trim(), 'Restart engine');
  restart.click();
  assert.deepEqual(calls.restarted, ['session-1']);
  assert.equal(row.isWaitingStream('stream-1'), true);
});

test('the resumed reply arrives on a new stream and takes the waiting line away', (t) => {
  const { timeline, row } = makeWaitHarness(t);
  noteWaiting(row);
  assert.ok(findRow(timeline));
  row.noteStreamEvent({ type: 'started', streamId: 'stream-2', sessionId: 'session-1' });
  assert.equal(findRow(timeline), null);
  assert.equal(row.isWaitingStream('stream-1'), false);
  assert.equal(row.isWaitingWork('work-1'), false);

  // Another chat's start never ends this chat's wait.
  noteWaiting(row);
  row.noteStreamEvent({ type: 'started', streamId: 'stream-9', sessionId: 'session-other' });
  assert.ok(findRow(timeline));
});

test('a wait that ended without a resume leaves no line and never falls back to the busy copy', (t) => {
  const { timeline, clock, row } = makeWaitHarness(t);
  noteEvent(row, 'delta');
  noteWaiting(row);
  noteWaiting(row, { waitState: 'ended', blockingSessionId: '' });
  assert.equal(findRow(timeline), null);
  assert.equal(row.isWaitingStream('stream-1'), false);
  assert.equal(row.isWaitingWork('work-1'), false);
  clock.nowMs = 10 * 60 * 1000;
  row.tick();
  assert.equal(findRow(timeline), null, 'a paused reply is not "Still at it…"');
});

test('stopping a waiting reply clears the line with the stream', (t) => {
  const { timeline, row } = makeWaitHarness(t);
  noteWaiting(row);
  noteEvent(row, 'error');
  assert.equal(findRow(timeline), null);
  assert.equal(row.isWaitingStream('stream-1'), false);
});

test('a generic row that takes over a waiting node carries none of its parts', (t) => {
  const { timeline, clock, row } = makeWaitHarness(t);
  noteWaiting(row);
  const node = findRow(timeline);
  // Defensive: the same node re-used for untyped silence must be plain text again.
  noteEvent(row, 'delta');
  clock.nowMs = 5000;
  row.tick();
  const again = findRow(timeline);
  assert.ok(again);
  assert.equal(again.getAttribute('data-turn-activity-kind'), 'generic');
  assert.equal(again.querySelector('.turn-activity-wait-link'), null);
  assert.equal(again.querySelector('.turn-activity-label').textContent, ACTIVITY_COPY[0]);
  assert.ok(node);
});

// Main reports a wait once and never repeats an unchanged one, so the row's
// stream cap must not be what forgets it (Astra pass on B14).
test('other streams filling the cap do not evict a waiting reply', (t) => {
  const { row } = makeWaitHarness(t, { maxTrackedStreams: 3 });
  noteWaiting(row);
  for (let index = 2; index <= 6; index += 1) {
    row.noteStreamEvent({ type: 'delta', streamId: `stream-${index}`, sessionId: `session-${index}` });
  }
  assert.equal(row.isWaitingStream('stream-1'), true);
  assert.equal(row.isWaitingWork('work-1'), true);
});

// Row 100 P2 (owner pick B): a work-lease wait says who holds it in plain words, the command and the
// process on hover, and counts the chats waiting behind one of this app's background jobs.
function noteHolder(row, holder, extra = {}) {
  noteWaiting(row, { resourceClass: 'work', blockingSessionId: '', holderWhat: 'tests', holderCount: 1,
    holderJobIds: [], ...holder, ...extra });
}
const label = (timeline) => findRow(timeline).querySelector('.turn-activity-label');

test('row 100 P2: each holder kind reads in plain words, with the command and process on hover', (t) => {
  const { timeline, row, calls } = makeWaitHarness(t);
  noteHolder(row, { holderKind: 'chat', blockingSessionId: 'session-a', holderLabel: 'npm test', holderPid: 4242 });
  assert.equal(rowText(timeline), 'Waiting for "G5 fix attempt 4" to finish its tests. Continues on its own.');
  assert.equal(label(timeline).title, 'npm test · process 4242');
  findRow(timeline).querySelector('.turn-activity-wait-link').click();
  assert.deepEqual(calls.opened, ['session-a']);

  const cases = [
    [{ holderKind: 'chat', blockingSessionId: 'session-unknown', holderWhat: 'git_change' }, 'Waiting for another chat to finish a git change.'],
    [{ holderKind: 'jenny_window', holderWhat: 'install' }, 'Waiting for another Jenny window to finish an install.'],
    [{ holderKind: 'claude_code' }, 'Waiting for a Claude Code session to finish its tests.'],
    [{ holderKind: 'test_run', holderPid: 18244 }, 'Waiting for a test run outside Jenny to finish.'],
    [{ holderKind: 'git', holderWhat: 'git_change' }, 'Waiting for another git command in this repository to finish.'],
    [{ holderKind: 'chat', blockingSessionId: 'session-a', holderCount: 2 }, 'Waiting for "G5 fix attempt 4" and 1 more to finish.'],
    [{ holderKind: 'test_run', holderCount: 3 }, 'Waiting for 3 runs to finish.'],
    [{ holderKind: 'other' }, 'Waiting for other work to finish.'],
    [{ holderKind: 'jenny_window', holderWhat: '' }, 'Waiting for other work to finish.'],
  ];
  for (const [holder, sentence] of cases) {
    noteHolder(row, holder);
    assert.equal(rowText(timeline), `${sentence} Continues on its own.`, JSON.stringify(holder));
  }
  noteHolder(row, { holderKind: 'test_run', holderPid: 18244 });
  assert.equal(label(timeline).title, 'process 18244');
  noteWaiting(row);
  assert.equal(label(timeline).hasAttribute('title'), false, 'a folder wait carries no holder hover');
});

test('row 100 P2: waitersForJob lists the chats waiting behind a job, and only while they wait', (t) => {
  const { row } = makeWaitHarness(t);
  noteHolder(row, { holderKind: 'chat', blockingSessionId: 'session-a', holderJobIds: ['job-1'] });
  row.noteStreamEvent({ type: 'runtime_waiting', streamId: 'stream-2', sessionId: 'session-2', workId: 'work-2',
    waitState: 'waiting', resourceClass: 'work', holderKind: 'chat', holderJobIds: ['job-1', 'job-2'] });
  assert.deepEqual(row.waitersForJob('job-1'), ['session-1', 'session-2']);
  assert.deepEqual(row.waitersForJob('job-2'), ['session-2']);
  assert.deepEqual(row.waitersForJob(''), []);
  noteEvent(row, 'runtime_waiting', { workId: 'work-1', waitState: 'ended' });
  assert.deepEqual(row.waitersForJob('job-1'), ['session-2']);
});

// Row 136: the reply runs, but its next model request waits behind another chat.
function noteModelWait(row, extra = {}) {
  noteEvent(row, 'model_waiting', { waitState: 'waiting', blockingSessionId: 'session-a', heldForFirst: false,
    firstSetBy: '', ...extra });
}

test('row 136: a reply waiting for the model names the chat that has it and offers to finish this one first', (t) => {
  const picks = [];
  let first = false;
  const { timeline, clock, row } = makeWaitHarness(t, {
    isFirstChat: () => first,
    onFinishFirst: (sessionId) => picks.push(sessionId),
  });
  noteEvent(row, 'delta');
  clock.nowMs = 200;
  noteModelWait(row);
  const node = findRow(timeline);
  assert.ok(node, 'the wait is known, not guessed from silence');
  assert.equal(node.getAttribute('data-turn-activity-kind'), 'waiting');
  assert.equal(rowText(timeline),
    'Waiting for the model while "G5 fix attempt 4" uses it. Continues on its own. Finish this first');
  // The reply is running, not paused: Pause stays and the queue strip shows no row for it.
  assert.equal(row.isWaitingStream('stream-1'), false);
  assert.equal(row.getTypedActivity('stream-1').waitState, 'model');
  node.querySelector('.turn-activity-wait-action').click();
  assert.deepEqual(picks, ['session-1']);

  noteModelWait(row, { heldForFirst: true, firstSetBy: 'user' });
  assert.equal(rowText(timeline),
    'Waiting for "G5 fix attempt 4", which goes first. Continues when it is done. Finish this first');
  noteModelWait(row, { heldForFirst: true, firstSetBy: 'primary' });
  assert.equal(rowText(timeline),
    'Waiting for "G5 fix attempt 4". Jenny put it first. Continues when it is done. Finish this first');
  noteModelWait(row, { heldForFirst: true, firstSetBy: 'user', blockingSessionId: '' });
  assert.equal(rowText(timeline), 'Waiting for the chat that goes first. Continues when it is done. Finish this first');
  noteModelWait(row, { blockingSessionId: '' });
  assert.equal(rowText(timeline),
    'Waiting for the model while another chat uses it. Continues on its own. Finish this first');

  // Another event on the stream (a helper's tool finishing) does not end a wait main has not ended.
  noteEvent(row, 'tool_result');
  row.tick();
  assert.equal(rowText(timeline),
    'Waiting for the model while another chat uses it. Continues on its own. Finish this first');

  // This chat was put first: only the other chat's running step is in the way, and nothing is left to pick.
  first = true;
  row.tick();
  assert.equal(rowText(timeline), 'Waiting for the model while another chat uses it. This chat goes next.');
  assert.equal(findRow(timeline).querySelector('.turn-activity-wait-action'), null);

  // Granted: the line goes, and the reply is an ordinary running one again.
  noteEvent(row, 'model_waiting', { waitState: 'granted' });
  assert.equal(findRow(timeline), null);
  assert.equal(row.getTypedActivity('stream-1'), null);

  // A reply that has paused keeps its own line: a late model-wait notice neither replaces nor removes it.
  noteWaiting(row);
  noteModelWait(row);
  noteEvent(row, 'model_waiting', { waitState: 'granted' });
  assert.equal(row.isWaitingStream('stream-1'), true);
  assert.equal(rowText(timeline), 'Waiting for "G5 fix attempt 4" to finish a command in this folder. Continues on its own.');
});

// Row 257: a model wait behind a hidden helper names the helper and offers one stop.
const flush = () => new Promise((resolve) => setImmediate(resolve));
const stopButton = (timeline) => findRow(timeline).querySelector('.turn-activity-wait-action');

test('row 257: a wait behind a helper reads as its own sentence, with a title or without', (t) => {
  const { timeline, row } = makeWaitHarness(t, { onStopHelper: () => Promise.resolve({ ok: true }), isFirstChat: () => false,
    onFinishFirst: () => {} });
  noteEvent(row, 'delta');
  noteModelWait(row, { blockingSessionId: 'helper-1', holderKind: 'helper', holderTitle: 'Read the <b>logs</b>' });
  assert.equal(rowText(timeline),
    'Waiting for "Read the <b>logs</b>"\'s current reply step to finish. Continues on its own. Stop helper');
  assert.equal(findRow(timeline).querySelector('.turn-activity-wait-link'), null, 'a helper has no chat to open');
  assert.equal(findRow(timeline).querySelector('b'), null, 'the title is text, never markup');
  noteModelWait(row, { blockingSessionId: 'helper-1', holderKind: 'helper', holderTitle: '' });
  assert.equal(rowText(timeline),
    'Waiting for a helper\'s current reply step to finish. Continues on its own. Stop helper');
  // The notice's caps hold in the renderer too: no control characters, 80 code points.
  noteModelWait(row, { blockingSessionId: 'helper-1', holderKind: 'helper', holderTitle: `A\u0007\u202e${'x'.repeat(200)}` });
  const named = rowText(timeline);
  assert.equal(named.includes('\u0007') || named.includes('\u202e'), false, 'no control or bidi characters');
  assert.equal(named.includes(`"A${'x'.repeat(79)}"`), true, 'the 80th code point is the last one kept');
});

test('row 257: Stop helper passes the blocking session id, waits disabled, and re-enables when refused', async (t) => {
  const calls = [];
  let answer = { ok: false, reason: 'not_found' };
  const { timeline, row } = makeWaitHarness(t, {
    onStopHelper: (sessionId) => { calls.push(sessionId); return Promise.resolve(answer); },
  });
  noteEvent(row, 'delta');
  noteModelWait(row, { blockingSessionId: 'helper-1', holderKind: 'helper', holderTitle: 'Read the logs' });
  const button = stopButton(timeline);
  assert.equal(button.textContent, 'Stop helper');
  button.click();
  assert.deepEqual(calls, ['helper-1']);
  assert.equal(button.disabled, true, 'disabled while the call is pending');
  await flush();
  assert.equal(button.disabled, false, 'a refusal re-enables the button');
  assert.equal(rowText(timeline),
    'Waiting for "Read the logs"\'s current reply step to finish. Continues on its own. Stop helper');
  answer = { ok: true, status: 'stopping' };
  button.click();
  await flush();
  assert.deepEqual(calls, ['helper-1', 'helper-1']);
  assert.equal(button.disabled, true, 'the wait ends on its own granted event');
  row.tick();
  assert.equal(stopButton(timeline), button, 'a tick does not replace the control');
  answer = null;
  noteModelWait(row, { blockingSessionId: 'helper-2', holderKind: 'helper', holderTitle: 'Next' });
  const again = stopButton(timeline);
  answer = { ok: false, reason: 'unavailable' };
  again.click();
  await flush();
  assert.equal(again.disabled, false);
});

test('row 257: a disabled refusal keeps Stop helper disabled and says why; another refusal re-enables it', async (t) => {
  let answer = { ok: false, reason: 'disabled' };
  const { timeline, row } = makeWaitHarness(t, { onStopHelper: () => Promise.resolve(answer) });
  noteEvent(row, 'delta');
  noteModelWait(row, { blockingSessionId: 'helper-1', holderKind: 'helper', holderTitle: 'Read the logs' });
  const button = stopButton(timeline);
  button.click();
  await flush();
  assert.equal(button.disabled, true, 'stopping is turned off: nothing to retry');
  assert.equal(button.title, 'Stopping helpers is turned off.');
  assert.equal(button.getAttribute('aria-description'), 'Stopping helpers is turned off.');
  answer = { ok: false, reason: 'not_found' };
  noteModelWait(row, { blockingSessionId: 'helper-2', holderKind: 'helper', holderTitle: 'Next' });
  const other = stopButton(timeline);
  other.click();
  await flush();
  assert.equal(other.disabled, false, 'any other refusal can be tried again');
  assert.equal(other.hasAttribute('aria-description'), false);
});

test('row 257: Finish this first is absent on a helper wait and present on an ordinary one; no button without the bridge', (t) => {
  const stops = [];
  const { timeline, row } = makeWaitHarness(t, { isFirstChat: () => false, onFinishFirst: () => {},
    onStopHelper: (sessionId) => stops.push(sessionId) });
  noteEvent(row, 'delta');
  noteModelWait(row, { holderKind: 'helper', holderTitle: 'Read the logs' });
  assert.equal(rowText(timeline).includes('Finish this first'), false);
  noteModelWait(row, { holderKind: '', holderTitle: '' });
  assert.equal(rowText(timeline),
    'Waiting for the model while "G5 fix attempt 4" uses it. Continues on its own. Finish this first');
  assert.equal(findRow(timeline).querySelectorAll('.turn-activity-wait-action').length, 1);

  const bare = makeWaitHarness(t, { isFirstChat: () => false, onFinishFirst: () => {} });
  noteEvent(bare.row, 'delta');
  noteModelWait(bare.row, { holderKind: 'helper', holderTitle: 'Read the logs' });
  assert.equal(rowText(bare.timeline), 'Waiting for "Read the logs"\'s current reply step to finish. Continues on its own.');
  assert.equal(findRow(bare.timeline).querySelector('.turn-activity-wait-action'), null);
  const gated = makeWaitHarness(t, { onStopHelper: () => {}, canStopHelper: () => false });
  noteEvent(gated.row, 'delta');
  noteModelWait(gated.row, { holderKind: 'helper', holderTitle: 'Read the logs' });
  assert.equal(findRow(gated.timeline).querySelector('.turn-activity-wait-action'), null);
});

test('row 257: the wiring stops a helper through the bridge, and offers it only when the bridge has the method', async () => {
  const { createWaitingRowWiring } = require('../renderer/chat/renderer-stream-waiting-line');
  const seen = [];
  let bridge = { stopHelper: async (request) => { seen.push(request); return { ok: true, status: 'stopping' }; } };
  const wiring = createWaitingRowWiring({ state: {}, subagentControl: () => bridge });
  assert.equal(wiring.rowOptions.canStopHelper(), true);
  assert.deepEqual(await wiring.rowOptions.onStopHelper('helper-1'), { ok: true, status: 'stopping' });
  assert.deepEqual(seen, [{ helperSessionId: 'helper-1' }]);
  bridge = {};
  assert.equal(wiring.rowOptions.canStopHelper(), false);
  assert.deepEqual(await wiring.rowOptions.onStopHelper('helper-1'), { ok: false, reason: 'unavailable' });
  bridge = null;
  assert.equal(wiring.rowOptions.canStopHelper(), false);
});

test('row 136: a chat still on its placeholder title is not named, and the real title replaces the sentence when it arrives', (t) => {
  const { timeline, titles, row } = makeWaitHarness(t);
  noteEvent(row, 'delta');
  titles['session-a'] = 'New Chat';
  noteModelWait(row);
  assert.equal(rowText(timeline),
    'Waiting for the model while another chat uses it. Continues on its own. Finish this first');
  noteModelWait(row, { heldForFirst: true, firstSetBy: 'user' });
  assert.equal(rowText(timeline), 'Waiting for the chat that goes first. Continues when it is done. Finish this first');
  titles['session-a'] = 'Fix the login flow';
  row.tick();
  assert.equal(rowText(timeline),
    'Waiting for "Fix the login flow", which goes first. Continues when it is done. Finish this first');
});

test('row 136: the first-chat copy reads through the bridge, tells listeners once per change and re-reads while a pick shows', async () => {
  const { createFirstChat, firstChatMenuItems, firstChatRowTag } = require('../renderer/chat/renderer-stream-waiting-line');
  const calls = [];
  const timers = [];
  let answer = { status: 'ok', first: null };
  const store = createFirstChat({
    api: () => ({ firstSession: async (request) => { calls.push(request); return answer; } }),
    setTimer: (callback, delay) => { const handle = { callback, delay }; timers.push(handle); return handle; },
    clearTimer: (handle) => { handle.cleared = true; },
  });
  const heard = [];
  store.subscribe((first) => heard.push(first && first.sessionId));

  assert.deepEqual(firstChatMenuItems('chat-a', false, store), [], 'an idle chat offers nothing');
  const [finish] = firstChatMenuItems('chat-a', true, store);
  assert.equal(finish.label, 'Finish this first');
  answer = { status: 'set', first: { sessionId: 'chat-a', setBy: 'user', setAt: 1 } };
  await finish.action();
  assert.deepEqual(calls.at(-1), { action: 'set', sessionId: 'chat-a' });
  assert.equal(store.isFirst('chat-a'), true);
  assert.equal(firstChatRowTag('chat-a', store).label, 'First');
  assert.match(firstChatRowTag('chat-a', store).title, /^This chat goes first\./);
  assert.equal(firstChatRowTag('chat-b', store), null);
  await store.refresh();
  assert.deepEqual(heard, ['chat-a'], 'the same answer is not announced twice');
  // Main ends the pick without an event: each answer that shows a pick books one next read.
  assert.deepEqual(timers.map((handle) => [handle.delay, handle.cleared === true]), [[15_000, true], [15_000, false]]);

  // The first chat between two replies still offers to lift the pick.
  const [lift] = firstChatMenuItems('chat-a', false, store);
  assert.equal(lift.label, 'Take turns again');

  answer = { status: 'ok', first: null };
  timers[1].callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.get(), null);
  assert.deepEqual(heard, ['chat-a', null]);
  await store.refresh();
  assert.equal(timers.length, 2, 'nobody first: nothing more to read');

  answer = { status: 'ok', first: { sessionId: 'chat-b', setBy: 'primary', setAt: 2 } };
  await store.refresh();
  assert.match(firstChatRowTag('chat-b', store).title, /^Jenny put this chat first\./);
  await lift.action();
  assert.deepEqual(calls.at(-1), { action: 'clear', sessionId: 'chat-a' });

  // A bridge without the method, or one that fails, changes nothing.
  assert.equal(await createFirstChat({ api: () => ({}) }).refresh(), null);
  const failing = createFirstChat({ api: () => ({ firstSession: async () => { throw new Error('bridge gone'); } }) });
  assert.equal(await failing.set('chat-a'), null);
  assert.equal(failing.get(), null);
});
