'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createBackgroundList, outcomeLine } = require('../renderer/chat/renderer-subagent-background-list');

const tick = () => new Promise((resolve) => setImmediate(resolve));

function harness(t, { stopAnswer, confirm } = {}) {
  const dom = new JSDOM('<div></div>');
  t.after(() => dom.window.close());
  const document = dom.window.document;
  const calls = { list: [], stop: [] };
  const session = { id: 'chat_1' };
  const control = {
    async listBackground(request) { calls.list.push(request); return { ok: true, helpers: [] }; },
    async stopBackground(request) {
      calls.stop.push(request);
      return typeof stopAnswer === 'function' ? stopAnswer(request) : stopAnswer;
    },
  };
  const windowRef = { jennyShell: { subagentControl: control }, document };
  const list = createBackgroundList({ windowRef, getSessionId: () => session.id, confirm });
  return { document, calls, control, list, session };
}

test('bulk Stop requires confirmation and binds the ids shown before the dialog opened', async t => {
  const ids = ['one', 'two'];
  let accepted = false;
  const h = harness(t, { confirm: async () => { ids.push('later'); return accepted; } });
  await h.list.stopAll(ids);
  assert.equal(h.calls.stop.length, 0);
  accepted = true;
  await h.list.stopAll(ids);
  assert.deepEqual(h.calls.stop[0].helperSessionIds, ['one', 'two', 'later']);
});

test('the outcome line counts every outcome and names why a stop was refused', () => {
  assert.equal(outcomeLine([
    { outcome: 'stopped' }, { outcome: 'stopped' }, { outcome: 'already_finished' }, { outcome: 'refused', reason: 'disabled' },
  ]), '2 stopped, 1 already finished, 1 not stopped: stopping is turned off.');
  assert.equal(outcomeLine([{ outcome: 'refused', reason: 'not_found' }, { outcome: 'refused', reason: 'disabled' }, { outcome: 'refused', reason: 'weird' }, { outcome: 'refused', reason: 'weird' }]),
    '1 not stopped: no longer running, 1 not stopped: stopping is turned off, 2 not stopped: could not be stopped.');
  assert.equal(outcomeLine([{ outcome: 'stopping' }]), '1 stopping.');
});

// --- Background on a running foreground helper (promote) -------------------------------------------------------

const view = require('../renderer/chat/renderer-subagent-monitor-view');
const modelUtils = require('../renderer/chat/renderer-subagent-monitor-model');

function detailBody(child, promotions) {
  const model = modelUtils.buildMonitorViewModel({ terminal: { kind: 'batch', report: { status: 'completed', tasks: [{ task_id: 'a', label: 'Survey', status: 'completed', summary: 'S' }] } }, key: 'call-1' });
  model.selected = { ...model.selected, ...child };
  const parts = view.renderMonitor(model, { page: 'detail', promotions });
  return parts.header + parts.body; // the page's actions are in its header
}

test('the detail page offers Background only for a running helper that has a controlRef and may move', () => {
  const running = { terminal: false, status: 'running', controlRef: 'ref-1', canPromote: true };
  assert.match(detailBody(running), /<button[^>]*data-subagent-promote="a"[^>]*>Background<\/button>/);
  assert.match(detailBody(running), /title="Keep this helper running in the background"/);
  assert.doesNotMatch(detailBody({ ...running, controlRef: '' }), /data-subagent-promote/, 'no controlRef: nothing to promote');
  assert.doesNotMatch(detailBody({ ...running, canPromote: false }), /data-subagent-promote/, 'background switch off: no Background button');
  assert.doesNotMatch(detailBody({ ...running, canPromote: undefined }), /data-subagent-promote/, 'no live control answer: no Background button');
  assert.doesNotMatch(detailBody({ ...running, terminal: true }), /data-subagent-promote/);
  assert.doesNotMatch(detailBody({ ...running, status: 'background' }), /data-subagent-promote/, 'already in the background');
  assert.match(detailBody(running, new Map([['a', { pending: true }]])), /<button[^>]*disabled[^>]*data-subagent-promote="a"|<button[^>]*data-subagent-promote="a"[^>]*disabled/);
  const refused = detailBody(running, new Map([['a', { reason: 'already_settled' }]]));
  assert.doesNotMatch(refused, /<button[^>]*data-subagent-promote[^>]*disabled/, 'a refusal re-enables it');
  const copy = (reason) => detailBody(running, new Map([['a', { reason }]])).match(/<button[^>]*title="([^"]*)"[^>]*data-subagent-promote/)?.[1];
  assert.equal(copy('already_settled'), 'This helper can no longer be moved to the background.');
  assert.equal(copy('not_found'), 'This helper can no longer be moved to the background.');
  assert.equal(copy('unavailable'), 'Background helpers are not available here.');
  assert.equal(copy('disabled'), 'Background helpers are not available here.');
  assert.equal(copy('invalid'), 'This helper could not be moved to the background.');
  assert.equal(copy('something_new'), 'This helper could not be moved to the background.');
});

