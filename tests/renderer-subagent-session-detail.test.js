'use strict';
// new-test-file: renderer-subagent-session-detail.js is a new module (the poller, the session-to-child mapping and the monitor's session source)

/* Row 257 2C: a helper shown from its own session. The poller is single-flight and backs off; the mapping turns a
   getHelperDetail answer into the monitor's child shape and keeps model text as text; the source reads the chat's helper
   list once, follows the selected helper while it is live and visible, and lays its detail over the child. Fake timers and
   fake bridges: no clock, no window. */

const test = require('node:test');
const assert = require('node:assert/strict');

const sessionDetail = require('../renderer/chat/renderer-subagent-session-detail');

const { createDetailPoller, childFromSession, resolveHelperSession, createSessionSource, monitorFromChild, stopOutcomeText } = sessionDetail;

function fakeTimers() {
  let next = 1;
  const pending = new Map();
  return {
    setT: (fn, ms) => { const id = next++; pending.set(id, { fn, ms }); return id; },
    clearT: (id) => { pending.delete(id); },
    pending: () => [...pending.values()],
    fire() { const [id, entry] = [...pending.entries()][0] || []; if (!id) return false; pending.delete(id); entry.fn(); return true; },
  };
}
const flush = async (n = 6) => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

function pollerRig({ results = [], wants = () => true, visible = () => true } = {}) {
  const timers = fakeTimers();
  const calls = { reads: 0, results: [] };
  const gates = [];
  const flags = { wants, visible };
  const poller = createDetailPoller({
    read: () => { calls.reads += 1; return results.length ? Promise.resolve(results.shift()) : new Promise((resolve) => gates.push(resolve)); },
    wants: () => flags.wants(), visible: () => flags.visible(), setT: timers.setT, clearT: timers.clearT,
    onResult: (result, good) => calls.results.push([result, good]),
  });
  return { poller, timers, calls, gates, flags };
}

test('poller: one read at a time; a request during a read queues exactly one more', async () => {
  const rig = pollerRig();
  rig.poller.start();
  rig.poller.readNow(); rig.poller.readNow(); rig.poller.readNow();
  assert.equal(rig.calls.reads, 1, 'single flight');
  rig.gates.shift()({ ok: true });
  await flush();
  assert.equal(rig.calls.reads, 2, 'the three requests collapsed into one more read');
  rig.gates.shift()({ ok: true });
  await flush();
  assert.equal(rig.calls.reads, 2);
});

test('poller: polls every 1500 ms while wanted, doubles after refused reads up to 10 s and resets after a good one', async () => {
  const rig = pollerRig({ results: [{ ok: false }, { ok: false }, { ok: false }, { ok: false }, { ok: true }, { ok: true }] });
  rig.poller.start();
  await flush();
  const waits = [];
  for (let i = 0; i < 5; i += 1) {
    waits.push(rig.timers.pending()[0].ms);
    rig.timers.fire();
    await flush();
  }
  assert.deepEqual(waits, [3000, 6000, 10000, 10000, 1500], 'refused reads double the wait (capped), a good one resets it');
  assert.deepEqual(rig.calls.results.map(([, good]) => good), [false, false, false, false, true, true]);
});

test('poller: it settles with one more read when wants() turns false while visible, then stops', async () => {
  const rig = pollerRig({ results: [{ ok: true }, { ok: true }] });
  rig.poller.start();
  await flush();
  assert.equal(rig.calls.reads, 1);
  rig.flags.wants = () => false;
  rig.poller.sync();
  await flush();
  assert.equal(rig.calls.reads, 2, 'the settle read');
  rig.poller.sync();
  await flush();
  assert.equal(rig.calls.reads, 2, 'and no more');
  assert.deepEqual(rig.timers.pending(), [], 'no timer left');
});

test('poller: a hidden pane polls nothing, and a settle while hidden reads nothing', async () => {
  const rig = pollerRig({ results: [{ ok: true }, { ok: true }, { ok: true }] });
  rig.poller.start();
  await flush();
  assert.equal(rig.timers.pending().length, 1);
  rig.flags.visible = () => false;
  rig.poller.sync();
  assert.deepEqual(rig.timers.pending(), [], 'the timer is cleared while hidden');
  rig.flags.wants = () => false;
  rig.poller.sync();
  await flush();
  assert.equal(rig.calls.reads, 1, 'no read happened while hidden');
});

