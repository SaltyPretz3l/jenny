'use strict';

// Opt-in Web Push and webhook alerts for Remote Control (row 229 R2.2): the
// closed metadata-only formatter, the endpoint allowlist, the webhook SSRF
// guard, key handling and abort, all against injected fakes.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

const { deriveKeys } = require('../../services/remote/remote-push-crypto');
const { createRemotePush, isAllowedPushEndpoint } = require('../../services/remote/remote-push');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');
const { RemoteError } = require('../../services/remote/remote-errors');

const VAPID_KEY = 'remote_control:v2:vapid';
const TOKEN_KEY = 'remote_control:v2:webhook_token';
const AT = 1_800_000_000_000;
const ACTOR = Object.freeze({ device_id: `rdev_${'a'.repeat(24)}`, label: 'Phone', transport: 'tailscale', secure_context: true });
const EXTRAS = { prompt: 'SECRET-PROMPT', title: 'SECRET-TITLE', path: 'C:/secret/path.txt', session_id: 'SECRET-SESSION', text: 'SECRET-TEXT' };

function memoryStore({ ready = true, backend = 'dpapi' } = {}) {
  const map = new Map();
  return {
    map,
    get: (key) => map.get(key) || '',
    set: (key, value) => { map.set(key, value); },
    delete: (key) => { map.delete(key); },
    getStatus: () => ({ ready, storageBackend: backend }),
  };
}

function makeSubscription(deviceId, endpoint) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    device_id: deviceId, endpoint, p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url'), ecdh, authBytes: auth,
  };
}

function fakeDeviceStore(subs) {
  const list = subs.map((sub) => ({ ...sub }));
  const calls = [];
  return {
    calls,
    listPushSubscriptions: () => list.map(({ device_id: id, endpoint, p256dh, auth }) => ({ device_id: id, endpoint, p256dh, auth })),
    setPushSubscription(deviceId, value) {
      calls.push({ deviceId, value });
      const index = list.findIndex((entry) => entry.device_id === deviceId);
      if (value === null) {
        if (index >= 0) list.splice(index, 1);
      } else if (index >= 0) {
        list[index] = { device_id: deviceId, ...value };
      } else {
        list.push({ device_id: deviceId, ...value });
      }
      return true;
    },
  };
}

function response(status, bodyState = {}) {
  return { status, ok: status >= 200 && status < 300, body: { cancel: () => { bodyState.cancelled = true; return Promise.resolve(); } } };
}

function fakeFetch(handler = () => response(201)) {
  const calls = [];
  const impl = (url, init) => {
    const call = { url, init, cancelled: false };
    calls.push(call);
    return Promise.resolve(handler(url, init, call)).then((res) => {
      if (res && res.body) {
        const original = res.body.cancel;
        res.body.cancel = () => { call.cancelled = true; return original(); };
      }
      return res;
    });
  };
  impl.calls = calls;
  return impl;
}

function hangUntilAborted(init) {
  return new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
}

