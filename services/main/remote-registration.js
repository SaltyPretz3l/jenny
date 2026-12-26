'use strict';

// Registers the remote.* IPC for Desktop Remote Control (row 229 R1.4) and
// decides when its service exists. This is the only Remote Control code loaded
// at startup:
//
// - Flag off (`remote_control`, kill switch JENNY_ENABLE_REMOTE_CONTROL=0):
//   every method answers `disabled` and nothing else happens, ever.
// - Flag on, owner switch off (the default): nothing under services/remote/
//   loads at boot, no socket is bound, no tray icon is made and nothing is
//   probed. The health pill's plain `getState` is answered here. The Settings
//   page's detailed `getState`, or any other method, loads the service; a
//   loaded service that is switched off still binds nothing.
// - Owner switch on: the service starts once the backend's start is over, the
//   same moment the team client uses, never earlier.
//
// Quit: the synchronous shutdown fence stops admitting requests and severs
// every socket before any shutdown task runs; the task then closes the
// listeners. A payload is never logged: pairing answers carry the link.

const { isScreenLocked } = require('./screen-lock');
const { JENNY_SHELL_BRIDGE_DESCRIPTORS, registerIpcInvokeHandlers } = require('../ipc-contract');
const { isBackendRuntimeReady } = require('../backend/backend-observed-status');

function noop() {}

const PREFIX = 'remote.';
const STARTED_PHASES = new Set(['ready', 'model_unavailable', 'failed']);
const DISABLED = Object.freeze({ ok: false, reason: 'disabled' });
const DISPOSED = Object.freeze({ ok: false, reason: 'not_reachable' });

// Whether the owner is at Desktop: the main window exists, is visible, focused and not minimized, the screen is not
// locked, and there was mouse or keyboard input in the last two minutes (owner, 2026-12-09: idle counts as away).
// Long-run and Team alerts stay quiet then. It is read when asked (no listener, no timer); a state the platform
// cannot report counts as present.
const IDLE_AWAY_SECONDS = 120;
function desktopActivity({ getMainWindow, powerMonitor }) {
  return function isDesktopActive() {
    try {
      const win = getMainWindow();
      if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized() || !win.isFocused()) return false;
    } catch {
      return false;
    }
    try {
      const state = powerMonitor?.getSystemIdleState?.(IDLE_AWAY_SECONDS);
      return state !== 'locked' && state !== 'idle';
    } catch {
      return true;
    }
  };
}

function remoteMethods() {
  return Object.keys(JENNY_SHELL_BRIDGE_DESCRIPTORS)
    .filter((key) => key.startsWith(PREFIX) && JENNY_SHELL_BRIDGE_DESCRIPTORS[key].kind === 'invoke');
}

// Calls `fn` once the backend's start is over; returns a function that cancels the wait.
function whenBackendStarted(backendService, fn) {
  if (!backendService || typeof backendService.on !== 'function') return noop;
  let status;
  try { status = backendService.getBackendStatus?.() || null; } catch { status = null; }
  if (status && (isBackendRuntimeReady(status) || STARTED_PHASES.has(status.phase))) {
    const handle = setImmediate(fn);
    return () => clearImmediate(handle);
  }
  const onStatus = (next) => {
    if (!isBackendRuntimeReady(next) && !STARTED_PHASES.has(next?.phase)) return;
    backendService.off?.('backend-status', onStatus);
    fn();
  };
  backendService.on('backend-status', onStatus);
  return () => backendService.off?.('backend-status', onStatus);
}

