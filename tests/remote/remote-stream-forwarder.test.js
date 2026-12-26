'use strict';

// Covers the stream forwarder: allowlisted events, visibility cache, session_gone, wrapped single-slot hooks and clean stop.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { createStreamForwarder } = require('../../services/remote/remote-stream-forwarder');
const { createSessionAccess } = require('../../services/remote/remote-session-access');

function createFakes({ visible = ['s1'] } = {}) {
  const visibleSet = new Set(visible);
  const backend = new EventEmitter();
  backend.emitSessionsChanged = undefined;
  backend.onParkedApprovalsChanged = undefined;
  const calls = [];
  const eventBus = {
    publish: (type, payload, options) => calls.push({ kind: 'publish', type, payload, options }),
    publishDelta: (arg) => calls.push({ kind: 'delta', arg }),
    flushDeltas: (streamId) => calls.push({ kind: 'flush', streamId }),
    // One phone is listening unless a test says otherwise.
    streamCount: () => 1,
  };
  const sessionAccess = { isVisible: (id) => visibleSet.has(id) };
  const clock = { t: 1000 };
  return { backend, calls, eventBus, sessionAccess, visibleSet, clock, now: () => clock.t };
}

function make(fakes, extra = {}) {
  return createStreamForwarder({
    backendService: fakes.backend, sessionAccess: fakes.sessionAccess, eventBus: fakes.eventBus, now: fakes.now, ...extra,
  });
}

const EVENT = { sessionId: 's1', streamId: 'st1', turnId: 'tu1' };

test('start subscribes one chat-stream listener and stop removes exactly that listener', () => {
  const fakes = createFakes();
  const forwarder = make(fakes);
  assert.equal(forwarder.isRunning(), false);
  assert.equal(Object.isFrozen(forwarder), true);
  forwarder.start();
  forwarder.start();
  assert.equal(forwarder.isRunning(), true);
  assert.equal(fakes.backend.listenerCount('chat-stream'), 1);
  const foreign = () => {};
  fakes.backend.on('chat-stream', foreign);
  forwarder.stop();
  assert.equal(forwarder.isRunning(), false);
  assert.deepEqual(fakes.backend.listeners('chat-stream'), [foreign]);
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'started' });
  assert.equal(fakes.calls.length, 0);
});

test('a started event is published after the stream deltas are flushed', () => {
  const fakes = createFakes();
  make(fakes).start();
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'started', model: 'm' });
  assert.deepEqual(fakes.calls, [
    { kind: 'flush', streamId: 'st1' },
    { kind: 'publish', type: 'turn_started', payload: { stream_id: 'st1', turn_id: 'tu1' }, options: { sessionId: 's1', ephemeral: false } },
  ]);
});

test('a delta goes to publishDelta with its channel and is not flushed first', () => {
  const fakes = createFakes();
  make(fakes).start();
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'delta', channel: 'response', content: 'hello' });
  assert.deepEqual(fakes.calls, [{ kind: 'delta', arg: { sessionId: 's1', streamId: 'st1', channel: 'text', text: 'hello' } }]);
});

test('v1.1: no delta work with no phone listening; text and thinking deltas both forward while a phone listens', () => {
  const fakes = createFakes();
  let streams = 0;
  fakes.eventBus.streamCount = () => streams;
  make(fakes).start();
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'delta', channel: 'response', content: 'nobody' });
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'delta', channel: 'reasoning', reasoning: { entriesDelta: [{ append: 'quiet' }] } });
  assert.deepEqual(fakes.calls, []);
  streams = 1;
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'delta', channel: 'reasoning', reasoning: { entriesDelta: [{ append: 'hmm' }] } });
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'delta', channel: 'response', content: 'seen' });
  assert.deepEqual(fakes.calls, [
    { kind: 'delta', arg: { sessionId: 's1', streamId: 'st1', channel: 'thinking', text: 'hmm' } },
    { kind: 'delta', arg: { sessionId: 's1', streamId: 'st1', channel: 'text', text: 'seen' } },
  ]);
});

test('events for a chat that is not visible are dropped and publish nothing', () => {
  const fakes = createFakes({ visible: [] });
  make(fakes).start();
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'started' });
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'delta', channel: 'response', content: 'x' });
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'complete' });
  assert.deepEqual(fakes.calls, []);
});

test('events outside the allowlist and malformed events publish nothing and never throw', () => {
  const fakes = createFakes();
  make(fakes).start();
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'tool_output_chunk', content: 'secret' });
  fakes.backend.emit('chat-stream', null);
  fakes.backend.emit('chat-stream', 'text');
  assert.deepEqual(fakes.calls, []);
});

