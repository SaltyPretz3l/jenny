'use strict';

// Row 142: a llama-server build that can read the model, chosen for the user.
// When a model has no saved build and the bundled build cannot read its
// architecture, a launch uses the newest trusted build that can. The choice is
// computed, never saved: the launch order is env override > the model's saved
// build > this automatic build > bundled (llama-server-runtime.js).
//
// Trusted builds are the bundled build, every build already saved on a model
// (each was picked in a main dialog and probed), Jenny's own
// {userData}/runtimes/<folder>/ and the runtime folders the user added through
// a main dialog (<root>/ and <root>/<folder>/, one level). A build counts only
// when its folders are not links, its name passes the shape check and a probe
// reads a real build number from it. prepare() does the probing (async, before
// every launch); everything else reads its cache synchronously, so the launch
// and the chat preflight's relaunch check always agree.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { readGgufArchitecture, readGgufHeader } = require('../gguf-header');
const { createRuntimeCatalogSource } = require('../llama-server-runtime-catalog');
const { isLlamaServerRuntimePath, isLocalAbsolutePath } = require('../shell-config-engines');
const { runtimeFolderToken, validateRuntimeExecutable } = require('./llama-server-runtime');

const MAX_ARCH_ANSWERS = 128;
// A failed probe is not tried again on the launch path for this long (a hanging build costs
// two 10 s probe timeouts); a user action (options, Use build, a finished download) retries now.
const FAILED_RETRY_MS = 10 * 60 * 1000;
const MAX_TRUSTED_BUILDS = 16;
const MAX_RUNTIME_ROOTS = 8;
const MAX_IDS = 32;
const MAX_CANDIDATES = 3;
const RUNTIME_LIBRARY = Object.freeze({ win32: 'llama.dll', darwin: 'libllama.dylib' });
const SERVER_NAME = Object.freeze({ win32: 'llama-server.exe' });
const ARCHITECTURE = /^[a-z0-9][a-z0-9_.-]{0,39}$/i;
const PROJECTOR_TYPE = /^[a-z0-9][a-z0-9_.-]{0,39}$/i;
const MAX_PROJECTOR_ANSWERS = 64;

// Row 262: reviewed evidence of whether a build reads a vision projector type.
// The architecture name in llama.dll says nothing about the projector, so a
// build counts only when every file of its split Windows build matches the
// SHA-256 recorded when it was tested: a build number, a newer version or a
// folder name is never enough, and replacing any one file drops the evidence.
// verdict 'reads': Desktop answered fresh images on it; 'rejects': the load
// exited on `unknown projector type`. Add a row only after that test.
// chatTemplate 'rejects' (optional): a launch without the projector then exited
// because the build cannot parse the model's chat template, so loading text only
// cannot help on that build.
const IDENTITY_FILES = Object.freeze({
  win32: Object.freeze(['llama-server.exe', 'llama-server-impl.dll', 'llama.dll', 'mtmd.dll']),
});
const PROJECTOR_COMPAT = Object.freeze([
  // Muse Glimmer 1.5 Q4_K_XL and Q5_K_M with the BF16 projector, 2026-12-21
  // (the vision recovery work, checkpoint A).
  Object.freeze({
    platform: 'win32', build: 10749, architecture: 'muse-glimmer', projectorType: 'muse-glimmer-1.5', verdict: 'rejects',
    // Checkpoint E live run: without the projector it failed on `common_chat_templates_init`.
    chatTemplate: 'rejects',
    sha256: Object.freeze({
      'llama-server.exe': '8b17d88aa81c800ed296020447bf2145f4870bb1cd8cb8f79ba1eba078135d64',
      'llama-server-impl.dll': '1ecc045781e5f71dae77442a6a158be7f4f32fb2950161feab77d33ed79472f6',
      'llama.dll': '25709c8fb35091ae67ef5aa44d6068f617485e3d06efda6958eb7640be29f050',
      'mtmd.dll': '06eeaa7a8a149a30d2908cc347ded12714d30882adbdfabfa83fe96044c13329',
    }),
  }),
  Object.freeze({
    platform: 'win32', build: 13514, architecture: 'muse-glimmer', projectorType: 'muse-glimmer-1.5', verdict: 'reads',
    sha256: Object.freeze({
      'llama-server.exe': 'd99c83a6ef0db69c7b3b6cc9b3938bbd3285185dcaea9e1eb610bec6d9920bdd',
      'llama-server-impl.dll': '14915d90837f99b615b2ab402d8cdec4df52dc8cee6b2159db418c186d75a8f8',
      'llama.dll': 'fec6995b8b66db1d4fc6df2ad78b1fa20b89a7d65039a2f8ac8caab4c07f7ad7',
      'mtmd.dll': '3ce650b0366cf1f4f9a04b21757eccdbc48461ac42a5f38f5c3c34771ed9a403',
    }),
  }),
]);

