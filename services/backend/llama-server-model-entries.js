'use strict';

// Offline catalog rows for managed llama-server GGUF models, plus a bounded
// capability cache and known-family fallback so the composer lists downloaded
// GGUFs (e.g. Qwen4) and offers their reasoning effort controls BEFORE the
// model is loaded. A running server still lists its own row first and wins
// the merge (refreshing the cache from live /props).

const fs = require('fs');
const path = require('path');

const {
  chatModelRefusal,
  findModelFolders,
  pairProjector,
  pairProjectorBelow,
  resolveGgufPath,
  resolveProjectorPath,
  splitGgufFiles,
  splitModelBytes,
} = require('../llama-server-gguf-files');
const { isLocalAbsolutePath, isManagedModelPath, managedModelKey } = require('../shell-config-engines');

const ENGINE_TYPE = 'openai-compatible';
const CACHE_FILENAME = 'model-capabilities-cache.json';
const CACHE_MAX_ENTRIES = 128;
const MAX_OFFLINE_MODELS = 64;
const OLLAMA_BLOB_BASENAME = /^sha256-[0-9a-f]{64}$/i;
const SHARD_PART = /^(.+)-\d{5}-of-(\d{5})\.gguf$/i;
const FIRST_SHARD = /-00001-of-\d{5}\.gguf$/i;
const ENGINE_ANCHORED_TAG = /^(?:mock|replay|gpt-5(?:[.:-]|$)|gpt-6-astra$|codex-cli\/|api-provider\/|team\/)/i;
const VALID_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const FAMILY_SEPARATORS = '-_. ';

const QWEN4_PREFIXES = ['qwen4', 'qwen-4'];
const QWEN38_PREFIXES = ['qwen3.8', 'qwen38', 'qwen-3.8'];
const BONSAI2_PREFIXES = ['ternary-bonsai-2-27b', 'bonsai-2-27b', 'ternary-bonsai2-27b', 'bonsai2-27b'];
const INKLING2_PREFIXES = ['inkling-2-mini', 'inkling2-mini'];
const ORNITH15_PREFIXES = ['ornith-1.5', 'ornith-1-5', 'ornith15'];
const SIMPLE_THINKING_PREFIXES = ['qwen3.5', 'qwen3.6', 'qwen36'];

function canonicalToken(modelId) {
  return String(modelId || '').trim().toLowerCase().split('/').pop() || '';
}

function canonicalHyphen(modelId) {
  const base = canonicalToken(modelId).split(':', 1)[0];
  return base.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function namesFamily(token, prefixes) {
  for (const prefix of prefixes) {
    for (let at = token.indexOf(prefix); at >= 0; at = token.indexOf(prefix, at + 1)) {
      if (at === 0 || FAMILY_SEPARATORS.includes(token[at - 1])) return true;
    }
  }
  return false;
}

function startsWithAny(modelId, prefixes) {
  const token = canonicalToken(modelId);
  const hyphen = canonicalHyphen(modelId);
  return prefixes.some((prefix) => token.startsWith(prefix) || hyphen.startsWith(prefix));
}

function sanitizeCachedCapabilities(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const key of ['vision', 'audio', 'video', 'thinking', 'reasoning_effort', 'reasoning_always_on']) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key];
  }
  if (Array.isArray(raw.reasoning_efforts)) {
    const efforts = [];
    for (const item of raw.reasoning_efforts) {
      const token = String(item || '').trim().toLowerCase();
      if (VALID_EFFORTS.has(token) && !efforts.includes(token)) efforts.push(token);
    }
    if (efforts.length > 0) out.reasoning_efforts = efforts;
  }
  const def = String(raw.default_reasoning_effort || '').trim().toLowerCase();
  if (def === 'default' || VALID_EFFORTS.has(def)) out.default_reasoning_effort = def;
  return Object.keys(out).length > 0 ? out : null;
}

