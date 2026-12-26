'use strict';

// The phone page's HTTP transport (row 229, phone C1): the wire it speaks to /api/remote/v1.
// new-test-file: a new renderer module (renderer/remote/remote-transport-http.js) with its own surface.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createHttpTransport, REMOTE_TRANSPORT_METHODS, RemoteTransportError,
} = require('../../renderer/remote/remote-transport-http');

const API = '/api/remote/v1';

function jsonResponse(status, body, headers = {}) {
  return { ok: status >= 200 && status < 300, status, headers: { get: (name) => headers[String(name).toLowerCase()] || null }, json: async () => body };
}

// A fetch that answers from a queue and records every call.
function fakeFetch(answers) {
  const calls = [];
  const queue = [...answers];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body });
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchImpl, calls };
}

class FakeEventSource {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = new Map();
    this.closed = false;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type, fn) { this.listeners.set(type, fn); }

  close() { this.closed = true; this.readyState = 2; }

  open() { this.readyState = 1; this.onopen?.({}); }

  frame(data, id) { this.listeners.get('jenny')?.({ data: JSON.stringify(data), lastEventId: id }); }

  fail(readyState) { this.readyState = readyState; this.onerror?.({}); }
}
FakeEventSource.instances = [];

function timers() {
  const pending = [];
  return {
    pending,
    setTimer: (fn, ms) => { pending.push({ fn, ms }); return pending.length; },
    clearTimer: () => {},
    runNext() { const next = pending.shift(); if (next) next.fn(); },
  };
}

const SESSION_BODY = {
  ok: true,
  csrf_token: 'csrf-one',
  device: { device_id: 'rdev_AAAAAAAAAAAAAAAA', label: 'Phone' },
  boot_epoch: 'boot1',
  capabilities: { transport: 'loopback_https', secure_context: true, service_worker: true, web_push: true, live_mic: true },
};

test('pair posts the proof and the device label and keeps the csrf token in memory', async () => {
  const { fetchImpl, calls } = fakeFetch([jsonResponse(200, SESSION_BODY), jsonResponse(200, { ok: true, request_id: 'x', data: { fine: 1 } })]);
  const transport = createHttpTransport({ fetchImpl, EventSourceImpl: FakeEventSource });
  const answer = await transport.pair({ token: 'TOKEN', device_label: 'iPhone' });
  assert.equal(calls[0].url, `${API}/pair`);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.deepEqual(calls[0].body, { token: 'TOKEN', device_label: 'iPhone' });
  assert.equal(answer.device.label, 'Phone');
  assert.equal(answer.transport, 'loopback_https');
  assert.equal(answer.boot_epoch, 'boot1');
  await transport.command('remote.bootstrap', {});
  assert.equal(calls[1].init.headers['x-jenny-csrf'], 'csrf-one');
});

test('session refreshes the csrf token and a later command uses the new one', async () => {
  const { fetchImpl, calls } = fakeFetch([
    jsonResponse(200, SESSION_BODY),
    jsonResponse(200, { ...SESSION_BODY, csrf_token: 'csrf-two' }),
    jsonResponse(200, { ok: true, data: {} }),
  ]);
  const transport = createHttpTransport({ fetchImpl, EventSourceImpl: FakeEventSource });
  await transport.pair({ code: 'ABCD2345', device_label: 'Phone' });
  const session = await transport.session();
  assert.equal(calls[1].url, `${API}/session`);
  assert.equal(calls[1].init.method, 'GET');
  assert.deepEqual(Object.keys(session).sort(), ['boot_epoch', 'capabilities', 'device', 'transport']);
  await transport.command('inbox.list', {});
  assert.equal(calls[2].init.headers['x-jenny-csrf'], 'csrf-two');
});

