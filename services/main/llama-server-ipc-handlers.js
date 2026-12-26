'use strict';

// `llamaServer.*` IPC namespace: renderer control of the single managed
// llama-server (status / start / stop / restart) plus local GGUF discovery, a
// native .gguf picker and the llama-server build picker. The manager itself stays main-process-owned and is
// reached only through the injected getter, so the handlers register even when
// no manager exists and every failure comes back as `{ ok:false, reason }`
// rather than a rejection across the preload bridge.

const fs = require('fs');
const path = require('path');

const { registerIpcInvokeHandlers } = require('../ipc-contract');
const { t } = require('../i18n-main');
const {
  filterDiffusionGgufs, findModelFolders, pairProjectorBelow, splitGgufFiles, splitModelBytes,
} = require('../llama-server-gguf-files');
const { pickDrafter } = require('../backend/llama-server-acceleration');
const { createGgufImportService } = require('../llama-server-gguf-import');
const { scanFirstLoadField } = require('../llama-server-first-load-context');
const { isLocalAbsolutePath, isManagedModelPath, managedModelKey } = require('../shell-config-engines');
const { createArchitectureCache, createCoalescedScan, createEmbeddedMtpReader } = require('./gguf-embedded-mtp-cache');
const { engineIpcReason: reasonFor, runCoordinatedEngineAction } = require('./managed-engine-ipc');
const { normalizeSpec } = require('./llama-server-manager');
const { validateRuntimeExecutable } = require('./llama-server-runtime');

const MAX_LOCAL_GGUF_ENTRIES = 256;
const MAX_OLLAMA_SOURCE_TAGS = 64;
const OLLAMA_SOURCE_TTL_MS = 30_000;
// Each blob lookup is one blocking `/api/show` on the sidecar's dispatch loop:
// a hung daemon must cost one bounded batch per refresh, not one per model.
const OLLAMA_SOURCE_BATCH = 4;
const OLLAMA_SOURCE_BUDGET_MS = 5_000;
const OLLAMA_BLOB_BASENAME = /^sha256-[0-9a-f]{64}$/i;
// One part of a split model: its set's name, then the part count.
const SHARD_PART = /^(.+)-\d{5}-of-(\d{5})\.gguf$/i;

