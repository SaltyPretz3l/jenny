'use strict';

// Row 205 C3/C4: llamaServer.listHfGgufRepo / startHfGgufDownload /
// hfGgufDownloadStatus / cancelHfGgufDownload. Polled, like the companion
// downloads (gguf-companion-ipc-handlers.js). The renderer names a repo and a
// version id only; services/hf-gguf-repo.js and services/hf-gguf-download.js own
// every URL, name, size, hash and path. Results carry reason codes only.

const fs = require('fs');
const path = require('path');

const { registerIpcInvokeHandlers } = require('../ipc-contract');
const { parseHfAddress } = require('../hf-gguf-repo');
const { freeBytes } = require('../hf-resumable-download');
const { defaultFreshModelsDownloadDir } = require('../shell-config-storage');
const { t } = require('../i18n-main');
const { resolveModelsDirectory, suggestAlternateLocalDrive } = require('./storage-roots');
const { normalizePathKey, scanExternalModelLocations } = require('./external-model-scan');
const { localOnlyReader } = require('../ollama-local-only-gate');

const REASON = /^[a-z][a-z0-9_]{0,79}$/;
// The cap normalizeManagedLlamaServer (shell-config-engines.js) and the renderer's Add GGUF flow apply.
const MAX_SAVED_MODELS = 64;

const text = (value, max) => (typeof value === 'string' && value.length <= max ? value : '');

// Only the fields a method reads, typed and bounded; anything else in the payload is dropped.
function cleanStart(payload) {
  const source = payload && typeof payload === 'object' ? payload : {};
  return { repo: text(source.repo, 300), versionId: text(source.versionId, 96) };
}

function registerHfGgufIpcHandlers(ipcMainLike, {
  lister,
  service,
  getDownloadDestination = null,
  setDownloadDestination = null,
  chooseDownloadDestination = null,
  scanExternalModels = null,
  authorization,
  log,
} = {}) {
  const guarded = async (action, ready, call) => {
    if (!ready) return { ok: false, reason: 'unavailable' };
    try {
      const result = await call();
      return result && typeof result === 'object' ? result : { ok: false, reason: 'invalid_result' };
    } catch (error) {
      const reason = REASON.test(String(error?.reason || '')) ? error.reason : 'hf_gguf_failed';
      try {
        if (typeof log === 'function') log('WARN', 'hf_gguf.ipc_failed', { action, reason });
        else log?.warn?.('hf_gguf.ipc_failed', { action, reason });
      } catch (_error) { /* never throws */ }
      return { ok: false, reason };
    }
  };
  return registerIpcInvokeHandlers(ipcMainLike, {
    'llamaServer.listHfGgufRepo': (_event, payload) => guarded('list', Boolean(lister), () => {
      const parsed = parseHfAddress(text(payload?.repo, 300));
      return parsed ? lister.list(parsed.repo) : { ok: false, reason: 'invalid_repo' };
    }),
    'llamaServer.startHfGgufDownload': (_event, payload) => guarded('start', Boolean(service), () => service.start(cleanStart(payload))),
    'llamaServer.hfGgufDownloadStatus': () => guarded('status', Boolean(service), () => service.status()),
    'llamaServer.cancelHfGgufDownload': () => guarded('cancel', Boolean(service), () => service.cancel()),
    'llamaServer.getDownloadDestination': (_event, payload) => guarded('get_dest', typeof getDownloadDestination === 'function', () => getDownloadDestination(payload || {})),
    'llamaServer.setDownloadDestination': (_event, payload) => guarded('set_dest', typeof setDownloadDestination === 'function', () => setDownloadDestination(payload || {})),
    'llamaServer.chooseDownloadDestination': () => guarded('choose_dest', typeof chooseDownloadDestination === 'function', () => chooseDownloadDestination()),
    'llamaServer.scanExternalModelLocations': () => guarded('scan_external', typeof scanExternalModels === 'function', () => scanExternalModels()),
  }, authorization || {});
}