function familyThinkingCapabilities(modelId) {
  const token = canonicalToken(modelId);
  if (!token) return null;
  if (startsWithAny(modelId, BONSAI2_PREFIXES)) {
    return {
      thinking: true,
      reasoning_effort: true,
      reasoning_efforts: ['none', 'medium', 'xhigh'],
      default_reasoning_effort: 'medium',
    };
  }
  if (namesFamily(token, QWEN4_PREFIXES)) {
    return {
      thinking: true,
      reasoning_effort: true,
      reasoning_efforts: ['none', 'low', 'high', 'xhigh'],
      default_reasoning_effort: 'default',
    };
  }
  if (namesFamily(token, QWEN38_PREFIXES)) {
    return {
      thinking: true,
      reasoning_effort: true,
      reasoning_efforts: ['none', 'low', 'medium', 'xhigh'],
      default_reasoning_effort: 'medium',
    };
  }
  if (startsWithAny(modelId, INKLING2_PREFIXES)) {
    return {
      thinking: true,
      reasoning_effort: true,
      reasoning_efforts: ['none', 'low', 'medium', 'high', 'xhigh'],
      default_reasoning_effort: 'medium',
    };
  }
  if (startsWithAny(modelId, ORNITH15_PREFIXES)) {
    return {
      thinking: true,
      reasoning_effort: true,
      reasoning_efforts: ['none', 'low', 'medium', 'high'],
      default_reasoning_effort: 'default',
    };
  }
  if (token.includes('thinking') || SIMPLE_THINKING_PREFIXES.some((prefix) => token.startsWith(prefix))) {
    return {
      thinking: true,
      reasoning_effort: true,
      reasoning_efforts: ['none'],
      default_reasoning_effort: 'default',
    };
  }
  return null;
}

// Offline thinking capabilities for a local managed model: cached live /props
// observations win when present, otherwise known-family defaults apply.
function offlineLocalThinkingCapabilities(modelId, cachedCapabilities = null) {
  const cached = sanitizeCachedCapabilities(cachedCapabilities);
  if (cached && Array.isArray(cached.reasoning_efforts) && cached.reasoning_efforts.length > 0) {
    return {
      thinking: cached.thinking !== false,
      reasoning_effort: cached.reasoning_effort !== false,
      reasoning_efforts: [...cached.reasoning_efforts],
      default_reasoning_effort: cached.default_reasoning_effort || 'default',
      ...(cached.reasoning_always_on === true ? { reasoning_always_on: true } : {}),
    };
  }
  return familyThinkingCapabilities(modelId);
}

function cachePathFor(service) {
  const userDataPath = String(service?.options?.userDataPath || '').trim();
  return userDataPath ? path.join(userDataPath, CACHE_FILENAME) : '';
}

function loadCapabilityCache(service, fsImpl = fs) {
  if (service?._observedModelCapabilities instanceof Map) {
    return service._observedModelCapabilities;
  }
  const map = new Map();
  const filePath = cachePathFor(service);
  if (filePath) {
    try {
      const raw = JSON.parse(fsImpl.readFileSync(filePath, 'utf8'));
      const entries = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.entries : null;
      if (entries && typeof entries === 'object' && !Array.isArray(entries)) {
        for (const [key, value] of Object.entries(entries)) {
          const clean = sanitizeCachedCapabilities(value);
          if (key && clean) {
            map.set(key, clean);
            if (map.size >= CACHE_MAX_ENTRIES) break;
          }
        }
      }
    } catch (_error) {
      /* missing or unreadable cache starts empty */
    }
  }
  if (service && typeof service === 'object') {
    service._observedModelCapabilities = map;
  }
  return map;
}

function persistCapabilityCache(service, map, fsImpl = fs) {
  const filePath = cachePathFor(service);
  if (!filePath) return;
  try {
    const dir = path.dirname(filePath);
    fsImpl.mkdirSync(dir, { recursive: true });
    const entries = Object.fromEntries(map.entries());
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    fsImpl.writeFileSync(tmpPath, JSON.stringify({ version: 1, entries }), 'utf8');
    fsImpl.renameSync(tmpPath, filePath);
  } catch (_error) {
    /* capability cache persistence is best effort */
  }
}

function readObservedCapabilities(service, modelId, { fsImpl = fs } = {}) {
  const key = managedModelKey(modelId);
  if (!key) return null;
  const map = loadCapabilityCache(service, fsImpl);
  return map.get(key) || null;
}

function rememberObservedCapabilities(service, entries, { fsImpl = fs } = {}) {
  if (!service || !Array.isArray(entries) || entries.length === 0) return;
  const map = loadCapabilityCache(service, fsImpl);
  let changed = false;
  for (const entry of entries) {
    const id = String(entry?.id || '').trim();
    const key = managedModelKey(id);
    if (!key) continue;
    const clean = sanitizeCachedCapabilities(entry?.capabilities);
    if (!clean) continue;
    const prev = map.get(key);
    if (prev && JSON.stringify(prev) === JSON.stringify(clean)) continue;
    map.delete(key);
    map.set(key, clean);
    while (map.size > CACHE_MAX_ENTRIES) {
      map.delete(map.keys().next().value);
    }
    changed = true;
  }
  if (changed) persistCapabilityCache(service, map, fsImpl);
}