test('a command carries the envelope, a fresh request id, json and the csrf header', async () => {
  const { fetchImpl, calls } = fakeFetch([
    jsonResponse(200, SESSION_BODY),
    jsonResponse(200, { ok: true, request_id: 'a', data: { items: [1] } }),
    jsonResponse(200, { ok: true, request_id: 'b', data: {} }),
  ]);
  const transport = createHttpTransport({ fetchImpl, EventSourceImpl: FakeEventSource });
  await transport.session();
  const data = await transport.command('inbox.list', {});
  await transport.command('sessions.list', { limit: 5 });
  assert.deepEqual(data, { items: [1] });
  assert.equal(calls[1].url, `${API}/command`);
  assert.equal(calls[1].init.method, 'POST');
  assert.equal(calls[1].init.headers['content-type'], 'application/json');
  assert.equal(calls[1].init.headers['x-jenny-csrf'], 'csrf-one');
  const [first, second] = [calls[1].body, calls[2].body];
  assert.deepEqual(Object.keys(first).sort(), ['operation', 'params', 'request_id', 'v']);
  assert.equal(first.v, 1);
  assert.equal(first.operation, 'inbox.list');
  assert.deepEqual(second.params, { limit: 5 });
  assert.match(first.request_id, /^[A-Za-z0-9_-]{8,64}$/);
  assert.match(second.request_id, /^[A-Za-z0-9_-]{8,64}$/);
  assert.notEqual(first.request_id, second.request_id);
});

test('a refusal throws a typed error with the server reason and detail', async () => {
  const wire = { ok: false, error_code: 'CMP-REMOTE-0104', reason: 'stale_approval', detail: 'x' };
  const { fetchImpl } = fakeFetch([jsonResponse(409, wire)]);
  const transport = createHttpTransport({ fetchImpl, EventSourceImpl: FakeEventSource });
  await assert.rejects(() => transport.command('approval.resolve', {}), (error) => {
    assert.ok(error instanceof RemoteTransportError);
    assert.equal(error.reason, 'stale_approval');
    assert.equal(error.status, 409);
    assert.equal(error.detail, 'x');
    return true;
  });
});

test('unauthorized emits signed_out once per answer and still throws', async () => {
  const { fetchImpl } = fakeFetch([
    jsonResponse(401, { ok: false, reason: 'unauthorized' }),
    jsonResponse(401, { ok: false, reason: 'unauthorized' }),
  ]);
  const transport = createHttpTransport({ fetchImpl, EventSourceImpl: FakeEventSource });
  let signedOut = 0;
  transport.onSignedOut(() => { signedOut += 1; });
  await assert.rejects(() => transport.command('inbox.list', {}), { reason: 'unauthorized' });
  assert.equal(signedOut, 1);
  await assert.rejects(() => transport.session(), { reason: 'unauthorized' });
  assert.equal(signedOut, 2);
});

test('a network failure is a typed error, not a signed-out', async () => {
  const { fetchImpl } = fakeFetch([new TypeError('Failed to fetch')]);
  const transport = createHttpTransport({ fetchImpl, EventSourceImpl: FakeEventSource });
  let signedOut = 0;
  transport.onSignedOut(() => { signedOut += 1; });
  await assert.rejects(() => transport.command('inbox.list', {}), { reason: 'network' });
  assert.equal(signedOut, 0);
});

test('a pair refusal keeps the server reason (a closed window, a bad proof)', async () => {
  const { fetchImpl } = fakeFetch([
    jsonResponse(403, { ok: false, reason: 'pairing_closed', detail: 'bad_proof' }),
    jsonResponse(403, { ok: false, reason: 'pairing_closed' }),
  ]);
  const transport = createHttpTransport({ fetchImpl, EventSourceImpl: FakeEventSource });
  await assert.rejects(() => transport.pair({ code: 'AAAAAAAA', device_label: 'Phone' }), { reason: 'pairing_closed', detail: 'bad_proof' });
  await assert.rejects(() => transport.pair({ code: 'AAAAAAAA', device_label: 'Phone' }), (error) => error.reason === 'pairing_closed' && error.detail === '');
});