test('poller: an answer that arrives after stop() is dropped', async () => {
  const rig = pollerRig();
  rig.poller.start();
  rig.poller.stop();
  rig.gates.shift()({ ok: true });
  await flush();
  assert.deepEqual(rig.calls.results, [], 'nothing is delivered');
  assert.deepEqual(rig.timers.pending(), [], 'and nothing is scheduled');
});

test('resolveHelperSession: by work id, else by the delegate call and the child\'s place in it', () => {
  const helpers = [
    { helperSessionId: 'hs-a', workId: 'work-a', toolCallId: 'call-1', ordinal: 1 },
    { helperSessionId: 'hs-b', workId: 'work-b', toolCallId: 'call-1', ordinal: 2 },
    { helperSessionId: 'hs-c', workId: '', toolCallId: '', ordinal: 0 },
  ];
  const promoted = helpers.map(row => ({ ...row, state: 'promoted' }));
  assert.equal(resolveHelperSession({ helperId: 'work-b', ordinal: 1 }, { toolCallId: 'call-1' }, promoted), '');
  assert.equal(resolveHelperSession({ helperId: '', ordinal: 2 }, { toolCallId: 'call-1' }, promoted), '');
  assert.equal(resolveHelperSession({ helperId: 'work-b', ordinal: 1 }, { toolCallId: 'call-1' }, helpers), 'hs-b', 'the work id wins');
  assert.equal(resolveHelperSession({ helperId: '', ordinal: 2 }, { toolCallId: 'call-1' }, helpers), 'hs-b', 'else the call and ordinal');
  assert.equal(resolveHelperSession({ helperId: 'gone', ordinal: 1 }, { toolCallId: 'call-1' }, helpers), 'hs-a', 'an unknown work id falls through');
  assert.equal(resolveHelperSession({ helperId: '', ordinal: 0 }, { toolCallId: '' }, helpers), '', 'an empty call id never matches an empty entry');
  assert.equal(resolveHelperSession({ helperId: 'x', ordinal: 9 }, { toolCallId: 'call-9' }, helpers), '');
});

const DETAIL = (extra = {}) => ({
  helperSessionId: 'hs-1', workId: 'work-1', title: 'Survey the renderer', state: 'running', background: true, model: 'glimmer', provider: 'local', effort: 'low',
  startedAt: 1_000, endedAt: null, lastStep: { tool: 'read_file', summary: 'a.js' }, terminalReason: '', toolCallId: 'call-1', ordinal: 1,
  prompt: { text: 'Read a.js and report.', truncated: false }, steps: [{ tool_name: 'read_file', summary: 'a.js', status: 'completed' }, { tool_name: 'grep_search', summary: 'x', status: 'failed' }],
  stepCount: 5, answer: null, answerTruncated: false, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, model: 'glimmer' }, ...extra,
});

test('childFromSession: a live helper becomes the monitor\'s child shape', () => {
  const child = childFromSession(DETAIL(), null, 5_000);
  assert.equal(child.key, 'session:hs-1');
  assert.equal(child.label, 'Survey the renderer');
  assert.deepEqual([child.status, child.terminal, child.tone, child.statusLabel], ['running', false, 'pending', 'Running']);
  assert.equal(child.prompt, 'Read a.js and report.');
  assert.deepEqual(child.steps.map((s) => [s.tool, s.display, s.target, s.ok, s.status]), [['read_file', 'Read', undefined, true, 'completed'], ['grep_search', 'Grep', undefined, false, 'failed']]);
  assert.equal(child.stepCount, 5);
  assert.deepEqual(child.transcript.map((e) => [e.kind, e.tool, e.status, e.input, e.output]), [['tool', 'read_file', 'completed', '', ''], ['tool', 'grep_search', 'failed', '', '']]);
  assert.deepEqual([child.model, child.provider, child.reasoningEffort], ['glimmer', 'local', 'low']);
  assert.equal(child.usage.total_tokens, 15);
  assert.equal(child.elapsedMs, 4_000, 'now minus the start while it runs');
  assert.deepEqual([child.attemptId, child.helperId, child.helperSessionId, child.background, child.source], ['work-1', 'work-1', 'hs-1', true, 'session']);
  assert.deepEqual([child.canStop, child.canMessage, child.controlRef, child.authoritative], [true, true, '', false]);
});