// The projector's `clip.vision.projector_type`, lowercased, or '' when the file
// is missing, malformed or names something outside the bounded shape.
function readProjectorTypeFromHeader(projectorPath, { fsImpl = fs } = {}) {
  try {
    const value = readGgufHeader(projectorPath, { fsImpl })?.kv?.['clip.vision.projector_type'];
    return typeof value === 'string' && PROJECTOR_TYPE.test(value) ? value.toLowerCase() : '';
  } catch (_error) {
    return '';
  }
}

async function sha256File(file, fsImpl) {
  const bytes = fsImpl.promises?.readFile ? await fsImpl.promises.readFile(file) : fsImpl.readFileSync(file);
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// 'yes' | 'no' | 'unknown': whether a build's llama library carries the
// architecture's name as a NUL-delimited string. A missing library, a read
// error or no architecture is 'unknown', and 'no' is only trusted on Windows,
// where the bundled and downloaded builds were checked (b11513 has "lfm2",
// not "lfm3"; b12098 has "lfm3").
function createArchSupport({ fsImpl = fs, platform = process.platform } = {}) {
  const answers = new Map();
  return function archSupport(binaryPath, architecture) {
    if (!binaryPath || !architecture) return 'unknown';
    const library = path.join(path.dirname(binaryPath), RUNTIME_LIBRARY[platform] || 'libllama.so');
    let stat;
    try {
      stat = fsImpl.statSync(library);
    } catch (_error) {
      return 'unknown';
    }
    const key = `${library}\n${architecture}`;
    const known = answers.get(key);
    if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs) return known.answer;
    let answer = 'unknown';
    try {
      const found = fsImpl.readFileSync(library).includes(Buffer.from(`\0${architecture}\0`, 'latin1'));
      answer = found ? 'yes' : (platform === 'win32' ? 'no' : 'unknown');
    } catch (_error) { /* unreadable: unknown */ }
    answers.set(key, { size: stat.size, mtimeMs: stat.mtimeMs, answer });
    while (answers.size > MAX_ARCH_ANSWERS) answers.delete(answers.keys().next().value);
    return answer;
  };
}

