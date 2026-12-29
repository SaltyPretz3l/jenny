const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Must run in preload: Electron 32+ removed File.path, and
// webUtils.getPathForFile only accepts the File object on this side of
// the context bridge. Drag-drop attachment paths depend on it.
function getPathForFile(file) {
  try {
    return webUtils.getPathForFile(file) || '';
  } catch (_error) {
    return '';
  }
}

// This file also runs in every frame of the window (nodeIntegrationInSubFrames), because no content policy
// stops WebRTC and a frame that a made page nests in itself has its own constructors. A frame loses them before
// its first script and gets nothing else: no bridge, no message to the main process.
// Electron runs no preload in an empty document, which is where a frame's `javascript:` address runs. A made page's
// header therefore asks for trusted types (services/artifact-frame-protocol.js): such an address needs a policy its
// empty document does not have. The default policy here lets everything else the page does through unchanged.
function guardFrame() {
  contextBridge.executeInMainWorld({
    func: () => {
      for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
        Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false });
      }
      const same = (value) => value;
      globalThis.trustedTypes.createPolicy('default', { createHTML: same, createScript: same, createScriptURL: same });
    },
  });
}

function exposeShell() {
  const { createJennyShellBridge, getBridgeChannel } = require('./services/ipc-contract');
  const { exposeBootLocale } = require('./services/boot-locale-bridge');
  const PREPARE_DROPPED_PATHS_CHANNEL = getBridgeChannel('attachments.prepareDroppedPaths', 'invoke');

  contextBridge.exposeInMainWorld('jennyShell', createJennyShellBridge({
    ipcRenderer,
    localImplementations: {
      getPathForFile,
      // Only a File the user dropped (or picked) has a path; one the page built
      // itself resolves to '' and is skipped, so the page cannot name a path here.
      prepareDroppedFiles(files, scope) {
        const paths = Array.from(files || [], (file) => getPathForFile(file)).filter(Boolean);
        return ipcRenderer.invoke(PREPARE_DROPPED_PATHS_CHANNEL, paths, scope);
      },
    },
  }));

  // The active catalog, before the page's first script runs (services/boot-locale-bridge.js).
  exposeBootLocale({ contextBridge, ipcRenderer, search: globalThis.location?.search });
}

if (globalThis.top !== globalThis.self) guardFrame();
else exposeShell();
