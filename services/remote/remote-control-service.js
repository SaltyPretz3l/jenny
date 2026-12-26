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
const { buildOrigins } = require('./remote-origins');
const { createRemoteFullControl } = require('./remote-full-control');
const { endPcUse } = require('./remote-pc-adapter');
const { createRemoteActionLog } = require('./remote-action-log');
const { createRemoteForceLocal } = require('./remote-force-local');
const { settingsPatch, settingsView, validateIpcPayload } = require('./remote-ipc-contract');
const { isPrivateIpv4, listLanInterfaces, resolveLanBinding } = require('./remote-lan-bind');
const { readyRemoteStore } = require('./remote-device-store');
const { normalizeRemoteControl } = require('../shell-config-remote-control');

function noop() {}

// JB-238: the webhook address is a credential (ntfy, Discord and Slack addresses carry the secret), kept like the bearer token.
const WEBHOOK_URL_KEY = 'remote_control:v2:webhook_url';

// Scheme and host only, for the Settings page: the path is what holds the secret.
function redactWebhookUrl(url) {
  try { const parsed = new URL(url); return `${parsed.protocol}//${parsed.host}/…`; } catch { return ''; }
}

const noRoute = async () => null;
const LOG_SHOWN_MAX = 50;

function createRemoteControlService({
  backendService,
  shellConfigService,
  getSecureStore = () => null,
  readOfflineMode = null,
  staticDir = '',
  actionLogPath = '',
  sendState = noop,
  log = noop,
  buildStatic = null,
  // False until the backend's start is over; nothing is bound before then.
  isReady = () => true,
  // True while the owner is at Desktop (the main process knows the window and the lock screen); alerts stay quiet then.
  isDesktopActive = () => false,
  // Desktop's appearance and its change signal, handed to the runtime as they are.
  getAppearance, onAppearanceChanged,
  // What else of the main process only the runtime needs (row 277), handed over as it is.
  runtimeOptions = {},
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
  now = Date.now,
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
  let lastProbeAt = 0;
  let webhookUrl = null; // the secure store's copy once read; null while unknown

  function readConfig() {
    let state;
    try { state = shellConfigService.getState(); } catch { state = null; }
    return normalizeRemoteControl(state?.remoteControl);
  }

  const deviceStore = createRemoteDeviceStore({ getSecureStore });
  const pairing = createPairingService({ deviceStore, onEvent: () => announce() });
  const actionLog = createRemoteActionLog({ filePath: actionLogPath, log, onChange: () => announce() });
  // A bare signal to the phones too: each then asks for its own state (`full.status`).
  const fullControlChanged = () => { runtime?.tellFullControlChanged(); announce(); };
  const fullControl = createRemoteFullControl({ deviceStore, onChange: fullControlChanged, record: actionLog.record });
  // Every chat is tried; one that could not be stopped stays on the list for the next press.
  async function endPcTools(deviceId) {
    const chats = fullControl.takePcChats(deviceId);
    const ended = await Promise.allSettled(chats.map((id) => endPcUse(backendService, id)));
    const failed = ended.flatMap(({ status, reason }, index) => (status === 'rejected' ? [{ reason, id: chats[index] }] : []));
    for (const { id } of failed) fullControl.usedPcIn({ device_id: deviceId }, id);
    if (failed.length) throw failed[0].reason;
  }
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
      push = createPush({ getSecureStore, deviceStore, getConfig: readPushConfig, isHeld: () => !isAdmitted() });
    }
    return push;
  }

  function webhookStore() {
    try { return readyRemoteStore(getSecureStore); } catch (err) {
      throw err && err.name === 'RemoteError' ? err : remoteError('not_reachable', 'secure_store');
    }
  }

  // The stored address, or '' (also when the store is not ready: nothing is sent then).
  function readWebhookUrl() {
    if (webhookUrl !== null) return webhookUrl;
    try { webhookUrl = String(webhookStore().get(WEBHOOK_URL_KEY) || ''); } catch { return ''; }
    return webhookUrl;
  }

  function writeWebhookUrl(url) {
    const store = webhookStore();
    try {
      if (url) store.set(WEBHOOK_URL_KEY, url); else store.delete(WEBHOOK_URL_KEY);
    } catch { throw remoteError('not_reachable', 'secure_store'); }
    webhookUrl = url;
  }

  // An address an older build left in the plaintext config moves to the secure store once, then leaves the config.
  // Without a ready store it stays where it is (and is not used) until one can take it.
  function migrateLegacyWebhookUrl() {
    let legacy;
    try { legacy = readConfig().webhookUrl; } catch { return; }
    if (!legacy) return;
    try {
      if (!readWebhookUrl()) writeWebhookUrl(legacy);
      shellConfigService.updateRemoteControlSettings({ webhookUrl: '' });
    } catch { log('WARN', 'remote.webhook_migration_deferred'); }
  }

  // What the alert sender sees: the stored address, never the config's.
  function readPushConfig() {
    migrateLegacyWebhookUrl();
    return { ...readConfig(), webhookUrl: readWebhookUrl() };
  }

  const dropDeviceListener = deviceStore.onChange((event) => {
    // Any of these can be a session the owner no longer trusts: an open Full control set-up ends with it.
    if (['revoked', 'signed_out', 'replaced'].includes(event?.type)) fullControl.forgetDevice(event.device_id);
    if (event?.type === 'revoked') runtime?.revokeDevice(event.device_id);
    // One origin's session ended (signed out, or paired again there): only that origin's connections are cut.
    else if (event?.type === 'signed_out' || event?.type === 'replaced') runtime?.dropDeviceOrigin(event.device_id, event.origin, event.type);
    else if (event?.type === 'full_control_removed') runtime?.loseRights('full_control_removed', event.device_id);
    else if (event?.type === 'forgot_all') { fullControl.clear(); runtime?.dropAllDevices(); }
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
    migrateLegacyWebhookUrl();
    const config = readConfig();
    const hookUrl = readWebhookUrl();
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
      // The address itself never leaves main: only whether one is set and where it points.
      has_webhook_url: hookUrl !== '',
      webhook_url_display: redactWebhookUrl(hookUrl),
      port: bound ? bound.port : null,
      origins: origins.map((entry) => ({ origin: entry.origin, transport: entry.transport, kind: entry.kind })),
      lan: { allowed: config.allowLan, address: bound ? bound.lanAddress : null, reason: lanReason },
      tailscale,
      secure_store_ready: listed.ready,
      devices: listed.devices,
      device_limit: REMOTE_LIMITS.MAX_DEVICES,
      pairing: pairing.status(),
      full_control: { ...fullControl.view(), log: actionLog.list(LOG_SHOWN_MAX) },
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
    fullControl.clear();
    if (push) push.abortAll();
    if (active) {
      active.sever();
      await active.close();
    }
  }

  async function probeTailscale(port) {
    lastProbeAt = now();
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

  // JB-239: a request is a moment to look again too, so a Funnel switched on since the last look takes
  // the Serve origin away without waiting for the timer. At most one look per TAILSCALE_MIN_PROBE_MS, and only
  // while running and admitted (never while off or under Force local). The look runs beside the request, which is
  // answered from the table as it stands.
  function recheckForRequest() {
    if (phase !== 'running' || !runtime || rechecking || !isAdmitted()) return;
    if (now() - lastProbeAt < REMOTE_LIMITS.TAILSCALE_MIN_PROBE_MS) return;
    rechecking = true;
    refreshTailscale().catch(noop).finally(() => { rechecking = false; });
  }

  // Funnel can be switched on after start; look again every 30 seconds while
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
    if (typeof buildStatic === 'function') {
      // Run from the sources: the page is built again when they changed. If that fails, the last one is served.
      try { await buildStatic(); } catch { log('WARN', 'remote.page_build_failed'); }
    }
    const loaded = loadStatic({ dir: staticDir });
    if (!loaded.ok) throw remoteError('not_reachable', 'page_not_built');
    staticAssets = loaded.assets;
    return staticAssets;
  }

  // Another program may let the port go by itself (row 277); until then the page keeps saying the port is in use.
  function retryPort() {
    recheckTimer = setTimer(() => { if (phase === 'error') void reconcile('port_retry'); }, REMOTE_LIMITS.PORT_RETRY_MS);
    recheckTimer?.unref?.();
  }

  async function startRuntime(config, key, { retry = false } = {}) {
    if (!retry) setPhase('starting');
    lanReason = '';
    const refuse = () => {
      if (isAdmitted() && !disposed) return false;
      setPhase(refusedPhase());
      return true;
    };
    try {
      // A device record needs a real secure store; without one nothing is served.
      deviceStore.count();
    } catch {
      setPhase('error', 'secure_store');
      return;
    }
    let lanAddress = null;
    let lanAdapter = null;
    let created = null;
    try {
      const assets = await readStatic();
      // JB-513: Force local or quit may have arrived while the page or the adapters were read; nothing is bound then.
      if (refuse()) return;
      if (config.allowLan) {
        // JB-233: only the adapter the owner chose or confirmed; another one is left unbound.
        const lan = resolveLanBinding(await listLan(), { configuredAddress: config.lanInterface, remembered: config.lanAdapter });
        if (refuse()) return;
        lanAddress = lan.address;
        lanAdapter = lan.adapter;
        lanReason = lan.reason;
      } else if (config.lanAdapter) {
        rememberLanAdapter(null);
      }
      created = createRuntime({
        ...runtimeOptions, backendService, deviceStore, pairing, push: getPush(), fullControl, isAdmitted, team, isForceLocal: () => forceLocal.held(), isDesktopActive,
        // Read on each call, so the owner's file switch takes hold at once, with no restart.
        isFilesEnabled: () => readConfig().filesEnabled, getAppearance, onAppearanceChanged,
        // The desktop's "connected now" follows a phone's stream, not only its pairing.
        onConnectionsChanged: announce,
        getOrigins: () => { recheckForRequest(); return origins; },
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
      if (lanAddress !== null && lanAdapter && JSON.stringify(lanAdapter) !== JSON.stringify(config.lanAdapter)) rememberLanAdapter(lanAdapter);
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
      const reason = wire.detail || wire.reason;
      if (!retry || reason !== errorReason) {
        setPhase('error', reason);
        log('WARN', 'remote.start_failed', { reason });
      }
      if (reason === 'port_in_use') retryPort();
    }
  }

  function rememberLanAdapter(adapter) {
    try { shellConfigService.updateRemoteControlSettings({ lanAdapter: adapter }); } catch { log('WARN', 'remote.lan_adapter_not_saved'); }
  }

  function refusedPhase() {
    return !denied && !disposed && forceLocal.held() ? 'held' : 'off';
  }

  // True when Force local or quit arrived, or the listeners are no longer `active`: stopped, and said so.
  async function stoppedSince(active) {
    if (isAdmitted() && !disposed && runtime === active) return false;
    await stopRuntime();
    setPhase(refusedPhase());
    return true;
  }

  async function reconcileNow(reason) {
    if (disposed || !isReady()) return;
    await forceLocal.changed();
    migrateLegacyWebhookUrl();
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
    if (runtime && key === runningKey && reason !== 'resume' && reason !== 'lan_confirmed') {
      // Only the origin table can have changed (a custom origin was edited).
      setOrigins(buildOrigins({ config, port: bound.port, lanAddress: bound.lanAddress, tailscale }));
      announce();
      return;
    }
    if (runtime && reason === 'resume') {
      // After sleep the adapter may hold another address; rebind only then.
      const active = runtime;
      const lanNow = config.allowLan
        ? resolveLanBinding(await listLan(), { configuredAddress: config.lanInterface, remembered: config.lanAdapter })
        : { address: null, reason: '' };
      // JB-513: a hold that arrived during the look has already stopped everything.
      if (await stoppedSince(active)) return;
      if (lanNow.address === bound.lanAddress) {
        lanReason = lanNow.reason;
        await probeTailscale(bound.port);
        if (await stoppedSince(active)) return;
        setOrigins(buildOrigins({ config, port: bound.port, lanAddress: bound.lanAddress, tailscale }));
        announce();
        return;
      }
    }
    await stopRuntime();
    await startRuntime(config, key, { retry: reason === 'port_retry' });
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
      const patch = settingsPatch(payload);
      // JB-238: the address goes to the secure store (a failed write refuses the whole change), never to the config.
      if (typeof payload.webhook_url === 'string') {
        writeWebhookUrl(normalizeRemoteControl({ webhookUrl: payload.webhook_url }).webhookUrl);
        patch.webhookUrl = '';
      }
      // JB-233: turning LAN off, or choosing a network (or "automatically"), is the owner's word: the next bind confirms its adapter.
      if (payload.allow_lan === false || Object.hasOwn(payload, 'lan_interface')) patch.lanAdapter = null;
      // JB-273: choosing the same network ("automatically" again) after LAN stopped for a changed adapter leaves
      // the settings key unchanged, so it must ask for the rebind itself.
      const confirmsLan = Object.hasOwn(payload, 'lan_interface') && lanReason === 'lan_interface_changed';
      shellConfigService.updateRemoteControlSettings(patch);
      // JB-512: files put aside while reading was on are dropped with the switch.
      if (payload.files_enabled === false) runtime?.loseRights('files_disabled');
      await reconcile(confirmsLan ? 'lan_confirmed' : 'config');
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
    setFullControl: async ({ device_id: deviceId, step, code = '' }) => {
      if (step === 'open') requireRunning();
      const steps = { open: fullControl.open, confirm: fullControl.confirm, cancel: () => fullControl.cancel(), remove: fullControl.remove, end_terminal: fullControl.endTerminal };
      // Also after a removal that could not be written: it holds, and both screens must say so.
      try {
        if (step === 'end_pc_tools') await endPcTools(deviceId);
        else steps[step](deviceId, code);
      } finally { fullControlChanged(); }
      return { state: snapshot() };
    },
    forgetAll: async () => {
      pairing.close();
      try {
        deviceStore.forgetAll();
      } finally {
        // Also when the device record could not be written: the store holds that, these are separate.
        getPush().forgetKeys();
        // The address goes with the token: both are the credentials of the alert service.
        writeWebhookUrl('');
      }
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
    fullControl.clear();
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

module.exports = { createRemoteControlService };
