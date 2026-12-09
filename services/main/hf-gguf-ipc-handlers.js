'use strict';

// Row 205 C3/C4: llamaServer.listHfGgufRepo / startHfGgufDownload /
// hfGgufDownloadStatus / cancelHfGgufDownload. Polled, like the companion
// downloads (gguf-companion-ipc-handlers.js). The renderer names a repo and a
// version id only; services/hf-gguf-repo.js and services/hf-gguf-download.js own
// every URL, name, size, hash and path. Results carry reason codes only.

const path = require('path');

const { registerIpcInvokeHandlers } = require('../ipc-contract');
const { parseHfAddress } = require('../hf-gguf-repo');

const REASON = /^[a-z][a-z0-9_]{0,79}$/;
// The cap normalizeManagedLlamaServer (shell-config-engines.js) and the renderer's Add GGUF flow apply.
const MAX_SAVED_MODELS = 64;

const text = (value, max) => (typeof value === 'string' && value.length <= max ? value : '');

// Only the fields a method reads, typed and bounded; anything else in the payload is dropped.
function cleanStart(payload) {
  const source = payload && typeof payload === 'object' ? payload : {};
  return { repo: text(source.repo, 300), versionId: text(source.versionId, 96) };
}

function registerHfGgufIpcHandlers(ipcMainLike, { lister, service, authorization, log } = {}) {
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
function createSaveModel({ shellConfigService, userDataPath, repoRoot, log }) {
  const managed = () => shellConfigService?.getLocalEngines?.()?.openaiCompatible?.managed || {};
  const { managedModelKey } = require('../shell-config-engines');
  return async ({ modelPath, tag }) => {
    const { createGgufImportService } = require('../llama-server-gguf-import');
    const importService = createGgufImportService({
      userDataPath, repoRoot, getLibraryRoots: () => managed().libraryRoots || [],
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
  userDataPath, repoRoot, shellConfigService, getHardwareProfile, getOllamaTags, authorization, log, registerShutdownTask,
} = {}) {
  if (!userDataPath || !shellConfigService) return null;
  const { createHfGgufRepoLister } = require('../hf-gguf-repo');
  const { createHfGgufDownloadService } = require('../hf-gguf-download');
  const { managedModelKey } = require('../shell-config-engines');
  const isLocalOnly = () => shellConfigService?.getState?.()?.offlineIntelligence?.mode === 'local_only';
  const lister = createHfGgufRepoLister({
    isLocalOnly,
    getHardware: typeof getHardwareProfile === 'function' ? getHardwareProfile : async () => null,
    logger: log,
  });
  const service = createHfGgufDownloadService({
    lister,
    isLocalOnly,
    getModelsRoot: () => path.join(userDataPath, 'models'),
    isSavedName: (tag) => Object.prototype.hasOwnProperty.call(
      shellConfigService?.getLocalEngines?.()?.openaiCompatible?.managed?.perModel || {}, managedModelKey(tag)),
    isOllamaName: createOllamaNameCheck({ getOllamaTags }),
    isLibraryFull: () => Object.keys(
      shellConfigService?.getLocalEngines?.()?.openaiCompatible?.managed?.perModel || {}).length >= MAX_SAVED_MODELS,
    saveModel: createSaveModel({ shellConfigService, userDataPath, repoRoot, log }),
    logger: log,
  });
  registerHfGgufIpcHandlers(ipcMainLike, { lister, service, authorization, log });
  if (typeof registerShutdownTask === 'function') registerShutdownTask(() => service.dispose());
  return { lister, service };
}

module.exports = { registerHfGgufIpcHandlers, registerHfGguf, createSaveModel, createOllamaNameCheck };