test('childFromSession (3D): the attempt, its mode, the chain id, the pruned mark and the end time come through; a first attempt is attempt 1', () => {
  const first = childFromSession(DETAIL({ state: 'completed', endedAt: 9_000 }), null, 5_000);
  assert.deepEqual([first.attempt, first.pruned, first.endedAt], [1, false, 9_000]);
  const later = childFromSession(DETAIL({ helperSessionId: 'hs-2', workId: 'work-2', helperId: 'work-1', attempt: 3, attemptMode: 'changed', pruned: true, state: 'completed', endedAt: 9_500 }), null, 5_000);
  assert.deepEqual([later.attempt, later.pruned, later.attemptId], [3, true, 'work-2']);
  assert.equal(childFromSession(DETAIL({ attempt: 'x', pruned: 'yes' })).attempt, 1, 'a malformed attempt reads as the first');
  assert.equal(childFromSession(DETAIL({ pruned: 'yes' })).pruned, false, 'only a true pruned counts');
});

test('source (3D): every list read tells the owner of the Follow up previews, so they are asked again', async () => {
  const timers = fakeTimers();
  let refreshed = 0;
  const windowRef = { setTimeout: timers.setT, clearTimeout: timers.clearT, jennyShell: { subagentControl: {
    listHelpers: async () => ({ ok: true, helpers: [{ helperSessionId: 'hs-1', workId: 'work-1', state: 'completed' }] }), onChanged: () => () => {} } } };
  const source = createSessionSource({ windowRef, getSessionId: () => SESSION, onListRefresh: () => { refreshed += 1; } });
  source.attach();
  await flush();
  assert.equal(refreshed, 1);
  await source.refreshList();
  assert.equal(refreshed, 2);
  source.dispose();
});

test('childFromSession: each helper state maps to a status; interrupted and needs_attention are failures with their reason', () => {
  const of = (state, extra) => childFromSession(DETAIL({ state, endedAt: 3_000, ...extra }), null, 9_000);
  assert.deepEqual(['queued', 'running', 'stopping'].map((s) => of(s, { endedAt: null }).status), ['queued', 'running', 'stopping']);
  assert.equal(of('stopping', { endedAt: null }).canMessage, false, 'a stopping helper takes no message');
  const done = of('completed', { answer: 'The answer.' });
  assert.deepEqual([done.status, done.terminal, done.answer, done.canStop, done.canMessage, done.authoritative], ['completed', true, 'The answer.', false, false, true]);
  assert.equal(done.elapsedMs, 2_000, 'start to end once it settled');
  assert.deepEqual([of('failed').status, of('cancelled').status], ['failed', 'cancelled']);
  const cut = of('cancelled', { terminalReason: 'owner_stopped' });
  assert.equal(cut.statusLabel, 'Stopped');
  const paused = childFromSession({ state: 'restart_paused', background: true });
  assert.deepEqual([paused.terminal, paused.canStop, paused.canMessage, paused.statusLabel], [false, true, false, 'Interrupted']);
  const interrupted = of('interrupted');
  assert.deepEqual([interrupted.status, interrupted.terminal, interrupted.terminalReason, interrupted.terminalCopy], ['failed', true, 'interrupted', 'Interrupted']);
  const attention = of('needs_attention');
  assert.deepEqual([attention.status, attention.terminalReason, attention.terminalCopy], ['failed', 'needs_attention', 'Needs attention']);
});

test('childFromSession: an overlay keeps the delegation child\'s key, ordinal, access and worktree', () => {
  const base = { key: 'child-1', ordinal: 2, access: 'write', worktree: { kept: true, branch: 'b' }, label: 'Delegated name', prompt: 'The call\'s task', status: 'background', terminal: true };
  const child = childFromSession(DETAIL({ title: '' , prompt: null }), base, 5_000);
  assert.deepEqual([child.key, child.ordinal, child.access, child.worktree.branch, child.label, child.prompt], ['child-1', 2, 'write', 'b', 'Delegated name', 'The call\'s task']);
  assert.equal(child.terminal, false, 'the session says it runs');
});

test('childFromSession: a helper sent to the background never shows the text its call saved for the model', () => {
  const base = { key: 'k', summary: 'Running in the background as helper childwork_1. Do not wait for it.' };
  assert.equal(childFromSession(DETAIL({ lastStep: { summary: 'Reading a.js' } }), base, 5_000).summary, 'Reading a.js');
  assert.equal(childFromSession(DETAIL({ lastStep: null }), base, 5_000).summary, 'Working on it.');
});

test('childFromSession: titles, prompts and steps stay text; nothing is turned into markup', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const child = childFromSession(DETAIL({ title: evil, prompt: { text: evil, truncated: true }, steps: [{ tool_name: 'read_file', summary: evil, status: 'completed' }], answer: `**${evil}**` }), null, 5_000);
  assert.equal(child.label, evil, 'the view escapes it; the module does not rewrite it');
  assert.equal(child.prompt, `${evil}…`);
  assert.equal(child.answer, `**${evil}**`);
});

