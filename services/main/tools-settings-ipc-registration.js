'use strict';
// The Settings > Tools backends that main owns: the command sandbox and the
// optional PDF reading add-on, image engine, managed NInfer and Strata runtimes and dictation. All use
// the trusted-sender authorizer.
const { registerCommandSandboxIpc } = require('./command-sandbox-ipc-registration');
const { registerPdfAddonIpc } = require('./pdf-addon-ipc-registration');
const { registerOfflineWikipediaIpc } = require('./offline-wikipedia-ipc-registration');
const { registerImageEngineIpc } = require('./image-engine-ipc-registration');
const { registerNinferIpc } = require('./ninfer-ipc-registration');
const { registerStrataIpc } = require('./strata-ipc-registration');
const { registerDictationIpc } = require('./dictation-ipc-registration');
const { registerAppSoundIpc, registerBrowserUseIpc } = require('./browser-use-ipc-registration');

function registerToolsSettingsIpc(ipcMain, {
  backendService, authorization, dialog = null, getMainWindow = () => null, userDataPath = '',
}) {
  registerCommandSandboxIpc(ipcMain, { service: backendService.commandSandbox, authorization });
  registerPdfAddonIpc(ipcMain, { service: backendService.pdfAddon, authorization });
  registerOfflineWikipediaIpc(ipcMain, { backendService, authorization, dialogImpl: dialog || undefined, getMainWindow });
  // A missing dialog keeps the registration's Electron default instead of null.
  registerImageEngineIpc(ipcMain, { backendService, authorization, dialogImpl: dialog || undefined, getMainWindow, userDataPath });
  registerNinferIpc(ipcMain, { backendService, authorization });
  registerStrataIpc(ipcMain, { backendService, authorization });
  // Push-to-talk dictation: the speech model download plus the audio calls. The
  // flag and the sidecar client are read per call, not captured at registration.
  registerDictationIpc(ipcMain, {
    service: backendService.dictation,
    authorization,
    getClient: () => backendService.sidecarClient || null,
    isEnabled: () => backendService.featureFlags?.dictation !== false,
    openExternal: (url) => require('electron').shell.openExternal(url),
    log: (level, event, fields) => backendService._emitServiceLog?.(level, event, fields),
  });
  // The browser panel (row 114). The service and the flag are read per call.
  registerBrowserUseIpc(ipcMain, {
    authorization,
    getService: () => backendService.toolExecutor?.browserUse?.get?.() || null,
    peekService: () => backendService.toolExecutor?.browserUse?.peek?.() || null,
    isEnabled: () => backendService.featureFlags?.tools_browser_use_enabled === true,
  });
  registerAppSoundIpc(ipcMain, { authorization, getHolder: () => backendService.toolExecutor?.browserUse || null });
}

module.exports = { registerToolsSettingsIpc };