// Duplicates renderer/shell/model-library/model-library-sources.js sharesModelName and
// renderer-model-library-format-utils.js canonicalOllamaTag (the renderer cannot be required
// here): two tags name one model when they share a perModel key ("qwen3:8b" and "qwen3-8b")
// or an Ollama card ("mistral" and "mistral:latest"). Keep the two in step.
function canonicalOllamaTag(value) {
  const tag = String(value || '').trim().toLowerCase();
  if (!tag) return '';
  return tag.slice(tag.lastIndexOf('/') + 1).includes(':') ? tag : `${tag}:latest`;
}

function sharesModelName(left, right) {
  const { managedModelKey } = require('../shell-config-engines');
  const a = String(left ?? '').trim();
  const b = String(right ?? '').trim();
  if (!a || !b) return false;
  const key = managedModelKey(a);
  return Boolean(key && key === managedModelKey(b)) || canonicalOllamaTag(a) === canonicalOllamaTag(b);
}

// isOllamaName(tag) for the download service: does a model Ollama serves answer to this tag?
// `getOllamaTags` is the main process's own list of installed Ollama tags (no new request kind);
// a missing source or a failure means "not taken"; the download service bounds the wait.
function createOllamaNameCheck({ getOllamaTags } = {}) {
  return async (tag) => {
    try {
      const tags = await getOllamaTags?.();
      return Array.isArray(tags) && tags.some((name) => typeof name === 'string' && sharesModelName(name, tag));
    } catch (_error) {
      return false;
    }
  };
}

// A finished download saved as the per-model entry "Add GGUF file" writes
// ({ engine: 'llama-server', tag, modelPath, mtp: off }), after the import
// service confirms the file is a main model already inside a scanned models
// folder (so nothing is moved or copied).
function createSaveModel({ shellConfigService, userDataPath, getModelsRoot = null, repoRoot, log }) {
  const managed = () => shellConfigService?.getLocalEngines?.()?.openaiCompatible?.managed || {};
  const { managedModelKey } = require('../shell-config-engines');
  return async ({ modelPath, tag }) => {
    const { createGgufImportService } = require('../llama-server-gguf-import');
    const importService = createGgufImportService({
      userDataPath, getModelsRoot, repoRoot, getLibraryRoots: () => managed().libraryRoots || [],
    });
    importService.recordModelPick(modelPath);
    const planned = importService.plan(modelPath);
    if (!planned?.ok) return { ok: false, reason: REASON.test(String(planned?.reason || '')) ? planned.reason : 'save_failed' };
    if (!planned.inside) return { ok: false, reason: 'save_failed' };
    const key = managedModelKey(tag);
    if (!key) return { ok: false, reason: 'save_failed' };
    if (Object.prototype.hasOwnProperty.call(managed().perModel || {}, key)) return { ok: false, reason: 'exists' };
    // The saved-model list keeps 64 entries; one more would push another model out of it.
    if (Object.keys(managed().perModel || {}).length >= MAX_SAVED_MODELS) return { ok: false, reason: 'library_full' };
    const { writeManagedPatch } = require('./llama-server-runtime');
    writeManagedPatch({
      shellConfigService,
      patch: { enabled: true, perModel: { [key]: { engine: 'llama-server', tag, modelPath, mtp: { mode: 'off' } } } },
      log: typeof log === 'function' ? log : () => {},
    });
    const saved = managed().perModel?.[key];
    if (saved?.engine !== 'llama-server' || saved?.modelPath !== modelPath) return { ok: false, reason: 'save_failed' };
    return { ok: true, modelTag: tag };
  };
}

