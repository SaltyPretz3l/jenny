'use strict';

/**
 * The model-driven browser's per-profile holder (roadmap row 114). The service, Electron's view
 * classes and the reserved-port reader load on first use, so none of it costs startup time or a
 * first paint for a user who never turns the browser on. The app-wide mute lives here because
 * it has to reach the pages and must work before any page has opened.
 */

const { createAppSound } = require('./app-sound-service');

function managerBaseUrl(getManager) {
  try {
    return getManager?.()?.getBaseUrl?.() || '';
  } catch (_error) {
    return '';
  }
}

// Ports with a fixed or configured number are named whether or not anything listens on them yet.
const CHATGPT_SIGN_IN_PORTS = Object.freeze([1455, 1457]);

/** Every address on this PC Jenny itself listens on that the backend can name (JB-492). One that cannot be read frees no other. */
function jennyLoopbackUrls(backend) {
  const { classifyUrl } = require('../browser-use/url-guard');
  const { DEFAULT_PORT: REMOTE_CONTROL_PORT } = require('../shell-config-remote-control');
  const options = backend?.options;
  let config = {};
  try { config = backend?.configService?.getState?.() || {}; } catch (_error) { /* the fixed ports still hold */ }
  const engines = config.localEngines || {};
  const local = (port) => (port ? `http://127.0.0.1:${port}` : '');
  const configured = String(engines.openaiCompatible?.apiUrl || '');
  return [
    ...[options?.getLlamaServerManager, options?.getNinferManager, options?.getStrataManager, options?.getTeamEnginePort,
      () => backend?.semanticCatalogService?.embeddingManager].map(managerBaseUrl),
    ...[...CHATGPT_SIGN_IN_PORTS, config.remoteControl?.port || REMOTE_CONTROL_PORT, engines.vllm?.port, engines.openaiCompatible?.port].map(local),
    classifyUrl(configured).isLoopback ? configured : '',
  ].filter(Boolean);
}

/** Whether this chat may not use the network now: Force local for all of them, offline lockdown for its own chat (JB-504). */
function isBrowsingOffline(backend, sessionId) {
  const { forcedLocalInference } = require('../backend/api-provider-sidecar-config');
  const { isSessionOfflineLockdownActive } = require('../backend/session-lockdown-gate');
  return forcedLocalInference(backend) || isSessionOfflineLockdownActive(backend.featureFlags, backend.sessionStore?.peekSession?.(sessionId));
}

// Electron presents the first certificate in the OS store unless told otherwise, and a page here holds no identity.
function refuseClientCertificates(service) {
  return (event, contents, _url, _list, callback) => {
    if (!service.ownsContents(contents)) return;
    event.preventDefault();
    callback();
  };
}

// A reloaded app has no panel to show a page in, and the native view would otherwise stay painted over it.
function parkPagesOnAppReload(service) {
  return (details, _url, isInPlace, isMainFrame) => {
    const mainFrame = typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : isMainFrame;
    const sameDocument = typeof details?.isSameDocument === 'boolean' ? details.isSameDocument : isInPlace;
    if (mainFrame && !sameDocument) service.hideAll();
  };
}

function installAppHooks(app, appContents, service) {
  const onCertificate = refuseClientCertificates(service);
  const onNavigation = parkPagesOnAppReload(service);
  app.on('select-client-certificate', onCertificate);
  appContents?.on?.('did-start-navigation', onNavigation);
  return () => {
    app.removeListener('select-client-certificate', onCertificate);
    if (!appContents?.isDestroyed?.()) appContents?.removeListener?.('did-start-navigation', onNavigation);
  };
}