function createRuntimeChooser({
  fsImpl = fs,
  platform = process.platform,
  userDataPath = () => '',
  // Row 216: where the `runtimes` folder lives (a path or a thunk); the profile folder (userDataPath) when empty.
  storageRoot = '',
  getManaged = () => null,
  resolveBundledPath = () => '',
  isEnabled = () => true,
  readArchitecture = readGgufArchitecture,
  validateImpl = validateRuntimeExecutable,
  // Tests inject the arch answer; production scans the build's library.
  archSupportImpl = null,
  // Row 205 S1b: the reviewed catalog of downloadable builds (bundled, or a newer fetched copy).
  // It names the first build that loads an architecture. Tests pass their own, so none fetches.
  isLocalOnly = () => false,
  catalog: catalogImpl = null,
  // Row 262: the reviewed projector rows, how a projector's type is read and how a file is digested.
  projectorCompat = PROJECTOR_COMPAT,
  readProjectorType = readProjectorTypeFromHeader,
  digestImpl = sha256File,
  log = () => {},
} = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const serverName = SERVER_NAME[platform] || 'llama-server';
  const libraryNames = archSupportImpl || createArchSupport({ fsImpl, platform });
  const keyOf = (value) => (platform === 'win32' ? String(value).toLowerCase() : String(value));
  const compatRows = (Array.isArray(projectorCompat) ? projectorCompat : []).filter((row) => row && row.platform === platform);
  const identityFiles = IDENTITY_FILES[platform] || [];
  // path key -> { signature, digests } for each build a reviewed row names by number;
  // digests are file name -> sha256 ('' for a missing file). Filled by prepare().
  const identities = new Map();
  // projector path key -> { signature, type }.
  const projectorTypes = new Map();
  // path key -> { path, build } for every build the last prepare() validated.
  let validated = new Map();
  // path key -> { signature, at } for builds whose probe failed: skipped until the
  // file changes or FAILED_RETRY_MS passes.
  const failed = new Map();
  const idByKey = new Map();
  const pathById = new Map();
  let preparing = null;

  const read = (thunk, fallback) => {
    try {
      const value = typeof thunk === 'function' ? thunk() : thunk;
      return value == null ? fallback : value;
    } catch (_error) {
      return fallback;
    }
  };
  const enabled = () => read(isEnabled, false) === true;
  const catalog = catalogImpl || createRuntimeCatalogSource({ userDataPath, isEnabled: enabled, isLocalOnly, log });
  // A build's library can carry an architecture's name before the build can load the
  // model, so where the catalog names a floor, a yes stands only for a probed build at or
  // above it: an older build is a no, and a build not probed yet is unknown.
  const archSupport = (binaryPath, architecture) => {
    const answer = libraryNames(binaryPath, architecture);
    const floor = answer === 'yes' ? Number(read(() => catalog.minBuildFor(architecture), 0)) || 0 : 0;
    if (!floor) return answer;
    const build = validated.get(keyOf(binaryPath))?.build || 0;
    if (!build) return 'unknown';
    return build < floor ? 'no' : answer;
  };
  const bundledPath = () => String(read(resolveBundledPath, '') || '');

  // A folder Jenny may run programs from: local and a real directory, never a
  // junction or symlink itself. A linked ancestor (a relocated profile, a
  // redirected AppData) is the user's own layout and does not make it a link.
  const plainFolder = (folder) => {
    if (!isLocalAbsolutePath(folder, { platform })) return false;
    try {
      const stat = fsImpl.lstatSync(folder);
      return stat.isDirectory() && !stat.isSymbolicLink();
    } catch (_error) {
      return false;
    }
  };
  const plainBuild = (binaryPath) => {
    if (!isLlamaServerRuntimePath(binaryPath, { platform }) || !plainFolder(pathApi.dirname(binaryPath))) return false;
    try {
      return fsImpl.lstatSync(binaryPath).isFile();
    } catch (_error) {
      return false;
    }
  };
  const identityPaths = (binaryPath) => identityFiles.map((name) => pathApi.join(pathApi.dirname(binaryPath), name));
  const fileSignature = (file) => {
    try {
      const stat = fsImpl.lstatSync(file);
      return stat.isFile() ? `${stat.size}:${stat.mtimeMs}` : '';
    } catch (_error) {
      return '';
    }
  };
  const signatureOf = (files) => files.map(fileSignature).join('|');
  // Folders holding a server file only (so the bound counts real builds), never a
  // dot folder: Jenny's own .downloads and .staging-* sit in {userData}/runtimes.
  const buildsIn = (root) => {
    if (!plainFolder(root)) return [];
    let names = [];
    try {
      names = fsImpl.readdirSync(root).sort();
    } catch (_error) { /* the root alone */ }
    return [pathApi.join(root, serverName), ...names.filter((name) => !name.startsWith('.')).map((name) => pathApi.join(root, name, serverName))]
      .filter((file) => fileSignature(file) !== '');
  };

  // Every place a trusted build may sit, bundled first, bounded and deduped.
  function candidatePaths() {
    const managed = read(getManaged, null) || {};
    const saved = Object.values(managed.perModel && typeof managed.perModel === 'object' ? managed.perModel : {})
      .map((entry) => (typeof entry?.runtimePath === 'string' ? entry.runtimePath : ''));
    const roots = (Array.isArray(managed.runtimeRoots) ? managed.runtimeRoots : [])
      .filter((root) => typeof root === 'string').slice(0, MAX_RUNTIME_ROOTS);
    const home = String(read(storageRoot, '') || '') || String(read(userDataPath, '') || '');
    const all = [bundledPath(), ...saved];
    for (const root of [home ? pathApi.join(home, 'runtimes') : '', ...roots]) {
      if (root) all.push(...buildsIn(root));
    }
    const seen = new Set();
    const out = [];
    for (const candidate of all) {
      const key = candidate ? keyOf(candidate) : '';
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(candidate);
      if (out.length >= MAX_TRUSTED_BUILDS * 2) break;
    }
    return out;
  }

  async function probeAll() {
    const next = new Map();
    for (const candidate of candidatePaths()) {
      if (next.size >= MAX_TRUSTED_BUILDS) break;
      const key = keyOf(candidate);
      const signature = fileSignature(candidate);
      const failure = failed.get(key);
      if (failure && failure.signature === signature && Date.now() - failure.at < FAILED_RETRY_MS) continue;
      if (!plainBuild(candidate)) continue;
      const known = validated.get(key);
      let result = null;
      try {
        result = await validateImpl(candidate, { fsImpl, platform });
      } catch (_error) { /* a throwing probe fails closed */ }
      if (result && result.ok === true && Number.isSafeInteger(result.build) && result.build > 0) {
        next.set(key, { path: candidate, build: result.build });
        failed.delete(key);
      } else if (!known) {
        failed.set(key, { signature, at: Date.now() });
        while (failed.size > MAX_TRUSTED_BUILDS * 4) failed.delete(failed.keys().next().value);
      }
    }
    validated = next;
    await identifyBuilds();
    // An option id names a build only while it stays trusted (a removed folder retires it).
    for (const [key, id] of [...idByKey]) {
      if (!validated.has(key)) {
        idByKey.delete(key);
        pathById.delete(id);
      }
    }
    return validated.size;
  }

  // Row 262: digests the split build of each trusted build that a reviewed row names by
  // number (the number only picks what to digest), again only when a file changed.
  async function identifyBuilds() {
    const rowBuilds = new Set(compatRows.map((row) => row.build));
    for (const key of [...identities.keys()]) {
      if (!validated.has(key) || !rowBuilds.has(validated.get(key).build)) identities.delete(key);
    }
    for (const [key, entry] of validated) {
      if (!rowBuilds.has(entry.build) || identityFiles.length === 0) continue;
      const files = identityPaths(entry.path);
      const signature = signatureOf(files);
      if (identities.get(key)?.signature === signature) continue;
      const digests = {};
      for (const [index, file] of files.entries()) {
        let digest = '';
        if (fileSignature(file)) {
          try {
            digest = String(await digestImpl(file, fsImpl) || '');
          } catch (_error) { /* unreadable: no identity */ }
        }
        digests[identityFiles[index]] = digest;
      }
      identities.set(key, { signature, digests });
    }
  }

  // 'reads' | 'rejects' | 'unknown' for a trusted build and a model's architecture and
  // projector type: a reviewed row whose build and every file digest match, else unknown.
  function reviewedRow(binaryPath, architecture, projectorType) {
    if (!binaryPath || !architecture || !projectorType) return null;
    const key = keyOf(binaryPath);
    const build = validated.get(key)?.build || 0;
    const identity = identities.get(key);
    if (!build || !identity) return null;
    // JB-318: a file swapped since the last prepare() ends the evidence now, not at the next one.
    if (signatureOf(identityPaths(binaryPath)) !== identity.signature) return null;
    return compatRows.find((item) => item.build === build && item.architecture === architecture
      && item.projectorType === projectorType
      && identityFiles.every((name) => Boolean(identity.digests[name]) && identity.digests[name] === item.sha256?.[name])) || null;
  }

  function projectorVerdict(binaryPath, architecture, projectorType) {
    const row = reviewedRow(binaryPath, architecture, projectorType);
    return row && (row.verdict === 'reads' || row.verdict === 'rejects') ? row.verdict : 'unknown';
  }

  // 'rejects' | 'unknown': whether a reviewed row says this build also cannot parse the
  // model's chat template, so a launch without the projector would fail as well.
  function chatTemplateVerdict({ binaryPath = '', modelPath = '', projectorType = '' } = {}) {
    const row = reviewedRow(binaryPath, architectureOf(modelPath), projectorType);
    return row && row.chatTemplate === 'rejects' ? 'rejects' : 'unknown';
  }

  // The projector's type, cached by its size and time so a replaced file is read again.
  function projectorTypeOf(projectorPath) {
    if (!projectorPath) return '';
    const signature = fileSignature(projectorPath);
    if (!signature) return '';
    const key = keyOf(projectorPath);
    const known = projectorTypes.get(key);
    if (known && known.signature === signature) return known.type;
    const raw = String(read(() => readProjectorType(projectorPath, { fsImpl }), '') || '');
    const type = PROJECTOR_TYPE.test(raw) ? raw.toLowerCase() : '';
    projectorTypes.set(key, { signature, type });
    while (projectorTypes.size > MAX_PROJECTOR_ANSWERS) projectorTypes.delete(projectorTypes.keys().next().value);
    return type;
  }

  // Probes the trusted builds; never throws. Concurrent callers share one run.
  // retryFailed: a user action, so builds whose probe failed are tried again now.
  function prepare({ retryFailed = false } = {}) {
    if (!enabled() || typeof validateImpl !== 'function') {
      validated = new Map();
      return Promise.resolve(0);
    }
    if (retryFailed) failed.clear();
    if (!preparing) {
      preparing = probeAll().catch((error) => {
        log('WARN', 'llama.server.runtime_choice_failed', { code: String(error?.code || 'error').slice(0, 40) });
        return 0;
      }).finally(() => { preparing = null; });
    }
    return preparing;
  }

  const architectureOf = (modelPath) => {
    if (!modelPath) return '';
    const value = String(read(() => readArchitecture(modelPath, { fsImpl }), '') || '');
    return ARCHITECTURE.test(value) ? value.toLowerCase() : '';
  };

  // The newest validated build, other than the bundled one, that answers 'yes'
  // while the bundled build answers 'no'. Null in every other case.
  function chooseForArchitecture(architecture) {
    if (!enabled() || !architecture || validated.size === 0) return null;
    const bundled = bundledPath();
    if (archSupport(bundled, architecture) !== 'no') return null;
    const bundledKey = bundled ? keyOf(bundled) : '';
    const choice = [...validated.values()]
      .filter((entry) => keyOf(entry.path) !== bundledKey && archSupport(entry.path, architecture) === 'yes')
      .sort((a, b) => b.build - a.build || (keyOf(a.path) < keyOf(b.path) ? -1 : 1))[0];
    return choice ? { binaryPath: choice.path, build: choice.build, label: runtimeFolderToken(choice.path, { platform }), architecture, reason: 'architecture' } : null;
  }

  // Row 142 S3 "Get a build" asks two questions before it offers a download:
  // does the bundled build read this architecture, and does any other trusted
  // build (as of the last prepare()) read it.
  const bundledReads = (architecture) => archSupport(bundledPath(), architecture);
  function hasReader(architecture) {
    if (!architecture) return false;
    const bundled = bundledPath();
    const bundledKey = bundled ? keyOf(bundled) : '';
    return [...validated.values()]
      .some((entry) => keyOf(entry.path) !== bundledKey && archSupport(entry.path, architecture) === 'yes');
  }

  // The user's saved runtime folders with the builds the last prepare() found
  // in each (the folder itself or one level down). Only the user's own paths.
  function rootSummary() {
    const managed = read(getManaged, null) || {};
    const roots = (Array.isArray(managed.runtimeRoots) ? managed.runtimeRoots : [])
      .filter((root) => typeof root === 'string' && isLocalAbsolutePath(root, { platform }))
      .slice(0, MAX_RUNTIME_ROOTS);
    return roots.map((root) => {
      const rootKey = keyOf(pathApi.resolve(root));
      const found = [...validated.values()].filter((entry) => {
        const dir = pathApi.dirname(entry.path);
        return keyOf(dir) === rootKey || keyOf(pathApi.dirname(dir)) === rootKey;
      });
      return { path: root, builds: found.length, newest: found.reduce((top, entry) => Math.max(top, entry.build), 0) };
    });
  }

  // Row 262: when the build the architecture alone would run is a reviewed rejecter of the
  // model's projector, the newest trusted build reviewed to read it runs instead. Unknown
  // support on either side keeps the architecture's answer.
  function chooseForPair(architecture, projectorType) {
    const byArchitecture = chooseForArchitecture(architecture);
    if (!enabled() || !projectorType || validated.size === 0) return byArchitecture;
    const base = byArchitecture ? byArchitecture.binaryPath : bundledPath();
    if (projectorVerdict(base, architecture, projectorType) !== 'rejects') return byArchitecture;
    const baseKey = keyOf(base);
    const choice = [...validated.values()]
      .filter((entry) => keyOf(entry.path) !== baseKey && archSupport(entry.path, architecture) !== 'no'
        && projectorVerdict(entry.path, architecture, projectorType) === 'reads')
      .sort((a, b) => b.build - a.build || (keyOf(a.path) < keyOf(b.path) ? -1 : 1))[0];
    return choice
      ? { binaryPath: choice.path, build: choice.build, label: runtimeFolderToken(choice.path, { platform }), architecture, projectorType, reason: 'projector' }
      : byArchitecture;
  }

  // projectorPath: the projector this launch carries ('' for a text launch), resolved by the
  // caller once and shared by the launch, the relaunch check and the options.
  function chooseFor({ modelPath = '', savedRuntimePath = '', projectorPath = '' } = {}) {
    if (savedRuntimePath || !enabled() || validated.size === 0) return null;
    return chooseForPair(architectureOf(modelPath), projectorTypeOf(projectorPath));
  }

  function idFor(binaryPath) {
    const key = keyOf(binaryPath);
    let id = idByKey.get(key);
    if (!id) {
      id = crypto.randomBytes(8).toString('hex');
      idByKey.set(key, id);
      pathById.set(id, binaryPath);
      while (idByKey.size > MAX_IDS) {
        const [oldKey, oldId] = idByKey.entries().next().value;
        idByKey.delete(oldKey);
        pathById.delete(oldId);
      }
    }
    return id;
  }

  // What a model runs on now, and up to three other builds worth offering. A build
  // reviewed to read the model's projector ranks first and a reviewed rejecter is never
  // offered; then reads 'yes' before 'unknown', newest first. Paths never leave main.
  function optionsFor({ modelPath = '', savedRuntimePath = '', projectorPath = '' } = {}) {
    const architecture = architectureOf(modelPath);
    const projectorType = projectorTypeOf(projectorPath);
    const bundled = bundledPath();
    const auto = chooseFor({ modelPath, savedRuntimePath, projectorPath });
    let current = { source: 'bundled', build: validated.get(keyOf(bundled))?.build || 0, label: 'bundled', path: bundled };
    if (savedRuntimePath) {
      current = { source: 'saved', build: validated.get(keyOf(savedRuntimePath))?.build || 0, label: runtimeFolderToken(savedRuntimePath, { platform }), path: savedRuntimePath };
    } else if (auto) {
      current = { source: 'auto', build: auto.build, label: auto.label, path: auto.binaryPath, reason: auto.reason };
    }
    const currentKey = current.path ? keyOf(current.path) : '';
    const rank = { yes: 0, unknown: 1 };
    const projectorRank = { reads: 0, unknown: 1 };
    const verdictOf = (binaryPath) => (projectorType ? projectorVerdict(binaryPath, architecture, projectorType) : 'unknown');
    const candidates = enabled() ? [...validated.values()]
      .filter((entry) => keyOf(entry.path) !== currentKey)
      .map((entry) => ({ entry, reads: archSupport(entry.path, architecture), projector: verdictOf(entry.path) }))
      .filter((item) => item.reads !== 'no' && item.projector !== 'rejects')
      .sort((a, b) => projectorRank[a.projector] - projectorRank[b.projector]
        || rank[a.reads] - rank[b.reads] || b.entry.build - a.entry.build)
      .slice(0, MAX_CANDIDATES)
      .map(({ entry, reads, projector }) => ({
        id: idFor(entry.path), build: entry.build, reads,
        label: keyOf(entry.path) === keyOf(bundled) ? 'bundled' : runtimeFolderToken(entry.path, { platform }),
        ...(projectorType ? { projector } : {}),
      })) : [];
    return {
      architecture,
      ...(projectorType ? { projectorType } : {}),
      current: {
        source: current.source, build: current.build, label: current.label,
        ...(current.reason ? { reason: current.reason } : {}),
        ...(projectorType && current.path ? { projector: verdictOf(current.path) } : {}),
      },
      candidates,
    };
  }

  return {
    prepare,
    chooseFor,
    chooseForArchitecture,
    optionsFor,
    pathForId: (id) => (typeof id === 'string' && pathById.get(id)) || '',
    isTrusted: (binaryPath) => Boolean(binaryPath) && validated.has(keyOf(binaryPath)),
    buildOf: (binaryPath) => (binaryPath && validated.get(keyOf(binaryPath))?.build) || 0,
    isBundled: (binaryPath) => Boolean(binaryPath) && Boolean(bundledPath()) && keyOf(binaryPath) === keyOf(bundledPath()),
    archSupport,
    projectorVerdict,
    chatTemplateVerdict,
    projectorTypeOf,
    catalog,
    bundledReads,
    hasReader,
    rootSummary,
    size: () => validated.size,
  };
}

module.exports = {
  MAX_RUNTIME_ROOTS,
  MAX_TRUSTED_BUILDS,
  PROJECTOR_COMPAT,
  createArchSupport,
  createRuntimeChooser,
};