function llamaServerCatalogKey(service) {
  if (!service?.options?.getLlamaServerManager?.()) return '';
  const managed = service.configService?.getLocalEngines?.()?.openaiCompatible?.managed || null;
  const perModel = managed?.perModel && typeof managed.perModel === 'object' ? managed.perModel : {};
  const saved = Object.keys(perModel).sort().map((key) => {
    const entry = perModel[key];
    return `${key}:${entry?.engine || ''}:${entry?.tag || ''}:${entry?.modelPath || ''}`;
  }).join(',');
  const roots = Array.isArray(managed?.libraryRoots) ? managed.libraryRoots.join(',') : '';
  const downloadDir = String(service.configService?.getState?.()?.storage?.modelsDownloadDir || '').trim();
  return `ls:${managed?.enabled === true ? 1 : 0}|${saved}|${roots}|${downloadDir}`;
}

function modelsStorageRoot(service) {
  return String(service?.options?.storageRoot || service?.options?.userDataPath || '').trim();
}

function isReadableFile(filePath, fsImpl = fs) {
  if (!filePath) return false;
  try {
    return fsImpl.statSync(filePath).isFile();
  } catch (_error) {
    return false;
  }
}

function samePath(left, right, platform = process.platform) {
  if (!left || !right) return false;
  const a = path.resolve(left);
  const b = path.resolve(right);
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function readDirSafe(dir, fsImpl = fs) {
  try {
    return fsImpl.readdirSync(dir, { withFileTypes: true });
  } catch (_error) {
    return [];
  }
}

function stemTag(fileName) {
  return String(fileName || '').replace(/(-00001-of-\d{5})?\.gguf$/i, '');
}

function scanModelRoots(service, { fsImpl = fs, platform = process.platform } = {}) {
  const storageRoot = modelsStorageRoot(service);
  const downloadDir = String(service?.configService?.getState?.()?.storage?.modelsDownloadDir || '').trim();
  const repoRoot = String(service?.options?.repoRoot || '').trim();
  const managed = service?.configService?.getLocalEngines?.()?.openaiCompatible?.managed || null;
  const builtInRoots = [
    downloadDir && isLocalAbsolutePath(downloadDir, { platform }) ? downloadDir : '',
    storageRoot && path.join(storageRoot, 'models'),
    repoRoot && path.join(repoRoot, '.jenny', 'models'),
  ].filter(Boolean);
  const scannedRoots = new Set();
  const rootSpecs = [];
  for (const root of builtInRoots) {
    const resolved = path.resolve(root).toLowerCase();
    if (scannedRoots.has(resolved)) continue;
    scannedRoots.add(resolved);
    rootSpecs.push({ root, perFile: false });
  }
  const libraryRoots = Array.isArray(managed?.libraryRoots) ? managed.libraryRoots : [];
  for (const rawRoot of libraryRoots) {
    const root = String(rawRoot || '').trim();
    if (!isLocalAbsolutePath(root, { platform })) continue;
    const resolved = path.resolve(root).toLowerCase();
    if (scannedRoots.has(resolved)) continue;
    scannedRoots.add(resolved);
    rootSpecs.push({ root, perFile: true });
  }

  const found = [];
  for (const { root, perFile } of rootSpecs) {
    const dirEntries = readDirSafe(root, fsImpl)
      .filter((entry) => entry.isDirectory() && !String(entry.name || '').startsWith('.'))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const folderEntry of dirEntries) {
      const folder = String(folderEntry.name);
      const dir = path.join(root, folder);
      const topFiles = splitGgufFiles(
        readDirSafe(dir, fsImpl).filter((entry) => entry.isFile()).map((entry) => entry.name)
      );
      const topChat = topFiles.main.filter((name) => !chatModelRefusal(path.join(dir, name)));
      if (topFiles.main.length > 0 && topChat.length === 0) continue;

      let candidates = [];
      if (topFiles.main.length === 0) {
        const subFound = [];
        for (const sub of findModelFolders(dir, { fsImpl, all: true })) {
          const subChat = sub.files.main.filter((name) => !chatModelRefusal(path.join(sub.dir, name)));
          const firsts = perFile
            ? subChat.filter((name) => !SHARD_PART.test(name) || FIRST_SHARD.test(name))
            : subChat.slice(0, 1);
          for (const main of firsts.length > 0 ? firsts : subChat.slice(0, 1)) {
            subFound.push({ dir: sub.dir, files: sub.files, main, parent: { dir, files: topFiles } });
          }
          if (!perFile && subFound.length > 0) break;
        }
        if (subFound.length === 1) {
          candidates = [{ ...subFound[0], tag: folder }];
        } else if (subFound.length > 1) {
          const stems = subFound.map((item) => stemTag(item.main));
          candidates = subFound.map((item, idx) => ({
            ...item,
            tag: stems.indexOf(stems[idx]) === stems.lastIndexOf(stems[idx])
              ? stems[idx]
              : `${stems[idx]}-${path.basename(item.dir)}`,
          }));
        }
      } else {
        const firsts = perFile
          ? topChat.filter((name) => !SHARD_PART.test(name) || FIRST_SHARD.test(name))
          : [];
        if (firsts.length <= 1) {
          candidates = [{ dir, files: topFiles, main: topChat[0], parent: null, tag: folder }];
        } else {
          candidates = firsts.map((main) => ({ dir, files: topFiles, main, parent: null, tag: stemTag(main) }));
        }
      }

      for (const item of candidates) {
        if (!item.main || ENGINE_ANCHORED_TAG.test(item.tag)) continue;
        const modelPath = path.join(item.dir, item.main);
        const { sizeBytes } = splitModelBytes(item.dir, item.main, item.files.main, { fsImpl });
        const hasProjector = Boolean(
          item.parent
            ? pairProjectorBelow(item.dir, item.main, item.files, item.parent)
            : pairProjector(item.dir, item.main, item.files)
        );
        found.push({ tag: item.tag, modelPath, sizeBytes, hasProjector });
        if (found.length >= MAX_OFFLINE_MODELS) return found;
      }
    }
  }
  return found;
}

