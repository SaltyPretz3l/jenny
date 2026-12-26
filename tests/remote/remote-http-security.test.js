'use strict';

// The HTTP boundary of Desktop Remote Control (row 229 R1.1): Host and Origin
// tables, the session cookie, CSRF, body caps, the closed route table and the
// socket fence. Real sockets on 127.0.0.1 with an ephemeral port.

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');

const { createRemoteDeviceStore } = require('../../services/remote/remote-device-store');
const { createPairingService } = require('../../services/remote/remote-pairing');
const { createRemoteEventBus } = require('../../services/remote/remote-event-bus');
const { createRemoteHttpServer, CSRF_HEADER, clientAddressOf } = require('../../services/remote/remote-http-server');
const { remoteError } = require('../../services/remote/remote-errors');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');

const HOST = 'pc.tail1234.ts.net';
const ORIGIN = `https://${HOST}`;
const API = '/api/remote/v1';
const CUSTOM_HOST = 'jenny.example.net';
const SERVE_ENTRY = { origin: ORIGIN, host: HOST, transport: 'loopback_https', listener: 'loopback', kind: 'tailscale' };
const CUSTOM_ENTRY = { origin: `https://${CUSTOM_HOST}`, host: CUSTOM_HOST, transport: 'loopback_https', listener: 'loopback', kind: 'custom' };

function memorySecureStore() {
  const values = new Map();
  return {
    getStatus: () => ({ ready: true, storageBackend: 'dpapi' }),
    get: (key) => values.get(key) || '',
    set: (key, value) => { values.set(key, String(value)); },
    delete: (key) => { values.delete(key); },
  };
}

async function setup(t, overrides = {}) {
  const secureStore = memorySecureStore();
  const deviceStore = createRemoteDeviceStore({ getSecureStore: () => secureStore });
  const pairing = createPairingService({ deviceStore });
  const eventBus = createRemoteEventBus({ bootEpoch: 'boot1' });
  const calls = [];
  const state = { admitted: true };
  const uploads = new Map();
  const prechecks = [];
  const reservations = [];
  const server = createRemoteHttpServer({
    getOrigins: () => [
      SERVE_ENTRY, CUSTOM_ENTRY,
      { origin: 'http://192.168.1.20:41720', host: '192.168.1.20:41720', transport: 'lan_http', listener: 'lan', kind: 'lan' },
    ],
    deviceStore,
    pairing,
    eventBus,
    dispatch: async (actor, body) => {
      calls.push({ actor, body });
      if (body.operation === 'boom') throw new Error('secret path C:\\Users\\x');
      if (body.operation === 'refuse') throw remoteError('desktop_only', 'run_mode');
      if (body.operation === 'device.sign_out' && state.signOutGate) await state.signOutGate;
      if (body.operation === 'device.sign_out') return { ok: true, request_id: body.request_id, data: { signed_out: true } };
      return { ok: true, request_id: body.request_id, data: { echo: body.operation } };
    },
    assets: {
      // Mirrors the asset store: a chat the phone cannot see is refused before any byte is read.
      precheck: (actor, meta) => {
        prechecks.push({ actor, meta });
        if (meta.targetId === 'hidden') throw remoteError('not_found');
      },
      reserve: (deviceId, { kind }, size) => {
        const held = { deviceId, kind, size, released: false };
        reservations.push(held);
        return () => { held.released = true; };
      },
      upload: async (actor, meta, bytes) => {
        uploads.set('rasset_' + 'a'.repeat(32), { actor, meta, bytes });
        return { asset_id: 'rasset_' + 'a'.repeat(32), kind: meta.kind, name: meta.name, size: bytes.length };
      },
      read: async (actor, assetId) => {
        const found = uploads.get(assetId);
        if (!found || found.actor.device_id !== actor.device_id) throw remoteError('not_found');
        return { bytes: found.bytes, mime: found.meta.kind === 'image' ? 'image/png' : 'text/html', inline: true };
      },
    },
    getStaticAssets: () => new Map([
      ['/', { body: Buffer.from('<!doctype html><title>Jenny</title>'), contentType: 'text/html; charset=utf-8' }],
      ['/app.js', { body: Buffer.from('void 0;'), packed: Buffer.from('packed'), contentType: 'text/javascript; charset=utf-8' }],
    ]),
    isAdmitted: () => state.admitted,
    ...overrides,
  });
  const bound = await server.listen({ port: 0 });
  t.after(async () => {
    await server.close();
    eventBus.dispose();
  });
  return { server, port: bound.port, deviceStore, pairing, eventBus, calls, state, uploads, prechecks, reservations };
}