test('upload sends the raw bytes with the asset headers and the csrf token', async () => {
  const { fetchImpl, calls } = fakeFetch([jsonResponse(200, SESSION_BODY), jsonResponse(200, { ok: true, data: { asset_id: 'rasset_x' } })]);
  const transport = createHttpTransport({ fetchImpl, EventSourceImpl: FakeEventSource });
  await transport.session();
  const bytes = new Uint8Array([1, 2, 3]);
  const stored = await transport.upload({ kind: 'image', name: 'Plan b.png', scope: 'personal', targetId: 'sess_1', bytes });
  assert.deepEqual(stored, { asset_id: 'rasset_x' });
  assert.equal(calls[1].url, `${API}/assets/upload`);
  assert.equal(calls[1].init.method, 'POST');
  assert.equal(calls[1].body, bytes);
  const headers = calls[1].init.headers;
  assert.equal(headers['x-jenny-csrf'], 'csrf-one');
  assert.equal(headers['x-jenny-asset-kind'], 'image');
  assert.equal(headers['x-jenny-asset-name'], encodeURIComponent('Plan b.png'));
  assert.equal(headers['x-jenny-asset-scope'], 'personal');
  assert.equal(headers['x-jenny-asset-target'], 'sess_1');
});

test('the event stream opens on /events, parses frames and remembers the last id', () => {
  FakeEventSource.instances = [];
  const t = timers();
  const transport = createHttpTransport({ fetchImpl: async () => null, EventSourceImpl: FakeEventSource, ...t });
  const seen = [];
  const states = [];
  const handle = transport.openEvents({ onEvent: (event) => seen.push(event), onState: (value) => states.push(value) });
  const source = FakeEventSource.instances[0];
  assert.equal(source.url, `${API}/events`);
  source.open();
  source.frame({ event_type: 'pending_changed', session_id: 's1', stream_id: 'st1', cursor: 4 }, 'boot1:4');
  assert.equal(seen[0].type, 'pending_changed');
  assert.equal(seen[0].session_id, 's1');
  assert.equal(seen[0].data.stream_id, 'st1');
  assert.deepEqual(states, ['open']);
  assert.equal(handle.lastEventId(), 'boot1:4');
  handle.close();
  assert.equal(source.closed, true);
});

test('a dropped stream the browser retries itself is left alone and reported as reconnecting', () => {
  FakeEventSource.instances = [];
  const t = timers();
  const transport = createHttpTransport({ fetchImpl: async () => null, EventSourceImpl: FakeEventSource, ...t });
  const states = [];
  transport.openEvents({ onEvent() {}, onState: (value) => states.push(value) });
  const source = FakeEventSource.instances[0];
  source.open();
  source.frame({ event_type: 'turn_started', session_id: 's1' }, 'boot1:7');
  source.fail(0); // CONNECTING: the browser reconnects and sends Last-Event-ID itself.
  assert.deepEqual(states, ['open', 'reconnecting']);
  assert.equal(FakeEventSource.instances.length, 1);
  assert.equal(t.pending.length, 0);
  source.open();
  assert.deepEqual(states, ['open', 'reconnecting', 'open']);
});

test('a stream the browser gave up on is recreated by the transport and the gap is repaired by a resync', () => {
  FakeEventSource.instances = [];
  const t = timers();
  const transport = createHttpTransport({ fetchImpl: async () => null, EventSourceImpl: FakeEventSource, ...t });
  const seen = [];
  const handle = transport.openEvents({ onEvent: (event) => seen.push(event.type), onState() {} });
  FakeEventSource.instances[0].open();
  FakeEventSource.instances[0].frame({ event_type: 'turn_started', session_id: 's1' }, 'boot1:9');
  FakeEventSource.instances[0].fail(2); // CLOSED
  assert.equal(t.pending.length, 1);
  t.runNext();
  assert.equal(FakeEventSource.instances.length, 2);
  // An EventSource cannot send Last-Event-ID on a new connection and the server reads only that header,
  // so the events missed in between are unknowable: the page reloads instead of guessing.
  FakeEventSource.instances[1].open();
  assert.deepEqual(seen, ['turn_started', 'resync_required']);
  assert.equal(handle.lastEventId(), '');
});

test('resync_required from the server triggers a resync callback and resets the cursor', () => {
  FakeEventSource.instances = [];
  const transport = createHttpTransport({ fetchImpl: async () => null, EventSourceImpl: FakeEventSource, ...timers() });
  const seen = [];
  const handle = transport.openEvents({ onEvent: (event) => seen.push(event.type), onState() {} });
  const source = FakeEventSource.instances[0];
  source.open();
  source.frame({ event_type: 'turn_started', session_id: 's1' }, 'boot1:3');
  assert.equal(handle.lastEventId(), 'boot1:3');
  source.frame({ event_type: 'resync_required', reason: 'replay_unavailable' }, 'boot2:50');
  assert.deepEqual(seen, ['turn_started', 'resync_required']);
  assert.equal(handle.lastEventId(), 'boot2:50');
  source.frame({ event_type: 'pending_changed', session_id: 's1' }, 'boot2:51');
  assert.equal(handle.lastEventId(), 'boot2:51');
});

