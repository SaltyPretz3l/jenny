'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createOnDemandStaticFiles } = require('../../services/host/http-primitives');
const { createHttpServer } = require('../../server/http-server');
const { AuthService } = require('../../server/auth-service');
const { cachedPasswordHasher } = require('./helpers/cached-password-hasher');
const { ClientRegistry } = require('../../server/client-registry');
const { ControlLeases } = require('../../server/control-leases');
const { CommandReceipts } = require('../../server/command-receipts');
const { BackendEvents } = require('../../server/backend-events');
const { createCommandRouter } = require('../../server/command-router');
const { FileSecretStore } = require('../../server/file-secret-store');
const { createHostedBackend } = require('../../services/host/service-composition');
require('./helpers/memo-scrypt').stubForFile();

const canonicalOrigin = 'https://jenny.test';

async function fixture(t, isReady = () => true, routerOverride = null, executionStatus = () => false, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-http-'));
  fs.chmodSync(root, 0o700);
  const staticRoot = path.join(root, 'browser');
  fs.mkdirSync(staticRoot);
  for (const file of ['index.html', 'app.js', 'styles.css']) fs.writeFileSync(path.join(staticRoot, file), 'test build');
  fs.mkdirSync(path.join(staticRoot, 'locales'));
  for (const tag of [...require('../../shared/i18n-utils').SUPPORTED_TAGS, 'qps-ploc']) {
    fs.writeFileSync(path.join(staticRoot, 'locales', `${tag}.json`), JSON.stringify({ 'common.save': tag === 'es' ? 'Guardar' : 'Save' }));
  }
  const userDataPath = path.join(root, 'profile');
  fs.mkdirSync(userDataPath, { mode: 0o700 });
  const composition = createHostedBackend({ hostMode: 'server', userDataPath,
    credentialService: new FileSecretStore(), workspaceRoot: null,
    modelEndpoint: { engine: 'replay', model: 'replay' } });
  const clients = new ClientRegistry();
  const leases = new ControlLeases();
  const bootEpoch = 'boot';
  const events = new BackendEvents({ backend: composition.backend, bootEpoch });
  const auth = new AuthService({ filePath: path.join(userDataPath, 'auth.json'), passwordHasher: cachedPasswordHasher, onInvalidate: (id) => {
    clients.revokeDevice(id); leases.revokeDevice(id); events.revokeDevice(id);
  } });
  assert.equal((await auth.initializePassword('test-password-strong')).ok, true);
  const router = createCommandRouter({ backend: composition.backend, clients, leases, bootEpoch,
    receipts: new CommandReceipts({ filePath: path.join(userDataPath, 'receipts.json') }), eventStream: events });
  const transport = createHttpServer({ canonicalOrigin, staticRoot, auth, clients, events, router: routerOverride || router, bootEpoch, isReady, executionStatus, ...options });
  await new Promise((resolve) => transport.server.listen(0, '127.0.0.1', resolve));
  const port = transport.server.address().port;
  t.after(async () => {
    await transport.close(); router.dispose(); events.dispose(); composition.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const request = (method, url, body, extra = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ hostname: '127.0.0.1', port, path: url, method,
      headers: { Host: 'jenny.test', Origin: canonicalOrigin,
        ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }), ...extra } }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: response.statusCode, headers: response.headers,
          body: response.headers['content-type']?.startsWith('application/json') ? JSON.parse(text) : text });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
  return { request, auth, clients, leases, router, composition, events, port, staticRoot };
}

test('catalog routes serve only fixed shipped assets before login', async (t) => {
  const f = await fixture(t);
  const response = await f.request('GET', '/locales/es.json');
  assert.equal(response.status, 200);
  assert.equal(response.body['common.save'], 'Guardar');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  for (const url of ['/locales/unknown.json', '/locales/../auth.json', '/locales/%2e%2e/auth.json']) {
    assert.notEqual((await f.request('GET', url)).status, 200, url);
  }
});