function call(port, { method = 'GET', path = '/', headers = {}, body = null, host = HOST } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const request = http.request({
      host: '127.0.0.1', port, method, path, agent: false,
      headers: { Host: host, ...(payload ? { 'Content-Length': payload.length } : {}), ...headers },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const raw = Buffer.concat(chunks);
        let json;
        try { json = JSON.parse(raw.toString('utf8')); } catch { json = null; }
        resolve({ status: response.statusCode, headers: response.headers, raw, json });
      });
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end(payload || undefined);
  });
}

const JSON_POST = { 'Content-Type': 'application/json', Origin: ORIGIN };

async function pair(ctx) {
  const window = ctx.pairing.open({ origin: ORIGIN, transport: 'loopback_https' });
  const answer = await call(ctx.port, {
    method: 'POST', path: `${API}/pair`, headers: JSON_POST,
    body: { token: window.token, device_label: 'Phone' },
  });
  assert.equal(answer.status, 200);
  const cookie = String(answer.headers['set-cookie'][0]).split(';')[0];
  return { answer, cookie, csrf: answer.json.csrf_token, deviceId: answer.json.device.device_id };
}

function command(ctx, session, operation, extraHeaders = {}) {
  return call(ctx.port, {
    method: 'POST', path: `${API}/command`,
    headers: { ...JSON_POST, Cookie: session.cookie, [CSRF_HEADER]: session.csrf, ...extraHeaders },
    body: { v: 1, request_id: 'req_1', operation, params: {} },
  });
}

test('an unknown Host is answered 421 and reveals nothing', async (t) => {
  const ctx = await setup(t);
  for (const host of ['evil.example', `127.0.0.1:${ctx.port}`, 'localhost', '192.168.1.20:41720', `${HOST}.evil.example`]) {
    const answer = await call(ctx.port, { host });
    assert.equal(answer.status, 421, host);
    assert.deepEqual(answer.json, { ok: false });
  }
  // The LAN origin is not served on the loopback listener.
  assert.equal(ctx.calls.length, 0);
});

test('static files come from the fixed table with strict headers', async (t) => {
  const ctx = await setup(t);
  const index = await call(ctx.port, { path: '/' });
  assert.equal(index.status, 200);
  assert.match(index.headers['content-type'], /^text\/html/);
  assert.equal(index.headers['cache-control'], 'no-store');
  assert.equal(index.headers['x-content-type-options'], 'nosniff');
  assert.equal(index.headers['x-frame-options'], 'DENY');
  assert.match(index.headers['content-security-policy'], /default-src 'self'/);
  assert.match(index.headers['content-security-policy'], /frame-ancestors 'none'/);
  for (const [headers, body] of [[{}, 'void 0;'], [{ 'Accept-Encoding': 'gzip, br' }, 'packed']]) assert.equal(String((await call(ctx.port, { path: '/app.js', headers })).raw), body);
  for (const path of ['/package.json', '/../package.json', '/%2e%2e/main.js', '/app.js/', '//app.js', '/locales/..%2fx', '/a\\b']) {
    const answer = await call(ctx.port, { path });
    assert.equal(answer.status, 404, path);
  }
  assert.equal((await call(ctx.port, { method: 'POST', path: '/' })).status, 404);
});

