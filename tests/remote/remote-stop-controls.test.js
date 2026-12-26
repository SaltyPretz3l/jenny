'use strict';

// new-test-file: what must stop when the PC or the owner takes something away, across the service, the runtime and the
// HTTP server (remote-lifecycle.test.js and remote-http-security.test.js are at the size line).

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRemoteControlService } = require('../../services/remote/remote-control-service');
const { createRemoteRuntime } = require('../../services/remote/remote-runtime');
const { createRemoteHttpServer } = require('../../services/remote/remote-http-server');
const { createRemoteAssets } = require('../../services/remote/remote-assets');
const { createRemoteDeviceStore, csrfTokenFor } = require('../../services/remote/remote-device-store');
const { createRemoteEventBus } = require('../../services/remote/remote-event-bus');
const { normalizeRemoteControl } = require('../../services/shell-config-remote-control');
const { createFakeAuthenticator } = require('./helpers/fake-authenticator');
const { API, call } = require('./helpers/remote-e2e-world');

const HTTPS = 'https://pc.tail1234.ts.net';
const LAN_ROWS = [{ name: 'Ethernet', address: '192.168.1.20', virtual: false, is_default: true }];

function memorySecureStore() {
  const values = new Map();
  return {
    getStatus: () => ({ ready: true, storageBackend: 'dpapi' }),
    get: (key) => values.get(key) || '',
    set: (key, value) => { values.set(key, String(value)); },
    delete: (key) => { values.delete(key); },
  };
}

function service(t, { listLan, loadStatic, secureStore = memorySecureStore() } = {}) {
  const config = { remoteControl: normalizeRemoteControl({ enabled: true, allowLan: true }) };
  const world = { mode: 'disabled', runtimes: [], detects: 0, lost: [], lanRows: LAN_ROWS, states: [] };
  const made = createRemoteControlService({
    backendService: {},
    shellConfigService: {
      getState: () => config,
      updateRemoteControlSettings: (patch) => { config.remoteControl = normalizeRemoteControl({ ...config.remoteControl, ...patch }); },
    },
    getSecureStore: () => secureStore,
    readOfflineMode: () => world.mode,
    sendState: (state) => world.states.push(state),
    detect: async () => { world.detects += 1; return null; },
    listLan: listLan ? () => listLan(world) : async () => world.lanRows,
    loadStatic: () => (loadStatic ? loadStatic(world) : { ok: true, assets: new Map() }),
    createRuntime: () => {
      const runtime = {
        listened: 0, listen: async (args) => { runtime.listened += 1; return { port: args.port, lan: args.lanAddress }; },
        sever: () => {}, close: async () => {}, revokeDevice: () => {}, dropAllDevices: () => {}, dropOrigins: () => {}, dropDeviceOrigin: () => {},
        loseRights: (reason, deviceId = null) => world.lost.push([reason, deviceId]), tellFullControlChanged: () => {}, connectedDeviceIds: () => [],
      };
      world.runtimes.push(runtime);
      return runtime;
    },
  });
  t.after(() => made.dispose());
  return { service: made, world, config };
}

test('JB-513: Force local seen while the page or the adapters are read starts no listener and no probe', async (t) => {
  const stops = {
    'the page read': { loadStatic: (world) => { world.mode = 'force_local'; return { ok: true, assets: new Map() }; } },
    'the adapter list': { listLan: async (world) => { world.mode = 'force_local'; return world.lanRows; } },
  };
  for (const [name, options] of Object.entries(stops)) {
    const ctx = service(t, options);
    await ctx.service.reconcile('config');
    assert.equal(ctx.world.runtimes.length, 0, name);
    assert.equal(ctx.world.detects, 0, name);
    assert.equal(ctx.service.getPhase(), 'held', name);
  }
});

test('JB-513: Force local or quit during the adapter list after sleep probes nothing and never says running', async (t) => {
  for (const [name, stop] of Object.entries({ 'force local': (ctx) => { ctx.world.mode = 'force_local'; }, quit: (ctx) => ctx.service.denyAdmission() })) {
    let onList = null;
    const ctx = service(t, { listLan: async (world) => { onList?.(); return world.lanRows; } });
    await ctx.service.reconcile('config');
    assert.equal(ctx.service.getPhase(), 'running');
    const detects = ctx.world.detects;
    ctx.world.states.length = 0;
    onList = () => stop(ctx);
    await ctx.service.reconcile('resume');
    assert.equal(ctx.world.detects, detects, name);
    assert.equal(ctx.world.states.some((state) => state.phase === 'running'), false, name);
    assert.equal(ctx.service.getPhase(), name === 'quit' ? 'off' : 'held', name);
    assert.equal(ctx.world.runtimes.length, 1, name);
  }
});