function createLazyBrowserUse({ getMainWindow, sendBridgeEvent, getBackendService, getSafetyMode, logger, getActionCues = null, persistActionCues = null, loadLockedPorts = null, saveLockedPorts = null }) {
  let service = null;
  let releaseAppHooks = () => {};
  let releaseCreatedHook = null;
  const warn = (event) => { try { logger?.('WARN', event, {}); } catch (_error) { /* logging never breaks sound */ } };
  const appSound = createAppSound({
    listContents: () => require('electron').webContents.getAllWebContents(),
    isManagedPage: (contents) => Boolean(service?.ownsContents(contents)),
    sendBridgeEvent,
    onMuteChanged: () => service?.applyAppMute(),
    logger: { warn: () => warn('app_sound.warning') },
  });
  const watchMainWindow = () => appSound.watchMainContents(getMainWindow?.()?.webContents);
  // A window opened while muted has to join the mute. Nothing needs the hook before the first mute.
  function hookNewContents() {
    if (releaseCreatedHook) return;
    const { app } = require('electron');
    const onCreated = (_event, contents) => appSound.applyToContents(contents);
    app.on('web-contents-created', onCreated);
    releaseCreatedHook = () => app.removeListener('web-contents-created', onCreated);
  }
  return {
    isAppMuted: () => appSound.isMuted(),
    soundState() {
      watchMainWindow();
      return appSound.state();
    },
    setAppMuted(muted) {
      watchMainWindow();
      hookNewContents();
      appSound.setMuted(muted);
      return appSound.state();
    },
    get() {
      if (!service) {
        const electron = require('electron');
        const { createBrowserUseService } = require('../browser-use/browser-use-service');
        const { createOwnedServerChecker } = require('../browser-use/owned-server-check');
        const { createReservedPortReader } = require('../browser-use/reserved-ports');
        const { createAdBlocker } = require('../browser-use/ad-block');
        const adBlocker = createAdBlocker({ logger: { warn: () => warn('browser_use.ad_filters_unavailable') } });
        service = createBrowserUseService({
          adBlocker,
          isAppMuted: () => appSound.isMuted(),
          getActionCues,
          persistActionCues,
          loadLockedPorts,
          saveLockedPorts,
          onChatSound: (sessionId, sound) => appSound.noteChatSound(sessionId, sound),
          createView: (options) => new electron.WebContentsView(options),
          sessionFromPartition: (partition) => electron.session.fromPartition(partition),
          getMainWindow,
          sendBridgeEvent,
          logger,
          // Runs on page input, so the lookup that loads no transcript.
          canOpenByHand: (sessionId) => {
            const backend = getBackendService?.();
            if (backend?.featureFlags?.tools_browser_use_enabled !== true || getSafetyMode?.() !== 'normal') return false;
            return backend.sessionStore?.peekSession?.(sessionId)?.tool_category_overrides?.browser_use === true;
          },
          isOffline: (sessionId) => isBrowsingOffline(getBackendService?.(), sessionId),
          showMenu: (template) => electron.Menu.buildFromTemplate(template).popup({ window: getMainWindow?.() }),
          writeClipboard: (text) => electron.clipboard.writeText(String(text)),
          revealFile: (filePath) => electron.shell.showItemInFolder(filePath),
          getRunningTurnId: (sessionId) => getBackendService?.()?.sessionStore?.peekActiveTurn?.(sessionId)?.turn_id || '',
          isOwnedServer: createOwnedServerChecker({
            getTracker: () => getBackendService?.()?.backgroundJobTracker || null,
          }),
          getReservedPorts: createReservedPortReader({
            getBaseUrls: () => jennyLoopbackUrls(getBackendService?.()),
            getDebugPort: () => electron.app.commandLine.getSwitchValue('remote-debugging-port'),
          }),
        });
        releaseAppHooks = installAppHooks(electron.app, getMainWindow?.()?.webContents, service);
      }
      return service;
    },
    // The service if it has started, else null: a state read must not start it (row 176).
    peek() {
      return service || null;
    },
    // A deleted chat's page has nobody left to close it. Never starts the service just to find nothing.
    closeSession(sessionId, options) {
      return service ? service.close(sessionId, options) : null;
    },
    // Force local went on (JB-504). Never starts the service either.
    async closeAll() {
      if (service) await service.closeAll();
    },
    // Never starts the service: a chat with no page has nothing to close.
    closeFinished(sessionId) {
      try { return service ? service.closeFinished(sessionId) : false; } catch (_error) { return false; }
    },
    waitedOnUser(sessionId, callId) {
      return service ? service.waitedOnUser(sessionId, callId) : false;
    },
    async dispose() {
      releaseAppHooks();
      releaseCreatedHook?.();
      appSound.dispose();
      if (service) await service.dispose();
    },
  };
}

module.exports = { createLazyBrowserUse, installAppHooks, isBrowsingOffline, jennyLoopbackUrls };