test('pairing sets a host-only HttpOnly cookie and returns the session', async (t) => {
  const ctx = await setup(t);
  const session = await pair(ctx);
  const setCookie = String(session.answer.headers['set-cookie'][0]);
  assert.match(setCookie, /^__Host-jenny-remote=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Strict; Secure$/);
  assert.equal(session.answer.json.ok, true);
  assert.equal(session.answer.json.boot_epoch, 'boot1');
  assert.equal(session.answer.json.capabilities.secure_context, true);
  assert.match(session.deviceId, /^rdev_/);
  assert.ok(!JSON.stringify(session.answer.json).includes(setCookie.split('=')[1].split(';')[0]));

  const read = await call(ctx.port, { path: `${API}/session`, headers: { Cookie: session.cookie } });
  assert.equal(read.status, 200);
  assert.equal(read.json.csrf_token, session.csrf);
  assert.equal(read.json.device.device_id, session.deviceId);
  // The store slides the session forward on use, so the cookie is sent again
  // with a fresh lifetime; without it the browser drops it 30 days after pairing.
  const again = String(read.headers['set-cookie']);
  assert.ok(again.startsWith(`${session.cookie};`), 'the same cookie, re-issued');
  assert.match(again, /Max-Age=2592000; HttpOnly; SameSite=Strict; Secure/);
});

test('pairing needs the right Origin, JSON, a small body and a live window', async (t) => {
  const ctx = await setup(t);
  const window = ctx.pairing.open({ origin: ORIGIN, transport: 'loopback_https' });
  const body = { token: window.token, device_label: 'Phone' };
  const noOrigin = await call(ctx.port, { method: 'POST', path: `${API}/pair`, headers: { 'Content-Type': 'application/json' }, body });
  assert.equal(noOrigin.status, 401);
  const wrongOrigin = await call(ctx.port, {
    method: 'POST', path: `${API}/pair`, headers: { ...JSON_POST, Origin: 'https://evil.example' }, body,
  });
  assert.equal(wrongOrigin.status, 401);
  const form = await call(ctx.port, {
    method: 'POST', path: `${API}/pair`, headers: { Origin: ORIGIN, 'Content-Type': 'text/plain' }, body,
  });
  assert.equal(form.status, 400);
  const big = await call(ctx.port, {
    method: 'POST', path: `${API}/pair`, headers: JSON_POST, body: { token: window.token, device_label: 'x'.repeat(8192) },
  });
  assert.equal(big.status, 413);
  // None of the refusals above spent the window.
  assert.equal(ctx.pairing.status().open, true);
  assert.equal(ctx.deviceStore.count(), 0);
  const good = await call(ctx.port, { method: 'POST', path: `${API}/pair`, headers: JSON_POST, body });
  assert.equal(good.status, 200);
  const again = await call(ctx.port, { method: 'POST', path: `${API}/pair`, headers: JSON_POST, body });
  assert.notEqual(again.status, 200);
  assert.equal(ctx.deviceStore.count(), 1);
});

test('a command needs cookie, CSRF header and Origin together', async (t) => {
  const ctx = await setup(t);
  const session = await pair(ctx);
  const ok = await command(ctx, session, 'sessions.list');
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { ok: true, request_id: 'req_1', data: { echo: 'sessions.list' } });
  assert.equal(ctx.calls[0].actor.device_id, session.deviceId);
  assert.equal(ctx.calls[0].actor.transport, 'loopback_https');

  const before = ctx.calls.length;
  const refusals = [
    await command(ctx, session, 'x', { Cookie: '' }),
    await command(ctx, session, 'x', { Cookie: `${session.cookie}; ${session.cookie}` }),
    await command(ctx, session, 'x', { Cookie: session.cookie.replace('__Host-jenny-remote', 'jenny-remote') }),
    await command(ctx, session, 'x', { [CSRF_HEADER]: '' }),
    await command(ctx, session, 'x', { [CSRF_HEADER]: session.csrf.slice(0, -1) + (session.csrf.endsWith('A') ? 'B' : 'A') }),
    await command(ctx, session, 'x', { Origin: 'https://evil.example' }),
    await command(ctx, session, 'x', { Origin: 'null' }),
    await command(ctx, session, 'x', { Origin: '' }),
  ];
  for (const answer of refusals) {
    assert.equal(answer.status, 401);
    assert.equal(answer.json.ok, false);
    assert.equal(answer.json.reason, 'unauthorized');
  }
  const notJson = await command(ctx, session, 'x', { 'Content-Type': 'text/plain' });
  assert.equal(notJson.status, 400);
  assert.equal(ctx.calls.length, before);
});

