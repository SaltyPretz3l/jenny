'use strict';

// The Remote Control service (row 229 R1.4): off by default, one serialized
// reconcile, the Force local hold, the origin table and the remote.* answers.
// The running composition is a fake here; remote-e2e.integration.js runs the
// real one.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRemoteControlService } = require('../../services/remote/remote-control-service');
const { buildOrigins } = require('../../services/remote/remote-origins');
const { normalizeRemoteControl } = require('../../services/shell-config-remote-control');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');

function memorySecureStore(ready = true) {
  const values = new Map();
  return {
    getStatus: () => ({ ready, storageBackend: 'dpapi' }),
    get: (key) => values.get(key) || '',
    set: (key, value) => { values.set(key, String(value)); },
    delete: (key) => { values.delete(key); },
  };
}

// Injected timers: nothing here waits on a clock.
function fakeTimers() {
  const timers = [];
  return {
    timers,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cleared: false, unref: false, unref_: () => { timer.unref = true; } };
      timers.push(timer);
      return { unref: timer.unref_, timer };
    },
    clearTimer: (handle) => { handle.timer.cleared = true; },
    live: () => timers.filter((timer) => !timer.cleared),
  };
}

function setup(overrides = {}) {
  const config = { remoteControl: normalizeRemoteControl({}) };
  const world = {
    mode: 'disabled', runtimes: [], states: [], detectCalls: [], lanRows: [
      { name: 'Ethernet', address: '192.168.1.20', virtual: false, is_default: true },
    ],
    tailscale: { installed: false, running: false, dns_name: '', serve: { active: false, https_origin: '' }, funnel: false, command: '', reason: 'not_installed' },
    staticResult: { ok: true, assets: new Map() },
    listenError: null,
  };
  const shellConfigService = {
    getState: () => config,
    updateRemoteControlSettings: (patch) => {
      config.remoteControl = normalizeRemoteControl({ ...config.remoteControl, ...patch });
    },
  };
  const secureStore = memorySecureStore(overrides.secureReady !== false);
  const service = createRemoteControlService({
    backendService: {},
    shellConfigService,
    getSecureStore: () => secureStore,
    readOfflineMode: () => world.mode,
    staticDir: 'C:\\app\\build\\remote',
    sendState: (state) => world.states.push(state),
    detect: async (options) => { world.detectCalls.push(options); return world.tailscale; },
    listLan: async () => world.lanRows,
    loadStatic: () => world.staticResult,
    createRuntime: (options) => {
      const runtime = {
        options, severed: 0, closed: 0, revoked: [], dropped: 0, listenArgs: [], droppedOrigins: [],
        listen: async (args) => {
          runtime.listenArgs.push(args);
          if (world.listenError && world.listenError(args)) throw world.listenError(args);
          return { port: args.port, loopback: '127.0.0.1', lan: args.lanAddress };
        },
        sever: () => { runtime.severed += 1; },
        close: async () => { runtime.closed += 1; },
        revokeDevice: (id) => runtime.revoked.push(id),
        dropAllDevices: () => { runtime.dropped += 1; },
        dropOrigins: (gone) => runtime.droppedOrigins.push(gone), loseRights: () => {},
        connectedDeviceIds: () => [],
      };
      world.runtimes.push(runtime);
      return runtime;
    },
    ...overrides.options,
  });
  return { service, world, config, shellConfigService };
}

async function update(ctx, patch) {
  const answer = await ctx.service.handle('updateSettings', patch);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.state;
}

test('off by default: a look and a reconcile create nothing', async () => {
  const ctx = setup();
  const look = await ctx.service.handle('getState', { detail: true });
  assert.equal(look.state.phase, 'off');
  assert.equal(look.state.enabled, false);
  assert.deepEqual(look.state.origins, []);
  await ctx.service.reconcile('backend_started');
  assert.equal(ctx.world.runtimes.length, 0);
  assert.equal(ctx.world.detectCalls.length, 0);
  assert.equal((await ctx.service.handle('probeTailscale', {})).reason, 'invalid_request');
  assert.equal((await ctx.service.handle('openPairing', { origin: 'http://192.168.1.20:41720' })).ok, false);
  assert.equal(ctx.world.detectCalls.length, 0);
});