test('a throwing bus is swallowed and the event is dropped', () => {
  const fakes = createFakes();
  fakes.eventBus.publish = () => { throw new Error('bus down'); };
  const forwarder = make(fakes);
  forwarder.start();
  assert.equal(fakes.backend.emit('chat-stream', { ...EVENT, type: 'complete' }), true);
  assert.equal(forwarder.isRunning(), true);
});

test('lockdown turned on mid-stream gives one session_gone and then silence', () => {
  const fakes = createFakes();
  make(fakes).start();
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'started' });
  fakes.calls.length = 0;
  fakes.visibleSet.delete('s1');
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'delta', channel: 'response', content: 'still cached' });
  assert.equal(fakes.calls.length, 1, 'inside the one-second cache the old answer stands');
  fakes.calls.length = 0;
  fakes.clock.t += 1500;
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'delta', channel: 'response', content: 'x' });
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'tool_use', callId: 'c', toolName: 't', status: 'approved' });
  fakes.clock.t += 5000;
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'complete' });
  assert.deepEqual(fakes.calls, [
    { kind: 'publish', type: 'session_gone', payload: { session_id: 's1' }, options: { sessionId: 's1', ephemeral: false } },
  ]);
});

const gone = (id) => ({ kind: 'publish', type: 'session_gone', payload: { session_id: id }, options: { sessionId: id, ephemeral: false } });

test('a lockdown, archive or delete on Desktop sends session_gone at once, with no cache wait, then silence', async () => {
  const fakes = createFakes({ visible: ['s1', 's2', 's3', 's4'] });
  fakes.backend.setSessionPreferences = async (id, prefs) => { if (prefs.lockdown) fakes.visibleSet.delete(id); return { id }; };
  fakes.backend.setSessionMeta = async (id, meta) => { if (meta.archived_at) fakes.visibleSet.delete(id); return { id }; };
  fakes.backend.deleteSession = async (id) => { fakes.visibleSet.delete(id); return { deleted: true }; };
  const forwarder = make(fakes);
  forwarder.start();
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'started' });
  fakes.calls.length = 0;
  assert.deepEqual(await fakes.backend.setSessionPreferences('s1', { lockdown: true }), { id: 's1' });
  await fakes.backend.setSessionMeta('s2', { archived_at: '2026-12-09T10:00:00Z' });
  assert.deepEqual(await fakes.backend.deleteSession('s3'), { deleted: true });
  await fakes.backend.setSessionPreferences('s4', { run_mode: 'plan' });
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'delta', channel: 'response', content: 'x' });
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'complete' });
  assert.deepEqual(fakes.calls, [gone('s1'), gone('s2'), gone('s3')]);
  forwarder.stop();
  await fakes.backend.deleteSession('s4');
  assert.equal(fakes.calls.length, 3, 'a wrapper left behind after stop publishes nothing');
});

test('an event during the change is checked afresh and session_gone is sent once; a failed change still ends', async () => {
  const fakes = createFakes();
  fakes.backend.setSessionPreferences = async (id, prefs) => {
    if (prefs.fail) throw new Error('write failed');
    fakes.visibleSet.delete(id);
    await null;
    fakes.backend.emit('chat-stream', { ...EVENT, type: 'delta', channel: 'response', content: 'between' });
    return true;
  };
  make(fakes).start();
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'started' });
  fakes.calls.length = 0;
  await assert.rejects(fakes.backend.setSessionPreferences('s1', { fail: true }), /write failed/);
  assert.deepEqual(fakes.calls, []);
  await fakes.backend.setSessionPreferences('s1', { lockdown: true });
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'complete' });
  assert.deepEqual(fakes.calls, [gone('s1')]);
});

test('a sessions_changed signal re-checks its chats at once; stop restores an inherited method', () => {
  class Backend extends EventEmitter { deleteSession() { return true; } }
  const fakes = createFakes();
  fakes.backend = new Backend();
  const forwarder = make(fakes);
  forwarder.start();
  assert.equal(Object.prototype.hasOwnProperty.call(fakes.backend, 'deleteSession'), true);
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'started' });
  fakes.calls.length = 0;
  fakes.visibleSet.delete('s1');
  fakes.backend.emitSessionsChanged({ session_ids: ['s1'] });
  assert.deepEqual(fakes.calls, [gone('s1')]);
  forwarder.stop();
  assert.equal(Object.prototype.hasOwnProperty.call(fakes.backend, 'deleteSession'), false);
  assert.equal(fakes.backend.deleteSession(), true);
});