test('JB-512: the service says when Full control or file reading is taken away', async (t) => {
  const secureStore = memorySecureStore();
  const store = createRemoteDeviceStore({ getSecureStore: () => secureStore });
  const id = store.addSession({ label: 'Phone', origin: HTTPS, transport: 'loopback_https' }).device.device_id;
  const key = createFakeAuthenticator().create({ challenge: 'AQID', rp_id: 'pc.tail1234.ts.net' });
  store.setFullControl(id, { credentialId: key.credential_id, publicKey: key.public_key, algorithm: key.algorithm, keyHash: 'a'.repeat(64), origin: HTTPS, confirmedAt: 5 });
  const ctx = service(t, { secureStore });
  await ctx.service.reconcile('config');
  assert.equal((await ctx.service.handle('setFullControl', { device_id: id, step: 'remove' })).ok, true);
  assert.equal((await ctx.service.handle('updateSettings', { files_enabled: false })).ok, true);
  assert.deepEqual(ctx.world.lost, [['full_control_removed', id], ['files_disabled', null]]);
});

test('the runtime is the one place that says a phone lost its rights', () => {
  const runtime = createRemoteRuntime({
    backendService: new (require('node:events').EventEmitter)(), deviceStore: { listDevices: () => [] }, pairing: {}, push: { handlers: {}, notify: async () => {} },
    getOrigins: () => [], getStaticAssets: () => null,
  });
  const seen = [];
  const off = runtime.onRightsLost((event) => seen.push(event));
  runtime.revokeDevice('rdev_a');
  runtime.dropDeviceOrigin('rdev_b', HTTPS, 'signed_out');
  runtime.loseRights('full_control_removed', 'rdev_c');
  runtime.loseRights('files_disabled');
  runtime.dropAllDevices();
  assert.deepEqual(seen, [
    { reason: 'revoked', deviceId: 'rdev_a' }, { reason: 'signed_out', deviceId: 'rdev_b' }, { reason: 'full_control_removed', deviceId: 'rdev_c' },
    { reason: 'files_disabled', deviceId: null }, { reason: 'forgot_all', deviceId: null },
  ]);
  off();
  runtime.revokeDevice('rdev_a');
  assert.equal(seen.length, 5);
  runtime.sever();
});

test('JB-512: a raw upload whose Full control went while its bytes arrived is not kept', async (t) => {
  const token = 'T'.repeat(43);
  let checks = 0;
  const assets = createRemoteAssets({ backendService: {} });
  const table = [];
  const server = createRemoteHttpServer({
    getOrigins: () => table,
    deviceStore: { authenticate: () => ({ deviceId: `rdev_${'a'.repeat(24)}`, label: 'Phone', epoch: '1.0', csrfToken: csrfTokenFor(token) }), isEpochCurrent: () => true },
    pairing: {}, eventBus: createRemoteEventBus({ bootEpoch: 'b', isAdmitted: () => true }), dispatch: async () => ({}), assets,
    // Yes when the headers are read, no once the body is in.
    hasFullControl: () => { checks += 1; return checks === 1; },
  });
  t.after(async () => { await server.close(); assets.dispose(); });
  const { port } = await server.listen({ port: 0 });
  table.push({ origin: HTTPS, host: 'pc.tail1234.ts.net', transport: 'loopback_https', listener: 'loopback' });
  const answer = await call(port, {
    method: 'POST', path: `${API}/assets/upload`, body: Buffer.from([1, 2, 3]),
    headers: {
      Host: 'pc.tail1234.ts.net', Origin: HTTPS, Cookie: `__Host-jenny-remote=${token}`, 'x-jenny-csrf': csrfTokenFor(token),
      'x-jenny-asset-kind': 'raw', 'x-jenny-asset-name': 'a.bin', 'x-jenny-asset-scope': 'project_file',
    },
  });
  assert.equal(answer.status, 403, JSON.stringify(answer.json));
  assert.equal(assets.size(), 0);
});

test('JB-479: Forget All drops the alert keys and address also when the device record cannot be removed', async (t) => {
  const secureStore = memorySecureStore();
  const removed = [];
  const ctx = service(t, { secureStore });
  await ctx.service.reconcile('config');
  const remove = secureStore.delete;
  secureStore.delete = (key) => {
    if (key === 'remote_control:v2:record') throw new Error('locked');
    removed.push(key);
    remove(key);
  };
  const answer = await ctx.service.handle('forgetAll', {});
  assert.equal(answer.ok, false, 'the owner is told the record is still there');
  assert.deepEqual(removed.sort(), ['remote_control:v2:vapid', 'remote_control:v2:webhook_token', 'remote_control:v2:webhook_url']);
});