test('the owner switch starts loopback only; LAN needs its own switch', async () => {
  const ctx = setup();
  const state = await update(ctx, { enabled: true });
  assert.equal(state.phase, 'running');
  assert.equal(ctx.world.runtimes.length, 1);
  assert.deepEqual(ctx.world.runtimes[0].listenArgs, [{ port: 41720, lanAddress: null }]);
  assert.deepEqual(state.origins, []);
  assert.deepEqual(ctx.world.detectCalls, [{ port: 41720 }]);

  const withLan = await update(ctx, { allow_lan: true });
  assert.equal(ctx.world.runtimes.length, 2);
  assert.equal(ctx.world.runtimes[0].closed, 1);
  assert.deepEqual(withLan.origins, [{ origin: 'http://192.168.1.20:41720', transport: 'lan_http', kind: 'lan' }]);
  assert.equal(withLan.lan.address, '192.168.1.20');
});

test('a custom origin changes the table without a restart; a port change restarts', async () => {
  const ctx = setup();
  await update(ctx, { enabled: true });
  const state = await update(ctx, { custom_https_origin: 'https://jenny.example.net' });
  assert.equal(ctx.world.runtimes.length, 1);
  assert.deepEqual(state.origins, [{ origin: 'https://jenny.example.net', transport: 'loopback_https', kind: 'custom' }]);
  assert.deepEqual(ctx.world.runtimes[0].options.getOrigins().map((entry) => entry.host), ['jenny.example.net']);
  await update(ctx, { port: 41999 });
  assert.equal(ctx.world.runtimes.length, 2);
  assert.deepEqual(ctx.world.runtimes[1].listenArgs, [{ port: 41999, lanAddress: null }]);
});

test('Force local denies admission at once, stops everything and comes back', async () => {
  const ctx = setup();
  await update(ctx, { enabled: true });
  assert.equal(ctx.service.isAdmitted(), true);
  ctx.world.mode = 'force_local';
  // Before any reconcile ran, a request is already refused.
  assert.equal(ctx.service.isAdmitted(), false);
  assert.equal(ctx.world.runtimes[0].options.isAdmitted(), false);
  await ctx.service.reconcile('config');
  assert.equal(ctx.service.getPhase(), 'held');
  assert.equal(ctx.world.runtimes[0].severed >= 1, true);
  assert.equal(ctx.world.runtimes[0].closed, 1);
  assert.equal((await ctx.service.handle('sendTestAlert', {})).ok, false);

  ctx.world.mode = 'disabled';
  await ctx.service.reconcile('config');
  assert.equal(ctx.service.getPhase(), 'running');
  assert.equal(ctx.world.runtimes.length, 2);
});

test('Force local turning on during the Tailscale probe never announces running', async () => {
  const ctx = setup({ options: {
    detect: async () => { ctx.world.mode = 'force_local'; return ctx.world.tailscale; },
  } });
  await update(ctx, { enabled: true });
  assert.equal(ctx.world.states.some((state) => state.phase === 'running'), false);
  assert.equal(ctx.world.runtimes[0].closed, 1);
  assert.notEqual(ctx.service.getPhase(), 'starting');
  await ctx.service.reconcile('config');
  assert.equal(ctx.service.getPhase(), 'held');
});

test('a settings change before the backend has started binds nothing until it has', async () => {
  let ready = false;
  const ctx = setup({ options: { isReady: () => ready } });
  await update(ctx, { enabled: true });
  assert.equal(ctx.world.runtimes.length, 0);
  ready = true;
  await ctx.service.reconcile('backend_started');
  assert.equal(ctx.service.getPhase(), 'running');
  assert.equal(ctx.world.runtimes.length, 1);
});