const SESSION = 'chat_1';

function sourceRig({ helpers = [{ helperSessionId: 'hs-1', workId: 'work-1', toolCallId: 'call-1', ordinal: 1, state: 'running' }], details = [DETAIL()], stop } = {}) {
  const timers = fakeTimers();
  const calls = { list: [], detail: [], stop: [], changed: 0 };
  const listeners = new Set();
  const queue = details.slice();
  const windowRef = {
    setTimeout: timers.setT, clearTimeout: timers.clearT,
    jennyShell: { subagentControl: {
      listHelpers: async (request) => { calls.list.push(request); return { ok: true, helpers }; },
      getHelperDetail: async (request) => { calls.detail.push(request); const next = queue.length > 1 ? queue.shift() : queue[0]; return next ? { ok: true, helper: next } : { ok: false, reason: 'not_found' }; },
      stopBackground: async (request) => { calls.stop.push(request); return stop ? stop(request) : { ok: true, outcomes: [{ helperSessionId: request.helperSessionIds[0], outcome: 'stopped' }] }; },
      onChanged: (handler) => { listeners.add(handler); return () => listeners.delete(handler); },
    } },
  };
  let visible = true;
  const source = createSessionSource({ windowRef, getSessionId: () => SESSION, onChange: () => { calls.changed += 1; }, visible: () => visible, hasLive: () => false });
  return { source, calls, timers, emit: (event) => listeners.forEach((fn) => fn(event)), setVisible: (v) => { visible = v; }, listeners };
}

const BACKGROUND_MODEL = () => {
  const child = { key: 'child-1', ordinal: 1, helperId: 'work-1', attemptId: 'att-1', status: 'background', terminal: true, authoritative: true, label: 'Delegated', transcript: [] };
  return { key: 'call-1', toolCallId: 'call-1', children: [child], selected: child, selectedKey: 'child-1', terminal: true, childCount: 1 };
};

test('source: one list read per attach, the selected background child is followed and overlaid', async () => {
  const rig = sourceRig();
  rig.source.attach();
  rig.source.attach();
  await flush();
  assert.equal(rig.calls.list.length, 1, 'one listHelpers read per open');
  assert.deepEqual(rig.calls.list[0], { sessionId: SESSION });
  const model = BACKGROUND_MODEL();
  assert.strictEqual(rig.source.overlay(model), model, 'nothing to overlay before the detail arrives');
  rig.source.sync(model);
  await flush();
  assert.deepEqual(rig.calls.detail, [{ sessionId: SESSION, helperSessionId: 'hs-1' }]);
  const overlaid = rig.source.overlay(model, 5_000);
  assert.equal(overlaid.selected.source, 'session');
  assert.equal(overlaid.selected.key, 'child-1');
  assert.equal(overlaid.selected.steps.length, 2);
  assert.equal(overlaid.terminal, false, 'the monitor is live while its helper is');
  assert.equal(rig.timers.pending()[0].ms, 1500, 'a live helper is read again after 1500 ms');
  rig.source.dispose();
});

test('source: a poll that finds the same detail repaints nothing; a changed one repaints', async () => {
  const same = DETAIL();
  const rig = sourceRig({ details: [same, { ...same }, { ...same, stepCount: 3 }] });
  rig.source.attach();
  await flush();
  const model = BACKGROUND_MODEL();
  rig.source.sync(model);
  await flush();
  const first = rig.calls.changed;
  rig.timers.fire();
  await flush();
  assert.equal(rig.calls.detail.length, 2);
  assert.equal(rig.calls.changed, first, 'an unchanged detail is not repainted');
  rig.timers.fire();
  await flush();
  assert.equal(rig.calls.changed, first + 1, 'a new step is');
  rig.source.dispose();
});

test('source: a settled helper is read once more, then the reads stop', async () => {
  const rig = sourceRig({ details: [DETAIL(), DETAIL({ state: 'completed', endedAt: 4_000, answer: 'Done.' }), DETAIL({ state: 'completed', endedAt: 4_000, answer: 'Done.' })] });
  rig.source.attach();
  await flush();
  const model = BACKGROUND_MODEL();
  rig.source.sync(model);
  await flush();
  rig.timers.fire();
  await flush();
  rig.source.sync(rig.source.overlay(model));
  await flush();
  const reads = rig.calls.detail.length;
  assert.ok(reads >= 3, `live read, the settling read and the settle read (${reads})`);
  rig.source.sync(rig.source.overlay(model));
  await flush();
  assert.equal(rig.calls.detail.length, reads, 'no more reads once settled');
  assert.deepEqual(rig.timers.pending(), []);
  assert.equal(rig.source.overlay(model).selected.answer, 'Done.');
});

