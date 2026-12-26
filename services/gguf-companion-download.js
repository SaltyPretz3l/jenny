'use strict';

// Row 140: installs a GGUF chat model's companion files (the MTP drafter and the
// vision projector) beside the model, only when the user asks. Main owns every
// path: the renderer names a model by tag (and the path it shows), and this
// service re-resolves that against a fresh scan, so a path the scan did not list
// is never written to. The folder must be a real local directory whose resolved
// path equals its canonical path (no symlink or junction anywhere above it), it is
// re-checked before the partial file is opened and again before placement, and
// the finished file is linked (or renamed) into place without ever overwriting a
// name. A file is offered only when the launch rules would pick it beside the
// model. One download runs at a time. Logs carry reason codes only, never URLs or paths.
// A model the pinned catalog does not list can be looked up on Hugging Face (Step 5):
// the user names a repo, gguf-companion-lookup.js reads and checks its file list, and a
// found file is offered through the same gates, pinned to the commit and hash Hugging
// Face reported.

const fs = require('fs');
const path = require('path');

const { readGgufHeader } = require('./gguf-header');
const { pairProjector, resolveProjectorPath, splitGgufFiles } = require('./llama-server-gguf-files');
const { findFamily, pickDrafter } = require('./backend/llama-server-acceleration');
const { isLocalAbsolutePath, managedModelKey } = require('./shell-config-engines');
const {
  SAVE_AS, companionDownloadUrl, isSeparateMtpFamily, matchCompanionEntry,
} = require('./gguf-companion-catalog');
const { downloadPinnedHfFile, freeBytes, hashFile } = require('./hf-resumable-download');
const { downloadWithRetry } = require('./hf-download-retry');
const { companionHeaderHints, lookupCompanionFiles } = require('./gguf-companion-lookup');
const { placeVerifiedFile, regularFileSize, removeFileQuietly, samePath } = require('./gguf-place');

const KINDS = Object.freeze(['drafter', 'projector']);
const PARTIAL_SUFFIX = '.jenny-partial';
const HEADROOM_BYTES = 64 * 1024 * 1024;
const HEADER_BUDGET_BYTES = 32 * 1024 * 1024;
const OFFER_MIN_GAIN_PCT = 10;
const MAX_MATCH_CACHE = 128;
const LOOKUP_TTL_MS = 30 * 60 * 1000;
const MAX_LOOKUPS = 32;
// A split model's first file ends in -00001-of-0000N; its projector is named for the whole model.
const SHARD_SUFFIX = /[-_.\s]\d{5}-of-\d{5}$/i;

function companionError(reason) {
  return Object.assign(new Error(reason), { reason });
}

function familyFor(names, accelerationCatalog) {
  for (const name of names) {
    const family = findFamily(String(name || '').replace(/\.gguf$/i, ''), accelerationCatalog);
    if (family) return family;
  }
  return null;
}

function familyById(id, accelerationCatalog) {
  const families = Array.isArray(accelerationCatalog?.families) ? accelerationCatalog.families : [];
  return id ? families.find((entry) => entry?.family === id) || null : null;
}