function fakeLookup(table = {}) {
  const seen = [];
  const impl = async (host, opts) => {
    seen.push({ host, opts });
    if (!(host in table)) throw new Error('ENOTFOUND');
    return table[host].map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
  impl.seen = seen;
  return impl;
}

function setup({
  config = { pushEnabled: true, webhookEnabled: false, webhookUrl: '' },
  subs = [],
  held = false,
  fetchHandler,
  lookupTable = {},
  store = memoryStore(),
} = {}) {
  const fetchImpl = fakeFetch(fetchHandler);
  const lookup = fakeLookup(lookupTable);
  const deviceStore = fakeDeviceStore(subs);
  const state = { config: { ...config }, held };
  const push = createRemotePush({
    getSecureStore: () => store,
    deviceStore,
    getConfig: () => state.config,
    isHeld: () => state.held,
    fetchImpl,
    lookup,
    webhookPost: ({ url, address, headers, body, signal }) => fetchImpl(url, { method: 'POST', headers, body, redirect: 'error', signal, address })
      .then((res) => { res?.body?.cancel?.(); return Number(res && res.status); }),
    now: () => AT,
  });
  return {
    push, store, fetchImpl, lookup, deviceStore, state,
  };
}

function decryptPush(call, sub) {
  const body = Buffer.from(call.init.body);
  const salt = body.subarray(0, 16);
  assert.equal(body.readUInt32BE(16), 4096);
  assert.equal(body[20], 65);
  const asPublic = body.subarray(21, 86);
  const rest = body.subarray(86);
  const keys = deriveKeys({
    ecdhSecret: sub.ecdh.computeSecret(asPublic),
    auth: sub.authBytes,
    uaPublic: sub.ecdh.getPublicKey(),
    asPublic,
    salt,
  });
  const decipher = crypto.createDecipheriv('aes-128-gcm', keys.cek, keys.nonce);
  decipher.setAuthTag(rest.subarray(rest.length - 16));
  const plain = Buffer.concat([decipher.update(rest.subarray(0, rest.length - 16)), decipher.final()]);
  assert.equal(plain[plain.length - 1], 2);
  return plain.subarray(0, plain.length - 1).toString('utf8');
}

async function refusalAsync(fn) {
  try { await fn(); } catch (err) {
    assert.ok(err instanceof RemoteError, `expected a RemoteError, got ${err}`);
    return `${err.reason}/${err.detail}`;
  }
  return 'accepted';
}

function refusal(fn) {
  try { fn(); } catch (err) {
    assert.ok(err instanceof RemoteError, `expected a RemoteError, got ${err}`);
    return `${err.reason}/${err.detail}`;
  }
  return 'accepted';
}

const FCM = 'https://fcm.googleapis.com/fcm/send/abc';

test('Web Push body carries its named fields, the chat id and number waiting included, and nothing else from the input', async () => {
  const sub = makeSubscription(ACTOR.device_id, FCM);
  const ctx = setup({ subs: [sub] });
  const result = await ctx.push.notify({ event: 'approval_waiting', count: 3, surface: 'personal', waiting: 4, ...EXTRAS });
  assert.deepEqual(result, { push: 1, webhook: false });
  assert.equal(ctx.fetchImpl.calls.length, 1);
  const call = ctx.fetchImpl.calls[0];
  assert.equal(call.url, FCM);
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.redirect, 'error');
  assert.ok(call.init.signal instanceof AbortSignal);
  const text = decryptPush(call, sub);
  assert.deepEqual(Object.keys(JSON.parse(text)), ['event', 'count', 'surface', 'timestamp', 'session_id', 'waiting']);
  assert.deepEqual(JSON.parse(text), { event: 'approval_waiting', count: 3, surface: 'personal', timestamp: AT, session_id: EXTRAS.session_id, waiting: 4 });
  const headers = call.init.headers;
  assert.equal(headers['Content-Encoding'], 'aes128gcm');
  assert.equal(headers['Content-Type'], 'application/octet-stream');
  assert.equal(headers.TTL, '3600');
  assert.equal(headers.Urgency, 'high');
  assert.match(headers.Authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
  assert.ok(!JSON.stringify(headers).includes('SECRET'));
  assert.ok(call.cancelled, 'response body is cancelled, not read');
});

test('the webhook body is the same closed payload and no header carries extras', async () => {
  const ctx = setup({
    config: { pushEnabled: false, webhookEnabled: true, webhookUrl: 'https://ntfy.example/jenny' },
    lookupTable: { 'ntfy.example': ['93.184.216.34'] },
  });
  const result = await ctx.push.notify({ event: 'team_mention', count: 2, surface: 'team', ...EXTRAS });
  assert.deepEqual(result, { push: 0, webhook: true });
  const call = ctx.fetchImpl.calls[0];
  assert.equal(call.url, 'https://ntfy.example/jenny');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.redirect, 'error');
  assert.deepEqual(JSON.parse(call.init.body), { event: 'team_mention', count: 2, surface: 'team', timestamp: AT });
  assert.deepEqual(Object.keys(JSON.parse(call.init.body)), ['event', 'count', 'surface', 'timestamp']);
  const headers = call.init.headers;
  assert.equal(headers['Content-Type'], 'application/json');
  assert.equal(headers.Title, 'Jenny');
  assert.equal(headers.Priority, 'default');
  assert.ok(!('Click' in headers));
  assert.ok(!('Authorization' in headers), 'no token stored, no bearer header');
  assert.ok(!JSON.stringify(headers).includes('SECRET'));
  assert.ok(call.cancelled);
});

