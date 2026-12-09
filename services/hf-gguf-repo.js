'use strict';

// Row 205 C3: the GGUF versions of a public Hugging Face repo and what each needs
// from this card. One request for the repo's current commit id and one listing request
// to https://huggingface.co (no token, no cookie, nothing while Local only is on), then
// bounded Range reads: the first 1 MiB of the smallest version for its trained context,
// and the first 64 KiB of later shards to see whether one holds only an embedding table
// (llama.cpp keeps that in system memory). The tree, every Range read and the kept record's
// later downloads all name that commit, so a repo updated mid-way cannot change the files a
// listing described; when the commit cannot be read the listing works from `main`. Every
// response is size-capped and timed out, and every remote name is untrusted: a file is
// listed only when its name is safe to use as a local file name. The last listing per repo
// stays in the main process for a bounded time and count, so a download uses main's own
// names, sizes and hashes, never the renderer's. A listing for another repo supersedes the
// one in flight; a second one for the same repo shares it. Results carry reason codes only.

const { splitGgufFiles } = require('./llama-server-gguf-files');
const { GENERAL_ONLY, parseGgufHeaderBuffer, parseGgufTensorNamesBuffer } = require('./gguf-header');
const { isHuggingFaceDownloadHost } = require('./ninfer-manifests');

const HF_ORIGIN = 'https://huggingface.co';
// An anonymous API call: a missing or private repo answers a bare 401; the X-Error-Code header, when sent, wins.
const HF_REASON_BY_CODE = Object.freeze({ gatedrepo: 'gated', reponotfound: 'not_found' });
const HF_REASON_BY_STATUS = Object.freeze({ 401: 'not_found', 404: 'not_found', 403: 'gated' });
const CONTEXT_STEPS = Object.freeze([8192, 16384, 32768, 65536, 131072, 262144, 524288, 1048576]);
const REFERENCE_CAP = 262144;
const FALLBACK_REFERENCE = 32768;
const MAX_VERSIONS = 32;
const MAX_LATER_SHARDS = 8;
const MAX_SHARDS = 64;
const MAX_TREE_BYTES = 8 * 1024 * 1024;
const MAX_INFO_BYTES = 4 * 1024 * 1024;
const MAX_TREE_ENTRIES = 5000;
const HEADER_BYTES = 1024 * 1024;
const SHARD_PROBE_BYTES = 64 * 1024;
const MAX_TRAINED_CONTEXT = 16 * 1024 * 1024;

const NAME = /^[A-Za-z0-9._-]{1,96}$/;
const DOTS_ONLY = /^\.+$/;
const SHARD = /^(.+)-(\d{5})-of-(\d{5})\.gguf$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT_ID = /^[0-9a-f]{40}$/;
// The file-name side of safeFolderName (services/gguf-place.js), stricter: no character
// a Windows or POSIX file name could misread, no leading dot, no device name.
const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,195}\.gguf$/i;
const DEVICE_NAME = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;
const { EMBEDDING_TABLE } = require('./llama-server-gguf-files');
const { cardBudgetMb, paramsFromName } = require('./model-fit-estimator');
// A version's quant label at the end of its file stem: Q4_K_M, UD-Q4_K_XL, IQ4_XS, BF16, MXFP4_MOE.
const QUANT_LABEL = /(?:^|[-_.])((?:UD-|i1-)?(?:[IT]?Q\d+(?:_[A-Z0-9]+)*|BF16|FP?16|FP?32|MXFP4(?:_MOE)?|NVFP4))$/i;
const F16_PROJECTOR = /(?:^|[-_.])f16(?:[-_.]|$)/i;
const BF16_PROJECTOR = /(?:^|[-_.])bf16(?:[-_.]|$)/i;

function fail(reason) {
  return Object.assign(new Error(reason), { reason });
}