test('an unreadable offline mode counts as Force local', async () => {
  const ctx = setup({ options: { readOfflineMode: () => { throw new Error('x'); } } });
  const state = await update(ctx, { enabled: true });
  assert.equal(state.phase, 'held');
  assert.equal(ctx.world.runtimes.length, 0);
});

test('Tailscale Serve becomes an origin; Funnel never does', async () => {
  const ctx = setup();
  ctx.world.tailscale = { installed: true, running: true, dns_name: 'pc.tail1.ts.net', serve: { active: true, https_origin: 'https://pc.tail1.ts.net' }, funnel: false, command: '', reason: '' };
  const state = await update(ctx, { enabled: true });
  assert.deepEqual(state.origins, [{ origin: 'https://pc.tail1.ts.net', transport: 'loopback_https', kind: 'tailscale' }]);
  ctx.world.tailscale = { ...ctx.world.tailscale, funnel: true, reason: 'funnel_on' };
  const probed = await ctx.service.handle('probeTailscale', {});
  assert.deepEqual(probed.state.origins, []);
  assert.equal(probed.state.tailscale.funnel, true);
  assert.deepEqual(buildOrigins({
    config: normalizeRemoteControl({}), port: 1, lanAddress: null,
    tailscale: { serve: { active: true, https_origin: 'https://a.ts.net' }, funnel: true },
  }), []);
  // R5.2 review: the same name typed as the custom origin is not re-admitted while Funnel is on; another name is.
  const custom = (customHttpsOrigin, funnel) => buildOrigins({
    config: normalizeRemoteControl({ customHttpsOrigin }), port: 1, lanAddress: null,
    tailscale: { dns_name: 'a.ts.net.', serve: { active: true, https_origin: 'https://a.ts.net' }, funnel },
  }).map((entry) => entry.origin);
  assert.deepEqual(custom('https://A.ts.net:8443', true), []);
  assert.deepEqual(custom('https://jenny.example', true), ['https://jenny.example']);
  assert.deepEqual(custom('https://a.ts.net:8443', false), ['https://a.ts.net', 'https://a.ts.net:8443']);
});

test('JB-010: an address that leaves the origin table has its open sockets cut, at every rebuild', async () => {
  const ctx = setup();
  const serve = { installed: true, running: true, dns_name: 'pc.tail1.ts.net', serve: { active: true, https_origin: 'https://pc.tail1.ts.net' }, funnel: false, command: '', reason: '' };
  ctx.world.tailscale = serve;
  await update(ctx, { enabled: true, custom_https_origin: 'https://jenny.example.net' });
  const runtime = ctx.world.runtimes[0];
  assert.deepEqual(runtime.droppedOrigins, []);
  // The owner clears the custom origin (no restart).
  await update(ctx, { custom_https_origin: '' });
  // Funnel found on after sleep.
  ctx.world.tailscale = { ...serve, funnel: true };
  await ctx.service.reconcile('resume');
  // Serve back, then Funnel found on by Check again; an origin that comes back cuts nothing.
  ctx.world.tailscale = serve;
  await ctx.service.handle('probeTailscale', {});
  ctx.world.tailscale = { ...serve, funnel: true };
  await ctx.service.handle('probeTailscale', {});
  assert.equal(ctx.world.runtimes.length, 1);
  assert.deepEqual(runtime.droppedOrigins, [['https://jenny.example.net'], ['https://pc.tail1.ts.net'], ['https://pc.tail1.ts.net']]);
});

