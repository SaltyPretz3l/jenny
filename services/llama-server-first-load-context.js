'use strict';

// Row 205 D3: the context a llama-server model with no saved context (and no
// engine profile) first loads with. The largest of 8K..128K that the model's
// trained window allows and that the estimator says fits the card; 32,768
// (the old built-in default) when the header, the size class or the hardware
// is unknown, or nothing fits. Worked out at launch and at scan time, never
// saved. The launch's own memory plan (llama-server's dry run) still caps it.

const fs = require('fs');
const path = require('path');

const { DEFAULT_MANAGED_SHELL_CONTEXT_LENGTH } = require('./backend/backend-config');
const { readGgufHeader } = require('./gguf-header');
const { ggufContextFacts, splitGgufFiles, splitModelBytes } = require('./llama-server-gguf-files');
const { stripLatestTag } = require('./llama-server-readiness');
const {
  FIRST_LOAD_CONTEXT_STEPS, cardBudgetMb, largestContextThatFits, paramsFromName, parseParamsBillions,
} = require('./model-fit-estimator');

const HEADER_CACHE_MAX = 256;
const DEFAULT_HARDWARE_TIMEOUT_MS = 3000;
const DEFAULT_HARDWARE_RETRY_MS = 30_000;
const BOOT_PROFILE_MAX_AGE_MS = 5 * 60_000;
const CARD_FILENAME = 'llama-server-card.json';
const CARD_VERSION = 1;
const CARD_FILE_MAX_BYTES = 4096;
const CARD_MAX_MB = 16_777_216;
const GPU_TYPE = /^[a-z0-9_-]{0,16}$/;

// The card budget is the one the Library's fit uses: the card's total VRAM
// (Metal: the unified-memory share), not its free VRAM.
function firstLoadContext({
  modelPath, sizeBytes, ramBytes = 0, hardware, memory, readHeader = readGgufHeader,
  fallback = DEFAULT_MANAGED_SHELL_CONTEXT_LENGTH, fsImpl,
} = {}) {
  const budgetMb = cardBudgetMb(hardware);
  // Only the part of the model on the card: an embedding shard llama.cpp keeps in system memory is not asked of it.
  const cardBytes = (Number(sizeBytes) || 0) - (Number(ramBytes) || 0);
  if (!(budgetMb > 0) || !(cardBytes > 0) || !modelPath) return fallback;
  let facts;
  try {
    facts = ggufContextFacts(modelPath, readHeader, fsImpl ? { fsImpl } : {});
  } catch (_error) {
    return fallback;
  }
  const params = parseParamsBillions(facts.sizeLabel) > 0 ? facts.sizeLabel : paramsFromName(path.basename(String(modelPath)));
  // Without a size class the cache term is zero and every step would look free.
  if (!facts.trainedContext || !(parseParamsBillions(params) > 0)) return fallback;
  return largestContextThatFits({
    sizeBytes: cardBytes, params, hardware, memory, budgetMb, ceiling: facts.trainedContext, steps: FIRST_LOAD_CONTEXT_STEPS,
  }) || fallback;
}

// A header reader that rereads a file only when its size or mtime changed (the
// scan's shard-cache pattern). A header that could not be read is asked again.
function cachingHeaderReader(readHeader, fsImpl) {
  const cache = new Map();
  return (filePath, options) => {
    const { size, mtimeMs } = fsImpl.statSync(filePath);
    const known = cache.get(filePath);
    if (known && known.size === size && known.mtimeMs === mtimeMs) return known.header;
    const header = readHeader(filePath, { ...options, fsImpl });
    if (cache.size >= HEADER_CACHE_MAX) cache.clear();
    cache.set(filePath, { size, mtimeMs, header });
    return header;
  };
}

// The part of a hardware profile the fit needs, as bounded numbers and short known strings: no device name,
// serial or driver. Null when the profile is not an object.
function cardFromProfile(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const gpu = profile.gpu && typeof profile.gpu === 'object' ? profile.gpu : profile;
  const mb = (value) => {
    const number = Math.floor(Number(value));
    return Number.isFinite(number) && number > 0 ? Math.min(number, CARD_MAX_MB) : 0;
  };
  const type = String(gpu.type || '').trim().toLowerCase();
  return {
    gpuType: GPU_TYPE.test(type) ? type : '',
    vramMb: mb(gpu.vram_mb ?? gpu.vramMb),
    unifiedMemoryMb: mb(gpu.unified_memory_mb ?? gpu.unifiedMemoryMb),
    memoryArchitecture: (gpu.memoryArchitecture || gpu.memory_architecture) === 'unified' ? 'unified' : '',
    budgetMb: mb(profile.budgetMb ?? profile.budget_mb),
    totalMemoryMb: mb(profile.memory?.totalMb ?? profile.memory?.total_mb),
  };
}