const localeFile = (f, tag) => path.join(f.staticRoot, 'locales', `${tag}.json`);
const writeLocale = (f, tag, value) => fs.writeFileSync(localeFile(f, tag), JSON.stringify({ 'common.save': value }));

test('locale catalogs are read on demand, not held in the startup asset map', async (t) => {
  const f = await fixture(t);
  // Changed after startup and before the first request: a startup read would still serve the old bytes.
  writeLocale(f, 'es', 'Cambiado');
  const response = await f.request('GET', '/locales/es.json');
  assert.equal(response.status, 200);
  assert.equal(response.body['common.save'], 'Cambiado');
  assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
});

test('locale catalogs sit behind a four-entry least-recently-used cache', async (t) => {
  const f = await fixture(t);
  const tags = ['es', 'fr', 'de', 'it', 'nl'];
  for (const tag of tags) writeLocale(f, tag, `old-${tag}`);
  for (const tag of tags.slice(0, 4)) assert.equal((await f.request('GET', `/locales/${tag}.json`)).body['common.save'], `old-${tag}`);
  assert.equal((await f.request('GET', '/locales/es.json')).status, 200); // es is now the newest, fr the oldest
  assert.equal((await f.request('GET', '/locales/nl.json')).status, 200); // evicts fr
  for (const tag of tags) writeLocale(f, tag, `new-${tag}`);
  assert.equal((await f.request('GET', '/locales/es.json')).body['common.save'], 'old-es');
  assert.equal((await f.request('GET', '/locales/nl.json')).body['common.save'], 'old-nl');
  assert.equal((await f.request('GET', '/locales/fr.json')).body['common.save'], 'new-fr');
});

test('an oversize, symlinked or missing locale file is refused like an unknown asset', async (t) => {
  const f = await fixture(t);
  const unknown = (await f.request('GET', '/locales/unknown.json')).status;
  fs.writeFileSync(localeFile(f, 'es'), Buffer.alloc(2 * 1024 * 1024 + 1, 0x20));
  assert.equal((await f.request('GET', '/locales/es.json')).status, unknown);
  fs.rmSync(localeFile(f, 'fr'));
  assert.equal((await f.request('GET', '/locales/fr.json')).status, unknown);
  const outside = path.join(path.dirname(f.staticRoot), 'outside.json');
  fs.writeFileSync(outside, '{"common.save":"outside"}');
  fs.rmSync(localeFile(f, 'de'));
  try { fs.symlinkSync(outside, localeFile(f, 'de')); } catch (error) {
    if (error.code === 'EPERM') return; // Windows without symlink rights: the other refusals above stand
    throw error;
  }
  assert.equal((await f.request('GET', '/locales/de.json')).status, unknown);
});

test('the on-demand file loader refuses a symlinked directory or file whatever the platform allows', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-ondemand-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'locales'));
  fs.writeFileSync(path.join(root, 'locales', 'de.json'), '{}');
  fs.writeFileSync(path.join(root, 'locales', 'es.json'), '{}');
  const linked = (suffix) => ({ ...fs, lstatSync: (file, ...rest) => {
    const stat = fs.lstatSync(file, ...rest);
    return String(file).endsWith(suffix) ? Object.assign(Object.create(stat), { isSymbolicLink: () => true }) : stat;
  } });
  const open = (fsImpl) => createOnDemandStaticFiles({ fsImpl, root, directory: 'locales', extension: '.json',
    names: new Set(['de', 'es']), contentType: 'application/json; charset=utf-8', maxBytes: 1024 });
  assert.deepEqual(open(linked('locales')), { ok: false, reason: 'invalid' });
  const files = open(linked('de.json'));
  assert.equal(files.ok, true);
  assert.equal(files.get('/locales/de.json'), null);
  assert.equal(files.get('/locales/es.json').body.toString(), '{}');
  assert.equal(files.get('/locales/../de.json'), null);
  assert.equal(open(fs).get('/locales/other.json'), null);
  fs.rmSync(path.join(root, 'locales'), { recursive: true });
  assert.equal(open(fs).get('/locales/es.json'), null);
});