// "hf.co/<owner>/<repo>", "huggingface.co/<owner>/<repo>" (with http(s)://, a trailing
// slash or /tree/main) or a bare "<owner>/<repo>". { repo, explicit } or null.
function parseHfAddress(text) {
  if (typeof text !== 'string' || text.length > 512) return null;
  let rest = text.trim();
  const scheme = /^https?:\/\//i.exec(rest);
  if (scheme) rest = rest.slice(scheme[0].length);
  if (!rest || /[\s:?#%\\]/.test(rest)) return null;
  const host = /^(?:hf\.co|huggingface\.co)\//i.exec(rest);
  if (scheme && !host) return null;
  if (host) rest = rest.slice(host[0].length);
  rest = rest.replace(/\/tree\/main\/?$/, '').replace(/\/$/, '');
  const parts = rest.split('/');
  if (parts.length !== 2 || !parts.every((part) => NAME.test(part) && !DOTS_ONLY.test(part))) return null;
  return { repo: `${parts[0]}/${parts[1]}`, explicit: Boolean(host) };
}

function isSafeFileName(name) {
  return SAFE_FILE.test(name) && !name.includes('..') && !DEVICE_NAME.test(name);
}

// One tree entry as a usable remote file, or null: at most one folder deep, every
// segment safe, a positive size, and the LFS SHA-256 when one is published.
function remoteFile(entry) {
  if (!entry || typeof entry !== 'object' || entry.type !== 'file') return null;
  if (typeof entry.path !== 'string' || entry.path.length > 400 || entry.path.includes('\\')) return null;
  const segments = entry.path.split('/');
  if (segments.length > 2) return null;
  const name = segments[segments.length - 1];
  const folder = segments.length === 2 ? segments[0] : '';
  if (!isSafeFileName(name) || (segments.length === 2 && (!NAME.test(folder) || DOTS_ONLY.test(folder)))) return null;
  const lfs = entry.lfs && typeof entry.lfs === 'object' ? entry.lfs : null;
  const bytes = Number(lfs ? lfs.size : entry.size);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return null;
  const sha256 = typeof lfs?.oid === 'string' && SHA256.test(lfs.oid) ? lfs.oid : '';
  return { path: entry.path, folder, name, bytes, sha256 };
}

function pickProjector(projectors, folder) {
  const near = projectors.filter((file) => file.folder === folder);
  const pool = near.length > 0 ? near : projectors.filter((file) => file.folder === '');
  const rank = (file) => (F16_PROJECTOR.test(file.name) ? 0 : BF16_PROJECTOR.test(file.name) ? 1 : 2);
  return [...pool].sort((a, b) => rank(a) - rank(b) || a.bytes - b.bytes || a.path.localeCompare(b.path))[0] || null;
}

function uniqueId(candidates, used) {
  const clean = candidates.map((value) => String(value || '').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 96))
    .filter((value) => value && !DOTS_ONLY.test(value));
  for (const id of clean) {
    if (!used.has(id.toLowerCase())) return id;
  }
  const base = (clean[clean.length - 1] || 'version').slice(0, 90);
  for (let index = 2; ; index += 1) {
    const id = `${base}-${index}`;
    if (!used.has(id.toLowerCase())) return id;
  }
}

// The repo's versions, smallest download first, at most 32: the shards of one quant
// together (a set with a missing part is dropped), single files on their own, and
// the vision file each would carry (the one in its folder, else the repo root's).
function groupGgufVersions(entries) {
  const files = (Array.isArray(entries) ? entries : []).map(remoteFile).filter(Boolean);
  const kind = (file) => {
    const split = splitGgufFiles([file.name]);
    return split.projectors.length ? 'projector' : split.drafters.length ? 'drafter' : 'main';
  };
  const projectors = files.filter((file) => kind(file) === 'projector');
  const groups = new Map();
  for (const file of files.filter((candidate) => kind(candidate) === 'main')) {
    const shard = SHARD.exec(file.name);
    const key = shard ? `${file.folder}/${shard[1].toLowerCase()}/${shard[3]}` : `${file.folder}/${file.name.toLowerCase()}`;
    if (!groups.has(key)) {
      groups.set(key, {
        folder: file.folder, stem: shard ? shard[1] : file.name.replace(/\.gguf$/i, ''),
        count: shard ? Number(shard[3]) : 1, parts: new Map(),
      });
    }
    const group = groups.get(key);
    const index = shard ? Number(shard[2]) : 1;
    if (group.parts.has(index)) group.parts.set(index, null); // two files claim one part: unusable
    else group.parts.set(index, file);
  }
  const versions = [];
  for (const group of groups.values()) {
    if (group.count < 1 || group.count > MAX_SHARDS || group.parts.size !== group.count) continue;
    const parts = [];
    for (let index = 1; index <= group.count; index += 1) parts.push(group.parts.get(index) || null);
    if (parts.some((part) => !part)) continue;
    const projector = pickProjector(projectors, group.folder);
    const modelBytes = parts.reduce((sum, part) => sum + part.bytes, 0);
    versions.push({ group, parts, projector, modelBytes, downloadBytes: modelBytes + (projector ? projector.bytes : 0) });
  }
  versions.sort((a, b) => a.downloadBytes - b.downloadBytes || a.group.stem.localeCompare(b.group.stem));
  const used = new Set();
  return versions.slice(0, MAX_VERSIONS).map((version) => {
    const { group } = version;
    const id = uniqueId([(QUANT_LABEL.exec(group.stem) || [])[1], group.stem], used);
    used.add(id.toLowerCase());
    return { id, parts: version.parts, projector: version.projector, modelBytes: version.modelBytes, downloadBytes: version.downloadBytes };
  });
}

const toBuffer = (chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));