test('pairing opens only for an origin in the table and answers the link once', async () => {
  const ctx = setup();
  await update(ctx, { enabled: true, allow_lan: true });
  const refused = await ctx.service.handle('openPairing', { origin: 'https://evil.example' });
  assert.equal(refused.ok, false);
  assert.equal(refused.detail, 'bad_origin');
  const opened = await ctx.service.handle('openPairing', { origin: 'http://192.168.1.20:41720' });
  assert.equal(opened.ok, true);
  assert.match(opened.pairing.url, /^http:\/\/192\.168\.1\.20:41720\/#pair=[A-Za-z0-9_-]{43}$/);
  assert.match(opened.pairing.code, /^[A-Z2-9]{8}$/);
  assert.equal(opened.pairing.transport, 'lan_http');
  const state = (await ctx.service.handle('getState', {})).state;
  assert.equal(state.pairing.open, true);
  assert.ok(!JSON.stringify(state).includes(opened.pairing.code));
  assert.equal((await ctx.service.handle('closePairing', {})).state.pairing.open, false);
});

test('payloads are closed: unknown keys, methods and bad values are refused', async () => {
  const ctx = setup();
  for (const [method, payload] of [
    ['updateSettings', { enabled: true, run_mode: 'auto' }],
    ['updateSettings', {}],
    ['updateSettings', { port: 80 }],
    ['updateSettings', { lan_interface: '8.8.8.8' }],
    ['updateSettings', { custom_https_origin: 'http://plain.example' }],
    ['updateSettings', { webhook_url: 'ftp://x' }],
    ['revokeDevice', { device_id: '../x' }],
    ['openPairing', {}],
    ['nope', {}],
    ['getState', { detail: 'yes' }],
  ]) {
    const answer = await ctx.service.handle(method, payload);
    assert.equal(answer.ok, false, `${method} ${JSON.stringify(payload)}`);
    assert.equal(answer.reason, 'invalid_request');
  }
  assert.equal(ctx.config.remoteControl.enabled, false);
  assert.equal(ctx.world.runtimes.length, 0);
});

test('start failures are named and leave nothing bound', async () => {
  const noStore = setup({ secureReady: false });
  assert.equal((await update(noStore, { enabled: true })).error_reason, 'secure_store');
  assert.equal(noStore.world.runtimes.length, 0);

  let builds = 0;
  const noPage = setup({ options: { buildStatic: async () => { builds += 1; } } });
  noPage.world.staticResult = { ok: false, reason: 'not_built' };
  const state = await update(noPage, { enabled: true });
  assert.deepEqual([state.phase, state.error_reason, builds], ['error', 'page_not_built', 1]);
  // Asked with a page there too, which may be an old one; a build that fails leaves it in place.
  const old = setup({ options: { buildStatic: async () => { builds += 1; throw new Error('esbuild'); } } });
  assert.deepEqual([(await update(old, { enabled: true })).phase, builds], ['running', 2]);

  const busy = setup();
  busy.world.listenError = () => Object.assign(new Error('x'), { name: 'RemoteError', reason: 'not_reachable', detail: 'port_in_use' });
  const failed = await update(busy, { enabled: true });
  assert.equal(failed.phase, 'error');
  assert.equal(busy.world.runtimes[0].closed, 1);
});

test('a LAN adapter that cannot be bound falls back to loopback and says so', async () => {
  const ctx = setup();
  const { remoteError } = require('../../services/remote/remote-errors');
  ctx.world.listenError = (args) => (args.lanAddress ? remoteError('not_reachable', 'bind_failed') : null);
  const state = await update(ctx, { enabled: true, allow_lan: true });
  assert.equal(state.phase, 'running');
  assert.equal(state.lan.reason, 'bind_failed');
  assert.equal(state.lan.address, null);
  assert.deepEqual(state.origins, []);

  const gone = setup();
  gone.world.lanRows = [];
  const none = await update(gone, { enabled: true, allow_lan: true });
  assert.equal(none.lan.reason, 'no_adapter');
});

test('revoke and Forget All reach the running sockets; quit severs synchronously', async () => {
  const ctx = setup();
  await update(ctx, { enabled: true });
  const runtime = ctx.world.runtimes[0];
  assert.equal((await ctx.service.handle('revokeDevice', { device_id: 'rdev_0123456789abcdef01234567' })).reason, 'not_found');
  const forgot = await ctx.service.handle('forgetAll', {});
  assert.equal(forgot.ok, true);
  assert.equal(runtime.dropped, 1);

  ctx.service.denyAdmission();
  assert.equal(ctx.service.isAdmitted(), false);
  assert.equal(runtime.severed, 1);
  await ctx.service.dispose();
  assert.equal(runtime.closed, 1);
  assert.equal((await ctx.service.handle('getState', {})).ok, false);
});

test('waking on a different LAN stops the old binding until confirmed', async () => {
  const ctx = setup();
  await update(ctx, { enabled: true, allow_lan: true });
  await ctx.service.reconcile('resume');
  assert.equal(ctx.world.runtimes.length, 1);
  // A different /24 on the same adapter name is a different network (a new lease in the same /24 is not, JB-273).
  ctx.world.lanRows = [{ name: 'Ethernet', address: '192.168.5.77', virtual: false, is_default: true }];
  await ctx.service.reconcile('resume');
  assert.equal(ctx.world.runtimes.length, 2);
  assert.equal(ctx.service.snapshot().lan.address, null);
});

test('R5.2: Funnel is looked for again on a slow timer that exists only while running', async () => {
  const clocks = fakeTimers();
  const ctx = setup({ options: { setTimer: clocks.setTimer, clearTimer: clocks.clearTimer } });
  ctx.world.tailscale = { installed: true, running: true, dns_name: 'pc.tail1.ts.net', serve: { active: true, https_origin: 'https://pc.tail1.ts.net' }, funnel: false, command: '', reason: '' };
  // Off: no timer and no probe.
  await ctx.service.reconcile('backend_started');
  assert.equal(clocks.timers.length, 0);
  assert.equal(ctx.world.detectCalls.length, 0);

  const started = await update(ctx, { enabled: true });
  assert.equal(started.origins.length, 1);
  assert.equal(clocks.live().length, 1);
  const [timer] = clocks.live();
  assert.equal(timer.ms, REMOTE_LIMITS.TAILSCALE_RECHECK_MS);
  assert.equal(REMOTE_LIMITS.TAILSCALE_RECHECK_MS, 30 * 1000, 'JB-239: Funnel is looked for every 30 seconds');
  assert.equal(timer.unref, true);
  assert.equal(ctx.world.detectCalls.length, 1);

  // Funnel is switched on later: the timer's check does what Check again does.
  ctx.world.tailscale = { ...ctx.world.tailscale, funnel: true, reason: 'funnel_on' };
  const before = ctx.world.states.length;
  await timer.fn();
  assert.equal(ctx.world.detectCalls.length, 2);
  assert.deepEqual(ctx.world.runtimes[0].options.getOrigins(), []);
  const latest = ctx.world.states[ctx.world.states.length - 1];
  assert.ok(ctx.world.states.length > before);
  assert.equal(latest.tailscale.funnel, true);
  assert.deepEqual(latest.origins, []);
  assert.equal(ctx.service.snapshot().phase, 'running');
});

test('R5.2: the Funnel timer is cleared on Force local and on stop, and a late tick probes nothing', async () => {
  const clocks = fakeTimers();
  const ctx = setup({ options: { setTimer: clocks.setTimer, clearTimer: clocks.clearTimer } });
  await update(ctx, { enabled: true });
  const first = clocks.live()[0];
  ctx.world.mode = 'force_local';
  await ctx.service.reconcile('config');
  assert.equal(ctx.service.getPhase(), 'held');
  assert.equal(first.cleared, true);
  assert.equal(clocks.live().length, 0);
  const calls = ctx.world.detectCalls.length;
  await first.fn();
  assert.equal(ctx.world.detectCalls.length, calls);

  ctx.world.mode = 'disabled';
  await ctx.service.reconcile('config');
  assert.equal(clocks.live().length, 1);
  await update(ctx, { enabled: false });
  assert.equal(clocks.live().length, 0);

  await update(ctx, { enabled: true });
  assert.equal(clocks.live().length, 1);
  await ctx.service.dispose();
  assert.equal(clocks.live().length, 0);
});

// M6: a webhook address that sending would never use is refused when it is saved, not accepted with "Saved.".
test('a webhook address that would never be sent to is refused at save with bad_webhook_url', async () => {
  const ctx = setup();
  for (const url of ['http://example.com/hook', 'http://127.0.0.1:8080/x', 'http://169.254.169.254/x', 'http://100.128.0.1/x', 'http://[::1]/x']) {
    const answer = await ctx.service.handle('updateSettings', { webhook_url: url });
    assert.equal(answer.ok, false, url);
    assert.equal(answer.reason, 'invalid_request', url);
    assert.equal(answer.detail, 'bad_webhook_url', url);
    assert.equal(ctx.config.remoteControl.webhookUrl, '', url);
  }
  for (const url of ['https://ntfy.example/jenny', 'http://192.168.1.9:8080/x', 'http://pc.tail1234.ts.net/x', 'http://100.101.102.103/x']) {
    const state = await update(ctx, { webhook_url: url });
    assert.equal(state.has_webhook_url, true, url);
    assert.equal(state.webhook_url_display, `${new URL(url).protocol}//${new URL(url).host}/…`, url);
  }
  assert.equal((await update(ctx, { webhook_url: '' })).has_webhook_url, false, 'clearing the address stays allowed');
});

// H5: the main process's "owner is at Desktop" signal reaches the runtime that makes the alert rules.
test('the runtime gets the main process Desktop-active signal', async () => {
  let active = true;
  const ctx = setup({ options: { isDesktopActive: () => active } });
  await update(ctx, { enabled: true });
  const given = ctx.world.runtimes[0].options.isDesktopActive;
  assert.equal(typeof given, 'function');
  assert.equal(given(), true);
  active = false;
  assert.equal(given(), false);
  const plain = setup();
  await update(plain, { enabled: true });
  assert.equal(plain.world.runtimes[0].options.isDesktopActive(), false, 'false when the main process gives none');
});

// JB-233: Direct LAN is bound only to the adapter the owner chose or confirmed.
const rowsOf = (name, address) => [{ name, address, virtual: false, is_default: true }];

test('JB-233: LAN remembers the adapter it was turned on for and refuses another one after sleep', async () => {
  const ctx = setup();
  await update(ctx, { enabled: true, allow_lan: true });
  assert.deepEqual(ctx.config.remoteControl.lanAdapter, { name: 'Ethernet', address: '192.168.1.20' });
  // The default route moves to another network (a hotel Wi-Fi, a VPN named like an adapter).
  ctx.world.lanRows = rowsOf('Ethernet 2', '10.8.0.5');
  await ctx.service.reconcile('resume');
  const state = ctx.service.snapshot();
  assert.equal(state.phase, 'running', 'loopback keeps running');
  assert.equal(state.lan.address, null);
  assert.equal(state.lan.reason, 'lan_interface_changed');
  assert.deepEqual(state.origins, []);
  assert.equal(ctx.world.runtimes.at(-1).listenArgs.at(-1).lanAddress, null);
  // A second wake on the same foreign network rebinds nothing again.
  const count = ctx.world.runtimes.length;
  await ctx.service.reconcile('resume');
  assert.equal(ctx.world.runtimes.length, count);
  assert.equal(ctx.service.snapshot().lan.reason, 'lan_interface_changed');
  // Back on the confirmed adapter, LAN binds again.
  ctx.world.lanRows = rowsOf('Ethernet', '192.168.1.20');
  await ctx.service.reconcile('resume');
  assert.equal(ctx.service.snapshot().lan.address, '192.168.1.20');
  assert.equal(ctx.service.snapshot().lan.reason, '');
});

test('JB-233: a start with a changed adapter binds loopback only; turning LAN off and on confirms the new one', async () => {
  const ctx = setup();
  ctx.config.remoteControl = normalizeRemoteControl({ allowLan: true, lanAdapter: { name: 'Old Wi-Fi', address: '192.168.7.5' } });
  const state = await update(ctx, { enabled: true });
  assert.equal(state.lan.address, null);
  assert.equal(state.lan.reason, 'lan_interface_changed');
  assert.deepEqual(ctx.world.runtimes[0].listenArgs, [{ port: 41720, lanAddress: null }]);
  await update(ctx, { allow_lan: false });
  assert.equal(ctx.config.remoteControl.lanAdapter, null, 'turning LAN off forgets the adapter');
  const again = await update(ctx, { allow_lan: true });
  assert.equal(again.lan.address, '192.168.1.20');
  assert.deepEqual(ctx.config.remoteControl.lanAdapter, { name: 'Ethernet', address: '192.168.1.20' });
});

test('JB-273: after a changed adapter, choosing automatic again rebinds and confirms the new adapter', async () => {
  const ctx = setup();
  ctx.config.remoteControl = normalizeRemoteControl({ allowLan: true, lanAdapter: { name: 'Old Wi-Fi', address: '192.168.7.5' } });
  const state = await update(ctx, { enabled: true });
  assert.equal(state.lan.reason, 'lan_interface_changed');
  const again = await update(ctx, { lan_interface: null });
  assert.equal(again.lan.address, '192.168.1.20');
  assert.equal(again.lan.reason, '');
  assert.deepEqual(ctx.config.remoteControl.lanAdapter, { name: 'Ethernet', address: '192.168.1.20' });
});

test('JB-273: a wake with a new lease on the same adapter keeps LAN on and remembers the new address', async () => {
  const ctx = setup();
  await update(ctx, { enabled: true, allow_lan: true });
  ctx.world.lanRows = rowsOf('Ethernet', '192.168.1.44');
  await ctx.service.reconcile('resume');
  assert.equal(ctx.service.snapshot().lan.address, '192.168.1.44');
  assert.deepEqual(ctx.config.remoteControl.lanAdapter, { name: 'Ethernet', address: '192.168.1.44' });
});

test('JB-233: a pinned interface keeps its behaviour and confirms the adapter', async () => {
  const ctx = setup();
  await update(ctx, { enabled: true, allow_lan: true });
  ctx.world.lanRows = [...rowsOf('Ethernet', '192.168.1.20'), { name: 'Wi-Fi 3', address: '192.168.50.9', virtual: false, is_default: false }];
  const pinned = await update(ctx, { lan_interface: '192.168.50.9' });
  assert.equal(pinned.lan.address, '192.168.50.9');
  assert.deepEqual(ctx.config.remoteControl.lanAdapter, { name: 'Wi-Fi 3', address: '192.168.50.9' });
});

// JB-239: Funnel is also looked for when a request arrives, at most every 10 seconds.
test('JB-239: a request-time look at the origin table re-detects Funnel, but never more than every 10 seconds', async () => {
  let clock = 1_000_000;
  const ctx = setup({ options: { now: () => clock } });
  ctx.world.tailscale = { installed: true, running: true, dns_name: 'pc.tail1.ts.net', serve: { active: true, https_origin: 'https://pc.tail1.ts.net' }, funnel: false, command: '', reason: '' };
  await update(ctx, { enabled: true });
  const getOrigins = ctx.world.runtimes[0].options.getOrigins;
  assert.equal(ctx.world.detectCalls.length, 1);
  clock += 9_000;
  assert.equal(getOrigins().length, 1);
  assert.equal(ctx.world.detectCalls.length, 1, 'inside the 10 s cache nothing is probed');
  ctx.world.tailscale = { ...ctx.world.tailscale, funnel: true, reason: 'funnel_on' };
  clock += 2_000;
  getOrigins();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.world.detectCalls.length, 2);
  assert.deepEqual(getOrigins(), [], 'Funnel on takes the Serve origin out of the table');
});