function buildOfflineCapabilities(service, modelId, { hasProjector = false, fsImpl = fs } = {}) {
  const cached = readObservedCapabilities(service, modelId, { fsImpl });
  const thinking = offlineLocalThinkingCapabilities(modelId, cached);
  const capabilities = {};
  if (typeof cached?.vision === 'boolean') capabilities.vision = cached.vision;
  else if (hasProjector) capabilities.vision = true;
  if (typeof cached?.audio === 'boolean') capabilities.audio = cached.audio;
  if (typeof cached?.video === 'boolean') capabilities.video = cached.video;
  if (thinking) Object.assign(capabilities, thinking);
  return Object.keys(capabilities).length > 0 ? capabilities : null;
}

/** Whether a model the managed llama-server runs from `modelPath` takes pictures: what it last reported, else a projector beside it. */
function llamaServerModelHasVision(service, modelId, modelPath, { fsImpl = fs } = {}) {
  return buildOfflineCapabilities(service, modelId, {
    hasProjector: Boolean(resolveProjectorPath({ modelPath, fsImpl })), fsImpl,
  })?.vision === true;
}

function resolveScannedLlamaServerModel(service, modelId, { fsImpl = fs, platform = process.platform } = {}) {
  const token = managedModelKey(modelId);
  if (!token || ENGINE_ANCHORED_TAG.test(String(modelId || '').trim())) return null;
  if (!service?.options?.getLlamaServerManager?.()) return null;
  const managed = service.configService?.getLocalEngines?.()?.openaiCompatible?.managed || null;
  const existingPerModel = managed?.perModel?.[token];
  // Never hijack a model the user explicitly assigned to Ollama.
  if (existingPerModel && existingPerModel.engine !== 'llama-server') return null;
  const scanned = scanModelRoots(service, { fsImpl, platform });
  return scanned.find((entry) => managedModelKey(entry.tag) === token) || null;
}

