'use strict';

// The remote.* IPC registration (row 229 R1.4): the descriptor pin, the
// disabled answers, and the zero-when-off rule (nothing under services/remote/
// loads until the owner switch is on or the Settings page asks).

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const test = require('node:test');

const REMOTE_DIR = path.join(__dirname, '..', '..', 'services', 'remote') + path.sep;

function loadedRemoteModules() {
  return Object.keys(require.cache).filter((file) => file.startsWith(REMOTE_DIR));
}

const { JENNY_SHELL_BRIDGE_DESCRIPTORS, getBridgeChannel } = require('../../services/ipc-contract');
const REMOTE_DESCRIPTORS = require('../../services/ipc-contract/descriptors-remote');
const { registerRemote, remoteMethods } = require('../../services/main/remote-registration');

function fakeIpcMain() {
  const handlers = new Map();
  return { handlers, handle: (channel, fn) => handlers.set(channel, fn) };
}

function setup({ flag = true, enabled = false, phase = 'ready' } = {}) {
  const ipcMain = fakeIpcMain();
  const backendService = new EventEmitter();
  backendService.getBackendStatus = () => ({ phase });
  const shellConfigService = new EventEmitter();
  const config = { remoteControl: { enabled } };
  shellConfigService.getState = () => config;
  const calls = { loads: 0, handled: [], reconciles: [], denied: 0, disposed: 0, pushed: [], fences: [], tasks: [] };
  const service = {
    handle: async (method, payload) => { calls.handled.push([method, payload]); return { ok: true, method }; },
    reconcile: async (reason) => { calls.reconciles.push(reason); },
    denyAdmission: () => { calls.denied += 1; },
    dispose: async () => { calls.disposed += 1; },
  };
  let sendState = null;
  const registration = registerRemote(ipcMain, {
    featureFlags: flag === null ? null : { remote_control: flag },
    backendService,
    shellConfigService,
    sendBridgeEvent: (method, payload) => calls.pushed.push([method, payload]),
    authorization: { authorize: () => true },
    getMainLifecycle: () => ({
      registerShutdownFence: (fn) => { calls.fences.push(fn); return () => {}; },
      registerShutdownTask: (fn) => { calls.tasks.push(fn); return () => {}; },
    }),
    loadService: () => {
      calls.loads += 1;
      return { createRemoteControlService: (options) => { sendState = options.sendState; return service; } };
    },
  });
  const invoke = (method, payload) => ipcMain.handlers.get(getBridgeChannel(`remote.${method}`, 'invoke'))({}, payload);
  return { ipcMain, backendService, shellConfigService, config, calls, registration, invoke, pushState: (s) => sendState(s) };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('requiring the registration and the bridge loads nothing under services/remote', () => {
  assert.deepEqual(loadedRemoteModules(), []);
});

test('the remote descriptor table is pinned and every invoke has a handler', () => {
  assert.ok(Object.isFrozen(REMOTE_DESCRIPTORS));
  assert.deepEqual({ ...REMOTE_DESCRIPTORS }, {
    'remote.getState': { kind: 'invoke', channel: 'remote:get-state' },
    'remote.updateSettings': { kind: 'invoke', channel: 'remote:update-settings' },
    'remote.setWebhookToken': { kind: 'invoke', channel: 'remote:set-webhook-token' },
    'remote.openPairing': { kind: 'invoke', channel: 'remote:open-pairing' },
    'remote.closePairing': { kind: 'invoke', channel: 'remote:close-pairing' },
    'remote.revokeDevice': { kind: 'invoke', channel: 'remote:revoke-device' },
    'remote.renameDevice': { kind: 'invoke', channel: 'remote:rename-device' },
    'remote.setFullControl': { kind: 'invoke', channel: 'remote:set-full-control' },
    'remote.forgetAll': { kind: 'invoke', channel: 'remote:forget-all' },
    'remote.probeTailscale': { kind: 'invoke', channel: 'remote:probe-tailscale' },
    'remote.listLanInterfaces': { kind: 'invoke', channel: 'remote:list-lan-interfaces' },
    'remote.sendTestAlert': { kind: 'invoke', channel: 'remote:send-test-alert' },
    'remote.onState': { kind: 'subscribe', channel: 'remote:state' },
  });
  for (const key of Object.keys(REMOTE_DESCRIPTORS)) assert.equal(JENNY_SHELL_BRIDGE_DESCRIPTORS[key], REMOTE_DESCRIPTORS[key]);
  const ctx = setup();
  assert.deepEqual([...ctx.ipcMain.handlers.keys()].sort(), remoteMethods().map((key) => getBridgeChannel(key, 'invoke')).sort());
  assert.equal(remoteMethods().length, 12);
});

test('the IPC schemas cover exactly the invoke methods', () => {
  const { IPC_SCHEMAS } = require('../../services/remote/remote-ipc-contract');
  assert.deepEqual(Object.keys(IPC_SCHEMAS).sort(), remoteMethods().map((key) => key.slice('remote.'.length)).sort());
});

test('renameDevice takes exactly a device id and a name of 1 to 48 characters', () => {
  const { validateIpcPayload } = require('../../services/remote/remote-ipc-contract');
  const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');
  const id = 'rdev_0123456789abcdef01234567';
  assert.deepEqual(validateIpcPayload('renameDevice', { device_id: id, label: 'Kitchen tablet' }), { device_id: id, label: 'Kitchen tablet' });
  assert.ok(validateIpcPayload('renameDevice', { device_id: id, label: 'x'.repeat(REMOTE_LIMITS.DEVICE_LABEL_MAX) }));
  for (const bad of [undefined, {}, { device_id: id }, { label: 'a' }, { device_id: id, label: '' }, { device_id: '../x', label: 'a' },
    { device_id: id, label: 'a', extra: true }, { device_id: id, label: 5 }, { device_id: id, label: 'x'.repeat(REMOTE_LIMITS.DEVICE_LABEL_MAX + 1) }]) {
    assert.throws(() => validateIpcPayload('renameDevice', bad), { reason: 'invalid_request' }, JSON.stringify(bad));
  }
});

test('the project files switch is one boolean on the wire, mapped to and from the stored key', () => {
  const { validateIpcPayload, settingsPatch, settingsView } = require('../../services/remote/remote-ipc-contract');
  assert.deepEqual(settingsPatch(validateIpcPayload('updateSettings', { files_enabled: false })), { filesEnabled: false });
  assert.equal(settingsView({ filesEnabled: true }).files_enabled, true);
  for (const bad of ['false', 0, null]) {
    assert.throws(() => validateIpcPayload('updateSettings', { files_enabled: bad }), { reason: 'invalid_request' }, JSON.stringify(bad));
  }
});

test('the appearance reader and its change signal are handed to the service as they are', async () => {
  let given = null;
  const getAppearance = () => ({ paletteId: 'slate' });
  const onAppearanceChanged = () => () => {};
  const backendService = new EventEmitter();
  backendService.getBackendStatus = () => ({ phase: 'ready' });
  const registration = registerRemote(fakeIpcMain(), {
    featureFlags: { remote_control: true }, backendService,
    shellConfigService: Object.assign(new EventEmitter(), { getState: () => ({ remoteControl: { enabled: true } }) }),
    getAppearance, onAppearanceChanged,
    loadService: () => ({
      createRemoteControlService: (options) => {
        given = options;
        return { handle: async () => ({ ok: true }), reconcile: async () => {}, denyAdmission: () => {}, dispose: async () => {} };
      },
    }),
  });
  await tick();
  assert.equal(given.getAppearance, getAppearance);
  assert.equal(given.onAppearanceChanged, onAppearanceChanged);
  await registration.dispose();
});

test('flag off or missing: every method answers disabled and nothing loads', async () => {
  for (const flag of [false, null, 'true', 1]) {
    const ctx = setup({ flag, enabled: true });
    await tick();
    for (const key of remoteMethods()) {
      assert.deepEqual(await ctx.invoke(key.slice('remote.'.length), { detail: true }), { ok: false, reason: 'disabled' });
    }
    ctx.shellConfigService.emit('changed', {}, {});
    await tick();
    assert.equal(ctx.calls.loads, 0);
    assert.equal(ctx.calls.fences.length, 0);
    assert.equal(ctx.registration.registered, false);
  }
});

test('owner switch off: boot, config changes and the pill load nothing', async () => {
  const ctx = setup();
  await tick();
  ctx.shellConfigService.emit('changed', {}, { reason: 'theme' });
  await tick();
  assert.deepEqual(await ctx.invoke('getState'), { ok: true, state: { phase: 'off', enabled: false, loaded: false } });
  assert.deepEqual(await ctx.invoke('getState', {}), { ok: true, state: { phase: 'off', enabled: false, loaded: false } });
  assert.equal(ctx.calls.loads, 0);
  assert.equal(ctx.registration.peekService(), null);
  // The shutdown fence exists but has nothing to sever.
  assert.equal(ctx.calls.fences.length, 1);
  ctx.calls.fences[0]();
  assert.equal(ctx.calls.denied, 0);

  // The Settings page asks for detail: the service loads, and stays off.
  assert.deepEqual(await ctx.invoke('getState', { detail: true }), { ok: true, method: 'getState' });
  assert.equal(ctx.calls.loads, 1);
  assert.deepEqual(ctx.calls.reconciles, []);
});

test('owner switch on: the service starts when the backend has started, not before', async () => {
  const ctx = setup({ enabled: true, phase: 'starting' });
  await tick();
  assert.equal(ctx.calls.loads, 0);
  ctx.backendService.emit('backend-status', { phase: 'loading_model' });
  await tick();
  assert.equal(ctx.calls.loads, 0);
  ctx.backendService.emit('backend-status', { phase: 'model_unavailable' });
  await tick();
  assert.equal(ctx.calls.loads, 1);
  assert.deepEqual(ctx.calls.reconciles, ['backend_started']);
  assert.equal(ctx.backendService.listenerCount('backend-status'), 0);
});

test('turning the switch on later starts it; later changes reconcile the loaded service', async () => {
  const ctx = setup();
  await tick();
  ctx.config.remoteControl.enabled = true;
  ctx.shellConfigService.emit('changed', {}, {});
  await tick();
  assert.deepEqual(ctx.calls.reconciles, ['config']);
  ctx.config.remoteControl.enabled = false;
  ctx.shellConfigService.emit('changed', {}, {});
  await tick();
  assert.deepEqual(ctx.calls.reconciles, ['config', 'config']);
  // The shell config changes for many unrelated reasons; those do nothing here.
  ctx.config.windowState = { width: 900 };
  ctx.shellConfigService.emit('changed', {}, {});
  ctx.shellConfigService.emit('changed', {}, {});
  await tick();
  assert.deepEqual(ctx.calls.reconciles, ['config', 'config']);
  ctx.registration.resumed();
  await tick();
  assert.deepEqual(ctx.calls.reconciles, ['config', 'config', 'resume']);
});

test('state pushes reach the window; quit fences first, then disposes', async () => {
  const ctx = setup({ enabled: true });
  await tick();
  ctx.pushState({ phase: 'running' });
  assert.deepEqual(ctx.calls.pushed, [['remote.onState', { phase: 'running' }]]);
  ctx.calls.fences[0]();
  assert.equal(ctx.calls.denied, 1);
  await ctx.calls.tasks[0]();
  assert.equal(ctx.calls.disposed, 1);
  assert.equal(ctx.shellConfigService.listenerCount('changed'), 0);
  assert.deepEqual(await ctx.invoke('getState', { detail: true }), { ok: false, reason: 'not_reachable' });
  ctx.pushState({ phase: 'off' });
  assert.equal(ctx.calls.pushed.length, 1);
});

test('the tray module loads only for a running service with the tray switch on', async () => {
  const ipcMain = fakeIpcMain();
  const shellConfigService = new EventEmitter();
  const remoteControl = { enabled: true };
  const patches = [];
  shellConfigService.getState = () => ({ remoteControl });
  shellConfigService.updateRemoteControlSettings = (patch) => { patches.push(patch); Object.assign(remoteControl, patch); };
  const backendService = new EventEmitter();
  backendService.getBackendStatus = () => ({ phase: 'ready' });
  const power = new EventEmitter();
  const world = { trayLoads: 0, synced: [], hidden: [], announced: 0, reconciles: [], sendState: null, getTrayStatus: null };
  const tray = {
    sync: async (wanted, info) => { world.synced.push(wanted); world.info = info; },
    notifyHidden: () => { world.notices = (world.notices || 0) + 1; },
    status: () => ({ active: world.synced.at(-1) === true, reason: '' }),
    hideWindow: (win) => { world.hidden.push(win); return true; },
    dispose: () => { world.disposed = true; },
  };
  const registration = registerRemote(ipcMain, {
    featureFlags: { remote_control: true }, backendService, shellConfigService, powerMonitor: power,
    loadTray: (options) => { world.trayLoads += 1; world.onPause = options.onPause; return tray; },
    loadService: () => ({
      createRemoteControlService: (options) => {
        world.sendState = options.sendState;
        world.getTrayStatus = options.getTrayStatus;
        return {
          handle: async () => ({ ok: true }), reconcile: async (reason) => { world.reconciles.push(reason); },
          announce: () => { world.announced += 1; }, denyAdmission: () => {}, dispose: async () => {},
        };
      },
    }),
  });
  await tick();
  assert.equal(registration.hideWindow('win'), false, 'no tray, so a close stays a close');
  world.sendState({ phase: 'running', settings: { keep_in_tray: false } });
  world.sendState({ phase: 'off', settings: { keep_in_tray: true } });
  assert.equal(world.trayLoads, 0);
  assert.deepEqual(world.getTrayStatus(), { active: false, reason: '' });

  world.sendState({ phase: 'running', settings: { keep_in_tray: true } });
  await tick();
  assert.equal(world.trayLoads, 1);
  assert.deepEqual(world.synced, [true]);
  assert.equal(world.announced, 1, 'the Settings page hears that the icon is up');
  assert.deepEqual(world.getTrayStatus(), { active: true, reason: '' });
  assert.equal(registration.hideWindow('win'), true);
  // The first hide ever shows the notice and remembers it; later hides are silent.
  assert.equal(world.notices, 1);
  assert.deepEqual(patches, [{ trayNoticeShown: true }]);
  assert.equal(registration.hideWindow('win'), true);
  assert.equal(world.notices, 1);
  // The menu's status line is fed the connected count, and Pause turns the switch off.
  world.sendState({ phase: 'running', settings: { keep_in_tray: true }, devices: [{ connected: true }, { connected: false }, { connected: true }] });
  await tick();
  assert.deepEqual(world.info, { connected: 2 });
  world.onPause();
  assert.deepEqual(patches.at(-1), { enabled: false });
  remoteControl.enabled = true;

  world.sendState({ phase: 'held', settings: { keep_in_tray: true } });
  await tick();
  assert.deepEqual(world.synced, [true, true, false]);

  power.emit('resume');
  await tick();
  assert.deepEqual(world.reconciles, ['backend_started', 'resume']);
  await registration.dispose();
  assert.equal(world.disposed, true);
  assert.equal(power.listenerCount('resume'), 0);
});

test('a config change before the backend has started binds nothing early', async () => {
  const ctx = setup({ enabled: false, phase: 'starting' });
  await tick();
  ctx.config.remoteControl.enabled = true;
  ctx.shellConfigService.emit('changed', {}, {});
  await tick();
  assert.equal(ctx.calls.loads, 0);
  ctx.backendService.emit('backend-status', { phase: 'ready' });
  await tick();
  assert.deepEqual(ctx.calls.reconciles, ['backend_started']);
});

// H5: the main process tells the service whether the owner is at Desktop: the window exists, is visible, focused and not
// minimized, the screen is not locked and there was input in the last two minutes (owner, 2026-12-09: idle counts as away). Read when asked; no listener is added for it.
test('the Desktop-active signal needs a focused, visible, un-minimized window, an unlocked screen and recent input', () => {
  let given = null;
  const win = { destroyed: false, visible: true, minimized: false, focused: true,
    isDestroyed() { return this.destroyed; }, isVisible() { return this.visible; }, isMinimized() { return this.minimized; }, isFocused() { return this.focused; } };
  const power = { idle: 'active', thresholds: [], listeners: 0, on() { this.listeners += 1; }, off() {}, getSystemIdleState(seconds) { this.thresholds.push(seconds); return this.idle; } };
  let current = win;
  const registration = registerRemote(fakeIpcMain(), {
    featureFlags: { remote_control: true },
    shellConfigService: Object.assign(new EventEmitter(), { getState: () => ({ remoteControl: { enabled: false } }) }),
    getMainWindow: () => current,
    powerMonitor: power,
    loadService: () => ({ createRemoteControlService: (options) => { given = options; return { handle: async () => ({ ok: true }), denyAdmission() {}, dispose: async () => {}, reconcile: async () => {} }; } }),
  });
  registration.getService();
  const active = given.isDesktopActive;
  assert.equal(typeof active, 'function');
  assert.equal(active(), true, 'focused, visible, unlocked');
  win.focused = false;
  assert.equal(active(), false, 'another window has focus');
  win.focused = true;
  win.minimized = true;
  assert.equal(active(), false, 'minimized');
  win.minimized = false;
  win.visible = false;
  assert.equal(active(), false, 'hidden to the tray');
  win.visible = true;
  power.idle = 'locked';
  assert.equal(active(), false, 'the screen is locked');
  power.idle = 'idle';
  assert.equal(active(), false, 'no input for two minutes counts as away');
  power.idle = 'active';
  win.destroyed = true;
  assert.equal(active(), false, 'a destroyed window');
  current = null;
  assert.equal(active(), false, 'no window');
  assert.equal(power.listeners, 1, 'only the existing resume listener: nothing was added for this signal');
  power.getSystemIdleState = () => { throw new Error('unsupported'); };
  current = win;
  win.destroyed = false;
  assert.equal(active(), true, 'an unreadable lock state is not a reason to go quiet');
  assert.ok(power.thresholds.length > 0 && power.thresholds.every((seconds) => seconds === 120));
});

test('row 233: Remote Control starts immediately when runtime_phase is ready during model_loading', async () => {
  const ctx = setup({ enabled: true, phase: 'starting' });
  await tick();
  assert.equal(ctx.calls.reconciles.length, 0);
  ctx.backendService.emit('backend-status', {
    phase: 'model_loading',
    runtime_phase: 'ready',
    model_state: 'loading',
  });
  await tick();
  assert.deepEqual(ctx.calls.reconciles, ['backend_started']);
});

// The one place the theme is saved raises the signal a running Remote Control follows.
test('a theme save announces the appearance once it changed, and a failing listener never fails the save', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const { PortablePreferencesStore, onAppearanceChanged } = require('../../services/data-lifecycle/portable-preferences-store');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-remote-theme-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new PortablePreferencesStore(root);
  const heard = [];
  const drops = [
    onAppearanceChanged(() => { throw new Error('reader'); }),
    onAppearanceChanged((appearance) => heard.push([appearance.paletteId, appearance.followSystemTheme])),
  ];
  t.after(() => drops.forEach((drop) => drop()));
  store.sync({ appearance: { paletteId: 'slate', followSystemTheme: false } });
  store.sync({ appearance: { paletteId: 'slate', followSystemTheme: false } });
  store.sync({ chatZoomPercent: 110 });
  assert.equal(heard.length, 1, 'only a changed appearance');
  store.sync({ appearance: { paletteId: 'ember', followSystemTheme: true } });
  assert.deepEqual(heard, [['slate', false], ['ember', true]]);
  assert.equal(store.read().appearance.paletteId, 'ember', 'the save went through past the failing listener');
  drops[1]();
  store.sync({ appearance: { paletteId: 'luma', followSystemTheme: true } });
  assert.equal(heard.length, 2, 'unsubscribed');
});