test('a command body over the cap is refused before it is read', async (t) => {
  const ctx = await setup(t);
  const session = await pair(ctx);
  const answer = await call(ctx.port, {
    method: 'POST', path: `${API}/command`,
    headers: { ...JSON_POST, Cookie: session.cookie, [CSRF_HEADER]: session.csrf, 'Content-Length': REMOTE_LIMITS.COMMAND_BODY_MAX_BYTES + 1 },
    body: '{', // Its stated size is enough to refuse it: the rest is never waited for.
  });
  assert.equal(answer.status, 413);
  const broken = await call(ctx.port, {
    method: 'POST', path: `${API}/command`,
    headers: { ...JSON_POST, Cookie: session.cookie, [CSRF_HEADER]: session.csrf }, body: '{"v":1,',
  });
  assert.equal(broken.status, 400);
  assert.equal(ctx.calls.length, 0);
});

test('handler errors surface typed and never leak a message', async (t) => {
  const ctx = await setup(t);
  const session = await pair(ctx);
  const boom = await command(ctx, session, 'boom');
  assert.equal(boom.status, 503);
  assert.ok(!boom.raw.toString('utf8').includes('secret'));
  const refused = await command(ctx, session, 'refuse');
  assert.equal(refused.status, 403);
  assert.equal(refused.json.reason, 'desktop_only');
  assert.match(refused.json.error_code, /^CMP-REMOTE-\d{4}$/);
});

