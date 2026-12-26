'use strict';

// The Remote Control SSE event bus: stream cap, replay and resync, per-device revoke, delta coalescing.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');

const { createRemoteEventBus } = require('../../services/remote/remote-event-bus');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');

class FakeResponse extends EventEmitter {
  constructor() {
    super();
    this.frames = [];
    this.writableLength = 0;
    this.destroyed = false;
    this.writableEnded = false;
  }

  setHeader() {}
  writeHead() {}
  write(frame) { this.frames.push(frame); return true; }
  end() { this.writableEnded = true; this.emit('close'); }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
  }

  events() {
    return this.frames.filter((frame) => frame.startsWith('id:')).map((frame) => {
      const data = frame.split('\n').find((line) => line.startsWith('data: '));
      return JSON.parse(data.slice(6));
    });
  }
}

// A manual clock and timer queue so coalescing never waits on real time.
function clock() {
  const state = { time: 1000, timers: [], nextId: 1 };
  return {
    state,
    now: () => state.time,
    setTimer: (fn, ms) => {
      const timer = { id: state.nextId++, fn, at: state.time + ms };
      state.timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { state.timers = state.timers.filter((entry) => entry !== timer); },
    advance(ms) {
      state.time += ms;
      for (const timer of state.timers.filter((entry) => entry.at <= state.time)) {
        state.timers = state.timers.filter((entry) => entry !== timer);
        timer.fn();
      }
    },
  };
}

function setup(options = {}) {
  const time = clock();
  const bus = createRemoteEventBus({
    bootEpoch: 'boot1', now: time.now, setTimer: time.setTimer, clearTimer: time.clearTimer, isVisibleSession: () => true, ...options,
  });
  return { bus, time };
}

function join(bus, deviceId = 'rdev_a', lastEventId = '') {
  const response = new FakeResponse();
  const result = bus.subscribe({ response, deviceId, lastEventId });
  return { response, result };
}

test('createRemoteEventBus needs a valid boot epoch and returns a frozen surface', () => {
  assert.throws(() => createRemoteEventBus({}), /invalid_boot_epoch/);
  assert.throws(() => createRemoteEventBus({ bootEpoch: 'bad epoch' }), /invalid_boot_epoch/);
  const { bus } = setup();
  assert.equal(Object.isFrozen(bus), true);
  assert.equal(bus.bootEpoch, 'boot1');
  bus.dispose();
});

// The replay window itself is the bus's own (its age and per-chat bytes are tested below).
test('the live stream is built from the plan limits', () => {
  const seen = [];
  const { bus } = setup({
    createEventStream: (options) => {
      seen.push(options);
      return { cursor: 0, publish() {}, subscribe: () => null, heartbeat() {}, revokeDevice() {}, dispose() {} };
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].bootEpoch, 'boot1');
  assert.equal(seen[0].maxClients, REMOTE_LIMITS.MAX_STREAMS);
  bus.dispose();
});

test('the ninth stream is refused with limit, writes nothing, and the eight stay open', () => {
  const { bus } = setup();
  const open = [];
  for (let index = 0; index < 8; index += 1) {
    const joined = join(bus, `rdev_${index}`);
    assert.equal(joined.result.ok, true);
    open.push(joined);
  }
  assert.equal(bus.streamCount(), 8);
  const ninth = join(bus, 'rdev_9');
  assert.deepEqual(ninth.result, { ok: false, reason: 'limit' });
  assert.equal(ninth.response.frames.length, 0);
  assert.equal(ninth.response.listenerCount('close'), 0);
  assert.equal(bus.streamCount(), 8);
  assert.equal(open.every((entry) => !entry.response.destroyed), true);
  bus.publish('session_changed', { note: 'x' });
  assert.equal(open.every((entry) => entry.response.events().length === 1), true);
  bus.dispose();
});

test('the cap counts streams here even when the underlying stream would allow more', () => {
  const { bus } = setup({ maxStreams: 2 });
  assert.equal(join(bus, 'a').result.ok, true);
  assert.equal(join(bus, 'b').result.ok, true);
  assert.equal(join(bus, 'c').result.reason, 'limit');
  bus.dispose();
});

test('closing a stream, by close() or by the client, frees its slot', () => {
  const { bus } = setup({ maxStreams: 2 });
  const first = join(bus, 'a');
  const second = join(bus, 'b');
  assert.equal(bus.streamCount(), 2);
  first.result.close();
  first.result.close();
  assert.equal(bus.streamCount(), 1);
  assert.equal(join(bus, 'c').result.ok, true);
  assert.equal(bus.streamCount(), 2);
  second.response.emit('close');
  assert.equal(bus.streamCount(), 1);
  assert.equal(second.response.listenerCount('close'), 0);
  bus.dispose();
});

test('close() ends only its own stream', () => {
  const { bus } = setup();
  const kept = join(bus, 'a');
  const closed = join(bus, 'b');
  closed.result.close();
  bus.publish('session_changed', {});
  assert.equal(kept.response.events().length, 1);
  assert.equal(closed.response.events().length, 0);
  bus.dispose();
});

test('revokeDevice closes only that device and frees its slots', () => {
  const { bus } = setup();
  const a1 = join(bus, 'rdev_a');
  const a2 = join(bus, 'rdev_a');
  const b = join(bus, 'rdev_b');
  assert.deepEqual(bus.connectedDeviceIds().sort(), ['rdev_a', 'rdev_b']);
  assert.equal(bus.revokeDevice('rdev_a'), 2);
  assert.equal(a1.response.destroyed, true);
  assert.equal(a2.response.destroyed, true);
  assert.equal(b.response.destroyed, false);
  assert.equal(bus.streamCount(), 1);
  assert.deepEqual(bus.connectedDeviceIds(), ['rdev_b']);
  bus.publish('session_changed', {});
  assert.equal(a1.response.events().length, 0);
  assert.equal(b.response.events().length, 1);
  assert.equal(bus.revokeDevice('rdev_unknown'), 0);
  bus.dispose();
});

test('closeAll ends every stream and the bus stays usable', () => {
  const { bus } = setup();
  const one = join(bus, 'a');
  const two = join(bus, 'b');
  bus.publish('session_changed', {});
  bus.closeAll();
  assert.equal(one.response.destroyed, true);
  assert.equal(two.response.destroyed, true);
  assert.equal(bus.streamCount(), 0);
  assert.deepEqual(bus.connectedDeviceIds(), []);
  const cursorBefore = bus.cursor();
  bus.publish('session_changed', {});
  assert.equal(bus.cursor(), cursorBefore + 1);
  assert.equal(join(bus, 'c').result.ok, true);
  bus.dispose();
});

test('a valid Last-Event-ID replays the events after it and then delivers live ones', () => {
  const { bus } = setup();
  bus.publish('session_changed', { n: 1 });
  const afterFirst = bus.cursor();
  bus.publish('session_changed', { n: 2 });
  bus.publish('session_changed', { n: 3 });
  const { response, result } = join(bus, 'a', `boot1:${afterFirst}`);
  assert.equal(result.ok, true);
  assert.deepEqual(response.events().map((event) => event.n), [2, 3]);
  bus.publish('session_changed', { n: 4 });
  assert.deepEqual(response.events().map((event) => event.n), [2, 3, 4]);
  bus.dispose();
});

test('no Last-Event-ID, or a malformed one, means live events only', () => {
  const { bus } = setup();
  bus.publish('session_changed', { n: 1 });
  for (const value of ['', 'garbage', 'boot1:', 'boot1:abc', ':5', 'boot1:12345678901234567']) {
    const { response, result } = join(bus, 'a', value);
    assert.equal(result.ok, true, value);
    assert.equal(response.frames.length, 0, value);
    result.close();
  }
  assert.equal(join(bus, 'b', undefined).response.frames.length, 0);
  bus.dispose();
});

test('a Last-Event-ID from another boot epoch gets resync_required', () => {
  const { bus } = setup();
  bus.publish('session_changed', { n: 1 });
  const { response, result } = join(bus, 'a', 'oldboot:1');
  assert.equal(result.ok, true);
  assert.equal(response.events().length, 1);
  assert.equal(response.events()[0].event_type, 'resync_required');
  bus.dispose();
});

test('a cursor beyond the current one gets resync_required', () => {
  const { bus } = setup();
  bus.publish('session_changed', {});
  const { response } = join(bus, 'a', 'boot1:99');
  assert.equal(response.events()[0].event_type, 'resync_required');
  bus.dispose();
});

test('a cursor older than the replay window gets resync_required', () => {
  const { bus, time } = setup();
  bus.publish('session_changed', { n: 1 });
  time.advance(REMOTE_LIMITS.REPLAY_MAX_AGE_MS + 1);
  bus.publish('session_changed', { n: 2 });
  const { response } = join(bus, 'a', 'boot1:0');
  assert.equal(response.events()[0].event_type, 'resync_required');
  const fresh = join(bus, 'b', 'boot1:1');
  assert.deepEqual(fresh.response.events().map((event) => event.n), [2]);
  bus.dispose();
});

test('publish adds session_id, copies the payload and never throws on bad input', () => {
  const { bus } = setup();
  const { response } = join(bus);
  const payload = { note: 'hi', session_id: 'spoof' };
  bus.publish('session_changed', payload, { sessionId: 'sess.1@x' });
  assert.equal(response.events()[0].session_id, 'sess.1@x');
  assert.equal(payload.session_id, 'spoof');
  const cursorBefore = bus.cursor();
  for (const bad of ['Bad Type', 'UPPER', '', 'a'.repeat(80), null, 7, undefined]) {
    assert.doesNotThrow(() => bus.publish(bad, {}));
  }
  for (const badPayload of [null, 'str', 7, [], [1], new Map(), () => {}]) {
    assert.doesNotThrow(() => bus.publish('session_changed', badPayload));
  }
  assert.doesNotThrow(() => bus.publish('session_changed', {}, { sessionId: 42 }));
  assert.doesNotThrow(() => bus.publish('session_changed', {}, { sessionId: 'x'.repeat(500) }));
  assert.equal(bus.cursor(), cursorBefore);
  // Missing options are fine: the event goes out without a session.
  assert.doesNotThrow(() => bus.publish('session_changed', {}, null));
  assert.equal(bus.cursor(), cursorBefore + 1);
  bus.dispose();
});

test('ephemeral events reach live streams but are not replayed', () => {
  const { bus } = setup();
  const live = join(bus, 'a');
  bus.publish('session_changed', { n: 1 }, { ephemeral: true });
  assert.equal(live.response.events().length, 1);
  const late = join(bus, 'b', 'boot1:0');
  assert.equal(late.response.events().length, 0);
  bus.dispose();
});

test('dispose closes every stream and makes publish a no-op', () => {
  const { bus } = setup();
  const one = join(bus, 'a');
  bus.dispose();
  assert.equal(one.response.destroyed, true);
  assert.equal(bus.streamCount(), 0);
  const cursorBefore = bus.cursor();
  assert.doesNotThrow(() => bus.publish('session_changed', {}));
  assert.doesNotThrow(() => bus.publishDelta({ sessionId: 's', streamId: 'st', channel: 'text', text: 'x' }));
  assert.equal(bus.cursor(), cursorBefore);
  assert.deepEqual(join(bus, 'b').result, { ok: false, reason: 'unavailable' });
  assert.doesNotThrow(() => bus.dispose());
});

test('subscribe refuses a missing response or device id as unavailable', () => {
  const { bus } = setup();
  assert.deepEqual(bus.subscribe({ response: null, deviceId: 'a', lastEventId: '' }), { ok: false, reason: 'unavailable' });
  assert.deepEqual(bus.subscribe({ response: new FakeResponse(), deviceId: '', lastEventId: '' }), { ok: false, reason: 'unavailable' });
  assert.deepEqual(bus.subscribe(undefined), { ok: false, reason: 'unavailable' });
  assert.equal(bus.streamCount(), 0);
  bus.dispose();
});

test('a slow client that the stream drops frees its slot', () => {
  const { bus } = setup({ maxStreams: 1 });
  const slow = join(bus, 'slow');
  slow.response.writableLength = 2 * 1024 * 1024;
  bus.publish('session_changed', {});
  assert.equal(slow.response.destroyed, true);
  assert.equal(bus.streamCount(), 0);
  assert.equal(join(bus, 'next').result.ok, true);
  bus.dispose();
});

test('deltas of one stream and channel coalesce into one event per window', () => {
  const { bus, time } = setup();
  const { response } = join(bus);
  bus.publishDelta({ sessionId: 's1', streamId: 'st1', channel: 'text', text: 'Hel' });
  time.advance(20);
  bus.publishDelta({ sessionId: 's1', streamId: 'st1', channel: 'text', text: 'lo ' });
  bus.publishDelta({ sessionId: 's1', streamId: 'st1', channel: 'thinking', text: 'hmm' });
  assert.equal(response.events().length, 0);
  time.advance(30);
  // The text window opened 50 ms ago; the thinking window opened 30 ms ago.
  assert.equal(response.events().length, 1);
  time.advance(20);
  const events = response.events();
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((event) => event.event_type), ['delta', 'delta']);
  assert.deepEqual(events[0], { ...events[0], session_id: 's1', stream_id: 'st1', channel: 'text', text: 'Hello ' });
  assert.equal(events[1].channel, 'thinking');
  assert.equal(events[1].text, 'hmm');
  time.advance(1000);
  assert.equal(response.events().length, 2);
  bus.publishDelta({ sessionId: 's1', streamId: 'st1', channel: 'text', text: 'again' });
  time.advance(50);
  assert.equal(response.events().length, 3);
  assert.equal(response.events()[2].text, 'again');
  bus.dispose();
});

test('flushDeltas keeps order relative to a following publish', () => {
  const { bus } = setup();
  const { response } = join(bus);
  bus.publishDelta({ sessionId: 's1', streamId: 'st1', channel: 'text', text: 'one' });
  bus.publishDelta({ sessionId: 's1', streamId: 'st2', channel: 'text', text: 'other' });
  bus.flushDeltas('st1');
  bus.publish('turn_complete', { stream_id: 'st1' }, { sessionId: 's1' });
  assert.deepEqual(response.events().map((event) => event.event_type), ['delta', 'turn_complete']);
  assert.equal(response.events()[0].text, 'one');
  bus.flushDeltas();
  assert.equal(response.events().length, 3);
  assert.equal(response.events()[2].stream_id, 'st2');
  bus.flushDeltas();
  assert.equal(response.events().length, 3);
  bus.dispose();
});

test('a flushed buffer is not emitted again by its timer', () => {
  const { bus, time } = setup();
  const { response } = join(bus);
  bus.publishDelta({ sessionId: 's', streamId: 'st', channel: 'text', text: 'x' });
  bus.flushDeltas('st');
  time.advance(500);
  assert.equal(response.events().length, 1);
  bus.dispose();
});

test('a buffer that passes 64 KiB flushes at once, in pieces that stay far below the frame ceiling', () => {
  const { bus } = setup();
  const { response } = join(bus);
  const big = 'a'.repeat(40 * 1024);
  bus.publishDelta({ sessionId: 's', streamId: 'st', channel: 'text', text: big });
  assert.equal(response.events().length, 0);
  bus.publishDelta({ sessionId: 's', streamId: 'st', channel: 'text', text: big });
  const events = response.events();
  assert.equal(events.length >= 1, true);
  for (const event of events) assert.equal(Buffer.byteLength(event.text) < 128 * 1024, true);
  bus.flushDeltas();
  assert.equal(bus.cursor() >= 2, true);
  const total = response.events().map((event) => event.text).join('');
  assert.equal(total, big + big);
  bus.dispose();
});

test('one huge delta is split without cutting a surrogate pair', () => {
  const { bus } = setup();
  const { response } = join(bus);
  const pair = String.fromCodePoint(0x1f600);
  // The leading letter shifts the pairs so a split point lands inside one.
  const text = `a${pair.repeat(60 * 1024)}`;
  bus.publishDelta({ sessionId: 's', streamId: 'st', channel: 'text', text });
  bus.flushDeltas();
  const events = response.events();
  assert.equal(events.length > 1, true);
  assert.equal(events.map((event) => event.text).join(''), text);
  for (const event of events) assert.equal(event.text.isWellFormed(), true);
  bus.dispose();
});

test('invalid deltas are dropped without throwing', () => {
  const { bus, time } = setup();
  const { response } = join(bus);
  for (const bad of [
    null, 'x', {}, { sessionId: 's', streamId: 'st', channel: 'text', text: '' },
    { sessionId: 's', streamId: 'st', channel: 'text', text: 5 },
    { sessionId: 's', streamId: '', channel: 'text', text: 'x' },
    { sessionId: 's', streamId: 'st', channel: '', text: 'x' },
    { sessionId: 7, streamId: 'st', channel: 'text', text: 'x' },
  ]) {
    assert.doesNotThrow(() => bus.publishDelta(bad));
  }
  time.advance(1000);
  bus.flushDeltas();
  assert.equal(response.events().length, 0);
  bus.dispose();
});

test('dispose and closeAll drop buffered deltas without emitting them', () => {
  const { bus, time } = setup();
  const one = join(bus, 'a');
  bus.publishDelta({ sessionId: 's', streamId: 'st', channel: 'text', text: 'lost' });
  bus.closeAll();
  time.advance(500);
  bus.flushDeltas();
  assert.equal(one.response.events().length, 0);
  const cursorAfterClose = bus.cursor();
  const two = join(bus, 'b');
  time.advance(500);
  assert.equal(bus.cursor(), cursorAfterClose);
  assert.equal(two.response.events().length, 0);
  bus.publishDelta({ sessionId: 's', streamId: 'st', channel: 'text', text: 'lost too' });
  bus.dispose();
  time.advance(500);
  assert.equal(bus.cursor(), cursorAfterClose);
});

test('one chat flooding its own window does not evict another chat from replay', () => {
  const { bus } = setup();
  const pad = 'p'.repeat(100 * 1024);
  const marker = bus.cursor();
  for (let index = 0; index < 10; index += 1) bus.publish('session_changed', { pad, n: index }, { sessionId: 'chatA' });
  bus.publish('session_changed', { note: 'chatB' }, { sessionId: 'chatB' });
  const beforeB = bus.cursor() - 1;
  for (let index = 0; index < 15; index += 1) bus.publish('session_changed', { pad, n: 100 + index }, { sessionId: 'chatA' });
  // Chat A is held to its own byte bound, so its oldest events are gone; that alone makes no phone resync
  // (a phone showing chat A re-reads its snapshot on reconnect), and chat B's event is still there.
  const stale = join(bus, 'a', `boot1:${marker}`).response.events();
  assert.equal(stale.some((event) => event.event_type === 'resync_required'), false);
  assert.equal(stale.filter((event) => event.session_id === 'chatB').length, 1);
  assert.equal(stale.at(-1).n, 114);
  assert.equal(stale.filter((event) => event.session_id === 'chatA').length < 25, true);
  // Chat B's event is still replayable from a cursor inside the window, and chat A's newest are too.
  const fresh = join(bus, 'b', `boot1:${beforeB}`);
  const events = fresh.response.events();
  assert.equal(events.some((event) => event.event_type === 'resync_required'), false);
  assert.equal(events[0].session_id, 'chatB');
  assert.equal(events.length, 16);
  bus.dispose();
});

test('a delta reaches live streams but is never replayed and never fills the durable window', () => {
  const { bus } = setup();
  const live = join(bus, 'a');
  bus.publish('turn_started', { stream_id: 'st1' }, { sessionId: 's1' });
  const beforeStart = bus.cursor() - 1;
  for (let index = 0; index < 5000; index += 1) {
    bus.publishDelta({ sessionId: 's1', streamId: 'st1', channel: 'text', text: 'x' });
    bus.flushDeltas('st1');
  }
  assert.equal(live.response.events().filter((event) => event.event_type === 'delta').length, 5000);
  const back = join(bus, 'b', `boot1:${beforeStart}`);
  assert.deepEqual(back.response.events().map((event) => event.event_type), ['turn_started']);
  bus.dispose();
});

test('session_gone purges its chat from replay and drops its buffered deltas; replay re-checks visibility', () => {
  const hidden = new Set();
  const { bus } = setup({ isVisibleSession: (id) => !hidden.has(id) });
  for (const id of ['chatA', 'chatB', 'chatC']) bus.publish('turn_started', { stream_id: `${id}_st` }, { sessionId: id });
  const live = join(bus, 'a');
  bus.publishDelta({ sessionId: 'chatA', streamId: 'chatA_st', channel: 'text', text: 'after the lock' });
  hidden.add('chatA');
  bus.publish('session_gone', { session_id: 'chatA' }, { sessionId: 'chatA' });
  bus.flushDeltas();
  assert.deepEqual(live.response.events().map((event) => event.event_type), ['session_gone']);
  // Locked with no signal yet: the replay still asks.
  hidden.add('chatC');
  const back = join(bus, 'b', 'boot1:0');
  assert.deepEqual(back.response.events().map((event) => [event.event_type, event.session_id]), [
    ['turn_started', 'chatB'], ['session_gone', 'chatA'],
  ]);
  bus.dispose();
});

test('a busy chat cannot push a quiet chat out of the resume window, and the total stays bounded', () => {
  const { bus } = setup();
  bus.publish('turn_started', { stream_id: 'q' }, { sessionId: 'quiet' });
  const seen = bus.cursor();
  bus.publish('message_changed', { stream_id: 'q' }, { sessionId: 'quiet' });
  for (let index = 0; index < 5000; index += 1) bus.publish('tool_changed', { n: index }, { sessionId: 'busy' });
  const events = join(bus, 'a', `boot1:${seen}`).response.events();
  assert.deepEqual([events[0].event_type, events[0].session_id], ['message_changed', 'quiet']);
  assert.equal(events.length <= 4096, true);
  assert.equal(events.at(-1).n, 4999);
  bus.dispose();
});

test('a replay that would pass the stream backlog bound ends that stream and frees its slot', () => {
  const { bus } = setup({ maxStreams: 1 });
  bus.publish('session_changed', { n: 1 });
  const response = new FakeResponse();
  response.writableLength = 2 * 1024 * 1024;
  assert.equal(bus.subscribe({ response, deviceId: 'slow', lastEventId: 'boot1:0' }).ok, true);
  assert.equal(response.destroyed, true);
  assert.equal(response.frames.length, 0);
  assert.equal(join(bus, 'next').result.ok, true);
  bus.dispose();
});

test('a session id outside the bucket alphabet still gets its own replay bucket', () => {
  const { bus } = setup();
  bus.publish('session_changed', { n: 1 }, { sessionId: 'a/b.c@d' });
  const { response } = join(bus, 'a', 'boot1:0');
  assert.equal(response.events()[0].session_id, 'a/b.c@d');
  bus.dispose();
});

test('heartbeat writes a comment frame to every open stream', () => {
  const { bus } = setup();
  const { response } = join(bus);
  bus.heartbeat();
  assert.equal(response.frames.at(-1), ': heartbeat\n\n');
  bus.dispose();
});

test('a third stream from one device ends that device\'s oldest, leaving other devices alone', () => {
  const { bus } = setup();
  const first = join(bus, 'rdev_a');
  const second = join(bus, 'rdev_a');
  const other = join(bus, 'rdev_b');
  const third = join(bus, 'rdev_a');
  assert.equal(third.result.ok, true);
  assert.equal(first.response.destroyed, true);
  assert.equal(second.response.destroyed, false);
  assert.equal(other.response.destroyed, false);
  bus.publish('turn_started', { stream_id: 's1' }, { sessionId: 'chat_a' });
  assert.equal(first.response.events().length, 0);
  assert.equal(third.response.events().length, 1);
  assert.equal(REMOTE_LIMITS.MAX_STREAMS_PER_DEVICE, 2);
});

test('nothing is published or stored while admission is off (Force local, quit)', () => {
  let admitted = true;
  const bus = createRemoteEventBus({ bootEpoch: 'boot_test', isAdmitted: () => admitted });
  const live = join(bus, 'rdev_a');
  bus.publish('turn_started', { stream_id: 's1' }, { sessionId: 'chat_a' });
  admitted = false;
  bus.publish('message_changed', { message_id: 'm1' }, { sessionId: 'chat_a' });
  assert.equal(live.response.events().length, 1, 'only the event published while admitted');
  admitted = true;
  const cursor = live.response.frames.find((frame) => frame.startsWith('id:')).split('\n')[0].slice(4).trim();
  const back = join(bus, 'rdev_b', cursor);
  assert.equal(back.response.events().length, 0, 'the held event was never stored for replay');
});

test('the listener hears a phone connect and disconnect, not each extra stream', () => {
  let changes = 0;
  const bus = createRemoteEventBus({ bootEpoch: 'boot_test', onConnectionsChanged: () => { changes += 1; throw new Error('listener bug'); } });
  const first = join(bus, 'rdev_a');
  assert.equal(changes, 1);
  const second = join(bus, 'rdev_a');
  assert.equal(changes, 1, 'a second stream of the same phone is not a new connection');
  join(bus, 'rdev_b');
  assert.equal(changes, 2);
  first.response.destroy();
  assert.equal(changes, 2, 'the phone still holds a stream');
  second.response.destroy();
  assert.equal(changes, 3);
  assert.deepEqual(bus.connectedDeviceIds(), ['rdev_b']);
});

test('row 257: with no visibility check wired, a replay carries no chat event (fails closed)', () => {
  const bus = createRemoteEventBus({ bootEpoch: 'boot1' });
  bus.publish('turn_started', { stream_id: 's1' }, { sessionId: 'chat_a' });
  assert.equal(join(bus, 'rdev_b', 'boot1:0').response.events().length, 0);
  const wired = setup({ isVisibleSession: () => true }).bus;
  wired.publish('turn_started', { stream_id: 's1' }, { sessionId: 'chat_a' });
  assert.equal(join(wired, 'rdev_b', 'boot1:0').response.events().length, 1, 'the same replay with a wired check delivers');
});