test('a malformed frame is dropped without breaking the stream', () => {
  FakeEventSource.instances = [];
  const transport = createHttpTransport({ fetchImpl: async () => null, EventSourceImpl: FakeEventSource, ...timers() });
  const seen = [];
  transport.openEvents({ onEvent: (event) => seen.push(event.type), onState() {} });
  const source = FakeEventSource.instances[0];
  source.listeners.get('jenny')({ data: '{not json', lastEventId: 'boot1:1' });
  source.frame({ event_type: 42 }, 'boot1:2');
  source.frame({ nothing: true }, 'boot1:3');
  assert.deepEqual(seen, []);
});

test('a file put aside for the phone is read as bytes, and one that is gone is a refusal', async () => {
  const blob = { size: 3 };
  const { fetchImpl, calls } = fakeFetch([{ ...jsonResponse(200, null), blob: async () => blob }, jsonResponse(404, {}), new Error('offline')]);
  const transport = createHttpTransport({ fetchImpl, EventSourceImpl: FakeEventSource });
  assert.equal(await transport.asset('ra_1'), blob);
  assert.equal(calls[0].url, `${API}/assets/ra_1`);
  assert.equal(transport.assetUrl('a/b'), `${API}/assets/a%2Fb`);
  await assert.rejects(transport.asset('ra_1'), { reason: 'not_found' });
  await assert.rejects(transport.asset('ra_1'), { reason: 'network' });
});

test('the method list is the seam a later transport implements', () => {
  const transport = createHttpTransport({ fetchImpl: async () => null, EventSourceImpl: FakeEventSource });
  for (const name of REMOTE_TRANSPORT_METHODS) assert.equal(typeof transport[name], 'function', name);
  assert.deepEqual([...REMOTE_TRANSPORT_METHODS].sort(), ['asset', 'command', 'onSignedOut', 'openEvents', 'pair', 'session', 'upload']);
});

test('v1.1: a closed event stream probes /session and emits signedOut when the phone was revoked (401)', async () => {
  FakeEventSource.instances = [];
  const t = timers();
  const { fetchImpl, calls } = fakeFetch([jsonResponse(401, { ok: false, reason: 'unauthorized' })]);
  const transport = createHttpTransport({ fetchImpl, EventSourceImpl: FakeEventSource, ...t });
  let signedOut = 0;
  transport.onSignedOut(() => { signedOut += 1; });
  transport.openEvents({ onEvent() {}, onState() {} });
  FakeEventSource.instances[0].open();
  FakeEventSource.instances[0].fail(2);
  await new Promise((resolve) => { setTimeout(resolve, 10); });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${API}/session`);
  assert.equal(signedOut, 1);
  assert.equal(typeof transport.sessionAssetUrl, 'function');
  assert.equal(transport.sessionAssetUrl('sess_1', 'att/2'), `${API}/sessions/sess_1/assets/att%2F2`);
});

test('a file read that is refused as signed out says so, like every other request (JB-487)', async () => {
  const { fetchImpl } = fakeFetch([
    jsonResponse(401, { ok: false, reason: 'unauthorized' }),
    { ok: false, status: 401, json: async () => { throw new Error('not json'); } },
    jsonResponse(404, { ok: false, reason: 'not_found' }),
  ]);
  const transport = createHttpTransport({ fetchImpl, EventSourceImpl: FakeEventSource });
  let signedOut = 0;
  transport.onSignedOut(() => { signedOut += 1; });
  await assert.rejects(transport.asset('rasset_a'), { reason: 'unauthorized', status: 401 });
  await assert.rejects(transport.asset('rasset_a'), { reason: 'unauthorized' });
  await assert.rejects(transport.asset('rasset_a'), { reason: 'not_found' });
  assert.equal(signedOut, 2);
});