test('sign-out clears the cookie; a revoked device is refused and its sockets cut', async (t) => {
  const ctx = await setup(t);
  const session = await pair(ctx);
  const out = await command(ctx, session, 'device.sign_out');
  assert.match(String(out.headers['set-cookie'][0]), /^__Host-jenny-remote=; Path=\/; Max-Age=0; /);

  // The session ended once the answer had left; nothing of the device remains.
  for (let i = 0; i < 100 && ctx.deviceStore.count() > 0; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(ctx.deviceStore.count(), 0);
  const after = await command(ctx, session, 'sessions.list');
  assert.equal(after.status, 401);
  assert.equal((await call(ctx.port, { path: `${API}/session`, headers: { Cookie: session.cookie } })).status, 401);
});

test('a phone that drops the connection while signing out still loses its session', async (t) => {
  const ctx = await setup(t);
  const session = await pair(ctx);
  let open;
  ctx.state.signOutGate = new Promise((resolve) => { open = resolve; });
  const payload = Buffer.from(JSON.stringify({ v: 1, request_id: 'req_1', operation: 'device.sign_out', params: {} }));
  const request = http.request({
    host: '127.0.0.1', port: ctx.port, method: 'POST', path: `${API}/command`, agent: false,
    headers: { Host: HOST, 'Content-Length': payload.length, ...JSON_POST, Cookie: session.cookie, [CSRF_HEADER]: session.csrf },
  });
  request.on('error', () => {});
  request.end(payload);
  for (let i = 0; i < 100 && ctx.calls.length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
  request.destroy();
  await new Promise((r) => setTimeout(r, 30));
  open();
  for (let i = 0; i < 100 && ctx.deviceStore.count() > 0; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(ctx.deviceStore.count(), 0);
});

test('the event stream needs a session, replays nothing by default and is cut on revoke', async (t) => {
  const ctx = await setup(t);
  assert.equal((await call(ctx.port, { path: `${API}/events` })).status, 401);
  const session = await pair(ctx);
  const frames = [];
  const closed = new Promise((resolve) => {
    const request = http.request({
      host: '127.0.0.1', port: ctx.port, path: `${API}/events`, agent: false,
      headers: { Host: HOST, Cookie: session.cookie, Accept: 'text/event-stream' },
    }, (response) => {
      assert.equal(response.statusCode, 200);
      assert.match(response.headers['content-type'], /^text\/event-stream/);
      response.on('data', (chunk) => {
        frames.push(chunk.toString('utf8'));
        if (frames.join('').includes('turn_started')) {
          ctx.eventBus.revokeDevice(session.deviceId);
          ctx.server.severDevice(session.deviceId);
        }
      });
      response.on('close', resolve);
      response.on('error', () => {});
    });
    request.on('error', resolve);
    request.end();
  });
  // Publish once the stream is registered.
  for (let i = 0; i < 200 && ctx.eventBus.streamCount() === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(ctx.eventBus.streamCount(), 1);
  ctx.eventBus.publish('turn_started', { stream_id: 's1' }, { sessionId: 'session_a' });
  await closed;
  assert.match(frames.join(''), /turn_started/);
  assert.equal(ctx.eventBus.streamCount(), 0);
});

test('a refused stream answers typed JSON, not an event stream', async (t) => {
  const ctx = await setup(t, {});
  const session = await pair(ctx);
  ctx.eventBus.dispose();
  const answer = await call(ctx.port, { path: `${API}/events`, headers: { Cookie: session.cookie } });
  assert.equal(answer.status, 503);
  assert.match(answer.headers['content-type'], /^application\/json/);
  assert.equal(answer.json.ok, false);
});

test('uploads are raw, capped per kind and owned by the device', async (t) => {
  const ctx = await setup(t);
  const session = await pair(ctx);
  const headers = {
    Origin: ORIGIN, Cookie: session.cookie, [CSRF_HEADER]: session.csrf,
    'Content-Type': 'application/octet-stream', 'x-jenny-asset-kind': 'image',
    'x-jenny-asset-name': encodeURIComponent('photo 1.png'), 'x-jenny-asset-target': 'session_a',
  };
  const stored = await call(ctx.port, { method: 'POST', path: `${API}/assets/upload`, headers, body: Buffer.from([1, 2, 3]) });
  assert.equal(stored.status, 200);
  assert.equal(stored.json.data.size, 3);
  const kept = ctx.uploads.get(stored.json.data.asset_id);
  assert.deepEqual(kept.meta, { kind: 'image', name: 'photo 1.png', scope: 'personal', targetId: 'session_a' });

  const noCsrf = await call(ctx.port, { method: 'POST', path: `${API}/assets/upload`, headers: { ...headers, [CSRF_HEADER]: '' }, body: Buffer.from([1]) });
  assert.equal(noCsrf.status, 401);
  const badKind = await call(ctx.port, { method: 'POST', path: `${API}/assets/upload`, headers: { ...headers, 'x-jenny-asset-kind': 'video' }, body: Buffer.from([1]) });
  assert.equal(badKind.status, 400);
  const empty = await call(ctx.port, { method: 'POST', path: `${API}/assets/upload`, headers, body: Buffer.alloc(0) });
  assert.equal(empty.status, 400);
  const tooBig = await answerBeforeBody(ctx.port, { ...headers, 'x-jenny-asset-kind': 'file' },
    REMOTE_LIMITS.UPLOAD_FILE_MAX_BYTES + 1);
  assert.deepEqual(tooBig, { status: 413, connection: 'close' });

  const read = await call(ctx.port, { path: `${API}/assets/${stored.json.data.asset_id}`, headers: { Cookie: session.cookie } });
  assert.equal(read.status, 200);
  assert.equal(read.headers['content-type'], 'image/png');
  assert.equal(read.headers['content-disposition'], 'inline');
  assert.equal((await call(ctx.port, { path: `${API}/assets/${stored.json.data.asset_id}` })).status, 401);
  assert.equal((await call(ctx.port, { path: `${API}/assets/not-an-id`, headers: { Cookie: session.cookie } })).status, 404);
  // JB-012: every admitted body held its declared bytes while read, and gave them back, stored or refused.
  assert.deepEqual(ctx.reservations[0], { deviceId: session.deviceId, kind: 'image', size: 3, released: true });
  assert.ok(ctx.reservations.every((held) => held.released), JSON.stringify(ctx.reservations));
});

test('a type that is not a verified image is never served inline', async (t) => {
  const ctx = await setup(t);
  const session = await pair(ctx);
  const headers = {
    Origin: ORIGIN, Cookie: session.cookie, [CSRF_HEADER]: session.csrf,
    'x-jenny-asset-kind': 'file', 'x-jenny-asset-name': 'a.html', 'x-jenny-asset-target': 'session_a',
  };
  const stored = await call(ctx.port, { method: 'POST', path: `${API}/assets/upload`, headers, body: Buffer.from('<script>') });
  const read = await call(ctx.port, { path: `${API}/assets/${stored.json.data.asset_id}`, headers: { Cookie: session.cookie } });
  assert.equal(read.headers['content-type'], 'application/octet-stream');
  assert.equal(read.headers['content-disposition'], 'attachment');
});

test('v1.1: session image assets require auth, stay no-store inline for verified images and refuse traversal', async (t) => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const ctx = await setup(t, {
    assets: {
      precheck: () => {},
      reserve: () => () => {},
      upload: async () => ({}),
      read: () => { throw remoteError('not_found'); },
      readSessionImage: async (_actor, sid, aid) => {
        if (sid === 'sess_1' && aid === 'image_1') return { bytes: png, mime: 'image/png', inline: true };
        throw remoteError('not_found');
      },
    },
  });
  const session = await pair(ctx);
  const ok = await call(ctx.port, { path: `${API}/sessions/sess_1/assets/image_1`, headers: { Cookie: session.cookie } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['content-type'], 'image/png');
  assert.equal(ok.headers['content-disposition'], 'inline');
  assert.equal(ok.headers['cache-control'], 'no-store');
  assert.equal(ok.headers['x-content-type-options'], 'nosniff');
  assert.equal((await call(ctx.port, { path: `${API}/sessions/sess_1/assets/image_1` })).status, 401);
  assert.equal((await call(ctx.port, { path: `${API}/sessions/sess_1/assets/missing`, headers: { Cookie: session.cookie } })).status, 404);
  assert.equal((await call(ctx.port, { path: `${API}/sessions/../etc/assets/image_1`, headers: { Cookie: session.cookie } })).status, 404);
});

test('nothing is served while admission is denied, and close severs every socket', async (t) => {
  const ctx = await setup(t);
  const session = await pair(ctx);
  ctx.state.admitted = false;
  assert.equal((await call(ctx.port, { path: '/' })).status, 503);
  assert.equal((await command(ctx, session, 'sessions.list')).status, 503);
  assert.equal(ctx.calls.length, 0);
  ctx.state.admitted = true;

  const agent = new http.Agent({ keepAlive: true });
  await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: ctx.port, path: '/', agent, headers: { Host: HOST } }, (response) => {
      response.resume();
      response.on('end', resolve);
    }).on('error', reject);
  });
  assert.ok(ctx.server.socketCount() >= 1);
  ctx.server.sever();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ctx.server.socketCount(), 0);
  agent.destroy();
  await ctx.server.close();
  assert.equal(ctx.server.isListening(), false);
  await assert.rejects(call(ctx.port, { path: '/' }));
});

