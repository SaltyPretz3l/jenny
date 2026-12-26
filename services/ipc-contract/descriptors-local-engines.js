/**
 * Local engine control: Ollama daemon / tray remediation, the managed
 * llama-server and offline mode.
 *
 * Composed into JENNY_SHELL_BRIDGE_DESCRIPTORS by services/ipc-contract.js;
 * the key order here is the bridge's key order.
 */

const { invokeMethod, subscribeMethod } = require('./bridge-methods');

module.exports = Object.freeze({
  // ollamaTray.* namespace: owner-triggered remediation for the Ollama
  // tray-app conflict (detection lives in ollama-tray-conflict.js). Explicit-
  // click actions only — never automatic.
  'ollamaDaemon.stopUserProcess': invokeMethod('ollama-daemon:stop-user-process'),
  'ollamaTray.status': invokeMethod('ollama-tray:status'),
  'ollamaTray.quitTrayApp': invokeMethod('ollama-tray:quit'),
  'ollamaTray.disableStartupShortcut': invokeMethod('ollama-tray:disable-startup'),
  'ollamaTray.restartEngine': invokeMethod('ollama-tray:restart-engine'),
  // llamaServer.* namespace: explicit control and local GGUF discovery for the
  // single managed llama-server process. The manager remains main-process-owned.
  'llamaServer.getStatus': invokeMethod('llama-server:status'),
  'llamaServer.start': invokeMethod('llama-server:start'),
  'llamaServer.stop': invokeMethod('llama-server:stop'),
  'llamaServer.restart': invokeMethod('llama-server:restart'),
  'llamaServer.listLocalGgufs': invokeMethod('llama-server:list-local-ggufs'),
  'llamaServer.chooseGguf': invokeMethod('llama-server:choose-gguf'),
  'llamaServer.chooseLibraryFolder': invokeMethod('llama-server:choose-library-folder'),
  'llamaServer.chooseRuntime': invokeMethod('llama-server:choose-runtime'),
  'llamaServer.planGgufImport': invokeMethod('llama-server:plan-gguf-import'),
  'llamaServer.importGguf': invokeMethod('llama-server:import-gguf'),
  'llamaServer.ggufImportStatus': invokeMethod('llama-server:gguf-import-status'),
  'llamaServer.cancelGgufImport': invokeMethod('llama-server:cancel-gguf-import'),
  // Row 205 C8: a scanned GGUF with no saved entry, added by its scan tag (no dialog).
  'llamaServer.addScannedGguf': invokeMethod('llama-server:add-scanned-gguf'),
  // Row 205 C3/C4: a public Hugging Face repo's GGUF versions and one download at a
  // time into Jenny's models folder (services/main/hf-gguf-ipc-handlers.js).
  'llamaServer.listHfGgufRepo': invokeMethod('llama-server:list-hf-gguf-repo'),
  'llamaServer.startHfGgufDownload': invokeMethod('llama-server:start-hf-gguf-download'),
  'llamaServer.hfGgufDownloadStatus': invokeMethod('llama-server:hf-gguf-download-status'),
  'llamaServer.cancelHfGgufDownload': invokeMethod('llama-server:cancel-hf-gguf-download'),
  'llamaServer.onHfGgufDownloadProgress': subscribeMethod('llama-server:hf-gguf-download-progress'),
  'llamaServer.getDownloadDestination': invokeMethod('llama-server:get-download-destination'),
  'llamaServer.setDownloadDestination': invokeMethod('llama-server:set-download-destination'),
  'llamaServer.chooseDownloadDestination': invokeMethod('llama-server:choose-download-destination'),
  'llamaServer.scanExternalModelLocations': invokeMethod('llama-server:scan-external-model-locations'),
  // Row 140: a model's MTP drafter and vision projector, downloaded beside it
  // only on request (services/gguf-companion-download.js owns every path). Step 5:
  // a model the catalog does not list is looked up in a Hugging Face repo the user names.
  'llamaServer.companionStatus': invokeMethod('llama-server:companion-status'),
  'llamaServer.installCompanion': invokeMethod('llama-server:install-companion'),
  'llamaServer.lookupCompanion': invokeMethod('llama-server:lookup-companion'),
  'llamaServer.cancelCompanion': invokeMethod('llama-server:cancel-companion'),
  // Row 142: runtime folders and the build a model can run on
  // (services/main/llama-server-runtime-ipc-handlers.js).
  'llamaServer.chooseRuntimeFolder': invokeMethod('llama-server:choose-runtime-folder'),
  'llamaServer.runtimeOptions': invokeMethod('llama-server:runtime-options'),
  'llamaServer.useRuntimeBuild': invokeMethod('llama-server:use-runtime-build'),
  // Row 262 E: arm the next load of a model whose build could not read its projector to run text only, once.
  'llamaServer.loadTextOnce': invokeMethod('llama-server:load-text-once'),
  // Row 142 S3: Get a build (services/llama-server-runtime-download.js) and the
  // per-folder build counts for the runtime folders list.
  'llamaServer.runtimeDownloadStart': invokeMethod('llama-server:runtime-download-start'),
  'llamaServer.runtimeDownloadStatus': invokeMethod('llama-server:runtime-download-status'),
  'llamaServer.runtimeDownloadCancel': invokeMethod('llama-server:runtime-download-cancel'),
  'llamaServer.runtimeFolderSummary': invokeMethod('llama-server:runtime-folder-summary'),
  // Row 205 S5b: check a model's typed launch options, and confirm them in a main dialog
  // (services/main/llama-server-extra-args-gate.js).
  'llamaServer.extraArgs': invokeMethod('llama-server:extra-args'),
  'offline.getState': invokeMethod('offline:get-state'),
  'offline.getDiagnostics': invokeMethod('offline:get-diagnostics'),
  'offline.updateSettings': invokeMethod('offline:update-settings'),
});