async function discard(response) {
  try { await response?.body?.cancel?.(); } catch (_error) { /* the reply is discarded */ }
}

// The body up to `limit` bytes. With `strict`, more than `limit` is `too_large`; otherwise the rest is dropped.
async function readBody(response, limit, { strict }) {
  const body = response?.body;
  if (!body || typeof body[Symbol.asyncIterator] !== 'function') throw fail('network');
  const chunks = [];
  let total = 0;
  for await (const chunk of body) {
    const buffer = toBuffer(chunk);
    if (total + buffer.length > limit) {
      if (strict) throw fail('too_large');
      chunks.push(buffer.subarray(0, limit - total));
      total = limit;
      break;
    }
    chunks.push(buffer);
    total += buffer.length;
    if (total === limit && !strict) break;
  }
  return Buffer.concat(chunks, total);
}

// Runs `work(signal)` until it settles, `timeoutMs` passes or `outer` aborts; the
// signal aborts the request either way, and a stuck body cannot outlive it.
async function bounded(timeoutMs, outer, work) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, timeoutMs);
  if (outer?.aborted) abort();
  outer?.addEventListener?.('abort', abort, { once: true });
  let onAbort = null;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(fail('network'));
    if (controller.signal.aborted) onAbort();
    else controller.signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => {});
  try {
    const running = work(controller.signal);
    running.catch(() => {});
    return await Promise.race([running, aborted]);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener?.('abort', abort);
    controller.signal.removeEventListener('abort', onAbort);
  }
}

