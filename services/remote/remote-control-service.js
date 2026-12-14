'use strict';

// The Desktop Remote Control service (row 229 R1.4): the owner's switch, the
// Force local hold, the listeners' lifetime and the remote.* IPC answers.
//
// States: `off` (owner switch off), `held` (switch on, Force local on),
// `starting`, `running`, `error` (switch on, could not start; the reason is a
// fixed word). Only `running` has sockets. Every transition goes through one
// serialized `reconcile`, so a burst of config changes cannot start two
// servers. Admission is a synchronous answer read per request: it turns false
// the moment Force local is seen or quit begins, before any socket closes.
//
// What runs while `running` lives in remote-runtime.js; this file never
// touches a request. Nothing here reads a prompt, a reply or a file.
const { REMOTE_LIMITS } = require('./remote-limits');
const { remoteError, toWireError } = require('./remote-errors');
const { createRemoteDeviceStore } = require('./remote-device-store');
const { createPairingService } = require('./remote-pairing');
const { createRemoteForceLocal } = require('./remote-force-local');
const { settingsPatch, settingsView, validateIpcPayload } = require('./remote-ipc-contract');
const { isPrivateIpv4, listLanInterfaces, pickLanAddress } = require('./remote-lan-bind');
const { normalizeRemoteControl } = require('../shell-config-remote-control');

function noop() {}

const noRoute = async () => null;

function hostOf(origin) {
  try { return new URL(origin).host.toLowerCase(); } catch { return ''; }
}

// The exact origins a phone may use, built from what is bound and what was
// detected. A Funnel entry is public, so it is never an origin (T13).
function buildOrigins({ config, port, lanAddress, tailscale }) {
  const entries = [];
  const add = (origin, transport, listener, kind) => {
    const host = hostOf(origin);
    if (!host || entries.some((entry) => entry.origin === origin)) return;
    entries.push(Object.freeze({ origin, host, transport, listener, kind }));
  };
  if (tailscale && tailscale.serve?.active === true && tailscale.funnel !== true && tailscale.serve.https_origin) {
    add(tailscale.serve.https_origin, 'loopback_https', 'loopback', 'tailscale');
  }
  // A custom origin on the Tailscale name is public too while Funnel is on (R5.2 security review).
  const funnelName = tailscale && tailscale.funnel === true ? String(tailscale.dns_name || '').toLowerCase().replace(/\.$/, '') : '';
  const onFunnel = (origin) => funnelName !== '' && hostOf(origin).replace(/:\d+$/, '') === funnelName;
  if (config.customHttpsOrigin && !onFunnel(config.customHttpsOrigin)) add(config.customHttpsOrigin, 'loopback_https', 'loopback', 'custom');
  if (lanAddress) add(`http://${lanAddress}:${port}`, 'lan_http', 'lan', 'lan');
  return Object.freeze(entries);
}

