const path = require('path');

// Row 236 W1.3, phase 1 of 2. Only the modules of the services built here load with this
// file; every other main-process service is composed by
// runtime-service-composition-post-window.js once the window's page commits.
const { buildFeatureFlags } = require('../feature-flags');
const {
  createI18nMain,
  mapAppLocaleToUiLanguage,
  registerMainTranslator,
  resolveUiLanguage,
} = require('../i18n-main');
const { ProcessLogWriter } = require('../process-log-writer');
const { DiagnosticLogService } = require('../diagnostic-log-service');
const { ShellConfigService } = require('../shell-config-service');
const { isGpuTelemetrySupported } = require('../system-stats-payload');
const { WindowStateService } = require('../window-state-service');
const { createWindowVisibilityHook } = require('./runtime-service-composition-visibility');

// The six services the window needs before it exists: the process log writer,
// the diagnostic log service, window state, shell config, main i18n and the
// window-visibility hook.
function createPreWindowCoreServices({
  app,
  screen,
  processRef = process,
  systemArch = '',
  previousWindowStateDisplayUnsubscribe = null,
  createUnavailableGpuMemorySample = () => ({}),
  onGpuMemoryReset = () => {},
  sendBridgeEvent = () => {},
  getMainWindow = () => null,
  log = () => {},
  onCoreLoggingReady = () => {},
} = {}) {
  onGpuMemoryReset(
    !isGpuTelemetrySupported({ arch: systemArch, platform: processRef.platform })
      ? createUnavailableGpuMemorySample({ source: 'arm_fallback' })
      : createUnavailableGpuMemorySample()
  );
  // app.getPath('userData') is stable for this composition pass.
  const userDataPath = app.getPath('userData');
  const processLogPath = path.join(userDataPath, 'logs', 'shell.log');
  const processLogWriter = new ProcessLogWriter({
    filePath: processLogPath,
    logger: log,
    // DEBUG reaches shell.log only under the agent/dev launcher, matching
    // renderer DEBUG forwarding (services/main/client-log-forwarding.js).
    fileMinLevel: buildFeatureFlags(processRef.env).agent_test_hooks === true ? 'DEBUG' : 'INFO',
  });
  const logStore = new DiagnosticLogService({
    writer: processLogWriter,
    filePath: processLogPath,
    onEntry: (entry) => {
      sendBridgeEvent('diagnostics.logs.onEntry', entry);
    },
  });
  // Publish core logging to the caller immediately, before any service that
  // logs during construction or initialization runs --
  // otherwise the injected logger's backing store is still undefined and
  // startup throws inside whenReady (and again in its catch), hanging the app.
  onCoreLoggingReady({ logStore, processLogWriter });
  if (typeof previousWindowStateDisplayUnsubscribe === 'function') {
    previousWindowStateDisplayUnsubscribe();
  }
  const windowStateService = new WindowStateService({
    userDataPath: userDataPath,
    screen,
    logger: log,
  });
  const windowStateDisplayUnsubscribe = windowStateService.attachDisplayListeners(getMainWindow);

  const shellConfigService = new ShellConfigService({
    userDataPath: userDataPath,
    resourcesPath: processRef.resourcesPath,
    logger: log,
  });
  if (shellConfigService.isFreshInstall?.() === true) {
    const locale = typeof app?.getLocale === 'function' ? app.getLocale() : '';
    const mapped = mapAppLocaleToUiLanguage(locale);
    if (mapped !== 'en') shellConfigService.updateUiLanguage(mapped);
    log('INFO', 'i18n.first_run_locale', { locale, mapped });
  }
  const i18nMain = createI18nMain({ log });
  registerMainTranslator(i18nMain);
  i18nMain.setLocale(resolveUiLanguage({ env: processRef.env, shellConfigService }));
  shellConfigService.on('changed', (_state, meta) => {
    if (meta?.reason === 'ui_language_updated' || meta?.reasons?.includes?.('ui_language_updated')) {
      i18nMain.setLocale(resolveUiLanguage({ env: processRef.env, shellConfigService }));
    }
  });
  const windowVisibility = createWindowVisibilityHook();

  return {
    i18nMain,
    logStore,
    processLogWriter,
    shellConfigService,
    windowStateDisplayUnsubscribe,
    windowStateService,
    windowVisibility,
  };
}

module.exports = {
  createPreWindowCoreServices,
  resolveUiLanguage,
};