test('approval_waiting is high priority on the webhook; sendTest sends the test event', async () => {
  const ctx = setup({ config: { webhookEnabled: true, webhookUrl: 'https://ntfy.example/jenny' }, lookupTable: { 'ntfy.example': ['93.184.216.34'] } });
  await ctx.push.notify({ event: 'approval_waiting', count: 1, surface: 'personal' });
  assert.equal(ctx.fetchImpl.calls[0].init.headers.Priority, 'high');
  const result = await ctx.push.sendTest();
  assert.deepEqual(result, { push: 0, webhook: true });
  assert.deepEqual(JSON.parse(ctx.fetchImpl.calls[1].init.body), { event: 'test', count: 1, surface: 'personal', timestamp: AT });
});

test('nothing is sent while both alerts are off, while held, or for an unknown event', async () => {
  const sub = makeSubscription(ACTOR.device_id, FCM);
  const both = { pushEnabled: true, webhookEnabled: true, webhookUrl: 'https://ntfy.example/x' };
  const off = setup({ subs: [sub], config: { pushEnabled: false, webhookEnabled: false, webhookUrl: 'https://ntfy.example/x' } });
  assert.deepEqual(await off.push.notify({ event: 'run_finished', count: 1, surface: 'personal' }), { push: 0, webhook: false });
  assert.equal(off.fetchImpl.calls.length, 0);

  const held = setup({ subs: [sub], config: both, held: true, lookupTable: { 'ntfy.example': ['93.184.216.34'] } });
  assert.deepEqual(await held.push.notify({ event: 'run_finished', count: 1, surface: 'personal' }), { push: 0, webhook: false });
  assert.equal(held.fetchImpl.calls.length, 0);
  held.state.held = false;
  assert.deepEqual(await held.push.notify({ event: 'run_finished', count: 1, surface: 'personal' }), { push: 1, webhook: true });

  const bad = setup({ subs: [sub], config: both, lookupTable: { 'ntfy.example': ['93.184.216.34'] } });
  for (const input of [
    { event: 'prompt_text', count: 1, surface: 'personal' },
    { event: 'run_finished', count: 1, surface: 'everywhere' },
    { event: 'run_finished', count: 1 },
    { count: 1, surface: 'team' },
    null, 'run_finished', 7,
  ]) {
    assert.deepEqual(await bad.push.notify(input), { push: 0, webhook: false });
  }
  assert.equal(bad.fetchImpl.calls.length, 0);
});

test('config is read on every call and a throwing config sends nothing', async () => {
  const sub = makeSubscription(ACTOR.device_id, FCM);
  const ctx = setup({ subs: [sub] });
  const event = { event: 'run_finished', count: 1, surface: 'personal' };
  assert.equal((await ctx.push.notify(event)).push, 1);
  ctx.state.config = { pushEnabled: false };
  assert.equal((await ctx.push.notify(event)).push, 0);
  ctx.state.config = { pushEnabled: 'true' };
  assert.equal((await ctx.push.notify(event)).push, 0, 'only a real true enables');
  const broken = createRemotePush({
    getSecureStore: () => memoryStore(), deviceStore: fakeDeviceStore([sub]), getConfig: () => { throw new Error('boom'); }, fetchImpl: ctx.fetchImpl,
  });
  assert.deepEqual(await broken.notify(event), { push: 0, webhook: false });
  assert.equal(ctx.fetchImpl.calls.length, 1);
});