test('real HTTP login, two clients, canonical sessions and logout fencing', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('GET', '/api/v1/bootstrap')).status, 401);
  assert.equal((await f.request('GET', '/auth.json')).status, 401);
  const login = await f.request('POST', '/api/v1/auth/login', { password: 'test-password-strong' });
  assert.equal(login.status, 200);
  assert.match(login.headers['set-cookie'][0], /__Host-jenny=.*Secure/);
  assert.equal(login.body.token, undefined);
  const cookie = login.headers['set-cookie'][0].split(';', 1)[0];
  const headers = { Cookie: cookie, 'X-CSRF-Token': login.body.csrf_token };
  const a = await f.request('POST', '/api/v1/clients', undefined, headers);
  const b = await f.request('POST', '/api/v1/clients', undefined, headers);
  assert.notEqual(a.body.client_id, b.body.client_id);
  const command = { api_version: 1, boot_epoch: 'boot', client_id: a.body.client_id,
    request_id: 'create1', operation: 'sessions.create', params: { title: 'Across devices' } };
  const created = await f.request('POST', '/api/v1/commands', command,
    { ...headers, 'X-Client-Token': a.body.client_token });
  assert.equal(created.body.ok, true, JSON.stringify(created.body));
  const list = await f.request('POST', '/api/v1/commands', { ...command,
    client_id: b.body.client_id, request_id: 'list1', operation: 'sessions.list', params: {} },
  { ...headers, 'X-Client-Token': b.body.client_token });
  assert.equal(list.body.sessions[0].session_id, created.body.session.session_id);
  const bootstrap = await f.request('GET', '/api/v1/bootstrap', undefined, headers);
  assert.equal(bootstrap.body.csrf_token, login.body.csrf_token);
  assert.equal((await f.request('POST', '/api/v1/auth/logout', undefined, headers)).status, 200);
  assert.equal((await f.request('GET', '/api/v1/bootstrap', undefined, headers)).status, 401);
});