test('source: a hidden pane reads nothing until it is visible and poked', async () => {
  const rig = sourceRig();
  rig.source.attach();
  await flush();
  const model = BACKGROUND_MODEL();
  rig.source.sync(model);
  await flush();
  const reads = rig.calls.detail.length;
  rig.setVisible(false);
  rig.source.sync(rig.source.overlay(model));
  assert.deepEqual(rig.timers.pending(), [], 'no timer while hidden');
  rig.setVisible(true);
  rig.source.poke();
  await flush();
  assert.equal(rig.calls.detail.length, reads + 1);
});

test('source: control events naming the chat re-read the list once, 200 ms after the last of a burst', async () => {
  const rig = sourceRig();
  rig.source.attach();
  await flush();
  rig.emit({ kind: 'updated', sessionId: SESSION });
  rig.emit({ kind: 'updated', sessionId: SESSION });
  rig.emit({ kind: 'updated', sessionId: 'another_chat' });
  assert.deepEqual(rig.timers.pending().map((t) => t.ms), [200], 'one debounced read; another chat\'s event is ignored');
  rig.timers.fire();
  await flush();
  assert.equal(rig.calls.list.length, 2);
});

test('source: detach unsubscribes and a late list answer is dropped', async () => {
  const rig = sourceRig();
  rig.source.attach();
  rig.source.detach();
  await flush();
  assert.equal(rig.listeners.size, 0);
  assert.equal(rig.calls.changed, 0, 'a list that arrives after detach changes nothing');
});

test('source: Stop goes through stopBackground by helper session and words each outcome', async () => {
  const child = { helperSessionId: 'hs-1' };
  const outcomes = {
    stopped: 'Helper stopped.', stopping: 'Stopping…', already_finished: 'That helper already finished.',
  };
  for (const [outcome, words] of Object.entries(outcomes)) {
    const rig = sourceRig({ stop: (request) => ({ ok: true, outcomes: [{ helperSessionId: request.helperSessionIds[0], outcome }] }) });
    rig.source.attach();
    assert.equal(await rig.source.stopHelper(child), words);
    assert.deepEqual(rig.calls.stop, [{ sessionId: SESSION, helperSessionIds: ['hs-1'] }]);
  }
  const refused = sourceRig({ stop: (request) => ({ ok: true, outcomes: [{ helperSessionId: request.helperSessionIds[0], outcome: 'refused', reason: 'disabled' }] }) });
  assert.equal(await refused.source.stopHelper(child), 'Not stopped: stopping is turned off.');
  const silent = sourceRig({ stop: () => ({ ok: false, reason: 'not_found' }) });
  assert.equal(await silent.source.stopHelper(child), 'Not stopped: no longer running.', 'an answer that names no outcome counts as refused');
  assert.equal(stopOutcomeText({ outcome: 'refused', reason: 'x' }), 'Not stopped: could not be stopped.');
});

test('monitorFromChild: one child, ready for the detail page', () => {
  const child = childFromSession(DETAIL(), null, 5_000);
  const model = monitorFromChild(child);
  assert.deepEqual([model.childCount, model.selectedKey, model.selected === child, model.terminal, model.runningCount], [1, 'session:hs-1', true, false, 1]);
});

// ---- Row 257 Wave 5: the specialist a helper runs as -----------------------