test('count is clamped to an integer from 1 to 99', async () => {
  const sub = makeSubscription(ACTOR.device_id, FCM);
  const ctx = setup({ subs: [sub] });
  const counts = [];
  for (const raw of [500, 0, -4, 2.7, 'x', undefined, 99, 1]) {
    await ctx.push.notify({ event: 'run_finished', count: raw, surface: 'personal' });
    counts.push(JSON.parse(decryptPush(ctx.fetchImpl.calls[ctx.fetchImpl.calls.length - 1], sub)).count);
  }
  assert.deepEqual(counts, [99, 1, 1, 2, 1, 1, 99, 1]);
});

test('a 410 or 404 removes the subscription and the next notify skips it; other failures keep it', async () => {
  const gone = makeSubscription(`rdev_${'b'.repeat(24)}`, 'https://updates.push.services.mozilla.com/wpush/v2/x');
  const missing = makeSubscription(`rdev_${'c'.repeat(24)}`, 'https://web.push.apple.com/x');
  const flaky = makeSubscription(`rdev_${'d'.repeat(24)}`, 'https://fcm.googleapis.com/fcm/send/flaky');
  const ctx = setup({
    subs: [gone, missing, flaky],
    fetchHandler: (url) => {
      if (url.includes('mozilla')) return response(410);
      if (url.includes('apple')) return response(404);
      return response(500);
    },
  });
  const event = { event: 'run_finished', count: 1, surface: 'personal' };
  assert.deepEqual(await ctx.push.notify(event), { push: 0, webhook: false });
  assert.deepEqual(ctx.deviceStore.calls, [
    { deviceId: gone.device_id, value: null },
    { deviceId: missing.device_id, value: null },
  ]);
  ctx.fetchImpl.calls.length = 0;
  await ctx.push.notify(event);
  assert.deepEqual(ctx.fetchImpl.calls.map((call) => call.url), [flaky.endpoint]);
});

test('one failing endpoint never blocks another', async () => {
  const first = makeSubscription(`rdev_${'b'.repeat(24)}`, 'https://fcm.googleapis.com/fcm/send/boom');
  const second = makeSubscription(`rdev_${'c'.repeat(24)}`, 'https://fcm.googleapis.com/fcm/send/fine');
  const ctx = setup({
    subs: [first, second],
    fetchHandler: (url) => {
      if (url.endsWith('boom')) throw new Error('network down');
      return response(201);
    },
  });
  const result = await ctx.push.notify({ event: 'run_finished', count: 1, surface: 'personal' });
  assert.deepEqual(result, { push: 1, webhook: false });
  assert.equal(ctx.fetchImpl.calls.length, 2);
  assert.ok(ctx.fetchImpl.calls.every((call) => call.init.redirect === 'error'));
});

test('a stored endpoint that fails the allowlist is skipped', async () => {
  const evil = makeSubscription(`rdev_${'b'.repeat(24)}`, 'https://evil.example/push');
  const ctx = setup({ subs: [evil] });
  assert.deepEqual(await ctx.push.notify({ event: 'run_finished', count: 1, surface: 'personal' }), { push: 0, webhook: false });
  assert.equal(ctx.fetchImpl.calls.length, 0);
});

test('isAllowedPushEndpoint admits only the push services over https on 443', () => {
  for (const url of [
    'https://fcm.googleapis.com/fcm/send/x',
    'https://updates.push.services.mozilla.com/wpush/v2/x',
    'https://web.push.apple.com/x',
    'https://a.push.services.mozilla.com/x',
    'https://api.push.apple.com/3/device/x',
    'https://wns2-par02p.notify.windows.com/w/?token=x',
    'https://fcm.googleapis.com:443/x',
  ]) assert.equal(isAllowedPushEndpoint(url), true, url);
  for (const url of [
    'http://fcm.googleapis.com/x',
    'https://fcm.googleapis.com:8443/x',
    'https://user:pw@fcm.googleapis.com/x',
    'https://evilfcm.googleapis.com/x',
    'https://fcm.googleapis.com.evil.example/x',
    'https://push.apple.com/x',
    'https://xpush.apple.com/x',
    'https://notify.windows.com/x',
    'https://example.com/x',
    'https://127.0.0.1/x',
    'https://fcm.googleapis.com./x',
    'ftp://fcm.googleapis.com/x',
    'not a url',
    '',
    null,
    undefined,
    42,
    `https://fcm.googleapis.com/${'a'.repeat(REMOTE_LIMITS.PUSH_ENDPOINT_MAX)}`,
  ]) assert.equal(isAllowedPushEndpoint(url), false, String(url));
});