test('listen refuses a public or wildcard LAN address and leaves nothing bound', async (t) => {
  const ctx = await setup(t);
  await ctx.server.close();
  for (const lanAddress of ['0.0.0.0', '8.8.8.8', '127.0.0.1', '100.64.0.1', '::']) {
    await assert.rejects(ctx.server.listen({ port: 0, lanAddress }), (err) => err.reason === 'invalid_request');
    assert.equal(ctx.server.isListening(), false);
  }
});

// A request whose body never arrives: an answer can only come from a server that did not wait for it.
function answerBeforeBody(port, headers, declared = 1_000_000) {
  return new Promise((resolve) => {
    let timer = null;
    const request = http.request({
      host: '127.0.0.1', port, method: 'POST', path: `${API}/assets/upload`, agent: false,
      headers: { Host: HOST, 'Content-Length': declared, ...headers },
    }, (response) => {
      clearTimeout(timer);
      response.resume();
      resolve({ status: response.statusCode, connection: response.headers.connection });
      request.destroy();
    });
    request.on('error', () => {});
    timer = setTimeout(() => { resolve({ status: 'waited for the body' }); request.destroy(); }, 1500);
    request.flushHeaders();
  });
}

function uploadHeaders(session, extra = {}) {
  return {
    Origin: ORIGIN, Cookie: session.cookie, [CSRF_HEADER]: session.csrf,
    'Content-Type': 'application/octet-stream', 'x-jenny-asset-kind': 'image',
    'x-jenny-asset-name': 'p.png', 'x-jenny-asset-target': 'session_a', ...extra,
  };
}