test('HTTP denies cross-origin requests, forged identity and oversized login before auth', async (t) => {
  const f = await fixture(t);
  for (const override of [{ Host: 'evil.test' }, { Origin: 'https://evil.test' }, { Origin: '' }]) {
    const result = await f.request('POST', '/api/v1/auth/login', { password: 'test-password-strong' }, override);
    assert.equal(result.status, 403);
  }
  const forged = await f.request('GET', '/api/v1/bootstrap', undefined,
    { 'X-Forwarded-User': 'owner', 'X-Forwarded-For': '127.0.0.1' });
  assert.equal(forged.status, 401);
  assert.equal((await f.request('POST', '/api/v1/auth/login', { password: 'x'.repeat(5000) })).status, 400);
  const asset = await f.request('GET', '/');
  assert.equal(asset.status, 200);
  assert.match(asset.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(asset.headers['cache-control'], 'no-store');
});


test('health is live while readiness reports a missing model runtime', async (t) => {
  const f = await fixture(t, () => false);
  assert.equal((await f.request('GET', '/healthz')).status, 200);
  assert.equal((await f.request('GET', '/readyz')).status, 503);
});

test('bootstrap reports the execution capability from the host status callback', async (t) => {
  const f = await fixture(t, () => true, null, () => true);
  const login = await f.request('POST', '/api/v1/auth/login', { password: 'test-password-strong' });
  const headers = { Cookie: login.headers['set-cookie'][0].split(';', 1)[0], 'X-CSRF-Token': login.body.csrf_token };
  const bootstrap = await f.request('GET', '/api/v1/bootstrap', undefined, headers);
  assert.equal(bootstrap.status, 200);
  assert.equal(bootstrap.body.tools.execution, true);
});

test('bodyless mutation routes reject framed request bodies', async (t) => {
  const f = await fixture(t);
  const login = await f.request('POST', '/api/v1/auth/login', { password: 'test-password-strong' });
  const headers = { Cookie: login.headers['set-cookie'][0].split(';', 1)[0],
    'X-CSRF-Token': login.body.csrf_token };
  assert.equal((await f.request('POST', '/api/v1/clients', {}, headers)).status, 400);
  assert.equal((await f.request('POST', '/api/v1/auth/logout', {}, headers)).status, 400);
  assert.equal((await f.request('POST', '/api/v1/clients', undefined, headers)).status, 200);
  assert.equal((await f.request('POST', '/api/v1/auth/logout', undefined, headers)).status, 200);
});

test('revoke rejects non-string session ids before calling auth', async (t) => {
  const { hostFailure } = require('../../server/api-contract');
  const f = await fixture(t);
  const login = await f.request('POST', '/api/v1/auth/login', { password: 'test-password-strong' });
  const headers = { Cookie: login.headers['set-cookie'][0].split(';', 1)[0],
    'X-CSRF-Token': login.body.csrf_token };
  const revoke = t.mock.method(f.auth, 'revokeSession');
  for (const [name, sessionId] of [['number', 123], ['array', ['a']], ['object', {}], ['null', null]]) {
    await t.test(name, async () => {
      revoke.mock.resetCalls();
      const response = await f.request('POST', '/api/v1/auth/revoke', { session_id: sessionId }, headers);
      assert.equal(response.status, 400);
      assert.deepEqual(response.body.error, { ...hostFailure('invalid', 'invalid_session_reference').error,
        request_id: response.body.error.request_id });
      assert.equal(revoke.mock.calls.length, 0);
    });
  }
});


test('HTTP command failures preserve the canonical error status and retry contract', async (t) => {
  const { hostFailure } = require('../../server/api-contract');
  let result;
  const f = await fixture(t, () => true, { dispatch: async () => result });
  const login = await f.request('POST', '/api/v1/auth/login', { password: 'test-password-strong' });
  const headers = { Cookie: login.headers['set-cookie'][0].split(';', 1)[0],
    'X-CSRF-Token': login.body.csrf_token };
  for (const [kind, status] of Object.entries({ invalid: 400, unauthorized: 401,
    forbidden: 403, conflict: 409, limit: 429, persistence: 503, unavailable: 503 })) {
    result = hostFailure(kind, 'test_failure', 'test_request', true);
    const response = await f.request('POST', '/api/v1/commands', {}, headers);
    assert.equal(response.status, status, kind);
    assert.deepEqual(response.body, result);
  }
});


test('SSE capacity rejects before 200 and replacing a client releases its slot synchronously', async (t) => {
  const f = await fixture(t);
  f.events.events.maxClients = 1;
  const login = await f.request('POST', '/api/v1/auth/login', { password: 'test-password-strong' });
  const headers = { Cookie: login.headers['set-cookie'][0].split(';', 1)[0],
    'X-CSRF-Token': login.body.csrf_token };
  const a = (await f.request('POST', '/api/v1/clients', undefined, headers)).body;
  const b = (await f.request('POST', '/api/v1/clients', undefined, headers)).body;
  const streamHeaders = (client) => ({ ...headers, Host: 'jenny.test', Origin: canonicalOrigin,
    'X-Client-Id': client.client_id, 'X-Client-Token': client.client_token, 'Last-Event-ID': 'boot:0' });
  const connect = (client) => new Promise((resolve, reject) => {
    const request = http.get({ hostname: '127.0.0.1', port: f.port, path: '/api/v1/events',
      headers: streamHeaders(client) }, resolve);
    request.on('error', reject);
    t.after(() => request.destroy());
  });
  const first = await connect(a);
  assert.equal(first.statusCode, 200);
  const full = await f.request('GET', '/api/v1/events', undefined, streamHeaders(b));
  assert.equal(full.status, 429);
  assert.equal(full.body.error.code, 'CMP-HOST-0007');
  const replacement = await connect(a);
  assert.equal(replacement.statusCode, 200);
  assert.equal(f.events.events.clients.size, 1);
  f.events.dispose();
  const unavailable = await f.request('GET', '/api/v1/events', undefined, streamHeaders(b));
  assert.equal(unavailable.status, 503);
});

test('readBodyBytes destroys the request stream immediately when an unframed body exceeds maxBytes', async () => {
  const { EventEmitter } = require('node:events');
  const { readBodyBytes } = require('../../services/host/http-primitives');
  const req = new EventEmitter();
  let destroyed = false;
  req.destroy = () => { destroyed = true; };
  const promise = readBodyBytes(req, 16);
  req.emit('data', Buffer.alloc(10, 0x61));
  assert.equal(destroyed, false);
  req.emit('data', Buffer.alloc(10, 0x62));
  await assert.rejects(promise, (err) => err && err.message === 'body_limit');
  assert.equal(destroyed, true, 'oversized chunked stream must be destroyed immediately');
});

test('only configured proxies can supply the client login bucket', async (t) => {
  for (const trusted of [false, true]) {
    const f = await fixture(t, undefined, null, undefined, { trustedProxyAddresses: trusted ? ['127.0.0.1'] : [] });
    const keys = [];
    const login = f.auth.login.bind(f.auth);
    f.auth.login = (input) => { keys.push(input.rateKey); return login(input); };
    const result = await f.request('POST', '/api/v1/auth/login', { password: 'test-password-strong' },
      { 'X-Forwarded-For': '192.0.2.9, 192.0.2.10, 127.0.0.1' });
    assert.equal(result.status, 200);
    assert.deepEqual(keys, [trusted ? '192.0.2.10' : '127.0.0.1']);
  }
});

test('JB-306: the IPv6 addresses of one /64 share a login bucket; IPv4 stays per address', () => {
  const { addressRateKey } = require('../../server/browser-access-policy');
  assert.equal(addressRateKey('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64');
  assert.equal(addressRateKey('2001:DB8:1:2:0:0:0:9'), '2001:db8:1:2::/64');
  assert.equal(addressRateKey('2001:db8:1:3::1'), '2001:db8:1:3::/64');
  assert.equal(addressRateKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(addressRateKey('::1'), '0:0:0:0::/64');
  assert.equal(addressRateKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
  assert.equal(addressRateKey('::ffff:192.0.2.9'), '192.0.2.9');
  assert.equal(addressRateKey('::ffff:c000:209'), '192.0.2.9', 'JB-359: the hex form is the same client');
  assert.equal(addressRateKey('192.0.2.10'), '192.0.2.10');
  assert.equal(addressRateKey('unknown'), 'unknown');
});

test('JB-306: an IPv6 client behind a trusted proxy cannot rotate addresses for a new bucket', async (t) => {
  const f = await fixture(t, undefined, null, undefined, { trustedProxyAddresses: ['127.0.0.1'] });
  const keys = [];
  const login = f.auth.login.bind(f.auth);
  f.auth.login = (input) => { keys.push(input.rateKey); return login(input); };
  for (const address of ['2001:db8:1:2::1', '2001:db8:1:2:ffff::7']) {
    await f.request('POST', '/api/v1/auth/login', { password: 'test-password-strong' }, { 'X-Forwarded-For': address });
  }
  assert.deepEqual(keys, ['2001:db8:1:2::/64', '2001:db8:1:2::/64']);
});

test('a pending login cannot occupy all request slots', async (t) => {
  const f = await fixture(t, undefined, null, undefined, { resourceLimits: { maxConcurrentRequests: 2 } });
  let release;
  let started;
  const pending = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const login = f.auth.login.bind(f.auth);
  f.auth.login = async (input) => { started(); await gate; return login(input); };
  const send = () => f.request('POST', '/api/v1/auth/login', { password: 'test-password-strong' });
  const first = send();
  await Promise.race([pending, first]);
  try {
    assert.equal((await send()).status, 429);
    assert.equal((await f.request('GET', '/')).status, 200);
  } finally { release(); }
  assert.equal((await first).status, 200);
});