const SSRF_REFUSED = [
  ['literal metadata address over http', 'http://169.254.169.254/latest/meta-data', {}],
  ['literal metadata address over https', 'https://169.254.169.254/', {}],
  ['a name resolving to the metadata address', 'https://metadata.example/x', { 'metadata.example': ['169.254.169.254'] }],
  ['localhost over http', 'http://localhost:8080', { localhost: ['127.0.0.1'] }],
  ['localhost over https', 'https://localhost/x', { localhost: ['127.0.0.1', '::1'] }],
  ['literal ipv6 loopback over http', 'http://[::1]/', {}],
  ['literal ipv6 loopback over https', 'https://[::1]/', {}],
  ['decimal loopback form', 'http://2130706433/', {}],
  ['plain http to a public name', 'http://example.com/', { 'example.com': ['93.184.216.34'] }],
  ['a name resolving to public and loopback', 'https://mixed.example/x', { 'mixed.example': ['93.184.216.34', '127.0.0.1'] }],
  ['ipv4-mapped loopback', 'https://mapped.example/x', { 'mapped.example': ['::ffff:127.0.0.1'] }],
  ['ipv4-mapped loopback in hex form', 'https://mapped.example/x', { 'mapped.example': ['::ffff:7f00:1'] }],
  ['ipv6 link-local', 'https://ll.example/x', { 'll.example': ['fe80::1'] }],
  ['ipv6 link-local with zone', 'https://ll.example/x', { 'll.example': ['fe80::1%eth0'] }],
  ['ipv6 unspecified', 'https://any.example/x', { 'any.example': ['::'] }],
  ['ipv4 unspecified', 'https://any.example/x', { 'any.example': ['0.0.0.0'] }],
  ['ipv6 multicast', 'https://mc.example/x', { 'mc.example': ['ff02::1'] }],
  ['ipv4 multicast', 'https://mc.example/x', { 'mc.example': ['224.0.0.1'] }],
  ['a ts.net name resolving to loopback', 'http://pc.tail1234.ts.net/x', { 'pc.tail1234.ts.net': ['127.0.0.1'] }],
  ['credentials in the url', 'https://user:pw@ntfy.example/x', { 'ntfy.example': ['93.184.216.34'] }],
  ['a non-http scheme', 'ftp://ntfy.example/x', { 'ntfy.example': ['93.184.216.34'] }],
  ['a private-looking name over http', 'http://10.0.0.1.example.com/x', { '10.0.0.1.example.com': ['10.0.0.1'] }],
  ['an address just outside the tailscale range', 'http://100.128.0.1/x', {}],
  ['an address just outside 172.16/12', 'http://172.32.0.1/x', {}],
  ['a lookup failure', 'https://nxdomain.example/x', {}],
  ['an empty lookup answer', 'https://empty.example/x', { 'empty.example': [] }],
  ['an over-long url', `https://ntfy.example/${'a'.repeat(REMOTE_LIMITS.WEBHOOK_URL_MAX)}`, { 'ntfy.example': ['93.184.216.34'] }],
  ['text that is not a url', 'ntfy.example/x', {}],
];

for (const [name, url, table] of SSRF_REFUSED) {
  test(`webhook refuses ${name}`, async () => {
    const ctx = setup({ config: { webhookEnabled: true, webhookUrl: url }, lookupTable: table });
    const result = await ctx.push.notify({ event: 'run_finished', count: 1, surface: 'personal' });
    assert.deepEqual(result, { push: 0, webhook: false });
    assert.equal(ctx.fetchImpl.calls.length, 0, 'nothing is sent');
  });
}