function createRemoteControlService({
  backendService,
  shellConfigService,
  getSecureStore = () => null,
  readOfflineMode = null,
  staticDir = '',
  sendState = noop,
  log = noop,
  buildStatic = null,
  // False until the backend's start is over; nothing is bound before then.
  isReady = () => true,
  // True while the owner is at Desktop (the main process knows the window and the lock screen); alerts stay quiet then.
  isDesktopActive = () => false,
  getTrayStatus = () => ({ active: false, reason: '' }),
  detect = (options) => require('./tailscale-detect').detectTailscale(options),
  listLan = listLanInterfaces,
  loadStatic = (options) => require('./remote-static').loadRemoteStaticAssets(options),
  // `{ getService, subscribe }` over Desktop's team service (row 229 R4.1); null while Team is off.
  team = null,
  createRuntime = (options) => require('./remote-runtime').createRemoteRuntime(options),
  createPush = (options) => require('./remote-push').createRemotePush(options),
  // Test seams: the slow Funnel re-check runs on these.
  setTimer = setInterval,
  clearTimer = clearInterval,
} = {}) {
  if (!backendService || !shellConfigService) throw new TypeError('remote control needs the backend and the shell config');

  let phase = 'off';
  let errorReason = '';
  let runtime = null;
  let runningKey = '';
  let bound = null; // { port, lanAddress }
  let origins = Object.freeze([]);
  let tailscale = null;
  let lanReason = '';
  let staticAssets = null;
  let denied = false;
  let disposed = false;
  let queue = Promise.resolve();
  let recheckTimer = null;
  let rechecking = false;

  function readConfig() {
    let state;
    try { state = shellConfigService.getState(); } catch { state = null; }
    return normalizeRemoteControl(state?.remoteControl);
  }

  const deviceStore = createRemoteDeviceStore({ getSecureStore });
  const pairing = createPairingService({ deviceStore, onEvent: () => announce() });
  const forceLocal = createRemoteForceLocal({
    readMode: readOfflineMode,
    hold: () => stopRuntime(),
    release: noop,
    onError: (step) => log('WARN', 'remote.force_local_failed', { step }),
  });
  const isAdmitted = () => !denied && !disposed && !forceLocal.held();
  let push = null;
  function getPush() {
    if (!push) {
      push = createPush({ getSecureStore, deviceStore, getConfig: readConfig, isHeld: () => !isAdmitted() });
    }
    return push;
  }

  const dropDeviceListener = deviceStore.onChange((event) => {
    if (event?.type === 'revoked') runtime?.revokeDevice(event.device_id);
    // One origin's session ended (signed out, or paired again there): only that origin's connections are cut.
    else if (event?.type === 'signed_out' || event?.type === 'replaced') runtime?.dropDeviceOrigin(event.device_id, event.origin);
    else if (event?.type === 'forgot_all') runtime?.dropAllDevices();
    announce();
  });

  function readDevices() {
    try {
      const connected = new Set(runtime ? runtime.connectedDeviceIds() : []);
      return { ready: true, devices: deviceStore.listDevices().map((device) => ({ ...device, connected: connected.has(device.device_id) })) };
    } catch {
      return { ready: false, devices: [] };
    }
  }

  function snapshot() {
    const config = readConfig();
    const listed = readDevices();
    let hasToken;
    try { hasToken = getPush().hasWebhookToken(); } catch { hasToken = false; }
    return {
      loaded: true,
      phase,
      enabled: config.enabled,
      force_local: forceLocal.held(),
      error_reason: errorReason,
      settings: settingsView(config),
      has_webhook_token: hasToken,
      port: bound ? bound.port : null,
      origins: origins.map((entry) => ({ origin: entry.origin, transport: entry.transport, kind: entry.kind })),
      lan: { allowed: config.allowLan, address: bound ? bound.lanAddress : null, reason: lanReason },
      tailscale,
      secure_store_ready: listed.ready,
      devices: listed.devices,
      device_limit: REMOTE_LIMITS.MAX_DEVICES,
      pairing: pairing.status(),
      tray: readTray(),
    };
  }

  function readTray() {
    try {
      const status = getTrayStatus();
      return { active: status?.active === true, reason: typeof status?.reason === 'string' ? status.reason : '' };
    } catch {
      return { active: false, reason: '' };
    }
  }

  // JB-010: an origin that leaves the table has its open connections (streams
  // included) cut now, not at their next request.
  function setOrigins(next) {
    const kept = new Set(next.map((entry) => entry.origin));
    const gone = origins.filter((entry) => !kept.has(entry.origin)).map((entry) => entry.origin);
    origins = next;
    if (gone.length > 0) runtime?.dropOrigins(gone);
  }

  function announce() {
    if (disposed) return;
    try { sendState(snapshot()); } catch { /* no listener */ }
  }

  function setPhase(next, reason = '') {
    phase = next;
    errorReason = reason;
    announce();
  }

  function stopRecheck() {
    if (recheckTimer === null) return;
    clearTimer(recheckTimer);
    recheckTimer = null;
  }

  async function stopRuntime() {
    stopRecheck();
    const active = runtime;
    runtime = null;
    runningKey = '';
    bound = null;
    origins = Object.freeze([]);
    // The phone page's files are held in memory only while something can serve them.
    staticAssets = null;
    pairing.close();
    if (push) push.abortAll();
    if (active) {
      active.sever();
      await active.close();
    }
  }

  async function probeTailscale(port) {
    try {
      tailscale = await detect({ port });
    } catch {
      tailscale = null;
    }
    return tailscale;
  }

  // The same look "Check again" takes: it may find Funnel on, which takes the
  // Serve origin out of the table at once.
  async function refreshTailscale() {
    const active = runtime;
    if (!active || !bound) return;
    await probeTailscale(bound.port);
    if (runtime !== active) return;
    setOrigins(buildOrigins({ config: readConfig(), port: bound.port, lanAddress: bound.lanAddress, tailscale }));
    announce();
  }

  // Funnel can be switched on after start; look again every few minutes while
  // running. Created only while running, cleared on every stop, never keeps the
  // process alive.
  function startRecheck() {
    stopRecheck();
    recheckTimer = setTimer(async () => {
      if (phase !== 'running' || !runtime || rechecking || !isAdmitted()) return;
      rechecking = true;
      try { await refreshTailscale(); } finally { rechecking = false; }
    }, REMOTE_LIMITS.TAILSCALE_RECHECK_MS);
    recheckTimer?.unref?.();
  }

  async function readStatic() {
    if (staticAssets) return staticAssets;
    let loaded = loadStatic({ dir: staticDir });
    if (!loaded.ok && loaded.reason === 'not_built' && typeof buildStatic === 'function') {
      // A development checkout: build the phone page once, then read it.
      await buildStatic();
      loaded = loadStatic({ dir: staticDir });
    }
    if (!loaded.ok) throw remoteError('not_reachable', 'page_not_built');
    staticAssets = loaded.assets;
    return staticAssets;
  }

  async function startRuntime(config, key) {
    setPhase('starting');
    lanReason = '';
    try {
      // A device record needs a real secure store; without one nothing is served.
      deviceStore.count();
    } catch {
      setPhase('error', 'secure_store');
      return;
    }
    let lanAddress = null;
    let created = null;
    try {
      const assets = await readStatic();
      if (config.allowLan) {
        lanAddress = pickLanAddress(await listLan(), config.lanInterface);
        if (!lanAddress) lanReason = 'no_adapter';
      }
      created = createRuntime({
        backendService, deviceStore, pairing, push: getPush(), isAdmitted, team, isForceLocal: () => forceLocal.held(), isDesktopActive,
        // The desktop's "connected now" follows a phone's stream, not only its pairing.
        onConnectionsChanged: announce,
        getOrigins: () => origins,
        getStaticAssets: () => assets,
      });
      let listening;
      try {
        listening = await created.listen({ port: config.port, lanAddress });
      } catch (err) {
        if (lanAddress === null || err?.detail === 'port_in_use') throw err;
        // The chosen adapter could not be bound: serve loopback and say so.
        lanAddress = null;
        lanReason = 'bind_failed';
        listening = await created.listen({ port: config.port, lanAddress: null });
      }
      if (!isAdmitted() || disposed) {
        created.sever();
        await created.close();
        setPhase(refusedPhase());
        return;
      }
      runtime = created;
      runningKey = key;
      bound = { port: listening.port, lanAddress };
      await probeTailscale(listening.port);
      // Force local or quit may have arrived during the probe: never announce running then.
      if (!isAdmitted() || disposed || runtime !== created) {
        if (runtime === created) await stopRuntime();
        setPhase(refusedPhase());
        return;
      }
      origins = buildOrigins({ config, port: listening.port, lanAddress, tailscale });
      if (runtime === created) startRecheck();
      setPhase('running');
    } catch (err) {
      if (created && created !== runtime) {
        created.sever();
        await created.close();
      }
      await stopRuntime();
      const wire = toWireError(err).body;
      setPhase('error', wire.detail || wire.reason);
      log('WARN', 'remote.start_failed', { reason: wire.detail || wire.reason });
    }
  }

  function refusedPhase() {
    return !denied && !disposed && forceLocal.held() ? 'held' : 'off';
  }

  async function reconcileNow(reason) {
    if (disposed || !isReady()) return;
    await forceLocal.changed();
    const config = readConfig();
    if (!config.enabled || denied) {
      await stopRuntime();
      setPhase('off');
      return;
    }
    if (forceLocal.held()) {
      await stopRuntime();
      setPhase('held');
      return;
    }
    const key = JSON.stringify([config.port, config.allowLan, config.lanInterface]);
    if (runtime && key === runningKey && reason !== 'resume') {
      // Only the origin table can have changed (a custom origin was edited).
      setOrigins(buildOrigins({ config, port: bound.port, lanAddress: bound.lanAddress, tailscale }));
      announce();
      return;
    }
    if (runtime && reason === 'resume') {
      // After sleep the adapter may hold another address; rebind only then.
      const lanNow = config.allowLan ? pickLanAddress(await listLan(), config.lanInterface) : null;
      if (lanNow === bound.lanAddress) {
        await probeTailscale(bound.port);
        setOrigins(buildOrigins({ config, port: bound.port, lanAddress: bound.lanAddress, tailscale }));
        announce();
        return;
      }
    }
    await stopRuntime();
    await startRuntime(config, key);
  }

  function reconcile(reason = 'config') {
    queue = queue.then(() => reconcileNow(reason)).catch(() => log('WARN', 'remote.reconcile_failed', { reason }));
    return queue;
  }

  function requireRunning() {
    if (phase !== 'running' || !runtime) throw remoteError('invalid_request', 'remote_off');
  }

  function checkSettings(payload) {
    if (typeof payload.custom_https_origin === 'string' && payload.custom_https_origin
      && !normalizeRemoteControl({ customHttpsOrigin: payload.custom_https_origin }).customHttpsOrigin) {
      throw remoteError('invalid_request', 'bad_origin');
    }
    if (typeof payload.lan_interface === 'string' && !isPrivateIpv4(payload.lan_interface)) {
      throw remoteError('invalid_request', 'bad_bind');
    }
    // The same parser the send uses, so an address saved here is one a send can use (plain http only for a private or Tailscale host).
    if (typeof payload.webhook_url === 'string' && payload.webhook_url
      && (!normalizeRemoteControl({ webhookUrl: payload.webhook_url }).webhookUrl || !require('./remote-push').parseWebhookUrl(payload.webhook_url))) {
      throw remoteError('invalid_request', 'bad_webhook_url');
    }
  }

  const methods = {
    getState: async () => ({ state: snapshot() }),
    updateSettings: async (payload) => {
      checkSettings(payload);
      shellConfigService.updateRemoteControlSettings(settingsPatch(payload));
      await reconcile('config');
      return { state: snapshot() };
    },
    setWebhookToken: async (payload) => {
      getPush().setWebhookToken(payload.token);
      return { state: snapshot() };
    },
    openPairing: async (payload) => {
      requireRunning();
      const entry = origins.find((candidate) => candidate.origin === payload.origin);
      if (!entry) throw remoteError('invalid_request', 'bad_origin');
      const opened = pairing.open({
        origin: entry.origin, transport: entry.transport, forDeviceId: payload.for_device_id || null,
      });
      return {
        pairing: {
          url: `${entry.origin}/#pair=${opened.token}`,
          code: opened.code,
          origin: entry.origin,
          transport: entry.transport,
          expires_at: opened.expires_at,
        },
      };
    },
    closePairing: async () => {
      pairing.close();
      return { state: snapshot() };
    },
    revokeDevice: async (payload) => {
      if (!deviceStore.revokeDevice(payload.device_id)) throw remoteError('not_found');
      return { state: snapshot() };
    },
    renameDevice: async (payload) => {
      if (!deviceStore.renameDevice(payload.device_id, payload.label)) throw remoteError('not_found');
      return { state: snapshot() };
    },
    forgetAll: async () => {
      pairing.close();
      deviceStore.forgetAll();
      getPush().forgetKeys();
      return { state: snapshot() };
    },
    // Tailscale is only ever read, and only while Remote Control runs.
    probeTailscale: async () => {
      requireRunning();
      await refreshTailscale();
      return { state: snapshot() };
    },
    // The default-route probe opens a socket, so it is skipped while nothing runs.
    listLanInterfaces: async () => ({
      interfaces: await (phase === 'running' ? listLan() : listLan({ routeAddress: noRoute })),
    }),
    sendTestAlert: async () => {
      requireRunning();
      return { result: await getPush().sendTest() };
    },
  };

  async function handle(method, payload) {
    try {
      if (disposed) throw remoteError('not_reachable');
      const checked = validateIpcPayload(method, payload);
      return { ok: true, ...(await methods[method](checked)) };
    } catch (err) {
      return toWireError(err).body;
    }
  }

  // Synchronous: from here no request is served and every socket is gone.
  function denyAdmission() {
    denied = true;
    pairing.close();
    if (push) push.abortAll();
    runtime?.sever();
  }

  async function dispose() {
    if (disposed) return;
    denyAdmission();
    await queue.catch(noop);
    disposed = true;
    forceLocal.dispose();
    dropDeviceListener();
    await stopRuntime();
    phase = 'off';
  }

  return Object.freeze({
    handle,
    reconcile,
    snapshot,
    announce,
    denyAdmission,
    dispose,
    isAdmitted,
    getPhase: () => phase,
  });
}

module.exports = { createRemoteControlService, buildOrigins };
