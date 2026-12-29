'use strict';

// Composition for offline Wikipedia (row 288), attached to the backend service so the sidecar config and the
// shutdown controller can reach it. With the `offline_wikipedia` flag off nothing here is built.

const { KiwixInstaller } = require('../kiwix-install');
const { OfflineWikipediaService } = require('../offline-wikipedia-service');
const { localOnlyReader, readLocalOnly } = require('../ollama-local-only-gate');
const { normalizeWikipedia } = require('../shell-config-wikipedia');
const { createKiwixManager } = require('./kiwix-manager');

function startOfflineWikipedia({
  service, log = () => {}, sendBridgeEvent = () => {}, createManager = createKiwixManager, installerOptions = {}, ...options
}) {
  if (service.featureFlags?.offline_wikipedia !== true) return null;
  const { configService } = service;
  const { userDataPath } = service.options;
  const readSettings = () => normalizeWikipedia(configService?.getState?.()?.wikipedia);
  const readMode = localOnlyReader(() => configService);
  const isLocalOnly = () => readLocalOnly(readMode);
  let wikipedia = null;
  const manager = createManager({ userDataPath, logger: log, onStateChange: () => wikipedia?.handleServerState() });
  const installer = new KiwixInstaller({
    manifest: require('../../config/kiwix-install-manifest.json'),
    userDataPath, logger: log, whileStopped: manager.whileStopped,
    isLocalOnly, ...installerOptions,
  });
  let lastSettings = JSON.stringify(readSettings());
  let lastLocalOnly = isLocalOnly();
  const sync = () => void wikipedia.sync().catch(() => log('WARN', 'offline_wikipedia.sync_failed', {}));
  const onConfigChanged = (state) => {
    const settings = JSON.stringify(normalizeWikipedia(state?.wikipedia));
    const localOnly = isLocalOnly();
    installer.stopForLocalOnly();
    if (settings !== lastSettings) {
      lastSettings = settings;
      lastLocalOnly = localOnly;
      sync();
      return;
    }
    if (localOnly !== lastLocalOnly) {
      lastLocalOnly = localOnly;
      wikipedia.notifyChanged();
    }
  };
  wikipedia = new OfflineWikipediaService({
    manager, installer, logger: log, getSettings: readSettings, isLocalOnly,
    onDispose: () => configService?.removeListener?.('changed', onConfigChanged),
    refreshSidecarConfig: (reason) => service.refreshManagedConfig(reason), ...options,
  });
  wikipedia.on('changed', (state) => sendBridgeEvent('offlineWikipedia.onChanged', state));
  service.offlineWikipedia = wikipedia;
  configService?.on?.('changed', onConfigChanged);
  void wikipedia.start().catch(() => log('WARN', 'offline_wikipedia.start_failed', {}));
  return wikipedia;
}

module.exports = { startOfflineWikipedia };