const SSRF_ALLOWED = [
  ['https to a public name', 'https://ntfy.example/x', { 'ntfy.example': ['93.184.216.34'] }],
  ['https to a private LAN name', 'https://lan.example/x', { 'lan.example': ['192.168.1.5'] }],
  ['https to a tailscale name', 'https://pc.tail1234.ts.net/x', { 'pc.tail1234.ts.net': ['100.101.102.103'] }],
  ['http to a 192.168 literal', 'http://192.168.1.9:8080/x', {}],
  ['http to a 172.16/12 literal', 'http://172.16.0.5/x', {}],
  ['http to a tailscale literal', 'http://100.101.102.103/x', {}],
  ['http to a ts.net name', 'http://pc.tail1234.ts.net:8080/x', { 'pc.tail1234.ts.net': ['100.64.1.2'] }],
];

for (const [name, url, table] of SSRF_ALLOWED) {
  test(`webhook allows ${name}`, async () => {
    const ctx = setup({ config: { webhookEnabled: true, webhookUrl: url }, lookupTable: table });
    const result = await ctx.push.notify({ event: 'run_finished', count: 1, surface: 'personal' });
    assert.deepEqual(result, { push: 0, webhook: true });
    assert.equal(ctx.fetchImpl.calls.length, 1);
    assert.equal(ctx.fetchImpl.calls[0].init.redirect, 'error');
  });
}

test('the webhook url is re-validated on every send and non-2xx counts as not delivered', async () => {
  let status = 200;
  const ctx = setup({
    config: { webhookEnabled: true, webhookUrl: 'https://ntfy.example/x' }, lookupTable: { 'ntfy.example': ['93.184.216.34'] }, fetchHandler: () => response(status),
  });
  const event = { event: 'run_finished', count: 1, surface: 'personal' };
  assert.equal((await ctx.push.notify(event)).webhook, true);
  status = 503;
  assert.equal((await ctx.push.notify(event)).webhook, false);
  status = 200;
  ctx.state.config.webhookUrl = 'http://169.254.169.254/';
  assert.equal((await ctx.push.notify(event)).webhook, false);
  assert.equal(ctx.fetchImpl.calls.length, 2);
  ctx.state.config.webhookEnabled = false;
  ctx.state.config.webhookUrl = 'https://ntfy.example/x';
  assert.equal((await ctx.push.notify(event)).webhook, false);
  assert.equal(ctx.fetchImpl.calls.length, 2);
});

test('the bearer token is sent only when stored and is never returned', async () => {
  const ctx = setup({ config: { webhookEnabled: true, webhookUrl: 'https://ntfy.example/x' }, lookupTable: { 'ntfy.example': ['93.184.216.34'] } });
  const token = 'tk_Secret-Token.123';
  assert.equal(ctx.push.hasWebhookToken(), false);
  ctx.push.setWebhookToken(token);
  assert.equal(ctx.push.hasWebhookToken(), true);
  assert.equal(ctx.store.map.get(TOKEN_KEY), token);
  const event = { event: 'run_finished', count: 1, surface: 'personal' };
  const result = await ctx.push.notify(event);
  assert.equal(ctx.fetchImpl.calls[0].init.headers.Authorization, `Bearer ${token}`);
  const surfaced = JSON.stringify([result, ctx.push.hasWebhookToken(), await ctx.push.sendTest()]);
  assert.ok(!surfaced.includes(token));
  ctx.push.setWebhookToken(null);
  assert.equal(ctx.push.hasWebhookToken(), false);
  assert.equal(ctx.store.map.has(TOKEN_KEY), false);
  await ctx.push.notify(event);
  assert.ok(!('Authorization' in ctx.fetchImpl.calls[ctx.fetchImpl.calls.length - 1].init.headers));
});

test('setWebhookToken refuses a token outside printable ASCII or past 256 characters', () => {
  const ctx = setup();
  for (const bad of ['', 'has space', 'tab\there', 'new\nline', 'caf\u00e9', 'a'.repeat(257), 12, {}, undefined]) {
    assert.equal(refusal(() => ctx.push.setWebhookToken(bad)), 'invalid_request/bad_webhook_token', String(bad));
  }
  ctx.push.setWebhookToken('a'.repeat(256));
  assert.equal(ctx.push.hasWebhookToken(), true);
  assert.ok(!ctx.store.map.has('remote_control:record'));
});

