'use strict';

// Row 205 C4: downloads one GGUF version of a public Hugging Face repo into Jenny's
// models folder, as "<owner>-<repo>-<version>/", and saves it as a llama-server
// model. Shaped like services/gguf-companion-download.js: one job at a time, status
// polled, cancel keeps the partial files so the next start resumes. Main owns every
// name, size, hash and URL: they come from main's own last listing of the repo
// (services/hf-gguf-repo.js), never from the renderer. Each file goes through
// downloadPinnedHfFile (pinned size and SHA-256, Hugging Face storage redirects
// only) from the commit the listing was read at, under "<name>.jenny-partial", then is
// linked to its final name without replacing a file. A small "<name>.jenny-verified"
// marker beside the placed file (the SHA-256 and size it was verified against) lets a
// restart trust it without reading it again; a file without a valid marker is hashed.
// The files gather in a ".jenny-hf-<folder>" staging folder, which the Library scan
// skips, and the folder takes its real name only once every file is verified and the
// markers are gone: a half-downloaded model is never listed, and the finished folder
// holds model files only. The folder must be a real directory
// directly inside the models folder (no link or junction), checked before each partial
// opens and before each placement. Nothing is contacted while Local only is on, and
// turning it on stops a running download. Logs carry reason codes only.

const fs = require('fs');
const path = require('path');

const { downloadPinnedHfFile, freeBytes, hashFile } = require('./hf-resumable-download');
const { downloadWithRetry } = require('./hf-download-retry');
const { fileUrl, isSafeFileName, parseHfAddress } = require('./hf-gguf-repo');
const { placeVerifiedFile, regularFileSize, removeFileQuietly, samePath } = require('./gguf-place');

const PARTIAL_SUFFIX = '.jenny-partial';
const MARKER_SUFFIX = '.jenny-verified';
const MAX_MARKER_BYTES = 512;
const OLLAMA_CHECK_MS = 1500;
const STAGING_PREFIX = '.jenny-hf-';
const HEADROOM_BYTES = 64 * 1024 * 1024;
const VERSION_ID = /^[A-Za-z0-9._-]{1,96}$/;
const FOLDER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const REASON = /^[a-z][a-z0-9_]{0,79}$/;
// Known duplicates of renderer/shell/model-library/model-library-sources.js (libraryTagFromPath and the
// ids main anchors to another engine), so the saved entry has the tag "Add GGUF file" would give it.
const SHARD_SUFFIX = /-\d{5}-of-\d{5}$/i;
const ENGINE_ANCHORED_TAG = /^(?:mock|replay|gpt-5(?:[.:-]|$)|gpt-6-astra$)/;

function downloadError(reason) {
  return Object.assign(new Error(reason), { reason });
}

// "Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf" -> "qwen4-35b-a3b-ud-q4_k_xl", or '' when unusable.
function libraryTag(fileName) {
  const tag = String(fileName || '')
    .replace(/\.gguf$/i, '')
    .replace(SHARD_SUFFIX, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '');
  return !tag || ENGINE_ANCHORED_TAG.test(tag) || tag.length > 128 ? '' : tag;
}

const IDLE = Object.freeze({ state: 'idle', repo: '', versionId: '', receivedBytes: 0, totalBytes: 0, reason: '', modelTag: '' });