function createGgufCompanionService({
  scanLocalGgufs,
  getCatalog,
  getAccelerationCatalog,
  isEnabled = () => true,
  isLocalOnly = () => false,
  download = downloadPinnedHfFile,
  // Waits before the 2nd and 3rd attempt at a file that stalled or dropped; tests pass short ones.
  retryDelaysMs,
  lookupFiles = lookupCompanionFiles,
  now = Date.now,
  readHeader = readGgufHeader,
  fsImpl = fs,
  statfsImpl = fs.promises.statfs,
  fetchImpl = globalThis.fetch,
  platform = process.platform,
  logger = null,
} = {}) {
  if (typeof scanLocalGgufs !== 'function' || typeof getCatalog !== 'function') {
    throw new TypeError('createGgufCompanionService requires scanLocalGgufs and getCatalog.');
  }
  let operation = null; // { key, kind, tag, entry, controller, receivedBytes, totalBytes, promise }
  const failures = new Map(); // `${key}\n${kind}` -> reason
  const matchCache = new Map();
  // entry key -> { at, drafter, projector }, each kind { repo, reason, file } from the last lookup.
  const lookups = new Map();
  let lookupController = null;

  const log = (event, fields) => {
    try { logger?.info?.(`gguf_companion.${event}`, fields); } catch (_error) { /* logging never fails a download */ }
  };

  const entryKey = (entry) => `${managedModelKey(entry.tag)}\n${path.resolve(entry.dir, entry.mainGguf)}`;
  const failureKey = (key, kind) => `${key}\n${kind}`;

  // The scan entry for this tag; with a path, the entry whose main file IS that path.
  async function resolveEntry({ tag, modelPath } = {}) {
    const key = managedModelKey(String(tag || ''));
    if (!key) return null;
    const wanted = String(modelPath || '').trim();
    // While this model downloads, the 1 s status poll reuses the entry install
    // resolved instead of scanning every GGUF folder; the scan resumes once it ends.
    const held = operation?.entry;
    if (held && managedModelKey(held.tag) === key
      && (!wanted || samePath(path.join(held.dir, held.mainGguf), wanted, platform))) return held;
    const entries = await scanLocalGgufs();
    const forTag = (Array.isArray(entries) ? entries : [])
      .filter((entry) => entry && managedModelKey(entry.tag) === key && entry.dir && entry.mainGguf);
    if (!wanted) return forTag[0] || null;
    return forTag.find((entry) => samePath(path.join(entry.dir, entry.mainGguf), wanted, platform)) || null;
  }

  // The header's catalog match and lookup hints, cached by (path, size, mtime) so a poll
  // never re-reads a 10 MB header.
  function headerFacts(entry, catalog) {
    const filePath = path.join(entry.dir, entry.mainGguf);
    let stamp = '';
    try {
      const info = fsImpl.lstatSync(filePath);
      stamp = `${info.size}:${info.mtimeMs}`;
    } catch (_error) { /* unreadable: match by file name only */ }
    const cacheKey = `${path.resolve(filePath)}\n${stamp}`;
    if (matchCache.has(cacheKey)) return matchCache.get(cacheKey);
    let header = null;
    if (stamp) {
      try {
        header = readHeader(filePath, { maxBytes: HEADER_BUDGET_BYTES, fsImpl });
      } catch (_error) { header = null; }
    }
    const facts = {
      match: matchCompanionEntry({ header, fileName: entry.mainGguf }, catalog) || null,
      ...companionHeaderHints(header),
    };
    matchCache.set(cacheKey, facts);
    while (matchCache.size > MAX_MATCH_CACHE) matchCache.delete(matchCache.keys().next().value);
    return facts;
  }

  // The folder a companion may be written into, or a thrown `folder_rejected`.
  function assertFolder(dir) {
    if (!isLocalAbsolutePath(dir, { platform })) throw companionError('folder_rejected');
    let info;
    let real;
    try {
      info = fsImpl.lstatSync(dir);
      real = (fsImpl.realpathSync.native || fsImpl.realpathSync)(dir);
    } catch (_error) {
      throw companionError('folder_rejected');
    }
    if (!info.isDirectory() || info.isSymbolicLink() || !samePath(real, dir, platform)) {
      throw companionError('folder_rejected');
    }
    return path.resolve(dir);
  }

  function targetPaths(dir, saveAs) {
    if (!SAVE_AS.test(String(saveAs || ''))) throw companionError('folder_rejected');
    const finalPath = path.join(dir, saveAs);
    if (!samePath(path.dirname(finalPath), dir, platform) || path.basename(finalPath) !== saveAs) {
      throw companionError('folder_rejected');
    }
    return { finalPath, partialPath: `${finalPath}${PARTIAL_SUFFIX}` };
  }

  const fileSize = (filePath) => regularFileSize(fsImpl, filePath);

  // Unknown free space does not block: the download's own check decides.
  async function spaceFor(dir, needed) {
    const free = await freeBytes(statfsImpl, dir);
    return { ok: free === null || !Number.isFinite(free) || free >= needed, freeBytes: free };
  }

  // Would the launch rules pick `saveAs` beside this model once it is there? A fine-tune
  // beside other models' drafters or projectors may not be: offering it would download
  // a file that is never used.
  function wouldUse(kind, dir, entry, saveAs) {
    let names;
    try {
      names = fsImpl.readdirSync(dir);
    } catch (_error) {
      return false;
    }
    const files = splitGgufFiles(names.includes(saveAs) ? names : [...names, saveAs]);
    if (kind === 'drafter') return pickDrafter(files.drafters, entry.mainGguf) === saveAs;
    return path.basename(pairProjector(dir, entry.mainGguf, files)) === saveAs;
  }

  const driveOf = (dir) => {
    const root = path.parse(path.resolve(dir)).root;
    return platform === 'win32' ? root.replace(/[\\/]+$/, '') : root;
  };

  // The last lookup for this entry, or null once it is older than the TTL (never while
  // this entry downloads: a large found file on a slow link can outlast it).
  function liveLookup(key) {
    const record = lookups.get(key);
    if (record && (now() - record.at <= LOOKUP_TTL_MS || operation?.key === key)) return record;
    lookups.delete(key);
    return null;
  }

  // Why a lookup cannot run for this entry now, or '' when it can.
  function lookupBlocked(entry) {
    if (!isEnabled()) return 'disabled';
    if (entry.source === 'ollama' || entry.ollamaBlob === true) return 'ollama_copy';
    if (isLocalOnly()) return 'local_only';
    try {
      assertFolder(entry.dir);
    } catch (error) {
      return error.reason || 'folder_rejected';
    }
    return '';
  }

  // The name a found file is saved under: the first that is a plain name of the right kind,
  // free beside the model, and picked by the launch rules there. A projector prefers a name
  // that names the model, so a generic "mmproj-F16.gguf" does not land in a mixed folder.
  function chooseSaveAs(kind, dir, entry, remoteName, basename) {
    const stem = String(entry.mainGguf).replace(/\.gguf$/i, '');
    const names = kind === 'drafter'
      ? [remoteName, `mtp-${stem}.gguf`]
      : [basename && `mmproj-${basename}-F16.gguf`, `mmproj-${stem.replace(SHARD_SUFFIX, '')}-F16.gguf`, remoteName];
    for (const name of names) {
      if (!name || !SAVE_AS.test(name)) continue;
      const split = splitGgufFiles([name]);
      if (!(kind === 'drafter' ? split.drafters : split.projectors).includes(name)) continue;
      let paths;
      try {
        paths = targetPaths(dir, name);
      } catch (_error) {
        continue;
      }
      if (fileSize(paths.finalPath) === 0 && wouldUse(kind, dir, entry, name)) return name;
    }
    return '';
  }

  // The file a row offers: the catalog's pin, else the one the last lookup found.
  function fileFor(kind, match, record) {
    return match?.entry?.[kind] || record?.[kind]?.file || null;
  }

  // Everything about one kind for one entry: the row's state and the pinned file.
  async function describeKind(kind, entry, ctx) {
    const { match, family, key } = ctx;
    const file = ctx.files[kind];
    const fromHub = file?.source === 'huggingface';
    const base = {
      state: 'unavailable', reason: '', fileName: '', bytes: file?.bytes || 0, vramMb: file?.vramMb || 0,
      gainOverBuiltInPct: null, vramOverBuiltInMb: null, fineTune: Boolean(match?.fineTune) && !fromHub,
      baseName: fromHub ? '' : String(match?.baseName || ''), neededBytes: 0, freeBytes: null, drive: '',
      source: fromHub ? 'huggingface' : 'catalog', repo: fromHub ? file.repo : '',
    };
    const embedded = Number.isInteger(entry.embeddedMtpLayers) && entry.embeddedMtpLayers > 0;
    if (kind === 'drafter') {
      // The row exists for a family that drafts with a separate file, named by the tag or file, or by
      // the catalog entry the header matched (a fine-tune with its own name).
      if (!isSeparateMtpFamily(family) && !isSeparateMtpFamily(familyById(match?.entry?.family, ctx.acceleration))) return null;
      if (entry.drafterGguf) return { ...base, state: 'installed', fileName: String(entry.drafterGguf) };
    } else {
      if (entry.mmproj) {
        const projector = resolveProjectorPath({ modelPath: path.join(entry.dir, entry.mainGguf), fsImpl });
        return { ...base, state: 'installed', fileName: projector ? path.basename(projector) : '' };
      }
    }
    if (operation && operation.key === key && operation.kind === kind) {
      return { ...base, state: 'downloading', fileName: file?.saveAs || '' };
    }
    // A built-in head: MTP already runs. Offer the drafter only when it was measured faster.
    const offerOverHead = kind === 'drafter' && embedded;
    const gain = Number(file?.gainOverBuiltInPct);
    const offerable = !offerOverHead || (Number.isFinite(gain) && gain >= OFFER_MIN_GAIN_PCT);
    const embeddedState = (offer) => ({
      ...base, state: 'embedded', reason: '',
      gainOverBuiltInPct: offer ? gain : null,
      vramOverBuiltInMb: offer && Number.isInteger(file?.vramOverBuiltInMb) ? file.vramOverBuiltInMb : null,
    });
    const blocked = (reason, extra = {}) => (offerOverHead ? embeddedState(false) : { ...base, reason, ...extra });
    if (!file) {
      // Nothing pinned or found: the lookup, where one can run. A model with no known
      // projector gets a Vision row only when its header suggests a repo or it was looked
      // up; a gate then greys the row with its reason, as it does the Drafter row.
      if (offerOverHead) return embeddedState(false);
      const looked = ctx.lookup?.[kind] || null;
      if (kind === 'projector' && !(ctx.facts.candidateRepo || looked)) return null;
      const blockedBy = lookupBlocked(entry);
      if (blockedBy) return blocked(blockedBy);
      return {
        ...base, state: 'lookup', reason: looked ? looked.reason || 'lookup_none' : '',
        repo: looked ? looked.repo : ctx.facts.candidateRepo,
      };
    }
    if (!isEnabled()) return blocked('disabled');
    if (entry.source === 'ollama' || entry.ollamaBlob === true) return blocked('ollama_copy');
    if (!offerable) return embeddedState(false);
    if (isLocalOnly()) return blocked('local_only');
    let dir;
    let paths;
    try {
      dir = assertFolder(entry.dir);
      paths = targetPaths(dir, file.saveAs);
    } catch (error) {
      return blocked(error.reason || 'folder_rejected');
    }
    if (!wouldUse(kind, dir, entry, file.saveAs)) return blocked('not_paired');
    // Not reported installed, yet something holds the name: never replaced.
    if (fileSize(paths.finalPath) !== 0) return blocked('name_taken');
    const partial = fileSize(paths.partialPath);
    if (partial < 0) return blocked('folder_rejected');
    const neededBytes = Math.max(0, file.bytes - partial) + HEADROOM_BYTES;
    const space = await spaceFor(dir, neededBytes);
    if (!space.ok) {
      return blocked('insufficient_space', { neededBytes: neededBytes - HEADROOM_BYTES, freeBytes: space.freeBytes, drive: driveOf(dir) });
    }
    if (operation) return blocked('busy');
    const failure = failures.get(failureKey(key, kind));
    const offered = offerOverHead ? embeddedState(true) : { ...base, state: 'available' };
    return failure ? { ...offered, state: 'failed', reason: failure } : { ...offered, fileName: file.saveAs };
  }

  async function snapshot(payload) {
    const entry = await resolveEntry(payload);
    if (!entry) return { entry: null };
    const catalog = getCatalog() || { entries: [] };
    const acceleration = typeof getAccelerationCatalog === 'function' ? getAccelerationCatalog() : null;
    const facts = headerFacts(entry, catalog);
    const { match } = facts;
    const family = familyFor([entry.tag, entry.mainGguf], acceleration);
    const key = entryKey(entry);
    const lookup = liveLookup(key);
    const files = { drafter: fileFor('drafter', match, lookup), projector: fileFor('projector', match, lookup) };
    const ctx = { match, facts, family, acceleration, key, lookup, files };
    const rows = {};
    for (const kind of KINDS) rows[kind] = await describeKind(kind, entry, ctx);
    return { entry, ctx, rows };
  }

  async function status(payload = {}) {
    const snap = await snapshot(payload);
    if (!snap.entry) return { ok: false, reason: 'unknown_model' };
    return {
      ok: true,
      drafter: snap.rows.drafter,
      projector: snap.rows.projector,
      download: operation ? {
        kind: operation.kind, tag: operation.tag,
        receivedBytes: operation.receivedBytes, totalBytes: operation.totalBytes,
      } : null,
    };
  }

  // Link the verified partial to its final name; never overwrite. An identical
  // file already there counts as installed. A cancel that lands after the last
  // byte still wins: the checked partial stays for the next try.
  async function place(dir, file, paths, signal) {
    if (signal?.aborted) throw companionError('cancelled');
    assertFolder(dir);
    const existing = fileSize(paths.finalPath);
    if (existing < 0) throw companionError('name_taken');
    if (existing > 0) {
      const same = existing === file.bytes && await hashFile(fsImpl, paths.finalPath) === file.sha256;
      removeFileQuietly(fsImpl, paths.partialPath);
      if (!same) throw companionError('name_taken');
      return;
    }
    placeVerifiedFile(fsImpl, paths.partialPath, paths.finalPath);
  }

  async function run(op, dir, file, paths) {
    let reason = '';
    let wentLocalOnly = false;
    try {
      assertFolder(dir);
      const result = await downloadWithRetry(download, {
        url: companionDownloadUrl(file),
        partialPath: paths.partialPath,
        bytes: file.bytes,
        sha256: file.sha256,
        fetchImpl, fsImpl, statfsImpl,
        signal: op.controller.signal,
        beforeOpen: () => assertFolder(dir),
        onProgress: ({ receivedBytes, totalBytes }) => {
          op.receivedBytes = Number(receivedBytes) || 0;
          op.totalBytes = Number(totalBytes) || file.bytes;
        },
      }, {
        delaysMs: retryDelaysMs,
        signal: op.controller.signal,
        // Local only turned on during the wait: no further request to Hugging Face.
        beforeRetry: () => {
          if (!isLocalOnly()) return;
          wentLocalOnly = true;
          op.controller.abort();
        },
        onRetry: (fields) => log('retry', { kind: op.kind, ...fields }),
      });
      if (!result?.ok) throw companionError(String(result?.reason || 'download_failed'));
      await place(dir, file, paths, op.controller.signal);
    } catch (error) {
      reason = typeof error?.reason === 'string' ? error.reason : 'download_failed';
    }
    if (wentLocalOnly && reason) reason = 'local_only';
    if (operation === op) operation = null;
    if (reason && reason !== 'cancelled') failures.set(failureKey(op.key, op.kind), reason);
    else failures.delete(failureKey(op.key, op.kind));
    log(reason ? 'download_failed' : 'installed', { kind: op.kind, reason: reason || 'ok' });
    return reason ? { ok: false, reason } : { ok: true };
  }

  async function install(payload = {}) {
    const kind = String(payload.kind || '');
    if (!KINDS.includes(kind)) return { ok: false, reason: 'invalid_kind' };
    if (operation) return { ok: false, reason: 'busy' };
    const snap = await snapshot(payload);
    if (!snap.entry) return { ok: false, reason: 'unknown_model' };
    const row = snap.rows[kind];
    const offered = row && (row.state === 'available' || row.state === 'failed'
      || (row.state === 'embedded' && row.gainOverBuiltInPct !== null));
    if (!offered) return { ok: false, reason: row?.reason || (row ? `not_offered_${row.state}` : 'not_applicable') };
    if (operation) return { ok: false, reason: 'busy' }; // a second install raced the scan
    const file = snap.ctx.files[kind];
    let dir;
    let paths;
    try {
      dir = assertFolder(snap.entry.dir);
      paths = targetPaths(dir, file.saveAs);
    } catch (error) {
      return { ok: false, reason: error.reason || 'folder_rejected' };
    }
    const op = {
      key: snap.ctx.key, kind, tag: String(snap.entry.tag), entry: snap.entry, controller: new AbortController(),
      receivedBytes: Math.max(0, fileSize(paths.partialPath)), totalBytes: file.bytes, promise: null,
    };
    operation = op;
    failures.delete(failureKey(op.key, kind));
    log('started', { kind });
    op.promise = run(op, dir, file, paths);
    return { ok: true };
  }

  // Step 5: asks Hugging Face what `repo` holds for this model. Only for a kind the catalog
  // does not pin, with no file beside the model yet, and only when a download could run.
  // The newest lookup wins; the answer is kept per model for the TTL and fills the other
  // kind too when that one has nothing found yet.
  async function lookup(payload = {}) {
    const kind = String(payload.kind || '');
    if (!KINDS.includes(kind)) return { ok: false, reason: 'invalid_kind' };
    // Claimed before the scan, so the newer click wins whichever scan finishes first.
    lookupController?.abort();
    const controller = new AbortController();
    lookupController = controller;
    const release = () => { if (lookupController === controller) lookupController = null; };
    const snap = await snapshot(payload);
    if (controller.signal.aborted) return { ok: false, reason: 'superseded' };
    if (!snap.entry) { release(); return { ok: false, reason: 'unknown_model' }; }
    const row = snap.rows[kind];
    let refused;
    if (snap.ctx.match?.entry?.[kind]) refused = 'in_catalog';
    else if (kind === 'drafter' && !row) refused = 'not_applicable';
    else if (row && ['installed', 'downloading', 'embedded'].includes(row.state)) refused = `not_offered_${row.state}`;
    else refused = lookupBlocked(snap.entry);
    if (refused) { release(); return { ok: false, reason: refused }; }
    const answer = await lookupFiles(String(payload.repo || ''), { fetchImpl, signal: controller.signal });
    release();
    if (controller.signal.aborted) return { ok: false, reason: 'superseded' };
    if (!answer?.ok && (answer?.reason === 'invalid_repo' || !answer?.repo)) {
      return { ok: false, reason: String(answer?.reason || 'lookup_failed') };
    }
    const dir = path.resolve(snap.entry.dir);
    const resultFor = (k) => {
      if (!answer.ok) return { repo: answer.repo, reason: answer.reason, file: null };
      const remote = answer[k];
      if (!remote) return { repo: answer.repo, reason: 'lookup_none', file: null };
      const saveAs = chooseSaveAs(k, dir, snap.entry, remote.name, snap.ctx.facts.basename);
      if (!saveAs) return { repo: answer.repo, reason: 'not_paired', file: null };
      return {
        repo: answer.repo, reason: '',
        file: Object.freeze({
          repo: remote.repo, revision: remote.revision, repoPath: remote.repoPath,
          saveAs, bytes: remote.bytes, sha256: remote.sha256, vramMb: 0, source: 'huggingface',
        }),
      };
    };
    const previous = snap.ctx.lookup || {};
    const record = { at: now(), drafter: previous.drafter, projector: previous.projector };
    for (const k of KINDS) {
      if (snap.ctx.match?.entry?.[k]) continue;
      const result = resultFor(k);
      // The asked kind always takes the answer; the other kind only gains a found file.
      if (k !== kind && (previous[k]?.file || !result.file)) continue;
      record[k] = result;
      failures.delete(failureKey(snap.ctx.key, k));
    }
    lookups.delete(snap.ctx.key);
    lookups.set(snap.ctx.key, record);
    while (lookups.size > MAX_LOOKUPS) lookups.delete(lookups.keys().next().value);
    const mine = record[kind];
    log('lookup', { kind, reason: mine.reason || 'found' });
    return answer.ok ? { ok: true, found: Boolean(mine.file) } : { ok: false, reason: mine.reason };
  }

  function cancel() {
    if (operation) operation.controller.abort();
    return { ok: true };
  }

  // Tests await the running download through this.
  const whenIdle = () => (operation?.promise || Promise.resolve(null));

  return { status, install, lookup, cancel, whenIdle };
}

module.exports = {
  createGgufCompanionService,
  PARTIAL_SUFFIX,
};