test('abortAll aborts requests in flight and later requests behave normally', async () => {
  const sub = makeSubscription(ACTOR.device_id, FCM);
  let started;
  const bothStarted = new Promise((resolve) => { started = resolve; });
  let hang = true;
  const ctx = setup({
    subs: [sub],
    config: { pushEnabled: true, webhookEnabled: true, webhookUrl: 'https://ntfy.example/x' },
    lookupTable: { 'ntfy.example': ['93.184.216.34'] },
    fetchHandler: (url, init) => {
      if (ctx.fetchImpl.calls.length === 2) started();
      return hang ? hangUntilAborted(init) : response(201);
    },
  });
  const pending = ctx.push.notify({ event: 'approval_waiting', count: 1, surface: 'personal' });
  await bothStarted;
  ctx.push.abortAll();
  assert.deepEqual(await pending, { push: 0, webhook: false });
  assert.ok(ctx.fetchImpl.calls.every((call) => call.init.signal.aborted));
  hang = false;
  assert.deepEqual(await ctx.push.notify({ event: 'approval_waiting', count: 1, surface: 'personal' }), { push: 1, webhook: true });
});

test('abortAll during the name lookup stops the webhook before it is sent', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fetchImpl = fakeFetch();
  const push = createRemotePush({
    getSecureStore: () => memoryStore(),
    deviceStore: fakeDeviceStore([]),
    getConfig: () => ({ webhookEnabled: true, webhookUrl: 'https://ntfy.example/x' }),
    fetchImpl,
    lookup: async () => { await gate; return [{ address: '93.184.216.34', family: 4 }]; },
  });
  const pending = push.notify({ event: 'run_finished', count: 1, surface: 'personal' });
  push.abortAll();
  release();
  assert.deepEqual(await pending, { push: 0, webhook: false });
  assert.equal(fetchImpl.calls.length, 0);
});

test('the VAPID pair is created once, stored under the v2 key and reused', async () => {
  const sub = makeSubscription(ACTOR.device_id, FCM);
  const ctx = setup({ subs: [sub] });
  assert.equal(ctx.store.map.size, 0);
  const publicKey = ctx.push.getVapidPublicKey();
  assert.equal(Buffer.from(publicKey, 'base64url').length, 65);
  assert.equal(Buffer.from(publicKey, 'base64url')[0], 0x04);
  assert.equal(ctx.push.getVapidPublicKey(), publicKey);
  const stored = JSON.parse(ctx.store.map.get(VAPID_KEY));
  assert.deepEqual(Object.keys(stored).sort(), ['privateKey', 'publicKey']);
  assert.equal(stored.publicKey, publicKey);
  assert.deepEqual([...ctx.store.map.keys()], [VAPID_KEY]);
  await ctx.push.notify({ event: 'run_finished', count: 1, surface: 'personal' });
  assert.ok(ctx.fetchImpl.calls[0].init.headers.Authorization.endsWith(`k=${publicKey}`));
  const again = createRemotePush({ getSecureStore: () => ctx.store, deviceStore: ctx.deviceStore, getConfig: () => ({}) });
  assert.equal(again.getVapidPublicKey(), publicKey);
  assert.ok(!JSON.stringify(Object.keys(ctx.push)).includes('rivate'));
});

test('forgetKeys deletes the VAPID pair and the webhook token', () => {
  const ctx = setup();
  const first = ctx.push.getVapidPublicKey();
  ctx.push.setWebhookToken('abc123');
  assert.equal(ctx.store.map.size, 2);
  ctx.push.forgetKeys();
  assert.equal(ctx.store.map.size, 0);
  assert.equal(ctx.push.hasWebhookToken(), false);
  assert.notEqual(ctx.push.getVapidPublicKey(), first);
});