test('R5.2: a chat the phone cannot see is refused before the body is read, and the socket is closed', async (t) => {
  const ctx = await setup(t);
  const session = await pair(ctx);
  const refused = await answerBeforeBody(ctx.port, uploadHeaders(session, { 'x-jenny-asset-target': 'hidden' }));
  assert.equal(refused.status, 404);
  assert.equal(refused.connection, 'close');
  assert.deepEqual(ctx.prechecks.map((row) => row.meta.targetId), ['hidden']);
  assert.equal(ctx.uploads.size, 0);
  // The same early answer for a missing session and a bad kind.
  assert.equal((await answerBeforeBody(ctx.port, uploadHeaders(session, { Cookie: '' }))).status, 401);
  assert.equal((await answerBeforeBody(ctx.port, uploadHeaders(session, { 'x-jenny-asset-kind': 'video' }))).status, 400);
  assert.equal(ctx.uploads.size, 0);
  assert.equal(ctx.reservations.length, 0);
});

test('R5.2: uploads are rate limited per device with a sliding window', async (t) => {
  const clock = { at: 1_800_000_000_000 };
  const ctx = await setup(t, { now: () => clock.at });
  const session = await pair(ctx);
  const send = () => call(ctx.port, {
    method: 'POST', path: `${API}/assets/upload`, headers: uploadHeaders(session), body: Buffer.from([1, 2, 3]),
  });
  const half = REMOTE_LIMITS.UPLOAD_RATE_PER_MINUTE / 2;
  for (let i = 0; i < half; i += 1) assert.equal((await send()).status, 200);
  clock.at += 40_000;
  for (let i = 0; i < half; i += 1) assert.equal((await send()).status, 200);
  const over = await send();
  assert.equal(over.status, 429);
  assert.equal(over.json.reason, 'rate_limited');
  // 61 s after the first burst only the second burst is still in the window.
  clock.at += 21_000;
  for (let i = 0; i < half; i += 1) assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 429);
});

test('R5.2: pairing failures are counted per forwarded client address on the loopback listener', async (t) => {
  const ctx = await setup(t);
  const window = ctx.pairing.open({ origin: ORIGIN, transport: 'loopback_https' });
  const pairAs = (forwarded, proof) => call(ctx.port, {
    method: 'POST', path: `${API}/pair`,
    headers: { ...JSON_POST, ...(forwarded ? { 'X-Forwarded-For': forwarded } : {}) },
    body: { ...proof, device_label: 'Phone' },
  });
  for (let i = 0; i < REMOTE_LIMITS.PAIRING_MAX_FAILURES; i += 1) {
    assert.equal((await pairAs('100.64.0.5', { code: 'AAAAAAAA' })).status, 403);
  }
  assert.equal((await pairAs('100.64.0.5', { token: window.token })).status, 429);
  assert.equal(ctx.pairing.status().open, true);
  // Another client behind the same Serve pairs; a proxy chain is read from its last hop.
  assert.equal((await pairAs('9.9.9.9, 100.64.0.5', { token: window.token })).status, 429);
  assert.equal((await pairAs('100.64.0.6', { token: window.token })).status, 200);
});

test('JB-241: a custom HTTPS origin counts pairing failures per forwarded client, so one client cannot lock the window for the rest', async (t) => {
  const ctx = await setup(t);
  const window = ctx.pairing.open({ origin: CUSTOM_ENTRY.origin, transport: 'loopback_https' });
  const pairAs = (forwarded, proof) => call(ctx.port, {
    method: 'POST', path: `${API}/pair`, host: CUSTOM_HOST,
    headers: { ...JSON_POST, Origin: CUSTOM_ENTRY.origin, ...(forwarded ? { 'X-Forwarded-For': forwarded } : {}) }, body: { ...proof, device_label: 'Phone' },
  });
  for (let i = 0; i < REMOTE_LIMITS.PAIRING_MAX_FAILURES; i += 1) {
    assert.equal((await pairAs('100.64.0.10', { code: 'AAAAAAAA' })).status, 403);
  }
  assert.equal((await pairAs('100.64.0.10', { token: window.token })).status, 429);
  assert.equal(ctx.pairing.status().open, true);
  assert.equal((await pairAs('100.64.0.11', { token: window.token })).status, 200);
});