function registerLlamaServerIpcHandlers(ipcMainLike, {
  getManager, getBackendService = () => null, // the lifecycle coordinator's owner, when wired
  userDataPath = '',
  getModelsRoot = null,
  repoRoot = process.cwd(),
  getMainWindow = () => null,
  dialogImpl,
  fsImpl = fs,
  log,
  // Persisted per-model entries ({ tag, modelPath }) whose directories join the
  // scan, so a GGUF chosen outside Jenny's model roots keeps its drafter verdict.
  getPersistedModels = () => [],
  getLibraryRoots = () => [],
  getOllamaTags = async () => [],
  getOllamaBlob = async () => null,
  nowMs = Date.now,
  // {authorize, unauthorizedResult} checked on every llamaServer.* channel.
  // llamaServer.chooseRuntime hands main an executable path, so a missing
  // authorizer trusts no sender there.
  authorization = null,
  platform = process.platform,
  validateRuntimeExecutableImpl = validateRuntimeExecutable,
  // The bundled llama-server a newly added model would launch with.
  resolveBundledRuntime = () => '',
  // Row 142 S3: (architecture) => { build, sizeBytes } | null, from the download service.
  runtimeDownloadOffer = () => null,
} = {}) {
  if (typeof getManager !== 'function') {
    return [];
  }
  const logEvent = typeof log === 'function' ? log : () => {};
  const ggufImport = createGgufImportService({
    fsImpl, platform, userDataPath, getModelsRoot, repoRoot, getLibraryRoots, resolveBundledRuntime, log: logEvent,
    chooseRuntimeForArchitecture: (architecture) => getManager()?.runtimeChooser?.chooseForArchitecture?.(architecture) || null,
    runtimeDownloadOffer, bundledReads: (architecture) => getManager()?.runtimeChooser?.bundledReads?.(architecture) || 'yes',
  });
  // One log line per call; never the key, never a status blob.
  const finish = (action, result) => {
    // The status poll repeats all session; only its failures are worth a line.
    if (action === 'get_status' && result.ok) return result;
    const details = {
      ok: result.ok,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(typeof result.picked === 'boolean' ? { picked: result.picked } : {}),
    };
    logEvent(result.ok ? 'INFO' : 'WARN', `llama.server.ipc_${action}`, details);
    return result;
  };
  // A call that never throws across the bridge; a quiet one (a progress poll)
  // logs only failures.
  const guarded = async (action, call, { quiet = false } = {}) => {
    try {
      const result = await call();
      return quiet && result.ok ? result : finish(action, result);
    } catch (error) {
      return finish(action, { ok: false, reason: reasonFor(error) });
    }
  };

  // `kind` marks a start / stop / restart: it runs as one coordinated engine transition.
  const manage = (action, call, { kind = '' } = {}) => async (_event, payload) => {
    let manager = null;
    try {
      manager = getManager();
      if (!manager) return finish(action, { ok: false, reason: 'manager_unavailable', state: 'stopped' });
      const run = () => call(manager, payload);
      const backendService = kind ? getBackendService() : null; // none: the call runs directly
      return finish(action, { ok: true, ...await runCoordinatedEngineAction(backendService, { kind, action, payload, call: run }) });
    } catch (error) {
      let status = { state: 'stopped' };
      try { status = manager?.getStatus?.() || status; } catch (_statusError) { /* fail soft */ }
      return finish(action, { ok: false, reason: reasonFor(error), ...status });
    }
  };

  // A dialog's defaultPath: an existing local directory, or nothing. Never a
  // network or device path: stat on one would reach the host it names, with
  // the user's credentials, before any dialog opens.
  const existingDirectory = (value) => {
    const candidate = String(value || '').trim();
    if (!isLocalAbsolutePath(candidate, { platform })) {
      return '';
    }
    try {
      return fsImpl.statSync(candidate).isDirectory() ? candidate : '';
    } catch (_error) {
      return '';
    }
  };

  // A pick the user browsed to on another machine. The dialog reached it at
  // the user's hand, but main never reads a network path and settings would
  // not keep it, so it is refused before any fs call, with a reason the
  // renderer can explain (map the share to a drive letter).
  const refuseNetworkPick = (action, selected) => (selected && !isLocalAbsolutePath(selected, { platform })
    ? finish(action, { ok: false, reason: 'network_path' })
    : null);

  // A build is an executable main will spawn, so its path enters only here:
  // a main-owned dialog, the name check and the probe, then the manager's pick
  // registry. engines.updateSettings saves no runtime path it did not record.
  const chooseRuntime = async (_event, payload) => {
    try {
      const picks = getManager()?.runtimePicks;
      if (!picks || typeof picks.record !== 'function') {
        return finish('choose_runtime', { ok: false, reason: 'manager_unavailable' });
      }
      const defaultPath = existingDirectory(payload?.defaultPath);
      const picked = await dialogImpl.showOpenDialog(getMainWindow(), {
        title: t('main.dialog.llamaServer.selectRuntime', 'Select a llama-server build'),
        ...(defaultPath ? { defaultPath } : {}),
        properties: ['openFile'],
        ...(platform === 'win32' ? { filters: [{ name: 'llama-server', extensions: ['exe'] }] } : {}),
      });
      if (picked.canceled) {
        return finish('choose_runtime', { ok: true, picked: false, path: '' });
      }
      const selected = String(picked.filePaths?.[0] || '');
      const refused = refuseNetworkPick('choose_runtime', selected);
      if (refused) return refused;
      const verdict = await validateRuntimeExecutableImpl(selected, { fsImpl, platform });
      if (!verdict.ok) {
        return finish('choose_runtime', { ok: false, reason: verdict.reason });
      }
      picks.record(selected, { build: verdict.build, supportsMtp: verdict.supportsMtp });
      return finish('choose_runtime', {
        ok: true,
        picked: true,
        path: selected,
        build: verdict.build,
        supportsMtp: verdict.supportsMtp,
      });
    } catch (_error) {
      // A dialog or probe error message can carry the path; report a code.
      return finish('choose_runtime', { ok: false, reason: 'runtime_pick_failed' });
    }
  };

  // The manager resolves a failed launch as a status, never a rejection.
  // JB-334: the renderer names a model, never a file. Main knows each model's path from its own settings and scan.
  const launchSpec = (payload) => normalizeSpec({ ...payload, modelPath: undefined }, { platform });
  const launched = (status) => ({
    ...status,
    ok: status.state === 'ready',
    ...(status.state !== 'ready' && status.lastError ? { reason: status.lastError } : {}),
  });

  const readDir = (dir) => {
    try {
      return fsImpl.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        return [];
      }
      throw error;
    }
  };
  // The launcher's own classification (resolveGgufPath), so the picker never
  // advertises a file the launch would not choose.
  const readGgufs = (dir) => splitGgufFiles(
    readDir(dir).filter((entry) => entry.isFile()).map((entry) => entry.name)
  );
  const fileSize = (filePath) => {
    try {
      const info = fsImpl.lstatSync(filePath);
      return info.isFile() ? info.size : null;
    } catch (_error) {
      return null;
    }
  };
  // The header's MTP-head verdict per model file, read once per file version.
  const readEmbeddedMtp = createEmbeddedMtpReader({ repoRoot, fsImpl });
  // `parent` ({dir, files}) is the model folder a quant subfolder sits in.
  const describeGgufDir = (tag, dir, source, mainGguf = '', files = readGgufs(dir), parent = null) => {
    const resolvedMain = mainGguf || files.main[0] || '';
    const sizes = resolvedMain ? splitModelBytes(dir, resolvedMain, files.main, { fsImpl }) : { sizeBytes: 0 };
    return {
      tag,
      dir,
      mainGguf: resolvedMain,
      // The drafter that names this model, never another family's in a shared folder.
      drafterGguf: pickDrafter(files.drafters, resolvedMain),
      ...readEmbeddedMtp(tag, dir, resolvedMain),
      // Per model, exactly as the launch pairs it, never "the folder has one".
      mmproj: Boolean(resolvedMain && pairProjectorBelow(dir, resolvedMain, files, parent)),
      ...sizes,
      ...scanFirstLoadField(getManager(), dir, resolvedMain, sizes),
      source,
    };
  };
  let ollamaSourceCache = { key: null, expiresAt: 0, results: [] };
  // Overlapping scans (model library + tuning drawer) share one query: two
  // concurrent batches of OLLAMA_SOURCE_BATCH overran the sidecar's blob
  // worker cap, which refused the second scan's lookups outright.
  let ollamaSourceInflight = null;
  const runOllamaSourceQuery = async (key, tags, startedMs) => {
    // Tags left unqueried when the budget runs out are picked up once the
    // cache expires.
    const results = [];
    let transient = false;
    for (let index = 0; index < tags.length; index += OLLAMA_SOURCE_BATCH) {
      if (nowMs() - startedMs > OLLAMA_SOURCE_BUDGET_MS) break;
      results.push(...await Promise.all(tags.slice(index, index + OLLAMA_SOURCE_BATCH).map(async (tag) => {
        try {
          return { tag, blob: await getOllamaBlob(tag) };
        } catch (_error) {
          transient = true;
          return { tag, blob: null };
        }
      })));
    }
    // A refused lookup says nothing about the model; retry it next scan.
    if (!transient) ollamaSourceCache = { key, expiresAt: nowMs() + OLLAMA_SOURCE_TTL_MS, results };
    return results;
  };
  const queryOllamaSources = async (tags) => {
    const key = [...tags].sort().join('\n');
    const startedMs = nowMs();
    if (ollamaSourceCache.key === key && startedMs < ollamaSourceCache.expiresAt) {
      return ollamaSourceCache.results;
    }
    if (ollamaSourceInflight?.key === key) return ollamaSourceInflight.promise;
    const inflight = { key, promise: runOllamaSourceQuery(key, tags, startedMs) };
    ollamaSourceInflight = inflight;
    try {
      return await inflight.promise;
    } finally {
      if (ollamaSourceInflight === inflight) ollamaSourceInflight = null;
    }
  };

  // `{userData}/models/<tag>/` and `{repoRoot}/.jenny/models/<tag>/` — one
  // directory per tag, never deeper, symlinks skipped (Dirent.isDirectory()
  // is false for them and lstat never follows).
  let lastScanEntries = null;
  const archCache = createArchitectureCache({ fsImpl });
  const runLocalGgufScan = async ({ ollama = true } = {}) => {
    await getManager()?.firstLoad?.prepare?.();
    const builtInRoots = Array.from(new Set([
      getModelsRoot?.(),
      userDataPath && path.join(userDataPath, 'models'),
      path.join(repoRoot, '.jenny', 'models'),
    ].filter(Boolean).map((dir) => path.resolve(dir))));
    const entries = [];
    const entryKeys = new Set();
    // Dedupe is per (directory, key): one directory may legitimately list
    // under two tags (Ollama's blob store holds every model's copy).
    const seen = new Set();
    const seenKey = (dir, key) => `${dir.toLowerCase()}\n${key}`;
    // Root entries by resolved model file: a persisted entry for the SAME file
    // under another tag (folder name vs the picked file's tag) replaces the
    // root entry, so the library lists one model carrying its per-model
    // settings (dogfood TR-001: Bonsai listed twice, one without its build).
    const fileKey = (dir, mainGguf) => {
      if (!mainGguf) return '';
      const resolved = path.resolve(dir, mainGguf);
      return platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const rootEntryByFile = new Map();
    const superseded = new Set();
    const diffusion = [];
    const scannedDirs = new Map();
    const readScannedGgufs = async (dir) => {
      const key = fileKey(dir, '.');
      if (scannedDirs.has(key)) return scannedDirs.get(key);
      const files = readGgufs(dir);
      const architectures = new Map();
      const buckets = await filterDiffusionGgufs(dir, files.main, {
        readArchitecture: (filePath) => {
          const architecture = archCache.read(filePath);
          architectures.set(filePath, architecture);
          return architecture;
        },
      });
      for (const file of buckets.diffusion) {
        const filePath = path.join(dir, file);
        diffusion.push({ dir, file, sizeBytes: fileSize(filePath) ?? 0, architecture: architectures.get(filePath) });
      }
      const result = { ...files, ...buckets };
      scannedDirs.set(key, result);
      return result;
    };
    // A library folder holding several quants lists each one (gate
    // 2026-10-14 F7: only the first was ever offered), named by its file stem;
    // a folder with one model keeps the folder name, so saved settings keep
    // their key. Built-in roots launch by tag, which picks the first main, so
    // they stay one entry per folder.
    const firstShards = (files) => files.chat
      .filter((name) => !SHARD_PART.test(name) || /-00001-of-\d{5}\.gguf$/i.test(name));
    const stemTag = (main) => main.replace(/(-00001-of-\d{5})?\.gguf$/i, '');
    const modelsInFolder = (folder, files, perFile) => {
      const mains = perFile ? firstShards(files) : [];
      if (mains.length <= 1) return [{ tag: folder, main: files.chat[0] }];
      return mains.map((main) => ({ tag: stemTag(main), main }));
    };
    // A tag folder with no model at its top level: the models of its quant
    // subfolders (Hugging Face layout), the first subfolder only for a built-in
    // root. One model in all lists under the folder name, several by file stem
    // (with the subfolder's name when two stems are the same). The subfolders
    // are found once per scan: the root scan and the size index both ask.
    const quantFolders = new Map();
    const foldersBelow = (dir) => {
      if (!quantFolders.has(dir)) quantFolders.set(dir, findModelFolders(dir, { fsImpl, all: true }));
      return quantFolders.get(dir);
    };
    const modelsBelow = async (folder, parent, perFile) => {
      const found = [];
      for (const sub of foldersBelow(parent.dir)) {
        const files = await readScannedGgufs(sub.dir);
        const mains = perFile ? firstShards(files) : [];
        for (const main of mains.length > 0 ? mains : files.chat.slice(0, 1)) found.push({ dir: sub.dir, files, main, parent });
        // A built-in root launches by tag: the first subfolder with a chat model.
        if (!perFile && found.length > 0) break;
      }
      if (found.length === 1) return [{ ...found[0], tag: folder }];
      const stems = found.map((model) => stemTag(model.main));
      return found.map((model, index) => ({
        ...model,
        tag: stems.indexOf(stems[index]) === stems.lastIndexOf(stems[index])
          ? stems[index] : `${stems[index]}-${path.basename(model.dir)}`,
      }));
    };
    // A root's `.jenny-*` sub-folder is Jenny's own working space (the team
    // receiver stages parts in `.jenny-incoming`): never a model, never sized.
    const isModelFolder = (entry) => entry.isDirectory() && !entry.name.startsWith('.jenny-');
    const scanRoot = async (root, { perFile = false } = {}) => {
      for (const tagEntry of readDir(root).filter(isModelFolder)) {
        const dir = path.join(root, tagEntry.name);
        const files = await readScannedGgufs(dir);
        if (files.diffusion.length > 0 && files.chat.length === 0) continue;
        const parent = { dir, files };
        const below = files.main.length === 0 ? await modelsBelow(tagEntry.name, parent, perFile) : [];
        const models = below.length > 0 ? below
          : modelsInFolder(tagEntry.name, files, perFile).map((model) => ({ ...model, dir, files, parent: null }));
        for (const model of models) {
          const key = managedModelKey(model.tag);
          const entry = describeGgufDir(model.tag, model.dir, 'root', model.main, model.files, model.parent);
          entries.push(entry);
          const file = fileKey(model.dir, entry.mainGguf);
          if (file && !rootEntryByFile.has(file)) rootEntryByFile.set(file, entry);
          entryKeys.add(key);
          seen.add(seenKey(model.dir, key));
        }
      }
    };
    for (const root of builtInRoots) await scanRoot(root);

    let libraryRoots = [];
    try {
      libraryRoots = getLibraryRoots() || [];
    } catch (_error) { /* settings unavailable: built-in roots only */ }
    // A library root that repeats a built-in root (or itself) would list
    // every model twice and double-charge the entry cap.
    const scannedRoots = new Set(builtInRoots.map((root) => path.resolve(root).toLowerCase()));
    libraryRoots = (Array.isArray(libraryRoots) ? libraryRoots : [])
      .map((root) => String(root || '').trim())
      .filter((root) => isLocalAbsolutePath(root, { platform }))
      .filter((root) => {
        const resolved = path.resolve(root).toLowerCase();
        if (scannedRoots.has(resolved)) return false;
        scannedRoots.add(resolved);
        return true;
      });
    const sizeIndex = new Map();
    const indexedDirs = new Set();
    const indexLibraryDir = async (dir, { below = false } = {}) => {
      // One readdir per directory per scan: roots, tag folders and persisted
      // model folders overlap, and the first entry for a size already wins.
      if (indexedDirs.has(dir)) return;
      indexedDirs.add(dir);
      const top = await readScannedGgufs(dir);
      // A tag folder without a model of its own indexes its quant subfolders.
      const folders = below && top.main.length === 0
        ? foldersBelow(dir).map((sub) => ({ dir: sub.dir, parent: { dir, files: top } }))
        : [{ dir, parent: null }];
      for (const folder of folders) {
        const { chat } = await readScannedGgufs(folder.dir);
        for (const mainGguf of chat) {
          const sizeBytes = fileSize(path.join(folder.dir, mainGguf));
          // A partial download (0 bytes) must never size-match anything.
          if (!sizeBytes) continue;
          if (!sizeIndex.has(sizeBytes)) sizeIndex.set(sizeBytes, { dir: folder.dir, mainGguf, parent: folder.parent });
        }
      }
    };
    for (const root of libraryRoots) {
      const tagDirs = readDir(root).filter(isModelFolder);
      await scanRoot(root, { perFile: true });
      await indexLibraryDir(root);
      for (const tagEntry of tagDirs) await indexLibraryDir(path.join(root, tagEntry.name), { below: true });
    }
    for (const root of builtInRoots) {
      await indexLibraryDir(root);
      for (const tagEntry of readDir(root).filter(isModelFolder)) {
        await indexLibraryDir(path.join(root, tagEntry.name), { below: true });
      }
    }

    let persisted = [];
    try {
      persisted = getPersistedModels() || [];
    } catch (_error) { /* settings unavailable: roots-only scan */ }
    for (const item of Array.isArray(persisted) ? persisted : []) {
      const tag = String(item?.tag || '').trim();
      const modelPath = String(item?.modelPath || '').trim();
      if (!tag || !isManagedModelPath(modelPath, { platform })) continue;
      const dir = path.dirname(modelPath);
      const isBlobPath = OLLAMA_BLOB_BASENAME.test(path.basename(modelPath));
      // Ollama's blob store holds thousands of extensionless files and no .gguf,
      // so indexing it is a full readdir that can never contribute a size match.
      if (!isBlobPath) await indexLibraryDir(dir);
      const key = managedModelKey(tag);
      const files = await readScannedGgufs(dir);
      // A mixed folder's discovered chat main does not represent its pinned diffusion file.
      if (seen.has(seenKey(dir, key)) && !files.diffusion.includes(path.basename(modelPath))) continue;
      seen.add(seenKey(dir, key));
      // Always listed even when a root already carries the tag: the drawer
      // matches a persisted path by PATH, so its own directory decides the
      // drafter verdict. Only the Ollama source below defers to earlier keys.
      const entry = describeGgufDir(tag, dir, 'persisted', path.basename(modelPath), files);
      if (isBlobPath) entry.ollamaBlob = true;
      const rootTwin = rootEntryByFile.get(fileKey(dir, entry.mainGguf));
      if (rootTwin) superseded.add(rootTwin);
      entries.push(entry);
      entryKeys.add(key);
    }

    let ollamaTags = [];
    try {
      ollamaTags = (ollama && await getOllamaTags()) || [];
    } catch (_error) { /* Ollama unavailable: local paths only */ }
    const pendingKeys = new Set();
    const tags = (Array.isArray(ollamaTags) ? ollamaTags : [])
      .map((tag) => String(tag || '').trim())
      .filter((tag) => {
        const key = tag && managedModelKey(tag);
        if (!key || entryKeys.has(key) || pendingKeys.has(key)) return false;
        pendingKeys.add(key);
        return true;
      })
      .slice(0, MAX_OLLAMA_SOURCE_TAGS);
    for (const { tag, blob } of await queryOllamaSources(tags)) {
      const blobPath = String(blob?.blobPath || '').trim();
      const key = managedModelKey(tag);
      // Ollama names the path, but a network one is still never read here, and
      // Tune could not save it.
      if (!isLocalAbsolutePath(blobPath, { platform }) || entryKeys.has(key)) continue;
      const sizeBytes = fileSize(blobPath) ?? 0;
      const match = sizeBytes ? sizeIndex.get(sizeBytes) : null;
      // A size match re-homes the tag onto the library directory (so its
      // mtp-*.gguf drafter is found) even though that directory is already
      // listed under its own folder name: the tag is what the drawer matches.
      const entry = match
        ? describeGgufDir(tag, match.dir, 'library', match.mainGguf, await readScannedGgufs(match.dir), match.parent)
        : {
            tag,
            dir: path.dirname(blobPath),
            mainGguf: path.basename(blobPath),
            drafterGguf: '',
            mmproj: Boolean(blob?.mmprojPath),
            sizeBytes,
            source: 'ollama',
          };
      entry.sizeBytes = sizeBytes;
      delete entry.ramBytes; // the blob's size, not the library set's
      entries.push(entry);
      entryKeys.add(key);
    }
    const listed = entries.filter((entry) => !superseded.has(entry))
      .sort((left, right) => left.tag.localeCompare(right.tag)).slice(0, MAX_LOCAL_GGUF_ENTRIES);
    if (ollama) lastScanEntries = listed;
    return {
      entries: listed,
      diffusion: diffusion.sort((left, right) => left.dir.localeCompare(right.dir) || left.file.localeCompare(right.file))
        .slice(0, 64),
    };
  };
  const scanLocalGgufs = createCoalescedScan(runLocalGgufScan, () => archCache.clear());
  // startOllama: false is the hidden library's read at boot. Finding a model in Ollama's store starts its daemon, so
  // that read lists the files on disk only; opening the page reads again in full.
  const scanWithoutOllama = createCoalescedScan(() => runLocalGgufScan({ ollama: false }));
  const listLocalGgufs = async (options) => (await scanLocalGgufs(options)).entries;
  const listLocalDiffusionGgufs = async (options) => (await scanLocalGgufs(options)).diffusion;

  const channels = registerIpcInvokeHandlers(ipcMainLike, {
    'llamaServer.getStatus': manage('get_status', (manager) => manager.getStatus()),
    'llamaServer.start': manage('start', async (manager, payload) => launched(
      await manager.start(launchSpec(payload))
    ), { kind: 'llama-server' }),
    'llamaServer.stop': manage('stop', (manager) => manager.stop(), { kind: 'llama-server' }),
    'llamaServer.restart': manage('restart', async (manager, payload) => launched(
      await manager.restart(launchSpec(payload))
    ), { kind: 'llama-server' }),
    'llamaServer.listLocalGgufs': async (_event, payload) => {
      try {
        const scan = payload?.startOllama === false ? scanWithoutOllama : scanLocalGgufs;
        return finish('list_local_ggufs', { ok: true, entries: (await scan({ force: payload?.force === true })).entries });
      }
      catch (error) { return finish('list_local_ggufs', { ok: false, reason: reasonFor(error) }); }
    },
    'llamaServer.chooseGguf': async (_event, payload) => {
      try {
        const defaultPath = existingDirectory(payload?.defaultPath);
        const picked = await dialogImpl.showOpenDialog(getMainWindow(), {
          title: t('main.dialog.llamaServer.selectModel', 'Select a GGUF model'),
          ...(defaultPath ? { defaultPath } : {}),
          properties: ['openFile'],
          filters: [{ name: t('main.dialog.llamaServer.ggufModels', 'GGUF models'), extensions: ['gguf'] }],
        });
        if (picked.canceled) {
          return finish('choose_gguf', { ok: true, picked: false, path: '' });
        }
        const selected = String(picked.filePaths?.[0] || '');
        const refused = refuseNetworkPick('choose_gguf', selected);
        if (refused) return refused;
        if (!/\.gguf$/i.test(selected)) {
          return finish('choose_gguf', { ok: false, reason: 'not_gguf' });
        }
        const dir = path.dirname(selected);
        ggufImport.recordModelPick(selected);
        return finish('choose_gguf', {
          ok: true,
          picked: true,
          path: selected,
          dir,
          drafterGguf: readGgufs(dir).drafters[0] || '',
        });
      } catch (error) {
        return finish('choose_gguf', { ok: false, reason: reasonFor(error) });
      }
    },
    'llamaServer.chooseLibraryFolder': async () => {
      try {
        const picked = await dialogImpl.showOpenDialog(getMainWindow(), {
          title: t('main.dialog.llamaServer.selectFolder', 'Select a GGUF folder'),
          properties: ['openDirectory'],
        });
        if (picked.canceled) {
          return finish('choose_library_folder', { ok: true, picked: false, path: '' });
        }
        const selected = String(picked.filePaths?.[0] || '');
        const refused = refuseNetworkPick('choose_library_folder', selected);
        if (refused) return refused;
        ggufImport.recordFolderPick(selected);
        return finish('choose_library_folder', { ok: true, picked: true, path: selected });
      } catch (error) {
        return finish('choose_library_folder', { ok: false, reason: reasonFor(error) });
      }
    },
    // Row 107 Move and add: main moves only files its own pickers returned or its own scan listed
    // (row 205 C8, by tag), and into folders its pickers returned (see llama-server-gguf-import.js).
    'llamaServer.planGgufImport': async (_event, payload) => guarded('plan_gguf_import', async () => {
      await getManager()?.runtimeChooser?.prepare?.();
      return ggufImport.plan(payload?.path);
    }),
    'llamaServer.importGguf': async (_event, payload) => guarded('import_gguf', () => { archCache.clear(); return ggufImport.start(payload || {}); }),
    'llamaServer.ggufImportStatus': async () => guarded('gguf_import_status', () => ggufImport.status(), { quiet: true }),
    'llamaServer.cancelGgufImport': async () => guarded('cancel_gguf_import', () => ggufImport.cancel()),
    'llamaServer.addScannedGguf': async (_event, payload) => guarded('add_scanned_gguf', async () => {
      archCache.clear(); await getManager()?.runtimeChooser?.prepare?.();
      return ggufImport.addScanned(payload?.tag, async () => lastScanEntries || listLocalGgufs());
    }),
  }, authorization || {});
  return Object.assign(channels.concat(registerIpcInvokeHandlers(ipcMainLike, {
    'llamaServer.chooseRuntime': chooseRuntime,
  }, typeof authorization?.authorize === 'function' ? authorization : { authorize: () => false })), { listLocalDiffusionGgufs, listLocalGgufs, recordModelPick: (p) => ggufImport.recordModelPick(p), recordScannedPick: (p) => ggufImport.recordScannedPick(p) });
}

module.exports = {
  registerLlamaServerIpcHandlers,
};