// A stored value as a profile the estimator reads, or null when any field is not what a card writes.
function profileFromStored(value) {
  const card = value?.version === CARD_VERSION ? value.card : null;
  if (!card || typeof card !== 'object') return null;
  const bounded = (number) => Number.isFinite(number) && number >= 0 && number <= CARD_MAX_MB;
  const { gpuType, vramMb, unifiedMemoryMb, memoryArchitecture, budgetMb, totalMemoryMb } = card;
  if (typeof gpuType !== 'string' || !GPU_TYPE.test(gpuType) || (memoryArchitecture !== '' && memoryArchitecture !== 'unified')) return null;
  if (![vramMb, unifiedMemoryMb, budgetMb, totalMemoryMb].every((number) => typeof number === 'number' && bounded(number))) return null;
  return {
    gpu: { type: gpuType, vram_mb: vramMb, unified_memory_mb: unifiedMemoryMb, memory_architecture: memoryArchitecture },
    ...(budgetMb > 0 ? { budgetMb } : {}),
    memory: { total_mb: totalMemoryMb },
  };
}

// The remembered card in one small JSON file under the user-data folder (`getFile` returns its path):
// bounded read, written by temp file and rename. Any problem reads as nothing remembered or a failed write.
function createCardFileStore(getFile, fsImpl = fs) {
  return {
    read() {
      try {
        const fd = fsImpl.openSync(getFile(), 'r');
        try {
          const buffer = Buffer.alloc(CARD_FILE_MAX_BYTES + 1);
          const count = fsImpl.readSync(fd, buffer, 0, buffer.length, 0);
          return count > CARD_FILE_MAX_BYTES ? null : JSON.parse(buffer.toString('utf8', 0, count));
        } finally {
          fsImpl.closeSync(fd);
        }
      } catch (_error) {
        return null;
      }
    },
    write(value) {
      let tempPath = '';
      try {
        const file = getFile();
        tempPath = `${file}.${process.pid}.tmp`;
        fsImpl.mkdirSync(path.dirname(file), { recursive: true });
        fsImpl.writeFileSync(tempPath, `${JSON.stringify(value)}\n`, 'utf8');
        fsImpl.renameSync(tempPath, file);
        return true;
      } catch (_error) {
        try { if (tempPath) fsImpl.unlinkSync(tempPath); } catch (_cleanupError) { /* best-effort */ }
        return false;
      }
    },
  };
}

// The whole set's bytes and its system-memory part, for a model named only by its file.
function modelBytes(modelPath, fsImpl) {
  const dir = path.dirname(modelPath);
  const main = path.basename(modelPath);
  let mains = [];
  if (/\.gguf$/i.test(main)) {
    try {
      mains = splitGgufFiles(fsImpl.readdirSync(dir)).main;
    } catch (_error) { /* the file alone */ }
  }
  return splitModelBytes(dir, main, mains, { fsImpl });
}