function createHfGgufDownloadService({
  lister,
  getModelsRoot,
  saveModel,
  isLocalOnly = () => false,
  isSavedName = () => false,
  isLibraryFull = () => false,
  // A model Ollama already serves under this tag; a slow or failing answer counts as "not taken".
  isOllamaName = () => false,
  ollamaCheckMs = OLLAMA_CHECK_MS,
  download = downloadPinnedHfFile,
  // Waits before the 2nd and 3rd attempt at a file that stalled or dropped; tests pass short ones.
  retryDelaysMs,
  fsImpl = fs,
  statfsImpl = fs.promises.statfs,
  fetchImpl = globalThis.fetch,
  platform = process.platform,
  logger = null,
  onStatusChange = null,
} = {}) {
  if (typeof lister?.listing !== 'function' || typeof lister?.list !== 'function'
    || typeof getModelsRoot !== 'function' || typeof saveModel !== 'function') {
    throw new TypeError('createHfGgufDownloadService requires lister, getModelsRoot and saveModel.');
  }
  let job = null; // { repo, revision, versionId, controller, received: number[], totalBytes, promise }
  let view = IDLE;
  let lastNotifyAt = 0;

  const emitStatus = (force = false) => {
    if (typeof onStatusChange !== 'function') return;
    const now = Date.now();
    if (!force && (now - lastNotifyAt) < 250) return;
    lastNotifyAt = now;
    try {
      onStatusChange(status());
    } catch (_error) { /* listeners never break a download */ }
  };

  const log = (event, fields) => {
    try {
      if (typeof logger === 'function') logger(event === 'failed' ? 'WARN' : 'INFO', `hf_gguf_download.${event}`, fields);
      else logger?.info?.(`hf_gguf_download.${event}`, fields);
    } catch (_error) { /* logging never fails a download */ }
  };

  const sizeOf = (filePath) => regularFileSize(fsImpl, filePath);
  const realpath = (value) => (fsImpl.realpathSync.native || fsImpl.realpathSync)(value);

  // The version folder, or a thrown `folder_rejected`: a real directory (not a link or
  // junction) whose canonical path is itself, directly inside the real models folder.
  function assertFolder(dir, realRoot) {
    let info;
    let real;
    try {
      info = fsImpl.lstatSync(dir);
      real = realpath(dir);
    } catch (_error) {
      throw downloadError('folder_rejected');
    }
    if (!info.isDirectory() || info.isSymbolicLink() || !samePath(real, dir, platform) || !samePath(path.dirname(real), realRoot, platform)) {
      throw downloadError('folder_rejected');
    }
  }

  function prepareFolder(finalName) {
    const root = String(getModelsRoot() || '');
    // The name gets the file-name checks too (no Windows device name before its first dot).
    if (!root || !path.isAbsolute(root) || !FOLDER_NAME.test(finalName) || finalName.endsWith('.')
      || !isSafeFileName(`${finalName}.gguf`)) {
      throw downloadError('folder_rejected');
    }
    const folderName = `${STAGING_PREFIX}${finalName}`;
    let realRoot;
    try {
      fsImpl.mkdirSync(root, { recursive: true });
      realRoot = realpath(root);
      if (!fsImpl.statSync(realRoot).isDirectory()) throw downloadError('folder_rejected');
    } catch (_error) {
      throw downloadError('folder_rejected');
    }
    const dir = path.join(realRoot, folderName);
    const finalDir = path.join(realRoot, finalName);
    if (!samePath(path.dirname(dir), realRoot, platform) || path.basename(dir) !== folderName) throw downloadError('folder_rejected');
    // A folder of that name is a finished download (or the owner's own): the Library already lists it.
    if (sizeOf(finalDir) !== 0) throw downloadError('exists');
    let exists = true;
    try {
      fsImpl.lstatSync(dir);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw downloadError('folder_rejected');
      exists = false;
    }
    if (!exists) {
      try { fsImpl.mkdirSync(dir); } catch (_error) { throw downloadError('folder_rejected'); }
    }
    assertFolder(dir, realRoot);
    return { dir, finalDir, realRoot, created: !exists };
  }

  // The verified partial under its final name, never replacing a file (as the companion service does).
  const place = (file) => placeVerifiedFile(fsImpl, file.partialPath, file.finalPath);

  // The marker beside a placed file: { sha256, bytes } as it was verified. Only a marker that is a
  // small regular file naming this listing's hash and size counts; anything else is "not verified".
  const markerPath = (file) => `${file.finalPath}${MARKER_SUFFIX}`;
  function hasMarker(file) {
    try {
      const size = sizeOf(markerPath(file));
      if (size <= 0 || size > MAX_MARKER_BYTES) return false;
      const marker = JSON.parse(fsImpl.readFileSync(markerPath(file), 'utf8'));
      return marker?.sha256 === file.sha256 && marker?.bytes === file.bytes;
    } catch (_error) {
      return false;
    }
  }
  function writeMarker(file) {
    removeFileQuietly(fsImpl, markerPath(file));
    try {
      // 'wx' never follows a link or replaces a file; a marker that cannot be written only costs a re-hash.
      fsImpl.writeFileSync(markerPath(file), JSON.stringify({ sha256: file.sha256, bytes: file.bytes }), { flag: 'wx', mode: 0o600 });
    } catch (_error) { /* the file is placed and verified either way */ }
  }

  // "Is this tag one Ollama already serves?", bounded: a daemon that is down or slow is "not taken".
  async function ollamaServes(tag) {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => isOllamaName(tag)).then(Boolean, () => false),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), ollamaCheckMs); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  // The files of one listed version, checked again here: safe names, unique, pinned.
  function versionFiles(version) {
    const files = Array.isArray(version?.files) ? version.files : [];
    const seen = new Set();
    const checked = [];
    for (const file of files) {
      const name = String(file?.name || '');
      const key = name.toLowerCase();
      if (!isSafeFileName(name) || seen.has(key) || typeof file.path !== 'string' || !file.path
        || !Number.isSafeInteger(file.bytes) || file.bytes <= 0) return null;
      seen.add(key);
      checked.push({ path: file.path, name, bytes: file.bytes, sha256: String(file.sha256 || '') });
    }
    return checked.length > 0 ? checked : null;
  }

  async function run(current, files, { dir, finalDir, realRoot }, tag) {
    const { controller } = current;
    // Local only turned on while this runs stops it at the next progress tick or file.
    let wentLocalOnly = false;
    const stopIfLocalOnly = () => {
      if (wentLocalOnly || !isLocalOnly()) return;
      wentLocalOnly = true;
      controller.abort();
    };
    let reason = '';
    let modelTag = '';
    try {
      for (let index = 0; index < files.length; index += 1) {
        const file = files[index];
        stopIfLocalOnly();
        if (controller.signal.aborted) throw downloadError('cancelled');
        assertFolder(dir, realRoot);
        if (sizeOf(file.finalPath) === file.bytes) {
          // A file an earlier attempt finished and placed: kept when its marker says it was verified
          // against this listing, else only when it is the pinned file.
          if (!hasMarker(file)) {
            if (await hashFile(fsImpl, file.finalPath, controller) !== file.sha256) {
              removeFileQuietly(fsImpl, markerPath(file));
              throw downloadError('name_taken');
            }
            writeMarker(file);
          }
          current.received[index] = file.bytes;
          continue;
        }
        const result = await downloadWithRetry(download, {
          url: fileUrl(current.repo, file.path, current.revision),
          partialPath: file.partialPath,
          bytes: file.bytes,
          sha256: file.sha256,
          fetchImpl, fsImpl, statfsImpl,
          signal: controller.signal,
          beforeOpen: () => assertFolder(dir, realRoot),
          onProgress: ({ receivedBytes }) => {
            stopIfLocalOnly();
            current.received[index] = Math.min(file.bytes, Math.max(0, Number(receivedBytes) || 0));
            emitStatus(false);
          },
        }, {
          delaysMs: retryDelaysMs,
          signal: controller.signal,
          beforeRetry: stopIfLocalOnly,
          onRetry: (fields) => log('retry', fields),
        });
        if (!result?.ok) throw downloadError(String(result?.reason || 'download_failed'));
        if (controller.signal.aborted) throw downloadError('cancelled');
        assertFolder(dir, realRoot);
        place(file);
        writeMarker(file);
        current.received[index] = file.bytes;
      }
      if (controller.signal.aborted) throw downloadError('cancelled');
      // Every file is verified: the folder takes its real name, and only now can the scan see it.
      assertFolder(dir, realRoot);
      if (sizeOf(finalDir) !== 0) throw downloadError('exists');
      for (const file of files) removeFileQuietly(fsImpl, markerPath(file));
      try {
        fsImpl.renameSync(dir, finalDir);
      } catch (error) {
        for (const file of files) writeMarker(file); // the next attempt need not hash them again
        throw error;
      }
      const saved = await saveModel({
        modelPath: path.join(finalDir, files[0].name), dir: finalDir, tag, repo: current.repo, versionId: current.versionId,
      });
      if (!saved?.ok) throw downloadError(String(saved?.reason || 'save_failed'));
      modelTag = typeof saved.modelTag === 'string' && saved.modelTag ? saved.modelTag : tag;
    } catch (error) {
      reason = typeof error?.reason === 'string' && REASON.test(error.reason) ? error.reason
        : controller.signal.aborted ? 'cancelled' : 'download_failed';
    }
    if (wentLocalOnly && reason) reason = 'local_only';
    const receivedBytes = current.received.reduce((sum, bytes) => sum + bytes, 0);
    const state = !reason ? 'done' : reason === 'cancelled' ? 'cancelled' : 'failed';
    view = {
      state, repo: current.repo, versionId: current.versionId, receivedBytes, totalBytes: current.totalBytes,
      reason: state === 'failed' ? reason : '', modelTag,
    };
    if (job === current) job = null;
    log(state === 'done' ? 'done' : state, { reason: reason || 'ok', files: files.length });
    emitStatus(true);
    return state === 'done' ? { ok: true } : { ok: false, reason };
  }

  async function start(payload = {}) {
    const source = payload && typeof payload === 'object' ? payload : {};
    const parsed = typeof source.repo === 'string' ? parseHfAddress(source.repo) : null;
    if (!parsed) return { ok: false, reason: 'invalid_repo' };
    if (isLocalOnly()) return { ok: false, reason: 'local_only' };
    if (job) return { ok: false, reason: 'busy' };
    const versionId = typeof source.versionId === 'string' ? source.versionId : '';
    if (!VERSION_ID.test(versionId)) return { ok: false, reason: 'unknown_version' };
    let record = lister.listing(parsed.repo);
    if (!record) {
      const listed = await lister.list(parsed.repo);
      if (!listed?.ok) return { ok: false, reason: REASON.test(String(listed?.reason || '')) ? listed.reason : 'network' };
      record = lister.listing(parsed.repo);
    }
    if (job) return { ok: false, reason: 'busy' };
    const version = (Array.isArray(record?.versions) ? record.versions : []).find((entry) => entry?.id === versionId);
    if (!version) return { ok: false, reason: 'unknown_version' };
    const listed = versionFiles(version);
    if (!listed) return { ok: false, reason: 'unknown_version' };
    if (listed.some((file) => !SHA256.test(file.sha256))) return { ok: false, reason: 'no_checksum' };
    const repo = String(record.repo || parsed.repo);
    const tag = libraryTag(listed[0].name);
    if (!tag) return { ok: false, reason: 'unknown_version' };
    let taken;
    try { taken = Boolean(isSavedName(tag)); } catch (_error) { taken = true; }
    if (taken) return { ok: false, reason: 'exists' };
    if (await ollamaServes(tag)) return { ok: false, reason: 'exists' };
    // Checked before the first byte, not after a 35 GB download.
    let full;
    try { full = Boolean(isLibraryFull()); } catch (_error) { full = true; }
    if (full) return { ok: false, reason: 'library_full' };
    let folder;
    try {
      folder = prepareFolder(`${repo.replace('/', '-')}-${versionId}`);
    } catch (error) {
      return { ok: false, reason: error?.reason || 'folder_rejected' };
    }
    const files = listed.map((file) => {
      const finalPath = path.join(folder.dir, file.name);
      return { ...file, finalPath, partialPath: `${finalPath}${PARTIAL_SUFFIX}` };
    });
    // A refusal leaves no empty folder of its own behind.
    const refuse = (result) => {
      if (folder.created) {
        try { fsImpl.rmdirSync(folder.dir); } catch (_error) { /* not empty or gone: leave it */ }
      }
      return result;
    };
    const received = [];
    let needBytes = 0;
    for (const file of files) {
      const finalSize = sizeOf(file.finalPath);
      const partialSize = sizeOf(file.partialPath);
      if (finalSize < 0 || partialSize < 0) return refuse({ ok: false, reason: 'folder_rejected' });
      if (finalSize > 0 && finalSize !== file.bytes) return refuse({ ok: false, reason: 'name_taken' });
      const have = finalSize === file.bytes ? file.bytes : Math.min(partialSize, file.bytes);
      received.push(have);
      needBytes += file.bytes - have;
    }
    const free = await freeBytes(statfsImpl, folder.dir);
    if (needBytes > 0 && free !== null && Number.isFinite(free) && free < needBytes + HEADROOM_BYTES) {
      return refuse({ ok: false, reason: 'no_space', needBytes, freeBytes: free });
    }
    if (job) return refuse({ ok: false, reason: 'busy' });
    const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
    // The commit the listing was read at; fileUrl downloads from main when it is not a commit id.
    const current = { repo, revision: record.revision, versionId, controller: new AbortController(), received, totalBytes, promise: null };
    job = current;
    view = { ...IDLE, state: 'running', repo, versionId, totalBytes };
    log('started', { files: files.length });
    emitStatus(true);
    current.promise = run(current, files, folder, tag);
    return { ok: true };
  }

  function status() {
    if (job) {
      return { ok: true, ...view, receivedBytes: job.received.reduce((sum, bytes) => sum + bytes, 0) };
    }
    return { ok: true, ...view };
  }

  function cancel() {
    if (job) job.controller.abort();
    return { ok: true };
  }

  // Tests and shutdown await the running job through this.
  const whenIdle = () => (job?.promise || Promise.resolve(null));

  // On quit: stop the job (its partial files stay for the next start).
  function dispose() {
    cancel();
    return whenIdle();
  }

  return { start, status, cancel, whenIdle, dispose };
}

module.exports = { createHfGgufDownloadService, libraryTag, PARTIAL_SUFFIX };