test('JB-239: no request-time probe while Remote Control is off or held', async () => {
  let clock = 1_000_000;
  const ctx = setup({ options: { now: () => clock } });
  await update(ctx, { enabled: true });
  const getOrigins = ctx.world.runtimes[0].options.getOrigins;
  ctx.world.mode = 'force_local';
  await ctx.service.reconcile('config');
  const calls = ctx.world.detectCalls.length;
  clock += 60_000;
  getOrigins();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.world.detectCalls.length, calls);
});

// JB-238: the webhook address is a credential: secure store only, never plaintext config or the renderer.
const HOOK = 'https://ntfy.example/jenny-secret-topic';

test('JB-238: the webhook address goes to the secure store, not the config or the renderer snapshot', async () => {
  const ctx = setup();
  const state = await update(ctx, { webhook_url: HOOK });
  assert.equal(ctx.config.remoteControl.webhookUrl, '');
  assert.ok(!JSON.stringify(ctx.config).includes('jenny-secret-topic'));
  assert.ok(!JSON.stringify(state).includes('jenny-secret-topic'), 'the snapshot carries no address');
  assert.equal(state.has_webhook_url, true);
  assert.equal(state.webhook_url_display, 'https://ntfy.example/…');
  assert.ok(!('webhook_url' in state.settings));
  assert.ok(!JSON.stringify(ctx.world.states).includes('jenny-secret-topic'));
  const cleared = await update(ctx, { webhook_url: '' });
  assert.equal(cleared.has_webhook_url, false);
  assert.equal(cleared.webhook_url_display, '');
});