test('an unready or plaintext secure store refuses keys and sends nothing', async () => {
  const sub = makeSubscription(ACTOR.device_id, FCM);
  for (const store of [memoryStore({ ready: false }), memoryStore({ backend: 'basic_text' })]) {
    const ctx = setup({ subs: [sub], store });
    assert.equal(refusal(() => ctx.push.getVapidPublicKey()), 'not_reachable/secure_store');
    assert.equal(refusal(() => ctx.push.setWebhookToken('abc')), 'not_reachable/secure_store');
    assert.deepEqual(await ctx.push.notify({ event: 'run_finished', count: 1, surface: 'personal' }), { push: 0, webhook: false });
    assert.equal(ctx.fetchImpl.calls.length, 0);
    assert.equal(store.map.size, 0);
  }
  const noStore = createRemotePush({ getSecureStore: () => null, deviceStore: fakeDeviceStore([]), getConfig: () => ({}) });
  assert.equal(refusal(() => noStore.getVapidPublicKey()), 'not_reachable/secure_store');
});

test('push.vapid_key answers only while Web Push is on', async () => {
  const ctx = setup({ config: { pushEnabled: false } });
  assert.equal(await refusalAsync(() => ctx.push.handlers['push.vapid_key'](ACTOR, {})), 'invalid_request/push_off');
  assert.equal(ctx.store.map.size, 0, 'no key is created while off');
  ctx.state.config = { pushEnabled: true };
  const result = await ctx.push.handlers['push.vapid_key'](ACTOR, {});
  assert.deepEqual(Object.keys(result), ['public_key']);
  assert.equal(result.public_key, ctx.push.getVapidPublicKey());
});

test('push.subscribe stores a valid subscription and refuses bad endpoints, keys and the off state', async () => {
  const ctx = setup();
  const sub = makeSubscription(ACTOR.device_id, FCM);
  const params = { endpoint: FCM, keys: { p256dh: sub.p256dh, auth: sub.auth } };
  const subscribe = ctx.push.handlers['push.subscribe'];
  assert.deepEqual(await subscribe(ACTOR, { ...params, extra: 'ignored' }), { subscribed: true });
  assert.deepEqual(ctx.deviceStore.calls, [{ deviceId: ACTOR.device_id, value: { endpoint: FCM, p256dh: sub.p256dh, auth: sub.auth } }]);

  for (const endpoint of ['https://evil.example/x', 'http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'not a url', 7]) {
    assert.equal(await refusalAsync(() => subscribe(ACTOR, { ...params, endpoint })), 'invalid_request/bad_push_endpoint');
  }
  for (const keys of [
    { p256dh: sub.p256dh, auth: 'AAAA' },
    { p256dh: sub.p256dh.slice(0, 40), auth: sub.auth },
    { p256dh: sub.p256dh },
    null,
  ]) {
    assert.equal(await refusalAsync(() => subscribe(ACTOR, { endpoint: FCM, keys })), 'invalid_request/bad_push_keys');
  }
  assert.equal(await refusalAsync(() => subscribe(ACTOR, null)), 'invalid_request/bad_push_endpoint');
  assert.equal(ctx.deviceStore.calls.length, 1);

  ctx.state.config = { pushEnabled: false };
  assert.equal(await refusalAsync(() => subscribe(ACTOR, params)), 'invalid_request/push_off');
  assert.equal(ctx.deviceStore.calls.length, 1);
});

test('push.unsubscribe always succeeds, even with Web Push off', async () => {
  const ctx = setup({ config: { pushEnabled: false } });
  assert.deepEqual(await ctx.push.handlers['push.unsubscribe'](ACTOR, {}), { subscribed: false });
  assert.deepEqual(ctx.deviceStore.calls, [{ deviceId: ACTOR.device_id, value: null }]);
});

test('the service and its handlers are frozen', () => {
  const ctx = setup();
  assert.ok(Object.isFrozen(ctx.push));
  assert.ok(Object.isFrozen(ctx.push.handlers));
  assert.deepEqual(Object.keys(ctx.push.handlers).sort(), ['push.subscribe', 'push.unsubscribe', 'push.vapid_key']);
});