// The launch's and the scan's shared view: the hardware profile is read once
// (prepare, bounded by a timeout; a failure is retried after retryMs) and
// headers are cached by size and mtime, so contextFor stays synchronous.
// With a `store` ({ read(), write(value) }) the last live card reading is kept
// across launches: at a boot autostart the sidecar is not ready, and a launch
// that has a remembered card uses it at once (prepare starts the live read in
// the background and returns). A live reading always replaces it and is written
// only when it differs. One launch after a hardware change can therefore use the
// old card's figure; the next live reading corrects it.
function createFirstLoadContextSource({
  getHardwareProfile = async () => null,
  fsImpl = fs,
  readHeader = readGgufHeader,
  store = null,
  timeoutMs = DEFAULT_HARDWARE_TIMEOUT_MS,
  retryMs = DEFAULT_HARDWARE_RETRY_MS,
  now = Date.now,
} = {}) {
  let profile = null;
  let live = false;
  let loaded = false;
  let storedKey = '';
  let failedAt = null;
  let inflight = null;
  // The default reader is gguf-header's shared one-read-per-file cache; an injected one is cached here.
  const cachedReadHeader = readHeader === readGgufHeader ? readGgufHeader : cachingHeaderReader(readHeader, fsImpl);

  function loadRemembered() {
    if (loaded) return;
    loaded = true;
    try {
      const value = store?.read?.();
      const remembered = profileFromStored(value);
      if (remembered && !profile) {
        profile = remembered;
        storedKey = JSON.stringify(value.card);
      }
    } catch (_error) { /* nothing remembered */ }
  }

  function remember(result) {
    try {
      const card = cardFromProfile(result);
      const key = JSON.stringify(card);
      // A reading with no card memory (the GPU not detected yet) is never kept over a good one.
      if (!store?.write || !card || key === storedKey || !(card.vramMb > 0 || card.unifiedMemoryMb > 0)) return;
      if (store.write({ version: CARD_VERSION, card }) !== false) storedKey = key;
    } catch (_error) { /* a card that cannot be kept is asked of the sidecar again next launch */ }
  }

  // Waits at most timeoutMs. An answer that comes later is still kept (the next launch or scan uses it),
  // and only a slow or failed read holds off the next try: "the sidecar is not ready yet" answers at once
  // and is simply asked again.
  async function fetchProfile() {
    let timer = null;
    const TIMED_OUT = {};
    const reading = Promise.resolve().then(() => getHardwareProfile()).then((result) => {
      if (result && typeof result === 'object') {
        profile = result;
        live = true;
        failedAt = null;
        remember(result);
      }
      return result;
    });
    try {
      const result = await Promise.race([
        reading,
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs, TIMED_OUT);
        }),
      ]);
      if (result === TIMED_OUT) failedAt = now();
    } catch (_error) {
      failedAt = now();
    } finally {
      clearTimeout(timer);
      reading.catch(() => {});
    }
  }

  return {
    async prepare() {
      loadRemembered();
      if (live || (failedAt !== null && now() - failedAt < retryMs)) return;
      if (!inflight) inflight = fetchProfile().finally(() => { inflight = null; });
      // A remembered card answers now; the live reading lands in the background.
      if (!profile) await inflight;
    },
    // { modelPath, sizeBytes?, ramBytes? }: sizes the model from its folder when the caller has not.
    contextFor({ modelPath, sizeBytes, ramBytes } = {}) {
      loadRemembered();
      const file = String(modelPath || '');
      if (!file || !profile) return DEFAULT_MANAGED_SHELL_CONTEXT_LENGTH;
      const sizes = Number(sizeBytes) > 0 ? { sizeBytes, ramBytes } : modelBytes(file, fsImpl);
      return firstLoadContext({
        modelPath: file, ...sizes, hardware: profile, memory: profile.memory, readHeader: cachedReadHeader, fsImpl,
      });
    },
  };
}

// The main-process source: the sidecar's hardware profile, the same reading the Library's fit bar uses,
// remembered in `<userData>/llama-server-card.json` (getUserDataPath is a function: the path is asked late).
function firstLoadSourceFor(getBackendService, getUserDataPath = null) {
  return createFirstLoadContextSource({
    store: getUserDataPath ? createCardFileStore(() => path.join(getUserDataPath(), CARD_FILENAME)) : null,
    getHardwareProfile: () => {
      const service = getBackendService();
      // The boot reading when it is young enough: no second sidecar RPC on the first load's critical path.
      return service ? require('./backend/backend-runtime').getHardwareProfile(service, { maxAgeMs: BOOT_PROFILE_MAX_AGE_MS }) : null;
    },
  });
}

// The context the owner saved for the model this file is saved as (Tune), or 0. The same lookup and
// bounds the launch applies to its model tag; here by file, because the scan knows files, not tags.
function savedContextForFile(configService, modelPath, platform = process.platform) {
  const key = (value) => {
    const resolved = path.resolve(String(value || ''));
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  try {
    const perModel = configService?.getLocalEngines?.()?.openaiCompatible?.managed?.perModel;
    const byModel = configService?.getState?.()?.compactionTuning?.contextLengthByModel;
    if (!modelPath || !perModel || typeof perModel !== 'object' || !byModel || typeof byModel !== 'object') return 0;
    const target = key(modelPath);
    for (const entry of Object.values(perModel)) {
      if (entry?.engine !== 'llama-server' || typeof entry.modelPath !== 'string' || key(entry.modelPath) !== target) continue;
      const tag = String(entry.tag || '');
      const saved = Object.prototype.hasOwnProperty.call(byModel, tag) ? byModel[tag] : byModel[stripLatestTag(tag)];
      if (Number.isInteger(saved) && saved >= 1024 && saved <= 1_048_576) return saved;
    }
  } catch (_error) { /* no saved context */ }
  return 0;
}

// A scan entry's `firstLoadContext`: the context the next launch of `dir/main` will use, which is the
// saved one when the owner set one, else the first-load choice. None without a manager or a main file.
function scanFirstLoadField(manager, dir, main, sizes) {
  if (!main) return {};
  const model = { modelPath: path.join(dir, main), ...sizes };
  const value = (manager?.firstLoad?.shownFor || manager?.firstLoad?.contextFor)?.(model);
  return Number.isInteger(value) && value > 0 ? { firstLoadContext: value } : {};
}

module.exports = {
  createCardFileStore,
  createFirstLoadContextSource,
  firstLoadContext,
  firstLoadSourceFor,
  savedContextForFile,
  scanFirstLoadField,
};