function llamaServerModelEntries(service, { existingEntries = [], fsImpl = fs, platform = process.platform } = {}) {
  try {
    if (!service?.options?.getLlamaServerManager?.()) return [];
    const managed = service.configService?.getLocalEngines?.()?.openaiCompatible?.managed || null;
    const storageRoot = modelsStorageRoot(service);
    const repoRoot = String(service?.options?.repoRoot || '').trim();
    const normalizedExisting = Array.isArray(existingEntries) ? existingEntries : [];
    const existingKeys = new Set(
      normalizedExisting
        .map((entry) => managedModelKey(typeof entry === 'string' ? entry : entry?.id))
        .filter(Boolean)
    );
    const liveOpenAiKeys = new Set(
      normalizedExisting
        .filter((entry) => String(entry?.engine_type || entry?.engineType || '').trim().toLowerCase() === ENGINE_TYPE)
        .map((entry) => managedModelKey(entry?.id))
        .filter(Boolean)
    );
    const rows = [];
    const seenKeys = new Set();
    const seenPaths = [];
    const perModel = managed?.perModel && typeof managed.perModel === 'object' ? managed.perModel : {};

    if (managed?.enabled === true) {
      for (const storedKey of Object.keys(perModel).sort()) {
        if (rows.length >= MAX_OFFLINE_MODELS) break;
        const entry = perModel[storedKey];
        if (!entry || entry.engine !== 'llama-server') continue;
        const tag = String(entry.tag || storedKey || '').trim();
        if (!tag || ENGINE_ANCHORED_TAG.test(tag)) continue;
        const key = managedModelKey(tag);
        if (!key || seenKeys.has(key) || liveOpenAiKeys.has(key)) continue;

        let modelPath = typeof entry.modelPath === 'string' ? entry.modelPath.trim() : '';
        let hasProjector = false;
        if (modelPath && isManagedModelPath(modelPath, { platform })) {
          if (!isReadableFile(modelPath, fsImpl)) continue;
          // An Ollama blob entry already listed by Ollama does not need a duplicate row.
          if (OLLAMA_BLOB_BASENAME.test(path.basename(modelPath)) && existingKeys.has(key)) continue;
          hasProjector = Boolean(resolveProjectorPath({ modelPath, fsImpl }));
        } else {
          const resolved = resolveGgufPath({ modelTag: tag, userDataPath: storageRoot, repoRoot, fsImpl });
          if (!resolved.path) continue;
          modelPath = resolved.path;
          hasProjector = Boolean(resolved.projectorPath);
        }

        const dir = path.dirname(modelPath);
        const dirFiles = splitGgufFiles(readDirSafe(dir, fsImpl).filter((e) => e.isFile()).map((e) => e.name));
        const { sizeBytes } = splitModelBytes(dir, path.basename(modelPath), dirFiles.main, { fsImpl });
        const capabilities = buildOfflineCapabilities(service, tag, { hasProjector, fsImpl });
        rows.push({
          id: tag,
          engine_type: ENGINE_TYPE,
          available: true,
          managed: 'llama-server',
          ...(sizeBytes > 0 ? { size: sizeBytes } : {}),
          ...(capabilities ? { capabilities } : {}),
        });
        seenKeys.add(key);
        seenPaths.push(modelPath);
      }
    }

    const scanned = scanModelRoots(service, { fsImpl, platform });
    for (const item of scanned) {
      if (rows.length >= MAX_OFFLINE_MODELS) break;
      const key = managedModelKey(item.tag);
      if (!key || seenKeys.has(key) || existingKeys.has(key)) continue;
      if (seenPaths.some((existingPath) => samePath(existingPath, item.modelPath, platform))) continue;
      // Skip a file whose perModel entry explicitly pins it to Ollama.
      const savedEntry = perModel[key];
      if (savedEntry && savedEntry.engine !== 'llama-server') continue;
      const capabilities = buildOfflineCapabilities(service, item.tag, {
        hasProjector: item.hasProjector,
        fsImpl,
      });
      rows.push({
        id: item.tag,
        engine_type: ENGINE_TYPE,
        available: true,
        managed: 'llama-server',
        ...(item.sizeBytes > 0 ? { size: item.sizeBytes } : {}),
        ...(capabilities ? { capabilities } : {}),
      });
      seenKeys.add(key);
      seenPaths.push(item.modelPath);
    }

    return rows;
  } catch (_error) {
    // A catalog read never fails because an optional local scan failed.
    return [];
  }
}

module.exports = {
  llamaServerCatalogKey,
  llamaServerModelEntries,
  llamaServerModelHasVision,
  offlineLocalThinkingCapabilities,
  readObservedCapabilities,
  rememberObservedCapabilities,
  resolveScannedLlamaServerModel,
};