// Up to `limit` tasks at once; a task that throws yields null.
async function runPool(tasks, limit) {
  const results = new Array(tasks.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const index = next;
      next += 1;
      try { results[index] = await tasks[index](); } catch (_error) { results[index] = null; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

// One JSON answer from the Hugging Face API, capped at `limit` bytes and timed out; no
// redirect is followed. A failure throws an error whose `reason` is gated, not_found,
// too_large or network.
async function fetchHfApiJson(url, { fetchImpl = globalThis.fetch, outer = null, limit, timeoutMs = 15_000 } = {}) {
  return bounded(timeoutMs, outer, async (signal) => {
    let response;
    try {
      response = await fetchImpl(url, { method: 'GET', redirect: 'error', headers: { Accept: 'application/json' }, signal });
    } catch (_error) {
      throw fail('network');
    }
    const status = response?.status;
    if (status !== 200) {
      await discard(response);
      // The API answers an anonymous request for a repo that does not exist (or is private) with a bare 401
      // ("Invalid username or password.", no error code, checked 2026-12-08); a gated repo's metadata and tree
      // answer 200, its gate shows on the file download. So here 401 is not_found and 403 is gated, unless
      // Hugging Face names the case in X-Error-Code.
      const code = String(response?.headers?.get?.('x-error-code') || '').trim().toLowerCase();
      throw fail(HF_REASON_BY_CODE[code] || HF_REASON_BY_STATUS[status] || 'network');
    }
    const declared = String(response.headers?.get?.('content-length') || '');
    const link = String(response.headers?.get?.('link') || '');
    if ((/^\d+$/.test(declared) && Number(declared) > limit) || /rel="?next"?/i.test(link)) {
      await discard(response);
      throw fail('too_large');
    }
    try {
      return JSON.parse((await readBody(response, limit, { strict: true })).toString('utf8'));
    } catch (error) {
      throw fail(error?.reason === 'too_large' ? 'too_large' : 'network');
    }
  });
}

// A file of the repo at `revision`: a 40-character commit id, or `main` for anything else.
function fileUrl(repo, filePath, revision = 'main') {
  const at = typeof revision === 'string' && COMMIT_ID.test(revision) ? revision : 'main';
  return `${HF_ORIGIN}/${repo}/resolve/${at}/${filePath.split('/').map(encodeURIComponent).join('/')}`;
}

function createHfGgufRepoLister({
  fetchImpl = globalThis.fetch,
  isLocalOnly = () => false,
  // The raw hardware profile ({ gpu: { type, vram_mb, unified_memory_mb }, memory }) or null.
  getHardware = async () => null,
  estimateModelFit = (args) => require('./model-fit-estimator').estimateModelFit(args),
  largestContextThatFits = (args) => {
    const largest = require('./model-fit-estimator').largestContextThatFits;
    return typeof largest === 'function' ? largest(args) : 0;
  },
  now = Date.now,
  ttlMs = 30 * 60 * 1000,
  maxCached = 16,
  requestTimeoutMs = 15_000,
  probeTimeoutMs = 10_000,
  probeDeadlineMs = 20_000,
  probeConcurrency = 4,
  logger = null,
} = {}) {
  const cache = new Map(); // lower-cased repo -> { at, record }

  const log = (event, fields) => {
    try {
      if (typeof logger === 'function') logger('INFO', `hf_gguf.${event}`, fields);
      else logger?.info?.(`hf_gguf.${event}`, fields);
    } catch (_error) { /* logging never fails a listing */ }
  };

  const fetchApiJson = (url, outer, limit) => fetchHfApiJson(url, { fetchImpl, outer, limit, timeoutMs: requestTimeoutMs });

  // The commit `main` points at now, or 'main' when it cannot be read or does not look like one.
  async function readRevision(repo, outer) {
    try {
      const info = await fetchApiJson(`${HF_ORIGIN}/api/models/${repo}?expand%5B%5D=sha`, outer, MAX_INFO_BYTES);
      return typeof info?.sha === 'string' && COMMIT_ID.test(info.sha) ? info.sha : 'main';
    } catch (_error) {
      return 'main';
    }
  }

  async function fetchTree(repo, revision, outer) {
    const parsed = await fetchApiJson(`${HF_ORIGIN}/api/models/${repo}/tree/${revision}?recursive=true`, outer, MAX_TREE_BYTES);
    if (!Array.isArray(parsed)) throw fail('network');
    if (parsed.length > MAX_TREE_ENTRIES) throw fail('too_large');
    return parsed;
  }

  // The first `bytes` of a file, following one redirect to a Hugging Face storage host only; null on any failure.
  async function readRange(repo, revision, filePath, bytes, deadline) {
    return bounded(probeTimeoutMs, deadline, async (signal) => {
      const headers = { Range: `bytes=0-${bytes - 1}` };
      const first = fileUrl(repo, filePath, revision);
      let response = await fetchImpl(first, { method: 'GET', redirect: 'manual', headers, signal });
      if ([301, 302, 303, 307, 308].includes(response?.status)) {
        let location;
        try { location = new URL(String(response.headers?.get?.('location') || ''), first); } catch (_error) { location = null; }
        await discard(response);
        if (!location || location.protocol !== 'https:' || !isHuggingFaceDownloadHost(location.hostname)
          || location.username || location.password || location.port) return null;
        response = await fetchImpl(location.href, { method: 'GET', redirect: 'error', headers, signal });
      }
      if (response?.status !== 206 && response?.status !== 200) {
        await discard(response);
        return null;
      }
      return readBody(response, bytes, { strict: false });
    });
  }

  function trainedContextOf(buffer) {
    if (!buffer) return 0;
    try {
      const { architecture, kv } = parseGgufHeaderBuffer(buffer, { [GENERAL_ONLY]: true });
      const value = architecture ? Number(kv[`${architecture}.context_length`]) : 0;
      return Number.isSafeInteger(value) && value > 0 ? Math.min(value, MAX_TRAINED_CONTEXT) : 0;
    } catch (_error) {
      return 0;
    }
  }

  const embeddingOnly = (buffer) => {
    const names = buffer ? parseGgufTensorNamesBuffer(buffer) : null;
    return Boolean(names && names.length > 0 && names.every((name) => EMBEDDING_TABLE.test(name)));
  };

  // Does each later shard of one version hold only an embedding table? Every later shard is read,
  // side by side, as the local scan does (the table need not be the second shard); the bytes of
  // every embedding-only shard are the answer.
  async function laterShardsInMemory(repo, revision, later, signal) {
    const tables = await Promise.all(later.map(async (part) => {
      if (isLocalOnly()) return false;
      try {
        // Reduced to its boolean here, so a 64 KiB buffer is not held until the end.
        return embeddingOnly(await readRange(repo, revision, part.path, SHARD_PROBE_BYTES, signal));
      } catch (_error) {
        return false; // an unreadable shard counts as on the card
      }
    }));
    return later.reduce((sum, part, index) => (tables[index] ? sum + part.bytes : sum), 0);
  }

  // The header of the smallest version and the later shards, bounded by count, concurrency and one
  // deadline (or the listing being superseded). Versions are probed side by side; one whose later
  // shards have exactly the sizes of an already probed version reuses that answer. That reuse is by
  // size, so it is an estimate (the embedding shard is the same bytes across the quants of one model
  // in practice); so is a read of a shard at all, since a repo can change between two reads.
  async function probe(repo, revision, versions, outer) {
    const deadline = new AbortController();
    const stop = () => deadline.abort();
    const timer = setTimeout(stop, probeDeadlineMs);
    if (outer.aborted) stop();
    outer.addEventListener('abort', stop, { once: true });
    try {
      const answers = new Map(); // later-shard sizes -> Promise<bytes held in system memory>
      const memoryOf = (version) => {
        const later = version.parts.slice(1, 1 + MAX_LATER_SHARDS);
        if (later.length === 0) return 0;
        const key = later.map((part) => part.bytes).join(',');
        if (!answers.has(key)) answers.set(key, laterShardsInMemory(repo, revision, later, deadline.signal));
        return answers.get(key);
      };
      const tasks = [
        async () => trainedContextOf(await readRange(repo, revision, versions[0].parts[0].path, HEADER_BYTES, deadline.signal)),
        ...versions.map((version) => () => memoryOf(version)),
      ];
      const results = await runPool(tasks, probeConcurrency);
      return { trainedContext: results[0] || 0, ramBytes: results.slice(1).map((bytes) => bytes || 0) };
    } finally {
      clearTimeout(timer);
      outer.removeEventListener('abort', stop);
    }
  }

  async function hardwareProfile() {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => getHardware()).catch(() => null),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), probeDeadlineMs); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function fitFor(version, context) {
    const { params, hardware, memory, budgetMb, referenceContext, trainedContext } = context;
    const cardBytes = Math.max(0, version.modelBytes - version.ramBytes);
    const args = { sizeBytes: cardBytes, params, quant: version.id, hardware, memory };
    let needMb;
    let fitsUpTo = 0;
    try { needMb = Math.max(0, Math.round(Number(estimateModelFit({ ...args, contextLength: referenceContext })?.vramRequiredMb) || 0)); } catch (_error) { needMb = 0; }
    if (budgetMb > 0) {
      try {
        const largest = Number(largestContextThatFits({ ...args, budgetMb, ceiling: trainedContext || referenceContext, steps: CONTEXT_STEPS }));
        fitsUpTo = Number.isSafeInteger(largest) && largest > 0 ? largest : 0;
      } catch (_error) { fitsUpTo = 0; }
    }
    return {
      id: version.id, downloadBytes: version.downloadBytes, cardBytes, ramBytes: version.ramBytes,
      needMb, fitsUpTo, fitsAtReference: budgetMb > 0 && needMb > 0 && needMb <= budgetMb,
    };
  }

  function remember(repo, revision, versions) {
    const record = Object.freeze({
      repo,
      revision,
      versions: Object.freeze(versions.map((version) => Object.freeze({
        id: version.id,
        files: Object.freeze([...version.parts, ...(version.projector ? [version.projector] : [])]
          .map(({ path, name, bytes, sha256 }) => Object.freeze({ path, name, bytes, sha256 }))),
      }))),
    });
    const key = repo.toLowerCase();
    cache.delete(key);
    cache.set(key, { at: now(), record });
    while (cache.size > maxCached) cache.delete(cache.keys().next().value);
  }

  // Main's own copy of the last listing for this repo, or null when there is none or it is old.
  function listing(input) {
    const parsed = typeof input === 'string' ? parseHfAddress(input) : null;
    const kept = parsed ? cache.get(parsed.repo.toLowerCase()) : null;
    if (!kept) return null;
    if (now() - kept.at > ttlMs) {
      cache.delete(parsed.repo.toLowerCase());
      return null;
    }
    return kept.record;
  }

  async function listRepo(repo, signal) {
    const hardware = hardwareProfile(); // asked now, so it is ready when the tree and the probes are done
    let revision;
    let tree;
    try {
      revision = await readRevision(repo, signal);
      tree = await fetchTree(repo, revision, signal);
    } catch (error) {
      const reason = typeof error?.reason === 'string' ? error.reason : 'network';
      log('list_failed', { reason });
      return { ok: false, reason };
    }
    const grouped = groupGgufVersions(tree);
    if (grouped.length === 0) return { ok: false, reason: 'not_gguf' };
    // Local only switched on mid-listing: no further request.
    const probed = isLocalOnly()
      ? { trainedContext: 0, ramBytes: grouped.map(() => 0) }
      : await probe(repo, revision, grouped, signal);
    const profile = await hardware;
    // Superseded by a listing for another repo: its caller is told the request did not complete.
    if (signal.aborted) return { ok: false, reason: 'network' };
    const trainedContext = probed.trainedContext;
    const context = {
      params: paramsFromName(repo.split('/')[1]),
      hardware: profile || null,
      memory: profile && typeof profile.memory === 'object' ? profile.memory : null,
      budgetMb: cardBudgetMb(profile),
      trainedContext,
      referenceContext: trainedContext > 0 ? Math.min(trainedContext, REFERENCE_CAP) : FALLBACK_REFERENCE,
    };
    const versions = grouped.map((version, index) => ({ ...version, ramBytes: probed.ramBytes[index] || 0 }));
    remember(repo, revision, versions);
    log('listed', { versions: versions.length });
    return {
      ok: true,
      repo,
      hasProjector: versions.some((version) => Boolean(version.projector)),
      trainedContext,
      referenceContext: context.referenceContext,
      budgetMb: context.budgetMb,
      versions: versions.map((version) => fitFor(version, context)),
    };
  }

  let inFlight = null; // { key, controller, promise }

  // The latest listing wins: another repo aborts the one running, the same repo shares it.
  function list(input) {
    const parsed = typeof input === 'string' ? parseHfAddress(input) : null;
    if (!parsed) return Promise.resolve({ ok: false, reason: 'invalid_repo' });
    if (isLocalOnly()) return Promise.resolve({ ok: false, reason: 'local_only' });
    const key = parsed.repo.toLowerCase();
    if (inFlight?.key === key) return inFlight.promise;
    inFlight?.controller.abort();
    const current = { key, controller: new AbortController(), promise: null };
    current.promise = listRepo(parsed.repo, current.controller.signal).finally(() => {
      if (inFlight === current) inFlight = null;
    });
    inFlight = current;
    return current.promise;
  }

  return { list, listing };
}

module.exports = {
  CONTEXT_STEPS,
  F16_PROJECTOR,
  HF_ORIGIN,
  createHfGgufRepoLister,
  fetchHfApiJson,
  fileUrl,
  groupGgufVersions,
  isSafeFileName,
  parseHfAddress,
};