test('promote is disabled while pending, and a refusal re-enables it with the reason', async (t) => {
  const h = harness(t);
  let answer = { ok: false, status: 'rejected', reason: 'already_settled' };
  const seen = [];
  h.control.promote = async (request) => { seen.push(request); return answer; };
  const states = [];
  const repaint = () => states.push(h.list.promotions.get('a'));
  const child = { controlRef: 'ref-1' };
  await h.list.promote('a', child, 'chat_1', repaint);
  assert.deepEqual(seen, [{ sessionId: 'chat_1', controlRef: 'ref-1' }]);
  assert.deepEqual(states, [{ pending: true }, { reason: 'already_settled' }]);
  answer = { ok: true, status: 'detached' };
  await h.list.promote('a', child, 'chat_1', repaint);
  assert.deepEqual(h.list.promotions.get('a'), { done: true }, 'accepted: stays disabled until the helper shows as background');
  await h.list.promote('a', child, 'chat_1', repaint);
  assert.equal(seen.length, 2, 'no second call once accepted');
});

// --- Headless: the Helpers list page renders the rows; this keeps Stop, bulk Stop and each helper's outcome ----------

function headlessRig(t, { stopAnswer, confirm = async () => true } = {}) {
  const h = harness(t, { stopAnswer, confirm });
  const events = { changed: 0, settled: 0 };
  const actions = createBackgroundList({
    windowRef: { jennyShell: { subagentControl: h.control }, document: h.document }, documentRef: h.document, getSessionId: () => 'chat_1',
    confirm, onChange: () => { events.changed += 1; }, onSettled: () => { events.settled += 1; },
  });
  return { ...h, actions, events };
}

test('headless: no section and no list read, and bulk Stop sends exactly the ids the page shows', async (t) => {
  const r = headlessRig(t, { stopAnswer: { ok: true, outcomes: [{ helperSessionId: 'h1', outcome: 'stopped' }, { helperSessionId: 'h2', outcome: 'stopped' }] } });
  await r.actions.stopAll(['h1', 'h2']);
  assert.deepEqual(r.calls.stop, [{ sessionId: 'chat_1', helperSessionIds: ['h1', 'h2'] }]);
  assert.equal(r.events.settled, 1, 'the page is asked to read its own list again');
  assert.equal(r.calls.list.length, 0, 'no listBackground read after a stop in headless mode');
});

test('headless: each helper keeps its own outcome; pending reads Stopping, a refusal keeps its reason, and an unnamed id is refused', async (t) => {
  let release;
  const r = headlessRig(t, { stopAnswer: () => new Promise((resolve) => { release = resolve; }) });
  const done = r.actions.stop(['h1', 'h2', 'h3']);
  await tick();
  assert.deepEqual([...r.actions.outcomes().values()].map((entry) => entry.outcome), ['stopping', 'stopping', 'stopping'], 'never Stopped before the backend answered');
  assert.equal(r.actions.busy(), true);
  release({ ok: true, outcomes: [{ helperSessionId: 'h1', outcome: 'stopped' }, { helperSessionId: 'h2', outcome: 'already_finished' }, { helperSessionId: 'h3', outcome: 'refused', reason: 'disabled' }] });
  await done;
  assert.deepEqual([...r.actions.outcomes()].map(([id, entry]) => [id, entry.outcome, entry.reason]), [['h1', 'stopped', undefined], ['h2', 'already_finished', undefined], ['h3', 'refused', 'disabled']]);
  assert.equal(r.actions.summary(), '1 stopped, 1 already finished, 1 not stopped: stopping is turned off.');
  assert.equal(r.actions.busy(), false);
  const silent = headlessRig(t, { stopAnswer: { ok: false, reason: 'disabled', outcomes: [] } });
  await silent.actions.stop(['x']);
  assert.deepEqual([silent.actions.outcomes().get('x').outcome, silent.actions.outcomes().get('x').reason], ['refused', 'disabled']);
});

test('headless: an outcome survives the read the stop caused, then goes at the next read without that helper live', async (t) => {
  const r = headlessRig(t, { stopAnswer: { ok: true, outcomes: [{ helperSessionId: 'h1', outcome: 'stopped' }, { helperSessionId: 'h2', outcome: 'refused', reason: 'not_found' }] } });
  await r.actions.stop(['h1', 'h2']);
  r.actions.pruneOutcomes(() => false); // the read the stop caused
  assert.equal(r.actions.outcomes().size, 2);
  r.actions.pruneOutcomes((id) => id === 'h2'); // the next read: h2 is still live
  assert.deepEqual([...r.actions.outcomes().keys()], ['h2']);
  r.actions.pruneOutcomes(() => false);
  assert.equal(r.actions.outcomes().size, 0);
  assert.equal(r.actions.summary(), '', 'the summary goes with the last outcome');
});

test('JB-332: an answer for a chat the owner left says nothing in the next chat, and its Stop is not sent there', async t => {
  let answer;
  const h = harness(t, { stopAnswer: () => new Promise((resolve) => { answer = resolve; }), confirm: async () => { h.session.id = 'chat_3'; return true; } });
  const stopping = h.list.stop(['one']);
  await tick();
  h.session.id = 'chat_2';
  answer({ ok: true, outcomes: [{ helperSessionId: 'one', outcome: 'stopped' }] });
  await stopping;
  assert.deepEqual([h.list.summary(), h.list.outcomes().size, h.list.busy()], ['', 0, false]);
  await h.list.stopAll(['two', 'three']);
  assert.equal(h.calls.stop.length, 1, 'the confirm belonged to chat_2');
});

test('JB-332: kept Background answers are bounded', async t => {
  const h = harness(t);
  h.control.promote = async () => ({ ok: true });
  for (let n = 0; n < 80; n += 1) await h.list.promote(`k${n}`, { controlRef: 'r' }, 'chat_1', () => {});
  assert.equal(h.list.promotions.size, 64);
  assert.deepEqual(h.list.promotions.get('k79'), { done: true });
});