test('a chat that becomes visible again is forwarded again', () => {
  const fakes = createFakes();
  make(fakes).start();
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'started' });
  fakes.visibleSet.delete('s1');
  fakes.clock.t += 2000;
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'complete' });
  fakes.visibleSet.add('s1');
  fakes.clock.t += 2000;
  fakes.calls.length = 0;
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'complete' });
  assert.equal(fakes.calls.at(-1).type, 'turn_finished');
});

test('the visibility answer is cached for one second per chat', () => {
  const fakes = createFakes();
  let lookups = 0;
  fakes.sessionAccess.isVisible = (id) => { lookups += 1; return fakes.visibleSet.has(id); };
  make(fakes).start();
  for (let i = 0; i < 5; i += 1) fakes.backend.emit('chat-stream', { ...EVENT, type: 'message_updated' });
  assert.equal(lookups, 1);
  fakes.clock.t += 1001;
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'message_updated' });
  assert.equal(lookups, 2);
});

test('the published payloads carry no extra fields from the source event', () => {
  const fakes = createFakes();
  make(fakes).start();
  fakes.backend.emit('chat-stream', {
    ...EVENT, type: 'tool_approval_needed', input: { command: 'rm' }, exactApproval: { sha256: 'a' }, api_key: 'sk-secret', assetPath: 'C:\\a',
  });
  const published = fakes.calls.find((call) => call.kind === 'publish');
  assert.deepEqual(published.payload, { stream_id: 'st1' });
  assert.equal(JSON.stringify(fakes.calls).includes('secret'), false);
});

test('row 277: a card or question answered on the PC reaches the phone at once, marked as an answer', () => {
  const answered = (event) => {
    const fakes = createFakes();
    make(fakes).start();
    fakes.backend.emit('chat-stream', { ...EVENT, ...event });
    return fakes.calls.filter((call) => call.type === 'pending_changed').map((call) => call.payload);
  };
  for (const status of ['approved', 'denied', 'cancelled', 'timeout']) {
    assert.deepEqual(answered({ type: 'tool_use', callId: 'c1', approvalId: 'a1', status }), [{ stream_id: 'st1', answered: true }], status);
  }
  assert.equal(answered({ type: 'tool_result', callId: 'c1', toolName: 'ask_user' }).length, 1);
  // The card appearing, its step running, and a step that never asked are not answers.
  for (const event of [
    { type: 'tool_use', approvalId: 'a1', status: 'pending_approval' }, { type: 'tool_use', approvalId: 'a1', status: 'running' },
    { type: 'tool_use', status: 'approved' }, { type: 'tool_result', toolName: 'read_file' },
    // Full Auto or a rule answered: no phone ever had a card, and there can be many of these a minute.
    { type: 'tool_use', approvalId: 'a1', status: 'approved', answeredWithoutCard: true },
  ]) assert.deepEqual(answered({ callId: 'c1', ...event }), [], JSON.stringify(event));
});

test('row 277: text the turn took back is announced after its deltas, and a reset that erases nothing is not', () => {
  const fakes = createFakes();
  make(fakes).start();
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'stream_reset', discard_scope: 'none', reason: 'tool_continuation' });
  assert.deepEqual(fakes.calls, []);
  for (const scope of ['all', 'live_slice']) fakes.backend.emit('chat-stream', { ...EVENT, type: 'stream_reset', discard_scope: scope });
  assert.deepEqual(fakes.calls.map((call) => call.type || call.kind), ['flush', 'draft_discarded', 'flush', 'draft_discarded']);
  assert.deepEqual(fakes.calls[1].payload, { stream_id: 'st1' });
});

test('emitSessionsChanged is wrapped: previous first, then a filtered sessions_changed', () => {
  const fakes = createFakes({ visible: ['s1', 's2'] });
  const order = [];
  const previous = function previousHook(event) { order.push(['previous', event]); return 'prev-result'; };
  fakes.backend.emitSessionsChanged = previous;
  fakes.eventBus.publish = (type, payload) => order.push(['publish', type, payload]);
  const forwarder = make(fakes);
  forwarder.start();
  assert.notEqual(fakes.backend.emitSessionsChanged, previous);
  const ids = ['s1', 's2', 'hidden', ...Array.from({ length: 30 }, (_, i) => `x${i}`)];
  const result = fakes.backend.emitSessionsChanged({ session_ids: ids, projects_changed: true });
  assert.equal(result, 'prev-result');
  assert.equal(order[0][0], 'previous');
  assert.deepEqual(order[1], ['publish', 'sessions_changed', { session_ids: ['s1', 's2'] }]);
  forwarder.stop();
  assert.equal(fakes.backend.emitSessionsChanged, previous);
});