// The production wiring: Local only and the saved models from settings, the card
// from the sidecar's hardware profile, files into Jenny's models folder, and a
// running download stopped on quit (its partial files stay for the next start).
function registerHfGguf(ipcMainLike, {
  userDataPath,
  getModelsRoot = null,
  repoRoot,
  shellConfigService,
  getHardwareProfile,
  getOllamaTags,
  dialogImpl = null,
  getMainWindow = () => null,
  sendBridgeEvent = null,
  recordScannedModelPath = null,
  authorization,
  log,
  registerShutdownTask,
} = {}) {
  if (!userDataPath || !shellConfigService) return null;
  const { createHfGgufRepoLister } = require('../hf-gguf-repo');
  const { createHfGgufDownloadService } = require('../hf-gguf-download');
  const { managedModelKey } = require('../shell-config-engines');
  const isLocalOnly = localOnlyReader(() => shellConfigService);
  // A download folder the owner chose and that cannot be used now (its drive is unplugged, a link took its
  // place): '' makes the download refuse. Saving 35 GB somewhere else instead would be a surprise.
  const configuredDir = () => String(shellConfigService?.getState?.()?.storage?.modelsDownloadDir || '').trim();
  const configuredDirProblem = () => {
    const configured = configuredDir();
    return Boolean(configured) && Boolean(
      resolveModelsDirectory({ userDataPath, storageRoot: userDataPath, modelsDownloadDir: configured }).problem);
  };
  const resolveModelsDir = () => {
    if (configuredDirProblem()) return '';
    if (typeof getModelsRoot === 'function') {
      const resolved = String(getModelsRoot() || '').trim();
      if (resolved) return resolved;
    }
    const check = resolveModelsDirectory({ userDataPath, storageRoot: userDataPath, modelsDownloadDir: configuredDir() });
    return !check.problem && check.dir ? check.dir : path.join(userDataPath, 'models');
  };
  const lister = createHfGgufRepoLister({
    isLocalOnly,
    getHardware: typeof getHardwareProfile === 'function' ? getHardwareProfile : async () => null,
    logger: log,
  });
  const service = createHfGgufDownloadService({
    lister,
    isLocalOnly,
    getModelsRoot: resolveModelsDir,
    isSavedName: (tag) => Object.prototype.hasOwnProperty.call(
      shellConfigService?.getLocalEngines?.()?.openaiCompatible?.managed?.perModel || {}, managedModelKey(tag)),
    isOllamaName: createOllamaNameCheck({ getOllamaTags }),
    isLibraryFull: () => Object.keys(
      shellConfigService?.getLocalEngines?.()?.openaiCompatible?.managed?.perModel || {}).length >= MAX_SAVED_MODELS,
    saveModel: createSaveModel({ shellConfigService, userDataPath, getModelsRoot: resolveModelsDir, repoRoot, log }),
    logger: log,
    onStatusChange: typeof sendBridgeEvent === 'function'
      ? (snapshot) => sendBridgeEvent('llamaServer.onHfGgufDownloadProgress', snapshot)
      : null,
  });
  const readFreeForDir = async (dir) => {
    let probe = dir;
    while (probe && !fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    return freeBytes(fs.promises.statfs, probe || dir);
  };
  const allowedDestinations = new Set();
  // Two folders whose names differ only in case are one folder on Windows alone.
  const destinationKey = (dirPath) => normalizePathKey(dirPath, process.platform);
  const trackAllowedDestination = (dirPath) => {
    const clean = text(dirPath, 512).trim();
    if (clean) allowedDestinations.add(destinationKey(clean));
  };
  // The save step looks for the finished file in the folder the job started with.
  const downloadRunning = () => service.status().state === 'running';
  const persistDownloadDestination = async (raw) => {
    if (downloadRunning()) return { ok: false, reason: 'busy' };
    if (!raw) return { ok: false, reason: 'invalid_destination' };
    const check = resolveModelsDirectory({ userDataPath, storageRoot: userDataPath, modelsDownloadDir: raw });
    if (check.problem || !check.dir) return { ok: false, reason: 'folder_rejected', problem: check.problem || '' };
    if (typeof shellConfigService?.setModelsDownloadDir === 'function') {
      shellConfigService.setModelsDownloadDir(check.dir);
    } else if (typeof shellConfigService?.updateStorageSettings === 'function') {
      shellConfigService.updateStorageSettings({ modelsDownloadDir: check.dir });
    }
    if (configuredDir() !== check.dir) return { ok: false, reason: 'invalid_destination' }; // the settings file could not be written
    const free = await readFreeForDir(check.dir);
    return { ok: true, destination: check.dir, freeBytes: Number.isFinite(free) ? free : null };
  };
  const getDownloadDestination = async (payload = {}) => {
    const destination = resolveModelsDir() || configuredDir();
    const requiredBytes = Number(payload?.requiredBytes) > 0 ? Number(payload.requiredBytes) : 0;
    const free = await readFreeForDir(destination);
    const headroom = 64 * 1024 * 1024;
    const tight = requiredBytes > 0 && free !== null && Number.isFinite(free) && free < requiredBytes + headroom;
    const suggestedDrive = tight
      ? await suggestAlternateLocalDrive({ excludePath: destination, requiredBytes: requiredBytes + headroom })
      : null;
    const defaultDir = defaultFreshModelsDownloadDir();
    if (defaultDir) trackAllowedDestination(defaultDir);
    if (suggestedDrive?.suggestedPath) trackAllowedDestination(suggestedDrive.suggestedPath);
    return {
      ok: true,
      destination,
      freeBytes: Number.isFinite(free) ? free : null,
      requiredBytes,
      tight,
      suggestedDrive,
      isDefault: Boolean(defaultDir && destinationKey(destination) === destinationKey(defaultDir)),
    };
  };
  const setDownloadDestination = async (payload = {}) => {
    const raw = text(payload?.path, 512).trim();
    if (!raw) return { ok: false, reason: 'invalid_destination' };
    const defaultDir = defaultFreshModelsDownloadDir();
    if (defaultDir) trackAllowedDestination(defaultDir);
    if (!allowedDestinations.has(destinationKey(raw))) {
      return { ok: false, reason: 'folder_rejected', problem: 'Use the folder picker to choose a custom destination.' };
    }
    return persistDownloadDestination(raw);
  };
  const chooseDownloadDestination = async () => {
    if (downloadRunning()) return { ok: false, reason: 'busy' };
    if (!dialogImpl || typeof dialogImpl.showOpenDialog !== 'function') return { ok: false, reason: 'unavailable' };
    const current = resolveModelsDir() || configuredDir();
    const picked = await dialogImpl.showOpenDialog(getMainWindow(), {
      title: t('main.hfGguf.chooseDestinationTitle', 'Choose where Jenny saves downloaded models'),
      defaultPath: fs.existsSync(current) ? current : path.dirname(current),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (picked?.canceled || !picked?.filePaths?.[0]) return { ok: true, picked: false, destination: current };
    const saved = await persistDownloadDestination(String(picked.filePaths[0]));
    return saved.ok ? { ...saved, picked: true } : saved;
  };
  const scanExternalModels = async () => {
    const result = await scanExternalModelLocations();
    if (result?.ok === true && Array.isArray(result.candidates) && typeof recordScannedModelPath === 'function') {
      for (const candidate of result.candidates) {
        if (candidate?.path) recordScannedModelPath(candidate.path);
      }
    }
    return result;
  };
  registerHfGgufIpcHandlers(ipcMainLike, {
    lister, service, getDownloadDestination, setDownloadDestination, chooseDownloadDestination, scanExternalModels, authorization, log,
  });
  if (typeof registerShutdownTask === 'function') registerShutdownTask(() => service.dispose());
  return { lister, service };
}

module.exports = { registerHfGgufIpcHandlers, registerHfGguf, createSaveModel, createOllamaNameCheck };