function registerRemote(ipcMainLike, {
  featureFlags = null, backendService = null, shellConfigService = null, getSecureStore = () => null,
  sendBridgeEvent = noop, authorization = {}, getMainLifecycle = () => null, readOfflineMode = null,
  staticDir = '', log = noop, serviceOptions = {}, powerMonitor = null,
  loadTray = null,
  // What a phone with Full control needs from the main process beside the backend service (remote-app-adapters.js).
  appServices = null,
  // Where the list of what phones did is kept, and Electron's `powerSaveBlocker` (row 277).
  actionLogPath = '', powerSaveBlocker = null,
  getMainWindow = () => null,
  loadService = () => require('../remote/remote-control-service'),
  // `{ getService, subscribe }` over Desktop's team service (R4.1), handed on to the service; the team code is never loaded here.
  team = null,
  // Desktop's appearance and `(listener) => unsubscribe` for a change to it, handed on to the service.
  getAppearance, onAppearanceChanged,
} = {}) {
  const methods = remoteMethods();
  // Fail closed: a missing flag map or a flag that is not exactly true answers disabled.
  if (!featureFlags || featureFlags.remote_control !== true) {
    const handlers = {};
    for (const methodPath of methods) handlers[methodPath] = () => DISABLED;
    registerIpcInvokeHandlers(ipcMainLike, handlers, authorization);
    return { registered: false, getService: () => null, peekService: () => null, hideWindow: () => false, dispose: noop };
  }

  let service = null;
  let disposed = false;

  function ownerSwitchOn() {
    try { return shellConfigService?.getState?.()?.remoteControl?.enabled === true; } catch { return false; }
  }

  // The tray menu's Pause: the owner's switch goes off, like the Settings page's.
  function pauseFromTray() {
    try { shellConfigService?.updateRemoteControlSettings?.({ enabled: false }); } catch { log('WARN', 'remote.tray_pause_failed'); }
  }

  // A close that hid the window. The first one ever shows a notice, once per install.
  function hideWindow(win) {
    if (!tray || !tray.hideWindow(win)) return false;
    try {
      if (shellConfigService?.getState?.()?.remoteControl?.trayNoticeShown !== true) {
        tray.notifyHidden?.();
        shellConfigService?.updateRemoteControlSettings?.({ trayNoticeShown: true });
      }
    } catch {
      log('WARN', 'remote.tray_notice_failed');
    }
    return true;
  }

  // The tray icon (R2.1) exists only while Remote Control runs with the tray
  // switch on; its module loads the first time that is true.
  let tray = null;
  let trayShown = '';
  function syncTray(snapshot) {
    const wanted = snapshot?.phase === 'running' && snapshot?.settings?.keep_in_tray === true;
    if ((!wanted && !tray) || typeof loadTray !== 'function') return;
    try {
      tray = tray || loadTray({ onPause: pauseFromTray });
    } catch {
      log('WARN', 'remote.tray_unavailable');
      return;
    }
    const connected = Array.isArray(snapshot?.devices) ? snapshot.devices.filter((device) => device?.connected === true).length : 0;
    void tray.sync(wanted, { connected }).then(() => {
      // Tell the Settings page when the icon appeared, went or could not be made.
      const shown = JSON.stringify(tray.status());
      if (shown === trayShown || disposed) return;
      trayShown = shown;
      service?.announce();
    });
  }

  // Loaded the first time the owner's choice asks for it.
  let keepAwake = null;
  function syncKeepAwake(snapshot) {
    if (!powerSaveBlocker || (!keepAwake && (snapshot?.settings?.keep_awake || 'off') === 'off')) return;
    keepAwake = keepAwake || require('./remote-keep-awake').createRemoteKeepAwake({ powerSaveBlocker, powerMonitor, log });
    keepAwake.sync(snapshot);
  }

  function pushState(snapshot) {
    if (disposed) return;
    syncKeepAwake(snapshot);
    try { sendBridgeEvent('remote.onState', snapshot); } catch { /* no window */ }
    syncTray(snapshot);
  }

  function getService() {
    if (!service && !disposed) {
      service = loadService().createRemoteControlService({
        backendService, shellConfigService, getSecureStore, readOfflineMode, staticDir, actionLogPath, log,
        sendState: pushState, getTrayStatus: () => (tray ? tray.status() : { active: false, reason: '' }), team,
        getAppearance, onAppearanceChanged,
        isReady: () => backendStarted, isDesktopActive: desktopActivity({ getMainWindow, powerMonitor }),
        runtimeOptions: { isScreenLocked: () => isScreenLocked(powerMonitor), appServices }, ...serviceOptions,
      });
    }
    return service;
  }

  function startIfWanted(reason) {
    if (disposed || (!service && !ownerSwitchOn())) return;
    void Promise.resolve().then(() => getService()?.reconcile(reason))
      .catch(() => log('WARN', 'remote.reconcile_failed', { reason }));
  }

  const handlers = {};
  for (const methodPath of methods) {
    const method = methodPath.slice(PREFIX.length);
    handlers[methodPath] = (_event, payload) => {
      if (disposed) return DISPOSED;
      // The pill's look at an idle feature loads nothing.
      if (method === 'getState' && !service && payload?.detail !== true && !ownerSwitchOn()) {
        return { ok: true, state: { phase: 'off', enabled: false, loaded: false } };
      }
      const active = getService();
      return active ? active.handle(method, payload) : DISPOSED;
    };
  }
  registerIpcInvokeHandlers(ipcMainLike, handlers, authorization);

  let backendStarted = !backendService || typeof backendService.on !== 'function';
  let unsubscribe = noop;
  if (shellConfigService && typeof shellConfigService.on === 'function') {
    // The shell config changes for many unrelated reasons (window state, panes).
    // Only a change to this feature's block or to Force local is acted on.
    const signature = () => {
      try { return JSON.stringify([shellConfigService.getState?.()?.remoteControl ?? null, readOfflineMode?.() ?? null]); } catch { return ''; }
    };
    let lastSignature = signature();
    const onChanged = () => {
      const next = signature();
      if (next === lastSignature) return;
      lastSignature = next;
      // Before the backend's start is over nothing is bound; that start reads the config as it then is.
      if (backendStarted) startIfWanted('config');
    };
    shellConfigService.on('changed', onChanged);
    unsubscribe = () => shellConfigService.off?.('changed', onChanged);
  }

  const cancelWait = whenBackendStarted(backendService, () => { backendStarted = true; startIfWanted('backend_started'); });

  const lifecycle = getMainLifecycle();
  const dropFence = typeof lifecycle?.registerShutdownFence === 'function'
    ? lifecycle.registerShutdownFence(() => { service?.denyAdmission(); }) : noop;
  const dropTask = typeof lifecycle?.registerShutdownTask === 'function'
    ? lifecycle.registerShutdownTask(() => dispose()) : noop;

  // The system woke: addresses may have changed while it slept.
  const onResume = () => { if (service) startIfWanted('resume'); };
  if (powerMonitor && typeof powerMonitor.on === 'function') powerMonitor.on('resume', onResume);

  async function dispose() {
    if (disposed) return;
    disposed = true;
    cancelWait();
    unsubscribe();
    powerMonitor?.off?.('resume', onResume);
    tray?.dispose();
    keepAwake?.dispose();
    dropFence();
    dropTask();
    const active = service;
    service = null;
    if (active) {
      active.denyAdmission();
      await active.dispose();
    }
  }

  return {
    registered: true,
    getService,
    peekService: () => service,
    resumed: onResume,
    // For the window close guard: true when the window was hidden to the tray.
    hideWindow,
    dispose,
  };
}

module.exports = { registerRemote, remoteMethods };