test('emitSessionsChanged with no visible id publishes nothing, and a throwing previous hook still publishes', () => {
  const fakes = createFakes({ visible: ['s1'] });
  fakes.backend.emitSessionsChanged = () => { throw new Error('previous failed'); };
  const published = [];
  fakes.eventBus.publish = (type, payload) => published.push([type, payload]);
  make(fakes).start();
  assert.throws(() => fakes.backend.emitSessionsChanged({ session_ids: ['s1'] }), /previous failed/);
  assert.deepEqual(published, [['sessions_changed', { session_ids: ['s1'] }]]);
  published.length = 0;
  assert.throws(() => fakes.backend.emitSessionsChanged({ session_ids: ['nope'] }));
  assert.deepEqual(published, []);
});

test('onParkedApprovalsChanged is wrapped and publishes pending_changed per visible chat', () => {
  const fakes = createFakes({ visible: ['s1', 's2'] });
  const seen = [];
  const previous = (ids) => seen.push(ids);
  fakes.backend.onParkedApprovalsChanged = previous;
  const forwarder = make(fakes);
  forwarder.start();
  fakes.backend.onParkedApprovalsChanged(['s1', 'hidden', 's2']);
  assert.deepEqual(seen, [['s1', 'hidden', 's2']]);
  const published = fakes.calls.filter((call) => call.kind === 'publish');
  assert.deepEqual(published.map((call) => [call.type, call.options.sessionId]), [['pending_changed', 's1'], ['pending_changed', 's2']]);
  forwarder.stop();
  assert.equal(fakes.backend.onParkedApprovalsChanged, previous);
});

test('stop leaves a hook alone when another wrapper replaced ours', () => {
  const fakes = createFakes();
  const forwarder = make(fakes);
  forwarder.start();
  const later = () => 'later';
  fakes.backend.emitSessionsChanged = later;
  fakes.backend.onParkedApprovalsChanged = later;
  forwarder.stop();
  assert.equal(fakes.backend.emitSessionsChanged, later);
  assert.equal(fakes.backend.onParkedApprovalsChanged, later);
});

test('a hook with no previous function is restored to its empty state', () => {
  const fakes = createFakes();
  const forwarder = make(fakes);
  forwarder.start();
  assert.equal(typeof fakes.backend.emitSessionsChanged, 'function');
  forwarder.stop();
  assert.equal(fakes.backend.emitSessionsChanged, undefined);
  assert.equal(fakes.backend.onParkedApprovalsChanged, undefined);
});

test('a wrapper called after stop only passes through to the previous function', () => {
  const fakes = createFakes();
  const seen = [];
  fakes.backend.emitSessionsChanged = (event) => seen.push(event);
  const forwarder = make(fakes);
  forwarder.start();
  const wrapper = fakes.backend.emitSessionsChanged;
  forwarder.stop();
  wrapper({ session_ids: ['s1'] });
  assert.equal(seen.length, 1);
  assert.deepEqual(fakes.calls, []);
});

test('the constructor needs its three dependencies', () => {
  assert.throws(() => createStreamForwarder({}), TypeError);
});

test('row 257: a stream event for a helper session is never forwarded; the ordinary chat still is', () => {
  const rows = new Map([
    ['s1', { id: 's1', title: 'Chat' }],
    ['h1', { id: 'h1', title: 'Helper', session_type: 'helper' }],
  ]);
  const fakes = createFakes();
  fakes.backend.sessionStore = { getSessionSummary: (id) => rows.get(id) || null, listSessions: () => [...rows.values()] };
  fakes.backend.featureFlags = {};
  fakes.sessionAccess = createSessionAccess({ backendService: fakes.backend, lockdownGate: () => false });
  make(fakes).start();
  fakes.backend.emit('chat-stream', { sessionId: 'h1', streamId: 'sth', turnId: 'tuh', type: 'started', model: 'm' });
  fakes.backend.emit('chat-stream', { sessionId: 'h1', streamId: 'sth', turnId: 'tuh', type: 'delta', channel: 'response', content: 'secret' });
  assert.deepEqual(fakes.calls.filter((call) => call.kind !== 'flush'), [], 'nothing for the helper');
  fakes.backend.emit('chat-stream', { ...EVENT, type: 'started', model: 'm' });
  assert.equal(fakes.calls.filter((call) => call.kind === 'publish').length, 1, 'the ordinary chat is delivered');
});