test('the detail shows a specialist chip named by the id part of the stored reference, as text, and none without one', () => {
  const view = require('../renderer/chat/renderer-subagent-monitor-view');
  const page = (extra) => view.renderMonitor(monitorFromChild(childFromSession(DETAIL(extra), null, 5_000)), { page: 'detail' }).body;
  assert.equal(childFromSession(DETAIL({ specialistRef: 'project.reviewer' }), null, 5_000).specialist, 'reviewer');
  assert.match(page({ specialistRef: 'project.reviewer' }), /subagent-detail-chip" title="Runs as the specialist reviewer"><span[^>]*>reviewer<\/span>/);
  assert.doesNotMatch(page({}), /specialist/i);
  assert.doesNotMatch(page({ specialistRef: 'project.<img src=x>' }), /<img/);
});

test('source: a live child takes the specialist of its helper row before any detail arrives', async () => {
  const rig = sourceRig({ helpers: [{ helperSessionId: 'hs-1', workId: 'work-1', state: 'running', specialistRef: 'builtin.explore' }] });
  rig.source.attach();
  await flush();
  const overlaid = rig.source.overlay(BACKGROUND_MODEL());
  assert.deepEqual([overlaid.selected.specialist, overlaid.selected.helperSessionId], ['explore', 'hs-1']);
  rig.source.dispose();
});

test('a helper that started with a copy of the chat shows a Copied chat chip, from its detail or its row', async () => {
  const view = require('../renderer/chat/renderer-subagent-monitor-view');
  const page = (extra) => view.renderMonitor(monitorFromChild(childFromSession(DETAIL(extra), null, 5_000)), { page: 'detail' }).body;
  assert.match(page({ copiedChat: true }), /subagent-detail-chip" title="Started with a copy of this chat"><span[^>]*>Copied chat<\/span>/);
  assert.doesNotMatch(page({}), /Copied chat/);
  const rig = sourceRig({ helpers: [{ helperSessionId: 'hs-1', workId: 'work-1', state: 'running', copiedChat: true }] });
  rig.source.attach();
  await flush();
  assert.equal(rig.source.overlay(BACKGROUND_MODEL()).selected.copiedChat, true);
  rig.source.dispose();
});

// Slice B: the helper's own chat in full, and for a finished foreground helper.

const FULL = (extra = {}) => DETAIL({
  state: 'completed', endedAt: 4_000, answer: 'PARTIAL: ran out.\n\nBody.', partial: true, lastNote: 'note', toolCounts: { read_file: 2 }, stepCount: 9,
  ...extra,
});
const ENTRIES = [
  { kind: 'thought', text: 'hm', ms: 5 }, { kind: 'text', text: 'n'.repeat(3000) },
  { kind: 'tool', call_id: 'c1', tool: 'read_file', display: 'Read File', status: 'completed', input: '{}', output: 'out', output_chars: 9000, hint: { kind: 'lines', start: 1, end: 4 } },
];
const SETTLED_MODEL = (extra = {}) => {
  const child = { key: 'child-1', ordinal: 1, helperId: 'work-1', attemptId: 'att-1', status: 'completed', statusLabel: 'Completed', tone: 'success', success: true,
    terminal: true, authoritative: true, label: 'Delegated', answer: 'saved answer', answerTruncated: false, transcript: [], stepCount: 3, usage: { total_tokens: 1 }, elapsedMs: 77, ...extra };
  return { key: 'call-1', toolCallId: 'call-1', children: [child], selected: child, selectedKey: 'child-1', terminal: true, childCount: 1 };
};
const DONE_ROW = [{ helperSessionId: 'hs-1', workId: 'work-1', toolCallId: 'call-1', ordinal: 1, state: 'completed' }];

function fullRig({ helpers = DONE_ROW, answers, live = false } = {}) {
  const timers = fakeTimers();
  const calls = { detail: [], changed: 0 };
  const flags = { transcript: false };
  const windowRef = { setTimeout: timers.setT, clearTimeout: timers.clearT, jennyShell: { subagentControl: {
    listHelpers: async () => ({ ok: true, helpers }),
    getHelperDetail: async (request) => {
      calls.detail.push(request);
      const next = answers ? answers(request, calls.detail.length) : FULL(request.transcript ? { transcript: ENTRIES, transcriptDropped: 2 } : {});
      return next ? { ok: true, helper: next } : { ok: false, reason: 'unavailable' };
    },
    onChanged: () => () => {},
  } } };
  const source = createSessionSource({ windowRef, getSessionId: () => SESSION, onChange: () => { calls.changed += 1; }, hasLive: () => live, wantsTranscript: () => flags.transcript });
  return { source, calls, timers, flags };
}
const paint = async (rig, model) => { rig.source.sync(rig.source.overlay(model)); await flush(); };

test('childFromSession: partial, failure, note, counts and full entries with their hint', () => {
  const child = childFromSession(FULL({ transcript: ENTRIES, transcriptDropped: 2 }), null, 5_000);
  assert.deepEqual([child.status, child.terminal, child.success, child.tone, child.answer], ['partial', true, false, 'warning', 'PARTIAL: ran out.\n\nBody.']);
  assert.ok(child.statusLabel && child.statusLabel !== 'Completed');
  assert.deepEqual([child.lastNote, child.toolCounts, child.failure, child.readFailed], ['note', { read_file: 2 }, null, false]);
  assert.deepEqual([child.transcriptDropped, child.transcriptDroppedFrom, child.transcript.length, child.transcript[1].text.length], [2, 'start', 3, 3000]);
  const tool = child.transcript[2];
  assert.deepEqual([tool.callId, tool.outputChars, tool.hint], ['c1', 9000, { kind: 'lines', start: 1, end: 4 }]);
  const failed = childFromSession(DETAIL({ state: 'failed', failure: { kind: 'no_model', code: 'CMP-AI-0001', message: 'No model was loaded.', detail: 'x' }, partial: true }));
  assert.deepEqual([failed.status, failed.failure.kind, failed.failure.code], ['failed', 'no_model', 'CMP-AI-0001']);
  const lines = childFromSession(DETAIL({ lastCall: { kind: 'tool', call_id: 'c9', tool: 'grep_search', display: 'Grep', status: 'running', input: '{"pattern":"x"}' } }),
    { key: 'k', transcript: [{ kind: 'text', text: 'from before it moved to the background' }] });
  assert.deepEqual(lines.transcript.map((e) => [e.tool, e.status, e.input]), [['read_file', 'completed', ''], ['grep_search', 'running', '{"pattern":"x"}']], 'its own steps, the newest call in full');
});

test('source: a settled foreground helper is read once, and again only when Transcript is opened', async () => {
  const rig = fullRig();
  rig.source.attach();
  await flush();
  const model = SETTLED_MODEL();
  for (let i = 0; i < 3; i += 1) await paint(rig, model);
  assert.deepEqual(rig.calls.detail, [{ sessionId: SESSION, helperSessionId: 'hs-1' }]);
  assert.deepEqual(rig.timers.pending(), [], 'a settled helper is not polled');
  const before = rig.source.overlay(model).selected;
  assert.deepEqual([before.status, before.tone, before.answer, before.stepCount, before.elapsedMs, before.usage.total_tokens, before.label],
    ['partial', 'warning', 'PARTIAL: ran out.\n\nBody.', 9, 77, 15, 'Delegated']);
  assert.equal(before.prompt, childFromSession(FULL()).prompt, 'the task comes from its own chat');
  assert.equal(before.source, undefined, 'the saved report still speaks');
  rig.flags.transcript = true;
  for (let i = 0; i < 3; i += 1) await paint(rig, model);
  assert.deepEqual(rig.calls.detail.slice(1), [{ sessionId: SESSION, helperSessionId: 'hs-1', transcript: true }]);
  assert.equal(rig.source.overlay(model).selected.transcript.length, 3);
  rig.flags.transcript = false;
  await paint(rig, model);
  rig.source.poke();
  await flush();
  assert.equal(rig.source.overlay(model).selected.transcript.length, 3, 'a read without it keeps the one held');
  rig.source.dispose();
});

test('source: a running helper\'s Now moves on after its Transcript was visited', async () => {
  const call = (id) => ({ kind: 'tool', call_id: id, tool: 'read_file', display: 'Read File', status: 'running', input: `{"path":"${id}.js"}` });
  let reads = 0;
  const rig = fullRig({ helpers: [{ ...DONE_ROW[0], state: 'running' }], answers: (request) => { reads += 1; return DETAIL({ stepCount: reads, lastCall: call(`c${reads}`), ...(request.transcript ? { transcript: [call('c1')], transcriptDropped: 0 } : {}) }); } });
  rig.source.attach();
  await flush();
  const model = SETTLED_MODEL({ status: 'background', authoritative: true });
  rig.flags.transcript = true;
  await paint(rig, model);
  assert.equal(rig.source.overlay(model).selected.transcript.length, 1);
  rig.flags.transcript = false;
  rig.source.poke();
  await flush();
  assert.equal(rig.source.overlay(model).selected.transcript.at(-1).callId, `c${reads}`);
  assert.ok(reads > 1);
  rig.source.dispose();
});

test('source: a transcript that could not be read is said on its tab, with Try again; the Overview stays whole', async () => {
  let works = false;
  const rig = fullRig({ answers: (request) => (request.transcript && !works ? null : FULL(request.transcript ? { transcript: ENTRIES, transcriptDropped: 0 } : {})) });
  rig.source.attach();
  await flush();
  const model = SETTLED_MODEL();
  await paint(rig, model);
  rig.flags.transcript = true;
  for (let i = 0; i < 3; i += 1) await paint(rig, model);
  assert.equal(rig.calls.detail.length, 2, 'asked once');
  assert.equal(rig.source.overlay(model).selected.readFailed, true);
  rig.flags.transcript = false;
  assert.ok(!rig.source.overlay(model).selected.readFailed);
  rig.flags.transcript = true;
  works = true;
  rig.source.retry();
  await flush();
  const child = rig.source.overlay(model).selected;
  assert.deepEqual([Boolean(child.readFailed), child.transcript.length], [false, 3]);
  rig.source.dispose();
});

test('source: a foreground helper whose chat was cleared says so and keeps the steps its report saved', async () => {
  const rig = fullRig({ answers: () => FULL({ pruned: true, attempt: 2, transcript: ENTRIES.slice(1, 2) }) });
  rig.source.attach();
  await flush();
  rig.flags.transcript = true;
  const model = SETTLED_MODEL({ transcript: [{ kind: 'text', text: 'saved' }] });
  await paint(rig, model);
  const child = rig.source.overlay(model).selected;
  assert.deepEqual([child.pruned, child.attempt, child.transcript[0].text], [true, 2, 'saved']);
  rig.source.dispose();
});

test('source: a running foreground helper is never read; it is read once when it settles', async () => {
  const rig = fullRig({ live: true });
  rig.source.attach();
  await flush();
  const running = SETTLED_MODEL({ status: 'running', terminal: false, authoritative: false });
  await paint(rig, running);
  assert.equal(rig.calls.detail.length, 0);
  await paint(rig, SETTLED_MODEL());
  await paint(rig, SETTLED_MODEL());
  assert.equal(rig.calls.detail.length, 1);
  rig.source.dispose();
});

test('source: a helper gone from the list or opened as a chat keeps the saved report and is not read', async () => {
  for (const helpers of [[], [{ ...DONE_ROW[0], state: 'promoted' }]]) {
    const rig = fullRig({ helpers });
    rig.source.attach();
    await flush();
    const model = SETTLED_MODEL();
    await paint(rig, model);
    assert.equal(rig.calls.detail.length, 0);
    assert.strictEqual(rig.source.overlay(model), model);
    rig.source.dispose();
  }
});

test('source: empty session fields never blank the saved report', async () => {
  const rig = fullRig({ answers: () => DETAIL({ state: 'completed', endedAt: 4_000, answer: null, lastNote: '', toolCounts: {}, stepCount: 0, steps: [], failure: null }) });
  rig.source.attach();
  await flush();
  const model = SETTLED_MODEL({ answerTruncated: true, failure: { kind: 'error' }, lastNote: 'saved note', toolCounts: { a: 1 }, transcript: [{ kind: 'text', text: 'saved' }] });
  await paint(rig, model);
  const child = rig.source.overlay(model).selected;
  assert.deepEqual([child.status, child.answer, child.answerTruncated, child.failure, child.lastNote, child.toolCounts, child.stepCount, child.transcript],
    ['completed', 'saved answer', true, { kind: 'error' }, 'saved note', { a: 1 }, 3, [{ kind: 'text', text: 'saved' }]]);
  rig.source.dispose();
});

test('source: a failed read sets readFailed once, is not retried on its own, and retry() reads again', async () => {
  let works = false;
  const rig = fullRig({ answers: () => (works ? FULL() : null) });
  rig.source.attach();
  await flush();
  const model = SETTLED_MODEL();
  await paint(rig, model);
  const changed = rig.calls.changed;
  for (let i = 0; i < 3; i += 1) await paint(rig, model);
  rig.source.poke();
  await flush();
  assert.equal(rig.calls.detail.length, 1);
  assert.equal(rig.calls.changed, changed);
  assert.deepEqual(rig.timers.pending(), []);
  assert.deepEqual([rig.source.overlay(model).selected.readFailed, rig.source.overlay(model).selected.answer], [true, 'saved answer']);
  works = true;
  rig.source.retry();
  await flush();
  assert.equal(rig.calls.detail.length, 2);
  assert.ok(!rig.source.overlay(model).selected.readFailed);
  assert.equal(rig.source.overlay(model).selected.lastNote, 'note');
  rig.source.dispose();
});

test('JB-329: a helper paused by a restart is not polled; its next read after an event starts the polling again', async () => {
  let state = 'restart_paused';
  const rig = fullRig({ helpers: [{ helperSessionId: 'hs-1', workId: 'work-1', state: 'restart_paused' }], answers: () => DETAIL({ state }) });
  rig.source.attach();
  await flush();
  rig.source.sync({ selected: { source: 'session', helperSessionId: 'hs-1' } });
  await flush();
  assert.equal(rig.calls.detail.length, 1);
  assert.deepEqual(rig.timers.pending(), [], 'nothing changes without an event');
  state = 'running';
  rig.source.poke(); // the read an event or a shown pane causes
  await flush();
  assert.equal(rig.timers.pending().length, 1);
  rig.source.dispose();
});