test('JB-241: a rotating forwarded address still meets the global ceiling, which closes the window for everyone', async (t) => {
  const ctx = await setup(t);
  ctx.pairing.open({ origin: CUSTOM_ENTRY.origin, transport: 'loopback_https' });
  for (let i = 0; i < REMOTE_LIMITS.PAIRING_MAX_FAILURES_TOTAL; i += 1) {
    const res = await call(ctx.port, {
      method: 'POST', path: `${API}/pair`, host: CUSTOM_HOST,
      headers: { ...JSON_POST, Origin: CUSTOM_ENTRY.origin, 'X-Forwarded-For': `100.64.1.${i + 1}` }, body: { code: 'AAAAAAAA', device_label: 'Phone' },
    });
    assert.equal(res.status, 403);
  }
  assert.equal(ctx.pairing.status().open, false);
});

test('R5.2: the client address is the socket, except a forwarded one on loopback', () => {
  const req = (remoteAddress, forwarded) => ({ socket: { remoteAddress }, headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded } });
  const lan = { listener: 'lan', kind: 'lan' };
  assert.equal(clientAddressOf(req('127.0.0.1', '100.64.0.5'), SERVE_ENTRY), '100.64.0.5');
  assert.equal(clientAddressOf(req('::ffff:127.0.0.1', '100.64.0.5'), SERVE_ENTRY), '100.64.0.5');
  assert.equal(clientAddressOf(req('127.0.0.1', 'fd7a:115c:a1e0::1'), SERVE_ENTRY), 'fd7a:115c:a1e0::1');
  assert.equal(clientAddressOf(req('127.0.0.1', '1.1.1.1, 100.64.0.5'), SERVE_ENTRY), '100.64.0.5');
  // No header, or one that is not an address: the loopback address is the key.
  assert.equal(clientAddressOf(req('127.0.0.1'), SERVE_ENTRY), '127.0.0.1');
  assert.equal(clientAddressOf(req('127.0.0.1', 'not an address'), SERVE_ENTRY), '127.0.0.1');
  assert.equal(clientAddressOf(req('127.0.0.1', ''), SERVE_ENTRY), '127.0.0.1');
  // JB-241: a custom origin's proxy names the client by its forwarded address (last hop); with none, one key per origin.
  assert.equal(clientAddressOf(req('127.0.0.1', '100.64.0.5'), CUSTOM_ENTRY), '100.64.0.5');
  assert.equal(clientAddressOf(req('127.0.0.1', '1.1.1.1, 100.64.0.5'), CUSTOM_ENTRY), '100.64.0.5');
  assert.equal(clientAddressOf(req('127.0.0.1'), CUSTOM_ENTRY), `origin:${CUSTOM_ENTRY.origin}`);
  assert.equal(clientAddressOf(req('127.0.0.1', 'not an address'), CUSTOM_ENTRY), `origin:${CUSTOM_ENTRY.origin}`);
  assert.equal(clientAddressOf(req('127.0.0.1'), { ...SERVE_ENTRY, kind: undefined }), `origin:${ORIGIN}`);
  // Tailscale Serve names the signed-in user: preferred over the address; a custom origin never trusts that header.
  const login = (value, forwarded) => ({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'tailscale-user-login': value, ...(forwarded ? { 'x-forwarded-for': forwarded } : {}) } });
  assert.equal(clientAddressOf(login('ana@example.com', '100.64.0.5'), SERVE_ENTRY), 'login:ana@example.com');
  assert.notEqual(clientAddressOf(login('ana@example.com', '100.64.0.5'), CUSTOM_ENTRY), 'login:ana@example.com');
  assert.equal(clientAddressOf(login('', '100.64.0.5'), SERVE_ENTRY), '100.64.0.5');
  assert.equal(clientAddressOf({ socket: { remoteAddress: '192.168.1.44' }, headers: { 'tailscale-user-login': 'x@y.z' } }, lan), '192.168.1.44');
  // Never trusted on the LAN listener.
  assert.equal(clientAddressOf(req('192.168.1.44', '100.64.0.5'), lan), '192.168.1.44');
  assert.equal(clientAddressOf(req('::ffff:192.168.1.44', '100.64.0.5'), lan), '192.168.1.44');
  assert.equal(clientAddressOf({ socket: null, headers: {} }, lan), '');
});