test('JB-238: the sender reads the address from the secure store', async () => {
  let given = null;
  const ctx = setup({ options: { createPush: (options) => { given = options; return { hasWebhookToken: () => false, abortAll() {}, forgetKeys() {} }; } } });
  await update(ctx, { enabled: true, webhook_enabled: true, webhook_url: HOOK });
  assert.equal(given.getConfig().webhookUrl, HOOK);
  assert.equal(given.getConfig().webhookEnabled, true);
});

test('JB-238: an address already in the plaintext config is moved to the secure store once', async () => {
  let given = null;
  const ctx = setup({ options: { createPush: (options) => { given = options; return { hasWebhookToken: () => false, abortAll() {}, forgetKeys() {} }; } } });
  ctx.config.remoteControl = normalizeRemoteControl({ webhookEnabled: true, webhookUrl: HOOK });
  const state = ctx.service.snapshot();
  assert.equal(ctx.config.remoteControl.webhookUrl, '', 'deleted from the config');
  assert.equal(state.has_webhook_url, true);
  assert.ok(!JSON.stringify(state).includes('jenny-secret-topic'));
  await update(ctx, { enabled: true });
  assert.equal(given.getConfig().webhookUrl, HOOK, 'the moved address is the one that is sent to');
});

test('JB-238: with no secure store the plaintext address stays and is never used', async () => {
  let given = null;
  const ctx = setup({ secureReady: false, options: { createPush: (options) => { given = options; return { hasWebhookToken: () => false, abortAll() {}, forgetKeys() {} }; } } });
  ctx.config.remoteControl = normalizeRemoteControl({ webhookEnabled: true, webhookUrl: HOOK });
  const state = ctx.service.snapshot();
  assert.ok(!JSON.stringify(state).includes('jenny-secret-topic'));
  assert.equal(state.has_webhook_url, false);
  assert.equal(ctx.config.remoteControl.webhookUrl, HOOK, 'kept until a store can take it');
  ctx.service.snapshot();
  assert.equal(given === null || given.getConfig().webhookUrl === '', true);
});

test('the project files switch is read on each call and never restarts the listeners', async () => {
  const getAppearance = () => null;
  const onAppearanceChanged = () => () => {};
  const ctx = setup({ options: { getAppearance, onAppearanceChanged } });
  await update(ctx, { enabled: true });
  const { options } = ctx.world.runtimes[0];
  assert.equal(options.getAppearance, getAppearance);
  assert.equal(options.onAppearanceChanged, onAppearanceChanged);
  assert.equal(options.isFilesEnabled(), true);
  const off = await update(ctx, { files_enabled: false });
  assert.equal(off.settings.files_enabled, false);
  assert.equal(ctx.config.remoteControl.filesEnabled, false);
  assert.equal(options.isFilesEnabled(), false, 'the running runtime sees it at once');
  await update(ctx, { files_enabled: true });
  assert.equal(options.isFilesEnabled(), true);
  assert.equal(ctx.world.runtimes.length, 1, 'no restart');
  assert.equal(ctx.world.runtimes[0].severed, 0);
});
